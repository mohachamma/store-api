import { randomUUID } from "node:crypto";
import { limitIp } from "../lib/fingerprint.js";
import { hit, LIMITS } from "../lib/rate-limit.js";
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { ApiError, ErrorSchema } from "../lib/errors.js";
import { LOCALES, LocaleQuery, pick } from "../lib/i18n.js";
import { stripImageMetadata } from "../lib/image-clean.js";
import { extensionFor, sniffImageType } from "../lib/image-sniff.js";
import { imageUrl } from "../lib/media.js";
import { cleanBody, cleanName, REVIEW_COLUMNS, reviewOut, reviewSettings, type ReviewRow } from "../lib/reviews.js";
import type { AppEnv } from "../lib/types.js";

const json = <T extends z.ZodTypeAny>(schema: T, description: string) => ({ description, content: { "application/json": { schema } } });
const body = <T extends z.ZodTypeAny>(schema: T) => ({ required: true, content: { "application/json": { schema } } });
const security = [{ bearerAuth: [] }];
const adminErrors = { 401: json(ErrorSchema, "Missing or invalid token"), 403: json(ErrorSchema, "Not an admin"), 404: json(ErrorSchema, "Not found"), 422: json(ErrorSchema, "Invalid input") };
const MAX_PHOTO = 3 * 1024 * 1024;

export const ReviewSchema = z
  .object({
    id: z.string().uuid(),
    rating: z.number().int().min(1).max(5),
    body: z.string(),
    name: z.string().openapi({ description: "Name the customer chose to show" }),
    size: z.string(),
    color: z.string().openapi({ description: "Color key as stored (translate common keys like the product page does)" }),
    photos: z.array(z.string()),
    createdAt: z.string(),
    reply: z.object({ text: z.string(), at: z.string() }).nullable().openapi({ description: "The store's public answer" }),
  })
  .openapi("Review");

const ReviewSummary = z
  .object({
    average: z.number().nullable().openapi({ description: "One decimal, null when no review" }),
    count: z.number().int(),
    distribution: z.array(z.number().int()).length(5).openapi({ description: "How many reviews gave 1, 2, 3, 4 and 5 stars (index 0 = 1 star)" }),
    withPhotos: z.number().int(),
  })
  .openapi("ReviewSummary");

// ---------------------------------------------------------------------------
// Public
// ---------------------------------------------------------------------------
export const reviewRoutes = new OpenAPIHono<AppEnv>();

reviewRoutes.openapi(
  createRoute({
    method: "get",
    path: "/catalog/products/{slug}/reviews",
    tags: ["Catalog"],
    summary: "Published reviews of a product (every one comes from a delivered order) and the star summary",
    request: {
      params: z.object({ slug: z.string() }),
      query: z.object({
        locale: LocaleQuery,
        sort: z.enum(["recent", "best", "worst"]).default("recent"),
        photos: z.enum(["true", "false"]).optional().openapi({ description: "true = only reviews with photos" }),
        rating: z.coerce.number().int().min(1).max(5).optional(),
        limit: z.coerce.number().int().min(1).max(50).default(10),
        offset: z.coerce.number().int().min(0).max(5000).default(0),
      }),
    },
    responses: {
      200: json(z.object({ enabled: z.boolean(), summary: ReviewSummary, items: z.array(ReviewSchema), total: z.number().int() }).openapi("ReviewList"), "OK"),
      404: json(ErrorSchema, "Unknown or hidden product"),
    },
  }),
  async (c) => {
    const db = c.get("db");
    const { slug } = c.req.valid("param");
    const q = c.req.valid("query");
    const p = (await db.query<{ id: string }>(`select id from public.products where slug = $1 and is_published`, [slug]))[0];
    if (!p) throw new ApiError(404, "not_found", "Product not found");
    const empty = { average: null, count: 0, distribution: [0, 0, 0, 0, 0], withPhotos: 0 };
    if (!(await reviewSettings(db)).enabled) return c.json({ enabled: false, summary: empty, items: [], total: 0 }, 200);

    const stats = await db.query<{ rating: number; n: number; photos: number }>(
      `select rating, count(*)::int as n, count(*) filter (where cardinality(photos) > 0)::int as photos
         from public.reviews where product_id = $1 and status = 'published' group by rating`,
      [p.id],
    );
    const distribution = [1, 2, 3, 4, 5].map((s) => Number(stats.find((x) => Number(x.rating) === s)?.n ?? 0));
    const count = distribution.reduce((a, b) => a + b, 0);
    const average = count ? Math.round((distribution.reduce((a, n, i) => a + n * (i + 1), 0) / count) * 10) / 10 : null;
    const withPhotos = stats.reduce((a, x) => a + Number(x.photos), 0);

    const where = [`r.product_id = $1`, `r.status = 'published'`];
    const args: unknown[] = [p.id];
    if (q.photos === "true") where.push(`cardinality(r.photos) > 0`);
    if (q.rating) {
      args.push(q.rating);
      where.push(`r.rating = $${args.length}`);
    }
    const order = q.sort === "best" ? "r.rating desc, r.created_at desc" : q.sort === "worst" ? "r.rating asc, r.created_at desc" : "r.created_at desc";
    const [rows, total] = await Promise.all([
      db.query<ReviewRow>(`select ${REVIEW_COLUMNS} from public.reviews r where ${where.join(" and ")} order by ${order}, r.id limit ${q.limit} offset ${q.offset}`, args),
      db.query<{ n: number }>(`select count(*)::int as n from public.reviews r where ${where.join(" and ")}`, args),
    ]);
    return c.json({ enabled: true, summary: { average, count, distribution, withPhotos }, items: rows.map(reviewOut), total: Number(total[0]?.n ?? 0) }, 200);
  },
);

reviewRoutes.openapi(
  createRoute({
    method: "post",
    path: "/orders/{orderNumber}/reviews",
    tags: ["Orders"],
    summary: "Review one piece of a delivered order (needs the order's secret token). Up to 3 photos (PNG/JPEG/WebP/GIF, 3 MB each).",
    request: {
      params: z.object({ orderNumber: z.coerce.number().int().positive() }),
      query: z.object({ token: z.string().uuid() }),
      body: {
        required: true,
        content: {
          "multipart/form-data": {
            schema: z
              .object({
                orderItemId: z.string().uuid(),
                rating: z.string().openapi({ description: "1 to 5" }),
                name: z.string().openapi({ description: "Name to show (1–40 characters)" }),
                body: z.string().optional(),
                locale: z.enum(LOCALES).optional(),
                photos: z.any().optional().openapi({ type: "array", items: { type: "string", format: "binary" } }),
              })
              .openapi("ReviewInput"),
          },
        },
      },
    },
    responses: {
      201: json(z.object({ status: z.enum(["pending", "published"]) }).openapi("ReviewCreated"), "Saved (published at once, or waiting for the store's approval)"),
      403: json(ErrorSchema, "reviews_disabled / not_delivered: the order is not delivered yet"),
      404: json(ErrorSchema, "Unknown order, wrong token or item not in this order"),
      409: json(ErrorSchema, "already_reviewed"),
      422: json(ErrorSchema, "Invalid rating, name, text or photo"),
      429: json(ErrorSchema, "Too many reviews from this connection"),
    },
  }),
  async (c) => {
    const db = c.get("db");
    await hit(db, LIMITS.review(limitIp(c.req.raw.headers)));
    const { orderNumber } = c.req.valid("param");
    const { token } = c.req.valid("query");
    const settings = await reviewSettings(db);
    if (!settings.enabled) throw new ApiError(403, "reviews_disabled", "Reviews are turned off");

    const form = await c.req.parseBody({ all: true }).catch(() => ({}) as Record<string, unknown>);
    const field = (k: string) => (typeof form[k] === "string" ? (form[k] as string) : "");
    const rating = Number(field("rating"));
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw new ApiError(422, "validation_error", "Rating must be 1 to 5");
    const name = cleanName(field("name"));
    if (!name) throw new ApiError(422, "invalid_name", "Enter the name to show (no links or phone numbers)");
    const text = cleanBody(field("body"));
    const locale = (LOCALES as readonly string[]).includes(field("locale")) ? field("locale") : "ar";
    const itemId = field("orderItemId");
    if (!/^[0-9a-f-]{36}$/i.test(itemId)) throw new ApiError(422, "validation_error", "orderItemId is required");

    const files = ([] as unknown[]).concat(form["photos"] ?? []).filter((f): f is File => f instanceof File && f.size > 0);
    if (files.length > 3) throw new ApiError(422, "too_many_photos", "At most 3 photos");
    const photos: { bytes: Uint8Array; type: NonNullable<ReturnType<typeof sniffImageType>> }[] = [];
    for (const f of files) {
      if (f.size > MAX_PHOTO) throw new ApiError(422, "photo_too_large", "Each photo must be 3 MB or less");
      const bytes = new Uint8Array(await f.arrayBuffer());
      const type = sniffImageType(bytes);
      if (!type) throw new ApiError(422, "invalid_photo", "Photos must be PNG, JPEG, WebP or GIF");
      // Photos are public: drop the hidden data first (EXIF can hold the GPS position of the customer's home).
      const clean = stripImageMetadata(bytes, type);
      if (!clean) throw new ApiError(422, "invalid_photo", "This photo file is damaged");
      photos.push({ bytes: clean, type });
    }

    const item = (
      await db.query<{ order_id: string; status: string; product_id: string | null; size: string; color: string; reviewed: boolean }>(
        `select o.id as order_id, o.status, v.product_id, i.size, i.color, exists(select 1 from public.reviews r where r.order_item_id = i.id) as reviewed
           from public.orders o
           join public.order_items i on i.order_id = o.id and i.id = $3
           left join public.product_variants v on v.id = i.variant_id
          where o.order_number = $1 and o.public_token = $2`,
        [orderNumber, token, itemId],
      )
    )[0];
    if (!item || !item.product_id) throw new ApiError(404, "not_found", "Order item not found");
    if (item.status !== "delivered") throw new ApiError(403, "not_delivered", "You can review once the order is delivered");
    if (item.reviewed) throw new ApiError(409, "already_reviewed", "This piece already has a review");

    const d = new Date();
    const paths: string[] = [];
    for (const ph of photos) {
      const path = `reviews/${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, "0")}/${randomUUID()}.${extensionFor(ph.type)}`;
      await c.get("storage").upload(path, ph.bytes, ph.type);
      paths.push(path);
    }
    const status = settings.autoPublish ? "published" : "pending";
    const saved = await db.query(
      `insert into public.reviews (product_id, order_id, order_item_id, rating, body, author_name, size, color, photos, locale, status, published_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, case when $11 = 'published' then now() end)
       on conflict (order_item_id) do nothing returning id`,
      [item.product_id, item.order_id, itemId, rating, text, name, item.size, item.color, paths, locale, status],
    );
    if (!saved.length) throw new ApiError(409, "already_reviewed", "This piece already has a review");
    return c.json({ status: status as "pending" | "published" }, 201);
  },
);

// ---------------------------------------------------------------------------
// Admin: approve / hide / answer / delete, settings
// ---------------------------------------------------------------------------
export const adminReviewRoutes = new OpenAPIHono<AppEnv>();

const Status = z.enum(["pending", "published", "hidden"]);
const AdminReview = ReviewSchema.extend({
  status: Status,
  locale: z.enum(LOCALES),
  productId: z.string().uuid(),
  productName: z.string(),
  productSlug: z.string(),
  image: z.string().nullable(),
  orderNumber: z.number().int().nullable(),
}).openapi("AdminReview");
type AdminRow = ReviewRow & { status: z.infer<typeof Status>; locale: (typeof LOCALES)[number]; product_id: string; product_name: unknown; slug: string; image: string | null; order_number: string | null };

const ADMIN_SQL = `select ${REVIEW_COLUMNS}, r.status, r.locale, p.id as product_id, p.name as product_name, p.slug, o.order_number,
         coalesce(r.photos[1], (select i.path from public.product_images i where i.product_id = p.id order by i.sort_order, i.id limit 1)) as image
    from public.reviews r join public.products p on p.id = r.product_id left join public.orders o on o.id = r.order_id`;

const adminOut = (r: AdminRow, locale: (typeof LOCALES)[number]) => ({
  ...reviewOut(r),
  status: r.status,
  locale: r.locale,
  productId: r.product_id,
  productName: pick(r.product_name, locale),
  productSlug: r.slug,
  image: imageUrl(r.image),
  orderNumber: r.order_number === null ? null : Number(r.order_number),
});

adminReviewRoutes.openapi(
  createRoute({
    method: "get",
    path: "/admin/reviews",
    tags: ["Admin"],
    security,
    summary: "Reviews to approve, published and hidden ones",
    request: {
      query: z.object({
        locale: LocaleQuery,
        status: Status.optional(),
        rating: z.coerce.number().int().min(1).max(5).optional(),
        productId: z.string().uuid().optional(),
        limit: z.coerce.number().int().min(1).max(100).default(30),
        offset: z.coerce.number().int().min(0).default(0),
      }),
    },
    responses: {
      200: json(z.object({ items: z.array(AdminReview), total: z.number().int(), counts: z.object({ pending: z.number().int(), published: z.number().int(), hidden: z.number().int() }) }).openapi("AdminReviewList"), "OK"),
      ...adminErrors,
    },
  }),
  async (c) => {
    const db = c.get("db");
    const q = c.req.valid("query");
    const where: string[] = [];
    const args: unknown[] = [];
    const add = (sql: string, v: unknown) => {
      args.push(v);
      where.push(sql.replace("?", `$${args.length}`));
    };
    if (q.status) add("r.status = ?", q.status);
    if (q.rating) add("r.rating = ?", q.rating);
    if (q.productId) add("r.product_id = ?", q.productId);
    const w = where.length ? `where ${where.join(" and ")}` : "";
    const [rows, total, counts] = await Promise.all([
      db.query<AdminRow>(`${ADMIN_SQL} ${w} order by r.created_at desc, r.id limit ${q.limit} offset ${q.offset}`, args),
      db.query<{ n: number }>(`select count(*)::int as n from public.reviews r ${w}`, args),
      db.query<{ status: string; n: number }>(`select status, count(*)::int as n from public.reviews group by status`),
    ]);
    const n = (s: string) => Number(counts.find((x) => x.status === s)?.n ?? 0);
    return c.json({ items: rows.map((r) => adminOut(r, q.locale)), total: Number(total[0]?.n ?? 0), counts: { pending: n("pending"), published: n("published"), hidden: n("hidden") } }, 200);
  },
);

adminReviewRoutes.openapi(
  createRoute({
    method: "put",
    path: "/admin/reviews/{id}",
    tags: ["Admin"],
    security,
    summary: "Publish or hide a review and/or answer it publicly (reply null = remove the answer)",
    request: {
      params: z.object({ id: z.string().uuid() }),
      query: z.object({ locale: LocaleQuery }),
      body: body(z.object({ status: z.enum(["published", "hidden"]).optional(), reply: z.string().trim().max(1000).nullable().optional() }).openapi("AdminReviewInput")),
    },
    responses: { 200: json(AdminReview, "OK"), ...adminErrors },
  }),
  async (c) => {
    const db = c.get("db");
    const { id } = c.req.valid("param");
    const b = c.req.valid("json");
    const sets: string[] = [];
    const args: unknown[] = [id];
    if (b.status) {
      args.push(b.status);
      sets.push(`status = $${args.length}`, `published_at = case when $${args.length} = 'published' then coalesce(published_at, now()) else published_at end`);
    }
    if (b.reply !== undefined) {
      const reply = b.reply ? b.reply : null;
      args.push(reply);
      sets.push(`reply = $${args.length}`, `replied_at = case when $${args.length}::text is null then null else now() end`);
    }
    if (sets.length) {
      const done = await db.query(`update public.reviews set ${sets.join(", ")} where id = $1 returning id`, args);
      if (!done.length) throw new ApiError(404, "not_found", "Review not found");
    }
    const r = (await db.query<AdminRow>(`${ADMIN_SQL} where r.id = $1`, [id]))[0];
    if (!r) throw new ApiError(404, "not_found", "Review not found");
    return c.json(adminOut(r, c.req.valid("query").locale), 200);
  },
);

adminReviewRoutes.openapi(
  createRoute({
    method: "delete",
    path: "/admin/reviews/{id}",
    tags: ["Admin"],
    security,
    summary: "Delete a review for good (the customer can then write it again from his order page)",
    request: { params: z.object({ id: z.string().uuid() }) },
    responses: { 200: json(z.object({ ok: z.literal(true) }), "Deleted"), ...adminErrors },
  }),
  async (c) => {
    const done = await c.get("db").query(`delete from public.reviews where id = $1 returning id`, [c.req.valid("param").id]);
    if (!done.length) throw new ApiError(404, "not_found", "Review not found");
    return c.json({ ok: true as const }, 200);
  },
);

const ReviewSettingsSchema = z.object({ enabled: z.boolean(), autoPublish: z.boolean() }).openapi("ReviewSettings");

adminReviewRoutes.openapi(
  createRoute({ method: "get", path: "/admin/reviews-settings", tags: ["Admin"], security, summary: "Reviews on/off and automatic publishing", responses: { 200: json(ReviewSettingsSchema, "OK"), ...adminErrors } }),
  async (c) => c.json(await reviewSettings(c.get("db")), 200),
);

adminReviewRoutes.openapi(
  createRoute({
    method: "put",
    path: "/admin/reviews-settings",
    tags: ["Admin"],
    security,
    summary: "Save the reviews settings",
    request: { body: body(ReviewSettingsSchema) },
    responses: { 200: json(ReviewSettingsSchema, "OK"), ...adminErrors },
  }),
  async (c) => {
    const v = c.req.valid("json");
    await c.get("db").query(
      `insert into public.site_settings (key, value) values ('reviews', $1::jsonb) on conflict (key) do update set value = excluded.value`,
      [JSON.stringify(v)],
    );
    return c.json(v, 200);
  },
);
