import {
  CARD_BADGE_MAX,
  CARD_TEXT_MAX,
  isSkillName,
  SITE_ACCESS_ACTIONS,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import {
  ApproverFields,
  ArtifactNameSchema,
  AttachmentIdSchema,
  count,
  ev,
  MEDIA_EXCLUDED_MAX_IDS,
  SECURE_INPUT_MAX_FIELDS,
  SECURE_INPUT_TARGET_MAX_CHARS,
  SKILLS_CATALOG_MAX,
  seqNo,
} from "./common.js";
import {
  APPROVAL_DENY_REASON_MAX_CHARS,
  CommandAskSchema,
  GIT_ASK_MAX_REFS,
  GIT_REF_MAX_CHARS,
  GIT_REPO_MAX_CHARS,
  NETWORK_ASK_MAX_HOSTS,
  NETWORK_HOST_MAX_CHARS,
  ReviewRecordSchema,
} from "./permission-review.js";

/** Bilingual or plain text (copy fields of plugin-sdk `InputForm`). */
const FormTextSchema = z.union([z.string(), z.object({ zh: z.string(), en: z.string() })]);

/** Interactive form (plugin-sdk `InputForm`; field schemas are already validated by `validateInputForm`, so only the shape is recorded here). */
const InputFormSchema = z.object({
  title: FormTextSchema,
  /** External page for the user to open in a browser (MCP URL-mode elicitation). Absent in earlier events. */
  url: z.string().optional(),
  /** Longer text under the title (`InputForm.body`). Older events have none. */
  body: FormTextSchema.optional(),
  fields: z.array(
    z.object({
      key: z.string(),
      label: FormTextSchema,
      description: FormTextSchema.optional(),
      schema: z.record(z.string(), z.unknown()),
      multiSelect: z.boolean().optional(),
      allowOther: z.boolean().optional(),
      required: z.boolean().optional(),
      /** The field's buttons (`InputForm` `choices`). Older events have none. */
      choices: z
        .array(z.object({ value: z.union([z.string(), z.boolean()]), label: FormTextSchema }))
        .optional(),
    }),
  ),
});

/** Form answer (plugin-sdk `FormAnswer`). */
const FormAnswerSchema = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]),
);

/** Written before a tool call begins executing (on resume, a started call with no result is marked outcome unknown and not re-executed). */
export const toolCallStartedEvent = ev(
  "tool_call_started",
  z.object({
    step: count,
    callId: z.string(),
    toolKey: z.string(),
    specHash: z.string(),
    permissionInput: z
      .object({
        callInputHash: z.string(),
        resolvedInputHash: z.string(),
        outsideSubject: z.string().optional(),
        /** The call asked to run outside the sandbox: admission runs it escalated or refuses. */
        sandbox: z.literal("escalated").optional(),
      })
      .optional(),
  }),
);

/**
 * Result of a tool call (text seen by the model). During request building, reconstructed as a
 * `tool_result` block in the user message following that step's assistant message. `outputId`:
 * archive id when an oversized result is offloaded; `contentTypes`: content types present in the
 * result.
 */
export function createToolResultEvent<V extends z.ZodType>(toolViewSchema: V) {
  return ev(
    "tool_result",
    z.object({
      step: count,
      callId: z.string(),
      toolKey: z.string(),
      content: z.string(),
      isError: z.boolean(),
      deviceRefusal: z
        .object({
          reason: z.literal("device_policy_none"),
          action: z.literal("start_new_chat_with_device"),
        })
        .optional(),
      /** Recovery after dispatch with no confirmed command outcome. */
      recovery: z.literal("uncertain").optional(),
      outputId: z.string().optional(),
      contentTypes: z.array(z.string()).optional(),
      /**
       * The command review's decision on the call (auto mode spec §5.4): display only (request
       * building reads only `callId` / `content` / `isError`, so replays never re-review). `by`
       * says who decided: the rule table, the classifier, or the person through a `command` ask.
       */
      review: ReviewRecordSchema.optional(),
      /**
       * The tool keys this `ToolSearch` call loaded (absent when nothing matched). The loaded set is
       * the union of every `tool_result.loadedTools` and `user_message` connector mention's
       * `loadedTools` in the conversation (including those a summary covers), rebuilt from the log
       * when a request is built, never kept in process memory.
       */
      loadedTools: z.array(z.string()).optional(),
      /**
       * One-line summary from the tool (`ToolResult.display`, zh/en), for UI display only: excluded
       * from model requests (reconstruction uses only callId / content / isError) and compaction
       * records. Written only when provided by a plugin/builtin tool and valid per
       * `validateToolDisplay`.
       */
      display: z.object({ summary: z.object({ zh: z.string(), en: z.string() }) }).optional(),
      /** Structured view (`ToolViewSchema`); builtins only, display only, not in compaction. */
      view: toolViewSchema.optional(),
      /**
       * An inline card under the call (`ToolResult.card`, UI refresh B): an `inline` ui contribution
       * of the extension that ran the tool. Display only: never in the model request or compaction.
       */
      card: z
        .object({
          plugin: z.string().min(1).max(100),
          view: z.string().min(1).max(100),
          key: z.string().min(1).max(200).optional(),
          /** Absent means `output`. */
          placement: z.enum(["pinned", "process"]).optional(),
          /** Only with `placement: "pinned"`; at most `CARD_TEXT_MAX` characters. */
          text: z.string().min(1).max(CARD_TEXT_MAX).optional(),
          /** Only with `placement: "pinned"`: its view's badge, at most `CARD_BADGE_MAX`. */
          badge: z.string().min(1).max(CARD_BADGE_MAX).optional(),
        })
        .optional(),
      /**
       * The images stored for the call: the builtin Read's copy (vision-read design §1.2) and the
       * image blocks of any tool's result, which the pipeline stores itself (tool result images
       * design §2); `read` attachments bound to this conversation, one per image. A tool never
       * names an attachment here. Model-visible: request building renders each after the step's
       * tool results (`Image from <toolKey> (file_id <id>):` and the image, or the no-vision
       * text), inside the Read-image window. The web shows them on the call's row.
       */
      media: z
        .array(
          z.object({
            attachmentId: AttachmentIdSchema,
            name: z.string().min(1).max(1000),
            mediaType: z.string().min(1).max(200),
            size: count,
          }),
        )
        .min(1)
        .optional(),
    }),
  );
}

/**
 * Written when a tool call finds the initiator has not yet connected personal credentials for a
 * connector: the UI renders a connect card (not in model requests; the model sees the same call's
 * `tool_result` error message). Missing org credentials do not emit this event. `appId` / `appName`
 * are the connector's id and name, kept unchanged after rename (D17 / C27).
 */
export const connectionRequiredEvent = ev(
  "connection_required",
  z.object({
    step: count,
    callId: z.string(),
    appId: z.string(),
    appName: z.string(),
    reconnect: z.literal(true).optional(),
  }),
);

/**
 * A tool call requires human approval (policy `ask`): the approval record has been created and the
 * run pauses awaiting a decision. The UI renders an approval card (not in model requests; the
 * call's result is written after the decision).
 */
export const approvalRequestedEvent = ev(
  "approval_requested",
  z.object({
    step: count,
    callId: z.string(),
    approvalId: z.string(),
    toolKey: z.string(),
    expiresAt: z.string(),
    /** Which rule asked a tool approval (UI refresh B; display only; absent on the other asks). */
    policy: z.enum(["agent", "connector", "member", "default", "role", "org", "fixed"]).optional(),
    /**
     * A network ask (network ask-to-allow spec §6.1): the hosts the device owner is asked to
     * allow. Display only, never model-visible: the model sees the call's `tool_result` only.
     */
    network: z
      .object({
        hosts: z
          .array(z.string().min(1).max(NETWORK_HOST_MAX_CHARS))
          .min(1)
          .max(NETWORK_ASK_MAX_HOSTS),
        /**
         * `private`: a private address a device with an owner refused; the card offers "Allow on
         * this device" or "Deny". Absent: a public host.
         */
        class: z.literal("private").optional(),
      })
      .optional(),
    /**
     * A git push ask (sandbox git credentials spec §7): the host, repository and refs the push
     * the gateway held would have updated. Display only, never model-visible, as `network`.
     */
    git: z
      .object({
        host: z.string().min(1).max(NETWORK_HOST_MAX_CHARS),
        repo: z.string().min(1).max(GIT_REPO_MAX_CHARS),
        refs: z.array(z.string().min(1).max(GIT_REF_MAX_CHARS)).max(GIT_ASK_MAX_REFS),
      })
      .optional(),
    /**
     * A command review ask (auto mode spec §5.4): what is held and why. Display only, never
     * model-visible, as `network` and `git`; the model sees the call's `tool_result` only.
     */
    command: CommandAskSchema.optional(),
    /**
     * A loopback port ask (browser loopback port grants): the device service, the port it asks
     * to reach on the person's own device and whether it is a well-known database port. Display
     * only, never model-visible, as `network`.
     */
    site: z
      .object({
        service: z.string(),
        action: z.enum(SITE_ACCESS_ACTIONS),
        origin: z.string().max(300),
      })
      .optional(),
    loopback: z
      .object({
        service: z.string(),
        port: z.number().int().min(1).max(65535),
        database: z.boolean(),
      })
      .optional(),
    /**
     * A secure input request (`kind = 'secure_input'`; profiles govern every approval): what the
     * values are for and the field paths the person enters. Display only, never a value and
     * never model-visible.
     */
    secureInput: z
      .object({
        target: z.object({
          zh: z.string().min(1).max(SECURE_INPUT_TARGET_MAX_CHARS),
          en: z.string().min(1).max(SECURE_INPUT_TARGET_MAX_CHARS),
        }),
        fields: z.array(z.string().min(1).max(200)).min(1).max(SECURE_INPUT_MAX_FIELDS),
      })
      .optional(),
    ...ApproverFields,
  }),
);

/**
 * Approval resolved (approved / denied / expired / cancelled, or `skipped`: a network ask skipped
 * by a message from the run's initiator, with `byAccountId` set to the message author); `scope` is
 * present only when approved, and `byAccountId` is the decider (null for expired / cancelled).
 */
export const approvalDecidedEvent = ev(
  "approval_decided",
  z.object({
    approvalId: z.string(),
    callId: z.string(),
    decision: z.enum(["approved", "denied", "expired", "cancelled", "skipped", "superseded"]),
    revision: z.number().int().nonnegative().optional(),
    scope: z.enum(["once", "session", "always"]).optional(),
    byAccountId: z.string().nullable(),
    /**
     * A private address ask decided automatically (device model simplification design §5.3):
     * by a task delegation, the review model or Full access (`byAccountId` null). Display only.
     */
    decisionSource: z.enum(["review-model", "full-access", "task-grant"]).optional(),
    /**
     * The reason given with a denial (UI refresh B; display only here: the model sees it in the
     * denied call's `tool_result`).
     */
    reason: z.string().max(APPROVAL_DENY_REASON_MAX_CHARS).optional(),
    /**
     * The person field paths whose values the person entered with the approval (platform web
     * parity spec §4.3; display only, never a value).
     */
    inputsProvided: z.array(z.string().max(200)).max(32).optional(),
  }),
);

/**
 * A still-pending approval changed without a decision: a network ask's "always allow on this
 * device" whose device change was not applied or not confirmed (`detail.attempt`, transactional
 * outbox spec §7). No longer written (a network ask grants only the run since device protocol
 * 4); an older log may hold it. Display only, never model-visible: the page reads the approval
 * again.
 */
export const approvalUpdatedEvent = ev(
  "approval_updated",
  z.object({ approvalId: z.string(), callId: z.string() }),
);

/**
 * A tool call requires user input (`AskUserQuestion`, plugin tool `input_required`, MCP
 * elicitation): the input request has been created and the run pauses awaiting an answer. The UI
 * renders a form card (not in model requests).
 */
export const questionAskedEvent = ev(
  "question_asked",
  z.object({
    step: count,
    callId: z.string(),
    questionId: z.string(),
    form: InputFormSchema,
    /** A kernel step-boundary decision, never a tool invocation. */
    loopConfirmation: z.literal(true).optional(),
    expiresAt: z.string(),
    /**
     * A plugin tool's `InputRequired.open`: a `conversation.panel` of the asking extension the
     * page opens when the question arrives (display only; the kernel names the plugin itself).
     */
    open: z
      .object({
        plugin: z.string(),
        contribution: z.string(),
        item: z.string().optional(),
      })
      .optional(),
    /**
     * A watched wait (`InputRequired.watch`): the tool's watcher may settle it; the page draws
     * a wait card. Display only.
     */
    watch: z.literal(true).optional(),
  }),
);

/**
 * An input request ended: answered, skipped (the run's starter sent a message instead; `answer`
 * null, `byAccountId` the message's author, `skippedBySeq` that `user_message`'s seq, written in
 * the same transaction), expired, cancelled or woken (a watched wait's watcher settled it;
 * `answer` and `byAccountId` null). Not model-visible.
 */
export const questionAnsweredEvent = ev(
  "question_answered",
  z.object({
    questionId: z.string(),
    callId: z.string(),
    answer: FormAnswerSchema.nullable(),
    byAccountId: z.string().nullable(),
    outcome: z.enum(["answered", "skipped", "expired", "cancelled", "woken"]),
    skippedBySeq: seqNo.optional(),
  }),
);

/**
 * A model request with media was rejected by the provider with non-retryable `invalid_request` /
 * `context_overflow` (Ruling M8): those attachments (whose bytes were sent in that request) are
 * thereafter replaced with a "rejected by provider" placeholder so the conversation is not
 * permanently stuck on the same attachment. Excluded from the request itself; affects only
 * subsequent request building (derivable from the log).
 */
export const mediaExcludedEvent = ev(
  "media_excluded",
  z.object({
    attachmentIds: z.array(AttachmentIdSchema).min(1).max(MEDIA_EXCLUDED_MAX_IDS),
    reason: z.enum(["provider_rejected"]),
  }),
);

/**
 * The agent delivered a file from the sandbox to the user via `Deliver` (M5 T8, C3): bytes live in
 * object storage at `kernel/<orgId>/<objectKey>` (`objectKey` =
 * `artifacts/<conversationId>/<artifactId>`, relative to the kernel prefix), and only metadata is
 * recorded here. The web UI rebuilds the artifact list from the log; excluded from model requests
 * (the model sees the confirmation in the same call's `tool_result`).
 */
export const artifactCreatedEvent = ev(
  "artifact_created",
  z.object({
    artifactId: z.uuid(),
    /**
     * The library file the delivery created (file library spec §4): the artifact id itself.
     * Optional because earlier events lack it (their file, migrated, kept the artifact id).
     */
    fileId: z.uuid().optional(),
    name: ArtifactNameSchema,
    contentType: z.string().min(1).max(200),
    size: z.number().int().nonnegative(),
    objectKey: z.string().min(1),
    sourcePath: z.string().min(1),
    callId: z.string(),
    /**
     * The hex sha256 of the bytes (truthful delivery spec §2): the same bytes are delivered once
     * per delivery scope. Optional only because earlier events cannot be backfilled; an event
     * without it never matches.
     */
    sha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
  }),
);

/**
 * Skills active in this conversation at this point (M5 T14, Ruling M17): resolved by the kernel at
 * run start (org skills selected by the agent version + the agent's own non-deleted skills, at
 * `current_version`), written only when it differs from the previous snapshot in the log. The
 * model's visible skill catalog comes solely from here: the first snapshot (before any
 * `model_call`) goes into the cached system segment, and subsequent ones render inline as English
 * change notices; `Skill` resolves names to id and version using the latest snapshot. Sorted by
 * `name`.
 */
export const skillsCatalogEvent = ev(
  "skills_catalog",
  z.object({
    skills: z
      .array(
        z.object({
          id: z.string().min(1).max(100),
          name: z.string().refine(isSkillName, "invalid skill name"),
          description: z.string().max(4096),
          version: z.number().int().positive(),
          /**
           * Content source (object prefix, T15): `skill_versions.object_prefix` for published
           * versions, or the proposal's `object_prefix` for a draft under trial. Distinguishes a
           * draft from a published version of the same number; `Skill` resolves solely by it.
           */
          source: z.string().min(1).max(512),
          /**
           * The catalog item (plugin) name the skill came from (phase B); absent for the org's
           * own and the agent's skills, and in snapshots written before phase B. `Skill`
           * resolves `<plugin>:<name>` with it; it is not model-visible otherwise.
           */
          plugin: z.string().min(1).max(64).optional(),
          /**
           * Listed by name only, past the catalog budget (`skills.catalogBudgetChars`, skills
           * default-on spec §7): decided when the snapshot is written, so a later budget never
           * changes an old request. Absent in every snapshot before phase 2 (= described).
           */
          nameOnly: z.literal(true).optional(),
        }),
      )
      .max(SKILLS_CATALOG_MAX),
    /**
     * The Claude Code tool-name map text (`CLAUDE_CODE_TOOL_MAP`), present iff a skill in
     * `skills` came from a Claude Code plugin.
     */
    toolMap: z.string().max(4000).optional(),
  }),
);

/**
 * A plugin policy hook denied a model request or a tool call (E6). Not model-visible: request building
 * skips it; the model sees only `reason`, inside the tool error of a denied tool call (and nothing for a
 * denied model request, whose run fails with `run.hook_denied`). No raw hook error here (Ruling R12):
 * the events API reaches conversation participants, so the raw text lives in the `hook.denied` audit
 * row only.
 */
export const hookDeniedEvent = ev(
  "hook_denied",
  z.object({
    mount: z.enum(["model.request", "tool.preExecute"]),
    plugin: z.string(),
    reason: z.string().max(500),
    cause: z.enum(["deny", "hook_error", "timeout", "release_queue_full"]),
    step: count,
    attempt: count.optional(),
    callId: z.string().optional(),
  }),
);

/**
 * The network refusals a command reported (network ask-to-allow spec §6.5), whether or not they
 * raised an ask: the web draws the facts and the org-layer request under the command's row. Not
 * model-visible: request building skips it; the model sees only the call's `tool_result` (the
 * device's trailer and the kernel's note).
 */
export const networkBlockedEvent = ev(
  "network_blocked",
  z.object({
    step: count,
    callId: z.string(),
    hosts: z
      .array(
        z.object({
          host: z.string().min(1).max(NETWORK_HOST_MAX_CHARS),
          // 0: a private address asked without a port
          port: z.number().int().min(0).max(65535),
          // `private`: a private address a device with an owner refused (asked as such)
          layer: z.enum(["device", "org", "address", "unknown", "private"]),
        }),
      )
      .min(1)
      .max(NETWORK_ASK_MAX_HOSTS),
  }),
);

/**
 * A `gh auth login --web` device-code prompt a command printed (auto mode spec §6, P-D13): the
 * URL to open and the one-time code. Display only, never model-visible: request building skips
 * it (the model sees only the command's own output). The token the login finally writes stays in
 * the device's container, so no event carries it.
 */
export const deviceCodeEvent = ev(
  "device_code",
  z.object({
    step: count,
    callId: z.string(),
    url: z.string().min(1).max(2048),
    code: z.string().regex(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/),
  }),
);
