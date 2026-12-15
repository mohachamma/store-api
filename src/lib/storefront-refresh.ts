import type { MiddlewareHandler } from "hono";
import { getEnv } from "../env.js";
import type { AppEnv } from "./types.js";

/** Dashboard areas that never change what the storefront shows (orders, customers, money, team...): saving there must not empty the storefront's cache. */
const NOT_STOREFRONT = /^\/admin\/(orders|customers|buyers|events|expenses|profit|profit-settings|ads|admins|stats|newsletter\/subscribers|whatsapp-messages|delivery|uploads|tracking\/test|stock-alerts|order-settings)(\/|$)/;

/** Tells the storefront to drop its cached copy. Best effort: a failure never breaks the save (the cache expires by itself within a minute anyway). */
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

/** After a successful change in the dashboard, the storefront shows it immediately. */
export const refreshStorefront: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next();
  if (c.req.method === "GET" || c.req.method === "OPTIONS" || c.res.status >= 400 || NOT_STOREFRONT.test(c.req.path)) return;
  await pingStorefront();
};
