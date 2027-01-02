import { apiFetch } from "./api";
import type { PermissionScope, SandboxEscalation, SiteApprovalSummary } from "./conversations";
import type { PersonRef } from "./people";

/**
 * 内核审批 API 的类型（`packages/kernel/src/tools/approvals.controller.ts` / `approvals.service.ts`；
 * 只声明界面用到的字段）。Web 层不 import 内核代码。
 */

/** `skipped`: a network ask the person answered with a message instead (network ask spec §6.7). */
export type ApprovalStatus =
  | "pending"
  | "approved"
  | "denied"
  | "expired"
  | "cancelled"
  | "skipped"
  | "superseded";
export type ApprovalScope = "once" | "session" | "always";

export const APPROVAL_SCOPES = ["once", "session", "always"] as const satisfies ApprovalScope[];

/** What every network ask's detail holds. `grantedHosts` / `outcome` are set once decided. */
interface NetworkApprovalDetailBase {
  deviceId: string;
  /** The hosts the decision allowed (the checked subset). */
  grantedHosts?: string[];
  /** When an "always" (add to the device's list) takes effect. */
  appliesAt?: "next-command" | "next-use" | "files-reset";
  /** Set once decided: this run only, or the hosts were added to the device's list. */
  outcome?: "once" | "always";
  /**
   * An automatic private address decision grants access for this run
   * only, never remembered on the device. Absent: the person decided.
   */
  decisionSource?: "review-model" | "full-access" | "task-grant";
}

/**
 * A network ask's detail (network ask spec §6.1): a command on a device was refused these hosts by
 * the device's own policy (`kind` absent or `command`), or a device service such as the agent's
 * browser was (`service`).
 */
export type NetworkApprovalDetail =
  | (NetworkApprovalDetailBase & {
      kind?: "command";
      class?: "private";
      hosts: { host: string; port: number }[];
      command?: string;
      description?: string | null;
      complete?: boolean;
      reason?: "capture_failed" | "too_large" | null;
      digest?: string;
    })
  | (NetworkApprovalDetailBase & {
      kind: "service";
      class?: "private";
      /** The extension whose service asked. */
      service: string;
      /** The page the service was loading, when known. */
      url: string | null;
      hosts: string[];
    })
  | {
      kind: "loopback";
      /** The device the port is on. */
      deviceId: string;
      /** The extension whose service asked. */
      service: string;
      /** The page the service was loading, when known. */
      url: string | null;
      port: number;
      /** The port looks like a local database's. */
      database: boolean;
      attempt: number;
      /** Set once decided: the grant lasts for the conversation. */
      outcome?: "session";
    }
  | SiteApprovalDetail;

/** The full request shown to the owner deciding a browser site action. */
export interface SiteApprovalDetail extends SiteApprovalSummary {
  kind: "site";
  deviceId: string;
  detail: string;
  attempt: number;
  outcome?: "once" | "session";
}

/**
 * A command review ask's detail (auto mode spec §5.4): a shell command, or a file write outside
 * the workspace, held until the device owner allows it. `command` holds the full command here (the
 * timeline event keeps only a clipped copy).
 */
export interface CommandAskDetail {
  enableOutsideSandbox?: boolean;
  outsideExec?: { command: string; cwd?: string; timeoutMs: number };
  /** The exact reach this ask grants (absent on older asks). */
  permissionScope?: PermissionScope;
  /**
   * The command asks to run outside the sandbox for this call only (per-call escalation): the
   * agent's justification. The card shows it instead of a directory scope. `background`: the
   * approved command starts a background process; `maxSeconds` (with `background`) is the most
   * seconds that process may run before it is stopped.
   */
  escalation?: SandboxEscalation;
  /** The directory the command runs in (shown with an escalation). */
  workingRoot?: string;
  /** The file the call targets, informational only. */
  targetPath?: string;
  /**
   * How long an approved directory stays writable: `conversation` (a device with an owner: the
   * rest of the conversation) or `call` (this one call).
   */
  directoryScope?: "conversation" | "call";
  candidateHash?: string;
  deviceId: string;
  deviceName: string;
  mode: "auto" | "sandbox";
  /** The exact candidate a permission ask approves: the profile the call was reviewed under. */
  permissionCandidate?: {
    binding: { profile: "request-approval" | "approve-for-me" | "full-access" };
  };
  kind: "command" | "write" | "read";
  /** The command text (or the tool key of a write or read). */
  command: string;
  /** A write's or read's target path. */
  path?: string;
  /** The rule that asked, or null for a classifier ask (offers `once` only). */
  rule: string | null;
  reason: string;
}

/** A secret field the person types in a secure input request (never the model); `isSet` says a value exists. */
export interface PersonField {
  path: string;
  /** The schema's label in both languages; the card shows the viewer's. */
  label: { zh: string; en: string };
  description?: { zh: string; en: string };
  multiline: boolean;
  required: boolean;
  isSet: boolean;
}

export interface Approval {
  id: string;
  /** A secure input request's fields; the values go with the approve decision only. */
  personFields?: PersonField[];
  /** What the entered values are saved to (a secure input request). */
  personTarget?: { zh: string; en: string };
  /** The paths whose entered value a decision refused as leaked (the card stays pending). */
  leakedFields?: string[];
  /** A tool ask the review model could not decide under Approve for me: the person decides. */
  reviewUnsure?: true;
  /** The file the call takes in place of an upload (its sha256 is what the approval binds). */
  file?: { name: string; size: number; sha256: string; contentType: string; thumbnail?: string };
  /**
   * `network`: a device refused a command network hosts; `command`: a command review ask;
   * `secure_input`: the person types a call's secret fields (`input` is null).
   */
  kind?: "tool" | "network" | "git" | "command" | "secure_input";
  /** A network ask's detail; null for other approvals. */
  detail?: NetworkApprovalDetail | null;
  /** A command review ask's detail; null for other approvals. */
  command?: CommandAskDetail | null;
  conversationId: string;
  runId: string;
  callId: string;
  toolKey: string;
  /** 来源内的工具原名（连接器工具为连接器里的名字）。 */
  toolName: string;
  connector: { id: string; name: string; slug: string } | null;
  /** An extension tool's plugin and its display name. */
  extension?: { name: string; displayName: { zh: string; en: string } } | null;
  /** Direct chat has no public Bot. */
  agent: { id: string; name: string } | null;
  /**
   * The live device of a private-host network ask (its id and display name); null for other
   * approvals or when the device is unavailable.
   */
  device?: { id: string; name: string | null } | null;
  input: unknown;
  /** The kernel-rendered summary of the call (Platform operations); null for other tools. */
  summary?: { zh: string; en: string } | null;
  /** The scopes the decider may choose; unset or null: derive from `requestedFor`. */
  scopes?: ApprovalScope[] | null;
  /** 指定处理人；为 null 时按角色升级（只能「仅本次」）。 */
  requestedFor: string | null;
  approverRole: string | null;
  status: ApprovalStatus;
  /** A superseded ask: the root permission revision that replaced it, and why. */
  supersededRevision?: number | null;
  supersededReason?: string | null;
  scope: ApprovalScope | null;
  decidedBy: string | null;
  /** The person who decided (null while pending or when the account is gone). */
  decidedByPerson: PersonRef | null;
  decidedAt: string | null;
  expiresAt: string;
  createdAt: string;
  /**
   * Path of the conversation in the web app (no locale prefix); a sub-agent's approval links to
   * its parent conversation with `?subagent=<child id>`.
   */
  conversationPath: string;
  /** Set when the approval belongs to a sub-agent: the conversation it was dispatched from. */
  parentConversationId?: string;
  /** Root resolved from the run lineage for subagent approval review. */
  rootConversationId?: string;
  initiatorAccountId: string;
}

export interface ToolGrant {
  agentId: string;
  agentName: string;
  toolKey: string;
  createdAt: string;
}

/** 可选的批准范围：按角色升级的审批只能「仅本次」。 */
export const scopesFor = (a: Pick<Approval, "requestedFor" | "scopes">): ApprovalScope[] =>
  a.scopes ? [...a.scopes] : ["once"];

export function siteApprovalOf(
  approval: Approval | null | undefined,
): SiteApprovalDetail | undefined {
  return approval?.kind === "network" && approval.detail?.kind === "site"
    ? approval.detail
    : undefined;
}

export function siteApprovalScopes(approval: Pick<Approval, "requestedFor" | "scopes">) {
  return scopesFor(approval).filter((scope) => scope === "once" || scope === "session");
}

/** 参数的 JSON 展示（两空格缩进；无法序列化时退回 String）。 */
export function formatInput(input: unknown): string {
  try {
    return JSON.stringify(input ?? {}, null, 2) ?? String(input);
  } catch {
    return String(input);
  }
}

const base = (orgId: string) => `/api/v1/orgs/${encodeURIComponent(orgId)}`;

export const listApprovals = (orgId: string, status?: ApprovalStatus) =>
  apiFetch<{ approvals: Approval[] }>(
    `${base(orgId)}/approvals${status ? `?status=${status}` : ""}`,
  );

export const getApproval = (orgId: string, id: string) =>
  apiFetch<{ approval: Approval }>(`${base(orgId)}/approvals/${encodeURIComponent(id)}`);

/** What the decision route answers (kernel `ApprovalPublicRecord`): the approval without its view fields. */
export type ApprovalPublic = Omit<
  Approval,
  | "toolName"
  | "connector"
  | "extension"
  | "agent"
  | "device"
  | "conversationPath"
  | "parentConversationId"
  | "rootConversationId"
  | "initiatorAccountId"
  | "decidedByPerson"
>;

export const decideApproval = (
  orgId: string,
  id: string,
  body: {
    decision: "approve" | "deny";
    scope?: ApprovalScope;
    digest?: string;
    note?: string;
    reason?: string;
    /** A network ask: the checked hosts (absent = all; the unchecked ones count as denied). */
    hosts?: string[];
    /** Person field values by path (approve only); sent once, never kept. */
    inputs?: Record<string, string>;
  },
) =>
  apiFetch<{ approval: ApprovalPublic }>(
    `${base(orgId)}/approvals/${encodeURIComponent(id)}/decision`,
    { method: "POST", body: JSON.stringify(body) },
  );

/** The call a one-time reveal belongs to (the run's person reads it by call, never by approval). */
export interface RevealCall {
  conversationId: string;
  runId: string;
  callId: string;
}

const callBase = (orgId: string, c: RevealCall) =>
  `${base(orgId)}/conversations/${encodeURIComponent(c.conversationId)}/runs/${encodeURIComponent(c.runId)}/calls/${encodeURIComponent(c.callId)}`;

/**
 * Reads the generated initial password of an `accounts.create` call, once: the kernel deletes it
 * as it answers (`account.initial_password_unavailable` afterwards).
 */
export const revealInitialPassword = (orgId: string, call: RevealCall) =>
  apiFetch<{ accountId: string; login: string | null; password: string }>(
    `${callBase(orgId, call)}/initial-password`,
    { method: "POST" },
  );

/**
 * Reads the link of the invitation an `orgs.invite` call created, once: the kernel deletes it as it
 * answers (`invitation.link_unavailable` afterwards). The URL is absolute when the deployment has a
 * public URL, else a path on this origin.
 */
export const revealInvitationLink = (orgId: string, call: RevealCall) =>
  apiFetch<{ url: string }>(`${callBase(orgId, call)}/invitation-link`, { method: "POST" });

export const listToolGrants = (orgId: string) =>
  apiFetch<{ grants: ToolGrant[] }>(`${base(orgId)}/me/tool-grants`);

export const revokeToolGrant = (orgId: string, agentId: string, toolKey: string) =>
  apiFetch<void>(
    `${base(orgId)}/me/tool-grants/${encodeURIComponent(agentId)}/${encodeURIComponent(toolKey)}`,
    { method: "DELETE" },
  );
