import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { resetEnvCache } from "../src/env.js";
import { createTestDb } from "./helpers/db.js";

let app: ReturnType<typeof createApp>;
let pg: Awaited<ReturnType<typeof createTestDb>>["pg"];

beforeAll(async () => {
  resetEnvCache();
  const t = await createTestDb();
  pg = t.pg;
  app = createApp({ db: t.db });
}, 60_000);
afterAll(() => pg.close());

describe("timing", () => {
  it("every answer says where the time went", async () => {
    const res = await app.request("/catalog/site");
    expect(res.headers.get("server-timing")).toMatch(/total;dur=\d+, db;dur=\d+/);
  });
});
