import type { Query } from "../db.js";
import type { DeliveryProvider } from "./types.js";

/** Where the company's prices go: what the customer pays (`fees`), what the store pays the company (`costs`), or both. */
export type RatesTarget = "fees" | "costs" | "both";
export const RATES_TARGETS = ["fees", "costs", "both"] as const;

/**
 * Copies the delivery company's price list into the wilayas table. A price the company does not give
 * (no pickup point in that wilaya, wilaya missing from its list) leaves our value as it is.
 */
export async function importRates(q: Query, provider: DeliveryProvider, target: RatesTarget): Promise<{ updated: number; missing: number[] }> {
  if (!provider.getRates) throw new Error("This company has no price list");
  const rates = await provider.getRates();
  const fees = target !== "costs";
  const costs = target !== "fees";
  let updated = 0;
  for (const r of rates) {
    if (r.home === null && r.desk === null) continue;
    const sets: string[] = [];
    if (fees) sets.push("home_fee = coalesce($2, home_fee)", "desk_fee = coalesce($3, desk_fee)");
    if (costs) sets.push("home_cost = coalesce($2, home_cost)", "desk_cost = coalesce($3, desk_cost)");
    const done = await q.query(`update public.wilayas set ${sets.join(", ")} where code = $1 returning code`, [r.wilayaCode, r.home, r.desk]);
    updated += done.length;
  }
  const known = new Set(rates.filter((r) => r.home !== null || r.desk !== null).map((r) => r.wilayaCode));
  const all = await q.query<{ code: number }>(`select code from public.wilayas where active order by code`);
  return { updated, missing: all.map((w) => Number(w.code)).filter((c) => !known.has(c)) };
}
