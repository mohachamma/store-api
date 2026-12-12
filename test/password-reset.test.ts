import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { resetEnvCache } from "../src/env.js";
import { createTestDb } from "./helpers/db.js";

let app: ReturnType<typeof createApp>;
let pg: Awaited<ReturnType<typeof createTestDb>>["pg"];
const STORE_SECRET = "storefront-secret-123456";

async function api(method: string, path: string, json?: unknown, headers: Record<string, string> = {}) {
  const res = await app.request(path, { method, headers: { "content-type": "application/json", ...headers }, body: json === undefined ? undefined : JSON.stringify(json) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const fromVisitor = (ip: string) => ({ "x-storefront-secret": STORE_SECRET, "x-client-ip": ip });

/** Records the calls the API makes to Supabase Auth and answers like it would. */
function fakeAuth(answer: (url: URL, init: RequestInit) => Response) {
  const calls: { url: URL; init: RequestInit }[] = [];
  vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    return answer(url, init);
  });
  return calls;
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

beforeAll(async () => {
  process.env.SUPABASE_URL = "https://auth.example.com";
  process.env.SUPABASE_ANON_KEY = "anon";
  process.env.WEB_ORIGIN = "https://shop.example.com";
  process.env.ADMIN_ORIGIN = "https://admin.example.com";
  process.env.STOREFRONT_SECRET = STORE_SECRET;
  process.env.FINGERPRINT_SECRET = "fingerprint-secret-fingerprint-secret-1234";
  resetEnvCache();
  const t = await createTestDb();
  pg = t.pg;
  app = createApp({ db: t.db, storage: { upload: async () => {} } });
}, 60_000);
afterAll(() => pg.close());
afterEach(() => vi.unstubAllGlobals());

describe("forgot / reset password", () => {
  it("asks Supabase to email a link to the right page, same answer for unknown emails, 3 per hour per email", async () => {
    const calls = fakeAuth(() => json(200, {}));
    const r = await api("POST", "/auth/forgot-password", { email: "Sara@Example.com", locale: "fr" });
    expect(r).toEqual({ status: 200, body: { ok: true } });
    expect(calls[0]!.url.pathname).toBe("/auth/v1/recover");
    expect(calls[0]!.url.searchParams.get("redirect_to")).toBe("https://shop.example.com/fr/account/reset");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ email: "sara@example.com" });

    await api("POST", "/auth/forgot-password", { email: "x@example.com", app: "admin" });
    expect(calls[1]!.url.searchParams.get("redirect_to")).toBe("https://admin.example.com/reset-password");

    expect((await api("POST", "/auth/forgot-password", { email: "sara@example.com" })).status).toBe(200);
    expect((await api("POST", "/auth/forgot-password", { email: "sara@example.com" })).status).toBe(200);
    const fourth = await api("POST", "/auth/forgot-password", { email: "sara@example.com" });
    expect(fourth.status).toBe(429);
    expect(fourth.body.error.code).toBe("rate_limited");
    expect(calls).toHaveLength(4); // the refused one never reached Supabase
    // No plain email is stored in the counters.
    const buckets = (await pg.query<{ bucket: string }>(`select bucket from rate_limits`)).rows.map((r) => r.bucket).join(" ");
    expect(buckets).not.toContain("sara");
  });

  it("sets the new password with the recovery session; expired links and weak passwords are explained", async () => {
    const calls = fakeAuth((_u, init) => {
      const auth = String((init.headers as Record<string, string>).Authorization);
      if (auth.endsWith("expired-token-xxxxxxxxxxxx")) return json(401, { error_code: "bad_jwt" });
      if (JSON.parse(String(init.body)).password === "password1") return json(422, { error_code: "weak_password" });
      return json(200, { id: "u1", email: "sara@example.com" });
    });
    const ok = await api("POST", "/auth/reset-password", { accessToken: "recovery-token-xxxxxxxxxxxx", password: "new-strong-pass" });
    expect(ok).toEqual({ status: 200, body: { ok: true, email: "sara@example.com" } });
    expect(calls[0]!.init.method).toBe("PUT");
    expect(calls[0]!.url.pathname).toBe("/auth/v1/user");
    expect((await api("POST", "/auth/reset-password", { accessToken: "expired-token-xxxxxxxxxxxx", password: "new-strong-pass" })).body.error.code).toBe("invalid_link");
    expect((await api("POST", "/auth/reset-password", { accessToken: "recovery-token-xxxxxxxxxxxx", password: "password1" })).body.error.code).toBe("weak_password");
    expect((await api("POST", "/auth/reset-password", { accessToken: "recovery-token-xxxxxxxxxxxx", password: "short" })).status).toBe(422);
  });
});

describe("attempt limits", () => {
  it("sign-in: 10 tries per email in 15 minutes, then 429 without asking Supabase", async () => {
    const calls = fakeAuth(() => json(400, { error: "invalid_grant" }));
    for (let i = 0; i < 10; i++) expect((await api("POST", "/auth/login", { email: "owner@example.com", password: "guess" + i })).status).toBe(401);
    expect((await api("POST", "/auth/login", { email: "owner@example.com", password: "guess" })).status).toBe(429);
    expect(calls).toHaveLength(10);
    // Another account is not affected.
    expect((await api("POST", "/auth/login", { email: "other@example.com", password: "guess" })).status).toBe(401);
    // When the window is over the counter starts again.
    await pg.query(`update rate_limits set reset_at = now() - interval '1 second'`);
    expect((await api("POST", "/auth/login", { email: "owner@example.com", password: "guess" })).status).toBe(401);
  });

  it("newsletter and sign-up are limited per visitor (forwarded by the storefront), others are not affected", async () => {
    for (let i = 0; i < 10; i++) expect((await api("POST", "/newsletter", { email: `n${i}@example.com` }, fromVisitor("198.51.100.7"))).status).toBe(200);
    expect((await api("POST", "/newsletter", { email: "n11@example.com" }, fromVisitor("198.51.100.7"))).status).toBe(429);
    expect((await api("POST", "/newsletter", { email: "n12@example.com" }, fromVisitor("198.51.100.8"))).status).toBe(200);
    // A made-up address without the storefront's secret is ignored (no per-IP counter for it).
    expect((await api("POST", "/newsletter", { email: "n13@example.com" }, { "x-client-ip": "198.51.100.7" })).status).toBe(200);

    fakeAuth(() => json(200, { user: { id: "x", email: "x@example.com" } }));
    for (let i = 0; i < 5; i++) expect((await api("POST", "/auth/register", { email: `r${i}@example.com`, password: "password-123" }, fromVisitor("203.0.113.9"))).status).toBe(200);
    expect((await api("POST", "/auth/register", { email: "r9@example.com", password: "password-123" }, fromVisitor("203.0.113.9"))).status).toBe(429);
  });

  it("the daily cleanup removes finished counters", async () => {
    process.env.CRON_SECRET = "cron-secret-cron-secret-123";
    resetEnvCache();
    await pg.query(`update rate_limits set reset_at = now() - interval '2 days'`);
    const r = await app.request("/cron/cleanup", { headers: { authorization: "Bearer cron-secret-cron-secret-123" } });
    const body = await r.json();
    expect(r.status, JSON.stringify(body)).toBe(200);
    expect(body.rateLimitsCleared).toBeGreaterThan(0);
    expect((await pg.query(`select 1 from rate_limits`)).rows).toHaveLength(0);
  });
});
