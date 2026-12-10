import { z } from "@hono/zod-openapi";
import type { Query } from "./db.js";
import { full, pickOrNull, type Locale } from "./i18n.js";
import { imageUrl } from "./media.js";

/**
 * Size guides: one measurement table per kind of garment. A product uses its own guide, else the guide of its
 * category or of the nearest category above it (Vestes > Doudounes inherits from Vestes).
 */

/** Common measurements: the storefront gets their label in the visitor's language unless the owner wrote his own. */
export const MEASURES = {
  chest: { ar: "الصدر", fr: "Poitrine", en: "Chest" },
  waist: { ar: "الخصر", fr: "Taille", en: "Waist" },
  hips: { ar: "الورك", fr: "Hanches", en: "Hips" },
  length: { ar: "الطول", fr: "Longueur", en: "Length" },
  shoulders: { ar: "الأكتاف", fr: "Épaules", en: "Shoulders" },
  sleeve: { ar: "الكم", fr: "Manche", en: "Sleeve" },
  inseam: { ar: "طول الساق الداخلي", fr: "Entrejambe", en: "Inseam" },
  thigh: { ar: "الفخذ", fr: "Cuisse", en: "Thigh" },
  foot: { ar: "طول القدم", fr: "Longueur du pied", en: "Foot length" },
  height: { ar: "القامة", fr: "Stature", en: "Height" },
  age: { ar: "العمر", fr: "Âge", en: "Age" },
  eu: { ar: "EU", fr: "EU", en: "EU" },
  uk: { ar: "UK", fr: "UK", en: "UK" },
  us: { ar: "US", fr: "US", en: "US" },
} as const;
export const MEASURE_KEYS = ["custom", ...Object.keys(MEASURES)] as [string, ...string[]];

export type GuideColumn = { key: string; label?: { ar?: string; fr?: string; en?: string } | null };
export type GuideRow = { size: string; values: string[]; heightMin?: number | null; heightMax?: number | null; weightMin?: number | null; weightMax?: number | null };
export type GuideDbRow = {
  id: string; name: string; title: unknown; intro: unknown; unit: "cm" | "in"; columns: GuideColumn[] | null; rows: GuideRow[] | null;
  how_to: unknown; fit_note: unknown; image_path: string | null; sort_order: number;
};
export const GUIDE_SELECT = `select g.id, g.name, g.title, g.intro, g.unit, g.columns, g.rows, g.how_to, g.fit_note, g.image_path, g.sort_order from public.size_guides g`;

const FitSchema = z.object({
  heightMin: z.number().int().nullable(), heightMax: z.number().int().nullable(),
  weightMin: z.number().int().nullable(), weightMax: z.number().int().nullable(),
});
export const SizeGuideSchema = z
  .object({
    id: z.string().uuid(),
    title: z.string().nullable(),
    /** Short text above the table (null = none). */
    intro: z.string().nullable(),
    unit: z.enum(["cm", "in"]),
    /** Measurement columns, labels already in the visitor's language. */
    columns: z.array(z.object({ key: z.string(), label: z.string() })),
    /** One row per size; `values` follows `columns`. `fit` = the height (cm) / weight (kg) range the size suits (for "find my size"). */
    rows: z.array(z.object({ size: z.string(), values: z.array(z.string()), fit: FitSchema.nullable() })),
    /** "How to measure" text (`- item` lines; null = none). */
    howToMeasure: z.string().nullable(),
    /** Diagram showing where to measure (null = none). */
    image: z.string().nullable(),
    /** Fit advice, e.g. "runs small: take one size up" (null = none). */
    fitNote: z.string().nullable(),
    /** True when at least two sizes have a height or weight range, so "find my size" can work. */
    hasFinder: z.boolean(),
  })
  .openapi("SizeGuide");

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v) : null);
const fitOf = (r: GuideRow) => {
  const f = { heightMin: num(r.heightMin), heightMax: num(r.heightMax), weightMin: num(r.weightMin), weightMax: num(r.weightMax) };
  return Object.values(f).some((v) => v !== null) ? f : null;
};

export function guideOut(g: GuideDbRow, locale: Locale): z.infer<typeof SizeGuideSchema> {
  const columns = (g.columns ?? []).map((c) => ({
    key: c.key,
    label: pickOrNull(c.label, locale) ?? (c.key in MEASURES ? MEASURES[c.key as keyof typeof MEASURES][locale] : c.key),
  }));
  const rows = (g.rows ?? []).map((r) => ({ size: r.size, values: columns.map((_, i) => r.values?.[i] ?? ""), fit: fitOf(r) }));
  return {
    id: g.id,
    title: pickOrNull(g.title, locale),
    intro: pickOrNull(g.intro, locale),
    unit: g.unit,
    columns,
    rows,
    howToMeasure: pickOrNull(g.how_to, locale),
    image: imageUrl(g.image_path),
    fitNote: pickOrNull(g.fit_note, locale),
    hasFinder: rows.filter((r) => r.fit).length >= 2,
  };
}

/** Dashboard shape (every language, raw ranges). */
export function guideAdminOut(g: GuideDbRow & { categories?: number; products?: number }) {
  return {
    id: g.id,
    name: g.name,
    title: full(g.title),
    intro: full(g.intro),
    unit: g.unit,
    columns: (g.columns ?? []).map((c) => ({ key: c.key, label: full(c.label ?? null) })),
    rows: (g.rows ?? []).map((r) => ({ size: r.size, values: (g.columns ?? []).map((_, i) => r.values?.[i] ?? ""), heightMin: num(r.heightMin), heightMax: num(r.heightMax), weightMin: num(r.weightMin), weightMax: num(r.weightMax) })),
    howToMeasure: full(g.how_to),
    fitNote: full(g.fit_note),
    imageUrl: imageUrl(g.image_path),
    usedBy: { categories: Number(g.categories ?? 0), products: Number(g.products ?? 0) },
  };
}

/** The guide id each product uses: its own, else its category's or the nearest category above it. */
export async function guideIdsFor(q: Query, productIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!productIds.length) return out;
  const rows = await q.query<{ product_id: string; guide_id: string | null }>(
    `with recursive up as (
        select p.id as product_id, p.size_guide_id as own, c.id as cat_id, c.parent_id, c.size_guide_id as cat_guide, 0 as lvl
          from public.products p join public.categories c on c.id = p.category_id
         where p.id = any($1::uuid[])
        union all
        select up.product_id, up.own, k.id, k.parent_id, k.size_guide_id, up.lvl + 1
          from up join public.categories k on k.id = up.parent_id
         where up.cat_guide is null and up.lvl < 10)
     select distinct on (product_id) product_id, coalesce(own, cat_guide) as guide_id
       from up order by product_id, (coalesce(own, cat_guide) is null), lvl`,
    [productIds],
  );
  for (const r of rows) if (r.guide_id) out.set(r.product_id, r.guide_id);
  return out;
}

export async function loadGuide(q: Query, id: string): Promise<GuideDbRow | null> {
  return (await q.query<GuideDbRow>(`${GUIDE_SELECT} where g.id = $1`, [id]))[0] ?? null;
}
