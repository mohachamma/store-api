import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { ApiError, ErrorSchema } from "../lib/errors.js";
import type { Context } from "hono";
import { canSeeCosts, ownerScope } from "../lib/permissions.js";
import { assertOwnProduct, assertOwnVariants } from "../lib/product-scope.js";
import { full, I18nSchema, LocaleQuery, OptionalI18nSchema, pick, toJson, type Locale } from "../lib/i18n.js";
import { imageUrl, toStoredPath } from "../lib/media.js";
import { moveRow } from "../lib/reorder.js";
import { slugify, slugSource, uniqueSlug } from "../lib/slug.js";
import type { AppEnv } from "../lib/types.js";
import { AUDIENCES, type Audience } from "../lib/audience.js";
import { cleanCode, storeEan13 } from "../lib/barcodes.js";

const json = <T extends z.ZodTypeAny>(schema: T, description: string) => ({ description, content: { "application/json": { schema } } });
const body = <T extends z.ZodTypeAny>(schema: T) => ({ required: true, content: { "application/json": { schema } } });
const errors = { 401: json(ErrorSchema, "Missing or invalid token"), 403: json(ErrorSchema, "Not an admin"), 404: json(ErrorSchema, "Not found"), 409: json(ErrorSchema, "Conflict"), 422: json(ErrorSchema, "Invalid input") };
const security = [{ bearerAuth: [] }];
const Ok = z.object({ ok: z.literal(true) }).openapi("Ok");
const Id = z.object({ id: z.string().uuid() });
const ImageRef = z.string().min(1).max(1000).refine((v) => !v.startsWith("data:"), "Inline images are not allowed; upload the file");
const NullableImage = z.string().max(1000).refine((v) => !v.startsWith("data:"), "Inline images are not allowed; upload the file").nullable();
const like = (s: string) => `%${s.replace(/[\\%_]/g, "\\$&")}%`;

export const adminCatalogRoutes = new OpenAPIHono<AppEnv>();

// ---------------------------------------------------------------------------
// Categories
// ---------------------------------------------------------------------------
const AdminCategory = z
  .object({
    id: z.string().uuid(),
    slug: z.string(),
    name: OptionalI18nSchema,
    imageUrl: z.string().nullable(),
    isActive: z.boolean(),
    productCount: z.number().int(),
    /** The category it sits under (null = top level), e.g. Doudounes under Vestes. */
    parentId: z.string().uuid().nullable(),
    /** 0 for a top-level category, 1 for its sub-categories… The list is in tree order (each category right before its sub-categories). */
    depth: z.number().int(),
    /** Size guide of the category (its sub-categories and products use it unless they have their own; null = none / inherited). */
    sizeGuideId: z.string().uuid().nullable(),
  })
  .openapi("AdminCategory");
const CategoryInput = z
  .object({
    name: I18nSchema,
    imageUrl: NullableImage.default(null),
    isActive: z.boolean().default(true),
    /** null = top level; omitted on an edit = unchanged. */
    parentId: z.string().uuid().nullable().optional(),
    /** null = none (inherited from the category above); omitted on an edit = unchanged. */
    sizeGuideId: z.string().uuid().nullable().optional(),
  })
  .openapi("CategoryInput");
type CatRow = { id: string; slug: string; name: unknown; image_path: string | null; is_active: boolean; n: number; parent_id: string | null; sort_order: number; created_at: string; size_guide_id: string | null };
const CAT_SELECT = `select c.id, c.slug, c.name, c.image_path, c.is_active, c.parent_id, c.sort_order, c.created_at, c.size_guide_id, (select count(*)::int from public.products p where p.category_id = c.id) as n from public.categories c`;
const MAX_DEPTH = 3; // Vestes (0) > Doudounes (1) > … (2) > … (3)

/** Categories in tree order with their depth. */
function treeOrder(rows: CatRow[]) {
  const kids = new Map<string | null, CatRow[]>();
  const ids = new Set(rows.map((r) => r.id));
  for (const r of rows) {
    const parent = r.parent_id && ids.has(r.parent_id) ? r.parent_id : null;
    kids.set(parent, [...(kids.get(parent) ?? []), r]);
  }
  const out: Array<CatRow & { depth: number }> = [];
  const walk = (parent: string | null, depth: number) => {
    for (const r of kids.get(parent) ?? []) {
      out.push({ ...r, depth });
      walk(r.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}
const catOut = (r: CatRow & { depth: number }) => ({ id: r.id, slug: r.slug, name: full(r.name), imageUrl: imageUrl(r.image_path), isActive: r.is_active, productCount: Number(r.n), parentId: r.parent_id, depth: r.depth, sizeGuideId: r.size_guide_id });
async function allCategories(q: import("../lib/db.js").Query) {
  return treeOrder(await q.query<CatRow>(`${CAT_SELECT} order by c.sort_order, c.created_at, c.id`));
}
async function oneCategory(q: import("../lib/db.js").Query, id: string) {
  const r = (await allCategories(q)).find((x) => x.id === id);
  if (!r) throw new ApiError(404, "not_found", "Category not found");
  return catOut(r);
}

/** Refuses a parent that does not exist, that is the category itself or one of its sub-categories, or that makes the tree too deep. */
async function checkParent(q: import("../lib/db.js").Query, id: string | null, parentId: string | null) {
  if (!parentId) return;
  const rows = await q.query<{ id: string; parent_id: string | null }>(`select id, parent_id from public.categories`);
  const parentOf = new Map(rows.map((r) => [r.id, r.parent_id]));
  if (!parentOf.has(parentId)) throw new ApiError(422, "unknown_parent", "The parent category does not exist");
  // depth of the parent, and refuse cycles
  let depth = 0;
  for (let cur: string | null = parentId; cur; cur = parentOf.get(cur) ?? null) {
    if (cur === id) throw new ApiError(422, "category_cycle", "A category cannot be placed under itself or one of its sub-categories");
    if (++depth > 20) break;
  }
  // height of the subtree being moved
  let height = 0;
  if (id) {
    const childrenOf = new Map<string, string[]>();
    for (const r of rows) if (r.parent_id) childrenOf.set(r.parent_id, [...(childrenOf.get(r.parent_id) ?? []), r.id]);
    const h = (n: string): number => Math.max(0, ...(childrenOf.get(n) ?? []).map((k) => 1 + h(k)));
    height = h(id);
  }
  if (depth + height > MAX_DEPTH) throw new ApiError(422, "category_too_deep", `At most ${MAX_DEPTH + 1} levels of categories`);
}

async function checkGuide(q: import("../lib/db.js").Query, id: string | null | undefined) {
  if (id && !(await q.query(`select 1 from public.size_guides where id = $1`, [id])).length) throw new ApiError(422, "unknown_size_guide", "The size guide does not exist");
}

adminCatalogRoutes.openapi(
  createRoute({ method: "get", path: "/admin/categories", tags: ["Admin"], security, summary: "All categories (including hidden) in tree order: each category comes right before its sub-categories", responses: { 200: json(z.array(AdminCategory), "OK"), ...errors } }),
  async (c) => c.json((await allCategories(c.get("db"))).map(catOut), 200),
);
adminCatalogRoutes.openapi(
  createRoute({ method: "post", path: "/admin/categories", tags: ["Admin"], security, summary: "Add a category (appended at the end of its parent's sub-categories)", request: { body: body(CategoryInput) }, responses: { 200: json(AdminCategory, "Created"), ...errors } }),
  async (c) => {
    const b = c.req.valid("json");
    const db = c.get("db");
    const id = await db.tx(async (q) => {
      await checkParent(q, null, b.parentId ?? null);
      await checkGuide(q, b.sizeGuideId);
      const slug = await uniqueSlug(q, "categories", slugify(slugSource(b.name), "category"));
      const r = await q.query<{ id: string }>(
        `insert into public.categories (slug, name, image_path, is_active, parent_id, size_guide_id, sort_order)
         values ($1, $2::jsonb, $3, $4, $5, $6, coalesce((select max(sort_order) + 1 from public.categories), 0)) returning id`,
        [slug, toJson(b.name), toStoredPath(b.imageUrl), b.isActive, b.parentId ?? null, b.sizeGuideId ?? null],
      );
      return r[0]!.id;
    });
    return c.json(await oneCategory(db, id), 200);
  },
);
adminCatalogRoutes.openapi(
  createRoute({ method: "put", path: "/admin/categories/{id}", tags: ["Admin"], security, summary: "Edit a category (its URL slug never changes)", request: { params: Id, body: body(CategoryInput) }, responses: { 200: json(AdminCategory, "Updated"), ...errors } }),
  async (c) => {
    const { id } = c.req.valid("param");
    const b = c.req.valid("json");
    const db = c.get("db");
    await db.tx(async (q) => {
      if (!(await q.query(`select 1 from public.categories where id = $1 for update`, [id])).length) throw new ApiError(404, "not_found", "Category not found");
      if (b.parentId !== undefined) await checkParent(q, id, b.parentId);
      if (b.sizeGuideId !== undefined) {
        await checkGuide(q, b.sizeGuideId);
        await q.query(`update public.categories set size_guide_id = $2 where id = $1`, [id, b.sizeGuideId]);
      }
      await q.query(
        `update public.categories set name = $2::jsonb, image_path = $3, is_active = $4,
                parent_id = case when $5::boolean then $6::uuid else parent_id end,
                sort_order = case when $5::boolean and parent_id is distinct from $6::uuid then coalesce((select max(sort_order) + 1 from public.categories), 0) else sort_order end
          where id = $1`,
        [id, toJson(b.name), toStoredPath(b.imageUrl), b.isActive, b.parentId !== undefined, b.parentId ?? null],
      );
    });
    return c.json(await oneCategory(db, id), 200);
  },
);
adminCatalogRoutes.openapi(
  createRoute({ method: "delete", path: "/admin/categories/{id}", tags: ["Admin"], security, summary: "Delete an empty category (refused while it still has products)", request: { params: Id }, responses: { 200: json(Ok, "Deleted"), ...errors } }),
  async (c) => {
    const { id } = c.req.valid("param");
    const db = c.get("db");
    const n = (await db.query<{ n: number }>(`select count(*)::int as n from public.products where category_id = $1`, [id]))[0]?.n ?? 0;
    if (Number(n) > 0) throw new ApiError(409, "category_not_empty", "Move or delete the category's products first");
    if ((await db.query(`select 1 from public.categories where parent_id = $1 limit 1`, [id])).length) throw new ApiError(409, "category_has_children", "Move or delete its sub-categories first");
    const r = await db.query(`delete from public.categories where id = $1 returning id`, [id]);
    if (!r.length) throw new ApiError(404, "not_found", "Category not found");
    return c.json({ ok: true as const }, 200);
  },
);
adminCatalogRoutes.openapi(
  createRoute({ method: "post", path: "/admin/categories/{id}/move", tags: ["Admin"], security, summary: "Move a category one step earlier (-1) or later (+1) among its sister categories", request: { params: Id, body: body(z.object({ direction: z.union([z.literal(-1), z.literal(1)]) })) }, responses: { 200: json(Ok, "Moved"), ...errors } }),
  async (c) => {
    await moveRow(c.get("db"), "categories", c.req.valid("param").id, c.req.valid("json").direction);
    return c.json({ ok: true as const }, 200);
  },
);

// ---------------------------------------------------------------------------
// Collections
// ---------------------------------------------------------------------------
const AdminCollection = z
  .object({ id: z.string().uuid(), slug: z.string(), title: OptionalI18nSchema, subtitle: OptionalI18nSchema, heroUrl: z.string().nullable(), isPublished: z.boolean(), productIds: z.array(z.string().uuid()) })
  .openapi("AdminCollection");
const CollectionInput = z
  .object({ title: I18nSchema, subtitle: OptionalI18nSchema.default({ ar: "", fr: "", en: "" }), heroUrl: NullableImage.default(null), isPublished: z.boolean().default(false), productIds: z.array(z.string().uuid()).max(500).default([]) })
  .openapi("CollectionInput");
type ColRow = { id: string; slug: string; title: unknown; subtitle: unknown; hero_path: string | null; is_published: boolean; product_ids: string[] | null };
const colOut = (r: ColRow) => ({ id: r.id, slug: r.slug, title: full(r.title), subtitle: full(r.subtitle), heroUrl: imageUrl(r.hero_path), isPublished: r.is_published, productIds: r.product_ids ?? [] });
const COL_SELECT = `select c.id, c.slug, c.title, c.subtitle, c.hero_path, c.is_published,
  (select array_agg(cp.product_id order by cp.sort_order) from public.collection_products cp where cp.collection_id = c.id) as product_ids
  from public.collections c`;

adminCatalogRoutes.openapi(
  createRoute({ method: "get", path: "/admin/collections", tags: ["Admin"], security, summary: "All collections with their product ids", responses: { 200: json(z.array(AdminCollection), "OK"), ...errors } }),
  async (c) => c.json((await c.get("db").query<ColRow>(`${COL_SELECT} order by c.sort_order, c.created_at, c.id`)).map(colOut), 200),
);

const saveCollection = async (db: import("../lib/db.js").Db, id: string | null, b: z.infer<typeof CollectionInput>) =>
  db.tx(async (q) => {
    let cid = id;
    if (cid) {
      const r = await q.query(`update public.collections set title = $2::jsonb, subtitle = $3::jsonb, hero_path = $4, is_published = $5 where id = $1 returning id`, [cid, toJson(b.title), toJson(b.subtitle), toStoredPath(b.heroUrl), b.isPublished]);
      if (!r.length) throw new ApiError(404, "not_found", "Collection not found");
    } else {
      const slug = await uniqueSlug(q, "collections", slugify(slugSource(b.title), "collection"));
      cid = (await q.query<{ id: string }>(
        `insert into public.collections (slug, title, subtitle, hero_path, is_published, sort_order)
         values ($1, $2::jsonb, $3::jsonb, $4, $5, coalesce((select max(sort_order) + 1 from public.collections), 0)) returning id`,
        [slug, toJson(b.title), toJson(b.subtitle), toStoredPath(b.heroUrl), b.isPublished],
      ))[0]!.id;
    }
    await q.query(`delete from public.collection_products where collection_id = $1`, [cid]);
    const ids = [...new Set(b.productIds)];
    if (ids.length) {
      const ok = await q.query<{ id: string }>(`select id from public.products where id = any($1::uuid[])`, [ids]);
      if (ok.length !== ids.length) throw new ApiError(422, "unknown_product", "One of the products does not exist");
      await q.query(`insert into public.collection_products (collection_id, product_id, sort_order) select $1, x.id, x.ord - 1 from unnest($2::uuid[]) with ordinality as x(id, ord)`, [cid, ids]);
    }
    return (await q.query<ColRow>(`${COL_SELECT} where c.id = $1`, [cid]))[0]!;
  });

adminCatalogRoutes.openapi(
  createRoute({ method: "post", path: "/admin/collections", tags: ["Admin"], security, summary: "Create a collection with its products (in the given order)", request: { body: body(CollectionInput) }, responses: { 200: json(AdminCollection, "Created"), ...errors } }),
  async (c) => c.json(colOut(await saveCollection(c.get("db"), null, c.req.valid("json"))), 200),
);
adminCatalogRoutes.openapi(
  createRoute({ method: "put", path: "/admin/collections/{id}", tags: ["Admin"], security, summary: "Edit a collection (the product list is replaced)", request: { params: Id, body: body(CollectionInput) }, responses: { 200: json(AdminCollection, "Updated"), ...errors } }),
  async (c) => c.json(colOut(await saveCollection(c.get("db"), c.req.valid("param").id, c.req.valid("json"))), 200),
);
adminCatalogRoutes.openapi(
  createRoute({ method: "delete", path: "/admin/collections/{id}", tags: ["Admin"], security, summary: "Delete a collection (its products stay)", request: { params: Id }, responses: { 200: json(Ok, "Deleted"), ...errors } }),
  async (c) => {
    const r = await c.get("db").query(`delete from public.collections where id = $1 returning id`, [c.req.valid("param").id]);
    if (!r.length) throw new ApiError(404, "not_found", "Collection not found");
    return c.json({ ok: true as const }, 200);
  },
);
adminCatalogRoutes.openapi(
  createRoute({ method: "post", path: "/admin/collections/{id}/move", tags: ["Admin"], security, summary: "Move a collection one step earlier (-1) or later (+1)", request: { params: Id, body: body(z.object({ direction: z.union([z.literal(-1), z.literal(1)]) })) }, responses: { 200: json(Ok, "Moved"), ...errors } }),
  async (c) => {
    await moveRow(c.get("db"), "collections", c.req.valid("param").id, c.req.valid("json").direction);
    return c.json({ ok: true as const }, 200);
  },
);

// ---------------------------------------------------------------------------
// Products
// ---------------------------------------------------------------------------
const VariantInput = z
  .object({
    id: z.string().uuid().optional(),
    size: z.string().trim().min(1).max(10),
    color: z.string().trim().max(40).default(""),
    /** Exact color of the round swatch, "#rrggbb" (null = guessed from the color name when possible). */
    colorHex: z.string().regex(/^#[0-9a-fA-F]{6}$/, "Use a color like #c9ad82").nullable().default(null),
    sku: z.string().trim().max(40).nullable().default(null),
    /** Code on the label (EAN-13, UPC, Code 128…: 4–32 of 0-9 A-Z . _ -). Null = none; omitted = unchanged (new variants: none). */
    barcode: z.string().trim().max(40).nullable().optional(),
    stock: z.number().int().min(0).max(100000),
    price: z.number().int().min(1).max(10_000_000),
    compareAtPrice: z.number().int().min(1).max(10_000_000).nullable().default(null),
    costPrice: z.number().int().min(0).max(10_000_000).nullable().default(null),
  })
  .refine((v) => v.compareAtPrice === null || v.compareAtPrice > v.price, { message: "The compare-at price must be higher than the price", path: ["compareAtPrice"] })
  .openapi("VariantInput");

const ProductInput = z
  .object({
    name: I18nSchema,
    description: OptionalI18nSchema.default({ ar: "", fr: "", en: "" }),
    categoryId: z.string().uuid(),
    brandId: z.string().uuid().nullable().default(null),
    isPublished: z.boolean().default(false),
    isNew: z.boolean().default(false),
    /** Who the product is for: the Women's page shows "women" and "unisex", the kids pages "boys" / "girls" and "kids" (both). */
    audience: z.enum(AUDIENCES).default("unisex"),
    /** Image URLs in display order (the first one is the cover). */
    images: z.array(ImageRef).max(10).default([]),
    /** Optional, same length and order as `images`: the color name each photo belongs to (null = every color). */
    imageColors: z.array(z.string().trim().max(40).nullable()).max(10).optional(),
    variants: z.array(VariantInput).max(60).default([]),
    /** The product's own size guide (null = the one of its category); omitted on an edit = unchanged. */
    sizeGuideId: z.string().uuid().nullable().optional(),
    /** The team member responsible for it (`GET /admin/product-owners`; null = nobody in particular); omitted on an edit = unchanged. A member limited to their own products always gets their own products. */
    ownerId: z.string().min(1).max(60).nullable().optional(),
  })
  .superRefine((p, ctx) => {
    const seen = new Set<string>();
    p.variants.forEach((v, i) => {
      const k = `${v.size.toLowerCase()}|${v.color.toLowerCase()}`;
      if (seen.has(k)) ctx.addIssue({ code: "custom", path: ["variants", i, "size"], message: "Two variants have the same size and colour" });
      seen.add(k);
    });
    if (p.isPublished && p.variants.length === 0) ctx.addIssue({ code: "custom", path: ["variants"], message: "A published product needs at least one variant" });
    if (p.isPublished && p.images.length === 0) ctx.addIssue({ code: "custom", path: ["images"], message: "A published product needs at least one image" });
  })
  .openapi("ProductInput");

const ProductDetail = z
  .object({
    id: z.string().uuid(),
    slug: z.string(),
    name: OptionalI18nSchema,
    description: OptionalI18nSchema,
    categoryId: z.string().uuid(),
    brandId: z.string().uuid().nullable(),
    isPublished: z.boolean(),
    isNew: z.boolean(),
    audience: z.enum(AUDIENCES),
    /** Own size guide (null = the category's). */
    sizeGuideId: z.string().uuid().nullable(),
    /** Team member responsible for it (null = nobody in particular). */
    ownerId: z.string().nullable(),
    images: z.array(z.object({ url: z.string(), color: z.string().nullable() })),
    variants: z.array(z.object({ id: z.string().uuid(), size: z.string(), color: z.string(), colorHex: z.string().nullable(), sku: z.string().nullable(), barcode: z.string().nullable(), stock: z.number().int(), price: z.number().int(), compareAtPrice: z.number().int().nullable(), costPrice: z.number().int().nullable() })),
  })
  .openapi("AdminProduct");

const ProductRow = z
  .object({
    id: z.string().uuid(),
    slug: z.string(),
    name: z.string(),
    categoryName: z.string(),
    isPublished: z.boolean(),
    isNew: z.boolean(),
    audience: z.enum(AUDIENCES),
    /** Cheapest variant price (null while there is no variant). */
    price: z.number().int().nullable(),
    compareAtPrice: z.number().int().nullable(),
    totalStock: z.number().int(),
    variantCount: z.number().int(),
    /** Color + size combinations with no stock left (at most 30), so the owner sees at a glance what a customer can no longer order. */
    soldOut: z.array(z.object({ color: z.string(), size: z.string() })),
    image: z.string().nullable(),
    /** Team member responsible for it (null = nobody in particular). */
    ownerId: z.string().nullable(),
  })
  .openapi("AdminProductRow");

async function loadProduct(q: import("../lib/db.js").Query, id: string, costs = true) {
  const p = (await q.query<{ id: string; slug: string; name: unknown; description: unknown; category_id: string; brand_id: string | null; is_published: boolean; is_new: boolean; audience: Audience; size_guide_id: string | null; owner_id: string | null }>(
    `select id, slug, name, description, category_id, brand_id, is_published, is_new, audience, size_guide_id, owner_id from public.products where id = $1`, [id]))[0];
  if (!p) throw new ApiError(404, "not_found", "Product not found");
  const [images, variants] = await Promise.all([
    q.query<{ path: string; color: string | null }>(`select path, color from public.product_images where product_id = $1 order by sort_order, id`, [id]),
    q.query<{ id: string; size: string; color: string; color_hex: string | null; sku: string | null; barcode: string | null; stock: number; price: number; compare_at_price: number | null; cost_price: number | null }>(
      `select v.id, v.size, v.color, v.color_hex, v.sku, v.barcode, v.stock, v.price, v.compare_at_price, v.cost_price from public.product_variants v where v.product_id = $1
        order by coalesce(array_position(array['XXS','XS','S','M','L','XL','XXL','XXXL'], v.size), 100), v.size, v.color`, [id]),
  ]);
  return {
    id: p.id, slug: p.slug, name: full(p.name), description: full(p.description), categoryId: p.category_id, brandId: p.brand_id, isPublished: p.is_published, isNew: p.is_new, audience: p.audience, sizeGuideId: p.size_guide_id, ownerId: p.owner_id,
    images: images.map((i) => ({ url: imageUrl(i.path) ?? "", color: i.color })),
    variants: variants.map((v) => ({ id: v.id, size: v.size, color: v.color, colorHex: v.color_hex, sku: v.sku, barcode: v.barcode, stock: Number(v.stock), price: Number(v.price), compareAtPrice: v.compare_at_price ? Number(v.compare_at_price) : null, costPrice: !costs || v.cost_price === null ? null : Number(v.cost_price) })),
  };
}

/**
 * The responsible member: a member limited to their own products always owns what they create and cannot hand a
 * product to someone else; others may pick any team member (422 `unknown_owner` otherwise) or nobody.
 */
async function withOwner(c: Context<AppEnv>, b: z.infer<typeof ProductInput>, isNew: boolean): Promise<z.infer<typeof ProductInput>> {
  const scope = ownerScope(c);
  if (scope) return { ...b, ownerId: isNew ? scope : undefined };
  if (b.ownerId && !(await c.get("admins").list()).some((u) => u.id === b.ownerId)) throw new ApiError(422, "unknown_owner", "This person is not in the team");
  return b;
}

/** Without the finance permission cost prices are neither shown nor changed (new variants start without one). */
async function saveProduct(db: import("../lib/db.js").Db, id: string | null, b: z.infer<typeof ProductInput>, costs = true) {
  const pid = await db.tx(async (q) => {
    if (!(await q.query(`select 1 from public.categories where id = $1`, [b.categoryId])).length) throw new ApiError(422, "unknown_category", "The category does not exist");
    if (b.brandId && !(await q.query(`select 1 from public.brands where id = $1`, [b.brandId])).length) throw new ApiError(422, "unknown_brand", "The brand does not exist");
    await checkGuide(q, b.sizeGuideId);
    let productId = id;
    if (productId) {
      const r = await q.query(
        `update public.products set name = $2::jsonb, description = $3::jsonb, category_id = $4, brand_id = $5, is_published = $6, is_new = $7, audience = $8 where id = $1 returning id`,
        [productId, toJson(b.name), toJson(b.description), b.categoryId, b.brandId, b.isPublished, b.isNew, b.audience],
      );
      if (!r.length) throw new ApiError(404, "not_found", "Product not found");
    } else {
      const slug = await uniqueSlug(q, "products", slugify(slugSource(b.name), "product"));
      productId = (await q.query<{ id: string }>(
        `insert into public.products (slug, name, description, category_id, brand_id, is_published, is_new, audience) values ($1, $2::jsonb, $3::jsonb, $4, $5, $6, $7, $8) returning id`,
        [slug, toJson(b.name), toJson(b.description), b.categoryId, b.brandId, b.isPublished, b.isNew, b.audience],
      ))[0]!.id;
    }
    if (b.sizeGuideId !== undefined) await q.query(`update public.products set size_guide_id = $2 where id = $1`, [productId, b.sizeGuideId]);
    if (b.ownerId !== undefined) await q.query(`update public.products set owner_id = $2 where id = $1`, [productId, b.ownerId]);
    // Images: replaced in the given order.
    await q.query(`delete from public.product_images where product_id = $1`, [productId]);
    for (const [i, url] of b.images.entries()) {
      await q.query(`insert into public.product_images (product_id, path, sort_order, color) values ($1, $2, $3, $4)`, [productId, toStoredPath(url), i, b.imageColors?.[i]?.trim() || null]);
    }
    // Variants: update the known ones, insert the new ones, remove the ones that disappeared.
    const keep = b.variants.filter((v) => v.id).map((v) => v.id!);
    const existing = await q.query<{ id: string }>(`select id from public.product_variants where product_id = $1`, [productId]);
    const owned = new Set(existing.map((e) => e.id));
    if (keep.some((k) => !owned.has(k))) throw new ApiError(422, "unknown_variant", "A variant does not belong to this product");
    await q.query(`delete from public.product_variants where product_id = $1 and not (id = any($2::uuid[]))`, [productId, keep]);
    // Barcodes: checked first so a clash gives a clear answer (and nothing is half-saved).
    const codes = b.variants.map((v) => (v.barcode === undefined ? undefined : v.barcode === null || v.barcode.trim() === "" ? null : cleanCode(v.barcode) ?? "!"));
    if (codes.includes("!")) throw new ApiError(422, "invalid_barcode", "A barcode is 4 to 32 letters, digits, dots, dashes or underscores");
    const given = codes.filter((x): x is string => typeof x === "string");
    if (new Set(given).size !== given.length) throw new ApiError(409, "barcode_taken", "The same barcode is used twice");
    if (given.length) {
      const taken = await q.query<{ barcode: string }>(`select barcode from public.product_variants where barcode = any($1::text[]) and product_id <> $2`, [given, productId]);
      if (taken.length) throw new ApiError(409, "barcode_taken", "This barcode already belongs to another product", { barcode: taken[0]!.barcode });
      // Codes moving between variants of this product: free them first.
      await q.query(`update public.product_variants set barcode = null where product_id = $1 and barcode = any($2::text[])`, [productId, given]);
    }
    for (const [i, v] of b.variants.entries()) {
      const sku = v.sku?.trim() ? v.sku.trim().toUpperCase() : null;
      const code = codes[i];
      if (v.id) {
        await q.query(`update public.product_variants set size = $2, color = $3, sku = $4, stock = $5, price = $6, compare_at_price = $7, color_hex = $8, cost_price = case when $10::boolean then $9::integer else cost_price end, barcode = case when $11::boolean then $12::text else barcode end where id = $1`, [v.id, v.size, v.color, sku, v.stock, v.price, v.compareAtPrice, v.colorHex?.toLowerCase() ?? null, v.costPrice, costs, code !== undefined, code ?? null]);
      } else {
        await q.query(`insert into public.product_variants (product_id, size, color, sku, stock, price, compare_at_price, color_hex, cost_price, barcode) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`, [productId, v.size, v.color, sku, v.stock, v.price, v.compareAtPrice, v.colorHex?.toLowerCase() ?? null, costs ? v.costPrice : null, code ?? null]);
      }
    }
    return productId;
  });
  return loadProduct(db, pid, costs);
}

adminCatalogRoutes.openapi(
  createRoute({
    method: "get", path: "/admin/products", tags: ["Admin"], security, summary: "Products (published and drafts) with search and filters",
    request: { query: z.object({ locale: LocaleQuery, q: z.string().trim().max(80).optional(), categoryId: z.string().uuid().optional(), status: z.enum(["published", "draft"]).optional(), audience: z.enum(AUDIENCES).optional(), ownerId: z.string().min(1).max(60).optional().openapi({ description: "A team member's id, or `none` for products nobody is responsible for" }), limit: z.coerce.number().int().min(1).max(100).default(30), offset: z.coerce.number().int().min(0).default(0) }) },
    responses: { 200: json(z.object({ items: z.array(ProductRow), total: z.number().int() }).openapi("AdminProductList"), "OK"), ...errors },
  }),
  async (c) => {
    const f = c.req.valid("query");
    const where: string[] = [];
    const params: unknown[] = [];
    const add = (v: unknown) => (params.push(v), `$${params.length}`);
    if (f.categoryId) where.push(`p.category_id = ${add(f.categoryId)}`);
    if (f.audience) where.push(`p.audience = ${add(f.audience)}`);
    const scope = ownerScope(c);
    if (scope) where.push(`p.owner_id = ${add(scope)}`);
    else if (f.ownerId === "none") where.push("p.owner_id is null");
    else if (f.ownerId) where.push(`p.owner_id = ${add(f.ownerId)}`);
    if (f.status) where.push(f.status === "published" ? "p.is_published" : "not p.is_published");
    if (f.q) {
      const l = add(like(f.q));
      where.push(`(p.name->>'ar' ilike ${l} or p.name->>'fr' ilike ${l} or p.name->>'en' ilike ${l} or p.slug ilike ${l} or exists (select 1 from public.product_variants v where v.product_id = p.id and v.sku ilike ${l}))`);
    }
    const w = where.length ? `where ${where.join(" and ")}` : "";
    const db = c.get("db");
    const [rows, count] = await Promise.all([
      db.query<{ id: string; slug: string; name: unknown; cat: unknown; is_published: boolean; is_new: boolean; audience: Audience; price: number | null; compare: number | null; stock: number; n: number; path: string | null; sold_out: { color: string; size: string }[]; owner_id: string | null }>(
        `select p.id, p.slug, p.name, c.name as cat, p.owner_id, p.is_published, p.is_new, p.audience, mv.price, mv.compare_at_price as compare,
                (select coalesce(sum(v.stock), 0)::int from public.product_variants v where v.product_id = p.id) as stock,
                (select count(*)::int from public.product_variants v where v.product_id = p.id) as n,
                (select coalesce(jsonb_agg(jsonb_build_object('color', x.color, 'size', x.size)), '[]'::jsonb) from (select v.color, v.size from public.product_variants v where v.product_id = p.id and v.stock = 0 order by v.color, v.size limit 30) x) as sold_out,
                (select i.path from public.product_images i where i.product_id = p.id order by i.sort_order, i.id limit 1) as path
           from public.products p join public.categories c on c.id = p.category_id
           left join lateral (select v.price, v.compare_at_price from public.product_variants v where v.product_id = p.id order by v.price, v.id limit 1) mv on true
           ${w} order by p.created_at desc, p.id limit ${add(f.limit)} offset ${add(f.offset)}`, params),
      db.query<{ n: number }>(`select count(*)::int as n from public.products p ${w}`, params.slice(0, params.length - 2)),
    ]);
    return c.json({
      items: rows.map((r) => ({ id: r.id, slug: r.slug, name: pick(r.name, f.locale as Locale), categoryName: pick(r.cat, f.locale as Locale), isPublished: r.is_published, isNew: r.is_new, audience: r.audience, price: r.price === null ? null : Number(r.price), compareAtPrice: r.compare ? Number(r.compare) : null, totalStock: Number(r.stock), variantCount: Number(r.n), soldOut: r.sold_out ?? [], image: imageUrl(r.path), ownerId: r.owner_id })),
      total: Number(count[0]?.n ?? 0),
    }, 200);
  },
);
adminCatalogRoutes.openapi(
  createRoute({ method: "get", path: "/admin/products/{id}", tags: ["Admin"], security, summary: "One product with all its translations, images and variants", request: { params: Id }, responses: { 200: json(ProductDetail, "OK"), ...errors } }),
  async (c) => {
    const { id } = c.req.valid("param");
    await assertOwnProduct(c.get("db"), id, ownerScope(c));
    return c.json(await loadProduct(c.get("db"), id, canSeeCosts(c)), 200);
  },
);
adminCatalogRoutes.openapi(
  createRoute({ method: "post", path: "/admin/products", tags: ["Admin"], security, summary: "Create a product with its images and variants", request: { body: body(ProductInput) }, responses: { 200: json(ProductDetail, "Created"), ...errors } }),
  async (c) => c.json(await saveProduct(c.get("db"), null, await withOwner(c, c.req.valid("json"), true), canSeeCosts(c)), 200),
);
adminCatalogRoutes.openapi(
  createRoute({ method: "put", path: "/admin/products/{id}", tags: ["Admin"], security, summary: "Edit a product: images and variants are synchronised with the given lists (its URL slug never changes)", request: { params: Id, body: body(ProductInput) }, responses: { 200: json(ProductDetail, "Updated"), ...errors } }),
  async (c) => {
    const { id } = c.req.valid("param");
    await assertOwnProduct(c.get("db"), id, ownerScope(c));
    return c.json(await saveProduct(c.get("db"), id, await withOwner(c, c.req.valid("json"), false), canSeeCosts(c)), 200);
  },
);
adminCatalogRoutes.openapi(
  createRoute({ method: "delete", path: "/admin/products/{id}", tags: ["Admin"], security, summary: "Delete a product (past orders keep their item snapshots)", request: { params: Id }, responses: { 200: json(Ok, "Deleted"), ...errors } }),
  async (c) => {
    await assertOwnProduct(c.get("db"), c.req.valid("param").id, ownerScope(c));
    const r = await c.get("db").query(`delete from public.products where id = $1 returning id`, [c.req.valid("param").id]);
    if (!r.length) throw new ApiError(404, "not_found", "Product not found");
    return c.json({ ok: true as const }, 200);
  },
);
adminCatalogRoutes.openapi(
  createRoute({
    method: "post", path: "/admin/products/audience", tags: ["Admin"], security, summary: "Set who several products are for (women / men / unisex / boys / girls / kids) at once",
    request: { body: body(z.object({ ids: z.array(z.string().uuid()).min(1).max(200), audience: z.enum(AUDIENCES) })) },
    responses: { 200: json(z.object({ updated: z.number().int() }), "OK"), ...errors },
  }),
  async (c) => {
    const { ids, audience } = c.req.valid("json");
    const scope = ownerScope(c) ?? null;
    const r = await c.get("db").query(`update public.products set audience = $2 where id = any($1::uuid[]) and ($3::text is null or owner_id = $3) returning id`, [ids, audience, scope]);
    return c.json({ updated: r.length }, 200);
  },
);

adminCatalogRoutes.openapi(
  createRoute({
    method: "post", path: "/admin/products/publish", tags: ["Admin"], security, summary: "Publish or hide several products at once (publishing skips products without a variant or an image)",
    request: { body: body(z.object({ ids: z.array(z.string().uuid()).min(1).max(200), isPublished: z.boolean() })) },
    responses: { 200: json(z.object({ updated: z.number().int() }), "OK"), ...errors },
  }),
  async (c) => {
    const { ids, isPublished } = c.req.valid("json");
    const r = await c.get("db").query(
      `update public.products p set is_published = $2 where p.id = any($1::uuid[]) and ($3::text is null or p.owner_id = $3)
          and ($2 = false or (exists (select 1 from public.product_variants v where v.product_id = p.id) and exists (select 1 from public.product_images i where i.product_id = p.id)))
        returning p.id`,
      [ids, isPublished, ownerScope(c) ?? null],
    );
    return c.json({ updated: r.length }, 200);
  },
);

// ---------------------------------------------------------------------------
// Inventory: prices and stock for many variants at once
// ---------------------------------------------------------------------------
const VariantRow = z
  .object({ variantId: z.string().uuid(), productId: z.string().uuid(), productName: z.string(), image: z.string().nullable(), size: z.string(), color: z.string(), barcode: z.string().nullable(), sku: z.string().nullable(), stock: z.number().int(), price: z.number().int(), compareAtPrice: z.number().int().nullable(), costPrice: z.number().int().nullable() })
  .openapi("AdminVariantRow");

adminCatalogRoutes.openapi(
  createRoute({
    method: "get", path: "/admin/variants", tags: ["Admin"], security, summary: "Every variant with price and stock (search, low stock filter) for bulk editing",
    request: { query: z.object({ locale: LocaleQuery, q: z.string().trim().max(80).optional(), lowStock: z.enum(["true", "false"]).optional(), productId: z.string().uuid().optional().openapi({ description: "Only this product's variants" }), categoryId: z.string().uuid().optional().openapi({ description: "Only this category and its sub-categories" }), withoutBarcode: z.enum(["true", "false"]).optional(), limit: z.coerce.number().int().min(1).max(1000).default(100), offset: z.coerce.number().int().min(0).default(0) }) },
    responses: { 200: json(z.object({ items: z.array(VariantRow), total: z.number().int() }).openapi("AdminVariantList"), "OK"), ...errors },
  }),
  async (c) => {
    const f = c.req.valid("query");
    const where: string[] = [];
    const params: unknown[] = [];
    const add = (v: unknown) => (params.push(v), `$${params.length}`);
    if (f.lowStock === "true") where.push("v.stock <= 3");
    const scope = ownerScope(c);
    if (scope) where.push(`p.owner_id = ${add(scope)}`);
    if (f.productId) where.push(`v.product_id = ${add(f.productId)}`);
    if (f.withoutBarcode === "true") where.push("v.barcode is null");
    if (f.categoryId)
      where.push(`p.category_id in (with recursive sub as (select id from public.categories where id = ${add(f.categoryId)} union all select k.id from public.categories k join sub on k.parent_id = sub.id) select id from sub)`);
    if (f.q) {
      const l = add(like(f.q));
      where.push(`(p.name->>'ar' ilike ${l} or p.name->>'fr' ilike ${l} or p.name->>'en' ilike ${l} or v.sku ilike ${l} or v.barcode ilike ${l} or v.size ilike ${l})`);
    }
    const w = where.length ? `where ${where.join(" and ")}` : "";
    const base = `from public.product_variants v join public.products p on p.id = v.product_id ${w}`;
    const costs = canSeeCosts(c);
    const db = c.get("db");
    const [rows, count] = await Promise.all([
      db.query<{ id: string; pid: string; name: unknown; path: string | null; size: string; color: string; barcode: string | null; sku: string | null; stock: number; price: number; compare: number | null; cost: number | null }>(
        `select v.id, p.id as pid, p.name, (select i.path from public.product_images i where i.product_id = p.id order by i.sort_order, i.id limit 1) as path,
                v.size, v.color, v.barcode, v.sku, v.stock, v.price, v.compare_at_price as compare, v.cost_price as cost
           ${base} order by p.created_at desc, p.id, coalesce(array_position(array['XXS','XS','S','M','L','XL','XXL','XXXL'], v.size), 100), v.size limit ${add(f.limit)} offset ${add(f.offset)}`, params),
      db.query<{ n: number }>(`select count(*)::int as n ${base}`, params.slice(0, params.length - 2)),
    ]);
    return c.json({
      items: rows.map((r) => ({ variantId: r.id, productId: r.pid, productName: pick(r.name, f.locale as Locale), image: imageUrl(r.path), size: r.size, color: r.color, barcode: r.barcode, sku: r.sku, stock: Number(r.stock), price: Number(r.price), compareAtPrice: r.compare ? Number(r.compare) : null, costPrice: !costs || r.cost === null ? null : Number(r.cost) })),
      total: Number(count[0]?.n ?? 0),
    }, 200);
  },
);

adminCatalogRoutes.openapi(
  createRoute({
    method: "post", path: "/admin/variants/bulk", tags: ["Admin"], security,
    summary: "Change price, compare-at price and/or stock of many variants in one go (all or nothing)",
    request: { body: body(z.object({ updates: z.array(z.object({ variantId: z.string().uuid(), price: z.number().int().min(1).max(10_000_000).optional(), compareAtPrice: z.number().int().min(1).max(10_000_000).nullable().optional(), stock: z.number().int().min(0).max(100000).optional(), costPrice: z.number().int().min(0).max(10_000_000).nullable().optional() })).min(1).max(500) })) },
    responses: { 200: json(z.object({ updated: z.number().int() }), "OK"), ...errors },
  }),
  async (c) => {
    const { updates } = c.req.valid("json");
    await assertOwnVariants(c.get("db"), updates.map((u) => u.variantId), ownerScope(c));
    const costs = canSeeCosts(c);
    const n = await c.get("db").tx(async (q) => {
      let count = 0;
      for (const u of updates) {
        const sets: string[] = [];
        const params: unknown[] = [u.variantId];
        const add = (v: unknown) => (params.push(v), `$${params.length}`);
        if (u.price !== undefined) sets.push(`price = ${add(u.price)}`);
        if (u.compareAtPrice !== undefined) sets.push(`compare_at_price = ${add(u.compareAtPrice)}`);
        if (u.stock !== undefined) sets.push(`stock = ${add(u.stock)}`);
        if (u.costPrice !== undefined && costs) sets.push(`cost_price = ${add(u.costPrice)}`);
        if (!sets.length) continue;
        const r = await q.query(`update public.product_variants set ${sets.join(", ")} where id = $1 returning id`, params);
        if (!r.length) throw new ApiError(404, "not_found", "A variant does not exist");
        count++;
      }
      return count;
    });
    return c.json({ updated: n }, 200);
  },
);

// ---------------------------------------------------------------------------
// Barcodes: find a variant by the code on its label, receive goods, link / generate codes
// ---------------------------------------------------------------------------
type VRow = { id: string; pid: string; name: unknown; path: string | null; size: string; color: string; barcode: string | null; sku: string | null; stock: number; price: number; compare: number | null; cost: number | null };
const V_SELECT = `select v.id, p.id as pid, p.name, (select i.path from public.product_images i where i.product_id = p.id order by i.sort_order, i.id limit 1) as path,
        v.size, v.color, v.barcode, v.sku, v.stock, v.price, v.compare_at_price as compare, v.cost_price as cost
   from public.product_variants v join public.products p on p.id = v.product_id`;
const vOut = (r: VRow, locale: Locale, costs: boolean) => ({ variantId: r.id, productId: r.pid, productName: pick(r.name, locale), image: imageUrl(r.path), size: r.size, color: r.color, barcode: r.barcode, sku: r.sku, stock: Number(r.stock), price: Number(r.price), compareAtPrice: r.compare ? Number(r.compare) : null, costPrice: !costs || r.cost === null ? null : Number(r.cost) });

adminCatalogRoutes.openapi(
  createRoute({
    method: "get", path: "/admin/variants/lookup", tags: ["Admin"], security,
    summary: "The variant whose label carries this code (barcode first, then SKU). 404 unknown_code when none.",
    request: { query: z.object({ code: z.string().trim().min(1).max(64), locale: LocaleQuery }) },
    responses: { 200: json(VariantRow, "Found"), ...errors },
  }),
  async (c) => {
    const { code, locale } = c.req.valid("query");
    const clean = cleanCode(code);
    if (!clean) throw new ApiError(404, "unknown_code", "No product has this code");
    const db = c.get("db");
    const scope = ownerScope(c) ?? null;
    const r = (await db.query<VRow>(`${V_SELECT} where (v.barcode = $1 or upper(v.sku) = $1) and ($2::text is null or p.owner_id = $2) order by (v.barcode = $1) desc nulls last limit 1`, [clean, scope]))[0];
    if (!r) throw new ApiError(404, "unknown_code", "No product has this code");
    return c.json(vOut(r, locale as Locale, canSeeCosts(c)), 200);
  },
);

adminCatalogRoutes.openapi(
  createRoute({
    method: "post", path: "/admin/variants/receive", tags: ["Admin"], security,
    summary: "Goods received: add these quantities to the stock (all or nothing)",
    request: { body: body(z.object({ items: z.array(z.object({ variantId: z.string().uuid(), quantity: z.number().int().min(1).max(10000) })).min(1).max(500) })) },
    responses: { 200: json(z.object({ updated: z.number().int(), units: z.number().int(), items: z.array(z.object({ variantId: z.string().uuid(), stock: z.number().int() })) }).openapi("ReceiveResult"), "Stock updated"), ...errors },
  }),
  async (c) => {
    const { items } = c.req.valid("json");
    // The same variant scanned in two lines counts once with the sum.
    const sum = new Map<string, number>();
    for (const i of items) sum.set(i.variantId, (sum.get(i.variantId) ?? 0) + i.quantity);
    await assertOwnVariants(c.get("db"), [...sum.keys()], ownerScope(c));
    const out = await c.get("db").tx(async (q) => {
      const res: { variantId: string; stock: number }[] = [];
      for (const [id, n] of sum) {
        const r = await q.query<{ stock: number }>(`update public.product_variants set stock = least(stock + $2, 100000) where id = $1 returning stock`, [id, n]);
        if (!r.length) throw new ApiError(404, "not_found", "A variant does not exist");
        res.push({ variantId: id, stock: Number(r[0]!.stock) });
      }
      return res;
    });
    return c.json({ updated: out.length, units: [...sum.values()].reduce((a, b) => a + b, 0), items: out }, 200);
  },
);

adminCatalogRoutes.openapi(
  createRoute({
    method: "post", path: "/admin/variants/count", tags: ["Admin"], security,
    summary:
      "Stock count (inventory): for each variant, what the dashboard showed when counting started (`expected`) and what was found on the shelf (`counted`). " +
      "The stock moves by the difference (counted − expected), so a piece sold while counting is not lost. All or nothing.",
    request: {
      body: body(z.object({ items: z.array(z.object({ variantId: z.string().uuid(), expected: z.number().int().min(-100000).max(100000), counted: z.number().int().min(0).max(100000) })).min(1).max(2000) })),
    },
    responses: {
      200: json(
        z.object({
          /** Variants whose stock changed. */
          updated: z.number().int(),
          /** Pieces expected vs found, and the totals of the gaps. */
          expected: z.number().int(),
          counted: z.number().int(),
          missing: z.number().int(),
          extra: z.number().int(),
          items: z.array(z.object({ variantId: z.string().uuid(), stock: z.number().int(), difference: z.number().int() })),
        }).openapi("StockCountResult"),
        "Stock corrected",
      ),
      ...errors,
    },
  }),
  async (c) => {
    const { items } = c.req.valid("json");
    const seen = new Set<string>();
    for (const i of items) {
      if (seen.has(i.variantId)) throw new ApiError(422, "duplicate_variant", "The same variant is listed twice");
      seen.add(i.variantId);
    }
    await assertOwnVariants(c.get("db"), [...seen], ownerScope(c));
    const out = await c.get("db").tx(async (q) => {
      const res: { variantId: string; stock: number; difference: number }[] = [];
      for (const i of items) {
        const diff = i.counted - i.expected;
        const r = diff
          ? await q.query<{ stock: number }>(`update public.product_variants set stock = least(greatest(stock + $2, 0), 100000) where id = $1 returning stock`, [i.variantId, diff])
          : await q.query<{ stock: number }>(`select stock from public.product_variants where id = $1`, [i.variantId]);
        if (!r.length) throw new ApiError(404, "not_found", "A variant does not exist");
        res.push({ variantId: i.variantId, stock: Number(r[0]!.stock), difference: diff });
      }
      return res;
    });
    const sum = (f: (i: (typeof items)[number]) => number) => items.reduce((a, i) => a + f(i), 0);
    return c.json({
      updated: out.filter((o) => o.difference !== 0).length,
      expected: sum((i) => i.expected),
      counted: sum((i) => i.counted),
      missing: sum((i) => Math.max(0, i.expected - i.counted)),
      extra: sum((i) => Math.max(0, i.counted - i.expected)),
      items: out,
    }, 200);
  },
);

adminCatalogRoutes.openapi(
  createRoute({
    method: "put", path: "/admin/variants/{id}/barcode", tags: ["Admin"], security,
    summary: "Link a code to one variant (e.g. a scanned label that was not known yet); null removes it",
    request: { params: Id, query: z.object({ locale: LocaleQuery }), body: body(z.object({ barcode: z.string().trim().max(40).nullable() })) },
    responses: { 200: json(VariantRow, "Saved"), ...errors },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const raw = c.req.valid("json").barcode;
    const code = raw === null || raw === "" ? null : cleanCode(raw);
    if (raw && !code) throw new ApiError(422, "invalid_barcode", "A barcode is 4 to 32 letters, digits, dots, dashes or underscores");
    const db = c.get("db");
    await assertOwnVariants(db, [id], ownerScope(c));
    if (code) {
      const other = await db.query(`select 1 from public.product_variants where barcode = $1 and id <> $2`, [code, id]);
      if (other.length) throw new ApiError(409, "barcode_taken", "This barcode already belongs to another product", { barcode: code });
    }
    const done = await db.query(`update public.product_variants set barcode = $2 where id = $1 returning id`, [id, code]);
    if (!done.length) throw new ApiError(404, "not_found", "Variant not found");
    const r = (await db.query<VRow>(`${V_SELECT} where v.id = $1`, [id]))[0]!;
    return c.json(vOut(r, c.req.valid("query").locale as Locale, canSeeCosts(c)), 200);
  },
);

adminCatalogRoutes.openapi(
  createRoute({
    method: "post", path: "/admin/variants/barcodes", tags: ["Admin"], security,
    summary: "Give the store's own EAN-13 code (200…) to these variants when they have none (labels to print). Variants that already have a code keep it.",
    request: { body: body(z.object({ variantIds: z.array(z.string().uuid()).min(1).max(500) })) },
    responses: { 200: json(z.object({ items: z.array(z.object({ variantId: z.string().uuid(), barcode: z.string(), created: z.boolean() })) }).openapi("BarcodeAssignResult"), "Codes"), ...errors },
  }),
  async (c) => {
    const ids = [...new Set(c.req.valid("json").variantIds)];
    await assertOwnVariants(c.get("db"), ids, ownerScope(c));
    const items = await c.get("db").tx(async (q) => {
      const rows = await q.query<{ id: string; barcode: string | null }>(`select id, barcode from public.product_variants where id = any($1::uuid[]) for update`, [ids]);
      if (rows.length !== ids.length) throw new ApiError(404, "not_found", "A variant does not exist");
      const out: { variantId: string; barcode: string; created: boolean }[] = [];
      for (const id of ids) {
        const row = rows.find((r) => r.id === id)!;
        if (row.barcode) { out.push({ variantId: id, barcode: row.barcode, created: false }); continue; }
        for (;;) {
          const n = Number((await q.query<{ n: string }>(`select nextval('public.store_barcode_seq') as n`))[0]!.n);
          const code = storeEan13(n);
          // A supplier code that happens to look the same: skip that number.
          if ((await q.query(`select 1 from public.product_variants where barcode = $1`, [code])).length) continue;
          await q.query(`update public.product_variants set barcode = $2 where id = $1`, [id, code]);
          out.push({ variantId: id, barcode: code, created: true });
          break;
        }
      }
      return out;
    });
    return c.json({ items }, 200);
  },
);
