import type {
  ConversationSource,
  InputRequired,
  ServiceBlockedHost,
  ToolCallContext,
} from "@capybara-hq/plugin-sdk";
import type { ReviewRecord } from "../../conversations/events.js";
import { siteAccessDetailHash } from "../../device-access/site-access-request.js";
import { type EffectiveConfigs, NEEDS_CONFIG_REASON } from "../../extensions/effective-config.js";
import { PLUGIN_UNLOADED_TOOL_ERROR } from "../../extensions/inflight.js";
import { sha256Hex } from "../../identity/hash.js";
import type { OrgRole } from "../../orgs/roles.js";
import type { AuditEntry } from "../../runtime/hook-calls.js";
import type { WaitingFor } from "../../runtime/loop.js";
import type { LoopbackGrantRow } from "../../sandbox/loopback-grants.js";
import { permissionScopeHash } from "../../sandbox/permission-facts.js";
import type { ReviewVerdict } from "../../sandbox/review/index.js";
import type { ApprovalRecord } from "../approvals.service.js";
import { BUILTIN } from "../builtin-names.js";
import { generateImagePaths } from "../builtins/image/paths.js";
import { type CallScope, mergeServiceHosts } from "../call-scope.js";
import { canonicalJson } from "../canonical-json.js";
import type { OrgToolPolicyRevision as OrgAskRevision } from "../org-tool-policies.js";
import { type OrgToolSwitches, toolTurnedOffReason } from "../org-tool-switches.js";
import type { QuestionCarried, QuestionRecord } from "../questions.service.js";
import type { ResolvedTool } from "../registry.js";
import {
  APPROVAL_CANCELLED_TEXT,
  approvalDeniedText,
  approvalExpiredText,
  commandDeclinedText,
  type ReviewKind,
  unavailableText,
} from "./messages.js";
import type {
  AskDecidedEvent,
  Authorization,
  ExecOutcome,
  ExtensionCallGate,
  PipelineDeps,
  ProfileStepOutcome,
  ReviewOutcome,
  ServiceBlocked,
  SiteRerun,
  ToolStepContext,
} from "./types.js";

export const sameOrgAsk = (
  a: readonly OrgAskRevision[] | undefined,
  b: readonly OrgAskRevision[] | undefined,
): boolean => canonicalJson(a ?? []) === canonicalJson(b ?? []);

/** Review usage and hooks retain the same tree ancestry on both review routes. */
export function reviewParentOf(parent: ToolStepContext["parent"]) {
  if (parent === undefined) return {};
  return {
    parentRunId: parent.runId,
    ...(parent.budgetRunId !== undefined && { budgetRunId: parent.budgetRunId }),
    parent: {
      conversationId: parent.conversationId,
      runId: parent.runId,
      callId: parent.callId,
    },
  };
}

export function resolvedPermissionInputHash(input: unknown, outsideSubject?: string): string {
  return permissionScopeHash(outsideSubject === undefined ? input : { input, outsideSubject });
}

/**
 * The tools the command review covers (auto mode spec §5.1): the shell and the file tools whose
 * writes may leave the workspace, and `GenerateImage` when it writes its images into the device
 * (`file_path`; image generation spec §5.3, reviewed as a `Write`). Any other tool call is not
 * reviewed (the review service answers `allow` for it too; the pipeline skips the facts read).
 */
export const REVIEWED_TOOL_KEYS: ReadonlySet<string> = new Set([
  "Bash",
  "Write",
  "Edit",
  "GenerateImage",
]);

/** Whether the review covers this call ({@link REVIEWED_TOOL_KEYS}; `GenerateImage` with a path). */
export const isReviewedCall = (toolKey: string, input: unknown): boolean =>
  REVIEWED_TOOL_KEYS.has(toolKey) &&
  (toolKey !== "GenerateImage" || generateImagePaths(input).length > 0);

/** A string field of a validated tool input, or "" (never another type). */
export const textField = (input: unknown, field: string): string => {
  const v = (input as Record<string, unknown> | null)?.[field];
  return typeof v === "string" ? v : "";
};

/** The paths a reviewed write writes: `file_path`, or every path of a `GenerateImage` call. */
export const writePathsOf = (toolKey: string, input: unknown): string[] =>
  toolKey === "GenerateImage" ? generateImagePaths(input) : [textField(input, "file_path")];

/**
 * The managed builtins whose review depends on the device's facts (a proposed reach or a
 * sensitive command): their first call starts the device before it is reviewed. The others start
 * it only when they run (a Skill without scripts never does).
 */
export const REVIEWED_ON_FACTS: ReadonlySet<string> = new Set([
  BUILTIN.Bash,
  BUILTIN.Read,
  BUILTIN.Write,
  BUILTIN.Edit,
  BUILTIN.GenerateImage,
]);

/** The refusals of a permission review that end the call (fail closed), not the run. */
export const FAIL_CLOSED_CODES: ReadonlySet<string> = new Set([
  "forbidden",
  "conflict",
  "conversation.not_found",
  "device.unavailable",
]);

/** The builtins whose device entry is the managed operation route. */
export const MANAGED_OPERATION_TOOLS: ReadonlySet<string> = new Set([
  BUILTIN.Bash,
  BUILTIN.Read,
  BUILTIN.Write,
  BUILTIN.Edit,
  BUILTIN.Glob,
  BUILTIN.Grep,
  BUILTIN.Deliver,
  BUILTIN.FetchAttachment,
  BUILTIN.Skill,
  BUILTIN.GenerateImage,
]);

/**
 * Whether a managed builtin's call enters the device: every call of the device tools, a
 * `GenerateImage` call only with `file_path` (one without writes nothing into the device, so it
 * takes neither the device-owner guard nor the permission review: image generation spec §5.3),
 * and a `Read` only with `file_path` (a `file_id` read comes from the object store: vision-read
 * design §1.1).
 */
export const entersDevice = (toolKey: string, input: unknown): boolean => {
  if (toolKey === BUILTIN.Read) {
    return typeof (input as { file_path?: unknown } | null)?.file_path === "string";
  }
  return toolKey !== BUILTIN.GenerateImage || generateImagePaths(input).length > 0;
};

/**
 * Whether this call takes the managed route's permission review: a managed builtin once
 * activated ({@link MANAGED_OPERATION_TOOLS}) whose call enters the device ({@link entersDevice}).
 */
export function isOperationScoped(
  deps: Pick<PipelineDeps, "permissionOperations">,
  tool: ResolvedTool,
  input: unknown,
): boolean {
  return (
    tool.source.kind === "builtin" &&
    deps.permissionOperations?.has(tool.key) === true &&
    entersDevice(tool.key, input)
  );
}

/**
 * What the review holds, for the texts and the ask's detail: a shell command, a file read (a read
 * tool's crossing asks to read, never to write) or a file write.
 */
export function reviewKindOf(toolKey: string): ReviewKind {
  if (toolKey === BUILTIN.Bash) return "command";
  if (toolKey === BUILTIN.Read || toolKey === BUILTIN.Glob || toolKey === BUILTIN.Grep) {
    return "read";
  }
  return "write";
}

/**
 * The working root a reviewed call carries to its tool: a project root only. In free mode the
 * reviewed root is the recorded workspace, which may be stale; the tool then maps it to the held
 * instance's own workspace as it always has.
 */
export const carriedRoot = (facts: {
  workspace: string | undefined;
  workingRoot: string | undefined;
}): string | undefined =>
  facts.workingRoot !== undefined && facts.workingRoot !== facts.workspace
    ? facts.workingRoot
    : undefined;

/** The review record of an allowed call. */
export const allowRecord = (v: ReviewVerdict): ReviewRecord => ({
  decision: "allow",
  by: v.by,
  rule: v.rule,
  reason: v.reason,
});

/** The review record of a denied call (the rule table's, the classifier's or a person's). */
export const denyRecord = (
  by: ReviewRecord["by"],
  rule: string | null,
  reason: string,
): ReviewRecord => ({
  decision: "deny",
  by,
  rule,
  reason,
});

/**
 * The binding of an automatic decision (R2): the first 16 hex chars of the sha256 of the policy
 * key, the definition and the raw input, as an approval binds them.
 */
export const askBindingHash = (policyKey: string, specHash: string, rawInput: unknown): string =>
  sha256Hex(canonicalJson([policyKey, specHash, rawInput ?? {}])).slice(0, 16);

/** The profile step's outcome from a recorded automatic decision. */
export const askDecisionOf = (event: AskDecidedEvent): ProfileStepOutcome => {
  const p = event.payload;
  if (p.outcome === "deny") return { kind: "deny", reason: p.reason };
  return {
    kind: "allow",
    decision: {
      source: p.decisionSource,
      revision: p.profileRevision,
      seq: event.seq,
      ...(p.fileSha256 !== undefined && { fileSha256: p.fileSha256 }),
    },
  };
};

/**
 * `device.private_host_accessed` rows of one call: one per host its report says it reached on a
 * device with an owner (the call is the operation).
 */
export function privateAccessAudits(
  ctx: Pick<ToolStepContext, "accountId" | "orgId" | "conversationId" | "runId">,
  callId: string,
  deviceId: string,
  hosts: readonly string[],
): AuditEntry[] {
  return [...new Set(hosts)].sort().map((host) => ({
    actorAccountId: ctx.accountId,
    orgId: ctx.orgId,
    action: "device.private_host_accessed",
    target: deviceId,
    detail: { deviceId, host, conversationId: ctx.conversationId, runId: ctx.runId, callId },
  }));
}

export const approvalAuthorization = (a: ApprovalRecord): Authorization => ({
  approvalId: a.id,
  approvedByAccountId: a.decidedBy,
  scope: a.scope,
});

/**
 * Idempotency keys for pipeline events. When a call is re-invoked after requesting user input,
 * attempts >= 2 include the attempt suffix on the started event.
 */
export const idem = {
  started: (runId: string, callId: string, attempt = 1) =>
    attempt === 1
      ? `tool_started:${runId}:${callId}`
      : `tool_started:${runId}:${callId}:${attempt}`,
  result: (runId: string, callId: string) => `tool_result:${runId}:${callId}`,
  connection: (runId: string, callId: string) => `connection_required:${runId}:${callId}`,
  hookDenied: (runId: string, callId: string) => `hook_denied:${runId}:${callId}`,
};

/**
 * `ToolCallContext.idempotencyKey`: one logical call's key (a call id is unique only within its
 * run), the same for every `InputRequired` round of the call.
 */
export const toolIdempotencyKey = (conversationId: string, runId: string, callId: string): string =>
  sha256Hex(`capybara:tool-call:${conversationId}:${runId}:${callId}`);

/**
 * The SDK context fields of an extension tool's call (memory plugin spec §6.2: `accountId` stays
 * the trigger account), shared by the pipeline's handler call and a watched wait's watcher call
 * (browser long waits spec §5.3), so a watcher sees the call exactly as its handler did.
 */
export function extensionCallContext(f: {
  orgId: string;
  accountId: string;
  agentId: string;
  conversationId: string;
  rootConversationId: string;
  runId: string;
  callId: string;
  source: ConversationSource;
  ownerAccountId: string;
  role: OrgRole;
}): Omit<ToolCallContext, "signal" | "resume" | "config"> & {
  idempotencyKey: string;
  source: ConversationSource;
  ownerAccountId: string;
  role: OrgRole;
} {
  return {
    orgId: f.orgId,
    accountId: f.accountId,
    agentId: f.agentId,
    conversationId: f.conversationId,
    rootConversationId: f.rootConversationId,
    callId: f.callId,
    idempotencyKey: toolIdempotencyKey(f.conversationId, f.runId, f.callId),
    source: f.source,
    ownerAccountId: f.ownerAccountId,
    role: f.role,
  };
}

/**
 * The pre-call gate of an extension tool's call, one function for the pipeline's handler call and
 * a watched wait's watcher call (browser long waits spec §5.3, R17): the org's single-tool switch
 * not off, the extension loaded on this replica and its effective config for the org valid
 * (`needsConfig` otherwise), and the extension still enabled in the org after tool resolution.
 */
export async function extensionCallGate(
  deps: {
    switches: Pick<OrgToolSwitches, "isToolOff">;
    effective: Pick<EffectiveConfigs, "get">;
  },
  orgId: string,
  toolKey: string,
  source: { plugin: string; name: string },
  opts: { checkEnabled: (orgId: string, plugin: string) => Promise<boolean> },
): Promise<ExtensionCallGate> {
  if (!(await opts.checkEnabled(orgId, source.plugin))) {
    return {
      ok: false,
      message: unavailableText(toolKey, "its plugin is not enabled in this organization"),
      transient: false,
    };
  }
  // Turned off in the org since the step resolved its tools (spec A §7).
  if (await deps.switches.isToolOff(orgId, source.plugin, source.name)) {
    return { ok: false, message: `${toolTurnedOffReason(toolKey)}.`, transient: false };
  }
  const effective = await deps.effective.get(orgId, source.plugin);
  if (!effective.ok) {
    // Unloaded or disabled since the step resolved its tools: the documented unloaded error.
    if (effective.notRunning) {
      return { ok: false, message: PLUGIN_UNLOADED_TOOL_ERROR, transient: true };
    }
    return {
      ok: false,
      message: unavailableText(toolKey, NEEDS_CONFIG_REASON),
      transient: false,
    };
  }
  return { ok: true, config: effective.config };
}

export const errName = (e: unknown): string =>
  e instanceof Error && typeof e.name === "string" && e.name !== "" ? e.name : "Error";

export const isInputRequired = (v: unknown): v is InputRequired =>
  typeof v === "object" && v !== null && (v as { kind?: unknown }).kind === "input_required";

/**
 * The outcome with what the call's scope collected: the hosts a device service reported refused
 * and the review record of a device service launch; unchanged when nothing was reported.
 */
export function withBlocked<
  O extends Extract<ExecOutcome, { kind: "result" | "error" | "input_required" }>,
>(outcome: O, scope: CallScope | undefined): O;
export function withBlocked(outcome: ExecOutcome, scope: CallScope | undefined): ExecOutcome;
export function withBlocked(outcome: ExecOutcome, scope: CallScope | undefined): ExecOutcome {
  if (outcome.kind === "connection_required") return outcome;
  const blocked = scope?.blocked;
  const review = scope?.review ?? null;
  const blockedPayload =
    blocked != null && blocked.hosts.size > 0
      ? {
          deviceId: blocked.deviceId,
          hosts: [...blocked.hosts].map(([host, layer]) => ({ host, layer })),
          url: blocked.url,
          ...(blocked.privateDestination && { privateDestination: blocked.privateDestination }),
          ...(blocked.loopback !== null && { loopback: { ...blocked.loopback } }),
        }
      : undefined;
  return {
    ...outcome,
    ...(blockedPayload !== undefined && { blocked: blockedPayload }),
    // A device service launch's review (ctx.deviceAccess), recorded with the call's result.
    ...(review !== null && { review }),
    ...((outcome.kind === "result" || outcome.kind === "error") &&
      scope?.siteAccess != null && { siteAccess: scope.siteAccess }),
  };
}

/** A well-formed loopback refusal ({@link ServiceBlocked.loopback}); a malformed one is dropped. */
export function validLoopback(l: unknown): ServiceBlocked["loopback"] {
  const v = l as ServiceBlocked["loopback"] | null | undefined;
  if (
    v == null ||
    typeof v.serviceId !== "string" ||
    typeof v.host !== "string" ||
    !Number.isInteger(v.port) ||
    v.port < 1 ||
    v.port > 65535
  ) {
    return undefined;
  }
  return { serviceId: v.serviceId, host: v.host, port: v.port };
}

/** The well-formed entries of a refused-host list ({@link ServiceBlocked.hosts}). */
export function validServiceHosts(hosts: unknown): ServiceBlockedHost[] {
  if (!Array.isArray(hosts)) return [];
  return hosts.filter(
    (h): h is ServiceBlockedHost =>
      typeof h === "object" &&
      h !== null &&
      typeof (h as ServiceBlockedHost).host === "string" &&
      (h as ServiceBlockedHost).host !== "" &&
      ["device", "org", "address", "unknown"].includes((h as ServiceBlockedHost).layer),
  );
}

/**
 * Two refused-host reports of one call as one: the hosts of both (a host in both keeps the more
 * restrictive layer), the later device and page. A malformed host entry (a record written by
 * another kernel version) is dropped.
 */
export function mergeBlocked(a: ServiceBlocked | undefined, b: ServiceBlocked): ServiceBlocked {
  const loopback = validLoopback(b.loopback) ?? validLoopback(a?.loopback);
  let privateDestination = b.privateDestination;
  if (!privateDestination && a?.privateDestination && a.deviceId === b.deviceId) {
    privateDestination = a.privateDestination;
  }
  return {
    deviceId: b.deviceId ?? a?.deviceId ?? null,
    hosts: mergeServiceHosts(validServiceHosts(a?.hosts), validServiceHosts(b.hosts)),
    url: b.url ?? a?.url ?? null,
    ...(privateDestination !== undefined && { privateDestination }),
    ...(loopback !== undefined && { loopback }),
  };
}

/**
 * What a call's earlier input rounds carried for its result ({@link QuestionCarried}): the latest
 * launch review, and every refused host (the latest device and page) in one report.
 */
export function carriedOf(rounds: readonly QuestionRecord[]): QuestionCarried {
  let review: ReviewRecord | undefined;
  let blocked: ServiceBlocked | undefined;
  for (const r of rounds) {
    if (r.carried?.review !== undefined) review = r.carried.review;
    const b = r.carried?.blocked;
    if (b !== undefined) blocked = mergeBlocked(blocked, b);
  }
  return {
    ...(review !== undefined && { review }),
    ...(blocked !== undefined && { blocked }),
  };
}

/**
 * The outcome with what earlier input rounds carried: their launch review when this round
 * reviewed none, their refused hosts merged before this round's.
 */
export function withCarried(outcome: ExecOutcome, carried: QuestionCarried): ExecOutcome {
  if (outcome.kind === "connection_required") return outcome;
  if (carried.review === undefined && carried.blocked === undefined) return outcome;
  let blocked: ServiceBlocked | undefined;
  if (carried.blocked === undefined) {
    blocked = outcome.blocked;
  } else if (outcome.blocked === undefined) {
    blocked = carried.blocked;
  } else {
    blocked = mergeBlocked(carried.blocked, outcome.blocked);
  }
  const review = outcome.review ?? carried.review;
  return {
    ...outcome,
    ...(blocked !== undefined && { blocked }),
    ...(review !== undefined && { review }),
  };
}

/**
 * A pre-cutover worker could retry an approved public service call. Follow only an
 * existing start event. This marker cannot advance input rounds or authorize dispatch.
 */
export function historicalPublicRetryAfter(ask: ApprovalRecord | null): number | null {
  const d = ask?.detail;
  return ask?.status === "approved" &&
    ask.scope === "always" &&
    d?.kind === "service" &&
    d.class !== "private" &&
    d.appliesAt === "next-command"
    ? d.attempt
    : null;
}

/** Only a confirmed private Browser decision authorizes another service attempt. */
export function serviceRerunAfter(ask: ApprovalRecord | null): number | null {
  const d = ask?.detail;
  if (ask?.status !== "approved" || d?.kind !== "service") return null;
  if (d.class !== "private" || !d.sessionConfirmed || d.service !== "browser") return null;
  if (ask.scope !== "always" && ask.scope !== "once") return null;
  if (d.appliesAt !== "next-command") return null;
  return d.attempt;
}

/**
 * The attempt of an approved loopback port ask: the call runs again after it whatever became of
 * the grant (the approval is the person's decision; a grant the panel made first, or one that
 * ended since, leaves the re-run to meet the port as it is and report it).
 */
export function loopbackAskRerunAfter(ask: ApprovalRecord | null): number | null {
  const d = ask?.detail;
  return ask?.status === "approved" && d?.kind === "loopback" ? d.attempt : null;
}

export function approvedSiteAsk(ask: ApprovalRecord | null): SiteRerun | null {
  const detail = ask?.detail;
  if (ask?.status !== "approved" || detail?.kind !== "site") return null;
  return {
    attempt: detail.attempt,
    toolSpecHash: detail.toolSpecHash,
    callInputHash: detail.callInputHash,
    deviceId: detail.deviceId,
    approval: {
      action: detail.action,
      origin: detail.origin,
      detailSha256: siteAccessDetailHash(detail.detail),
      source: "human",
    },
  };
}

export const siteReviewIdemKey = (runId: string, callId: string): string =>
  `permission_reviewed:site_access:${runId}:${callId}`;

/** The idempotency key of the `permission_reviewed` event tying a ready-grant rerun to a call. */
export const loopbackReadyRerunIdemKey = (runId: string, callId: string): string =>
  `permission_reviewed:loopback_ready:${runId}:${callId}`;

/**
 * Every attempt after which the call ran again: a device service's approved network ask
 * ({@link serviceRerunAfter}), an approved loopback port ask ({@link loopbackAskRerunAfter}), or
 * the call's live loopback port grant (Full access or the review model granted the port to the
 * attempt that was refused it).
 */
export function rerunPoints(
  ask: ApprovalRecord | null,
  grant: LoopbackGrantRow | null,
  readyRerun: number | null = null,
  site: SiteRerun | null = null,
): Set<number> {
  const points = [
    serviceRerunAfter(ask),
    loopbackAskRerunAfter(ask),
    grant?.attempt ?? null,
    readyRerun,
    site?.attempt ?? null,
  ];
  return new Set(points.filter((p): p is number => p !== null));
}

/** An ask whose approval runs the call again: it belongs to the attempt that asked. */
export const asksPerAttempt = (ask: ApprovalRecord): boolean =>
  ask.detail?.kind === "service" || ask.detail?.kind === "loopback" || ask.detail?.kind === "site";

/** Approval wait duration in hours, rounded to nearest integer (minimum 1). */
export const approvalHours = (a: ApprovalRecord): number =>
  Math.max(
    1,
    Math.round((new Date(a.expiresAt).getTime() - new Date(a.createdAt).getTime()) / 3_600_000),
  );

export const approvalWait = (a: ApprovalRecord): WaitingFor => ({
  kind: "approval",
  id: a.id,
  expiresAt: a.expiresAt,
});

export const inputWait = (q: QuestionRecord): WaitingFor => ({
  kind: "input",
  id: q.id,
  expiresAt: q.expiresAt,
});

/**
 * A decided tool approval other than approved -> the model's text; still pending -> null (wait).
 * A tool approval takes no values (a secure input does), so it never names leaked fields.
 */
export function refusalText(a: ApprovalRecord): string | null {
  switch (a.status) {
    case "denied":
      return approvalDeniedText(a.denyReason);
    case "expired":
      // Use the approval's own wait (creation to expiry), not the current config: it can be hot-reloaded.
      return approvalExpiredText(approvalHours(a));
    case "cancelled":
      return APPROVAL_CANCELLED_TEXT;
    default:
      return null;
  }
}

/**
 * The review record of a command (or write) the person allowed: its scope, and for a shell
 * command the SHA-256 of the text the ask holds in full, so an audit can match record and text.
 */
export function personAllowRecord(ask: ApprovalRecord): ReviewRecord {
  const binding = ask.command?.permissionCandidate?.binding;
  const escalated = ask.command?.permissionCandidate?.scopeKind === "sandbox-escalation";
  return {
    ...(escalated ? { sandbox: "escalated" as const } : {}),
    ...(binding
      ? {
          profile: binding.profile,
          profileRevision: binding.profileRevision,
          scopeRevision: binding.scopeRevision,
          decisionSource: "human" as const,
        }
      : {}),
    decision: "allow",
    by: "person",
    rule: ask.command?.rule ?? null,
    reason: ask.command?.reason ?? "The user allowed this call.",
    ...((ask.scope === "once" || ask.scope === "session") && { scope: ask.scope }),
    ...(ask.command !== null &&
      ask.command.kind === "command" && {
        commandHash: sha256Hex(ask.command.command),
      }),
  };
}

/** The outcome of a call whose `command` approval was already asked (a resume). */
export function settledCommandAsk(ask: ApprovalRecord, toolKey: string): ReviewOutcome {
  const kind = reviewKindOf(toolKey);
  const rule = ask.command?.rule ?? null;
  if (ask.status === "pending") return { kind: "wait", wait: approvalWait(ask) };
  if (ask.status === "approved") {
    return {
      kind: "continue",
      commandAsk: ask,
      review: personAllowRecord(ask),
      workingRoot: ask.command?.workingRoot,
      reviewedAgainst: ask.command?.workingRoot,
    };
  }
  if (ask.status === "denied") {
    const reason = ask.denyReason;
    return {
      kind: "result",
      content: commandDeclinedText(reason, kind),
      review: denyRecord("person", rule, reason ?? "The user declined."),
    };
  }
  const text =
    ask.status === "expired" ? approvalExpiredText(approvalHours(ask)) : APPROVAL_CANCELLED_TEXT;
  return { kind: "result", content: text, review: denyRecord("person", rule, text) };
}
