import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { ApiError, ErrorSchema } from "../lib/errors.js";
import { accessMap, accessOf, normalizeAccess, PERMISSIONS, ROLES, type Access } from "../lib/permissions.js";
import type { AppEnv } from "../lib/types.js";
import { refuseLeakedPassword } from "../lib/pwned.js";

const json = <T extends z.ZodTypeAny>(schema: T, description: string) => ({ description, content: { "application/json": { schema } } });
const body = <T extends z.ZodTypeAny>(schema: T) => ({ required: true, content: { "application/json": { schema } } });
const errors = { 401: json(ErrorSchema, "Missing or invalid token"), 403: json(ErrorSchema, "Not an admin"), 404: json(ErrorSchema, "Not found"), 409: json(ErrorSchema, "Conflict"), 422: json(ErrorSchema, "Invalid input") };
const security = [{ bearerAuth: [] }];

const PermissionSchema = z.enum(PERMISSIONS).openapi("AdminPermission");
const RoleSchema = z.enum(ROLES).openapi("AdminRole");
const TeamMember = z
  .object({ id: z.string(), email: z.string(), createdAt: z.string().nullable(), lastSignInAt: z.string().nullable(), isYou: z.boolean(), role: RoleSchema, permissions: z.array(PermissionSchema), ownProductsOnly: z.boolean() })
  .openapi("TeamMember");
/** Sees only the products assigned to them (and only their own lines in orders). Ignored for owners. */
const OwnProductsOnly = z.boolean().openapi({ description: "Limit the member to the products assigned to them: they see only those products, and only their own lines in orders (with the customer's contact while pending). Always false for an owner." });
const AccessInput = z.object({
  /** A ready-made role, or "custom" with its own list. A ready-made role always gets exactly its preset. */
  role: RoleSchema,
  permissions: z.array(PermissionSchema).max(PERMISSIONS.length).optional(),
  /** Omitted = unchanged. */
  ownProductsOnly: OwnProductsOnly.optional(),
});

/** 8–72 characters (bcrypt reads at most 72 bytes). */
const Password = z.string().min(8).max(72);

/** Members who can still manage the team after a change (there must always be one). */
const managers = (list: { id: string }[], access: Map<string, Access>) => list.filter((u) => access.get(u.id)?.permissions.includes("team"));

export const adminTeamRoutes = new OpenAPIHono<AppEnv>();

adminTeamRoutes.openapi(
  createRoute({ method: "get", path: "/admin/admins", tags: ["Admin"], security, summary: "Everyone who can open the dashboard", responses: { 200: json(z.array(TeamMember), "OK"), ...errors } }),
  async (c) => {
    const me = c.get("adminId");
    const list = await c.get("admins").list();
    const access = await accessMap(c.get("db"), list.map((u) => u.id));
    return c.json(list.sort((a, b) => a.email.localeCompare(b.email)).map((u) => ({ ...u, isYou: u.id === me, ...access.get(u.id)! })), 200);
  },
);

adminTeamRoutes.openapi(
  createRoute({
    method: "post",
    path: "/admin/admins",
    tags: ["Admin"],
    security,
    summary:
      "Give someone access to the dashboard. With `password`: a new account is created with that password (no email; 409 `email_taken` if the email already has an account). Without: a new account gets an invitation email, an existing account is promoted. Their open sessions change within the hour.",
    request: {
      body: body(
        z.object({
          email: z.string().trim().toLowerCase().email().max(200),
          password: Password.optional(),
          role: RoleSchema.default("orders"),
          permissions: z.array(PermissionSchema).max(PERMISSIONS.length).optional(),
          ownProductsOnly: OwnProductsOnly.default(false),
        }),
      ),
    },
    responses: { 201: json(TeamMember, "Created or invited"), ...errors },
  }),
  async (c) => {
    const { email, password, role, permissions, ownProductsOnly } = c.req.valid("json");
    const admins = c.get("admins");
    const already = (await admins.list()).find((u) => u.email.toLowerCase() === email);
    if (already) throw new ApiError(409, "already_member", "This person is already in the team");
    const access = { ...normalizeAccess(role, permissions), ownProductsOnly: false };
    access.ownProductsOnly = access.role !== "owner" && ownProductsOnly;
    if (password) await refuseLeakedPassword(c.get("passwords"), password);
    const u = password ? await admins.create(email, password) : await admins.invite(email);
    await c.get("db").query(
      `insert into public.admin_permissions (user_id, role, permissions, own_products_only) values ($1, $2, $3, $4)
         on conflict (user_id) do update set role = excluded.role, permissions = excluded.permissions, own_products_only = excluded.own_products_only`,
      [u.id, access.role, access.permissions, access.ownProductsOnly],
    );
    return c.json({ ...u, isYou: u.id === c.get("adminId"), ...access }, 201);
  },
);

adminTeamRoutes.openapi(
  createRoute({
    method: "delete",
    path: "/admin/admins/{id}",
    tags: ["Admin"],
    security,
    summary: "Take dashboard access away (the account stays as a normal customer). You cannot remove yourself or the last admin.",
    request: { params: z.object({ id: z.string().min(1).max(60) }) },
    responses: { 200: json(z.object({ ok: z.literal(true) }).openapi("Ok"), "Removed"), ...errors },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    if (id === c.get("adminId")) throw new ApiError(409, "conflict", "You cannot remove your own access");
    const admins = c.get("admins");
    const list = await admins.list();
    if (!list.some((u) => u.id === id)) throw new ApiError(404, "not_found", "This person is not an admin");
    if (list.length <= 1) throw new ApiError(409, "conflict", "There must be at least one admin");
    const access = await accessMap(c.get("db"), list.map((u) => u.id));
    if (managers(list.filter((u) => u.id !== id), access).length === 0) throw new ApiError(409, "last_manager", "Someone must keep the right to manage the team");
    await admins.demote(id);
    // Keep a row with NO permissions (never delete it): the person's current sign-in still says "admin" until it expires,
    // and a member without a row counts as an owner (the admins from before team permissions).
    await c.get("db").query(
      `insert into public.admin_permissions (user_id, role, permissions, own_products_only) values ($1, 'custom', '{}', false)
         on conflict (user_id) do update set role = 'custom', permissions = '{}', own_products_only = false`,
      [id],
    );
    // Their products go back to "nobody in particular".
    await c.get("db").query(`update public.products set owner_id = null where owner_id = $1`, [id]);
    // No more new-order notifications on their devices.
    await c.get("db").query(`delete from public.admin_push_subscriptions where user_id = $1`, [id]);
    return c.json({ ok: true as const }, 200);
  },
);

adminTeamRoutes.openapi(
  createRoute({
    method: "put",
    path: "/admin/admins/{id}/access",
    tags: ["Admin"],
    security,
    summary: "Change what a team member may open (a ready-made role, or custom permissions). Not your own; someone must keep the team permission.",
    request: { params: z.object({ id: z.string().min(1).max(60) }), body: body(AccessInput) },
    responses: { 200: json(TeamMember, "Saved"), ...errors },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const { role, permissions, ownProductsOnly } = c.req.valid("json");
    if (id === c.get("adminId")) throw new ApiError(409, "own_access", "You cannot change your own access");
    const list = await c.get("admins").list();
    const member = list.find((u) => u.id === id);
    if (!member) throw new ApiError(404, "not_found", "This person is not in the team");
    const db = c.get("db");
    const access = await accessMap(db, list.map((u) => u.id));
    const base = normalizeAccess(role, permissions);
    const next: Access = { ...base, ownProductsOnly: base.role !== "owner" && (ownProductsOnly ?? access.get(id)?.ownProductsOnly ?? false) };
    access.set(id, next);
    if (managers(list, access).length === 0) throw new ApiError(409, "last_manager", "Someone must keep the right to manage the team");
    await db.query(
      `insert into public.admin_permissions (user_id, role, permissions, own_products_only) values ($1, $2, $3, $4)
         on conflict (user_id) do update set role = excluded.role, permissions = excluded.permissions, own_products_only = excluded.own_products_only`,
      [id, next.role, next.permissions, next.ownProductsOnly],
    );
    return c.json({ ...member, isYou: false, ...next }, 200);
  },
);

adminTeamRoutes.openapi(
  createRoute({
    method: "put",
    path: "/admin/admins/{id}/password",
    tags: ["Admin"],
    security,
    summary: "Set a team member's new password (when they forgot it). Not your own; only an owner may change an owner's password.",
    request: { params: z.object({ id: z.string().min(1).max(60) }), body: body(z.object({ password: Password })) },
    responses: { 200: json(z.object({ ok: z.literal(true) }), "Changed"), ...errors },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const { password } = c.req.valid("json");
    if (id === c.get("adminId")) throw new ApiError(409, "own_password", "Change your own password from the sign-in page");
    const admins = c.get("admins");
    if (!(await admins.list()).some((u) => u.id === id)) throw new ApiError(404, "not_found", "This person is not in the team");
    const db = c.get("db");
    const [target, me] = await Promise.all([accessOf(db, id), accessOf(db, c.get("adminId") ?? "")]);
    if (target.role === "owner" && me.role !== "owner") throw new ApiError(403, "no_permission", "Only an owner can change an owner's password");
    await refuseLeakedPassword(c.get("passwords"), password);
    await admins.setPassword(id, password);
    return c.json({ ok: true as const }, 200);
  },
);

adminTeamRoutes.openapi(
  createRoute({
    method: "get",
    path: "/admin/me",
    tags: ["Admin"],
    security,
    summary: "The signed-in member's role and permissions (the dashboard hides what they may not open)",
    responses: { 200: json(z.object({ id: z.string(), role: RoleSchema, permissions: z.array(PermissionSchema), ownProductsOnly: z.boolean() }).openapi("AdminMe"), "OK"), ...errors },
  }),
  async (c) => {
    const id = c.get("adminId") ?? "";
    return c.json({ id, ...(await accessOf(c.get("db"), id)) }, 200);
  },
);

const ProductOwner = z.object({ id: z.string(), email: z.string(), ownProductsOnly: z.boolean() }).openapi("ProductOwner");

adminTeamRoutes.openapi(
  createRoute({
    method: "get",
    path: "/admin/product-owners",
    tags: ["Admin"],
    security,
    summary: "Team members a product can be assigned to (the product form's \"responsible\" list): everyone who can open the dashboard, members limited to their own products first",
    responses: { 200: json(z.array(ProductOwner), "OK"), ...errors },
  }),
  async (c) => {
    const list = await c.get("admins").list();
    const access = await accessMap(c.get("db"), list.map((u) => u.id));
    const out = list
      .filter((u) => (access.get(u.id)?.permissions.length ?? 0) > 0)
      .map((u) => ({ id: u.id, email: u.email, ownProductsOnly: access.get(u.id)?.ownProductsOnly ?? false }))
      .sort((a, b) => Number(b.ownProductsOnly) - Number(a.ownProductsOnly) || a.email.localeCompare(b.email));
    return c.json(out, 200);
  },
);
