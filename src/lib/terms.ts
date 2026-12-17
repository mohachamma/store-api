/**
 * Folding of Arabic names for the learned translations (same rules as the dashboard's clothing
 * dictionary): lower-case, no tashkeel / tatweel, one form of alef, ta marbuta, ya, waw and ya
 * with hamza, ڨ/گ → ق, punctuation → space, no leading "ال" / "وال" / "بال" / "فال".
 */
export function foldArabic(s: string): string {
  return s
    .toLowerCase()
    .replace(/[\u064B-\u0652\u0640]/g, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/ؤ/g, "و")
    .replace(/ئ/g, "ي")
    .replace(/[ڨگ]/g, "ق")
    .replace(/[^\p{L}\p{N}\s'-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .map((w) => (w.length > 4 && /^(وال|بال|فال)/.test(w) ? w.slice(3) : w.length > 3 && w.startsWith("ال") ? w.slice(2) : w))
    .join(" ");
}

export const MAX_TERMS = 5000;
