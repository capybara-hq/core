import { randomUUID } from "node:crypto";
import {
  localAgentModePolicy,
  type ServiceAdmission,
  type TargetOption,
} from "@capybara-hq/plugin-sdk";
import { type Selectable, sql } from "kysely";
import { hasSendAuthority } from "../conversations/external/service/send-authority.js";
import type { KernelDatabase, KernelSchemaDb } from "../db/kernel-schema.js";
import type { TreeKey } from "../devices/grant-lifecycle.js";
import {
  closed,
  currentTurn,
  offeredDecision,
  recoverMessage,
  requireTakeover,
} from "./host-decisions.js";
import { firstConsent } from "./host-intents.js";
import type { HostInvocation } from "./person-handles.js";

export type LocalWorkBinding = Selectable<KernelDatabase["device_work_bindings"]>;
export type LocalPersonMode = Selectable<KernelDatabase["device_person_modes"]>;

export interface LocalBindingScope {
  agent: string;
  mode: string;
  root: string;
  initiator: string;
}

export interface LocalStartOrSendRequest {
  op: "start" | "send";
  conversationId: string;
  messageId: string;
  text: string;
  kind?: string;
  cwd?: string | null;
  mode?: string | undefined;
  interrupt?: boolean;
}

export interface LocalAnswerRequest {
  op: "answer";
  conversationId: string;
  requestId: string;
  optionId: string;
}

export async function resolveLocalBindingContext(
  db: KernelSchemaDb,
  params: {
    orgId: string;
    deviceId: string;
    accountId: string;
    conversationId: string;
    service: string;
    placementId: string;
    instanceId: string;
    projectPath: string | null;
    projectName: string | null;
    req: LocalStartOrSendRequest | LocalAnswerRequest;
  },
  reject: () => Error,
): Promise<{
  b: LocalWorkBinding | undefined;
  person: LocalPersonMode | undefined;
  scope: LocalBindingScope | undefined;
  root: string;
  agent: string;
  mode: string;
  initiator: "person";
}> {
  const {
    orgId,
    deviceId,
    accountId,
    conversationId,
    service,
    placementId,
    instanceId,
    projectPath,
    projectName,
    req,
  } = params;
  const root = projectPath ?? `~/.capybara/workspace/${deviceId}`;
  if (
    projectPath &&
    !(await db
      .selectFrom("device_projects")
      .select("name")
      .where("device_id", "=", deviceId)
      .where("name", "=", projectName ?? "")
      .where("path", "=", root)
      .where("confirmed_at", "is not", null)
      .executeTakeFirst())
  )
    throw reject();
  const rows = await db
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
  const scope = b?.required_scope as LocalBindingScope | undefined;
  const initiator = "person" as const;
  const person = await db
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
    await requireTakeover(db, { orgId, deviceId, accountId, conversationId }, person.revision);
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
      req.cwd !== projectPath ||
      localAgentModePolicy(req.kind, initiator, req.mode).mode !== mode)
  )
    throw reject();
  return { b, person, scope, root, agent, mode, initiator };
}

export async function prepareAnswerAction(
  db: KernelSchemaDb,
  params: {
    key: TreeKey;
    b: LocalWorkBinding | undefined;
    req: LocalAnswerRequest;
    invocation: HostInvocation | undefined;
  },
  reject: () => Error,
): Promise<{ id: string; action: ServiceAdmission["action"] }> {
  const { key, b, req, invocation } = params;
  const { orgId, accountId, deviceId, conversationId, placementId } = key;
  if (invocation?.call !== "answer" || !invocation.decisionId || !b) throw reject();
  const id = invocation.decisionId;
  const r = await db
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
  if (!r?.turn_id || (await currentTurn(db, key, key.treeId, r.turn_id)) !== placementId)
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
  return {
    id,
    action: {
      kind: "answer",
      decision,
      route: evidence.route,
      turnId: r.turn_id,
      optionId: req.optionId,
      requestId: req.requestId,
    },
  };
}

async function reclaimMessageDecision(
  db: KernelSchemaDb,
  params: {
    id: string;
    key: TreeKey;
    b: LocalWorkBinding | undefined;
    messageId: string;
    agent: string;
    mode: string;
    root: string;
    initiator: string;
  },
  reject: () => Error,
): Promise<void> {
  const { id, key, b, messageId, agent, mode, root, initiator } = params;
  const { orgId, accountId, deviceId, conversationId, placementId } = key;
  // An immutable claim survives arbitrary redelivery. Only the exact prior refusal can be reclaimed.
  const old = await db
    .selectFrom("device_host_decisions")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .where("device_id", "=", deviceId)
    .where("conversation_id", "=", conversationId)
    .where("kind", "=", "message")
    .where("turn_id", "=", messageId)
    .forUpdate()
    .executeTakeFirstOrThrow();
  const recovery = await recoverMessage(db, old);
  if (
    typeof recovery === "string" ||
    recovery.placementId !== placementId ||
    (recovery.relaunch ? !!b || old.tree_id === key.treeId : old.tree_id !== key.treeId)
  )
    throw reject();
  const retry = await db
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
    .where("turn_id", "=", messageId)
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

export async function prepareMessageAction(
  db: KernelSchemaDb,
  params: {
    key: TreeKey;
    b: LocalWorkBinding | undefined;
    person: LocalPersonMode | undefined;
    scope: LocalBindingScope | undefined;
    placement: { digest: string; machine_id: string; epoch: string };
    req: LocalStartOrSendRequest;
    agent: string;
    mode: string;
    root: string;
    initiator: string;
    invocation: HostInvocation | undefined;
  },
  reject: () => Error,
): Promise<{
  id: string;
  action: ServiceAdmission["action"];
  initialMode: string | undefined;
}> {
  const { key, b, person, scope, placement, req, agent, mode, root, initiator, invocation } =
    params;
  const { orgId, accountId, deviceId, conversationId, placementId } = key;
  if (
    !invocation ||
    !["start", "send"].includes(invocation.call) ||
    invocation.messageId !== req.messageId
  )
    throw reject();
  // A queued message is bound to the exact decision at ingress, never a clock comparison.
  const message = await db
    .selectFrom("conversation_events")
    .select("payload")
    .where("conversation_id", "=", conversationId)
    .where("org_id", "=", orgId)
    .where("type", "=", "external_user_message")
    .where(sql<string>`payload->>'messageId'`, "=", req.messageId)
    // The conversation lock serializes this claim with a definitive drop.
    // A delayed invocation must not revive the send, even after cursor repair.
    .where(sql<boolean>`NOT EXISTS (
      SELECT 1 FROM capybara.local_stop_intents dropped
      WHERE dropped.org_id=${orgId} AND dropped.conversation_id=${conversationId}
        AND dropped.message_seq=conversation_events.seq AND dropped.undispatched
    )`)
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
  const id = randomUUID();
  const action: ServiceAdmission["action"] = {
    kind: b ? "turn" : "launch",
    messageId: req.messageId,
  };
  const inserted = await db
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
  let initialMode: string | undefined;
  // Check at the claim, after any waits. A stale fresh insert rolls back with
  // this transaction. A duplicate still needs the exact recovery proof below.
  if (invocation.call === "start") {
    const consent = await firstConsent(db, orgId, conversationId, req.messageId);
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
    await reclaimMessageDecision(
      db,
      { id, key, b, messageId: req.messageId, agent, mode, root, initiator },
      reject,
    );
  }
  if (invocation.call === "send") await claimSendWindow(db, key, placement, req.messageId, reject);
  return { id, action, initialMode };
}

async function claimSendWindow(
  db: KernelSchemaDb,
  key: TreeKey,
  placement: { machine_id: string; epoch: string },
  messageId: string,
  reject: () => Error,
) {
  const { orgId, conversationId } = key;
  // Admission already holds the device, authority and conversation locks.
  // Roll back the claim (including a safe reclaim) if its original window closed.
  const w = await db
    .selectFrom("local_send_windows")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("conversation_id", "=", conversationId)
    .where("message_id", "=", messageId)
    .forUpdate()
    .executeTakeFirst();
  if (w) {
    if (
      w.state === "closed" ||
      w.machine_id !== placement.machine_id ||
      w.epoch !== placement.epoch ||
      !(await hasSendAuthority(db, w))
    )
      throw reject();
    const updated = await db
      .updateTable("local_send_windows")
      .set({ state: "claimed" })
      .where("org_id", "=", orgId)
      .where("conversation_id", "=", conversationId)
      .where("message_id", "=", messageId)
      .where("expires_at", ">", sql<Date>`clock_timestamp()`)
      .where(sql<boolean>`EXISTS (SELECT 1 FROM capybara.conversations c WHERE c.org_id=${orgId}
          AND c.id=${conversationId} AND c.external_delivered_seq+1=${w.delivery_seq})`)
      .returning("message_id")
      .executeTakeFirst();
    if (!updated) throw reject();
  }
}
