import postgres from "postgres";
import { getEnv } from "../env.js";
import { ApiError } from "./errors.js";

/**
 * Minimal database interface used by every route.
 * Production: a direct Postgres connection (Supabase pooler). Tests: an in-process Postgres (PGlite).
 * Always pass user input as parameters ($1, $2, ...), never concatenate it into SQL.
 */
export interface Query {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]>;
}

export interface Db extends Query {
  /** Runs `fn` in one transaction: everything commits together, or everything is rolled back if `fn` throws. */
  tx<T>(fn: (q: Query) => Promise<T>): Promise<T>;
}

/**
 * The driver reads the parameter type the server infers for `$1::jsonb` and then JSON-encodes our (already JSON) string a second time,
 * which stores a JSON string instead of an object (and trips the is_i18n checks). Asking for text first keeps the text as it is;
 * Postgres then parses it as jsonb.
 */
export const jsonbSafe = (text: string): string => text.replace(/(\$\d+)::jsonb/g, "$1::text::jsonb");

let shared: Db | undefined;

/** Real connection (created on first use). Uses the service/owner role, so it bypasses RLS like the service key. */
export function getDb(): Db {
  if (shared) return shared;
  const url = getEnv().DATABASE_URL;
  if (!url) throw new ApiError(503, "service_unavailable", "Database is not configured");
  const sql = postgres(url, { prepare: false, max: 3, idle_timeout: 20, connect_timeout: 10 });
  shared = {
    query: async <T>(text: string, params: unknown[] = []) => (await sql.unsafe(jsonbSafe(text), params as never[])) as unknown as T[],
    tx: (fn) =>
      sql.begin(async (t) => fn({ query: async <T>(text: string, params: unknown[] = []) => (await t.unsafe(jsonbSafe(text), params as never[])) as unknown as T[] })) as never,
  };
  return shared;
}

/** A Db that connects on first query, so routes that do not need the database (e.g. /health) work without it. */
export function lazyDb(resolve: () => Db = getDb): Db {
  return { query: (text, params) => resolve().query(text, params), tx: (fn) => resolve().tx(fn) };
}
