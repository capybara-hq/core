/**
 * Tool display metadata, approval/command review types, structured tool views, and archived tool
 * output types for conversations.
 */

/** Display summary for `tool_result` (plugin-sdk `ToolResult.display`). */
export interface ToolDisplay {
  summary: { zh: string; en: string };
}

/** Which rule asked for an approval (kernel `ApprovalPolicySource`). */
export type ApprovalPolicy =
  | "agent"
  | "connector"
  | "member"
  | "default"
  | "role"
  | "org"
  | "fixed";

/**
 * A command review's decision on a tool call (auto mode spec §5.4; display only): who decided
 * (the rule table, the classifier or the person through a `command` ask) and why.
 */
export interface ReviewRecord {
  decision: "allow" | "deny";
  by: "rule" | "classifier" | "person";
  rule: string | null;
  reason: string;
  /** The person's choice (a `session` one covers the rule for the conversation). */
  scope?: "once" | "session";
  /** SHA-256 of the command text a `command` approval holds in full (person decisions). */
  commandHash?: string;
  /** Set only when the command was actually admitted to run outside the OS sandbox. */
  sandbox?: "escalated";
  /**
   * Who approved the call's crossing: inside the scope (`scope`), the review model, or Auto
   * by itself (approval-only profiles design). Absent on a denial.
   */
  decisionSource?: "scope" | "human" | "review-model" | "full-access" | "task-grant";
  /**
   * The boundary crossing the allow covered (absent when the call crossed nothing); a loopback
   * port grant is recorded by its own review event, never shown on the row.
   */
  crossing?:
    | "directory"
    | "host"
    | "outside-sandbox"
    | "sensitive"
    | "loopback-port"
    | "site-access";
}

/** Display facts for a browser approval. Its full detail is only read from the approval API. */
export interface SiteApprovalSummary {
  service: string;
  action: "evaluate" | "storage-read" | "storage-clear" | "permission-grant";
  origin: string;
}

/**
 * The exact reach a permission approval grants (permission profiles, Task 7): each write directory
 * with its descendants and each host. Reads are never granted (they are the device provider's
 * rule). Shown whole, never clipped.
 */
export interface PermissionScope {
  writeDirectories: string[];
  hosts: string[];
}

/**
 * A per-call sandbox escalation: the agent's justification and, for a command that starts a
 * background process, that flag and the most seconds the process may run (its deadline).
 */
export interface SandboxEscalation {
  justification: string;
  background?: true;
  maxSeconds?: number;
}

/** A `command` ask's facts (auto mode spec §5.4; display only). */
export interface CommandAsk {
  /** The exact reach this ask grants (absent on an ask without one: an auto-mode command ask). */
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
  /** The file the call targets, informational only: the scope names its directory. */
  targetPath?: string;
  /**
   * How long an approved directory stays writable: `conversation` (a device with an owner: the
   * rest of the conversation) or `call` (this one call).
   */
  directoryScope?: "conversation" | "call";
  candidateHash?: string;
  kind: "command" | "write" | "read";
  /** The profile the call was reviewed under (a permission ask): the card's wording follows it. */
  profile?: "request-approval" | "approve-for-me" | "full-access";
  /** The command text, or the tool key of the write or read. */
  command: string;
  /** A write's or read's target path. */
  path?: string;
  rule: string | null;
  reason: string;
  mode: "auto" | "sandbox";
}

/**
 * Which layer refused a network host (network ask spec §4.1): the device's own policy, the org's
 * egress, a private or local address, or unknown; `private`: a private address a device with an
 * owner asks about (its port is 0 when the request named none).
 */
export type NetworkBlockedLayer = "device" | "org" | "address" | "unknown" | "private";

/** One stored image of a call's result (`tool_result.media`): a `read` attachment of the conversation. */
export interface ToolResultImage {
  attachmentId: string;
  name: string;
  mediaType: string;
  size: number;
}

/** `tool_result.view` (kernel `ToolViewSchema`): display only. */
export type ToolView =
  | {
      kind: "command";
      description?: string;
      exitCode: number | null;
      timedOut: boolean;
      /** Half-open UTF-16 range of formatted output in the original tool_result.content. */
      preview?: { start: number; end: number };
    }
  | {
      kind: "edit";
      path: string;
      created: boolean;
      added: number;
      removed: number;
      truncated: boolean;
      hunks: {
        oldStart: number;
        newStart: number;
        lines: { kind: "ctx" | "add" | "del"; text: string }[];
      }[];
    }
  | { kind: "read"; path: string; fromLine?: number; toLine?: number }
  /** `Edit` / `Write` refused by the read-before-write check: a neutral outcome, not a failure. */
  | { kind: "guard"; reason: "not_read" | "modified" }
  /** A call to a tool the step did not load: expected behaviour, a neutral notice, not a failure. */
  | { kind: "not_loaded" }
  /**
   * A background `Bash` start the kernel sent but could not confirm: the row reads reconciling, not
   * failed, until the task is confirmed running or ends (the model still got an error).
   */
  | { kind: "launch_unconfirmed"; taskId: string }
  /**
   * A `Platform` operation whose result the run's person reads once, by call (the initial
   * password, the invitation link): the web draws the reveal under the tool row.
   */
  | { kind: "reveal"; reveal: "initial_password" | "invitation_link" }
  /**
   * A `Platform` operation's link card (platform web parity spec §4.4, §6): the decision waits for
   * the person on a web page (`link`, a relative path) or an OAuth connect (`connect`).
   */
  | { kind: "handoff"; title: { zh: string; en: string }; target: HandoffTarget };

/** Where a handoff card's one button goes: a relative web path, or a connector's OAuth connect. */
export type HandoffTarget =
  | { type: "link"; url: string }
  | { type: "connect"; connectorId: string };

/** A step's icon (kernel `ToolIcon`): a named design icon, or a catalog item's icon. */
export type ToolIcon =
  | {
      kind: "name";
      name:
        | "terminal"
        | "file-text"
        | "square-pen"
        | "search"
        | "globe"
        | "skills"
        | "agent"
        | "list-checks"
        | "connector"
        | "extension";
    }
  | { kind: "catalog"; itemId: string };

/** Display metadata of a tool (kernel `ToolInfo`). */
export interface ToolInfo {
  key: string;
  title: string | null;
  kind: "command" | "read" | "edit" | "search" | "connector" | "meta" | "task" | "tool";
  icon: ToolIcon;
  /** True exactly for the builtin tools that run in the conversation's sandbox. */
  sandbox: boolean;
  keyArgs: string[];
  /** How the tool's input is previewed while it streams (kernel `ToolSpec.inputView`), or null. */
  inputView:
    | { kind: "file_write"; path: string; content: string }
    | { kind: "file_edit"; path: string; old: string; new: string }
    | { kind: "command"; command: string; description?: string }
    | { kind: "text"; field: string }
    | null;
  /** A connector or extension tool's local name (`mcp__crm__delete` -> `delete`); else null. */
  tool: string | null;
  source:
    | { kind: "builtin" }
    | { kind: "extension"; name: string; displayName: { zh: string; en: string } }
    | { kind: "connector"; id: string; name: string }
    | { kind: "unknown" };
}

/** One page of an archived tool output (kernel paginates by character; `next` is the next offset, or null at the end). */
export interface OutputPage {
  id: string;
  text: string;
  offset: number;
  totalChars: number;
  next: number | null;
}

/** Maximum number of archived output pages the web fetches (at most 200k characters per page); beyond this only the fetched portion is shown. */
export const OUTPUT_MAX_PAGES = 5;
