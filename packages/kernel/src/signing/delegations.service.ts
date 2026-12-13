import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  canonicalHost,
  DELEGATION_MAX_MS,
  type DelegationBody,
  delegationSubject,
  parseDelegationBody,
  type SignedApproval,
  type SignedStatement,
  statementDigestId,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import type { z } from "zod";
import { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { isExecutionMethod } from "../sandbox/operation-authority-types.js";
import { PermissionAuthorityLock } from "../sandbox/permission-authority-lock.js";
import { PermissionCeilingWrites } from "../sandbox/permission-ceiling-writes.js";
import type { DelegationInput } from "./dto.js";
import type { DeviceSigner } from "./live-delegation.js";
import { SignedOps } from "./signed-ops.js";
import { signingOrigin } from "./signing-keys.service.js";

export type DelegationPredecessor = { id: string; otherAccount: boolean } | null;

function dialog(b: DelegationBody, title: string | null, timeZone: string | null) {
  const expiry = (locale: string) => {
    if (timeZone)
      return new Intl.DateTimeFormat(locale, {
        dateStyle: "medium",
        timeStyle: "long",
        timeZone,
      }).format(b.expiresAt);
    // Without a stored zone, anchor the duration to issuance so opening the dialog later cannot extend it.
    const seconds = Math.floor((b.expiresAt - b.notBefore) / 1000);
    const [size, en, zh] =
      seconds % 86400 === 0
        ? ([86400, "day", "天"] as const)
        : seconds % 3600 === 0
          ? ([3600, "hour", "小时"] as const)
          : seconds % 60 === 0
            ? ([60, "minute", "分钟"] as const)
            : ([1, "second", "秒"] as const);
    const n = seconds / size;
    return locale === "en-US"
      ? `${n} ${en}${n === 1 ? "" : "s"} after this request was created`
      : `此请求创建 ${n} ${zh}后`;
  };
  const time = expiry("en-US");
  const zhTime = expiry("zh-CN");
  const outside = b.kinds.includes("outside-sandbox");
  const roots = JSON.stringify(b.directories ?? []);
  const hosts = JSON.stringify(b.hosts ?? []);
  const services = JSON.stringify(b.services ?? []);
  const scopes = JSON.stringify(b.serviceScopes ?? {});

  return {
    en: [
      `Until ${time}, allow Capybara to approve requests for this ${b.taskId ? "automation" : "conversation"} (${title || "Untitled conversation"}) on this computer. Even a compromised server could use these permissions for any request, including outside this ${b.taskId ? "automation" : "conversation"}.`,
      ...(b.kinds.includes("directory")
        ? [
            b.directories?.length
              ? `Write within these directories: ${roots}.`
              : "No additional directories.",
          ]
        : []),
      ...(b.kinds.includes("private-host") ? [`Reach private hosts: ${hosts}.`] : []),
      ...(b.kinds.includes("host-service")
        ? [`Use host services: ${services}. Service scopes: ${scopes}.`]
        : []),
      outside
        ? `While this is on, Capybara can run commands outside the sandbox on this computer without asking you, until ${time}.`
        : "Running commands outside the sandbox requires separate approval.",
    ].join("\n"),
    zh: [
      `到 ${zhTime} 之前，允许 Capybara 在这台电脑上自动批准此${b.taskId ? "自动化任务" : "对话"}（${title || "未命名对话"}）的请求。服务器一旦被攻破，攻击者可以在这些权限内执行任何请求，即使请求来自其他对话或任务。`,
      ...(b.kinds.includes("directory")
        ? [b.directories?.length ? `允许写入的目录：${roots}。` : "不允许写入其他目录。"]
        : []),
      ...(b.kinds.includes("private-host") ? [`允许访问的内网地址：${hosts}。`] : []),
      ...(b.kinds.includes("host-service")
        ? [`允许使用的主机服务：${services}。服务范围：${scopes}。`]
        : []),
      outside
        ? `开启后，到 ${zhTime} 之前，Capybara 可以不经询问在这台电脑的沙箱外运行命令。`
        : "在沙箱外运行命令需要单独批准。",
    ].join("\n"),
  };
}
@Injectable()
export class Delegations {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(SignedOps) private readonly ops: SignedOps,
    @Inject(PermissionAuthorityLock) private readonly locks: PermissionAuthorityLock,
    @Inject(PermissionCeilingWrites) private readonly ceilings: PermissionCeilingWrites,
  ) {}
  private async target(who: DeviceSigner, body: DelegationBody) {
    const { orgId, accountId, deviceId } = who;
    if (body.taskId) {
      const task = await this.db
        .selectFrom("automations")
        .select(["mode", "device_id", "conversation_id", "status", "name"])
        .where("org_id", "=", orgId)
        .where("id", "=", body.taskId)
        .where("account_id", "=", accountId)
        .executeTakeFirst();
      if (!task || task.status === "ended")
        throw new ApiError("not_found", "Automation unavailable.");
      if (task.mode === "new" && task.device_id === deviceId) return task.name;
      if (task.mode === "conversation" && task.conversation_id) {
        const conv = await this.db
          .selectFrom("conversations")
          .select("id")
          .where("org_id", "=", orgId)
          .where("id", "=", task.conversation_id)
          .where("deleted_at", "is", null)
          .where("device_id", "=", deviceId)
          .where("account_id", "=", accountId)
          .executeTakeFirst();
        if (conv) return task.name;
      }
    } else if (body.conversationId) {
      const conv = await this.db
        .selectFrom("conversations")
        .select("title")
        .where("org_id", "=", orgId)
        .where("id", "=", body.conversationId)
        .where("device_id", "=", deviceId)
        .where("account_id", "=", accountId)
        .where("deleted_at", "is", null)
        .where("parent_conversation_id", "is", null)
        .where("automation_id", "is", null)
        .where("kind", "=", "chat")
        .executeTakeFirst();
      if (conv) return conv.title;
    }
    throw new ApiError("not_found", "The delegation target is unavailable on this device.");
  }
  async prepare(who: DeviceSigner, input: z.infer<typeof DelegationInput>) {
    const { orgId, deviceId } = who;
    const issuedAt = Date.now();
    const expiresAt =
      input.expiresAt ??
      issuedAt + (input.taskId ? DELEGATION_MAX_MS.task : DELEGATION_MAX_MS.conversation);
    let subject: string;
    try {
      subject = delegationSubject({
        ...input,
        ...(input.hosts && { hosts: [...new Set(input.hosts.map(canonicalHost))] }),
        deviceId,
        notBefore: issuedAt,
        expiresAt,
      } as DelegationBody);
    } catch {
      throw new ApiError("validation_failed", "Choose a valid delegation scope and expiry.");
    }
    const body = parseDelegationBody(subject);
    const title = await this.target(who, body);
    const account = await this.db
      .selectFrom("accounts")
      .select("time_zone")
      .where("id", "=", who.accountId)
      .executeTakeFirstOrThrow();
    const statement: Omit<SignedStatement, "keysEpoch"> = {
      v: 1,
      origin: signingOrigin(this.config).origin,
      orgId,
      deviceId,
      issuedAt,
      expiresAt,
      kind: "delegation",
      lifetime: body.taskId ? "device" : "conversation",
      subject,
      nonce: randomBytes(16).toString("base64url"),
      text: dialog(body, title, account.time_zone),
      ...(body.conversationId && { conversationId: body.conversationId }),
    };
    return {
      ...who,
      statement,
      ...(body.conversationId && { conversationId: body.conversationId }),
      answerBy: Math.min(expiresAt, issuedAt + 600000),
    };
  }
  private scopedRows(who: DeviceSigner, subject: string) {
    const body = parseDelegationBody(subject);
    const rows = this.rows(who);
    return body.taskId
      ? rows.where("task_id", "=", body.taskId)
      : rows.where("conversation_id", "=", body.conversationId ?? "");
  }
  async prior(who: DeviceSigner, subject: string): Promise<DelegationPredecessor> {
    const row = await this.scopedRows(who, subject)
      .select(["id", "account_id"])
      .where("expires_at", ">", new Date())
      .executeTakeFirst();
    return row ? { id: row.id, otherAccount: row.account_id !== who.accountId } : null;
  }
  /** SigningRequests holds the device row through verification. Serialize replacement with
   * revocation, and retain the request id as a tombstone across retries after a lost Redis write. */
  @Transactional({ propagation: "mandatory" })
  async accept(
    accountId: string,
    id: string,
    approval: SignedApproval,
    replaces: DelegationPredecessor | undefined,
  ) {
    const { statement, keyId, signature } = approval;
    const { orgId, deviceId } = statement;
    const who = { orgId, deviceId, accountId };
    const body = parseDelegationBody(statement.subject);
    await this.locks.acquire({ orgId, deviceId }, { kind: "write", level: "device" });
    await this.target(who, body);
    const existing = await this.db
      .selectFrom("device_delegations")
      .select("id")
      .where("org_id", "=", orgId)
      .where("id", "=", id)
      .executeTakeFirst();
    if (existing) return;
    if (!isDeepStrictEqual(await this.prior(who, statement.subject), replaces))
      throw new ApiError("conflict", "The delegation changed. Review the replacement again.", [
        { reason: "delegation_replaced" },
      ]);
    const old = this.scopedRows(who, statement.subject);
    for (const row of await old.select(["id", "statement"]).execute())
      await this.retire(who, row, "replaced");
    await this.db
      .insertInto("device_delegations")
      .values({
        id,
        org_id: orgId,
        device_id: deviceId,
        account_id: accountId,
        conversation_id: body.conversationId ?? null,
        task_id: body.taskId ?? null,
        statement: JSON.stringify(statement),
        signature: JSON.stringify({ keyId, signature }),
        expires_at: new Date(statement.expiresAt),
      })
      .execute();
    await audit(this.db.db, {
      orgId,
      actorAccountId: accountId,
      action: "device.delegation_signed",
      target: id,
      detail: {
        deviceId,
        keyId,
        kinds: body.kinds,
        expiresAt: body.expiresAt,
        conversationId: body.conversationId,
        taskId: body.taskId,
      },
    });
  }
  private ownedRows(who: DeviceSigner) {
    return this.rows(who).where("account_id", "=", who.accountId);
  }
  // Activation matches the partial unique indexes even after an ownership change.
  private rows({ orgId, deviceId }: DeviceSigner) {
    return this.db
      .selectFrom("device_delegations")
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("revoked_at", "is", null);
  }
  async list(who: DeviceSigner) {
    const rows = await this.ownedRows(who)
      .select(["id", "statement", "signature"])
      .where("expires_at", ">", new Date())
      .orderBy("created_at", "desc")
      .execute();
    return {
      delegations: rows.map(({ id, statement, signature }) => ({
        id,
        statement,
        keyId: (signature as { keyId: string }).keyId,
      })),
    };
  }
  @Transactional()
  async revoke(who: DeviceSigner, id: string) {
    const { orgId, deviceId, accountId } = who;
    const device = await this.db
      .selectFrom("devices")
      .select("id")
      .where("org_id", "=", orgId)
      .where("id", "=", deviceId)
      .where("owner_account_id", "=", accountId)
      .where("deleted_at", "is", null)
      .forUpdate()
      .executeTakeFirst();
    if (!device) throw new ApiError("device.not_found", "Device unavailable.");
    await this.locks.acquire({ orgId, deviceId }, { kind: "write", level: "device" });
    const row = await this.ownedRows(who)
      .select(["id", "statement"])
      .where("id", "=", id)
      .executeTakeFirst();
    if (row) await this.retire(who, row, "user");
  }
  /** The profile writer holds the device row and root authority. Publishing here also bumps the root epoch. */
  @Transactional({ propagation: "mandatory" })
  async revokeConversationLocked(who: DeviceSigner, rootConversationId: string) {
    this.locks.assertHeld("root", rootConversationId, true);
    const row = await this.ownedRows(who)
      .select(["id", "statement"])
      .where("conversation_id", "=", rootConversationId)
      .executeTakeFirst();
    if (!row) return false;
    await this.retire(who, row, "user", rootConversationId);
    return true;
  }
  private async retire(
    { orgId, deviceId, accountId }: DeviceSigner,
    row: { id: string; statement: unknown },
    reason: string,
    rootConversationId?: string,
  ) {
    await this.db
      .updateTable("device_delegations")
      .set({ revoked_at: new Date(), revoked_reason: reason })
      .where("org_id", "=", orgId)
      .where("id", "=", row.id)
      .execute();
    await this.ops.owe(orgId, deviceId, {
      type: "revocations",
      digests: [await statementDigestId(row.statement as SignedStatement)],
    });
    await this.ceilings.publishLocked(
      { orgId, deviceId, ...(rootConversationId && { rootConversationId }) },
      rootConversationId ? "root" : "device",
      (_, intent) => isExecutionMethod(intent.method),
    );
    await audit(this.db.db, {
      orgId,
      actorAccountId: accountId,
      action: "device.delegation_revoked",
      target: row.id,
      detail: { deviceId, reason },
    });
  }
}
