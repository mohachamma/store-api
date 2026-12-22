import { AsyncLocalStorage } from "node:async_hooks";
import { waitUntil as vercelWaitUntil } from "@vercel/functions";

/**
 * Per-request state on Cloudflare Workers (set by src/worker.ts). On Workers a socket opened while answering one request
 * cannot be used by another, so each request gets its own database client (`db`), closed once the answer and every
 * background task (`pending`) are finished. On Vercel / Node there is no scope and nothing here is used.
 */
export type RequestScope = {
  waitUntil(p: Promise<unknown>): void;
  pending: Promise<unknown>[];
  /** Per-request resources to close at the end (the database client). */
  closers: (() => Promise<unknown>)[];
  /** Lazily created per-request values (keyed by module). */
  values: Map<string, unknown>;
};

export const requestScope = new AsyncLocalStorage<RequestScope>();

/** The current Workers request scope, if any. */
export const currentScope = (): RequestScope | undefined => requestScope.getStore();

/**
 * Keeps a task running after the answer was sent (storefront refresh, Sentry flush, ad events…).
 * Workers: `ctx.waitUntil`; Vercel: `waitUntil` from @vercel/functions; elsewhere the promise just runs.
 */
export function runLater(p: Promise<unknown>): void {
  const scope = currentScope();
  const safe = p.catch(() => undefined);
  if (scope) {
    scope.pending.push(safe);
    scope.waitUntil(safe);
  } else if (process.env.VERCEL) vercelWaitUntil(safe);
}

/** Waits until every background task of the scope (also ones added while waiting) is done, then closes its resources. */
export async function finishScope(scope: RequestScope): Promise<void> {
  for (let seen = 0; seen < scope.pending.length; ) {
    const batch = scope.pending.slice(seen);
    seen = scope.pending.length;
    await Promise.allSettled(batch);
  }
  await Promise.allSettled(scope.closers.map((close) => close()));
}

/** True inside a Cloudflare Worker (their runtime names itself in navigator.userAgent). */
export const onWorkers = (): boolean => (globalThis as { navigator?: { userAgent?: string } }).navigator?.userAgent === "Cloudflare-Workers";
