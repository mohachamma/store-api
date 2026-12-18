import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { getActiveProviderId } from "../lib/delivery/index.js";
import { syncTracking } from "../lib/tracking.js";
import { ApiError, ErrorSchema } from "../lib/errors.js";
import type { AppEnv } from "../lib/types.js";
import { ownerScope } from "../lib/permissions.js";
import { assertOwnOrder } from "../lib/product-scope.js";

const json = <T extends z.ZodTypeAny>(schema: T, description: string) => ({ description, content: { "application/json": { schema } } });
const body = <T extends z.ZodTypeAny>(schema: T) => ({ required: true, content: { "application/json": { schema } } });
const errors = { 401: json(ErrorSchema, "Missing or invalid token"), 403: json(ErrorSchema, "Not an admin"), 404: json(ErrorSchema, "Not found"), 409: json(ErrorSchema, "Conflict"), 422: json(ErrorSchema, "Invalid input") };
const security = [{ bearerAuth: [] }];

const DeliverySettings = z
  .object({
    provider: z.string(),
    /** Company id (or "manual") → link to its tracking page, with {tracking} where the code goes. */
    trackingUrls: z.record(z.string(), z.string()),
    providers: z.array(z.object({ id: z.string(), name: z.string(), configured: z.boolean() })),
    /** Other delivery companies the owner added by name (no integration: he types the tracking number and may save a tracking page link). `id` = lower-case name, which is what orders store. */
    customCompanies: z.array(z.object({ id: z.string(), name: z.string() })),
  })
  .openapi("AdminDelivery");

export const adminDeliveryRoutes = new OpenAPIHono<AppEnv>();

type Saved = { provider?: string; tracking_urls?: Record<string, string>; custom_companies?: string[] };

const companyId = (name: string) => name.trim().toLowerCase();

async function current(c: { get: (k: "db" | "delivery") => never }) {
  const db = c.get("db") as import("../lib/db.js").Db;
  const all = c.get("delivery") as import("../lib/types.js").AppEnv["Variables"]["delivery"];
  const saved = (await db.query<{ value: Saved }>(`select value from public.site_settings where key = 'delivery'`))[0]?.value ?? {};
  return {
    provider: await getActiveProviderId(db),
    trackingUrls: saved.tracking_urls ?? {},
    providers: Object.values(all).map((p) => ({ id: p.id, name: p.name, configured: p.configured() })),
    customCompanies: (saved.custom_companies ?? []).map((name) => ({ id: companyId(name), name })),
  };
}

adminDeliveryRoutes.openapi(
  createRoute({ method: "get", path: "/admin/delivery", tags: ["Admin"], security, summary: "Delivery company in use and the ones available", responses: { 200: json(DeliverySettings, "OK"), ...errors } }),
  async (c) => c.json(await current(c as never), 200),
);

adminDeliveryRoutes.openapi(
  createRoute({
    method: "put",
    path: "/admin/delivery",
    tags: ["Admin"],
    security,
    summary: "Choose the delivery company and/or save the companies' tracking page links. New confirmations use the company at once; parcels already sent stay with their company.",
    request: {
      body: body(
        z.object({
          provider: z.string().min(1).max(40).optional(),
          /** The full list of the owner's own companies (names). Removing a name also removes its tracking link. */
          customCompanies: z.array(z.string().trim().min(1).max(40)).max(10).optional(),
          trackingUrls: z.record(z.string().min(1).max(60), z.union([z.literal(""), z.string().max(300).regex(/^https:\/\/\S+$/, "Must start with https://").refine((u) => u.includes("{tracking}"), "Put {tracking} where the parcel code goes")])).optional(),
        }),
      ),
    },
    responses: { 200: json(DeliverySettings, "Saved"), ...errors },
  }),
  async (c) => {
    const b = c.req.valid("json");
    const db = c.get("db");
    const old = (await db.query<{ value: Saved }>(`select value from public.site_settings where key = 'delivery'`))[0]?.value ?? {};
    let provider = old.provider ?? "manual";
    if (b.provider) {
      const p = c.get("delivery")[b.provider];
      if (!p) throw new ApiError(422, "unknown_provider", "Unknown delivery company");
      if (!p.configured()) throw new ApiError(409, "delivery_not_configured", `${p.name} keys are not set on the server yet`);
      provider = b.provider;
    }
    let custom = old.custom_companies ?? [];
    if (b.customCompanies) {
      const seen = new Set<string>();
      const names: string[] = [];
      for (const n of b.customCompanies) {
        const id = companyId(n);
        if (seen.has(id) || id === "manual" || c.get("delivery")[id]) throw new ApiError(422, "duplicate_company", "This delivery company already exists");
        seen.add(id);
        names.push(n);
      }
      custom = names;
    }
    const urls = { ...(old.tracking_urls ?? {}) };
    const known = new Set([...Object.keys(c.get("delivery")), ...custom.map(companyId)]);
    for (const k of Object.keys(urls)) if (!known.has(k)) delete urls[k]; // a removed company takes its link with it
    for (const [k, v] of Object.entries(b.trackingUrls ?? {})) {
      if (v) urls[k.toLowerCase()] = v;
      else delete urls[k.toLowerCase()];
    }
    await db.query(`insert into public.site_settings (key, value) values ('delivery', $1::jsonb) on conflict (key) do update set value = excluded.value`, [JSON.stringify({ provider, tracking_urls: urls, custom_companies: custom })]);
    return c.json(await current(c as never), 200);
  },
);

adminDeliveryRoutes.openapi(
  createRoute({
    method: "post",
    path: "/admin/orders/{id}/refresh-tracking",
    tags: ["Admin"],
    security,
    summary: "Ask the delivery company for the parcel's current status and save it",
    request: { params: z.object({ id: z.string().uuid() }) },
    responses: { 200: json(z.object({ deliveryStatus: z.string() }).openapi("DeliveryStatus"), "OK"), ...errors },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const db = c.get("db");
    await assertOwnOrder(db, id, ownerScope(c));
    const o = (await db.query<{ id: string; status: string; delivery_company: string | null; tracking_number: string | null }>(`select id, status, delivery_company, tracking_number from public.orders where id = $1`, [id]))[0];
    if (!o) throw new ApiError(404, "not_found", "Order not found");
    const p = o.delivery_company ? c.get("delivery")[o.delivery_company] : undefined;
    if (!p || p.id === "manual" || !o.tracking_number) throw new ApiError(409, "conflict", "This order has no delivery company to ask");
    if (!p.configured()) throw new ApiError(409, "delivery_not_configured", `${p.name} keys are not set on the server yet`);
    try {
      const t = await syncTracking(db, c.get("delivery"), o);
      return c.json({ deliveryStatus: t?.deliveryStatus ?? "unknown" }, 200);
    } catch (e) {
      console.error("Tracking refresh failed:", (e as Error).name);
      throw new ApiError(502, "delivery_failed", `${p.name} did not answer. Try again later.`);
    }
  },
);
