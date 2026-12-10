import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { Db } from "../lib/db.js";
import { ApiError, ErrorSchema } from "../lib/errors.js";
import { full, I18nSchema, OptionalI18nSchema, toJson } from "../lib/i18n.js";
import { WHY_ICONS, getSetting } from "../lib/catalog.js";
import { imageUrl, toStoredPath } from "../lib/media.js";
import { moveRow } from "../lib/reorder.js";
import type { AppEnv } from "../lib/types.js";

const json = <T extends z.ZodTypeAny>(schema: T, description: string) => ({ description, content: { "application/json": { schema } } });
const body = <T extends z.ZodTypeAny>(schema: T) => ({ required: true, content: { "application/json": { schema } } });
const errors = { 401: json(ErrorSchema, "Missing or invalid token"), 403: json(ErrorSchema, "Not an admin"), 404: json(ErrorSchema, "Not found"), 422: json(ErrorSchema, "Invalid input") };
const security = [{ bearerAuth: [] }];
const Ok = z.object({ ok: z.literal(true) }).openapi("Ok");
const Id = z.object({ id: z.string().uuid() });
const Href = z.string().max(500).regex(/^(\/(?!\/)[^\s]*|https:\/\/[^\s]+)$/, "Must be a path starting with / or an https URL").nullable();
const iso = (v: unknown) => new Date(v as string | number | Date).toISOString();

const upsertSetting = (db: Db, key: string, value: unknown) =>
  db.query(`insert into public.site_settings (key, value) values ($1, $2::jsonb) on conflict (key) do update set value = excluded.value`, [key, JSON.stringify(value)]);

/** Arabic is required whenever another language is filled (the database requires an Arabic text). */
const needsArabic = (v: { ar: string; fr: string; en: string }) => !v.ar.trim() && !!(v.fr.trim() || v.en.trim());
const compact = (v: { ar: string; fr: string; en: string }) => JSON.parse(toJson(v) ?? "{}") as Record<string, string>;

export const adminHomeRoutes = new OpenAPIHono<AppEnv>();

// ---------------------------------------------------------------------------
// "Why us"
// ---------------------------------------------------------------------------
const WhyItem = z.object({ icon: z.enum(WHY_ICONS), title: I18nSchema, text: OptionalI18nSchema.default({ ar: "", fr: "", en: "" }) });
const WhyUs = z
  .object({ enabled: z.boolean(), title: I18nSchema, items: z.array(WhyItem).max(8) })
  .superRefine((o, ctx) => o.items.forEach((i, k) => { if (needsArabic(i.text)) ctx.addIssue({ code: "custom", path: ["items", k, "text", "ar"], message: "Arabic text is required when another language is filled" }); }))
  .openapi("AdminWhyUs");

adminHomeRoutes.openapi(
  createRoute({ method: "get", path: "/admin/why-us", tags: ["Admin"], security, summary: "The \"why us\" features of the home page", responses: { 200: json(WhyUs, "OK"), ...errors } }),
  async (c) => {
    const v = (await getSetting(c.get("db"), "why_us")) as { enabled?: boolean; title?: unknown; items?: { icon: (typeof WHY_ICONS)[number]; title: unknown; text: unknown }[] } | null;
    return c.json({ enabled: v?.enabled ?? false, title: full(v?.title), items: (v?.items ?? []).map((i) => ({ icon: i.icon, title: full(i.title), text: full(i.text) })) }, 200);
  },
);
adminHomeRoutes.openapi(
  createRoute({ method: "put", path: "/admin/why-us", tags: ["Admin"], security, summary: "Save the \"why us\" features (up to 8)", request: { body: body(WhyUs) }, responses: { 200: json(Ok, "Saved"), ...errors } }),
  async (c) => {
    const b = c.req.valid("json");
    await upsertSetting(c.get("db"), "why_us", { enabled: b.enabled, title: compact(b.title), items: b.items.map((i) => ({ icon: i.icon, title: compact(i.title), text: compact(i.text) })) });
    return c.json({ ok: true as const }, 200);
  },
);

// ---------------------------------------------------------------------------
// Category cards
// ---------------------------------------------------------------------------
const AdminCard = z
  .object({ id: z.string().uuid(), title: I18nSchema, subtitle: OptionalI18nSchema, imageUrl: z.string(), href: z.string().nullable(), isActive: z.boolean() })
  .openapi("AdminHomeCard");
const CardInput = z
  .object({
    title: I18nSchema,
    subtitle: OptionalI18nSchema.default({ ar: "", fr: "", en: "" }),
    imageUrl: z.string().min(1).max(1000).refine((v) => !v.startsWith("data:"), "Inline images are not allowed; upload the file"),
    href: Href.default(null),
    isActive: z.boolean().default(true),
  })
  .superRefine((o, ctx) => { if (needsArabic(o.subtitle)) ctx.addIssue({ code: "custom", path: ["subtitle", "ar"], message: "Arabic text is required when another language is filled" }); })
  .openapi("HomeCardInput");
type CardRow = { id: string; title: unknown; subtitle: unknown; image_path: string; link_url: string | null; is_active: boolean };
const cardOut = (r: CardRow) => ({ id: r.id, title: full(r.title), subtitle: full(r.subtitle), imageUrl: imageUrl(r.image_path)!, href: r.link_url, isActive: r.is_active });
const COLS = "id, title, subtitle, image_path, link_url, is_active";

adminHomeRoutes.openapi(
  createRoute({ method: "get", path: "/admin/home-cards", tags: ["Admin"], security, summary: "Category cards of the home page, in display order", responses: { 200: json(z.array(AdminCard), "OK"), ...errors } }),
  async (c) => c.json((await c.get("db").query<CardRow>(`select ${COLS} from public.home_cards order by sort_order, created_at, id`)).map(cardOut), 200),
);
adminHomeRoutes.openapi(
  createRoute({ method: "post", path: "/admin/home-cards", tags: ["Admin"], security, summary: "Add a category card (goes last)", request: { body: body(CardInput) }, responses: { 200: json(AdminCard, "Created"), ...errors } }),
  async (c) => {
    const b = c.req.valid("json");
    const rows = await c.get("db").query<CardRow>(
      `insert into public.home_cards (title, subtitle, image_path, link_url, is_active, sort_order)
       values ($1::jsonb, $2::jsonb, $3, $4, $5, (select coalesce(max(sort_order), 0) + 1 from public.home_cards)) returning ${COLS}`,
      [toJson(b.title), toJson(b.subtitle), toStoredPath(b.imageUrl), b.href, b.isActive],
    );
    return c.json(cardOut(rows[0]!), 200);
  },
);
adminHomeRoutes.openapi(
  createRoute({ method: "put", path: "/admin/home-cards/{id}", tags: ["Admin"], security, summary: "Edit a category card", request: { params: Id, body: body(CardInput) }, responses: { 200: json(AdminCard, "Updated"), ...errors } }),
  async (c) => {
    const b = c.req.valid("json");
    const rows = await c.get("db").query<CardRow>(
      `update public.home_cards set title = $2::jsonb, subtitle = $3::jsonb, image_path = $4, link_url = $5, is_active = $6 where id = $1 returning ${COLS}`,
      [c.req.valid("param").id, toJson(b.title), toJson(b.subtitle), toStoredPath(b.imageUrl), b.href, b.isActive],
    );
    if (!rows[0]) throw new ApiError(404, "not_found", "Card not found");
    return c.json(cardOut(rows[0]), 200);
  },
);
adminHomeRoutes.openapi(
  createRoute({ method: "delete", path: "/admin/home-cards/{id}", tags: ["Admin"], security, summary: "Delete a category card", request: { params: Id }, responses: { 200: json(Ok, "Deleted"), ...errors } }),
  async (c) => {
    if (!(await c.get("db").query(`delete from public.home_cards where id = $1 returning id`, [c.req.valid("param").id])).length) throw new ApiError(404, "not_found", "Card not found");
    return c.json({ ok: true as const }, 200);
  },
);
adminHomeRoutes.openapi(
  createRoute({ method: "post", path: "/admin/home-cards/{id}/move", tags: ["Admin"], security, summary: "Move a card one step earlier (-1) or later (1)", request: { params: Id, body: body(z.object({ direction: z.union([z.literal(-1), z.literal(1)]) })) }, responses: { 200: json(Ok, "Moved"), ...errors } }),
  async (c) => {
    await c.get("db").tx((q) => moveRow(q, "home_cards", c.req.valid("param").id, c.req.valid("json").direction));
    return c.json({ ok: true as const }, 200);
  },
);

// ---------------------------------------------------------------------------
// Looks: outfit photos shown as a row on the home page (all published looks) and on their collection's page.
// Tapping a look opens its "shop the look" sheet. A look may give a bundle discount (percent) when the cart
// holds every piece of it; with one piece missing, normal prices apply (computed in src/lib/orders.ts).
// ---------------------------------------------------------------------------
const AdminLook = z
  .object({
    id: z.string().uuid(),
    imageUrl: z.string(),
    alt: OptionalI18nSchema,
    /** Name shown on the look sheet (empty = no name). */
    name: OptionalI18nSchema,
    /** Percent off the pieces when the whole look is bought (null = no bundle price). */
    discountPercent: z.number().int().nullable(),
    collectionId: z.string().uuid().nullable(),
    productIds: z.array(z.string().uuid()),
    /** Color of each piece as worn in the photo (same order as productIds; null = not set). */
    productColors: z.array(z.string().nullable()),
    /** Sum of the pieces' lowest prices (published pieces only), to show the bundle price and saving. */
    piecesTotal: z.number().int(),
    /** Other photos of the same model in other colors; `colors` follows productIds (null = not set). */
    versions: z.array(z.object({ id: z.string().uuid(), imageUrl: z.string(), colors: z.array(z.string().nullable()) })),
    isPublished: z.boolean(),
  })
  .openapi("AdminLook");
const LookInput = z
  .object({
    imageUrl: z.string().min(1).max(1000).refine((v) => !v.startsWith("data:"), "Inline images are not allowed; upload the file"),
    alt: OptionalI18nSchema.default({ ar: "", fr: "", en: "" }),
    /** Omitted on PUT = unchanged. */
    name: OptionalI18nSchema.optional(),
    /** 1–90, or null for no bundle price. Omitted on PUT = unchanged. */
    discountPercent: z.number().int().min(1).max(90).nullable().optional(),
    collectionId: z.string().uuid().nullable().default(null),
    productIds: z.array(z.string().uuid()).max(12).default([]),
    /** Optional color per piece, same order as productIds (replaced together with the products). */
    productColors: z.array(z.string().trim().max(40).nullable()).max(12).optional(),
    /** Color versions (≤12): each photo + the color of each piece (same order as productIds). Omitted on PUT = unchanged; else replaces all. */
    versions: z
      .array(z.object({
        imageUrl: z.string().min(1).max(1000).refine((v) => !v.startsWith("data:"), "Inline images are not allowed; upload the file"),
        colors: z.array(z.string().trim().max(40).nullable()).max(12).default([]),
      }))
      .max(12)
      .optional(),
    isPublished: z.boolean().default(true),
  })
  .superRefine((o, ctx) => { if (o.name && needsArabic(o.name)) ctx.addIssue({ code: "custom", path: ["name", "ar"], message: "Arabic text is required when another language is filled" }); })
  .openapi("LookInput");
type LookRow = { id: string; image_path: string; alt: unknown; name: unknown; discount_percent: number | null; collection_id: string | null; is_published: boolean; product_ids: string[] | null; product_colors: (string | null)[] | null; pieces_total: number | null; versions: { id: string; image_path: string; colors: Record<string, string | null> | null }[] | null };
const LOOK_SELECT = `select l.id, l.image_path, l.alt, l.name, l.discount_percent, l.collection_id, l.is_published,
         (select array_agg(lp.product_id order by lp.sort_order) from public.look_products lp where lp.look_id = l.id) as product_ids,
         (select array_agg(lp.color order by lp.sort_order) from public.look_products lp where lp.look_id = l.id) as product_colors,
         (select sum(m.price)::int from public.look_products lp join public.products p on p.id = lp.product_id and p.is_published
            cross join lateral (select min(v.price) as price from public.product_variants v where v.product_id = p.id) m
           where lp.look_id = l.id) as pieces_total,
         (select jsonb_agg(jsonb_build_object('id', v.id, 'image_path', v.image_path, 'colors', v.colors) order by v.sort_order, v.created_at, v.id)
            from public.look_versions v where v.look_id = l.id) as versions
    from public.looks l`;
const lookOut = (r: LookRow) => ({
  id: r.id,
  imageUrl: imageUrl(r.image_path)!,
  alt: full(r.alt),
  name: full(r.name),
  discountPercent: r.discount_percent === null ? null : Number(r.discount_percent),
  collectionId: r.collection_id,
  productIds: r.product_ids ?? [],
  productColors: (r.product_ids ?? []).map((_, i) => r.product_colors?.[i] ?? null),
  piecesTotal: Number(r.pieces_total ?? 0),
  versions: (r.versions ?? []).map((v) => ({
    id: v.id,
    imageUrl: imageUrl(v.image_path)!,
    colors: (r.product_ids ?? []).map((pid) => v.colors?.[pid] ?? null),
  })),
  isPublished: r.is_published,
});

const saveLook = (db: Db, id: string | null, b: z.infer<typeof LookInput>) =>
  db.tx(async (q) => {
    if (b.collectionId && !(await q.query(`select 1 from public.collections where id = $1`, [b.collectionId])).length) throw new ApiError(422, "unknown_collection", "The collection does not exist");
    const alt = toJson(b.alt);
    const name = b.name === undefined ? undefined : toJson(b.name);
    let lid = id;
    if (lid) {
      const r = await q.query(`update public.looks set image_path = $2, alt = $3::jsonb, collection_id = $4, is_published = $5 where id = $1 returning id`, [lid, toStoredPath(b.imageUrl), alt, b.collectionId, b.isPublished]);
      if (!r.length) throw new ApiError(404, "not_found", "Look not found");
      if (name !== undefined) await q.query(`update public.looks set name = $2::jsonb where id = $1`, [lid, name]);
      if (b.discountPercent !== undefined) await q.query(`update public.looks set discount_percent = $2 where id = $1`, [lid, b.discountPercent]);
    } else {
      lid = (await q.query<{ id: string }>(
        `insert into public.looks (image_path, alt, collection_id, is_published, name, discount_percent, sort_order)
         values ($1, $2::jsonb, $3, $4, $5::jsonb, $6, (select coalesce(max(sort_order), 0) + 1 from public.looks)) returning id`,
        [toStoredPath(b.imageUrl), alt, b.collectionId, b.isPublished, name ?? null, b.discountPercent ?? null],
      ))[0]!.id;
    }
    await q.query(`delete from public.look_products where look_id = $1`, [lid]);
    const colorOf = new Map<string, string | null>();
    b.productIds.forEach((pid, i) => { if (!colorOf.has(pid)) colorOf.set(pid, b.productColors?.[i]?.trim() || null); });
    const ids = [...colorOf.keys()];
    if (ids.length) {
      const ok = await q.query(`select id from public.products where id = any($1::uuid[])`, [ids]);
      if (ok.length !== ids.length) throw new ApiError(422, "unknown_product", "One of the products does not exist");
      await q.query(
        `insert into public.look_products (look_id, product_id, sort_order, color)
         select $1, x.id, x.ord - 1, ($3::text[])[x.ord] from unnest($2::uuid[]) with ordinality as x(id, ord)`,
        [lid, ids, ids.map((i) => colorOf.get(i) ?? null)],
      );
    }
    if (b.versions) {
      await q.query(`delete from public.look_versions where look_id = $1`, [lid]);
      for (const [i, v] of b.versions.entries()) {
        const colors: Record<string, string> = {};
        b.productIds.forEach((pid, k) => { const c = v.colors[k]?.trim(); if (c && !(pid in colors)) colors[pid] = c; });
        await q.query(`insert into public.look_versions (look_id, image_path, colors, sort_order) values ($1, $2, $3::jsonb, $4)`, [lid, toStoredPath(v.imageUrl), JSON.stringify(colors), i]);
      }
    }
    return (await q.query<LookRow>(`${LOOK_SELECT} where l.id = $1`, [lid]))[0]!;
  });

adminHomeRoutes.openapi(
  createRoute({ method: "get", path: "/admin/looks", tags: ["Admin"], security, summary: "Looks (outfit photos) in display order, with their products", responses: { 200: json(z.array(AdminLook), "OK"), ...errors } }),
  async (c) => c.json((await c.get("db").query<LookRow>(`${LOOK_SELECT} order by l.sort_order, l.created_at, l.id`)).map(lookOut), 200),
);
adminHomeRoutes.openapi(
  createRoute({ method: "post", path: "/admin/looks", tags: ["Admin"], security, summary: "Add a look (goes last); its first product opens when tapped", request: { body: body(LookInput) }, responses: { 200: json(AdminLook, "Created"), ...errors } }),
  async (c) => c.json(lookOut(await saveLook(c.get("db"), null, c.req.valid("json"))), 200),
);
adminHomeRoutes.openapi(
  createRoute({ method: "put", path: "/admin/looks/{id}", tags: ["Admin"], security, summary: "Edit a look (the product list is replaced)", request: { params: Id, body: body(LookInput) }, responses: { 200: json(AdminLook, "Updated"), ...errors } }),
  async (c) => c.json(lookOut(await saveLook(c.get("db"), c.req.valid("param").id, c.req.valid("json"))), 200),
);
adminHomeRoutes.openapi(
  createRoute({ method: "delete", path: "/admin/looks/{id}", tags: ["Admin"], security, summary: "Delete a look (its products stay)", request: { params: Id }, responses: { 200: json(Ok, "Deleted"), ...errors } }),
  async (c) => {
    if (!(await c.get("db").query(`delete from public.looks where id = $1 returning id`, [c.req.valid("param").id])).length) throw new ApiError(404, "not_found", "Look not found");
    return c.json({ ok: true as const }, 200);
  },
);
adminHomeRoutes.openapi(
  createRoute({ method: "post", path: "/admin/looks/{id}/move", tags: ["Admin"], security, summary: "Move a look one step earlier (-1) or later (1)", request: { params: Id, body: body(z.object({ direction: z.union([z.literal(-1), z.literal(1)]) })) }, responses: { 200: json(Ok, "Moved"), ...errors } }),
  async (c) => {
    await c.get("db").tx((q) => moveRow(q, "looks", c.req.valid("param").id, c.req.valid("json").direction));
    return c.json({ ok: true as const }, 200);
  },
);

// ---------------------------------------------------------------------------
// Newsletter: block settings + subscribers
// ---------------------------------------------------------------------------
const NewsletterSettings = z.object({ enabled: z.boolean(), title: I18nSchema, subtitle: OptionalI18nSchema, button: I18nSchema })
  .superRefine((o, ctx) => { if (needsArabic(o.subtitle)) ctx.addIssue({ code: "custom", path: ["subtitle", "ar"], message: "Arabic text is required when another language is filled" }); })
  .openapi("AdminNewsletter");
const Subscribers = z.object({ total: z.number().int(), items: z.array(z.object({ id: z.string().uuid(), email: z.string(), createdAt: z.string() })) }).openapi("NewsletterSubscribers");

adminHomeRoutes.openapi(
  createRoute({ method: "get", path: "/admin/newsletter", tags: ["Admin"], security, summary: "Newsletter block texts and visibility", responses: { 200: json(NewsletterSettings, "OK"), ...errors } }),
  async (c) => {
    const v = (await getSetting(c.get("db"), "newsletter")) as { enabled?: boolean; title?: unknown; subtitle?: unknown; button?: unknown } | null;
    return c.json({ enabled: v?.enabled ?? false, title: full(v?.title), subtitle: full(v?.subtitle), button: full(v?.button) }, 200);
  },
);
adminHomeRoutes.openapi(
  createRoute({ method: "put", path: "/admin/newsletter", tags: ["Admin"], security, summary: "Save the newsletter block", request: { body: body(NewsletterSettings) }, responses: { 200: json(Ok, "Saved"), ...errors } }),
  async (c) => {
    const b = c.req.valid("json");
    await upsertSetting(c.get("db"), "newsletter", { enabled: b.enabled, title: compact(b.title), subtitle: compact(b.subtitle), button: compact(b.button) });
    return c.json({ ok: true as const }, 200);
  },
);
adminHomeRoutes.openapi(
  createRoute({ method: "get", path: "/admin/newsletter/subscribers", tags: ["Admin"], security, summary: "Emails collected by the newsletter (newest first, up to 500)", responses: { 200: json(Subscribers, "OK"), ...errors } }),
  async (c) => {
    const db = c.get("db");
    const [rows, n] = await Promise.all([
      db.query<{ id: string; email: string; created_at: unknown }>(`select id, email, created_at from public.newsletter_subscribers order by created_at desc, id limit 500`),
      db.query<{ n: number }>(`select count(*)::int as n from public.newsletter_subscribers`),
    ]);
    return c.json({ total: Number(n[0]?.n ?? 0), items: rows.map((r) => ({ id: r.id, email: r.email, createdAt: iso(r.created_at) })) }, 200);
  },
);
adminHomeRoutes.openapi(
  createRoute({ method: "delete", path: "/admin/newsletter/subscribers/{id}", tags: ["Admin"], security, summary: "Remove a subscriber (e.g. on request)", request: { params: Id }, responses: { 200: json(Ok, "Removed"), ...errors } }),
  async (c) => {
    if (!(await c.get("db").query(`delete from public.newsletter_subscribers where id = $1 returning id`, [c.req.valid("param").id])).length) throw new ApiError(404, "not_found", "Subscriber not found");
    return c.json({ ok: true as const }, 200);
  },
);

// ---------------------------------------------------------------------------
// Women's page: visibility, title, subtitle, cover image
// ---------------------------------------------------------------------------
const WomenPage = z
  .object({
    enabled: z.boolean(),
    title: I18nSchema,
    subtitle: OptionalI18nSchema,
    heroUrl: z.union([z.string().min(1).max(1000).refine((v) => !v.startsWith("data:"), "Inline images are not allowed; upload the file"), z.null()]),
  })
  .superRefine((o, ctx) => {
    if (needsArabic(o.subtitle)) ctx.addIssue({ code: "custom", path: ["subtitle", "ar"], message: "Arabic text is required when another language is filled" });
  })
  .openapi("AdminWomenPage");

adminHomeRoutes.openapi(
  createRoute({ method: "get", path: "/admin/women-page", tags: ["Admin"], security, summary: "The Women's page texts, cover image and visibility", responses: { 200: json(WomenPage, "OK"), ...errors } }),
  async (c) => {
    const v = ((await getSetting(c.get("db"), "women_page")) ?? {}) as { enabled?: boolean; title?: unknown; subtitle?: unknown; hero_path?: string | null };
    return c.json({ enabled: v.enabled ?? false, title: full(v.title), subtitle: full(v.subtitle), heroUrl: imageUrl(v.hero_path ?? null) }, 200);
  },
);
adminHomeRoutes.openapi(
  createRoute({ method: "put", path: "/admin/women-page", tags: ["Admin"], security, summary: "Save the Women's page (switch it off to hide the page and its menu link)", request: { body: body(WomenPage) }, responses: { 200: json(Ok, "Saved"), ...errors } }),
  async (c) => {
    const b = c.req.valid("json");
    await upsertSetting(c.get("db"), "women_page", { enabled: b.enabled, title: compact(b.title), subtitle: compact(b.subtitle), hero_path: toStoredPath(b.heroUrl) });
    return c.json({ ok: true as const }, 200);
  },
);

// ---------------------------------------------------------------------------
// Men's page: visibility, title, subtitle, cover image
// ---------------------------------------------------------------------------
const MenPage = z
  .object({
    enabled: z.boolean(),
    title: I18nSchema,
    subtitle: OptionalI18nSchema,
    heroUrl: z.union([z.string().min(1).max(1000).refine((v) => !v.startsWith("data:"), "Inline images are not allowed; upload the file"), z.null()]),
  })
  .superRefine((o, ctx) => {
    if (needsArabic(o.subtitle)) ctx.addIssue({ code: "custom", path: ["subtitle", "ar"], message: "Arabic text is required when another language is filled" });
  })
  .openapi("AdminMenPage");

adminHomeRoutes.openapi(
  createRoute({ method: "get", path: "/admin/men-page", tags: ["Admin"], security, summary: "The Men's page texts, cover image and visibility", responses: { 200: json(MenPage, "OK"), ...errors } }),
  async (c) => {
    const v = ((await getSetting(c.get("db"), "men_page")) ?? {}) as { enabled?: boolean; title?: unknown; subtitle?: unknown; hero_path?: string | null };
    return c.json({ enabled: v.enabled ?? false, title: full(v.title), subtitle: full(v.subtitle), heroUrl: imageUrl(v.hero_path ?? null) }, 200);
  },
);
adminHomeRoutes.openapi(
  createRoute({ method: "put", path: "/admin/men-page", tags: ["Admin"], security, summary: "Save the Men's page (switch it off to hide the page and its menu link)", request: { body: body(MenPage) }, responses: { 200: json(Ok, "Saved"), ...errors } }),
  async (c) => {
    const b = c.req.valid("json");
    await upsertSetting(c.get("db"), "men_page", { enabled: b.enabled, title: compact(b.title), subtitle: compact(b.subtitle), hero_path: toStoredPath(b.heroUrl) });
    return c.json({ ok: true as const }, 200);
  },
);

// ---------------------------------------------------------------------------
// Kids' page: visibility, title, subtitle, cover image
// ---------------------------------------------------------------------------
const KidsPage = z
  .object({
    enabled: z.boolean(),
    title: I18nSchema,
    subtitle: OptionalI18nSchema,
    heroUrl: z.union([z.string().min(1).max(1000).refine((v) => !v.startsWith("data:"), "Inline images are not allowed; upload the file"), z.null()]),
  })
  .superRefine((o, ctx) => {
    if (needsArabic(o.subtitle)) ctx.addIssue({ code: "custom", path: ["subtitle", "ar"], message: "Arabic text is required when another language is filled" });
  })
  .openapi("AdminKidsPage");

adminHomeRoutes.openapi(
  createRoute({ method: "get", path: "/admin/kids-page", tags: ["Admin"], security, summary: "The Kids' page texts, cover image and visibility", responses: { 200: json(KidsPage, "OK"), ...errors } }),
  async (c) => {
    const v = ((await getSetting(c.get("db"), "kids_page")) ?? {}) as { enabled?: boolean; title?: unknown; subtitle?: unknown; hero_path?: string | null };
    return c.json({ enabled: v.enabled ?? false, title: full(v.title), subtitle: full(v.subtitle), heroUrl: imageUrl(v.hero_path ?? null) }, 200);
  },
);
adminHomeRoutes.openapi(
  createRoute({ method: "put", path: "/admin/kids-page", tags: ["Admin"], security, summary: "Save the Kids' page (switch it off to hide the page and its menu link)", request: { body: body(KidsPage) }, responses: { 200: json(Ok, "Saved"), ...errors } }),
  async (c) => {
    const b = c.req.valid("json");
    await upsertSetting(c.get("db"), "kids_page", { enabled: b.enabled, title: compact(b.title), subtitle: compact(b.subtitle), hero_path: toStoredPath(b.heroUrl) });
    return c.json({ ok: true as const }, 200);
  },
);
