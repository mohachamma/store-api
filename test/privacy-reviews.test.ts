import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createTestDb } from "./helpers/db";

const sql = readFileSync(new URL("../supabase/migrations/20261219000028_privacy_reviews.sql", import.meta.url), "utf8");
const count = (s: string, part: string) => s.split(part).length - 1;

describe("privacy policy mentions reviews", () => {
  it("adds the reviews line once, after the newsletter line, also on databases with the old text", async () => {
    const { pg } = await createTestDb({ seed: false });
    const body = async () => (await pg.query<{ b: Record<string, string> }>("select body as b from public.pages where slug = 'privacy'")).rows[0]!.b;
    const fresh = await body();
    expect(count(fresh.ar!, "عند تقييم منتج")).toBe(1);
    expect(count(fresh.en!, "When you rate an item")).toBe(1);

    // A database created before this change: the line is missing; the owner rewrote the French text.
    await pg.query(`update public.pages set body = jsonb_build_object('ar', $1::text, 'fr', 'Texte de la boutique.', 'en', $2::text) where slug = 'privacy'`, [
      fresh.ar!.replace(/\n- \*\*عند تقييم منتج[^\n]*/, ""),
      fresh.en!.replace(/\n- \*\*When you rate an item[^\n]*/, ""),
    ]);
    await pg.exec(sql);
    await pg.exec(sql); // never twice
    const after = await body();
    expect(after.ar).toBe(fresh.ar);
    expect(after.en).toBe(fresh.en);
    expect(after.fr!.startsWith("Texte de la boutique.\n\n- **Quand vous notez un article")).toBe(true);
    expect(count(after.fr!, "Quand vous notez un article")).toBe(1);
  });
});
