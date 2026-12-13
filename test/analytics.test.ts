import { SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { resetEnvCache } from "../src/env.js";
import { cleanPath, cleanSearch, deviceOf, isBot, sourceOf } from "../src/lib/analytics.js";
import { algeriaDay } from "../src/routes/analytics.js";
import { createTestDb } from "./helpers/db.js";

const SECRET = "test-secret-test-secret-test-secret-123";
const STOREFRONT = "storefront-secret-123456";
const PHONE_UA = "Mozilla/5.0 (Linux; Android 14; SM-A146B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36";
const DESKTOP_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
let app: ReturnType<typeof createApp>;
let pg: Awaited<ReturnType<typeof createTestDb>>["pg"];
let token: string;

async function api(method: string, path: string, json?: unknown) {
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (json !== undefined) headers["content-type"] = "application/json";
  const res = await app.request(path, { method, headers, body: json === undefined ? undefined : JSON.stringify(json) });
  return { status: res.status, body: await res.json() };
}

const visit = (ip: string | null, ua: string, body: Record<string, unknown>, secret = STOREFRONT) =>
  app.request("/analytics/events", {
    method: "POST",
    headers: { "content-type": "application/json", ...(ip ? { "x-client-ip": ip, "x-client-ua": ua, "x-storefront-secret": secret } : {}) },
    body: JSON.stringify(body),
  });

beforeAll(async () => {
  process.env.SUPABASE_JWT_SECRET = SECRET;
  process.env.STOREFRONT_SECRET = STOREFRONT;
  process.env.WEB_ORIGIN = "https://shop.example.com";
  process.env.CRON_SECRET = "cron-secret-cron-secret-123";
  resetEnvCache();
  const t = await createTestDb();
  pg = t.pg;
  app = createApp({ db: t.db, storage: { upload: async () => {} } });
  token = await new SignJWT({ app_metadata: { role: "admin" } }).setProtectedHeader({ alg: "HS256" }).setSubject("00000000-0000-0000-0000-0000000000aa").setExpirationTime("1h").sign(new TextEncoder().encode(SECRET));
}, 60_000);
afterAll(() => pg.close());

describe("visit helpers", () => {
  it("cleans paths and searches, and drops anything personal", () => {
    expect(cleanPath("/ar/products/veste?color=red#x")).toBe("/products/veste");
    expect(cleanPath("/fr")).toBe("/");
    expect(cleanPath("/en/order/1043?t=SECRET")).toBe("/order");
    expect(cleanPath("https://evil.example/x")).toBeNull();
    expect(cleanSearch("  Veste   CUIR ")).toBe("veste cuir");
    expect(cleanSearch("0550 12 34 56")).toBeNull();
    expect(cleanSearch("me@mail.com")).toBeNull();
  });

  it("names sources and devices, and spots robots", () => {
    const own = ["shop.example.com"];
    expect(sourceOf("fb", null, own)).toBe("facebook");
    expect(sourceOf("Instagram", "https://google.com/", own)).toBe("instagram");
    expect(sourceOf(null, "https://l.facebook.com/l.php?u=x", own)).toBe("facebook");
    expect(sourceOf(null, "https://www.google.dz/", own)).toBe("google");
    expect(sourceOf(null, "https://shop.example.com/ar", own)).toBe("direct");
    expect(sourceOf(null, "", own)).toBe("direct");
    expect(sourceOf(null, "https://blog.example.org/post", own)).toBe("blog.example.org");
    expect(deviceOf(PHONE_UA)).toBe("mobile");
    expect(deviceOf(DESKTOP_UA)).toBe("desktop");
    expect(deviceOf("Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15")).toBe("tablet");
    expect(isBot("Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)")).toBe(true);
    expect(isBot("facebookexternalhit/1.1")).toBe(true);
    expect(isBot(PHONE_UA)).toBe(false);
  });
});

describe("visitor statistics", () => {
  it("counts visitors once a day, the funnel, pages, products, sources and searches — and nothing from robots or unproven calls", async () => {
    const product = (await pg.query<{ id: string }>(`select id from products where is_published order by created_at limit 1`)).rows[0]!.id;

    // Visitor A (phone, from a Facebook ad): home, product page, add to cart, checkout.
    expect((await visit("41.100.1.1", PHONE_UA, { type: "view", path: "/ar", source: "facebook", referrer: "https://l.facebook.com/" })).status).toBe(202);
    await visit("41.100.1.1", PHONE_UA, { type: "view", path: "/ar/products/x" });
    await visit("41.100.1.1", PHONE_UA, { type: "product", productId: product });
    await visit("41.100.1.1", PHONE_UA, { type: "cart", productId: product });
    await visit("41.100.1.1", PHONE_UA, { type: "cart", productId: product });
    await visit("41.100.1.1", PHONE_UA, { type: "checkout" });
    // Visitor B (computer, French, from Google): searches, one with a phone number that must not be kept.
    await visit("105.200.3.4", DESKTOP_UA, { type: "view", path: "/fr/search?q=veste", referrer: "https://www.google.com/", locale: "fr" });
    await visit("105.200.3.4", DESKTOP_UA, { type: "search", query: "Veste" });
    await visit("105.200.3.4", DESKTOP_UA, { type: "search", query: "0550123456" });
    // Not counted: a robot, a call without the storefront's proof, a wrong secret.
    await visit("66.249.66.1", "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)", { type: "view", path: "/ar" });
    await visit(null, PHONE_UA, { type: "view", path: "/ar" });
    await visit("1.2.3.4", PHONE_UA, { type: "view", path: "/ar" }, "wrong-secret-wrong");

    const r = await api("GET", "/admin/analytics?locale=fr");
    expect(r.status).toBe(200);
    const a = r.body;
    const today = algeriaDay();
    expect(a.to).toBe(today);
    expect(a.daily).toHaveLength(30);
    expect(a.totals).toMatchObject({ visitors: 2, views: 3 });
    expect(a.daily.at(-1)).toMatchObject({ day: today, visitors: 2, views: 3 });
    expect(a.funnel).toMatchObject({ visitors: 2, productViewers: 1, cartAdders: 1, checkoutStarters: 1 });
    expect(a.pages).toEqual(expect.arrayContaining([{ path: "/", count: 1 }, { path: "/products/x", count: 1 }, { path: "/search", count: 1 }]));
    expect(a.products).toEqual([expect.objectContaining({ productId: product, views: 1 })]);
    expect(a.sources).toEqual(expect.arrayContaining([{ source: "facebook", count: 1 }, { source: "google", count: 1 }]));
    expect(a.devices).toEqual(expect.arrayContaining([{ device: "mobile", count: 1 }, { device: "desktop", count: 1 }]));
    expect(a.locales).toEqual(expect.arrayContaining([{ locale: "ar", count: 1 }, { locale: "fr", count: 1 }]));
    expect(a.searches).toEqual([{ query: "veste", count: 1 }]);

    // Nothing personal is stored: no IP, no browser name, no phone number.
    const stored = JSON.stringify([(await pg.query(`select * from analytics_counts`)).rows, (await pg.query(`select * from analytics_visitors`)).rows]);
    for (const secret of ["41.100.1.1", "105.200.3.4", "Android", "0550123456"]) expect(stored).not.toContain(secret);
  });

  it("refuses a reversed period and old visitor codes are cleared by the daily job", async () => {
    expect((await api("GET", "/admin/analytics?from=2026-12-10&to=2026-12-01")).status).toBe(422);
    await pg.query(`insert into analytics_visitors (day, visitor, steps) values (current_date - 5, repeat('a', 32), 1)`);
    const cron = await app.request("/cron/cleanup", { headers: { authorization: "Bearer cron-secret-cron-secret-123" } });
    expect((await cron.json()).visitorCodesCleared).toBeGreaterThanOrEqual(1);
    expect((await pg.query(`select 1 from analytics_visitors where day < current_date - 2`)).rows).toHaveLength(0);
  });

  it("adds the visit statistics paragraph to the privacy page", async () => {
    const body = (await pg.query<{ body: Record<string, string> }>(`select body from pages where slug = 'privacy'`)).rows[0]!.body;
    expect(body.ar).toContain("إحصاءات الزيارات");
    expect(body.fr).toContain("Statistiques de visite");
    expect(body.en).toContain("Visit statistics");
  });
});
