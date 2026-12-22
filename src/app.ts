import { OpenAPIHono } from "@hono/zod-openapi";
import { cors } from "hono/cors";
import { secureHeaders } from "hono/secure-headers";
import { getEnv } from "./env.js";
import { lazyDb, type Db } from "./lib/db.js";
import { errorBody, handleError } from "./lib/errors.js";
import { perf } from "./lib/perf.js";
import { initSentry, Sentry, sentryOn, sentryRequests } from "./lib/sentry.js";
import { refreshStorefront } from "./lib/storefront-refresh.js";
import { onWorkers } from "./lib/request-scope.js";
import { supabaseAdmins, type AdminDirectory } from "./lib/admins.js";
import { hibpPasswords, noPasswordCheck, type PasswordChecker } from "./lib/pwned.js";
import { requireAdmin, requireUser } from "./lib/auth.js";
import { buildProviders } from "./lib/delivery/index.js";
import { chargily } from "./lib/payments/chargily.js";
import type { PaymentProvider } from "./lib/payments/types.js";
import type { DeliveryProvider } from "./lib/delivery/types.js";
import { r2Storage } from "./lib/storage.js";
import type { AppEnv, ImageStorage } from "./lib/types.js";
import { adminCatalogRoutes } from "./routes/admin-catalog.js";
import { adminDeliveryRoutes } from "./routes/admin-delivery.js";
import { adminHomeRoutes } from "./routes/admin-home.js";
import { adminPagesRoutes } from "./routes/admin-pages.js";
import { adminOrderRoutes } from "./routes/admin-orders.js";
import { adminAdsRoutes } from "./routes/admin-ads.js";
import { adminCustomerRoutes } from "./routes/admin-customers.js";
import { adminTeamRoutes } from "./routes/admin-team.js";
import { requirePermission } from "./lib/permissions.js";
import { adminProfitRoutes } from "./routes/admin-profit.js";
import { adminStoreSalesRoutes } from "./routes/admin-store-sales.js";
import { adminStoreRoutes } from "./routes/admin-store.js";
import { adminSizeGuideRoutes } from "./routes/admin-size-guides.js";
import { adminTrackingRoutes } from "./routes/admin-tracking.js";
import { adminRoutes } from "./routes/admin.js";
import { authRoutes } from "./routes/auth.js";
import { catalogRoutes } from "./routes/catalog.js";
import { cronRoutes } from "./routes/cron.js";
import { type PushSender, webPushSender } from "./lib/push.js";
import { adminPushRoutes } from "./routes/admin-push.js";
import { adminTermRoutes } from "./routes/admin-terms.js";
import { feedRoutes } from "./routes/feeds.js";
import { pagesRoutes } from "./routes/pages.js";
import { paymentRoutes } from "./routes/payments.js";
import { healthRoutes } from "./routes/health.js";
import { meRoutes } from "./routes/me.js";
import { newsletterRoutes } from "./routes/newsletter.js";
import { orderRoutes } from "./routes/orders.js";
import { shippingRoutes } from "./routes/shipping.js";
import { adminStockAlertRoutes, stockAlertRoutes } from "./routes/stock-alerts.js";
import { adminAnalyticsRoutes, analyticsRoutes } from "./routes/analytics.js";
import { adminReviewRoutes, reviewRoutes } from "./routes/reviews.js";

export const OPENAPI_INFO = {
  openapi: "3.1.0",
  info: {
    title: "Store API",
    version: "0.51.1",
    description: "API for the store storefront (store-web) and admin dashboard (store-admin).",
  },
} as const;

/** `deps.db` lets tests inject an in-process database; production connects lazily from DATABASE_URL. */
export function createApp(deps: { db?: Db; storage?: ImageStorage; delivery?: Record<string, DeliveryProvider>; payment?: PaymentProvider; admins?: AdminDirectory; passwords?: PasswordChecker; push?: PushSender } = {}) {
  const db = deps.db ?? lazyDb();
  const storage = deps.storage ?? r2Storage;
  const delivery = deps.delivery ?? buildProviders();
  const payment = deps.payment ?? chargily();
  const admins = deps.admins ?? supabaseAdmins();
  // Leaked-password check (Have I Been Pwned). Tests never reach the internet: they pass their own checker.
  const passwords = deps.passwords ?? (process.env.NODE_ENV === "test" ? noPasswordCheck : hibpPasswords());
  const push = deps.push ?? webPushSender();
  const app = new OpenAPIHono<AppEnv>({
    // Uniform validation error format for every route.
    defaultHook: (result, c) => {
      if (!result.success) {
        return c.json(errorBody("validation_error", "Invalid request", result.error.issues), 422);
      }
    },
  });

  // Vercel may load this module without running src/instrument.ts first: start Sentry here too (runs once).
  // (On Cloudflare Workers src/worker.ts starts it inside the first request: the runtime forbids it at load time.)
  if (process.env.NODE_ENV !== "test" && !onWorkers()) initSentry();
  // Names each traced request after its route; errors are reported by handleError only (never 4xx).
  if (sentryOn()) {
    app.use("*", sentryRequests());
    app.use("*", Sentry.honoMiddleware(app, { shouldHandleError: () => false }));
  }
  app.use("*", perf(db));
  app.use("*", async (c, next) => {
    c.set("storage", storage);
    c.set("delivery", delivery);
    c.set("payment", payment);
    c.set("admins", admins);
    c.set("passwords", passwords);
    c.set("push", push);
    await next();
  });
  app.use("*", secureHeaders());
  app.use(
    "*",
    cors({
      origin: (origin) => {
        const env = getEnv();
        const allowed = [...env.WEB_ORIGIN, ...env.ADMIN_ORIGIN];
        return allowed.includes(origin) ? origin : null;
      },
      credentials: true,
      allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowHeaders: ["Content-Type", "Authorization"],
      maxAge: 600,
    }),
  );

  app.route("/", healthRoutes);
  app.route("/", authRoutes);
  app.route("/", catalogRoutes);
  app.route("/", shippingRoutes);
  app.route("/", orderRoutes);
  app.route("/", paymentRoutes);
  app.route("/", newsletterRoutes);
  app.route("/", stockAlertRoutes);
  app.route("/", analyticsRoutes);
  app.route("/", reviewRoutes);
  app.route("/", pagesRoutes);
  app.route("/", feedRoutes);
  app.route("/", cronRoutes);
  // Signed-in customers only.
  app.use("/me", requireUser);
  app.use("/me/*", requireUser);
  app.route("/", meRoutes);
  // Everything under /admin needs a valid token with role "admin".
  app.use("/admin/*", requireAdmin);
  app.use("/admin/*", requirePermission);
  app.use("/admin/*", refreshStorefront);
  app.route("/", adminRoutes);
  app.route("/", adminOrderRoutes);
  app.route("/", adminCatalogRoutes);
  app.route("/", adminStoreRoutes);
  app.route("/", adminProfitRoutes);
  app.route("/", adminStoreSalesRoutes);
  app.route("/", adminAdsRoutes);
  app.route("/", adminCustomerRoutes);
  app.route("/", adminTeamRoutes);
  app.route("/", adminDeliveryRoutes);
  app.route("/", adminHomeRoutes);
  app.route("/", adminPagesRoutes);
  app.route("/", adminSizeGuideRoutes);
  app.route("/", adminTrackingRoutes);
  app.route("/", adminPushRoutes);
  app.route("/", adminTermRoutes);
  app.route("/", adminStockAlertRoutes);
  app.route("/", adminAnalyticsRoutes);
  app.route("/", adminReviewRoutes);
  app.openAPIRegistry.registerComponent("securitySchemes", "bearerAuth", { type: "http", scheme: "bearer", bearerFormat: "JWT" });

  // The document is the same for the life of the process: build it once (it takes ~100 ms of CPU, too much for a
  // Cloudflare Worker per request).
  let openapiDoc: ReturnType<typeof app.getOpenAPI31Document> | undefined;
  app.get("/openapi.json", (c) => c.json((openapiDoc ??= app.getOpenAPI31Document(OPENAPI_INFO))));

  app.notFound((c) => c.json(errorBody("not_found", "Route not found"), 404));
  app.onError(handleError);

  return app;
}

export const app = createApp();
export default app;
