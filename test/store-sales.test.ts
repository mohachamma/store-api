import { SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { resetEnvCache } from "../src/env.js";
import { createTestDb } from "./helpers/db.js";

const SECRET = "test-secret-test-secret-test-secret-123";
let app: ReturnType<typeof createApp>;
let pg: Awaited<ReturnType<typeof createTestDb>>["pg"];
let token: string;

async function api(method: string, path: string, json?: unknown) {
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (json !== undefined) headers["content-type"] = "application/json";
  const res = await app.request(path, { method, headers, body: json === undefined ? undefined : JSON.stringify(json) });
  return { status: res.status, body: await res.json() };
}
const stockOf = async (id: string) => Number((await pg.query<{ stock: number }>(`select stock from product_variants where id = $1`, [id])).rows[0]!.stock);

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

describe("sales in the physical shop", () => {
  it("records a sale, takes it out of stock, lists it for the day and counts it in the profit", async () => {
    const v = (await pg.query<{ id: string; price: number; stock: number }>(`select id, price, stock from product_variants where stock >= 3 order by id limit 1`)).rows[0]!;
    await pg.query(`update product_variants set cost_price = 1000 where id = $1`, [v.id]);
    const before = await stockOf(v.id);
    const before$ = (await api("GET", "/admin/profit")).body;

    const r = await api("POST", "/admin/store-sales?locale=en", { variantId: v.id, quantity: 2, unitPrice: 3000, note: "paid cash" });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ quantity: 2, unitPrice: 3000, total: 6000, note: "paid cash" });
    expect(r.body.productName.length).toBeGreaterThan(0);
    expect(await stockOf(v.id)).toBe(before - 2);

    // default price = the variant's price
    const r2 = await api("POST", "/admin/store-sales", { variantId: v.id });
    expect(r2.body.unitPrice).toBe(Number(v.price));

    const day = (await api("GET", "/admin/store-sales")).body;
    expect(day.items.length).toBe(2);
    expect(day.totals).toEqual({ entries: 2, units: 3, amount: 6000 + Number(v.price) });

    const after$ = (await api("GET", "/admin/profit")).body;
    expect(after$.inStore).toMatchObject({ entries: 2, units: 3, sales: 6000 + Number(v.price), productCost: 3000 });
    expect(after$.netProfit - before$.netProfit).toBe(6000 + Number(v.price) - 3000);

    // undo puts the pieces back
    const del = await api("DELETE", `/admin/store-sales/${r2.body.id}`);
    expect(del.body).toEqual({ ok: true, stockRestored: true });
    expect(await stockOf(v.id)).toBe(before - 2);
    expect((await api("DELETE", `/admin/store-sales/${r2.body.id}`)).status).toBe(404);
  });

  it("refuses more than what is left, a future time, and records a past time on its own day", async () => {
    const v = (await pg.query<{ id: string; stock: number }>(`select id, stock from product_variants where stock between 1 and 50 order by id desc limit 1`)).rows[0]!;
    expect((await api("POST", "/admin/store-sales", { variantId: v.id, quantity: Number(v.stock) + 1 })).status).toBe(409);
    expect((await api("POST", "/admin/store-sales", { variantId: v.id, soldAt: new Date(Date.now() + 86_400_000).toISOString() })).status).toBe(422);
    const ok = await api("POST", "/admin/store-sales", { variantId: v.id, soldAt: "2026-01-15T14:30:00+01:00" });
    expect(ok.status).toBe(201);
    const day = (await api("GET", "/admin/store-sales?date=2026-01-15")).body;
    expect(day.items.map((x: { id: string }) => x.id)).toEqual([ok.body.id]);
    expect((await api("POST", "/admin/store-sales", { variantId: "00000000-0000-0000-0000-000000000000" })).status).toBe(404);
  });
});
