import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { ApiError, ErrorSchema } from "../lib/errors.js";
import { OptionalI18nSchema, toJson } from "../lib/i18n.js";
import { toStoredPath } from "../lib/media.js";
import { moveRow } from "../lib/reorder.js";
import { GUIDE_SELECT, MEASURE_KEYS, guideAdminOut, type GuideDbRow } from "../lib/size-guides.js";
import type { AppEnv } from "../lib/types.js";

const json = <T extends z.ZodTypeAny>(schema: T, description: string) => ({ description, content: { "application/json": { schema } } });
const body = <T extends z.ZodTypeAny>(schema: T) => ({ required: true, content: { "application/json": { schema } } });
const errors = { 401: json(ErrorSchema, "Missing or invalid token"), 403: json(ErrorSchema, "Not an admin"), 404: json(ErrorSchema, "Not found"), 422: json(ErrorSchema, "Invalid input") };
const security = [{ bearerAuth: [] }];
const Id = z.object({ id: z.string().uuid() });
const empty = { ar: "", fr: "", en: "" };

export const adminSizeGuideRoutes = new OpenAPIHono<AppEnv>();

const Range = z.number().int().min(0).max(300).nullable().default(null);
const AdminSizeGuide = z
  .object({
    id: z.string().uuid(),
    /** The owner's own label (only in the dashboard), e.g. "Hauts homme". */
    name: z.string(),
    title: OptionalI18nSchema,
    intro: OptionalI18nSchema,
    unit: z.enum(["cm", "in"]),
    /** `key` = a common measurement (its label is translated for the visitor) or "custom" with the owner's own label. */
    columns: z.array(z.object({ key: z.string(), label: OptionalI18nSchema })),
    rows: z.array(z.object({
      size: z.string(),
      values: z.array(z.string()),
      /** Height (cm) and weight (kg) this size suits, for "find my size" (null = not set). */
      heightMin: z.number().int().nullable(), heightMax: z.number().int().nullable(),
      weightMin: z.number().int().nullable(), weightMax: z.number().int().nullable(),
    })),
    howToMeasure: OptionalI18nSchema,
    fitNote: OptionalI18nSchema,
    imageUrl: z.string().nullable(),
    /** How many categories / products use it directly. */
    usedBy: z.object({ categories: z.number().int(), products: z.number().int() }),
  })
  .openapi("AdminSizeGuide");

const SizeGuideInput = z
  .object({
    name: z.string().trim().min(1).max(60),
    title: OptionalI18nSchema.default(empty),
    intro: OptionalI18nSchema.default(empty),
    unit: z.enum(["cm", "in"]).default("cm"),
    columns: z.array(z.object({ key: z.enum(MEASURE_KEYS), label: OptionalI18nSchema.default(empty) })).min(1).max(8),
    rows: z.array(z.object({
      size: z.string().trim().min(1).max(12),
      values: z.array(z.string().trim().max(20)).max(8),
      heightMin: Range, heightMax: Range, weightMin: Range, weightMax: Range,
    })).min(1).max(24),
    howToMeasure: OptionalI18nSchema.default(empty),
    fitNote: OptionalI18nSchema.default(empty),
    imageUrl: z.string().max(1000).refine((v) => !v.startsWith("data:"), "Inline images are not allowed; upload the file").nullable().default(null),
  })
  .superRefine((g, ctx) => {
    g.columns.forEach((c, i) => {
      if (c.key === "custom" && !c.label.ar && !c.label.fr && !c.label.en) ctx.addIssue({ code: "custom", path: ["columns", i, "label"], message: "A custom column needs a name" });
    });
    const seen = new Set<string>();
    g.rows.forEach((r, i) => {
      if (r.values.length > g.columns.length) ctx.addIssue({ code: "custom", path: ["rows", i, "values"], message: "More values than columns" });
      if (seen.has(r.size.toLowerCase())) ctx.addIssue({ code: "custom", path: ["rows", i, "size"], message: "This size appears twice" });
      seen.add(r.size.toLowerCase());
      for (const [a, b] of [["heightMin", "heightMax"], ["weightMin", "weightMax"]] as const) {
        if (r[a] !== null && r[b] !== null && r[a]! > r[b]!) ctx.addIssue({ code: "custom", path: ["rows", i, a], message: "The minimum is above the maximum" });
      }
    });
  })
  .openapi("SizeGuideInput");

const LIST = `${GUIDE_SELECT.replace("from public.size_guides g", `,
    (select count(*)::int from public.categories c where c.size_guide_id = g.id) as categories,
    (select count(*)::int from public.products p where p.size_guide_id = g.id) as products
  from public.size_guides g`)}`;
type ListRow = GuideDbRow & { categories: number; products: number };

async function save(db: import("../lib/db.js").Db, id: string | null, b: z.infer<typeof SizeGuideInput>) {
  const cols = b.columns.map((c) => ({ key: c.key, ...(c.key === "custom" || c.label.ar || c.label.fr || c.label.en ? { label: c.label } : {}) }));
  const rows = b.rows.map((r) => ({ ...r, values: b.columns.map((_, i) => r.values[i] ?? "") }));
  const params = [b.name, toJson(b.title), toJson(b.intro), b.unit, JSON.stringify(cols), JSON.stringify(rows), toJson(b.howToMeasure), toJson(b.fitNote), toStoredPath(b.imageUrl)];
  if (id) {
    const r = await db.query<{ id: string }>(
      `update public.size_guides set name = $2, title = $3::jsonb, intro = $4::jsonb, unit = $5, columns = $6::jsonb, rows = $7::jsonb, how_to = $8::jsonb, fit_note = $9::jsonb, image_path = $10
        where id = $1 returning id`,
      [id, ...params],
    );
    if (!r.length) throw new ApiError(404, "not_found", "Size guide not found");
  } else {
    id = (await db.query<{ id: string }>(
      `insert into public.size_guides (name, title, intro, unit, columns, rows, how_to, fit_note, image_path, sort_order)
       values ($1, $2::jsonb, $3::jsonb, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8::jsonb, $9, coalesce((select max(sort_order) + 1 from public.size_guides), 0)) returning id`,
      params,
    ))[0]!.id;
  }
  return guideAdminOut((await db.query<ListRow>(`${LIST} where g.id = $1`, [id]))[0]!);
}

adminSizeGuideRoutes.openapi(
  createRoute({ method: "get", path: "/admin/size-guides", tags: ["Admin"], security, summary: "Size guides in display order", responses: { 200: json(z.array(AdminSizeGuide), "OK"), ...errors } }),
  async (c) => c.json((await c.get("db").query<ListRow>(`${LIST} order by g.sort_order, g.created_at, g.id`)).map(guideAdminOut), 200),
);
adminSizeGuideRoutes.openapi(
  createRoute({ method: "post", path: "/admin/size-guides", tags: ["Admin"], security, summary: "Add a size guide", request: { body: body(SizeGuideInput) }, responses: { 200: json(AdminSizeGuide, "Created"), ...errors } }),
  async (c) => c.json(await save(c.get("db"), null, c.req.valid("json")), 200),
);
adminSizeGuideRoutes.openapi(
  createRoute({ method: "put", path: "/admin/size-guides/{id}", tags: ["Admin"], security, summary: "Edit a size guide", request: { params: Id, body: body(SizeGuideInput) }, responses: { 200: json(AdminSizeGuide, "Updated"), ...errors } }),
  async (c) => c.json(await save(c.get("db"), c.req.valid("param").id, c.req.valid("json")), 200),
);
adminSizeGuideRoutes.openapi(
  createRoute({ method: "delete", path: "/admin/size-guides/{id}", tags: ["Admin"], security, summary: "Delete a size guide (its categories and products are left without one)", request: { params: Id }, responses: { 200: json(z.object({ ok: z.literal(true) }), "Deleted"), ...errors } }),
  async (c) => {
    const r = await c.get("db").query(`delete from public.size_guides where id = $1 returning id`, [c.req.valid("param").id]);
    if (!r.length) throw new ApiError(404, "not_found", "Size guide not found");
    return c.json({ ok: true as const }, 200);
  },
);
adminSizeGuideRoutes.openapi(
  createRoute({ method: "post", path: "/admin/size-guides/{id}/move", tags: ["Admin"], security, summary: "Move a size guide one step earlier (-1) or later (+1)", request: { params: Id, body: body(z.object({ direction: z.union([z.literal(-1), z.literal(1)]) })) }, responses: { 200: json(z.object({ ok: z.literal(true) }), "Moved"), ...errors } }),
  async (c) => {
    await moveRow(c.get("db"), "size_guides", c.req.valid("param").id, c.req.valid("json").direction);
    return c.json({ ok: true as const }, 200);
  },
);
