import { randomBytes, randomUUID } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import { type Selectable, sql } from "kysely";
import type { InvitationsTable } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { type Account, AccountsService } from "../identity/accounts.js";
import { audit } from "../identity/audit.js";
import { sha256Hex } from "../identity/hash.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import {
  assertReadablePage,
  cappedCount,
  PAGED_TOTAL_CAP,
  type Page,
  pageOf,
  pageOffset,
} from "../infra/paging/paged-read.js";
import { MembersService } from "./members.service.js";
import { OrgLock } from "./org-lock.js";
import { type OrgRole, roleAtLeast } from "./roles.js";

/** 可邀请的角色（owner 只能经转让获得）。 */
export const INVITABLE_ROLES = ["admin", "member", "guest"] as const;
export type InvitableRole = (typeof INVITABLE_ROLES)[number];

export const DEFAULT_INVITATION_HOURS = 168;
export const MAX_INVITATION_HOURS = 720;

const TOKEN_PREFIX = "cap_inv_";

export type Invitation = {
  id: string;
  orgId: string;
  role: InvitableRole;
  createdBy: string | null;
  createdAt: Date;
  expiresAt: Date;
  acceptedAt: Date | null;
  revokedAt: Date | null;
};

/** Extras of {@link InvitationsService.create}. */
export interface InvitationCreateOptions {
  auditDetail?: Record<string, unknown>;
  inTransaction?: (invitation: Invitation, token: string) => Promise<void>;
}

export type InvitationStatus = "pending" | "accepted" | "expired" | "revoked";

export type AcceptAs =
  | { accountId: string }
  | { signup: { login: string; password: string; displayName: string } };

function toInvitation(r: Selectable<InvitationsTable>): Invitation {
  return {
    id: r.id,
    orgId: r.org_id,
    role: r.role,
    createdBy: r.created_by,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    acceptedAt: r.accepted_at,
    revokedAt: r.revoked_at,
  };
}

const invalid = () => new ApiError("invitation.invalid", "Invitation is invalid");
const forbidden = () => new ApiError("forbidden", "Insufficient organization role");

/**
 * 组织邀请。令牌 `cap_inv_` + 32 字节 base64url，库里只存 SHA-256（按 hash 在 SQL 里查找）。
 * 写操作（create / revoke）与成员服务一样先锁组织行，并在锁内实时重读发起人角色（只接收账号 id，不接收角色）。
 * 加锁顺序统一为「组织行 → 邀请行」，accept 也先锁组织行，避免与 revoke 死锁。
 */
@Injectable()
export class InvitationsService {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(AccountsService) private readonly accounts: AccountsService,
    @Inject(MembersService) private readonly members: MembersService,
    @Inject(OrgLock) private readonly orgLock: OrgLock,
  ) {}

  /**
   * `opts.auditDetail` goes into the audit event (a write through the Platform tool says so);
   * `opts.inTransaction` runs in the creation's transaction with the new invitation and its token
   * (the Platform tool seals the token there for the person who approved the call).
   */
  async create(
    orgId: string,
    input: { role: InvitableRole; expiresInHours?: number | undefined },
    actorAccountId: string,
    actorTokenId?: string,
    opts: InvitationCreateOptions = {},
  ): Promise<{ invitation: Invitation; token: string }> {
    if (!(INVITABLE_ROLES as readonly string[]).includes(input.role)) {
      throw new ApiError("validation_failed", "Role cannot be invited");
    }
    const hours = input.expiresInHours ?? DEFAULT_INVITATION_HOURS;
    if (!Number.isInteger(hours) || hours < 1 || hours > MAX_INVITATION_HOURS) {
      throw new ApiError(
        "validation_failed",
        `expiresInHours must be an integer between 1 and ${MAX_INVITATION_HOURS}`,
      );
    }
    const token = TOKEN_PREFIX + randomBytes(32).toString("base64url");
    return this.createIn(orgId, input.role, hours, token, actorAccountId, actorTokenId, opts);
  }

  @Transactional()
  private async createIn(
    orgId: string,
    role: InvitableRole,
    hours: number,
    token: string,
    actorAccountId: string,
    actorTokenId: string | undefined,
    opts: InvitationCreateOptions,
  ): Promise<{ invitation: Invitation; token: string }> {
    const input = { role };
    const { role: actorRole } = await this.orgLock.lockAndAuthorize(
      orgId,
      actorAccountId,
      "org.invitations.manage",
    );
    if (!roleAtLeast(actorRole, input.role)) throw forbidden();
    const row = await this.db
      .insertInto("invitations")
      .values({
        id: randomUUID(),
        org_id: orgId,
        role: input.role,
        token_hash: sha256Hex(token),
        created_by: actorAccountId,
        expires_at: sql<Date>`now() + make_interval(hours => ${hours})`,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await audit(this.db.db, {
      actorAccountId,
      ...(actorTokenId !== undefined && { actorTokenId }),
      orgId,
      action: "org.invitation.created",
      target: row.id,
      detail: { role: input.role, expiresAt: row.expires_at.toISOString(), ...opts.auditDetail },
    });
    const invitation = toInvitation(row);
    await opts.inTransaction?.(invitation, token);
    return { invitation, token };
  }

  /** Every invitation of the org with its status, oldest first (internal callers). */
  async list(orgId: string): Promise<InvitationView[]> {
    const rows = await this.invitationsOf(orgId)
      .selectAll()
      .select(sql<boolean>`expires_at <= now()`.as("expired"))
      .orderBy("created_at")
      .orderBy("id")
      .execute();
    return rows.map(invitationViewOf);
  }

  /**
   * One page of every invitation ever made in the org, newest first (`created_at`, then id), by
   * page number without a snapshot (table pagination spec §2.3: an invitation's status changes
   * in place).
   */
  async page(orgId: string, q: { page: number; size: number }): Promise<Page<InvitationView>> {
    assertReadablePage(q.page, q.size);
    const counted = await cappedCount(this.db.db, this.invitationsOf(orgId), PAGED_TOTAL_CAP);
    const rows = await this.invitationsOf(orgId)
      .selectAll()
      .select(sql<boolean>`expires_at <= now()`.as("expired"))
      .orderBy("created_at", "desc")
      .orderBy("id", "desc")
      .offset(pageOffset(q.page, q.size))
      .limit(q.size)
      .execute();
    return pageOf(rows.map(invitationViewOf), q, counted);
  }

  private invitationsOf(orgId: string) {
    return this.db.selectFrom("invitations").where("org_id", "=", orgId);
  }

  /** 撤销；不属于该组织 → `invitation.invalid`；已接受 → `invitation.used`；已撤销则无操作。 */
  @Transactional()
  async revoke(
    orgId: string,
    id: string,
    actorAccountId: string,
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<void> {
    await this.orgLock.lockAndAuthorize(orgId, actorAccountId, "org.invitations.manage");
    const row = await this.db
      .selectFrom("invitations")
      .selectAll()
      .where("id", "=", id)
      .where("org_id", "=", orgId)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw invalid();
    if (row.accepted_at) throw new ApiError("invitation.used", "Invitation was already used");
    if (row.revoked_at) return;
    await this.db
      .updateTable("invitations")
      .set({ revoked_at: sql<Date>`now()` })
      .where("id", "=", id)
      .where("org_id", "=", orgId)
      .execute();
    await audit(this.db.db, {
      actorAccountId,
      ...(actorTokenId !== undefined && { actorTokenId }),
      orgId,
      action: "org.invitation.revoked",
      target: id,
      detail: { role: row.role, ...auditDetail },
    });
  }

  async preview(
    token: string,
  ): Promise<{ org: { id: string; name: string }; role: InvitableRole; expiresAt: Date }> {
    const r = await this.classify(token);
    return { org: { id: r.org_id, name: r.org_name }, role: r.role, expiresAt: r.expires_at };
  }

  /**
   * 接受邀请，单个事务：按 hash 读邀请并分类错误 →（signup 时建账号）→ 锁组织行
   * → 条件 UPDATE 占用邀请（0 行则重新分类，并发的后到者得到 `invitation.used`）→ 加入成员（`members.add` 检查已是成员 → `member.already_exists`，整体回滚含邀请占用）。任何一步失败整体回滚。
   * signup 时先在事务外分类一次（无效令牌不白跑 scrypt），再在 BEGIN 之前算好密码哈希，
   * 事务内只有读写，连接不会在 scrypt 期间处于 idle in transaction。
   */
  async accept<T = undefined>(
    token: string,
    who: AcceptAs,
    inTx?: (account: Account) => Promise<T>,
  ): Promise<{ account: Account; orgId: string; role: OrgRole; extra: T | undefined }> {
    let existing: Account | undefined;
    let passwordHash: string | undefined;
    if ("accountId" in who) {
      existing = await this.accounts.get(who.accountId);
      if (!existing) throw new ApiError("account.not_found", "Account not found");
    } else {
      await this.classify(token);
      passwordHash = await this.accounts.hashNewPassword(who.signup.password);
    }
    return this.acceptIn(token, who, existing, passwordHash, inTx);
  }

  @Transactional()
  private async acceptIn<T>(
    token: string,
    who: AcceptAs,
    existing: Account | undefined,
    passwordHash: string | undefined,
    inTx: ((account: Account) => Promise<T>) | undefined,
  ): Promise<{ account: Account; orgId: string; role: OrgRole; extra: T | undefined }> {
    const inv = await this.classify(token);
    return withOrgScope(inv.org_id, async () => {
      // Create the account before locking the org. A later failure rolls back its creation.
      const account = existing ?? (await this.accounts.createLocal(signupOf(who), passwordHash));
      if (!(await this.orgLock.tryLock(inv.org_id))) throw invalid();
      const taken = await this.db
        .updateTable("invitations")
        .set({ accepted_at: sql<Date>`now()`, accepted_by: account.id })
        .where("id", "=", inv.id)
        .where("org_id", "=", inv.org_id)
        .where("accepted_at", "is", null)
        .where("revoked_at", "is", null)
        .where(sql<boolean>`expires_at > now()`)
        .returning("id")
        .executeTakeFirst();
      if (!taken) {
        await this.classify(token);
        throw new ApiError("invitation.used", "Invitation was already used");
      }
      await this.members.add(inv.org_id, account.id, inv.role, account.id);
      await audit(this.db.db, {
        actorAccountId: account.id,
        orgId: inv.org_id,
        action: "org.invitation.accepted",
        target: inv.id,
        detail: { role: inv.role, signup: "signup" in who },
      });
      // Invitation signup creates the session in the same transaction as the account.
      const extra = inTx ? await inTx(account) : undefined;
      return { account, orgId: inv.org_id, role: inv.role, extra };
    });
  }

  /**
   * 按令牌 hash 读邀请并分类：不存在、已撤销或组织已软删除 → `invitation.invalid`；
   * 已接受 → `invitation.used`；已过期 → `invitation.expired`。过期按数据库时间判定。
   */
  private async classify(token: string) {
    // org-filter: deployment-wide lookup by the invitation token hash before resolving its org.
    const r = await asPlatform("Find the invitation's org from its token", () =>
      this.db
        .selectFrom("invitations")
        .innerJoin("orgs", "orgs.id", "invitations.org_id")
        .select([
          "invitations.id",
          "invitations.org_id",
          "invitations.role",
          "invitations.expires_at",
          "invitations.accepted_at",
          "invitations.revoked_at",
          "orgs.name as org_name",
          "orgs.deleted_at as org_deleted_at",
        ])
        .select(sql<boolean>`invitations.expires_at <= now()`.as("expired"))
        .where("invitations.token_hash", "=", sha256Hex(token))
        .executeTakeFirst(),
    );
    if (!r || r.revoked_at || r.org_deleted_at) throw invalid();
    if (r.accepted_at) throw new ApiError("invitation.used", "Invitation was already used");
    if (r.expired) throw new ApiError("invitation.expired", "Invitation has expired");
    return r;
  }
}

function signupOf(who: AcceptAs): { login: string; password: string; displayName: string } {
  if (!("signup" in who)) throw new Error("unreachable");
  return who.signup;
}

/** An invitation as the list shows it: with its status. */
export type InvitationView = Invitation & { status: InvitationStatus };

function invitationViewOf({
  expired,
  ...r
}: Selectable<InvitationsTable> & { expired: boolean }): InvitationView {
  let status: InvitationStatus = "pending";
  if (r.revoked_at) status = "revoked";
  else if (r.accepted_at) status = "accepted";
  else if (expired) status = "expired";
  return { ...toInvitation(r), status };
}
