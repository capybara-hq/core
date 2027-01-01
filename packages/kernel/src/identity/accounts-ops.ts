import { randomUUID } from "node:crypto";
import type { ExtensionContext } from "@capybara-hq/plugin-sdk";
import { type Selectable, sql, type Updateable } from "kysely";
import type { AccountsTable } from "../db/kernel-schema.js";
import { oweHostServicesStopOfAccount } from "../device-access/host-service-stop.js";
import { deviceRevokedTopic } from "../dial-in/keys.js";
import { revokeEnrollment } from "../dial-in/revoke-enrollment.js";
import { ApiError } from "../errors.js";
import { afterCommit } from "../infra/database/after-commit.js";
import type { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import type { OutboxService } from "../infra/outbox/outbox.service.js";
import { type HintPublisher, publishConversationState } from "../invalidation/audiences.js";
import { deletePushRegistrationsForSessions } from "../push/registration-cleanup.js";
import type { PermissionCeilingWrites } from "../sandbox/permission-ceiling-writes.js";
import { invalidateServiceNetwork } from "../sandbox/service-network-jobs.js";
import { type AccountView, withAvatarUrl } from "./account-avatar.js";
import {
  type Account,
  type AccountPatch,
  checkDisplayNameChange,
  type EnrolledDevice,
  isLoginTaken,
  type PreparedLocal,
  type ProfilePatch,
  toAccount,
} from "./accounts.types.js";
import { revokePersonalTokens } from "./api-tokens.js";
import { audit } from "./audit.js";

type BusDep = Pick<ExtensionContext["bus"], "publish"> | undefined;
type OutboxDep = Pick<OutboxService, "add">;

/** Revokes locked device machine enrollments across all orgs for an account. Caller holds locks. */
export async function revokeAccountLockedMachines(
  deps: {
    db: KernelDb;
    ceilings: PermissionCeilingWrites;
    outbox: OutboxDep;
    bus: BusDep;
    hints: HintPublisher | undefined;
  },
  accountId: string,
  reason: "password_changed" | "signed_out" | "disabled",
  devices: EnrolledDevice[],
): Promise<void> {
  await asPlatform("Revoke an account's machine credentials in all its orgs", async () => {
    for (const d of devices) {
      const scope = { orgId: d.org_id, deviceId: d.id };
      const machineId = await revokeEnrollment(
        deps.db.db,
        deps.outbox,
        { ...scope, accountId },
        "logout",
        () => deps.ceilings.publishDeviceUnderPlatform(scope),
      );
      if (!machineId) continue;
      await invalidateServiceNetwork(deps.db.db, deps.outbox, d.org_id, d.id);
      await deps.db
        .updateTable("devices")
        .set({ logged_out_at: sql<Date>`now()` })
        .where("org_id", "=", d.org_id)
        .where("id", "=", d.id)
        .execute();
      await audit(deps.db.db, {
        orgId: d.org_id,
        action: "device.machine_revoked",
        target: d.id,
        detail: { accountId, machineId, reason },
      });
      if (deps.hints) publishConversationState(deps.hints, accountId);
      // The Redis-free admin CLI has no bus. Revocation is durable without this hint.
      const bus = deps.bus;
      if (bus)
        afterCommit(() => bus.publish(deviceRevokedTopic(d.id), { machineId, reason: "revoked" }));
    }
    if (devices.length && reason !== "disabled")
      await oweHostServicesStopOfAccount(deps.db.db, deps.outbox, accountId);
  });
}

/** Inserts the account, its local identity and password; a taken login throws `account.login_taken`. */
export async function insertLocalAccount(db: KernelDb, p: PreparedLocal): Promise<Account> {
  const { input, login, passwordHash } = p;
  const id = randomUUID();
  const row = await db
    .insertInto("accounts")
    .values({
      id,
      display_name: input.displayName,
      email: input.email ?? null,
      is_super_admin: input.superAdmin ?? false,
      must_change_password: input.mustChangePassword ?? false,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  try {
    await db
      .insertInto("identities")
      .values({
        source: "local",
        external_id: login,
        account_id: id,
        email: input.email ?? null,
        linked_via: "local",
      })
      .execute();
  } catch (e) {
    if (isLoginTaken(e)) {
      throw new ApiError("account.login_taken", "Login is already taken");
    }
    throw e;
  }
  await db
    .insertInto("local_passwords")
    .values({ account_id: id, password_hash: passwordHash })
    .execute();
  return toAccount(row);
}

/** Writes (or replaces) the local password hash; a missing account throws `account.not_found`. */
export async function writeLocalPassword(
  db: KernelDb,
  accountId: string,
  passwordHash: string,
): Promise<void> {
  const exists = await db
    .selectFrom("accounts")
    .select("id")
    .where("id", "=", accountId)
    .executeTakeFirst();
  if (!exists) throw new ApiError("account.not_found", "Account not found");
  await db
    .insertInto("local_passwords")
    .values({ account_id: accountId, password_hash: passwordHash })
    .onConflict((oc) =>
      oc.column("account_id").doUpdateSet({ password_hash: passwordHash, updated_at: new Date() }),
    )
    .execute();
}

/** Updates an account's own profile inside the caller's transaction. */
export async function updateAccountProfile(
  db: KernelDb,
  accountId: string,
  patch: ProfilePatch,
  actorTokenId: string | undefined,
  opts: { bindAvatar?: (uploadId: string | null) => Promise<void> },
): Promise<AccountView> {
  const before = await db
    .selectFrom("accounts")
    .selectAll()
    .where("id", "=", accountId)
    .forUpdate()
    .executeTakeFirst();
  if (!before) throw new ApiError("account.not_found", "Account not found");
  if (patch.displayName === undefined && patch.avatar === undefined) {
    return withAvatarUrl(db.db, toAccount(before));
  }
  const values: Updateable<AccountsTable> = { updated_at: new Date() };
  const detail: Record<string, unknown> = {};
  if (patch.displayName !== undefined) {
    values.display_name = checkDisplayNameChange(before.display_name, patch.displayName);
    detail.displayName = values.display_name;
  }
  if (patch.avatar !== undefined) {
    if (!opts.bindAvatar) throw new Error("updateProfile: an avatar change needs bindAvatar");
    await opts.bindAvatar(patch.avatar?.uploadId ?? null);
    values.avatar = patch.avatar === null ? null : JSON.stringify(patch.avatar);
    detail.avatar = patch.avatar === null ? "removed" : "upload";
  }
  const row = await db
    .updateTable("accounts")
    .set(values)
    .where("id", "=", accountId)
    .returningAll()
    .executeTakeFirstOrThrow();
  await audit(db.db, {
    actorAccountId: accountId,
    ...(actorTokenId !== undefined && { actorTokenId }),
    action: "account.profile_updated",
    target: accountId,
    detail,
  });
  return withAvatarUrl(db.db, toAccount(row));
}

/**
 * Applies a super-admin account patch inside the caller's transaction and super-admin lock:
 * updates permissions across orgs on status changes, enforces the last active super admin check,
 * audits `account.updated`, and revokes sessions/tokens/push/host services on disable.
 */
export async function applyAccountUpdate(
  deps: {
    db: KernelDb;
    ceilings: PermissionCeilingWrites;
    outbox: OutboxDep;
    countSuperAdmins: () => Promise<number>;
  },
  before: Selectable<AccountsTable>,
  patch: AccountPatch,
  auditAs: { actorAccountId?: string; actorTokenId?: string; detail: Record<string, unknown> },
): Promise<{ account: Account; revokedSessionIds: string[] }> {
  const id = before.id;
  if (before.erasure_requested && patch.status === "active") {
    throw new ApiError("conflict", "Account erasure is in progress");
  }
  const values: Updateable<AccountsTable> = { updated_at: new Date() };
  if (patch.displayName !== undefined) {
    values.display_name = checkDisplayNameChange(before.display_name, patch.displayName);
  }
  if (patch.status !== undefined && patch.status !== before.status) {
    // org-filter: deployment-wide status changes affect the account's permissions in every org.
    await asPlatform("Apply the account's status to permissions across orgs", async () => {
      await deps.ceilings.lock({}, "platform");
      await deps.ceilings.publishLocked(
        {},
        "platform",
        patch.status === "disabled" ? (_scope, row) => row.account_id === id : false,
      );
      await deps.db
        .updateTable("conversations")
        .set((eb) => ({
          permission_profile: "approve-for-me",
          permission_consent: null,
          permission_revision: eb("permission_revision", "+", 1),
        }))
        .where("account_id", "=", id)
        .where("permission_profile", "=", "full-access")
        .execute();
    });
  }
  if (patch.status !== undefined) values.status = patch.status;
  if (patch.isSuperAdmin !== undefined) values.is_super_admin = patch.isSuperAdmin;
  const row = await deps.db
    .updateTable("accounts")
    .set(values)
    .where("id", "=", id)
    .returningAll()
    .executeTakeFirstOrThrow();
  const wasActiveAdmin = before.is_super_admin && before.status === "active";
  const isActiveAdmin = row.is_super_admin && row.status === "active";
  if (wasActiveAdmin && !isActiveAdmin && (await deps.countSuperAdmins()) === 0) {
    throw new ApiError("account.last_super_admin", "Cannot remove the last active super admin");
  }
  await audit(deps.db.db, {
    ...(auditAs.actorAccountId !== undefined && { actorAccountId: auditAs.actorAccountId }),
    ...(auditAs.actorTokenId !== undefined && { actorTokenId: auditAs.actorTokenId }),
    action: "account.updated",
    target: id,
    detail: auditAs.detail,
  });
  let revokedSessionIds: string[] = [];
  if (patch.status === "disabled") {
    // Auth reads the account status on every request, so disabling is effective at once; the
    // credentials are revoked too, so re-enabling does not bring old ones back
    const sessions = await deps.db
      .updateTable("sessions")
      .set({ revoked_at: sql<Date>`now()` })
      .where("account_id", "=", id)
      .where("revoked_at", "is", null)
      .returning("id")
      .execute();
    await revokePersonalTokens(deps.db, id);
    revokedSessionIds = sessions.map((r) => r.id);
    // a registration follows its session (push plan decision 3): a disabled account loses all
    await deletePushRegistrationsForSessions(deps.db.db, revokedSessionIds);
    // its host services stop on every machine of theirs (local agents spec, call 5)
    await oweHostServicesStopOfAccount(deps.db.db, deps.outbox, id);
  }
  return { account: toAccount(row), revokedSessionIds };
}
