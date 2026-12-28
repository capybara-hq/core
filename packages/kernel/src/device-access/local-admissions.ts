import { createHash, randomUUID } from "node:crypto";
import {
  DeviceAccessError,
  type ExternalEvent,
  localAgentModeDigest,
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
  reserveTree,
  sealPlacement,
  stopTreeBinding,
  type TreeKey,
} from "../devices/grant-lifecycle.js";
import { type DeviceOwner, readEnrollment, serverAllows } from "../devices/owner-consent.js";
import { audit } from "../identity/audit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { type HintPublisher, publishConversationState } from "../invalidation/audiences.js";
import { InvalidationHints } from "../invalidation/invalidation-hints.js";
import { PermissionAuthorityLock } from "../sandbox/permission-authority-lock.js";
import {
  closed,
  closeTreeRequests,
  currentTreeAuthority,
  currentTurn,
  LOCAL_SERVICE,
  type LocalOwner,
  offeredDecision,
  recoverMessage,
  requireTakeover,
} from "./host-decisions.js";
import { lockHostDevice } from "./host-gate.js";
import { firstConsent, missing, restarting } from "./host-intents.js";
import { bindTitleLaunch, currentLaunch, invalidateReplacedLaunch } from "./local-launches.js";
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
/** Only the correlated response from serviceRequest can release a message claim. */
export function dispatchReceipt(raw?: Uint8Array) {
  let reply: unknown;
  try {
    reply = raw && JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  } catch {
    return "uncertain";
  }
  if (z.strictObject({ ok: z.literal(true) }).safeParse(reply).success) return "accepted";
  if (
    z.strictObject({ ok: z.literal(true), code: z.literal("already_handled") }).safeParse(reply)
      .success
  )
    return "already_handled";
  if (
    z
      .strictObject({ ok: z.literal(false), code: z.literal("tree_gone"), error: z.string() })
      .safeParse(reply).success
  )
    return "tree_gone";
  const refused = z
    .strictObject({
      ok: z.literal(false),
      code: z.literal("service_restarting"),
      reason: z.enum(["placement_sealed", "reconciliation_pending"]),
      error: z.string(),
    })
    .safeParse(reply);
  return refused.success ? refused.data.reason : "uncertain";
}
type Prepared = { admission: ServiceAdmission; id: string; bindingId: string; revision: number };
type Owner = DeviceOwner & { call: ToolCallContext | null };
type Owed = Pick<OutboxService, "add">;

/** A closed request with no option or request ID records the tree-wide closure.
 * Keep it until conversation purge, independent of binding and message retries. */
export async function mirrorTreeEnd(
  db: KernelSchemaDb,
  outbox: Owed,
  who: LocalOwner,
  tree: Extract<ExternalEvent, { type: "tree_ended" }>["payload"],
  hints: HintPublisher,
) {
  if (tree.service !== LOCAL_SERVICE) return false;
  const { orgId, deviceId, accountId, conversationId } = who;
  const id =
    "tree-end-" +
    createHash("sha256")
      .update(
        JSON.stringify([
          orgId,
          deviceId,
          accountId,
          conversationId,
          tree.service,
          tree.placementId,
          tree.treeId,
        ]),
      )
      .digest("hex");
  const seen = await db
    .selectFrom("device_host_decisions")
    .select("id")
    .where("org_id", "=", orgId)
    .where("id", "=", id)
    .where("kind", "=", "request")
    .where("closed_at", "is not", null)
    .executeTakeFirst();
  if (seen) return true;
  if (!(await endLocalTree(db, outbox, who, tree))) return false;
  const resume = tree.resume ?? "unknown";
  const launch = await currentLaunch(db, {
    ...who,
    service: tree.service,
    placementId: tree.placementId,
    treeId: tree.treeId,
  })
    .set({ death_reported: true, resume })
    .where("death_reported", "=", false)
    .returning(["outcome", "stop_acknowledged"])
    .executeTakeFirst();
  if (launch?.outcome === "accepted" && (!launch.stop_acknowledged || resume !== "unknown"))
    publishConversationState(hints, accountId);
  await db
    .insertInto("device_host_decisions")
    .values({
      id,
      org_id: orgId,
      device_id: deviceId,
      account_id: accountId,
      conversation_id: conversationId,
      placement_id: tree.placementId,
      tree_id: tree.treeId,
      kind: "request",
      scope: "[]",
      decision: JSON.stringify({ treeEnded: true, service: tree.service }),
      closed_at: sql<Date>`clock_timestamp()`,
    })
    .onConflict((oc) => oc.column("id").doNothing())
    .execute();
  return true;
}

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
  return true;
}

/** Caller holds the device, authority and conversation locks. */
export async function archiveLocalAgent(db: KernelSchemaDb, outbox: Owed, who: LocalOwner) {
  const { orgId, accountId, deviceId, conversationId } = who;
  const last = await db
    .selectFrom("device_person_modes")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("conversation_id", "=", conversationId)
    .orderBy("revision", "desc")
    .forUpdate()
    .executeTakeFirst();
  if (last) {
    await db
      .updateTable("device_person_modes")
      .set({ revoked_at: sql<Date>`clock_timestamp()`, revoked_reason: "archived" })
      .where("org_id", "=", orgId)
      .where("conversation_id", "=", conversationId)
      .where("revoked_at", "is", null)
      .execute();
    await db
      .insertInto("device_person_modes")
      .values({
        id: randomUUID(),
        org_id: orgId,
        account_id: accountId,
        conversation_id: conversationId,
        device_id: deviceId,
        root: last.root,
        agent: last.agent,
        mode: last.mode,
        revision: last.revision + 1,
        decision: JSON.stringify({ archived: true }),
        revoked_at: sql<Date>`clock_timestamp()`,
        revoked_reason: "archived",
      })
      .execute();
  }
  const trees = await db
    .selectFrom("device_work_bindings")
    .select(["placement_id", "tree_id"])
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("account_id", "=", accountId)
    .where("conversation_id", "=", conversationId)
    .where("service", "=", LOCAL_SERVICE)
    .where("status", "!=", "stopped")
    .forUpdate()
    .execute();
  for (const t of trees)
    if (t.tree_id && t.placement_id)
      await endLocalTree(db, outbox, who, {
        treeId: t.tree_id,
        placementId: t.placement_id,
        service: LOCAL_SERVICE,
      });
}
@Injectable()
export class LocalAdmissions {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(InvalidationHints) private readonly hints: InvalidationHints,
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
    const installed = await this.db
      .selectFrom("device_host_services")
      .select("placement_id")
      .where("org_id", "=", w.orgId)
      .where("device_id", "=", w.deviceId)
      .where("placement_id", "=", placementId)
      .where("extension", "=", p.extension)
      .where("service", "=", p.service)
      .where("digest", "=", p.digest)
      .where("stop_owed_at", "is", null)
      .forShare()
      .executeTakeFirst();
    if (!installed) throw restarting();
    return p;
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
    // No agent-facing local target tool or invocation-to-target relationship exists yet.
    if (call || service !== LOCAL_SERVICE) throw reject();
    const req = localRequest(body);
    if (req.op === "detect" || req.op === "usage") return;
    const { conversationId } = req;
    if (invocation?.conversationId !== conversationId) throw reject();
    if (req.op === "stop" || req.op === "delete") {
      if (invocation?.call !== (req.op === "stop" ? "stop" : "deleted")) throw reject();
      return;
    }
    await lockHostDevice(this.db, this.authority, { orgId, deviceId });
    const conv = await this.db
      .selectFrom("conversations")
      .select(["external", "project_path", "project_name", "local_title_candidate"])
      .where("org_id", "=", orgId)
      .where("id", "=", conversationId)
      .where("account_id", "=", accountId)
      .where("device_id", "=", deviceId)
      .where("deleted_at", "is", null)
      .where("archived_at", "is", null)
      .forUpdate()
      .executeTakeFirst();
    if (conv?.external?.extension !== "local-agents") throw reject();
    const placement = await this.checkPlacement(w, service, placementId);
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
    const initiator = "person";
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
    if (!b && person)
      await requireTakeover(
        this.db,
        { orgId, deviceId, accountId, conversationId },
        person.revision,
      );
    const agent = scope?.agent ?? person?.agent;
    if (!agent || (scope && scope.root !== root)) throw reject();
    const { mode } = localAgentModePolicy(agent, initiator, scope?.mode ?? person?.mode);
    if (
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
    const key: TreeKey = {
      orgId,
      accountId,
      deviceId,
      conversationId,
      service,
      placementId,
      treeId: b?.tree_id ?? randomUUID(),
    };
    let initialMode: string | undefined;
    let action: ServiceAdmission["action"];
    let id = randomUUID() as string;
    if (req.op === "answer") {
      if (invocation?.call !== "answer" || !invocation.decisionId || !b) throw reject();
      id = invocation.decisionId;
      const r = await this.db
        .updateTable("device_host_decisions")
        .set({ dispatched_at: sql<Date>`clock_timestamp()` })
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
        !invocation ||
        !["start", "send"].includes(invocation.call) ||
        invocation.messageId !== req.messageId
      )
        throw reject();
      // A queued message is bound to the exact decision at ingress, never a clock comparison.
      const message = await this.db
        .selectFrom("conversation_events")
        .select("payload")
        .where("conversation_id", "=", conversationId)
        .where("org_id", "=", orgId)
        .where("type", "=", "external_user_message")
        .where(sql<string>`payload->>'messageId'`, "=", req.messageId)
        .executeTakeFirst();
      const payload = message?.payload as
        | {
            text: string;
            interrupt: boolean;
            localAuthority?: { bindingId?: string; revision?: number; modeId?: string };
          }
        | undefined;
      const origin = payload?.localAuthority;
      if (
        !origin ||
        payload?.text !== req.text ||
        (req.op === "send" && payload.interrupt !== req.interrupt) ||
        (b && scope?.initiator === "agent"
          ? origin.bindingId !== b.id || origin.revision !== b.revision
          : !person || origin.modeId !== person.id)
      )
        throw reject();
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
          dispatched_at: sql<Date>`clock_timestamp()`,
        })
        .onConflict((oc) => oc.doNothing())
        .returning("id")
        .executeTakeFirst();
      // Check at the claim, after any waits. A stale fresh insert rolls back with
      // this transaction. A duplicate still needs the exact recovery proof below.
      if (invocation.call === "start") {
        const consent = await firstConsent(this.db, orgId, conversationId, req.messageId);
        if (
          consent &&
          ((inserted && !consent.live) ||
            consent.state !== "approved" ||
            consent.accountId !== accountId ||
            consent.deviceId !== deviceId ||
            consent.digest !== placement.digest ||
            consent.machineId !== placement.machine_id ||
            consent.epoch !== placement.epoch)
        )
          throw reject();
        if (inserted && req.op === "start") initialMode = person?.id;
      }
      if (!inserted) {
        // An immutable claim survives arbitrary redelivery. Only the exact prior refusal can be reclaimed.
        const old = await this.db
          .selectFrom("device_host_decisions")
          .selectAll()
          .where("org_id", "=", orgId)
          .where("account_id", "=", accountId)
          .where("device_id", "=", deviceId)
          .where("conversation_id", "=", conversationId)
          .where("kind", "=", "message")
          .where("turn_id", "=", req.messageId)
          .forUpdate()
          .executeTakeFirstOrThrow();
        const recovery = await recoverMessage(this.db, old);
        if (
          typeof recovery === "string" ||
          recovery.placementId !== placementId ||
          (recovery.relaunch ? !!b || old.tree_id === key.treeId : old.tree_id !== key.treeId)
        )
          throw reject();
        const retry = await this.db
          .updateTable("device_host_decisions")
          .set({
            id,
            tree_id: key.treeId,
            placement_id: placementId,
            dispatched_at: sql<Date>`clock_timestamp()`,
            closed_at: null,
            decision: null,
            scope: JSON.stringify({
              agent,
              mode,
              root,
              initiator,
              retryReason: recovery.reason,
              treeGoneRetried: recovery.treeGoneRetried,
              previousTreeId: old.tree_id,
            }),
          })
          .where("id", "=", old.id)
          .where("org_id", "=", orgId)
          .where("account_id", "=", accountId)
          .where("device_id", "=", deviceId)
          .where("conversation_id", "=", conversationId)
          .where("kind", "=", "message")
          .where("turn_id", "=", req.messageId)
          .where(sql<string>`decision->>'outcome'`, "in", [
            "tree_gone",
            "placement_sealed",
            "reconciliation_pending",
            "unsent",
          ])
          .returning("id")
          .executeTakeFirst();
        if (!retry) throw reject();
      }
    }
    if (!b) await invalidateReplacedLaunch(this.db, key, this.hints);
    const { bindingId } = b
      ? { bindingId: b.id }
      : await reserveTree(this.db, this.outbox, {
          ...key,
          instanceId,
          extension: "local-agents",
          agent,
          mode,
          root,
          initiator,
          personModeId: person?.id,
        });
    const admission = parseServiceAdmission({
      ...key,
      agent,
      mode,
      modeDigest: localAgentModeDigest(agent, mode),
      initiator,
      root,
      cwd: root,
      action,
    });
    await audit(this.db, {
      orgId,
      actorAccountId: accountId,
      action: `device.local_agent.${action.kind}`,
      target: conversationId,
      detail: { bindingId, initiator, treeId: key.treeId, placementId, revision: b?.revision ?? 1 },
    });
    const prepared = { id, bindingId, admission, revision: b?.revision ?? 1 };
    await bindTitleLaunch(this.db, conv.local_title_candidate, prepared, initialMode);
    return prepared;
  }
  async validate(w: Owner, service: string, placementId: string, p?: Prepared) {
    if (w.call) throw reject();
    await this.checkPlacement(w, service, placementId);
    if (!p) return;
    const a = p.admission;
    const b = await this.db
      .selectFrom("device_work_bindings as b")
      .selectAll()
      .where("org_id", "=", w.orgId)
      .where("id", "=", p.bindingId)
      .where("status", "=", a.action.kind === "launch" ? "dispatching" : "running")
      .where("revision", "=", p.revision)
      .where("device_id", "=", w.deviceId)
      .where("account_id", "=", w.accountId)
      .where("conversation_id", "=", a.conversationId)
      .where("placement_id", "=", placementId)
      .where("tree_id", "=", a.treeId)
      .where(currentTreeAuthority)
      .forShare()
      .executeTakeFirst();
    if (!b) throw reject();
    if (
      !(await this.db
        .selectFrom("conversations")
        .select("id")
        .where("org_id", "=", w.orgId)
        .where("device_id", "=", w.deviceId)
        .where("account_id", "=", w.accountId)
        .where("id", "=", a.conversationId)
        .where("deleted_at", "is", null)
        .where("archived_at", "is", null)
        .forShare()
        .executeTakeFirst())
    )
      throw reject();
    if (
      (b.required_scope as { initiator: string }).initiator === "person" &&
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
  async finish(p: Prepared, raw?: Uint8Array, unsent = false) {
    const a = p.admission;
    const { orgId, deviceId } = a;
    await lockHostDevice(this.db, this.authority, { orgId, deviceId });
    // Release only a proven unsent answer. An ambiguous call keeps its claim forever.
    if (a.action.kind === "answer" && unsent) {
      await this.db
        .updateTable("device_host_decisions")
        .set({ dispatched_at: null })
        .where("org_id", "=", orgId)
        .where("device_id", "=", deviceId)
        .where("id", "=", p.id)
        .where("kind", "=", "request")
        .where("tree_id", "=", a.treeId)
        .where("placement_id", "=", a.placementId)
        .where("request_id", "=", a.action.requestId)
        .execute();
      return;
    }
    // Mirror delivery holds the conversation while it locks the binding and
    // closes message claims. Serialize before taking those locks in reverse.
    if (a.action.kind === "launch")
      await this.db
        .selectFrom("conversations")
        .select("id")
        .where("org_id", "=", orgId)
        .where("id", "=", a.conversationId)
        .forNoKeyUpdate()
        .executeTakeFirst();
    const outcome = unsent ? "unsent" : dispatchReceipt(raw);
    if (a.action.kind !== "answer") {
      const recorded = await this.db
        .updateTable("device_host_decisions")
        .set({
          decision: JSON.stringify({
            outcome,
            ...(a.action.kind === "launch" && { launch: true }),
          }),
        })
        .where("org_id", "=", orgId)
        .where("id", "=", p.id)
        .where("tree_id", "=", a.treeId)
        .where("placement_id", "=", a.placementId)
        .where("kind", "=", "message")
        .where("decision", "is", null)
        .returning("id")
        .executeTakeFirst();
      if (!recorded) return;
    }
    const accepted =
      outcome === "accepted" &&
      (a.action.kind !== "launch" || (await confirmTree(this.db, a, p.revision)));
    if (!accepted) await this.closeUnconfirmed(p, outcome);
    // A committed death can precede the correlated launch reply. Keep that
    // reply even when the stopped binding cannot transition back to running.
    if (a.action.kind === "launch") {
      const launch = await currentLaunch(this.db, a)
        .set({ outcome })
        .where("binding_id", "=", p.bindingId)
        .where("outcome", "is", null)
        .returning(["death_reported", "stop_acknowledged"])
        .executeTakeFirst();
      if (outcome === "accepted" && (launch?.death_reported || launch?.stop_acknowledged))
        publishConversationState(this.hints, a.accountId);
    }
  }
  private async closeUnconfirmed(
    p: Prepared,
    outcome: ReturnType<typeof dispatchReceipt> | "unsent",
  ) {
    const a = p.admission;
    const { orgId, deviceId } = a;
    if (outcome === "placement_sealed")
      await sealPlacement(this.db, this.outbox, {
        orgId,
        deviceId,
        extension: "local-agents",
        service: "agents",
        placementId: a.placementId,
      });
    if (a.action.kind !== "answer" && outcome !== "uncertain") {
      await this.db
        .updateTable("device_host_decisions")
        .set({ closed_at: sql<Date>`clock_timestamp()` })
        .where("org_id", "=", orgId)
        .where("id", "=", p.id)
        .execute();
    }
    if (a.action.kind === "launch" || outcome === "tree_gone") {
      await stopTreeBinding(this.db, this.outbox, a, "unconfirmed_delivery");
      await closeTreeRequests(this.db, orgId, a.treeId);
    }
  }
}
