import { SITE_ACCESS_ACTIONS } from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { count, ev } from "./common.js";
import { ManagedDevicePathsV1Schema, PermissionContextV2Schema } from "./permission-context.js";

/** The most hosts one network ask (and one `network_blocked` event) lists. */
export const NETWORK_ASK_MAX_HOSTS = 20;
/** The longest host name a network ask or `network_blocked` event carries. */
export const NETWORK_HOST_MAX_CHARS = 255;
/** The most refs one git push ask (and its `approval_requested.git`) lists. */
export const GIT_ASK_MAX_REFS = 20;
/** The longest ref name a git push ask carries. */
export const GIT_REF_MAX_CHARS = 255;
/**
 * The longest `<owner>/<repo>` a git push ask carries (GitHub allows 39 + 100 characters): the
 * grant key `git:push:<owner>/<repo>` retains its 200-character bound.
 */
export const GIT_REPO_MAX_CHARS = 191;
/** The longest deny reason (characters): the decision route's limit and `approval_decided.reason`'s. */
export const APPROVAL_DENY_REASON_MAX_CHARS = 500;
/** The most characters a command ask's command / reason carries (display only). */
export const COMMAND_ASK_TEXT_MAX_CHARS = 2000;
/**
 * The longest command a `command` ask holds in full: the person's approval binds the whole text,
 * so a longer command is refused rather than clipped (`Bash` accepts an unbounded `command`).
 */
export const COMMAND_ASK_MAX_CHARS = 32 * 1024;

/**
 * A command review's decision on a tool call (auto mode spec §5.4): display only, never model-visible
 * beyond the result's own text. `by` says who decided — the rule table, the classifier, or the person
 * through a `command` approval; `scope` is the person's choice (`once` / `session`);
 * `commandHash` is the SHA-256 of the command text the approval holds in full, so an audit can
 * match a record to what ran.
 */
export const PermissionExpansionSchema = z
  .object({
    writeDirectories: z.array(z.string().max(4096)).max(64),
    hosts: z.array(z.string().max(253)).max(100),
  })
  .strict();

export const PermissionCallBindingSchema = z
  .object({
    orgId: z.string(),
    rootConversationId: z.string(),
    conversationId: z.string(),
    deviceId: z.string(),
    accountId: z.string(),
    runId: z.string(),
    callId: z.string(),
    toolKey: z.string(),
    specHash: z.string(),
    callInputHash: z.string(),
    resolvedInputHash: z.string(),
    profile: z.enum(["request-approval", "approve-for-me", "full-access"]),
    profileRevision: z.number().int().nonnegative(),
    scopeRevision: z.string(),
    authorityRevision: z.string(),
  })
  .strict();

/**
 * A per-call sandbox escalation's justification, as the person and the review model saw it (at
 * most 500 code points, as the tool schema counts), and for a background start that it keeps
 * running outside the sandbox for at most `maxSeconds`.
 */
export const PermissionEscalationSchema = z
  .object({
    justification: z
      .string()
      .min(1)
      .refine((s) => [...s].length <= 500, "justification must be at most 500 characters"),
    background: z.literal(true).optional(),
    maxSeconds: z.number().int().positive().optional(),
  })
  .strict();

export const ReviewRecordSchema = z
  .object({
    profile: z.enum(["request-approval", "approve-for-me", "full-access"]).optional(),
    profileRevision: z.number().int().nonnegative().optional(),
    scopeRevision: z.string().optional(),
    decisionSource: z
      .enum(["scope", "human", "review-model", "full-access", "task-grant"])
      .optional(),
    decision: z.enum(["allow", "deny"]),
    by: z.enum(["rule", "classifier", "person"]),
    rule: z.string().nullable(),
    reason: z.string(),
    scope: z.enum(["once", "session"]).optional(),
    commandHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    /** The call was allowed to run outside the OS sandbox (a per-call escalation). */
    sandbox: z.literal("escalated").optional(),
    /**
     * The crossing this review decided (approval-only profiles design): a directory outside the
     * scope, a host outside the allowlist, running outside the sandbox, or a sensitive command.
     * Not model-visible, so it needs no DriftReason.
     */
    crossing: z
      .enum(["directory", "host", "outside-sandbox", "sensitive", "loopback-port", "site-access"])
      .optional(),
  })
  .strict();

/** The display-only `approval_requested.command` facts of a `command` ask (auto mode spec §5.4). */
export const CommandAskSchema = z
  .object({
    permissionScope: PermissionExpansionSchema.optional(),
    targetPath: z.string().max(4096).optional(),
    candidateHash: z.string().optional(),
    /** The command asks to run outside the OS sandbox for this call (its justification). */
    escalation: PermissionEscalationSchema.optional(),
    /** The directory the command runs in (an escalation shows it). */
    workingRoot: z.string().max(4096).optional(),
    /**
     * A directory crossing: how long the approval makes the proposed directory writable.
     * `conversation`: the conversation tree until revoked (a person's approval on a device with an owner;
     * the card reads "Allow writing in {path} for this conversation?"); `call`: this one call (a
     * per-call grant). Absent: no directory crossing.
     */
    directoryScope: z.enum(["conversation", "call"]).optional(),
    /** A shell command, a file write or a file read. */
    kind: z.enum(["command", "write", "read"]),
    /** The profile the call was reviewed under (a permission ask), for the card's wording. */
    profile: z.enum(["request-approval", "approve-for-me", "full-access"]).optional(),
    /** The command text, or the tool key of the write or read. */
    command: z.string().max(COMMAND_ASK_TEXT_MAX_CHARS),
    /** A file write's or read's target path. */
    path: z.string().max(4096).optional(),
    rule: z.string().max(200).nullable(),
    reason: z.string().max(COMMAND_ASK_TEXT_MAX_CHARS),
    mode: z.enum(["auto", "sandbox"]),
  })
  .strict();

/** A command review record as the log carries it (the pipeline writes {@link ReviewRecordSchema}). */
export type ReviewRecord = z.infer<typeof ReviewRecordSchema>;
/** A command ask's display facts, as `approval_requested.command` carries them. */
export type CommandAsk = z.infer<typeof CommandAskSchema>;

export const permissionContextEvent = ev("permission_context", PermissionContextV2Schema);

/**
 * An ask addressed to the conversation's person that the profile decided without asking (Auto,
 * or the review model under Approve for me; profiles govern every approval, ruling R2). Only
 * `allow` and `deny` are recorded; an unsure review creates the person's approval instead.
 * Idempotency key `tool_ask_decided:<runId>:<callId>:<bindingHash>`. Not model-visible: display
 * and audit only, so it needs no `DriftReason`.
 */
export const toolAskDecidedEvent = ev(
  "tool_ask_decided",
  z.object({
    step: count,
    callId: z.string(),
    /** The call's policy key. */
    toolKey: z.string(),
    specHash: z.string(),
    /** First 16 hex chars of `sha256(canonicalJson([policyKey, specHash, call.input]))`. */
    bindingHash: z.string(),
    outcome: z.enum(["allow", "deny"]),
    decisionSource: z.enum(["review-model", "full-access"]),
    reason: z.string().max(2000),
    profileRevision: z.number().int().nonnegative(),
    /** The file bytes the decision was bound to (ruling R7), when the call references a file. */
    fileSha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  }),
);

export const permissionReviewedEvent = ev(
  "permission_reviewed",
  z.object({
    binding: PermissionCallBindingSchema,
    permissionScope: PermissionExpansionSchema,
    targetPath: z.string().max(4096).optional(),
    scopeKind: z.enum([
      "directories-and-hosts",
      "sandbox-escalation",
      "loopback-port",
      "site-access",
    ]),
    /** A per-call sandbox escalation: the model's justification (its scope is empty). */
    escalation: PermissionEscalationSchema.optional(),
    candidateHash: z.string(),
    outcome: z.enum(["allow", "ask", "deny"]),
    reason: z.string(),
    /**
     * Who decided: the review model, the fixed rules (a deny, an ask, the fail-closed ask), or
     * a task delegation or Full access granting the crossing within the device's ceilings.
     */
    decisionSource: z.enum(["review-model", "rule", "full-access", "task-grant"]),
    /** The crossing reviewed (approval-only profiles design); not model-visible. */
    crossing: z
      .enum(["directory", "host", "outside-sandbox", "loopback-port", "site-access"])
      .optional(),
    /** The sensitive-command consents (rule ids) a Full access auto-grant skipped; not model-visible. */
    sensitive: z.array(z.string()).optional(),
    /**
     * A loopback port grant's review (`scopeKind: "loopback-port"`): the device service and the
     * port it asked to reach on the person's own device. Not model-visible.
     */
    site: z
      .object({
        service: z.string(),
        action: z.enum(SITE_ACCESS_ACTIONS),
        origin: z.string().max(300),
        detailSha256: z.string().regex(/^[a-f0-9]{64}$/),
        attempt: z.number().int().positive(),
      })
      .optional(),
    loopback: z
      .object({
        service: z.string(),
        port: z.number().int().min(1).max(65535),
        /** The attempt that reran under a live grant already held (ready-grant rerun). */
        readyRerunAttempt: z.number().int().positive().optional(),
      })
      .optional(),
  }),
);

export const permissionProfileChangedEvent = ev(
  "permission_profile_changed",
  z.object({
    oldProfile: z.enum(["request-approval", "approve-for-me", "full-access"]),
    newProfile: z.enum(["request-approval", "approve-for-me", "full-access"]),
    actorAccountId: z.string().nullable(),
    reason: z
      .enum(["user", "authority-changed", "platform-profile-ceiling", "org-profile-ceiling"])
      .optional(),
    deviceId: z.string().nullable(),
    scopeRevision: z.string().nullable(),
    revision: z.number().int().nonnegative(),
  }),
);

/**
 * The directories of the device entered by a sandbox call. Written before the call's result
 * when the paths change. **Model-visible**: rendered at its position as a system message and
 * restored after a summary that covers it.
 */
export const devicePathsEvent = ev("device_paths", ManagedDevicePathsV1Schema);
