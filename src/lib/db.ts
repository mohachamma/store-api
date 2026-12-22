import postgres from "postgres";
import { getEnv } from "../env.js";
import { ApiError } from "./errors.js";
import { currentScope } from "./request-scope.js";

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

/** Thrown when the pooler does not answer in time. */
export class DbBusyError extends ApiError {
  constructor() {
    super(503, "service_unavailable", "The database is busy, please try again");
  }
}

/**
 * Runs one database call with a time limit. A serverless instance that was frozen and thawed can hold sockets the pooler has already closed:
 * a query on such a socket never answers. So on a timeout the pool is thrown away (`onTimeout`) and, for reads only (safe to repeat),
 * the call is tried once more on a fresh connection. A write is never repeated.
 */
export async function guarded<T>(attempt: () => PromiseLike<T>, opts: { ms: number; retry: boolean; onTimeout: () => void }): Promise<T> {
  const once = async (): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new DbBusyError()), opts.ms);
    });
    try {
      return await Promise.race([attempt(), timeout]);
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    return await once();
  } catch (e) {
    if (!(e instanceof DbBusyError)) throw e;
    opts.onTimeout();
    if (!opts.retry) throw e;
    return once();
  }
}

let shared: Db | undefined;

/**
 * Cloudflare Workers: one small client per request (a socket opened for one request cannot serve another), closed by
 * src/worker.ts once the answer and its background tasks are done. Hyperdrive (binding HYPERDRIVE, set by the worker
 * entry as `HYPERDRIVE_URL`) keeps the real connections warm near the database; without it the client connects to
 * DATABASE_URL directly.
 */
function scopedDb(): Db | undefined {
  const scope = currentScope();
  if (!scope) return undefined;
  const existing = scope.values.get("db") as Db | undefined;
  if (existing) return existing;
  const url = process.env.HYPERDRIVE_URL ?? getEnv().DATABASE_URL;
  if (!url) throw new ApiError(503, "service_unavailable", "Database is not configured");
  // One connection, one query at a time: queries of one request run one after the other (see max_pipeline below).
  const sql = postgres(url, { prepare: false, max: 1, max_pipeline: 1, idle_timeout: 5, connect_timeout: 10 });
  scope.closers.push(() => sql.end({ timeout: 5 }));
  const db: Db = {
    query: async <T>(text: string, params: unknown[] = []) =>
      (await guarded(() => sql.unsafe(jsonbSafe(text), params as never[]), { ms: 15000, retry: false, onTimeout: () => undefined })) as unknown as T[],
    tx: (fn) =>
      guarded(
        () => sql.begin(async (t) => fn({ query: async <T>(text: string, params: unknown[] = []) => (await t.unsafe(jsonbSafe(text), params as never[])) as unknown as T[] })),
        { ms: 15000, retry: false, onTimeout: () => undefined },
      ) as never,
  };
  scope.values.set("db", db);
  return db;
}

/** Real connection (created on first use). Uses the service/owner role, so it bypasses RLS like the service key. */
export function getDb(): Db {
  const scoped = scopedDb();
  if (scoped) return scoped;
  if (shared) return shared;
  const url = getEnv().DATABASE_URL;
  if (!url) throw new ApiError(503, "service_unavailable", "Database is not configured");
  // Serverless: many instances share the pooler, so each keeps at most two connections. `max_pipeline: 1` = one query in flight per connection: the driver otherwise pipelines several unnamed statements on one connection, and through the transaction pooler the answers of different queries got mixed up (wrong column lists, `serializers[i] is not a function`, queries that never answered).
  const open = () => postgres(url, { prepare: false, max: 2, max_pipeline: 1, idle_timeout: 20, max_lifetime: 600, connect_timeout: 10 });
  let sql = open();
  // Many calls can time out together; the pool is replaced once, and the old one is given time to finish what it is doing.
  // The first connection after a quiet period can take several seconds (the pooler wakes up); only a pool that has already answered is held to the short limit.
  let warm = false;
  const reset = (failed: ReturnType<typeof open>) => {
    if (sql !== failed) return;
    warm = false;
    sql = open();
    void failed.end({ timeout: 10 }).catch(() => undefined);
  };
  const isRead = (text: string) => /^\s*(select|with)\b/i.test(text);
  shared = {
    query: async <T>(text: string, params: unknown[] = []) => {
      const read = isRead(text);
      const pool = sql; // the pool this call starts on (a retry runs on the replacement)
      const rows = (await guarded(() => sql.unsafe(jsonbSafe(text), params as never[]), { ms: warm ? (read ? 5000 : 8000) : 15000, retry: read, onTimeout: () => reset(pool) })) as unknown as T[];
      if (sql === pool) warm = true;
      return rows;
    },
    tx: (fn) =>
      guarded(
        () => sql.begin(async (t) => fn({ query: async <T>(text: string, params: unknown[] = []) => (await t.unsafe(jsonbSafe(text), params as never[])) as unknown as T[] })),
        { ms: warm ? 8000 : 15000, retry: false, onTimeout: () => reset(sql) },
      ) as never,
  };
  return shared;
}

/** A Db that connects on first query, so routes that do not need the database (e.g. /health) work without it. */
export function lazyDb(resolve: () => Db = getDb): Db {
  return { query: (text, params) => resolve().query(text, params), tx: (fn) => resolve().tx(fn) };
}
