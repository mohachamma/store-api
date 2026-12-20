import { waitUntil } from "@vercel/functions";
import type { MiddlewareHandler } from "hono";
import { getEnv } from "../env.js";
import type { AppEnv } from "./types.js";

/** Dashboard areas that never change what the storefront shows (orders, customers, money, team...): saving there must not empty the storefront's cache. */
const NOT_STOREFRONT = /^\/admin\/(orders|customers|buyers|events|expenses|profit|profit-settings|ads|admins|stats|newsletter\/subscribers|whatsapp-messages|delivery|uploads|tracking\/test|stock-alerts|order-settings)(\/|$)/;

/** Order actions that give stock back (cancel, returned, delete): the storefront shows stock, so these refresh it too. */
const STOCK_ORDER_ACTION = /^\/admin\/orders\/[^/]+(\/status)?$/;

/** Tells the storefront to drop its cached copy. Best effort: a failure never breaks the save (the cache expires by itself within the hour anyway). */
export async function pingStorefront(): Promise<void> {
  const env = getEnv();
  const origin = env.WEB_ORIGIN[0];
  if (!origin || !env.STOREFRONT_SECRET) return;
  try {
    await fetch(`${origin.replace(/\/$/, "")}/api/revalidate`, {
      method: "POST",
      headers: { "x-storefront-secret": env.STOREFRONT_SECRET },
      signal: AbortSignal.timeout(2500),
    });
  } catch {
    /* the storefront will catch up on its own */
  }
}

/**
 * Same, without making the caller wait (a new order, expired orders giving their stock back): on Vercel the ping finishes
 * after the answer is sent. The storefront keeps its pages for an hour, so stock changes must refresh it.
 */
export function pingStorefrontLater(): Promise<void> {
  const p = pingStorefront();
  if (process.env.VERCEL) waitUntil(p);
  return p;
}

/** After a successful change in the dashboard, the storefront shows it immediately. */
export const refreshStorefront: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next();
  if (c.req.method === "GET" || c.req.method === "OPTIONS" || c.res.status >= 400 ) return;
  if (NOT_STOREFRONT.test(c.req.path) && !(STOCK_ORDER_ACTION.test(c.req.path) && c.req.method !== "PUT")) return;
  await pingStorefront();
};
