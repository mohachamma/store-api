import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { META_PIXEL_ID, PLATFORMS, PURCHASE_MOMENTS, TIKTOK_PIXEL_ID, getTracking, sendTest, serverToken, type TrackingSettings } from "../lib/ad-events.js";
import { ApiError, ErrorSchema } from "../lib/errors.js";
import { OptionalI18nSchema } from "../lib/i18n.js";
import type { AppEnv } from "../lib/types.js";

const json = <T extends z.ZodTypeAny>(schema: T, description: string) => ({ description, content: { "application/json": { schema } } });
const body = <T extends z.ZodTypeAny>(schema: T) => ({ required: true, content: { "application/json": { schema } } });
const errors = { 401: json(ErrorSchema, "Missing or invalid token"), 403: json(ErrorSchema, "Not an admin"), 422: json(ErrorSchema, "Invalid input") };
const security = [{ bearerAuth: [] }];

export const adminTrackingRoutes = new OpenAPIHono<AppEnv>();

const PixelOut = z.object({
  enabled: z.boolean(),
  pixelId: z.string(),
  testEventCode: z.string(),
  /** The server access token is set in the hosting env (META_CAPI_TOKEN / TIKTOK_EVENTS_TOKEN). Without it only the browser pixel works. */
  serverReady: z.boolean(),
});
const AdminTracking = z
  .object({
    meta: PixelOut,
    tiktok: PixelOut,
    /** When the purchase is counted: order placed, order confirmed by the owner (recommended for cash on delivery), or parcel delivered. */
    purchaseOn: z.enum(PURCHASE_MOMENTS),
    consent: z.object({ required: z.boolean(), text: OptionalI18nSchema }),
  })
  .openapi("AdminTracking");

const PixelIn = (re: RegExp, example: string) =>
  z.object({
    enabled: z.boolean(),
    pixelId: z.string().trim().max(40).refine((v) => v === "" || re.test(v), `Looks like ${example}`),
    testEventCode: z.string().trim().max(40).regex(/^[A-Za-z0-9_-]*$/, "Letters and digits only").default(""),
  });
const TrackingInput = z
  .object({
    meta: PixelIn(META_PIXEL_ID, "1234567890123456"),
    tiktok: PixelIn(TIKTOK_PIXEL_ID, "C1A2B3C4D5E6F7G8H9I0"),
    purchaseOn: z.enum(PURCHASE_MOMENTS),
    consent: z.object({ required: z.boolean(), text: OptionalI18nSchema.default({ ar: "", fr: "", en: "" }) }),
  })
  .superRefine((t, ctx) => {
    for (const p of PLATFORMS) if (t[p].enabled && !t[p].pixelId) ctx.addIssue({ code: "custom", path: [p, "pixelId"], message: "Enter the pixel ID first" });
  })
  .openapi("TrackingInput");

const out = (t: TrackingSettings) => ({
  meta: { ...t.meta, serverReady: !!serverToken("meta") },
  tiktok: { ...t.tiktok, serverReady: !!serverToken("tiktok") },
  purchaseOn: t.purchaseOn,
  consent: t.consent,
});

adminTrackingRoutes.openapi(
  createRoute({ method: "get", path: "/admin/tracking", tags: ["Admin"], security, summary: "Meta / TikTok pixels, when a purchase counts, and the ad-cookies bar", responses: { 200: json(AdminTracking, "OK"), ...errors } }),
  async (c) => c.json(out(await getTracking(c.get("db"))), 200),
);
adminTrackingRoutes.openapi(
  createRoute({ method: "put", path: "/admin/tracking", tags: ["Admin"], security, summary: "Save the pixels settings (the storefront loads the pixels at once)", request: { body: body(TrackingInput) }, responses: { 200: json(AdminTracking, "Saved"), ...errors } }),
  async (c) => {
    const b = c.req.valid("json");
    const db = c.get("db");
    await db.query(
      `insert into public.site_settings (key, value) values ('tracking', $1::jsonb) on conflict (key) do update set value = excluded.value`,
      [JSON.stringify(b)],
    );
    return c.json(out(await getTracking(db)), 200);
  },
);
adminTrackingRoutes.openapi(
  createRoute({
    method: "post",
    path: "/admin/tracking/test",
    tags: ["Admin"],
    security,
    summary: "Send one test purchase (1000 DZD) to Meta or TikTok through the server API, to check the setup. Use it with the platform's test code so it does not count.",
    request: { body: body(z.object({ platform: z.enum(PLATFORMS) })) },
    responses: { 200: json(z.object({ ok: z.boolean(), error: z.string().nullable() }).openapi("TrackingTestResult"), "Result"), ...errors },
  }),
  async (c) => {
    const { platform } = c.req.valid("json");
    const t = await getTracking(c.get("db"));
    if (!t[platform].testEventCode) throw new ApiError(422, "test_code_required", "Enter the test event code from the platform's Test events screen first, so the test does not count as a real sale");
    const r = await sendTest(t, platform);
    return c.json({ ok: r.ok, error: r.ok ? null : r.error }, 200);
  },
);
