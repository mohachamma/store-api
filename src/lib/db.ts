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

/** A busy pooler must answer quickly with "try again", not keep the page hanging for minutes. */
async function failFast<T>(work: PromiseLike<T>, ms = 8000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ApiError(503, "service_unavailable", "The database is busy, please try again")), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

let shared: Db | undefined;

/** Real connection (created on first use). Uses the service/owner role, so it bypasses RLS like the service key. */
export function getDb(): Db {
  if (shared) return shared;
  const url = getEnv().DATABASE_URL;
  if (!url) throw new ApiError(503, "service_unavailable", "Database is not configured");
  // Serverless: many short-lived instances share the pooler's small number of server connections, so each instance keeps very few and
  // lets go of them quickly (a frozen instance must not sit on a slot).
  const sql = postgres(url, { prepare: false, max: 2, idle_timeout: 3, max_lifetime: 120, connect_timeout: 10 });
  shared = {
    query: async <T>(text: string, params: unknown[] = []) => (await failFast(sql.unsafe(jsonbSafe(text), params as never[]))) as unknown as T[],
    tx: (fn) =>
      failFast(
        sql.begin(async (t) => fn({ query: async <T>(text: string, params: unknown[] = []) => (await t.unsafe(jsonbSafe(text), params as never[])) as unknown as T[] })),
      ) as never,
  };
  return shared;
}

/** A Db that connects on first query, so routes that do not need the database (e.g. /health) work without it. */
export function lazyDb(resolve: () => Db = getDb): Db {
  return { query: (text, params) => resolve().query(text, params), tx: (fn) => resolve().tx(fn) };
}
