import { ApiError } from "./errors.js";
import type { Query } from "./db.js";

/**
 * Team members limited to their own products ("ownProductsOnly") see only the products assigned to them
 * (`products.owner_id`), and in orders only their own lines. These helpers keep that rule in one place.
 * `scope` is the member's id, or undefined for everyone else (no limit).
 */

/** SQL: this order holds at least one piece of a product owned by `param`. */
export const orderHasOwnItem = (orderAlias: string, param: string) =>
  `exists (select 1 from public.order_items oi join public.product_variants ov on ov.id = oi.variant_id join public.products op on op.id = ov.product_id where oi.order_id = ${orderAlias}.id and op.owner_id = ${param})`;

/** SQL: this order item belongs to a product owned by `param`. */
export const itemIsOwn = (itemAlias: string, param: string) =>
  `exists (select 1 from public.product_variants ov join public.products op on op.id = ov.product_id where ov.id = ${itemAlias}.variant_id and op.owner_id = ${param})`;

/** 404 (as if it did not exist) when a limited member opens a product that is not theirs. */
export async function assertOwnProduct(q: Query, productId: string, scope: string | undefined) {
  if (!scope) return;
  if (!(await q.query(`select 1 from public.products where id = $1 and owner_id = $2`, [productId, scope])).length) throw new ApiError(404, "not_found", "Product not found");
}

/** 404 when any of the variants belongs to a product that is not the member's. */
export async function assertOwnVariants(q: Query, variantIds: string[], scope: string | undefined) {
  if (!scope || variantIds.length === 0) return;
  const ids = [...new Set(variantIds)];
  const r = await q.query<{ n: number }>(
    `select count(*)::int as n from public.product_variants v join public.products p on p.id = v.product_id where v.id = any($1::uuid[]) and p.owner_id = $2`,
    [ids, scope],
  );
  if (Number(r[0]?.n ?? 0) !== ids.length) throw new ApiError(404, "not_found", "Variant not found");
}

/** 404 when a limited member opens an order that holds none of their products. */
export async function assertOwnOrder(q: Query, orderId: string, scope: string | undefined) {
  if (!scope) return;
  if (!(await q.query(`select 1 from public.orders o where o.id = $1 and ${orderHasOwnItem("o", "$2")}`, [orderId, scope])).length) throw new ApiError(404, "not_found", "Order not found");
}
