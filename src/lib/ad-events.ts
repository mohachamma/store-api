import { createHash } from "node:crypto";
import { scrubText } from "./sentry.js";
import { sameSecret } from "./fingerprint.js";
import { z } from "@hono/zod-openapi";
import { getEnv } from "../env.js";
import { getSetting } from "./catalog.js";
import type { Db } from "./db.js";
import { OptionalI18nSchema, full } from "./i18n.js";

/**
 * Ad platforms' pixels (Meta, TikTok) and their server APIs (Meta Conversions API, TikTok Events API).
 *
 * The browser pixels report visits, product views, add-to-cart and checkout. The PURCHASE is sent by this server at
 * the moment the owner chose: when the order is placed, when he confirms it (default: the customer answered the phone)
 * or when it is delivered. So the ad platforms learn from buyers who really take their parcel, not from fake orders.
 *
 * Privacy: nothing is kept or sent unless the visitor accepted ad cookies on the storefront. We keep only the SHA-256
 * of the phone (the platforms require this form), their own cookies / click ids, the IP and the browser name, and erase
 * them once the purchase is sent (30 days at the latest). Access tokens live in env only (META_CAPI_TOKEN, TIKTOK_EVENTS_TOKEN).
 */

export const PURCHASE_MOMENTS = ["placed", "confirmed", "delivered"] as const;
export type PurchaseMoment = (typeof PURCHASE_MOMENTS)[number];
export const PLATFORMS = ["meta", "tiktok"] as const;
export type Platform = (typeof PLATFORMS)[number];

const META_API = "https://graph.facebook.com/v27.0";
const TIKTOK_API = "https://business-api.tiktok.com/open_api/v1.3/event/track/";
/** TikTok's standard purchase event (optimisation event "SHOPPING"); the storefront pixel uses the same name. */
export const TIKTOK_PURCHASE = "CompletePayment";
const TIMEOUT_MS = 4000;

const PixelSettings = z.object({
  enabled: z.boolean(),
  /** Meta: the dataset / pixel ID (digits). TikTok: the pixel code (letters and digits). */
  pixelId: z.string(),
  /** Code from the platform's "Test events" screen: events then show there and do not count. Empty = live. */
  testEventCode: z.string(),
});
export const TrackingSettingsSchema = z.object({
  meta: PixelSettings,
  tiktok: PixelSettings,
  purchaseOn: z.enum(PURCHASE_MOMENTS),
  consent: z.object({
    /** Show the "ad cookies" bar and load nothing before the visitor accepts (recommended; law 18-07). */
    required: z.boolean(),
    /** Text of the bar (empty = the storefront's default text). */
    text: OptionalI18nSchema,
  }),
});
export type TrackingSettings = z.infer<typeof TrackingSettingsSchema>;

export const META_PIXEL_ID = /^\d{5,20}$/;
export const TIKTOK_PIXEL_ID = /^[A-Z0-9]{10,30}$/;

export async function getTracking(db: Db): Promise<TrackingSettings> {
  const v = ((await getSetting(db, "tracking")) ?? {}) as Partial<{ meta: Partial<TrackingSettings["meta"]>; tiktok: Partial<TrackingSettings["tiktok"]>; purchaseOn: string; consent: { required?: boolean; text?: unknown } }>;
  const px = (p?: Partial<TrackingSettings["meta"]>) => ({ enabled: p?.enabled === true, pixelId: p?.pixelId ?? "", testEventCode: p?.testEventCode ?? "" });
  return {
    meta: px(v.meta),
    tiktok: px(v.tiktok),
    purchaseOn: (PURCHASE_MOMENTS as readonly string[]).includes(v.purchaseOn ?? "") ? (v.purchaseOn as PurchaseMoment) : "confirmed",
    consent: { required: v.consent?.required !== false, text: full(v.consent?.text ?? null) },
  };
}

/** The access token of each platform's server API (env only, never in the database). */
export function serverToken(p: Platform): string | null {
  const env = getEnv();
  return (p === "meta" ? env.META_CAPI_TOKEN : env.TIKTOK_EVENTS_TOKEN) ?? null;
}

const sha256 = (v: string) => createHash("sha256").update(v.trim().toLowerCase()).digest("hex");

/** What we keep with an order to match it on the ad platforms (hashed phone, the platforms' own ids). */
export type AdMatch = {
  phMeta: string; // sha256 of 213XXXXXXXXX (Meta: digits with country code)
  phTiktok: string; // sha256 of +213XXXXXXXXX (TikTok: E.164)
  externalId: string | null;
  fbp: string | null; fbc: string | null; ttp: string | null; ttclid: string | null;
  ip: string | null; ua: string | null; url: string | null;
};

export const AdMatchInput = z
  .object({
    /** The visitor accepted ad cookies on the storefront. Without it nothing is kept or sent. */
    consent: z.boolean(),
    /** Meta's own browser cookies `_fbp` / `_fbc`. */
    fbp: z.string().max(200).nullish(),
    fbc: z.string().max(500).nullish(),
    /** TikTok's own cookie `_ttp` and the `ttclid` of the ad link. */
    ttp: z.string().max(200).nullish(),
    ttclid: z.string().max(500).nullish(),
    /** The checkout page address (no query string needed). */
    pageUrl: z.string().max(500).nullish(),
  })
  .openapi("AdMatchInput");

const clean = (v: string | null | undefined, re: RegExp) => (v && re.test(v) ? v : null);

/** Builds the match data for a new order. `phone` is already normalized (0550123456). */
export function buildAdMatch(
  input: z.infer<typeof AdMatchInput> | undefined,
  phone: string,
  phoneKey: string | null,
  client: { ip: string | null; ua: string | null },
): AdMatch | null {
  if (!input?.consent) return null;
  const intl = "213" + phone.replace(/^0/, "");
  return {
    phMeta: sha256(intl),
    phTiktok: sha256("+" + intl),
    externalId: phoneKey ? sha256(phoneKey) : null,
    fbp: clean(input.fbp, /^fb\.\d\.\d+\.[\w-]+$/),
    fbc: clean(input.fbc, /^fb\.\d\.\d+\.[\w-]+$/),
    ttp: clean(input.ttp, /^[\w.-]{8,200}$/),
    ttclid: clean(input.ttclid, /^[\w.-]{8,500}$/),
    ip: client.ip,
    ua: client.ua ? client.ua.slice(0, 400) : null,
    url: clean(input.pageUrl?.split(/[?#]/)[0], /^https:\/\/[^\s]{3,400}$/),
  };
}

/** The visitor's browser name, as forwarded by the storefront (trusted only with the shared secret, like the IP). */
export function trustedClientUa(headers: { get(name: string): string | undefined | null }): string | null {
  const secret = getEnv().STOREFRONT_SECRET;
  if (!sameSecret(headers.get("x-storefront-secret"), secret)) return null;
  const ua = (headers.get("x-client-ua") ?? "").trim();
  return ua && ua.length <= 400 && !/[\r\n]/.test(ua) ? ua : null;
}

export type PurchaseData = {
  orderNumber: number;
  value: number;
  contents: { id: string; quantity: number; price: number }[];
  eventTime: number;
  match: AdMatch;
};

export type SendResult = { ok: true } | { ok: false; error: string };

export async function sendMeta(px: TrackingSettings["meta"], token: string, d: PurchaseData): Promise<SendResult> {
  const user: Record<string, unknown> = { ph: [d.match.phMeta], country: [sha256("dz")] };
  if (d.match.externalId) user.external_id = [d.match.externalId];
  if (d.match.fbp) user.fbp = d.match.fbp;
  if (d.match.fbc) user.fbc = d.match.fbc;
  if (d.match.ip) user.client_ip_address = d.match.ip;
  if (d.match.ua) user.client_user_agent = d.match.ua;
  const event = {
    event_name: "Purchase",
    event_time: d.eventTime,
    event_id: `purchase-${d.orderNumber}`,
    action_source: "website",
    ...(d.match.url ? { event_source_url: d.match.url } : {}),
    user_data: user,
    custom_data: {
      currency: "DZD",
      value: d.value,
      order_id: String(d.orderNumber),
      content_type: "product",
      content_ids: d.contents.map((c) => c.id),
      contents: d.contents.map((c) => ({ id: c.id, quantity: c.quantity, item_price: c.price })),
      num_items: d.contents.reduce((n, c) => n + c.quantity, 0),
    },
  };
  return post(`${META_API}/${encodeURIComponent(px.pixelId)}/events`, { "content-type": "application/json" }, {
    data: [event],
    ...(px.testEventCode ? { test_event_code: px.testEventCode } : {}),
    access_token: token,
  }, (j) => (typeof j?.events_received === "number" ? null : errorText(j)));
}

export async function sendTiktok(px: TrackingSettings["tiktok"], token: string, d: PurchaseData): Promise<SendResult> {
  const user: Record<string, unknown> = { phone: d.match.phTiktok };
  if (d.match.externalId) user.external_id = d.match.externalId;
  if (d.match.ttp) user.ttp = d.match.ttp;
  if (d.match.ttclid) user.ttclid = d.match.ttclid;
  if (d.match.ip) user.ip = d.match.ip;
  if (d.match.ua) user.user_agent = d.match.ua;
  return post(TIKTOK_API, { "content-type": "application/json", "Access-Token": token }, {
    event_source: "web",
    event_source_id: px.pixelId,
    ...(px.testEventCode ? { test_event_code: px.testEventCode } : {}),
    data: [{
      event: TIKTOK_PURCHASE,
      event_time: d.eventTime,
      event_id: `purchase-${d.orderNumber}`,
      user,
      ...(d.match.url ? { page: { url: d.match.url } } : {}),
      properties: {
        currency: "DZD",
        value: d.value,
        order_id: String(d.orderNumber),
        content_type: "product",
        contents: d.contents.map((c) => ({ content_id: c.id, quantity: c.quantity, price: c.price })),
      },
    }],
  }, (j) => (j?.code === 0 ? null : errorText(j)));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const errorText = (j: any) => String(j?.error?.message ?? j?.message ?? "rejected").slice(0, 200);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function post(url: string, headers: Record<string, string>, body: unknown, check: (j: any) => string | null): Promise<SendResult> {
  try {
    const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS) });
    const j = await res.json().catch(() => null);
    const err = res.ok ? check(j) : errorText(j) || `HTTP ${res.status}`;
    return err ? { ok: false, error: err } : { ok: true };
  } catch (e) {
    return { ok: false, error: (e as Error).name === "TimeoutError" ? "timeout" : "network" };
  }
}

type EventState = { status: "sent" | "failed"; at: string; error?: string; tries: number };
export type AdEvents = { moment?: PurchaseMoment; meta?: EventState; tiktok?: EventState };

/** Platforms that are switched on, have a pixel id and a server token. */
export function activePlatforms(t: TrackingSettings): Platform[] {
  return PLATFORMS.filter((p) => t[p].enabled && t[p].pixelId && serverToken(p));
}

/**
 * Sends the purchase of one order to every active platform when `moment` is the one the owner chose (or `force` for a
 * retry). Never throws: a failure is recorded on the order and retried by the daily cron. Match data is erased once
 * every active platform has it.
 */
export async function sendPurchase(db: Db, orderId: string, moment: PurchaseMoment | "retry"): Promise<AdEvents | null> {
  try {
    const t = await getTracking(db);
    if (moment !== "retry" && t.purchaseOn !== moment) return null;
    const o = (await db.query<{ order_number: string; subtotal: number; discount_total: number; status: string; ad_match: AdMatch | null; ad_events: AdEvents | null }>(
      `select order_number, subtotal, discount_total, status, ad_match, ad_events from public.orders where id = $1`, [orderId]))[0];
    if (!o?.ad_match || o.status === "cancelled") return null;
    const events: AdEvents = { ...(o.ad_events ?? {}), moment: o.ad_events?.moment ?? (moment === "retry" ? t.purchaseOn : moment) };
    const todo = activePlatforms(t).filter((p) => events[p]?.status !== "sent");
    if (todo.length) {
      const items = await db.query<{ product_id: string | null; quantity: number; unit_price: number }>(
        `select v.product_id, i.quantity, i.unit_price from public.order_items i left join public.product_variants v on v.id = i.variant_id where i.order_id = $1`, [orderId]);
      const data: PurchaseData = {
        orderNumber: Number(o.order_number),
        value: Math.max(0, Number(o.subtotal) - Number(o.discount_total)),
        contents: items.filter((i) => i.product_id).map((i) => ({ id: i.product_id!, quantity: Number(i.quantity), price: Number(i.unit_price) })),
        eventTime: Math.floor(Date.now() / 1000),
        match: o.ad_match,
      };
      const results = await Promise.all(todo.map((p) => (p === "meta" ? sendMeta(t.meta, serverToken(p)!, data) : sendTiktok(t.tiktok, serverToken(p)!, data))));
      todo.forEach((p, i) => {
        const r = results[i]!;
        // Only the platform's short error text is kept (never the payload: it holds the buyer's hashed data).
        events[p] = { status: r.ok ? "sent" : "failed", at: new Date().toISOString(), tries: (events[p]?.tries ?? 0) + 1, ...(r.ok ? {} : { error: r.error }) };
        if (!r.ok) console.warn(`Ad event to ${p} failed for an order:`, scrubText(String(r.error ?? "")).slice(0, 200));
      });
    }
    const done = activePlatforms(t).every((p) => events[p]?.status === "sent");
    await db.query(`update public.orders set ad_events = $2::jsonb, ad_match = case when $3::boolean then null else ad_match end where id = $1`, [orderId, JSON.stringify(events), done]);
    return events;
  } catch (e) {
    console.warn("Ad event sending skipped:", (e as Error).name);
    return null;
  }
}

/** A test purchase with the "Test events" code, so the owner sees it arrive in Events Manager / TikTok. */
export async function sendTest(t: TrackingSettings, p: Platform): Promise<SendResult> {
  const token = serverToken(p);
  if (!t[p].pixelId) return { ok: false, error: "no_pixel_id" };
  if (!token) return { ok: false, error: "no_server_token" };
  const data: PurchaseData = {
    orderNumber: 0,
    value: 1000,
    contents: [{ id: "test-product", quantity: 1, price: 1000 }],
    eventTime: Math.floor(Date.now() / 1000),
    match: { phMeta: sha256("213550000000"), phTiktok: sha256("+213550000000"), externalId: null, fbp: null, fbc: null, ttp: null, ttclid: null, ip: null, ua: null, url: null },
  };
  return p === "meta" ? sendMeta(t.meta, token, data) : sendTiktok(t.tiktok, token, data);
}
