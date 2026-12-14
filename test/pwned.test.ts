import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { resetEnvCache } from "../src/env.js";
import { hibpPasswords } from "../src/lib/pwned.js";
import { createTestDb } from "./helpers/db.js";

// SHA-1("password") = 5BAA6 1E4C9B93F3F0682250B6CF8331B7EE68FD8
const PREFIX = "5BAA6";
const SUFFIX = "1E4C9B93F3F0682250B6CF8331B7EE68FD8";

afterEach(() => vi.unstubAllGlobals());

describe("leaked password check (Have I Been Pwned range API)", () => {
  function fakeRange(body: string | Error, status = 200) {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal("fetch", async (url: string | URL, init: RequestInit = {}) => {
      calls.push({ url: String(url), init });
      if (body instanceof Error) throw body;
      return new Response(body, { status });
    });
    return calls;
  }

  it("sends only the first 5 characters of the hash and compares the rest here", async () => {
    const calls = fakeRange(`0018A45C4D1DEF81644B54AB7F969B88D65:1\r\n${SUFFIX}:9545824\r\n`);
    expect(await hibpPasswords().isLeaked("password")).toBe(true);
    expect(calls[0]!.url).toBe(`https://api.pwnedpasswords.com/range/${PREFIX}`);
    const sent = JSON.stringify(calls[0]);
    expect(sent).not.toContain("password\"");
    expect(sent).not.toContain(SUFFIX);
    expect(new Headers(calls[0]!.init.headers).get("add-padding")).toBe("true");
  });

  it("is not fooled by padding lines (count 0) or other hashes", async () => {
    fakeRange(`${SUFFIX}:0\r\n0018A45C4D1DEF81644B54AB7F969B88D65:3\r\n`);
    expect(await hibpPasswords().isLeaked("password")).toBe(false);
  });

  it("answers null (unknown) when the service fails, so nobody is blocked by it", async () => {
    fakeRange("oops", 503);
    expect(await hibpPasswords().isLeaked("password")).toBeNull();
    fakeRange(new Error("network down"));
    expect(await hibpPasswords().isLeaked("password")).toBeNull();
  });
});

describe("sign-up and new password refuse leaked passwords", () => {
  let app: ReturnType<typeof createApp>;
  let pg: Awaited<ReturnType<typeof createTestDb>>["pg"];
  let available = true;
  const api = async (path: string, json: unknown) => {
    const res = await app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(json) });
    return { status: res.status, body: await res.json() };
  };

  beforeAll(async () => {
    process.env.SUPABASE_URL = "https://auth.example.com";
    process.env.SUPABASE_ANON_KEY = "anon";
    process.env.WEB_ORIGIN = "https://shop.example.com";
    resetEnvCache();
    const t = await createTestDb();
    pg = t.pg;
    app = createApp({ db: t.db, storage: { upload: async () => {} }, passwords: { isLeaked: async (p) => (available ? p === "password123" : null) } });
  }, 60_000);
  afterAll(() => pg.close());

  it("refuses the leaked one before Supabase is asked, accepts another, and lets people through when the check is down", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string | URL) => {
      calls.push(String(url));
      return new Response(JSON.stringify({ id: "u1", email: "n@x.test" }));
    });
    const bad = await api("/auth/register", { email: "n@x.test", password: "password123" });
    expect(bad).toMatchObject({ status: 422, body: { error: { code: "pwned_password" } } });
    expect(calls).toEqual([]);
    expect((await api("/auth/register", { email: "n@x.test", password: "a-much-better-one-77" })).status).toBe(200);

    const reset = await api("/auth/reset-password", { accessToken: "x".repeat(40), password: "password123" });
    expect(reset).toMatchObject({ status: 422, body: { error: { code: "pwned_password" } } });
    expect(calls).toHaveLength(1);

    available = false;
    expect((await api("/auth/register", { email: "m@x.test", password: "password123" })).status).toBe(200);
    available = true;
  });
});
