import { SignJWT } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { resetEnvCache } from "../src/env.js";
import { createTestDb } from "./helpers/db.js";
import { PENDING_ORDER_HOURS, resetExpiryClock } from "../src/lib/pending-orders.js";

let app: ReturnType<typeof createApp>;
let adminToken: string;
const SECRET = "test-secret-test-secret-test-secret-123";
let pg: Awaited<ReturnType<typeof createTestDb>>["pg"];

const variant = async (sku: string) => (await pg.query<{ id: string; stock: number }>(`select id, stock from product_variants where sku = $1`, [sku])).rows[0]!;
const stock = async (sku: string) => Number((await variant(sku)).stock);
const slugOf = async (sku: string) => (await pg.query<{ slug: string }>(`select p.slug from products p join product_variants v on v.product_id = p.id where v.sku = $1`, [sku])).rows[0]!.slug;
const statusOf = async (n: number) => (await pg.query<{ status: string }>(`select status from orders where order_number = $1`, [n])).rows[0]!.status;
const age = (n: number, hours: number) => pg.query(`update orders set created_at = now() - make_interval(hours => $2) where order_number = $1`, [n, hours]);
let phoneSeq = 0;

async function place(sku: string) {
  const communeId = Number((await pg.query<{ id: number }>(`select id from communes where wilaya_code = 16 order by id limit 1`)).rows[0]!.id);
  const res = await app.request("/orders", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ items: [{ variantId: (await variant(sku)).id, quantity: 1 }], wilayaCode: 16, deliveryType: "home", customer: { name: "Test Customer", phone: `056${String(2000000 + ++phoneSeq).slice(-7)}`, communeId, address: "1 rue des Tests" } }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { orderNumber: number }).orderNumber;
}

beforeAll(async () => {
  process.env.SUPABASE_JWT_SECRET = SECRET;
  process.env.R2_PUBLIC_URL = "https://img.example.com";
  resetEnvCache();
  const t = await createTestDb();
  pg = t.pg;
  app = createApp({ db: t.db, storage: { upload: async () => {} } });
  adminToken = await new SignJWT({ app_metadata: { role: "admin" } }).setProtectedHeader({ alg: "HS256" }).setSubject("00000000-0000-0000-0000-0000000000aa").setExpirationTime("1h").sign(new TextEncoder().encode(SECRET));
}, 60_000);
async function admin(method: string, path: string, json?: unknown) {
  const res = await app.request(path, { method, headers: { authorization: `Bearer ${adminToken}`, ...(json ? { "content-type": "application/json" } : {}) }, body: json ? JSON.stringify(json) : undefined });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
afterAll(() => pg.close());
beforeEach(() => resetExpiryClock());

describe("pending orders are released after 12 hours", () => {
  it("is 12 hours", () => expect(PENDING_ORDER_HOURS).toBe(12));

  it("opening the product page cancels orders pending for more than 12 hours and puts their pieces back", async () => {
    const sku = "HEAVY-TEE-CREAM-M";
    const before = await stock(sku);
    const old = await place(sku);
    const recent = await place(sku);
    expect(await stock(sku)).toBe(before - 2);
    await age(old, 13);
    await age(recent, 11);
    resetExpiryClock();
    const res = await app.request(`/catalog/products/${await slugOf(sku)}`);
    expect(res.status).toBe(200);
    expect(await statusOf(old)).toBe("cancelled");
    expect(await statusOf(recent)).toBe("pending");
    expect(await stock(sku)).toBe(before - 1);
    const o = (await pg.query(`select customer_name, customer_phone, address from orders where order_number = $1`, [old])).rows[0];
    expect(o).toEqual({ customer_name: null, customer_phone: null, address: null });
  });

  it("never releases a paid card order, nor a confirmed one", async () => {
    const paid = await place("HEAVY-TEE-CREAM-S");
    await pg.query(`update orders set payment_method = 'chargily', payment_status = 'paid' where order_number = $1`, [paid]);
    await age(paid, 30);
    const confirmed = await place("HEAVY-TEE-CREAM-S");
    await pg.query(`select confirm_order((select id from orders where order_number = $1), 'manual', 'T-1', 'created')`, [confirmed]);
    await age(confirmed, 30);
    resetExpiryClock();
    await app.request(`/catalog/products/${await slugOf("HEAVY-TEE-CREAM-S")}`);
    expect(await statusOf(paid)).toBe("pending");
    expect(await statusOf(confirmed)).toBe("confirmed");
  });

  it("a new order first frees expired pieces, so the last piece can be bought again", async () => {
    const sku = "HEAVY-TEE-CREAM-L";
    await pg.query(`update product_variants set stock = 1 where sku = $1`, [sku]);
    const first = await place(sku);
    expect(await stock(sku)).toBe(0);
    await age(first, 13);
    resetExpiryClock();
    const second = await place(sku);
    expect(await statusOf(first)).toBe("cancelled");
    expect(await statusOf(second)).toBe("pending");
    expect(await stock(sku)).toBe(0);
  });

  it("runs at most every few minutes per server", async () => {
    const n = await place("HEAVY-TEE-BLACK-M");
    await app.request(`/catalog/products/${await slugOf("HEAVY-TEE-BLACK-M")}`); // runs now
    await age(n, 13);
    await app.request(`/catalog/products/${await slugOf("HEAVY-TEE-BLACK-M")}`); // too soon: skipped
    expect(await statusOf(n)).toBe("pending");
    resetExpiryClock();
    await app.request(`/catalog/products/${await slugOf("HEAVY-TEE-BLACK-M")}`);
    expect(await statusOf(n)).toBe("cancelled");
  });
});

describe("the owner chooses the delay in the dashboard", () => {
  it("defaults to 12 hours, accepts 1 hour to 30 days, refuses the rest", async () => {
    expect((await admin("GET", "/admin/order-settings")).body).toEqual({ pendingHours: 12 });
    expect((await admin("PUT", "/admin/order-settings", { pendingHours: 0 })).status).toBe(422);
    expect((await admin("PUT", "/admin/order-settings", { pendingHours: 721 })).status).toBe(422);
    expect((await admin("PUT", "/admin/order-settings", { pendingHours: 1.5 })).status).toBe(422);
    expect((await admin("PUT", "/admin/order-settings", { pendingHours: 48 })).body).toEqual({ pendingHours: 48 });
    expect((await admin("GET", "/admin/order-settings")).body).toEqual({ pendingHours: 48 });
  });

  it("uses the new delay at once and shows when each pending order will be cancelled", async () => {
    await admin("PUT", "/admin/order-settings", { pendingHours: 48 });
    const n = await place("HEAVY-TEE-BLACK-L");
    await age(n, 30);
    resetExpiryClock();
    await app.request(`/catalog/products/${await slugOf("HEAVY-TEE-BLACK-L")}`);
    expect(await statusOf(n)).toBe("pending"); // 30 h < 48 h
    const id = (await pg.query<{ id: string }>(`select id from orders where order_number = $1`, [n])).rows[0]!.id;
    const d = await admin("GET", `/admin/orders/${id}`);
    const created = new Date((await pg.query<{ created_at: Date }>(`select created_at from orders where id = $1`, [id])).rows[0]!.created_at).getTime();
    expect(new Date(String(d.body.autoCancelAt)).getTime()).toBe(created + 48 * 3_600_000);
    // shorter delay: the 30-hour-old order goes at once
    expect((await admin("PUT", "/admin/order-settings", { pendingHours: 24 })).status).toBe(200);
    expect(await statusOf(n)).toBe("cancelled");
    expect((await admin("GET", `/admin/orders/${id}`)).body.autoCancelAt).toBeNull();
    await admin("PUT", "/admin/order-settings", { pendingHours: 12 });
  });
});
