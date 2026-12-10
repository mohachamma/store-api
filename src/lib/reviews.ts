import { getSetting } from "./catalog.js";
import type { Db } from "./db.js";
import { imageUrl } from "./media.js";

export interface ReviewSettings {
  /** Show the reviews and the "rate your purchase" form. */
  enabled: boolean;
  /** Publish new reviews at once (otherwise they wait for the owner's approval). */
  autoPublish: boolean;
}

export async function reviewSettings(db: Db): Promise<ReviewSettings> {
  const v = ((await getSetting(db, "reviews")) ?? {}) as Partial<ReviewSettings>;
  return { enabled: v.enabled !== false, autoPublish: v.autoPublish === true };
}

export interface ReviewRow {
  id: string;
  rating: number;
  body: string;
  author_name: string;
  size: string;
  color: string;
  photos: string[] | null;
  reply: string | null;
  replied_at: unknown;
  created_at: unknown;
}

export const REVIEW_COLUMNS = `r.id, r.rating, r.body, r.author_name, r.size, r.color, r.photos, r.reply, r.replied_at, r.created_at`;

const iso = (v: unknown) => new Date(v as string).toISOString();

export function reviewOut(r: ReviewRow) {
  return {
    id: r.id,
    rating: Number(r.rating),
    body: r.body,
    name: r.author_name,
    size: r.size,
    color: r.color,
    photos: (r.photos ?? []).map((p) => imageUrl(p) ?? p),
    createdAt: iso(r.created_at),
    reply: r.reply ? { text: r.reply, at: iso(r.replied_at ?? r.created_at) } : null,
  };
}

/** Display name: trimmed, single spaces, no links or digits runs (keeps phone numbers and URLs out of public text). */
export function cleanName(raw: string): string | null {
  const s = raw.replace(/\s+/g, " ").trim().slice(0, 40);
  if (!s || /https?:|www\.|\d{4,}/i.test(s)) return null;
  return s;
}

/** Review text: trimmed; phone numbers are masked so nobody publishes theirs (or someone else's) by mistake. */
export function cleanBody(raw: string): string {
  return raw
    .replace(/\r\n?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/(?:\+?213|0)[\s.-]?[5-7](?:[\s.-]?\d){8}/g, "•••")
    .trim()
    .slice(0, 1500);
}
