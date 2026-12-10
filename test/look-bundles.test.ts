import { SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { resetEnvCache } from "../src/env.js";
import { findBundles } from "../src/lib/orders.js";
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
const variant = async (sku: string) =>
  (await pg.query<{ id: string; product_id: string; price: number }>(`select id, product_id, price from product_variants where sku = $1`, [sku])).rows[0]!;
const communeOf = async (wilaya: number) => Number((await pg.query<{ id: number }>(`select id from communes where wilaya_code = $1 order by id limit 1`, [wilaya])).rows[0]!.id);
const quote = async (items: { sku: string; qty: number }[], extra: Record<string, unknown> = {}) =>
  api("POST", "/orders/quote", { items: await Promise.all(items.map(async (i) => ({ variantId: (await variant(i.sku)).id, quantity: i.qty }))), wilayaCode: 16, deliveryType: "home", ...extra });

const TEE = "HEAVY-TEE-CREAM-M";
const TEE2 = "HEAVY-TEE-CREAM-S";
const JACKET = "DENIM-TRACK-JACKET-M";
const HOODIE = "ESSENTIAL-HOODIE-BLACK-M";
let lookId: string;
let teePrice: number;
let jacketPrice: number;

beforeAll(async () => {
  process.env.SUPABASE_JWT_SECRET = SECRET;
  process.env.R2_PUBLIC_URL = "https://img.example.com";
  resetEnvCache();
  const t = await createTestDb();
  pg = t.pg;
  app = createApp({ db: t.db, storage: { upload: async () => {} } });
  adminToken = await new SignJWT({ app_metadata: { role: "admin" } }).setProtectedHeader({ alg: "HS256" }).setSubject("00000000-0000-0000-0000-0000000000aa").setExpirationTime("1h").sign(new TextEncoder().encode(SECRET));
  teePrice = Number((await variant(TEE)).price);
  jacketPrice = Number((await variant(JACKET)).price);
}, 60_000);
afterAll(() => pg.close());

describe("findBundles", () => {
  it("counts complete sets, uses the cheapest pieces and gives each piece to one look only", () => {
    const units = new Map([["a", [3000, 1000]], ["b", [2000]], ["c", [500]]]);
    const r = findBundles(
      [
        { id: "small", name: null, percent: 5, productIds: ["a", "c"] },
        { id: "big", name: { ar: "شتاء" }, percent: 20, productIds: ["a", "b"] },
      ],
      units,
    );
    // "big" first (20 %): a 1000 + b 2000 → 600; "small" then uses the a left (3000) + c 500 → 175.
    expect(r).toEqual([
      { id: "big", name: "شتاء", percent: 20, sets: 1, amount: 600 },
      { id: "small", name: null, percent: 5, sets: 1, amount: 175 },
    ]);
    expect(findBundles([{ id: "x", name: null, percent: 10, productIds: ["a", "z"] }], units)).toEqual([]);
    expect(findBundles([{ id: "one", name: null, percent: 10, productIds: ["a"] }], units)).toEqual([]);
  });
});

describe("look bundles", () => {
  it("admin saves a name, a percent and the color of each piece", async () => {
    const tee = await variant(TEE);
    const jacket = await variant(JACKET);
    const r = await admin("POST", "/admin/looks", {
      imageUrl: "https://img.example.com/uploads/winter.webp",
      name: { ar: "ستايل الشتاء", fr: "Style hiver", en: "" },
      discountPercent: 10,
      productIds: [jacket.product_id, tee.product_id],
      productColors: ["blue", null],
    });
    expect(r.status).toBe(200);
    lookId = r.body.id;
    expect(r.body).toMatchObject({ name: { ar: "ستايل الشتاء", fr: "Style hiver", en: "" }, discountPercent: 10, productColors: ["blue", null] });
    expect(r.body.piecesTotal).toBeGreaterThan(0);
    expect((await admin("POST", "/admin/looks", { imageUrl: "https://img.example.com/uploads/x.webp", discountPercent: 95 })).status).toBe(422);
    expect((await admin("POST", "/admin/looks", { imageUrl: "https://img.example.com/uploads/x.webp", name: { ar: "", fr: "Nom", en: "" } })).status).toBe(422);
  });

  it("an edit without name or percent keeps them", async () => {
    const cur = (await admin("GET", "/admin/looks")).body.find((l: { id: string }) => l.id === lookId);
    const r = await admin("PUT", `/admin/looks/${lookId}`, { imageUrl: cur.imageUrl, productIds: cur.productIds, productColors: cur.productColors });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ name: { ar: "ستايل الشتاء" }, discountPercent: 10, productColors: ["blue", null] });
  });

  it("the storefront gets the name, the percent and the pieces with their sizes", async () => {
    const home = await api("GET", "/catalog/home?locale=fr");
    const l = home.body.looks.find((x: { id: string }) => x.id === lookId);
    expect(l).toMatchObject({ name: "Style hiver", discountPercent: 10 });
    const d = await api("GET", `/catalog/looks/${lookId}?locale=ar`);
    expect(d.status).toBe(200);
    expect(d.body.name).toBe("ستايل الشتاء");
    expect(d.body.items).toHaveLength(2);
    expect(d.body.items[0].lookColor).toBe("blue");
    expect(d.body.items[0].variants.length).toBeGreaterThan(0);
    expect(d.body.items[0].variants[0]).toHaveProperty("stock");
    expect((await api("GET", "/catalog/looks/00000000-0000-0000-0000-000000000000")).status).toBe(404);
  });

  it("color versions: the admin saves photos with the color of each piece, the storefront gets them with dots", async () => {
    const cur = (await admin("GET", "/admin/looks")).body.find((l: { id: string }) => l.id === lookId);
    expect(cur.versions).toEqual([]);
    const r = await admin("PUT", `/admin/looks/${lookId}`, {
      imageUrl: cur.imageUrl, productIds: cur.productIds, productColors: ["denim", "cream"],
      versions: [
        { imageUrl: "https://img.example.com/uploads/winter-black.webp", colors: ["black", "cream"] },
        { imageUrl: "https://img.example.com/uploads/winter-red.webp", colors: [null, "red"] },
      ],
    });
    expect(r.status).toBe(200);
    expect(r.body.versions).toHaveLength(2);
    expect(r.body.versions[0]).toMatchObject({ imageUrl: "https://img.example.com/uploads/winter-black.webp", colors: ["black", "cream"] });
    expect(r.body.versions[1].colors).toEqual([null, "red"]);
    // A PUT without versions keeps them.
    const keep = await admin("PUT", `/admin/looks/${lookId}`, { imageUrl: cur.imageUrl, productIds: cur.productIds, productColors: ["denim", "cream"] });
    expect(keep.body.versions).toHaveLength(2);

    const slugs = (await api("GET", `/catalog/looks/${lookId}`)).body.items.map((i: { slug: string }) => i.slug);
    {
      const d = (await api("GET", `/catalog/looks/${lookId}?locale=fr`)).body;
      expect(d.pieceColors).toEqual([
        { slug: slugs[0], color: "denim", hex: "#4a6fa5" },
        { slug: slugs[1], color: "cream", hex: "#f1e9d8" },
      ]);
      expect(d.versions).toHaveLength(2);
      expect(d.versions[0]).toMatchObject({ image: { url: "https://img.example.com/uploads/winter-black.webp" }, colors: [{ slug: slugs[0], color: "black", hex: "#111111" }, { slug: slugs[1], color: "cream" }] });
      expect(d.versions[1].colors).toEqual([{ slug: slugs[1], color: "red", hex: "#c0392b" }]);
    }
    const home = (await api("GET", "/catalog/home?locale=fr")).body.looks.find((x: { id: string }) => x.id === lookId);
    expect(home.versions).toHaveLength(2);
    expect(home.pieceColors).toHaveLength(2);

    // An empty list removes them; the main colors go back as they were.
    const cleared = await admin("PUT", `/admin/looks/${lookId}`, { imageUrl: cur.imageUrl, productIds: cur.productIds, productColors: cur.productColors, versions: [] });
    expect(cleared.body.versions).toEqual([]);
  });

  it("takes the percent off when every piece is in the cart, any size or color", async () => {
    const r = await quote([{ sku: TEE2, qty: 1 }, { sku: JACKET, qty: 1 }], { locale: "fr" });
    expect(r.status).toBe(200);
    const off = Math.floor(((Number((await variant(TEE2)).price) + jacketPrice) * 10) / 100);
    expect(r.body.looks).toEqual([{ id: lookId, name: "Style hiver", percent: 10, sets: 1, amount: off }]);
    expect(r.body.lookDiscount).toBe(off);
    expect(r.body.discountTotal).toBe(off);
    expect(r.body.total).toBe(r.body.subtotal + r.body.shippingFee - off);
  });

  it("normal prices as soon as one piece is missing", async () => {
    const r = await quote([{ sku: TEE, qty: 2 }]);
    expect(r.body).toMatchObject({ looks: [], lookDiscount: 0, discountTotal: 0 });
  });

  it("two complete looks count twice; an extra piece stays at its normal price", async () => {
    const two = await quote([{ sku: TEE, qty: 2 }, { sku: JACKET, qty: 2 }]);
    expect(two.body.looks[0]).toMatchObject({ sets: 2, amount: Math.floor(((teePrice + jacketPrice) * 2 * 10) / 100) });
    const extra = await quote([{ sku: TEE, qty: 2 }, { sku: JACKET, qty: 1 }]);
    expect(extra.body.looks[0]).toMatchObject({ sets: 1, amount: Math.floor(((teePrice + jacketPrice) * 10) / 100) });
  });

  it("never combines a promo code with the look price: the bigger one wins", async () => {
    // Same 10 %: the look keeps its discount and the code is set aside.
    const tie = await quote([{ sku: TEE, qty: 1 }, { sku: JACKET, qty: 1 }], { discountCode: "welcome10" });
    expect(tie.body).toMatchObject({ discount: null, discountCodeIgnored: true });
    expect(tie.body.lookDiscount).toBeGreaterThan(0);
    // With another item the code (10 % of everything) is bigger: the code wins, the look price is dropped.
    const more = await quote([{ sku: TEE, qty: 1 }, { sku: JACKET, qty: 1 }, { sku: HOODIE, qty: 1 }], { discountCode: "welcome10" });
    expect(more.body).toMatchObject({ looks: [], lookDiscount: 0, discountCodeIgnored: false });
    expect(more.body.discount.amount).toBe(Math.floor((more.body.subtotal * 10) / 100));
  });

  it("an order keeps the look discount; the owner and the customer see it", async () => {
    const items = [{ variantId: (await variant(TEE)).id, quantity: 1 }, { variantId: (await variant(JACKET)).id, quantity: 1 }];
    const used = Number((await pg.query<{ used_count: number }>(`select used_count from discount_codes where code = 'WELCOME10'`)).rows[0]!.used_count);
    const r = await api("POST", "/orders", {
      items, wilayaCode: 16, deliveryType: "home", discountCode: "WELCOME10", locale: "ar",
      customer: { name: "Test Customer", phone: "0551234999", communeId: await communeOf(16), address: "12 rue des Tests" },
    });
    expect(r.status).toBe(200);
    const off = Math.floor(((teePrice + jacketPrice) * 10) / 100);
    expect(r.body.discountTotal).toBe(off);
    // The code was set aside, so it is not used up.
    expect(Number((await pg.query<{ used_count: number }>(`select used_count from discount_codes where code = 'WELCOME10'`)).rows[0]!.used_count)).toBe(used);
    const view = await api("GET", `/orders/${r.body.orderNumber}?token=${r.body.token}`);
    expect(view.body).toMatchObject({ lookDiscount: off, discountTotal: off });
    const id = (await pg.query<{ id: string }>(`select id from orders where order_number = $1`, [r.body.orderNumber])).rows[0]!.id;
    const detail = await admin("GET", `/admin/orders/${id}`);
    expect(detail.body).toMatchObject({ lookDiscount: off, discountCode: null, looks: [{ name: "ستايل الشتاء", percent: 10, sets: 1, amount: off }] });
  });

  it("a hidden look or a look without a percent gives nothing", async () => {
    const cur = (await admin("GET", "/admin/looks")).body.find((l: { id: string }) => l.id === lookId);
    await admin("PUT", `/admin/looks/${lookId}`, { imageUrl: cur.imageUrl, productIds: cur.productIds, isPublished: false });
    expect((await quote([{ sku: TEE, qty: 1 }, { sku: JACKET, qty: 1 }])).body.lookDiscount).toBe(0);
    expect((await api("GET", `/catalog/looks/${lookId}`)).status).toBe(404);
    await admin("PUT", `/admin/looks/${lookId}`, { imageUrl: cur.imageUrl, productIds: cur.productIds, isPublished: true, discountPercent: null });
    expect((await quote([{ sku: TEE, qty: 1 }, { sku: JACKET, qty: 1 }])).body.lookDiscount).toBe(0);
  });
});
