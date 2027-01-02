import type { CommandAsk as CommandAskBlock, NetworkAsk } from "@capybara-hq/design";
import type { Approval } from "../../lib/approvals";
import type { PermissionScope, SandboxEscalation } from "../../lib/conversations";
import type { PersonRef } from "../../lib/people";
import type { ApprovalDecision, ApprovalItem } from "../../lib/timeline";
import { clippedNetworkCommand } from "./review";

/**
 * A decided approval's outcome (from its `approval_decided` event or its detail). A superseded
 * one carries the root permission `revision` and the `reason` (`user` / `authority-changed`).
 */
export type Outcome = Pick<
  ApprovalDecision,
  "decision" | "scope" | "byAccountId" | "reason" | "revision"
> & {
  /** The decider as the approval read names them (null: the account is gone); absent: not read. */
  byPerson?: PersonRef | null;
};

/** An approval detail's status as its outcome (null while pending). */
export function outcomeOf(a: Approval): Outcome | null {
  if (a.status === "pending") return null;
  // the API names a supersession's facts apart from a decision's (no decider, no scope)
  if (a.status === "superseded") {
    return {
      decision: "superseded",
      byAccountId: null,
      ...(a.supersededReason != null ? { reason: a.supersededReason } : {}),
      ...(a.supersededRevision != null ? { revision: a.supersededRevision } : {}),
    };
  }
  return {
    decision: a.status,
    ...(a.scope !== null ? { scope: a.scope } : {}),
    byAccountId: a.decidedBy,
    byPerson: a.decidedByPerson,
  };
}

function stringField(input: unknown, key: "description" | "command"): string | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  const record = input as { description?: unknown; command?: unknown };
  const value = key === "description" ? record.description : record.command;
  return typeof value === "string" ? value : undefined;
}

/**
 * The command review ask of an approval (auto mode spec §5.4): from the approval's detail once
 * read (the full command), else from the log's display-only event field (a clipped copy); undefined for any other approval.
 */
export function commandAskOf(
  item: Pick<ApprovalItem, "command">,
  view: Approval | null | undefined,
): CommandAskBlock | undefined {
  // the card's own fields only: the conversation grant is the page's call (`directoryScope`
  // "conversation" from its lead), never the kernel's field passed through
  const from = view?.kind === "command" ? (view.command ?? item.command) : item.command;
  if (!from) return undefined;
  return {
    kind: from.kind,
    command: view?.command?.outsideExec?.command ?? from.command,
    ...(from.path !== undefined ? { path: from.path } : {}),
    reason: from.reason,
  };
}

const reviewRules = [
  "unsure_unparsed",
  "unsure_interpreter",
  "unsure_uncovered",
  "ask_credential-link",
  "ask_credential-print",
  "ask_docker-privileged",
  "ask_dynamic-arg",
  "ask_force-push",
  "ask_git-exec",
  "ask_global-install",
  "ask_kill-other",
  "ask_outside-link",
  "ask_outside-write",
  "ask_remote-destroy",
  "ask_remote-write",
  "ask_sudo",
  "ask_persistence",
] as const;
type ReviewRule = (typeof reviewRules)[number];

/** The `approval.command.lead.*` key of a command ask, and its values. */
export interface CommandLead {
  key:
    | "read"
    | "write"
    | "directory"
    | "directoryConversation"
    | "directoryConversationUnsure"
    | "host"
    | "escalation"
    | "rule"
    | `rules.${ReviewRule}`
    | "reviewModel"
    | "readUnsure"
    | "writeUnsure"
    | "directoryUnsure"
    | "hostUnsure"
    | "escalationUnsure";
  values: Record<string, string>;
  /** The review's reason is worth showing under the lead (a rule's or the review model's ask). */
  detail?: true;
}

/**
 * What a command ask asks, from its structured facts only (kind, reach, escalation, rule and the
 * profile it was reviewed under), never from the kernel's English reason: a file read or write
 * outside the scope, a directory or host a command needs, running outside the sandbox, or a
 * sensitive command a review rule (or the review model) held. Under Approve for me a crossing
 * reaches the person only when the review model could not decide it, and the lead says so. On a
 * device with an owner a directory crossing asks to write there for the conversation.
 */
export function commandLeadOf(
  item: Pick<ApprovalItem, "command">,
  view: Approval | null | undefined,
): CommandLead | undefined {
  const detail = view?.kind === "command" ? (view.command ?? null) : null;
  const from = detail ?? item.command;
  if (from === undefined || from === null) return undefined;
  const profile = detail?.permissionCandidate?.binding.profile ?? item.command?.profile;
  const unsure = profile === "approve-for-me";
  const crossing = (key: "read" | "write" | "directory" | "host" | "escalation"): CommandLead => ({
    key: unsure ? `${key}Unsure` : key,
    values: {},
  });
  if (from.escalation !== undefined) return crossing("escalation");
  const reach = from.permissionScope;
  // a device with an owner: an approved directory is the conversation's (the proposed directory,
  // a file write's included)
  if (
    reach !== undefined &&
    from.directoryScope === "conversation" &&
    reach.writeDirectories.length > 0
  ) {
    return {
      key: unsure ? "directoryConversationUnsure" : "directoryConversation",
      values: { path: reach.writeDirectories.join(", ") },
    };
  }
  if (reach !== undefined) {
    if (from.kind === "read") return crossing("read");
    if (from.kind === "write") return crossing("write");
    return crossing(reach.writeDirectories.length === 0 ? "host" : "directory");
  }
  const key = from.rule?.replace(".", "_");
  const rule = reviewRules.find((id) => id === key);
  if (rule) return { key: `rules.${rule}`, values: {} };
  return from.rule === null
    ? { key: "reviewModel", values: {}, detail: true }
    : { key: "rule", values: { rule: from.rule }, detail: true };
}

function networkCommandFlags(
  view: Approval | null | undefined,
  command: string,
): Pick<NetworkAsk, "emptyCommand" | "incomplete"> {
  if (command === "") return { emptyCommand: true };
  return clippedNetworkCommand(view) === undefined ? {} : { incomplete: true };
}

/**
 * The network ask of an approval: from its detail once read, else from the log (the hosts of
 * `approval_requested.network`, the command of the call's input); undefined for a tool approval.
 * `service`: a device service such as the agent's browser asked (browser use spec §7.1), not a
 * command (before the detail is read: an ask recorded under another tool than `Bash`).
 */
export function networkAskOf(
  item: Pick<ApprovalItem, "network" | "input" | "toolKey">,
  view: Approval | null | undefined,
): (NetworkAsk & { service?: true }) | undefined {
  const detail = view?.kind === "network" ? view.detail : undefined;
  // Loopback and site approvals have their own cards.
  if (detail?.kind === "loopback" || detail?.kind === "site") return undefined;
  if (detail?.kind === "service") {
    return {
      hosts: [...detail.hosts],
      command: detail.url ?? "",
      ...(detail.appliesAt ? { appliesAt: detail.appliesAt } : {}),
      ...(detail.class === "private"
        ? { variant: "private" as const }
        : { service: true as const }),
    };
  }
  if (detail) {
    return {
      hosts: detail.hosts.map((h) => h.host),
      command: detail.command,
      ...networkCommandFlags(view, detail.command),
      ...(detail.description ? { description: detail.description } : {}),
      ...(detail.appliesAt ? { appliesAt: detail.appliesAt } : {}),
      ...(detail.class === "private" ? { variant: "private" as const } : {}),
    };
  }
  if (item.network === undefined) return undefined;
  if (item.toolKey !== "Bash" && item.network.class !== "private") {
    return { hosts: item.network.hosts, command: "", service: true };
  }
  const description = stringField(item.input, "description");
  return {
    hosts: item.network.hosts,
    command: stringField(item.input, "command") ?? "",
    ...(description ? { description } : {}),
    ...(item.network.class === "private" ? { variant: "private" as const } : {}),
  };
}

/** A loopback port ask (browser loopback port grants spec §5.2): the port and what it holds. */
export interface LoopbackAsk {
  port: number;
  database: boolean;
  url: string | null;
}

/**
 * The loopback port ask of an approval: from its detail once read, else from the log's
 * `approval_requested.loopback` (no page url there); undefined for any other approval.
 */
export function loopbackAskOf(
  item: Pick<ApprovalItem, "loopback">,
  view: Approval | null | undefined,
): LoopbackAsk | undefined {
  const detail = view?.kind === "network" ? view.detail : undefined;
  if (detail?.kind === "loopback") {
    return { port: detail.port, database: detail.database, url: detail.url };
  }
  if (item.loopback === undefined) return undefined;
  return { port: item.loopback.port, database: item.loopback.database, url: null };
}

/**
 * The exact reach a permission ask grants: from its detail once read, else from the log's
 * `approval_requested.command` (both carry the same untruncated arrays); undefined for an ask
 * without one (an auto-mode command ask, other kinds).
 */
export function permissionScopeOf(
  item: Pick<ApprovalItem, "command">,
  view: Approval | null | undefined,
): { permissionScope: PermissionScope; targetPath?: string } | undefined {
  const detail = view?.kind === "command" ? view.command : null;
  const from = detail?.permissionScope !== undefined ? detail : item.command;
  // an escalation names no directory scope: its own detail shows what it crosses
  if (from?.permissionScope === undefined || from.escalation !== undefined) return undefined;
  return {
    permissionScope: from.permissionScope,
    ...(from.targetPath !== undefined ? { targetPath: from.targetPath } : {}),
  };
}

/**
 * The per-call sandbox escalation an ask requests: from its detail once read, else from the log's
 * `approval_requested.command`; undefined for any other ask.
 */
export function escalationOf(
  item: Pick<ApprovalItem, "command">,
  view: Approval | null | undefined,
): (SandboxEscalation & { workingRoot?: string }) | undefined {
  const detail = view?.kind === "command" ? view.command : null;
  const from = detail?.escalation !== undefined ? detail : item.command;
  if (from?.escalation === undefined) return undefined;
  return {
    justification: from.escalation.justification,
    ...(from.escalation.background === true ? { background: true as const } : {}),
    ...(from.escalation.maxSeconds !== undefined ? { maxSeconds: from.escalation.maxSeconds } : {}),
    ...(from.workingRoot !== undefined ? { workingRoot: from.workingRoot } : {}),
  };
}
