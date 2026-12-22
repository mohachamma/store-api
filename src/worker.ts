// Cloudflare Workers entry (wrangler.jsonc). The same app as on Vercel (src/index.ts); only the hosting glue differs.
import { createApp } from "./app.js";
import { initSentry } from "./lib/sentry.js";
import { finishScope, requestScope, type RequestScope } from "./lib/request-scope.js";

type WorkerEnv = { HYPERDRIVE?: { connectionString: string }; CRON_SECRET?: string };
type Ctx = { waitUntil(p: Promise<unknown>): void; passThroughOnException?(): void };

let app: ReturnType<typeof createApp> | undefined;

/** Sentry and the app are started inside the first request: Workers forbid timers and random values at load time. */
function getApp(): ReturnType<typeof createApp> {
  if (!app) {
    initSentry();
    app = createApp();
  }
  return app;
}

function scopeFor(env: WorkerEnv, ctx: Ctx): RequestScope {
  // Hyperdrive (optional) gives a per-deploy connection string; the database layer reads it from process.env.
  if (env.HYPERDRIVE?.connectionString) process.env.HYPERDRIVE_URL = env.HYPERDRIVE.connectionString;
  return { waitUntil: (p) => ctx.waitUntil(p), pending: [], closers: [], values: new Map() };
}

export default {
  async fetch(request: Request, env: WorkerEnv, ctx: Ctx): Promise<Response> {
    const scope = scopeFor(env, ctx);
    try {
      return await requestScope.run(scope, () => getApp().fetch(request));
    } finally {
      // Close the request's database client once the answer and its background tasks are done.
      ctx.waitUntil(requestScope.run(scope, () => finishScope(scope)));
    }
  },

  /** Cron Triggers (wrangler.jsonc → triggers.crons): runs the same protected route as Vercel Cron did. */
  async scheduled(_event: unknown, env: WorkerEnv, ctx: Ctx): Promise<void> {
    if (!env.CRON_SECRET) {
      console.error("cron: CRON_SECRET is not set");
      return;
    }
    const scope = scopeFor(env, ctx);
    try {
      const res = await requestScope.run(scope, () =>
        getApp().fetch(new Request("https://cron.internal/cron/cleanup", { headers: { authorization: `Bearer ${env.CRON_SECRET}` } })),
      );
      console.info(`cron: cleanup ${res.status}`);
    } finally {
      ctx.waitUntil(requestScope.run(scope, () => finishScope(scope)));
    }
  },
};
