import { createECDH, hkdfSync } from "node:crypto";
import { sendNotification } from "web-push";
import { getEnv } from "../env.js";
import type { Query } from "./db.js";
import { accessMap, type Permission } from "./permissions.js";

/** A browser's push subscription (what PushManager.subscribe() returns). */
export type PushSubscriptionInput = { endpoint: string; keys: { p256dh: string; auth: string } };
export type PushMessage = { title: string; body: string; url: string; tag?: string };
export type PushResult = { ok: true } | { ok: false; gone: boolean };

/** Sends one message (Web Push, encrypted, VAPID-signed). Faked in tests. */
export interface PushSender {
  readonly publicKey: string | null;
  send(sub: PushSubscriptionInput, msg: PushMessage): Promise<PushResult>;
}

/** Only the browsers' own push services may receive our requests (the API never calls an address a client chose freely). */
const PUSH_HOSTS = /(^|\.)(fcm\.googleapis\.com|android\.googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)$/;
export function isPushEndpoint(endpoint: string): boolean {
  try {
    const u = new URL(endpoint);
    return u.protocol === "https:" && !u.username && !u.password && (u.port === "" || u.port === "443") && PUSH_HOSTS.test(u.hostname);
  } catch {
    return false;
  }
}

const b64url = (b: Buffer) => b.toString("base64url");
const P256_ORDER = BigInt("0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551");

/**
 * The VAPID key pair: VAPID_PUBLIC_KEY + VAPID_PRIVATE_KEY when set, otherwise derived from FINGERPRINT_SECRET
 * (HKDF with its own label, so the two uses stay independent) — no extra secret to create. Null without either.
 */
export function vapidKeys(): { publicKey: string; privateKey: string } | null {
  const env = getEnv();
  if (env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY) return { publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY };
  if (!env.FINGERPRINT_SECRET) return null;
  for (let i = 0; i < 16; i++) {
    const d = Buffer.from(hkdfSync("sha256", env.FINGERPRINT_SECRET, "store-api", `web-push vapid v1 ${i}`, 32));
    const n = BigInt(`0x${d.toString("hex")}`);
    if (n === 0n || n >= P256_ORDER) continue; // not a valid P-256 private key (odds ~2^-32): next one
    const ecdh = createECDH("prime256v1");
    ecdh.setPrivateKey(d);
    return { publicKey: b64url(ecdh.getPublicKey()), privateKey: b64url(d) };
  }
  return null;
}

/** Real sender. Subject = the dashboard's address (a contact URL for the push services). */
export function webPushSender(): PushSender {
  // Keys are read on first use (the app is built before the environment is checked).
  let memo: { keys: ReturnType<typeof vapidKeys>; subject: string } | undefined;
  const conf = () => {
    if (!memo) {
      const env = getEnv();
      memo = { keys: vapidKeys(), subject: env.ADMIN_ORIGIN[0] ?? env.WEB_ORIGIN[0] ?? "https://example.com" };
    }
    return memo;
  };
  return {
    get publicKey() {
      return conf().keys?.publicKey ?? null;
    },
    async send(sub, msg) {
      const { keys, subject } = conf();
      if (!keys || !isPushEndpoint(sub.endpoint)) return { ok: false, gone: !keys ? false : true };
      try {
        await sendNotification(sub, JSON.stringify(msg), {
          vapidDetails: { subject, publicKey: keys.publicKey, privateKey: keys.privateKey },
          TTL: 6 * 3600,
          urgency: "high",
          timeout: 4000,
          ...(msg.tag ? { topic: msg.tag.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) || undefined } : {}),
        });
        return { ok: true };
      } catch (e) {
        const status = (e as { statusCode?: number }).statusCode;
        // 404 / 410: the browser dropped this subscription; 403: it was made for other keys.
        return { ok: false, gone: status === 404 || status === 410 || status === 403 };
      }
    },
  };
}

type Row = { id: string; user_id: string; endpoint: string; p256dh: string; auth: string; locale: "ar" | "fr" };

/** A limited member's part of an order: the pieces and amount of their own products in it. */
export type OwnPart = { units: number; amount: number };

/**
 * Sends a message to the team members who have `permission` (or to one member), in each device's language.
 * With `orderId`, members limited to their own products get it only when the order holds one of their products,
 * and `message` receives their own part (pieces + amount) instead of the whole order.
 * Never throws: a notification must never break an order. Dead subscriptions are removed.
 */
export async function notifyTeam(
  db: Query,
  sender: PushSender,
  message: (locale: "ar" | "fr", own?: OwnPart) => PushMessage,
  who: { permission: Permission; orderId?: string } | { userId: string },
): Promise<{ sent: number; failed: number }> {
  try {
    if (!sender.publicKey) return { sent: 0, failed: 0 };
    let rows = await db.query<Row>(
      "userId" in who
        ? `select id, user_id, endpoint, p256dh, auth, locale from public.admin_push_subscriptions where user_id = $1`
        : `select id, user_id, endpoint, p256dh, auth, locale from public.admin_push_subscriptions`,
      "userId" in who ? [who.userId] : [],
    );
    const parts = new Map<string, OwnPart>();
    if ("permission" in who && rows.length) {
      const access = await accessMap(db, [...new Set(rows.map((r) => r.user_id))]);
      rows = rows.filter((r) => access.get(r.user_id)?.permissions.includes(who.permission));
      const limited = [...new Set(rows.filter((r) => access.get(r.user_id)?.ownProductsOnly).map((r) => r.user_id))];
      if (limited.length && who.orderId) {
        const own = await db.query<{ owner_id: string; units: number; amount: number }>(
          `select p.owner_id, sum(i.quantity)::int as units, sum(i.line_total)::int as amount
             from public.order_items i join public.product_variants v on v.id = i.variant_id join public.products p on p.id = v.product_id
            where i.order_id = $1 and p.owner_id = any($2::text[]) group by p.owner_id`,
          [who.orderId, limited],
        );
        for (const o of own) parts.set(o.owner_id, { units: Number(o.units), amount: Number(o.amount) });
      }
      // Limited members hear only about orders with their products.
      rows = rows.filter((r) => !access.get(r.user_id)?.ownProductsOnly || parts.has(r.user_id));
    }
    const results = await Promise.all(rows.slice(0, 50).map(async (r) => ({ r, res: await sender.send({ endpoint: r.endpoint, keys: { p256dh: r.p256dh, auth: r.auth } }, message(r.locale, parts.get(r.user_id))) })));
    const gone = results.filter((x) => !x.res.ok && x.res.gone).map((x) => x.r.id);
    const ok = results.filter((x) => x.res.ok).map((x) => x.r.id);
    if (gone.length) await db.query(`delete from public.admin_push_subscriptions where id = any($1::uuid[])`, [gone]);
    if (ok.length) await db.query(`update public.admin_push_subscriptions set last_ok_at = now() where id = any($1::uuid[])`, [ok]);
    return { sent: ok.length, failed: results.length - ok.length };
  } catch (e) {
    console.error("Push notification failed:", (e as Error).name);
    return { sent: 0, failed: 0 };
  }
}
