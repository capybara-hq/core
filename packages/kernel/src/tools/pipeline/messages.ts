import type { ToolDisplay } from "@capybara-hq/plugin-sdk";
import { COMMAND_ASK_MAX_CHARS } from "../../conversations/events.js";
import { clipText } from "../../extensions/hooks.js";

// ---- Model-visible texts (English) ----

/** Approval denied without a reason. */
export const APPROVAL_DENIED_TEXT = "The user denied this tool call.";

/**
 * The denied call's result when the approver gave a reason (model-visible, in the log). "An
 * approver": under role escalation an admin, not the requester, decides.
 */
export const approvalDeniedText = (reason: string | null): string =>
  reason === null ? APPROVAL_DENIED_TEXT : `An approver denied this tool call. Reason: ${reason}`;

/** Approval expired (treated as denied). */
export const approvalExpiredText = (hours: number) =>
  `Approval timed out after ${hours}h; treated as denied.`;

/** Run was stopped while waiting for approval. */
export const APPROVAL_CANCELLED_TEXT = "The run was stopped while waiting for approval.";

/** A person field refused on the approval card as leaked, for a call that then did not run. */
export const leakedOnCardText = (path: string): string =>
  `The person's \`${path}\` appeared in the conversation earlier and was refused as leaked; ask them to rotate it.`;

/**
 * A call that ended without running: its text, then the leaked-on-card line per person field the
 * approval card refused as leaked (`detail.leakedFields`), so the agent has the key rotated.
 */
export const withLeakedOnCard = (text: string, leakedFields: readonly string[] | undefined) =>
  leakedFields === undefined || leakedFields.length === 0
    ? text
    : [text, ...leakedFields.map(leakedOnCardText)].join("\n");

/** What the review held: a shell command, a file write, or a file read outside the scope. */
export type ReviewKind = "command" | "write" | "read";

/**
 * The command review's deny text (auto mode spec §5.4, P-D12): the model-visible reason and what it
 * can do instead. `kind` says whether a shell command, a file write or a file read was held.
 */
export const commandDeniedText = (reason: string, kind: ReviewKind): string => {
  if (kind === "write") {
    return `This write is blocked by review: ${reason}. Write it another way or ask the user to allow it.`;
  }
  if (kind === "read") {
    return `This read is blocked by review: ${reason}. Read another file or ask the user to allow it.`;
  }
  return `Command blocked by review: ${reason}. Do the work another way or ask the user to run it.`;
};

/**
 * A command (or write, or read) the review held in an unattended run: no one can answer, so it is a
 * deny at once — no approval, no grant (P-D3); the task run records the held class
 * (`reviewHoldKey`).
 */
export const commandUnattendedText = (reason: string, kind: ReviewKind): string =>
  kind === "command"
    ? `This command needs approval (${reason}), and no one can approve it now; do the work another way or leave it for the person.`
    : `This ${kind} needs approval (${reason}), and no one can approve it now; do it another way or leave it for the person.`;

/**
 * A command longer than the ask ceiling (`COMMAND_ASK_MAX_CHARS`): it cannot be shown for approval,
 * and an approval must bind the whole text, so the call is refused before any approval exists.
 */
export const commandTooLongReason = (chars: number): string =>
  `The command is ${chars} characters long; commands over ${COMMAND_ASK_MAX_CHARS} are too long to review and approve.`;

/** The model-visible result of a command over the ask ceiling (actionable, English). */
export const commandTooLongText = (chars: number): string =>
  `This command is too long to review (${chars} characters; the limit is ${COMMAND_ASK_MAX_CHARS}). Split it into shorter commands; long inline scripts are reviewed as code the review cannot read.`;

const DECLINED_WHAT: Record<ReviewKind, string> = {
  write: "this write",
  read: "this read",
  command: "to run this command",
};

/** The person declined a held command, write or read (P-D12); `reason` is what they said, if any. */
export const commandDeclinedText = (reason: string | null, kind: ReviewKind): string => {
  const what = DECLINED_WHAT[kind];
  return reason === null
    ? `The user declined ${what}. Continue without it or ask the user.`
    : `The user declined ${what}: ${reason}. Continue without it or ask the user.`;
};

/** Run was stopped while waiting for user input. */
export const INPUT_CANCELLED_TEXT = "The run was stopped while waiting for user input.";

/**
 * The result of an `AskUserQuestion` call whose question the user skipped by sending a message
 * (reply-while-question spec §7.1): the message follows in the log as an ordinary user message.
 */
export const QUESTION_SKIPPED_TEXT =
  "The user did not answer this question and sent a message instead; read it below and continue.";

/** The result of any other tool's input request (extension `input_required`, MCP elicitation) skipped by a message. */
export const INPUT_SKIPPED_TEXT =
  "The user did not provide the requested input and sent a message instead; read it below and continue. Call the tool again only if it is still needed.";

/**
 * The result of a watched wait (`InputRequired.watch`) ended by the person's message (browser long
 * waits spec §5.2): ending a wait by writing is not a tool failure.
 */
export const WAIT_SKIPPED_TEXT =
  "The user sent a message while this wait was running, which ended it; read the message below and continue. Call the tool again only if the wait is still needed.";

/** A watched ask over `tools.maxWatchedWaitsPerAccount` (spec §5.2). */
export const TOO_MANY_WATCHED_WAITS_TEXT =
  "Too many waits are running for this user; end one, or finish and let an automation check later.";

/** A tool asked for a watched wait without a registered watcher (spec §5.2). */
export const watchWithoutWatcherText = (key: string): string =>
  `Tool ${key} asked for a watched wait but registers no watcher.`;

/** The same call requested user input too many times in a row. */
export const TOO_MANY_INPUT_REQUESTS_TEXT = "Tool requested user input too many times.";

/** The run was aborted or hit its deadline before the call started executing. */
export const RUN_STOPPED_TEXT = "The run was stopped before this tool call was executed.";

/**
 * A call with person fields in an unattended run (ruling R6): no person is there to type the
 * values on the card.
 */
export const PERSON_FIELDS_UNATTENDED_TEXT =
  "This write needs the person to enter values on the web; it cannot run unattended.";

/**
 * A call with person fields whose ask would go to a role instead of the person (ruling R5): only the
 * person the run works for may type the values, and they lack the role.
 */
export const PERSON_FIELDS_ROLE_TEXT =
  "This write needs the person you work for to enter values; they lack the role. Ask an admin to do it on the web.";

/**
 * A call only the person may confirm (`CallPolicy.personOnly`: its result is shown once to the
 * run's person) in an unattended run: nobody is there to read it.
 */
export const PERSON_ONLY_UNATTENDED_TEXT =
  "This write shows its result once, on the web, to the person you work for, and no one is there to read it; it cannot run unattended.";

/**
 * A call that changes what the person consents to (`CallPolicy.personDecides`) in an unattended
 * run: only that person decides it, and nobody is there.
 */
export const PERSON_DECIDES_UNATTENDED_TEXT =
  "This write changes what the person you work for consents to, so only they can confirm it, and no one is there; it cannot run unattended. Ask them to make the change on the web.";

/** A call only the person may confirm whose ask would go to a role instead of the person. */
export const PERSON_ONLY_ROLE_TEXT =
  "This write shows its result once to the person you work for, so it runs only for them, and they lack the role. Ask an admin to do it on the web.";

/**
 * The review model declined, under Approve for me, a call whose approval would have gone to the
 * person (profiles govern every approval, R3): nothing ran.
 */
export const toolReviewDeniedText = (reason: string): string =>
  `The review model declined this call for the person (Approve for me): ${reason} Nothing ran. Tell the person what you wanted to do and why; they can do it themselves, or switch this conversation to Request approval and approve it when you call again.`;

/** The reason recorded when Auto runs an approval addressed to the person (R2). */
export const TOOL_AUTO_REASON = "Auto runs approvals addressed to the person without asking.";

/** The person cancelled the secure input request of a call with person fields (R4): nothing ran. */
export const secureInputCancelledText = (id: string): string =>
  `The person cancelled secure input ${id}, so nothing ran. Never ask for the value in the conversation; call the operation again only if the person asks for it.`;

/** A secure input request expired unanswered (R4): nothing ran. */
export const secureInputExpiredText = (id: string, hours: number): string =>
  `Secure input ${id} expired after ${hours} h without the person submitting it, so nothing ran. Call the operation again if it is still needed.`;

/** The run was aborted or hit its deadline while the tool call was running. */
export const RUN_STOPPED_DURING_TEXT =
  "The run was stopped while this tool call was running; its outcome is unknown. Verify before retrying.";

/** Maximum consecutive user-input rounds per tool call. */
export const MAX_INPUT_ROUNDS = 3;

/** Maximum serialized size of `InputRequired.state` in bytes. */
export const MAX_INPUT_STATE_BYTES = 16 * 1024;

/** Maximum time to wait for a connector session close before returning. */
export const CLOSE_WAIT_MS = 5_000;

/** The fixed result of a call whose input request was skipped by a message (spec §7.1). */
export function skippedResult(
  toolKey: string,
  watch = false,
): { content: string; isError: boolean; display: ToolDisplay } {
  if (watch) {
    return {
      content: WAIT_SKIPPED_TEXT,
      isError: false,
      display: { summary: { zh: "等待因新消息结束", en: "Wait ended by your message" } },
    };
  }
  if (toolKey === "AskUserQuestion") {
    return {
      content: QUESTION_SKIPPED_TEXT,
      isError: false,
      display: {
        summary: {
          zh: "用户没有回答，直接发了消息",
          en: "User sent a message instead of answering",
        },
      },
    };
  }
  return {
    content: INPUT_SKIPPED_TEXT,
    isError: true,
    display: {
      summary: { zh: "用户没有提供输入，直接发了消息", en: "User sent a message instead" },
    },
  };
}

export const timeoutText = (key: string, ms: number) =>
  `Tool ${key} timed out after ${ms / 1000}s. The operation may or may not have completed; verify before retrying.`;

/**
 * The timeout of a call whose device was still starting (its instance being created or resumed,
 * or the device service being launched) and that had sent nothing to a device service: its
 * target was not reached. The start was stopped with the call, so a retry starts it again.
 */
export const deviceStartingTimeoutText = (key: string, ms: number) =>
  `Tool ${key} timed out after ${ms / 1000}s while the device was still starting (its sandbox or the device service), before the call sent anything to its target. The start was stopped with the call; a retry starts the device again, and if it times out the same way the tool's time limit is too short for this device's first start: tell the user.`;

export const failedText = (key: string, errName: string) =>
  `Tool ${key} failed (${errName}). The operation may not have completed; check before retrying or try another approach.`;

export const unknownToolText = (name: string, keys: string[], toolSearch: boolean) =>
  `Unknown tool "${name}". Available tools: ${keys.length === 0 ? "(none)" : keys.join(", ")}.` +
  (toolSearch ? " Use ToolSearch to load other tools." : "");

export const unavailableText = (name: string, reason: string) =>
  `Tool "${name}" is unavailable: ${reason}.`;

/** With a per-call policy key (`Platform:<operation>`), the text names it. */
export const deniedText = (key: string, policyKey?: string) =>
  policyKey === undefined || policyKey === key
    ? `Tool ${key} is denied by policy.`
    : `Tool ${key} is denied by policy for ${policyKey}.`;

/** Longest hook reason quoted in {@link hookDeniedText}. */
const HOOK_REASON_MAX = 500;

/**
 * A plugin policy hook denied the call (model-visible). `reason` is the sanitized deny reason, or the
 * generic sentence for a hook error / timeout; truncated to 500 characters.
 */
export const hookDeniedText = (plugin: string, reason: string): string =>
  `Tool call blocked by the "${plugin}" policy hook: ${clipText(reason, HOOK_REASON_MAX)}`;

export const invalidFormText = (key: string, problems: string[]) =>
  `Tool ${key} returned an invalid input form: ${problems.join("; ")}.`;

export const stateTooLargeText = (key: string) =>
  `Tool ${key} returned input state larger than ${MAX_INPUT_STATE_BYTES / 1024} KB.`;

export const personalMissingText = (connectorName: string) =>
  `The user has not connected ${connectorName}. A connect card was shown; ask the user to connect, then retry.`;

/**
 * A connector lacking its org input (`needs_config`, plugin pages spec §5.2.1): `Credentials`
 * throws an org `CredentialMissing` before any credential is presented, so the call never opens.
 */
export const ORG_MISSING_TEXT =
  "This connector needs to be configured by an organization admin before it can be used.";

/** What the model reads when a call allowed without asking cannot run that way any more. */
export const SILENT_REFUSAL_TEXT: Record<
  "reloaded" | "revoked" | "unconfirmed",
  (key: string) => string
> = {
  reloaded: (key) => `Tool ${key} was updated while this call was being prepared; call it again.`,
  revoked: (key) =>
    `Tool ${key} may no longer run without approval: the platform revoked that permission. Call it again to ask for approval.`,
  unconfirmed: (key) =>
    `Tool ${key} could not confirm its permission to run right now; retry the call in a few seconds.`,
};

/**
 * A call that needs reach beyond the working directory on a device whose permission support is
 * not verified: no approval could let admission run it, so nothing is offered.
 */
export const PERMISSION_SUPPORT_UNVERIFIED_TEXT =
  "This call needs access outside the working directory, but this device's permission support is not verified yet, so only paths inside the working directory work now. Keep the call inside the working directory, or retry once the device is ready.";

/** What the model gets when the permission check of its call refused (fail closed). */
export const permissionCheckFailedText = (why: string): string =>
  `The permission check for this call could not be completed (${why.replace(/\.$/, "")}), so it did not run. Retry the call once; if it fails again, ask the user to check the conversation's permission profile or to approve the call again.`;
