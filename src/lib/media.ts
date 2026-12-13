import { getEnv } from "../env.js";

/**
 * Image columns hold either an R2 object key (e.g. "uploads/2026/11/abc.png") or, for sample data,
 * a path starting with "/" that points to a placeholder served by the storefront.
 * Absolute URLs are passed through.
 */
export function imageUrl(path: string | null | undefined): string | null {
  if (!path) return null;
  if (path.startsWith("/") || /^https?:\/\//.test(path) || path.startsWith("data:")) return path;
  const base = getEnv().R2_PUBLIC_URL;
  return base ? `${base.replace(/\/$/, "")}/${path}` : path;
}

/** Inverse of imageUrl() for values coming back from the dashboard: store only the R2 key when the URL is ours. */
export function toStoredPath(url: string | null | undefined): string | null {
  if (!url) return null;
  const base = getEnv().R2_PUBLIC_URL;
  const prefix = base ? `${base.replace(/\/$/, "")}/` : null;
  return prefix && url.startsWith(prefix) ? url.slice(prefix.length) : url;
}

/**
 * True when a stored image value is one of ours: an R2 object key ("uploads/2026/12/x.webp") or a storefront placeholder
 * path ("/placeholders/…"). Anything else (another site's URL, "//host", "..") is refused where the image is fetched by a
 * server, so a dashboard field can never make the storefront download from an arbitrary address.
 */
export function isOwnImage(stored: string | null | undefined): boolean {
  if (!stored) return false;
  if (stored.includes("..") || stored.includes("//") || stored.includes("\\")) return false;
  return /^\/?[A-Za-z0-9][A-Za-z0-9/_.-]{0,500}$/.test(stored);
}
