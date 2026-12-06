import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { ApiError, ErrorSchema } from "../lib/errors.js";
import { LocaleQuery, pick, type Locale } from "../lib/i18n.js";
import { imageUrl } from "../lib/media.js";
import type { AppEnv } from "../lib/types.js";
import { DateStr, TZ } from "./admin-profit.js";

const json = <T extends z.ZodTypeAny>(schema: T, description: string) => ({ description, content: { "application/json": { schema } } });
const body = <T extends z.ZodTypeAny>(schema: T) => ({ required: true, content: { "application/json": { schema } } });
const errors = { 401: json(ErrorSchema, "Missing or invalid token"), 403: json(ErrorSchema, "Not an admin"), 404: json(ErrorSchema, "Not found"), 409: json(ErrorSchema, "Not enough stock"), 422: json(ErrorSchema, "Invalid input") };
const security = [{ bearerAuth: [] }];

export const adminStoreSalesRoutes = new OpenAPIHono<AppEnv>();

// ---------------------------------------------------------------------------
// Sales in the physical shop
// ---------------------------------------------------------------------------
const StoreSale = z
  .object({
    id: z.string().uuid(),
    soldAt: z.string().openapi({ description: "ISO date-time of the sale" }),
    productId: z.string().uuid().nullable(),
    productName: z.string(),
    image: z.string().nullable(),
    color: z.string(),
    size: z.string(),
    quantity: z.number().int(),
    unitPrice: z.number().int(),
    total: z.number().int(),
    note: z.string().nullable(),
  })
  .openapi("StoreSale");

const StoreSaleDay = z
  .object({
    date: DateStr,
    items: z.array(StoreSale).openapi({ description: "Sales of that day (Algeria time), newest first" }),
    totals: z.object({ entries: z.number().int(), units: z.number().int(), amount: z.number().int() }),
  })
  .openapi("StoreSaleDay");

const StoreSaleInput = z
  .object({
    variantId: z.string().uuid(),
    quantity: z.number().int().min(1).max(1000).default(1),
    unitPrice: z.number().int().min(0).max(10_000_000).optional().openapi({ description: "Price of one piece; omitted = the variant's current price" }),
    soldAt: z.string().datetime({ offset: true }).optional().openapi({ description: "When it was sold; omitted = now" }),
    note: z.string().trim().max(200).nullable().optional(),
  })
  .openapi("StoreSaleInput");

type Row = { id: string; sold_at: string | Date; product_id: string | null; product_name: unknown; image: string | null; color: string; size: string; quantity: number; unit_price: number; total: number; note: string | null };
const COLS = `s.id, s.sold_at, s.product_id, s.product_name, s.color, s.size, s.quantity, s.unit_price, s.total, s.note,
  (select i.path from public.product_images i where i.product_id = s.product_id order by i.sort_order, i.id limit 1) as image`;
const out = (r: Row, locale: Locale) => ({
  id: r.id,
  soldAt: new Date(r.sold_at).toISOString(),
  productId: r.product_id,
  productName: pick(r.product_name, locale),
  image: imageUrl(r.image),
  color: r.color,
  size: r.size,
  quantity: Number(r.quantity),
  unitPrice: Number(r.unit_price),
  total: Number(r.total),
  note: r.note,
});

adminStoreSalesRoutes.openapi(
  createRoute({
    method: "get", path: "/admin/store-sales", tags: ["Admin"], security,
    summary: "Shop sales of one day (default: today, Algeria time) with the day's totals",
    request: { query: z.object({ locale: LocaleQuery, date: DateStr.optional() }) },
    responses: { 200: json(StoreSaleDay, "OK"), ...errors },
  }),
  async (c) => {
    const { locale, date } = c.req.valid("query");
    const db = c.get("db");
    const day = (await db.query<{ d: string }>(`select to_char(coalesce($1::date, (now() at time zone '${TZ}')::date), 'YYYY-MM-DD') as d`, [date ?? null]))[0]!.d;
    const rows = await db.query<Row>(
      `select ${COLS} from public.store_sales s where (s.sold_at at time zone '${TZ}')::date = $1::date order by s.sold_at desc, s.created_at desc`,
      [day],
    );
    const items = rows.map((r) => out(r, locale as Locale));
    return c.json({
      date: day,
      items,
      totals: { entries: items.length, units: items.reduce((n, x) => n + x.quantity, 0), amount: items.reduce((n, x) => n + x.total, 0) },
    }, 200);
  },
);

adminStoreSalesRoutes.openapi(
  createRoute({
    method: "post", path: "/admin/store-sales", tags: ["Admin"], security,
    summary: "Record a sale made in the shop: takes the pieces out of stock (409 out_of_stock when there are not enough)",
    request: { query: z.object({ locale: LocaleQuery }), body: body(StoreSaleInput) },
    responses: { 201: json(StoreSale, "Recorded"), ...errors },
  }),
  async (c) => {
    const { locale } = c.req.valid("query");
    const input = c.req.valid("json");
    if (input.soldAt && new Date(input.soldAt).getTime() > Date.now() + 10 * 60_000) throw new ApiError(422, "future_date", "The sale time is in the future");
    const id = await c.get("db").tx(async ({ query: q }) => {
      const v = (await q<{ id: string; product_id: string; name: unknown; color: string; size: string; stock: number; price: number; cost: number | null }>(
        `select v.id, v.product_id, p.name, v.color, v.size, v.stock, v.price, v.cost_price as cost
           from public.product_variants v join public.products p on p.id = v.product_id where v.id = $1 for update of v`,
        [input.variantId],
      ))[0];
      if (!v) throw new ApiError(404, "not_found", "Variant not found");
      if (Number(v.stock) < input.quantity) throw new ApiError(409, "out_of_stock", `Only ${v.stock} left`);
      await q(`update public.product_variants set stock = stock - $2 where id = $1`, [v.id, input.quantity]);
      const unit = input.unitPrice ?? Number(v.price);
      const ins = await q<{ id: string }>(
        `insert into public.store_sales (variant_id, product_id, product_name, color, size, quantity, unit_price, unit_cost, total, sold_at, note)
         values ($1, $2, $3::jsonb, $4, $5, $6, $7, $8, $9, coalesce($10::timestamptz, now()), $11) returning id`,
        [v.id, v.product_id, JSON.stringify(v.name), v.color ?? "", v.size ?? "", input.quantity, unit, v.cost, unit * input.quantity, input.soldAt ?? null, input.note || null],
      );
      return ins[0]!.id;
    });
    const row = (await c.get("db").query<Row>(`select ${COLS} from public.store_sales s where s.id = $1`, [id]))[0]!;
    return c.json(out(row, locale as Locale), 201);
  },
);

adminStoreSalesRoutes.openapi(
  createRoute({
    method: "delete", path: "/admin/store-sales/{id}", tags: ["Admin"], security,
    summary: "Remove a shop sale entered by mistake: the pieces go back to stock (if the variant still exists)",
    request: { params: z.object({ id: z.string().uuid() }) },
    responses: { 200: json(z.object({ ok: z.literal(true), stockRestored: z.boolean() }), "OK"), ...errors },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const restored = await c.get("db").tx(async ({ query: q }) => {
      const s = (await q<{ variant_id: string | null; quantity: number }>(`delete from public.store_sales where id = $1 returning variant_id, quantity`, [id]))[0];
      if (!s) throw new ApiError(404, "not_found", "Sale not found");
      if (!s.variant_id) return false;
      return (await q(`update public.product_variants set stock = stock + $2 where id = $1 returning id`, [s.variant_id, s.quantity])).length > 0;
    });
    return c.json({ ok: true as const, stockRestored: restored }, 200);
  },
);
