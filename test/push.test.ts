import { SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createECDH, randomBytes } from "node:crypto";
import { generateRequestDetails } from "web-push";
import { createApp } from "../src/app.js";
import { resetEnvCache } from "../src/env.js";
import { isPushEndpoint, vapidKeys, type PushMessage, type PushSender, type PushSubscriptionInput } from "../src/lib/push.js";
import { createTestDb } from "./helpers/db.js";

const SECRET = "test-secret-test-secret-test-secret-123";
const OWNER = "00000000-0000-0000-0000-0000000000aa";
const CATALOG = "00000000-0000-0000-0000-0000000000cc";
let app: ReturnType<typeof createApp>;
let pg: Awaited<ReturnType<typeof createTestDb>>["pg"];
const tokens: Record<string, string> = {};

// A fake push service: remembers what was sent; endpoints containing "gone" answer 410.
const sent: { endpoint: string; msg: PushMessage }[] = [];
let publicKey: string | null = "BPublicKeyForTests";
const fake: PushSender = {
  get publicKey() {
    return publicKey;
  },
  async send(sub: PushSubscriptionInput, msg: PushMessage) {
    if (sub.endpoint.includes("gone")) return { ok: false, gone: true };
    sent.push({ endpoint: sub.endpoint, msg });
    return { ok: true };
  },
};

async function call(method: string, path: string, json?: unknown, who = OWNER) {
  const headers: Record<string, string> = { authorization: `Bearer ${tokens[who]}` };
  if (json !== undefined) headers["content-type"] = "application/json";
  const res = await app.request(path, { method, headers, body: json === undefined ? undefined : JSON.stringify(json) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const sub = (endpoint: string, locale = "ar") => ({ endpoint, keys: { p256dh: "B".repeat(87), auth: "a".repeat(22) }, locale });

beforeAll(async () => {
  process.env.SUPABASE_JWT_SECRET = SECRET;
  resetEnvCache();
  const t = await createTestDb();
  pg = t.pg;
  app = createApp({ db: t.db, push: fake });
  for (const id of [OWNER, CATALOG])
    tokens[id] = await new SignJWT({ app_metadata: { role: "admin" } }).setProtectedHeader({ alg: "HS256" }).setSubject(id).setExpirationTime("1h").sign(new TextEncoder().encode(SECRET));
  await pg.query(`insert into public.admin_permissions (user_id, role, permissions) values ($1, 'catalog', '{catalog,content}')`, [CATALOG]);
}, 60_000);
afterAll(() => pg.close());

describe("push endpoints check", () => {
  it("accepts only the browsers' push services", () => {
    expect(isPushEndpoint("https://fcm.googleapis.com/fcm/send/abc")).toBe(true);
    expect(isPushEndpoint("https://updates.push.services.mozilla.com/wpush/v2/abc")).toBe(true);
    expect(isPushEndpoint("https://web.push.apple.com/QGx")).toBe(true);
    expect(isPushEndpoint("https://wns2-par02p.notify.windows.com/w/?token=x")).toBe(true);
    expect(isPushEndpoint("http://fcm.googleapis.com/fcm/send/abc")).toBe(false);
    expect(isPushEndpoint("https://evil.example.com/fcm.googleapis.com")).toBe(false);
    expect(isPushEndpoint("https://fcm.googleapis.com.evil.com/x")).toBe(false);
    expect(isPushEndpoint("https://user:pw@fcm.googleapis.com/x")).toBe(false);
    expect(isPushEndpoint("https://fcm.googleapis.com:8443/x")).toBe(false);
    expect(isPushEndpoint("https://169.254.169.254/latest")).toBe(false);
  });
});

describe("VAPID keys", () => {
  it("are derived from FINGERPRINT_SECRET (stable, valid P-256) and absent without it", () => {
    delete process.env.FINGERPRINT_SECRET;
    resetEnvCache();
    expect(vapidKeys()).toBeNull();
    process.env.FINGERPRINT_SECRET = "f".repeat(40);
    resetEnvCache();
    const a = vapidKeys()!;
    expect(Buffer.from(a.publicKey, "base64url")).toHaveLength(65);
    expect(Buffer.from(a.privateKey, "base64url")).toHaveLength(32);
    resetEnvCache();
    expect(vapidKeys()).toEqual(a);
    process.env.FINGERPRINT_SECRET = "g".repeat(40);
    resetEnvCache();
    expect(vapidKeys()!.publicKey).not.toBe(a.publicKey);
    delete process.env.FINGERPRINT_SECRET;
    resetEnvCache();
  });

  it("web-push accepts them: a real encrypted, signed request is built", () => {
    process.env.FINGERPRINT_SECRET = "f".repeat(40);
    resetEnvCache();
    const k = vapidKeys()!;
    const browser = createECDH("prime256v1");
    browser.generateKeys();
    const req = generateRequestDetails(
      { endpoint: "https://fcm.googleapis.com/fcm/send/x", keys: { p256dh: browser.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") } },
      JSON.stringify({ title: "t", body: "b", url: "/" }),
      { vapidDetails: { subject: "https://admin.example.com", publicKey: k.publicKey, privateKey: k.privateKey }, TTL: 60 },
    );
    expect(req.headers.Authorization).toMatch(/^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=/);
    expect(req.headers["Content-Encoding"]).toBe("aes128gcm");
    delete process.env.FINGERPRINT_SECRET;
    resetEnvCache();
  });
});

describe("/admin/push", () => {
  it("saves a device, refuses other addresses, keeps one row per endpoint", async () => {
    expect((await call("GET", "/admin/push")).body).toEqual({ publicKey: "BPublicKeyForTests", devices: 0 });
    expect((await call("POST", "/admin/push/subscriptions", sub("https://evil.example.com/x"))).body.error.code).toBe("invalid_endpoint");
    expect((await call("POST", "/admin/push/subscriptions", sub("https://fcm.googleapis.com/fcm/send/owner-phone"))).status).toBe(201);
    expect((await call("POST", "/admin/push/subscriptions", sub("https://fcm.googleapis.com/fcm/send/owner-phone", "fr"))).status).toBe(201);
    expect((await call("GET", "/admin/push")).body.devices).toBe(1);
  });

  it("every member may manage their own devices (no permission needed)", async () => {
    expect((await call("POST", "/admin/push/subscriptions", sub("https://fcm.googleapis.com/fcm/send/catalog-phone"), CATALOG)).status).toBe(201);
    expect((await call("GET", "/admin/push", undefined, CATALOG)).body.devices).toBe(1);
  });

  it("test notification goes only to your own devices", async () => {
    sent.length = 0;
    expect((await call("POST", "/admin/push/test")).body).toEqual({ sent: 1, failed: 0 });
    expect(sent.map((s) => s.endpoint)).toEqual(["https://fcm.googleapis.com/fcm/send/owner-phone"]);
    expect(sent[0]!.msg.title).toBe("Test des notifications"); // the device chose French
  });

  it("a new order notifies the members with the orders permission only, without customer data; dead devices are removed", async () => {
    await call("POST", "/admin/push/subscriptions", sub("https://fcm.googleapis.com/fcm/send/gone-phone"));
    sent.length = 0;
    const v = (await pg.query<{ id: string }>(`select id from product_variants where stock > 2 order by sku limit 1`)).rows[0]!.id;
    const commune = (await pg.query<{ id: number }>(`select id from communes where wilaya_code = 16 limit 1`)).rows[0]!.id;
    const res = await app.request("/orders", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ items: [{ variantId: v, quantity: 2 }], wilayaCode: 16, deliveryType: "home", customer: { name: "Karim Test", phone: "0550123456", communeId: commune, address: "12 rue des Tests" } }),
    });
    expect(res.status).toBe(200);
    const order = (await res.json()) as { orderNumber: number };
    expect(sent.map((s) => s.endpoint)).toEqual(["https://fcm.googleapis.com/fcm/send/owner-phone"]);
    const msg = sent[0]!.msg;
    expect(msg.title).toBe(`Nouvelle commande #${order.orderNumber}`);
    expect(msg.body).toMatch(/^2 articles · [\d ]+ DA$/);
    expect(msg.url).toMatch(/^\/orders\/[0-9a-f-]{36}$/);
    expect(JSON.stringify(msg)).not.toMatch(/Karim|0550123456|rue/);
    expect((await pg.query(`select 1 from admin_push_subscriptions where endpoint like '%gone%'`)).rows).toHaveLength(0);
  });

  it("no server key: nothing is sent and subscribing says so", async () => {
    publicKey = null;
    expect((await call("POST", "/admin/push/subscriptions", sub("https://fcm.googleapis.com/fcm/send/x"))).body.error.code).toBe("push_not_configured");
    expect((await call("POST", "/admin/push/test")).body.error.code).toBe("push_not_configured");
    publicKey = "BPublicKeyForTests";
  });

  it("turning off removes only your own device", async () => {
    await call("POST", "/admin/push/unsubscribe", { endpoint: "https://fcm.googleapis.com/fcm/send/owner-phone" }, CATALOG);
    expect((await call("GET", "/admin/push")).body.devices).toBe(1);
    await call("POST", "/admin/push/unsubscribe", { endpoint: "https://fcm.googleapis.com/fcm/send/owner-phone" });
    expect((await call("GET", "/admin/push")).body.devices).toBe(0);
  });
});
