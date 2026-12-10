import { SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { resetEnvCache } from "../src/env.js";
import { createTestDb } from "./helpers/db.js";

const SECRET = "test-secret-test-secret-test-secret-123";
let app: ReturnType<typeof createApp>;
let pg: Awaited<ReturnType<typeof createTestDb>>["pg"];
let token: string;

async function api(method: string, path: string, json?: unknown, auth = true) {
  const headers: Record<string, string> = auth ? { authorization: `Bearer ${token}` } : {};
  if (json !== undefined) headers["content-type"] = "application/json";
  const res = await app.request(path, { method, headers, body: json === undefined ? undefined : JSON.stringify(json) });
  return { status: res.status, body: await res.json() };
}

beforeAll(async () => {
  process.env.SUPABASE_JWT_SECRET = SECRET;
  process.env.R2_PUBLIC_URL = "https://img.example.com";
  process.env.WEB_ORIGIN = "https://shop.example.com";
  process.env.CRON_SECRET = "cron-secret-cron-secret-123";
  resetEnvCache();
  const t = await createTestDb();
  pg = t.pg;
  app = createApp({ db: t.db, storage: { upload: async () => {} } });
  token = await new SignJWT({ app_metadata: { role: "admin" } }).setProtectedHeader({ alg: "HS256" }).setSubject("00000000-0000-0000-0000-0000000000aa").setExpirationTime("1h").sign(new TextEncoder().encode(SECRET));
}, 60_000);
afterAll(() => pg.close());

describe("back-in-stock requests", () => {
  it("saves a request for a sold-out size, lists it for the owner with a WhatsApp link, and erases the phone once told", async () => {
    const v = (await pg.query<{ id: string; slug: string; color: string; size: string }>(
      `select v.id, p.slug, v.color, v.size from product_variants v join products p on p.id = v.product_id where p.is_published order by v.id limit 1`,
    )).rows[0]!;
    // Available: no request, order it now.
    await pg.query(`update product_variants set stock = 4 where id = $1`, [v.id]);
    expect((await api("POST", "/stock-alerts", { variantId: v.id, phone: "0550123456" }, false)).status).toBe(409);
    await pg.query(`update product_variants set stock = 0 where id = $1`, [v.id]);

    expect((await api("POST", "/stock-alerts", { variantId: v.id, phone: "12" }, false)).status).toBe(422);
    expect((await api("POST", "/stock-alerts", { variantId: "00000000-0000-0000-0000-000000000000", phone: "0550123456" }, false)).status).toBe(404);
    const ok = await api("POST", "/stock-alerts", { variantId: v.id, phone: "+213 550 12 34 56", locale: "fr" }, false);
    expect(ok).toEqual({ status: 200, body: { ok: true } });
    // Asking twice keeps one request.
    expect((await api("POST", "/stock-alerts", { variantId: v.id, phone: "0550123456", locale: "fr" }, false)).status).toBe(200);
    await api("POST", "/stock-alerts", { variantId: v.id, phone: "0661000000" }, false);

    let list = (await api("GET", "/admin/stock-alerts?locale=en")).body;
    let g = list.groups.find((x: { variantId: string }) => x.variantId === v.id);
    expect(g).toMatchObject({ waiting: 2, ready: false, stock: 0, size: v.size, notified: 0 });
    expect(g.requests[0].phone).toBe("0550 •• •• 56");
    expect(g.requests[0].whatsappUrl).toContain("https://wa.me/213550123456?text=");
    const text = decodeURIComponent(g.requests[0].whatsappUrl.split("text=")[1]);
    expect(text).toContain(`https://shop.example.com/fr/products/${v.slug}`);
    expect(text).toContain(v.size);
    expect(list.totals).toMatchObject({ waiting: 2, ready: 0 });

    // Back in stock: shown as ready first.
    await pg.query(`update product_variants set stock = 3 where id = $1`, [v.id]);
    list = (await api("GET", "/admin/stock-alerts")).body;
    expect(list.groups[0].variantId).toBe(v.id);
    expect(list.groups[0].ready).toBe(true);
    expect(list.totals.ready).toBe(2);

    // Told: phone erased, counted as notified, no longer waiting.
    const first = list.groups[0].requests[0].id;
    expect((await api("POST", "/admin/stock-alerts/notified", { ids: [first] })).body).toEqual({ updated: 1 });
    const row = (await pg.query(`select phone, notified_at from stock_alerts where id = $1`, [first])).rows[0] as { phone: string | null; notified_at: unknown };
    expect(row.phone).toBeNull();
    expect(row.notified_at).not.toBeNull();
    g = (await api("GET", "/admin/stock-alerts")).body.groups.find((x: { variantId: string }) => x.variantId === v.id);
    expect(g).toMatchObject({ waiting: 1, notified: 1 });
    expect((await api("GET", "/admin/stock-alerts")).body.totals.notified30d).toBe(1);

    // Delete the last one: the size disappears from the list.
    expect((await api("POST", "/admin/stock-alerts/delete", { ids: [g.requests[0].id] })).body).toEqual({ deleted: 1 });
    expect((await api("GET", "/admin/stock-alerts")).body.groups.find((x: { variantId: string }) => x.variantId === v.id)).toBeUndefined();

    // The admin list is closed to visitors.
    expect((await api("GET", "/admin/stock-alerts", undefined, false)).status).toBe(401);
  });

  it("the daily cleanup drops requests older than 90 days", async () => {
    const v = (await pg.query<{ id: string }>(`select v.id from product_variants v join products p on p.id = v.product_id where p.is_published order by v.id desc limit 1`)).rows[0]!;
    await pg.query(`insert into stock_alerts (variant_id, phone, created_at) values ($1, '0770000000', now() - interval '91 days')`, [v.id]);
    const res = await app.request("/cron/cleanup", { headers: { authorization: "Bearer cron-secret-cron-secret-123" } });
    expect(res.status).toBe(200);
    expect((await res.json()).stockAlertsExpired).toBe(1);
  });
});
