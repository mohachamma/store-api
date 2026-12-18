import type { AdminDirectory } from "./admins.js";
import type { PasswordChecker } from "./pwned.js";
import type { Db } from "./db.js";
import type { DeliveryProvider } from "./delivery/types.js";
import type { PaymentProvider } from "./payments/types.js";
import type { Permission } from "./permissions.js";
import type { PushSender } from "./push.js";

/** Where uploaded images go (Cloudflare R2 in production, a fake in tests). */
export interface ImageStorage {
  upload(path: string, bytes: Uint8Array, contentType: string): Promise<void>;
}

/** Hono context shared by all routes. */
export type AppEnv = { Variables: { db: Db; storage: ImageStorage; delivery: Record<string, DeliveryProvider>; payment: PaymentProvider; admins: AdminDirectory; passwords: PasswordChecker; push: PushSender; adminId?: string; perms?: ReadonlySet<Permission>; ownerScope?: string; userId?: string; userEmail?: string } };
