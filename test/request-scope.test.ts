import { describe, expect, it } from "vitest";
import { finishScope, requestScope, runLater, type RequestScope } from "../src/lib/request-scope.js";

const newScope = (): RequestScope & { handed: Promise<unknown>[] } => {
  const handed: Promise<unknown>[] = [];
  return { handed, waitUntil: (p) => handed.push(p), pending: [], closers: [], values: new Map() };
};

describe("Workers request scope", () => {
  it("hands background tasks to waitUntil and closes resources only after all of them, also late ones", async () => {
    const scope = newScope();
    const order: string[] = [];
    scope.closers.push(async () => order.push("closed"));
    requestScope.run(scope, () => {
      runLater(
        (async () => {
          await new Promise((r) => setTimeout(r, 20));
          order.push("first");
          // A task started by another task (e.g. a storefront ping after a push) is waited for too.
          runLater((async () => { await new Promise((r) => setTimeout(r, 20)); order.push("second"); })());
        })(),
      );
    });
    expect(scope.handed).toHaveLength(1);
    await requestScope.run(scope, () => finishScope(scope));
    expect(order).toEqual(["first", "second", "closed"]);
  });

  it("never lets a failing background task break the request or the closing", async () => {
    const scope = newScope();
    let closed = false;
    scope.closers.push(async () => { closed = true; });
    requestScope.run(scope, () => runLater(Promise.reject(new Error("boom"))));
    await finishScope(scope);
    expect(closed).toBe(true);
  });

  it("does nothing special outside a Worker", async () => {
    let ran = false;
    runLater((async () => { ran = true; })());
    await Promise.resolve();
    expect(ran).toBe(true);
  });
});
