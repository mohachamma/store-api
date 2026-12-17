import { SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { resetEnvCache } from "../src/env.js";
import { foldArabic } from "../src/lib/terms.js";
import { createTestDb } from "./helpers/db.js";

const SECRET = "test-secret-test-secret-test-secret-123";
let app: ReturnType<typeof createApp>;
let pg: Awaited<ReturnType<typeof createTestDb>>["pg"];
let token: string;

async function admin(method: string, path: string, json?: unknown) {
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (json !== undefined) headers["content-type"] = "application/json";
  const res = await app.request(path, { method, headers, body: json === undefined ? undefined : JSON.stringify(json) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

beforeAll(async () => {
  process.env.SUPABASE_JWT_SECRET = SECRET;
  resetEnvCache();
  const t = await createTestDb();
  pg = t.pg;
  app = createApp({ db: t.db });
  token = await new SignJWT({ app_metadata: { role: "admin" } }).setProtectedHeader({ alg: "HS256" }).setSubject("00000000-0000-0000-0000-0000000000aa").setExpirationTime("1h").sign(new TextEncoder().encode(SECRET));
}, 60_000);
afterAll(() => pg.close());

describe("learned translations", () => {
  it("folds Arabic spellings like the dashboard", () => {
    expect(foldArabic("السراويل  بالازو")).toBe(foldArabic("سراويل بالازّو"));
    expect(foldArabic("جلابة")).toBe("جلابه");
  });

  it("learns, merges spellings, keeps the other language, corrects and forgets", async () => {
    const a = await admin("POST", "/admin/translation-terms", { ar: "سروال بالازو", fr: "Pantalons palazzo", en: "Palazzo trousers" });
    expect(a.status).toBe(200);
    // Same name with "ال": same row; an empty English keeps the saved one.
    const b = await admin("POST", "/admin/translation-terms", { ar: "السروال بالازو", fr: "Pantalons palazzo femme" });
    expect(b.body).toMatchObject({ id: a.body.id, fr: "Pantalons palazzo femme", en: "Palazzo trousers" });
    const list = await admin("GET", "/admin/translation-terms");
    expect(list.body.items).toHaveLength(1);

    expect((await admin("POST", "/admin/translation-terms", { ar: "Palazzo", fr: "x" })).status).toBe(422);
    expect((await admin("POST", "/admin/translation-terms", { ar: "قميص", fr: "", en: "" })).status).toBe(422);

    const other = await admin("POST", "/admin/translation-terms", { ar: "كيمونو", en: "Kimonos" });
    expect(other.body.fr).toBe("");
    expect((await admin("PUT", `/admin/translation-terms/${other.body.id}`, { ar: "سروال بالازو", fr: "a" })).status).toBe(409);
    const fixed = await admin("PUT", `/admin/translation-terms/${other.body.id}`, { ar: "كيمونو", fr: "Kimonos", en: "Kimonos" });
    expect(fixed.body.fr).toBe("Kimonos");

    expect((await admin("DELETE", `/admin/translation-terms/${other.body.id}`)).status).toBe(200);
    expect((await admin("DELETE", `/admin/translation-terms/${other.body.id}`)).status).toBe(404);
    expect((await admin("GET", "/admin/translation-terms")).body.items).toHaveLength(1);
  });
});
