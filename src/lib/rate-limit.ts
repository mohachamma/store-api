import { createHash, createHmac } from "node:crypto";
import { getEnv } from "../env.js";
import type { Query } from "./db.js";
import { ApiError } from "./errors.js";

/** One-way label for an email or IP inside a bucket name (keyed with FINGERPRINT_SECRET when set). */
export function idKey(value: string): string {
  const v = value.trim().toLowerCase();
  const secret = getEnv().FINGERPRINT_SECRET;
  return (secret ? createHmac("sha256", secret).update(`rl:${v}`) : createHash("sha256").update(`rl:${v}`)).digest("hex").slice(0, 32);
}

export interface Limit {
  /** e.g. `login:email:${idKey(email)}` */
  bucket: string;
  max: number;
  windowSeconds: number;
}

/**
 * Counts one request in each bucket (fixed window, stored in Postgres so every serverless instance shares it)
 * and refuses with 429 `rate_limited` when any bucket is over its maximum.
 */
export async function hit(q: Query, limits: Limit[]): Promise<void> {
  for (const l of limits) {
    const rows = await q.query<{ hits: number }>(
      `insert into public.rate_limits (bucket, hits, reset_at) values ($1, 1, now() + make_interval(secs => $2))
       on conflict (bucket) do update set
         hits = case when public.rate_limits.reset_at <= now() then 1 else public.rate_limits.hits + 1 end,
         reset_at = case when public.rate_limits.reset_at <= now() then excluded.reset_at else public.rate_limits.reset_at end
       returning hits`,
      [l.bucket, l.windowSeconds],
    );
    if (Number(rows[0]?.hits ?? 0) > l.max) throw new ApiError(429, "rate_limited", "Too many attempts. Please wait a little and try again.");
  }
}

const MIN = 60;
const HOUR = 3600;

/** Limits per action: per email (protects one account) and per visitor IP when the storefront forwards it. */
export const LIMITS = {
  login: (email: string, ip: string | null): Limit[] => [
    { bucket: `login:email:${idKey(email)}`, max: 10, windowSeconds: 15 * MIN },
    ...(ip ? [{ bucket: `login:ip:${idKey(ip)}`, max: 30, windowSeconds: 15 * MIN }] : []),
  ],
  register: (ip: string | null): Limit[] => (ip ? [{ bucket: `register:ip:${idKey(ip)}`, max: 5, windowSeconds: HOUR }] : []),
  forgot: (email: string, ip: string | null): Limit[] => [
    { bucket: `forgot:email:${idKey(email)}`, max: 3, windowSeconds: HOUR },
    ...(ip ? [{ bucket: `forgot:ip:${idKey(ip)}`, max: 10, windowSeconds: HOUR }] : []),
  ],
  reset: (ip: string | null): Limit[] => (ip ? [{ bucket: `reset:ip:${idKey(ip)}`, max: 10, windowSeconds: HOUR }] : []),
  newsletter: (ip: string | null): Limit[] => (ip ? [{ bucket: `newsletter:ip:${idKey(ip)}`, max: 10, windowSeconds: HOUR }] : []),
  stockAlert: (ip: string | null): Limit[] => (ip ? [{ bucket: `stock:ip:${idKey(ip)}`, max: 30, windowSeconds: HOUR }] : []),
  review: (ip: string | null): Limit[] => (ip ? [{ bucket: `review:ip:${idKey(ip)}`, max: 20, windowSeconds: HOUR }] : []),
  /** Generous: many Algerian mobile customers share one address (carrier NAT). Stops scripts that reserve the stock with fake orders. */
  order: (ip: string | null): Limit[] =>
    ip
      ? [
          { bucket: `order:ip:${idKey(ip)}`, max: 15, windowSeconds: HOUR },
          { bucket: `order-day:ip:${idKey(ip)}`, max: 40, windowSeconds: 24 * HOUR },
        ]
      : [],
  /** Finding an order by number + phone: per visitor, and per order number so many addresses cannot guess one order's phone. */
  lookup: (orderNumber: number, ip: string | null): Limit[] => [
    { bucket: `lookup:order:${orderNumber}`, max: 10, windowSeconds: HOUR },
    ...(ip ? [{ bucket: `lookup:ip:${idKey(ip)}`, max: 20, windowSeconds: HOUR }] : []),
  ],
  quote: (ip: string | null): Limit[] => (ip ? [{ bucket: `quote:ip:${idKey(ip)}`, max: 300, windowSeconds: 10 * MIN }] : []),
};
