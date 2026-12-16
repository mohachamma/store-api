import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { resetEnvCache } from "../src/env.js";
import { createTestDb } from "./helpers/db.js";
import type { Db } from "../src/lib/db.js";

let db: Db;
let app: ReturnType<typeof createApp>;
beforeAll(async () => {
  process.env.WEB_ORIGIN = "https://shop.example.com";
  process.env.R2_PUBLIC_URL = "https://img.example.com";
  resetEnvCache();
  ({ db } = await createTestDb());
  app = createApp({ db });
});

const feed = async (locale = "fr") => {
  const res = await app.request(`/feeds/products.xml?locale=${locale}`);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("application/xml");
  return res.text();
};
const items = (x: string) => x.match(/<item>[\s\S]*?<\/item>/g) ?? [];
const field = (item: string, k: string) => item.match(new RegExp(`<g:${k}>([^<]*)</g:${k}>`))?.[1] ?? null;

describe("GET /feeds/products.xml", () => {
  it("lists every published product with a photo, by product id (the pixels' content id)", async () => {
    const x = await feed();
    expect(x.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    const [{ n }] = await db.query<{ n: number }>(
      `select count(*)::int n from public.products p where p.is_published and exists (select 1 from public.product_images i where i.product_id = p.id) and exists (select 1 from public.product_variants v where v.product_id = p.id)`,
    );
    expect(items(x)).toHaveLength(n);
    const ids = (await db.query<{ id: string }>(`select id from public.products where is_published`)).map((r) => r.id);
    for (const it of items(x)) expect(ids).toContain(field(it, "id"));
  });

  it("has the required fields: link, image, price in DZD, availability, brand, condition", async () => {
    for (const it of items(await feed())) {
      expect(field(it, "link")).toMatch(/^https:\/\/shop\.example\.com\/fr\/products\/[a-z0-9-]+$/);
      expect(field(it, "image_link")).toMatch(/^https:\/\//);
      expect(field(it, "price")).toMatch(/^\d+ DZD$/);
      expect(["in stock", "out of stock"]).toContain(field(it, "availability"));
      expect(field(it, "brand")).toBeTruthy();
      expect(field(it, "condition")).toBe("new");
      expect(field(it, "title")).toBeTruthy();
      expect(field(it, "description")).toBeTruthy();
    }
  });

  it("a discounted product shows the old price and the sale price; sold out is out of stock; hidden is left out", async () => {
    const [p] = await db.query<{ id: string }>(`select p.id from public.products p where p.is_published and exists (select 1 from public.product_images i where i.product_id = p.id) order by p.slug limit 1`);
    await db.query(`update public.product_variants set price = 5000, compare_at_price = 8000, stock = 0 where product_id = $1`, [p!.id]);
    let it = items(await feed()).find((i) => field(i, "id") === p!.id)!;
    expect(field(it, "price")).toBe("8000 DZD");
    expect(field(it, "sale_price")).toBe("5000 DZD");
    expect(field(it, "availability")).toBe("out of stock");
    await db.query(`update public.products set is_published = false where id = $1`, [p!.id]);
    it = items(await feed()).find((i) => field(i, "id") === p!.id)!;
    expect(it).toBeUndefined();
    await db.query(`update public.products set is_published = true where id = $1`, [p!.id]);
  });

  it("escapes text and follows the language", async () => {
    const [p] = await db.query<{ id: string }>(`select id from public.products where is_published order by slug limit 1`);
    await db.query(`update public.products set name = '{"ar":"قميص <b> & \\"x\\"","fr":"Chemise <b> & co","en":"Shirt"}' where id = $1`, [p!.id]);
    const fr = items(await feed("fr")).find((i) => field(i, "id") === p!.id)!;
    expect(fr).toContain("<g:title>Chemise &lt;b&gt; &amp; co</g:title>");
    const ar = items(await feed("ar")).find((i) => field(i, "id") === p!.id)!;
    expect(ar).toContain("/ar/products/");
    expect(ar).toContain("قميص &lt;b&gt; &amp; &quot;x&quot;");
  });
});
