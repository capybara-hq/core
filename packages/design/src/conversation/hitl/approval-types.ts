import type { ReactNode } from "react";
import type { AvatarValue } from "../../display/avatar";
import type { PersonLike } from "../../display/person-name";

export type ApprovalScope = "once" | "session" | "always";

export type ApprovalState =
  | { kind: "pending"; busy?: boolean }
  | {
      kind: "decided";
      /** `skipped`: the person sent a message instead of answering (network asks only). */
      decision: "approved" | "denied" | "expired" | "cancelled" | "skipped";
      /** A string stays plain text (such as "you" or "system"); a person is drawn as a PersonName. */
      who: string | PersonLike;
      when: string;
      scope?: ApprovalScope;
      reason?: string;
      /** A network ask: the hosts the decision covers (the checked ones when approved). */
      hosts?: string[];
    };

/** A network ask (network ask spec §6.5): a command on a device was refused these hosts. */
export type NetworkAsk = {
  /** The device-layer hosts asked for (model-controlled: drawn as code, never markup). */
  hosts: string[];
  /**
   * The refused command (model-controlled), previewed before approval;
   * empty: no command block (a device service's ask with no known page).
   */
  command: string;
  /** The detail explicitly supplied an empty shell command, not a service URL. */
  emptyCommand?: true;
  /** Reset expansion when a refreshed review replaces the previous evidence. */
  reviewId?: string | undefined;
  incomplete?: boolean;
  /** The command's description (model-controlled), when it had one. */
  description?: string;
  /** When an "always" (add to the device's list) takes effect; its hint under the button. */
  appliesAt?: "next-command" | "next-use" | "files-reset";
  /**
   * A title in place of the default question (plain text, already in the UI's language): a device
   * service's ask names what asked ("The agent's browser wants to reach …").
   */
  title?: string;
  /** A body line in place of the default "this command was blocked" line (plain text); "": none. */
  body?: string;
  /**
   * `private`: private network addresses a device with an owner reaches only once allowed (device
   * model simplification design §5.2). The card asks to allow them on this device, offers only
   * "Allow on this device" (`always`, remembered on the device) and "Deny", lists the addresses as
   * they were requested (no registrable domain, no checkboxes: the decision covers them all) and
   * reads "Allowed on this device" once allowed there.
   * `private-command`: the title names the exact destination and the caller supplies the
   * permitted scopes and their hints. A single host needs no second copy below the command.
   */
  variant?: "private" | "private-command";
};

/**
 * A command review ask (auto mode spec §5.4): the run waits for the device owner to allow a shell
 * command, or a file write outside the workspace, before it runs. The command is model-controlled:
 * drawn as code, never markup, and previewed before approval.
 */
export type CommandAsk = {
  /**
   * A shell command (`Bash`), a file write outside the scope (`Write` / `Edit`) or a file read
   * outside it (`Read`).
   */
  kind: "command" | "write" | "read";
  /** The command text, or the tool key of the write or read. */
  command: string;
  /** A write's or read's target path. */
  path?: string;
  /** The review's reason: why this command is held (the kernel's English, model-facing text). */
  reason: string;
  /**
   * What the person is asked, worded in the UI's language from the ask's structured facts: shown
   * in place of {@link reason} when given.
   */
  lead?: string;
  /** Detail text under the lead (the review's own reason where it adds what the lead cannot). */
  detail?: string;
  /**
   * `conversation`: an approval lasts for the conversation, not one call (a directory on a device
   * with an owner); allowed, the decided line says so.
   */
  directoryScope?: "conversation";
};

/** One secret field of a secure input request; `path` identifies it, label and description come from the target's schema. */
export type SecureInputField = {
  path: string;
  label: string;
  description?: string | undefined;
  multiline: boolean;
  error?: string | undefined;
  value: string;
  onChange(v: string): void;
};

/** One fact of a pending approval: a label and its values (one per line). */
export type ApprovalFact = { label: string; values: string[] };

export type ApprovalBlockProps = {
  /** The tool as people read it: "<connector>: <title>", or the source and localized name. */
  tool: string;
  /** The model-visible tool key, always shown: a title is unreviewed display text. */
  toolKey: string;
  /** What the call does, in one sentence, rendered by the kernel; shown above the input. */
  summary?: string;
  /** The whole tool input. Every property is shown. */
  input: Record<string, unknown>;
  /** The tool's key arguments: shown first, in this order. */
  keyArgs?: string[];
  /** The scopes the request allows; one approve button each, the first is the primary one. */
  scopes: ApprovalScope[];
  /** Verified text from the single pending external request. */
  externalReview?: { id: string; text: string };
  local?: {
    title: string;
    status?: ReactNode;
    avatar?: AvatarValue | undefined;
    place?: string | undefined;
    /** Server-recorded local-agents target, never inferred from tool text or label. */
    targetKey?: string | undefined;
    projectPath?: string | undefined;
    missing?: readonly string[] | undefined;
    expanded: boolean;
    onExpand(): void;
  };
  /** An explicit set of actions when the caller owns the decision vocabulary and IDs.
   * No implicit scope or free-text rejection can be submitted in this case. */
  actions?: readonly {
    id: string;
    label: string;
    kind: "once" | "turn" | "session" | "other" | "reject";
    deny?: boolean;
    disabled?: boolean;
    onSelect(): void;
  }[];
  /** Exact result label for decisions with caller-defined options. */
  resultLabel?: string;
  /** An answer arrived before the specific decision was known. */
  awaitingResult?: boolean;
  /** Button labels per scope in place of the defaults (a network ask has its own). */
  scopeLabels?: Partial<Record<ApprovalScope, string>>;
  /** A small line under a scope's button saying what it means. */
  scopeHints?: Partial<Record<ApprovalScope, string>>;
  /** The rule that asked (shown on the right of the actions). */
  policy?: string;
  /**
   * A network ask instead of a tool call: the head names the hosts, the body the command, and
   * with more than one host each has a checkbox (all checked); `tool`, `toolKey` and `input` are
   * not shown.
   */
  network?: NetworkAsk;
  /**
   * A command review ask instead of a tool call: the head is the question, the body the review's
   * reason and the held command (a write: its path); `input` is not shown. The offered `scopes`
   * decide the buttons — a classifier ask offers `once` only.
   */
  command?: CommandAsk;
  state: ApprovalState;
  /**
   * A secure input request instead of a tool call (§6.16.11): the person types secret fields (an
   * API key) and the agent never sees the values. The head names the `target`; the body is the
   * note and the fields; the actions are Submit and Cancel. `tool`, `toolKey` and `input` are not
   * shown. Decided, it reads "Submitted" / "Cancelled" (`decision` approved / denied).
   */
  secureInput?: {
    /** What the entered values are saved to ("Anthropic: deployment config"). */
    target: string;
    fields: SecureInputField[];
    onSubmit(): void;
    onCancel(): void;
    /** Submit stays disabled besides while a field is empty (a value over its limit). */
    submitDisabled?: boolean;
  };
  /**
   * The file the call takes in place of an upload (name, size, the sha256 the approval binds, an
   * image's WebP data URL): a row above the actions so the person sees what they approve.
   */
  file?: { name: string; size: number; sha256: string; thumbnail?: string | undefined };
  /** `hosts`: a network ask's checked hosts (every host when it has one). */
  onApprove?(scope: ApprovalScope, hosts?: string[]): void;
  onDeny?(reason?: string): void;
  /** Start in the deny form with this reason (a restored draft). */
  defaultDeny?: { reason: string };
  /**
   * The requester's own words for the call, the pending card's leading statement (plain text,
   * never clipped); `label` attributes them (default: the design i18n's "Agent's reason").
   */
  reason?: { text: string; label?: string };
  /** Where the call runs: one small line above the command (middle-truncated, full on hover). */
  workingRoot?: string;
  /** Facts about what approving grants, as a compact list above the input; values never clipped. */
  facts?: ApprovalFact[];
  /** Further small notes under the actions (each one line of plain text). */
  notes?: string[];
  /** A short phrase of what was crossed, added to the decided line after the word. */
  decidedNote?: string;
};

/** What {@link ApprovalFileRow} shows of the file an approval takes. */
export type ApprovalFile = NonNullable<ApprovalBlockProps["file"]>;

export const SCOPE_LABEL = {
  once: "hitl.approve",
  session: "hitl.approveSession",
  always: "hitl.approveAlways",
} as const;
