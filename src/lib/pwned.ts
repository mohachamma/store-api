import { createHash } from "node:crypto";
import { ApiError } from "./errors.js";

/**
 * Says whether a password appears in known data leaks, so customers and team members cannot pick one that attackers
 * already try everywhere ("credential stuffing"). null = could not check (the service did not answer).
 */
export interface PasswordChecker {
  isLeaked(password: string): Promise<boolean | null>;
}

/**
 * Have I Been Pwned "Pwned Passwords" range API (free, no key). k-anonymity: only the first 5 characters of the
 * password's SHA-1 leave this server; the service answers with every leaked hash that starts with them (padded with
 * fake entries so the answer size reveals nothing) and the comparison happens here. The password itself, and even its
 * full hash, are never sent or logged.
 */
export function hibpPasswords(base = "https://api.pwnedpasswords.com", timeoutMs = 3000): PasswordChecker {
  return {
    async isLeaked(password) {
      const hash = createHash("sha1").update(password, "utf8").digest("hex").toUpperCase();
      const prefix = hash.slice(0, 5);
      const suffix = hash.slice(5);
      try {
        const res = await fetch(`${base.replace(/\/$/, "")}/range/${prefix}`, {
          headers: { "Add-Padding": "true", "User-Agent": "store-api-password-check" },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) return null;
        for (const line of (await res.text()).split("\n")) {
          const [s, n] = line.trim().split(":");
          // padding lines carry a count of 0
          if (s === suffix && Number(n) > 0) return true;
        }
        return false;
      } catch {
        return null;
      }
    },
  };
}

/** Used in tests and when the check is switched off: every password passes. */
export const noPasswordCheck: PasswordChecker = { isLeaked: async () => false };

/**
 * Refuses a leaked password with 422 `pwned_password`. When the service cannot be reached the password is accepted
 * (sign-ups and resets never depend on an outside service); the length rules still apply.
 */
export async function refuseLeakedPassword(checker: PasswordChecker, password: string): Promise<void> {
  const leaked = await checker.isLeaked(password);
  if (leaked === null) console.warn("password leak check unavailable; password accepted");
  if (leaked) throw new ApiError(422, "pwned_password", "This password appeared in a data leak on another site. Choose another one.");
}
