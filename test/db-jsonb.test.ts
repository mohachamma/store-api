import { describe, expect, it } from "vitest";
import { jsonbSafe } from "../src/lib/db.js";

describe("jsonbSafe", () => {
  it("asks for text before jsonb on parameters, and leaves everything else alone", () => {
    expect(jsonbSafe("update t set a = $2::jsonb, b = $10::jsonb, c = '{}'::jsonb, d = x::jsonb where id = $1")).toBe(
      "update t set a = $2::text::jsonb, b = $10::text::jsonb, c = '{}'::jsonb, d = x::jsonb where id = $1",
    );
  });
});
