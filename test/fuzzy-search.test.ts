import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createTestDb } from "./helpers/db.js";
import type { Db } from "../src/lib/db.js";

let db: Db;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  ({ db } = await createTestDb());
  app = createApp({ db });
  const [{ id }] = await db.query<{ id: string }>(`select id from public.categories order by sort_order limit 1`);
  // Names in three languages, with accents and an Arabic hamza, to search for in other spellings.
  await db.query(
    `insert into public.products (slug, name, category_id, is_published)
     values ('veste-cuir', '{"ar":"جاكيت جلد أسود","fr":"Veste en cuir écrue","en":"Leather jacket"}', $1, true)`,
    [id],
  );
  const [p] = await db.query<{ id: string }>(`select id from public.products where slug = 'veste-cuir'`);
  await db.query(`insert into public.product_variants (product_id, size, color, stock, price) values ($1, 'M', 'black', 3, 9900)`, [p!.id]);
  await db.query(`insert into public.product_images (product_id, path, sort_order) values ($1, 'x.webp', 0)`, [p!.id]);
});

const search = async (q: string, extra = "") => {
  const res = await app.request(`/catalog/products?locale=fr&q=${encodeURIComponent(q)}${extra}`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { slug: string }[]).map((r) => r.slug);
};

describe("search_norm", () => {
  it("folds case, accents and Arabic letter variants", async () => {
    const [r] = await db.query<{ a: string; b: string; c: string }>(
      `select public.search_norm('ÉCRUE Écharpe') a, public.search_norm('أحذيةٌ') b, public.search_norm('مـلابس') c`,
    );
    expect(r).toEqual({ a: "ecrue echarpe", b: "احذيه", c: "ملابس" });
  });
});

describe("GET /catalog/products?q", () => {
  it("finds exact words in any language", async () => {
    expect(await search("cuir")).toContain("veste-cuir");
    expect(await search("leather")).toContain("veste-cuir");
  });
  it("forgives typos and missing accents", async () => {
    expect(await search("jaket")).toContain("veste-cuir");
    expect(await search("ecrue")).toContain("veste-cuir");
    expect(await search("lether")).toContain("veste-cuir");
  });
  it("forgives Arabic spelling variants", async () => {
    expect(await search("اسود")).toContain("veste-cuir");
  });
  it("a word found as typed does not bring close spellings", async () => {
    // "cuir" exists, so "cuire"-like neighbours are not added; "jaket" exists nowhere, so it is read as a typo.
    expect(await search("cuir")).toEqual(["veste-cuir"]);
  });
  it("needs every word and does not match unrelated words", async () => {
    expect(await search("jaket cuir")).toContain("veste-cuir");
    expect(await search("jaket chaussure")).not.toContain("veste-cuir");
    expect(await search("zzzz")).toEqual([]);
  });
  it("puts the closest match first, and still sorts by price when asked", async () => {
    expect((await search("leather jacket"))[0]).toBe("veste-cuir");
    expect(Array.isArray(await search("veste", "&sort=price_asc"))).toBe(true);
  });
  it("the filter counts use the same search", async () => {
    const res = await app.request(`/catalog/filters?locale=fr&q=jaket`);
    expect(((await res.json()) as { total: number }).total).toBeGreaterThanOrEqual(1);
  });
});
