import type { Db } from "./db.js";
import { pick, pickOrNull, type Locale } from "./i18n.js";
import { swatchHex } from "./colors.js";
import { imageUrl, isOwnImage } from "./media.js";

/** Sizes sort in garment order, then numerically (shoes). */
export const SIZE_RANK = `coalesce(array_position(array['XXS','XS','S','M','L','XL','XXL','XXXL'], v.size), 100), v.size`;

const iso = (v: unknown) => (v ? new Date(v as string | number | Date).toISOString() : null);

export interface SummaryRow {
  id: string;
  slug: string;
  name: unknown;
  is_new: boolean;
  category_slug: string;
  category_name: unknown;
  brand_slug: string | null;
  brand_name: string | null;
  price: number;
  compare_at_price: number | null;
  image_path: string | null;
  image_alt: unknown;
  /** Distinct colors of the product's variants (one entry per color name). */
  colors: { color: string; color_hex: string | null; image: string | null }[] | null;
  /** Published reviews (average, count); null/absent when reviews are off. */
  rating?: { avg: number | string | null; n: number } | null;
}

/** Published products with their cheapest variant and first image. Append WHERE / ORDER BY yourself. */
export const SUMMARY_SQL = `
  select p.id, p.slug, p.name, p.is_new, c.slug as category_slug, c.name as category_name, b.slug as brand_slug, b.name as brand_name,
         mv.price, mv.compare_at_price, img.path as image_path, img.alt as image_alt,
         (select jsonb_agg(jsonb_build_object('color', x.color, 'color_hex', x.color_hex,
                   'image', (select i.path from public.product_images i where i.product_id = p.id and lower(i.color) = lower(x.color) order by i.sort_order, i.id limit 1)) order by lower(x.color))
            from (select distinct on (lower(v.color)) v.color, v.color_hex, v.id as first_id from public.product_variants v
                   where v.product_id = p.id and v.color <> '' order by lower(v.color), v.id) x) as colors,
         (select jsonb_build_object('avg', round(avg(r.rating), 1), 'n', count(*)) from public.reviews r
           where r.product_id = p.id and r.status = 'published'
             and not exists (select 1 from public.site_settings s where s.key = 'reviews' and s.value->>'enabled' = 'false')) as rating
    from public.products p
    join public.categories c on c.id = p.category_id and c.is_active
    left join public.brands b on b.id = p.brand_id and b.is_active
    join lateral (select v.price, v.compare_at_price from public.product_variants v
                   where v.product_id = p.id order by v.price, v.id limit 1) mv on true
    left join lateral (select i.path, i.alt from public.product_images i
                        where i.product_id = p.id order by i.sort_order, i.id limit 1) img on true
`;

export function toSummary(r: SummaryRow, locale: Locale) {
  const name = pick(r.name, locale);
  return {
    id: r.id,
    slug: r.slug,
    name,
    price: Number(r.price),
    compareAtPrice: r.compare_at_price && Number(r.compare_at_price) > Number(r.price) ? Number(r.compare_at_price) : null,
    image: { url: imageUrl(r.image_path) ?? "", alt: pickOrNull(r.image_alt, locale) ?? name },
    category: { slug: r.category_slug, name: pick(r.category_name, locale) },
    brand: r.brand_slug && r.brand_name ? { slug: r.brand_slug, name: r.brand_name } : null,
    isNew: Boolean(r.is_new),
    colors: (r.colors ?? []).map((c) => ({ name: c.color, hex: swatchHex(c.color, c.color_hex), image: imageUrl(c.image) })),
    rating: r.rating && Number(r.rating.n) > 0 ? { average: Number(r.rating.avg), count: Number(r.rating.n) } : null,
  };
}

export async function getSetting(db: Db, key: string): Promise<Record<string, unknown> | null> {
  const rows = await db.query<{ value: Record<string, unknown> }>(`select value from public.site_settings where key = $1`, [key]);
  return rows[0]?.value ?? null;
}

/** The store's own name and logo (edited in the dashboard). */
export const DEFAULT_BRAND_NAME = "Store";
export async function getBrand(db: Db): Promise<{ name: string; logoUrl: string | null; iconUrl: string | null }> {
  const v = (await getSetting(db, "brand")) as { name?: string; logo_path?: string | null; icon_path?: string | null } | null;
  const own = (p: string | null | undefined) => (isOwnImage(p) ? imageUrl(p) : null);
  return { name: v?.name?.trim() || DEFAULT_BRAND_NAME, logoUrl: own(v?.logo_path), iconUrl: own(v?.icon_path) };
}

export const DEFAULT_STRIP = {
  enabled: true,
  animated: true,
  speed: 30,
  pause_on_hover: true,
  title: { ar: "علاماتنا التجارية", fr: "Nos marques", en: "Our brands" },
};

export const DEFAULT_SALE = {
  enabled: true,
  title: { ar: "التخفيضات", fr: "Promotions", en: "Sale" },
  subtitle: { ar: "أفضل العروض لفترة محدودة", fr: "Les meilleures offres, pour une durée limitée", en: "Our best deals, for a limited time" },
};

export async function getBrandsStrip(db: Db, locale: Locale) {
  const s = { ...DEFAULT_STRIP, ...((await getSetting(db, "brands_strip")) ?? {}) } as typeof DEFAULT_STRIP;
  return {
    enabled: Boolean(s.enabled),
    animated: Boolean(s.animated),
    speed: Math.min(120, Math.max(5, Number(s.speed) || 30)),
    pauseOnHover: Boolean(s.pause_on_hover),
    title: pick(s.title, locale),
  };
}

export async function getSale(db: Db, locale: Locale) {
  const s = { ...DEFAULT_SALE, ...((await getSetting(db, "sale_page")) ?? {}) } as typeof DEFAULT_SALE;
  const rows = await db.query<SummaryRow>(
    `${SUMMARY_SQL}
      where p.is_published
        and exists (select 1 from public.product_variants v where v.product_id = p.id and v.compare_at_price > v.price)
      order by (1 - mv.price::numeric / nullif(mv.compare_at_price, 0)) desc nulls last, p.created_at desc`,
  );
  return {
    enabled: Boolean(s.enabled),
    title: pick(s.title, locale),
    subtitle: pickOrNull(s.subtitle, locale),
    products: rows.map((r) => toSummary(r, locale)),
  };
}

export async function getBrands(db: Db) {
  const rows = await db.query<{ id: string; slug: string; name: string; logo_path: string | null; link_url: string | null }>(
    `select id, slug, name, logo_path, link_url from public.brands where is_active order by sort_order, name`,
  );
  return rows.map((b) => ({
    id: b.id,
    slug: b.slug,
    name: b.name,
    logo: { url: imageUrl(b.logo_path) ?? "", alt: b.name },
    href: b.link_url,
  }));
}

export async function getOffers(db: Db, locale: Locale) {
  const rows = await db.query<{
    id: string; label: unknown; title: unknown; subtitle: unknown; cta_label: unknown; link_url: string | null;
    collection_slug: string | null; image_path: string | null; theme: "dark" | "light"; show_countdown: boolean; ends_at: unknown;
  }>(
    `select o.id, o.label, o.title, o.subtitle, o.cta_label, o.link_url, c.slug as collection_slug, o.image_path,
            o.theme, o.show_countdown, o.ends_at
       from public.offers o left join public.collections c on c.id = o.collection_id and c.is_published
      where o.is_active and (o.starts_at is null or o.starts_at <= now()) and (o.ends_at is null or o.ends_at > now())
      order by o.sort_order, o.created_at desc`,
  );
  return rows.map((o) => ({
    id: o.id,
    label: pickOrNull(o.label, locale),
    title: pick(o.title, locale),
    subtitle: pickOrNull(o.subtitle, locale),
    ctaLabel: pickOrNull(o.cta_label, locale),
    href: o.link_url ?? (o.collection_slug ? `/collections/${o.collection_slug}` : null),
    image: o.image_path ? { url: imageUrl(o.image_path) ?? "", alt: "" } : null,
    theme: o.theme,
    countdownEndsAt: o.show_countdown ? iso(o.ends_at) : null,
  }));
}

export async function getLooks(db: Db, locale: Locale, collectionId: string | null) {
  const rows = await db.query<{ id: string; image_path: string; alt: unknown; name: unknown; discount_percent: number | null; slugs: string[] | null }>(
    `select l.id, l.image_path, l.alt, l.name, l.discount_percent,
            array_agg(p.slug order by lp.sort_order) filter (where p.id is not null) as slugs
       from public.looks l
       left join public.look_products lp on lp.look_id = l.id
       left join public.products p on p.id = lp.product_id and p.is_published
      where l.is_published and ($1::uuid is null or l.collection_id = $1)
      group by l.id order by l.sort_order, l.id limit 24`,
    [collectionId],
  );
  const colors = await lookColorSets(db, rows.map((l) => l.id));
  return rows.map((l, i) => {
    const alt = pickOrNull(l.alt, locale) ?? pickOrNull(l.name, locale) ?? `Look ${i + 1}`;
    return {
      id: l.id,
      image: { url: imageUrl(l.image_path) ?? "", alt },
      name: pickOrNull(l.name, locale),
      discountPercent: l.discount_percent === null ? null : Number(l.discount_percent),
      productSlugs: l.slugs ?? [],
      ...lookColorsOut(colors.get(l.id), alt),
    };
  });
}

export type LookPieceColor = { slug: string; color: string; hex: string | null };
type LookColorSet = { pieceColors: LookPieceColor[]; versions: { id: string; image_path: string; colors: LookPieceColor[] }[] };

/**
 * The colors worn in each look's main photo (`pieceColors`) and its color versions (other photos of the same
 * model in other colors). Only published pieces are listed, in the look's order; pieces without a color are left out.
 * The dot color comes from the product's variant of that color (owner-chosen hex), else the common-name fallback.
 */
export async function lookColorSets(db: Db, lookIds: string[]): Promise<Map<string, LookColorSet>> {
  const out = new Map<string, LookColorSet>();
  if (!lookIds.length) return out;
  const [pieces, versions] = await Promise.all([
    db.query<{ look_id: string; product_id: string; slug: string; color: string | null }>(
      `select lp.look_id, lp.product_id, p.slug, lp.color from public.look_products lp
         join public.products p on p.id = lp.product_id and p.is_published
        where lp.look_id = any($1::uuid[]) order by lp.look_id, lp.sort_order, p.id`,
      [lookIds],
    ),
    db.query<{ id: string; look_id: string; image_path: string; colors: Record<string, string | null> | null }>(
      `select id, look_id, image_path, colors from public.look_versions where look_id = any($1::uuid[]) order by look_id, sort_order, created_at, id`,
      [lookIds],
    ),
  ]);
  const productIds = [...new Set(pieces.map((p) => p.product_id))];
  const hexRows = productIds.length
    ? await db.query<{ product_id: string; color: string; color_hex: string }>(
        `select distinct on (product_id, lower(color)) product_id, lower(color) as color, color_hex from public.product_variants
          where product_id = any($1::uuid[]) and color_hex is not null order by product_id, lower(color), color_hex`,
        [productIds],
      )
    : [];
  const hexOf = new Map(hexRows.map((h) => [`${h.product_id}|${h.color}`, h.color_hex]));
  const colorOut = (productId: string, slug: string, color: string | null | undefined): LookPieceColor | null => {
    const c = color?.trim();
    return c ? { slug, color: c, hex: swatchHex(c, hexOf.get(`${productId}|${c.toLowerCase()}`)) } : null;
  };
  for (const id of lookIds) {
    const own = pieces.filter((p) => p.look_id === id);
    out.set(id, {
      pieceColors: own.map((p) => colorOut(p.product_id, p.slug, p.color)).filter((x): x is LookPieceColor => !!x),
      versions: versions
        .filter((v) => v.look_id === id)
        .map((v) => ({
          id: v.id,
          image_path: v.image_path,
          colors: own.map((p) => colorOut(p.product_id, p.slug, v.colors?.[p.product_id])).filter((x): x is LookPieceColor => !!x),
        })),
    });
  }
  return out;
}

/** Public `pieceColors` + `versions` of one look. */
export function lookColorsOut(set: LookColorSet | undefined, alt: string) {
  return {
    pieceColors: set?.pieceColors ?? [],
    versions: (set?.versions ?? []).map((v) => ({ id: v.id, image: { url: imageUrl(v.image_path) ?? "", alt }, colors: v.colors })),
  };
}

/** Group summaries into rows, in the order categories first appear. */
export function groupRows(rows: (SummaryRow & { category_sort?: number })[], locale: Locale, perRow = 12) {
  const map = new Map<string, { category: { slug: string; name: string }; products: ReturnType<typeof toSummary>[] }>();
  for (const r of rows) {
    const row = map.get(r.category_slug) ?? { category: { slug: r.category_slug, name: pick(r.category_name, locale) }, products: [] };
    if (row.products.length < perRow) row.products.push(toSummary(r, locale));
    map.set(r.category_slug, row);
  }
  return [...map.values()];
}

export const WHY_ICONS = ["truck", "shield", "refresh", "headset", "card", "gift", "star", "heart"] as const;

/** "Why us" block, or null when switched off / empty. */
export async function getWhyUs(db: Db, locale: Locale) {
  const v = (await getSetting(db, "why_us")) as { enabled?: boolean; title?: unknown; items?: { icon?: string; title?: unknown; text?: unknown }[] } | null;
  if (!v || v.enabled === false || !v.items?.length) return null;
  return {
    title: pick(v.title, locale),
    items: v.items.map((i) => ({ icon: i.icon ?? "star", title: pick(i.title, locale), text: pickOrNull(i.text, locale) })),
  };
}

export async function getNewsletter(db: Db, locale: Locale) {
  const v = (await getSetting(db, "newsletter")) as { enabled?: boolean; title?: unknown; subtitle?: unknown; button?: unknown } | null;
  if (!v || v.enabled === false) return null;
  return { title: pick(v.title, locale), subtitle: pickOrNull(v.subtitle, locale), button: pick(v.button, locale) };
}

export async function getCategoryCards(db: Db, locale: Locale) {
  const rows = await db.query<{ id: string; title: unknown; subtitle: unknown; image_path: string; link_url: string | null }>(
    `select id, title, subtitle, image_path, link_url from public.home_cards where is_active order by sort_order, created_at, id`,
  );
  return rows.map((r) => ({
    id: r.id,
    title: pick(r.title, locale),
    subtitle: pickOrNull(r.subtitle, locale),
    image: { url: imageUrl(r.image_path) ?? "", alt: pick(r.title, locale) },
    href: r.link_url,
  }));
}
