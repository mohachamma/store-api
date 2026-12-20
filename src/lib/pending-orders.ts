import type { Query } from "./db.js";
import { pingStorefrontLater } from "./storefront-refresh.js";

/** Default: a pending order the owner did not confirm (or cancel) within this many hours is cancelled and its pieces go back to stock. */
export const PENDING_ORDER_HOURS = 12;
/** The owner can choose between 1 hour and 30 days (never "off": the customer's personal data must not stay forever). */
export const MIN_PENDING_HOURS = 1;
export const MAX_PENDING_HOURS = 720;

/** Lazy runs happen at most this often per server instance (the daily cron runs it too). */
const EVERY_MS = 5 * 60_000;
let lastRun = 0;

/** The delay chosen in the dashboard (site_settings.pending_orders.hours), else the default. */
export async function pendingHours(db: Query): Promise<number> {
  const r = await db.query<{ value: { hours?: unknown } }>(`select value from public.site_settings where key = 'pending_orders'`);
  const h = Number(r[0]?.value?.hours);
  return Number.isInteger(h) && h >= MIN_PENDING_HOURS && h <= MAX_PENDING_HOURS ? h : PENDING_ORDER_HOURS;
}

/** Cancels pending orders older than the chosen delay (paid card orders excepted). Returns how many were cancelled. */
export async function expirePendingOrders(db: Query): Promise<number> {
  const r = await db.query<{ n: number }>(`select public.expire_pending_orders_after($1) as n`, [await pendingHours(db)]);
  const n = Number(r[0]?.n ?? 0);
  // Their pieces are back on sale: the storefront shows it at once.
  if (n > 0) void pingStorefrontLater();
  return n;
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

/** Forget the last run (after the owner changes the delay, and in tests). */
export function resetExpiryClock(): void {
  lastRun = 0;
}
