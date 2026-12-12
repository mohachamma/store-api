/** Thrown when an outside service (delivery company, payment provider) does not answer in time. */
export class TimeoutError extends Error {
  override name = "TimeoutError";
}

/** Resolves like `p`, or rejects with TimeoutError after `ms` (the call itself may still finish in the background). */
export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(`No answer after ${ms} ms`)), ms);
  });
  return Promise.race([p, limit]).finally(() => clearTimeout(timer));
}

/** How long we wait for outside services before giving up (well under the hosting's function limit). */
export const OUTSIDE_TIMEOUT_MS = 15_000;
