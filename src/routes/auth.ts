import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { getEnv } from "../env.js";
import { verifyToken } from "../lib/auth.js";
import { ApiError, ErrorSchema } from "../lib/errors.js";
import { limitIp } from "../lib/fingerprint.js";
import { hit, LIMITS } from "../lib/rate-limit.js";
import { refuseLeakedPassword } from "../lib/pwned.js";
import type { AppEnv } from "../lib/types.js";

const LoginBody = z.object({ email: z.string().email().max(200), password: z.string().min(1).max(200) }).openapi("LoginBody");
const LoginResult = z
  .object({
    accessToken: z.string(),
    /** Seconds until the token expires. */
    expiresIn: z.number().int(),
    user: z.object({ id: z.string(), email: z.string(), role: z.enum(["admin", "customer"]) }),
  })
  .openapi("LoginResult");

export const authRoutes = new OpenAPIHono<AppEnv>();

/**
 * Password login through Supabase Auth. The role comes from the user's app_metadata
 * (set only by the project owner / the API); the dashboard refuses anyone who is not "admin".
 */
authRoutes.openapi(
  createRoute({
    method: "post",
    path: "/auth/login",
    tags: ["Auth"],
    summary: "Sign in with email and password",
    request: { body: { required: true, content: { "application/json": { schema: LoginBody } } } },
    responses: {
      200: { description: "Signed in", content: { "application/json": { schema: LoginResult } } },
      401: { description: "Wrong email or password", content: { "application/json": { schema: ErrorSchema } } },
      429: { description: "Too many attempts", content: { "application/json": { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const { email, password } = c.req.valid("json");
    await hit(c.get("db"), LIMITS.login(email, limitIp(c.req.raw.headers)));
    const { SUPABASE_URL, SUPABASE_ANON_KEY } = getEnv();
    if (!SUPABASE_URL || !SUPABASE_ANON_KEY) throw new ApiError(503, "service_unavailable", "Authentication is not configured");

    const res = await fetch(`${SUPABASE_URL.replace(/\/$/, "")}/auth/v1/token?grant_type=password`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: SUPABASE_ANON_KEY },
      body: JSON.stringify({ email, password }),
    });
    if (res.status === 400 || res.status === 401 || res.status === 422) throw new ApiError(401, "invalid_credentials", "Wrong email or password");
    if (!res.ok) throw new ApiError(502, "auth_unavailable", "Authentication service error");

    const body = (await res.json()) as { access_token: string; expires_in: number; user: { id: string; email: string; app_metadata?: { role?: string } } };
    const role = body.user.app_metadata?.role === "admin" ? ("admin" as const) : ("customer" as const);
    return c.json({ accessToken: body.access_token, expiresIn: body.expires_in, user: { id: body.user.id, email: body.user.email, role } }, 200);
  },
);

const RegisterBody = z
  .object({
    email: z.string().email().max(200),
    password: z.string().min(8).max(200),
    name: z.string().trim().min(2).max(80).optional(),
    /** Language of the storefront page the confirmation link opens (`/{locale}/account/confirmed`). */
    locale: z.enum(["ar", "fr", "en"]).optional(),
  })
  .openapi("RegisterBody");
const RegisterResult = z
  .object({
    /** True when the email must be confirmed (link sent by Supabase) before the first sign-in. */
    confirmationRequired: z.boolean(),
    session: z.union([LoginResult, z.null()]),
  })
  .openapi("RegisterResult");

authRoutes.openapi(
  createRoute({
    method: "post",
    path: "/auth/register",
    tags: ["Auth"],
    summary: "Create a customer account (role is always \"customer\")",
    request: { body: { required: true, content: { "application/json": { schema: RegisterBody } } } },
    responses: {
      200: { description: "Account created", content: { "application/json": { schema: RegisterResult } } },
      409: { description: "Email already registered", content: { "application/json": { schema: ErrorSchema } } },
      422: { description: "Invalid input; `pwned_password` when the password appeared in a known data leak", content: { "application/json": { schema: ErrorSchema } } },
      429: { description: "Too many sign-ups from this connection", content: { "application/json": { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const { email, password, name, locale } = c.req.valid("json");
    await hit(c.get("db"), LIMITS.register(limitIp(c.req.raw.headers)));
    await refuseLeakedPassword(c.get("passwords"), password);
    const { SUPABASE_URL, SUPABASE_ANON_KEY, WEB_ORIGIN } = getEnv();
    if (!SUPABASE_URL || !SUPABASE_ANON_KEY) throw new ApiError(503, "service_unavailable", "Authentication is not configured");
    const url = new URL(`${SUPABASE_URL.replace(/\/$/, "")}/auth/v1/signup`);
    // The confirmation email opens the storefront page that signs the new customer in (not the bare home page).
    if (WEB_ORIGIN[0]) url.searchParams.set("redirect_to", `${WEB_ORIGIN[0]}/${locale ?? "ar"}/account/confirmed`);
    // `data` only fills user_metadata: nobody can give themselves the admin role by registering.
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: SUPABASE_ANON_KEY },
      body: JSON.stringify({ email, password, data: name ? { full_name: name } : {} }),
    });
    if (res.status === 422 || res.status === 400) {
      const e = (await res.json().catch(() => ({}))) as { error_code?: string; msg?: string };
      if (e.error_code === "user_already_exists" || /already/i.test(e.msg ?? "")) throw new ApiError(409, "email_taken", "This email is already registered");
      throw new ApiError(422, "weak_password", "Choose a stronger password");
    }
    if (!res.ok) throw new ApiError(502, "auth_unavailable", "Authentication service error");
    const body = (await res.json()) as { access_token?: string; expires_in?: number; user?: { id: string; email: string } };
    if (!body.access_token || !body.user) return c.json({ confirmationRequired: true, session: null }, 200);
    return c.json(
      { confirmationRequired: false, session: { accessToken: body.access_token, expiresIn: body.expires_in ?? 3600, user: { id: body.user.id, email: body.user.email, role: "customer" as const } } },
      200,
    );
  },
);

/**
 * The confirmation link opens the storefront with a fresh session after "#"; the storefront hands the access token
 * here to turn it into its usual sign-in (checked like any token, role read from the token itself).
 */
authRoutes.openapi(
  createRoute({
    method: "post",
    path: "/auth/session",
    tags: ["Auth"],
    summary: "Turn the session from an email link (sign-up confirmation) into a sign-in",
    request: { body: { required: true, content: { "application/json": { schema: z.object({ accessToken: z.string().min(20).max(4000) }).openapi("SessionBody") } } } },
    responses: {
      200: { description: "Signed in", content: { "application/json": { schema: LoginResult } } },
      401: { description: "The link expired or was already used", content: { "application/json": { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const { accessToken } = c.req.valid("json");
    const claims = await verifyToken(accessToken).catch((e: unknown) => {
      if (e instanceof ApiError && e.status === 401) throw new ApiError(401, "invalid_link", "This link expired or was already used.");
      throw e;
    });
    if (!claims.sub || !claims.email) throw new ApiError(401, "invalid_link", "This link expired or was already used.");
    const role = claims.app_metadata?.role === "admin" ? ("admin" as const) : ("customer" as const);
    const expiresIn = Math.max(60, (claims.exp ?? 0) - Math.floor(Date.now() / 1000));
    return c.json({ accessToken, expiresIn, user: { id: claims.sub, email: claims.email, role } }, 200);
  },
);

const Ok = z.object({ ok: z.literal(true) }).openapi("AuthOk");

/**
 * "Forgot my password": Supabase emails a link that opens our own page (storefront or dashboard) with a one-time
 * recovery session in the address. Same answer whether or not the email has an account, so nobody can test emails here.
 * The page addresses must be in Supabase → Authentication → URL Configuration → Redirect URLs.
 */
authRoutes.openapi(
  createRoute({
    method: "post",
    path: "/auth/forgot-password",
    tags: ["Auth"],
    summary: "Email a password-reset link (always the same answer)",
    request: {
      body: {
        required: true,
        content: {
          "application/json": {
            schema: z
              .object({
                email: z.string().trim().toLowerCase().email().max(200),
                locale: z.enum(["ar", "fr", "en"]).default("ar"),
                /** Which app the link opens: the storefront's account page or the dashboard's. */
                app: z.enum(["store", "admin"]).default("store"),
              })
              .openapi("ForgotPasswordBody"),
          },
        },
      },
    },
    responses: {
      200: { description: "Sent if the account exists", content: { "application/json": { schema: Ok } } },
      429: { description: "Too many requests", content: { "application/json": { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const { email, locale, app } = c.req.valid("json");
    const env = getEnv();
    if (!env.SUPABASE_URL || !env.SUPABASE_ANON_KEY) throw new ApiError(503, "service_unavailable", "Authentication is not configured");
    await hit(c.get("db"), LIMITS.forgot(email, limitIp(c.req.raw.headers)));
    const origin = (app === "admin" ? env.ADMIN_ORIGIN : env.WEB_ORIGIN)[0];
    if (!origin) throw new ApiError(503, "service_unavailable", "The app address is not configured");
    const redirect = app === "admin" ? `${origin}/reset-password` : `${origin}/${locale}/account/reset`;
    const url = new URL(`${env.SUPABASE_URL.replace(/\/$/, "")}/auth/v1/recover`);
    url.searchParams.set("redirect_to", redirect);
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", apikey: env.SUPABASE_ANON_KEY }, body: JSON.stringify({ email }) });
    // Supabase's own email limit (429) is the only failure we report: unknown emails answer like known ones.
    if (res.status === 429) throw new ApiError(429, "rate_limited", "Too many emails were sent. Please try again later.");
    if (res.status >= 500) throw new ApiError(502, "auth_unavailable", "Authentication service error");
    return c.json({ ok: true as const }, 200);
  },
);

authRoutes.openapi(
  createRoute({
    method: "post",
    path: "/auth/reset-password",
    tags: ["Auth"],
    summary: "Choose a new password with the recovery session from the emailed link; then sign in with it",
    request: {
      body: {
        required: true,
        content: { "application/json": { schema: z.object({ accessToken: z.string().min(20).max(4000), password: z.string().min(8).max(72) }).openapi("ResetPasswordBody") } },
      },
    },
    responses: {
      200: { description: "Password changed", content: { "application/json": { schema: z.object({ ok: z.literal(true), email: z.string() }).openapi("ResetPasswordResult") } } },
      401: { description: "The link expired or was already used", content: { "application/json": { schema: ErrorSchema } } },
      422: { description: "Password refused (`weak_password`, or `pwned_password` when it appeared in a known data leak)", content: { "application/json": { schema: ErrorSchema } } },
      429: { description: "Too many attempts", content: { "application/json": { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const { accessToken, password } = c.req.valid("json");
    const env = getEnv();
    if (!env.SUPABASE_URL || !env.SUPABASE_ANON_KEY) throw new ApiError(503, "service_unavailable", "Authentication is not configured");
    await hit(c.get("db"), LIMITS.reset(limitIp(c.req.raw.headers)));
    await refuseLeakedPassword(c.get("passwords"), password);
    const res = await fetch(`${env.SUPABASE_URL.replace(/\/$/, "")}/auth/v1/user`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ password }),
    });
    if (res.status === 401 || res.status === 403) throw new ApiError(401, "invalid_link", "This link expired or was already used. Ask for a new one.");
    if (res.status === 400 || res.status === 422) throw new ApiError(422, "weak_password", "Choose another password");
    if (!res.ok) throw new ApiError(502, "auth_unavailable", "Authentication service error");
    const user = (await res.json()) as { email?: string };
    return c.json({ ok: true as const, email: user.email ?? "" }, 200);
  },
);
