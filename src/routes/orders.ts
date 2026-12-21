import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { hit, LIMITS } from "../lib/rate-limit.js";
import { ApiError, ErrorSchema } from "../lib/errors.js";
import { LocaleQuery } from "../lib/i18n.js";
import { optionalUserId } from "../lib/auth.js";
import { AttributionSchema, cleanAttribution } from "../lib/attribution.js";
import { getSetting } from "../lib/catalog.js";
import { AdMatchInput, sendPurchase, trustedClientUa } from "../lib/ad-events.js";
import { notifyTeam } from "../lib/push.js";
import { ipKey, phoneKey, trustedClientIp, limitIp } from "../lib/fingerprint.js";
import { carrierTrackingUrl } from "../lib/delivery/index.js";
import { attemptKey, computeQuote, createOrder, normalizePhone } from "../lib/orders.js";
import { syncTracking } from "../lib/tracking.js";
import { releaseExpiredOrders } from "../lib/pending-orders.js";
import { loadMessages, render, waLink } from "../lib/whatsapp.js";
import type { AppEnv } from "../lib/types.js";
import { pingStorefrontLater } from "../lib/storefront-refresh.js";
import { imageUrl } from "../lib/media.js";
import { reviewSettings } from "../lib/reviews.js";

const json = <T extends z.ZodTypeAny>(schema: T, description: string) => ({ description, content: { "application/json": { schema } } });
const body = <T extends z.ZodTypeAny>(schema: T) => ({ required: true, content: { "application/json": { schema } } });
const errs = { 502: json(ErrorSchema, "Payment provider unavailable"), 409: json(ErrorSchema, "Out of stock"), 422: json(ErrorSchema, "Invalid order"), 429: json(ErrorSchema, "Too many orders") };

const ItemInput = z.object({ variantId: z.string().uuid(), quantity: z.number().int().min(1).max(10) });
const PricingInput = z.object({
  items: z.array(ItemInput).min(1).max(20),
  wilayaCode: z.number().int().min(1).max(58),
  deliveryType: z.enum(["home", "desk"]),
  /** Optional promo code (case-insensitive). */
  discountCode: z.string().trim().max(32).nullish(),
  /** Language of the look names in the answer (default ar). */
  locale: LocaleQuery.optional(),
});

const LookBundleSchema = z
  .object({ id: z.string().uuid(), name: z.string().nullable(), percent: z.number().int(), sets: z.number().int(), amount: z.number().int() })
  .openapi("LookBundle");

const QuoteSchema = z
  .object({
    items: z.array(z.object({ variantId: z.string().uuid(), productSlug: z.string(), name: z.string(), size: z.string(), color: z.string(), unitPrice: z.number().int(), quantity: z.number().int(), lineTotal: z.number().int() })),
    subtotal: z.number().int(),
    shippingFee: z.number().int(),
    freeShipping: z.boolean(),
    /** Promo code + look discount. */
    discountTotal: z.number().int(),
    /** Promo code discount (null when the look discount was bigger: the two are never combined). */
    discount: z.object({ code: z.string(), amount: z.number().int() }).nullable(),
    /** Complete looks in the cart (every piece of the look, any size/color) and what each takes off. */
    looks: z.array(LookBundleSchema),
    lookDiscount: z.number().int(),
    /** A valid promo code was entered but set aside because the look discount is bigger. */
    discountCodeIgnored: z.boolean(),
    total: z.number().int(),
  })
  .openapi("OrderQuote");

const CreateOrderBody = PricingInput.extend({
  customer: z.object({
    name: z.string().trim().min(2).max(80),
    phone: z.string().trim().min(8).max(20),
    communeId: z.number().int(),
    address: z.string().trim().min(5).max(250),
  }),
  /** "cod" = cash on delivery; "chargily" = CIB / Edahabia card payment (only when `GET /payments/methods` says it is available). */
  paymentMethod: z.enum(["cod", "chargily"]).default("cod"),
  /** Ad cookies and click ids for the Meta / TikTok server APIs (only used when `consent` is true). */
  adMatch: AdMatchInput.optional(),
  /** Language of the payment page and of the page the customer returns to. */
  locale: LocaleQuery.default("ar"),
  /** Which ad the customer came from (UTM tags kept by the storefront). Optional; never trusted for prices. */
  attribution: AttributionSchema.optional(),
}).openapi("CreateOrderBody");

const OrderCreated = z
  .object({
    orderNumber: z.number().int(),
    /** Secret needed to open the order page (GET /orders/{orderNumber}?token=). */
    token: z.string().uuid(),
    status: z.literal("pending"),
    paymentMethod: z.enum(["cod", "chargily"]),
    /** Card payments only: send the customer here to pay. */
    checkoutUrl: z.string().nullable(),
    subtotal: z.number().int(),
    shippingFee: z.number().int(),
    discountTotal: z.number().int(),
    total: z.number().int(),
  })
  .openapi("OrderCreated");

const OrderView = z
  .object({
    orderNumber: z.number().int(),
    status: z.enum(["pending", "confirmed", "shipped", "delivered", "cancelled", "returned"]),
    paymentMethod: z.enum(["cod", "chargily"]),
    paymentStatus: z.enum(["unpaid", "pending", "paid", "failed", "refunded"]),
    deliveryType: z.enum(["home", "desk"]),
    wilaya: z.string(),
    subtotal: z.number().int(),
    shippingFee: z.number().int(),
    discountTotal: z.number().int(),
    /** Part of discountTotal that comes from complete looks. */
    lookDiscount: z.number().int(),
    total: z.number().int(),
    trackingNumber: z.string().nullable(),
    /** The delivery company's own status text for the parcel (as it reports it), when known. */
    deliveryStatus: z.string().nullable(),
    /** The delivery company's own tracking page for this parcel (the owner sets the link in the dashboard), or null. */
    carrierTrackingUrl: z.string().nullable(),
    /** WhatsApp link to the store with "I confirm my order #N" already typed (null when the store has no WhatsApp number). */
    whatsappConfirmUrl: z.string().nullable(),
    createdAt: z.string(),
    /** The order is delivered and the store takes reviews: each item can be rated once (POST /orders/{n}/reviews). */
    canReview: z.boolean(),
    items: z.array(
      z.object({
        id: z.string().uuid(),
        name: z.string(), size: z.string(), color: z.string(), unitPrice: z.number().int(), quantity: z.number().int(), lineTotal: z.number().int(),
        /** Product page of this piece (null when the product was removed or hidden). */
        productSlug: z.string().nullable(),
        image: z.string().nullable(),
        /** The customer's review of this piece, once written. */
        review: z.object({ rating: z.number().int(), status: z.enum(["pending", "published", "hidden"]) }).nullable(),
      }),
    ),
  })
  .openapi("OrderView");

export const orderRoutes = new OpenAPIHono<AppEnv>();

const toQuote = (q: Awaited<ReturnType<typeof computeQuote>>) => ({
  items: q.lines,
  subtotal: q.subtotal,
  shippingFee: q.shippingFee,
  freeShipping: q.freeShipping,
  discountTotal: q.discountTotal,
  discount: q.discount ? { code: q.discount.code, amount: q.discount.amount } : null,
  looks: q.looks,
  lookDiscount: q.lookDiscount,
  discountCodeIgnored: q.discountCodeIgnored,
  total: q.total,
});

orderRoutes.openapi(
  createRoute({
    method: "post",
    path: "/orders/quote",
    tags: ["Orders"],
    summary: "Price a cart on the server (items, shipping, promo code) without creating an order",
    request: { body: body(PricingInput) },
    responses: { 200: json(QuoteSchema, "OK"), ...errs },
  }),
  async (c) => {
    await hit(c.get("db"), LIMITS.quote(limitIp(c.req.raw.headers)));
    await releaseExpiredOrders(c.get("db"));
    return c.json(toQuote(await computeQuote(c.get("db"), c.req.valid("json"))), 200);
  },
);

orderRoutes.openapi(
  createRoute({
    method: "post",
    path: "/orders",
    tags: ["Orders"],
    summary: "Place an order (cash on delivery or card). Prices, shipping and stock are checked and applied by the server.",
    request: {
      body: body(CreateOrderBody),
      headers: z.object({
        /** One random value per checkout attempt (e.g. a UUID). Sending the same order again with the same key (double tap, retry
         *  on a weak connection) returns the order already placed instead of creating a second one (kept 24 h). */
        "idempotency-key": z.string().regex(/^[A-Za-z0-9_-]{8,100}$/).optional(),
      }),
    },
    responses: { 200: json(OrderCreated, "Order placed (or the same order again for a repeated Idempotency-Key)"), ...errs },
  }),
  async (c) => {
    const b = c.req.valid("json");
    const db = c.get("db");
    const sentKey = c.req.valid("header")["idempotency-key"] ?? null;
    // Stored as a one-way hash of the key AND the phone: the same key sent with another phone number never answers with
    // somebody else's order (nor its secret token), whoever guessed or copied the key.
    const key = sentKey ? attemptKey(sentKey, b.customer.phone) : null;
    // Same checkout attempt sent again: answer with the order already placed (nothing is reserved or charged twice).
    const replay = async () => {
      if (!key) return null;
      const o = (
        await db.query<{ order_number: string; public_token: string; payment_method: "cod" | "chargily"; checkout_url: string | null; subtotal: number; shipping_fee: number; discount_total: number; total: number }>(
          `select order_number, public_token, payment_method, checkout_url, subtotal, shipping_fee, discount_total, total
             from public.orders where idempotency_key = $1 and created_at > now() - interval '1 day'`,
          [key],
        )
      )[0];
      return o
        ? { orderNumber: Number(o.order_number), token: o.public_token, status: "pending" as const, paymentMethod: o.payment_method, checkoutUrl: o.checkout_url, subtotal: Number(o.subtotal), shippingFee: Number(o.shipping_fee), discountTotal: Number(o.discount_total), total: Number(o.total) }
        : null;
    };
    const again = await replay();
    if (again) return c.json(again, 200);
    // Per-address limit (the per-phone one in createOrder is easy to dodge with made-up numbers).
    await hit(db, LIMITS.order(limitIp(c.req.raw.headers)));
    // Pieces held by orders nobody confirmed in time go back on sale before this order takes its stock.
    await releaseExpiredOrders(db);
    const pay = c.get("payment");
    if (b.paymentMethod === "chargily" && !pay.configured()) throw new ApiError(422, "payment_unavailable", "Card payment is not available right now");
    const customerId = await optionalUserId(c.req.header("authorization"), db);
    const headers = { get: (n: string) => c.req.header(n) };
    const clientIp = trustedClientIp(headers);
    let r: Awaited<ReturnType<typeof createOrder>>;
    try {
      r = await createOrder(db, { customerId, items: b.items, wilayaCode: b.wilayaCode, deliveryType: b.deliveryType, discountCode: b.discountCode, customer: b.customer, paymentMethod: b.paymentMethod, locale: b.locale, attribution: cleanAttribution(b.attribution), ipKey: ipKey(clientIp), adMatch: b.adMatch, client: { ip: clientIp, ua: trustedClientUa(headers) }, idempotencyKey: key });
    } catch (e) {
      // Two copies of the same attempt arrived at the same moment: the second one answers with the first one's order.
      const pg = e as { code?: string; message?: string; constraint?: string; constraint_name?: string };
      if (pg.code === "23505" && /idempotency/.test(`${pg.constraint ?? ""}${pg.constraint_name ?? ""}${pg.message ?? ""}`)) {
        const first = await replay();
        if (first) return c.json(first, 200);
      }
      throw e;
    }
    let checkoutUrl: string | null = null;
    if (b.paymentMethod === "chargily") {
      try {
        const co = await pay.createCheckout({ orderNumber: r.orderNumber, amount: r.quote.total, token: r.token, locale: b.locale });
        await db.query(`update public.orders set payment_ref = $2, checkout_url = $3 where order_number = $1`, [r.orderNumber, co.ref, co.checkoutUrl]);
        checkoutUrl = co.checkoutUrl;
      } catch (e) {
        // The customer cannot pay: give the stock back and cancel the order so nothing stays reserved.
        console.error("Checkout creation failed:", (e as Error).name);
        await db.query(`select public.cancel_order((select id from public.orders where order_number = $1))`, [r.orderNumber]);
        // Free the key so the customer can try again from the same checkout page.
        await db.query(`update public.orders set idempotency_key = null where order_number = $1`, [r.orderNumber]);
        throw new ApiError(502, "payment_failed", "Could not start the card payment. Please try again or choose cash on delivery.");
      }
    }
    // The pieces it took are no longer on sale: the storefront (which keeps its pages for an hour) shows it at once.
    void pingStorefrontLater();
    // Purchase sent to the ad platforms now when the owner chose "when the order is placed" (never blocks the order).
    await sendPurchase(db, r.orderId, "placed");
    // Notification on the phones of the team members who handle orders (no customer data in it).
    const units = b.items.reduce((n, i) => n + i.quantity, 0);
    const fmt = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
    await notifyTeam(
      db,
      c.get("push"),
      // A member limited to their own products sees only their pieces and their amount.
      (l, own) => {
        const n = own?.units ?? units;
        const amount = fmt(own?.amount ?? r.quote.total);
        return l === "fr"
          ? { title: `Nouvelle commande #${r.orderNumber}`, body: `${n} article${n > 1 ? "s" : ""} · ${amount} DA${b.paymentMethod === "chargily" ? " · carte" : ""}`, url: `/orders/${r.orderId}`, tag: `order-${r.orderNumber}` }
          : { title: `طلب جديد #${r.orderNumber}`, body: `${n} قطعة · ${amount} دج${b.paymentMethod === "chargily" ? " · بطاقة" : ""}`, url: `/orders/${r.orderId}`, tag: `order-${r.orderNumber}` };
      },
      { permission: "orders", orderId: r.orderId },
    );
    return c.json(
      { orderNumber: r.orderNumber, token: r.token, status: "pending" as const, paymentMethod: b.paymentMethod, checkoutUrl, subtotal: r.quote.subtotal, shippingFee: r.quote.shippingFee, discountTotal: r.quote.discountTotal, total: r.quote.total },
      200,
    );
  },
);

orderRoutes.openapi(
  createRoute({
    method: "post",
    path: "/orders/lookup",
    tags: ["Orders"],
    summary: "Find one's own order by order number + the phone used at checkout (for guests who lost the link). Returns the secret token of the order page.",
    request: { body: body(z.object({ orderNumber: z.number().int().positive(), phone: z.string().trim().min(6).max(20) })) },
    responses: {
      200: json(z.object({ orderNumber: z.number().int(), token: z.string().uuid() }).openapi("OrderLookup"), "Found"),
      404: json(ErrorSchema, "No order with this number and phone"),
      422: json(ErrorSchema, "Invalid phone"),
      429: json(ErrorSchema, "Too many attempts"),
    },
  }),
  async (c) => {
    const { orderNumber, phone: raw } = c.req.valid("json");
    const db = c.get("db");
    await hit(db, LIMITS.lookup(orderNumber, limitIp(c.req.raw.headers)));
    const phone = normalizePhone(raw);
    if (!phone) throw new ApiError(422, "invalid_phone", "Invalid phone number");
    // The phone itself is erased once the order is confirmed; its one-way fingerprint stays, so both are checked.
    const key = phoneKey(phone);
    const o = (
      await db.query<{ public_token: string }>(
        `select public_token from public.orders
          where order_number = $1 and ((phone_key is not null and phone_key = $2) or (customer_phone is not null and customer_phone = $3))`,
        [orderNumber, key, phone],
      )
    )[0];
    // Same answer whether the number does not exist or the phone does not match.
    if (!o) throw new ApiError(404, "order_not_found", "No order with this number and phone");
    return c.json({ orderNumber, token: o.public_token }, 200);
  },
);

orderRoutes.openapi(
  createRoute({
    method: "get",
    path: "/orders/{orderNumber}",
    tags: ["Orders"],
    summary: "A customer's own order (needs the secret token). Never contains name, phone or address.",
    request: { params: z.object({ orderNumber: z.coerce.number().int().positive() }), query: z.object({ token: z.string().uuid(), locale: LocaleQuery }) },
    responses: { 200: json(OrderView, "OK"), 404: json(ErrorSchema, "Not found") },
  }),
  async (c) => {
    const { orderNumber } = c.req.valid("param");
    const { token, locale } = c.req.valid("query");
    const db = c.get("db");
    // Keep the parcel status fresh without a visit to the company for every page view: ask at most every 30 minutes.
    const stale = (
      await db.query<{ id: string; status: string; delivery_company: string | null; tracking_number: string | null }>(
        `select id, status, delivery_company, tracking_number from public.orders
          where order_number = $1 and public_token = $2 and status in ('confirmed', 'shipped') and tracking_number is not null
            and delivery_company is not null and delivery_company <> 'manual' and (tracking_checked_at is null or tracking_checked_at < now() - interval '30 minutes')`,
        [orderNumber, token],
      )
    )[0];
    if (stale) {
      await Promise.race([syncTracking(db, c.get("delivery"), stale).catch(() => null), new Promise((r) => setTimeout(r, 4000))]);
    }
    const o = (
      await db.query<{ id: string; order_number: string; status: "pending"; payment_method: "cod"; payment_status: "unpaid"; delivery_type: "home"; name_ar: string; name_fr: string; subtotal: number; shipping_fee: number; discount_total: number; look_discount: number; total: number; tracking_number: string | null; delivery_status: string | null; delivery_company: string | null; created_at: unknown }>(
        `select o.id, o.order_number, o.status, o.payment_method, o.payment_status, o.delivery_type, w.name_ar, w.name_fr,
                o.subtotal, o.shipping_fee, o.discount_total, o.look_discount, o.total, o.tracking_number, o.delivery_status, o.delivery_company, o.created_at
           from public.orders o join public.wilayas w on w.code = o.wilaya_code
          where o.order_number = $1 and o.public_token = $2`,
        [orderNumber, token],
      )
    )[0];
    if (!o) throw new ApiError(404, "not_found", "Order not found");
    const [items, reviews] = await Promise.all([
      db.query<{ id: string; product_name: string; size: string; color: string; unit_price: number; quantity: number; line_total: number; slug: string | null; image: string | null; rating: number | null; review_status: "pending" | "published" | "hidden" | null }>(
        `select i.id, i.product_name, i.size, i.color, i.unit_price, i.quantity, i.line_total, p.slug,
                (select im.path from public.product_images im where im.product_id = p.id
                  order by (lower(coalesce(im.color, '')) = lower(i.color)) desc, im.sort_order, im.id limit 1) as image,
                r.rating, r.status as review_status
           from public.order_items i
           left join public.product_variants v on v.id = i.variant_id
           left join public.products p on p.id = v.product_id and p.is_published
           left join public.reviews r on r.order_item_id = i.id
          where i.order_id = $1 order by i.id`,
        [o.id],
      ),
      reviewSettings(db),
    ]);
    const storeWa = ((await getSetting(db, "store_info")) as { whatsapp?: string } | null)?.whatsapp?.trim();
    const confirmText = render((await loadMessages(db)).confirm[locale], { number: o.order_number });
    return c.json(
      {
        whatsappConfirmUrl: storeWa && o.status === "pending" ? waLink(storeWa, confirmText) : null,
        deliveryStatus: o.delivery_status,
        carrierTrackingUrl: await carrierTrackingUrl(db, o.delivery_company, o.tracking_number),
        orderNumber: Number(o.order_number), status: o.status, paymentMethod: o.payment_method, paymentStatus: o.payment_status, deliveryType: o.delivery_type,
        wilaya: locale === "ar" ? o.name_ar : o.name_fr, subtotal: Number(o.subtotal), shippingFee: Number(o.shipping_fee), discountTotal: Number(o.discount_total), lookDiscount: Number(o.look_discount), total: Number(o.total),
        trackingNumber: o.tracking_number, createdAt: new Date(o.created_at as string).toISOString(),
        canReview: reviews.enabled && (o.status as string) === "delivered",
        items: items.map((i) => ({
          id: i.id, name: i.product_name, size: i.size, color: i.color, unitPrice: Number(i.unit_price), quantity: Number(i.quantity), lineTotal: Number(i.line_total),
          productSlug: i.slug, image: imageUrl(i.image),
          review: i.rating === null ? null : { rating: Number(i.rating), status: i.review_status! },
        })),
      },
      200,
    );
  },
);
