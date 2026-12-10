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
const admin = (method: string, path: string, json?: unknown) => api(method, path, json, adminToken);

const TOPS = {
  name: "Hauts homme",
  title: { ar: "دليل مقاسات القمصان", fr: "Guide des tailles hauts", en: "" },
  columns: [{ key: "chest" }, { key: "length" }, { key: "custom", label: { ar: "عرض الظهر", fr: "Dos", en: "" } }],
  rows: [
    { size: "S", values: ["88-92", "68", "42"], heightMin: 160, heightMax: 170, weightMin: 50, weightMax: 62 },
    { size: "M", values: ["96-100", "70", "44"], heightMin: 168, heightMax: 178, weightMin: 60, weightMax: 74 },
    { size: "L", values: ["104-108", "72"] },
  ],
  howToMeasure: { ar: "- الصدر: قِس حول أعرض جزء.", fr: "", en: "" },
  fitNote: { ar: "القصّة ضيقة: خذ مقاساً أكبر.", fr: "Coupe ajustée : prenez une taille au-dessus.", en: "" },
};

let guideId: string;
let shoeGuideId: string;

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

const anyPublished = async () => (await pg.query<{ slug: string; id: string; category_id: string }>(`select slug, id, category_id from products where is_published order by slug limit 1`)).rows[0]!;

describe("size guides", () => {
  it("admin creates a guide; values are aligned with the columns and bad input is refused", async () => {
    const r = await admin("POST", "/admin/size-guides", TOPS);
    expect(r.status).toBe(200);
    guideId = r.body.id;
    expect(r.body.rows[2]).toMatchObject({ size: "L", values: ["104-108", "72", ""], heightMin: null });
    expect(r.body.columns[0]).toEqual({ key: "chest", label: { ar: "", fr: "", en: "" } });
    expect(r.body.usedBy).toEqual({ categories: 0, products: 0 });
    expect((await admin("POST", "/admin/size-guides", { ...TOPS, columns: [{ key: "custom" }] })).status).toBe(422);
    expect((await admin("POST", "/admin/size-guides", { ...TOPS, rows: [TOPS.rows[0], TOPS.rows[0]] })).status).toBe(422);
    expect((await admin("POST", "/admin/size-guides", { ...TOPS, rows: [{ size: "S", values: [], heightMin: 180, heightMax: 170 }] })).status).toBe(422);
    const shoes = await admin("POST", "/admin/size-guides", { name: "Chaussures", columns: [{ key: "eu" }, { key: "foot" }], rows: [{ size: "41", values: ["41", "26"] }] });
    shoeGuideId = shoes.body.id;
    const list = await admin("GET", "/admin/size-guides");
    expect(list.body.map((g: { id: string }) => g.id)).toEqual([guideId, shoeGuideId]);
    expect((await admin("POST", `/admin/size-guides/${shoeGuideId}/move`, { direction: -1 })).status).toBe(200);
    expect((await admin("GET", "/admin/size-guides")).body[0].id).toBe(shoeGuideId);
  });

  it("a category's guide reaches its products and sub-categories; a product can use its own", async () => {
    const p = await anyPublished();
    const cats = (await admin("GET", "/admin/categories")).body;
    const cat = cats.find((c: { id: string }) => c.id === p.category_id);
    // Put the product's category under a new parent that carries the guide: inherited from above.
    const parent = await admin("POST", "/admin/categories", { name: { ar: "ملابس", fr: "Vêtements", en: "" }, sizeGuideId: guideId });
    expect(parent.body.sizeGuideId).toBe(guideId);
    expect((await admin("PUT", `/admin/categories/${cat.id}`, { name: cat.name.ar ? cat.name : { ...cat.name, ar: "x" }, imageUrl: cat.imageUrl, isActive: cat.isActive, parentId: parent.body.id })).status).toBe(200);
    let d = await api("GET", `/catalog/products/${p.slug}?locale=fr`);
    expect(d.body.sizeGuide).toMatchObject({
      id: guideId,
      title: "Guide des tailles hauts",
      unit: "cm",
      columns: [{ key: "chest", label: "Poitrine" }, { key: "length", label: "Longueur" }, { key: "custom", label: "Dos" }],
      fitNote: "Coupe ajustée : prenez une taille au-dessus.",
      hasFinder: true,
    });
    expect(d.body.sizeGuide.rows[0]).toEqual({ size: "S", values: ["88-92", "68", "42"], fit: { heightMin: 160, heightMax: 170, weightMin: 50, weightMax: 62 } });
    expect(d.body.sizeGuide.rows[2].fit).toBeNull();
    // Only Arabic was written: the other languages fall back to it.
    expect(d.body.sizeGuide.howToMeasure).toBe("- الصدر: قِس حول أعرض جزء.");

    // The product's own guide wins.
    const prod = (await admin("GET", `/admin/products/${p.id}`)).body;
    expect(prod.sizeGuideId).toBeNull();
    const put = await admin("PUT", `/admin/products/${p.id}`, { ...prod, images: prod.images.map((i: { url: string }) => i.url), imageColors: prod.images.map((i: { color: string | null }) => i.color), sizeGuideId: shoeGuideId });
    expect(put.status).toBe(200);
    expect(put.body.sizeGuideId).toBe(shoeGuideId);
    d = await api("GET", `/catalog/products/${p.slug}?locale=en`);
    expect(d.body.sizeGuide).toMatchObject({ id: shoeGuideId, hasFinder: false, columns: [{ label: "EU" }, { label: "Foot length" }] });
    // An edit without sizeGuideId keeps it.
    const again = await admin("PUT", `/admin/products/${p.id}`, { ...prod, images: prod.images.map((i: { url: string }) => i.url), sizeGuideId: undefined });
    expect(again.body.sizeGuideId).toBe(shoeGuideId);
    expect((await admin("GET", "/admin/size-guides")).body.find((g: { id: string }) => g.id === shoeGuideId).usedBy).toEqual({ categories: 0, products: 1 });
    expect((await admin("POST", "/admin/categories", { name: { ar: "x", fr: "", en: "" }, sizeGuideId: "00000000-0000-0000-0000-000000000000" })).status).toBe(422);
  });

  it("the public guide endpoint and the look pieces", async () => {
    expect((await api("GET", `/catalog/size-guides/${guideId}?locale=ar`)).body.title).toBe("دليل مقاسات القمصان");
    expect((await api("GET", "/catalog/size-guides/00000000-0000-0000-0000-000000000000")).status).toBe(404);
    const p = await anyPublished();
    const look = await admin("POST", "/admin/looks", { imageUrl: "https://img.example.com/uploads/l.webp", productIds: [p.id] });
    const d = await api("GET", `/catalog/looks/${look.body.id}`);
    expect(d.body.items[0].sizeGuideId).toBe(shoeGuideId);
  });

  it("deleting a guide leaves its products without one", async () => {
    expect((await admin("DELETE", `/admin/size-guides/${shoeGuideId}`)).status).toBe(200);
    const p = await anyPublished();
    expect((await api("GET", `/catalog/products/${p.slug}`)).body.sizeGuide.id).toBe(guideId); // back to the category's
  });
});
