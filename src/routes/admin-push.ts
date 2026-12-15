import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { ApiError, ErrorSchema } from "../lib/errors.js";
import { isPushEndpoint, notifyTeam } from "../lib/push.js";
import type { AppEnv } from "../lib/types.js";

const json = <T extends z.ZodTypeAny>(schema: T, description: string) => ({ description, content: { "application/json": { schema } } });
const errors = { 401: json(ErrorSchema, "Not signed in"), 403: json(ErrorSchema, "Not an admin"), 409: json(ErrorSchema, "Notifications are not set up on the server"), 422: json(ErrorSchema, "Invalid input") };
const security = [{ bearerAuth: [] }];
const MAX_DEVICES = 10;

export const adminPushRoutes = new OpenAPIHono<AppEnv>();

const PushInfo = z
  .object({
    /** VAPID public key for PushManager.subscribe({applicationServerKey}); null = the server cannot send notifications yet. */
    publicKey: z.string().nullable(),
    /** How many of your phones / computers receive notifications. */
    devices: z.number().int(),
  })
  .openapi("PushInfo");

adminPushRoutes.openapi(
  createRoute({ method: "get", path: "/admin/push", tags: ["Admin"], security, summary: "New-order notifications on this device: server key and your devices", responses: { 200: json(PushInfo, "OK"), ...errors } }),
  async (c) => {
    const [r] = await c.get("db").query<{ n: number }>(`select count(*)::int n from public.admin_push_subscriptions where user_id = $1`, [c.get("adminId")]);
    return c.json({ publicKey: c.get("push").publicKey, devices: r?.n ?? 0 }, 200);
  },
);

const SubscriptionInput = z
  .object({
    endpoint: z.string().url().max(1000),
    keys: z.object({ p256dh: z.string().regex(/^[A-Za-z0-9_=-]{20,200}$/), auth: z.string().regex(/^[A-Za-z0-9_=-]{8,100}$/) }),
    /** Language of the notifications on this device. */
    locale: z.enum(["ar", "fr"]).default("ar"),
  })
  .openapi("PushSubscriptionInput");

adminPushRoutes.openapi(
  createRoute({
    method: "post",
    path: "/admin/push/subscriptions",
    tags: ["Admin"],
    security,
    summary: "Turn on notifications on this device (the browser's push subscription). At most 10 devices per member: the oldest goes.",
    request: { body: { content: { "application/json": { schema: SubscriptionInput } }, required: true } },
    responses: { 201: json(z.object({ ok: z.literal(true) }), "Saved"), ...errors },
  }),
  async (c) => {
    const b = c.req.valid("json");
    if (!c.get("push").publicKey) throw new ApiError(409, "push_not_configured", "Notifications are not set up on the server");
    if (!isPushEndpoint(b.endpoint)) throw new ApiError(422, "invalid_endpoint", "This is not a browser push address");
    const db = c.get("db");
    const me = c.get("adminId")!;
    // A device belongs to whoever signed in on it last.
    await db.query(
      `insert into public.admin_push_subscriptions (user_id, endpoint, p256dh, auth, locale) values ($1, $2, $3, $4, $5)
       on conflict (endpoint) do update set user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, locale = excluded.locale, created_at = now()`,
      [me, b.endpoint, b.keys.p256dh, b.keys.auth, b.locale],
    );
    await db.query(
      `delete from public.admin_push_subscriptions where user_id = $1 and id not in (select id from public.admin_push_subscriptions where user_id = $1 order by created_at desc limit ${MAX_DEVICES})`,
      [me],
    );
    return c.json({ ok: true as const }, 201);
  },
);

adminPushRoutes.openapi(
  createRoute({
    method: "post",
    path: "/admin/push/unsubscribe",
    tags: ["Admin"],
    security,
    summary: "Turn off notifications on this device",
    request: { body: { content: { "application/json": { schema: z.object({ endpoint: z.string().max(1000) }) } }, required: true } },
    responses: { 200: json(z.object({ ok: z.literal(true) }), "Done"), ...errors },
  }),
  async (c) => {
    await c.get("db").query(`delete from public.admin_push_subscriptions where endpoint = $1 and user_id = $2`, [c.req.valid("json").endpoint, c.get("adminId")]);
    return c.json({ ok: true as const }, 200);
  },
);

const TEXT = {
  ar: { title: "تجربة الإشعارات", body: "ستصلك هنا الطلبات الجديدة." },
  fr: { title: "Test des notifications", body: "Les nouvelles commandes arriveront ici." },
};

adminPushRoutes.openapi(
  createRoute({
    method: "post",
    path: "/admin/push/test",
    tags: ["Admin"],
    security,
    summary: "Send a test notification to your own devices",
    responses: { 200: json(z.object({ sent: z.number().int(), failed: z.number().int() }).openapi("PushTestResult"), "Sent"), ...errors },
  }),
  async (c) => {
    if (!c.get("push").publicKey) throw new ApiError(409, "push_not_configured", "Notifications are not set up on the server");
    const r = await notifyTeam(c.get("db"), c.get("push"), (l) => ({ ...TEXT[l], url: "/", tag: "test" }), { userId: c.get("adminId")! });
    return c.json(r, 200);
  },
);
