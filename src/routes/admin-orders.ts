import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { scrubText } from "../lib/sentry.js";
import { ApiError, ErrorSchema } from "../lib/errors.js";
import { LocaleQuery, pick, type Locale } from "../lib/i18n.js";
import { imageUrl } from "../lib/media.js";
import { getActiveProviderId } from "../lib/delivery/index.js";
import { buyerHistory, risksFor } from "../lib/buyers.js";
import { carrierTrackingUrl } from "../lib/delivery/index.js";
import { DeliveryError } from "../lib/delivery/types.js";
import { moveOrder } from "../lib/order-status.js";
import { sendPurchase, type AdEvents } from "../lib/ad-events.js";

const adEventsOut = (pending: boolean, e: AdEvents | null) => {
  if (!pending && !e) return null;
  const one = (x: AdEvents["meta"]) => (x ? { status: x.status, at: x.at, error: x.error ?? null } : null);
  return { meta: one(e?.meta), tiktok: one(e?.tiktok) };
};
import { toWhatsappNumber } from "../lib/orders.js";
import { loadMessages, orderPageUrl, render, waLink } from "../lib/whatsapp.js";
import { getEnv } from "../env.js";
import { MAX_PENDING_HOURS, MIN_PENDING_HOURS, pendingHours, releaseExpiredOrders, resetExpiryClock } from "../lib/pending-orders.js";
import type { AppEnv } from "../lib/types.js";
import { ownerScope } from "../lib/permissions.js";
import { assertOwnOrder, assertOwnProduct, itemIsOwn, orderHasOwnItem } from "../lib/product-scope.js";

const json = <T extends z.ZodTypeAny>(schema: T, description: string) => ({ description, content: { "application/json": { schema } } });
const body = <T extends z.ZodTypeAny>(schema: T) => ({ required: true, content: { "application/json": { schema } } });
const errors = { 401: json(ErrorSchema, "Missing or invalid token"), 403: json(ErrorSchema, "Not an admin"), 404: json(ErrorSchema, "Not found"), 409: json(ErrorSchema, "Not allowed in the current status"), 422: json(ErrorSchema, "Invalid input") };
const security = [{ bearerAuth: [] }];

const Status = z.enum(["pending", "confirmed", "shipped", "delivered", "cancelled", "returned"]);
const PaymentMethod = z.enum(["cod", "chargily"]);
const PaymentStatus = z.enum(["unpaid", "pending", "paid", "failed", "refunded"]);
const iso = (v: unknown) => (v ? new Date(v as string | number | Date).toISOString() : null);

const OrderRow = z
  .object({
    id: z.string().uuid(),
    orderNumber: z.number().int(),
    status: Status,
    paymentMethod: PaymentMethod,
    paymentStatus: PaymentStatus,
    deliveryType: z.enum(["home", "desk"]),
    wilayaCode: z.number().int(),
    wilaya: z.string(),
    total: z.number().int(),
    itemCount: z.number().int(),
    trackingNumber: z.string().nullable(),
    createdAt: z.string(),
    /** Only while the order is pending (personal data is erased on confirmation). */
    customerName: z.string().nullable(),
    customerPhone: z.string().nullable(),
    /** The ad the customer came from (null = no ad tags: direct visit, search, word of mouth). */
    ad: z.object({ source: z.string().nullable(), medium: z.string().nullable(), campaign: z.string().nullable(), content: z.string().nullable() }).nullable(),
    /** What this buyer did on his other orders (same phone fingerprint): loyal / watch (one parcel came back) / high (two or more), or null. */
    buyerRisk: z.enum(["loyal", "watch", "high"]).nullable(),
  })
  .openapi("AdminOrderRow");

const OrderList = z.object({ items: z.array(OrderRow), total: z.number().int() }).openapi("AdminOrderList");

const OrderDetail = OrderRow.extend({
  subtotal: z.number().int(),
  shippingFee: z.number().int(),
  discountTotal: z.number().int(),
  /** Part of discountTotal that comes from complete looks, and which looks. */
  lookDiscount: z.number().int(),
  looks: z.array(z.object({ name: z.string().nullable(), percent: z.number().int(), sets: z.number().int(), amount: z.number().int() })),
  discountCode: z.string().nullable(),
  deliveryCompany: z.string().nullable(),
  deliveryStatus: z.string().nullable(),
  /** The delivery company's tracking page for this parcel (opens the parcel on its site), or null when no link is saved. */
  carrierTrackingUrl: z.string().nullable(),
  confirmedAt: z.string().nullable(),
  items: z.array(z.object({ id: z.string().uuid(), name: z.string(), size: z.string(), color: z.string(), unitPrice: z.number().int(), quantity: z.number().int(), lineTotal: z.number().int() })),
  /** Present only while the order is pending. */
  customer: z.object({ name: z.string(), phone: z.string(), commune: z.string(), daira: z.string().nullable(), address: z.string(), whatsappUrl: z.string(), whatsappAskUrl: z.string(), telUrl: z.string() }).nullable(),
  /** The buyer's history by phone fingerprint (no phone number is kept). Null when the order has no fingerprint (orders before this feature, or FINGERPRINT_SECRET not set). */
  buyer: z.object({ code: z.string(), previousOrders: z.number().int(), delivered: z.number().int(), returned: z.number().int(), cancelled: z.number().int(), risk: z.enum(["loyal", "watch", "high"]).nullable(), sameConnectionOthers: z.number().int() }).nullable(),
  /**
   * The purchase sent to the ad platforms (Meta / TikTok server APIs). null = nothing to send (no ad consent, or an order
   * from before this feature); a platform at null = not sent yet (waiting for the moment the owner chose) or not set up.
   */
  adEvents: z.object({
    meta: z.object({ status: z.enum(["sent", "failed"]), at: z.string(), error: z.string().nullable() }).nullable(),
    tiktok: z.object({ status: z.enum(["sent", "failed"]), at: z.string(), error: z.string().nullable() }).nullable(),
  }).nullable(),
  autoCancelAt: z.string().nullable().openapi({ description: "When this pending order will be cancelled by itself if nobody confirms it (created + the delay in /admin/order-settings); null when it is not pending or already paid by card" }),
  whatsappTrackingUrl: z.string().nullable().openapi({ description: "Only in the answer to 'confirm': a WhatsApp link with the tracking number and page already typed for the customer (his phone is erased right after, so this is the only chance)" }),
}).openapi("AdminOrderDetail");

type Row = {
  id: string; order_number: string; status: z.infer<typeof Status>; payment_method: "cod" | "chargily"; payment_status: z.infer<typeof PaymentStatus>;
  delivery_type: "home" | "desk"; wilaya_code: number; name_ar: string; name_fr: string; total: number; item_count: number; tracking_number: string | null;
  created_at: unknown; customer_name: string | null; customer_phone: string | null;
  ad_source: string | null; ad_medium: string | null; ad_campaign: string | null; ad_content: string | null; phone_key: string | null;
};
const wname = (r: Row, locale: Locale) => (locale === "ar" ? r.name_ar : r.name_fr);
const rowOut = (r: Row, locale: Locale, risk: Awaited<ReturnType<typeof risksFor>> = new Map()) => ({
  id: r.id, orderNumber: Number(r.order_number), status: r.status, paymentMethod: r.payment_method, paymentStatus: r.payment_status, deliveryType: r.delivery_type,
  wilayaCode: Number(r.wilaya_code), wilaya: wname(r, locale), total: Number(r.total), itemCount: Number(r.item_count), trackingNumber: r.tracking_number,
  createdAt: iso(r.created_at)!, customerName: r.customer_name, customerPhone: r.customer_phone,
  buyerRisk: risk.get(r.id) ?? null,
  ad: r.ad_source || r.ad_medium || r.ad_campaign || r.ad_content ? { source: r.ad_source, medium: r.ad_medium, campaign: r.ad_campaign, content: r.ad_content } : null,
});
/**
 * With `scopeParam` (a member limited to their own products): total and item count are those of their own lines only.
 */
const baseSelect = (scopeParam?: string) => `
  select o.id, o.order_number, o.status, o.payment_method, o.payment_status, o.delivery_type, o.wilaya_code, w.name_ar, w.name_fr,
         ${scopeParam ? `(select coalesce(sum(i.line_total), 0)::int from public.order_items i where i.order_id = o.id and ${itemIsOwn("i", scopeParam)})` : "o.total"} as total,
         (select coalesce(sum(i.quantity), 0)::int from public.order_items i where i.order_id = o.id${scopeParam ? ` and ${itemIsOwn("i", scopeParam)}` : ""}) as item_count,
         o.tracking_number, o.created_at, o.customer_name, o.customer_phone, o.ad_source, o.ad_medium, o.ad_campaign, o.ad_content, o.phone_key
    from public.orders o join public.wilayas w on w.code = o.wilaya_code`;

export const adminOrderRoutes = new OpenAPIHono<AppEnv>();

adminOrderRoutes.openapi(
  createRoute({
    method: "get",
    path: "/admin/orders",
    tags: ["Admin"],
    security,
    summary: "Orders, newest first, with filters",
    request: {
      query: z.object({
        locale: LocaleQuery,
        status: Status.optional(),
        wilayaCode: z.coerce.number().int().min(1).max(58).optional(),
        paymentMethod: PaymentMethod.optional(),
        paymentStatus: PaymentStatus.optional(),
        from: z.string().datetime({ offset: true }).optional(),
        to: z.string().datetime({ offset: true }).optional(),
        q: z.string().trim().max(60).optional().openapi({ description: "Order number or tracking number" }),
        limit: z.coerce.number().int().min(1).max(100).default(30),
        offset: z.coerce.number().int().min(0).default(0),
      }),
    },
    responses: { 200: json(OrderList, "OK"), ...errors },
  }),
  async (c) => {
    const f = c.req.valid("query");
    await releaseExpiredOrders(c.get("db"));
    const where: string[] = [];
    const params: unknown[] = [];
    const add = (v: unknown) => (params.push(v), `$${params.length}`);
    const scope = ownerScope(c);
    const scopeParam = scope ? add(scope) : undefined;
    if (scopeParam) where.push(orderHasOwnItem("o", scopeParam));
    if (f.status) where.push(`o.status = ${add(f.status)}`);
    if (f.wilayaCode) where.push(`o.wilaya_code = ${add(f.wilayaCode)}`);
    if (f.paymentMethod) where.push(`o.payment_method = ${add(f.paymentMethod)}`);
    if (f.paymentStatus) where.push(`o.payment_status = ${add(f.paymentStatus)}`);
    if (f.from) where.push(`o.created_at >= ${add(f.from)}`);
    if (f.to) where.push(`o.created_at < ${add(f.to)}`);
    if (f.q) {
      const digits = f.q.replace(/^#/, "");
      where.push(`(${/^\d+$/.test(digits) ? `o.order_number = ${add(digits)}::bigint or ` : ""}o.tracking_number ilike ${add(`%${f.q.replace(/[\\%_]/g, "\\$&")}%`)})`);
    }
    const w = where.length ? `where ${where.join(" and ")}` : "";
    const db = c.get("db");
    const [rows, count] = await Promise.all([
      db.query<Row>(`${baseSelect(scopeParam)} ${w} order by o.created_at desc, o.id limit ${add(f.limit)} offset ${add(f.offset)}`, params),
      db.query<{ n: number }>(`select count(*)::int as n from public.orders o ${w}`, params.slice(0, params.length - 2)),
    ]);
    const risks = await risksFor(db, rows);
    return c.json({ items: rows.map((r) => ({ ...rowOut(r, f.locale, risks), ...(scope ? { ad: null } : {}) })), total: Number(count[0]?.n ?? 0) }, 200);
  },
);

/** With `scope` (a member limited to their own products): only their lines, and totals of those lines (no shipping, discounts or ad data). */
async function loadDetail(c: { get: (k: "db") => import("../lib/db.js").Db }, id: string, locale: Locale, whatsappTrackingUrl: string | null = null, scope?: string) {
  const db = c.get("db");
  await assertOwnOrder(db, id, scope);
  const r = (await db.query<Row & { public_token: string; order_locale: Locale; subtotal: number; shipping_fee: number; discount_total: number; look_discount: number; ad_match: unknown; ad_events: AdEvents | null; look_bundles: { name: string | null; percent: number; sets: number; amount: number }[] | null; code: string | null; delivery_company: string | null; delivery_status: string | null; confirmed_at: unknown; address: string | null; commune_ar: string | null; commune_fr: string | null; daira_ar: string | null; daira_fr: string | null }>(
    `select o.id, o.order_number, o.status, o.payment_method, o.payment_status, o.delivery_type, o.wilaya_code, w.name_ar, w.name_fr, o.total,
            (select coalesce(sum(i.quantity), 0)::int from public.order_items i where i.order_id = o.id) as item_count,
            o.tracking_number, o.created_at, o.customer_name, o.customer_phone, o.ad_source, o.ad_medium, o.ad_campaign, o.ad_content, o.phone_key, o.subtotal, o.shipping_fee, o.discount_total, o.look_discount, o.look_bundles, (o.ad_match is not null) as ad_match, o.ad_events, d.code,
            o.public_token, o.locale as order_locale, o.delivery_company, o.delivery_status, o.confirmed_at, o.address, cm.name_ar as commune_ar, cm.name_fr as commune_fr, cm.daira_ar, cm.daira_fr
       from public.orders o join public.wilayas w on w.code = o.wilaya_code
       left join public.discount_codes d on d.id = o.discount_code_id
       left join public.communes cm on cm.id = o.commune_id
      where o.id = $1`,
    [id],
  ))[0];
  if (!r) throw new ApiError(404, "not_found", "Order not found");
  const items = await db.query<{ id: string; product_name: string; size: string; color: string; unit_price: number; quantity: number; line_total: number }>(
    `select i.id, i.product_name, i.size, i.color, i.unit_price, i.quantity, i.line_total from public.order_items i where i.order_id = $1${scope ? ` and ${itemIsOwn("i", "$2")}` : ""} order by i.id`,
    scope ? [id, scope] : [id],
  );
  const pending = r.status === "pending" && r.customer_phone;
  const ask = pending ? render((await loadMessages(db)).ask[r.order_locale], { name: r.customer_name, number: r.order_number, link: orderPageUrl(getEnv().WEB_ORIGIN[0], r.order_locale, Number(r.order_number), r.public_token), total: `${Number(r.total)} ${r.order_locale === "ar" ? "دج" : "DA"}` }) : "";
  const detail = {
    ...rowOut(r, locale),
    subtotal: Number(r.subtotal), shippingFee: Number(r.shipping_fee), discountTotal: Number(r.discount_total), lookDiscount: Number(r.look_discount), adEvents: adEventsOut(r.ad_match === true, r.ad_events), looks: (r.look_bundles ?? []).map((b) => ({ name: b.name ?? null, percent: Number(b.percent), sets: Number(b.sets), amount: Number(b.amount) })), discountCode: r.code,
    autoCancelAt: r.status === "pending" && r.payment_status !== "paid" ? new Date(new Date(String(iso(r.created_at))).getTime() + (await pendingHours(db)) * 3_600_000).toISOString() : null,
    deliveryCompany: r.delivery_company, deliveryStatus: r.delivery_status, carrierTrackingUrl: await carrierTrackingUrl(db, r.delivery_company, r.tracking_number), confirmedAt: iso(r.confirmed_at),
    items: items.map((i) => ({ id: i.id, name: i.product_name, size: i.size, color: i.color, unitPrice: Number(i.unit_price), quantity: Number(i.quantity), lineTotal: Number(i.line_total) })),
    customer: pending
      ? {
          name: r.customer_name!, phone: r.customer_phone!, commune: (locale === "ar" ? r.commune_ar : r.commune_fr) ?? "", daira: (locale === "ar" ? r.daira_ar : r.daira_fr) ?? null,
          address: r.address ?? "", whatsappUrl: `https://wa.me/${toWhatsappNumber(r.customer_phone!)}`, whatsappAskUrl: waLink(r.customer_phone!, ask), telUrl: `tel:${r.customer_phone}`,
        }
      : null,
    buyer: await buyerHistory(db, id),
    whatsappTrackingUrl,
  };
  if (!scope) return detail;
  const own = items.reduce((n, i) => n + Number(i.line_total), 0);
  return {
    ...detail,
    total: own, subtotal: own, itemCount: items.reduce((n, i) => n + Number(i.quantity), 0),
    shippingFee: 0, discountTotal: 0, lookDiscount: 0, looks: [], discountCode: null, ad: null, adEvents: null,
  };
}

/** WhatsApp link with the tracking number and the order page typed for the customer. Built while his phone is still in our database. */
async function trackingWhatsapp(db: import("../lib/db.js").Db, id: string, tracking: string, company: string): Promise<string | null> {
  const o = (await db.query<{ order_number: string; public_token: string; locale: "ar" | "fr" | "en"; customer_phone: string | null; customer_name: string | null }>(`select order_number, public_token, locale, customer_phone, customer_name from public.orders where id = $1 and status = 'pending'`, [id]))[0];
  if (!o?.customer_phone) return null;
  const text = render((await loadMessages(db)).tracking[o.locale], { name: o.customer_name, number: o.order_number, tracking, link: orderPageUrl(getEnv().WEB_ORIGIN[0], o.locale, Number(o.order_number), o.public_token), carrierLink: await carrierTrackingUrl(db, company, tracking) });
  return waLink(o.customer_phone, text);
}

const IdParam = z.object({ id: z.string().uuid() });
const LocaleOnly = z.object({ locale: LocaleQuery });

adminOrderRoutes.openapi(
  createRoute({ method: "get", path: "/admin/orders/{id}", tags: ["Admin"], security, summary: "One order with its items (and the customer's contact details while it is pending)", request: { params: IdParam, query: LocaleOnly }, responses: { 200: json(OrderDetail, "OK"), ...errors } }),
  async (c) => c.json(await loadDetail(c, c.req.valid("param").id, c.req.valid("query").locale, null, ownerScope(c)), 200),
);

adminOrderRoutes.openapi(
  createRoute({
    method: "post",
    path: "/admin/orders/{id}/confirm",
    tags: ["Admin"],
    security,
    summary: "Confirm a pending order. With a delivery company set up, the server sends the parcel to it and stores the tracking number; then the customer's personal data is erased. Without one, send the tracking number yourself.",
    request: { params: IdParam, query: LocaleOnly, body: body(z.object({ company: z.string().trim().min(1).max(60).default("manual"), trackingNumber: z.string().trim().min(1).max(60).optional() })) },
    responses: { 200: json(OrderDetail, "Confirmed"), 502: json(ErrorSchema, "Delivery company unavailable"), ...errors },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const b = c.req.valid("json");
    const db = c.get("db");
    if (!(await db.query(`select 1 from public.orders where id = $1`, [id])).length) throw new ApiError(404, "not_found", "Order not found");
    await assertOwnOrder(db, id, ownerScope(c));

    let company = b.company;
    let tracking = b.trackingNumber;
    let status = "created";
    if (!tracking) {
      const provider = c.get("delivery")[await getActiveProviderId(db)];
      if (!provider || provider.id === "manual") throw new ApiError(422, "tracking_required", "Enter the tracking number (no delivery company is set up)");
      if (!provider.configured()) throw new ApiError(409, "delivery_not_configured", `${provider.name} keys are not set on the server yet`);
      const o = (await db.query<{ status: string; order_number: string; delivery_type: "home" | "desk"; total: number; payment_status: string; customer_name: string | null; customer_phone: string | null; address: string | null; wilaya_fr: string; commune_fr: string | null; wilaya_code: number }>(
        `select o.wilaya_code, o.status, o.order_number, o.delivery_type, o.total, o.payment_status, o.customer_name, o.customer_phone, o.address, w.name_fr as wilaya_fr, cm.name_fr as commune_fr
           from public.orders o join public.wilayas w on w.code = o.wilaya_code left join public.communes cm on cm.id = o.commune_id where o.id = $1`,
        [id],
      ))[0]!;
      if (o.status !== "pending" || !o.customer_name) throw new ApiError(409, "conflict", "Only a pending order can be confirmed");
      const items = await db.query<{ product_name: string; size: string; color: string; quantity: number; unit_price: number }>(`select product_name, size, color, quantity, unit_price from public.order_items where order_id = $1`, [id]);
      let parcel;
      try {
        parcel = await provider.createParcel({
          orderNumber: Number(o.order_number),
          customerName: o.customer_name,
          phone: o.customer_phone!,
          address: o.address ?? "",
          wilayaName: o.wilaya_fr,
          communeName: o.commune_fr ?? "",
          deliveryType: o.delivery_type,
          amountToCollect: o.payment_status === "paid" ? 0 : Number(o.total),
          productList: items.map((i) => `${i.product_name} (${i.size}, ${i.color}) x${i.quantity}`).join(", ").slice(0, 250),
          wilayaCode: Number(o.wilaya_code),
          items: items.map((i) => ({ name: `${i.product_name} (${i.size}, ${i.color})`, quantity: i.quantity, unitPrice: Number(i.unit_price) })),
        });
      } catch (e) {
        // Log only the kind of failure, never the parcel (it holds the customer's data).
        console.error("Delivery company call failed:", (e as Error).name, scrubText((e as Error).message ?? "").slice(0, 200));
        if (e instanceof DeliveryError && e.timedOut)
          throw new ApiError(504, "delivery_timeout", `${provider.name} did not answer in time. Check its dashboard before trying again: the parcel may already be there.`);
        throw new ApiError(502, "delivery_failed", `${provider.name} did not accept the parcel. Check the customer's address or try again.`);
      }
      company = provider.id;
      tracking = parcel.trackingNumber;
      status = parcel.status;
      const trackingUrl = await trackingWhatsapp(db, id, tracking, company);
      try {
        await db.query(`select public.confirm_order($1, $2, $3, $4)`, [id, company, tracking, status]);
      } catch (e) {
        // The parcel exists at the company but we could not save it: cancel it so nothing is shipped twice.
        await provider.cancelParcel(tracking).catch(() => undefined);
        throw e;
      }
      await sendPurchase(db, id, "confirmed");
      return c.json(await loadDetail(c, id, c.req.valid("query").locale, trackingUrl, ownerScope(c)), 200);
    }
    // Manual tracking number: saved and personal data erased atomically in the database function.
    const trackingUrl = await trackingWhatsapp(db, id, tracking, company);
    await db.query(`select public.confirm_order($1, $2, $3, $4)`, [id, company, tracking, status]);
    await sendPurchase(db, id, "confirmed");
    return c.json(await loadDetail(c, id, c.req.valid("query").locale, trackingUrl, ownerScope(c)), 200);
  },
);

const FLOW: Record<string, string[]> = { shipped: ["confirmed"], delivered: ["shipped"], returned: ["shipped", "delivered"], cancelled: ["pending", "confirmed"] };

adminOrderRoutes.openapi(
  createRoute({
    method: "post",
    path: "/admin/orders/{id}/status",
    tags: ["Admin"],
    security,
    summary: "Move an order forward: confirmed → shipped → delivered / returned (the goods go back to stock unless the profit settings say returned goods are lost), or cancel (restores the stock)",
    request: { params: IdParam, query: LocaleOnly, body: body(z.object({ status: z.enum(["shipped", "delivered", "returned", "cancelled"]) })) },
    responses: { 200: json(OrderDetail, "Updated"), ...errors },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const { status } = c.req.valid("json");
    const db = c.get("db");
    await assertOwnOrder(db, id, ownerScope(c));
    await db.tx(async (q) => {
      const cur = (await q.query<{ status: string }>(`select status from public.orders where id = $1 for update`, [id]))[0];
      if (!cur) throw new ApiError(404, "not_found", "Order not found");
      if (!FLOW[status]!.includes(cur.status)) throw new ApiError(409, "invalid_transition", `An order that is ${cur.status} cannot become ${status}`);
      if (status === "cancelled") {
        await q.query(`select public.cancel_order($1)`, [id]);
      } else {
        await moveOrder(q, id, status as "shipped" | "delivered" | "returned", FLOW[status]!);
      }
    });
    if (status === "delivered") await sendPurchase(db, id, "delivered");
    return c.json(await loadDetail(c, id, c.req.valid("query").locale, null, ownerScope(c)), 200);
  },
);

adminOrderRoutes.openapi(
  createRoute({
    method: "delete",
    path: "/admin/orders/{id}",
    tags: ["Admin"],
    security,
    summary: "Delete an order for good (owner's choice). A pending or confirmed order first gives its stock back; a used discount code gets its use back. Nothing is sent to the delivery company.",
    request: { params: IdParam },
    responses: { 200: json(z.object({ ok: z.literal(true), stockRestored: z.boolean() }).openapi("OrderDeleted"), "Deleted"), ...errors },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const stockRestored = await c.get("db").tx(async (q) => {
      const cur = (await q.query<{ status: string; discount_code_id: string | null }>(`select status, discount_code_id from public.orders where id = $1 for update`, [id]))[0];
      if (!cur) throw new ApiError(404, "not_found", "Order not found");
      const restore = cur.status === "pending" || cur.status === "confirmed";
      if (restore) await q.query(`select public.cancel_order($1)`, [id]);
      if (cur.discount_code_id) await q.query(`update public.discount_codes set used_count = greatest(used_count - 1, 0) where id = $1`, [cur.discount_code_id]);
      await q.query(`delete from public.orders where id = $1`, [id]);
      return restore;
    });
    return c.json({ ok: true as const, stockRestored }, 200);
  },
);

// ---------------------------------------------------------------------------
// Statistics for the dashboard overview
// ---------------------------------------------------------------------------
const Overview = z
  .object({
    newOrdersToday: z.number().int(),
    revenue: z.object({ today: z.number().int(), week: z.number().int(), month: z.number().int() }),
    revenueLast7Days: z.array(z.number().int()),
    ordersByStatus: z.object({ pending: z.number().int(), confirmed: z.number().int(), shipped: z.number().int(), delivered: z.number().int(), cancelled: z.number().int(), returned: z.number().int() }),
    topProducts: z.array(z.object({ id: z.string(), name: z.string(), image: z.string(), unitsSold: z.number().int(), revenue: z.number().int() })),
    lowStock: z.array(z.object({ variantId: z.string(), productName: z.string(), size: z.string(), color: z.string(), stock: z.number().int(), image: z.string() })),
  })
  .openapi("AdminOverview");

adminOrderRoutes.openapi(
  createRoute({
    method: "get", path: "/admin/stats/overview", tags: ["Admin"], security,
    summary: "Dashboard numbers (days are counted in Algeria time). Revenue ignores cancelled and returned orders.",
    request: {
      query: LocaleOnly.extend({
        include: z.string().max(40).optional().openapi({ description: "Comma list of the lists to compute: `topProducts`, `lowStock`. Omitted = both (old behaviour); empty = none (they come back as [])." }),
      }),
    },
    responses: { 200: json(Overview, "OK"), ...errors },
  }),
  async (c) => {
    const { locale, include } = c.req.valid("query");
    const wanted = include === undefined ? null : new Set(include.split(",").map((x) => x.trim()));
    const want = (k: string) => wanted === null || wanted.has(k);
    const db = c.get("db");
    await releaseExpiredOrders(db);
    const TZ = "Africa/Algiers";
    const day = `date_trunc('day', now() at time zone '${TZ}') at time zone '${TZ}'`;
    const live = `o.status not in ('cancelled', 'returned')`;
    // A member limited to their own products: only orders holding one of them, counted at the value of their own lines.
    const scope = ownerScope(c);
    const args = scope ? [scope] : [];
    const src = scope
      ? `(select o.id, o.status, o.created_at, (select coalesce(sum(i.line_total), 0) from public.order_items i where i.order_id = o.id and ${itemIsOwn("i", "$1")}) as total
            from public.orders o where ${orderHasOwnItem("o", "$1")}) o`
      : "public.orders o";
    const [totals, daily, byStatus, top, low] = await Promise.all([
      db.query<{ new_today: number; today: number; week: number; month: number }>(
        `select count(*) filter (where o.created_at >= ${day})::int as new_today,
                coalesce(sum(o.total) filter (where ${live} and o.created_at >= ${day}), 0)::int as today,
                coalesce(sum(o.total) filter (where ${live} and o.created_at >= ${day} - interval '6 days'), 0)::int as week,
                coalesce(sum(o.total) filter (where ${live} and o.created_at >= date_trunc('month', now() at time zone '${TZ}') at time zone '${TZ}'), 0)::int as month
           from ${src}`,
        args,
      ),
      db.query<{ total: number }>(
        `select coalesce(sum(o.total) filter (where ${live}), 0)::int as total
           from generate_series(6, 0, -1) as g(n)
           left join ${src} on o.created_at >= ${day} - make_interval(days => g.n) and o.created_at < ${day} - make_interval(days => g.n) + interval '1 day'
          group by g.n order by g.n desc`,
        args,
      ),
      db.query<{ status: string; n: number }>(`select o.status, count(*)::int as n from ${src} group by o.status`, args),
      want("topProducts") ? topProductsQuery(db, 5, scope) : Promise.resolve([]),
      want("lowStock")
        ? db.query<{ id: string; name: unknown; size: string; color: string; stock: number; image_path: string | null }>(
            `select v.id, p.name, v.size, v.color, v.stock, img.path as image_path
               from public.product_variants v join public.products p on p.id = v.product_id and p.is_published
               left join lateral (select path from public.product_images where product_id = p.id order by sort_order, id limit 1) img on true
              where v.stock <= ${LOW_STOCK}${scope ? " and p.owner_id = $1" : ""} order by v.stock, p.name->>'ar' limit 8`,
            args,
          )
        : Promise.resolve([]),
    ]);
    const t = totals[0]!;
    const counts = Object.fromEntries(byStatus.map((r) => [r.status, Number(r.n)]));
    const statuses = ["pending", "confirmed", "shipped", "delivered", "cancelled", "returned"] as const;
    return c.json(
      {
        newOrdersToday: Number(t.new_today),
        revenue: { today: Number(t.today), week: Number(t.week), month: Number(t.month) },
        revenueLast7Days: daily.map((d) => Number(d.total)),
        ordersByStatus: Object.fromEntries(statuses.map((s) => [s, counts[s] ?? 0])) as Record<(typeof statuses)[number], number>,
        topProducts: top.map((p) => ({ id: p.id, name: pick(p.name, locale), image: imageUrl(p.image_path) ?? "", unitsSold: Number(p.units), revenue: Number(p.revenue) })),
        lowStock: low.map((v) => ({ variantId: v.id, productName: pick(v.name, locale), size: v.size, color: v.color, stock: Number(v.stock), image: imageUrl(v.image_path) ?? "" })),
      },
      200,
    );
  },
);

const LOW_STOCK = 3;
type Db = AppEnv["Variables"]["db"];

/** Best sellers of the last 30 days (by units), live orders only. */
function topProductsQuery(db: Db, limit: number, scope?: string) {
  return db.query<{ id: string; name: unknown; image_path: string | null; units: number; revenue: number }>(
    `select p.id, p.name, img.path as image_path, sum(i.quantity)::int as units, sum(i.line_total)::int as revenue
       from public.order_items i
       join public.orders o on o.id = i.order_id and o.status not in ('cancelled', 'returned') and o.created_at >= now() - interval '30 days'
       join public.product_variants v on v.id = i.variant_id join public.products p on p.id = v.product_id${scope ? " and p.owner_id = $1" : ""}
       left join lateral (select path from public.product_images where product_id = p.id order by sort_order, id limit 1) img on true
      group by p.id, p.name, img.path order by units desc, revenue desc limit ${Number(limit)}`,
    scope ? [scope] : [],
  );
}

const TopProduct = z.object({ id: z.string(), name: z.string(), image: z.string(), unitsSold: z.number().int(), revenue: z.number().int() }).openapi("AdminTopProduct");

adminOrderRoutes.openapi(
  createRoute({
    method: "get", path: "/admin/stats/top-products", tags: ["Admin"], security,
    summary: "Best sellers of the last 30 days (loaded only when the owner opens the section)",
    request: { query: LocaleOnly.extend({ limit: z.coerce.number().int().min(1).max(20).default(5) }) },
    responses: { 200: json(z.array(TopProduct), "OK"), ...errors },
  }),
  async (c) => {
    const { locale, limit } = c.req.valid("query");
    const rows = await topProductsQuery(c.get("db"), limit, ownerScope(c));
    return c.json(rows.map((p) => ({ id: p.id, name: pick(p.name, locale), image: imageUrl(p.image_path) ?? "", unitsSold: Number(p.units), revenue: Number(p.revenue) })), 200);
  },
);

const LowStockProduct = z
  .object({ productId: z.string(), name: z.string(), image: z.string(), lowVariants: z.number().int(), soldOutVariants: z.number().int(), minStock: z.number().int() })
  .openapi("AdminLowStockProduct");

adminOrderRoutes.openapi(
  createRoute({
    method: "get", path: "/admin/stats/low-stock", tags: ["Admin"], security,
    summary: `Published products with at least one variant at ${LOW_STOCK} pieces or fewer — names only, one row per product (tap one to see its stock)`,
    request: { query: LocaleOnly.extend({ limit: z.coerce.number().int().min(1).max(100).default(30) }) },
    responses: { 200: json(z.array(LowStockProduct), "OK"), ...errors },
  }),
  async (c) => {
    const { locale, limit } = c.req.valid("query");
    const rows = await c.get("db").query<{ id: string; name: unknown; image_path: string | null; low: number; out: number; min: number }>(
      `select p.id, p.name, img.path as image_path,
              count(*)::int as low, count(*) filter (where v.stock = 0)::int as out, min(v.stock)::int as min
         from public.product_variants v join public.products p on p.id = v.product_id and p.is_published
         left join lateral (select path from public.product_images where product_id = p.id order by sort_order, id limit 1) img on true
        where v.stock <= ${LOW_STOCK} and ($2::text is null or p.owner_id = $2)
        group by p.id, p.name, img.path order by min(v.stock), count(*) desc, p.name->>'ar' limit $1`,
      [limit, ownerScope(c) ?? null],
    );
    return c.json(rows.map((r) => ({ productId: r.id, name: pick(r.name, locale), image: imageUrl(r.image_path) ?? "", lowVariants: Number(r.low), soldOutVariants: Number(r.out), minStock: Number(r.min) })), 200);
  },
);

adminOrderRoutes.openapi(
  createRoute({
    method: "get", path: "/admin/stats/low-stock/{productId}", tags: ["Admin"], security,
    summary: "Stock left of one product, per color and size (every variant, sizes in order)",
    request: { params: z.object({ productId: z.string().uuid() }) },
    responses: { 200: json(z.array(z.object({ variantId: z.string(), color: z.string(), size: z.string(), stock: z.number().int() }).openapi("AdminStockLeft")), "OK"), ...errors },
  }),
  async (c) => {
    const { productId } = c.req.valid("param");
    await assertOwnProduct(c.get("db"), productId, ownerScope(c));
    const rows = await c.get("db").query<{ id: string; color: string; size: string; stock: number }>(
      `select v.id, v.color, v.size, v.stock from public.product_variants v where v.product_id = $1
        order by lower(v.color), coalesce(array_position(array['XXS','XS','S','M','L','XL','XXL','XXXL'], v.size), 100), v.size`,
      [productId],
    );
    if (rows.length === 0) throw new ApiError(404, "not_found", "Product not found");
    return c.json(rows.map((r) => ({ variantId: r.id, color: r.color, size: r.size, stock: Number(r.stock) })), 200);
  },
);

// ---------------------------------------------------------------------------
// Notifications: new-order events
// ---------------------------------------------------------------------------
const EventsOut = z
  .object({
    unreadCount: z.number().int(),
    items: z.array(z.object({ id: z.number().int(), type: z.string(), orderId: z.string().nullable(), orderNumber: z.number().int().nullable(), total: z.number().int().nullable(), createdAt: z.string(), read: z.boolean() })),
  })
  .openapi("AdminEvents");

adminOrderRoutes.openapi(
  createRoute({ method: "get", path: "/admin/events", tags: ["Admin"], security, summary: "Latest notifications (new orders) and the unread count", responses: { 200: json(EventsOut, "OK"), ...errors } }),
  async (c) => {
    const db = c.get("db");
    // A member limited to their own products: only orders holding one of them, without the order total.
    const scope = ownerScope(c);
    const only = scope ? `where exists (select 1 from public.orders o where o.id = e.order_id and ${orderHasOwnItem("o", "$1")})` : "";
    const args = scope ? [scope] : [];
    const [rows, unread] = await Promise.all([
      db.query<{ id: string; type: string; order_id: string | null; payload: { order_number?: number; total?: number }; created_at: unknown; read_at: unknown }>(
        `select e.id, e.type, e.order_id, e.payload, e.created_at, e.read_at from public.admin_events e ${only} order by e.id desc limit 30`,
        args,
      ),
      db.query<{ n: number }>(`select count(*)::int as n from public.admin_events e ${only ? `${only} and` : "where"} e.read_at is null`, args),
    ]);
    return c.json(
      { unreadCount: Number(unread[0]?.n ?? 0), items: rows.map((e) => ({ id: Number(e.id), type: e.type, orderId: e.order_id, orderNumber: e.payload.order_number ?? null, total: scope ? null : (e.payload.total ?? null), createdAt: iso(e.created_at)!, read: Boolean(e.read_at) })) },
      200,
    );
  },
);

adminOrderRoutes.openapi(
  createRoute({ method: "post", path: "/admin/events/read", tags: ["Admin"], security, summary: "Mark all notifications as read", responses: { 200: json(z.object({ ok: z.literal(true) }), "OK"), ...errors } }),
  async (c) => {
    const scope = ownerScope(c);
    if (scope) await c.get("db").query(`update public.admin_events e set read_at = now() where e.read_at is null and exists (select 1 from public.orders o where o.id = e.order_id and ${orderHasOwnItem("o", "$1")})`, [scope]);
    else await c.get("db").query(`update public.admin_events set read_at = now() where read_at is null`);
    return c.json({ ok: true as const }, 200);
  },
);

const OrderSettings = z.object({
  pendingHours: z.number().int().min(MIN_PENDING_HOURS).max(MAX_PENDING_HOURS).openapi({ description: "A pending order not confirmed (or cancelled) within this many hours is cancelled by itself: stock back, personal data erased. Paid card orders are never cancelled this way." }),
}).openapi("OrderSettings");

adminOrderRoutes.openapi(
  createRoute({ method: "get", path: "/admin/order-settings", tags: ["Admin"], security, summary: "How long a pending order waits before it is cancelled by itself", responses: { 200: json(OrderSettings, "OK"), ...errors } }),
  async (c) => c.json({ pendingHours: await pendingHours(c.get("db")) }, 200),
);

adminOrderRoutes.openapi(
  createRoute({
    method: "put", path: "/admin/order-settings", tags: ["Admin"], security,
    summary: "Change the delay (1 hour to 30 days); orders already older than the new delay are cancelled at once",
    request: { body: body(OrderSettings) },
    responses: { 200: json(OrderSettings, "Saved"), ...errors },
  }),
  async (c) => {
    const v = c.req.valid("json");
    const db = c.get("db");
    await db.query(
      `insert into public.site_settings (key, value) values ('pending_orders', $1::jsonb) on conflict (key) do update set value = excluded.value`,
      [JSON.stringify({ hours: v.pendingHours })],
    );
    resetExpiryClock();
    await releaseExpiredOrders(db);
    return c.json({ pendingHours: v.pendingHours }, 200);
  },
);
