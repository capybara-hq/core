// The login state as the start gate and the admin view read it (split mode). A leaf module:
// pure functions and one read, no Nest.

import type { Selectable } from "kysely";
import type { ExtensionDbLoginsTable, KernelSchemaDb } from "../db/kernel-schema.js";

/** The replica status reason of an extension the start gate keeps off. */
export const DB_LOGIN_STATUS_REASON = "db_login";

/** The replica status note of an extension whose `28P01` recovery is past its bound here. */
export const DB_LOGIN_DEGRADED =
  "db_login_degraded: The database login was refused and the recovery bound is reached on this replica";

/** The login row columns the gate and the admin view read (never a password or a login name). */
export type ExtensionDbLoginState = Pick<
  Selectable<ExtensionDbLoginsTable>,
  "desired" | "state" | "error_code" | "generation" | "provisioned_at"
>;

/** Reads one extension's login state (deployment-wide table: no org scope). */
export function readExtensionDbLoginState(
  db: KernelSchemaDb,
  name: string,
): Promise<ExtensionDbLoginState | undefined> {
  return db
    .selectFrom("extension_db_logins")
    .select(["desired", "state", "error_code", "generation", "provisioned_at"])
    .where("name", "=", name)
    .executeTakeFirst();
}

/** Reads the login state of several extensions at once, by name. */
export async function readExtensionDbLoginStates(
  db: KernelSchemaDb,
  names: readonly string[],
): Promise<Map<string, ExtensionDbLoginState>> {
  if (names.length === 0) return new Map();
  const rows = await db
    .selectFrom("extension_db_logins")
    .select(["name", "desired", "state", "error_code", "generation", "provisioned_at"])
    .where("name", "in", [...names])
    .execute();
  return new Map(rows.map(({ name, ...state }) => [name, state]));
}

/** What the start gate writes for an extension it keeps off. */
export interface DbLoginPgUpstreamRefusal {
  state: "pending" | "failed";
  reason: typeof DB_LOGIN_STATUS_REASON;
  /** `<state>` or `<state>: <error_code>` (the admin page shows the cause). */
  detail: string;
}

/**
 * The start gate (split mode): only a login desired `active` and `ready` lets the extension
 * start; anything else keeps it off with the cause. A failed login is `failed`, every other
 * not-ready state `pending` (no row yet, provisioning, disabled, purging).
 */
export function dbLoginGate(
  row: ExtensionDbLoginState | undefined,
): DbLoginPgUpstreamRefusal | undefined {
  if (row?.desired === "active" && row.state === "ready") return undefined;
  if (!row) return { state: "pending", reason: DB_LOGIN_STATUS_REASON, detail: "pending" };
  const state = row.desired !== "active" && row.state === "ready" ? row.desired : row.state;
  return {
    state: row.state === "failed" ? "failed" : "pending",
    reason: DB_LOGIN_STATUS_REASON,
    detail: row.error_code ? `${state}: ${row.error_code}` : state,
  };
}

/**
 * The isolated tier's split-mode refusal (an error carrying `code: "isolated_auth"`) surfaces
 * through the same state as the start gate: `failed: isolated_auth`. Matched by its code only,
 * so the refusal can go away without touching this mapping.
 */
export function dbLoginFailureOf(error: unknown): DbLoginPgUpstreamRefusal | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  if ((error as { code?: unknown }).code !== "isolated_auth") return undefined;
  return { state: "failed", reason: DB_LOGIN_STATUS_REASON, detail: "failed: isolated_auth" };
}
