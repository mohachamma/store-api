import type { Query } from "./db.js";

/** A pending order the owner did not confirm (or cancel) within this many hours is cancelled and its pieces go back to stock. */
export const PENDING_ORDER_HOURS = 12;

/** Lazy runs happen at most this often per server instance (the daily cron runs it too). */
const EVERY_MS = 5 * 60_000;
let lastRun = 0;

/** Cancels pending orders older than PENDING_ORDER_HOURS (paid card orders excepted). Returns how many were cancelled. */
export async function expirePendingOrders(db: Query): Promise<number> {
  const r = await db.query<{ n: number }>(`select public.expire_pending_orders_after($1) as n`, [PENDING_ORDER_HOURS]);
  return Number(r[0]?.n ?? 0);
}

/**
 * The cron only runs once a day, so the places that show or take stock (product page, checkout, the dashboard's orders)
 * also release expired orders, at most every few minutes. Never throws: a failure here must not break the request.
 */
export async function releaseExpiredOrders(db: Query, now = Date.now()): Promise<void> {
  if (now - lastRun < EVERY_MS) return;
  lastRun = now;
  try {
    await expirePendingOrders(db);
  } catch {
    lastRun = 0;
  }
}

/** Tests only: forget the last run. */
export function resetExpiryClock(): void {
  lastRun = 0;
}
