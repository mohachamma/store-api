import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { sameSecret } from "../lib/fingerprint.js";
import { getEnv } from "../env.js";
import { ApiError, ErrorSchema } from "../lib/errors.js";
import { sendPurchase } from "../lib/ad-events.js";
import { syncTracking } from "../lib/tracking.js";
import { getActiveProviderId } from "../lib/delivery/index.js";
import { importRates } from "../lib/delivery/rates.js";
import { cronCheckIn } from "../lib/sentry.js";
import { onWorkers } from "../lib/request-scope.js";
import { expirePendingOrders } from "../lib/pending-orders.js";
import type { AppEnv } from "../lib/types.js";

const Result = z.object({ expiredOrders: z.number().int(), deletedEvents: z.number().int(), trackingUpdated: z.number().int(), ipFingerprintsErased: z.number().int(), adEventsRetried: z.number().int(), adMatchErased: z.number().int(), stockAlertsExpired: z.number().int(), rateLimitsCleared: z.number().int(), visitorCodesCleared: z.number().int(), ratesImported: z.number().int().nullable() }).openapi("CleanupResult");

export const cronRoutes = new OpenAPIHono<AppEnv>();

cronRoutes.openapi(
  createRoute({
    method: "get",
    path: "/cron/cleanup",
    tags: ["Cron"],
    summary: "Daily cleanup (Vercel Cron): cancel orders left pending more than 12 hours, delete old notifications, refresh parcel statuses",
    responses: { 200: { description: "Done", content: { "application/json": { schema: Result } } }, 401: { description: "Wrong secret", content: { "application/json": { schema: ErrorSchema } } } },
  }),
  async (c) => {
    const secret = getEnv().CRON_SECRET;
    if (!secret || !sameSecret(c.req.header("authorization"), `Bearer ${secret}`)) throw new ApiError(401, "unauthorized", "Not allowed");
    // Sentry cron monitor "daily-cleanup": a missed or failed run opens an alert.
    const result = await cronCheckIn("daily-cleanup", () => cleanup(c));
    return c.json(result, 200);
  },
);

async function cleanup(c: Context<AppEnv>): Promise<z.infer<typeof Result>> {
  const db = c.get("db");
  const expired = await expirePendingOrders(db);
  const events = await db.query<{ id: string }>(`delete from public.admin_events where created_at < now() - interval '60 days' returning id`);
  // Connection fingerprints are only a short-term hint (several numbers from one connection in a day): erase them after 90 days.
  const ips = await db.query<{ id: string }>(`update public.orders set ip_key = null where ip_key is not null and created_at < now() - interval '90 days' returning id`);
  // Refresh the status of parcels still on the road (one company call each). A Cloudflare Worker may make only 50 outside
  // calls per run on the free plan, so it takes fewer per run (the customer's order page and the dashboard refresh the rest).
  const batch = onWorkers() ? { parcels: 30, ads: 8 } : { parcels: 100, ads: 50 };
  const open = await db.query<{ id: string; status: string; delivery_company: string; tracking_number: string }>(
    `select id, status, delivery_company, tracking_number from public.orders where status in ('confirmed', 'shipped') and tracking_number is not null and delivery_company is not null and delivery_company <> 'manual' order by updated_at limit $1`,
    [batch.parcels],
  );
  let updated = 0;
  for (const o of open) {
    try {
      // Saves the company's status and moves the order (shipped / delivered / returned) when the company says so.
      if (await syncTracking(db, c.get("delivery"), o)) updated++;
    } catch {
      // One failing parcel must not stop the others.
    }
  }
  // Ad platforms: send again the purchases that failed (the platforms accept events up to 7 days old), then erase the
  // match data of orders older than 30 days (sent or not).
  const retry = await db.query<{ id: string }>(
    `select id from public.orders where ad_match is not null and ad_events is not null and status <> 'cancelled'
        and (ad_events->'meta'->>'status' = 'failed' or ad_events->'tiktok'->>'status' = 'failed')
        and coalesce((ad_events->'meta'->>'tries')::int, 0) < 5 and coalesce((ad_events->'tiktok'->>'tries')::int, 0) < 5
        and created_at > now() - interval '7 days' order by created_at limit $1`,
    [batch.ads],
  );
  for (const o of retry) await sendPurchase(db, o.id, "retry");
  const erased = await db.query<{ id: string }>(`update public.orders set ad_match = null where ad_match is not null and created_at < now() - interval '30 days' returning id`);
  // Back-in-stock requests nobody answered within 90 days: the phone number goes away with them.
  const alerts = await db.query<{ id: string }>(`delete from public.stock_alerts where notified_at is null and created_at < now() - interval '90 days' returning id`);
  // Abuse counters whose window ended (they hold only one-way hashes).
  const limits = await db.query<{ bucket: string }>(`delete from public.rate_limits where reset_at < now() - interval '1 day' returning bucket`);
  // Daily visitor codes (one-way, change every day) are only needed on their own day.
  const visitors = await db.query<{ n: number }>(`with d as (delete from public.analytics_visitors where day < (now() at time zone 'Africa/Algiers')::date - 1 returning 1) select count(*)::int as n from d`);
  // Delivery prices: copied from the company every night when the owner asked for it (a failure keeps yesterday's prices).
  let ratesImported: number | null = null;
  const delivery = (await db.query<{ value: { auto_rates?: string } }>(`select value from public.site_settings where key = 'delivery'`))[0]?.value;
  const target = delivery?.auto_rates;
  if (target === "fees" || target === "costs" || target === "both") {
    const p = c.get("delivery")[await getActiveProviderId(db)];
    if (p?.getRates && p.configured()) ratesImported = await db.tx((q) => importRates(q, p, target)).then((r) => r.updated, () => null);
  }
  return { ratesImported, expiredOrders: expired, deletedEvents: events.length, trackingUpdated: updated, ipFingerprintsErased: ips.length, adEventsRetried: retry.length, adMatchErased: erased.length, stockAlertsExpired: alerts.length, rateLimitsCleared: limits.length, visitorCodesCleared: Number(visitors[0]?.n ?? 0) };
}
