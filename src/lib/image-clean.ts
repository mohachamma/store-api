import type { ImageType } from "./image-sniff.js";

/**
 * Removes hidden metadata from an uploaded image before it is published: EXIF (camera, date and often the GPS position
 * where the photo was taken), XMP, IPTC and text comments. The pixels are not touched (no re-encoding).
 * Kept: what is needed to show the image correctly (JPEG JFIF/ICC colour profile/Adobe, PNG colour chunks, WebP VP8X…).
 * Returns null when the file's structure is broken (the caller refuses it).
 * Note: dropping EXIF also drops the JPEG "orientation" flag; the dashboard and the storefront already send photos
 * re-drawn upright as WebP, so only a JPEG sent straight to the API could show sideways.
 */
export function stripImageMetadata(bytes: Uint8Array, type: ImageType): Uint8Array | null {
  try {
    if (type === "image/jpeg") return stripJpeg(bytes);
    if (type === "image/png") return stripPng(bytes);
    if (type === "image/webp") return stripWebp(bytes);
    return bytes; // GIF: no EXIF/GPS in the format.
  } catch {
    return null;
  }
}

const ascii = (b: Uint8Array, at: number, n: number) => String.fromCharCode(...b.subarray(at, at + n));

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function stripJpeg(b: Uint8Array): Uint8Array | null {
  if (b[0] !== 0xff || b[1] !== 0xd8) return null;
  const parts: Uint8Array[] = [b.subarray(0, 2)];
  let i = 2;
  while (i < b.length) {
    if (b[i] !== 0xff) return null;
    let m = b[i + 1]!;
    while (m === 0xff) {
      // Fill bytes before a marker.
      i++;
      m = b[i + 1]!;
    }
    if (m === 0xd9) return concat([...parts, b.subarray(i, i + 2)]); // End of image.
    if (m === 0xda) return concat([...parts, b.subarray(i)]); // Start of scan: the compressed picture follows, keep everything.
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd7)) {
      parts.push(b.subarray(i, i + 2));
      i += 2;
      continue;
    }
    if (i + 4 > b.length) return null;
    const len = (b[i + 2]! << 8) | b[i + 3]!;
    if (len < 2 || i + 2 + len > b.length) return null;
    const seg = b.subarray(i, i + 2 + len);
    const isApp = m >= 0xe0 && m <= 0xef;
    const keep = !isApp ? m !== 0xfe /* comment */ : m === 0xe0 /* JFIF */ || m === 0xee /* Adobe */ || (m === 0xe2 && ascii(b, i + 4, 12) === "ICC_PROFILE\0");
    if (keep) parts.push(seg);
    i += 2 + len;
  }
  return null;
}

const PNG_DROP = new Set(["eXIf", "tEXt", "zTXt", "iTXt", "tIME"]);

function stripPng(b: Uint8Array): Uint8Array | null {
  const parts: Uint8Array[] = [b.subarray(0, 8)];
  let i = 8;
  while (i + 12 <= b.length) {
    const len = ((b[i]! << 24) >>> 0) + (b[i + 1]! << 16) + (b[i + 2]! << 8) + b[i + 3]!;
    const end = i + 12 + len;
    if (end > b.length) return null;
    const kind = ascii(b, i + 4, 4);
    if (!PNG_DROP.has(kind)) parts.push(b.subarray(i, end));
    i = end;
    if (kind === "IEND") return concat(parts);
  }
  return null;
}

function stripWebp(b: Uint8Array): Uint8Array | null {
  const le32 = (at: number) => (b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16) | (b[at + 3]! << 24)) >>> 0;
  const parts: Uint8Array[] = [];
  let i = 12;
  let sawMeta = false;
  while (i + 8 <= b.length) {
    const kind = ascii(b, i, 4);
    const size = le32(i + 4);
    const end = i + 8 + size + (size & 1);
    if (i + 8 + size > b.length) return null;
    if (kind === "EXIF" || kind === "XMP ") sawMeta = true;
    else parts.push(b.subarray(i, Math.min(end, b.length)));
    i = end;
  }
  if (!sawMeta) return b;
  const body = concat(parts);
  // The VP8X header announces EXIF (bit 3) and XMP (bit 2): clear both flags now that the chunks are gone.
  if (ascii(body, 0, 4) === "VP8X") body[8] = body[8]! & ~0x0c;
  const head = new Uint8Array(12);
  head.set(b.subarray(0, 12));
  const riff = body.length + 4;
  head[4] = riff & 0xff;
  head[5] = (riff >>> 8) & 0xff;
  head[6] = (riff >>> 16) & 0xff;
  head[7] = (riff >>> 24) & 0xff;
  return concat([head, body]);
}
