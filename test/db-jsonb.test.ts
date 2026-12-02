import { describe, expect, it } from "vitest";
import { jsonbSafe } from "../src/lib/db.js";

describe("jsonbSafe", () => {
  it("asks for text before jsonb on parameters, and leaves everything else alone", () => {
    expect(jsonbSafe("update t set a = $2::jsonb, b = $10::jsonb, c = '{}'::jsonb, d = x::jsonb where id = $1")).toBe(
      "update t set a = $2::text::jsonb, b = $10::text::jsonb, c = '{}'::jsonb, d = x::jsonb where id = $1",
    );
  });
});

import { DbBusyError, guarded } from "../src/lib/db.js";

describe("guarded", () => {
  const never = () => new Promise<never>(() => undefined);

  it("repeats a read once on a fresh pool when the first attempt hangs", async () => {
    let calls = 0;
    let resets = 0;
    const r = await guarded(() => (++calls === 1 ? never() : Promise.resolve("ok")), { ms: 20, retry: true, onTimeout: () => resets++ });
    expect(r).toBe("ok");
    expect(calls).toBe(2);
    expect(resets).toBe(1);
  });

  it("never repeats a write: it resets the pool and answers 503", async () => {
    let calls = 0;
    let resets = 0;
    await expect(guarded(() => (calls++, never()), { ms: 20, retry: false, onTimeout: () => resets++ })).rejects.toBeInstanceOf(DbBusyError);
    expect(calls).toBe(1);
    expect(resets).toBe(1);
  });

  it("passes real errors through untouched", async () => {
    await expect(guarded(() => Promise.reject(new Error("boom")), { ms: 20, retry: true, onTimeout: () => undefined })).rejects.toThrow("boom");
  });
});
