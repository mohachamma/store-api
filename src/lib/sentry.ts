import * as Sentry from "@sentry/node";
import { waitUntil } from "@vercel/functions";
import type { MiddlewareHandler } from "hono";
import type { ErrorEvent, ExhaustiveDataCollection, NodeOptions } from "@sentry/node";

type TransactionEvent = Parameters<NonNullable<NodeOptions["beforeSendTransaction"]>>[0];

/**
 * Error monitoring (Sentry). Off unless SENTRY_DSN is set.
 * Privacy: nothing personal leaves the server — no IP, cookies, headers, bodies or query strings
 * (order tokens live there), and phone numbers / emails in error texts are masked.
 */

const PHONE = /\+?\d[\d\s.-]{7,}\d/g;
const EMAIL = /[^\s@"'<>]+@[^\s@"'<>]+\.[a-z]{2,}/gi;

/** Masks phone numbers and emails in free text. */
export function scrubText(s: string): string {
  return s.replace(EMAIL, "[email]").replace(PHONE, "[number]");
}

/** Keeps a URL's path only (drops ?query and #hash). */
export function stripQuery(url: string): string {
  return url.replace(/[?#].*$/, "");
}

const URL_KEYS = /url|query|target|route|http\.(target|url)/i;

const cleanValue = (v: unknown): unknown =>
  typeof v === "string" ? scrubText(v) : Array.isArray(v) ? v.map(cleanValue) : v;

/** Drops query strings and masks numbers/emails in every text value (also console arguments). */
function cleanData(data: Record<string, unknown> | undefined): void {
  if (!data) return;
  for (const [k, v] of Object.entries(data)) {
    if (/query|client\.address|ip_address|user_agent|^user\./i.test(k)) delete data[k];
    else if (typeof v === "string" && URL_KEYS.test(k)) data[k] = scrubText(stripQuery(v));
    else data[k] = cleanValue(v);
  }
}

type AnyEvent = ErrorEvent | TransactionEvent;

/** Removes everything personal from an event before it is sent. Exported for tests. */
export function scrubEvent<T extends AnyEvent>(event: T): T {
  delete event.user;
  if (event.request) {
    event.request = { method: event.request.method, url: event.request.url ? stripQuery(event.request.url) : undefined };
  }
  if (event.message) event.message = scrubText(event.message);
  for (const ex of event.exception?.values ?? []) if (ex.value) ex.value = scrubText(ex.value);
  for (const b of event.breadcrumbs ?? []) {
    if (b.message) b.message = scrubText(b.message);
    cleanData(b.data);
  }
  if (event.transaction) event.transaction = stripQuery(event.transaction);
  for (const s of (event as TransactionEvent).spans ?? []) {
    if (s.description) s.description = scrubText(stripQuery(s.description));
    cleanData(s.data as Record<string, unknown>);
  }
  cleanData(event.contexts?.trace?.data as Record<string, unknown> | undefined);
  return event;
}

/** Collect nothing personal: no user, cookies, headers, bodies, query strings, query values or local variables. */
export const PRIVATE_DATA = {
  userInfo: false,
  cookies: false,
  httpHeaders: { request: false, response: false },
  httpBodies: [],
  urlQueryParams: false,
  graphQL: { document: false, variables: false },
  genAI: { inputs: false, outputs: false },
  mcp: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  stackFrameVariables: false,
  frameContextLines: 5,
} satisfies ExhaustiveDataCollection;

let started = false;

/** Starts Sentry once (Vercel entry / local server). No DSN = nothing happens. */
export function initSentry(overrides: Partial<NodeOptions> = {}): void {
  const dsn = overrides.dsn ?? process.env.SENTRY_DSN;
  if (started) return;
  started = true;
  if (!dsn) {
    if (process.env.VERCEL) console.info("sentry: off (no SENTRY_DSN)");
    return;
  }
  try {
    Sentry.init({
      dsn,
      environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? "development",
      release: process.env.VERCEL_GIT_COMMIT_SHA,
      dataCollection: PRIVATE_DATA,
      // 1% of requests are traced (speed of routes, database and outside calls): enough to see slow routes, light on the
      // free hosting CPU budget. Errors are always reported, whatever this rate.
      tracesSampleRate: Number(process.env.SENTRY_TRACES_SAMPLE_RATE ?? 0.01),
      // Our own warn/error log lines (they never contain personal data) go to Sentry Logs.
      integrations: [Sentry.consoleLoggingIntegration({ levels: ["warn", "error"] })],
      beforeSend: (event) => scrubEvent(event),
      beforeSendSpan: (span) => {
        span.name = scrubText(stripQuery(span.name));
        cleanData(span.attributes as Record<string, unknown>);
        return span;
      },
      beforeSendLog: (log) => {
        if (typeof log.message === "string") log.message = scrubText(log.message);
        for (const [k, v] of Object.entries(log.attributes ?? {})) {
          if (typeof v === "string") log.attributes![k] = scrubText(v);
        }
        return log;
      },
      beforeBreadcrumb: (b) => {
        if (b.message) b.message = scrubText(b.message);
        cleanData(b.data);
        return b;
      },
      ...overrides,
    });
  } catch (err) {
    // Never block the API; say why in the hosting log (no personal data in this message).
    console.error("sentry: init failed", err instanceof Error ? scrubText(err.message) : "unknown");
  }
  // One line per cold start, so the hosting log shows whether monitoring runs.
  if (process.env.VERCEL) console.info(`sentry: ${sentryOn() ? "on" : "off"}`);
}

/**
 * Runs a scheduled job and reports it to the Sentry cron monitor `slug` (in progress, then ok / error),
 * so a run that is missed, fails or hangs opens an alert. Without Sentry the job just runs.
 */
export async function cronCheckIn<T>(slug: string, job: () => Promise<T>): Promise<T> {
  if (!sentryOn()) return job();
  try {
    // The monitor itself (schedule, margins, alerts) is set in Sentry.
    return await Sentry.withMonitor(slug, job);
  } finally {
    // Serverless functions may freeze right after the answer: send the check-ins now.
    await Sentry.flush(2000).catch(() => false);
  }
}

/** True when Sentry is running. */
export const sentryOn = (): boolean => Sentry.getClient() !== undefined;

/** Reports an error the API did not expect (500s) or an outside service failure (502/504, as a warning). */
export async function reportError(err: unknown, opts: { level?: "error" | "warning"; tags?: Record<string, string> } = {}): Promise<void> {
  if (!sentryOn()) return;
  Sentry.captureException(err, { level: opts.level ?? "error", tags: opts.tags });
  // Serverless functions may freeze right after the answer: send it now.
  await Sentry.flush(2000).catch(() => false);
}

/**
 * One traced span per request, named after its route ("GET /orders/:orderNumber"), so the route's database and
 * outside calls hang under it. On Vercel the data is sent after the answer, without slowing it down.
 */
export function sentryRequests(): MiddlewareHandler {
  return (c, next) =>
    Sentry.withIsolationScope(() =>
      Sentry.startSpan({ name: `${c.req.method} ${c.req.path}`, op: "http.server", forceTransaction: true }, async (span) => {
        try {
          await next();
        } finally {
          Sentry.updateSpanName(span, `${c.req.method} ${c.req.routePath}`);
          span.setAttribute("http.request.method", c.req.method);
          span.setAttribute("http.route", c.req.routePath);
          span.setAttribute("http.response.status_code", c.res.status);
          if (c.res.status >= 500) span.setStatus({ code: 2, message: "internal_error" });
        }
      }),
    ).finally(() => {
      if (process.env.VERCEL) waitUntil(Sentry.flush(2000));
    });
}

export { Sentry };
