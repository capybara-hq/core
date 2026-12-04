import { Inject, Injectable, Optional } from "@nestjs/common";
import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { avatarColumns, personAvatarUrl } from "../identity/account-avatar.js";
import type { Account } from "../identity/accounts.js";
import { audit } from "../identity/audit.js";
import { lockAccountForAdmission } from "../identity/erasure-admission.js";
import { CacheService } from "../infra/cache/cache.service.js";
import { afterCommit } from "../infra/database/after-commit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost, withOrderedLocks } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import {
  assertReadablePage,
  cappedCount,
  PAGED_TOTAL_CAP,
  type Page,
  pageOf,
  pageOffset,
} from "../infra/paging/paged-read.js";
import { readSettledModelUsage } from "../models/budget-counters.js";
import {
  type ModelBudget,
  orgModelBudgetCacheKey,
  readMemberBudget,
  readPlatformModelBudgets,
  resolveModelBudgets,
  StoredMemberBudgetsSchema,
} from "../models/budget-policy.js";
import { Offboarding, type OffboardResult } from "./offboarding.js";
import { OrgLock } from "./org-lock.js";
import { survivingOwners } from "./org-owner.js";
import type { OrgRole } from "./roles.js";

export interface Member {
  account: Pick<Account, "id" | "displayName" | "email"> & { avatarUrl: string | null };
  role: OrgRole;
  joinedAt: Date;
  /** 该组织的匿名访客（渠道连接的匿名策略用）：不能改角色、移出、转让所有权或指派为 agent 负责人。 */
  anonymous: boolean;
}

/**
 * One member as the web's pickers and name maps need them (`GET …/members/directory`): who they
 * are, how they show, their role (the owner count) and whether they are the org's anonymous guest
 * (never picked as an owner or a member of an agent).
 */
export interface MemberDirectoryEntry {
  accountId: string;
  displayName: string;
  /** Tells apart members of the same name in an owner picker. */
  email: string | null;
  avatarUrl: string | null;
  role: OrgRole;
  anonymous: boolean;
}

/**
 * 账号是不是某个组织的匿名访客（`org_anonymous_accounts`）。匿名访客没有登录方式，只能以 guest 身份
 * 代表 IM 里未绑定的人：不能被授予别的角色、成为 owner、指派为 agent 负责人、加入别的组织或被移出。
 */
// org-filter: an anonymous guest account is one org's guest and can join no other org, so the
// question "is this account any org's anonymous guest" is account-wide by design
export async function isAnonymousGuest(db: KernelSchemaDb, accountId: string): Promise<boolean> {
  const row = await db
    .selectFrom("org_anonymous_accounts")
    .select("account_id")
    .where("account_id", "=", accountId)
    .executeTakeFirst();
  return row !== undefined;
}

/** 目标是匿名访客 → `409 member.anonymous_guest`。 */
export async function rejectAnonymousGuest(db: KernelSchemaDb, accountId: string): Promise<void> {
  if (await isAnonymousGuest(db, accountId)) {
    throw new ApiError(
      "member.anonymous_guest",
      "The anonymous guest of an organization cannot be given a role, ownership or agents, invited or removed",
    );
  }
}

/** Extras of {@link MembersService.changeRole} and {@link MembersService.remove}. */
export interface MemberWriteOptions {
  /** Goes into the audit event (a write through the Platform tool says so). */
  auditDetail?: Record<string, unknown>;
  /**
   * Runs under the org row lock with the roles read there, before the service's own checks; throws
   * to refuse (the Platform tool's limits, platform web parity spec §7.2).
   */
  guard?: (actorRole: OrgRole, targetRole: OrgRole) => void;
}

/**
 * 成员服务。发起人只传账号 id，角色由服务在组织行锁内实时读取，调用方无法传入过期角色。所有写操作在事务内先 `SELECT … FROM orgs WHERE id = $1 FOR NO KEY UPDATE`，
 * 把同一组织的成员变更串行化（多副本下两个 owner 并发互相降级也恰好剩一个 owner）。
 */
@Injectable()
export class MembersService {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(OrgLock) private readonly orgLock: OrgLock,
    /** Removing and leaving go through offboarding. */
    @Inject(Offboarding) private readonly offboarding: Offboarding,
    @Optional() @Inject(CacheService) private readonly budgetCache?: CacheService,
  ) {}

  private async budgetSettings(orgId: string, targetId: string) {
    await this.requireMember(orgId, targetId);
    const row = await this.db
      .selectFrom("orgs")
      .select("settings")
      .where("id", "=", orgId)
      .executeTakeFirstOrThrow();
    return row.settings as Record<string, unknown>;
  }

  private async budgetView(settings: Record<string, unknown>, targetId: string) {
    const platform = await readPlatformModelBudgets(this.db.db);
    return {
      budget: readMemberBudget(settings, targetId),
      effective: resolveModelBudgets(platform, settings, targetId).member,
    };
  }

  async modelBudget(orgId: string, targetId: string) {
    const view = await this.budgetView(await this.budgetSettings(orgId, targetId), targetId);
    return {
      ...view,
      modelBudgetUsage: await readSettledModelUsage(this.db.db, orgId, targetId, new Date()),
    };
  }

  async setModelBudget(
    orgId: string,
    targetId: string,
    budget: ModelBudget | null,
    actorAccountId: string,
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ) {
    return withOrderedLocks(
      () => this.orgLock.lockFor(orgId, actorAccountId, "org.members.manage"),
      () =>
        this.setModelBudgetIn(orgId, targetId, budget, actorAccountId, actorTokenId, auditDetail),
    );
  }

  @Transactional()
  private async setModelBudgetIn(
    orgId: string,
    targetId: string,
    budget: ModelBudget | null,
    actorAccountId: string,
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ) {
    await this.orgLock.lockAndAuthorize(orgId, actorAccountId, "org.members.manage");
    const stored = await this.budgetSettings(orgId, targetId);
    const overrides = { ...StoredMemberBudgetsSchema.parse(stored.memberModelBudgets) };
    const previous = Object.hasOwn(overrides, targetId) ? overrides[targetId] : null;
    if (budget === null) delete overrides[targetId];
    else overrides[targetId] = budget;
    const updated = { ...stored, memberModelBudgets: overrides };
    await this.db
      .updateTable("orgs")
      .set({ settings: JSON.stringify(updated) })
      .where("id", "=", orgId)
      .execute();
    afterCommit(() => this.budgetCache?.del(orgModelBudgetCacheKey(orgId)));
    await audit(this.db.db, {
      actorAccountId,
      ...(actorTokenId !== undefined && { actorTokenId }),
      orgId,
      action: "org.member.model_budget_updated",
      target: targetId,
      detail: { before: previous, after: budget, ...auditDetail },
    });
    return this.budgetView(updated, targetId);
  }

  /** Every member of the org, by join time (the internal callers and the admin console's org page). */
  async list(orgId: string): Promise<Member[]> {
    return this.read(orgId);
  }

  /**
   * Every member of the org in the compact directory shape, by join time (the web's owner pickers
   * and member names; the members table reads {@link page}).
   */
  async directory(orgId: string): Promise<MemberDirectoryEntry[]> {
    return (await this.list(orgId)).map((m) => ({
      accountId: m.account.id,
      displayName: m.account.displayName,
      email: m.account.email,
      avatarUrl: m.account.avatarUrl,
      role: m.role,
      anonymous: m.anonymous,
    }));
  }

  /**
   * One page of the org's members by join time (then account id), by page number without a
   * snapshot (table pagination spec §2.3: memberships are edited in place); `q` keeps those whose
   * display name or email contains it.
   */
  async page(orgId: string, q: { page: number; size: number; q?: string }): Promise<Page<Member>> {
    assertReadablePage(q.page, q.size);
    const counted = await cappedCount(this.db.db, this.matching(orgId, q.q), PAGED_TOTAL_CAP);
    const items = await this.read(orgId, q.q, {
      offset: pageOffset(q.page, q.size),
      limit: q.size,
    });
    return pageOf(items, q, counted);
  }

  /** The org's memberships with their accounts, those matching `q` when given (not empty). */
  private matching(orgId: string, q?: string) {
    let query = this.db
      .selectFrom("memberships")
      .innerJoin("accounts", "accounts.id", "memberships.account_id")
      .leftJoin("org_anonymous_accounts", (j) =>
        j
          .onRef("org_anonymous_accounts.org_id", "=", "memberships.org_id")
          .onRef("org_anonymous_accounts.account_id", "=", "memberships.account_id"),
      )
      .where("memberships.org_id", "=", orgId);
    // an empty search (the route trims it) is no search
    if (q !== undefined && q !== "") {
      const like = `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
      query = query.where(
        sql<boolean>`(accounts.display_name ILIKE ${like} ESCAPE '\\'
          OR accounts.email ILIKE ${like} ESCAPE '\\')`,
      );
    }
    return query;
  }

  /** The matching members by join time, then account id; one window of them when given. */
  private async read(
    orgId: string,
    q?: string,
    window?: { offset: number; limit: number },
  ): Promise<Member[]> {
    const rows = await this.matching(orgId, q)
      .select((eb) => [
        "accounts.id",
        "accounts.display_name",
        "accounts.email",
        "memberships.role",
        "memberships.created_at",
        "org_anonymous_accounts.account_id as anonymous_id",
        ...avatarColumns(eb, "accounts", "account"),
      ])
      .orderBy("memberships.created_at")
      // the membership's column (the same value as accounts.id), so the index
      // (org_id, created_at, account_id) serves the tie-break
      .orderBy("memberships.account_id")
      .$if(window !== undefined, (x) =>
        x.offset(window?.offset ?? 0).limit(window?.limit ?? PAGED_TOTAL_CAP),
      )
      .execute();
    return rows.map((r) => ({
      account: {
        id: r.id,
        displayName: r.display_name,
        email: r.email,
        avatarUrl: personAvatarUrl(r, "account", r.id),
      },
      role: r.role,
      joinedAt: r.created_at,
      anonymous: r.anonymous_id !== null,
    }));
  }

  /**
   * 加入成员（邀请接受等，手动加入的唯一入口）；已是成员 → `member.already_exists`；匿名访客 → `member.anonymous_guest`。
   * 同一事务删除此人在该组织的通讯录排除（Ruling A20：手动重新加入后，通讯录同步恢复照常管理此人）。
   * `actorAccountId` 仅用于审计。In the caller's transaction when there is one.
   */
  @Transactional()
  async add(
    orgId: string,
    accountId: string,
    role: OrgRole,
    actorAccountId: string,
  ): Promise<void> {
    await this.orgLock.lock(orgId);
    await lockAccountForAdmission(this.db, accountId);
    await rejectAnonymousGuest(this.db.db, accountId);
    if (await this.roleIn(orgId, accountId)) {
      throw new ApiError("member.already_exists", "Account is already a member");
    }
    await this.db
      .insertInto("memberships")
      .values({ org_id: orgId, account_id: accountId, role })
      .execute();
    await this.db
      .deleteFrom("directory_exclusions")
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .execute();
    await audit(this.db.db, {
      actorAccountId,
      orgId,
      action: "org.member.added",
      target: accountId,
      detail: { role },
    });
  }

  /**
   * 改角色：授予或撤销 owner、或改动一个 owner，只有 owner 能做（`org.owner_required`）；
   * admin 只能在 guest / member / admin 之间调整非 owner。操作后 owner 数为 0 → `org.last_owner`。
   * 发起人的角色在组织行锁内实时重读（spec 3.6 R5）：已不是成员或低于 admin → `forbidden`。
   * 目标是匿名访客 → `member.anonymous_guest`。
   */
  async changeRole(
    orgId: string,
    targetId: string,
    role: OrgRole,
    actorAccountId: string,
    actorTokenId?: string,
    opts: MemberWriteOptions = {},
  ): Promise<void> {
    await this.changeRoleIn(orgId, targetId, role, actorAccountId, actorTokenId, opts);
  }

  @Transactional()
  private async changeRoleIn(
    orgId: string,
    targetId: string,
    role: OrgRole,
    actorAccountId: string,
    actorTokenId: string | undefined,
    opts: MemberWriteOptions,
  ): Promise<void> {
    const { role: actorRole } = await this.orgLock.lockAndAuthorize(
      orgId,
      actorAccountId,
      "org.members.manage",
    );
    const before = await this.requireMember(orgId, targetId);
    opts.guard?.(actorRole, before);
    await rejectAnonymousGuest(this.db.db, targetId);
    if ((role === "owner" || before === "owner") && actorRole !== "owner") {
      throw new ApiError("org.owner_required", "Only an owner can change owner roles");
    }
    if (before === role) return;
    await this.setRole(orgId, targetId, role);
    await this.assertHasOwner(orgId);
    await audit(this.db.db, {
      actorAccountId,
      ...(actorTokenId !== undefined && { actorTokenId }),
      orgId,
      action: "org.member.role_changed",
      target: targetId,
      detail: { from: before, to: role, ...opts.auditDetail },
    });
  }

  /**
   * 移出成员：权限规则同 changeRole（移除 owner 须发起人是 owner）；移除最后一个 owner → `org.last_owner`。
   * 走离职处理（{@link Offboarding.offboard}，原因 `removed`），与之同一事务；提交后写吊销标记、发布事件。
   * 匿名访客不能移出（`member.anonymous_guest`；不再需要匿名访问时把渠道连接改回绑定策略）。
   */
  async remove(
    orgId: string,
    targetId: string,
    actorAccountId: string,
    actorTokenId?: string,
    opts: MemberWriteOptions = {},
  ): Promise<void> {
    await this.removeIn(orgId, targetId, actorAccountId, actorTokenId, opts);
  }

  @Transactional()
  private async removeIn(
    orgId: string,
    targetId: string,
    actorAccountId: string,
    actorTokenId: string | undefined,
    opts: MemberWriteOptions,
  ): Promise<OffboardResult> {
    // an unauthorized call is refused before it holds off the org's run writes
    await this.orgLock.precheck(orgId, actorAccountId, "org.members.manage");
    // offboarding: the org admission lock first (`Offboarding.offboard`)
    await this.orgLock.lockForRemoval(orgId);
    const { role: actorRole } = await this.orgLock.lockAndAuthorize(
      orgId,
      actorAccountId,
      "org.members.manage",
    );
    const before = await this.requireMember(orgId, targetId);
    opts.guard?.(actorRole, before);
    await rejectAnonymousGuest(this.db.db, targetId);
    if (before === "owner" && actorRole !== "owner") {
      throw new ApiError("org.owner_required", "Only an owner can remove an owner");
    }
    const actor = { actorAccountId, ...(actorTokenId !== undefined && { actorTokenId }) };
    const res = await this.offboarding.offboard(orgId, targetId, "removed", actor);
    // the revocation markers and events follow the root commit (hints; none after a rollback)
    afterCommit(() => this.offboarding.afterOffboard(res));
    await audit(this.db.db, {
      ...actor,
      orgId,
      action: "org.member.removed",
      target: targetId,
      detail: { role: before, ...opts.auditDetail },
    });
    return res;
  }

  /** 主动离开：走离职处理（原因 `left`）；最后一个 owner → `org.last_owner`。 */
  async leave(orgId: string, accountId: string, actorTokenId?: string): Promise<void> {
    await this.leaveIn(orgId, accountId, actorTokenId);
  }

  @Transactional()
  private async leaveIn(
    orgId: string,
    accountId: string,
    actorTokenId: string | undefined,
  ): Promise<OffboardResult> {
    await this.orgLock.lockForRemoval(orgId);
    await this.orgLock.lock(orgId);
    const before = await this.requireMember(orgId, accountId);
    const actor = {
      actorAccountId: accountId,
      ...(actorTokenId !== undefined && { actorTokenId }),
    };
    const res = await this.offboarding.offboard(orgId, accountId, "left", actor);
    afterCommit(() => this.offboarding.afterOffboard(res));
    await audit(this.db.db, {
      ...actor,
      orgId,
      action: "org.member.left",
      target: accountId,
      detail: { role: before },
    });
    return res;
  }

  /**
   * 转让所有权：from 必须是 owner（`org.owner_required`）；to 必须是成员（`member.not_found`）且不是匿名访客
   * （`member.anonymous_guest`）；to → owner、from → admin。
   */
  async transferOwnership(
    orgId: string,
    fromAccountId: string,
    toAccountId: string,
    actorTokenId?: string,
  ): Promise<void> {
    if (fromAccountId === toAccountId) {
      throw new ApiError("validation_failed", "Cannot transfer ownership to yourself");
    }
    await this.transferIn(orgId, fromAccountId, toAccountId, actorTokenId);
  }

  @Transactional()
  private async transferIn(
    orgId: string,
    fromAccountId: string,
    toAccountId: string,
    actorTokenId: string | undefined,
  ): Promise<void> {
    await this.orgLock.lock(orgId);
    const fromRole = await this.roleIn(orgId, fromAccountId);
    if (fromRole !== "owner") {
      throw new ApiError("org.owner_required", "Only an owner can transfer ownership");
    }
    const toRole = await this.requireMember(orgId, toAccountId);
    await rejectAnonymousGuest(this.db.db, toAccountId);
    await this.setRole(orgId, toAccountId, "owner");
    await this.setRole(orgId, fromAccountId, "admin");
    await this.assertHasOwner(orgId);
    await audit(this.db.db, {
      actorAccountId: fromAccountId,
      ...(actorTokenId !== undefined && { actorTokenId }),
      orgId,
      action: "org.ownership_transferred",
      target: toAccountId,
      detail: {
        from: fromAccountId,
        to: toAccountId,
        fromRole: { before: fromRole, after: "admin" },
        toRole: { before: toRole, after: "owner" },
      },
    });
  }

  private async roleIn(orgId: string, accountId: string): Promise<OrgRole | undefined> {
    const r = await this.db
      .selectFrom("memberships")
      .select("role")
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .executeTakeFirst();
    return r?.role;
  }

  private async requireMember(orgId: string, accountId: string): Promise<OrgRole> {
    const role = await this.roleIn(orgId, accountId);
    if (!role) throw new ApiError("member.not_found", "Member not found");
    return role;
  }

  private async setRole(orgId: string, accountId: string, role: OrgRole): Promise<void> {
    if (role === "owner") await lockAccountForAdmission(this.db, accountId);
    await this.db
      .updateTable("memberships")
      .set({ role, updated_at: new Date() })
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .execute();
  }

  private async assertHasOwner(orgId: string): Promise<void> {
    const owner = await survivingOwners(this.db.db, orgId).select("accounts.id").executeTakeFirst();
    if (!owner) {
      throw new ApiError("org.last_owner", "An organization must keep at least one owner");
    }
  }
}
