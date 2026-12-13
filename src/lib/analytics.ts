import { createHmac } from "node:crypto";
import { getEnv } from "../env.js";
import { cleanTag } from "./attribution.js";
import type { Query } from "./db.js";

/** Funnel steps a visitor can reach in a day (bits stored in analytics_visitors.steps). */
export const STEP_BITS = { visit: 1, product: 2, cart: 4, checkout: 8 } as const;
export type EventType = "view" | "product" | "cart" | "checkout" | "search";

/** Browsers that never run our page script anyway, plus tools and link-preview robots that sometimes do. */
const BOT = /bot|crawl|spider|slurp|headless|lighthouse|pagespeed|preview|facebookexternalhit|facebookcatalog|whatsapp|telegram|python|curl|wget|axios|node-fetch|undici|go-http|java\/|okhttp|scrapy|phantom|selenium|playwright|puppeteer/i;
export const isBot = (ua: string | null | undefined) => !ua || ua.length < 20 || BOT.test(ua);

export function deviceOf(ua: string): "mobile" | "tablet" | "desktop" {
  if (/ipad|tablet|kindle|silk|playbook|(android(?!.*mobile))/i.test(ua)) return "tablet";
  if (/mobi|iphone|ipod|android|blackberry|opera mini|iemobile/i.test(ua)) return "mobile";
  return "desktop";
}

/**
 * A visitor's code for one day: keyed one-way hash of the day, IP and browser. The same person on the same day
 * gets the same code; nobody can turn it back into an address, and tomorrow's code is unrelated to today's.
 */
export function visitorCode(day: string, ip: string, ua: string): string | null {
  const env = getEnv();
  const secret = env.FINGERPRINT_SECRET ?? env.STOREFRONT_SECRET;
  if (!secret) return null;
  return createHmac("sha256", secret).update(`visit:${day}:${ip.trim().toLowerCase()}:${ua}`).digest("hex").slice(0, 32);
}

/** "/ar/products/veste?x=1" → "/products/veste". Locale prefix, query string and fragment are dropped. */
export function cleanPath(path: string | null | undefined): string | null {
  let p = (path ?? "").split(/[?#]/)[0]!.trim();
  if (!p.startsWith("/")) return null;
  p = p.replace(/^\/(ar|fr|en)(?=\/|$)/, "").replace(/\/{2,}/g, "/").replace(/(.)\/$/, "$1") || "/";
  try {
    p = decodeURIComponent(p);
  } catch {
    /* keep as sent */
  }
  // Order pages carry the order number (and their token): one line for all of them.
  if (p === "/order" || p.startsWith("/order/")) return "/order";
  if (p.length > 120 || /[\s<>"']/.test(p)) return null;
  return p;
}

/** Search words as typed, minus anything that looks personal (a phone number or an email). */
export function cleanSearch(q: string | null | undefined): string | null {
  const s = (q ?? "").normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim().slice(0, 60);
  if (s.length < 2 || /@/.test(s) || /\d[\d\s.-]{5,}\d/.test(s)) return null;
  return s;
}

const NAMED: [RegExp, string][] = [
  [/^(fb|facebook|meta)$|facebook\.com$|fb\.com$|fb\.me$/, "facebook"],
  [/^(ig|instagram|insta)$|instagram\.com$/, "instagram"],
  [/^(tt|tiktok)$|tiktok\.com$/, "tiktok"],
  [/^google$|(^|\.)google\.[a-z.]+$/, "google"],
  [/^(bing)$|bing\.com$/, "bing"],
  [/^(yt|youtube)$|youtube\.com$|youtu\.be$/, "youtube"],
  [/^(wa|whatsapp)$|whatsapp\.com$|wa\.me$/, "whatsapp"],
  [/^(x|twitter)$|(^|\.)x\.com$|twitter\.com$|^t\.co$/, "x"],
  [/^snapchat$|snapchat\.com$/, "snapchat"],
  [/^(telegram)$|t\.me$|telegram\.org$/, "telegram"],
];

/**
 * Where a visit came from: the ad tag of the link (utm_source, or the platform of a click id) first, else the
 * site of the previous page. Our own sites and no information at all = "direct".
 */
export function sourceOf(tag: string | null | undefined, referrer: string | null | undefined, ownHosts: string[]): string {
  const t = cleanTag(tag, 40);
  if (t) return NAMED.find(([re]) => re.test(t))?.[1] ?? t;
  let host = "";
  try {
    host = referrer ? new URL(referrer).hostname.toLowerCase().replace(/^(www|m|l|lm|web|mobile)\./, "") : "";
  } catch {
    host = "";
  }
  if (!host || ownHosts.some((h) => host === h || host.endsWith(`.${h}`))) return "direct";
  return NAMED.find(([re]) => re.test(host))?.[1] ?? host.slice(0, 60);
}

export interface VisitEvent {
  type: EventType;
  path: string | null;
  productId: string | null;
  query: string | null;
  source: string;
  device: string;
  locale: string;
}

/** Most events one visitor may add in a day; past that (a script in a loop) nothing more is counted. */
const MAX_EVENTS_PER_DAY = 1500;

/** Counts one event. Returns false when it was ignored (too many events from this visitor today). */
export async function recordEvent(db: Query, day: string, visitor: string, e: VisitEvent): Promise<boolean> {
  const bit = e.type === "view" || e.type === "search" ? STEP_BITS.visit : STEP_BITS[e.type] | STEP_BITS.visit;
  const v = (
    await db.query<{ steps: number; old_steps: number | null; events: number }>(
      `with old as (select steps from public.analytics_visitors where day = $1::date and visitor = $2)
       insert into public.analytics_visitors as a (day, visitor, steps, events) values ($1::date, $2, $3, 1)
       on conflict (day, visitor) do update set steps = a.steps | excluded.steps, events = a.events + 1
       returning steps, (select steps from old) as old_steps, events`,
      [day, visitor, bit],
    )
  )[0]!;
  if (v.events > MAX_EVENTS_PER_DAY) return false;
  const isNew = v.old_steps === null;
  const gained = v.steps & ~(v.old_steps ?? 0);
  const inc: [string, string][] = [];
  if (isNew) inc.push(["visitors", ""], ["source", e.source], ["device", e.device], ["locale", e.locale]);
  if (e.type === "view") {
    inc.push(["views", ""]);
    if (e.path) inc.push(["page", e.path]);
  }
  if (e.type === "product" && e.productId) inc.push(["product", e.productId]);
  if (e.type === "search" && e.query) inc.push(["search", e.query]);
  for (const step of ["product", "cart", "checkout"] as const) if (gained & STEP_BITS[step]) inc.push(["step", step]);
  if (!inc.length) return true;
  await db.query(
    `insert into public.analytics_counts (day, metric, key, n)
     select $1::date, m, k, 1 from unnest($2::text[], $3::text[]) as t(m, k)
     on conflict (day, metric, key) do update set n = public.analytics_counts.n + 1`,
    [day, inc.map((x) => x[0]), inc.map((x) => x[1])],
  );
  return true;
}
