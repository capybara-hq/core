import { randomBytes, randomUUID } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import { type Selectable, sql } from "kysely";
import { z } from "zod";
import type { ApiTokensTable } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OrgLock } from "../orgs/org-lock.js";
import { roleAtLeast } from "../orgs/roles.js";
import { audit } from "./audit.js";
import { lockAccountForAdmission } from "./erasure-admission.js";
import { sha256Hex } from "./hash.js";

export interface ApiTokenRecord {
  id: string;
  kind: "personal" | "service";
  accountId: string | null;
  orgId: string | null;
  role: "admin" | "member" | "guest" | null;
  name: string;
  createdAt: Date;
  lastUsedAt: Date | null;
  expiresAt: Date | null;
}

/** 令牌过期时间：完整 ISO 8601 datetime 字符串（`2099-01-01T00:00:00Z`），必须晚于当前时间；解析为 `Date`。 */
export const FutureIsoDate = z.iso
  .datetime()
  .refine((s) => new Date(s).getTime() > Date.now(), "must be in the future")
  .transform((s) => new Date(s));

type Scope = { accountId: string } | { orgId: string };

const PREFIX = { personal: "cap_pat_", service: "cap_svc_" } as const;
const tokenTouchDue = sql<boolean>`(last_used_at is null or last_used_at < now() - interval '5 minutes')`;

function toRecord(r: Selectable<ApiTokensTable>): ApiTokenRecord {
  return {
    id: r.id,
    kind: r.kind,
    accountId: r.account_id,
    orgId: r.org_id,
    role: r.role,
    name: r.name,
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at,
    expiresAt: r.expires_at,
  };
}

function validate(input: { name: string; expiresAt?: Date | undefined }): void {
  if (input.name.length < 1 || input.name.length > 100) {
    throw new ApiError("validation_failed", "Token name must be 1-100 characters");
  }
  if (input.expiresAt !== undefined && !(input.expiresAt.getTime() > Date.now())) {
    throw new ApiError("validation_failed", "Token expiry must be in the future");
  }
}

/**
 * API 令牌服务：个人令牌（`cap_pat_`，代表账号本人）与服务令牌（`cap_svc_`，属于组织、带角色）。
 * 库里只存 sha256；明文只在创建时返回一次。
 */
@Injectable()
export class ApiTokenService {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(OrgLock) private readonly orgLock: OrgLock,
  ) {}

  @Transactional()
  async createPersonal(
    accountId: string,
    input: { name: string; expiresAt?: Date | undefined },
  ): Promise<{ token: string; record: ApiTokenRecord }> {
    await lockAccountForAdmission(this.db, accountId);
    validate(input);
    // org-filter: deployment-wide account token write with a null org_id.
    return asPlatform("Create the account's personal token without an org", async () => {
      const created = await this.insertToken("personal", {
        account_id: accountId,
        org_id: null,
        role: null,
        name: input.name,
        created_by: accountId,
        expires_at: input.expiresAt ?? null,
      });
      await audit(this.db.db, {
        actorAccountId: accountId,
        action: "account.token_created",
        target: created.record.id,
        detail: {
          tokenId: created.record.id,
          name: created.record.name,
          scope: "personal",
          expiresAt: created.record.expiresAt ? created.record.expiresAt.toISOString() : null,
        },
      });
      return created;
    });
  }

  async createService(
    orgId: string,
    input: {
      name: string;
      role: "admin" | "member" | "guest";
      createdBy: string;
      expiresAt?: Date | undefined;
    },
  ): Promise<{ token: string; record: ApiTokenRecord }> {
    validate(input);
    return this.insertToken("service", {
      account_id: null,
      org_id: orgId,
      role: input.role,
      name: input.name,
      created_by: input.createdBy,
      expires_at: input.expiresAt ?? null,
    });
  }

  /**
   * 以账号身份创建服务令牌：在组织行锁内实时重读发起人角色（spec 3.6 R5），
   * 须具备 `org.tokens.manage` 且令牌角色不高于发起人角色，否则 `forbidden`；同一事务写审计（不含令牌明文）。
   */
  @Transactional()
  async createServiceAs(
    orgId: string,
    actorAccountId: string,
    input: { name: string; role: "admin" | "member" | "guest"; expiresAt?: Date | undefined },
  ): Promise<{ token: string; record: ApiTokenRecord }> {
    validate(input);
    const { role } = await this.orgLock.lockAndAuthorize(
      orgId,
      actorAccountId,
      "org.tokens.manage",
    );
    if (!roleAtLeast(role, input.role)) {
      throw new ApiError("forbidden", "Insufficient organization role");
    }
    const created = await this.insertToken("service", {
      account_id: null,
      org_id: orgId,
      role: input.role,
      name: input.name,
      created_by: actorAccountId,
      expires_at: input.expiresAt ?? null,
    });
    await audit(this.db.db, {
      actorAccountId,
      orgId,
      action: "org.service_token.created",
      target: created.record.id,
      detail: { name: input.name, role: input.role },
    });
    return created;
  }

  /**
   * 以账号身份吊销组织服务令牌并写审计（同一事务）：同 createServiceAs 在组织行锁内实时复核发起人角色
   * （组织不存在 / 已删除 → `org.not_found`，无 `org.tokens.manage` → `forbidden`）；不在该组织内 → `token.not_found`。
   */
  @Transactional()
  async revokeServiceAs(orgId: string, tokenId: string, actorAccountId: string): Promise<void> {
    await this.orgLock.lockAndAuthorize(orgId, actorAccountId, "org.tokens.manage");
    await this.revoke(tokenId, { orgId });
    await audit(this.db.db, {
      actorAccountId,
      orgId,
      action: "org.service_token.revoked",
      target: tokenId,
    });
  }

  /** 校验令牌明文；未知、已吊销、已过期或前缀不对一律返回 null。 */
  async authenticate(token: string): Promise<ApiTokenRecord | null> {
    let kind: "personal" | "service" | undefined;
    if (token.startsWith(PREFIX.personal)) {
      kind = "personal";
    } else if (token.startsWith(PREFIX.service)) {
      kind = "service";
    }
    if (!kind) return null;
    return asPlatform("Authenticate the token before an org is known", async () => {
      // org-filter: deployment-wide lookup by token hash before any org is known; the record carries
      // the token's org (or none for a personal token)
      const row = await this.db
        .selectFrom("api_tokens")
        .selectAll()
        .select(tokenTouchDue.as("touch_due"))
        .where("token_hash", "=", sha256Hex(token))
        .where("kind", "=", kind)
        .where("revoked_at", "is", null)
        .where((eb) =>
          eb.or([eb("expires_at", "is", null), eb("expires_at", ">", sql<Date>`now()`)]),
        )
        .executeTakeFirst();
      if (!row) return null;
      const record = toRecord(row);
      // Skip the usual no-op write. The write also checks the deadline for concurrent callers.
      if (!row.touch_due) return record;
      // org-filter: deployment-wide update by primary key of the token authenticated above.
      const touched = await this.db
        .updateTable("api_tokens")
        .set({ last_used_at: sql<Date>`now()` })
        .where("id", "=", row.id)
        .where(tokenTouchDue)
        .returning("last_used_at")
        .executeTakeFirst();
      if (touched) record.lastUsedAt = touched.last_used_at;
      return record;
    });
  }

  /** 列出该 scope 下未吊销的令牌（含已过期），按创建时间升序。 */
  // org-filter: scoped() filters a service token by org_id and a personal one (org_id null) by
  // account_id
  async list(scope: Scope): Promise<ApiTokenRecord[]> {
    const read = () =>
      this.scoped(this.db.selectFrom("api_tokens").selectAll(), scope)
        .where("revoked_at", "is", null)
        .orderBy("created_at")
        .orderBy("id")
        .execute();
    // org-filter: deployment-wide account token lookup for personal tokens.
    const rows =
      "accountId" in scope
        ? await asPlatform("List an account's personal tokens", read)
        : await read();
    return rows.map(toRecord);
  }

  /** Revokes a token (in the context's transaction when there is one); missing, revoked or out of scope → `token.not_found`. */
  // org-filter: scoped() filters a service token by org_id and a personal one (org_id null) by
  // account_id
  @Transactional()
  async revoke(id: string, scope: Scope, opts: { actorAccountId?: string } = {}): Promise<void> {
    const write = () =>
      this.scoped(this.db.updateTable("api_tokens").set({ revoked_at: sql<Date>`now()` }), scope)
        .where("id", "=", id)
        .where("revoked_at", "is", null)
        .returning(["id", "name", "expires_at"])
        .executeTakeFirst();
    if ("accountId" in scope) {
      // org-filter: deployment-wide account token revocation for personal tokens.
      await asPlatform("Revoke an account's personal token", async () => {
        const revoked = await write();
        if (!revoked) throw new ApiError("token.not_found", "Token not found");
        await audit(this.db.db, {
          actorAccountId: opts.actorAccountId ?? scope.accountId,
          action: "account.token_revoked",
          target: revoked.id,
          detail: {
            tokenId: revoked.id,
            name: revoked.name,
            scope: "personal",
            expiresAt: revoked.expires_at ? revoked.expires_at.toISOString() : null,
          },
        });
      });
      return;
    }
    const revoked = await write();
    if (!revoked) throw new ApiError("token.not_found", "Token not found");
  }

  /** Revokes the org's service tokens (in the context's transaction when there is one). */
  async revokeAllForOrg(orgId: string): Promise<void> {
    await this.db
      .updateTable("api_tokens")
      .set({ revoked_at: sql<Date>`now()` })
      .where("kind", "=", "service")
      .where("org_id", "=", orgId)
      .where("revoked_at", "is", null)
      .execute();
  }

  async revokeAllPersonal(accountId: string): Promise<void> {
    await revokePersonalTokens(this.db, accountId);
  }

  private scoped<
    Q extends {
      where(col: "kind" | "account_id" | "org_id", op: "=", v: string): Q;
    },
  >(q: Q, scope: Scope): Q {
    return "accountId" in scope
      ? q.where("kind", "=", "personal").where("account_id", "=", scope.accountId)
      : q.where("kind", "=", "service").where("org_id", "=", scope.orgId);
  }

  private async insertToken(
    kind: "personal" | "service",
    values: {
      account_id: string | null;
      org_id: string | null;
      role: "admin" | "member" | "guest" | null;
      name: string;
      created_by: string;
      expires_at: Date | null;
    },
  ): Promise<{ token: string; record: ApiTokenRecord }> {
    const token = PREFIX[kind] + randomBytes(32).toString("base64url");
    const row = await this.db
      .insertInto("api_tokens")
      .values({ id: randomUUID(), kind, token_hash: sha256Hex(token), ...values })
      .returningAll()
      .executeTakeFirstOrThrow();
    return { token, record: toRecord(row) };
  }
}

/** Revokes the account-wide credentials in the caller's transaction. */
export async function revokePersonalTokens(db: KernelDb, accountId: string): Promise<void> {
  await asPlatform("Revoke all personal tokens for an account", async () => {
    // org-filter: deployment-wide account token revocation (personal tokens have a null org_id).
    await db
      .updateTable("api_tokens")
      .set({ revoked_at: sql<Date>`now()` })
      .where("kind", "=", "personal")
      .where("account_id", "=", accountId)
      .where("revoked_at", "is", null)
      .execute();
  });
}
