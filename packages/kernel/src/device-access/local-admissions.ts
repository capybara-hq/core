import { randomUUID } from "node:crypto";
import {
  DeviceAccessError,
  localAgentModePolicy,
  parseServiceAdmission,
  type ServiceAdmission,
  type TargetOption,
  type ToolCallContext,
  type TreeStop,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { z } from "zod";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import {
  confirmTree,
  installedTreeDeadline,
  reserveTree,
  sealPlacement,
  stopTreeBinding,
  type TreeKey,
} from "../devices/grant-lifecycle.js";
import { liveDelegation } from "../devices/live-delegation.js";
import { type DeviceOwner, readEnrollment, serverAllows } from "../devices/owner-consent.js";
import { audit } from "../identity/audit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { PermissionAuthorityLock } from "../sandbox/permission-authority-lock.js";
import { callScopeOf } from "../tools/call-scope.js";
import {
  closed,
  closeTreeRequests,
  currentTurn,
  LOCAL_SERVICE,
  type LocalOwner,
  offeredDecision,
} from "./host-decisions.js";
import { lockHostDevice } from "./host-gate.js";
import { missing, restarting } from "./host-intents.js";
import { coversLocalAgent } from "./host-scope.js";
import type { HostInvocation } from "./person-handles.js";

const id = z.string().min(1).max(256);
const turn = { conversationId: id, messageId: id, text: z.string() };
const protocol = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("detect"), background: z.boolean().optional() }),
  z.strictObject({ op: z.literal("usage"), kind: id, background: z.boolean().optional() }),
  z.strictObject({
    op: z.literal("start"),
    ...turn,
    kind: id,
    cwd: z.string().nullable(),
    mode: id.optional(),
    model: id.optional(),
    effort: id.optional(),
  }),
  z.strictObject({ op: z.literal("send"), ...turn, interrupt: z.boolean() }),
  z.strictObject({ op: z.literal("answer"), conversationId: id, requestId: id, optionId: id }),
  z.strictObject({ op: z.literal("stop"), conversationId: id }),
  z.strictObject({ op: z.literal("delete"), conversationId: id }),
]);
const reject = () =>
  new DeviceAccessError(
    "invalid_request",
    "The request does not match an authorized local agent action.",
  );
export function localRequest(body: Uint8Array) {
  try {
    return protocol.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)));
  } catch {
    throw reject();
  }
}
type Prepared = { admission: ServiceAdmission; id: string; bindingId: string; revision: number };
type Owner = DeviceOwner & { call: ToolCallContext | null };
type Owed = Pick<OutboxService, "add">;

export async function endLocalTree(
  db: KernelSchemaDb,
  outbox: Owed,
  who: LocalOwner,
  tree: TreeStop,
) {
  if (tree.service !== LOCAL_SERVICE) return;
  const bound = await db
    .selectFrom("device_work_bindings")
    .select("id")
    .where("org_id", "=", who.orgId)
    .where("device_id", "=", who.deviceId)
    .where("account_id", "=", who.accountId)
    .where("conversation_id", "=", who.conversationId)
    .where("service", "=", LOCAL_SERVICE)
    .where("placement_id", "=", tree.placementId)
    .where("tree_id", "=", tree.treeId)
    .executeTakeFirst();
  if (!bound) return;
  await stopTreeBinding(
    db,
    outbox,
    { ...who, service: LOCAL_SERVICE, treeId: tree.treeId, placementId: tree.placementId },
    "tree_ended",
  );
  await closeTreeRequests(db, who.orgId, tree.treeId);
}

@Injectable()
export class LocalAdmissions {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(PermissionAuthorityLock) private readonly authority: PermissionAuthorityLock,
  ) {}
  private get db() {
    return this.kdb.db;
  }
  private async checkPlacement(w: DeviceOwner, service: string, placementId: string) {
    const p = await this.db
      .selectFrom("device_service_placements")
      .selectAll()
      .where("org_id", "=", w.orgId)
      .where("device_id", "=", w.deviceId)
      .where("account_id", "=", w.accountId)
      .where("placement_id", "=", placementId)
      .forUpdate()
      .executeTakeFirst();
    const current = await readEnrollment(this.db, w);
    if (
      !p ||
      !current ||
      current.machineId !== p.machine_id ||
      current.ceiling.epoch !== p.epoch ||
      service !== `${p.extension}.${p.service}` ||
      !(await serverAllows(this.db, w, "service", service, p.digest))
    )
      throw missing();
    if (p.status !== "ready" && p.status !== "sealed") throw restarting();
  }
  private async grant(w: Owner, root: string, agent: string, mode: string) {
    if (!w.call) return;
    const facts = callScopeOf(w.call)?.facts;
    if (!facts?.runId) throw reject();
    const g = await liveDelegation(this.db, {
      orgId: w.orgId,
      deviceId: w.deviceId,
      accountId: w.accountId,
      rootConversationId: facts.rootConversationId,
      runId: facts.runId,
    });
    if (
      !g?.scope.kinds.includes("host-service") ||
      !g.scope.services.includes(LOCAL_SERVICE) ||
      !coversLocalAgent(g.scope.serviceScopes[LOCAL_SERVICE], { root, agent, mode })
    )
      throw reject();
    return g;
  }
  @Transactional()
  async prepare(
    w: Owner,
    service: string,
    placementId: string,
    instanceId: string,
    body: Uint8Array,
    invocation?: HostInvocation,
  ): Promise<Prepared | undefined> {
    const { orgId, deviceId, accountId, call } = w;
    if (service !== LOCAL_SERVICE) throw reject();
    const req = localRequest(body);
    if (req.op === "detect" || req.op === "usage") return;
    const { conversationId } = req;
    if (!call && invocation?.conversationId !== conversationId) throw reject();
    if (req.op === "stop" || req.op === "delete") {
      if (call || invocation?.call !== (req.op === "stop" ? "stop" : "deleted")) throw reject();
      return;
    }
    await lockHostDevice(this.db, this.authority, { orgId, deviceId });
    const conv = await this.db
      .selectFrom("conversations")
      .select(["external", "project_path", "project_name"])
      .where("org_id", "=", orgId)
      .where("id", "=", conversationId)
      .where("account_id", "=", accountId)
      .where("device_id", "=", deviceId)
      .where("deleted_at", "is", null)
      .forUpdate()
      .executeTakeFirst();
    if (!conv || (!call && conv.external?.extension !== "local-agents")) throw reject();
    if (call && conversationId !== call.rootConversationId) throw reject();
    await this.checkPlacement(w, service, placementId);
    const root = conv.project_path ?? `~/.capybara/workspace/${deviceId}`;
    if (
      conv.project_path &&
      !(await this.db
        .selectFrom("device_projects")
        .select("name")
        .where("device_id", "=", deviceId)
        .where("name", "=", conv.project_name ?? "")
        .where("path", "=", root)
        .where("confirmed_at", "is not", null)
        .executeTakeFirst())
    )
      throw reject();
    const rows = await this.db
      .selectFrom("device_work_bindings")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("conversation_id", "=", conversationId)
      .where("service", "=", service)
      .where("status", "!=", "stopped")
      .forUpdate()
      .execute();
    const b = rows[0];
    if (
      rows.length > 1 ||
      (b &&
        (b.status !== "running" ||
          b.placement_id !== placementId ||
          b.device_id !== deviceId ||
          b.account_id !== accountId ||
          b.instance_id !== instanceId ||
          !b.tree_id))
    )
      throw reject();
    const scope = b?.required_scope as
      | { agent: string; mode: string; root: string; initiator: string }
      | undefined;
    const initiator = call ? "agent" : "person";
    const person = await this.db
      .selectFrom("device_person_modes")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("conversation_id", "=", conversationId)
      .where("account_id", "=", accountId)
      .where("revoked_at", "is", null)
      .forShare()
      .executeTakeFirst();
    const agent = scope?.agent ?? (call && req.op === "start" ? req.kind : person?.agent);
    if (!agent || (scope && scope.root !== root)) throw reject();
    const { mode } = localAgentModePolicy(
      agent,
      initiator,
      scope?.mode ?? (call && req.op === "start" ? req.mode : person?.mode),
    );
    if (
      !call &&
      scope?.initiator !== "agent" &&
      (!person || person.root !== root || person.agent !== agent || person.mode !== mode)
    )
      throw reject();
    if (
      req.op === "start" &&
      (req.kind !== agent ||
        req.cwd !== conv.project_path ||
        localAgentModePolicy(req.kind, initiator, req.mode).mode !== mode)
    )
      throw reject();
    const grant = await this.grant(w, root, agent, mode);
    if (
      b &&
      call &&
      (!grant ||
        scope?.initiator !== "agent" ||
        !(await this.db
          .selectFrom("device_work_dependencies")
          .select("binding_id")
          .where("org_id", "=", orgId)
          .where("binding_id", "=", b.id)
          .where("authority_kind", "=", "delegation")
          .where("authority_id", "=", grant.id)
          .where("revision", "=", grant.revision)
          .executeTakeFirst()))
    )
      throw reject();
    const key: TreeKey = {
      orgId,
      accountId,
      deviceId,
      conversationId,
      service,
      placementId,
      treeId: b?.tree_id ?? randomUUID(),
    };
    let action: ServiceAdmission["action"];
    let id = randomUUID() as string;
    if (req.op === "answer") {
      if (call || invocation?.call !== "answer" || !invocation.decisionId || !b) throw reject();
      id = invocation.decisionId;
      const r = await this.db
        .updateTable("device_host_decisions")
        .set({ dispatched_at: new Date() })
        .where("org_id", "=", orgId)
        .where("account_id", "=", accountId)
        .where("device_id", "=", deviceId)
        .where("conversation_id", "=", conversationId)
        .where("id", "=", id)
        .where("kind", "=", "request")
        .where("tree_id", "=", key.treeId)
        .where("placement_id", "=", placementId)
        .where("request_id", "=", req.requestId)
        .where("decision", "is not", null)
        .where("closed_at", "is", null)
        .where("dispatched_at", "is", null)
        .where("expires_at", ">", sql<Date>`clock_timestamp()`)
        .returningAll()
        .executeTakeFirst();
      if (!r?.turn_id || (await currentTurn(this.db, key, key.treeId, r.turn_id)) !== placementId)
        throw closed();
      const evidence = r.decision as {
        actor: string;
        optionId: string;
        decision: string;
        route: "web" | "im";
      };
      const decision = offeredDecision(r.scope as TargetOption[], req.optionId, evidence.route);
      if (
        evidence.actor !== accountId ||
        evidence.optionId !== req.optionId ||
        decision !== evidence.decision
      )
        throw closed();
      action = {
        kind: "answer",
        decision,
        route: evidence.route,
        turnId: r.turn_id,
        optionId: req.optionId,
        requestId: req.requestId,
      };
    } else {
      if (
        !call &&
        (!invocation ||
          !["start", "send"].includes(invocation.call) ||
          invocation.messageId !== req.messageId)
      )
        throw reject();
      if (!call) {
        // An old queue entry cannot borrow a subsequent mode decision or a different message.
        const message = await this.db
          .selectFrom("conversation_events")
          .select(["payload", "created_at"])
          .where("conversation_id", "=", conversationId)
          .where("org_id", "=", orgId)
          .where("type", "=", "external_user_message")
          .where(sql<string>`payload->>'messageId'`, "=", req.messageId)
          .executeTakeFirst();
        const payload = message?.payload as { text?: string; interrupt?: boolean } | undefined;
        if (
          !message ||
          payload?.text !== req.text ||
          (req.op === "send" && req.interrupt !== payload.interrupt) ||
          (person && message.created_at < person.created_at)
        )
          throw reject();
        if (
          !b &&
          person &&
          (await this.db
            .selectFrom("device_work_bindings")
            .select("id")
            .where("org_id", "=", orgId)
            .where("conversation_id", "=", conversationId)
            .where("service", "=", service)
            .where("created_at", ">=", person.created_at)
            .where(sql<string>`required_scope->>'initiator'`, "=", "agent")
            .executeTakeFirst())
        )
          throw reject();
      }
      action = { kind: b ? "turn" : "launch", messageId: req.messageId };
      const inserted = await this.db
        .insertInto("device_host_decisions")
        .values({
          id,
          kind: "message",
          org_id: orgId,
          device_id: deviceId,
          account_id: accountId,
          conversation_id: conversationId,
          tree_id: key.treeId,
          placement_id: placementId,
          turn_id: req.messageId,
          scope: JSON.stringify({ agent, mode, root, initiator }),
          dispatched_at: new Date(),
        })
        .onConflict((oc) => oc.doNothing())
        .returning("id")
        .executeTakeFirst();
      if (!inserted) throw reject();
    }
    const { bindingId, deadline } = b
      ? { bindingId: b.id, deadline: await installedTreeDeadline(this.db, key) }
      : await reserveTree(this.db, this.outbox, {
          ...key,
          instanceId,
          extension: "local-agents",
          agent,
          mode,
          root,
          initiator,
          grant,
          personModeId: call ? undefined : person?.id,
        });
    const admission = parseServiceAdmission({
      ...key,
      agent,
      mode,
      initiator,
      root,
      cwd: root,
      action,
      ...(deadline && { deadline }),
      ...(grant?.taskId && { taskId: grant.taskId }),
    });
    await audit(this.db, {
      orgId,
      actorAccountId: accountId,
      action: `device.local_agent.${action.kind}`,
      target: conversationId,
      detail: { bindingId, initiator, treeId: key.treeId, placementId, revision: b?.revision ?? 1 },
    });
    return { id, bindingId, admission, revision: b?.revision ?? 1 };
  }
  async validate(w: Owner, service: string, placementId: string, p?: Prepared) {
    await this.checkPlacement(w, service, placementId);
    if (!p) return;
    const a = p.admission;
    const b = await this.db
      .selectFrom("device_work_bindings")
      .selectAll()
      .where("org_id", "=", w.orgId)
      .where("id", "=", p.bindingId)
      .where("status", "=", a.action.kind === "launch" ? "dispatching" : "running")
      .where("revision", "=", p.revision)
      .forShare()
      .executeTakeFirst();
    if (!b || (b.deadline && b.deadline.getTime() <= Date.now())) throw reject();
    if (
      !(await this.db
        .selectFrom("conversations")
        .select("id")
        .where("org_id", "=", w.orgId)
        .where("device_id", "=", w.deviceId)
        .where("account_id", "=", w.accountId)
        .where("id", "=", a.conversationId)
        .where("deleted_at", "is", null)
        .forShare()
        .executeTakeFirst())
    )
      throw reject();
    if (
      !b.deadline &&
      !(await this.db
        .selectFrom("device_person_modes as m")
        .innerJoin("device_work_dependencies as d", "d.authority_id", "m.id")
        .select("m.id")
        .where("m.org_id", "=", w.orgId)
        .where("d.org_id", "=", w.orgId)
        .where("m.account_id", "=", w.accountId)
        .where("m.device_id", "=", w.deviceId)
        .where("m.conversation_id", "=", a.conversationId)
        .where("m.revoked_at", "is", null)
        .where("m.mode", "=", a.mode)
        .where("m.agent", "=", a.agent)
        .where("m.root", "=", a.root)
        .where("d.binding_id", "=", b.id)
        .where("d.authority_kind", "=", "person-mode")
        .whereRef("m.revision", "=", "d.revision")
        .forShare()
        .executeTakeFirst())
    )
      throw reject();
    const g = await this.grant(w, a.root, a.agent, a.mode);
    if (
      g &&
      !(await this.db
        .selectFrom("device_work_dependencies")
        .select("binding_id")
        .where("org_id", "=", w.orgId)
        .where("binding_id", "=", b.id)
        .where("authority_id", "=", g.id)
        .where("authority_kind", "=", "delegation")
        .where("revision", "=", g.revision)
        .executeTakeFirst())
    )
      throw reject();
    const d = await this.db
      .selectFrom("device_host_decisions")
      .select("id")
      .where("org_id", "=", w.orgId)
      .where("id", "=", p.id)
      .where((eb) =>
        eb.or([eb("expires_at", "is", null), eb("expires_at", ">", sql<Date>`clock_timestamp()`)]),
      )
      .where("closed_at", "is", null)
      .forShare()
      .executeTakeFirst();
    if (!d) throw closed();
    if (a.action.kind === "answer") await currentTurn(this.db, a, a.treeId, a.action.turnId);
  }
  @Transactional()
  async finish(p: Prepared, raw?: Uint8Array) {
    const a = p.admission;
    const { orgId, deviceId } = a;
    await lockHostDevice(this.db, this.authority, { orgId, deviceId });
    let reply: unknown;
    try {
      reply = raw && JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
    } catch {
      reply = undefined;
    }
    const accepted = z.strictObject({ ok: z.literal(true) }).safeParse(reply).success;
    if (accepted && (a.action.kind !== "launch" || (await confirmTree(this.db, a, p.revision))))
      return;
    const refusal = z
      .strictObject({
        ok: z.literal(false),
        code: z.enum(["tree_gone", "service_restarting"]),
        reason: z.enum(["placement_sealed", "reconciliation_pending"]).optional(),
        error: z.string(),
      })
      .safeParse(reply);
    if (
      refusal.success &&
      refusal.data.code === "service_restarting" &&
      refusal.data.reason === "placement_sealed"
    )
      await sealPlacement(this.db, this.outbox, {
        orgId,
        deviceId,
        extension: "local-agents",
        service: "agents",
        placementId: a.placementId,
      });
    if (a.action.kind === "launch" || refusal.success) {
      await stopTreeBinding(this.db, this.outbox, a, "unconfirmed_delivery");
      await closeTreeRequests(this.db, orgId, a.treeId);
    }
  }
}
