import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { normalizeGitRepo } from "../../automations/grant-rules.js";
import { unattendedTaskRunOf } from "../../automations/unattended.js";
import {
  GIT_ASK_MAX_REFS,
  GIT_REF_MAX_CHARS,
  NETWORK_ASK_MAX_HOSTS,
  NETWORK_HOST_MAX_CHARS,
  SECURE_INPUT_MAX_FIELDS,
} from "../../conversations/events.js";
import { deviceRoot } from "../../devices/conversation-policy.js";
import { staleDecision } from "../../devices/owner-consent.js";
import { ApiError } from "../../errors.js";
import { exactBrowserHost } from "../../sandbox/private-destination.js";
import { personalAuth } from "../connector-account-policies.js";
import { decidePrivateAskCore } from "./decide-private.js";
import {
  deviceOwnerOf,
  hintApproval,
  latestForCall,
  lockConversationRow,
  ownerEvidence,
  privateAuthorityRevision,
  roleOf,
} from "./helpers.js";
import { captureNetworkDetail } from "./private-command.js";
import {
  type ApprovalsDeps,
  GIT_ASK_SPEC_HASH,
  NETWORK_APPLIES_AT,
  NETWORK_ASK_SPEC_HASH,
  networkAskHosts,
  toRecord,
} from "./records.js";
import {
  type ApprovalRecord,
  type ApprovalRequestInput,
  type ApprovalScope,
  GIT_ASK_TOOL_KEY,
  type GitAskInput,
  type LoopbackAskInput,
  type NetworkAskInput,
  type SecureInputDetail,
  type SecureInputRequestInput,
  type SiteAskInput,
} from "./types.js";

export async function requestToolInCore(
  deps: ApprovalsDeps,
  input: ApprovalRequestInput,
): Promise<{ record: ApprovalRecord; toSeq: number | null }> {
  const hours = deps.config.get().tools.approvalTimeoutHours;
  const t = deps.db.db;
  await lockConversationRow(deps, input.orgId, input.conversationId);
  const root = await deviceRoot(t, input.orgId, input.conversationId);
  let scopes: ApprovalScope[] | null = input.scopes ?? null;
  if (input.detail?.orgAskRevisions) scopes = ["once"];
  else if (root?.is_direct)
    scopes = (scopes ?? (input.requestedFor === null ? ["once"] : ["once", "session"])).filter(
      (s) => s !== "always",
    );
  const attempt = input.attempt ?? 1;
  if (input.supersedesOrgAsk !== undefined) {
    const superseded = await t
      .updateTable("approvals")
      .set({ status: "superseded", superseded_reason: "The organization’s tool policy changed" })
      .where("org_id", "=", input.orgId)
      .where("run_id", "=", input.runId)
      .where("call_id", "=", input.callId)
      .where("kind", "=", "tool")
      .where("id", "=", input.supersedesOrgAsk)
      .where("status", "in", ["pending", "approved"])
      .returningAll()
      .execute();
    for (const r of superseded) hintApproval(deps, toRecord(r));
  }
  await t
    .insertInto("approvals")
    .values({
      id: randomUUID(),
      org_id: input.orgId,
      conversation_id: input.conversationId,
      run_id: input.runId,
      call_id: input.callId,
      attempt,
      tool_key: input.toolKey,
      spec_hash: input.specHash,
      connector_id: input.connectorId,
      input: JSON.stringify(input.input ?? {}),
      requested_for: input.requestedFor,
      approver_role: input.approverRole,
      summary: input.summary === undefined ? null : JSON.stringify(input.summary),
      scopes,
      ...(input.detail !== undefined && { detail: JSON.stringify(input.detail) }),
      scope: null,
      decided_by: null,
      expires_at: sql<Date>`now() + ${hours}::integer * interval '1 hour'`,
    })
    .onConflict((oc) => oc.columns(["run_id", "call_id", "attempt"]).doNothing())
    .execute();
  const row = await t
    .selectFrom("approvals")
    .selectAll()
    .where("org_id", "=", input.orgId)
    .where("run_id", "=", input.runId)
    .where("call_id", "=", input.callId)
    .where("attempt", "=", attempt)
    .executeTakeFirstOrThrow();
  const rec = toRecord(row);
  hintApproval(deps, rec);
  const written = await deps.eventLog.appendIn(rec.conversationId, [
    {
      type: "approval_requested",
      runId: rec.runId,
      idemKey: `approval_requested:${rec.id}`,
      payload: {
        step: input.step,
        callId: rec.callId,
        approvalId: rec.id,
        toolKey: rec.toolKey,
        expiresAt: rec.expiresAt,
        ...(input.policy !== undefined && { policy: input.policy }),
        requestedFor: rec.requestedFor,
        approverRole: rec.approverRole,
      },
    },
  ]);
  return { record: rec, toSeq: Math.max(...written.map((e) => e.seq)) };
}

export function validateSecureInputRequest(input: SecureInputRequestInput): void {
  const n = input.personFields.length;
  if (n === 0 || n > SECURE_INPUT_MAX_FIELDS) {
    throw new Error(`a secure input asks for 1 to ${SECURE_INPUT_MAX_FIELDS} fields`);
  }
  if (input.requestedFor.length === 0) throw new Error("a secure input names its person");
}

export async function requestSecureInputInCore(
  deps: ApprovalsDeps,
  input: SecureInputRequestInput,
): Promise<{ record: ApprovalRecord; toSeq: number | null }> {
  const hours = deps.config.get().tools.approvalTimeoutHours;
  const t = deps.db.db;
  await lockConversationRow(deps, input.orgId, input.conversationId);
  const detail: SecureInputDetail = { personFields: input.personFields, target: input.target };
  const inserted = await t
    .insertInto("approvals")
    .values({
      id: randomUUID(),
      org_id: input.orgId,
      conversation_id: input.conversationId,
      run_id: input.runId,
      call_id: input.callId,
      attempt: input.attempt,
      kind: "secure_input",
      detail: JSON.stringify(detail),
      tool_key: input.toolKey,
      spec_hash: input.specHash,
      connector_id: input.connectorId,
      input: JSON.stringify(input.input ?? {}),
      requested_for: input.requestedFor,
      approver_role: null,
      scopes: ["once"],
      scope: null,
      decided_by: null,
      expires_at: sql<Date>`now() + ${hours}::integer * interval '1 hour'`,
    })
    .onConflict((oc) => oc.columns(["run_id", "call_id", "attempt"]).doNothing())
    .returningAll()
    .executeTakeFirst();
  if (inserted === undefined) {
    const row = await t
      .selectFrom("approvals")
      .selectAll()
      .where("org_id", "=", input.orgId)
      .where("run_id", "=", input.runId)
      .where("call_id", "=", input.callId)
      .where("attempt", "=", input.attempt)
      .executeTakeFirstOrThrow();
    if (row.kind !== "secure_input") {
      throw new Error(
        `attempt ${input.attempt} of call ${input.callId} is an approval of kind ${row.kind}`,
      );
    }
    return { record: toRecord(row), toSeq: null };
  }
  const rec = toRecord(inserted);
  hintApproval(deps, rec);
  const written = await deps.eventLog.appendIn(rec.conversationId, [
    {
      type: "approval_requested",
      runId: rec.runId,
      idemKey: `approval_requested:${rec.id}`,
      payload: {
        step: input.step,
        callId: rec.callId,
        approvalId: rec.id,
        toolKey: rec.toolKey,
        expiresAt: rec.expiresAt,
        secureInput: { target: input.target, fields: input.personFields.map((f) => f.path) },
        requestedFor: rec.requestedFor,
        approverRole: null,
      },
    },
  ]);
  return { record: rec, toSeq: Math.max(...written.map((e) => e.seq)) };
}

export async function validateNetworkAsk(
  deps: ApprovalsDeps,
  input: NetworkAskInput,
): Promise<void> {
  const hosts = networkAskHosts(input.detail);
  if (hosts.length === 0 || hosts.length > NETWORK_ASK_MAX_HOSTS) {
    throw new Error(`a network ask lists 1 to ${NETWORK_ASK_MAX_HOSTS} hosts`);
  }
  if (hosts.some((h) => h.length === 0 || h.length > NETWORK_HOST_MAX_CHARS)) {
    throw new Error("a network ask's host is 1 to 255 characters");
  }
  if (input.toolKey.length === 0) throw new Error("a network ask names its call's tool key");
  // Keep the owner check on rejected requests. A public decision cannot add authority.
  if (input.detail.class !== "private") {
    const owner = await deviceOwnerOf(deps, input.orgId, input.detail.deviceId);
    if (owner === null || owner !== input.requestedFor)
      throw new Error("A network ask is for the owner of a live device of the org");
    throw staleDecision();
  }
  if (
    input.detail.kind === "service" &&
    (input.detail.service !== "browser" || hosts.length !== 1 || !exactBrowserHost(hosts[0]))
  )
    throw staleDecision();
  const scopes = new Set(input.scopes);
  if (
    scopes.size === 0 ||
    scopes.size !== input.scopes.length ||
    [...scopes].some((k) => k !== "once" && k !== "always")
  ) {
    throw new Error('a network ask offers "once", "always" or both, each once');
  }
  if (!NETWORK_APPLIES_AT.has(input.detail.appliesAt)) {
    throw new Error(`a network ask's appliesAt is one of ${[...NETWORK_APPLIES_AT].join(", ")}`);
  }
}

export function validateLoopbackAsk(input: LoopbackAskInput): void {
  const d = input.detail;
  if (d.kind !== "loopback") throw new Error("a loopback port ask has a loopback detail");
  if (!(Number.isInteger(d.port) && d.port >= 1 && d.port <= 65535))
    throw new Error("a loopback port ask names a port from 1 to 65535");
  if (input.toolKey.length === 0) throw new Error("a loopback port ask names its call's tool key");
  if (!(Number.isInteger(d.attempt) && d.attempt >= 1))
    throw new Error("a loopback port ask names the attempt that asked");
}

function networkRequestedEventExtra(
  detail: NetworkAskInput["detail"] | SiteAskInput["detail"] | LoopbackAskInput["detail"],
) {
  if (detail.kind === "loopback") {
    return {
      loopback: {
        service: detail.service,
        port: detail.port,
        database: detail.database,
      },
    };
  }
  if (detail.kind === "site") {
    return {
      site: {
        service: detail.service,
        action: detail.action,
        origin: detail.origin,
      },
    };
  }
  return {
    network: {
      hosts: networkAskHosts(detail),
      ...(detail.class === "private" && { class: "private" as const }),
    },
  };
}

export async function requestNetworkInCore(
  deps: ApprovalsDeps,
  input: NetworkAskInput | SiteAskInput | (LoopbackAskInput & { scopes: ["session"] }),
): Promise<{ record: ApprovalRecord; toSeq: number | null }> {
  const hours = deps.config.get().tools.approvalTimeoutHours;
  const t = deps.db.db;
  // Authority precedes the conversation row (as `requestIn`): it also serializes two asks of one call
  await lockConversationRow(deps, input.orgId, input.conversationId);
  // only the device's owner is ever asked: never another account the caller names
  const owner = await deviceOwnerOf(deps, input.orgId, input.detail.deviceId);
  if (owner === null || owner !== input.requestedFor) {
    throw new Error(
      `a network ask is for the owner of a live device of the org (device ${input.detail.deviceId})`,
    );
  }
  const existing = await latestForCall(deps, input.runId, input.callId, "network");
  if (existing !== null) return { record: existing, toSeq: null };
  // Evidence is minted by this transaction and the session decision, never by the caller.
  const {
    rememberedHostId: _remembered,
    privateAuthorityRevision: _privateRevision,
    sessionConfirmed: _confirmed,
    machineId: _machine,
    epoch: _epoch,
    ceilingRevision: _revision,
    ...detail
  } = input.detail;
  const approvalId = randomUUID();
  const privateAsk = "class" in detail && detail.class === "private";
  if (
    privateAsk &&
    (!(await deps.devices.supportsOwnerOperation(input.orgId, detail.deviceId, "privateHosts")) ||
      networkAskHosts(detail).length !== 1)
  )
    throw staleDecision();
  const evidence = privateAsk
    ? {
        privateAuthorityRevision: await privateAuthorityRevision(deps, detail.deviceId),
        ...(await ownerEvidence(
          deps,
          input.orgId,
          detail.deviceId,
          input.requestedFor,
          input.runId,
        )),
      }
    : undefined;
  const last = await t
    .selectFrom("approvals")
    .select(sql<number | null>`max(attempt)`.as("attempt"))
    .where("org_id", "=", input.orgId)
    .where("run_id", "=", input.runId)
    .where("call_id", "=", input.callId)
    .executeTakeFirst();
  const row = await t
    .insertInto("approvals")
    .values({
      id: approvalId,
      org_id: input.orgId,
      conversation_id: input.conversationId,
      run_id: input.runId,
      call_id: input.callId,
      attempt: Number(last?.attempt ?? 0) + 1,
      kind: "network",
      detail: JSON.stringify(captureNetworkDetail({ ...detail, ...evidence })),
      tool_key: input.toolKey,
      spec_hash: NETWORK_ASK_SPEC_HASH,
      connector_id: null,
      input: JSON.stringify({}),
      requested_for: input.requestedFor,
      approver_role: null,
      scopes: [...new Set(input.scopes)],
      scope: null,
      decided_by: null,
      expires_at: privateAsk
        ? sql<Date>`now()+interval '10 minutes'`
        : sql<Date>`now()+${hours}::integer*interval '1 hour'`,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const rec = toRecord(row);
  hintApproval(deps, rec);
  const written = await deps.eventLog.appendIn(rec.conversationId, [
    {
      type: "approval_requested",
      runId: rec.runId,
      idemKey: `approval_requested:${rec.id}`,
      payload: {
        step: input.step,
        callId: rec.callId,
        approvalId: rec.id,
        toolKey: rec.toolKey,
        expiresAt: rec.expiresAt,
        ...networkRequestedEventExtra(input.detail),
        requestedFor: rec.requestedFor,
        approverRole: null,
      },
    },
  ]);
  // Check persisted lineage and live coverage while issuing the grant. A fail-mode
  // task must never commit a pending request, even if its delegation was just revoked.
  if (privateAsk && detail.kind !== "service" && (await unattendedTaskRunOf(t, input.runId))) {
    const decided = await decidePrivateAskCore(deps, input.orgId, approvalId, {
      approve: true,
      source: "task-grant",
      reason: "The task delegation covers these private hosts.",
    });
    if (decided) return decided;
  }
  if ("requireTaskGrant" in input && input.requireTaskGrant)
    throw new ApiError(
      "delegation_required",
      "The task delegation no longer covers these private hosts.",
    );
  return { record: rec, toSeq: Math.max(...written.map((e) => e.seq)) };
}

export function validateGitAsk(input: GitAskInput): void {
  const d = input.detail;
  const repo = normalizeGitRepo(d.repo);
  if (repo === null || repo !== d.repo) {
    throw new Error(`a git ask names a normalized <owner>/<repo> (got ${d.repo})`);
  }
  if (d.host.length === 0 || d.host.length > NETWORK_HOST_MAX_CHARS) {
    throw new Error("a git ask's host is 1 to 255 characters");
  }
  if (
    d.refs.length > GIT_ASK_MAX_REFS ||
    d.refs.some((r) => r.length === 0 || r.length > GIT_REF_MAX_CHARS)
  ) {
    throw new Error(`a git ask lists at most ${GIT_ASK_MAX_REFS} refs of 1 to 255 characters`);
  }
}

export async function requestGitInCore(
  deps: ApprovalsDeps,
  input: GitAskInput,
): Promise<{ record: ApprovalRecord; toSeq: number | null }> {
  const hours = deps.config.get().tools.approvalTimeoutHours;
  const t = deps.db.db;
  await lockConversationRow(deps, input.orgId, input.conversationId);
  // only a member of the org is asked, and only about a live connector of the org
  const member = await roleOf(deps, input.orgId, input.requestedFor);
  const connector = await t
    .selectFrom("connectors")
    .select("auth")
    .where("id", "=", input.connectorId)
    .where("org_id", "=", input.orgId)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (member === null || connector === undefined) {
    throw new Error(
      `a git ask is for a member of the org about one of its connectors (connector ${input.connectorId})`,
    );
  }
  const existing = await latestForCall(deps, input.runId, input.callId, "git");
  if (existing !== null) return { record: existing, toSeq: null };
  const last = await t
    .selectFrom("approvals")
    .select(sql<number | null>`max(attempt)`.as("attempt"))
    .where("org_id", "=", input.orgId)
    .where("run_id", "=", input.runId)
    .where("call_id", "=", input.callId)
    .executeTakeFirst();
  const scopes: ApprovalScope[] = personalAuth(connector.auth) ? ["once", "always"] : ["once"];
  const row = await t
    .insertInto("approvals")
    .values({
      id: randomUUID(),
      org_id: input.orgId,
      conversation_id: input.conversationId,
      run_id: input.runId,
      call_id: input.callId,
      attempt: Number(last?.attempt ?? 0) + 1,
      kind: "git",
      detail: JSON.stringify(input.detail),
      tool_key: GIT_ASK_TOOL_KEY,
      spec_hash: GIT_ASK_SPEC_HASH,
      connector_id: input.connectorId,
      input: JSON.stringify({}),
      requested_for: input.requestedFor,
      approver_role: null,
      scopes,
      scope: null,
      decided_by: null,
      expires_at: sql<Date>`now() + ${hours}::integer * interval '1 hour'`,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const rec = toRecord(row);
  hintApproval(deps, rec);
  const written = await deps.eventLog.appendIn(rec.conversationId, [
    {
      type: "approval_requested",
      runId: rec.runId,
      idemKey: `approval_requested:${rec.id}`,
      payload: {
        step: input.step,
        callId: rec.callId,
        approvalId: rec.id,
        toolKey: rec.toolKey,
        expiresAt: rec.expiresAt,
        git: { host: input.detail.host, repo: input.detail.repo, refs: input.detail.refs },
        requestedFor: rec.requestedFor,
        approverRole: null,
      },
    },
  ]);
  return { record: rec, toSeq: Math.max(...written.map((e) => e.seq)) };
}
