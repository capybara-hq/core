import type { Selectable } from "kysely";
import type { AccountsTable } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import type { AccountAvatar } from "./account-avatar.js";
import { normalizeLogin, validatePassword } from "./login.js";
import { hashPassword } from "./passwords.js";

export interface Account {
  id: string;
  displayName: string;
  email: string | null;
  status: "active" | "disabled";
  isSuperAdmin: boolean;
  /**
   * The account signed in with a generated initial password and must set its own before anything
   * else (Platform tool spec §14.5 item 2): the auth guard refuses every other route until then.
   */
  mustChangePassword: boolean;
  createdAt: Date;
}

/** Account fields a super admin may update. */
export type AccountPatch = {
  displayName?: string;
  status?: "active" | "disabled";
  isSuperAdmin?: boolean;
};

/** The longest display name a profile change may set, in code points (account profile §5.1). */
export const DISPLAY_NAME_MAX_CHARS = 64;

/**
 * The name rule of the two profile PATCH routes: the name is trimmed, and when it differs from
 * the stored (trimmed) one it must have at most {@link DISPLAY_NAME_MAX_CHARS} code points; an
 * unchanged name passes even when an older one is longer. Returns the trimmed name.
 */
export function checkDisplayNameChange(stored: string, next: string): string {
  const name = next.trim();
  if (name !== stored.trim() && [...name].length > DISPLAY_NAME_MAX_CHARS) {
    throw new ApiError(
      "account.display_name_too_long",
      `The name has ${[...name].length} characters; at most ${DISPLAY_NAME_MAX_CHARS} are allowed`,
    );
  }
  return name;
}

/** What a person may change on their own profile (`PATCH /me/profile`). */
export type ProfilePatch = { displayName?: string; avatar?: AccountAvatar | null };

/** Columns of `accounts` needed to construct an `Account` (for cross-table selects). */
export const ACCOUNT_COLUMNS = [
  "accounts.id",
  "accounts.display_name",
  "accounts.email",
  "accounts.status",
  "accounts.is_super_admin",
  "accounts.must_change_password",
  "accounts.created_at",
] as const;

export type AccountRow = Pick<
  Selectable<AccountsTable>,
  | "id"
  | "display_name"
  | "email"
  | "status"
  | "is_super_admin"
  | "must_change_password"
  | "created_at"
>;

export function toAccount(r: AccountRow): Account {
  return {
    id: r.id,
    displayName: r.display_name,
    email: r.email,
    status: r.status,
    isSuperAdmin: r.is_super_admin,
    mustChangePassword: r.must_change_password,
    createdAt: r.created_at,
  };
}

/** True only when the `identities` primary key is violated (login already taken); other conflicts rethrow. */
export function isLoginTaken(e: unknown): boolean {
  const err = e as { code?: string; constraint?: string };
  return err.code === "23505" && err.constraint === "identities_pkey";
}

export interface LocalAccountInput {
  login: string;
  password: string;
  displayName: string;
  email?: string;
  superAdmin?: boolean;
  /** The account must set its own password at first sign-in (a generated initial password). */
  mustChangePassword?: boolean;
}

/** Options of `AccountsService.createByAdmin`. */
export interface AdminCreateOptions {
  /** Merged into the `account.created` audit detail (e.g. the Platform tool's `via: "agent"`). */
  auditDetail?: Record<string, unknown>;
  /**
   * Runs in the creation's transaction right after the insert (the generated password is sealed
   * there), so the account and what goes with it commit or roll back together.
   */
  inTransaction?: (account: Account) => Promise<void>;
}

/** Input of the CLI super admin creation. */
export interface SuperAdminInput {
  login: string;
  password: string;
  displayName: string;
  email?: string | undefined;
}

export interface PreparedLocal {
  input: LocalAccountInput;
  login: string;
  passwordHash: string;
}

/**
 * Normalizes the login and validates and hashes the password (no DB access; safe outside a
 * transaction or lock). Skips scrypt when `passwordHash` was already computed by the caller.
 */
export async function prepareLocal(
  input: LocalAccountInput,
  passwordHash?: string,
): Promise<PreparedLocal> {
  const login = normalizeLogin(input.login);
  validatePassword(input.password);
  return { input, login, passwordHash: passwordHash ?? (await hashPassword(input.password)) };
}

export type EnrolledDevice = { id: string; org_id: string };
