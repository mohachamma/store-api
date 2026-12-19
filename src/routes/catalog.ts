import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { getBrand, getBrands, getBrandsStrip, getCategoryCards, getLooks, lookColorSets, lookColorsOut, getNewsletter, getOffers, getWhyUs, getSale, getSetting, groupRows, SIZE_RANK, SUMMARY_SQL, toSummary, type SummaryRow } from "../lib/catalog.js";
import { guideIdsFor, guideOut, loadGuide, SizeGuideSchema } from "../lib/size-guides.js";
import { getTracking, PURCHASE_MOMENTS } from "../lib/ad-events.js";
import { swatchHex } from "../lib/colors.js";
import { ApiError, ErrorSchema } from "../lib/errors.js";
import { LocaleQuery, pick, pickOrNull } from "../lib/i18n.js";
import { imageUrl } from "../lib/media.js";
import type { AppEnv } from "../lib/types.js";
import { releaseExpiredOrders } from "../lib/pending-orders.js";
import { AUDIENCES, audiencesFor, DEPARTMENTS } from "../lib/audience.js";

// ---------------------------------------------------------------------------
// Schemas (names are what the front-ends get in their generated types)
// ---------------------------------------------------------------------------
/** `.nullable()` on a named (referenced) schema is documented wrongly by the OpenAPI generator, so use an explicit union. */
const orNull = <T extends z.ZodTypeAny>(schema: T) => z.union([schema, z.null()]);

const ImageSchema = z.object({ url: z.string(), alt: z.string() }).openapi("Image");
const CategorySchema = z.object({ slug: z.string(), name: z.string() }).openapi("CategoryRef");

export const ProductSummarySchema = z
  .object({
    id: z.string().uuid(),
    slug: z.string(),
    name: z.string(),
    /** Price of the cheapest variant, integer DZD. */
    price: z.number().int(),
    compareAtPrice: z.number().int().nullable(),
    image: ImageSchema,
    category: CategorySchema,
    /** The brand the owner chose for the product (null when none, or the brand is hidden). */
    brand: z.object({ slug: z.string(), name: z.string() }).nullable(),
    isNew: z.boolean(),
    /** One entry per color of the product, for the small round swatches (hex null = unknown, show a neutral dot). */
    colors: z.array(z.object({ name: z.string(), hex: z.string().nullable(), image: z.string().nullable().openapi({ description: "First photo linked to this color (for swapping the card photo), or null" }) })),
    /** Stars from published verified reviews (one decimal), null when none or reviews are off. */
    rating: z.object({ average: z.number(), count: z.number().int() }).nullable(),
  })
  .openapi("ProductSummary");

const VariantSchema = z
  .object({
    id: z.string().uuid(),
    size: z.string(),
    color: z.string(),
    colorHex: z.string().nullable(),
    stock: z.number().int(),
    price: z.number().int(),
    compareAtPrice: z.number().int().nullable(),
  })
  .openapi("Variant");

const ProductSchema = ProductSummarySchema.extend({
  description: z.string(),
  /** Who the product is for (the department its breadcrumb starts with): women / men / unisex (both) / boys / girls / kids (boys + girls). */
  audience: z.enum(AUDIENCES),
  /** The product's category and the categories above it, top first (Vestes > Doudounes): the breadcrumb. */
  categoryPath: z.array(CategorySchema),
  /** `color` links a photo to a color name: tapping that color shows its photos (null = shown for every color). */
  images: z.array(ImageSchema.extend({ color: z.string().nullable() })),
  sizes: z.array(z.string()),
  variants: z.array(VariantSchema),
  /** The size guide (the product's own, else its category's or the nearest category above; null = none). */
  sizeGuide: SizeGuideSchema.nullable(),
}).openapi("Product");

const LookPieceColorSchema = z
  .object({
    /** The piece (product slug). */
    slug: z.string(),
    /** Color key as worn in the photo ("black", or the owner's own name). */
    color: z.string(),
    /** Dot color (null = unknown: show a neutral dot). */
    hex: z.string().nullable(),
  })
  .openapi("LookPieceColor");
const LookVersionSchema = z
  .object({
    id: z.string().uuid(),
    /** The same model wearing the pieces in other colors. */
    image: ImageSchema,
    /** Color of each piece in this photo (pieces without a color are left out). */
    colors: z.array(LookPieceColorSchema),
  })
  .openapi("LookVersion");
const lookColorFields = {
  /** Colors worn in the main photo (same shape as a version's colors). */
  pieceColors: z.array(LookPieceColorSchema),
  /** Other photos of the same look in other colors: picking those colors swaps the photo. */
  versions: z.array(LookVersionSchema),
};

const LookSchema = z
  .object({
    id: z.string().uuid(),
    image: ImageSchema,
    /** Look name (null = none). */
    name: z.string().nullable(),
    /** Percent off when every piece of the look is in the cart (null = no bundle price). */
    discountPercent: z.number().int().nullable(),
    productSlugs: z.array(z.string()),
    ...lookColorFields,
  })
  .openapi("Look");
const LookDetailSchema = z
  .object({
    id: z.string().uuid(),
    image: ImageSchema,
    name: z.string().nullable(),
    discountPercent: z.number().int().nullable(),
    /** The pieces in the owner's order (published only), each with its sizes/colors, and the color worn in the photo. */
    /** `sizeGuideId`: open it with GET /catalog/size-guides/{id} (null = no guide). */
    items: z.array(ProductSummarySchema.extend({ variants: z.array(VariantSchema), lookColor: z.string().nullable(), sizeGuideId: z.string().uuid().nullable() })),
    ...lookColorFields,
  })
  .openapi("LookDetail");
const CategoryRowSchema = z.object({ category: CategorySchema, products: z.array(ProductSummarySchema) }).openapi("CategoryRow");

const BrandSchema = z
  .object({ id: z.string().uuid(), slug: z.string(), name: z.string(), logo: ImageSchema, href: z.string().nullable() })
  .openapi("Brand");

const BrandsStripSchema = z
  .object({
    enabled: z.boolean(),
    animated: z.boolean(),
    /** Seconds per full loop (higher = slower). */
    speed: z.number(),
    pauseOnHover: z.boolean(),
    title: z.string(),
  })
  .openapi("BrandsStrip");

const OfferSchema = z
  .object({
    id: z.string().uuid(),
    label: z.string().nullable(),
    title: z.string(),
    subtitle: z.string().nullable(),
    ctaLabel: z.string().nullable(),
    href: z.string().nullable(),
    image: orNull(ImageSchema),
    theme: z.enum(["dark", "light"]),
    /** ISO date; when set the storefront shows a countdown. */
    countdownEndsAt: z.string().nullable(),
  })
  .openapi("Offer");

const HeroSchema = z
  .object({ title: z.string(), subtitle: z.string().nullable(), image: ImageSchema, href: z.string().nullable(), collectionSlug: z.string().nullable() })
  .openapi("Hero");

const WhyUsSchema = z
  .object({ title: z.string(), items: z.array(z.object({ icon: z.string(), title: z.string(), text: z.string().nullable() })) })
  .openapi("WhyUs");
const CategoryCardSchema = z
  .object({ id: z.string().uuid(), title: z.string(), subtitle: z.string().nullable(), image: ImageSchema, href: z.string().nullable() })
  .openapi("CategoryCard");
const NewsletterBlockSchema = z.object({ title: z.string(), subtitle: z.string().nullable(), button: z.string() }).openapi("NewsletterBlock");

const HomeSchema = z
  .object({
    announcement: z.string().nullable(),
    hero: orNull(HeroSchema),
    looks: z.array(LookSchema),
    rows: z.array(CategoryRowSchema),
    brands: z.array(BrandSchema),
    brandsStrip: BrandsStripSchema,
    offers: z.array(OfferSchema),
    /** "Why us" features; null when switched off in the dashboard. */
    whyUs: orNull(WhyUsSchema),
    categoryCards: z.array(CategoryCardSchema),
    /** Newsletter sign-up block; null when switched off. */
    newsletter: orNull(NewsletterBlockSchema),
  })
  .openapi("Home");

const CollectionSchema = z
  .object({ slug: z.string(), title: z.string(), heroImage: ImageSchema, looks: z.array(LookSchema), rows: z.array(CategoryRowSchema) })
  .openapi("Collection");

const SaleSchema = z
  .object({ enabled: z.boolean(), title: z.string(), subtitle: z.string().nullable(), products: z.array(ProductSummarySchema) })
  .openapi("Sale");

const SiteSchema = z
  .object({
    announcement: z.string().nullable(),
    /** Legal notice for the footer of every page (independent store, trademarks belong to their owners); null when the owner emptied it. */
    disclaimer: z.string().nullable(),
    /** The store's own name and logo (edited in the dashboard); logoUrl is null until a logo is uploaded. */
    brand: z.object({ name: z.string(), logoUrl: z.string().nullable(), iconUrl: z.string().nullable().openapi({ description: "Square app icon (browser tab and phone home screen); null until uploaded" }) }),
    /**
     * Ad pixels to load (null = off). `purchaseOn`: when the purchase counts ("placed" → the storefront also fires the
     * browser Purchase with event id `purchase-<orderNumber>`, the server sends the same id; otherwise only the server sends it).
     * `consentRequired`: load the pixels only after the visitor accepts the ad-cookies bar (`consentText`, null = default text).
     */
    tracking: z.object({
      metaPixelId: z.string().nullable(),
      tiktokPixelId: z.string().nullable(),
      purchaseOn: z.enum(PURCHASE_MOMENTS),
      consentRequired: z.boolean(),
      consentText: z.string().nullable(),
    }),
  })
  .openapi("Site");

const json = <T extends z.ZodTypeAny>(schema: T, description: string) => ({ description, content: { "application/json": { schema } } });
const notFound = { 404: json(ErrorSchema, "Not found") };
const Q = z.object({ locale: LocaleQuery });

export const catalogRoutes = new OpenAPIHono<AppEnv>();

// Public data: let the CDN cache it briefly.
catalogRoutes.use("*", async (c, next) => {
  await next();
  if (c.req.method === "GET" && c.res.status === 200) c.header("Cache-Control", "public, s-maxage=5");
});

// ---------------------------------------------------------------------------
// GET /catalog/site
// ---------------------------------------------------------------------------
catalogRoutes.openapi(
  createRoute({ method: "get", path: "/catalog/site", tags: ["Catalog"], summary: "Site-wide texts (announcement bar)", request: { query: Q }, responses: { 200: json(SiteSchema, "OK") } }),
  async (c) => {
    const { locale } = c.req.valid("query");
    const db = c.get("db");
    const [a, brand, d, t] = await Promise.all([getSetting(db, "announcement"), getBrand(db), getSetting(db, "disclaimer"), getTracking(db)]);
    const on = (p: "meta" | "tiktok") => (t[p].enabled && t[p].pixelId ? t[p].pixelId : null);
    return c.json({
      announcement: pickOrNull(a, locale),
      disclaimer: pickOrNull(d, locale),
      brand,
      tracking: { metaPixelId: on("meta"), tiktokPixelId: on("tiktok"), purchaseOn: t.purchaseOn, consentRequired: t.consent.required, consentText: pickOrNull(t.consent.text, locale) },
    }, 200);
  },
);

// ---------------------------------------------------------------------------
// GET /catalog/home
// ---------------------------------------------------------------------------
catalogRoutes.openapi(
  createRoute({ method: "get", path: "/catalog/home", tags: ["Catalog"], summary: "Everything the home page shows", request: { query: Q }, responses: { 200: json(HomeSchema, "OK") } }),
  async (c) => {
    const { locale } = c.req.valid("query");
    const db = c.get("db");
    const [announcement, heroRows, looks, productRows, brands, brandsStrip, offers, whyUs, categoryCards, newsletter] = await Promise.all([
      getSetting(db, "announcement"),
      db.query<{ title: unknown; subtitle: unknown; image_path: string; link_url: string | null; collection_slug: string | null }>(
        `select s.title, s.subtitle, s.image_path, s.link_url, c.slug as collection_slug
           from public.slides s left join public.collections c on c.id = s.collection_id and c.is_published
          where s.kind = 'hero' and s.is_active and (s.starts_at is null or s.starts_at <= now()) and (s.ends_at is null or s.ends_at > now())
          order by s.sort_order, s.id limit 1`,
      ),
      getLooks(db, locale, null),
      db.query<SummaryRow>(`${SUMMARY_SQL} where p.is_published order by c.sort_order, c.slug, p.is_new desc, p.created_at desc, p.id`),
      getBrands(db),
      getBrandsStrip(db, locale),
      getOffers(db, locale),
      getWhyUs(db, locale),
      getCategoryCards(db, locale),
      getNewsletter(db, locale),
    ]);
    const h = heroRows[0];
    return c.json(
      {
        announcement: pickOrNull(announcement, locale),
        hero: h
          ? {
              title: pick(h.title, locale),
              subtitle: pickOrNull(h.subtitle, locale),
              image: { url: imageUrl(h.image_path) ?? "", alt: "" },
              href: h.collection_slug ? `/collections/${h.collection_slug}` : h.link_url,
              collectionSlug: h.collection_slug,
            }
          : null,
        looks,
        rows: groupRows(productRows, locale, 10),
        brands,
        brandsStrip,
        offers,
        whyUs,
        categoryCards,
        newsletter,
      },
      200,
    );
  },
);

catalogRoutes.openapi(
  createRoute({
    method: "get",
    path: "/catalog/collections",
    tags: ["Catalog"],
    summary: "Published collections in display order (for menus)",
    request: { query: Q },
    responses: { 200: json(z.array(z.object({ slug: z.string(), title: z.string() })).openapi("CollectionLinks"), "OK") },
  }),
  async (c) => {
    const { locale } = c.req.valid("query");
    const rows = await c.get("db").query<{ slug: string; title: unknown }>(`select slug, title from public.collections where is_published order by sort_order, created_at, id`);
    return c.json(rows.map((r) => ({ slug: r.slug, title: pick(r.title, locale) })), 200);
  },
);

// ---------------------------------------------------------------------------
// GET /catalog/collections/{slug}
// ---------------------------------------------------------------------------
catalogRoutes.openapi(
  createRoute({
    method: "get",
    path: "/catalog/collections/{slug}",
    tags: ["Catalog"],
    summary: "A collection with its looks and products grouped by category",
    request: { params: z.object({ slug: z.string() }), query: Q },
    responses: { 200: json(CollectionSchema, "OK"), ...notFound },
  }),
  async (c) => {
    const { slug } = c.req.valid("param");
    const { locale } = c.req.valid("query");
    const db = c.get("db");
    const col = (
      await db.query<{ id: string; slug: string; title: unknown; hero_path: string | null }>(
        // No cover of its own: the home slide that opens this collection (so the photo morphs into the same picture),
        // else its first published look. Never an empty address (the storefront's image component refuses one).
        `select c.id, c.slug, c.title,
                coalesce(c.hero_path,
                  (select s.image_path from public.slides s
                    where s.collection_id = c.id and s.is_active and s.kind = 'hero'
                    order by s.sort_order, s.created_at limit 1),
                  (select l.image_path from public.looks l
                    where l.collection_id = c.id and l.is_published
                    order by l.sort_order, l.created_at limit 1)) as hero_path
           from public.collections c where c.slug = $1 and c.is_published`,
        [slug],
      )
    )[0];
    if (!col) throw new ApiError(404, "not_found", "Collection not found");
    const [looks, rows] = await Promise.all([
      getLooks(db, locale, col.id),
      db.query<SummaryRow>(
        `${SUMMARY_SQL} join public.collection_products cp on cp.product_id = p.id and cp.collection_id = $1
          where p.is_published order by c.sort_order, c.slug, cp.sort_order, p.id`,
        [col.id],
      ),
    ]);
    return c.json({ slug: col.slug, title: pick(col.title, locale), heroImage: { url: imageUrl(col.hero_path) ?? "", alt: "" }, looks, rows: groupRows(rows, locale) }, 200);
  },
);

// ---------------------------------------------------------------------------
// GET /catalog/products  (search, filters, sort, paging)
// ---------------------------------------------------------------------------
const ListQuery = z.object({
  locale: LocaleQuery,
  q: z.string().trim().max(100).optional().openapi({ description: "Search in product, category and brand names (any language; forgives typos, accents and Arabic spelling variants)" }),
  category: z.string().optional().openapi({ description: "Category slug (its sub-categories are included)" }),
  brand: z.string().optional().openapi({ description: "Brand slug: only this brand's products" }),
  size: z.string().max(10).optional(),
  audience: z.enum(DEPARTMENTS).optional().openapi({ description: "Department: women / men (unisex products appear in both), kids (boys + girls + kids), boys or girls (kids products appear in both)" }),
  color: z.string().max(40).optional(),
  minPrice: z.coerce.number().int().min(0).optional(),
  maxPrice: z.coerce.number().int().min(0).optional(),
  sort: z.enum(["relevance", "newest", "price_asc", "price_desc", "discount"]).optional().openapi({ description: "Default: relevance when `q` is given, else newest" }),
  limit: z.coerce.number().int().min(1).max(100).default(48),
  offset: z.coerce.number().int().min(0).default(0),
});

/** Text a search looks in: product, category and brand names in every language, normalized like the search words. */
const searchDoc = (p: string, c: string, b: string) =>
  `public.search_norm(concat_ws(' ', ${p}.name->>'ar', ${p}.name->>'fr', ${p}.name->>'en', ${c}.name->>'ar', ${c}.name->>'fr', ${c}.name->>'en', ${b}.name))`;
const SEARCH_DOC = searchDoc("p", "c", "b");
/** A misspelled word must be closer than this (pg_trgm word_similarity, 0–1): "jaket" ↔ "jacket" 0.44, "hodie" ↔ "hoodie" 0.63, "robe" ↔ "rose" 0.40 (refused). */
const WORD_SIMILARITY = 0.4;
/** True when some published product contains the word as typed (then close spellings are not added: "chaussure" never brings socks). */
const WORD_EXISTS = (w: string) =>
  `exists (select 1 from public.products p2 join public.categories c2 on c2.id = p2.category_id left join public.brands b2 on b2.id = p2.brand_id and b2.is_active
     where p2.is_published and strpos(${searchDoc("p2", "c2", "b2")}, public.search_norm(${w})) > 0)`;
/** The search words (at most 6, 1–40 characters each). */
export const searchWords = (q: string) => q.split(/[\s,;/+]+/).map((w) => w.trim().slice(0, 40)).filter(Boolean).slice(0, 6);

/** Ids of a category (by slug) and all its sub-categories. */
const SUBTREE = (slugParam: string) =>
  `with recursive sub as (select id from public.categories where slug = ${slugParam}
     union all select k.id from public.categories k join sub on k.parent_id = sub.id) select id from sub`;

type ListFilters = Pick<z.infer<typeof ListQuery>, "q" | "category" | "brand" | "size" | "color" | "minPrice" | "maxPrice" | "audience">;

/** WHERE clauses shared by the product list and the filter options. `skip` leaves a dimension out (so its own options stay visible). */
function listWhere(q: ListFilters, skip: Array<keyof ListFilters> = []) {
  const where: string[] = ["p.is_published"];
  const params: unknown[] = [];
  const add = (v: unknown) => (params.push(v), `$${params.length}`);
  const use = (k: keyof ListFilters) => !skip.includes(k);

  if (q.audience) where.push(`p.audience = any(${add(audiencesFor(q.audience))}::text[])`);
  if (q.category && use("category")) where.push(`p.category_id in (${SUBTREE(add(q.category))})`);
  if (q.brand && use("brand")) where.push(`b.slug = ${add(q.brand)}`);
  if (q.q && use("q")) {
    // Every word must appear in the product's text. A word (4+ letters) found in no product at all is taken as a typo:
    // then a close spelling counts ("jaket" → jacket).
    for (const w of searchWords(q.q)) {
      const p = `${add(w)}::text`;
      where.push(
        `(strpos(${SEARCH_DOC}, public.search_norm(${p})) > 0 or (char_length(${p}) >= 4 and extensions.word_similarity(public.search_norm(${p}), ${SEARCH_DOC}) > ${WORD_SIMILARITY} and not ${WORD_EXISTS(p)}))`,
      );
    }
  }
  if (q.minPrice !== undefined && use("minPrice")) where.push(`mv.price >= ${add(q.minPrice)}`);
  if (q.maxPrice !== undefined && use("maxPrice")) where.push(`mv.price <= ${add(q.maxPrice)}`);
  const size = use("size") ? q.size : undefined;
  const color = use("color") ? q.color : undefined;
  if (size || color) {
    const conds = ["v.product_id = p.id", "v.stock > 0"];
    if (size) conds.push(`v.size = ${add(size)}`);
    if (color) conds.push(`lower(v.color) = lower(${add(color)})`);
    where.push(`exists (select 1 from public.product_variants v where ${conds.join(" and ")})`);
  }
  return { where: where.join(" and "), params, add };
}

catalogRoutes.openapi(
  createRoute({ method: "get", path: "/catalog/products", tags: ["Catalog"], summary: "List / search / filter products", request: { query: ListQuery }, responses: { 200: json(z.array(ProductSummarySchema), "OK") } }),
  async (c) => {
    const q = c.req.valid("query");
    const { where, params, add } = listWhere(q);
    const sort = q.sort ?? (q.q ? "relevance" : "newest");
    // Relevance: the whole text found as typed first, then the closest spelling, then the newest.
    const relevance = () => {
      const p = `${add(q.q ?? "")}::text`;
      return `(strpos(${SEARCH_DOC}, public.search_norm(${p})) > 0) desc, extensions.word_similarity(public.search_norm(${p}), ${SEARCH_DOC}) desc, p.created_at desc, p.id`;
    };
    const order = sort === "relevance" && q.q ? relevance() : {
      relevance: "p.created_at desc, p.id",
      newest: "p.created_at desc, p.id",
      price_asc: "mv.price asc, p.id",
      price_desc: "mv.price desc, p.id",
      discount: "(1 - mv.price::numeric / nullif(mv.compare_at_price, 0)) desc nulls last, p.created_at desc",
    }[sort];

    const rows = await c.get("db").query<SummaryRow>(
      `${SUMMARY_SQL} where ${where} order by ${order} limit ${add(q.limit)} offset ${add(q.offset)}`,
      params,
    );
    return c.json(rows.map((r) => toSummary(r, q.locale)), 200);
  },
);

const FiltersSchema = z
  .object({
    /** Products matching ALL the filters (for "N results" and paging). */
    total: z.number().int(),
    /** Categories that have matching products for the search text (ignores the chosen category, so the user can switch). */
    categories: z.array(z.object({ slug: z.string(), name: z.string(), count: z.number().int() })),
    /** Sizes in stock for the products matching the other filters, in garment order. */
    sizes: z.array(z.string()),
    colors: z.array(z.string()),
    /** The same colors with their swatch hex (for round dots in the filter panel). */
    colorSwatches: z.array(z.object({ name: z.string(), hex: z.string().nullable() })),
    /** Cheapest-variant price range of the products matching the other filters; null when nothing matches. */
    priceRange: z.union([z.object({ min: z.number().int(), max: z.number().int() }), z.null()]),
  })
  .openapi("CatalogFilters");

catalogRoutes.openapi(
  createRoute({
    method: "get",
    path: "/catalog/filters",
    tags: ["Catalog"],
    summary: "What the filter panel can offer for a search (categories, sizes, colors, price range) and how many products match",
    request: { query: ListQuery.omit({ sort: true, limit: true, offset: true }) },
    responses: { 200: json(FiltersSchema, "OK") },
  }),
  async (c) => {
    const q = c.req.valid("query");
    const db = c.get("db");
    const all = listWhere(q);
    const cat = listWhere(q, ["category", "size", "color", "minPrice", "maxPrice"]);
    const forSizes = listWhere(q, ["size"]);
    const forColors = listWhere(q, ["color"]);
    const forPrice = listWhere(q, ["minPrice", "maxPrice"]);
    const base = `from public.products p join public.categories c on c.id = p.category_id and c.is_active
      left join public.brands b on b.id = p.brand_id and b.is_active
      join lateral (select v.price from public.product_variants v where v.product_id = p.id order by v.price, v.id limit 1) mv on true`;
    const [total, categories, sizes, colors, price] = await Promise.all([
      db.query<{ n: number }>(`select count(*)::int as n ${base} where ${all.where}`, all.params),
      db.query<{ slug: string; name: unknown; n: number }>(`select c.slug, c.name, count(*)::int as n ${base} where ${cat.where} group by c.slug, c.name, c.sort_order order by c.sort_order, c.slug`, cat.params),
      db.query<{ size: string }>(
        `select size from (select distinct v.size ${base} join public.product_variants v on v.product_id = p.id and v.stock > 0 where ${forSizes.where}) s
          order by coalesce(array_position(array['XXS','XS','S','M','L','XL','XXL','XXXL'], size), 100), size`,
        forSizes.params,
      ),
      db.query<{ color: string; color_hex: string | null }>(`select distinct on (lower(v.color)) v.color, v.color_hex ${base} join public.product_variants v on v.product_id = p.id and v.stock > 0 where ${forColors.where} order by lower(v.color), v.id`, forColors.params),
      db.query<{ lo: number | null; hi: number | null }>(`select min(mv.price) as lo, max(mv.price) as hi ${base} where ${forPrice.where}`, forPrice.params),
    ]);
    const lo = price[0]?.lo;
    return c.json(
      {
        total: Number(total[0]?.n ?? 0),
        categories: categories.map((r) => ({ slug: r.slug, name: pick(r.name, q.locale), count: Number(r.n) })),
        sizes: sizes.map((r) => r.size),
        colors: colors.map((r) => r.color),
        colorSwatches: colors.map((r) => ({ name: r.color, hex: swatchHex(r.color, r.color_hex) })),
        priceRange: lo === null || lo === undefined ? null : { min: Number(lo), max: Number(price[0]!.hi) },
      },
      200,
    );
  },
);

// ---------------------------------------------------------------------------
// GET /catalog/products/{slug}  and  /related
// ---------------------------------------------------------------------------
catalogRoutes.openapi(
  createRoute({
    method: "get",
    path: "/catalog/products/{slug}",
    tags: ["Catalog"],
    summary: "Product detail with images and variants",
    request: { params: z.object({ slug: z.string() }), query: Q },
    responses: { 200: json(ProductSchema, "OK"), ...notFound },
  }),
  async (c) => {
    const { slug } = c.req.valid("param");
    const { locale } = c.req.valid("query");
    const db = c.get("db");
    await releaseExpiredOrders(db);
    const row = (await db.query<SummaryRow & { description: unknown; audience: (typeof AUDIENCES)[number]; category_id: string }>(`${SUMMARY_SQL.replace("select p.id,", "select p.description, p.audience, p.category_id, p.id,")} where p.slug = $1 and p.is_published`, [slug]))[0];
    if (!row) throw new ApiError(404, "not_found", "Product not found");
    const [images, variants, path, guideIds] = await Promise.all([
      db.query<{ path: string; alt: unknown; color: string | null }>(`select path, alt, color from public.product_images where product_id = $1 order by sort_order, id`, [row.id]),
      db.query<{ id: string; size: string; color: string; color_hex: string | null; stock: number; price: number; compare_at_price: number | null }>(
        `select v.id, v.size, v.color, v.color_hex, v.stock, v.price, v.compare_at_price from public.product_variants v where v.product_id = $1 order by ${SIZE_RANK}, v.color`,
        [row.id],
      ),
      db.query<{ slug: string; name: unknown }>(
        `with recursive up as (select id, parent_id, slug, name, 0 as lvl from public.categories where id = $1
           union all select k.id, k.parent_id, k.slug, k.name, up.lvl + 1 from public.categories k join up on k.id = up.parent_id where up.lvl < 10)
         select slug, name from up order by lvl desc`,
        [row.category_id],
      ),
      guideIdsFor(db, [row.id]),
    ]);
    const guideId = guideIds.get(row.id);
    const guide = guideId ? await loadGuide(db, guideId) : null;
    const summary = toSummary(row, locale);
    const imgs = images.map((i) => ({ url: imageUrl(i.path) ?? "", alt: pickOrNull(i.alt, locale) ?? summary.name, color: i.color }));
    return c.json(
      {
        ...summary,
        description: pick(row.description, locale),
        audience: row.audience,
        categoryPath: path.map((r) => ({ slug: r.slug, name: pick(r.name, locale) })),
        images: imgs.length ? imgs : [{ ...summary.image, color: null }],
        sizes: [...new Set(variants.map((v) => v.size))],
        variants: variants.map((v) => ({
          id: v.id,
          size: v.size,
          color: v.color,
          colorHex: swatchHex(v.color, v.color_hex),
          stock: Number(v.stock),
          price: Number(v.price),
          compareAtPrice: v.compare_at_price && Number(v.compare_at_price) > Number(v.price) ? Number(v.compare_at_price) : null,
        })),
        sizeGuide: guide ? guideOut(guide, locale) : null,
      },
      200,
    );
  },
);

catalogRoutes.openapi(
  createRoute({
    method: "get",
    path: "/catalog/size-guides/{id}",
    tags: ["Catalog"],
    summary: "A size guide (measurement table, how to measure, height/weight ranges for \"find my size\")",
    request: { params: z.object({ id: z.string().uuid() }), query: Q },
    responses: { 200: json(SizeGuideSchema, "OK"), ...notFound },
  }),
  async (c) => {
    const g = await loadGuide(c.get("db"), c.req.valid("param").id);
    if (!g) throw new ApiError(404, "not_found", "Size guide not found");
    return c.json(guideOut(g, c.req.valid("query").locale), 200);
  },
);

catalogRoutes.openapi(
  createRoute({
    method: "get",
    path: "/catalog/looks/{id}",
    tags: ["Catalog"],
    summary: "A look with its pieces (sizes, colors, stock) for the \"shop the look\" sheet",
    request: { params: z.object({ id: z.string().uuid() }), query: Q },
    responses: { 200: json(LookDetailSchema, "OK"), ...notFound },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const { locale } = c.req.valid("query");
    const db = c.get("db");
    const look = (await db.query<{ id: string; image_path: string; alt: unknown; name: unknown; discount_percent: number | null }>(
      `select id, image_path, alt, name, discount_percent from public.looks where id = $1 and is_published`, [id]))[0];
    if (!look) throw new ApiError(404, "not_found", "Look not found");
    const rows = await db.query<SummaryRow & { look_color: string | null; look_sort: number }>(
      `${SUMMARY_SQL.replace("select p.id,", "select lp.color as look_color, lp.sort_order as look_sort, p.id,").replace("from public.products p", "from public.look_products lp join public.products p on p.id = lp.product_id")}
        where lp.look_id = $1 and p.is_published order by lp.sort_order, p.id`,
      [id],
    );
    const variants = rows.length
      ? await db.query<{ product_id: string; id: string; size: string; color: string; color_hex: string | null; stock: number; price: number; compare_at_price: number | null }>(
          `select v.product_id, v.id, v.size, v.color, v.color_hex, v.stock, v.price, v.compare_at_price from public.product_variants v
            where v.product_id = any($1::uuid[]) order by ${SIZE_RANK}, v.color`,
          [rows.map((r) => r.id)],
        )
      : [];
    const name = pickOrNull(look.name, locale);
    const alt = pickOrNull(look.alt, locale) ?? name ?? "Look";
    const [colorSets, guideIds] = await Promise.all([lookColorSets(db, [look.id]), guideIdsFor(db, rows.map((r) => r.id))]);
    const colors = colorSets.get(look.id);
    return c.json(
      {
        id: look.id,
        image: { url: imageUrl(look.image_path) ?? "", alt },
        ...lookColorsOut(colors, alt),
        name,
        discountPercent: look.discount_percent === null ? null : Number(look.discount_percent),
        items: rows.map((r) => ({
          ...toSummary(r, locale),
          lookColor: r.look_color,
          sizeGuideId: guideIds.get(r.id) ?? null,
          variants: variants
            .filter((v) => v.product_id === r.id)
            .map((v) => ({
              id: v.id,
              size: v.size,
              color: v.color,
              colorHex: swatchHex(v.color, v.color_hex),
              stock: Number(v.stock),
              price: Number(v.price),
              compareAtPrice: v.compare_at_price && Number(v.compare_at_price) > Number(v.price) ? Number(v.compare_at_price) : null,
            })),
        })),
      },
      200,
    );
  },
);

catalogRoutes.openapi(
  createRoute({
    method: "get",
    path: "/catalog/products/{slug}/related",
    tags: ["Catalog"],
    summary: "Other products from the same category",
    request: { params: z.object({ slug: z.string() }), query: Q },
    responses: { 200: json(z.array(ProductSummarySchema), "OK") },
  }),
  async (c) => {
    const { slug } = c.req.valid("param");
    const { locale } = c.req.valid("query");
    const rows = await c.get("db").query<SummaryRow>(
      `${SUMMARY_SQL}
        where p.is_published and p.slug <> $1
          and p.category_id = (select category_id from public.products where slug = $1)
        order by p.created_at desc, p.id limit 8`,
      [slug],
    );
    return c.json(rows.map((r) => toSummary(r, locale)), 200);
  },
);

// ---------------------------------------------------------------------------
// GET /catalog/sale, /catalog/categories, /catalog/brands
// ---------------------------------------------------------------------------
catalogRoutes.openapi(
  createRoute({ method: "get", path: "/catalog/sale", tags: ["Catalog"], summary: "Discounted products (biggest discount first)", request: { query: Q }, responses: { 200: json(SaleSchema, "OK") } }),
  async (c) => c.json(await getSale(c.get("db"), c.req.valid("query").locale), 200),
);

catalogRoutes.openapi(
  createRoute({
    method: "get",
    path: "/catalog/categories",
    tags: ["Catalog"],
    summary: "Active categories that have at least one published product",
    request: { query: Q },
    responses: { 200: json(z.array(CategorySchema.extend({ image: orNull(ImageSchema), productCount: z.number().int() })), "OK") },
  }),
  async (c) => {
    const { locale } = c.req.valid("query");
    const rows = await c.get("db").query<{ slug: string; name: unknown; image_path: string | null; n: number }>(
      `select c.slug, c.name, c.image_path, count(p.id)::int as n
         from public.categories c join public.products p on p.category_id = c.id and p.is_published
        where c.is_active group by c.id order by c.sort_order, c.slug`,
    );
    return c.json(rows.map((r) => ({ slug: r.slug, name: pick(r.name, locale), image: r.image_path ? { url: imageUrl(r.image_path) ?? "", alt: pick(r.name, locale) } : null, productCount: Number(r.n) })), 200);
  },
);

const CategoryNodeSchema = z
  .object({
    slug: z.string(),
    name: z.string(),
    /** null for a top-level category. */
    parentSlug: z.string().nullable(),
    /** 0 = top level, 1 = its sub-categories… */
    depth: z.number().int(),
    /** Published products in this category and its sub-categories (for the department asked). */
    productCount: z.number().int(),
    image: orNull(ImageSchema),
  })
  .openapi("CategoryNode");

catalogRoutes.openapi(
  createRoute({
    method: "get",
    path: "/catalog/category-tree",
    tags: ["Catalog"],
    summary: "The category tree of a department (or the whole shop), in tree order: each category right before its sub-categories. Categories without a published product there (counting their sub-categories) are left out, so are hidden ones and everything under them.",
    request: { query: z.object({ locale: LocaleQuery, audience: z.enum(DEPARTMENTS).optional() }) },
    responses: { 200: json(z.array(CategoryNodeSchema), "OK") },
  }),
  async (c) => {
    const { locale, audience } = c.req.valid("query");
    const db = c.get("db");
    const [cats, counts] = await Promise.all([
      db.query<{ id: string; parent_id: string | null; slug: string; name: unknown; image_path: string | null; is_active: boolean }>(
        `select id, parent_id, slug, name, image_path, is_active from public.categories order by sort_order, created_at, id`,
      ),
      db.query<{ category_id: string; n: number }>(
        `select p.category_id, count(*)::int as n from public.products p
          where p.is_published ${audience ? "and p.audience = any($1::text[])" : ""} group by p.category_id`,
        audience ? [audiencesFor(audience)] : [],
      ),
    ]);
    const own = new Map(counts.map((r) => [r.category_id, Number(r.n)]));
    const ids = new Set(cats.map((r) => r.id));
    const kids = new Map<string | null, typeof cats>();
    for (const r of cats) {
      const parent = r.parent_id && ids.has(r.parent_id) ? r.parent_id : null;
      kids.set(parent, [...(kids.get(parent) ?? []), r]);
    }
    const out: z.infer<typeof CategoryNodeSchema>[] = [];
    const walk = (parent: string | null, parentSlug: string | null, depth: number): number => {
      let sum = 0;
      for (const r of kids.get(parent) ?? []) {
        if (!r.is_active || depth > 10) continue;
        const at = out.length;
        out.push({ slug: r.slug, name: pick(r.name, locale), parentSlug, depth, productCount: 0, image: r.image_path ? { url: imageUrl(r.image_path) ?? "", alt: pick(r.name, locale) } : null });
        const n = (own.get(r.id) ?? 0) + walk(r.id, r.slug, depth + 1);
        if (n === 0) out.splice(at); // nothing to show under it: drop it (and its empty sub-categories)
        else out[at]!.productCount = n;
        sum += n;
      }
      return sum;
    };
    walk(null, null, 0);
    return c.json(out, 200);
  },
);

catalogRoutes.openapi(
  createRoute({ method: "get", path: "/catalog/brands", tags: ["Catalog"], summary: "Active brands in display order", responses: { 200: json(z.array(BrandSchema), "OK") } }),
  async (c) => c.json(await getBrands(c.get("db")), 200),
);

const BrandPageSchema = z
  .object({ id: z.string().uuid(), slug: z.string(), name: z.string(), logo: ImageSchema, href: z.string().nullable(), productCount: z.number().int() })
  .openapi("BrandPage");

catalogRoutes.openapi(
  createRoute({
    method: "get",
    path: "/catalog/brands/{slug}",
    tags: ["Catalog"],
    summary: "One brand with its number of published products (the products come from GET /catalog/products?brand=slug)",
    request: { params: z.object({ slug: z.string() }) },
    responses: { 200: json(BrandPageSchema, "OK"), ...notFound },
  }),
  async (c) => {
    const { slug } = c.req.valid("param");
    const row = (
      await c.get("db").query<{ id: string; slug: string; name: string; logo_path: string | null; link_url: string | null; n: number }>(
        `select b.id, b.slug, b.name, b.logo_path, b.link_url,
                (select count(*)::int from public.products p
                  join public.categories c on c.id = p.category_id and c.is_active
                  where p.brand_id = b.id and p.is_published and exists (select 1 from public.product_variants v where v.product_id = p.id)) as n
           from public.brands b where b.slug = $1 and b.is_active`,
        [slug],
      )
    )[0];
    if (!row) throw new ApiError(404, "not_found", "Brand not found");
    return c.json({ id: row.id, slug: row.slug, name: row.name, logo: { url: imageUrl(row.logo_path) ?? "", alt: row.name }, href: row.link_url, productCount: Number(row.n) }, 200);
  },
);
