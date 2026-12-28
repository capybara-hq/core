import {
  EXEC_DROPPED_MAX,
  EXEC_MERGE_COUNT_MAX,
  EXEC_MERGE_ERROR_MAX,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { AgentDefinitionSchema } from "../../agents/definition.js";
import {
  ApproverFields,
  count,
  ev,
  ModelUsageShape,
  SubagentFinishStatusSchema,
  seqNo,
} from "./common.js";

/**
 * The first event of a sub-agent's (child) conversation (phase C, spec §6.3), written once in the
 * dispatch transaction. Request building for a `subagent` conversation takes the definition and
 * the preamble from here, never from `agent_versions`, so later changes never alter an old
 * child's request. The event itself is not rendered as a message.
 */
export const subagentStartedEvent = ev(
  "subagent_started",
  z.object({
    parent: z.object({
      conversationId: z.string(),
      runId: z.string(),
      callId: z.string(),
      step: count,
    }),
    agentType: z.string().min(1).max(130),
    template: z.object({
      source: z.enum(["general", "inline", "plugin", "agent"]),
      id: z.string().optional(),
      version: z.number().int().positive().optional(),
      plugin: z.string().optional(),
      /**
       * Plugin scope phase 2: the platform template whose content a `plugin` child ran (a
       * platform template, or an org copy linked to one, recorded under the copy's `id`). Absent
       * = the org's own template. Eval metadata, not model-visible.
       */
      platformTemplateId: z.string().optional(),
      /**
       * Phase D: the child runs a forked skill a person invoked (display and eval metadata, not
       * model-visible).
       */
      invokedSkill: z
        .object({ id: z.string(), version: z.number().int(), name: z.string() })
        .optional(),
    }),
    /** The effective (narrowed) definition, frozen at dispatch. */
    definition: AgentDefinitionSchema,
    /**
     * `SUBAGENT_PREAMBLE` at dispatch time. Children dispatched between skills default-on and
     * template skills written as invocations end it with the line naming a template's skills
     * the child loads first (`Before you start, load these skills with Skill: …`).
     */
    preamble: z.string(),
    /** The child's step limit; 0 = no limit (`runtime.maxSteps` 0, no template limit). */
    maxSteps: z.number().int().nonnegative(),
    warnings: z.array(z.string()).optional(),
  }),
);

/**
 * Parent log (phase C, spec §14.1): the `Agent` call `callId` started (or resumed) the sub-agent
 * `subagentId` (its child conversation id) with run `childRunId`. Not model-visible: the model
 * sees the call's tool_call / tool_result pair.
 */
export const subagentDispatchedEvent = ev(
  "subagent_dispatched",
  z.object({
    step: count,
    callId: z.string(),
    subagentId: z.string(),
    childRunId: z.string(),
    agentType: z.string(),
    description: z.string(),
    resumed: z.boolean(),
    model: z.object({ provider: z.string(), model: z.string() }),
    tierFallback: z.boolean().optional(),
    /**
     * Phase D: the seq of the person's fork invocation this dispatch runs (`callId` is
     * `skill-<seq>`, step 0, no tool call); absent for an `Agent` call.
     */
    invokedSeq: seqNo.optional(),
  }),
);

/**
 * Root log (agent map spec §7): a sub-agent `subagentId` of the tree, at any depth, waits for a
 * person (approval, input or a connection). Not model-visible. `path`: the child conversation ids
 * from the root's child down to `subagentId` (`[subagentId]` for a child of the root); logged under
 * the root run that last dispatched the root's child on that path.
 */
export const subagentWaitingEvent = ev(
  "subagent_waiting",
  z.object({
    subagentId: z.string(),
    childRunId: z.string(),
    path: z.array(z.string()).min(1).max(16),
    kind: z.enum(["approval", "input", "connect"]),
    approvalId: z.string().optional(),
    questionId: z.string().optional(),
    toolKey: z.string(),
    expiresAt: z.string().optional(),
    /** An approval's approver (`kind: "approval"` only), as in `approval_requested`. */
    requestedFor: ApproverFields.requestedFor.optional(),
    approverRole: ApproverFields.approverRole.optional(),
    /** The child's input request is a watched wait (`kind: "input"`): a wait card in the root. */
    watch: z.literal(true).optional(),
  }),
);

/** Parent log: a sub-agent's run ended. Not model-visible (its reply is the call's tool_result). */
export const subagentFinishedEvent = ev(
  "subagent_finished",
  z.object({
    subagentId: z.string(),
    childRunId: z.string(),
    callId: z.string(),
    status: SubagentFinishStatusSchema,
    errorCode: z.string().optional(),
    toolCalls: count,
    durationMs: count,
    usage: z.object(ModelUsageShape),
  }),
);

/**
 * Parent log (agent map spec §4.5, §5.2): a sub-agent `subagentId` (its child conversation id)
 * handed back a report (`SubagentHandback`), sent a note (`SendMessage to: "parent"`) or its run
 * `childRunId` finished. **Model-visible**: absorbed like an interjection and rendered as a system
 * message (`renderSubagentDelivery`). A finish after a handback carries `text: ""` and
 * `handedBack: true` and renders as one status line, except that a run that handed back and
 * `completed` writes no finished delivery at all (acceptance 2026-11-07); a finish without a handback carries the child's
 * final reply, a failed finish its error message (`errorCode` the code), an aborted one no text
 * (`abortedBy` who stopped it), with `subagent_finished`'s vocabulary. `status` is present exactly
 * on `kind: "finished"`. `triggerAccountId`: the child run's trigger account, the one a wake runs
 * as (§7).
 */
export const subagentDeliveryEvent = ev(
  "subagent_delivery",
  z
    .object({
      subagentId: z.string(),
      childRunId: z.string(),
      description: z.string(),
      kind: z.enum(["report", "note", "finished"]),
      text: z.string().max(200_000),
      /** `kind: "finished"` only (required there). */
      status: SubagentFinishStatusSchema.optional(),
      /** `kind: "finished"` only: a report was handed back before the run finished. */
      handedBack: z.boolean().optional(),
      /** `status: "failed"` only: the child run's error code. */
      errorCode: z.string().optional(),
      /** `status: "aborted"` only: a person stopped it, or the kernel on its parent's behalf. */
      abortedBy: z.enum(["user", "parent"]).optional(),
      triggerAccountId: z.string(),
    })
    .superRefine((p, ctx) => {
      if ((p.kind === "finished") !== (p.status !== undefined)) {
        ctx.addIssue({
          code: "custom",
          path: ["status"],
          message: "status is required on a finished delivery and allowed only there",
        });
      }
    }),
);

/**
 * Phase D (spec §6.3): the report of the sub-agent that ran a person's fork invocation
 * (`invokedSeq`), written once (idem `skill_fork_result:<seq>`) before the parent's next model
 * call. **Model-visible**: request building renders `text` as user content right after the
 * invocation message. `subagentId` / `childRunId` are absent when no sub-agent ran (refused, or
 * the run ended before it started).
 */
export const skillForkResultEvent = ev(
  "skill_fork_result",
  z.object({
    invokedSeq: seqNo,
    subagentId: z.string().optional(),
    childRunId: z.string().optional(),
    text: z.string(),
  }),
);

/**
 * A background Bash task ended (spec 2026-11-05-background-bash-design §2). Model-visible: it is
 * absorbed like an interjection and rendered as a system message (`renderBackgroundFinished`).
 * `reported`: a TaskOutput or TaskStop in the same run already told the model; it is absorbed
 * like any other, renders as one short line and never wakes a run. `lastLines` is the tail of
 * the task's output.
 */
export const backgroundTaskFinishedEvent = ev(
  "background_task_finished",
  z.object({
    taskId: z.string().min(1).max(64),
    description: z.string(),
    status: z.enum(["completed", "failed", "stopped", "timed_out", "lost"]),
    exitCode: z.number().int().nullable(),
    elapsedMs: count,
    lastLines: z.string().max(4000),
    outputPath: z.string(),
    reported: z.boolean(),
    lostReason: z.string().optional(),
    /**
     * The finish never wakes a run, but the next run absorbs it like any other (background
     * Bash §3): `person`, a person stopped the task (the conversation's background section);
     * `deletion`, the conversation was being deleted; `subagent_end`, the sub-agent that owns it
     * ended (a fork's run, or a stopped background sub-agent; agent map spec §5.3).
     */
    stoppedBy: z.enum(["person", "deletion", "subagent_end"]).optional(),
    /**
     * What the command's writes became on the machine, as its device reported it with the exit
     * (#1556: the overlay merge's protected paths not kept, the paths not merged and a failed
     * merge; `ExecWriteMerge`, validated by `parseExecWriteMerge`). Rendered after the summary
     * (`mergeNotes`) and shown by `TaskOutput`; absent when there is nothing to say.
     */
    merge: z
      .object({
        dropped: z.array(z.string()).max(EXEC_DROPPED_MAX).optional(),
        droppedCount: count.max(EXEC_MERGE_COUNT_MAX).optional(),
        conflicts: z.array(z.string()).max(EXEC_DROPPED_MAX).optional(),
        conflictCount: count.max(EXEC_MERGE_COUNT_MAX).optional(),
        mergeError: z.string().max(EXEC_MERGE_ERROR_MAX).optional(),
      })
      .optional(),
  }),
);

export const compactionSummaryEvent = ev(
  "compaction_summary",
  z.object({
    coversUpToSeq: seqNo,
    text: z.string(),
    /**
     * The estimated transcript input minus the stored summary output (context compaction spec
     * §4.9), so the UI needs no chunked usage to show what compaction saved.
     */
    savedTokens: count,
    /**
     * The user messages that started the run being compacted, when the summary covers them
     * (context compaction spec §4.2, revision 2026-11-15), in seq order: request building
     * re-renders exactly these after the summary text. Decided when the summary is written, so a
     * request never depends on later events. Absent when the summary covers no opening message
     * (nothing re-rendered).
     */
    openingSeqs: z.array(seqNo).optional(),
    /**
     * How the summary was written (idle compaction spec §9.4): `in_context` from the
     * conversation's last request rebuilt with the summary instruction appended (its cached
     * prefix), `transcript` from the plan's transcript. Not model-visible itself: only the
     * framing sentence after the summary reads it (context compaction spec §4.2.2), derived from
     * the log, so no `DriftReason`. Absent on summaries written before it (read as `transcript`).
     */
    method: z.enum(["transcript", "in_context"]).optional(),
    /**
     * The configured ref of the model that wrote the summary (compaction model spec §7.1): the
     * compaction model, or the conversation's on the fallback path. Not model-visible; absent
     * before it.
     */
    model: z.object({ provider: z.string(), model: z.string() }).optional(),
    /**
     * The step the compaction ran in (0 for a manual compact run), so a later compaction in the
     * same step takes the next idempotency key.
     */
    step: count,
  }),
);

export const compactionFailedEvent = ev(
  "compaction_failed",
  z.object({
    attempt: count,
    reason: z.string(),
    /**
     * The configured ref of the model whose call failed or was denied (compaction model spec
     * §7.1); not model-visible; absent when no call was built.
     */
    model: z.object({ provider: z.string(), model: z.string() }).optional(),
    /** The step the compaction ran in, as on `compaction_summary`. */
    step: count,
  }),
);

/**
 * A manual compaction (a compact run, context compaction spec §4.7) found nothing to summarize:
 * nothing precedes the kept tail (the latest user turn, or its latest tool pairs; maintainer
 * decision 2026-11-28), reason `nothing_to_summarize`. Display only, never model-visible; written
 * once per compact run. An automatic compaction's skip writes nothing. `too_few_turns` (with
 * `keepRecentTurns`) is the reason an earlier manual plan wrote, still read.
 */
export const compactionSkippedEvent = ev(
  "compaction_skipped",
  z.object({
    reason: z.enum(["nothing_to_summarize", "too_few_turns"]),
    /** The effective `keepRecentTurns` an earlier manual plan used (`too_few_turns` only). */
    keepRecentTurns: count.optional(),
    /** The user turns since the last summary (all of them without one). */
    turns: count,
    /** The step the compaction ran in (0 for a manual compact run). */
    step: count,
  }),
);

export const runFinishedEvent = ev(
  "run_finished",
  z.object({
    /**
     * `budget`: a sub-agent stopped at its parent run's token cap (phase C, spec §8.3).
     * `max_output`: the model's steps kept stopping at the output token limit (issue #951).
     */
    reason: z.enum(["completed", "max_steps", "max_duration", "budget", "max_output"]),
    consumedUpToSeq: seqNo,
  }),
);

export const runFailedEvent = ev(
  "run_failed",
  z.object({
    error: z.object({
      code: z.string(),
      message: z.string(),
      budget: z
        .object({
          scope: z.enum(["org", "member"]).optional(),
          constraint: z.enum(["tokens", "spend"]).optional(),
          resetAt: z.iso.datetime().optional(),
        })
        .optional(),
    }),
  }),
);

export const runAbortedEvent = ev(
  "run_aborted",
  z.object({
    byAccountId: z.string().nullable(),
    /**
     * `eval_stopped`: an eval's full-run replay was stopped by the eval run (only in conversations
     * with `kind = 'eval'`); the cause is in `detail`. `superseded`: an idle compact run preempted
     * by input (idle compaction spec §5.2); no account.
     */
    reason: z.enum(["user", "shutdown_exhausted", "eval_stopped", "org_deleted", "superseded"]),
    /**
     * Why an eval replay stopped (`eval_stopped`), or `wait_timeout`: a sub-agent run stopped
     * (`user`, no account) because its parent's sub-agents wait timed out (phase C).
     */
    detail: z
      .enum(["cancelled", "capped", "too_many_errors", "claim_lost", "shutdown", "wait_timeout"])
      .optional(),
  }),
);
