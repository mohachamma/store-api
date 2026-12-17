import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { ApiError, ErrorSchema } from "../lib/errors.js";
import { foldArabic, MAX_TERMS } from "../lib/terms.js";
import type { AppEnv } from "../lib/types.js";

const json = <T extends z.ZodTypeAny>(schema: T, description: string) => ({ description, content: { "application/json": { schema } } });
const errors = {
  401: json(ErrorSchema, "Not signed in"),
  403: json(ErrorSchema, "Not an admin"),
  404: json(ErrorSchema, "Unknown term"),
  409: json(ErrorSchema, "Too many saved translations"),
  422: json(ErrorSchema, "Invalid input"),
};
const security = [{ bearerAuth: [] }];

export const adminTermRoutes = new OpenAPIHono<AppEnv>();

const Term = z
  .object({ id: z.string(), ar: z.string(), fr: z.string(), en: z.string(), updatedAt: z.string() })
  .openapi("TranslationTerm");

const text = z.string().trim().max(80);
const TermInput = z
  .object({
    /** Arabic name (must contain Arabic letters). Spelling variants (أ/ا, ة/ه, ى/ي, "ال") are the same term. */
    ar: text.min(1).regex(/[\u0600-\u06FF]/, "Arabic letters expected"),
    fr: text.default(""),
    en: text.default(""),
  })
  .refine((v) => v.fr !== "" || v.en !== "", { message: "French or English expected", path: ["fr"] })
  .openapi("TranslationTermInput");

type Row = { id: string; ar: string; fr: string; en: string; updated_at: Date | string };
const out = (r: Row) => ({ id: r.id, ar: r.ar, fr: r.fr, en: r.en, updatedAt: new Date(r.updated_at).toISOString() });
const COLS = "id, ar, fr, en, updated_at";

adminTermRoutes.openapi(
  createRoute({
    method: "get",
    path: "/admin/translation-terms",
    tags: ["Admin"],
    security,
    summary: "Translations the dashboard learned (Arabic name → French / English), newest first",
    responses: { 200: json(z.object({ items: z.array(Term) }).openapi("TranslationTermList"), "OK"), ...errors },
  }),
  async (c) => {
    const rows = await c.get("db").query<Row>(`select ${COLS} from public.translation_terms order by updated_at desc limit ${MAX_TERMS}`);
    return c.json({ items: rows.map(out) }, 200);
  },
);

adminTermRoutes.openapi(
  createRoute({
    method: "post",
    path: "/admin/translation-terms",
    tags: ["Admin"],
    security,
    summary: "Learn a translation (the same Arabic name, in any spelling, replaces the saved one; an empty French or English keeps the saved one)",
    request: { body: { content: { "application/json": { schema: TermInput } }, required: true } },
    responses: { 200: json(Term, "Saved"), ...errors },
  }),
  async (c) => {
    const b = c.req.valid("json");
    const key = foldArabic(b.ar);
    if (!key) throw new ApiError(422, "invalid_term", "Arabic name expected");
    const db = c.get("db");
    const [existing] = await db.query<{ id: string }>(`select id from public.translation_terms where ar_key = $1`, [key]);
    if (!existing) {
      const [n] = await db.query<{ n: number }>(`select count(*)::int n from public.translation_terms`);
      if ((n?.n ?? 0) >= MAX_TERMS) throw new ApiError(409, "too_many_terms", "Too many saved translations: delete some first");
    }
    const [row] = await db.query<Row>(
      `insert into public.translation_terms (ar, ar_key, fr, en) values ($1, $2, $3, $4)
       on conflict (ar_key) do update set ar = excluded.ar,
         fr = case when excluded.fr <> '' then excluded.fr else translation_terms.fr end,
         en = case when excluded.en <> '' then excluded.en else translation_terms.en end,
         updated_at = now()
       returning ${COLS}`,
      [b.ar, key, b.fr, b.en],
    );
    return c.json(out(row!), 200);
  },
);

adminTermRoutes.openapi(
  createRoute({
    method: "put",
    path: "/admin/translation-terms/{id}",
    tags: ["Admin"],
    security,
    summary: "Correct a saved translation (all three texts are replaced)",
    request: { params: z.object({ id: z.string().uuid() }), body: { content: { "application/json": { schema: TermInput } }, required: true } },
    responses: { 200: json(Term, "Saved"), ...errors },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const b = c.req.valid("json");
    const key = foldArabic(b.ar);
    if (!key) throw new ApiError(422, "invalid_term", "Arabic name expected");
    const db = c.get("db");
    const [clash] = await db.query<{ id: string }>(`select id from public.translation_terms where ar_key = $1 and id <> $2`, [key, id]);
    if (clash) throw new ApiError(409, "term_exists", "This Arabic name is already saved");
    const [row] = await db.query<Row>(
      `update public.translation_terms set ar = $2, ar_key = $3, fr = $4, en = $5, updated_at = now() where id = $1 returning ${COLS}`,
      [id, b.ar, key, b.fr, b.en],
    );
    if (!row) throw new ApiError(404, "not_found", "Unknown term");
    return c.json(out(row), 200);
  },
);

adminTermRoutes.openapi(
  createRoute({
    method: "delete",
    path: "/admin/translation-terms/{id}",
    tags: ["Admin"],
    security,
    summary: "Forget a saved translation",
    request: { params: z.object({ id: z.string().uuid() }) },
    responses: { 200: json(z.object({ ok: z.literal(true) }), "Deleted"), ...errors },
  }),
  async (c) => {
    const rows = await c.get("db").query<{ id: string }>(`delete from public.translation_terms where id = $1 returning id`, [c.req.valid("param").id]);
    if (!rows.length) throw new ApiError(404, "not_found", "Unknown term");
    return c.json({ ok: true as const }, 200);
  },
);
