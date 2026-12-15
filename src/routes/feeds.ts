import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { getEnv } from "../env.js";
import { getBrand } from "../lib/catalog.js";
import { LocaleQuery, pick, type Locale } from "../lib/i18n.js";
import { imageUrl } from "../lib/media.js";
import type { AppEnv } from "../lib/types.js";

/**
 * Product catalog feed for Meta (Facebook / Instagram shops and dynamic ads), Google Merchant Center and TikTok:
 * RSS 2.0 with the Google `g:` fields, which all three read. One item per published product; its id is the
 * product id, the same id the storefront pixels send as `content_ids`, so ad platforms can match views and
 * purchases to the catalog. Public data only (what the storefront shows).
 */
export const feedRoutes = new OpenAPIHono<AppEnv>();

const MAX_ITEMS = 5000;
/** Characters XML 1.0 does not allow (control characters, U+FFFE/FFFF) are dropped. */
const allowedInXml = (ch: string) => {
  const n = ch.codePointAt(0)!;
  return n === 0x9 || n === 0xa || n === 0xd || (n >= 0x20 && n !== 0xfffe && n !== 0xffff);
};
const xml = (s: string) =>
  [...s]
    .filter(allowedInXml)
    .join("")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
/** Plain text for the description: the storefront's tiny Markdown (`## `, `- `, `**`) removed. */
const plain = (s: string) => s.replace(/^#+\s*/gm, "").replace(/^-\s+/gm, "• ").replace(/\*\*/g, "").replace(/\s+\n/g, "\n").trim();

type Row = {
  id: string;
  slug: string;
  name: unknown;
  description: unknown;
  category: unknown;
  brand: string | null;
  audience: string;
  images: string[];
  price: number;
  compare_at_price: number | null;
  stock: number;
  colors: string[];
};

const GENDER: Record<string, string> = { women: "female", girls: "female", men: "male", boys: "male" };
const KIDS = new Set(["boys", "girls", "kids"]);

feedRoutes.openapi(
  createRoute({
    method: "get",
    path: "/feeds/products.xml",
    tags: ["Feeds"],
    summary: "Product catalog feed (RSS 2.0 + Google fields) for Meta, Google Merchant Center and TikTok catalogs",
    request: { query: z.object({ locale: LocaleQuery }) },
    responses: { 200: { description: "RSS XML", content: { "application/xml": { schema: z.string() } } } },
  }),
  async (c) => {
    const locale: Locale = c.req.valid("query").locale;
    const db = c.get("db");
    const web = (getEnv().WEB_ORIGIN[0] ?? "").replace(/\/$/, "");
    const abs = (u: string | null) => (!u ? null : /^https?:\/\//.test(u) ? u : u.startsWith("/") && web ? `${web}${u}` : null);
    const [store, rows] = await Promise.all([
      getBrand(db),
      db.query<Row>(
        `select p.id, p.slug, p.name, p.description, c.name as category, b.name as brand, p.audience,
                (select coalesce(array_agg(i.path order by i.sort_order, i.id), '{}') from public.product_images i where i.product_id = p.id) as images,
                pv.price, pv.compare_at_price,
                (select coalesce(sum(greatest(v.stock, 0)), 0)::int from public.product_variants v where v.product_id = p.id) as stock,
                (select coalesce(array_agg(distinct v.color) filter (where v.color <> ''), '{}') from public.product_variants v where v.product_id = p.id) as colors
           from public.products p
           join public.categories c on c.id = p.category_id
           left join public.brands b on b.id = p.brand_id and b.is_active
           -- The price shown: the cheapest size in stock, else the cheapest size.
           join lateral (select v.price, v.compare_at_price from public.product_variants v where v.product_id = p.id
                          order by (v.stock > 0) desc, v.price, v.id limit 1) pv on true
          where p.is_published and exists (select 1 from public.product_images i where i.product_id = p.id)
          order by p.created_at desc, p.id
          limit ${MAX_ITEMS}`,
      ),
    ]);

    const items = rows.map((r) => {
      const title = pick(r.name, locale).slice(0, 150);
      const description = plain(pick(r.description, locale)).slice(0, 4900) || title;
      const images = r.images.map((p) => abs(imageUrl(p))).filter((u): u is string => Boolean(u));
      const onSale = r.compare_at_price !== null && r.compare_at_price > r.price;
      const tags: [string, string | number | null | undefined][] = [
        ["g:id", r.id],
        ["g:title", title],
        ["g:description", description],
        ["g:link", `${web}/${locale}/products/${r.slug}`],
        ["g:image_link", images[0]],
        ...images.slice(1, 11).map((u) => ["g:additional_image_link", u] as [string, string]),
        ["g:availability", r.stock > 0 ? "in stock" : "out of stock"],
        ["g:quantity_to_sell_on_facebook", Math.max(0, r.stock)],
        ["g:price", `${onSale ? r.compare_at_price : r.price} DZD`],
        ["g:sale_price", onSale ? `${r.price} DZD` : null],
        ["g:condition", "new"],
        ["g:brand", r.brand || store.name],
        ["g:google_product_category", "166"], // Apparel & Accessories
        ["g:product_type", pick(r.category, locale)],
        ["g:gender", GENDER[r.audience] ?? "unisex"],
        ["g:age_group", KIDS.has(r.audience) ? "kids" : "adult"],
        ["g:color", r.colors.slice(0, 3).join("/") || null],
      ];
      return `<item>${tags
        .filter(([, v]) => v !== null && v !== undefined && v !== "")
        .map(([k, v]) => `<${k}>${xml(String(v))}</${k}>`)
        .join("")}</item>`;
    });

    const body = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0"><channel><title>${xml(store.name)}</title><link>${xml(`${web}/${locale}`)}</link><description>${xml(store.name)}</description>
${items.join("\n")}
</channel></rss>
`;
    return c.body(body, 200, { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "public, s-maxage=900, max-age=300" });
  },
);
