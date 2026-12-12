import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { trustedClientIp } from "../lib/fingerprint.js";
import { hit, LIMITS } from "../lib/rate-limit.js";
import { getEnv } from "../env.js";
import { colorWord } from "../lib/colors.js";
import { ApiError, ErrorSchema } from "../lib/errors.js";
import { LOCALES, LocaleQuery, pick, type Locale } from "../lib/i18n.js";
import { imageUrl } from "../lib/media.js";
import { normalizePhone } from "../lib/orders.js";
import type { AppEnv } from "../lib/types.js";
import { loadMessages, render, waLink } from "../lib/whatsapp.js";

const json = <T extends z.ZodTypeAny>(schema: T, description: string) => ({ description, content: { "application/json": { schema } } });
const body = <T extends z.ZodTypeAny>(schema: T) => ({ required: true, content: { "application/json": { schema } } });
const security = [{ bearerAuth: [] }];
const adminErrors = { 401: json(ErrorSchema, "Missing or invalid token"), 403: json(ErrorSchema, "Not an admin"), 404: json(ErrorSchema, "Not found"), 422: json(ErrorSchema, "Invalid input") };

/** At most this many waiting requests per phone number (stops someone filling the list). */
const MAX_PER_PHONE = 20;

// ---------------------------------------------------------------------------
// Public: "tell me when it is back"
// ---------------------------------------------------------------------------
export const stockAlertRoutes = new OpenAPIHono<AppEnv>();

const StockAlertBody = z
  .object({
    variantId: z.string().uuid(),
    phone: z.string().trim().min(9).max(20).openapi({ description: "Algerian phone number (0550 12 34 56, +213…)" }),
    locale: z.enum(LOCALES).default("ar"),
  })
  .openapi("StockAlertInput");

stockAlertRoutes.openapi(
  createRoute({
    method: "post",
    path: "/stock-alerts",
    tags: ["Catalog"],
    summary: "Ask to be told on WhatsApp when a sold-out size is back (same answer when already asked)",
    request: { body: body(StockAlertBody) },
    responses: {
      200: json(z.object({ ok: z.literal(true) }).openapi("StockAlertOk"), "Saved"),
      404: json(ErrorSchema, "Unknown or hidden product"),
      409: json(ErrorSchema, "in_stock: the size is available, it can be ordered now"),
      422: json(ErrorSchema, "invalid_phone"),
      429: json(ErrorSchema, "Too many requests from this number"),
    },
  }),
  async (c) => {
    const db = c.get("db");
    const b = c.req.valid("json");
    await hit(db, LIMITS.stockAlert(trustedClientIp(c.req.raw.headers)));
    const phone = normalizePhone(b.phone);
    if (!phone) throw new ApiError(422, "invalid_phone", "Enter a valid Algerian phone number");
    const v = await db.query<{ stock: number }>(
      `select v.stock from public.product_variants v join public.products p on p.id = v.product_id where v.id = $1 and p.is_published`,
      [b.variantId],
    );
    if (!v[0]) throw new ApiError(404, "not_found", "Product not found");
    if (v[0].stock > 0) throw new ApiError(409, "in_stock", "This size is available: you can order it now");
    const mine = await db.query<{ n: number }>(`select count(*)::int as n from public.stock_alerts where phone = $1 and notified_at is null`, [phone]);
    if (Number(mine[0]?.n ?? 0) >= MAX_PER_PHONE) throw new ApiError(429, "rate_limited", "Too many requests from this phone number");
    await db.query(
      `insert into public.stock_alerts (variant_id, phone, locale) values ($1, $2, $3)
       on conflict (variant_id, phone) where notified_at is null do update set locale = excluded.locale`,
      [b.variantId, phone, b.locale],
    );
    return c.json({ ok: true as const }, 200);
  },
);

// ---------------------------------------------------------------------------
// Admin: who waits for which size, WhatsApp link, mark as told
// ---------------------------------------------------------------------------
export const adminStockAlertRoutes = new OpenAPIHono<AppEnv>();

const StockAlertRequest = z.object({
  id: z.string().uuid(),
  createdAt: z.string(),
  phone: z.string().openapi({ description: "Masked for lists: 0550 •• •• 56" }),
  whatsappUrl: z.string().openapi({ description: "wa.me link with the back-in-stock message typed in the customer's language" }),
});
const StockAlertGroup = z
  .object({
    variantId: z.string().uuid(),
    productId: z.string().uuid(),
    productName: z.string(),
    image: z.string().nullable(),
    color: z.string(),
    size: z.string(),
    stock: z.number().int(),
    ready: z.boolean().openapi({ description: "The size is back in stock: the waiting customers can be told now" }),
    waiting: z.number().int(),
    notified: z.number().int().openapi({ description: "Customers already told (their number is erased)" }),
    requests: z.array(StockAlertRequest).openapi({ description: "Waiting customers, oldest first" }),
  })
  .openapi("StockAlertGroup");
const StockAlertList = z
  .object({
    groups: z.array(StockAlertGroup).openapi({ description: "Sizes back in stock first, then the most wanted" }),
    totals: z.object({ waiting: z.number().int(), ready: z.number().int(), notified30d: z.number().int() }),
  })
  .openapi("StockAlertList");

const mask = (p: string) => `${p.slice(0, 4)} •• •• ${p.slice(-2)}`;

adminStockAlertRoutes.openapi(
  createRoute({
    method: "get",
    path: "/admin/stock-alerts",
    tags: ["Admin"],
    security,
    summary: "Customers waiting for sold-out sizes, grouped by size",
    request: { query: z.object({ locale: LocaleQuery }) },
    responses: { 200: json(StockAlertList, "OK"), ...adminErrors },
  }),
  async (c) => {
    const db = c.get("db");
    const { locale } = c.req.valid("query");
    const rows = await db.query<{
      variant_id: string; product_id: string; slug: string; name: unknown; image: string | null; color: string; size: string; stock: number;
      waiting: number; notified: number; requests: { id: string; created_at: string; phone: string; locale: Locale }[] | null;
    }>(
      `select v.id as variant_id, p.id as product_id, p.slug, p.name, v.color, v.size, v.stock,
              (select i.path from public.product_images i where i.product_id = p.id order by (lower(coalesce(i.color, '')) = lower(v.color)) desc, i.sort_order, i.id limit 1) as image,
              count(*) filter (where a.notified_at is null)::int as waiting,
              count(*) filter (where a.notified_at is not null)::int as notified,
              json_agg(json_build_object('id', a.id, 'created_at', a.created_at, 'phone', a.phone, 'locale', a.locale) order by a.created_at)
                filter (where a.notified_at is null) as requests
         from public.stock_alerts a
         join public.product_variants v on v.id = a.variant_id
         join public.products p on p.id = v.product_id
        group by v.id, p.id
       having count(*) filter (where a.notified_at is null) > 0
        order by (v.stock > 0) desc, count(*) filter (where a.notified_at is null) desc, min(a.created_at)`,
    );
    const messages = (await loadMessages(db)).backInStock;
    const origin = (getEnv().WEB_ORIGIN[0] ?? "").replace(/\/$/, "");
    const groups = rows.map((r) => ({
      variantId: r.variant_id,
      productId: r.product_id,
      productName: pick(r.name, locale),
      image: imageUrl(r.image),
      color: r.color,
      size: r.size,
      stock: r.stock,
      ready: r.stock > 0,
      waiting: r.waiting,
      notified: r.notified,
      requests: (r.requests ?? []).map((q) => {
        const link = `${origin}/${q.locale}/products/${r.slug}${r.color ? `?color=${encodeURIComponent(r.color)}` : ""}`;
        const text = render(messages[q.locale] ?? messages.ar, { product: pick(r.name, q.locale), size: r.size, color: r.color ? `(${colorWord(r.color, q.locale)})` : "", link });
        return { id: q.id, createdAt: new Date(q.created_at).toISOString(), phone: mask(q.phone), whatsappUrl: waLink(q.phone, text) };
      }),
    }));
    const n30 = await db.query<{ n: number }>(`select count(*)::int as n from public.stock_alerts where notified_at > now() - interval '30 days'`);
    return c.json(
      {
        groups,
        totals: { waiting: groups.reduce((s, g) => s + g.waiting, 0), ready: groups.filter((g) => g.ready).reduce((s, g) => s + g.waiting, 0), notified30d: Number(n30[0]?.n ?? 0) },
      },
      200,
    );
  },
);

const Ids = z.object({ ids: z.array(z.string().uuid()).min(1).max(200) }).openapi("StockAlertIds");

adminStockAlertRoutes.openapi(
  createRoute({
    method: "post",
    path: "/admin/stock-alerts/notified",
    tags: ["Admin"],
    security,
    summary: "Mark requests as told (their phone numbers are erased; the demand count stays)",
    request: { body: body(Ids) },
    responses: { 200: json(z.object({ updated: z.number().int() }), "OK"), ...adminErrors },
  }),
  async (c) => {
    const rows = await c.get("db").query(
      `update public.stock_alerts set notified_at = now(), phone = null where id = any($1::uuid[]) and notified_at is null returning id`,
      [c.req.valid("json").ids],
    );
    return c.json({ updated: rows.length }, 200);
  },
);

adminStockAlertRoutes.openapi(
  createRoute({
    method: "post",
    path: "/admin/stock-alerts/delete",
    tags: ["Admin"],
    security,
    summary: "Delete requests for good (e.g. the size will not come back)",
    request: { body: body(Ids) },
    responses: { 200: json(z.object({ deleted: z.number().int() }), "OK"), ...adminErrors },
  }),
  async (c) => {
    const rows = await c.get("db").query(`delete from public.stock_alerts where id = any($1::uuid[]) returning id`, [c.req.valid("json").ids]);
    return c.json({ deleted: rows.length }, 200);
  },
);
