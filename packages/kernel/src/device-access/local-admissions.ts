import { createHash, randomUUID } from "node:crypto";
import {
  type ExternalEvent,
  localAgentModeDigest,
  parseServiceAdmission,
  type ServiceAdmission,
  type ToolCallContext,
  type TreeStop,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { z } from "zod";
import { EventLog } from "../conversations/event-log.js";
import { receiptNotice } from "../conversations/external/answer-notice.js";
import { holdUnsentAnswerTx } from "../conversations/external/service/delivery-local.js";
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
import { afterCommit } from "../infra/database/after-commit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { type HintPublisher, publishConversationState } from "../invalidation/audiences.js";
import { InvalidationHints } from "../invalidation/invalidation-hints.js";
import { PermissionAuthorityLock } from "../sandbox/permission-authority-lock.js";
import {
  type AnswerProof,
  answerProof,
  answerWindow,
  closed,
  closeTreeRequests,
  currentTreeAuthority,
  currentTurn,
  LOCAL_SERVICE,
  type LocalOwner,
  recordUndispatchedSend,
} from "./host-decisions.js";
import { lockHostAuthority, lockHostDevice } from "./host-gate.js";
import { missing, restarting } from "./host-intents.js";
import {
  prepareAnswerAction,
  prepareMessageAction,
  resolveLocalBindingContext,
} from "./local-admission-actions.js";
import {
  bindTitleLaunch,
  currentLaunch,
  invalidateReplacedLaunch,
  launchOptions,
  rejectLocalRequest as reject,
} from "./local-launches.js";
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
  z.strictObject({
    op: z.literal("answer"),
    conversationId: id,
    requestId: id,
    optionId: id,
    digest: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    expiresAt: z.number().int().positive().optional(),
  }),
  z.strictObject({ op: z.literal("stop"), conversationId: id }),
  z.strictObject({ op: z.literal("delete"), conversationId: id }),
]);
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
type Prepared = {
  dispatchId?: string;
  proof?: AnswerProof;
  admission: ServiceAdmission;
  id: string;
  bindingId: string;
  revision: number;
};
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
    @Inject(EventLog) private readonly events: EventLog,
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
      .where("external_delivered_seq", ">=", "0")
      .forUpdate()
      .executeTakeFirst();
    if (conv?.external?.extension !== "local-agents") throw reject();
    const options = launchOptions(req, conv.external.options);
    const placement = await this.checkPlacement(w, service, placementId);
    const { b, person, scope, root, agent, mode, initiator } = await resolveLocalBindingContext(
      this.db,
      {
        orgId,
        deviceId,
        accountId,
        conversationId,
        service,
        placementId,
        instanceId,
        projectPath: conv.project_path,
        projectName: conv.project_name,
        req,
      },
      reject,
    );
    const key: TreeKey = {
      orgId,
      accountId,
      deviceId,
      conversationId,
      service,
      placementId,
      treeId: b?.tree_id ?? randomUUID(),
    };
    let held = false;
    let initialMode: string | undefined;
    let action: ServiceAdmission["action"];
    let id: string;
    let dispatchId: string | undefined;
    if (req.op === "answer") {
      ({ id, action, dispatchId } = await prepareAnswerAction(
        this.db,
        { key, b, req, invocation },
        reject,
      ));
    } else {
      ({ id, action, initialMode, held } = await prepareMessageAction(
        this.db,
        { key, b, person, scope, placement, req, agent, mode, root, initiator, invocation },
        reject,
      ));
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
          launchOptions: options,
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
    const prepared = {
      ...(dispatchId && { dispatchId }),
      ...(req.op === "answer" && {
        proof: {
          ...(req.digest && { digest: req.digest }),
          ...(req.expiresAt && { expiresAt: req.expiresAt }),
        },
      }),
      id,
      bindingId,
      admission,
      revision: b?.revision ?? 1,
    };
    await bindTitleLaunch(this.db, conv.local_title_candidate, prepared, initialMode);
    // The open conversation can withdraw Cancel as soon as the claim commits,
    // even while the device reply is outstanding.
    if (held) {
      publishConversationState(this.hints, accountId);
      afterCommit(() => this.events.publishChanged(conversationId, "external_state"));
    }
    return prepared;
  }
  async validate(w: Owner, service: string, placementId: string, p?: Prepared) {
    if (w.call) throw reject();
    if (!p) {
      await this.checkPlacement(w, service, placementId);
      return;
    }
    const a = p.admission;
    // Finish (including tree_gone) holds the conversation exclusively.
    // Never wait for it while holding the placement or binding.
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
    await this.checkPlacement(w, service, placementId);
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
      .select(["id", "expires_at", "decision"])
      .where("org_id", "=", w.orgId)
      .where("id", "=", p.id)
      .where(
        a.action.kind === "answer"
          ? answerWindow
          : sql<boolean>`(expires_at IS NULL OR expires_at>clock_timestamp())`,
      )
      .where("closed_at", "is", null)
      .forShare()
      .executeTakeFirst();
    if (!d) throw closed();
    if (a.action.kind === "answer") {
      const claim = d.decision as { receipt?: string; dispatchId?: string };
      if (claim?.receipt !== "pending" || claim.dispatchId !== p.dispatchId) throw closed();
      const expected = answerProof(d.decision, d.expires_at);
      if (
        !expected ||
        expected.digest !== p.proof?.digest ||
        expected.expiresAt !== p.proof?.expiresAt
      )
        throw closed();
      await currentTurn(this.db, a, a.treeId, a.action.turnId);
      // The database window was checked before waiting for the live turn locks.
      if (
        expected.expiresAt !== undefined &&
        !(await this.db
          .selectFrom("device_host_decisions")
          .select("id")
          .where("org_id", "=", w.orgId)
          .where("id", "=", p.id)
          .where(answerWindow)
          .executeTakeFirst())
      )
        throw closed();
    }
  }
  @Transactional()
  async finish(p: Prepared, raw?: Uint8Array, unsent = false) {
    const a = p.admission;
    const { orgId, deviceId } = a;
    if (a.action.kind === "answer")
      await lockHostAuthority(this.db, this.authority, { orgId, deviceId });
    else await lockHostDevice(this.db, this.authority, { orgId, deviceId });
    // Match the conversation -> decision lock order of mirror and recovery.
    const conversation = await this.db
      .selectFrom("conversations")
      .select("deleted_at")
      .where("org_id", "=", orgId)
      .where("id", "=", a.conversationId)
      .forUpdate()
      .executeTakeFirst();
    const outcome = unsent ? "unsent" : dispatchReceipt(raw);
    if (a.action.kind === "answer") {
      await this.finishAnswer(p, outcome, conversation?.deleted_at === null);
      return;
    }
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
  private async finishAnswer(
    p: Prepared,
    outcome: ReturnType<typeof dispatchReceipt> | "unsent",
    visible: boolean,
  ) {
    const a = p.admission;
    if (a.action.kind !== "answer" || !p.dispatchId) return;
    const { orgId, deviceId, conversationId } = a;
    const { requestId, optionId } = a.action;
    // Restart reasons describe a launch refusal. Neither proves that an
    // answer on an existing tree did not reach its driver.
    const receipt =
      outcome === "placement_sealed" || outcome === "reconciliation_pending"
        ? "uncertain"
        : outcome;
    const changed = await this.db
      .updateTable("device_host_decisions")
      .set({
        decision: sql`decision || jsonb_build_object('receipt',${receipt}::text)`,
        ...(receipt === "unsent" && { dispatched_at: null }),
      })
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("id", "=", p.id)
      .where("conversation_id", "=", conversationId)
      .where("kind", "=", "request")
      .where("tree_id", "=", a.treeId)
      .where("placement_id", "=", a.placementId)
      .where("request_id", "=", requestId)
      .where(sql<string>`decision->>'dispatchId'`, "=", p.dispatchId)
      .where(sql<string>`decision->>'receipt'`, "=", "pending")
      .returning(["decision", "closed_at"])
      .executeTakeFirst();
    if (!changed) return;
    if (receipt === "unsent") {
      // A target can finish after its caller timed out. Owe the retry in
      // the transaction releasing the claim, even if the caller is gone.
      await holdUnsentAnswerTx(
        this.kdb,
        this.outbox,
        {
          orgId,
          conversationId,
          requestId,
          optionId,
          decisionId: p.id,
          call: "answer",
          answerWake: true,
        },
        this.events,
      );
    } else if (receipt === "tree_gone") {
      await this.closeUnconfirmed(p, receipt);
    } else if (visible) {
      await receiptNotice(this.events, conversationId, requestId, p.id, changed, receipt);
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
      if (outcome !== "accepted" && outcome !== "already_handled")
        await recordUndispatchedSend(this.db, a, { messageId: a.action.messageId });
    }
    if (a.action.kind === "launch" || outcome === "tree_gone") {
      await stopTreeBinding(this.db, this.outbox, a, "unconfirmed_delivery");
      await closeTreeRequests(this.db, orgId, a.treeId);
    }
  }
}
