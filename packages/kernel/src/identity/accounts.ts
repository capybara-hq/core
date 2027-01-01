import type { ExtensionContext } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Module, Optional } from "@nestjs/common";
import { type Selectable, sql } from "kysely";
import { SetupLock, SetupLockModule } from "../admin/setup-lock.js";
import type { AccountsTable } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { TransactionHost, withOrderedLocks } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import {
  assertReadablePage,
  cappedCount,
  PAGED_TOTAL_CAP,
  type Page,
  pageOf,
  pageOffset,
} from "../infra/paging/paged-read.js";
import { KERNEL_BUS } from "../infra/tokens.js";
import { InvalidationHints } from "../invalidation/invalidation-hints.js";
import { InvalidationHintsModule } from "../invalidation/invalidation-hints.module.js";
import { deletePushRegistrationsForSessions } from "../push/registration-cleanup.js";
import { PermissionCeilingWritesModule } from "../sandbox/permission-authority.module.js";
import { PermissionCeilingWrites } from "../sandbox/permission-ceiling-writes.js";
import { assertThemeOnForAccount } from "../themes/theme-state.js";
import type { AccountView } from "./account-avatar.js";
import {
  type Account,
  type AccountPatch,
  type AdminCreateOptions,
  type EnrolledDevice,
  type LocalAccountInput,
  type PreparedLocal,
  type ProfilePatch,
  prepareLocal,
  type SuperAdminInput,
  toAccount,
} from "./accounts.types.js";
import {
  applyAccountUpdate,
  insertLocalAccount,
  revokeAccountLockedMachines,
  updateAccountProfile,
  writeLocalPassword,
} from "./accounts-ops.js";
import { revokePersonalTokens } from "./api-tokens.js";
import { audit } from "./audit.js";
import { MAX_PASSWORD_LENGTH, normalizeLogin, validatePassword } from "./login.js";
import type { Preferences } from "./me.schemas.js";
import { DUMMY_PASSWORD_HASH, hashPassword, verifyPassword } from "./passwords.js";
import { SuperAdminLock, SuperAdminLockModule } from "./super-admin.js";

export {
  ACCOUNT_COLUMNS,
  type Account,
  type AccountPatch,
  type AdminCreateOptions,
  checkDisplayNameChange,
  DISPLAY_NAME_MAX_CHARS,
  type LocalAccountInput,
  type ProfilePatch,
  type SuperAdminInput,
  toAccount,
} from "./accounts.types.js";

/**
 * Accounts: local account creation, authentication and administration. Every write is
 * `@Transactional` (joining the caller's transaction when there is one); scrypt runs before any
 * transaction opens.
 */
@Injectable()
export class AccountsService {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(SuperAdminLock) private readonly adminLock: SuperAdminLock,
    @Inject(SetupLock) private readonly setupLock: SetupLock,
    @Inject(PermissionCeilingWrites) private readonly ceilings: PermissionCeilingWrites,
    @Optional()
    @Inject(KERNEL_BUS)
    private readonly bus: Pick<ExtensionContext["bus"], "publish"> | undefined,
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add">,
    @Optional() @Inject(InvalidationHints) private readonly hints?: InvalidationHints,
  ) {}

  // Serialize against issuance's FOR SHARE without blocking foreign key checks.
  private async lockAccountRow(accountId: string) {
    await this.db
      .selectFrom("accounts")
      .select("id")
      .where("id", "=", accountId)
      .forNoKeyUpdate()
      .executeTakeFirst();
  }

  // 2026-12-05-run-fence-lock-order-design §4: after fencing issuance on the account,
  // take device rows by ID (5), then the super admin lock if needed (6), then platform
  // authority (7). The platform writer covers all devices. Machine rows come last (10c).
  @Transactional({ propagation: "mandatory" })
  async lockMachineRows(accountId: string): Promise<EnrolledDevice[]> {
    await this.lockAccountRow(accountId);
    return asPlatform("Lock the account's enrolled devices across orgs", async () => {
      // org-filter: deployment-wide revocation is restricted to this account in every org.
      return this.db
        .selectFrom("devices")
        .select(["id", "org_id"])
        .where("id", "in", (eb) =>
          eb
            .selectFrom("device_machines")
            .select("device_id")
            .where("account_id", "=", accountId)
            .where("revoked_at", "is", null),
        )
        .orderBy("id")
        .forNoKeyUpdate()
        .execute();
    });
  }

  @Transactional({ propagation: "mandatory" })
  async revokeMachines(
    accountId: string,
    reason: "password_changed" | "signed_out",
  ): Promise<void> {
    const devices = await this.lockMachineRows(accountId);
    if (!devices.length) return;
    await this.ceilings.lock({}, "platform");
    await this.revokeLockedMachines(accountId, reason, devices);
  }

  private async revokeLockedMachines(
    accountId: string,
    reason: "password_changed" | "signed_out" | "disabled",
    devices: EnrolledDevice[],
  ) {
    return revokeAccountLockedMachines(
      {
        db: this.db,
        ceilings: this.ceilings,
        outbox: this.outbox,
        bus: this.bus,
        hints: this.hints,
      },
      accountId,
      reason,
      devices,
    );
  }

  /** Checks the password length and hashes it (scrypt, slow): for callers that hash before their transaction opens. */
  async hashNewPassword(password: string): Promise<string> {
    validatePassword(password);
    return hashPassword(password);
  }

  /**
   * Creates a local account, in the caller's transaction when there is one. A caller inside a
   * transaction hashes first with {@link hashNewPassword} and passes `passwordHash`, so the
   * connection is never idle in transaction during scrypt.
   */
  async createLocal(input: LocalAccountInput, passwordHash?: string): Promise<Account> {
    return this.insertLocal(await prepareLocal(input, passwordHash));
  }

  /**
   * A super admin creates a local account (optionally a super admin): under the
   * super admin lock, re-checks that the actor is still an active super admin (else
   * `forbidden`), creates the account and audits `account.created`. The hash is computed before
   * the lock.
   */
  async createByAdmin(
    input: LocalAccountInput,
    actorAccountId: string,
    actorTokenId?: string,
    opts: AdminCreateOptions = {},
  ): Promise<Account> {
    return this.createByAdminIn(await prepareLocal(input), actorAccountId, actorTokenId, opts);
  }

  /**
   * Whether `login` is free for a new local account (`account.login_taken` otherwise) and well
   * formed (`validation_failed`): the read a caller checks before asking a person to confirm.
   */
  async assertLoginFree(login: string): Promise<void> {
    const external = normalizeLogin(login);
    const taken = await this.db
      .selectFrom("identities")
      .select("account_id")
      .where("source", "=", "local")
      .where("external_id", "=", external)
      .executeTakeFirst();
    if (taken) throw new ApiError("account.login_taken", "Login is already taken");
  }

  /** The local login of each account that has one (accounts without are left out). */
  async localLogins(accountIds: readonly string[]): Promise<Map<string, string>> {
    if (accountIds.length === 0) return new Map();
    const rows = await this.db
      .selectFrom("identities")
      .select(["account_id", "external_id"])
      .where("source", "=", "local")
      .where("account_id", "in", accountIds)
      .execute();
    return new Map(rows.map((r) => [r.account_id, r.external_id]));
  }

  @Transactional()
  private async createByAdminIn(
    prepared: PreparedLocal,
    actorAccountId: string,
    actorTokenId: string | undefined,
    opts: AdminCreateOptions,
  ): Promise<Account> {
    await this.adminLock.lockAndAuthorize(actorAccountId);
    const a = await this.insertLocal(prepared);
    await audit(this.db.db, {
      actorAccountId,
      ...(actorTokenId !== undefined && { actorTokenId }),
      action: "account.created",
      target: a.id,
      detail: {
        superAdmin: a.isSuperAdmin,
        ...(a.mustChangePassword && { mustChangePassword: true }),
        ...opts.auditDetail,
      },
    });
    await opts.inTransaction?.(a);
    return a;
  }

  /**
   * CLI: creates a super admin without checking whether the deployment is set up; a taken
   * login -> `account.login_taken`.
   */
  async createSuperAdmin(input: SuperAdminInput): Promise<Account> {
    return this.insertSuperAdmin(input, await this.hashNewPassword(input.password));
  }

  /**
   * CLI `admin create --if-none`: creates a super admin only when no active one exists. The
   * check and the insert run in one transaction under {@link SetupLock}, the lock the web setup
   * takes, so concurrent runs (and a concurrent web setup) create exactly one. Returns undefined
   * when an active super admin already exists; a taken login still throws
   * `account.login_taken`.
   */
  async createSuperAdminIfNone(input: SuperAdminInput): Promise<Account | undefined> {
    return this.createSuperAdminIfNoneIn(input, await this.hashNewPassword(input.password));
  }

  @Transactional()
  private async createSuperAdminIfNoneIn(
    input: SuperAdminInput,
    passwordHash: string,
  ): Promise<Account | undefined> {
    await this.setupLock.lock();
    if ((await this.countSuperAdmins()) > 0) return undefined;
    return this.insertSuperAdmin(input, passwordHash);
  }

  @Transactional()
  private async insertSuperAdmin(input: SuperAdminInput, passwordHash: string): Promise<Account> {
    const account = await this.createLocal(
      {
        login: input.login,
        password: input.password,
        displayName: input.displayName,
        superAdmin: true,
        ...(input.email !== undefined && { email: input.email }),
      },
      passwordHash,
    );
    await audit(this.db.db, {
      action: "account.created",
      target: account.id,
      detail: { superAdmin: true, via: "cli" },
    });
    return account;
  }

  async authenticateLocal(login: string, password: string): Promise<Account | null> {
    // An oversized password can never match (validatePassword caps at 256): skip scrypt and DB
    // lookup so huge inputs cannot slow down auth; normal-length unknown logins and wrong
    // passwords still take comparable time.
    if (password.length > MAX_PASSWORD_LENGTH) return null;
    let external: string;
    try {
      external = normalizeLogin(login);
    } catch {
      await verifyPassword(DUMMY_PASSWORD_HASH, password);
      return null;
    }
    const row = await this.db
      .selectFrom("identities")
      .innerJoin("accounts", "accounts.id", "identities.account_id")
      .innerJoin("local_passwords", "local_passwords.account_id", "accounts.id")
      .select([
        "accounts.id",
        "accounts.display_name",
        "accounts.email",
        "accounts.email_verified",
        "accounts.status",
        "accounts.is_super_admin",
        "accounts.must_change_password",
        "accounts.created_at",
        "accounts.updated_at",
        "local_passwords.password_hash",
      ])
      .where("identities.source", "=", "local")
      .where("identities.external_id", "=", external)
      .executeTakeFirst();
    if (!row) {
      await verifyPassword(DUMMY_PASSWORD_HASH, password);
      return null;
    }
    if (!(await verifyPassword(row.password_hash, password))) return null;
    if (row.status === "disabled") {
      throw new ApiError("auth.account_disabled", "Account is disabled");
    }
    return toAccount(row);
  }

  /** Verifies a local password by account id (e.g. old password check); missing, oversized or mismatch -> false. */
  async verifyPassword(accountId: string, password: string): Promise<boolean> {
    if (password.length > MAX_PASSWORD_LENGTH) return false;
    const row = await this.db
      .selectFrom("local_passwords")
      .select("password_hash")
      .where("account_id", "=", accountId)
      .executeTakeFirst();
    return verifyPassword(row?.password_hash ?? DUMMY_PASSWORD_HASH, password);
  }

  async get(id: string): Promise<Account | undefined> {
    const row = await this.db
      .selectFrom("accounts")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    return row && toAccount(row);
  }

  /**
   * A person's preferences: `timeZone` is their time zone setting (IANA), null = follow the browser
   * (run context spec §3.4); `theme` their theme (a `platform_themes` id), null = follow the org
   * (themes spec §7); `idleCompaction` "off" = never compact their conversations while idle, null =
   * follow the org (idle compaction spec §6.3). Missing account -> nulls.
   */
  async preferences(accountId: string): Promise<Preferences> {
    const row = await this.db
      .selectFrom("accounts")
      .select(["time_zone", "theme", "idle_compaction"])
      .where("id", "=", accountId)
      .executeTakeFirst();
    return {
      timeZone: row?.time_zone ?? null,
      theme: row?.theme ?? null,
      idleCompaction: row?.idle_compaction ?? null,
    };
  }

  /** Whether the person turned idle compaction off (the runtime's check; `accounts` has no org). */
  async idleCompactionOff(accountId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom("accounts")
      .select("idle_compaction")
      .where("id", "=", accountId)
      .executeTakeFirst();
    return row?.idle_compaction === "off";
  }

  /**
   * Updates the preferences given (a field left out keeps its value; the caller validated the time
   * zone). A theme must be on in at least one of the person's orgs, else 400 `theme.not_available`.
   */
  async setPreferences(
    accountId: string,
    prefs: {
      timeZone?: string | null | undefined;
      theme?: string | null | undefined;
      idleCompaction?: "off" | null | undefined;
    },
  ): Promise<Preferences> {
    if (prefs.theme != null) await assertThemeOnForAccount(this.db.db, accountId, prefs.theme);
    const set = {
      ...(prefs.timeZone !== undefined && { time_zone: prefs.timeZone }),
      ...(prefs.theme !== undefined && { theme: prefs.theme }),
      ...(prefs.idleCompaction !== undefined && { idle_compaction: prefs.idleCompaction }),
    };
    if (Object.keys(set).length > 0) {
      await this.db
        .updateTable("accounts")
        .set({ ...set, updated_at: new Date() })
        .where("id", "=", accountId)
        .execute();
    }
    return this.preferences(accountId);
  }

  /**
   * One page of every account, newest first (`created_at`, then id), by page number without a
   * snapshot (table pagination spec §2.3: accounts are edited in place). Pages past the count cap
   * are refused.
   */
  async list(q: { page: number; size: number }): Promise<Page<Account>> {
    assertReadablePage(q.page, q.size);
    const all = this.db.selectFrom("accounts");
    const counted = await cappedCount(this.db.db, all, PAGED_TOTAL_CAP);
    const rows = await all
      .selectAll()
      .orderBy("created_at", "desc")
      .orderBy("id", "desc")
      .offset(pageOffset(q.page, q.size))
      .limit(q.size)
      .execute();
    return pageOf(rows.map(toAccount), q, counted);
  }

  async setPassword(accountId: string, password: string): Promise<void> {
    validatePassword(password);
    await this.writePassword(accountId, await hashPassword(password));
  }

  /**
   * A person changes their password (R24): one PG transaction writes the new password and revokes
   * the account's sessions except `exceptSessionId` (`sessions.revoked_at`) and all its personal
   * access tokens; all or nothing. scrypt runs before BEGIN. Returns the revoked session ids.
   */
  async changePassword(
    accountId: string,
    password: string,
    exceptSessionId: string,
  ): Promise<string[]> {
    return this.changePasswordIn(accountId, await this.hashNewPassword(password), exceptSessionId);
  }

  @Transactional()
  private async changePasswordIn(
    accountId: string,
    passwordHash: string,
    exceptSessionId: string,
  ): Promise<string[]> {
    await this.revokeMachines(accountId, "password_changed");
    await this.writePassword(accountId, passwordHash);
    // the person set their own password: the generated one is no longer theirs to be shown
    await this.db
      .updateTable("accounts")
      .set({ must_change_password: false })
      .where("id", "=", accountId)
      .where("must_change_password", "=", true)
      .execute();
    await this.db
      .deleteFrom("account_initial_passwords")
      .where("account_id", "=", accountId)
      .execute();
    const sessions = await this.db
      .updateTable("sessions")
      .set({ revoked_at: sql<Date>`now()` })
      .where("account_id", "=", accountId)
      .where("revoked_at", "is", null)
      .where("id", "!=", exceptSessionId)
      .returning("id")
      .execute();
    // the other devices stop receiving push; the current session's registrations stay
    await deletePushRegistrationsForSessions(
      this.db.db,
      sessions.map((r) => r.id),
    );
    await revokePersonalTokens(this.db, accountId);
    return sessions.map((r) => r.id);
  }

  async update(
    id: string,
    patch: AccountPatch,
    actorAccountId: string,
    actorTokenId?: string,
  ): Promise<Account> {
    return (await this.updateAccount(id, patch, actorAccountId, actorTokenId)).account;
  }

  /**
   * A person changes their own profile (account profile spec §5.3), in one transaction.
   * Missing account -> `account.not_found`.
   */
  @Transactional()
  async updateProfile(
    accountId: string,
    patch: ProfilePatch,
    actorTokenId?: string,
    opts: { bindAvatar?: (uploadId: string | null) => Promise<void> } = {},
  ): Promise<AccountView> {
    return updateAccountProfile(this.db, accountId, patch, actorTokenId, opts);
  }

  /**
   * A super admin changes an account. Disabling (`status: "disabled"`) revokes the
   * account's sessions (`sessions.revoked_at`) and personal tokens in **the same PG transaction**,
   * all or nothing; returns the revoked session ids.
   */
  async updateAccount(
    id: string,
    patch: AccountPatch,
    actorAccountId: string,
    actorTokenId?: string,
    opts: { auditDetail?: Record<string, unknown> } = {},
  ): Promise<{ account: Account; revokedSessionIds: string[] }> {
    // filled by the prelude, which runs once the body's transaction opens (after the call)
    const locked = { platform: false, devices: [] as EnrolledDevice[] };
    return withOrderedLocks(
      async () => {
        locked.platform = await this.lockForUpdate(id, patch, actorAccountId, locked.devices);
      },
      () => this.updateAccountIn(id, patch, actorAccountId, actorTokenId, opts, locked),
    );
  }

  /**
   * The prelude of {@link updateAccount}: the super admin lock (re-checking the actor), then the
   * platform permission authority lock when the status changes; whether it locked it.
   */
  @Transactional({ propagation: "mandatory" })
  private async lockForUpdate(
    id: string,
    patch: AccountPatch,
    actorAccountId: string,
    devices: EnrolledDevice[],
  ): Promise<boolean> {
    if (patch.status === "disabled") devices.push(...(await this.lockMachineRows(id)));
    else await this.lockAccountRow(id);
    // Every super admin write is serialized by one lock and re-checks the actor under it: two
    // admins revoking each other concurrently cannot leave none, and a just-revoked admin's
    // request in flight fails
    await this.adminLock.lockAndAuthorize(actorAccountId);
    if (patch.status === undefined) return false;
    const row = await this.db
      .selectFrom("accounts")
      .select("status")
      .where("id", "=", id)
      .executeTakeFirst();
    if (row === undefined || (row.status === patch.status && !devices.length)) return false;
    await this.ceilings.lock({}, "platform");
    return true;
  }

  @Transactional()
  private async updateAccountIn(
    id: string,
    patch: AccountPatch,
    actorAccountId: string,
    actorTokenId: string | undefined,
    opts: { auditDetail?: Record<string, unknown> },
    locked: { readonly platform: boolean; devices: EnrolledDevice[] },
  ): Promise<{ account: Account; revokedSessionIds: string[] }> {
    // held since the prelude; taking it again re-checks the actor
    await this.adminLock.lockAndAuthorize(actorAccountId);
    const before = await this.db
      .selectFrom("accounts")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    if (!before) throw new ApiError("account.not_found", "Account not found");
    // a status that changed since the prelude read it would need the platform lock it did not take
    if (patch.status !== undefined && patch.status !== before.status && !locked.platform)
      throw new ApiError("conflict", "The account's status changed; retry the change");
    const result = await this.applyUpdate(before, patch, {
      actorAccountId,
      ...(actorTokenId !== undefined && { actorTokenId }),
      detail: { ...patch, ...opts.auditDetail },
    });
    if (locked.devices.length) await this.revokeLockedMachines(id, "disabled", locked.devices);
    return result;
  }

  /**
   * The CLI's `capybara admin grant|revoke <login>` (no actor account): changes the super
   * admin flag by local login under the super admin lock.
   */
  async setSuperAdminByLogin(
    login: string,
    isSuperAdmin: boolean,
  ): Promise<{ account: Account; changed: boolean }> {
    let external: string;
    try {
      external = normalizeLogin(login);
    } catch {
      throw new ApiError("account.not_found", "Account not found");
    }
    return this.setSuperAdminIn(external, isSuperAdmin);
  }

  @Transactional()
  private async setSuperAdminIn(
    external: string,
    isSuperAdmin: boolean,
  ): Promise<{ account: Account; changed: boolean }> {
    const before = await this.db
      .selectFrom("accounts")
      .selectAll()
      .where("id", "in", (eb) =>
        eb
          .selectFrom("identities")
          .select("account_id")
          .where("source", "=", "local")
          .where("external_id", "=", external),
      )
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!before) throw new ApiError("account.not_found", "Account not found");
    await this.adminLock.lock();
    if (before.is_super_admin === isSuperAdmin) {
      return { account: toAccount(before), changed: false };
    }
    const patch = { isSuperAdmin };
    const { account } = await this.applyUpdate(before, patch, {
      detail: { ...patch, via: "cli" },
    });
    return { account, changed: true };
  }

  /** Total account count (including disabled; admin overview). */
  async count(): Promise<number> {
    const r = await this.db
      .selectFrom("accounts")
      .select((eb) => eb.fn.countAll<string>().as("n"))
      .executeTakeFirstOrThrow();
    return Number(r.n);
  }

  /** Active (status = active) super admins, in the context's transaction when there is one. */
  async countSuperAdmins(): Promise<number> {
    const r = await this.db
      .selectFrom("accounts")
      .select((eb) => eb.fn.countAll<string>().as("n"))
      .where("is_super_admin", "=", true)
      .where("status", "=", "active")
      .executeTakeFirstOrThrow();
    return Number(r.n);
  }

  /** Inserts the account, its local identity and password; a taken login -> `account.login_taken`. */
  @Transactional()
  private async insertLocal(p: PreparedLocal): Promise<Account> {
    return insertLocalAccount(this.db, p);
  }

  /** Writes (or replaces) the local password hash; a missing account -> `account.not_found`. */
  @Transactional()
  private async writePassword(accountId: string, passwordHash: string): Promise<void> {
    return writeLocalPassword(this.db, accountId, passwordHash);
  }

  /**
   * Changes the account under the super admin lock the caller holds: updates the row,
   * re-checks "the last active super admin", audits `account.updated`; disabling revokes the
   * account's sessions and personal tokens.
   */
  @Transactional({ propagation: "mandatory" })
  private async applyUpdate(
    before: Selectable<AccountsTable>,
    patch: AccountPatch,
    auditAs: { actorAccountId?: string; actorTokenId?: string; detail: Record<string, unknown> },
  ): Promise<{ account: Account; revokedSessionIds: string[] }> {
    return applyAccountUpdate(
      {
        db: this.db,
        ceilings: this.ceilings,
        outbox: this.outbox,
        countSuperAdmins: () => this.countSuperAdmins(),
      },
      before,
      patch,
      auditAs,
    );
  }
}

/**
 * {@link AccountsService} with the locks it takes; needs only the database. Part of
 * `IdentityModule`; the CLI's `admin create` / `admin grant` contexts and `@capybara-hq/testing`'s
 * `createLocalAccount` import it alone.
 */
@Module({
  imports: [
    InvalidationHintsModule,
    SetupLockModule,
    SuperAdminLockModule,
    PermissionCeilingWritesModule,
  ],
  providers: [AccountsService],
  exports: [AccountsService],
})
export class AccountsModule {}
