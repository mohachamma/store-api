import { SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { resetEnvCache } from "../src/env.js";
import { createTestDb } from "./helpers/db.js";

const SECRET = "test-secret-test-secret-test-secret-123";
let app: ReturnType<typeof createApp>;
let pg: Awaited<ReturnType<typeof createTestDb>>["pg"];
let adminToken: string;

async function api(method: string, path: string, json?: unknown, token?: string) {
  const headers: Record<string, string> = {};
  if (json !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await app.request(path, { method, headers, body: json === undefined ? undefined : JSON.stringify(json) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const admin = (m: string, p: string, j?: unknown) => api(m, p, j, adminToken);
const slugs = (list: { slug: string }[]) => list.map((p) => p.slug).sort();
const idOf = async (slug: string) => (await pg.query<{ id: string }>(`select id from products where slug = $1`, [slug])).rows[0]!.id;

beforeAll(async () => {
  process.env.SUPABASE_JWT_SECRET = SECRET;
  process.env.R2_PUBLIC_URL = "https://img.example.com";
  resetEnvCache();
  const t = await createTestDb();
  pg = t.pg;
  app = createApp({ db: t.db, storage: { upload: async () => {} } });
  adminToken = await new SignJWT({ app_metadata: { role: "admin" } }).setProtectedHeader({ alg: "HS256" }).setSubject("00000000-0000-0000-0000-0000000000aa").setExpirationTime("1h").sign(new TextEncoder().encode(SECRET));
}, 60_000);
afterAll(() => pg.close());

const catId = async (slug: string) => (await pg.query<{ id: string }>(`select id from categories where slug = $1`, [slug])).rows[0]!.id;
type Node = { slug: string; parentSlug: string | null; depth: number; productCount: number; name: string };

describe("category tree", () => {
  let coats: string;
  let sneakers: string;
  let kidsSneakers: string;

  it("adds sub-categories under a parent and lists them in tree order", async () => {
    const outerwear = await catId("outerwear");
    const r = await admin("POST", "/admin/categories", { name: { ar: "معاطف", fr: "Doudounes", en: "Puffers" }, parentId: outerwear });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ slug: "doudounes", parentId: outerwear, depth: 1 });
    coats = r.body.id;
    sneakers = (await admin("POST", "/admin/categories", { name: { ar: "أحذية رياضية", fr: "Chaussures de sport", en: "" }, parentId: await catId("footwear") })).body.id;
    kidsSneakers = (await admin("POST", "/admin/categories", { name: { ar: "صغيرة", fr: "Petites", en: "" }, parentId: sneakers })).body.id;
    const list = (await admin("GET", "/admin/categories")).body as { slug: string; depth: number }[];
    const at = (s: string) => list.findIndex((x) => x.slug === s);
    expect(at("doudounes")).toBe(at("outerwear") + 1);
    expect(list[at("petites")]!.depth).toBe(2);
    expect(at("petites")).toBe(at("chaussures-de-sport") + 1);
  });

  it("refuses cycles, unknown parents and trees deeper than four levels; editing without parentId keeps it", async () => {
    const base = { name: { ar: "x", fr: "Doudounes", en: "" } };
    expect((await admin("PUT", `/admin/categories/${await catId("outerwear")}`, { ...base, parentId: coats })).body.error.code).toBe("category_cycle");
    expect((await admin("PUT", `/admin/categories/${coats}`, { ...base, parentId: coats })).body.error.code).toBe("category_cycle");
    expect((await admin("POST", "/admin/categories", { ...base, parentId: "00000000-0000-0000-0000-000000000000" })).body.error.code).toBe("unknown_parent");
    const l3 = (await admin("POST", "/admin/categories", { name: { ar: "ث", fr: "Niveau 4", en: "" }, parentId: kidsSneakers })).body;
    expect(l3.depth).toBe(3);
    expect((await admin("POST", "/admin/categories", { name: { ar: "ج", fr: "Niveau 5", en: "" }, parentId: l3.id })).body.error.code).toBe("category_too_deep");
    // moving footwear (3 levels below it) under outerwear would make 5 levels
    expect((await admin("PUT", `/admin/categories/${await catId("footwear")}`, { name: { ar: "أحذية", fr: "Chaussures", en: "Footwear" }, parentId: await catId("outerwear") })).body.error.code).toBe("category_too_deep");
    expect((await admin("DELETE", `/admin/categories/${l3.id}`)).status).toBe(200);
    const kept = await admin("PUT", `/admin/categories/${coats}`, { name: { ar: "معاطف منفوخة", fr: "Doudounes", en: "Puffers" } });
    expect(kept.body.parentId).toBe(await catId("outerwear"));
  });

  it("refuses to delete a category that still has sub-categories", async () => {
    expect((await admin("DELETE", `/admin/categories/${sneakers}`)).body.error.code).toBe("category_has_children");
  });

  it("moves a category among its sisters only", async () => {
    const outerwear = await catId("outerwear");
    const second = (await admin("POST", "/admin/categories", { name: { ar: "ب", fr: "Parkas", en: "" }, parentId: outerwear })).body.id;
    const order = async () => ((await admin("GET", "/admin/categories")).body as { slug: string; parentId: string | null }[]).filter((x) => x.parentId === outerwear).map((x) => x.slug);
    expect(await order()).toEqual(["doudounes", "parkas"]);
    await admin("POST", `/admin/categories/${second}/move`, { direction: -1 });
    expect(await order()).toEqual(["parkas", "doudounes"]);
    await admin("POST", `/admin/categories/${second}/move`, { direction: -1 }); // already first: no-op
    expect(await order()).toEqual(["parkas", "doudounes"]);
    const tops = ((await admin("GET", "/admin/categories")).body as { slug: string; parentId: string | null }[]).filter((x) => x.parentId === null).map((x) => x.slug);
    expect(tops).toEqual(["outerwear", "tops", "footwear", "bottoms"]);
    await admin("DELETE", `/admin/categories/${second}`);
  });

  it("department tree: only categories with products there, counts include sub-categories", async () => {
    await pg.query(`update products set category_id = $1, audience = 'men' where slug = 'utility-jacket'`, [coats]);
    await pg.query(`update products set category_id = $1, audience = 'boys' where slug = 'tear-away-sneaker'`, [kidsSneakers]);
    await pg.query(`update products set category_id = $1, audience = 'kids' where slug = 'red-skate-mid'`, [sneakers]);

    const men = (await api("GET", "/catalog/category-tree?audience=men&locale=fr")).body as Node[];
    const outer = men.find((n) => n.slug === "outerwear")!;
    expect(men.find((n) => n.slug === "doudounes")).toMatchObject({ parentSlug: "outerwear", depth: 1, productCount: 1, name: "Doudounes" });
    expect(outer.productCount).toBeGreaterThanOrEqual(2); // its own men/unisex products + the doudoune
    expect(men.some((n) => n.slug === "chaussures-de-sport")).toBe(false); // kids only

    const boys = (await api("GET", "/catalog/category-tree?audience=boys&locale=fr")).body as Node[];
    expect(boys.map((n) => [n.slug, n.productCount])).toEqual([["footwear", 2], ["chaussures-de-sport", 2], ["petites", 1]]);
    const girls = (await api("GET", "/catalog/category-tree?audience=girls")).body as Node[];
    expect(girls.map((n) => n.slug)).toEqual(["footwear", "chaussures-de-sport"]); // the "kids" product shows for girls too
    const kids = (await api("GET", "/catalog/category-tree?audience=kids")).body as Node[];
    expect(kids.find((n) => n.slug === "petites")?.productCount).toBe(1);

    // a hidden category hides its whole branch
    await pg.query(`update categories set is_active = false where slug = 'chaussures-de-sport'`);
    expect(((await api("GET", "/catalog/category-tree?audience=boys")).body as Node[]).length).toBe(0);
    await pg.query(`update categories set is_active = true where slug = 'chaussures-de-sport'`);
  });

  it("product lists: a category includes its sub-categories; kids departments", async () => {
    const list = async (q: string) => slugs((await api("GET", `/catalog/products?limit=100&${q}`)).body);
    expect(await list("category=footwear&audience=boys")).toEqual(["red-skate-mid", "tear-away-sneaker"]);
    expect(await list("category=chaussures-de-sport")).toEqual(["red-skate-mid", "tear-away-sneaker"]);
    expect(await list("category=petites")).toEqual(["tear-away-sneaker"]);
    expect(await list("audience=girls")).toEqual(["red-skate-mid"]);
    expect(await list("audience=kids")).toEqual(["red-skate-mid", "tear-away-sneaker"]);
    expect(await list("audience=men")).not.toContain("tear-away-sneaker");
    expect((await api("GET", "/catalog/filters?category=footwear&audience=kids")).body.total).toBe(2);
  });

  it("product detail gives its audience and the category path for the breadcrumb", async () => {
    const p = (await api("GET", "/catalog/products/tear-away-sneaker?locale=fr")).body;
    expect(p.audience).toBe("boys");
    expect(p.categoryPath).toEqual([{ slug: "footwear", name: "Chaussures" }, { slug: "chaussures-de-sport", name: "Chaussures de sport" }, { slug: "petites", name: "Petites" }]);
    expect((await api("GET", "/catalog/products/charcoal-overcoat?locale=fr")).body.categoryPath).toEqual([{ slug: "outerwear", name: "Vestes & manteaux" }]);
  });

  it("the product form accepts the kids audiences", async () => {
    const id = await idOf("heavy-tee-black");
    expect((await admin("POST", "/admin/products/audience", { ids: [id], audience: "girls" })).body).toEqual({ updated: 1 });
    expect(slugs((await api("GET", "/catalog/products?audience=girls&limit=100")).body)).toContain("heavy-tee-black");
  });

  it("kids page texts are editable", async () => {
    expect((await api("GET", "/catalog/kids?locale=fr")).body).toMatchObject({ enabled: true, title: "Enfant", heroImage: null });
    const save = await admin("PUT", "/admin/kids-page", { enabled: false, title: { ar: "صغار", fr: "Enfants", en: "Kids" }, subtitle: { ar: "", fr: "", en: "" }, heroUrl: null });
    expect(save.status).toBe(200);
    expect((await api("GET", "/catalog/kids?locale=fr")).body).toMatchObject({ enabled: false, title: "Enfants", subtitle: null });
    expect((await admin("GET", "/admin/kids-page")).body.title.ar).toBe("صغار");
  });
});
