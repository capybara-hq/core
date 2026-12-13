import { randomUUID } from "node:crypto";
import type { ExtensionContext } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Module, Optional } from "@nestjs/common";
import { type Selectable, sql, type Updateable } from "kysely";
import { SetupLock, SetupLockModule } from "../admin/setup-lock.js";
import type { AccountsTable } from "../db/kernel-schema.js";
import { oweHostServicesStopOfAccount } from "../device-access/host-service-stop.js";
import { deviceRevokedTopic } from "../dial-in/keys.js";
import { ApiError } from "../errors.js";
import { afterCommit } from "../infra/database/after-commit.js";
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
import { deletePushRegistrationsForSessions } from "../push/registration-cleanup.js";
import { PermissionCeilingWritesModule } from "../sandbox/permission-authority.module.js";
import { PermissionCeilingWrites } from "../sandbox/permission-ceiling-writes.js";
import { assertThemeOnForAccount } from "../themes/theme-state.js";
import { type AccountAvatar, type AccountView, withAvatarUrl } from "./account-avatar.js";
import { revokePersonalTokens } from "./api-tokens.js";
import { audit } from "./audit.js";
import { MAX_PASSWORD_LENGTH, normalizeLogin, validatePassword } from "./login.js";
import type { Preferences } from "./me.schemas.js";
import { DUMMY_PASSWORD_HASH, hashPassword, verifyPassword } from "./passwords.js";
import { SuperAdminLock, SuperAdminLockModule } from "./super-admin.js";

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

/** 超级管理员可改的账号字段。 */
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

/** 构造 `Account` 所需的 accounts 列（供跨表查询 select 使用）。 */
export const ACCOUNT_COLUMNS = [
  "accounts.id",
  "accounts.display_name",
  "accounts.email",
  "accounts.status",
  "accounts.is_super_admin",
  "accounts.must_change_password",
  "accounts.created_at",
] as const;

type AccountRow = Pick<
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

/** 仅当违反 identities 主键约束（登录名已被占用）时为 true；其他唯一约束冲突照常抛出。 */
function isLoginTaken(e: unknown): boolean {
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

/** Options of {@link AccountsService.createByAdmin}. */
export interface AdminCreateOptions {
  /** Merged into the `account.created` audit detail (e.g. the Platform tool's `via: "agent"`). */
  auditDetail?: Record<string, unknown>;
  /**
   * Runs in the creation's transaction right after the insert (the generated password is sealed
   * there), so the account and what goes with it commit or roll back together.
   */
  inTransaction?: (account: Account) => Promise<void>;
}

interface PreparedLocal {
  input: LocalAccountInput;
  login: string;
  passwordHash: string;
}

/**
 * 规范化登录名、校验并哈希密码（不碰数据库，可在事务 / 锁之外先做）。
 * 给了 `passwordHash`（调用方已在事务外算好）时不再跑 scrypt。
 */
async function prepareLocal(
  input: LocalAccountInput,
  passwordHash?: string,
): Promise<PreparedLocal> {
  const login = normalizeLogin(input.login);
  validatePassword(input.password);
  return { input, login, passwordHash: passwordHash ?? (await hashPassword(input.password)) };
}

type EnrolledDevice = { id: string; org_id: string };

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
    await asPlatform("Revoke an account's machine credentials in all its orgs", async () => {
      // org-filter: deployment-wide revocation is restricted to the locked account's devices.
      for (const d of devices) {
        const scope = { orgId: d.org_id, deviceId: d.id };
        await this.ceilings.publishDeviceUnderPlatform(scope);
        const row = await this.db
          .updateTable("device_machines")
          .set({ revoked_at: sql<Date>`now()` })
          .where("org_id", "=", d.org_id)
          .where("device_id", "=", d.id)
          .where("account_id", "=", accountId)
          .where("revoked_at", "is", null)
          .returning("id")
          .executeTakeFirst();
        if (!row) continue;
        await this.db
          .updateTable("devices")
          .set({ logged_out_at: sql<Date>`now()` })
          .where("org_id", "=", d.org_id)
          .where("id", "=", d.id)
          .execute();
        await audit(this.db.db, {
          orgId: d.org_id,
          action: "device.machine_revoked",
          target: d.id,
          detail: { accountId, machineId: row.id, reason },
        });
        // The Redis-free admin CLI has no bus. Revocation is durable without this hint.
        const bus = this.bus;
        if (bus)
          afterCommit(() =>
            bus.publish(deviceRevokedTopic(d.id), { machineId: row.id, reason: "revoked" }),
          );
      }
      if (devices.length && reason !== "disabled")
        await oweHostServicesStopOfAccount(this.db.db, this.outbox, accountId);
    });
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
   * login → `account.login_taken`.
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
    // 超长密码不可能正确（validatePassword 上限 256），不跑 scrypt 也不查库，免得被超长输入拖慢；
    // 只暴露「密码超长」这一事实，正常长度密码下未知登录名与错密码的耗时仍相当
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

  /** 按账号 id 校验本地密码（改密码时核对旧密码）；没有本地密码、超长或不符 → false。 */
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

  /** 按 id 升序分页，`after` 为上一页最后一个 id。 */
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
   * access tokens; all or nothing. scrypt runs before BEGIN. Returns the revoked session ids; the
   * caller then writes the Redis revocation markers (the fast path: auth reads PG `revoked_at`,
   * so a failed marker never keeps a session usable).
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
   * A person changes their own profile (account profile spec §5.3), in one transaction: the
   * account row is locked, a changed name passes {@link checkDisplayNameChange}, `bindAvatar`
   * binds the new upload (or none for `avatar: null`; the caller's `AccountAvatarsService.bind`,
   * which needs the object store this module does not import), the row is written and
   * `account.profile_updated` audited (actor = the account; `detail` = the new name and
   * `avatar: "upload" | "removed"`, never the image). An empty patch writes nothing. The upload
   * must already be prepared (outside any transaction). Missing account → `account.not_found`.
   */
  @Transactional()
  async updateProfile(
    accountId: string,
    patch: ProfilePatch,
    actorTokenId?: string,
    opts: { bindAvatar?: (uploadId: string | null) => Promise<void> } = {},
  ): Promise<AccountView> {
    const before = await this.db
      .selectFrom("accounts")
      .selectAll()
      .where("id", "=", accountId)
      .forUpdate()
      .executeTakeFirst();
    if (!before) throw new ApiError("account.not_found", "Account not found");
    if (patch.displayName === undefined && patch.avatar === undefined) {
      return withAvatarUrl(this.db.db, toAccount(before));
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
    const row = await this.db
      .updateTable("accounts")
      .set(values)
      .where("id", "=", accountId)
      .returningAll()
      .executeTakeFirstOrThrow();
    await audit(this.db.db, {
      actorAccountId: accountId,
      ...(actorTokenId !== undefined && { actorTokenId }),
      action: "account.profile_updated",
      target: accountId,
      detail,
    });
    return withAvatarUrl(this.db.db, toAccount(row));
  }

  /**
   * A super admin changes an account. Disabling (`status: "disabled"`) revokes the
   * account's sessions (`sessions.revoked_at`) and personal tokens in **the same PG transaction**,
   * all or nothing; returns the revoked session ids, whose Redis markers the caller writes after
   * the commit (the fast path; a failure is only a warning: auth reads PG).
   *
   * The super admin lock and, for a status change, the platform permission authority lock are the
   * transaction's ordered prelude (`withOrderedLocks`): inside a run's fence (the Platform tool's
   * `accounts.disable` / `accounts.enable`) they follow the org row and precede the conversation
   * rows.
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
   * admin flag by local login under the super admin lock; revoking keeps the
   * {@link updateAccount} "last active super admin" check (`account.last_super_admin`),
   * decided under the lock, so it cannot race a web revoke into none. Audit `account.updated`
   * without an actor, `detail.via = "cli"`. Already in the target state → no change and no audit
   * (`changed: false`). Unknown login → `account.not_found`.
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
      .selectFrom("identities")
      .innerJoin("accounts", "accounts.id", "identities.account_id")
      .selectAll("accounts")
      .where("identities.source", "=", "local")
      .where("identities.external_id", "=", external)
      .forNoKeyUpdate("accounts")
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

  /** 全部账号数（含停用的；后台概览）。 */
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

  /** Inserts the account, its local identity and password; a taken login → `account.login_taken`. */
  @Transactional()
  private async insertLocal(p: PreparedLocal): Promise<Account> {
    const { input, login, passwordHash } = p;
    const id = randomUUID();
    const row = await this.db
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
      await this.db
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
    await this.db
      .insertInto("local_passwords")
      .values({ account_id: id, password_hash: passwordHash })
      .execute();
    return toAccount(row);
  }

  /** Writes (or replaces) the local password hash; a missing account → `account.not_found`. */
  @Transactional()
  private async writePassword(accountId: string, passwordHash: string): Promise<void> {
    const exists = await this.db
      .selectFrom("accounts")
      .select("id")
      .where("id", "=", accountId)
      .executeTakeFirst();
    if (!exists) throw new ApiError("account.not_found", "Account not found");
    await this.db
      .insertInto("local_passwords")
      .values({ account_id: accountId, password_hash: passwordHash })
      .onConflict((oc) =>
        oc
          .column("account_id")
          .doUpdateSet({ password_hash: passwordHash, updated_at: new Date() }),
      )
      .execute();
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
        await this.ceilings.lock({}, "platform");
        await this.ceilings.publishLocked(
          {},
          "platform",
          patch.status === "disabled" ? (_scope, row) => row.account_id === id : false,
        );
        await this.db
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
    const row = await this.db
      .updateTable("accounts")
      .set(values)
      .where("id", "=", id)
      .returningAll()
      .executeTakeFirstOrThrow();
    const wasActiveAdmin = before.is_super_admin && before.status === "active";
    const isActiveAdmin = row.is_super_admin && row.status === "active";
    if (wasActiveAdmin && !isActiveAdmin && (await this.countSuperAdmins()) === 0) {
      throw new ApiError("account.last_super_admin", "Cannot remove the last active super admin");
    }
    await audit(this.db.db, {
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
      const sessions = await this.db
        .updateTable("sessions")
        .set({ revoked_at: sql<Date>`now()` })
        .where("account_id", "=", id)
        .where("revoked_at", "is", null)
        .returning("id")
        .execute();
      await revokePersonalTokens(this.db, id);
      revokedSessionIds = sessions.map((r) => r.id);
      // a registration follows its session (push plan decision 3): a disabled account loses all
      await deletePushRegistrationsForSessions(this.db.db, revokedSessionIds);
      // its host services stop on every machine of theirs (local agents spec, call 5)
      await oweHostServicesStopOfAccount(this.db.db, this.outbox, id);
    }
    return { account: toAccount(row), revokedSessionIds };
  }
}

/** Input of the CLI super admin creation. */
export interface SuperAdminInput {
  login: string;
  password: string;
  displayName: string;
  email?: string | undefined;
}

/**
 * {@link AccountsService} with the locks it takes; needs only the database. Part of
 * `IdentityModule`; the CLI's `admin create` / `admin grant` contexts and `@capybara-hq/testing`'s
 * `createLocalAccount` import it alone.
 */
@Module({
  imports: [SetupLockModule, SuperAdminLockModule, PermissionCeilingWritesModule],
  providers: [AccountsService],
  exports: [AccountsService],
})
export class AccountsModule {}
