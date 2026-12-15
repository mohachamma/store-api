import { SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { resetEnvCache } from "../src/env.js";
import type { AdminDirectory, AdminUser } from "../src/lib/admins.js";
import { normalizeAccess, ruleFor } from "../src/lib/permissions.js";
import { createTestDb } from "./helpers/db.js";

const SECRET = "test-secret-test-secret-test-secret-123";
const OWNER = "owner-1";
let app: ReturnType<typeof createApp>;
let pg: Awaited<ReturnType<typeof createTestDb>>["pg"];

const team = new Map<string, AdminUser>([[OWNER, { id: OWNER, email: "owner@store.test", createdAt: null, lastSignInAt: null }]]);
const passwords = new Map<string, string>();
const deleted: string[] = [];
const fakeAdmins: AdminDirectory = {
  async list() { return [...team.values()]; },
  async invite(email) { const u = { id: `staff-${team.size + 1}`, email, createdAt: null, lastSignInAt: null }; team.set(u.id, u); return u; },
  async create(email, password) { const u = { id: `staff-${team.size + 1}`, email, createdAt: null, lastSignInAt: null }; team.set(u.id, u); passwords.set(u.id, password); return u; },
  async setPassword(id, password) { passwords.set(id, password); },
  async demote(id) { team.delete(id); },
  async deleteAccount(id) { deleted.push(id); },
};
const sign = (sub: string) => new SignJWT({ app_metadata: { role: "admin" } }).setProtectedHeader({ alg: "HS256" }).setSubject(sub).setExpirationTime("1h").sign(new TextEncoder().encode(SECRET));
async function api(token: string, method: string, path: string, json?: unknown) {
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (json !== undefined) headers["content-type"] = "application/json";
  const res = await app.request(path, { method, headers, body: json === undefined ? undefined : JSON.stringify(json) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
let owner: string;
const inputOf = (p: any) => ({ name: p.name, description: p.description, categoryId: p.categoryId, brandId: p.brandId, isPublished: p.isPublished, isNew: p.isNew, audience: p.audience, images: p.images.map((i: any) => i.url), variants: p.variants });

beforeAll(async () => {
  process.env.SUPABASE_JWT_SECRET = SECRET;
  process.env.R2_PUBLIC_URL = "https://img.example.com";
  resetEnvCache();
  const t = await createTestDb();
  pg = t.pg;
  app = createApp({ db: t.db, storage: { upload: async () => {} }, admins: fakeAdmins, passwords: { isLeaked: async (p) => p === "leaked-password-1" } });
  owner = await sign(OWNER);
}, 60_000);
afterAll(() => pg.close());

describe("team permissions", () => {
  it("every admin route belongs to a permission", async () => {
    const doc = (await app.request("/openapi.json").then((r) => r.json())) as { paths: Record<string, Record<string, unknown>> };
    const missing: string[] = [];
    for (const [path, ops] of Object.entries(doc.paths)) {
      if (!path.startsWith("/admin")) continue;
      for (const m of Object.keys(ops)) if (!ruleFor(m, path.replace(/\{[^}]+\}/g, "x"))) missing.push(`${m.toUpperCase()} ${path}`);
    }
    expect(missing).toEqual([]);
  });

  it("ready-made roles get their preset; a custom list matching a preset is named after it", () => {
    expect(normalizeAccess("orders", ["finance"])).toEqual({ role: "orders", permissions: ["orders", "customers"] });
    expect(normalizeAccess("custom", ["content", "catalog"])).toEqual({ role: "catalog", permissions: ["catalog", "content"] });
    expect(normalizeAccess("custom", ["orders", "finance"])).toEqual({ role: "custom", permissions: ["orders", "finance"] });
  });

  it("the admins from before stay owners; a new member only opens their part", async () => {
    expect((await api(owner, "GET", "/admin/me")).body).toMatchObject({ role: "owner", permissions: expect.arrayContaining(["finance", "team", "delete"]) });
    const inv = await api(owner, "POST", "/admin/admins", { email: "orders@store.test", role: "orders" });
    expect(inv.status).toBe(201);
    expect(inv.body).toMatchObject({ role: "orders", permissions: ["orders", "customers"] });
    expect((await api(owner, "POST", "/admin/admins", { email: "orders@store.test" })).status).toBe(409);

    const staff = await sign(inv.body.id);
    expect((await api(staff, "GET", "/admin/me")).body).toMatchObject({ role: "orders", permissions: ["orders", "customers"] });
    expect((await api(staff, "GET", "/admin/orders")).status).toBe(200);
    expect((await api(staff, "GET", "/admin/customers")).status).toBe(200);
    expect((await api(staff, "GET", "/admin/products")).status).toBe(200); // shop sales pick products
    expect((await api(staff, "GET", "/admin/variants/lookup?code=NOPE1234")).body.error.code).toBe("unknown_code"); // shop sales scan labels
    for (const [m, p] of [["GET", "/admin/profit"], ["GET", "/admin/expenses"], ["GET", "/admin/shipping"], ["GET", "/admin/admins"], ["GET", "/admin/discount-codes"], ["PUT", "/admin/site"], ["POST", "/admin/variants/bulk"], ["POST", "/admin/variants/receive"], ["POST", "/admin/variants/barcodes"], ["DELETE", "/admin/orders/00000000-0000-0000-0000-000000000000"], ["DELETE", "/admin/customers/00000000-0000-0000-0000-000000000000"]] as const) {
      const r = await api(staff, m, p, m === "GET" || m === "DELETE" ? undefined : {});
      expect([m, p, r.status, r.body?.error?.code]).toEqual([m, p, 403, "no_permission"]);
    }
  });

  it("cost prices are hidden and kept without the finance permission", async () => {
    const inv = await api(owner, "POST", "/admin/admins", { email: "catalog@store.test", role: "catalog" });
    const staff = await sign(inv.body.id);
    const id = (await pg.query<{ id: string }>(`select product_id as id from product_variants where sku = 'HEAVY-TEE-BLACK-XL'`)).rows[0]!.id;
    await pg.query(`update product_variants set cost_price = 1200 where product_id = $1`, [id]);

    const seen = (await api(staff, "GET", `/admin/products/${id}`)).body;
    expect(seen.variants.every((v: any) => v.costPrice === null)).toBe(true);
    const put = await api(staff, "PUT", `/admin/products/${id}`, { ...inputOf(seen), variants: seen.variants.map((v: any) => ({ ...v, price: v.price + 100 })) });
    expect(put.status).toBe(200);
    const after = (await pg.query<{ cost_price: number | null }>(`select cost_price from product_variants where product_id = $1`, [id])).rows;
    expect(after.every((r) => Number(r.cost_price) === 1200)).toBe(true);
    const vid = seen.variants[0].id;
    expect((await api(staff, "POST", "/admin/variants/bulk", { updates: [{ variantId: vid, costPrice: 1, stock: 7 }] })).status).toBe(200);
    expect((await pg.query(`select cost_price, stock from product_variants where id = $1`, [vid])).rows[0]).toMatchObject({ cost_price: 1200, stock: 7 });
    expect((await api(staff, "GET", "/admin/variants")).body.items.every((r: any) => r.costPrice === null)).toBe(true);
    expect((await api(staff, "DELETE", `/admin/products/${id}`)).status).toBe(403);

    // The owner gives finance: costs show up.
    const custom = await api(owner, "PUT", `/admin/admins/${inv.body.id}/access`, { role: "custom", permissions: ["catalog", "content", "finance"] });
    expect(custom.body).toMatchObject({ role: "custom", permissions: ["catalog", "content", "finance"] });
    expect((await api(staff, "GET", `/admin/products/${id}`)).body.variants[0].costPrice).toBe(1200);
    expect((await api(staff, "GET", "/admin/profit")).status).toBe(200);
  });

  it("nobody changes their own access; another owner can; removing a member leaves them no permission", async () => {
    expect((await api(owner, "PUT", `/admin/admins/${OWNER}/access`, { role: "orders" })).status).toBe(409);
    const inv = await api(owner, "POST", "/admin/admins", { email: "second@store.test", role: "owner" });
    const second = await sign(inv.body.id);
    // The second owner may lower the first one: the team is still managed by the second.
    expect((await api(second, "PUT", `/admin/admins/${OWNER}/access`, { role: "orders" })).status).toBe(200);
    expect((await api(owner, "GET", "/admin/admins")).status).toBe(403);
    expect((await api(second, "PUT", `/admin/admins/${OWNER}/access`, { role: "owner" })).status).toBe(200);
    expect((await api(owner, "DELETE", `/admin/admins/${inv.body.id}`)).status).toBe(200);
    expect((await pg.query(`select role, permissions from admin_permissions where user_id = $1`, [inv.body.id])).rows).toEqual([{ role: "custom", permissions: [] }]);
  });

  it("a removed member's sign-in (still 'admin' until it expires) opens nothing and cannot re-add itself", async () => {
    const inv = await api(owner, "POST", "/admin/admins", { email: "fired@store.test", role: "orders" });
    expect(inv.status).toBe(201);
    const old = await sign(inv.body.id); // the token they had before being removed
    expect((await api(old, "GET", "/admin/orders")).status).toBe(200);
    expect((await api(owner, "DELETE", `/admin/admins/${inv.body.id}`)).status).toBe(200);
    for (const [method, path, body] of [
      ["GET", "/admin/orders"],
      ["GET", "/admin/profit"],
      ["GET", "/admin/admins"],
      ["POST", "/admin/admins", { email: "fired@store.test", role: "owner" }],
      ["PUT", "/admin/store-info", {}],
    ] as const) {
      expect((await api(old, method, path, body)).status, `${method} ${path}`).toBe(403);
    }
    expect((await api(old, "GET", "/admin/me")).body).toMatchObject({ role: "custom", permissions: [] });
    // The owner can bring them back: the row gets the chosen role again.
    expect((await api(owner, "POST", "/admin/admins", { email: "fired@store.test", role: "orders" })).status).toBe(201);
    expect((await api(old, "GET", "/admin/orders")).status).toBe(200);
  });

  it("refuses a leaked password when creating a member or setting a new one", async () => {
    const made = await api(owner, "POST", "/admin/admins", { email: "leaky@store.test", password: "leaked-password-1", role: "orders" });
    expect(made).toMatchObject({ status: 422, body: { error: { code: "pwned_password" } } });
    expect([...team.values()].some((u) => u.email === "leaky@store.test")).toBe(false);
    const ok = await api(owner, "POST", "/admin/admins", { email: "leaky@store.test", password: "fine-password-2026", role: "orders" });
    expect(ok.status).toBe(201);
    const again = await api(owner, "PUT", `/admin/admins/${ok.body.id}/password`, { password: "leaked-password-1" });
    expect(again).toMatchObject({ status: 422, body: { error: { code: "pwned_password" } } });
    expect(passwords.get(ok.body.id)).toBe("fine-password-2026");
    expect((await api(owner, "DELETE", `/admin/admins/${ok.body.id}`)).status).toBe(200);
  });

  it("the owner creates a member with a password and can reset it; staff cannot reset an owner's", async () => {
    const made = await api(owner, "POST", "/admin/admins", { email: "cashier@store.test", password: "short", role: "orders" });
    expect(made.status).toBe(422);
    const ok = await api(owner, "POST", "/admin/admins", { email: "cashier@store.test", password: "cashier-2026", role: "orders" });
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({ email: "cashier@store.test", role: "orders" });
    expect(passwords.get(ok.body.id)).toBe("cashier-2026");

    expect((await api(owner, "PUT", `/admin/admins/${ok.body.id}/password`, { password: "new-pass-123" })).status).toBe(200);
    expect(passwords.get(ok.body.id)).toBe("new-pass-123");
    expect((await api(owner, "PUT", `/admin/admins/${OWNER}/password`, { password: "new-pass-123" })).status).toBe(409);
    expect((await api(owner, "PUT", `/admin/admins/nobody/password`, { password: "new-pass-123" })).status).toBe(404);

    // A team manager who is not an owner may reset staff passwords, never an owner's.
    const mgr = await api(owner, "POST", "/admin/admins", { email: "mgr@store.test", password: "manager-2026", role: "custom", permissions: ["team"] });
    const mgrToken = await sign(mgr.body.id);
    expect((await api(mgrToken, "PUT", `/admin/admins/${ok.body.id}/password`, { password: "by-manager-1" })).status).toBe(200);
    expect((await api(mgrToken, "PUT", `/admin/admins/${OWNER}/password`, { password: "by-manager-1" })).status).toBe(403);
    // Staff without the team permission cannot reset anyone.
    expect((await api(await sign(ok.body.id), "PUT", `/admin/admins/${mgr.body.id}/password`, { password: "by-staff-123" })).status).toBe(403);
  });
});
