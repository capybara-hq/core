import type { Selectable } from "kysely";
import type { AutomationStore } from "../../automations/store.js";
import type { ConversationApprovalProfile } from "../../conversations/approval-profile.js";
import type { EventLog } from "../../conversations/event-log.js";
import type { ConversationLeakCheck } from "../../conversations/leak-check.js";
import type { ApprovalsTable } from "../../db/kernel-schema.js";
import type { DeviceSiteGrants } from "../../device-access/site-grants.js";
import type { DevicesService } from "../../devices/devices.service.js";
import { ApiError } from "../../errors.js";
import type { ExtensionRegistry } from "../../extensions/registry.js";
import type { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import type { KernelEvents } from "../../infra/events/kernel-events.js";
import type { OutboxService } from "../../infra/outbox/outbox.service.js";
import type { HintPublisher } from "../../invalidation/audiences.js";
import type { OrgLock } from "../../orgs/org-lock.js";
import { ORG_ROLES, type OrgRole, roleAtLeast } from "../../orgs/roles.js";
import type { FileCardDetail } from "../../platform/file-ref.js";
import type { SealedInputs } from "../../platform/sealed-inputs.js";
import type { RunResume } from "../../runtime/run-jobs.js";
import type { LoopbackGrants } from "../../sandbox/loopback-grants.js";
import type { PermissionAuthorityLock } from "../../sandbox/permission-authority-lock.js";
import type { PermissionCallGrants } from "../../sandbox/permission-call-grants.js";
import type { DevicePrivateHosts } from "../../sandbox/private-hosts.js";
import { isSessionGrantableRule } from "../../sandbox/review/types.js";
import type { ServiceNetworks } from "../../sandbox/service-networks.js";
import type { OrgToolPolicyRevision as OrgAskRevision } from "../org-tool-policies.js";
import type { ToolRegistry } from "../registry.js";
import { isPrivateCommand } from "./private-command.js";
import {
  type ApprovalKind,
  type ApprovalPublicRecord,
  type ApprovalRecord,
  type ApprovalScope,
  COMMAND_ASK_TOOL_KEY,
  COMMAND_READ_TOOL_KEY,
  COMMAND_WRITE_TOOL_KEY,
  type CommandAskDetail,
  type CommandNetworkAskDetail,
  type DecisionVia,
  type GitAskDetail,
  type KeptToolResult,
  type LoopbackAskDetail,
  type NetworkAppliesAt,
  type NetworkAskDetail,
  type NetworkAskView,
  type SecureInputDetail,
  type ServiceNetworkAskDetail,
  type SiteAskDetail,
} from "./types.js";

/** What a command ask's decision took effect as, passed to the decision's transaction. */
export interface CommandDecision {
  /** Null when denied. */
  scope: "once" | "session" | null;
  via: DecisionVia;
}

/** What a network ask's decision took effect as, passed to the decision's transaction. */
export interface NetworkDecision {
  /** The exact destination and device evidence checked under the device lock. */
  privateDetail?: CommandNetworkAskDetail | ServiceNetworkAskDetail;
  rememberedHostId?: string;
  /** The hosts the owner chose to allow (empty when denied). */
  wanted: string[];
  /** The hosts allowed (empty when denied or refused by the device). */
  granted: string[];
  /** Null when denied; `session` for a loopback port ask (the root conversation's grant). */
  outcome: "once" | "always" | "session" | null;
  via: DecisionVia;
}

/** What a git ask's decision took effect as, passed to the decision's transaction. */
export interface GitDecision {
  /** Null when denied. */
  outcome: "once" | "always" | null;
  via: DecisionVia;
}

/** A decision, or a person-field approval's leak refusal (the leaked paths, still pending). */
export type DecideOutcome = { record: ApprovalRecord; toSeq: number } | { leaked: string[] };

/** Dependencies passed from `ApprovalsService` to internal approval modules. */
export interface ApprovalsDeps {
  readonly db: KernelDb;
  readonly config: Pick<KernelConfigService, "get">;
  readonly eventLog: Pick<EventLog, "appendIn" | "notify">;
  readonly events: Pick<KernelEvents, "emit">;
  readonly automations: Pick<AutomationStore, "addGrant">;
  readonly registry: Pick<ToolRegistry, "forAgent">;
  readonly resumes: Pick<RunResume, "resumeIn">;
  readonly leakCheck: Pick<ConversationLeakCheck, "leaked">;
  readonly sealed: Pick<SealedInputs, "sealIn">;
  readonly devices: Pick<
    DevicesService,
    "lockSiteApprovalSubject" | "needsOwnerDecision" | "supportsOwnerOperation"
  >;
  readonly hints: HintPublisher;
  readonly permissionLocks?: PermissionAuthorityLock | undefined;
  readonly permissionGrants?: PermissionCallGrants | undefined;
  readonly loopback?: Pick<LoopbackGrants, "grantIn" | "refusalNow" | "liveLockedIn"> | undefined;
  readonly site?: DeviceSiteGrants | undefined;
  readonly orgLock?: OrgLock | undefined;
  readonly extensions?: Pick<ExtensionRegistry, "current"> | undefined;
  readonly privateHosts?: Pick<DevicePrivateHosts, "rememberLocked"> | undefined;
  readonly networks?: ServiceNetworks | undefined;
  readonly profiles?: ConversationApprovalProfile | undefined;
  readonly outbox?: OutboxService | undefined;
}

export const NETWORK_APPLIES_AT: ReadonlySet<NetworkAppliesAt> = new Set([
  "next-command",
  "next-use",
  "files-reset",
]);

/** The spec hash of a network ask (no tool definition is approved). */
export const NETWORK_ASK_SPEC_HASH = "network";
/** The spec hash of a git ask (no tool definition is approved). */
export const GIT_ASK_SPEC_HASH = "git";
/** The spec hash of a command ask (no tool definition is approved). */
export const COMMAND_ASK_SPEC_HASH = "command";

/** The tool key of a command ask of `kind`. */
export function commandAskToolKey(kind: CommandAskDetail["kind"]): string {
  if (kind === "write") return COMMAND_WRITE_TOOL_KEY;
  if (kind === "read") return COMMAND_READ_TOOL_KEY;
  return COMMAND_ASK_TOOL_KEY;
}

/** The hosts a network ask asked about, whichever kind it is (a loopback or site ask: none). */
export function networkAskHosts(
  detail:
    | Pick<CommandNetworkAskDetail, "hosts" | "kind">
    | Pick<ServiceNetworkAskDetail, "hosts" | "kind">
    | Pick<LoopbackAskDetail, "kind">
    | Pick<SiteAskDetail, "kind">,
): string[] {
  if (detail.kind === "loopback" || detail.kind === "site") return [];
  return detail.kind === "service"
    ? [...(detail as Pick<ServiceNetworkAskDetail, "hosts">).hosts]
    : (detail as Pick<CommandNetworkAskDetail, "hosts">).hosts.map((h) => h.host);
}

export const notFound = () => new ApiError("approval.not_found", "Approval not found");
export const inputsNotExpected = () =>
  new ApiError(
    "approval.inputs_not_expected",
    "The inputs name fields this approval does not ask for.",
  );

export const iso = (v: Date | string): string => new Date(v).toISOString();
const isRole = (v: string | null): v is OrgRole =>
  v !== null && (ORG_ROLES as readonly string[]).includes(v);

/** The scopes of an approval without stored ones: a role escalation is approved only once. */
const derivedScopes = (requestedFor: string | null): ApprovalScope[] =>
  requestedFor === null ? ["once"] : ["once", "session", "always"];

/** Whether a tool ask's stored `detail` says the review model could not decide it. */
function reviewUnsureOf(detail: unknown): Pick<ApprovalRecord, "reviewUnsure"> | null {
  return typeof detail === "object" &&
    detail !== null &&
    (detail as { reviewUnsure?: unknown }).reviewUnsure === true
    ? { reviewUnsure: true }
    : null;
}

/** A tool ask's file from its stored `detail` (none: the call takes no file). */
function fileOf(detail: unknown): Pick<ApprovalRecord, "file"> | null {
  if (typeof detail !== "object" || detail === null) return null;
  const f = (detail as { file?: unknown }).file;
  if (typeof f !== "object" || f === null) return null;
  return { file: f as FileCardDetail };
}

/** The person fields of a secure input request from its stored `detail`. */
function personFieldsOf(
  detail: unknown,
): Pick<ApprovalRecord, "personFields" | "personTarget" | "leakedFields"> | null {
  if (typeof detail !== "object" || detail === null) return null;
  const d = detail as Partial<SecureInputDetail>;
  if (!Array.isArray(d.personFields) || d.personFields.length === 0 || d.target === undefined) {
    return null;
  }
  return {
    personFields: d.personFields,
    personTarget: d.target,
    ...(Array.isArray(d.leakedFields) &&
      d.leakedFields.length > 0 && { leakedFields: d.leakedFields }),
  };
}

function orgAskRevisionsOf(detail: unknown): Pick<ApprovalRecord, "orgAskRevisions"> | null {
  if (typeof detail !== "object" || detail === null || !("orgAskRevisions" in detail)) return null;
  const rows = detail.orgAskRevisions;
  if (!Array.isArray(rows) || rows.length === 0) return null;
  if (
    !rows.every(
      (row: unknown): row is OrgAskRevision =>
        typeof row === "object" &&
        row !== null &&
        "toolKey" in row &&
        "rowRevision" in row &&
        typeof row.toolKey === "string" &&
        typeof row.rowRevision === "string",
    )
  )
    return null;
  return { orgAskRevisions: rows };
}

/**
 * The record without an ask's kept command result (what routes and cards may show). A secure
 * input request shows its fields and target, never the call's input it binds.
 */
function publicCommand({ outsideSubject: _subject, outsideExec, ...command }: CommandAskDetail) {
  if (!outsideExec) return command;
  const { env: _env, ...shown } = outsideExec;
  return { ...command, outsideExec: shown };
}

export function publicRecord(r: ApprovalRecord): ApprovalPublicRecord {
  const strip = <T extends { result: KeptToolResult }>(d: T | null): Omit<T, "result"> | null => {
    if (d === null) return null;
    const { result: _result, ...rest } = d;
    return rest;
  };
  if (isPrivateCommand(r.detail)) {
    const {
      command: _command,
      description: _description,
      digest: _digest,
      complete: _complete,
      reason: _reason,
      ...summary
    } = r.detail;
    r = { ...r, detail: summary, scopes: [] };
  }
  const { orgAskRevisions: _internalBinding, ...visible } = r;
  return {
    ...visible,
    command: r.command === null ? null : publicCommand(r.command),
    // never offered, even from a row stored before the catch-all was excluded: a `command` ask
    // remembers one concrete rule class, and a classifier ask (no rule) remembers nothing
    scopes:
      r.command !== null && !isSessionGrantableRule(r.command.rule)
        ? r.scopes.filter((s) => s !== "session")
        : r.scopes,
    detail: strip(r.detail) as NetworkAskView | null,
    git: strip(r.git),
    ...(r.kind === "secure_input" && { input: null }),
  };
}

export function toRecord(r: Selectable<ApprovalsTable>): ApprovalRecord {
  return {
    id: r.id,
    orgId: r.org_id,
    conversationId: r.conversation_id,
    runId: r.run_id,
    callId: r.call_id,
    attempt: r.attempt,
    kind: r.kind,
    detail: r.kind === "network" ? ((r.detail as NetworkAskDetail | null) ?? null) : null,
    git: r.kind === "git" ? ((r.detail as GitAskDetail | null) ?? null) : null,
    command: r.kind === "command" ? ((r.detail as CommandAskDetail | null) ?? null) : null,
    ...(r.kind === "secure_input" && personFieldsOf(r.detail)),
    ...(r.kind === "tool" && fileOf(r.detail)),
    ...(r.kind === "tool" && reviewUnsureOf(r.detail)),
    ...(r.kind === "tool" && orgAskRevisionsOf(r.detail)),
    toolKey: r.tool_key,
    specHash: r.spec_hash,
    connectorId: r.connector_id,
    input: r.input,
    requestedFor: r.requested_for,
    approverRole: isRole(r.approver_role) ? r.approver_role : null,
    status: r.status,
    supersededRevision: r.superseded_revision,
    supersededReason: r.superseded_reason,
    scope: r.scope,
    ...(r.kind === "tool" &&
      (r.detail as { sessionConfirmed?: unknown } | null)?.sessionConfirmed === true && {
        sessionConfirmed: true as const,
      }),
    decidedBy: r.decided_by,
    decidedAt: r.decided_at === null ? null : iso(r.decided_at),
    denyReason: r.deny_reason,
    summary: r.summary ?? null,
    scopes: r.scopes ?? derivedScopes(r.requested_for),
    expiresAt: iso(r.expires_at),
    createdAt: iso(r.created_at),
  };
}

/**
 * Who may handle an approval (spec 3.6 R2):
 * - When `requested_for` is set -> only that account;
 * - On role escalation (`approver_role`) -> any member whose current role is at least that role
 *   and who is not the run's initiator (the initiator cannot approve a role-escalated request).
 * Agent / service tokens cannot handle approvals (`approvals.decide` is restricted to user principals).
 * A secure input request is only ever its `requested_for` person's, never a role's.
 */
export function canHandle(
  a: { kind: ApprovalKind; requestedFor: string | null; approverRole: OrgRole | null },
  initiator: string,
  accountId: string,
  role: OrgRole | null,
): boolean {
  if (a.kind === "secure_input") return a.requestedFor !== null && a.requestedFor === accountId;
  if (a.requestedFor !== null) return a.requestedFor === accountId;
  return (
    a.approverRole !== null &&
    role !== null &&
    roleAtLeast(role, a.approverRole) &&
    initiator !== accountId
  );
}
