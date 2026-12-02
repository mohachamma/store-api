import type { MiddlewareHandler } from "hono";
import type { Db } from "./db.js";
import type { AppEnv } from "./types.js";

/** Wraps a Db so the time spent in the database (and the number of queries) is counted per request. */
export function timedDb(db: Db, acc: { ms: number; n: number }): Db {
  const run = async <T>(f: () => Promise<T>): Promise<T> => {
    const t = performance.now();
    try {
      return await f();
    } finally {
      acc.ms += performance.now() - t;
      acc.n += 1;
    }
  };
  return {
    query: (text, params) => run(() => db.query(text, params)),
    // A transaction is timed as a whole (its inner queries are not counted twice).
    tx: (fn) => run(() => db.tx(fn)),
  };
}

/** Where the time goes: total, database, number of queries. Written to the hosting log (method + path only, never the query string or any data) and to a Server-Timing header. */
export const perf = (db: Db): MiddlewareHandler<AppEnv> => async (c, next) => {
  const start = performance.now();
  const acc = { ms: 0, n: 0 };
  c.set("db", timedDb(db, acc));
  await next();
  const total = Math.round(performance.now() - start);
  c.header("Server-Timing", `total;dur=${total}, db;dur=${Math.round(acc.ms)}`);
  if (c.req.path !== "/health") console.info(`perf ${c.req.method} ${c.req.path} ${c.res.status} total=${total}ms db=${Math.round(acc.ms)}ms queries=${acc.n}`);
};
