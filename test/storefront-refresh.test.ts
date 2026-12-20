import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetEnvCache } from "../src/env.js";
import { refreshStorefront } from "../src/lib/storefront-refresh.js";

const calls: { url: string; secret: string | null }[] = [];

beforeEach(() => {
  process.env.WEB_ORIGIN = "https://shop.example/";
  process.env.ADMIN_ORIGIN = "https://admin.example";
  process.env.STOREFRONT_SECRET = "a-shared-secret-123";
  resetEnvCache();
  calls.length = 0;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, secret: new Headers(init.headers).get("x-storefront-secret") });
    return new Response("{}");
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.STOREFRONT_SECRET;
  resetEnvCache();
});

const app = () => {
  const a = new Hono();
  a.use("/admin/*", refreshStorefront as never);
  a.get("/admin/products", (c) => c.json({}));
  a.put("/admin/products/1", (c) => c.json({}));
  a.put("/admin/bad", (c) => c.json({}, 422));
  a.post("/admin/orders/5/status", (c) => c.json({}));
  a.delete("/admin/orders/5", (c) => c.json({}));
  a.post("/admin/orders/5/confirm", (c) => c.json({}));
  return a;
};

describe("refreshStorefront", () => {
  it("tells the storefront after a saved change, with the shared secret", async () => {
    await app().request("/admin/products/1", { method: "PUT" });
    expect(calls).toEqual([{ url: "https://shop.example/api/revalidate", secret: "a-shared-secret-123" }]);
  });

  it("stays quiet for reads, refused saves and areas the storefront does not show", async () => {
    await app().request("/admin/products");
    await app().request("/admin/bad", { method: "PUT" });
    await app().request("/admin/orders/5/confirm", { method: "POST" });
    expect(calls).toEqual([]);
  });

  it("refreshes after order actions that give stock back (status change, delete)", async () => {
    await app().request("/admin/orders/5/status", { method: "POST" });
    await app().request("/admin/orders/5", { method: "DELETE" });
    expect(calls).toHaveLength(2);
  });

  it("does nothing when no secret is configured, and never breaks the save when the storefront is down", async () => {
    delete process.env.STOREFRONT_SECRET;
    resetEnvCache();
    await app().request("/admin/products/1", { method: "PUT" });
    expect(calls).toEqual([]);

    process.env.STOREFRONT_SECRET = "a-shared-secret-123";
    resetEnvCache();
    vi.stubGlobal("fetch", async () => {
      throw new Error("down");
    });
    const res = await app().request("/admin/products/1", { method: "PUT" });
    expect(res.status).toBe(200);
  });
});
