import { SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { resetEnvCache } from "../src/env.js";
import type { AdminDirectory, AdminUser } from "../src/lib/admins.js";
import type { PushMessage, PushSender } from "../src/lib/push.js";
import { createTestDb } from "./helpers/db.js";

const SECRET = "test-secret-test-secret-test-secret-123";
const OWNER = "owner-1";
const AMINE = "staff-amine"; // limited to his own products
const SARA = "staff-sara"; // limited to her own products
const CLERK = "staff-clerk"; // orders role, sees everything
let app: ReturnType<typeof createApp>;
let pg: Awaited<ReturnType<typeof createTestDb>>["pg"];
const tokens: Record<string, string> = {};

const team = new Map<string, AdminUser>(
  [OWNER, AMINE, SARA, CLERK].map((id) => [id, { id, email: `${id}@store.test`, createdAt: null, lastSignInAt: null }]),
);
const fakeAdmins: AdminDirectory = {
  async list() { return [...team.values()]; },
  async invite(email) { const u = { id: `new-${team.size}`, email, createdAt: null, lastSignInAt: null }; team.set(u.id, u); return u; },
  async create(email) { const u = { id: `new-${team.size}`, email, createdAt: null, lastSignInAt: null }; team.set(u.id, u); return u; },
  async setPassword() {},
  async demote(id) { team.delete(id); },
  async deleteAccount() {},
};
const sent: { endpoint: string; msg: PushMessage }[] = [];
const fakePush: PushSender = { publicKey: "BKey", async send(sub, msg) { sent.push({ endpoint: sub.endpoint, msg }); return { ok: true }; } };

async function call(who: string, method: string, path: string, json?: unknown) {
  const headers: Record<string, string> = { authorization: `Bearer ${tokens[who]}` };
  if (json !== undefined) headers["content-type"] = "application/json";
  const res = await app.request(path, { method, headers, body: json === undefined ? undefined : JSON.stringify(json) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

let aminePid: string, saraPid: string, amineVar: string, saraVar: string, orderId: string, saraOnlyOrder: string;

async function placeOrder(items: { variantId: string; quantity: number }[]) {
  const commune = (await pg.query<{ id: number }>(`select id from communes where wilaya_code = 16 limit 1`)).rows[0]!.id;
  const res = await app.request("/orders", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ items, wilayaCode: 16, deliveryType: "home", customer: { name: "Karim Test", phone: "0550123456", communeId: commune, address: "12 rue des Tests" } }),
  });
  expect(res.status).toBe(200);
  const n = ((await res.json()) as { orderNumber: number }).orderNumber;
  return (await pg.query<{ id: string }>(`select id from orders where order_number = $1`, [n])).rows[0]!.id;
}

beforeAll(async () => {
  process.env.SUPABASE_JWT_SECRET = SECRET;
  process.env.R2_PUBLIC_URL = "https://img.example.com";
  resetEnvCache();
  const t = await createTestDb();
  pg = t.pg;
  app = createApp({ db: t.db, storage: { upload: async () => {} }, admins: fakeAdmins, push: fakePush });
  for (const id of [OWNER, AMINE, SARA, CLERK])
    tokens[id] = await new SignJWT({ app_metadata: { role: "admin" } }).setProtectedHeader({ alg: "HS256" }).setSubject(id).setExpirationTime("1h").sign(new TextEncoder().encode(SECRET));
  await pg.query(`insert into admin_permissions (user_id, role, permissions) values ($1, 'custom', '{orders,catalog}'), ($2, 'custom', '{orders,catalog}'), ($3, 'orders', '{orders,customers}')`, [AMINE, SARA, CLERK]);
  const two = (await pg.query<{ pid: string; vid: string }>(`select p.id as pid, v.id as vid from products p join product_variants v on v.product_id = p.id where p.is_published and v.stock > 3 order by p.slug, v.sku`)).rows;
  const byProduct = [...new Map(two.map((r) => [r.pid, r.vid])).entries()];
  [aminePid, amineVar] = byProduct[0]!;
  [saraPid, saraVar] = byProduct[1]!;
}, 60_000);
afterAll(() => pg.close());

describe("team access: own products only", () => {
  it("the owner turns it on for a member; an owner can never be limited", async () => {
    const r = await call(OWNER, "PUT", `/admin/admins/${AMINE}/access`, { role: "custom", permissions: ["orders", "catalog"], ownProductsOnly: true });
    expect(r.status).toBe(200);
    expect(r.body.ownProductsOnly).toBe(true);
    await call(OWNER, "PUT", `/admin/admins/${SARA}/access`, { role: "custom", permissions: ["orders", "catalog"], ownProductsOnly: true });
    // Omitted = unchanged.
    expect((await call(OWNER, "PUT", `/admin/admins/${SARA}/access`, { role: "custom", permissions: ["orders", "catalog"] })).body.ownProductsOnly).toBe(true);
    expect((await call(OWNER, "PUT", `/admin/admins/${CLERK}/access`, { role: "owner", ownProductsOnly: true })).body.ownProductsOnly).toBe(false);
    await call(OWNER, "PUT", `/admin/admins/${CLERK}/access`, { role: "orders" });
    expect((await call(AMINE, "GET", "/admin/me")).body).toMatchObject({ id: AMINE, ownProductsOnly: true });
    expect((await call(OWNER, "GET", "/admin/me")).body.ownProductsOnly).toBe(false);
  });

  it("the product-owners list puts limited members first", async () => {
    const r = await call(OWNER, "GET", "/admin/product-owners");
    expect(r.body.slice(0, 2).map((u: { id: string }) => u.id).sort()).toEqual([AMINE, SARA]);
    expect((await call(AMINE, "GET", "/admin/product-owners")).body.error.code).toBe("own_products_only");
  });

  it("the owner assigns products; an unknown member is refused", async () => {
    const p = (await call(OWNER, "GET", `/admin/products/${aminePid}`)).body;
    const input = { name: p.name, description: p.description, categoryId: p.categoryId, brandId: p.brandId, isPublished: p.isPublished, isNew: p.isNew, audience: p.audience, images: p.images.map((i: { url: string }) => i.url), variants: p.variants };
    expect((await call(OWNER, "PUT", `/admin/products/${aminePid}`, { ...input, ownerId: "nobody" })).body.error.code).toBe("unknown_owner");
    expect((await call(OWNER, "PUT", `/admin/products/${aminePid}`, { ...input, ownerId: AMINE })).body.ownerId).toBe(AMINE);
    // Omitted = unchanged.
    expect((await call(OWNER, "PUT", `/admin/products/${aminePid}`, input)).body.ownerId).toBe(AMINE);
    await pg.query(`update products set owner_id = $2 where id = $1`, [saraPid, SARA]);
    expect((await call(OWNER, "GET", `/admin/products?ownerId=${AMINE}`)).body.items.map((x: { id: string }) => x.id)).toEqual([aminePid]);
    expect((await call(OWNER, "GET", "/admin/products?ownerId=none&limit=100")).body.items.some((x: { id: string }) => x.id === aminePid)).toBe(false);
  });

  it("a limited member sees and edits only their own products and variants", async () => {
    const list = (await call(AMINE, "GET", "/admin/products?limit=100")).body;
    expect(list.items.map((x: { id: string }) => x.id)).toEqual([aminePid]);
    expect((await call(AMINE, "GET", `/admin/products/${saraPid}`)).status).toBe(404);
    expect((await call(AMINE, "DELETE", `/admin/products/${saraPid}`)).status).toBe(403); // no delete permission anyway
    expect((await call(AMINE, "POST", "/admin/products/publish", { ids: [saraPid], isPublished: false })).body.updated).toBe(0);
    expect((await call(AMINE, "POST", "/admin/products/audience", { ids: [aminePid, saraPid], audience: "men" })).body.updated).toBe(1);
    const variants = (await call(AMINE, "GET", "/admin/variants?limit=1000")).body;
    expect(new Set(variants.items.map((v: { productId: string }) => v.productId))).toEqual(new Set([aminePid]));
    expect((await call(AMINE, "POST", "/admin/variants/receive", { items: [{ variantId: saraVar, quantity: 1 }] })).status).toBe(404);
    expect((await call(AMINE, "POST", "/admin/variants/bulk", { updates: [{ variantId: saraVar, stock: 0 }] })).status).toBe(404);
    expect((await call(AMINE, "POST", "/admin/variants/receive", { items: [{ variantId: amineVar, quantity: 1 }] })).status).toBe(200);
  });

  it("a product a limited member creates is theirs, whatever they send", async () => {
    const cat = (await pg.query<{ id: string }>(`select id from categories limit 1`)).rows[0]!.id;
    const r = await call(AMINE, "POST", "/admin/products", { name: { ar: "قميص", fr: "Chemise", en: "Shirt" }, categoryId: cat, ownerId: SARA });
    expect(r.status).toBe(200);
    expect(r.body.ownerId).toBe(AMINE);
  });

  it("everything outside their products is refused", async () => {
    for (const [m, p] of [["GET", "/admin/customers"], ["GET", "/admin/store-sales"], ["GET", "/admin/stock-alerts"], ["POST", "/admin/categories"], ["GET", "/admin/admins"]] as const)
      expect((await call(AMINE, m, p, m === "POST" ? {} : undefined)).body.error.code, `${m} ${p}`).toMatch(/own_products_only|no_permission/);
    expect((await call(AMINE, "GET", "/admin/customers")).body.error.code).toBe("no_permission");
    expect((await call(AMINE, "GET", "/admin/store-sales")).body.error.code).toBe("own_products_only");
    expect((await call(AMINE, "GET", "/admin/categories")).status).toBe(200); // the product form needs the list
  });

  it("orders: only those with their products, only their lines and amounts, customer contact while pending", async () => {
    sent.length = 0;
    await pg.query(`insert into admin_push_subscriptions (user_id, endpoint, p256dh, auth, locale) values
      ($1, 'https://fcm.googleapis.com/fcm/send/amine', $4, $5, 'fr'), ($2, 'https://fcm.googleapis.com/fcm/send/sara', $4, $5, 'fr'), ($3, 'https://fcm.googleapis.com/fcm/send/owner', $4, $5, 'fr')`, [AMINE, SARA, OWNER, "B".repeat(87), "a".repeat(22)]);
    orderId = await placeOrder([{ variantId: amineVar, quantity: 1 }, { variantId: saraVar, quantity: 2 }]);
    saraOnlyOrder = await placeOrder([{ variantId: saraVar, quantity: 1 }]);
    const prices = (await pg.query<{ id: string; price: number }>(`select id, price from product_variants where id = any($1::uuid[])`, [[amineVar, saraVar]])).rows;
    const amineLine = Number(prices.find((p) => p.id === amineVar)!.price);

    // Push: Amine hears about the first order only, with his own piece and amount; the owner hears about both.
    const fmt = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
    const toAmine = sent.filter((s) => s.endpoint.endsWith("amine"));
    expect(toAmine).toHaveLength(1);
    expect(toAmine[0]!.msg.body).toBe(`1 article · ${fmt(amineLine)} DA`);
    expect(sent.filter((s) => s.endpoint.endsWith("sara"))).toHaveLength(2);
    expect(sent.filter((s) => s.endpoint.endsWith("owner"))).toHaveLength(2);

    const list = (await call(AMINE, "GET", "/admin/orders")).body;
    expect(list.items.map((o: { id: string }) => o.id)).toEqual([orderId]);
    expect(list.items[0]).toMatchObject({ total: amineLine, itemCount: 1, customerName: "Karim Test" });
    expect((await call(AMINE, "GET", `/admin/orders/${saraOnlyOrder}`)).status).toBe(404);
    const d = (await call(AMINE, "GET", `/admin/orders/${orderId}`)).body;
    expect(d.items).toHaveLength(1);
    expect(d).toMatchObject({ total: amineLine, subtotal: amineLine, shippingFee: 0, discountTotal: 0 });
    expect(d.customer.phone).toBe("0550123456");
    // The owner still sees the whole order.
    const full = (await call(OWNER, "GET", `/admin/orders/${orderId}`)).body;
    expect(full.items).toHaveLength(2);
    expect(full.total).toBeGreaterThan(d.total);
  });

  it("they can move their orders but not others', and never delete them", async () => {
    expect((await call(AMINE, "POST", `/admin/orders/${saraOnlyOrder}/status`, { status: "cancelled" })).status).toBe(404);
    expect((await call(AMINE, "POST", `/admin/orders/${saraOnlyOrder}/confirm`, { trackingNumber: "T1" })).status).toBe(404);
    const ok = await call(AMINE, "POST", `/admin/orders/${orderId}/confirm`, { trackingNumber: "TRK-1" });
    expect(ok.status).toBe(200);
    expect(ok.body.status).toBe("confirmed");
    expect(ok.body.items).toHaveLength(1);
    expect((await call(AMINE, "DELETE", `/admin/orders/${orderId}`)).status).toBe(403);
  });

  it("statistics and notifications count only their orders and lines", async () => {
    const o = (await call(AMINE, "GET", "/admin/stats/overview")).body;
    expect(o.newOrdersToday).toBe(1);
    const all = (await call(OWNER, "GET", "/admin/stats/overview")).body;
    expect(all.newOrdersToday).toBeGreaterThanOrEqual(2);
    expect(o.revenue.today).toBeLessThan(all.revenue.today);
    const ev = (await call(AMINE, "GET", "/admin/events")).body;
    expect(ev.items.every((e: { orderId: string; total: number | null }) => e.orderId === orderId && e.total === null)).toBe(true);
    expect((await call(AMINE, "GET", `/admin/stats/low-stock/${saraPid}`)).status).toBe(404);
  });

  it("an unlimited member and the owner see everything as before", async () => {
    expect((await call(CLERK, "GET", "/admin/orders")).body.items.length).toBeGreaterThanOrEqual(2);
    expect((await call(OWNER, "GET", "/admin/products?limit=100")).body.total).toBeGreaterThan(2);
  });

  it("removing a member frees their products", async () => {
    expect((await call(OWNER, "DELETE", `/admin/admins/${SARA}`)).status).toBe(200);
    expect((await pg.query(`select 1 from products where owner_id = $1`, [SARA])).rows).toHaveLength(0);
  });
});
