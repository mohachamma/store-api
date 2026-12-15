import { SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { resetEnvCache } from "../src/env.js";
import { createTestDb } from "./helpers/db.js";

const SECRET = "test-secret-test-secret-test-secret-123";
let app: ReturnType<typeof createApp>;
let pg: Awaited<ReturnType<typeof createTestDb>>["pg"];
let token: string;

async function call(method: string, path: string, json?: unknown, auth = true) {
  const headers: Record<string, string> = {};
  if (json !== undefined) headers["content-type"] = "application/json";
  if (auth) headers.authorization = `Bearer ${token}`;
  const res = await app.request(path, { method, headers, body: json === undefined ? undefined : JSON.stringify(json) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

/** The dashboard turns a product it read ({images: [{url}]}) back into the input shape ({images: [url]}). */
const inputOf = (p: any) => ({ ...p, images: p.images.map((i: { url: string }) => i.url) });

const variant = (over: Record<string, unknown> = {}) => ({ size: "M", color: "black", sku: null, stock: 5, price: 4000, compareAtPrice: null, ...over });
async function newProduct(over: Record<string, unknown> = {}) {
  const cat = (await call("GET", "/admin/categories")).body[0].id;
  return call("POST", "/admin/products", {
    name: { ar: "قميص تجريبي", fr: "Chemise test", en: "Test Shirt" }, description: { ar: "وصف", fr: "", en: "Description" }, categoryId: cat,
    isPublished: false, isNew: true, images: ["/placeholders/shirt-white-1.svg"], variants: [variant({ size: "S" }), variant({ size: "M" })], ...over,
  });
}

beforeAll(async () => {
  process.env.SUPABASE_JWT_SECRET = SECRET;
  process.env.R2_PUBLIC_URL = "https://img.example.com";
  resetEnvCache();
  const t = await createTestDb();
  pg = t.pg;
  app = createApp({ db: t.db, storage: { upload: async () => {} } });
  token = await new SignJWT({ app_metadata: { role: "admin" } }).setProtectedHeader({ alg: "HS256" }).setSubject("00000000-0000-0000-0000-0000000000aa").setExpirationTime("1h").sign(new TextEncoder().encode(SECRET));
}, 60_000);
afterAll(() => pg.close());


const vid = async (sku: string) => (await pg.query<{ id: string }>(`select id from product_variants where sku = $1`, [sku])).rows[0]!.id;

describe("barcode helpers", () => {
  it("cleans codes and makes valid store EAN-13 codes", async () => {
    const { cleanCode, storeEan13, isEan13 } = await import("../src/lib/barcodes.js");
    expect(cleanCode(" 6130 0001 2345 ")).toBe("613000012345");
    expect(cleanCode("abc-12")).toBe("ABC-12");
    expect(cleanCode("x")).toBeNull();
    expect(cleanCode("bad code!")).toBeNull();
    expect(storeEan13(1)).toBe("2000000000015");
    expect(isEan13(storeEan13(123456789))).toBe(true);
    expect(isEan13("4006381333931")).toBe(true);
    expect(isEan13("4006381333932")).toBe(false);
  });
});

describe("barcodes on variants", () => {
  it("saves a barcode with the product form, keeps it when omitted, refuses a code used by another product", async () => {
    const p = (await newProduct({ variants: [variant({ size: "S", barcode: "4006381333931" }), variant({ size: "M" })] })).body;
    expect(p.variants.find((v: any) => v.size === "S").barcode).toBe("4006381333931");
    // an older dashboard sends no barcode: unchanged
    const put = await call("PUT", `/admin/products/${p.id}`, { ...inputOf(p), variants: p.variants.map((v: any) => Object.fromEntries(Object.entries(v).filter(([k]) => k !== "barcode"))) });
    expect(put.status).toBe(200);
    expect(put.body.variants.find((v: any) => v.size === "S").barcode).toBe("4006381333931");
    // moving the code to the other size of the same product is fine
    const moved = await call("PUT", `/admin/products/${p.id}`, { ...inputOf(p), variants: p.variants.map((v: any) => ({ ...v, barcode: v.size === "M" ? "4006381333931" : null })) });
    expect(moved.body.variants.find((v: any) => v.size === "M").barcode).toBe("4006381333931");
    const other = await newProduct({ variants: [variant({ size: "L", barcode: "4006381333931" })] });
    expect([other.status, other.body.error.code]).toEqual([409, "barcode_taken"]);
    const twice = await newProduct({ variants: [variant({ size: "S", barcode: "ABCD1" }), variant({ size: "M", barcode: "abcd1" })] });
    expect([twice.status, twice.body.error.code]).toEqual([409, "barcode_taken"]);
    const bad = await newProduct({ variants: [variant({ size: "S", barcode: "no spaces allowed?" })] });
    expect([bad.status, bad.body.error.code]).toEqual([422, "invalid_barcode"]);
  });

  it("finds a variant by its code (barcode, then SKU), case and spaces ignored", async () => {
    const id = await vid("HEAVY-TEE-CREAM-M");
    expect((await call("PUT", `/admin/variants/${id}/barcode`, { barcode: "6130 0000 0001 2" })).body).toMatchObject({ variantId: id, barcode: "6130000000012" });
    const byCode = await call("GET", "/admin/variants/lookup?code=6130000000012");
    expect(byCode.body).toMatchObject({ variantId: id, size: "M", barcode: "6130000000012", sku: "HEAVY-TEE-CREAM-M" });
    expect(byCode.body.productName).toBeTruthy();
    expect((await call("GET", "/admin/variants/lookup?code=heavy-tee-cream-m")).body.variantId).toBe(id);
    const none = await call("GET", "/admin/variants/lookup?code=999999999");
    expect([none.status, none.body.error.code]).toEqual([404, "unknown_code"]);
    const clash = await call("PUT", `/admin/variants/${await vid("HEAVY-TEE-CREAM-S")}/barcode`, { barcode: "6130000000012" });
    expect([clash.status, clash.body.error.code]).toEqual([409, "barcode_taken"]);
    expect((await call("PUT", `/admin/variants/${id}/barcode`, { barcode: null })).body.barcode).toBeNull();
  });

  it("receives goods: adds the quantities to the stock, all or nothing", async () => {
    const a = await vid("HEAVY-TEE-CREAM-L");
    const b = await vid("HEAVY-TEE-BLACK-M");
    const stock = async (id: string) => Number((await pg.query<{ stock: number }>(`select stock from product_variants where id = $1`, [id])).rows[0]!.stock);
    const [sa, sb] = [await stock(a), await stock(b)];
    const r = await call("POST", "/admin/variants/receive", { items: [{ variantId: a, quantity: 3 }, { variantId: b, quantity: 1 }, { variantId: a, quantity: 2 }] });
    expect(r.body).toMatchObject({ updated: 2, units: 6 });
    expect([await stock(a), await stock(b)]).toEqual([sa + 5, sb + 1]);
    const bad = await call("POST", "/admin/variants/receive", { items: [{ variantId: a, quantity: 1 }, { variantId: "00000000-0000-0000-0000-000000000000", quantity: 1 }] });
    expect(bad.status).toBe(404);
    expect(await stock(a)).toBe(sa + 5);
    expect((await call("POST", "/admin/variants/receive", { items: [{ variantId: a, quantity: 0 }] })).status).toBe(422);
  });

  it("gives the store's own EAN-13 codes to variants without one and lists them for labels", async () => {
    const a = await vid("NYLON-ZIP-HOODIE-L");
    const b = await vid("HEAVY-TEE-BLACK-L");
    await call("PUT", `/admin/variants/${b}/barcode`, { barcode: "SUPPLIER-1" });
    const r = await call("POST", "/admin/variants/barcodes", { variantIds: [a, b, a] });
    expect(r.status).toBe(200);
    const ia = r.body.items.find((i: any) => i.variantId === a);
    expect(ia).toMatchObject({ created: true });
    expect(ia.barcode).toMatch(/^200\d{10}$/);
    expect(r.body.items.find((i: any) => i.variantId === b)).toEqual({ variantId: b, barcode: "SUPPLIER-1", created: false });
    // asked again: same code
    expect((await call("POST", "/admin/variants/barcodes", { variantIds: [a] })).body.items[0]).toMatchObject({ barcode: ia.barcode, created: false });
    const pid = (await pg.query<{ product_id: string }>(`select product_id from product_variants where id = $1`, [a])).rows[0]!.product_id;
    const list = await call("GET", `/admin/variants?productId=${pid}`);
    expect(list.body.items.every((v: any) => v.productId === pid)).toBe(true);
    expect(list.body.items.find((v: any) => v.variantId === a).barcode).toBe(ia.barcode);
    expect((await call("GET", `/admin/variants?q=${ia.barcode}`)).body.items.map((v: any) => v.variantId)).toEqual([a]);
  });
});

describe("stock count", () => {
  it("moves the stock by the difference only (a sale during the count is kept), all or nothing", async () => {
    const a = await vid("HEAVY-TEE-CREAM-S");
    const b = await vid("HEAVY-TEE-CREAM-M");
    const stock = async (id: string) => (await pg.query<{ stock: number }>(`select stock from product_variants where id = $1`, [id])).rows[0]!.stock;
    await pg.query(`update product_variants set stock = 10 where id = $1`, [a]);
    await pg.query(`update product_variants set stock = 4 where id = $1`, [b]);
    // Counting starts (expected 10 and 4); one piece of A is sold meanwhile (10 → 9).
    await pg.query(`update product_variants set stock = 9 where id = $1`, [a]);
    const r = await call("POST", "/admin/variants/count", { items: [{ variantId: a, expected: 10, counted: 8 }, { variantId: b, expected: 4, counted: 6 }] });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ updated: 2, expected: 14, counted: 14, missing: 2, extra: 2 });
    expect(await stock(a)).toBe(7); // 9 now, 2 missing on the shelf
    expect(await stock(b)).toBe(6);
    // Unknown variant: nothing changes.
    const bad = await call("POST", "/admin/variants/count", { items: [{ variantId: a, expected: 7, counted: 0 }, { variantId: "00000000-0000-4000-8000-000000000009", expected: 1, counted: 1 }] });
    expect(bad.status).toBe(404);
    expect(await stock(a)).toBe(7);
    expect((await call("POST", "/admin/variants/count", { items: [{ variantId: a, expected: 7, counted: 1 }, { variantId: a, expected: 7, counted: 2 }] })).body.error.code).toBe("duplicate_variant");
    // Never below zero.
    await call("POST", "/admin/variants/count", { items: [{ variantId: b, expected: 20, counted: 0 }] });
    expect(await stock(b)).toBe(0);
  });

  it("lists a category's variants (sub-categories included)", async () => {
    const cat = (await pg.query<{ category_id: string }>(`select category_id from products p join product_variants v on v.product_id = p.id where v.sku = 'HEAVY-TEE-CREAM-S'`)).rows[0]!.category_id;
    const r = await call("GET", `/admin/variants?categoryId=${cat}&limit=1000`);
    expect(r.status).toBe(200);
    const [{ n }] = (await pg.query<{ n: number }>(`select count(*)::int n from product_variants v join products p on p.id = v.product_id where p.category_id = $1`, [cat])).rows;
    expect(r.body.total).toBe(n);
    expect(r.body.items.some((i: { sku: string }) => i.sku === "HEAVY-TEE-CREAM-S")).toBe(true);
  });

  it("order staff cannot correct the stock", async () => {
    const staff = await new SignJWT({ app_metadata: { role: "admin" } }).setProtectedHeader({ alg: "HS256" }).setSubject("00000000-0000-0000-0000-0000000000ab").setExpirationTime("1h").sign(new TextEncoder().encode(SECRET));
    await pg.query(`insert into admin_permissions (user_id, role, permissions) values ('00000000-0000-0000-0000-0000000000ab', 'orders', '{orders,customers}') on conflict do nothing`);
    const res = await app.request("/admin/variants/count", { method: "POST", headers: { authorization: `Bearer ${staff}`, "content-type": "application/json" }, body: JSON.stringify({ items: [{ variantId: await vid("HEAVY-TEE-CREAM-S"), expected: 1, counted: 1 }] }) });
    expect(res.status).toBe(403);
  });
});
