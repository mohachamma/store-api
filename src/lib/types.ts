import type { AdminDirectory } from "./admins.js";
import type { PasswordChecker } from "./pwned.js";
import type { Db } from "./db.js";
import type { DeliveryProvider } from "./delivery/types.js";
import type { PaymentProvider } from "./payments/types.js";
import type { Permission } from "./permissions.js";

/** Where uploaded images go (Cloudflare R2 in production, a fake in tests). */
export interface ImageStorage {
  upload(path: string, bytes: Uint8Array, contentType: string): Promise<void>;
}

/** Hono context shared by all routes. */
export type AppEnv = { Variables: { db: Db; storage: ImageStorage; delivery: Record<string, DeliveryProvider>; payment: PaymentProvider; admins: AdminDirectory; passwords: PasswordChecker; adminId?: string; perms?: ReadonlySet<Permission>; userId?: string; userEmail?: string } };
