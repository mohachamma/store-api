import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { getEnv } from "../env.js";
import { trustedClientUa } from "../lib/ad-events.js";
import { cleanPath, cleanSearch, deviceOf, isBot, recordEvent, sourceOf, visitorCode } from "../lib/analytics.js";
import { ApiError, ErrorSchema } from "../lib/errors.js";
import { trustedClientIp } from "../lib/fingerprint.js";
import { LOCALES, LocaleQuery, pick } from "../lib/i18n.js";
import { imageUrl } from "../lib/media.js";
import type { AppEnv } from "../lib/types.js";
import { DateStr, TZ } from "./admin-profit.js";

const json = <T extends z.ZodTypeAny>(schema: T, description: string) => ({ description, content: { "application/json": { schema } } });
const errors = { 401: json(ErrorSchema, "Missing or invalid token"), 403: json(ErrorSchema, "Not an admin"), 422: json(ErrorSchema, "Invalid input") };

/** Today's date in Algeria (visits are counted per Algerian day). */
export const algeriaDay = (d = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);

// ---------------------------------------------------------------------------
// Public: the storefront reports a visit event (forwarded by its own server with the visitor's IP + browser)
// ---------------------------------------------------------------------------
export const analyticsRoutes = new OpenAPIHono<AppEnv>();

const EventBody = z
  .object({
    type: z.enum(["view", "product", "cart", "checkout", "search"]).openapi({ description: "view = a page was opened; product = a product page; cart = added to cart; checkout = checkout opened; search = a search" }),
    path: z.string().max(400).optional().openapi({ description: "Page path (locale prefix and query string are dropped)" }),
    productId: z.string().uuid().optional(),
    query: z.string().max(200).optional().openapi({ description: "Search words (type search)" }),
    source: z.string().max(100).optional().openapi({ description: "utm_source of the landing link, or facebook / tiktok / google for a click id" }),
    referrer: z.string().max(500).optional().openapi({ description: "document.referrer" }),
    locale: z.enum(LOCALES).default("ar"),
  })
  .openapi("VisitEventInput");

analyticsRoutes.openapi(
  createRoute({
    method: "post",
    path: "/analytics/events",
    tags: ["Catalog"],
    summary: "Count a visit event (no cookies, no personal data; needs x-client-ip + x-client-ua with x-storefront-secret, otherwise ignored)",
    request: { body: { required: true, content: { "application/json": { schema: EventBody } } } },
    responses: { 202: json(z.object({ ok: z.literal(true) }).openapi("VisitEventOk"), "Accepted (also when ignored)"), 422: json(ErrorSchema, "Invalid input") },
  }),
  async (c) => {
    const b = c.req.valid("json");
    const ip = trustedClientIp(c.req.raw.headers);
    const ua = trustedClientUa(c.req.raw.headers);
    const day = algeriaDay();
    const visitor = ip && ua && !isBot(ua) ? visitorCode(day, ip, ua) : null;
    if (visitor) {
      const own = getEnv().WEB_ORIGIN.map((o) => {
        try {
          return new URL(o).hostname.replace(/^www\./, "");
        } catch {
          return "";
        }
      }).filter(Boolean);
      await recordEvent(c.get("db"), day, visitor, {
        type: b.type,
        path: cleanPath(b.path),
        productId: b.productId ?? null,
        query: b.type === "search" ? cleanSearch(b.query) : null,
        source: sourceOf(b.source, b.referrer, own),
        device: deviceOf(ua!),
        locale: b.locale,
      });
    }
    return c.json({ ok: true as const }, 202);
  },
);

// ---------------------------------------------------------------------------
// Admin: the Visitors screen
// ---------------------------------------------------------------------------
export const adminAnalyticsRoutes = new OpenAPIHono<AppEnv>();

const n = z.number().int();
const AnalyticsReport = z
  .object({
    from: DateStr,
    to: DateStr,
    totals: z.object({
      visitors: z.number().int().openapi({ description: "Sum of each day's different visitors (one person on two days counts twice)" }),
      views: z.number().int().openapi({ description: "Pages opened" }),
      orders: z.number().int().openapi({ description: "Orders placed (any status)" }),
      conversionPercent: z.number().nullable().openapi({ description: "orders / visitors × 100, one decimal; null without visitors" }),
    }),
    previous: z.object({ from: DateStr, to: DateStr, visitors: z.number().int(), views: z.number().int(), orders: z.number().int() }).openapi({ description: "The same number of days just before, for comparison" }),
    daily: z.array(z.object({ day: DateStr, visitors: z.number().int(), views: z.number().int(), orders: z.number().int() })),
    funnel: z.object({ visitors: z.number().int(), productViewers: z.number().int(), cartAdders: z.number().int(), checkoutStarters: z.number().int(), orders: z.number().int() }),
    pages: z.array(z.object({ path: z.string(), count: n })).openapi({ description: "Most opened pages (without the language prefix), best first, ≤15" }),
    products: z
      .array(z.object({ productId: z.string(), name: z.string(), slug: z.string().nullable(), image: z.string().nullable(), views: z.number().int(), unitsOrdered: z.number().int() }))
      .openapi({ description: "Most viewed products with the pieces ordered in the same period, ≤15" }),
    sources: z.array(z.object({ source: z.string(), count: n })).openapi({ description: "Visitors per source: direct, facebook, instagram, tiktok, google, whatsapp… or a site name" }),
    devices: z.array(z.object({ device: z.string(), count: n })).openapi({ description: "mobile | tablet | desktop" }),
    locales: z.array(z.object({ locale: z.string(), count: n })),
    searches: z.array(z.object({ query: z.string(), count: n })).openapi({ description: "Most searched words, ≤15" }),
  })
  .openapi("AnalyticsReport");

type Row = { metric: string; key: string; n: number };

adminAnalyticsRoutes.openapi(
  createRoute({
    method: "get",
    path: "/admin/analytics",
    tags: ["Admin"],
    security: [{ bearerAuth: [] }],
    summary: "Visitors, pages, products, sources, devices and the purchase funnel for a period (default: the last 30 days, Algeria time)",
    request: { query: z.object({ from: DateStr.optional(), to: DateStr.optional(), locale: LocaleQuery }) },
    responses: { 200: json(AnalyticsReport, "OK"), ...errors },
  }),
  async (c) => {
    const db = c.get("db");
    const { from, to, locale } = c.req.valid("query");
    const r = (
      await db.query<{ f: string; t: string; pf: string; pt: string; days: number }>(
        `with x as (select coalesce($2::date, (now() at time zone '${TZ}')::date) as t)
         select to_char(coalesce($1::date, x.t - 29), 'YYYY-MM-DD') as f, to_char(x.t, 'YYYY-MM-DD') as t,
                to_char(coalesce($1::date, x.t - 29) - (x.t - coalesce($1::date, x.t - 29) + 1), 'YYYY-MM-DD') as pf,
                to_char(coalesce($1::date, x.t - 29) - 1, 'YYYY-MM-DD') as pt,
                (x.t - coalesce($1::date, x.t - 29) + 1)::int as days
           from x`,
        [from ?? null, to ?? null],
      )
    )[0]!;
    if (r.f > r.t) throw new ApiError(422, "invalid_range", "The start date is after the end date");
    if (r.days > 366) throw new ApiError(422, "invalid_range", "Choose a period of one year at most");

    const ordersOn = `(o.created_at at time zone '${TZ}')::date`;
    const [daily, prev, rows, units] = await Promise.all([
      db.query<{ day: string; visitors: number; views: number; orders: number }>(
        `with days as (select d::date as day from generate_series($1::date, $2::date, interval '1 day') d),
              c as (select day, coalesce(sum(n) filter (where metric = 'visitors'), 0)::int as v, coalesce(sum(n) filter (where metric = 'views'), 0)::int as pv
                      from public.analytics_counts where day between $1::date and $2::date and metric in ('visitors', 'views') group by day),
              o as (select ${ordersOn} as day, count(*)::int as n from public.orders o where ${ordersOn} between $1::date and $2::date group by 1)
         select to_char(days.day, 'YYYY-MM-DD') as day, coalesce(c.v, 0) as visitors, coalesce(c.pv, 0) as views, coalesce(o.n, 0) as orders
           from days left join c using (day) left join o using (day) order by days.day`,
        [r.f, r.t],
      ),
      db.query<{ visitors: number; views: number; orders: number }>(
        `select coalesce((select sum(n) from public.analytics_counts where metric = 'visitors' and day between $1::date and $2::date), 0)::int as visitors,
                coalesce((select sum(n) from public.analytics_counts where metric = 'views' and day between $1::date and $2::date), 0)::int as views,
                (select count(*) from public.orders o where ${ordersOn} between $1::date and $2::date)::int as orders`,
        [r.pf, r.pt],
      ),
      db.query<Row>(
        `select metric, key, n from (
           select metric, key, sum(n)::int as n, row_number() over (partition by metric order by sum(n) desc, key) as rk
             from public.analytics_counts
            where day between $1::date and $2::date and metric in ('page', 'product', 'source', 'device', 'locale', 'step', 'search')
            group by metric, key) x
          where rk <= 15`,
        [r.f, r.t],
      ),
      db.query<{ product_id: string; units: number }>(
        `select v.product_id::text as product_id, sum(i.quantity)::int as units
           from public.order_items i join public.orders o on o.id = i.order_id join public.product_variants v on v.id = i.variant_id
          where ${ordersOn} between $1::date and $2::date group by v.product_id`,
        [r.f, r.t],
      ),
    ]);

    const of = (m: string) => rows.filter((x) => x.metric === m);
    const step = (k: string) => of("step").find((x) => x.key === k)?.n ?? 0;
    const visitors = daily.reduce((s, d) => s + d.visitors, 0);
    const views = daily.reduce((s, d) => s + d.views, 0);
    const orders = daily.reduce((s, d) => s + d.orders, 0);

    const productRows = of("product");
    const ids = productRows.map((x) => x.key).filter((k) => /^[0-9a-f-]{36}$/i.test(k));
    const info = ids.length
      ? await db.query<{ id: string; name: unknown; slug: string; image: string | null }>(
          `select p.id::text as id, p.name, p.slug,
                  (select i.path from public.product_images i where i.product_id = p.id order by i.sort_order, i.id limit 1) as image
             from public.products p where p.id = any($1::uuid[])`,
          [ids],
        )
      : [];
    const byId = new Map(info.map((p) => [p.id, p]));
    const unitsBy = new Map(units.map((u) => [u.product_id, u.units]));

    return c.json(
      {
        from: r.f,
        to: r.t,
        totals: { visitors, views, orders, conversionPercent: visitors ? Math.round((orders / visitors) * 1000) / 10 : null },
        previous: { from: r.pf, to: r.pt, visitors: prev[0]?.visitors ?? 0, views: prev[0]?.views ?? 0, orders: prev[0]?.orders ?? 0 },
        daily,
        funnel: { visitors, productViewers: step("product"), cartAdders: step("cart"), checkoutStarters: step("checkout"), orders },
        pages: of("page").map((x) => ({ path: x.key, count: x.n })),
        products: productRows
          .filter((x) => byId.has(x.key))
          .map((x) => {
            const p = byId.get(x.key)!;
            return { productId: x.key, name: pick(p.name, locale), slug: p.slug, image: imageUrl(p.image), views: x.n, unitsOrdered: unitsBy.get(x.key) ?? 0 };
          }),
        sources: of("source").map((x) => ({ source: x.key, count: x.n })),
        devices: of("device").map((x) => ({ device: x.key, count: x.n })),
        locales: of("locale").map((x) => ({ locale: x.key, count: x.n })),
        searches: of("search").map((x) => ({ query: x.key, count: x.n })),
      },
      200,
    );
  },
);
