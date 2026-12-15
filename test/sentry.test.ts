import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as Sentry from "@sentry/node";
import { createApp } from "../src/app.js";
import { resetEnvCache } from "../src/env.js";
import { ApiError } from "../src/lib/errors.js";
import { cronCheckIn, initSentry, scrubEvent, scrubText, stripQuery } from "../src/lib/sentry.js";

const sent: string[] = [];

beforeAll(() => {
  process.env.WEB_ORIGIN = "https://shop.example";
  process.env.ADMIN_ORIGIN = "https://admin.example";
  resetEnvCache();
  initSentry({
    dsn: "https://public@o1.ingest.de.sentry.io/1",
    tracesSampleRate: 1,
    transport: () => ({
      send: async (envelope) => {
        sent.push(JSON.stringify(envelope));
        return {};
      },
      flush: async () => true,
    }),
  });
});

afterAll(async () => {
  await Sentry.close();
});

describe("sentry privacy", () => {
  it("masks phone numbers and emails, drops query strings", () => {
    expect(scrubText("call 0555 12 34 56 or +213555123456, mail ali@mail.dz")).toBe("call [number] or [number], mail [email]");
    expect(scrubText("order #10042 failed")).toBe("order #10042 failed");
    expect(stripQuery("https://api.example/orders/10042?token=abc#x")).toBe("https://api.example/orders/10042");
  });

  it("keeps only the method and path of the request", () => {
    const e = scrubEvent({
      type: undefined,
      user: { ip_address: "1.2.3.4" },
      request: { method: "GET", url: "https://api.example/orders/1?token=abc", headers: { cookie: "s=1" }, query_string: "token=abc", data: "{}" },
    });
    expect(e.user).toBeUndefined();
    expect(e.request).toEqual({ method: "GET", url: "https://api.example/orders/1" });
  });

  it("reports a crash without personal data, and never a client error", async () => {
    const app = createApp();
    // Built at runtime so the values are not in this file's source (stack frames carry source lines).
    const phone = ["0555", "123456"].join("");
    const email = ["ali", "mail.dz"].join("@");
    app.get("/boom", () => {
      throw new Error(`insert failed for ${phone} / ${email}`);
    });
    app.get("/client", () => {
      throw new ApiError(409, "conflict", "nope");
    });
    expect((await app.request("/client")).status).toBe(409);
    await Sentry.flush(1000);
    expect(sent.filter((s) => s.includes('"exception"'))).toHaveLength(0);

    const res = await app.request("/boom?token=SECRET_TOKEN", { headers: { cookie: "session=SECRET_COOKIE", "x-client-ip": "9.9.9.9" } });
    expect(res.status).toBe(500);
    await Sentry.flush(1000);
    const all = sent.join("\n");
    expect(all).toContain("insert failed for [number] / [email]");
    for (const secret of ["SECRET_TOKEN", "SECRET_COOKIE", "9.9.9.9", "0555123456", "ali@mail.dz"]) expect(all).not.toContain(secret);
  });
});

describe("sentry spans", () => {
  it("sends route timings without the query string", async () => {
    sent.length = 0;
    const app = createApp();
    await app.request("/health?token=SPAN_SECRET");
    await new Promise((r) => setTimeout(r, 50));
    await Sentry.flush(2000);
    const all = sent.join("\n");
    expect(all).toContain('"type":"span"');
    expect(all).not.toContain("SPAN_SECRET");
    expect(all).toContain("GET /health");
  });
});

describe("sentry cron check-ins", () => {
  it("reports a run in progress then ok, and an error when the job fails", async () => {
    sent.length = 0;
    expect(await cronCheckIn("daily-cleanup", async () => 42)).toBe(42);
    await expect(cronCheckIn("daily-cleanup", async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    await Sentry.flush(2000);
    const checkIns = sent.filter((e) => e.includes('"type":"check_in"')).join("\n");
    expect(checkIns).toContain('"monitor_slug":"daily-cleanup"');
    expect(checkIns).toContain('"status":"in_progress"');
    expect(checkIns).toContain('"status":"ok"');
    expect(checkIns).toContain('"status":"error"');
  });
});
