import type { MiddlewareHandler } from "hono";
import type { Query } from "./db.js";
import { ApiError } from "./errors.js";
import type { AppEnv } from "./types.js";

/** One switch per part of the dashboard. `finance` also shows cost prices; `delete` allows deleting orders and products for good. */
export const PERMISSIONS = ["orders", "customers", "catalog", "content", "marketing", "analytics", "finance", "delete", "settings", "team"] as const;
export type Permission = (typeof PERMISSIONS)[number];
export const ROLES = ["owner", "orders", "catalog", "marketing", "custom"] as const;
export type Role = (typeof ROLES)[number];

/** Ready-made roles. Cost prices / profit, deleting, settings and the team stay with the owner unless given on purpose. */
export const PRESETS: Record<Exclude<Role, "custom">, Permission[]> = {
  owner: [...PERMISSIONS],
  orders: ["orders", "customers"],
  catalog: ["catalog", "content"],
  marketing: ["content", "marketing", "analytics"],
};

const order = (p: Iterable<Permission>) => PERMISSIONS.filter((k) => new Set(p).has(k));

/** The role and permissions to store: a ready-made role always gets exactly its preset; "custom" keeps the given list. */
export function normalizeAccess(role: Role, permissions: readonly Permission[] | undefined): { role: Role; permissions: Permission[] } {
  if (role !== "custom") return { role, permissions: [...PRESETS[role]] };
  const list = order(permissions ?? []);
  const preset = (Object.keys(PRESETS) as (keyof typeof PRESETS)[]).find((r) => PRESETS[r].length === list.length && PRESETS[r].every((p) => list.includes(p)));
  return { role: preset ?? "custom", permissions: list };
}

export type Access = { role: Role; permissions: Permission[] };

/** A member without a row is an owner (the admins from before team permissions). */
export async function accessOf(q: Query, userId: string): Promise<Access> {
  const r = (await q.query<{ role: Role; permissions: Permission[] }>(`select role, permissions from public.admin_permissions where user_id = $1`, [userId]))[0];
  return r ? { role: r.role, permissions: order(r.permissions) } : { role: "owner", permissions: [...PERMISSIONS] };
}

export async function accessMap(q: Query, ids: string[]): Promise<Map<string, Access>> {
  const rows = ids.length ? await q.query<{ user_id: string; role: Role; permissions: Permission[] }>(`select user_id, role, permissions from public.admin_permissions where user_id = any($1::text[])`, [ids]) : [];
  const m = new Map(rows.map((r) => [r.user_id, { role: r.role, permissions: order(r.permissions) }] as const));
  return new Map(ids.map((id) => [id, m.get(id) ?? { role: "owner" as Role, permissions: [...PERMISSIONS] }]));
}

/**
 * Which permission each /admin path needs. Each rule lists alternatives; one alternative = permissions needed together.
 * Every admin route must match a rule (a test checks it); an unknown path needs every permission.
 */
type Rule = [methods: string, pattern: RegExp, need: Permission[][]];
const any = (...p: Permission[]) => p.map((x) => [x]);
const READ_CATALOG = any("catalog", "content", "orders", "marketing");
const RULES: Rule[] = [
  ["GET", /^\/admin\/me$/, [[]]],
  // New-order notifications on your own devices (who receives them is decided by the orders permission).
  ["*", /^\/admin\/push(\/|$)/, [[]]],
  ["POST", /^\/admin\/uploads$/, any("catalog", "content", "settings")],
  // Sales
  ["DELETE", /^\/admin\/orders\/[^/]+$/, [["orders", "delete"]]],
  ["*", /^\/admin\/(orders|events|stats|store-sales|stock-alerts)(\/|$)/, any("orders")],
  ["DELETE", /^\/admin\/customers\/[^/]+$/, [["customers", "delete"]]],
  ["*", /^\/admin\/(customers|buyers)(\/|$)/, any("customers")],
  // Catalog (lists are also read by the product pickers of other screens)
  ["DELETE", /^\/admin\/products\/[^/]+$/, [["catalog", "delete"]]],
  // Scanning a label: the catalog team (receiving goods, labels) and the shop counter (store sales).
  ["GET", /^\/admin\/variants\/lookup$/, any("catalog", "orders")],
  ["GET", /^\/admin\/(products|categories|collections|brands|size-guides)(\/[^/]+)?$/, READ_CATALOG],
  ["*", /^\/admin\/(products|categories|collections|brands|variants|size-guides|reviews|reviews-settings)(\/|$)/, any("catalog")],
  // Translations learned by the name fields (category / product forms and storefront cards).
  ["*", /^\/admin\/translation-terms(\/|$)/, any("catalog", "content")],
  // Storefront content
  ["*", /^\/admin\/(slides|home-cards|why-us|newsletter|looks|brands-strip|offers|sale-page|site|women-page|men-page|kids-page|pages)(\/|$)/, any("content")],
  // Marketing & money
  ["*", /^\/admin\/discount-codes(\/|$)/, any("marketing")],
  ["*", /^\/admin\/analytics(\/|$)/, any("analytics")],
  ["*", /^\/admin\/(profit|profit-settings|expenses|ads)(\/|$)/, any("finance")],
  // Settings + team
  ["*", /^\/admin\/(shipping|delivery|whatsapp-messages|tracking|brand|store-info|order-settings)(\/|$)/, any("settings")],
  ["*", /^\/admin\/admins(\/|$)/, any("team")],
];

export function ruleFor(method: string, path: string): Permission[][] | null {
  const m = method.toUpperCase();
  for (const [methods, re, need] of RULES) if ((methods === "*" || methods.split(",").includes(m)) && re.test(path)) return need;
  return null;
}

export const allowed = (perms: ReadonlySet<Permission>, need: Permission[][] | null) => (need ?? [[...PERMISSIONS]]).some((alt) => alt.every((p) => perms.has(p)));

/** Runs after requireAdmin: loads the member's permissions and refuses what they may not open (403 `no_permission`). */
export const requirePermission: MiddlewareHandler<AppEnv> = async (c, next) => {
  const access = await accessOf(c.get("db"), c.get("adminId") ?? "");
  const perms = new Set(access.permissions);
  c.set("perms", perms);
  if (!allowed(perms, ruleFor(c.req.method, c.req.path))) throw new ApiError(403, "no_permission", "You do not have access to this part of the dashboard");
  await next();
};

export const canSeeCosts = (c: { get(k: "perms"): ReadonlySet<Permission> | undefined }) => c.get("perms")?.has("finance") ?? false;
