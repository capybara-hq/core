import { randomUUID } from "node:crypto";
import {
  canonicalHost,
  connectorToolKey,
  DeviceAccessError,
  type LocalizedName,
  parseToolKey,
  type SiteAccessAction,
  type ToolDisplay,
  validateAllowHost,
  validatePrivateHost,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { type Selectable, sql } from "kysely";
import { normalizeStoredDefinition } from "../agents/definition.js";
import { invalidateDeviceGrant } from "../automations/device-grant.js";
import {
  GIT_GRANT_SPEC_HASH,
  gitGrantRefusal,
  gitPushGrantKey,
  grantRefusalOf,
  NETWORK_GRANT_PREFIX,
  NETWORK_GRANT_SPEC_HASH,
  networkGrantRefusal,
  normalizeGitRepo,
} from "../automations/grant-rules.js";
import { AutomationStore } from "../automations/store.js";
import type { AutomationGrant } from "../automations/types.js";
import { unattendedRunOf, unattendedTaskRunOf } from "../automations/unattended.js";
import type { OutsideSandboxExec } from "../background/launch.js";
import { ConversationApprovalProfile } from "../conversations/approval-profile.js";
import { agentIdOf } from "../conversations/conversation-agent.js";
import { EventLog } from "../conversations/event-log.js";
import {
  APPROVAL_DENY_REASON_MAX_CHARS,
  COMMAND_ASK_TEXT_MAX_CHARS,
  type EventPayload,
  GIT_ASK_MAX_REFS,
  GIT_REF_MAX_CHARS,
  NETWORK_ASK_MAX_HOSTS,
  NETWORK_HOST_MAX_CHARS,
  type ReviewRecord,
  SECURE_INPUT_MAX_FIELDS,
  type ToolView,
} from "../conversations/events.js";
import { ConversationLeakCheck } from "../conversations/leak-check.js";
import { conversationSourceOf } from "../conversations/source.js";
import type { ApprovalsTable } from "../db/kernel-schema.js";
import {
  siteAccessDetailHash,
  siteAccessInstallActive,
} from "../device-access/site-access-request.js";
import { DeviceSiteGrants } from "../device-access/site-grants.js";
import { DevicesService } from "../devices/devices.service.js";
import { coversExpansion, liveDelegation } from "../devices/live-delegation.js";
import { readEnrollment, requireEnrollment, staleDecision } from "../devices/owner-consent.js";
import { ApiError } from "../errors.js";
import { isExtensionEnabled } from "../extensions/enabled.js";
import { clipText } from "../extensions/hooks.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import { loadPeople, type PersonRef } from "../identity/account-avatar.js";
import { audit } from "../identity/audit.js";
import { sha256Hex } from "../identity/hash.js";
import { decisionSessionAccountId, type Principal } from "../identity/principal.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import {
  queueAfterCommit,
  TransactionHost,
  withOrderedLocks,
  withTransactionFencePrelude,
} from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KernelEvents } from "../infra/events/kernel-events.js";
import { LockService } from "../infra/lock/lock.service.js";
import { WithLock } from "../infra/lock/with-lock.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { approvalTopics, type HintPublisher } from "../invalidation/audiences.js";
import { InvalidationHints } from "../invalidation/invalidation-hints.js";
import { OrgLock } from "../orgs/org-lock.js";
import { ORG_ROLES, type OrgRole, roleAtLeast } from "../orgs/roles.js";
import type { FileCardDetail } from "../platform/file-ref.js";
import { checkPersonValue, type PersonFieldSpec } from "../platform/person-fields.js";
import { SealedInputs } from "../platform/sealed-inputs.js";
import { RunResume } from "../runtime/run-jobs.js";
import { rootConversationOf } from "../runtime/subagents/child.js";
import { LoopbackGrants, LoopbackLimitError } from "../sandbox/loopback-grants.js";
import { PermissionAuthorityLock } from "../sandbox/permission-authority-lock.js";
import { PermissionCallGrants } from "../sandbox/permission-call-grants.js";
import type {
  PermissionCandidate,
  PermissionEscalation,
  PermissionExpansion,
} from "../sandbox/permission-call-types.js";
import { exactBrowserHost } from "../sandbox/private-destination.js";
import type { DevicePrivateHosts } from "../sandbox/private-hosts.js";
import { DEVICE_PRIVATE_HOSTS } from "../sandbox/private-hosts.token.js";
import { isSessionGrantableRule } from "../sandbox/review/types.js";
import { SandboxService } from "../sandbox/sandbox.service.js";
import { ServiceNetworks } from "../sandbox/service-networks.js";
import { gitPushPolicyName, personalAuth } from "./connector-account-policies.js";
import { pluginDisplayNames } from "./display-names.js";
import {
  type OrgToolPolicyRevision as OrgAskRevision,
  readOrgGitPushDenials,
  readOrgToolPolicy,
} from "./org-tool-policies.js";
import type { ApprovalPolicySource } from "./pipeline.js";
import { ToolRegistry } from "./registry.js";

export { APPROVAL_DENY_REASON_MAX_CHARS } from "../conversations/events.js";

/** `list` 一次最多返回的审批数（收件箱据此判断这个来源是否取满）。 */
export const APPROVALS_LIST_MAX = 100;

export type ApprovalStatus =
  | "pending"
  | "approved"
  | "denied"
  | "expired"
  | "cancelled"
  | "skipped"
  | "superseded";
export type ApprovalScope = "once" | "session" | "always";
/**
 * What an approval asks: a tool call, the device owner about refused network hosts, the actor about
 * a git push the gateway held, a person about a command the review held (auto mode spec §5.4), or
 * the person for a call's secret fields (`secure_input`; profiles govern every approval, R4).
 */
export type ApprovalKind = "tool" | "network" | "git" | "command" | "secure_input";

/**
 * The formatted `tool_result` of a command an ask kept (≤ 16 KB; larger output already archived),
 * and the display-only fields the pipeline writes with it when the ask settles.
 */
export interface KeptToolResult {
  content: string;
  isError: boolean;
  outputId?: string;
  contentTypes?: string[];
  display?: ToolDisplay;
  view?: ToolView;
  /** The stored images of the result (`tool_result.media`), written with it when the ask settles. */
  media?: NonNullable<EventPayload<"tool_result">["media"]>;
  /** The command review's decision, kept with the result (display only). */
  review?: ReviewRecord;
  /**
   * A device code the command's output carried (kernel-internal, auto mode spec §6, P-D13): the
   * pipeline writes its display-only `device_code` event when the ask settles, so the card is
   * still shown for a call whose result waited on a network ask.
   */
  loginCode?: { url: string; code: string };
}

/**
 * When hosts added to a device's own network list take effect (device-provider spec §6.3): from
 * the next command (per-operation hosts), the next time the device is used (an instance boundary),
 * or after its files are rebuilt (a provider that fixes limits at its file system).
 */
export type NetworkAppliesAt = "next-command" | "next-use" | "files-reset";

/** What every network ask's `detail` holds ({@link NetworkAskDetail}). */
interface NetworkAskDetailBase {
  /** The exact live private host row returned during this human decision. */
  rememberedHostId?: string;
  /** Device authority as observed when a private destination was offered. */
  privateAuthorityRevision?: number;
  machineId?: string;
  epoch?: string;
  ceilingRevision?: number;
  sessionConfirmed?: boolean;
  deviceId: string;
  /** When hosts added to the device's own list apply ({@link NetworkAppliesAt}). */
  appliesAt: NetworkAppliesAt;
  /** The formatted `tool_result` of the call and its display-only fields. */
  result: KeptToolResult;
  /** The hosts the decision allowed (every approved decision writes them; none: nothing). */
  grantedHosts?: string[];
  /**
   * What took effect: a run grant (`once`), or the hosts added to the device's own network list
   * (`always`, applying at `appliesAt`; no run grant).
   */
  outcome?: "once" | "always";
  /**
   * A private address ask decided automatically: by a task delegation, the review model or Full
   * access, a run grant only (`once`, never remembered on the device). Absent: the person.
   */
  decisionSource?: "review-model" | "full-access" | "task-grant";
}

/**
 * A command's network ask (network ask-to-allow spec §6.1, P-D2): the device, the refused hosts,
 * the command and its kept `tool_result` (written with a note when the ask settles; the command is
 * never run again), when "add to this device's list" would apply, and once approved what took
 * effect. `kind` absent: a command too.
 */
export interface CommandNetworkAskDetail extends NetworkAskDetailBase {
  kind?: "command";
  /**
   * `private`: a private address a device with an owner refused (device model simplification
   * design §6.2). It offers "Allow on this device" (`always`: remembered on the device, only when
   * the person approves) or "Deny"; the card reads "Allow reaching the private address {host} on
   * this device?" (and its Chinese translation). Absent: a public host.
   */
  class?: "private";
  hosts: { host: string; port: number }[];
  command: string;
  description: string | null;
}

/**
 * A device service's network ask (browser use spec §7.1): an extension's tool call whose service
 * saw `hosts` refused by the device's allowlist. It offers only `always` (the device's own list:
 * a run grant applies per exec and cannot reach a long-lived service); approved, the call runs
 * again, otherwise its kept result is written with the outcome's note. `service` names the
 * extension whose service asked; `url` is the page it was loading when known.
 */
export interface ServiceNetworkAskDetail extends NetworkAskDetailBase {
  class?: "private";
  kind: "service";
  service: string;
  url: string | null;
  hosts: string[];
  /** The call's attempt (`tool_call_started`) that asked: the re-run takes the next one. */
  attempt: number;
}

/**
 * A device service's loopback port ask (browser loopback port grants): an extension declaring
 * `permissions.deviceAccess.loopbackPorts` whose service was refused a local port of the person's
 * own device. It offers only `session` (a grant held by the conversation's root for 24 hours);
 * approved, the grant is written in the decision's transaction and the call runs again, otherwise
 * its kept result is written with the outcome's note. `service` names the extension whose service
 * asked, `url` the page it was loading when known; `database` marks a well-known database port.
 */
export interface LoopbackAskDetail
  extends Omit<NetworkAskDetailBase, "appliesAt" | "grantedHosts" | "outcome"> {
  kind: "loopback";
  service: string;
  url: string | null;
  port: number;
  database: boolean;
  /** The call's attempt (`tool_call_started`) that asked: the re-run takes the next one. */
  attempt: number;
  /** What took effect once approved: the root conversation's grant. */
  outcome?: "session";
}

/** An owner decision for one site action of a device service. */
export interface SiteAskDetail
  extends Omit<NetworkAskDetailBase, "appliesAt" | "grantedHosts" | "outcome"> {
  kind: "site";
  extension: string;
  rootConversationId: string;
  service: string;
  action: SiteAccessAction;
  origin: string;
  detail: string;
  attempt: number;
  toolSpecHash: string;
  callInputHash: string;
  outcome?: "once" | "session";
}

/** A network ask's `detail`: a command's, a device service's, or a loopback port's. */
export type NetworkAskDetail =
  | CommandNetworkAskDetail
  | ServiceNetworkAskDetail
  | LoopbackAskDetail
  | SiteAskDetail;

/** `Omit` over each member of a union. */
type OmitEach<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** A network ask's detail as the API shows it: without the kept call result. */
export type NetworkAskView = OmitEach<NetworkAskDetail, "result">;

/** The hosts a network ask asked about, whichever kind it is (a loopback port ask: none). */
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

/**
 * A git push ask's `detail` (sandbox git credentials spec §7): the host, the repository
 * (`<owner>/<repo>`, normalized) and the refs of the push the gateway held, the command that ran
 * it and its device, the kept `tool_result` (written with a note when the ask settles; the push is
 * never run again by the kernel), and once approved what took effect. The connector whose
 * credential the push used is the approval's `connectorId`.
 */
export interface GitAskDetail {
  host: string;
  repo: string;
  refs: string[];
  command?: string;
  deviceId?: string;
  result: KeptToolResult;
  /** What took effect: a run grant (`once`) or the member's standing allow for the repo (`always`). */
  outcome?: "once" | "always";
}

/** A git ask's detail as the API shows it: without the kept command result. */
export type GitAskView = Omit<GitAskDetail, "result">;

/**
 * A command review ask's `detail` (auto mode spec §5.4): what the person is asked to allow before it
 * runs — a shell command or a file write outside the workspace — with the rule and reason the review
 * gave. Display only; the run waits for the decision.
 */
export interface CommandAskDetail {
  machineId?: string;
  epoch?: string;
  ceilingRevision?: number;
  sessionConfirmed?: boolean;
  enableOutsideSandbox?: boolean;
  consentRevision?: number;
  outsideExec?: OutsideSandboxExec;
  outsideSubject?: string;
  approvalReason?: "delegation_required";
  permissionCandidate?: PermissionCandidate;
  permissionScope?: PermissionExpansion;
  targetPath?: string;
  candidateHash?: string;
  /**
   * The command asks to run outside the OS sandbox for this call only (per-call escalation): the
   * model's justification. An approval grants full execution for exactly this call.
   */
  escalation?: PermissionEscalation;
  /**
   * A directory crossing: how long an approval makes the proposed directory writable.
   * `conversation`: the conversation tree for 24 h (a device with an owner; the card reads "Allow
   * writing in {path} for this conversation?" and its Chinese translation); `call`: this one call.
   */
  directoryScope?: "conversation" | "call";
  deviceId: string;
  deviceName: string;
  mode: "auto" | "sandbox";
  /**
   * A shell command (`Bash`), a file write outside the scope (`Write` / `Edit`) or a file read
   * outside it (`Read`).
   */
  kind: "command" | "write" | "read";
  /** The command text (clipped), or the tool key of the write or read. */
  command: string;
  /** A write's or read's target path. */
  path?: string;
  /**
   * The working root the call was reviewed against (project root spec §4.3), always recorded (the
   * device's workspace in free mode): the approved call runs in a project root recorded here,
   * whatever snapshot came after the ask. Absent when no device was resolved.
   */
  workingRoot?: string;
  /** The rule that asked, or null for a classifier ask (which offers `once` only). */
  rule: string | null;
  reason: string;
}

/**
 * The model-visible note written after a network ask's kept result when its run is stopped before
 * the device owner answered (spec §6.7).
 */
export const NETWORK_ASK_CANCELLED_NOTE =
  "[network] The run was stopped before the user answered; access stays blocked.";

/** The model-visible note after a git ask's kept result when its run is stopped before the answer. */
export const GIT_ASK_CANCELLED_NOTE =
  "[git] The run was stopped before the user answered; the push was not made.";

/** A stored approval. */
export interface ApprovalRecord {
  id: string;
  orgId: string;
  conversationId: string;
  runId: string;
  callId: string;
  /** 同一调用的第几次审批（从 1 起；工具定义变化后重新审批时递增）。 */
  attempt: number;
  /** `network`: a network ask (its tool key is `Bash`, its facts in {@link detail}). */
  kind: ApprovalKind;
  /** A network ask's hosts, command, kept result and outcome; null for any other kind. */
  detail: NetworkAskDetail | null;
  /** A git ask's host, repository, refs, kept result and outcome; null for any other kind. */
  git: GitAskDetail | null;
  /** A command review ask's facts; null for any other kind. */
  command: CommandAskDetail | null;
  /**
   * A secure input request (kind `secure_input`; platform web parity spec §4.2, profiles govern
   * every approval R4): the secret fields the person enters, as specs (path, label, schema node),
   * never values. Absent otherwise.
   */
  personFields?: PersonFieldSpec[];
  /** The card's target name with {@link personFields} ("Anthropic: deployment config"). */
  personTarget?: { zh: string; en: string };
  /**
   * A tool ask whose call takes a file in place of an upload (platform web parity spec §5): its
   * name, size, sha256, type and an image's thumbnail. Absent otherwise.
   */
  file?: FileCardDetail;
  /**
   * The person fields whose entered value was refused as leaked (§4.5; paths only): a call that
   * then ends without running tells the agent to have them rotated.
   */
  leakedFields?: string[];
  /**
   * A tool ask the review model could not decide under Approve for me (profiles govern every
   * approval, R3): the card says it is the person's call. Absent otherwise.
   */
  reviewUnsure?: true;
  orgAskRevisions?: readonly OrgAskRevision[];
  toolKey: string;
  specHash: string;
  connectorId: string | null;
  input: unknown;
  requestedFor: string | null;
  approverRole: OrgRole | null;
  status: ApprovalStatus;
  supersededRevision?: number | null;
  supersededReason?: string | null;
  scope: ApprovalScope | null;
  /** Only set for an explicit session decision by the requested account. */
  sessionConfirmed?: true;
  decidedBy: string | null;
  decidedAt: string | null;
  /** The reason given with a denial (null otherwise). */
  denyReason: string | null;
  /** The kernel-rendered summary of the call (a per-call policy's; null otherwise). */
  summary: { zh: string; en: string } | null;
  /**
   * The scopes the decider may choose: stored with the approval (a per-call policy that may not
   * be remembered stores `["once"]`), else derived: only "once" for a role escalation.
   */
  scopes: ApprovalScope[];
  expiresAt: string;
  createdAt: string;
}

/** An approval as a route answers it: a network or git ask's detail without the kept command result. */
export interface ApprovalPublicRecord
  extends Omit<ApprovalRecord, "detail" | "git" | "orgAskRevisions"> {
  detail: NetworkAskView | null;
  git: GitAskView | null;
}

/**
 * A new command review ask (auto mode spec §5.4), made by the tool pipeline: the run waits for the
 * device owner to allow the command once or, for a rule ask, for the rest of the conversation.
 */
export interface CommandAskInput {
  orgId: string;
  conversationId: string;
  runId: string;
  /** The call's step (written to `approval_requested`). */
  step: number;
  callId: string;
  /** The device's owner: the only person who may decide. */
  requestedFor: string;
  detail: CommandAskDetail;
  /** `["once"]`, plus `["session"]` when the ask came from a rule hit (P-D2). */
  scopes: ("once" | "session")[];
  /** The call's attempt (default: after its other approvals, as a network ask takes it). */
  attempt?: number;
}

/** What a command ask's decision took effect as, passed to the decision's transaction. */
interface CommandDecision {
  /** Null when denied. */
  scope: "once" | "session" | null;
  via: DecisionVia;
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

/** 审批详情（列表与详情接口返回）。 */
export interface ApprovalView extends ApprovalPublicRecord {
  /** 来源内的工具原名（连接器工具为连接器里的名字；否则同 `toolKey`）。 */
  toolName: string;
  connector: { id: string; name: string; slug: string } | null;
  /** An extension tool's plugin (`plugin__<plugin>__<tool>`) and its display name (display only). */
  extension: { name: string; displayName: LocalizedName } | null;
  agent: { id: string; name: string };
  /**
   * The live device of a private-host network ask (its id and display name); null for other
   * approvals or when the device is unavailable.
   */
  device: { id: string; name: string | null } | null;
  /**
   * 网页中该会话的路径（不含语言前缀）。A sub-agent's approval, at any depth, links to the root
   * conversation of its tree with the sub-agent open: `/chat/<root>?subagent=<child>` (agent map
   * spec §7).
   */
  conversationPath: string;
  /** Set when the approval belongs to a sub-agent: the conversation it was dispatched from. */
  parentConversationId?: string;
  /** Root resolved from the run lineage for subagent approval review. */
  rootConversationId?: string;
  /** 发起本次运行的人。 */
  initiatorAccountId: string;
  /** The person who decided (next to `decidedBy`); null while pending or when the account is gone. */
  decidedByPerson: PersonRef | null;
}

/** 新建审批（Task 9 的 loop 在策略为 `ask` 时调用）。 */
export interface ApprovalRequestInput {
  orgId: string;
  conversationId: string;
  runId: string;
  /** 工具调用所在的步（写进 `approval_requested`）。 */
  step: number;
  callId: string;
  toolKey: string;
  specHash: string;
  connectorId: string | null;
  input: unknown;
  /** 指定处理人；与 `approverRole` 至少一个非空。 */
  requestedFor: string | null;
  approverRole: OrgRole | null;
  /** 同一调用的第几次审批，缺省 1（等待期间工具定义变化、原批准不再适用时递增）。 */
  attempt?: number;
  /** Which rule asked (written to `approval_requested.policy`; display only). */
  policy?: ApprovalPolicySource;
  /** The kernel-rendered summary of the call (per-call policies). */
  summary?: { zh: string; en: string };
  /** The scopes the decider may choose; unset: derived (see {@link ApprovalRecord.scopes}). */
  scopes?: ApprovalScope[];
  /** The file a tool ask's call takes and the review's unsure mark (stored in `detail`). */
  detail?: ToolAskDetail;
  /** Previous attempt invalidated by a change to its fixed org ask binding. */
  supersedesOrgAsk?: string;
}

/**
 * A secure input request (profiles govern every approval, R4), made by the tool pipeline once the
 * call's own consent is settled: the person enters the call's secret fields on the web.
 */
export interface SecureInputRequestInput {
  /** The call's attempt (after its other approvals). */
  attempt: number;
  orgId: string;
  conversationId: string;
  runId: string;
  /** The call's step (written to `approval_requested`). */
  step: number;
  callId: string;
  /** The call's policy key. */
  toolKey: string;
  specHash: string;
  connectorId: string | null;
  /** The raw call input, stored for binding only (never shown). */
  input: unknown;
  /** The run's person: the only one who may submit or cancel. */
  requestedFor: string;
  /** What the values are for ("Anthropic: deployment config"). */
  target: { zh: string; en: string };
  /** The secret fields to enter (1 to {@link SECURE_INPUT_MAX_FIELDS}), specs only. */
  personFields: PersonFieldSpec[];
}

/** A tool ask's `detail`: the file its call takes and whether the review was unsure. */
export interface ToolAskDetail {
  /** The file the call takes in place of an upload (its sha256 is what the approval binds). */
  file?: FileCardDetail;
  /** The review model could not decide the ask under Approve for me (R3). */
  reviewUnsure?: true;
  orgAskRevisions?: readonly OrgAskRevision[];
}

/** A secure input request's `detail`: the fields the person enters and their target. */
export interface SecureInputDetail {
  personFields: PersonFieldSpec[];
  target: { zh: string; en: string };
  /** The paths whose entered value the decision refused as leaked (written by the decision). */
  leakedFields?: string[];
}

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

export interface DecisionInput {
  decision: "approve" | "deny";
  /** 只对批准有意义，缺省 `once`。按角色升级的审批只能 `once`。 */
  scope?: ApprovalScope | undefined;
  note?: string | undefined;
  /** Only with `deny` (trimmed, 1–500 characters; checked by the route). */
  reason?: string | undefined;
  /**
   * A network ask's approval only: the hosts allowed, a subset of those asked (absent: all); the
   * unchecked ones count as denied (P-D5).
   */
  hosts?: string[] | undefined;
  /**
   * An approval with person fields only, with `approve`: the values the person entered, by field
   * path (platform web parity spec §4.2). Sealed in the decision; never logged or stored as text.
   */
  inputs?: Record<string, string> | undefined;
}

/** Where a decision was made (the device's local audit line and `device.network_*`). */
export type DecisionVia = "web" | "im";

/** A new network ask (network ask-to-allow spec §6.2), made by the tool pipeline. */
export interface NetworkAskInput {
  /** A fail-mode task cannot leave a pending private address ask if authority changes. */
  requireTaskGrant?: boolean;
  orgId: string;
  conversationId: string;
  runId: string;
  /** The call's step (written to `approval_requested`). */
  step: number;
  callId: string;
  /** The device owner: the only person who may decide. */
  requestedFor: string;
  /** The tool key the ask is recorded under: the call's (`Bash` for a command). */
  toolKey: string;
  detail: OmitEach<CommandNetworkAskDetail | ServiceNetworkAskDetail, "grantedHosts" | "outcome">;
  /**
   * What the device's provider enforces (device-provider spec §6.3, `networkAskOffer`): `once` (a
   * run grant) only with per-operation hosts, `always` (add to the device's own list) only when
   * every asked host may join it.
   */
  scopes: ("once" | "always")[];
}

/** What a network ask's decision took effect as, passed to the decision's transaction. */
interface NetworkDecision {
  rememberedHostId?: string;
  /** The hosts the owner chose to allow (empty when denied). */
  wanted: string[];
  /** The hosts allowed (empty when denied or refused by the device). */
  granted: string[];
  /** Null when denied; `session` for a loopback port ask (the root conversation's grant). */
  outcome: "once" | "always" | "session" | null;
  via: DecisionVia;
}

/** A new loopback port ask, made by the tool pipeline ({@link ApprovalsService.requestLoopback}). */
export type LoopbackAskInput = Omit<NetworkAskInput, "detail" | "scopes"> & {
  detail: LoopbackAskDetail;
};

export type SiteAskInput = Omit<NetworkAskInput, "detail" | "scopes"> & {
  detail: SiteAskDetail;
  scopes: ("once" | "session")[];
};

const NETWORK_APPLIES_AT: ReadonlySet<NetworkAppliesAt> = new Set([
  "next-command",
  "next-use",
  "files-reset",
]);

/** The spec hash of a network ask (no tool definition is approved). */
const NETWORK_ASK_SPEC_HASH = "network";
/** The tool key a git ask is recorded under (the push ran in a `Bash` command). */
export const GIT_ASK_TOOL_KEY = "Bash";
/** The spec hash of a git ask (no tool definition is approved). */
const GIT_ASK_SPEC_HASH = "git";
/**
 * The tool key a command ask is recorded under (a command runs in `Bash`; a write under `Write`, a
 * read under `Read`).
 */
export const COMMAND_ASK_TOOL_KEY = "Bash";
/** The spec hash of a command ask (no tool definition is approved). */
const COMMAND_ASK_SPEC_HASH = "command";
/** The tool key a file-write ask is recorded under. */
export const COMMAND_WRITE_TOOL_KEY = "Write";
/** The tool key a file-read ask is recorded under. */
export const COMMAND_READ_TOOL_KEY = "Read";
/** The tool key of a command ask of `kind`. */
const commandAskToolKey = (kind: CommandAskDetail["kind"]): string =>
  kind === "write"
    ? COMMAND_WRITE_TOOL_KEY
    : kind === "read"
      ? COMMAND_READ_TOOL_KEY
      : COMMAND_ASK_TOOL_KEY;

/** A new git push ask (sandbox git credentials spec §7), made by the tool pipeline. */
export interface GitAskInput {
  orgId: string;
  conversationId: string;
  runId: string;
  /** The call's step (written to `approval_requested`). */
  step: number;
  callId: string;
  /** The actor whose credential the push used: the only person who may decide. */
  requestedFor: string;
  /** The connector whose credential the push used (its git source). */
  connectorId: string;
  detail: Omit<GitAskDetail, "outcome">;
}

/** What a git ask's decision took effect as, passed to the decision's transaction. */
interface GitDecision {
  /** Null when denied. */
  outcome: "once" | "always" | null;
  via: DecisionVia;
}

/** 「以后都允许」授权（本人可撤销）。 */
export interface ToolGrantView {
  agentId: string;
  agentName: string;
  toolKey: string;
  specHash: string;
  createdAt: string;
}

const notFound = () => new ApiError("approval.not_found", "Approval not found");
const inputsNotExpected = () =>
  new ApiError(
    "approval.inputs_not_expected",
    "The inputs name fields this approval does not ask for.",
  );

/** A decision, or a person-field approval's leak refusal (the leaked paths, still pending). */
type DecideOutcome = { record: ApprovalRecord; toSeq: number } | { leaked: string[] };

const iso = (v: Date | string): string => new Date(v).toISOString();
const isRole = (v: string | null): v is OrgRole =>
  v !== null && (ORG_ROLES as readonly string[]).includes(v);

/** The scopes of an approval without stored ones: a role escalation is approved only once. */
const derivedScopes = (requestedFor: string | null): ApprovalScope[] =>
  requestedFor === null ? ["once"] : ["once", "session", "always"];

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

function toRecord(r: Selectable<ApprovalsTable>): ApprovalRecord {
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
 * 能处理该审批的人（spec 3.6 R2）：
 * - 指定了 `requested_for` → 只有那个人；
 * - 按角色升级（`approver_role`）→ 当前角色不低于它、且不是该运行发起人的成员（发起人不能批准按角色升级到别人的请求）。
 * agent / 服务令牌不能处理任何审批（路由动作 `approvals.decide` 仅限用户主体）。
 * A secure input request is only ever its `requested_for` person's, never a role's.
 */
function canHandle(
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

/**
 * 工具调用审批：新建（loop 调用）、列出 / 查看 / 处理（HTTP），以及「以后都允许」授权的查看与撤销。
 * 状态全部在 PG：处理决定在事务里 `SELECT … FOR UPDATE` 审批行，多副本并发处理同一审批时恰好一个生效。
 *
 * A decision resumes its waiting run in the decision's transaction (`RunResume.resumeIn`, after the
 * decided row: lock order approval, then run; transactional outbox spec §6). It is announced after
 * the commit as the domain event `approval.decided` (exactly once: only the decision that changed
 * the row from pending; no kernel subscriber: the IM card update is owed by the `approval_decided`
 * append, transactional outbox spec §8.1). Events are appended in the context's transaction
 * (`EventLog.appendIn`) and published after the commit.
 */
@Injectable()
export class ApprovalsService {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(KernelConfigService) private readonly config: Pick<KernelConfigService, "get">,
    @Inject(EventLog) private readonly eventLog: Pick<EventLog, "appendIn" | "notify">,
    @Inject(KernelEvents) private readonly events: Pick<KernelEvents, "emit">,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(AutomationStore)
    private readonly automations: Pick<AutomationStore, "addGrant">,
    /** A trial approval is kept only for a tool the task may hold as a grant (its agent's tools). */
    @Inject(ToolRegistry) private readonly registry: Pick<ToolRegistry, "forAgent">,
    /** One decision of a network ask at a time, across replicas. */
    @Inject(LockService) readonly lockService: LockService,
    /** A trial run's 「这次允许」 becomes a task grant only within the org's egress. */
    @Inject(SandboxService) private readonly sandbox: Pick<SandboxService, "ceilingLimits">,
    /** A decision resumes its waiting run in the decision's transaction. */
    @Inject(RunResume) private readonly resumes: Pick<RunResume, "resumeIn">,
    /** An entered person value seen in the conversation is refused (§4.5). */
    @Inject(ConversationLeakCheck)
    private readonly leakCheck: Pick<ConversationLeakCheck, "leaked">,
    /** A person's entered values are sealed in the decision's transaction (§4.3). */
    @Inject(SealedInputs) private readonly sealed: Pick<SealedInputs, "sealIn">,
    /** A network ask's "add to this device's list" writes the device's own network list. */
    @Inject(DevicesService)
    private readonly devices: Pick<
      DevicesService,
      | "lockNetworkAddSubject"
      | "addNetworkHostsIn"
      | "needsOwnerDecision"
      | "supportsOwnerOperation"
    >,
    /** Every insert and status change publishes `inbox` to whoever the approval asks. */
    @Inject(InvalidationHints) private readonly hints: HintPublisher,
    @Optional()
    @Inject(PermissionAuthorityLock)
    private readonly permissionLocks?: PermissionAuthorityLock,
    @Optional()
    @Inject(PermissionCallGrants)
    private readonly permissionGrants?: PermissionCallGrants,
    /** A loopback port ask's approval writes the root conversation's grant (absent: refused). */
    @Optional()
    @Inject(LoopbackGrants)
    private readonly loopback?: Pick<LoopbackGrants, "grantIn" | "refusalNow" | "liveLockedIn">,
    @Optional()
    @Inject(DeviceSiteGrants)
    private readonly site?: DeviceSiteGrants,
    @Optional()
    @Inject(OrgLock)
    private readonly orgLock?: OrgLock,
    @Optional()
    @Inject(ExtensionRegistry)
    private readonly extensions?: Pick<ExtensionRegistry, "current">,
    /** A person's "Allow on this device" of a private address remembers it on the device. */
    @Optional()
    @Inject(DEVICE_PRIVATE_HOSTS)
    private readonly privateHosts?: Pick<DevicePrivateHosts, "rememberLocked">,
    @Optional()
    @Inject(ServiceNetworks)
    private readonly networks?: ServiceNetworks,
    @Optional()
    @Inject(ConversationApprovalProfile)
    private readonly profiles?: ConversationApprovalProfile,
    @Optional() @Inject(OutboxService) private readonly outbox?: OutboxService,
  ) {}

  /**
   * Create a pending approval and its `approval_requested` event in one transaction.
   * The run, call, and attempt identify the approval. The event deduplicates by approval ID.
   */
  async request(input: ApprovalRequestInput): Promise<ApprovalRecord> {
    if (input.requestedFor === null && input.approverRole === null) {
      throw new Error("approval requires requestedFor or approverRole");
    }
    const { record, toSeq } = await this.requestIn(input);
    if (toSeq !== null) await this.eventLog.notify(record.conversationId, toSeq);
    return record;
  }

  @Transactional()
  private async requestIn(
    input: ApprovalRequestInput,
  ): Promise<{ record: ApprovalRecord; toSeq: number | null }> {
    const hours = this.config.get().tools.approvalTimeoutHours;
    const t = this.db.db;
    // Lock the conversation row (the append's lock) before inserting the approval: the insert's
    // foreign key check takes FOR KEY SHARE on that row, and two requests that each held it and
    // then asked for the append's FOR UPDATE waited for each other (40P01)
    await t
      .selectFrom("conversations")
      .select("id")
      .where("id", "=", input.conversationId)
      .where("org_id", "=", input.orgId)
      .forUpdate()
      .execute();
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
      for (const r of superseded) this.hintApproval(toRecord(r));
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
        scopes: input.detail?.orgAskRevisions ? ["once"] : (input.scopes ?? null),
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
    this.hintApproval(rec);
    const written = await this.eventLog.appendIn(rec.conversationId, [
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

  /**
   * A secure input request (profiles govern every approval, R4): a pending approval of kind
   * `secure_input` asking `requestedFor` for the call's secret fields, expiring like a tool
   * approval, and its `approval_requested` (the display-only `secureInput`: the target and the
   * field paths), in one transaction. It carries no consent: scopes `["once"]`, and Submit is a
   * decision `approve` with the values, Cancel a `deny`. The raw call input is stored for binding
   * only and shown nowhere. Idempotent per (run, call, attempt); an attempt already held by
   * another kind is refused.
   */
  async requestSecureInput(input: SecureInputRequestInput): Promise<ApprovalRecord> {
    const n = input.personFields.length;
    if (n === 0 || n > SECURE_INPUT_MAX_FIELDS) {
      throw new Error(`a secure input asks for 1 to ${SECURE_INPUT_MAX_FIELDS} fields`);
    }
    if (input.requestedFor.length === 0) throw new Error("a secure input names its person");
    const { record, toSeq } = await this.requestSecureInputIn(input);
    if (toSeq !== null) await this.eventLog.notify(record.conversationId, toSeq);
    return record;
  }

  @Transactional()
  private async requestSecureInputIn(
    input: SecureInputRequestInput,
  ): Promise<{ record: ApprovalRecord; toSeq: number | null }> {
    const hours = this.config.get().tools.approvalTimeoutHours;
    const t = this.db.db;
    // the conversation row first (the append's lock), as `requestIn`
    await t
      .selectFrom("conversations")
      .select("id")
      .where("id", "=", input.conversationId)
      .where("org_id", "=", input.orgId)
      .forUpdate()
      .execute();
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
    this.hintApproval(rec);
    const written = await this.eventLog.appendIn(rec.conversationId, [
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

  /**
   * A network ask (network ask-to-allow spec §6.2): a pending approval of kind `network` for the
   * device owner, expiring like a tool approval (`tools.approvalTimeoutHours`), and its
   * `approval_requested` (the call's tool key, the display-only `network.hosts`), in one transaction.
   * It takes the attempt after the call's other approvals (P-D4: the command ran, so no tool
   * approval of the call follows it). One per call: a second request returns the first.
   */
  async requestNetwork(input: NetworkAskInput): Promise<ApprovalRecord> {
    const hosts = networkAskHosts(input.detail);
    if (hosts.length === 0 || hosts.length > NETWORK_ASK_MAX_HOSTS) {
      throw new Error(`a network ask lists 1 to ${NETWORK_ASK_MAX_HOSTS} hosts`);
    }
    if (hosts.some((h) => h.length === 0 || h.length > NETWORK_HOST_MAX_CHARS)) {
      throw new Error("a network ask's host is 1 to 255 characters");
    }
    if (input.toolKey.length === 0) throw new Error("a network ask names its call's tool key");
    // A Browser scope can follow its run. Other services share one long-lived process.
    const browser = input.detail.kind === "service" && input.detail.class === "private";
    if (
      browser &&
      (input.detail.kind !== "service" ||
        input.detail.service !== "browser" ||
        hosts.length !== 1 ||
        !exactBrowserHost(hosts[0]))
    )
      throw staleDecision();
    if (input.detail.kind === "service" && !browser && input.scopes.some((k) => k !== "always")) {
      throw new Error('a device service\'s network ask offers only "always"');
    }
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
    const { record, toSeq } = await this.requestNetworkIn(input);
    if (toSeq !== null) {
      if (record.status === "approved") await this.announceDecided(record, toSeq);
      else await this.eventLog.notify(record.conversationId, toSeq);
    }
    return record;
  }

  /**
   * A loopback port ask (browser loopback port grants): a pending approval of kind `network` for
   * the device owner, offering only `session`, expiring like a tool approval, and its
   * `approval_requested` (the call's tool key, the display-only `loopback`: service, port and
   * whether it is a database port; no `network` field), in one transaction. One per call: a
   * second request returns the first (whatever its kind).
   */
  async requestLoopback(input: LoopbackAskInput): Promise<ApprovalRecord> {
    const d = input.detail;
    if (d.kind !== "loopback") throw new Error("a loopback port ask has a loopback detail");
    if (!(Number.isInteger(d.port) && d.port >= 1 && d.port <= 65535))
      throw new Error("a loopback port ask names a port from 1 to 65535");
    if (input.toolKey.length === 0)
      throw new Error("a loopback port ask names its call's tool key");
    if (!(Number.isInteger(d.attempt) && d.attempt >= 1))
      throw new Error("a loopback port ask names the attempt that asked");
    const { record, toSeq } = await this.requestNetworkIn({ ...input, scopes: ["session"] });
    if (toSeq !== null) await this.eventLog.notify(record.conversationId, toSeq);
    return record;
  }

  @Transactional()
  async requestSiteAccess(
    input: SiteAskInput,
    recordReview: () => Promise<void>,
  ): Promise<ApprovalRecord> {
    await recordReview();
    const { record, toSeq } = await this.requestNetworkIn(input);
    if (toSeq !== null) queueAfterCommit(() => this.eventLog.notify(record.conversationId, toSeq));
    return record;
  }

  @Transactional()
  private async requestNetworkIn(
    input: NetworkAskInput | SiteAskInput | (LoopbackAskInput & { scopes: ["session"] }),
  ): Promise<{ record: ApprovalRecord; toSeq: number | null }> {
    const hours = this.config.get().tools.approvalTimeoutHours;
    const t = this.db.db;
    // Authority precedes the conversation row (as `requestIn`): it also serializes two asks of one call
    await t
      .selectFrom("conversations")
      .select("id")
      .where("id", "=", input.conversationId)
      .where("org_id", "=", input.orgId)
      .forUpdate()
      .execute();
    // only the device's owner is ever asked: never another account the caller names
    const owner = await this.deviceOwnerOf(input.orgId, input.detail.deviceId);
    if (owner === null || owner !== input.requestedFor) {
      throw new Error(
        `a network ask is for the owner of a live device of the org (device ${input.detail.deviceId})`,
      );
    }
    const existing = await this.networkForCall(input.runId, input.callId);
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
      (!(await this.devices.supportsOwnerOperation(input.orgId, detail.deviceId, "privateHosts")) ||
        networkAskHosts(detail).length !== 1)
    )
      throw staleDecision();
    const evidence = privateAsk
      ? {
          privateAuthorityRevision: await this.privateAuthorityRevision(detail.deviceId),
          ...(await this.ownerEvidence(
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
        detail: JSON.stringify({ ...detail, ...evidence }),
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
    this.hintApproval(rec);
    const written = await this.eventLog.appendIn(rec.conversationId, [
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
          ...(input.detail.kind === "loopback"
            ? {
                loopback: {
                  service: input.detail.service,
                  port: input.detail.port,
                  database: input.detail.database,
                },
              }
            : input.detail.kind === "site"
              ? {
                  site: {
                    service: input.detail.service,
                    action: input.detail.action,
                    origin: input.detail.origin,
                  },
                }
              : {
                  network: {
                    hosts: networkAskHosts(input.detail),
                    ...(input.detail.class === "private" && { class: "private" as const }),
                  },
                }),
          requestedFor: rec.requestedFor,
          approverRole: null,
        },
      },
    ]);
    // Check persisted lineage and live coverage while issuing the grant. A fail-mode
    // task must never commit a pending request, even if its delegation just expired.
    if (privateAsk && detail.kind !== "service" && (await unattendedTaskRunOf(t, input.runId))) {
      const decided = await this.decidePrivateAskIn(input.orgId, approvalId, {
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

  /**
   * A git push ask (sandbox git credentials spec §7): a pending approval of kind `git` for the
   * actor whose credential the push used, expiring like a tool approval, and its
   * `approval_requested` (tool key `Bash`, the display-only `git` field), in one transaction. The
   * scopes are `once` (a run grant) and, for a personal connector (the push used the actor's own
   * connection), `always` (the actor's standing allow for the repository); an org connector's push
   * acts as the org, so no member allow applies to it. Takes the attempt after the call's other
   * approvals; one per call: a second request returns the first.
   */
  async requestGit(input: GitAskInput): Promise<ApprovalRecord> {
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
    const { record, toSeq } = await this.requestGitIn(input);
    if (toSeq !== null) await this.eventLog.notify(record.conversationId, toSeq);
    return record;
  }

  @Transactional()
  private async requestGitIn(
    input: GitAskInput,
  ): Promise<{ record: ApprovalRecord; toSeq: number | null }> {
    const hours = this.config.get().tools.approvalTimeoutHours;
    const t = this.db.db;
    // Authority precedes the conversation row (as `requestIn`): it also serializes two asks of one call
    await t
      .selectFrom("conversations")
      .select("id")
      .where("id", "=", input.conversationId)
      .where("org_id", "=", input.orgId)
      .forUpdate()
      .execute();
    // only a member of the org is asked, and only about a live connector of the org
    const member = await this.roleOf(input.orgId, input.requestedFor);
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
    const existing = await this.gitForCall(input.runId, input.callId);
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
    this.hintApproval(rec);
    const written = await this.eventLog.appendIn(rec.conversationId, [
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

  /**
   * A command review ask (auto mode spec §5.4): a pending approval of kind `command` for the
   * device's owner, expiring like a tool approval, and its `approval_requested` (the display-only
   * `command` field), in one transaction. The scopes are `once` always and `session` only for a
   * rule ask (P-D2: `本会话允许同类` remembers the rule, and a classifier ask has none). It takes
   * the attempt after the call's other approvals; one per call: a second request returns the first.
   */
  async requestCommand(input: CommandAskInput): Promise<ApprovalRecord> {
    const d = input.detail;
    if (input.scopes.length === 0 || !input.scopes.includes("once")) {
      throw new Error('a command ask offers at least "once"');
    }
    if (input.scopes.includes("session") && !isSessionGrantableRule(d.rule)) {
      throw new Error(
        'a command ask offers "session" only for a concrete rule, never a catch-all or a classifier ask',
      );
    }
    if (d.command.length === 0 || d.reason.length === 0) {
      throw new Error("a command ask names the command and the review's reason");
    }
    const subject = await this.commandSubject(
      input.orgId,
      input.conversationId,
      input.detail.deviceId,
    );
    const permissionLocks = this.permissionLocks;
    const { record, toSeq } = permissionLocks
      ? await withTransactionFencePrelude(
          () => permissionLocks.acquire(subject, { kind: "admit" }),
          () => this.requestCommandIn(input),
        )
      : await this.requestCommandIn(input);
    if (toSeq !== null) await this.eventLog.notify(record.conversationId, toSeq);
    return record;
  }

  @Transactional()
  private async requestCommandIn(
    input: CommandAskInput,
  ): Promise<{ record: ApprovalRecord; toSeq: number | null }> {
    if (input.detail.permissionCandidate) {
      const b = input.detail.permissionCandidate.binding;
      if (
        b.orgId !== input.orgId ||
        b.conversationId !== input.conversationId ||
        b.runId !== input.runId ||
        b.callId !== input.callId ||
        b.accountId !== input.requestedFor ||
        b.deviceId !== input.detail.deviceId
      )
        throw new ApiError(
          "forbidden",
          "The approval does not match its exact permission candidate",
        );
      if (!this.permissionGrants) throw new Error("Permission grants are unavailable");
      await this.permissionGrants.assertCurrent(b);
    }
    const hours = this.config.get().tools.approvalTimeoutHours;
    const t = this.db.db;
    // Authority precedes the conversation row (as `requestIn`): it also serializes two asks of one call
    await t
      .selectFrom("conversations")
      .select("id")
      .where("id", "=", input.conversationId)
      .where("org_id", "=", input.orgId)
      .forUpdate()
      .execute();
    // only the device's owner is ever asked: never another account the caller names
    const owner = await this.deviceOwnerOf(input.orgId, input.detail.deviceId);
    if (owner === null || owner !== input.requestedFor) {
      throw new Error(
        `a command ask is for the owner of a live device of the org (device ${input.detail.deviceId})`,
      );
    }
    const existing = await this.commandForCall(input.runId, input.callId);
    if (
      existing !== null &&
      existing.status !== "superseded" &&
      (!input.detail.permissionCandidate ||
        existing.command?.permissionCandidate?.candidateHash ===
          input.detail.permissionCandidate.candidateHash)
    )
      return { record: existing, toSeq: null };
    const shorterTimeout =
      existing?.command?.outsideExec &&
      input.detail.outsideExec &&
      input.detail.outsideExec.timeoutMs < existing.command.outsideExec.timeoutMs;
    if (existing?.status === "pending" && shorterTimeout) {
      const reason = "The command needs a shorter timeout to fit the run's deadline.";
      const revision = input.detail.permissionCandidate?.binding.profileRevision ?? 0;
      await t
        .updateTable("approvals")
        .set({
          status: "superseded",
          superseded_reason: reason,
          superseded_revision: revision,
        })
        .where("org_id", "=", input.orgId)
        .where("id", "=", existing.id)
        .where("status", "=", "pending")
        .execute();
      await this.eventLog.appendIn(existing.conversationId, [
        {
          type: "approval_decided",
          runId: existing.runId,
          idemKey: `approval_decided:${existing.id}`,
          payload: {
            approvalId: existing.id,
            callId: existing.callId,
            decision: "superseded",
            byAccountId: null,
            reason,
            revision,
          },
        },
      ]);
      this.hintApproval(existing);
    }
    const last = await t
      .selectFrom("approvals")
      .select(sql<number | null>`max(attempt)`.as("attempt"))
      .where("org_id", "=", input.orgId)
      .where("run_id", "=", input.runId)
      .where("call_id", "=", input.callId)
      .executeTakeFirst();
    const approvalId = randomUUID();
    const candidate = input.detail.permissionCandidate;
    const evidence = (await this.devices.needsOwnerDecision(input.orgId, input.detail.deviceId))
      ? await this.ownerEvidence(
          input.orgId,
          input.detail.deviceId,
          input.requestedFor,
          input.runId,
          candidate?.scopeKind === "sandbox-escalation",
        )
      : undefined;
    const {
      sessionConfirmed: _confirmed,
      machineId: _machine,
      epoch: _epoch,
      ceilingRevision: _revision,
      ...askDetail
    } = input.detail;
    const detail: CommandAskDetail = {
      ...askDetail,
      ...evidence,
      ...(candidate
        ? {
            permissionScope: candidate.permissionScope,
            candidateHash: candidate.candidateHash,
            ...(candidate.targetPath
              ? { targetPath: candidate.targetPath, path: candidate.targetPath }
              : {}),
            ...(candidate.escalation ? { escalation: candidate.escalation } : {}),
          }
        : {}),
    };
    const row = await t
      .insertInto("approvals")
      .values({
        id: approvalId,
        org_id: input.orgId,
        conversation_id: input.conversationId,
        run_id: input.runId,
        call_id: input.callId,
        attempt: input.attempt ?? Number(last?.attempt ?? 0) + 1,
        kind: "command",
        detail: JSON.stringify(detail),
        tool_key: commandAskToolKey(detail.kind),
        spec_hash: COMMAND_ASK_SPEC_HASH,
        connector_id: null,
        input: JSON.stringify({}),
        requested_for: input.requestedFor,
        approver_role: null,
        scopes: evidence ? ["once"] : [...new Set(input.scopes)],
        scope: null,
        decided_by: null,
        expires_at: evidence
          ? sql<Date>`now()+interval '10 minutes'`
          : sql<Date>`now()+${hours}::integer*interval '1 hour'`,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const rec = toRecord(row);
    this.hintApproval(rec);
    const written = await this.eventLog.appendIn(rec.conversationId, [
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
          command: {
            ...(detail.permissionCandidate
              ? {
                  permissionScope: detail.permissionCandidate.permissionScope,
                  candidateHash: detail.permissionCandidate.candidateHash,
                  ...(detail.permissionCandidate.targetPath
                    ? { targetPath: detail.permissionCandidate.targetPath }
                    : {}),
                  // an escalation shows its justification and the directory the command runs in
                  ...(detail.permissionCandidate.escalation
                    ? {
                        escalation: detail.permissionCandidate.escalation,
                        ...(detail.workingRoot !== undefined && {
                          workingRoot: detail.workingRoot,
                        }),
                      }
                    : {}),
                }
              : {}),
            ...(detail.directoryScope !== undefined && { directoryScope: detail.directoryScope }),
            kind: detail.kind,
            // the profile the call was reviewed under: the card words the ask from it, never from
            // the kernel's English reason
            ...(detail.permissionCandidate && {
              profile: detail.permissionCandidate.binding.profile,
            }),
            // the approval's detail holds the whole command; the event is display only and clamped
            command: clipText(detail.command, COMMAND_ASK_TEXT_MAX_CHARS),
            ...(detail.path !== undefined && { path: detail.path }),
            rule: detail.rule,
            reason: clipText(detail.reason, COMMAND_ASK_TEXT_MAX_CHARS),
            mode: detail.mode,
          },
          requestedFor: rec.requestedFor,
          approverRole: null,
        },
      },
    ]);
    return { record: rec, toSeq: Math.max(...written.map((e) => e.seq)) };
  }

  /** 当前用户能处理的审批（新的在前，最多 {@link APPROVALS_LIST_MAX} 条）；`status` 缺省为全部。 */ async list(
    orgId: string,
    accountId: string,
    status?: ApprovalStatus,
  ): Promise<ApprovalView[]> {
    const role = await this.roleOf(orgId, accountId);
    const roles = role === null ? [] : ORG_ROLES.filter((r) => roleAtLeast(role, r));
    let q = this.db
      .selectFrom("approvals")
      .innerJoin("runs", "runs.id", "approvals.run_id")
      .selectAll("approvals")
      .where("approvals.org_id", "=", orgId)
      .where((eb) =>
        eb.or([
          eb("approvals.requested_for", "=", accountId),
          eb.and([
            eb("approvals.requested_for", "is", null),
            roles.length === 0 ? eb.lit(false) : eb("approvals.approver_role", "in", [...roles]),
            eb("runs.trigger_account_id", "!=", accountId),
          ]),
        ]),
      );
    if (status !== undefined) q = q.where("approvals.status", "=", status);
    // 已到期、超时任务尚未处理的审批不再列为待处理（处理它会得到 approval.already_decided）
    if (status === "pending") q = q.where("approvals.expires_at", ">", sql<Date>`now()`);
    const rows = await q
      .orderBy("approvals.created_at", "desc")
      .limit(APPROVALS_LIST_MAX)
      .execute();
    return this.views(rows.map(toRecord));
  }

  /** 详情；当前用户不能处理的一律 `approval.not_found`（不泄露存在）。 */
  async get(orgId: string, id: string, accountId: string): Promise<ApprovalView> {
    const row = await this.db
      .selectFrom("approvals")
      .innerJoin("runs", "runs.id", "approvals.run_id")
      .selectAll("approvals")
      .select("runs.trigger_account_id")
      .where("approvals.id", "=", id)
      .where("approvals.org_id", "=", orgId)
      .executeTakeFirst();
    if (!row) throw notFound();
    const role = await this.roleOf(orgId, accountId);
    const rec = toRecord(row);
    if (!canHandle(rec, row.trigger_account_id, accountId, role)) throw notFound();
    const [view] = await this.views([rec]);
    if (!view) throw notFound();
    return view;
  }

  /** Human decisions only. Panel grant settlement and automated review have separate entry points
   * and cannot produce session evidence. Recheck the decider's authority under the approval lock. */
  async decide(
    orgId: string,
    id: string,
    principal: Principal,
    body: DecisionInput,
  ): Promise<ApprovalRecord> {
    const accountId = decisionSessionAccountId(principal);
    const kind = await this.db
      .selectFrom("approvals")
      .select("kind")
      .where("id", "=", id)
      .where("org_id", "=", orgId)
      .executeTakeFirst();
    if (!kind) throw notFound();
    if (kind.kind === "network") {
      return this.decideNetwork(orgId, id, accountId, body, undefined, "web", {}, accountId);
    }
    if (body.hosts !== undefined) {
      throw new ApiError("validation_failed", "hosts are only for network asks", [
        { path: "hosts", message: "Only a network ask takes hosts" },
      ]);
    }
    if (kind.kind === "git") {
      return this.decideGit(orgId, id, accountId, body, undefined, "web");
    }
    if (kind.kind === "command") {
      return this.decideCommand(orgId, id, accountId, body, undefined, "web", accountId);
    }
    const outcome = await this.decideToolIn(orgId, id, accountId, body);
    // a leak refusal committed only the leaked paths (the approval stays pending), then refuses
    if ("leaked" in outcome) {
      throw new ApiError(
        "approval.input_leaked",
        "This value appeared in the conversation, so it counts as leaked. Create a new one at the provider and enter that.",
        [{ fields: outcome.leaked }],
      );
    }
    await this.announceDecided(outcome.record, outcome.toSeq);
    return outcome.record;
  }

  /**
   * A network ask's decision (network ask-to-allow spec §5.2), one at a time per ask across
   * replicas: only the device owner (`requested_for`) decides, in a signed-in session (a personal
   * access token is refused; the route already refuses service and embed tokens); the allowed
   * hosts are a subset of those asked, and the scope one the ask offers (device-provider spec
   * §6.3). `once` is a run grant (the row itself); `always` adds the hosts to the device's own
   * network list in the decision's transaction (`DevicesService.addNetworkHostsIn`, no run grant;
   * the command that asked is not run again and the hosts apply at the ask's `appliesAt`). For
   * `always` the transaction opens with the device's ordered prelude (`lockNetworkAddSubject`: the
   * owner's membership, the device row, its permission write lock) before the conversation,
   * approval and run rows; this method's distributed lock stays outside it. Every decision
   * resumes the run in its transaction and is announced after the commit.
   */
  @WithLock({ key: "network-ask-#{1}", ttl: 60_000, waitTimeout: 45_000 })
  private async decideNetwork(
    orgId: string,
    id: string,
    accountId: string,
    body: DecisionInput,
    actorTokenId: string | undefined,
    via: DecisionVia,
    /** A panel grant settling the ask: approve only while that grant is still live. */
    opts: { panelGrantOnly?: boolean } = {},
    sessionAccountId?: string,
  ): Promise<ApprovalRecord> {
    const row = await this.db
      .selectFrom("approvals")
      .selectAll()
      .select(sql<boolean>`expires_at <= now()`.as("expired"))
      .where("id", "=", id)
      .where("org_id", "=", orgId)
      .executeTakeFirst();
    if (!row) throw notFound();
    const ask = toRecord(row);
    const detail = ask.detail;
    if (detail === null) throw new Error(`network ask ${id} has no detail`);
    // the device's owner now (an ownership change since the ask is honored), never anyone else
    const owner = await this.deviceOwnerOf(orgId, detail.deviceId);
    if (ask.requestedFor !== accountId || owner !== accountId) {
      // named only to the people the ask is shown to (the run's starter, the asked owner); any
      // other member learns nothing about it, as `get` (approval.not_found)
      const trigger = await this.db
        .selectFrom("runs")
        .select("trigger_account_id")
        .where("id", "=", ask.runId)
        .executeTakeFirst();
      if (accountId !== ask.requestedFor && accountId !== trigger?.trigger_account_id) {
        throw notFound();
      }
      const name = owner === null ? null : await this.displayNameOf(owner);
      throw new ApiError(
        "approval.not_yours",
        `Only ${name ?? "the device's owner"} can allow network access on this device.`,
      );
    }
    if (actorTokenId !== undefined) {
      throw new ApiError(
        "auth.session_required",
        "Network access is decided in a signed-in session, not with a personal access token.",
      );
    }
    if (ask.status !== "pending") {
      throw new ApiError("approval.already_decided", "Approval has already been decided");
    }
    if (row.expired) throw new ApiError("approval.already_decided", "Approval has expired");
    if (detail.kind === "loopback")
      return this.decideLoopback(orgId, ask, detail, accountId, body, via, opts.panelGrantOnly);
    if (detail.kind === "site") {
      if (via !== "web") {
        throw new ApiError(
          "auth.session_required",
          "Review this site action in the signed-in web app.",
        );
      }
      const decided = await withOrderedLocks(
        async () => {
          if (body.decision === "approve") {
            if (!this.orgLock) throw new ApiError("conflict", "Site approval is unavailable");
            await this.orgLock.lock(orgId);
            await this.devices.lockNetworkAddSubject(orgId, accountId, detail.deviceId);
          }
        },
        () => this.decideSiteIn(orgId, ask, detail, accountId, body, via),
      );
      await this.announceDecided(decided.record, decided.toSeq);
      return decided.record;
    }
    const asked = [...new Set(networkAskHosts(detail))];
    let network: NetworkDecision;
    if (body.decision === "approve") {
      const scope = body.scope ?? "once";
      // only what the ask offers: what the device's provider enforces (device-provider spec §6.3)
      if ((scope !== "once" && scope !== "always") || !ask.scopes.includes(scope)) {
        throw new ApiError(
          "approval.scope_not_allowed",
          `Scope "${scope}" is not allowed for this approval; allowed: ${ask.scopes.join(", ")}`,
        );
      }
      const unknown = (body.hosts ?? []).filter((h) => !asked.includes(h));
      if (unknown.length > 0) {
        throw new ApiError("validation_failed", "hosts must be among the hosts asked about", [
          { path: "hosts", message: `Not asked about: ${unknown.join(", ")}` },
        ]);
      }
      // exact hosts only: the device and the run grants never take anything else (a private
      // address: exactly the private host as asked)
      const priv = detail.class === "private";
      if (
        priv &&
        detail.kind === "service" &&
        (detail.service !== "browser" || asked.length !== 1 || !exactBrowserHost(asked[0]))
      )
        throw staleDecision();
      const granted = [...new Set(body.hosts ?? asked)].filter((h) =>
        priv
          ? validatePrivateHost(h).length === 0
          : !h.startsWith("*.") && validateAllowHost(h).length === 0,
      );
      if (granted.length === 0) {
        throw new ApiError("validation_failed", "No host to allow", [
          { path: "hosts", message: "Choose at least one host" },
        ]);
      }
      network = { wanted: granted, granted, outcome: scope, via };
    } else {
      if (body.hosts !== undefined) {
        throw new ApiError("validation_failed", "hosts are only given when allowing", [
          { path: "hosts", message: "Only an approval takes hosts" },
        ]);
      }
      network = { wanted: [], granted: [], outcome: null, via };
    }
    const decide = () =>
      this.decideIn(
        orgId,
        id,
        accountId,
        body,
        actorTokenId,
        network,
        undefined,
        undefined,
        sessionAccountId,
      );
    let decided: Awaited<ReturnType<typeof decide>>;
    if (network.outcome !== null && detail.class === "private") {
      // the person's "Allow on this device" of a private address (device model simplification
      // design §5.3): remembered on the device, under its write lock taken before any
      // conversation row; a refusal of the decision below rolls the remembered hosts back
      const granted = network.granted;
      const privateHosts = this.privateHosts;
      const locks = this.permissionLocks;
      if (!privateHosts || !locks) throw new ApiError("conflict", "Private hosts are unavailable");
      decided = await withOrderedLocks(async () => {
        if (!this.orgLock) throw staleDecision();
        await this.orgLock.lockAndAuthorize(orgId, accountId, "approvals.decide");
        await this.db
          .selectFrom("devices")
          .select("id")
          .where("org_id", "=", orgId)
          .where("id", "=", detail.deviceId)
          .forUpdate()
          .executeTakeFirst();
        await locks.acquire(
          { orgId, deviceId: detail.deviceId },
          { kind: "write", level: "device" },
        );
        const [host] = granted;
        if (
          !host ||
          granted.length !== 1 ||
          !detail.machineId ||
          !detail.epoch ||
          !detail.ceilingRevision ||
          detail.privateAuthorityRevision === undefined
        )
          throw staleDecision();
        await requireEnrollment(
          this.db.db,
          { orgId, deviceId: detail.deviceId, accountId },
          {
            machineId: detail.machineId,
            epoch: detail.epoch,
            ceilingRevision: detail.ceilingRevision,
          },
        );
        await this.assertPrivateDestinationCurrent(
          orgId,
          detail.deviceId,
          accountId,
          host,
          detail.privateAuthorityRevision,
        );
        if (network.outcome === "always") {
          const live = await privateHosts.rememberLocked({
            orgId,
            deviceId: detail.deviceId,
            host,
            approvalId: id,
            grantedBy: accountId,
          });
          network.rememberedHostId = live.id;
        }
      }, decide);
    } else if (network.outcome === "always") {
      const granted = network.granted;
      // the decider is the device's owner (checked above; the prelude checks it again under the
      // device row's lock). The device write is the prelude's, before any conversation row: a
      // widening locks the device's Full access root conversations (global order device →
      // authority → root conversation → conversation), so it must precede the asking
      // conversation's row. A refusal of the decision below rolls the addition back with it.
      decided = await withOrderedLocks(async () => {
        await this.devices.lockNetworkAddSubject(orgId, accountId, detail.deviceId);
        await this.devices.addNetworkHostsIn(orgId, accountId, detail.deviceId, granted, via);
      }, decide);
    } else decided = await decide();
    await this.announceDecided(decided.record, decided.toSeq);
    return decided.record;
  }

  /**
   * The automatic decision of a private address ask (device model simplification design §5.3):
   * the review model, Full access or a task delegation decided it. An approval is a run
   * grant only (`once`, the row itself, `detail.decisionSource`), never remembered on the device;
   * a denial refuses the hosts for the run tree. Audited, the run resumed in the same
   * transaction, announced after the commit. A decided or expired ask is left as it is.
   */
  async decidePrivateAskAutomatically(
    orgId: string,
    id: string,
    decision: { approve: boolean; source: "review-model" | "full-access"; reason: string },
  ): Promise<void> {
    const decided = await this.decidePrivateAskIn(orgId, id, decision);
    if (decided !== null) await this.announceDecided(decided.record, decided.toSeq);
  }

  @Transactional()
  private async decidePrivateAskIn(
    orgId: string,
    id: string,
    decision: {
      approve: boolean;
      source: "review-model" | "full-access" | "task-grant";
      reason: string;
    },
  ): Promise<{ record: ApprovalRecord; toSeq: number } | null> {
    const t = this.db.db;
    if (!(await this.lockConversationOf(id, orgId))) throw notFound();
    const locked = await t
      .selectFrom("approvals")
      .selectAll()
      .select(sql<boolean>`expires_at <= now()`.as("expired"))
      .where("id", "=", id)
      .where("org_id", "=", orgId)
      .forUpdate()
      .executeTakeFirst();
    if (!locked) throw notFound();
    const before = toRecord(locked);
    const detail = before.detail;
    if (
      before.kind !== "network" ||
      detail === null ||
      detail.kind === "service" ||
      detail.kind === "loopback" ||
      detail.kind === "site" ||
      detail.class !== "private"
    )
      throw new Error(`approval ${id} is no private address ask`);
    if (before.status !== "pending" || locked.expired) return null;
    const asked = [...new Set(networkAskHosts(detail))];
    if (
      decision.approve &&
      (decision.source === "task-grant" ||
        (await this.devices.needsOwnerDecision(orgId, detail.deviceId)))
    ) {
      if (!before.requestedFor) return null;
      const subject = await this.commandSubject(orgId, before.conversationId, detail.deviceId);
      const scheduled = await unattendedTaskRunOf(t, before.runId);
      if (scheduled) {
        if (decision.source !== "task-grant") return null;
      } else {
        if (decision.source === "task-grant") return null;
        const profile = (
          await this.profiles?.resolve({
            orgId,
            rootConversationId: subject.rootConversationId,
            requestedFor: before.requestedFor,
          })
        )?.profile;
        if (profile !== (decision.source === "full-access" ? "full-access" : "approve-for-me"))
          return null;
      }
      const delegation = await liveDelegation(t, {
        ...subject,
        accountId: before.requestedFor,
        runId: before.runId,
      });
      if (!coversExpansion(delegation, false, { writeDirectories: [], hosts: asked })) return null;
    }
    const reason = decision.approve
      ? null
      : clipText(decision.reason, APPROVAL_DENY_REASON_MAX_CHARS);
    const updated = await t
      .updateTable("approvals")
      .set({
        status: decision.approve ? "approved" : "denied",
        scope: decision.approve ? "once" : null,
        decided_by: null,
        decided_at: sql<Date>`now()`,
        deny_reason: reason,
        detail: JSON.stringify({
          ...detail,
          decisionSource: decision.source,
          ...(decision.approve && { grantedHosts: asked, outcome: "once" as const }),
        } satisfies NetworkAskDetail),
      })
      .where("id", "=", id)
      .where("org_id", "=", orgId)
      .returningAll()
      .executeTakeFirstOrThrow();
    this.hintApproval(before);
    const written = await this.eventLog.appendIn(before.conversationId, [
      {
        type: "approval_decided",
        runId: before.runId,
        idemKey: `approval_decided:${id}`,
        payload: {
          approvalId: id,
          callId: before.callId,
          decision: decision.approve ? "approved" : "denied",
          ...(decision.approve && { scope: "once" as const }),
          byAccountId: null,
          decisionSource: decision.source,
          ...(reason !== null && { reason }),
        },
      },
    ]);
    await audit(t, {
      actorAccountId: null,
      orgId,
      action: decision.approve ? "device.network_allowed" : "device.network_denied",
      target: detail.deviceId,
      detail: {
        approvalId: id,
        deviceId: detail.deviceId,
        hosts: asked,
        class: "private",
        outcome: decision.approve ? "once" : "denied",
        source: decision.source,
        conversationId: before.conversationId,
        runId: before.runId,
        ...(reason !== null && { reason }),
      },
    });
    await this.resumes.resumeIn(before.runId, id);
    return { record: toRecord(updated), toSeq: Math.max(...written.map((e) => e.seq)) };
  }

  @Transactional({ propagation: "requires_new" })
  private async decideSiteIn(
    orgId: string,
    ask: ApprovalRecord,
    detail: SiteAskDetail,
    accountId: string,
    body: DecisionInput,
    via: DecisionVia,
  ): Promise<{ record: ApprovalRecord; toSeq: number }> {
    if (body.hosts !== undefined) {
      throw new ApiError("validation_failed", "A site action takes no hosts");
    }
    const approved = body.decision === "approve";
    let scope = approved ? (body.scope ?? "once") : null;
    if (
      scope !== null &&
      ((scope !== "once" && scope !== "session") || !ask.scopes.includes(scope))
    ) {
      throw new ApiError(
        "approval.scope_not_allowed",
        "This site action does not offer that scope",
      );
    }
    if (approved) {
      if (!this.site || !this.orgLock || !this.extensions) {
        throw new ApiError("conflict", "Site approval is unavailable");
      }
      const instance = this.extensions.current(detail.extension);
      const permissions = instance?.manifest.permissions?.deviceAccess;
      const active =
        instance !== undefined &&
        (await siteAccessInstallActive(this.db.db, detail.extension, instance.sha256, true));
      const root = await this.db
        .selectFrom("conversations")
        .select(["device_id", "account_id", "automation_id"])
        .where("org_id", "=", orgId)
        .where("id", "=", detail.rootConversationId)
        .where("deleted_at", "is", null)
        .forNoKeyUpdate()
        .executeTakeFirst();
      const unattended = await unattendedRunOf(this.db.db, this.config, orgId, ask.runId);
      if (
        root?.device_id !== detail.deviceId ||
        root.account_id !== accountId ||
        root.automation_id !== null ||
        (unattended !== null && !unattended.trial) ||
        !active ||
        permissions?.siteAccess !== true ||
        !permissions.services.some((name) => `${detail.extension}.${name}` === detail.service) ||
        !(await isExtensionEnabled(this.db.db, orgId, detail.extension))
      ) {
        throw new ApiError("conflict", "This site action is no longer available");
      }
      if (scope === "session") {
        const granted = await this.site.grantIn(
          {
            orgId,
            deviceId: detail.deviceId,
            serviceId: detail.service,
            rootConversationId: detail.rootConversationId,
            origin: detail.origin,
            action: detail.action,
          },
          { approvalId: ask.id, actorAccountId: accountId },
        );
        if (granted === null) scope = "once";
      }
    }
    const decision = await this.decideTx(
      orgId,
      ask.id,
      accountId,
      scope === null ? body : { ...body, scope },
      undefined,
      { wanted: [], granted: [], outcome: scope, via },
    );
    if ("leaked" in decision) throw new Error("Unexpected site approval leak outcome");
    return decision;
  }

  /**
   * A loopback port ask's decision (browser loopback port grants), under {@link decideNetwork}'s
   * lock and checks (the device owner, a signed-in session, still pending): an approval takes
   * scope `session` and no hosts. The device's ceilings are read again first; refused, the ask
   * stays pending (`approval.loopback_unavailable`). The grant
   * (`LoopbackGrants.grantIn`, source `human`, the call and the attempt that asked) is written in
   * the decision's transaction before its conversation, approval and run rows: the grant reads the
   * root conversation `FOR SHARE` and a conversation's deletion locks its runs after its own row.
   */
  private async decideLoopback(
    orgId: string,
    ask: ApprovalRecord,
    detail: LoopbackAskDetail,
    accountId: string,
    body: DecisionInput,
    via: DecisionVia,
    /**
     * Settled by the owner's panel grant: the grant is that live row (read `FOR SHARE` in the
     * decision's transaction), never a new one; a grant revoked meanwhile refuses the approval.
     */
    panelGrantOnly = false,
  ): Promise<ApprovalRecord> {
    if (body.hosts !== undefined) {
      throw new ApiError("validation_failed", "A loopback port ask takes no hosts", [
        { path: "hosts", message: "A loopback port ask takes no hosts" },
      ]);
    }
    const id = ask.id;
    if (body.decision !== "approve") {
      const network: NetworkDecision = { wanted: [], granted: [], outcome: null, via };
      const decided = await this.decideIn(orgId, id, accountId, body, undefined, network);
      await this.announceDecided(decided.record, decided.toSeq);
      return decided.record;
    }
    const scope = body.scope ?? "session";
    if (scope !== "session" || !ask.scopes.includes("session")) {
      throw new ApiError(
        "approval.scope_not_allowed",
        `Scope "${scope}" is not allowed for this approval; allowed: ${ask.scopes.join(", ")}`,
      );
    }
    const loopback = this.loopback;
    if (loopback === undefined) throw new Error("Loopback grants are unavailable");
    const why = await loopback.refusalNow(orgId, detail.deviceId);
    if (why !== null) {
      throw new ApiError(
        "approval.loopback_unavailable",
        `Port ${detail.port} on the device cannot be opened to the browser now: ${why}.`,
      );
    }
    const conv = await this.db
      .selectFrom("conversations")
      .select("parent_conversation_id")
      .where("id", "=", ask.conversationId)
      .where("org_id", "=", orgId)
      .executeTakeFirst();
    if (!conv) throw notFound();
    const rootConversationId =
      conv.parent_conversation_id === null
        ? ask.conversationId
        : await rootConversationOf(this.db.db, conv.parent_conversation_id);
    const network: NetworkDecision = { wanted: [], granted: [], outcome: "session", via };
    const decided = await this.decideLoopbackIn(
      orgId,
      id,
      accountId,
      body,
      network,
      detail.deviceId,
      rootConversationId,
      async () => {
        const key = {
          orgId,
          deviceId: detail.deviceId,
          serviceId: detail.service,
          rootConversationId,
          port: detail.port,
        };
        if (panelGrantOnly) {
          if ((await loopback.liveLockedIn(key)) === null)
            throw new ApiError(
              "approval.loopback_unavailable",
              `The grant of port ${detail.port} on the device ended before this approval was settled.`,
            );
          return;
        }
        await loopback.grantIn(key, {
          source: "human",
          actorAccountId: accountId,
          approvalId: id,
          call: { runId: ask.runId, callId: ask.callId, attempt: detail.attempt },
        });
      },
    );
    await this.announceDecided(decided.record, decided.toSeq);
    return decided.record;
  }

  /**
   * The owner granted a port from the browser panel (`ctx.deviceAccess.grantLoopbackPort`): the
   * pending loopback asks for that port of the same device service in the same conversation tree
   * are approved as the owner's decision (the grant they find is the panel's), so their calls run
   * again now instead of waiting for the approval timeout, and only while the panel's grant is
   * still live (a revoke in the meantime wins). An ask decided meanwhile, or one the owner may no
   * longer decide, is left as it is; any other failure leaves that ask pending and is returned (the
   * caller logs it), and the others are still settled.
   */
  async settleLoopbackAsks(
    orgId: string,
    accountId: string,
    key: { deviceId: string; serviceId: string; rootConversationId: string; port: number },
  ): Promise<{ approved: number; failed: { approvalId: string; err: unknown }[] }> {
    const rows = await this.db
      .selectFrom("approvals")
      .innerJoin("conversations", "conversations.id", "approvals.conversation_id")
      .select(["approvals.id", "approvals.conversation_id", "conversations.parent_conversation_id"])
      .where("approvals.org_id", "=", orgId)
      .where("approvals.kind", "=", "network")
      .where("approvals.status", "=", "pending")
      .where("approvals.requested_for", "=", accountId)
      .where(sql<string>`approvals.detail->>'kind'`, "=", "loopback")
      .where(sql<string>`approvals.detail->>'deviceId'`, "=", key.deviceId)
      .where(sql<string>`approvals.detail->>'service'`, "=", key.serviceId)
      .where(sql<string>`approvals.detail->>'port'`, "=", String(key.port))
      .execute();
    let approved = 0;
    const failed: { approvalId: string; err: unknown }[] = [];
    for (const r of rows) {
      try {
        const root =
          r.parent_conversation_id === null
            ? r.conversation_id
            : await rootConversationOf(this.db.db, r.parent_conversation_id);
        if (root !== key.rootConversationId) continue;
        await this.decideNetwork(
          orgId,
          r.id,
          accountId,
          { decision: "approve", scope: "session" },
          undefined,
          "web",
          { panelGrantOnly: true },
        );
        approved += 1;
      } catch (e) {
        if (
          e instanceof ApiError &&
          ["approval.already_decided", "approval.not_found", "approval.not_yours"].includes(e.code)
        )
          continue;
        failed.push({ approvalId: r.id, err: e });
      }
    }
    return { approved, failed };
  }

  /**
   * A loopback port ask's approval in one transaction: device authority, then the root row
   * (`FOR NO KEY UPDATE`, the order a run's fence takes it in), then the grant, then the decision.
   * Taking the root before the grant's `FOR SHARE` read and its (device, service) lock keeps one
   * lock order with a concurrent panel grant (root share, then that lock): without it the
   * decision held the root shared, the panel waited on the service lock, and the decision's
   * append then waited to update the root behind the panel's share (a deadlock).
   */
  @Transactional({ propagation: "requires_new" })
  private async decideLoopbackIn(
    orgId: string,
    id: string,
    accountId: string,
    body: DecisionInput,
    network: NetworkDecision,
    deviceId: string,
    rootConversationId: string,
    grant: () => Promise<unknown>,
  ): Promise<{ record: ApprovalRecord; toSeq: number }> {
    if (!this.permissionLocks) throw staleDecision();
    await this.permissionLocks.acquire({ orgId, deviceId, rootConversationId }, { kind: "admit" });
    await this.db.db
      .selectFrom("conversations")
      .select("id")
      .where("id", "=", rootConversationId)
      .where("org_id", "=", orgId)
      .forNoKeyUpdate()
      .execute();
    try {
      await grant();
    } catch (e) {
      // the conversation was deleted meanwhile
      if (e instanceof ApiError && e.code === "conversation.not_found") throw notFound();
      if (
        e instanceof LoopbackLimitError ||
        (e instanceof DeviceAccessError && e.code === "loopback_unavailable")
      )
        throw new ApiError("approval.loopback_unavailable", e.message);
      throw e;
    }
    const o = await this.decideTx(orgId, id, accountId, body, undefined, network);
    if ("leaked" in o) throw new Error(`approval ${id}: a leak outcome outside a secure input`);
    return o;
  }

  /**
   * A git push ask's decision (sandbox git credentials spec §7): only the asked actor
   * (`requested_for`) decides, in a signed-in session (a personal access token is refused, as for
   * network asks); `once` is a run grant (the row itself), `always` also writes the actor's
   * standing allow for the repository on that host (`connector_tool_account_policies`,
   * `git_push:<host>/<owner>/<repo>`) in the decision's transaction. The run resumes after the
   * commit.
   */
  private async decideGit(
    orgId: string,
    id: string,
    accountId: string,
    body: DecisionInput,
    actorTokenId: string | undefined,
    via: DecisionVia,
  ): Promise<ApprovalRecord> {
    const row = await this.db
      .selectFrom("approvals")
      .selectAll()
      .where("id", "=", id)
      .where("org_id", "=", orgId)
      .executeTakeFirst();
    if (!row) throw notFound();
    const ask = toRecord(row);
    if (ask.requestedFor !== accountId) {
      // named only to the people the ask is shown to (the run's starter); any other member
      // learns nothing about it, as `get` (approval.not_found)
      const trigger = await this.db
        .selectFrom("runs")
        .select("trigger_account_id")
        .where("id", "=", ask.runId)
        .executeTakeFirst();
      if (accountId !== trigger?.trigger_account_id) throw notFound();
      const name = ask.requestedFor === null ? null : await this.displayNameOf(ask.requestedFor);
      throw new ApiError(
        "approval.not_yours",
        `Only ${name ?? "the person whose connection the push used"} can allow this push.`,
      );
    }
    if (actorTokenId !== undefined) {
      throw new ApiError(
        "auth.session_required",
        "Git pushes are decided in a signed-in session, not with a personal access token.",
      );
    }
    let git: GitDecision = { outcome: null, via };
    if (body.decision === "approve") {
      const scope = body.scope ?? "once";
      if (scope === "session" || !ask.scopes.includes(scope)) {
        throw new ApiError(
          "approval.scope_not_allowed",
          `Scope "${scope}" is not allowed for this approval; allowed: ${ask.scopes.join(", ")}`,
        );
      }
      git = { outcome: scope, via };
    }
    const decided = await this.decideIn(orgId, id, accountId, body, actorTokenId, undefined, git);
    await this.announceDecided(decided.record, decided.toSeq);
    return decided.record;
  }

  /**
   * A command review ask's decision (auto mode spec §5.4): only the device's owner (`requested_for`)
   * decides, in a signed-in session (a personal access token is refused, as for network asks).
   * `once` lets this call run; `session` is offered only for a rule ask and also records the rule as
   * the conversation's grant (`command:<rule>`, P-D2: 本会话允许同类 remembers the rule, never a
   * deny). The decision is written in its transaction; the run resumes after the commit.
   */
  private async decideCommand(
    orgId: string,
    id: string,
    accountId: string,
    body: DecisionInput,
    actorTokenId: string | undefined,
    via: DecisionVia,
    sessionAccountId?: string,
  ): Promise<ApprovalRecord> {
    const row = await this.db
      .selectFrom("approvals")
      .selectAll()
      .where("id", "=", id)
      .where("org_id", "=", orgId)
      .executeTakeFirst();
    if (!row) throw notFound();
    const ask = toRecord(row);
    if (ask.command === null) throw new Error(`command ask ${id} has no detail`);
    if (ask.requestedFor !== accountId) {
      // named only to the people the ask is shown to (the run's starter); any other member
      // learns nothing about it, as `get` (approval.not_found)
      const trigger = await this.db
        .selectFrom("runs")
        .select("trigger_account_id")
        .where("id", "=", ask.runId)
        .executeTakeFirst();
      if (accountId !== trigger?.trigger_account_id) throw notFound();
      const name = ask.requestedFor === null ? null : await this.displayNameOf(ask.requestedFor);
      throw new ApiError(
        "approval.not_yours",
        `Only ${name ?? "the device's owner"} can allow this command on this device.`,
      );
    }
    if (actorTokenId !== undefined) {
      throw new ApiError(
        "auth.session_required",
        "Commands are decided in a signed-in session, not with a personal access token.",
      );
    }
    let command: CommandDecision = { scope: null, via };
    if (body.decision === "approve") {
      const scope = body.scope ?? "once";
      if (scope === "always" || !ask.scopes.includes(scope)) {
        throw new ApiError(
          "approval.scope_not_allowed",
          `Scope "${scope}" is not allowed for this approval; allowed: ${ask.scopes.join(", ")}`,
        );
      }
      command = { scope, via };
    }
    const decide = () =>
      this.decideIn(
        orgId,
        id,
        accountId,
        body,
        actorTokenId,
        undefined,
        undefined,
        command,
        sessionAccountId,
      );
    const subject = await this.commandSubject(orgId, ask.conversationId, ask.command.deviceId);
    const permissionLocks = this.permissionLocks;
    // approving a directory may write the conversation's directory and bump its root epoch
    // (`grantDirectoriesLocked`): the root write lock, taken before the conversation rows
    const scope = ask.command.permissionCandidate?.permissionScope;
    const directory =
      body.decision === "approve" &&
      ask.command.permissionCandidate?.scopeKind === "directories-and-hosts" &&
      (scope?.writeDirectories.length ?? 0) > 0;
    if (ask.command.machineId && !permissionLocks) throw staleDecision();
    const decided = permissionLocks
      ? await withTransactionFencePrelude(async () => {
          if (ask.command?.machineId) {
            if (!this.orgLock) throw staleDecision();
            await this.orgLock.lockAndAuthorize(orgId, accountId, "approvals.decide");
            const row = await this.db
              .selectFrom("devices")
              .select("id")
              .where("org_id", "=", orgId)
              .where("id", "=", ask.command.deviceId)
              .where("owner_account_id", "=", accountId)
              .where("deleted_at", "is", null)
              .forNoKeyUpdate()
              .executeTakeFirst();
            if (!row) throw staleDecision();
          }
          await permissionLocks.acquire(
            subject,
            body.decision === "approve" && ask.command?.enableOutsideSandbox
              ? { kind: "write", level: "device" }
              : directory
                ? { kind: "write", level: "root" }
                : { kind: "admit" },
          );
        }, decide)
      : await decide();
    await this.announceDecided(decided.record, decided.toSeq);
    return decided.record;
  }

  /** An absent device epoch is the initial revision. Read optimistically at ask creation,
   * then compare again under the device authority write lock before any side effect. */
  private async privateAuthorityRevision(deviceId: string) {
    const row = await this.db
      .selectFrom("permission_authority_epochs")
      .select("revision")
      .where("kind", "=", "device")
      .where("id", "=", deviceId)
      .executeTakeFirst();
    return row?.revision ?? 0;
  }

  private async assertPrivateDestinationCurrent(
    orgId: string,
    deviceId: string,
    accountId: string,
    host: string,
    expected: number,
  ) {
    if (expected === (await this.privateAuthorityRevision(deviceId))) return;
    // Concurrent asks for the same destination can share the exact row another
    // owner decision just created. Withdrawal breaks that link permanently.
    const same = await this.db
      .selectFrom("device_private_hosts as h")
      .innerJoin("approvals as a", "a.id", "h.approval_id")
      .select("h.id")
      .where("h.org_id", "=", orgId)
      .where("a.org_id", "=", orgId)
      .where("h.device_id", "=", deviceId)
      .where("h.host", "=", canonicalHost(host))
      .where("h.granted_by", "=", accountId)
      .where("h.revoked_at", "is", null)
      .where("a.requested_for", "=", accountId)
      .where("a.decided_by", "=", accountId)
      .where("a.kind", "=", "network")
      .where("a.status", "=", "approved")
      .where("a.scope", "=", "always")
      .where(
        sql<boolean>`a.detail->>'rememberedHostId'=h.id AND a.detail->>'privateAuthorityRevision'=${String(expected)} AND a.detail->'sessionConfirmed'='true'::jsonb`,
      )
      .executeTakeFirst();
    if (!same) throw staleDecision();
  }

  private async ownerEvidence(
    orgId: string,
    deviceId: string,
    accountId: string,
    runId: string,
    outside = false,
  ) {
    const current = await readEnrollment(this.db.db, { orgId, deviceId, accountId });
    if (
      !current ||
      (outside &&
        (!current.ceiling.outsideSandbox ||
          !(await this.devices.supportsOwnerOperation(orgId, deviceId, "outsideSandbox"))))
    )
      throw staleDecision();
    const run = await this.db
      .selectFrom("runs as r")
      .innerJoin("conversations as c", "c.id", "r.conversation_id")
      .select("r.id")
      .where("c.org_id", "=", orgId)
      .where("c.account_id", "=", accountId)
      .where("r.trigger_account_id", "=", accountId)
      .where("r.id", "=", runId)
      .where("c.deleted_at", "is", null)
      .executeTakeFirst();
    if (!run)
      throw new ApiError("forbidden", "Only the acting owner can review this device operation.");
    const {
      machineId,
      ceiling: { epoch, revision: ceilingRevision },
    } = current;
    const binding = { machineId, epoch, ceilingRevision };
    if (!outside) return binding;
    const prior = await this.db
      .selectFrom("device_owner_consents")
      .select(["revision", "revoked_at"])
      .where("org_id", "=", orgId)
      .where("machine_id", "=", machineId)
      .where("epoch", "=", epoch)
      .where("kind", "=", "outsideSandbox")
      .orderBy("revision", "desc")
      .executeTakeFirst();
    return {
      ...binding,
      enableOutsideSandbox: !prior || !!prior.revoked_at,
      consentRevision: prior?.revision ?? 0,
    };
  }

  private async commandSubject(orgId: string, conversationId: string, deviceId: string) {
    return {
      orgId,
      deviceId,
      rootConversationId: await rootConversationOf(this.db.db, conversationId),
    };
  }

  /** The owner of a live device of the org (null: none, deleted, or of another org). */
  private async deviceOwnerOf(orgId: string, deviceId: string): Promise<string | null> {
    const d = await this.db
      .selectFrom("devices")
      .select("owner_account_id")
      .where("id", "=", deviceId)
      .where("org_id", "=", orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    return d?.owner_account_id ?? null;
  }

  /** After the commit: the decision's events reach the page, the run's waits and IM delivery. */
  private async announceDecided(record: ApprovalRecord, toSeq: number): Promise<void> {
    await this.eventLog.notify(record.conversationId, toSeq);
    // its IM delivery is enqueued (handler failures are logged); the run resumed in the decision
    await this.events.emit("approval.decided", {
      id: record.id,
      orgId: record.orgId,
      conversationId: record.conversationId,
      runId: record.runId,
      status: record.status === "approved" ? "approved" : "denied",
    });
  }

  /** An account's display name (null when unknown). */
  private async displayNameOf(accountId: string): Promise<string | null> {
    const a = await this.db
      .selectFrom("accounts")
      .select("display_name")
      .where("id", "=", accountId)
      .executeTakeFirst();
    return a?.display_name ?? null;
  }

  // its own transaction (as the legacy one was): `approval.decided` is emitted only after the
  // decision committed, even when a caller has a transaction open
  @Transactional({ propagation: "requires_new" })
  private decideIn(
    orgId: string,
    id: string,
    accountId: string,
    body: DecisionInput,
    actorTokenId: string | undefined,
    network?: NetworkDecision,
    git?: GitDecision,
    command?: CommandDecision,
    sessionAccountId?: string,
  ): Promise<{ record: ApprovalRecord; toSeq: number }> {
    return this.decideTx(
      orgId,
      id,
      accountId,
      body,
      actorTokenId,
      network,
      git,
      command,
      command?.via ?? network?.via ?? "web",
      sessionAccountId,
    ).then((o) => {
      // only a secure input takes inputs (refused for every other kind before)
      if ("leaked" in o) {
        throw new Error(`approval ${id}: a leak outcome outside a secure input request`);
      }
      return o;
    });
  }

  /**
   * A tool ask's or a secure input's decision in its own transaction. For a secure input, a leak
   * refusal commits the leaked paths in `detail.leakedFields` and returns them (the caller refuses
   * after the commit, the request still pending); the same transaction cannot both keep that write
   * and throw.
   */
  @Transactional({ propagation: "requires_new" })
  private decideToolIn(
    orgId: string,
    id: string,
    sessionAccountId: string,
    body: DecisionInput,
  ): Promise<DecideOutcome> {
    return this.decideTx(
      orgId,
      id,
      sessionAccountId,
      body,
      undefined,
      undefined,
      undefined,
      undefined,
      "web",
      sessionAccountId,
    );
  }

  /**
   * A decision in the caller's transaction: lock order conversation → approval → run (the resume).
   * Refuses (`approval.already_decided`, `approval.not_found`, …) before any write.
   */
  @Transactional({ propagation: "mandatory" })
  private async decideTx(
    orgId: string,
    id: string,
    accountId: string,
    body: DecisionInput,
    actorTokenId: string | undefined,
    network?: NetworkDecision,
    git?: GitDecision,
    command?: CommandDecision,
    via: DecisionVia = "web",
    sessionAccountId?: string,
  ): Promise<DecideOutcome> {
    const t = this.db.db;
    // lock order: the conversation, the approval, then the run (as a stop of the waiting run)
    if (!(await this.lockConversationOf(id, orgId))) throw notFound();
    const locked = await t
      .selectFrom("approvals")
      .selectAll()
      .select(sql<boolean>`expires_at <= now()`.as("expired"))
      .where("id", "=", id)
      .where("org_id", "=", orgId)
      .forUpdate()
      .executeTakeFirst();
    if (!locked) throw notFound();
    const ctx = await t
      .selectFrom("runs")
      .innerJoin("conversations", "conversations.id", "runs.conversation_id")
      .select([
        "runs.trigger_account_id",
        "conversations.agent_id",
        "conversations.parent_conversation_id",
      ])
      .where("runs.id", "=", locked.run_id)
      .executeTakeFirstOrThrow();
    const before = toRecord(locked);
    const role = await this.roleOf(orgId, accountId);
    if (!canHandle(before, ctx.trigger_account_id, accountId, role)) throw notFound();
    if (before.status !== "pending") {
      throw new ApiError("approval.already_decided", "Approval has already been decided");
    }
    if (locked.expired) {
      throw new ApiError("approval.already_decided", "Approval has expired");
    }
    // a network ask is decided only through decideNetwork (its policy op went first), a git ask
    // only through decideGit, a command ask only through decideCommand
    if (
      (before.kind === "network") !== (network !== undefined) ||
      (before.kind === "git") !== (git !== undefined) ||
      (before.kind === "command") !== (command !== undefined)
    ) {
      throw new Error(`approval ${id} is of kind ${before.kind}`);
    }
    if (before.command?.permissionCandidate) {
      if (!this.permissionGrants) throw new Error("Permission grants are unavailable");
      await this.permissionGrants.assertCurrent(before.command.permissionCandidate.binding);
    }
    const approved = body.decision === "approve";
    if (approved && before.orgAskRevisions && actorTokenId !== undefined) {
      throw new ApiError(
        "auth.session_required",
        "A fixed organization ask must be confirmed by a person",
      );
    }
    // only a secure input request takes values
    const person = before.kind === "secure_input" ? before.personFields : undefined;
    if (body.inputs !== undefined && (person === undefined || !approved)) {
      throw inputsNotExpected();
    }
    // a secure input (platform web parity spec §4.2, §4.3, R5; profiles govern every approval R4):
    // submitted only by its person, in a web session, with every asked value, valid and never seen in the
    // conversation; the values are sealed before the status changes. A deny takes no values.
    let inputsProvided: string[] | undefined;
    if (person !== undefined && approved) {
      if (actorTokenId !== undefined) {
        throw new ApiError(
          "auth.session_required",
          "Values for this approval are entered in a signed-in web session, not with a personal access token.",
        );
      }
      if (via === "im") {
        throw new ApiError(
          "auth.session_required",
          "This approval asks for values entered on the web; it cannot be approved from IM.",
        );
      }
      if (before.requestedFor !== accountId) throw notFound();
      const inputs = body.inputs ?? {};
      const asked = new Set(person.map((f) => f.path));
      if (Object.keys(inputs).some((p) => !asked.has(p))) throw inputsNotExpected();
      const problems = person.flatMap((f) => {
        const v = Object.hasOwn(inputs, f.path) ? inputs[f.path] : undefined;
        const problem = v === undefined ? `${f.label.en} is required.` : checkPersonValue(f, v);
        return problem === null ? [] : [{ path: f.path, problem }];
      });
      if (problems.length > 0) {
        throw new ApiError("approval.inputs_invalid", "Some entered values are not valid.", [
          { fields: problems },
        ]);
      }
      // a read in the decision's transaction: one indexed scan of the conversation tree per value
      const leaked = await this.leakCheck.leaked(before.conversationId, inputs);
      if (leaked.length > 0) {
        await t
          .updateTable("approvals")
          .set({
            detail: JSON.stringify({
              ...(locked.detail as SecureInputDetail),
              leakedFields: [...new Set([...(before.leakedFields ?? []), ...leaked])],
            } satisfies SecureInputDetail),
          })
          .where("id", "=", id)
          .where("org_id", "=", orgId)
          .execute();
        return { leaked };
      }
      await this.sealed.sealIn(
        {
          approvalId: id,
          recipientAccountId: accountId,
          conversationId: before.conversationId,
          runId: before.runId,
          callId: before.callId,
        },
        inputs,
      );
      inputsProvided = person.map((f) => f.path);
    }
    const reason = approved ? undefined : body.reason?.trim() || undefined;
    const scope: ApprovalScope | null = !approved
      ? null
      : git !== undefined
        ? (git.outcome ?? "once")
        : command !== undefined
          ? (command.scope ?? "once")
          : network === undefined
            ? (body.scope ?? "once")
            : (network.outcome ?? "once");
    // 按角色升级的批准只对这一次有效：授权记在发起人名下会让其以后绕过角色要求
    if (scope !== null && scope !== "once" && before.requestedFor === null) {
      throw new ApiError(
        "validation_failed",
        'Only scope "once" is allowed for role-escalated approvals',
        [{ path: "scope", message: 'Only "once" is allowed for role-escalated approvals' }],
      );
    }
    // the scopes stored with the approval (an org / platform operation: "once" only), whatever
    // the client offered
    if (scope !== null && !before.scopes.includes(scope)) {
      throw new ApiError(
        "approval.scope_not_allowed",
        `Scope "${scope}" is not allowed for this approval; allowed: ${before.scopes.join(", ")}`,
      );
    }
    // 本会话允许同类 remembers one concrete rule class: a catch-all (`unsure.*`) or a classifier
    // ask (no rule) never writes a `command:` grant, even from a row offered it before the fix
    if (
      command !== undefined &&
      scope === "session" &&
      !isSessionGrantableRule(before.command?.rule ?? null)
    ) {
      throw new ApiError(
        "approval.scope_not_allowed",
        'Scope "session" is not allowed for a command with no concrete rule',
      );
    }
    const deviceAsk =
      before.command ??
      (before.detail && "class" in before.detail && before.detail.class === "private"
        ? before.detail
        : undefined);
    const confirmedByOwner =
      via === "web" &&
      actorTokenId === undefined &&
      sessionAccountId === accountId &&
      before.requestedFor === accountId;
    const ownerDecision =
      approved &&
      deviceAsk &&
      (Boolean(deviceAsk.machineId) ||
        (await this.devices.needsOwnerDecision(orgId, deviceAsk.deviceId)));
    if (ownerDecision && deviceAsk) {
      if (!confirmedByOwner || (before.command && scope !== "once"))
        throw new ApiError(
          "auth.session_required",
          "Review this device operation in your signed-in session.",
        );
      if (
        !before.command &&
        !(await this.devices.supportsOwnerOperation(orgId, deviceAsk.deviceId, "privateHosts"))
      )
        throw staleDecision();
      if (!deviceAsk.machineId || !deviceAsk.epoch || !deviceAsk.ceilingRevision)
        throw staleDecision();
      const who = { orgId, deviceId: deviceAsk.deviceId, accountId };
      const current = await requireEnrollment(t, who, {
        machineId: deviceAsk.machineId,
        epoch: deviceAsk.epoch,
        ceilingRevision: deviceAsk.ceilingRevision,
      });
      const checked = await this.ownerEvidence(
        orgId,
        deviceAsk.deviceId,
        accountId,
        before.runId,
        !!before.command?.escalation,
      );
      if (before.command?.escalation) {
        if (
          !before.command.outsideExec ||
          !before.command.outsideSubject ||
          !current.ceiling.outsideSandbox ||
          !("consentRevision" in checked) ||
          checked.consentRevision !== before.command.consentRevision ||
          checked.enableOutsideSandbox !== before.command.enableOutsideSandbox
        )
          throw staleDecision();
        if (checked.enableOutsideSandbox) {
          const decision = { ...who, source: "session", approvalId: id, kind: "outsideSandbox" };
          await t
            .insertInto("device_owner_consents")
            .values({
              id: randomUUID(),
              org_id: orgId,
              account_id: accountId,
              device_id: deviceAsk.deviceId,
              machine_id: deviceAsk.machineId,
              epoch: deviceAsk.epoch,
              kind: "outsideSandbox",
              revision: checked.consentRevision + 1,
              decision: JSON.stringify(decision),
            })
            .execute();
          await audit(t, {
            orgId,
            actorAccountId: accountId,
            action: "device.owner_consent_changed",
            target: deviceAsk.deviceId,
            detail: decision,
          });
        }
      }
    }
    const updated = await t
      .updateTable("approvals")
      .set({
        status: approved ? "approved" : "denied",
        ...(ownerDecision &&
          before.command && {
            detail: JSON.stringify({ ...before.command, sessionConfirmed: true }),
          }),
        scope,
        ...(approved &&
          before.kind === "tool" &&
          confirmedByOwner &&
          scope === "once" && {
            detail: JSON.stringify({ ...(locked.detail as object | null), sessionConfirmed: true }),
          }),
        decided_by: accountId,
        decided_at: sql<Date>`now()`,
        deny_reason: reason ?? null,
        ...(network?.outcome != null &&
          before.detail !== null && {
            // what took effect; run grants read grantedHosts (a loopback port ask: its grant row)
            detail: JSON.stringify(
              (before.detail.kind === "loopback"
                ? { ...before.detail, outcome: "session" }
                : before.detail.kind === "site"
                  ? {
                      ...before.detail,
                      outcome: network.outcome === "session" ? "session" : "once",
                    }
                  : {
                      ...before.detail,
                      grantedHosts: network.granted,
                      ...(network.rememberedHostId !== undefined && {
                        rememberedHostId: network.rememberedHostId,
                      }),
                      sessionConfirmed: ownerDecision === true,
                      outcome: network.outcome === "always" ? "always" : "once",
                    }) satisfies NetworkAskDetail,
            ),
          }),
        ...(git?.outcome != null &&
          before.git !== null && {
            detail: JSON.stringify({ ...before.git, outcome: git.outcome } satisfies GitAskDetail),
          }),
      })
      .where("id", "=", id)
      .where("org_id", "=", orgId)
      .returningAll()
      .executeTakeFirstOrThrow();
    this.hintApproval(before);
    if (ownerDecision && network && before.detail)
      await this.networks?.invalidate(orgId, before.detail.deviceId, before.conversationId);
    if (approved && before.command?.permissionCandidate) {
      if (!this.permissionGrants) throw new Error("Permission grants are unavailable");
      // a device with an owner: an approved directory is the conversation's for 24 h (written,
      // audited and its root epoch bumped here); anything else is a grant of this one call
      const candidate = before.command.permissionCandidate;
      const decision = { approvalId: id, decidedBy: accountId };
      if (
        !(await this.permissionGrants.grantDirectoriesLocked(candidate, {
          ...decision,
        }))
      )
        await this.permissionGrants.issueLocked(candidate, { source: "human", ...decision });
    }
    // 授权绑定所批准的定义指纹与来源连接器（同 slug 重新安装的连接器 id 不同，不继承）
    const hash = before.specHash;
    const connectorId = before.connectorId;
    if (network !== undefined) {
      // a network ask grants nothing of the tool kind: its run grant is the row itself (`once`);
      // `always` added the hosts to the device's list in the decision's prelude
    } else if (git !== undefined) {
      // a git ask's run grant is the row itself; `always` is the actor's standing allow for the
      // repository on the connector (a row the connector's deletion removes with it)
      if (git.outcome === "always" && before.git !== null && connectorId !== null) {
        await this.allowRepoIn(orgId, connectorId, accountId, before.git.host, before.git.repo);
      }
    } else if (scope === "session") {
      // a sub-agent's grant is the root conversation's (agent map spec §7): the root and every
      // agent of its tree, at any depth, are not asked again for the same call. A command ask
      // remembers the rule hit, not the command (auto mode spec §5.4, P-D2).
      await t
        .insertInto("conversation_tool_grants")
        .values({
          conversation_id:
            ctx.parent_conversation_id === null
              ? before.conversationId
              : await rootConversationOf(t, ctx.parent_conversation_id),
          tool_key:
            command !== undefined ? `command:${before.command?.rule ?? ""}` : before.toolKey,
          spec_hash: command !== undefined ? COMMAND_ASK_SPEC_HASH : hash,
          connector_id: command !== undefined ? null : connectorId,
        })
        .onConflict((oc) =>
          oc.columns(["conversation_id", "tool_key"]).doUpdateSet({
            spec_hash: command !== undefined ? COMMAND_ASK_SPEC_HASH : hash,
            connector_id: command !== undefined ? null : connectorId,
          }),
        )
        .execute();
    } else if (scope === "always" && before.requestedFor !== null) {
      await t
        .insertInto("tool_grants")
        .values({
          org_id: orgId,
          account_id: before.requestedFor,
          // a run's conversation always has an agent (an external one has no runs)
          agent_id: agentIdOf(ctx),
          tool_key: before.toolKey,
          spec_hash: hash,
          connector_id: connectorId,
        })
        .onConflict((oc) =>
          oc.columns(["org_id", "account_id", "agent_id", "tool_key"]).doUpdateSet({
            spec_hash: hash,
            connector_id: connectorId,
            created_at: sql<Date>`now()`,
          }),
        )
        .execute();
    }
    if (
      approved &&
      scope !== null &&
      network === undefined &&
      git === undefined &&
      command === undefined
    ) {
      await this.keepTrialGrant(before, accountId);
    }
    // "Allow once" of a push in a trial run: the task's grant for that repository; a standing
    // allow needs none (the member's policy already allows it)
    if (git?.outcome === "once") await this.keepTrialGitGrant(before, accountId);
    // "Allow once" in a trial run: the task's grants (network ask-to-allow spec §8.1)
    if (network?.outcome === "once" && before.detail?.kind !== "site") {
      await this.keepTrialNetworkGrant(before, accountId, network.granted);
    }
    const written = await this.eventLog.appendIn(before.conversationId, [
      {
        type: "approval_decided",
        runId: before.runId,
        idemKey: `approval_decided:${id}`,
        payload: {
          approvalId: id,
          callId: before.callId,
          decision: approved ? "approved" : "denied",
          ...(scope !== null && { scope }),
          byAccountId: accountId,
          ...(reason !== undefined && { reason }),
          ...(inputsProvided !== undefined && { inputsProvided }),
        },
      },
    ]);
    if (network !== undefined && before.detail?.kind === "loopback") {
      // an approval's grant audited itself (`device.loopback_granted`, with this approval's id)
      if (!approved) {
        await audit(t, {
          actorAccountId: accountId,
          orgId,
          action: "device.network_denied",
          target: before.detail.deviceId,
          detail: {
            approvalId: id,
            deviceId: before.detail.deviceId,
            serviceId: before.detail.service,
            port: before.detail.port,
            outcome: "denied",
            by: accountId,
            via: network.via,
            conversationId: before.conversationId,
            runId: before.runId,
            ...(reason !== undefined && { reason }),
          },
        });
      }
      await this.resumes.resumeIn(before.runId, id);
      return { record: toRecord(updated), toSeq: Math.max(...written.map((e) => e.seq)) };
    }
    if (network !== undefined && before.detail?.kind === "site") {
      await audit(t, {
        actorAccountId: accountId,
        orgId,
        action: "device.site_access_decided",
        target: before.detail.deviceId,
        detail: {
          approvalId: id,
          action: before.detail.action,
          origin: before.detail.origin,
          detailSha256: siteAccessDetailHash(before.detail.detail),
          outcome: approved ? network.outcome : "denied",
          source: "human",
        },
      });
      await this.resumes.resumeIn(before.runId, id);
      return { record: toRecord(updated), toSeq: Math.max(...written.map((e) => e.seq)) };
    }
    if (network !== undefined && before.detail !== null) {
      const asked = [...new Set(networkAskHosts(before.detail))];
      const refused = asked.filter((h) => !network.wanted.includes(h));
      await audit(t, {
        actorAccountId: accountId,
        orgId,
        action: approved ? "device.network_allowed" : "device.network_denied",
        target: before.detail.deviceId,
        detail: {
          approvalId: id,
          deviceId: before.detail.deviceId,
          hosts: approved ? network.wanted : asked,
          ...(approved && refused.length > 0 && { refused }),
          scope,
          outcome: approved ? network.outcome : "denied",
          by: accountId,
          via: network.via,
          conversationId: before.conversationId,
          runId: before.runId,
          ...(reason !== undefined && { reason }),
        },
      });
      await this.resumes.resumeIn(before.runId, id);
      return { record: toRecord(updated), toSeq: Math.max(...written.map((e) => e.seq)) };
    }
    if (command !== undefined && before.command !== null) {
      await audit(t, {
        actorAccountId: accountId,
        ...(actorTokenId !== undefined && { actorTokenId }),
        orgId,
        action: approved ? "device.command_allowed" : "device.command_denied",
        target: before.command.deviceId,
        detail: {
          approvalId: id,
          deviceId: before.command.deviceId,
          kind: before.command.kind,
          rule: before.command.rule,
          mode: before.command.mode,
          // the hash of the whole command the approval holds: an audit can match it to the text
          ...(before.command.kind === "command" && {
            commandHash: sha256Hex(before.command.command),
          }),
          scope,
          by: accountId,
          via: command.via,
          conversationId: before.conversationId,
          runId: before.runId,
          ...(reason !== undefined && { reason }),
        },
      });
      // The decision owes continuation in its own commit, even if this process dies immediately.
      await this.resumes.resumeIn(before.runId, id);
      return { record: toRecord(updated), toSeq: Math.max(...written.map((e) => e.seq)) };
    }
    await audit(t, {
      actorAccountId: accountId,
      ...(actorTokenId !== undefined && { actorTokenId }),
      orgId,
      action: "approval.decided",
      target: id,
      detail: {
        ...(before.kind === "secure_input" && { kind: "secure_input" }),
        ...(git !== undefined &&
          before.git !== null && {
            kind: "git",
            host: before.git.host,
            repo: before.git.repo,
            connectorId,
            via: git.via,
          }),
        toolKey: before.toolKey,
        conversationId: before.conversationId,
        runId: before.runId,
        agentId: ctx.agent_id,
        initiatorAccountId: ctx.trigger_account_id,
        decision: approved ? "approved" : "denied",
        scope,
        ...(body.note !== undefined && { note: body.note }),
        ...(reason !== undefined && { reason }),
        ...(inputsProvided !== undefined && { inputsProvided }),
      },
    });
    // the run last (lock order: the decided row, then `runs`); a still-running run is resumed by
    // its suspend's re-check
    await this.resumes.resumeIn(before.runId, id);
    return { record: toRecord(updated), toSeq: Math.max(...written.map((e) => e.seq)) };
  }

  @Transactional({ propagation: "mandatory" })
  private async saveTrialPolicy(
    orgId: string,
    accountId: string,
    taskId: string,
    grant: AutomationGrant,
  ) {
    const t = this.db.db;
    const creator = await t
      .selectFrom("automations")
      .select("id")
      .where("id", "=", taskId)
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("deleted_at", "is", null)
      .forUpdate()
      .executeTakeFirst();
    if (!creator) return;
    if (await this.automations.addGrant(t, taskId, grant)) {
      await invalidateDeviceGrant(t, this.outbox, this.networks, orgId, taskId, accountId);
    }
  }

  /**
   * A trial run of an automation (scheduled tasks spec §7): an approval its creator granted, in
   * any scope, is also added to the task's grants with the approved definition's hash, so its
   * unattended runs do not ask again. Kept only by the rule `addGrants` applies
   * (`grantRefusalOf`, against the task agent's tools now): never a role-escalated approval
   * (`requestedFor` null, it stays `once`), one another account decided, one whose scopes never
   * allowed remembering (an org / platform operation: "once" only), a per-call key
   * (`Platform:<operation>`, a skill change among them), a fixed ask, a tool the org forbids (its key or the
   * call's), or a tool the task's agent does not have. In the decision's transaction.
   */
  @Transactional({ propagation: "mandatory" })
  private async keepTrialGrant(a: ApprovalRecord, decidedBy: string): Promise<void> {
    if (a.requestedFor === null || a.requestedFor !== decidedBy) return;
    if (!a.scopes.includes("always")) return;
    const t = this.db.db;
    const served = await unattendedTaskRunOf(t, a.runId);
    if (served === null || !served.trial) return;
    const task = await t
      .selectFrom("automations as s")
      .innerJoin("agents as ag", "ag.id", "s.agent_id")
      .leftJoin("agent_versions as v", (j) =>
        j.onRef("v.agent_id", "=", "ag.id").onRef("v.version", "=", "ag.current_version"),
      )
      .select(["s.account_id", "v.definition"])
      .where("s.id", "=", served.taskId)
      .where("s.org_id", "=", a.orgId)
      .where("s.deleted_at", "is", null)
      .executeTakeFirst();
    if (task?.account_id !== decidedBy) return;
    const member = await t
      .selectFrom("memberships")
      .select("role")
      .where("org_id", "=", a.orgId)
      .where("account_id", "=", decidedBy)
      .executeTakeFirst();
    if (!member) return;
    const def = task.definition === null ? undefined : normalizeStoredDefinition(task.definition);
    const { tools } = await this.registry.forAgent(a.orgId, {
      disabledTools: def?.disabledTools ?? [],
      subagentTools: def?.subagentTools,
      subagents: def?.subagents,
      // the tools of the trial run's conversation, where the approval was asked
      source: await conversationSourceOf(t, a.conversationId),
    });
    const tool = tools.find((x) => x.key === a.toolKey);
    const orgPolicy = await readOrgToolPolicy(t, a.orgId, tool?.key ?? a.toolKey, a.toolKey, true);
    const why = grantRefusalOf(a.toolKey, tool, {
      role: member.role,
      orgPolicy: orgPolicy.policy,
    });
    if (why !== null) return;
    await this.saveTrialPolicy(a.orgId, decidedBy, served.taskId, {
      toolKey: a.toolKey,
      specHash: a.specHash,
      connectorId: a.connectorId,
    });
  }

  /**
   * A trial run of an automation (network ask-to-allow spec §8.1): the hosts its creator allowed
   * for this run (「这次允许」) on a network ask about one of their devices become the task's
   * `network:<host>` grants, each only when `networkGrantRefusal` allows it (exact host, within the
   * org's effective egress, the device takes remote grants). Never for an ask another account
   * decided or one asked of someone else. In the decision's transaction.
   */
  @Transactional({ propagation: "mandatory" })
  private async keepTrialNetworkGrant(
    a: ApprovalRecord,
    decidedBy: string,
    hosts: readonly string[],
  ): Promise<void> {
    if (hosts.length === 0 || a.detail === null) return;
    if (a.requestedFor === null || a.requestedFor !== decidedBy) return;
    const t = this.db.db;
    const served = await unattendedTaskRunOf(t, a.runId);
    if (served === null || !served.trial) return;
    const task = await t
      .selectFrom("automations")
      .select("account_id")
      .where("id", "=", served.taskId)
      .where("org_id", "=", a.orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (task?.account_id !== decidedBy) return;
    const limits = await this.sandbox.ceilingLimits(a.orgId);
    for (const host of hosts) {
      if (networkGrantRefusal(host, { limits }) !== null) {
        continue;
      }
      await this.saveTrialPolicy(a.orgId, decidedBy, served.taskId, {
        toolKey: `${NETWORK_GRANT_PREFIX}${host}`,
        specHash: NETWORK_GRANT_SPEC_HASH,
        connectorId: null,
      });
    }
  }

  /**
   * The actor's standing allow for pushes to `repo` through the connector (sandbox git
   * credentials spec §7, 「一直允许」): a `connector_tool_account_policies` row named
   * `git_push:<host>/<owner>/<repo>` with policy `allow`, in the decision's transaction.
   */
  @Transactional({ propagation: "mandatory" })
  private async allowRepoIn(
    orgId: string,
    connectorId: string,
    accountId: string,
    host: string,
    repo: string,
  ): Promise<void> {
    await this.db.db
      .insertInto("connector_tool_account_policies")
      .values({
        org_id: orgId,
        connector_id: connectorId,
        account_id: accountId,
        tool_name: gitPushPolicyName(host, repo),
        policy: "allow",
      })
      .onConflict((oc) =>
        oc
          .columns(["connector_id", "account_id", "tool_name"])
          .doUpdateSet({ policy: "allow", updated_at: sql<Date>`now()` }),
      )
      .execute();
  }

  /**
   * A trial run of an automation (sandbox git credentials spec §7): a push its creator allowed
   * for this run (「这次允许」) becomes the task's `git:push:<owner>/<repo>` grant, when
   * `gitGrantRefusal` allows it (the org does not forbid it). Never for an ask another account
   * decided or one asked of someone else. In the decision's transaction.
   */
  @Transactional({ propagation: "mandatory" })
  private async keepTrialGitGrant(a: ApprovalRecord, decidedBy: string): Promise<void> {
    if (a.git === null) return;
    if (a.requestedFor === null || a.requestedFor !== decidedBy) return;
    const t = this.db.db;
    const served = await unattendedTaskRunOf(t, a.runId);
    if (served === null || !served.trial) return;
    const task = await t
      .selectFrom("automations")
      .select("account_id")
      .where("id", "=", served.taskId)
      .where("org_id", "=", a.orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (task?.account_id !== decidedBy) return;
    const key = gitPushGrantKey(a.git.repo);
    const gitDenials = await readOrgGitPushDenials(t, a.orgId);
    if (gitGrantRefusal(key, { gitDenials }) !== null) return;
    await this.saveTrialPolicy(a.orgId, decidedBy, served.taskId, {
      toolKey: key,
      specHash: GIT_GRANT_SPEC_HASH,
      connectorId: null,
    });
  }

  /**
   * 详情，不做处理人校验（内核内部用：渠道出站投递组装 IM 审批卡片）；不存在返回 null。
   * 不得直接回给请求方——HTTP 接口用 {@link get}。
   */
  // org-filter: approvalId comes from an approval event payload in the conversation's own event
  // log (channel outbound cards), kernel-written, never caller input
  async describe(id: string): Promise<ApprovalView | null> {
    const row = await this.db
      .selectFrom("approvals")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    if (!row) return null;
    const [view] = await this.views([toRecord(row)]);
    return view ?? null;
  }

  /** 某个工具调用最近一次的工具审批（attempt 最大者，网络询问除外）；没有则返回 null。 */
  // org-filter: runId is the runtime's own run (a uuid) whose call the tool pipeline is handling;
  // never caller input
  async forCall(runId: string, callId: string): Promise<ApprovalRecord | null> {
    const row = await this.db
      .selectFrom("approvals")
      .selectAll()
      .where("run_id", "=", runId)
      .where("call_id", "=", callId)
      .where("kind", "=", "tool")
      .orderBy("attempt", "desc")
      .limit(1)
      .executeTakeFirst();
    return row ? toRecord(row) : null;
  }

  /** The latest secure input request of a tool call (highest attempt); null when it has none. */
  // org-filter: runId is the runtime's own run (a uuid) whose call the tool pipeline is handling;
  // never caller input
  async secureInputForCall(runId: string, callId: string): Promise<ApprovalRecord | null> {
    const row = await this.db
      .selectFrom("approvals")
      .selectAll()
      .where("run_id", "=", runId)
      .where("call_id", "=", callId)
      .where("kind", "=", "secure_input")
      .orderBy("attempt", "desc")
      .limit(1)
      .executeTakeFirst();
    return row ? toRecord(row) : null;
  }

  /** The network ask of a tool call (at most one per call); null when it has none. */
  // org-filter: runId is the runtime's own run (a uuid) whose call the tool pipeline is handling;
  // never caller input
  async networkForCall(runId: string, callId: string): Promise<ApprovalRecord | null> {
    const row = await this.db
      .selectFrom("approvals")
      .selectAll()
      .where("run_id", "=", runId)
      .where("call_id", "=", callId)
      .where("kind", "=", "network")
      .orderBy("attempt", "desc")
      .limit(1)
      .executeTakeFirst();
    return row ? toRecord(row) : null;
  }

  /** The git push ask of a tool call (at most one per call); null when it has none. */
  // org-filter: runId is the runtime's own run (a uuid) whose call the tool pipeline is handling;
  // never caller input
  async gitForCall(runId: string, callId: string): Promise<ApprovalRecord | null> {
    const row = await this.db
      .selectFrom("approvals")
      .selectAll()
      .where("run_id", "=", runId)
      .where("call_id", "=", callId)
      .where("kind", "=", "git")
      .orderBy("attempt", "desc")
      .limit(1)
      .executeTakeFirst();
    return row ? toRecord(row) : null;
  }

  /** The command review ask of a tool call (at most one per call); null when it has none. */
  // org-filter: runId is the runtime's own run (a uuid) whose call the tool pipeline is handling;
  // never caller input
  async commandForCall(runId: string, callId: string): Promise<ApprovalRecord | null> {
    const row = await this.db
      .selectFrom("approvals")
      .selectAll()
      .where("run_id", "=", runId)
      .where("call_id", "=", callId)
      .where("kind", "=", "command")
      .orderBy("attempt", "desc")
      .limit(1)
      .executeTakeFirst();
    return row ? toRecord(row) : null;
  }

  /**
   * 超时（等待机制的超时任务调用）：仍 pending 且已到期 → 置 expired、写 `approval_decided{expired}`（处理人为 null）。
   * 与人工决定都锁同一行，恰好一个生效。返回 `expired`（本次生效）/ `not_due`（尚未到期）/
   * `settled`（已处理、已取消或不存在）。
   */
  async expire(id: string): Promise<{
    outcome: "expired" | "not_due" | "settled";
    record?: ApprovalRecord;
  }> {
    const r = await this.expireIn(id);
    if ("toSeq" in r && r.toSeq !== undefined && r.record) {
      await this.eventLog.notify(r.record.conversationId, r.toSeq);
    }
    return r.record ? { outcome: r.outcome, record: r.record } : { outcome: r.outcome };
  }

  // org-filter: id is the approval of the kernel-written timeout job payload (Waits), not caller input
  @Transactional()
  private async expireIn(id: string): Promise<{
    outcome: "expired" | "not_due" | "settled";
    record?: ApprovalRecord;
    toSeq?: number;
  }> {
    const t = this.db.db;
    if (!(await this.lockConversationOf(id))) return { outcome: "settled" as const };
    const locked = await t
      .selectFrom("approvals")
      .selectAll()
      .select(sql<boolean>`expires_at <= now()`.as("expired"))
      .where("id", "=", id)
      .forUpdate()
      .executeTakeFirst();
    if (!locked) return { outcome: "settled" as const };
    const before = toRecord(locked);
    if (before.status !== "pending") return { outcome: "settled" as const, record: before };
    if (!locked.expired) return { outcome: "not_due" as const, record: before };
    const updated = await t
      .updateTable("approvals")
      .set({ status: "expired", decided_at: sql<Date>`now()` })
      .where("id", "=", id)
      .returningAll()
      .executeTakeFirstOrThrow();
    const toSeq = await this.decidedEvent(before, "expired");
    return { outcome: "expired" as const, record: toRecord(updated), toSeq };
  }

  /**
   * 在调用方的事务内（`mandatory`）取消运行的全部 pending 审批（运行在等待中被中止），各写
   * `approval_decided{cancelled}`（处理人为 null）。返回被取消的记录；调用方提交后发布事件。
   */
  // org-filter: runId is the run the kernel is stopping or finishing (Waits, RunFinish), not caller
  // input
  @Transactional({ propagation: "mandatory" })
  async cancelPendingIn(runId: string): Promise<ApprovalRecord[]> {
    const t = this.db.db;
    const rows = await t
      .selectFrom("approvals")
      .selectAll()
      .where("run_id", "=", runId)
      .where("status", "=", "pending")
      .orderBy("created_at")
      .forUpdate()
      .execute();
    const out: ApprovalRecord[] = [];
    for (const row of rows) {
      const updated = await t
        .updateTable("approvals")
        .set({ status: "cancelled", decided_at: sql<Date>`now()` })
        .where("id", "=", row.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.decidedEvent(toRecord(row), "cancelled");
      out.push(toRecord(updated));
    }
    return out;
  }

  /**
   * The conversations of `orgId` holding a pending approval `accountId` is asked to decide
   * (`requested_for`), read without locks: offboarding locks them, by tree root first
   * (`lockConversationTrees`), before {@link cancelPendingFor}.
   */
  async pendingConversationsFor(orgId: string, accountId: string): Promise<string[]> {
    const rows = await this.db
      .selectFrom("approvals")
      .select("conversation_id")
      .distinct()
      .where("org_id", "=", orgId)
      .where("requested_for", "=", accountId)
      .where("status", "=", "pending")
      .execute();
    return rows.map((r) => r.conversation_id);
  }

  /**
   * In the caller's transaction (`mandatory`; offboarding): cancels every pending approval of
   * `orgId` that `accountId` is asked to decide (`requested_for`) in `conversationIds`, the
   * conversations the caller already locked (by tree root first, `lockConversationTrees`; lock
   * order: conversations, then approval rows), along the same path as {@link cancelPendingIn}:
   * `cancelled`, `approval_decided{cancelled}` with no decider. An approval asked meanwhile in
   * another conversation is left to its run's stop, so no conversation is locked after a row.
   * Returns the cancelled records and the highest seq written per conversation; the caller
   * publishes after the commit.
   */
  @Transactional({ propagation: "mandatory" })
  async cancelPendingFor(
    orgId: string,
    accountId: string,
    conversationIds: readonly string[],
  ): Promise<{ records: ApprovalRecord[]; seqs: Map<string, number> }> {
    const t = this.db.db;
    const convs = [...conversationIds];
    if (convs.length === 0) return { records: [], seqs: new Map() };
    const rows = await t
      .selectFrom("approvals")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("conversation_id", "in", convs)
      .where("requested_for", "=", accountId)
      .where("status", "=", "pending")
      .orderBy("created_at")
      .forUpdate()
      .execute();
    const records: ApprovalRecord[] = [];
    const seqs = new Map<string, number>();
    for (const row of rows) {
      const updated = await t
        .updateTable("approvals")
        .set({ status: "cancelled", decided_at: sql<Date>`now()` })
        .where("id", "=", row.id)
        .where("org_id", "=", orgId)
        .returningAll()
        .executeTakeFirstOrThrow();
      const seq = await this.decidedEvent(toRecord(row), "cancelled");
      seqs.set(row.conversation_id, Math.max(seqs.get(row.conversation_id) ?? 0, seq));
      records.push(toRecord(updated));
    }
    return { records, seqs };
  }

  /**
   * In the caller's transaction (`mandatory`; it wrote `authorAccountId`'s message in
   * `conversationId` and holds that conversation's row lock): the message skips the pending
   * network and git asks it closes (network ask-to-allow spec §6.7; a git push ask follows the
   * same flow, sandbox git credentials spec §7), as it skips questions: the asks of
   * active runs `authorAccountId` started, in the conversation and in its sub-agents'
   * conversations at any depth (their asks are shown in the root). Each becomes `skipped` with
   * `approval_decided{skipped}` by the author; access stays blocked. Returns the skipped records and
   * the highest seq written per conversation; the caller resumes their waiting runs in this
   * transaction once every skipped row is locked (`ConversationsService.skipWaitsIn`), and notifies
   * and emits the domain event `approval.decided{skipped}` after the commit (its IM card update is
   * owed by the append, transactional outbox spec §8.1).
   */
  // org-filter: conversationId is the conversation the caller wrote the author's message in and
  // holds locked (ConversationsService, checked in its org); the tree is its sub-agents'
  // conversations, and every row below is read from that tree
  @Transactional({ propagation: "mandatory" })
  async skipNetworkIn(
    conversationId: string,
    authorAccountId: string,
  ): Promise<{ records: ApprovalRecord[]; seqs: Map<string, number> }> {
    const t = this.db.db;
    const tree = await this.subtreeOf(conversationId);
    // the sub-agents' conversations with a pending ask first, in id order (lock order:
    // conversation, then approval rows; the caller holds `conversationId`'s already)
    const convs = await this.lockConversations(
      t
        .selectFrom("approvals")
        .select("conversation_id")
        .where("conversation_id", "in", tree)
        .where("kind", "in", ["network", "git"])
        .where("status", "=", "pending"),
    );
    if (convs.length === 0) return { records: [], seqs: new Map() };
    const rows = await t
      .selectFrom("approvals as a")
      .innerJoin("runs as r", "r.id", "a.run_id")
      .selectAll("a")
      .where("a.conversation_id", "in", convs)
      .where("a.kind", "in", ["network", "git"])
      .where("a.status", "=", "pending")
      .where(sql<boolean>`a.expires_at > now()`)
      .where("r.status", "in", ["running", "waiting"])
      .where("r.trigger_account_id", "=", authorAccountId)
      .orderBy("a.created_at")
      .orderBy("a.id")
      .forUpdate("a")
      .execute();
    const records: ApprovalRecord[] = [];
    const seqs = new Map<string, number>();
    for (const row of rows) {
      const updated = await t
        .updateTable("approvals")
        .set({ status: "skipped", decided_by: authorAccountId, decided_at: sql<Date>`now()` })
        .where("id", "=", row.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      const seq = await this.decidedEvent(toRecord(row), "skipped", authorAccountId);
      seqs.set(row.conversation_id, Math.max(seqs.get(row.conversation_id) ?? 0, seq));
      records.push(toRecord(updated));
    }
    return { records, seqs };
  }

  /**
   * Locks the conversation row of approval `id` (`SELECT … FOR UPDATE`; re-entrant with the lock
   * `EventLog.appendIn` takes later). Every write to an approval row takes its conversation's lock
   * first, then the approval row, then the run row, as the stop of a waiting run
   * (`Waits.abortWaitingIn`) and the questions do, so no two of them can deadlock. False: no such
   * approval (in `orgId`).
   */
  private async lockConversationOf(id: string, orgId?: string): Promise<boolean> {
    const t = this.db.db;
    let q = t.selectFrom("approvals").select("conversation_id").where("id", "=", id);
    if (orgId !== undefined) q = q.where("org_id", "=", orgId);
    const row = await q.executeTakeFirst();
    if (!row) return false;
    // org-filter: the conversation of the approval row read just above (org-filtered when the
    // caller passes orgId; otherwise a kernel-written approval id, see expireIn)
    await t
      .selectFrom("conversations")
      .select("id")
      .where("id", "=", row.conversation_id)
      .forUpdate()
      .executeTakeFirst();
    return true;
  }

  /** Locks, in id order, the conversations `ids` selects; returns their ids. */
  private async lockConversations(ids: {
    execute(): Promise<{ conversation_id: string }[]>;
  }): Promise<string[]> {
    const found = [...new Set((await ids.execute()).map((r) => r.conversation_id))];
    if (found.length === 0) return [];
    // org-filter: the ids come from the caller's query over approvals of a conversation tree it
    // already holds (skipNetworkIn)
    const rows = await this.db.db
      .selectFrom("conversations")
      .select("id")
      .where("id", "in", found)
      .orderBy("id")
      .forUpdate()
      .execute();
    return rows.map((r) => r.id);
  }

  /** `conversationId` and its sub-agents' conversations at any depth (at most 16 levels). */
  // org-filter: sub-agent conversations live in their parent's org; the root is the caller's
  private async subtreeOf(conversationId: string): Promise<string[]> {
    const all = [conversationId];
    let level = [conversationId];
    for (let depth = 0; depth < 16 && level.length > 0; depth++) {
      const rows = await this.db
        .selectFrom("conversations")
        .select("id")
        .where("parent_conversation_id", "in", level)
        .execute();
      level = rows.map((r) => r.id).filter((id) => !all.includes(id));
      all.push(...level);
    }
    return all;
  }

  /**
   * Publishes `inbox` after the commit to whoever the approval asks (account invalidation stream
   * spec §4): its `requested_for` person, else the role topic of its `approver_role`. Called for
   * every insert and every status change (decision, expiry, cancel, skip, supersede).
   */
  private hintApproval(a: Pick<ApprovalRecord, "orgId" | "requestedFor" | "approverRole">): void {
    const topics = approvalTopics(a);
    if (topics.length > 0) this.hints.publishAfterCommit(topics, { kind: "inbox" });
  }

  /**
   * 系统写的 `approval_decided`（超时 / 取消，处理人为 null；跳过，处理人为消息作者），在当前事务内；返回事件 seq。
   */
  private async decidedEvent(
    a: ApprovalRecord,
    decision: "expired" | "cancelled" | "skipped",
    byAccountId: string | null = null,
  ): Promise<number> {
    this.hintApproval(a);
    const written = await this.eventLog.appendIn(a.conversationId, [
      {
        type: "approval_decided",
        runId: a.runId,
        idemKey: `approval_decided:${a.id}`,
        payload: { approvalId: a.id, callId: a.callId, decision, byAccountId },
      },
    ]);
    return Math.max(...written.map((e) => e.seq));
  }

  /** 本人在该组织的「以后都允许」授权。 */
  async listGrants(orgId: string, accountId: string): Promise<ToolGrantView[]> {
    const rows = await this.db
      .selectFrom("tool_grants")
      .select(["agent_id", "tool_key", "spec_hash", "created_at"])
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .orderBy("created_at", "desc")
      .execute();
    const names = await this.agentNames([...new Set(rows.map((r) => r.agent_id))]);
    return rows.map((r) => ({
      agentId: r.agent_id,
      agentName: names.get(r.agent_id) ?? "",
      toolKey: r.tool_key,
      specHash: r.spec_hash,
      createdAt: iso(r.created_at),
    }));
  }

  /** 撤销本人的一条授权；不存在时什么也不做（幂等）。 */
  async revokeGrant(
    orgId: string,
    accountId: string,
    agentId: string,
    toolKey: string,
    actorTokenId?: string,
  ): Promise<void> {
    await this.revokeGrantIn(orgId, accountId, agentId, toolKey, actorTokenId);
  }

  @Transactional()
  private async revokeGrantIn(
    orgId: string,
    accountId: string,
    agentId: string,
    toolKey: string,
    actorTokenId: string | undefined,
  ): Promise<void> {
    const t = this.db.db;
    const res = await t
      .deleteFrom("tool_grants")
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("agent_id", "=", agentId)
      .where("tool_key", "=", toolKey)
      .executeTakeFirst();
    if (Number(res.numDeletedRows) === 0) return;
    await audit(t, {
      actorAccountId: accountId,
      ...(actorTokenId !== undefined && { actorTokenId }),
      orgId,
      action: "tool_grant.revoked",
      target: agentId,
      detail: { toolKey },
    });
  }

  /** The member's current role, read in the context's transaction when there is one. */
  private async roleOf(orgId: string, accountId: string): Promise<OrgRole | null> {
    const m = await this.db
      .selectFrom("memberships")
      .select("role")
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .executeTakeFirst();
    return m?.role ?? null;
  }

  /** agent id → 当前版本定义里的名字。 */
  // org-filter: the agent ids come from the conversations of approval rows the callers already
  // read in their org (views)
  private async agentNames(ids: string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const rows = await this.db
      .selectFrom("agents")
      .innerJoin("agent_versions", (j) =>
        j
          .onRef("agent_versions.agent_id", "=", "agents.id")
          .onRef("agent_versions.version", "=", "agents.current_version"),
      )
      .select(["agents.id", "agent_versions.definition"])
      .where("agents.id", "in", ids)
      .execute();
    return new Map(
      rows.map((r) => {
        const name = (r.definition as { name?: unknown } | null)?.name;
        return [r.id, typeof name === "string" ? name : ""];
      }),
    );
  }

  /** 补齐详情字段（批量读会话、运行、agent 名与连接器）。 */
  private async views(recs: ApprovalRecord[]): Promise<ApprovalView[]> {
    if (recs.length === 0) return [];
    const db = this.db;
    const ctxRows = await db
      .selectFrom("runs")
      .innerJoin("conversations", "conversations.id", "runs.conversation_id")
      .select([
        "runs.id",
        "runs.trigger_account_id",
        "conversations.agent_id",
        "conversations.parent_conversation_id",
      ])
      .where("runs.id", "in", [...new Set(recs.map((r) => r.runId))])
      .execute()
      // a run's conversation always has an agent (an external one has no runs)
      .then((rows) => rows.map((r) => ({ ...r, agent_id: agentIdOf(r) })));
    const ctx = new Map(ctxRows.map((r) => [r.id, r]));
    // a sub-agent's approval links to the root conversation of its tree (agent map spec §7)
    const roots = new Map<string, string>();
    for (const p of new Set(ctxRows.flatMap((r) => r.parent_conversation_id ?? []))) {
      roots.set(p, await rootConversationOf(db.db, p));
    }
    const names = await this.agentNames([...new Set(ctxRows.map((r) => r.agent_id))]);
    const people = await loadPeople(
      db.db,
      recs.flatMap((r) => (r.decidedBy === null ? [] : [r.decidedBy])),
    );
    const connectorIds = [
      ...new Set(recs.flatMap((r) => (r.connectorId === null ? [] : [r.connectorId]))),
    ];
    // org-filter: connector ids from approval rows the callers already read in their org
    const apps =
      connectorIds.length === 0
        ? []
        : await db
            .selectFrom("connectors")
            .select(["id", "name", "slug"])
            .where("id", "in", connectorIds)
            .execute();
    const connectorById = new Map(apps.map((a) => [a.id, a]));
    const privateDeviceIdOf = (r: ApprovalRecord): string | null =>
      r.kind === "network" &&
      r.detail !== null &&
      "class" in r.detail &&
      r.detail.class === "private"
        ? r.detail.deviceId
        : null;
    const deviceIds = [
      ...new Set(
        recs.flatMap((r) => {
          const id = privateDeviceIdOf(r);
          return id === null ? [] : [id];
        }),
      ),
    ];
    // org-filter: device ids from approval rows the callers already read in their org
    const deviceRows =
      deviceIds.length === 0
        ? []
        : await db
            .selectFrom("devices")
            .select(["id", "name"])
            .where("id", "in", deviceIds)
            .where("deleted_at", "is", null)
            .execute();
    const deviceById = new Map(deviceRows.map((d) => [d.id, d]));
    const pluginOf = (r: ApprovalRecord): string | null => {
      if (r.connectorId !== null) return null;
      const p = parseToolKey(r.toolKey);
      return p?.kind === "extension" ? p.plugin : null;
    };
    const displayNames = await pluginDisplayNames(
      db.db,
      recs.flatMap((r) => {
        const p = pluginOf(r);
        return p === null ? [] : [p];
      }),
    );
    return recs.flatMap((r) => {
      const c = ctx.get(r.runId);
      if (!c) return [];
      const app = r.connectorId === null ? undefined : connectorById.get(r.connectorId);
      const prefix = app ? connectorToolKey(app.slug, "") : undefined;
      return [
        {
          ...publicRecord(r),
          decidedByPerson: r.decidedBy === null ? null : (people.get(r.decidedBy) ?? null),
          toolName:
            prefix !== undefined && r.toolKey.startsWith(prefix)
              ? r.toolKey.slice(prefix.length)
              : r.toolKey,
          connector: app ? { id: app.id, name: app.name, slug: app.slug } : null,
          extension: (() => {
            const p = pluginOf(r);
            return p === null
              ? null
              : { name: p, displayName: displayNames.get(p) ?? { zh: p, en: p } };
          })(),
          agent: { id: c.agent_id, name: names.get(c.agent_id) ?? "" },
          device: (() => {
            const id = privateDeviceIdOf(r);
            if (id === null) return null;
            const d = deviceById.get(id);
            return d ? { id: d.id, name: d.name } : null;
          })(),
          ...(c.parent_conversation_id !== null
            ? {
                conversationPath: `/chat/${roots.get(c.parent_conversation_id) ?? c.parent_conversation_id}?subagent=${r.conversationId}`,
                parentConversationId: c.parent_conversation_id,
                rootConversationId: roots.get(c.parent_conversation_id) ?? c.parent_conversation_id,
              }
            : { conversationPath: `/chat/${r.conversationId}` }),
          initiatorAccountId: c.trigger_account_id,
        },
      ];
    });
  }
}
