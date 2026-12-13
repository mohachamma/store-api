import { SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { resetEnvCache } from "../src/env.js";
import { cleanBody, cleanName } from "../src/lib/reviews.js";
import { createTestDb } from "./helpers/db.js";

const SECRET = "test-secret-test-secret-test-secret-123";
let app: ReturnType<typeof createApp>;
let pg: Awaited<ReturnType<typeof createTestDb>>["pg"];
let adminToken: string;
const uploads: string[] = [];
const PNG = new Uint8Array(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64")); // a real 1×1 PNG

async function api(method: string, path: string, json?: unknown, token?: string) {
  const headers: Record<string, string> = {};
  if (json !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await app.request(path, { method, headers, body: json === undefined ? undefined : JSON.stringify(json) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const admin = (method: string, path: string, json?: unknown) => api(method, path, json, adminToken);

async function review(orderNumber: number, token: string, fields: Record<string, string>, photos: Uint8Array[] = []) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  for (const p of photos) form.append("photos", new File([p], "p.png", { type: "image/png" }));
  const res = await app.request(`/orders/${orderNumber}/reviews?token=${token}`, { method: "POST", body: form });
  return { status: res.status, body: await res.json() };
}

let phone = 550100000;
async function placeOrder(slug: string) {
  const v = (await pg.query<{ id: string }>(`select v.id from product_variants v join products p on p.id = v.product_id where p.slug = $1 and v.stock > 2 order by v.id limit 1`, [slug])).rows[0]!;
  const communeId = Number((await pg.query(`select id from communes where wilaya_code = 16 limit 1`)).rows[0]!.id);
  const r = await api("POST", "/orders", { items: [{ variantId: v.id, quantity: 1 }], wilayaCode: 16, deliveryType: "home", customer: { name: "Test", phone: `0${phone++}`, communeId, address: "Rue 1" } });
  expect(r.status).toBe(200);
  return r.body as { orderNumber: number; token: string };
}

beforeAll(async () => {
  process.env.SUPABASE_JWT_SECRET = SECRET;
  process.env.R2_PUBLIC_URL = "https://img.example.com";
  resetEnvCache();
  const t = await createTestDb();
  pg = t.pg;
  app = createApp({ db: t.db, storage: { upload: async (key) => void uploads.push(key) } });
  adminToken = await new SignJWT({ app_metadata: { role: "admin" } }).setProtectedHeader({ alg: "HS256" }).setSubject("00000000-0000-0000-0000-0000000000aa").setExpirationTime("1h").sign(new TextEncoder().encode(SECRET));
}, 60_000);
afterAll(() => pg.close());

describe("verified reviews", () => {
  it("only a delivered order can review its pieces; the owner approves, answers and the stars appear", async () => {
    const o = await placeOrder("heavy-tee-cream");
    let view = (await api("GET", `/orders/${o.orderNumber}?token=${o.token}`)).body;
    expect(view.canReview).toBe(false);
    const itemId = view.items[0].id as string;
    expect(view.items[0].productSlug).toBe("heavy-tee-cream");

    // Not delivered yet.
    expect((await review(o.orderNumber, o.token, { orderItemId: itemId, rating: "5", name: "Amina" })).status).toBe(403);
    await pg.query(`update orders set status = 'delivered', customer_name = null, customer_phone = null, commune_id = null, address = null, tracking_number = 'TRK-' || order_number, delivery_company = 'manual' where order_number = $1`, [o.orderNumber]);
    view = (await api("GET", `/orders/${o.orderNumber}?token=${o.token}`)).body;
    expect(view.canReview).toBe(true);

    // Wrong token, bad rating, bad name, bad photo.
    expect((await review(o.orderNumber, "00000000-0000-0000-0000-000000000000", { orderItemId: itemId, rating: "5", name: "Amina" })).status).toBe(404);
    expect((await review(o.orderNumber, o.token, { orderItemId: itemId, rating: "6", name: "Amina" })).status).toBe(422);
    expect((await review(o.orderNumber, o.token, { orderItemId: itemId, rating: "5", name: "0550123456" })).status).toBe(422);
    expect((await review(o.orderNumber, o.token, { orderItemId: itemId, rating: "5", name: "Amina" }, [new TextEncoder().encode("<svg></svg>")])).status).toBe(422);

    const ok = await review(o.orderNumber, o.token, { orderItemId: itemId, rating: "4", name: "  Amina   B. ", body: "Très bonne qualité, appelez-moi au 0550 12 34 56", locale: "fr" }, [PNG]);
    expect(ok).toEqual({ status: 201, body: { status: "pending" } });
    expect(uploads.some((k) => k.startsWith("reviews/") && k.endsWith(".png"))).toBe(true);
    expect((await review(o.orderNumber, o.token, { orderItemId: itemId, rating: "5", name: "Amina" })).status).toBe(409);
    view = (await api("GET", `/orders/${o.orderNumber}?token=${o.token}`)).body;
    expect(view.items[0].review).toEqual({ rating: 4, status: "pending" });

    // Waiting for approval: not public yet.
    let pub = (await api("GET", "/catalog/products/heavy-tee-cream/reviews")).body;
    expect(pub.summary.count).toBe(0);

    const list = (await admin("GET", "/admin/reviews?status=pending")).body;
    expect(list.counts.pending).toBe(1);
    const r = list.items[0];
    expect(r).toMatchObject({ name: "Amina B.", rating: 4, status: "pending", productSlug: "heavy-tee-cream", orderNumber: o.orderNumber, locale: "fr" });
    expect(r.body).toBe("Très bonne qualité, appelez-moi au •••");
    expect(r.photos[0]).toMatch(/^https:\/\/img\.example\.com\/reviews\//);

    const done = await admin("PUT", `/admin/reviews/${r.id}`, { status: "published", reply: "Merci Amina !" });
    expect(done.body).toMatchObject({ status: "published", reply: { text: "Merci Amina !" } });

    pub = (await api("GET", "/catalog/products/heavy-tee-cream/reviews")).body;
    expect(pub.summary).toEqual({ average: 4, count: 1, distribution: [0, 0, 0, 1, 0], withPhotos: 1 });
    expect(pub.items[0]).toMatchObject({ name: "Amina B.", rating: 4, reply: { text: "Merci Amina !" } });
    expect(JSON.stringify(pub)).not.toMatch(/orderNumber|order_id|token/);
    expect((await api("GET", "/catalog/products/heavy-tee-cream/reviews?rating=5")).body.items).toEqual([]);

    const card = (await api("GET", "/catalog/products?limit=100")).body;
    const p = (Array.isArray(card) ? card : card.items).find((x: { slug: string }) => x.slug === "heavy-tee-cream");
    expect(p.rating).toEqual({ average: 4, count: 1 });

    // Hidden: off the public list and the stars.
    await admin("PUT", `/admin/reviews/${r.id}`, { status: "hidden", reply: null });
    expect((await api("GET", "/catalog/products/heavy-tee-cream/reviews")).body.summary.count).toBe(0);

    // Settings: auto-publish, then switch reviews off.
    expect((await admin("PUT", "/admin/reviews-settings", { enabled: true, autoPublish: true })).status).toBe(200);
    const o2 = await placeOrder("heavy-tee-cream");
    await pg.query(`update orders set status = 'delivered', customer_name = null, customer_phone = null, commune_id = null, address = null, tracking_number = 'TRK-' || order_number, delivery_company = 'manual' where order_number = $1`, [o2.orderNumber]);
    const item2 = (await api("GET", `/orders/${o2.orderNumber}?token=${o2.token}`)).body.items[0].id;
    expect((await review(o2.orderNumber, o2.token, { orderItemId: item2, rating: "5", name: "Karim" })).body).toEqual({ status: "published" });
    expect((await api("GET", "/catalog/products/heavy-tee-cream/reviews")).body.summary.count).toBe(1);

    await admin("PUT", "/admin/reviews-settings", { enabled: false, autoPublish: true });
    const off = (await api("GET", "/catalog/products/heavy-tee-cream/reviews")).body;
    expect(off).toMatchObject({ enabled: false, items: [] });
    expect((await api("GET", `/orders/${o2.orderNumber}?token=${o2.token}`)).body.canReview).toBe(false);
    await admin("PUT", "/admin/reviews-settings", { enabled: true, autoPublish: false });

    // Delete: the customer may write again.
    expect((await admin("DELETE", `/admin/reviews/${r.id}`)).body).toEqual({ ok: true });
    expect((await review(o.orderNumber, o.token, { orderItemId: itemId, rating: "5", name: "Amina" })).status).toBe(201);
    expect((await api("GET", "/admin/reviews")).status).toBe(401);
  });

  it("keeps phone numbers and links out of public names and texts", () => {
    expect(cleanName("www.spam.com")).toBeNull();
    expect(cleanName(" Sara  K ")).toBe("Sara K");
    expect(cleanBody("call +213 661 22 33 44 now")).toBe("call ••• now");
  });
});
