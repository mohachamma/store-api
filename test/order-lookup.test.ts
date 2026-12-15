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
async function order(phone: string) {
  const variantId = (await pg.query<{ id: string }>(`select id from product_variants where sku = 'HEAVY-TEE-BLACK-XL'`)).rows[0]!.id;
  const communeId = Number((await pg.query<{ id: number }>(`select id from communes where wilaya_code = 16 order by id limit 1`)).rows[0]!.id);
  const r = await api("POST", "/orders", { items: [{ variantId, quantity: 1 }], wilayaCode: 16, deliveryType: "home", customer: { name: "Someone", phone, communeId, address: "12 rue des Tests" } });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  const id = (await pg.query<{ id: string }>(`select id from orders where order_number = $1`, [r.body.orderNumber])).rows[0]!.id;
  return { id, orderNumber: r.body.orderNumber as number, token: r.body.token as string };
}
const lookup = (orderNumber: number, phone: string) => api("POST", "/orders/lookup", { orderNumber, phone });

beforeAll(async () => {
  Object.assign(process.env, { SUPABASE_JWT_SECRET: SECRET, R2_PUBLIC_URL: "https://img.example.com", FINGERPRINT_SECRET: "fingerprint-secret-fingerprint-secret-1234567890", WEB_ORIGIN: "https://shop.example" });
  resetEnvCache();
  const t = await createTestDb();
  pg = t.pg;
  app = createApp({ db: t.db, storage: { upload: async () => {} } });
  await pg.query(`update product_variants set stock = 500 where sku = 'HEAVY-TEE-BLACK-XL'`);
  adminToken = await new SignJWT({ app_metadata: { role: "admin" } }).setProtectedHeader({ alg: "HS256" }).setSubject("00000000-0000-0000-0000-0000000000aa").setExpirationTime("1h").sign(new TextEncoder().encode(SECRET));
}, 60_000);
afterAll(() => pg.close());

describe("find my order (number + phone)", () => {
  it("finds a pending order with the phone in any common format, and still after confirmation erased the phone", async () => {
    const o = await order("0550111222");
    expect(await lookup(o.orderNumber, "+213 550 11 12 22")).toMatchObject({ status: 200, body: { orderNumber: o.orderNumber, token: o.token } });
    expect((await api("POST", `/admin/orders/${o.id}/confirm`, { company: "manual", trackingNumber: "T-LOOKUP" }, adminToken)).status).toBe(200);
    expect((await pg.query(`select customer_phone from orders where id = $1`, [o.id])).rows[0]).toEqual({ customer_phone: null });
    expect(await lookup(o.orderNumber, "0550111222")).toMatchObject({ status: 200, body: { token: o.token } });
  });

  it("gives the same answer for a wrong phone and an unknown number, refuses bad phones", async () => {
    const o = await order("0660333444");
    const wrong = await lookup(o.orderNumber, "0660333445");
    const unknown = await lookup(999999, "0660333444");
    expect(wrong).toEqual(unknown);
    expect(wrong).toMatchObject({ status: 404, body: { error: { code: "order_not_found" } } });
    expect((await lookup(o.orderNumber, "12345678")).body.error.code).toBe("invalid_phone");
  });

  it("stops guessing one order's phone after 10 tries an hour", async () => {
    const o = await order("0770555666");
    for (let i = 0; i < 9; i++) expect((await lookup(o.orderNumber, `07705556${String(10 + i)}`)).status).toBe(404);
    expect((await lookup(o.orderNumber, "0770555666")).status).toBe(200); // 10th try, right phone
    expect((await lookup(o.orderNumber, "0770555666")).status).toBe(429);
  });

  it("the WhatsApp 'do you confirm?' message carries the order page link", async () => {
    const o = await order("0550777888");
    const d = await api("GET", `/admin/orders/${o.id}`, undefined, adminToken);
    const text = decodeURIComponent(new URL(d.body.customer.whatsappAskUrl).searchParams.get("text")!);
    expect(text).toContain(`https://shop.example/ar/order/${o.orderNumber}?t=${o.token}`);
  });
});
