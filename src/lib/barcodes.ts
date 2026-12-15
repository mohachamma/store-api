/** Barcodes printed on labels: the supplier's EAN-13 / UPC / Code 128, or the store's own EAN-13 (prefix 200). */

/** What a scanner or a person typed, made comparable: spaces out, letters upper-case. Null when it cannot be a code. */
export function cleanCode(raw: string | null | undefined): string | null {
  const s = (raw ?? "").replace(/\s+/g, "").toUpperCase();
  return /^[0-9A-Z._-]{4,32}$/.test(s) ? s : null;
}

/** EAN-13 check digit of the first 12 digits. */
export function ean13CheckDigit(first12: string): number {
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(first12[i]) * (i % 2 === 0 ? 1 : 3);
  return (10 - (sum % 10)) % 10;
}

/** The store's own code number n (1…999 999 999) → "200" + 9 digits + check digit. */
export function storeEan13(n: number): string {
  const body = `200${String(n).padStart(9, "0")}`;
  return body + ean13CheckDigit(body);
}

/** True for a well-formed EAN-13 (13 digits, right check digit). */
export function isEan13(code: string): boolean {
  return /^\d{13}$/.test(code) && ean13CheckDigit(code.slice(0, 12)) === Number(code[12]);
}
