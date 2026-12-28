import { CONTEXT_LIMITS, isSkillName } from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { PriceSnapshotSchema } from "../../models/price-snapshot.js";
import {
  AttachmentIdSchema,
  count,
  ev,
  ModelUsageShape,
  RUN_CONTEXT_LOCALES,
  SKILLS_CATALOG_MAX,
  seqNo,
} from "./common.js";
import { PermissionContextMetaV1Schema } from "./permission-context.js";

/** `run_context` (run context spec §3.1): every field optional, a later event holds changes only. */
export const RunContextSchema = z.object({
  /** The agent itself: its name and its versioned description collapsed to one line. */
  agent: z
    .object({ name: z.string().min(1).max(130), description: z.string().max(200).optional() })
    .optional(),
  org: z.object({ name: z.string().min(1).max(200) }).optional(),
  /** Today in `timeZone`, `YYYY-MM-DD`. */
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  /** IANA name. */
  timeZone: z.string().min(1).max(64).optional(),
  /** The language of the person whose message started the run. */
  locale: z.enum(RUN_CONTEXT_LOCALES).optional(),
  /** Sub-agents only: who dispatched this conversation. */
  dispatchedBy: z
    .object({ agent: z.string().min(1).max(130), person: z.string().min(1).max(80) })
    .optional(),
  /**
   * The attribution a run's requests carry for git commits and pull requests it creates (spec
   * 2026-11-14-agent-attribution): the effective values fixed at run start (platform defaults or
   * the agent's override), so request building never reads config or the database. Absent when it
   * did not change (as every field here). An empty `commit` / `pr` turns that line off; `sessionUrl` is the resolved conversation
   * link, or null.
   */
  attribution: z
    .object({
      commit: z.string().max(500),
      pr: z.string().max(500),
      sessionUrl: z.string().max(2048).nullable(),
    })
    .optional(),
});

/**
 * The most UTF-8 bytes a `plugin_context` event's text may hold (memory spec §6.1): the providers'
 * limit, so the log takes every text a provider may return.
 */
export const PLUGIN_CONTEXT_MAX_BYTES: number = CONTEXT_LIMITS.maxBytes;

/**
 * `plugin_context` (memory spec §6.1): the text a `context@1` provider added at a run start. Empty
 * text means the provider has nothing (any more); `hash` is the sha256 (hex) of `text`.
 */
export const PluginContextSchema = z.object({
  plugin: z.string().min(1).max(64),
  text: z.string().refine((t) => Buffer.byteLength(t, "utf8") <= PLUGIN_CONTEXT_MAX_BYTES, {
    message: `at most ${PLUGIN_CONTEXT_MAX_BYTES} UTF-8 bytes`,
  }),
  hash: z.string().regex(/^[0-9a-f]{64}$/),
});

export const modelCallEvent = ev(
  "model_call",
  z.object({
    step: count,
    attempt: count,
    provider: z.string(),
    model: z.string(),
    fallback: z.boolean(),
    request: z
      .object({
        fromSeq: seqNo,
        toSeq: seqNo,
        summarySeq: seqNo.nullable(),
        systemHash: z.string(),
        permissionContext: PermissionContextMetaV1Schema.optional(),
        reminderSeqs: z.array(seqNo),
        /**
         * The `run_failed` / `run_aborted` events whose run outcome note the request rendered
         * (`runtime/context/run-outcome.ts`, maintainer decision 2026-11-28), in seq order; absent
         * when it rendered none. Reconstruction reports `run_outcome_note` when the rebuild
         * renders another set (a request sent before the note existed).
         */
        runOutcomeSeqs: z.array(seqNo).optional(),
        /**
         * The `user_message` events whose event automation block (`automationEventBlock`) the
         * request rendered, in seq order; absent when it rendered none. Reconstruction reports
         * `automation_event_block` when the rebuild renders another set.
         */
        automationEventSeqs: z.array(seqNo).optional(),
        /**
         * The request's output cap: `min(model cap, maxOutputTokens knob ??
         * runtime.maxOutputTokens)`, clamped by the hard fit guard.
         */
        maxOutputTokens: count,
        /**
         * The request's model parameters (`ModelRequest.params`): the agent's saved parameters
         * sanitized against the model's declarations (defaults filled in), from `modelParams` for
         * the agent's model and `fallbackParams` for a fallback attempt.
         */
        params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
        /** Parameter keys sanitizing dropped (undeclared or no longer valid, e.g. after a plugin upgrade); absent when none were dropped. */
        droppedParams: z.array(z.string()).optional(),
        /**
         * The input token estimate (uncalibrated) when the request went out. With the later
         * `usage.inputTokens` it feeds the next `calibrate`. The runtime always writes it; calls
         * logged before it was recorded lack it, and no value would stand in for them (a made-up
         * estimate would skew the calibration), so it stays optional and such a call calibrates
         * nothing.
         */
        estimatedInputTokens: count.optional(),
        /**
         * The largest absorbable event seq the loop had taken in when the request went out (R31):
         * absorbable events with a larger seq are not in this request (a later step takes them in
         * or they start the next run). Reconstruction places and leaves out messages by it.
         */
        absorbedUpToSeq: seqNo,
        /**
         * The tools the request carried, in sending order (sorted by key without ToolSearch; with
         * it, the builtin tools sorted by key, then the loaded tools in first-load order), with
         * their definition fingerprints (`ResolvedTool.specHash`). Empty when the model has no
         * tool support (see `toolsOmitted`).
         */
        tools: z.array(z.object({ key: z.string(), specHash: z.string() })),
        /**
         * The kernel left this step's tools out because the model has no tool support
         * (`capabilities.tools` false while the step had tools): `tools` is empty and says nothing
         * about the step's resolved set. Absent when the request carried the step's tools.
         */
        toolsOmitted: z.literal(true).optional(),
        /**
         * With ToolSearch on, the tools of the catalog in the system's second block (sorted by
         * key) with their definition fingerprints; the definitions are in `capybara.tool_specs`
         * too, so the catalog text can be rebuilt from them. Absent without ToolSearch.
         */
        catalog: z.array(z.object({ key: z.string(), specHash: z.string() })).optional(),
        /**
         * The request's `toolChoice`: `"none"` on the wrap-up call (tools carried as usual, but
         * none may be called); absent on ordinary steps (the model decides). The definitions
         * themselves are in `capybara.tool_specs` by specHash.
         */
        toolChoice: z.enum(["auto", "none"]).optional(),
        /**
         * The prompt cache lifetime the request asked for (`ModelRequest.cacheTtl`, seconds: one
         * of the model's `ttlOptions`, chosen from `promptCache.longTtl`); absent when it named
         * none (the model's default). A transport option, not model-visible: no DriftReason
         * (idle compaction spec §9.2).
         */
        cacheTtl: count.optional(),
        /**
         * What became of each attachment in the request (Ruling M8, in first-seen order, one
         * entry per attachment): bytes sent (`bytes`, with the etag at finalize), inline text, a
         * reference line only (`reference`: a `file` block, or text over the inline cap), a
         * placeholder for an unsupported kind, left out for the request's media budget
         * (`omitted`), too many images (`too_many_images`), one over the provider's limit
         * (`too_large`), no longer available, too many PDF pages, excluded by `media_excluded`,
         * or an image from Read left out by the Read-image window (`not_included`). Absent without
         * media; written together with `mediaBudgetBytes`.
         */
        media: z
          .array(
            z.object({
              attachmentId: AttachmentIdSchema,
              outcome: z.enum([
                "bytes",
                "inline",
                "reference",
                "placeholder_unsupported",
                "omitted",
                "too_many_images",
                "too_large",
                "unavailable",
                "too_many_pages",
                "excluded",
                "not_included",
              ]),
              etag: z.string().max(1024).optional(),
            }),
          )
          .optional(),
        /**
         * The request's media byte budget (`attachments.requestMediaBytes`, see planMedia):
         * written only when the request has media (together with `media`); reconstruction uses
         * it to repeat the same omissions.
         */
        mediaBudgetBytes: count.optional(),
        /**
         * The Read-image window (`attachments.readImagesPerRequest`, see planMedia) the request was
         * built with: written only when the request renders an image from Read
         * (`tool_result.media`); reconstruction uses it to repeat the same evictions.
         */
        readImagesPerRequest: count.optional(),
        /**
         * The hard fit guard's plan (context compaction spec §4.3): indexes into the assembled
         * request's message list that were dropped, and text / tool_result blocks replaced by the
         * truncation note. `assembleModelRequest` applies it (the runtime `buildRequest` calls it,
         * and `evals/reconstruct` calls it directly), so the request replays byte-for-byte; absent
         * when the request fit (and in older recordings). A candidate model with another window
         * recomputes it and reports `context_fit`.
         */
        fit: z
          .object({
            droppedMessageIndexes: z.array(count),
            truncated: z.array(z.object({ messageIndex: count, block: count, note: z.string() })),
          })
          .optional(),
      })
      .refine((r) => (r.media === undefined) === (r.mediaBudgetBytes === undefined), {
        message: "media and mediaBudgetBytes are recorded together",
      }),
  }),
);

/**
 * Usage of one model call. Absent `purpose` = the step's call (written with its
 * `assistant_message`); `compaction` = the compaction call before the step (I-1: billed and
 * reported, but no step consumer may pair it with the step's `model_call`); `title` = the
 * conversation title call (UI refresh B: no run, `step` 0, not model-visible, billed and reported);
 * `web_fetch` = a `WebFetch` extraction call (web tools spec §5: the tool call's run and step,
 * `callId` = the call; not model-visible, billed and reported, counted on a sub-agent's parent);
 * `review` = the command-review classifier's call (auto mode spec §5.3: not model-visible, billed
 * and reported, `callId` = the reviewed tool call); `image` = a `GenerateImage` call (image
 * generation spec §7: the tool call's run and step, `callId` = the call, `outputImages` = the
 * images produced; not model-visible, billed and reported, counted on a sub-agent's parent);
 * `suggestion` = the prompt suggestion call after a completed run (prompt suggestions spec §7: no
 * run, `step` 0, one per run, not model-visible, billed and reported).
 */
export const usageEvent = ev(
  "usage",
  z.object({
    step: count,
    provider: z.string(),
    model: z.string(),
    ...ModelUsageShape,
    priceSnapshot: PriceSnapshotSchema.optional(),
    purpose: z
      .enum([
        "compaction",
        "title",
        "web_fetch",
        "review",
        "image",
        "vision",
        "suggestion",
        "loop_check",
      ])
      .optional(),
    /**
     * The chunk a chunked compaction call summarised (1-based), with the number of chunks the
     * compaction attempted (the full chunk count on a completed one; on a failed or hook-denied
     * run only the chunks that were sent). A chunk asked again after a summary cut off at the
     * output token limit counts once; both its calls carry its index. Absent on a single-call
     * compaction.
     */
    chunk: count.optional(),
    chunks: count.optional(),
    /** The tool call a `web_fetch`, `review` or `image` usage belongs to. */
    callId: z.string().optional(),
  }),
);

// The auxiliary classifier has its own request and outcome. Neither belongs in
// the main model history, including after compaction or during replay.
export const loopCheckEvent = ev(
  "loop_check",
  z.discriminatedUnion("phase", [
    z.object({
      phase: z.literal("dispatch"),
      step: count,
      provider: z.string(),
      model: z.string(),
      system: z.string(),
      summary: z.string().max(4096),
      maxOutputTokens: count,
      params: z.record(z.string(), z.unknown()),
    }),
    z.object({
      phase: z.literal("result"),
      step: count,
      outcome: z.enum([
        "stuck",
        "progress",
        "invalid",
        "failed",
        "denied",
        "unavailable",
        "unknown",
      ]),
    }),
  ]),
);

export const reminderEvent = ev("reminder", z.object({ step: count, text: z.string() }));

/**
 * Who the agent is and the facts of the day (run context spec §3.1), written at run start
 * (`RunContextService.record`): the conversation's first one holds every field that applies, a
 * later one only the fields that changed. **Model-visible**: rendered at its position as a
 * system message (`runContextText`); a summary covering it restores the current values.
 */
export const runContextEvent = ev("run_context", RunContextSchema);

/**
 * Text a `context@1` provider added at a run start (memory spec §6.1), written only when its
 * hash differs from the plugin's previous one in the conversation. **Model-visible**: rendered
 * at its position as a system message (`pluginContextText`, nothing for empty text); a summary
 * covering it is followed by the latest non-empty one per plugin again.
 */
export const pluginContextEvent = ev("plugin_context", PluginContextSchema);

/**
 * The step's resolved tool set differs from the one the conversation's previous model request
 * offered (`toolSetChange`): tool names as the model sees them, sorted. Written before that
 * step's request, never before a conversation's first one. **Model-visible**: rendered at its
 * position as a system message (`toolsChangedText`); dropped once a summary covers it.
 */
export const toolsChangedEvent = ev(
  "tools_changed",
  z.object({ step: count, added: z.array(z.string()), removed: z.array(z.string()) }),
);

/**
 * The project a bound conversation's run read at its start (project root spec §4.4): the
 * project's name and root, its `AGENTS.md` text, and per skill its name, description and digest;
 * or, for a project the run cannot use, why (`unavailable`). The payload holds everything the
 * event renders, so the request is reconstructable from the log. A run writes it before its first
 * model call when it differs from the conversation's latest one; within a run the snapshot is
 * fixed, so the request stays append-only. **Model-visible**: rendered at its position as a
 * system message, after the agent's own instructions (`project root` spec §4.5); a summary
 * covering it is followed by the latest one again. A new event type's new content needs no
 * `DriftReason`.
 */
export const projectRootEvent = ev(
  "project_root",
  z
    .object({
      /** The project's name, as the conversation's binding resolved it. */
      project: z.string().min(1).max(255),
      /** Its root on the device, the run's working directory. */
      root: z.string().min(1).max(4096),
      /**
       * The project's `AGENTS.md` as read at run start, cut at 64 KiB by the reader (the visible
       * marker is part of that cap). Absent when the project has none (no reason, no notice:
       * spec §4.7) or is unavailable.
       */
      agentsMd: z.string().optional(),
      /** `agentsMd` ends at the reader's cap and carries the marker. Absent: not cut. */
      agentsMdTruncated: z.literal(true).optional(),
      /**
       * The run cannot use the project: its root is `gone`, `outside_mode` (the device's current
       * mode cannot read it), `unreadable`, the device offers no projects (`unsupported`), or the
       * device no longer keeps the bound name and path (`removed`); `message` says so in English
       * for the model. Set alone: no `agentsMd`, no skills.
       */
      unavailable: z
        .object({
          reason: z.enum(["gone", "outside_mode", "unreadable", "unsupported", "removed"]),
          message: z.string().min(1).max(500),
        })
        .strict()
        .optional(),
      /**
       * The project's `.agents/skills/*` SKILL.md files: name, description and a digest of the
       * file. Bodies are never recorded (`Skill` reads one on demand, and its result is a
       * `tool_result`). Empty for a project without skills; the reader keeps the first 100.
       */
      skills: z
        .array(
          z.object({
            name: z.string().refine(isSkillName, "invalid skill name"),
            description: z.string().max(4096),
            digest: z.string().min(1).max(128),
          }),
        )
        .max(SKILLS_CATALOG_MAX)
        .default([]),
      /** The project has more skill directories than `skills` was read from. Absent: all read. */
      skillsTruncated: z.literal(true).optional(),
    })
    .strict()
    .superRefine((p, ctx) => {
      if (p.unavailable === undefined) return;
      if (
        p.agentsMd !== undefined ||
        p.agentsMdTruncated !== undefined ||
        p.skillsTruncated !== undefined ||
        p.skills.length > 0
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["unavailable"],
          message: "an unavailable project carries no AGENTS.md and no skills",
        });
      }
    }),
);
