import { SignJWT } from "jose";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { createApp } from "../src/app.js";
import { resetEnvCache } from "../src/env.js";
import { createTestDb } from "./helpers/db.js";

const SECRET = "test-secret-test-secret-test-secret-123";
const SF = "storefront-secret-123456";
let app: ReturnType<typeof createApp>;
let pg: Awaited<ReturnType<typeof createTestDb>>["pg"];
let adminToken: string;
const realFetch = globalThis.fetch;
type Call = { url: string; headers: Record<string, string>; body: any };
let calls: Call[] = [];
let failTiktok = false;

async function api(method: string, path: string, json?: unknown, token?: string, extra: Record<string, string> = {}) {
  const headers: Record<string, string> = { ...extra };
  if (json !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await app.request(path, { method, headers, body: json === undefined ? undefined : JSON.stringify(json) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const admin = (method: string, path: string, json?: unknown) => api(method, path, json, adminToken);
const sha = (v: string) => createHash("sha256").update(v).digest("hex");
let phoneN = 0;

async function place(adMatch?: unknown) {
  const v = (await pg.query<{ id: string }>(`select id from product_variants where sku = 'HEAVY-TEE-CREAM-M'`)).rows[0]!;
  const commune = (await pg.query<{ id: number }>(`select id from communes where wilaya_code = 16 order by id limit 1`)).rows[0]!.id;
  const phone = `05501200${String(++phoneN).padStart(2, "0")}`;
  const r = await api("POST", "/orders", {
    items: [{ variantId: v.id, quantity: 2 }], wilayaCode: 16, deliveryType: "home",
    customer: { name: "Ali Test", phone, communeId: Number(commune), address: "12 rue des Tests" },
    ...(adMatch ? { adMatch } : {}),
  }, undefined, { "x-storefront-secret": SF, "x-client-ip": "41.200.1.2", "x-client-ua": "Mozilla/5.0 Test" });
  expect(r.status).toBe(200);
  const id = (await pg.query<{ id: string }>(`select id from orders where order_number = $1`, [r.body.orderNumber])).rows[0]!.id;
  return { ...r.body, id, phone };
}
const order = async (id: string) => (await pg.query<{ ad_match: any; ad_events: any }>(`select ad_match, ad_events from orders where id = $1`, [id])).rows[0]!;
const CONSENT = { consent: true, fbp: "fb.1.1700000000000.123456789", fbc: "fb.1.1700000000000.IwAR2abc", ttp: "abcDEF123456789", ttclid: "E.C.P.abcdefgh12345", pageUrl: "https://shop.example.com/ar/checkout?x=1" };

beforeAll(async () => {
  process.env.SUPABASE_JWT_SECRET = SECRET;
  process.env.R2_PUBLIC_URL = "https://img.example.com";
  process.env.STOREFRONT_SECRET = SF;
  process.env.FINGERPRINT_SECRET = "f".repeat(40);
  process.env.META_CAPI_TOKEN = "meta-token-meta-token-123";
  process.env.TIKTOK_EVENTS_TOKEN = "tiktok-token-tiktok-123";
  resetEnvCache();
  const t = await createTestDb();
  pg = t.pg;
  app = createApp({ db: t.db, storage: { upload: async () => {} } });
  await pg.exec(`update product_variants set stock = 500 where sku = 'HEAVY-TEE-CREAM-M'`);
  adminToken = await new SignJWT({ app_metadata: { role: "admin" } }).setProtectedHeader({ alg: "HS256" }).setSubject("00000000-0000-0000-0000-0000000000aa").setExpirationTime("1h").sign(new TextEncoder().encode(SECRET));
  globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (!u.includes("graph.facebook.com") && !u.includes("business-api.tiktok.com")) return realFetch(url, init);
    calls.push({ url: u, headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) });
    if (u.includes("tiktok")) return new Response(JSON.stringify(failTiktok ? { code: 40001, message: "Invalid pixel" } : { code: 0, message: "OK" }), { status: 200 });
    return new Response(JSON.stringify({ events_received: 1 }), { status: 200 });
  }) as typeof fetch;
}, 60_000);
afterEach(() => { calls = []; failTiktok = false; });
afterAll(async () => {
  globalThis.fetch = realFetch;
  for (const k of ["STOREFRONT_SECRET", "FINGERPRINT_SECRET", "META_CAPI_TOKEN", "TIKTOK_EVENTS_TOKEN"]) delete process.env[k];
  resetEnvCache();
  await pg.close();
});

describe("ad tracking settings", () => {
  it("defaults, validation and what the storefront gets", async () => {
    const d = await admin("GET", "/admin/tracking");
    expect(d.body).toMatchObject({ purchaseOn: "confirmed", consent: { required: true }, meta: { enabled: false, pixelId: "", serverReady: true } });
    expect((await admin("PUT", "/admin/tracking", { ...d.body, meta: { enabled: true, pixelId: "", testEventCode: "" } })).status).toBe(422);
    expect((await admin("PUT", "/admin/tracking", { ...d.body, meta: { enabled: true, pixelId: "abc", testEventCode: "" } })).status).toBe(422);
    const r = await admin("PUT", "/admin/tracking", {
      meta: { enabled: true, pixelId: "1234567890123456", testEventCode: "" },
      tiktok: { enabled: true, pixelId: "C1A2B3C4D5E6F7G8H9I0", testEventCode: "" },
      purchaseOn: "confirmed",
      consent: { required: true, text: { ar: "نستعمل ملفات تعريف الإعلانات", fr: "", en: "" } },
    });
    expect(r.status).toBe(200);
    const site = await api("GET", "/catalog/site?locale=ar");
    expect(site.body.tracking).toEqual({ metaPixelId: "1234567890123456", tiktokPixelId: "C1A2B3C4D5E6F7G8H9I0", purchaseOn: "confirmed", consentRequired: true, consentText: "نستعمل ملفات تعريف الإعلانات" });
  });

  it("test event needs the test code and goes through the server API", async () => {
    expect((await admin("POST", "/admin/tracking/test", { platform: "meta" })).body.error.code).toBe("test_code_required");
    const cur = (await admin("GET", "/admin/tracking")).body;
    await admin("PUT", "/admin/tracking", { ...cur, meta: { ...cur.meta, testEventCode: "TEST123" } });
    const r = await admin("POST", "/admin/tracking/test", { platform: "meta" });
    expect(r.body).toEqual({ ok: true, error: null });
    expect(calls[0]!.url).toBe("https://graph.facebook.com/v27.0/1234567890123456/events");
    expect(calls[0]!.body).toMatchObject({ test_event_code: "TEST123", access_token: "meta-token-meta-token-123" });
    await admin("PUT", "/admin/tracking", { ...cur, meta: { ...cur.meta, testEventCode: "" } });
  });
});

describe("purchase sent from the server", () => {
  it("no consent = nothing kept, nothing sent", async () => {
    const o = await place({ ...CONSENT, consent: false });
    expect((await order(o.id)).ad_match).toBeNull();
    await admin("POST", `/admin/orders/${o.id}/confirm`, { trackingNumber: "YAL-1" });
    expect(calls).toHaveLength(0);
    expect((await admin("GET", `/admin/orders/${o.id}`)).body.adEvents).toBeNull();
  });

  it("waits for the confirmation, then sends to Meta and TikTok with the same event id and erases the match data", async () => {
    const o = await place(CONSENT);
    const m = (await order(o.id)).ad_match;
    const intl = "213" + o.phone.slice(1);
    expect(m).toMatchObject({ phMeta: sha(intl), phTiktok: sha("+" + intl), fbp: CONSENT.fbp, ttclid: CONSENT.ttclid, ip: "41.200.1.2", ua: "Mozilla/5.0 Test", url: "https://shop.example.com/ar/checkout" });
    expect(JSON.stringify(m)).not.toContain(o.phone); // never the number itself
    expect(calls).toHaveLength(0); // placed ≠ the chosen moment
    expect((await admin("GET", `/admin/orders/${o.id}`)).body.adEvents).toEqual({ meta: null, tiktok: null });

    const conf = await admin("POST", `/admin/orders/${o.id}/confirm`, { trackingNumber: "YAL-2" });
    expect(conf.status).toBe(200);
    expect(calls).toHaveLength(2);
    const meta = calls.find((c) => c.url.includes("facebook"))!;
    const tt = calls.find((c) => c.url.includes("tiktok"))!;
    const ev = meta.body.data[0];
    expect(ev).toMatchObject({ event_name: "Purchase", event_id: `purchase-${o.orderNumber}`, action_source: "website", event_source_url: "https://shop.example.com/ar/checkout" });
    expect(ev.user_data).toMatchObject({ ph: [sha(intl)], fbp: CONSENT.fbp, fbc: CONSENT.fbc, client_ip_address: "41.200.1.2", client_user_agent: "Mozilla/5.0 Test" });
    expect(ev.custom_data).toMatchObject({ currency: "DZD", value: o.subtotal - o.discountTotal, order_id: String(o.orderNumber), num_items: 2 });
    expect(meta.body.test_event_code).toBeUndefined();
    expect(tt.headers["Access-Token"]).toBe("tiktok-token-tiktok-123");
    expect(tt.body).toMatchObject({ event_source: "web", event_source_id: "C1A2B3C4D5E6F7G8H9I0" });
    expect(tt.body.data[0]).toMatchObject({ event: "CompletePayment", event_id: `purchase-${o.orderNumber}`, user: { phone: sha("+" + intl), ttp: CONSENT.ttp, ttclid: CONSENT.ttclid, ip: "41.200.1.2" }, properties: { currency: "DZD", value: o.subtotal - o.discountTotal } });

    const after = await order(o.id);
    expect(after.ad_match).toBeNull();
    expect(after.ad_events).toMatchObject({ moment: "confirmed", meta: { status: "sent" }, tiktok: { status: "sent" } });
    expect((await admin("GET", `/admin/orders/${o.id}`)).body.adEvents.meta.status).toBe("sent");
  });

  it("a failed platform is kept for the daily retry; the sent one is not sent twice", async () => {
    const o = await place(CONSENT);
    failTiktok = true;
    await admin("POST", `/admin/orders/${o.id}/confirm`, { trackingNumber: "YAL-3" });
    let row = await order(o.id);
    expect(row.ad_events).toMatchObject({ meta: { status: "sent" }, tiktok: { status: "failed", error: "Invalid pixel", tries: 1 } });
    expect(row.ad_match).not.toBeNull();
    failTiktok = false;
    calls = [];
    process.env.CRON_SECRET = "cron-secret-cron-secret";
    resetEnvCache();
    const cron = await api("GET", "/cron/cleanup", undefined, undefined, { authorization: "Bearer cron-secret-cron-secret" });
    expect(cron.body.adEventsRetried).toBe(1);
    expect(calls.map((c) => c.url.includes("tiktok"))).toEqual([true]);
    row = await order(o.id);
    expect(row.ad_events.tiktok).toMatchObject({ status: "sent", tries: 2 });
    expect(row.ad_match).toBeNull();
  });

  it("'placed' sends at once; 'delivered' waits for the delivery", async () => {
    const cur = (await admin("GET", "/admin/tracking")).body;
    await admin("PUT", "/admin/tracking", { ...cur, purchaseOn: "placed" });
    await place(CONSENT);
    expect(calls).toHaveLength(2);
    calls = [];
    await admin("PUT", "/admin/tracking", { ...cur, purchaseOn: "delivered" });
    const o = await place(CONSENT);
    await admin("POST", `/admin/orders/${o.id}/confirm`, { trackingNumber: "YAL-4" });
    await admin("POST", `/admin/orders/${o.id}/status`, { status: "shipped" });
    expect(calls).toHaveLength(0);
    await admin("POST", `/admin/orders/${o.id}/status`, { status: "delivered" });
    expect(calls).toHaveLength(2);
    await admin("PUT", "/admin/tracking", { ...cur, purchaseOn: "confirmed" });
  });

  it("the storefront's IP / browser are ignored without the shared secret, and bad cookies are dropped", async () => {
    const v = (await pg.query<{ id: string }>(`select id from product_variants where sku = 'HEAVY-TEE-CREAM-M'`)).rows[0]!;
    const commune = (await pg.query<{ id: number }>(`select id from communes where wilaya_code = 16 order by id limit 1`)).rows[0]!.id;
    const r = await api("POST", "/orders", {
      items: [{ variantId: v.id, quantity: 1 }], wilayaCode: 16, deliveryType: "home",
      customer: { name: "Ali Test", phone: "0550129999", communeId: Number(commune), address: "12 rue des Tests" },
      adMatch: { consent: true, fbp: "<script>", pageUrl: "javascript:alert(1)" },
    }, undefined, { "x-client-ip": "1.2.3.4", "x-client-ua": "Spoofed" });
    const m = (await pg.query<{ ad_match: any }>(`select ad_match from orders where order_number = $1`, [r.body.orderNumber])).rows[0]!.ad_match;
    expect(m).toMatchObject({ ip: null, ua: null, fbp: null, url: null });
  });
});
