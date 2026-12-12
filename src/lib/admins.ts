import { getSupabaseAdmin } from "./supabase.js";
import { ApiError } from "./errors.js";

export interface AdminUser {
  id: string;
  email: string;
  createdAt: string | null;
  lastSignInAt: string | null;
}

/** Who may open the dashboard. The accounts live in Supabase Auth (role in `app_metadata.role`); tests and the local stack use a fake. */
export interface AdminDirectory {
  list(): Promise<AdminUser[]>;
  /** Makes the person an admin: an invitation email for a new account, or a promotion of an existing one. */
  invite(email: string): Promise<AdminUser>;
  /** A new admin account with the password the owner chose (no email is sent). 409 `email_taken` when the email already has an account. */
  create(email: string, password: string): Promise<AdminUser>;
  /** Sets a member's password (the owner hands it over himself). 422 `weak_password` when the auth service refuses it. */
  setPassword(id: string, password: string): Promise<void>;
  /** Back to a normal customer account (the account itself is never deleted). */
  demote(id: string): Promise<void>;
  /** Deletes a customer's sign-in account for good (an account that is already gone counts as deleted). */
  deleteAccount(id: string): Promise<void>;
}

const toUser = (u: { id: string; email?: string; created_at?: string; last_sign_in_at?: string }): AdminUser => ({
  id: u.id,
  email: u.email ?? "",
  createdAt: u.created_at ?? null,
  lastSignInAt: u.last_sign_in_at ?? null,
});

export function supabaseAdmins(): AdminDirectory {
  const auth = () => getSupabaseAdmin().auth.admin;
  async function all() {
    const out: ReturnType<typeof toUser>[] = [];
    for (let page = 1; page <= 20; page++) {
      const { data, error } = await auth().listUsers({ page, perPage: 200 });
      if (error) throw new ApiError(502, "auth_unavailable", "Could not read the accounts");
      const admins = data.users.filter((u) => (u.app_metadata as { role?: string } | undefined)?.role === "admin");
      out.push(...admins.map(toUser));
      if (data.users.length < 200) break;
    }
    return out;
  }
  return {
    list: all,
    async invite(email) {
      const invited = await auth().inviteUserByEmail(email);
      let user = invited.data.user;
      if (invited.error || !user) {
        // The person already has an account: find it and promote it.
        for (let page = 1; page <= 20 && !user; page++) {
          const { data } = await auth().listUsers({ page, perPage: 200 });
          user = data.users.find((u) => u.email?.toLowerCase() === email.toLowerCase()) ?? null;
          if (data.users.length < 200) break;
        }
        if (!user) throw new ApiError(502, "auth_unavailable", "Could not invite this email");
      }
      const { data, error } = await auth().updateUserById(user.id, { app_metadata: { role: "admin" } });
      if (error || !data.user) throw new ApiError(502, "auth_unavailable", "Could not give the admin role");
      return toUser(data.user);
    },
    async create(email, password) {
      const { data, error } = await auth().createUser({ email, password, email_confirm: true, app_metadata: { role: "admin" } });
      if (error?.code === "email_exists" || error?.code === "user_already_exists") throw new ApiError(409, "email_taken", "This email already has an account");
      if (error?.code === "weak_password") throw new ApiError(422, "weak_password", "This password is too weak");
      if (error || !data.user) throw new ApiError(502, "auth_unavailable", "Could not create the account");
      return toUser(data.user);
    },
    async setPassword(id, password) {
      const { error } = await auth().updateUserById(id, { password });
      if (error?.code === "weak_password" || error?.code === "same_password") throw new ApiError(422, "weak_password", "This password cannot be used");
      if (error) throw new ApiError(502, "auth_unavailable", "Could not change the password");
    },
    async demote(id) {
      const { error } = await auth().updateUserById(id, { app_metadata: { role: "customer" } });
      if (error) throw new ApiError(502, "auth_unavailable", "Could not remove the admin role");
    },
    async deleteAccount(id) {
      const { error } = await auth().deleteUser(id);
      if (error && error.status !== 404 && error.code !== "user_not_found") throw new ApiError(502, "auth_unavailable", "Could not delete the account");
    },
  };
}
