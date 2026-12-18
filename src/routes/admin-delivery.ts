import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { DeliveryError, getActiveProviderId } from "../lib/delivery/index.js";
import { importRates, RATES_TARGETS, type RatesTarget } from "../lib/delivery/rates.js";
import { syncTracking } from "../lib/tracking.js";
import { ApiError, ErrorSchema } from "../lib/errors.js";
import type { AppEnv } from "../lib/types.js";
import { canSeeCosts, ownerScope } from "../lib/permissions.js";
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
    /** Ids of the companies whose price list can be imported (`POST /admin/shipping/import-rates`). */
    ratesFrom: z.array(z.string()),
    /** Copy the active company's prices every night: off, into the customer fees, into the store's delivery costs, or both. */
    autoRates: z.enum(["off", ...RATES_TARGETS]),
  })
  .openapi("AdminDelivery");

export const adminDeliveryRoutes = new OpenAPIHono<AppEnv>();

type Saved = { provider?: string; tracking_urls?: Record<string, string>; custom_companies?: string[]; auto_rates?: "off" | RatesTarget };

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
    ratesFrom: Object.values(all).filter((p) => p.getRates && p.configured()).map((p) => p.id),
    autoRates: saved.auto_rates ?? "off",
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
          autoRates: z.enum(["off", ...RATES_TARGETS]).optional(),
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
    const autoRates = b.autoRates ?? old.auto_rates ?? "off";
    // Delivery costs are money figures: only members who see costs may have them overwritten every night.
    if (b.autoRates && b.autoRates !== "off" && b.autoRates !== "fees" && !canSeeCosts(c)) throw new ApiError(403, "no_permission", "You cannot change delivery costs");
    await db.query(`insert into public.site_settings (key, value) values ('delivery', $1::jsonb) on conflict (key) do update set value = excluded.value`, [JSON.stringify({ ...old, provider, tracking_urls: urls, custom_companies: custom, auto_rates: autoRates })]);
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
      if (e instanceof DeliveryError && e.notFound) {
        // Deleted in the company's dashboard (or never there): say so on the order instead of failing.
        await db.query(`update public.orders set delivery_status = $2, tracking_checked_at = now() where id = $1`, [id, "not_found"]);
        throw new ApiError(404, "parcel_not_found", `${p.name} no longer has this parcel (deleted on its side?). Cancel the order or confirm it again by hand.`);
      }
      console.error("Tracking refresh failed:", (e as Error).name);
      throw new ApiError(502, "delivery_failed", `${p.name} did not answer. Try again later.`);
    }
  },
);

adminDeliveryRoutes.openapi(
  createRoute({
    method: "post",
    path: "/admin/shipping/import-rates",
    tags: ["Admin"],
    security,
    summary: "Copy the active delivery company's prices into the wilaya fees (what the customer pays), the delivery costs (what the store pays), or both",
    request: { body: body(z.object({ target: z.enum(RATES_TARGETS).default("fees") })) },
    responses: {
      200: json(z.object({ provider: z.string(), updated: z.number().int(), missing: z.array(z.number().int()) }).openapi("ImportRatesResult"), "Imported (`missing` = active wilayas the company gave no price for: left as they were)"),
      502: json(ErrorSchema, "Delivery company unavailable"),
      504: json(ErrorSchema, "Delivery company too slow"),
      ...errors,
    },
  }),
  async (c) => {
    const { target } = c.req.valid("json");
    if (target !== "fees" && !canSeeCosts(c)) throw new ApiError(403, "no_permission", "You cannot change delivery costs");
    const db = c.get("db");
    const p = c.get("delivery")[await getActiveProviderId(db)];
    if (!p || !p.getRates) throw new ApiError(409, "no_price_list", "The delivery company in use does not publish its prices");
    if (!p.configured()) throw new ApiError(409, "delivery_not_configured", `${p.name} keys are not set on the server yet`);
    try {
      const r = await db.tx((q) => importRates(q, p, target));
      return c.json({ provider: p.id, ...r }, 200);
    } catch (e) {
      if (e instanceof ApiError) throw e;
      console.error("Rates import failed:", (e as Error).name);
      if (e instanceof DeliveryError && e.timedOut) throw new ApiError(504, "delivery_timeout", `${p.name} did not answer in time. Try again.`);
      throw new ApiError(502, "delivery_failed", `${p.name} did not give its prices. Try again later.`);
    }
  },
);
