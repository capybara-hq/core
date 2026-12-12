import { randomBytes } from "node:crypto";
import {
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

function dialog(b: DelegationBody) {
  const time = new Date(b.expiresAt).toISOString();
  const outside = b.kinds.includes("outside-sandbox");
  const roots = JSON.stringify(b.directories ?? []);
  const hosts = JSON.stringify(b.hosts ?? []);
  const services = JSON.stringify(b.services ?? []);
  const scopes = JSON.stringify(b.serviceScopes ?? {});
  const scope = b.conversationId ?? b.taskId;
  return {
    en: [
      `Until ${time}, allow Capybara to approve requests for this ${b.taskId ? "automation" : "conversation"} (${scope}) on this computer. Even a compromised server could use these permissions for any request, including outside this ${b.taskId ? "automation" : "conversation"}.`,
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
      `到 ${time} 之前，允许 Capybara 在这台电脑上自动批准此${b.taskId ? "自动化任务" : "对话"}（${scope}）的请求。服务器一旦被攻破，攻击者可以在这些权限内执行任何请求，即使请求来自其他对话或任务。`,
      ...(b.kinds.includes("directory")
        ? [b.directories?.length ? `允许写入的目录：${roots}。` : "不允许写入其他目录。"]
        : []),
      ...(b.kinds.includes("private-host") ? [`允许访问的内网地址：${hosts}。`] : []),
      ...(b.kinds.includes("host-service")
        ? [`允许使用的主机服务：${services}。服务范围：${scopes}。`]
        : []),
      outside
        ? `开启后，到 ${time} 之前，Capybara 可以不经询问在这台电脑的沙箱外运行命令。`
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
        .select(["mode", "device_id", "conversation_id", "status"])
        .where("org_id", "=", orgId)
        .where("id", "=", body.taskId)
        .where("account_id", "=", accountId)
        .executeTakeFirst();
      if (!task || task.status === "ended")
        throw new ApiError("not_found", "Automation unavailable.");
      if (task.mode === "new" && task.device_id === deviceId) return;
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
        if (conv) return;
      }
    } else if (body.conversationId) {
      const conv = await this.db
        .selectFrom("conversations")
        .select("id")
        .where("org_id", "=", orgId)
        .where("id", "=", body.conversationId)
        .where("device_id", "=", deviceId)
        .where("account_id", "=", accountId)
        .where("deleted_at", "is", null)
        .where("parent_conversation_id", "is", null)
        .where("automation_id", "is", null)
        .where("kind", "=", "chat")
        .executeTakeFirst();
      if (conv) return;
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
        deviceId,
        notBefore: issuedAt,
        expiresAt,
      } as DelegationBody);
    } catch {
      throw new ApiError("validation_failed", "Choose a valid delegation scope and expiry.");
    }
    const body = parseDelegationBody(subject);
    await this.target(who, body);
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
      text: dialog(body),
      ...(body.conversationId && { conversationId: body.conversationId }),
    };
    return {
      ...who,
      statement,
      ...(body.conversationId && { conversationId: body.conversationId }),
      answerBy: Math.min(expiresAt, issuedAt + 600000),
    };
  }
  /** SigningRequests holds the device row through verification. Serialize replacement with
   * revocation, and retain the request id as a tombstone across retries after a lost Redis write. */
  @Transactional({ propagation: "mandatory" })
  async accept(accountId: string, id: string, approval: SignedApproval) {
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
    let old = this.rows(who);
    old = body.taskId
      ? old.where("task_id", "=", body.taskId)
      : old.where("conversation_id", "=", body.conversationId ?? "");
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
  private rows({ orgId, accountId, deviceId }: DeviceSigner) {
    return this.db
      .selectFrom("device_delegations")
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("account_id", "=", accountId)
      .where("revoked_at", "is", null);
  }
  async list(who: DeviceSigner) {
    const rows = await this.rows(who)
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
    const row = await this.rows(who)
      .select(["id", "statement"])
      .where("id", "=", id)
      .executeTakeFirst();
    if (row) await this.retire(who, row, "user");
  }
  private async retire(
    { orgId, deviceId, accountId }: DeviceSigner,
    row: { id: string; statement: unknown },
    reason: string,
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
    await this.ceilings.publishLocked({ orgId, deviceId }, "device", (_, intent) =>
      isExecutionMethod(intent.method),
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
