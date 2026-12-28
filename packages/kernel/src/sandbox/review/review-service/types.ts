import type {
  HookParentScope,
  Logger,
  ModelRequest,
  PermissionProfile,
  SiteAccessAction,
} from "@capybara-hq/plugin-sdk";
import type { ModelRef } from "../../../agents/definition.js";
import type { ConversationKindForHooks } from "../../../runtime/hook-calls.js";
import { generateImagePaths } from "../../../tools/builtins/image/paths.js";
import type { PermissionCandidate, PermissionCrossingKind } from "../../permission-call-types.js";
import type {
  ReviewClassifierDeps,
  ReviewClassifierInput,
  RunClassifierArgs,
} from "../classifier.js";
import type { PermissionApprover } from "../permission-candidate.js";
import { reviewWrite } from "../rules.js";
import type { ReviewFacts, RuleHit, RuleOutcome } from "../types.js";

/**
 * The rule asks about reach, not consent: a write or a link outside the workspace. On the managed
 * route the enforced scope and a proposed expansion decide them.
 */
export const SCOPE_ASK_RULES: ReadonlySet<string> = new Set([
  "ask.outside-write",
  "ask.outside-link",
]);

/** The consent a file read keeps: reading a credential file or SSH keys. */
export const CREDENTIAL_READ_RULES: ReadonlySet<string> = new Set(["ask.secret-file", "ask.ssh"]);

/**
 * Every ask about an escalation keeps its statement first: an ask the review model made, or one
 * the review fell back to (failed, unparseable, truncated), adds its own reason after it.
 */
export const withEscalation = (statement: string, reason: string): string =>
  reason === statement ? statement : `${statement} Review: ${reason}`;

/** What an ask about a proposed expansion tells the person. */
export const EXPANSION_ASK_REASON =
  "Approve the exact proposed directory and host access for this call. File-only grants are not supported: directory approval covers its descendants; otherwise choose an in-project path.";

/** One review outcome, recorded on the tool call (auto mode spec §5.4). */
export interface ReviewVerdict {
  decision: "allow" | "ask" | "deny";
  by: "rule" | "classifier";
  /** English, model- and person-readable. */
  reason: string;
  /** The rule the decision came from, or null for a classifier decision. */
  rule: string | null;
  /**
   * The crossing a Full access allow granted by itself (approval-only profiles design): the
   * candidate's kind, or `sensitive` when it skipped a sensitive-command consent; also `sensitive`
   * when the review model allowed a sensitive command. Absent otherwise.
   */
  crossing?: PermissionCrossingKind;
  /**
   * Who decided the permission review of a call with a candidate: the person, the review model
   * or nobody (Full access). Absent outside the permission review.
   */
  approver?: PermissionApprover;
  approvalReason?: "delegation_required";
  /** The sensitive-command consents (rule ids) a Full access allow skipped. */
  sensitive?: string[];
}

/** What the pipeline knows about one tool call it reviews. */
export interface ReviewInput {
  permissionProfile?: PermissionProfile;
  permissionCandidate?: PermissionCandidate;
  ownerDevice?: boolean;
  delegated?: boolean;
  taskApproval?: boolean;
  /**
   * A restricted `Bash` call on a device and org whose ceiling allows running outside the sandbox:
   * a refusal of its outside reach tells the model it may retry with `sandbox: "escalated"`.
   */
  escalationAvailable?: boolean;
  orgId: string;
  /**
   * The root conversation of the run's tree: where the person's messages (the classifier's bounded
   * input), the session grants and the review's usage event live. A sub-agent's call reviews against
   * the root, so a person's request is what the classifier sees at any depth.
   */
  conversationId: string;
  runId: string;
  accountId: string;
  /** `Bash` / `Write` / `Edit` / `GenerateImage` with `file_path`; others are not reviewed. */
  toolKey: string;
  /** The validated tool input (the command for `Bash`, the path for a file write). */
  input: unknown;
  mode: "auto" | "sandbox";
  /**
   * The conversation's working root: the device's workspace root, or the bound project's root
   * (project root spec §4.3). Commands start here and a write inside it needs no ask. Absent: no
   * device is bound, so the tool fails on its own and there is nothing to review.
   */
  workspace?: string | undefined;
  /** The enforced scope's other write roots ({@link ReviewFacts.writeRoots}); absent: none. */
  writeRoots?: readonly string[] | undefined;
  /**
   * The owner's home directory (the machine's, else the device workspace's prefix), never derived
   * from a project root: `~` and the home-level sensitive paths are judged against it. Absent or
   * null: the rules derive it from `workspace`.
   */
  home?: string | null | undefined;
  /**
   * The home prefix of the device's own workspace, judged beside `home` (a project outside every
   * home still protects it). Absent or null: none.
   */
  deviceHome?: string | null | undefined;
  /** Whether a person is present to answer an `ask` (rules may read it; the pipeline decides). */
  attended: boolean;
  /**
   * A device service launch (`ctx.deviceAccess.ensureService`): the absolute entry the command
   * runs, the kernel's own fact ({@link ReviewFacts.serviceEntry}). Absent for every tool call.
   */
  serviceEntry?: string | undefined;
  serviceLaunch?: ReviewFacts["serviceLaunch"];
  /** Hook payload facts (optional: without enough of them no model hook fires). */
  agentId?: string | undefined;
  agentVersion?: number | undefined;
  conversationKind?: ConversationKindForHooks | undefined;
  parent?: HookParentScope | undefined;
  /**
   * A sub-agent's call: the parent run (and its budget window) whose `subagent_tokens_used` the
   * classifier's usage counts on, as the `WebFetch` extraction does.
   */
  parentRunId?: string | undefined;
  budgetRunId?: string | undefined;
}

/** The per-call facts of one review (`review(input & ReviewCall)`). */
export interface ReviewCall {
  /** The tool call's step in its run (the usage event and the hooks). */
  step: number;
  /** The tool call's id (the usage event's idempotency key and the hooks). */
  callId: string;
  /** The run's abort signal: an abort is `ask` (fail closed). */
  signal: AbortSignal;
  /** Called with the resolved target and the final classifier request just before it is sent. */
  beforeSend?: ((target: ModelRef, request: ModelRequest) => Promise<void>) | undefined;
}

/** The tool call, permission profile and review hooks for a device service request. */
export interface DeviceServiceReviewInput {
  orgId: string;
  /** The conversation that asks; the person's messages are read from its root. */
  conversationId: string;
  runId: string;
  step: number;
  callId: string;
  signal: AbortSignal;
  accountId: string;
  agentId: ReviewInput["agentId"];
  agentVersion: ReviewInput["agentVersion"];
  conversationKind: ReviewInput["conversationKind"];
  parent?: ReviewInput["parent"];
  /** A sub-agent asks: its parent run (the classifier's usage counts there, as for any review). */
  parentRunId?: ReviewInput["parentRunId"];
  budgetRunId?: ReviewInput["budgetRunId"];
  /** The effective permission profile of the asking run. */
  profile: PermissionProfile;
  /** Whether a person is present to answer an ask. */
  attended: boolean;
  /** A condition that refuses the request before any approver can allow it. */
  refusal?: string | null;
  /** The device service that asks (`<plugin>.<service>`). */
  service: string;
  beforeSend?: ReviewCall["beforeSend"];
}

export interface LoopbackPortReviewInput extends DeviceServiceReviewInput {
  port: number;
  /** The page the service asked for, or null when none was given. */
  url: string | null;
  /** The port is a well-known local database port. */
  database: boolean;
}

/** One action on an exact origin using the owner's browser session. */
export interface SiteAccessReviewInput extends DeviceServiceReviewInput {
  action: SiteAccessAction;
  origin: string;
  detail: string;
}

export const SITE_ACCESS_ACTION_TEXT: Record<SiteAccessAction, string> = {
  evaluate: "run a script",
  "storage-read": "read site data",
  "storage-clear": "clear site data",
  "permission-grant": "grant clipboard read",
};

/** What a Full access allow of one site action says. */
export const SITE_ACCESS_FULL_ACCESS_REASON =
  "Full access allows this site action for the current call.";

/** What a Full access allow of a loopback port says. */
export const LOOPBACK_FULL_ACCESS_REASON =
  "Full access grants this local port within the device's limits.";

/** Why an unattended run never reaches a local port. */
export const LOOPBACK_UNATTENDED_WHY =
  "this is an unattended run (an automation) where no one can approve a local port";

/** What a refused loopback port request says (the model and the person read it). */
export const loopbackRefusedReason = (port: number, why: string): string =>
  `Reaching port ${port} on this device is not possible here (${why}).`;

/** What a loopback port ask tells the person (and the model, when it is refused). */
export const loopbackAskReason = (port: number, database: boolean): string =>
  `The browser asks to reach port ${port} on this device${database ? " (a local database port)" : ""}.`;

/** The one entry the tool pipeline uses. */
export interface CommandReview {
  review(input: ReviewInput & ReviewCall): Promise<ReviewVerdict>;
  /** A device service's loopback port ask ({@link CommandReviewService.reviewLoopbackPort}). */
  reviewLoopbackPort?(
    input: LoopbackPortReviewInput,
  ): Promise<ReviewVerdict & { approver: PermissionApprover }>;
  /** A browser's request to act on a site using the owner's session. */
  reviewSiteAccess?(
    input: SiteAccessReviewInput,
  ): Promise<ReviewVerdict & { approver: PermissionApprover }>;
}

/** The reasons the service itself answers with (the rule table's own reasons come from its hits). */
export const REVIEW_REASONS = {
  /** The tool is not one the review covers. */
  notReviewed: "This tool call needs no command review.",
  /** Sandbox mode confines file writes to the workspace. */
  sandboxWrite: "Sandbox mode keeps file writes inside the workspace.",
  /** No device is bound: the tool call fails on its own. */
  noDevice: "No device is bound to this conversation; the tool call fails on its own.",
  /** The person allowed this rule class for the conversation. */
  sessionGrant: "Allowed for the rest of this conversation by an earlier approval.",
} as const;

/**
 * The tools the review covers: the shell, and the file tools whose writes may leave the workspace
 * (`GenerateImage` writes its images into the device at `file_path`, reviewed as a `Write`; a call
 * without `file_path` writes nothing there and is not reviewed).
 */
export const REVIEWED_TOOLS: ReadonlySet<string> = new Set([
  "Bash",
  "Write",
  "Edit",
  "GenerateImage",
]);

/** The reviewed tools that write a file at `file_path` (the rest run a shell command). */
export const WRITE_TOOLS: ReadonlySet<string> = new Set(["Write", "Edit", "GenerateImage"]);

/** How many of a conversation tree's latest assistant messages the review reads for its writes. */
export const WRITTEN_EVENTS_READ = 200;

export interface WrittenTreeFacts {
  workspace: string;
  cwd: string;
  home: string | null;
  deviceHome: string | null;
  mode: "auto" | "sandbox";
  attended: boolean;
}

export interface ReviewRuntimeContext {
  log: Logger;
  classifierDeps: ReviewClassifierDeps;
  classifierMapped: (orgId: string) => Promise<boolean>;
  rootConversationOf: (orgId: string, conversationId: string) => Promise<string>;
  grantedRules: (rootConversationId: string) => Promise<Set<string>>;
  writtenInTree: (
    orgId: string,
    rootConversationId: string,
    facts: WrittenTreeFacts,
  ) => Promise<string[]>;
  personMessages: (conversationId: string) => Promise<string>;
}

export const allow = (reason: string, rule: string | null): ReviewVerdict => ({
  decision: "allow",
  by: "rule",
  reason,
  rule,
});

/**
 * The hit that decided `outcome`: the first hit of that rank in rule order (`unsure` stands in for
 * an `ask` the classifier never made). The table's reasons are already English.
 */
export function decidingHit(hits: readonly RuleHit[], outcome: RuleOutcome): RuleHit | undefined {
  const rank = outcome === "ask" ? ["ask", "unsure"] : [outcome];
  for (const r of rank) {
    const hit = hits.find((h) => h.outcome === r);
    if (hit !== undefined) return hit;
  }
  return hits[0];
}

/** The command of a validated `Bash` input, or null when it has none (the tool will refuse it). */
export function commandOf(input: unknown): string | null {
  const command = (input as { command?: unknown } | null)?.command;
  return typeof command === "string" ? command : null;
}

/**
 * The paths a validated write call writes: `Write` / `Edit`'s `file_path`, every path of a
 * `GenerateImage` call ({@link generateImagePaths}: none without `file_path`, the suffixed paths
 * of several images). Empty when there is none (the file tools refuse such an input).
 */
export function writePathsOf(toolKey: string, input: unknown): string[] {
  if (toolKey === "GenerateImage") return generateImagePaths(input);
  const path = (input as { file_path?: unknown } | null)?.file_path;
  return typeof path === "string" ? [path] : [];
}

const OUTCOME_RANK: Record<RuleOutcome, number> = { allow: 0, unsure: 1, ask: 2, deny: 3 };

/**
 * The review of a call that writes several paths: each path reviewed as a `Write`, the worst
 * outcome deciding (deny, then ask, then unsure) over all their hits, so the call is allowed only
 * when every path is and a session grant settles it only when it covers every path's asks.
 */
export function reviewWrites(paths: readonly string[], facts: Parameters<typeof reviewWrite>[1]) {
  const results = paths.map((p) => reviewWrite(p, facts));
  const outcome = results.reduce<RuleOutcome>(
    (worst, r) => (OUTCOME_RANK[r.outcome] > OUTCOME_RANK[worst] ? r.outcome : worst),
    "allow",
  );
  return { outcome, hits: results.flatMap((r) => r.hits) };
}

export function reviewKindOf(toolKey: string, isWrite: boolean): "read" | "write" | "command" {
  if (toolKey === "Read") return "read";
  if (isWrite) return "write";
  return "command";
}

export function buildClassifierCallArgs(
  call: (ReviewInput & ReviewCall) | DeviceServiceReviewInput,
  input: ReviewClassifierInput,
): RunClassifierArgs {
  return {
    orgId: call.orgId,
    conversationId: call.conversationId,
    runId: call.runId,
    step: call.step,
    callId: call.callId,
    signal: call.signal,
    ...(call.parentRunId !== undefined && {
      parentRunId: call.parentRunId,
      ...(call.budgetRunId !== undefined && { budgetRunId: call.budgetRunId }),
    }),
    hookFacts: {
      accountId: call.accountId,
      agentId: call.agentId,
      agentVersion: call.agentVersion,
      conversationKind: call.conversationKind,
      parent: call.parent,
    },
    input,
    beforeSend: call.beforeSend,
  };
}
