import type { LocalizedName, SiteAccessAction, ToolDisplay } from "@capybara-hq/plugin-sdk";
import type { OutsideSandboxExec } from "../../background/launch.js";
import type { EventPayload, ReviewRecord, ToolView } from "../../conversations/events.js";
import type { PersonRef } from "../../identity/account-avatar.js";
import type { OrgRole } from "../../orgs/roles.js";
import type { FileCardDetail } from "../../platform/file-ref.js";
import type { PersonFieldSpec } from "../../platform/person-fields.js";
import type {
  PermissionCandidate,
  PermissionEscalation,
  PermissionExpansion,
} from "../../sandbox/permission-call-types.js";
import type { OrgToolPolicyRevision as OrgAskRevision } from "../org-tool-policies.js";
import type { ApprovalPolicySource } from "../pipeline.js";

export { APPROVAL_DENY_REASON_MAX_CHARS } from "../../conversations/events.js";

/** Maximum approvals returned by a single `list` call (used by the inbox to detect truncation). */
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
 * The formatted `tool_result` of a command an ask kept (<= 16 KB; larger output already archived),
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
  /** Private command text is omitted from summaries and failed captures. */
  command?: string;
  description?: string | null;
  complete?: boolean;
  reason?: "too_large" | "capture_failed" | null;
  digest?: string;
}

/** Historical public service decisions retain their result and never trigger another attempt.
 * Only a confirmed private Browser decision may authorize a retry. */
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
 * own device. It offers only `session` (a 24-hour grant held by the conversation's root).
 * On approval, the decision transaction writes the grant and the call runs again. Otherwise,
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

/** A network ask's `detail`: a command's, a device service's, a loopback port's, or a site's. */
export type NetworkAskDetail =
  | CommandNetworkAskDetail
  | ServiceNetworkAskDetail
  | LoopbackAskDetail
  | SiteAskDetail;

/** `Omit` over each member of a union. */
type OmitEach<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** A network ask's detail as the API shows it: without the kept call result. */
export type NetworkAskView = OmitEach<NetworkAskDetail, "result">;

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
   * `conversation`: the conversation tree (a device with an owner; the card reads "Allow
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
  /** Approval attempt number for this call (starts at 1; increments on re-approval after drift). */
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

/** Approval view returned by list and detail endpoints. */
export interface ApprovalView extends ApprovalPublicRecord {
  /** Original tool name within its source (connector tool name for connectors; otherwise `toolKey`). */
  toolName: string;
  connector: { id: string; name: string; slug: string } | null;
  /** An extension tool's plugin (`plugin__<plugin>__<tool>`) and its display name (display only). */
  extension: { name: string; displayName: LocalizedName } | null;
  /** Direct chat has no public Bot. */
  agent: { id: string; name: string } | null;
  /**
   * The live device of a private-host network ask (its id and display name); null for other
   * approvals or when the device is unavailable.
   */
  device: { id: string; name: string | null } | null;
  /**
   * Web path to the conversation (without locale prefix). A sub-agent's approval, at any depth,
   * links to the root conversation of its tree with the sub-agent open: `/chat/<root>?subagent=<child>`
   * (agent map spec §7).
   */
  conversationPath: string;
  /** Set when the approval belongs to a sub-agent: the conversation it was dispatched from. */
  parentConversationId?: string;
  /** Root resolved from the run lineage for subagent approval review. */
  rootConversationId?: string;
  /** The account that triggered this run. */
  initiatorAccountId: string;
  /** The person who decided (next to `decidedBy`); null while pending or when the account is gone. */
  decidedByPerson: PersonRef | null;
}

/** Input for creating a new tool approval (called by the loop when policy is `ask`). */
export interface ApprovalRequestInput {
  orgId: string;
  conversationId: string;
  runId: string;
  /** The step of the tool call (written into `approval_requested`). */
  step: number;
  callId: string;
  toolKey: string;
  specHash: string;
  connectorId: string | null;
  input: unknown;
  /** Target decider; at least one of `requestedFor` or `approverRole` must be non-null. */
  requestedFor: string | null;
  approverRole: OrgRole | null;
  /** Approval attempt for this call, default 1 (incremented when drift invalidates a prior grant). */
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

export interface DecisionInput {
  /** SHA-256 of the private network command reviewed in this session. */
  digest?: string | undefined;
  decision: "approve" | "deny";
  /** Meaningful only on approval; defaults to `once`. Role-escalated approvals only allow `once`. */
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
  /** A private destination can be allowed for the run or remembered by the owner. */
  scopes: ("once" | "always")[];
}

/** A new loopback port ask, made by the tool pipeline (`ApprovalsService.requestLoopback`). */
export type LoopbackAskInput = Omit<NetworkAskInput, "detail" | "scopes"> & {
  detail: LoopbackAskDetail;
};

export type SiteAskInput = Omit<NetworkAskInput, "detail" | "scopes"> & {
  detail: SiteAskDetail;
  scopes: ("once" | "session")[];
};

/** The tool key a git ask is recorded under (the push ran in a `Bash` command). */
export const GIT_ASK_TOOL_KEY = "Bash";
/**
 * The tool key a command ask is recorded under (a command runs in `Bash`; a write under `Write`, a
 * read under `Read`).
 */
export const COMMAND_ASK_TOOL_KEY = "Bash";
/** The tool key a file-write ask is recorded under. */
export const COMMAND_WRITE_TOOL_KEY = "Write";
/** The tool key a file-read ask is recorded under. */
export const COMMAND_READ_TOOL_KEY = "Read";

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

/** Standing "always allow" grant (revocable by the grantee). */
export interface ToolGrantView {
  agentId: string;
  agentName: string;
  toolKey: string;
  specHash: string;
  createdAt: string;
}
