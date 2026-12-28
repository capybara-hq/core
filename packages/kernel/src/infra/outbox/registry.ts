import type { JobsOptions } from "bullmq";
import type { KernelQueueName } from "../queue/queue-names.js";

/** What the registry says about one job name added through the outbox (spec §3.5, §5). */
export interface OutboxJobSpec {
  /** The kernel queue the job is added to, or the queues when one job name serves several. */
  queue: KernelQueueName | readonly KernelQueueName[];
  /** One sentence: why a duplicate delivery of this job is harmless (state check, key, id). */
  idempotent: string;
  /** Repo-relative path of the file whose `@Processor` handles the job. */
  processedIn: string;
  /**
   * BullMQ options the dispatcher adds the job with over the queue defaults
   * (`QUEUE_JOB_DEFAULTS`); the job id and the delay always come from the row.
   */
  opts?: Pick<
    JobsOptions,
    "attempts" | "backoff" | "priority" | "removeOnComplete" | "removeOnFail"
  >;
}

/**
 * The external conversation calls' retry policy: 10 attempts from 2 s, doubling (about 17 min in
 * all) before the call is dropped with a failed turn; removed once done, so the same id owed again
 * (a chained send) is not deduped away.
 */
const EXTERNAL_CALL_OPTS = {
  attempts: 10,
  backoff: { type: "exponential", delay: 2_000 },
  removeOnComplete: true,
  removeOnFail: true,
} as const satisfies OutboxJobSpec["opts"];

/**
 * Every job name added through the outbox. The task that introduces a job name adds its entry; a
 * name without one does not type-check as an `OutboxJobName` (`add` does not check it at runtime).
 */
export const OUTBOX_JOBS = {
  "local-title": {
    queue: "cap-kernel-titles",
    processedIn: "packages/kernel/src/runtime/run-processors.ts",
    idempotent:
      "The worker claims the sealed first exchange once under the conversation lock before dispatch.",
    opts: { removeOnComplete: true, removeOnFail: true },
  },
  "extension-queue-effect": {
    queue: "cap-kernel-maintenance",
    processedIn: "packages/kernel/src/infra/outbox/outbox.dispatcher.ts",
    idempotent:
      "Adds a plugin queue job with a deterministic destination ID. Plugin job handlers are idempotent.",
    opts: {},
  },
  "extension-effect-redrive": {
    queue: "cap-kernel-maintenance",
    processedIn: "packages/kernel/src/ctx/durable-relay.ts",
    idempotent:
      "Verifies the original signed effect and checks its durable receipt before applying it.",
    opts: {},
  },
  "device-erasure-due": {
    queue: "cap-kernel-maintenance",
    idempotent:
      "A wakeup only scans due work. The generation and database lease fence duplicate claims.",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    opts: { attempts: 1, removeOnComplete: true, removeOnFail: true },
  },
  "device-create-reconcile": {
    queue: "cap-kernel-maintenance",
    idempotent:
      "Claims pending creates after the time gate. Frozen cleanup rechecks the pin and phase on receipt.",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    opts: {
      attempts: 5,
      backoff: { type: "exponential", delay: 30_000 },
      removeOnComplete: true,
      removeOnFail: true,
    },
  },
  "data-erasure": {
    queue: "cap-kernel-maintenance",
    idempotent:
      "Each generation claims the durable request under a row lock. Stale and completed deliveries do nothing.",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    opts: { attempts: 1, removeOnComplete: true, removeOnFail: true },
  },
  "retention-batch": {
    queue: "cap-kernel-maintenance",
    idempotent:
      "Locks the work row and checks the queued generation before committing one batch and its continuation",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    opts: { attempts: 5, backoff: { type: "exponential", delay: 5000 }, removeOnComplete: true },
  },
  // `automations/job-ids.ts` TRIGGER_DISPATCH_JOB: owed by the transaction that stores a trigger
  // event (`TriggerEventsService.emit`, collaboration spec §4.2), under `trigger-dispatch-<eventId>`
  "trigger-dispatch": {
    queue: "cap-kernel-maintenance",
    idempotent:
      "Dispatches one stored event by id; the dispatcher reads the event's state and delivers each automation at most once (deliveries keyed by automation and event)",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    opts: { attempts: 10, backoff: { type: "exponential", delay: 5000 }, removeOnComplete: true },
  },
  // `automations/job-ids.ts` AUTOMATION_COALESCE_JOB: owed by the dispatch that opens a window of
  // events for one (automation, subject) pair (`TriggerDispatcher`, collaboration spec §4.7), under
  // `<coalesceJobId(automation, subject)>-<first event id>`, due when the window closes
  "automation-coalesce": {
    queue: "cap-kernel-maintenance",
    idempotent:
      "Flushes the pair's deliveries still waiting for a run under the automation row lock; a repeat finds none and records nothing",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    // removed once done, so a later window's add is never swallowed by a kept job
    opts: {
      attempts: 10,
      backoff: { type: "exponential", delay: 5000 },
      removeOnComplete: true,
      removeOnFail: true,
    },
  },
  // `files/blob-objects.ts` BLOB_DELETE_JOB: owed with a blob turned `deleting` (an upload dropped
  // before use whose own blob nothing else points at; the blob sweep; a hashing merge's
  // duplicate), under `blobDeleteJobId`
  "blob-delete": {
    queue: "cap-kernel-maintenance",
    idempotent:
      "Deletes the object and row only of a blob still in deleting status that no file or share points at; deleting a missing object is a no-op",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    // removed on failure too: the blob sweep owes a stale deletion again under the same id
    opts: {
      attempts: 10,
      backoff: { type: "exponential", delay: 5000 },
      removeOnComplete: true,
      removeOnFail: true,
    },
  },
  // `files/hash-job.ts` FILE_LIBRARY_HASH_JOB: the hashing dispatcher, owed by the hourly kickoff
  // under its own name as id
  "file-library-hash": {
    queue: "cap-kernel-maintenance",
    idempotent:
      "Owes each org's first hashing batch under a deterministic id; a second run owes the same ids, deduplicated",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    // removed either way, so the next kickoff can owe it again
    opts: {
      attempts: 5,
      backoff: { type: "exponential", delay: 5000 },
      removeOnComplete: true,
      removeOnFail: true,
    },
  },
  // `files/hash-job.ts` FILE_LIBRARY_HASH_ORG_JOB: one org's hashing batch, owed by the dispatcher
  // and by the previous batch, under `fileLibraryHashOrgJobId`
  "file-library-hash-org": {
    queue: "cap-kernel-maintenance",
    idempotent:
      "Holds the org's hashing lock and re-checks each blob under its row lock and the hash's lock; a blob already hashed or merged is skipped",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    opts: {
      attempts: 5,
      backoff: { type: "exponential", delay: 5000 },
      removeOnComplete: true,
      removeOnFail: true,
    },
  },
  // `files/blob-objects.ts` FILE_RELEASE_JOB: owed, deferred, by every discard and draft cleanup
  // of an upload, under `fileReleaseJobId`
  "file-release": {
    queue: "cap-kernel-maintenance",
    idempotent:
      "Re-reads the deleted file under its row lock and releases its blob only while nothing else points at it, or deletes its own staging key; a second run finds nothing to do",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    opts: { attempts: 10, backoff: { type: "exponential", delay: 5000 }, removeOnComplete: true },
  },
  // `files/blob-objects.ts` FILE_STAGING_DELETE_JOB: owed by a finalize that reused another blob, a
  // discard and the draft cleanup, under `fileStagingDeleteJobId`
  "file-staging-delete": {
    queue: "cap-kernel-maintenance",
    idempotent:
      "Deletes the file's own staging key only when the file is no longer uploading and no blob names that key; deleting a missing object is a no-op",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    opts: { attempts: 10, backoff: { type: "exponential", delay: 5000 }, removeOnComplete: true },
  },
  // `themes/platform-icon-objects.ts` PLATFORM_ICON_DELETE_JOB: owed by an icon upload (its own
  // object's delayed orphan check), a replace and a clear (the object the row stopped naming)
  "platform-icon-delete": {
    queue: "cap-kernel-maintenance",
    idempotent:
      "Deletes one icon object only when the purpose's row does not name it, under the purpose's lock; deleting a missing object is a no-op",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    // removed on failure too: the ids are content addressed, so a kept failed job would swallow a
    // later owing of the same deletion
    opts: {
      attempts: 10,
      backoff: { type: "exponential", delay: 5000 },
      removeOnComplete: true,
      removeOnFail: true,
    },
  },
  // `git/run-end.ts` GIT_FETCH_AUDIT_JOB: owed by a run's terminal transaction when the run counted
  // git fetches (`RunFinish`), under `gitFetchAuditJobId`
  "git-fetch-audit": {
    queue: "cap-kernel-maintenance",
    idempotent:
      "Writes the run's git.fetch rows only when it has none yet, then drops its counters; a repeat finds rows or no counters",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    opts: { attempts: 5, backoff: { type: "exponential", delay: 5000 }, removeOnComplete: true },
  },
  // `client/browser-kill.ts` CLIENT_KILL_JOB: owed by a revocation that takes browser full access
  // from a revision (`ExtensionRevocations`, plan task 1.5b), under `clientKillJobId`
  "client-kill": {
    queue: "cap-kernel-maintenance",
    idempotent:
      "Publishes the kill of one grant generation to the UI streams; a page reloads at most once per kill, so a repeat is harmless",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    opts: { attempts: 5, backoff: { type: "exponential", delay: 1000 }, removeOnComplete: true },
  },
  "client-kill-exposure-v1": {
    queue: "cap-client-kill-exposure",
    idempotent:
      "The exact revision and generation identify one report, committed together with its audit.",
    processedIn: "packages/kernel/src/client/kill-exposure.processor.ts",
    opts: { attempts: 10, backoff: { type: "exponential", delay: 5000 }, removeOnComplete: true },
  },
  "client-kill-notify-v1": {
    queue: "cap-client-kill-exposure",
    idempotent:
      "Repeats the browser notification safely. Delivery targets are deleted after publication.",
    processedIn: "packages/kernel/src/client/kill-exposure.processor.ts",
    opts: { attempts: 10, backoff: { type: "exponential", delay: 5000 }, removeOnComplete: true },
  },
  "permission-approval-recheck": {
    queue: "cap-kernel-maintenance",
    idempotent:
      "Reads the current revision and resumes only waiting runs without another pending wait; queued runs are unchanged.",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    opts: { attempts: 5, backoff: { type: "exponential", delay: 5000 }, removeOnComplete: true },
  },
  "e2b-template-build": {
    queue: "cap-kernel-maintenance",
    idempotent:
      "The stored attempt fences duplicate deliveries. Create reuses the durable build ID as its idempotency key.",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    opts: { attempts: 5, backoff: { type: "exponential", delay: 5000 }, removeOnComplete: true },
  },
  "sandbox-operation-reconcile": {
    queue: "cap-kernel-maintenance",
    idempotent:
      "records unknown outcomes and leaves execution to the current run/tool claim; never dispatches a native operation",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    opts: { attempts: 5, backoff: { type: "exponential", delay: 5000 }, removeOnComplete: true },
  },
  "sandbox-operation-revoke": {
    queue: "cap-kernel-maintenance",
    idempotent:
      "persists an operation tombstone and acknowledges only a successful idempotent provider revoke",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    opts: { attempts: 10, backoff: { type: "exponential", delay: 5000 }, removeOnComplete: true },
  },
  // `sandbox/operation-intents.ts` HOLDER_REVOKE: owed before a crashed sandbox holder's record is
  // forgotten, under `sandbox-holder-revoke-<deviceId>-<token>`
  "sandbox-holder-revoke": {
    queue: "cap-kernel-maintenance",
    idempotent:
      "revokes only the holder's intents still admitted, dispatching or started-or-unknown; a revoked one is left as it is",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    opts: { attempts: 10, backoff: { type: "exponential", delay: 5000 }, removeOnComplete: true },
  },
  // `runtime/run-jobs.ts` RUN_JOB: one name on both run queues (a sub-agent's runs go to the
  // sub-agent queue), under the job ids `runJobId` builds and, for a waiting run's resume
  // (`RunResume.resumeIn`), `resumeJobId`
  run: {
    queue: ["cap-kernel-runs", "cap-kernel-subagent-runs"],
    idempotent:
      "the run worker starts only a run in `queued` state for this job's runId; a finished run's job only repeats the idempotent post-run ensureRun, a waiting run's does nothing",
    processedIn: "packages/kernel/src/runtime/run-processors.ts",
    // one attempt (the run's own paths handle failures); removed once done, so the next run of the
    // same trigger can take the id again (the post-run ensureRun, R34)
    opts: { attempts: 1, removeOnComplete: true, removeOnFail: true },
  },
  // `runtime/run-jobs.ts` ENSURE_RUN_JOB: the ensure-run backstop owed with every message, queue
  // change, background task finish, sub-agent delivery and run end (spec §6), under the job ids
  // `ensureRunJobId` builds
  "ensure-run": {
    queue: "cap-kernel-maintenance",
    idempotent:
      "ensureRun decides from the conversation's state; with nothing unconsumed it is a no-op",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    // removed once done (the queue defaults keep finished jobs), so a later write under the same
    // seq (a queue change writes no event of its own) owes a job that is not deduped away
    opts: { removeOnComplete: true, removeOnFail: true },
  },
  // `runtime/waits.ts` WAIT_TIMEOUT_JOB: owed with the suspend that sets a run `waiting`, under
  // `waitTimeoutJobId`, with `runAt` = the wait's deadline (spec §6 "Resumes and timeouts")
  "wait-timeout": {
    queue: "cap-kernel-maintenance",
    idempotent:
      "a timeout acts only on a still-pending wait (a row lock and status check) and a resume starts only a waiting run with nothing else pending",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    // retried while PG is briefly unavailable; removed once done
    opts: {
      attempts: 5,
      backoff: { type: "exponential", delay: 5_000 },
      removeOnComplete: true,
      removeOnFail: true,
    },
  },
  // `tools/tool-watch-queue.ts` TOOL_WATCH_JOB: the first poll of a watched question, owed with
  // its ask under `toolWatchJobId`; later polls re-delay the same job (browser long waits §5.3)
  "tool-watch": {
    queue: "cap-kernel-tool-watch",
    idempotent:
      "deterministic job id per question; the job re-reads the question and acts only while it is pending, and the wake is conditional on pending under the row lock",
    processedIn: "packages/kernel/src/tools/tool-watch.processor.ts",
    // one job polls a wait of up to a day: kernel errors are re-delayed in the job itself; only a
    // failing re-delay (Redis gone) uses an attempt, retried every 10 s for a day's worth
    opts: {
      attempts: 8_640,
      backoff: { type: "fixed", delay: 10_000 },
      removeOnComplete: true,
      removeOnFail: true,
    },
  },
  // `runtime/subagents/tree-jobs.ts` STOP_TREE_JOB: owed by a run's terminal transaction that
  // leaves an active fork child (or a person-stopped sub-agent's descendants), under
  // `stopChildrenJobId`, and by a root's delete, under `stopDeletedTreeJobId` (spec §6)
  "stop-tree": {
    queue: "cap-kernel-maintenance",
    idempotent: "stopping a stopped run is a no-op",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    // retried while PG is briefly unavailable; removed once done
    opts: {
      attempts: 5,
      backoff: { type: "exponential", delay: 5_000 },
      removeOnComplete: true,
      removeOnFail: true,
    },
  },
  // `orgs/offboarding.ts` RUN_STOP_JOB: owed by the offboard transaction for each of the departed
  // member's active runs in the org, under `runStopJobId` (spec §8.1)
  "stop-deleted-org": {
    queue: "cap-kernel-maintenance",
    idempotent: "only active runs are settled and only running background tasks are stopped",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    opts: {
      attempts: 5,
      backoff: { type: "exponential", delay: 5_000 },
      removeOnComplete: true,
      removeOnFail: { age: 7 * 86_400, count: 1_000 },
    },
  },
  "run-stop": {
    queue: "cap-kernel-maintenance",
    idempotent: "stopping a finished run is a no-op",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    // retried while PG or Redis is briefly unavailable; removed once done; a job that failed every
    // attempt is kept a week (no sweep stops the run after it: the failure must stay visible)
    opts: {
      attempts: 5,
      backoff: { type: "exponential", delay: 5_000 },
      removeOnComplete: true,
      removeOnFail: { age: 7 * 86_400, count: 1_000 },
    },
  },
  "sandbox-reset-files": {
    queue: "cap-kernel-maintenance",
    idempotent: "under the exclusive device lease a completed reset advances fs_resets",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    opts: {
      attempts: 5,
      backoff: { type: "exponential", delay: 30_000 },
      removeOnComplete: true,
      removeOnFail: true,
    },
  },
  // `sandbox/jobs.ts` SANDBOX_DESTROY_FOR_JOB: owed by the transaction that soft-deletes a device
  // (its deletion, offboarding), under `deviceDestroyJobId` (spec §8.1)
  "sandbox-destroy-for": {
    queue: "cap-kernel-maintenance",
    idempotent: "destroying a destroyed device is a no-op",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    // the options the direct enqueue had: retried while the provider is down
    opts: {
      attempts: 5,
      backoff: { type: "exponential", delay: 30_000 },
      removeOnComplete: true,
      removeOnFail: 100,
    },
  },
  // `runtime/subagents/tree-jobs.ts` DELIVER_TO_PARENT_JOB: owed by a sub-agent run's terminal
  // transaction, under `deliverToParentJobId` (spec §6)
  "deliver-to-parent": {
    queue: "cap-kernel-maintenance",
    idempotent: "the delivery's idempotency key is the child run id",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    opts: {
      attempts: 5,
      backoff: { type: "exponential", delay: 5_000 },
      removeOnComplete: true,
      removeOnFail: true,
    },
  },
  // `runtime/idle-compaction-jobs.ts` IDLE_COMPACTION_JOB: owed by the terminal transaction of a
  // chat run that passed the arm decision (`RunFinish.finishIn`), under `idleCompactionJobId`, with
  // `runAt` shortly before the run's prompt cache expires (idle compaction spec §4.2, S4)
  "idle-compaction": {
    queue: "cap-kernel-maintenance",
    idempotent:
      "the job re-reads the conversation and starts at most one idle compact run under the conversation row lock, only while no event other than a run-less side-call usage follows armedSeq; a duplicate delivery finds the first delivery's run_started or its active compact run and does nothing",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    opts: {
      attempts: 2,
      backoff: { type: "fixed", delay: 5_000 },
      removeOnComplete: true,
      removeOnFail: true,
    },
  },
  // `runtime/usage-report-jobs.ts` USAGE_REPORT_JOB: owed with the usage it reports (a `usage`
  // event or a `model_usage` row) while some plugin subscribes, under `usageReportJobId` /
  // `modelUsageJobId` (spec §8.1)
  "usage-report": {
    queue: "cap-kernel-usage-report",
    idempotent:
      "handlers are idempotent by eventId (the event's `<conversationId>/<seq>` or the model_usage row id), and the job's `pending` list keeps a retry from reaching plugins already served",
    processedIn: "packages/kernel/src/runtime/run-processors.ts",
    // first attempt plus 5 retries, 2 s doubling (F11); finished jobs kept a day so a re-add of the
    // same id (a crash between the add and the row's delete) dedupes; failed ones a week; both
    // capped by count (I-2: a long outage of a billing endpoint cannot grow Redis)
    opts: {
      attempts: 6,
      backoff: { type: "exponential", delay: 2_000 },
      removeOnComplete: { age: 24 * 3600, count: 100_000 },
      removeOnFail: { age: 7 * 86_400, count: 100_000 },
    },
  },
  // `channels/deliver-job.ts` DELIVER_JOB: owed by every event append of a conversation with a
  // channel target (a reply, an approval decision, a question answer, a wait stop) and by binding
  // a conversation to its target, under `deliverJobId` (spec §8.1)
  deliver: {
    queue: "cap-kernel-channels",
    idempotent:
      "a delivery resumes from the conversation's delivered seq under a per-conversation lock and sends with idempotency keys, so a second job sends nothing twice",
    processedIn: "packages/kernel/src/channels/channels.module.ts",
    // the platform's retry-after, else exponential (the processor's `deliver` backoff strategy);
    // behind inbound jobs; removed once done, so a later append's id is never deduped away
    opts: {
      attempts: 8,
      backoff: { type: "deliver" },
      priority: 10,
      removeOnComplete: true,
      removeOnFail: true,
    },
  },
  // `channels/deliver-job.ts` RESUME_JOB: owed by the update that lets a connection deliver again
  // (re-enabled, or credentials rotated while active), under `resumeJobId` (one per update)
  "channel-resume": {
    queue: "cap-kernel-channels",
    idempotent:
      "the catch-up re-reads which of the connection's conversations lag their log and adds their delivery jobs, and a delivery resumes from the delivered seq under a per-conversation lock, so a second catch-up sends nothing twice",
    processedIn: "packages/kernel/src/channels/channels.module.ts",
    // retried while PG or Redis is briefly unavailable; behind inbound jobs like a delivery;
    // removed once done
    opts: {
      attempts: 5,
      backoff: { type: "exponential", delay: 5_000 },
      priority: 10,
      removeOnComplete: true,
      removeOnFail: true,
    },
  },
  "plugin-effect": {
    queue: "cap-kernel-plugin-effects",
    idempotent:
      "one organization lock and a pending generation check fence each effect; the recovery tick re-owes that generation",
    processedIn: "packages/kernel/src/catalog/scope-sync-workers.ts",
    opts: { removeOnComplete: true, removeOnFail: true },
  },
  // `automations/job-ids.ts` AUTOMATION_FIRE_JOB: owed by the transaction that writes a pending task run
  // (the scan's tick, a person's "run now"), under `automationFireJobId` (spec §8.1)
  "automation-fire": {
    queue: "cap-kernel-maintenance",
    idempotent:
      "a fire acts only on a pending task run, under its row lock; a retried start reuses what the first one made",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    // a few retries while PG is briefly unavailable; removed once done
    opts: {
      attempts: 3,
      backoff: { type: "exponential", delay: 2_000 },
      removeOnComplete: true,
      removeOnFail: true,
    },
  },
  // `automations/job-ids.ts` AUTOMATION_SETTLE_JOB: the claimed check, owed by the fire job's claim (the
  // transaction that writes `fired_at`) with `runAt` 10 min on, under `automationSettleJobId` (a run
  // still in flight owes the next check an hour on); the unfired check, owed with the task run
  // (scan tick, "run now") under `automationSettleUnfiredJobId` (ruling R26)
  "automation-settle": {
    queue: "cap-kernel-maintenance",
    idempotent:
      "a check acts only on a task run still pending (claimed for the claimed check, unclaimed for the unfired one), under the task and run row locks, so a run claimed, started, ended or skipped since is left as it is",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    // retried while PG is briefly unavailable; removed once done
    opts: {
      attempts: 5,
      backoff: { type: "exponential", delay: 5_000 },
      removeOnComplete: true,
      removeOnFail: true,
    },
  },
  // `background/wake-rules.ts` BG_WAKE_JOB: owed by the `ensureRun` transaction that finds a
  // conversation's wake inside its wake window, under `bgWakeJobId`, with `runAt` = the window's
  // end (background Bash spec §3)
  "bg-wake": {
    queue: "cap-kernel-maintenance",
    idempotent:
      "the wake only calls ensureRun, which decides from the conversation's state under its row lock, so a wake with nothing unconsumed or an active run starts nothing",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    // the options the direct enqueue had (the queue's default retries): removed once done, so a
    // later window's wake is never deduped away (a job that fired early owes its next retry id)
    opts: { removeOnComplete: true, removeOnFail: true },
  },
  // `evals/jobs.ts` EVAL_CASE_JOB: owed by an eval run's start transaction (the run row and its
  // pending results), one per case, under `evalJobId`
  "eval-case": {
    queue: "cap-kernel-evals",
    idempotent:
      "a case job replays only the case's unfinished results (and pending judgements) of a still-active run, each under a fresh claim, so a second job writes no result twice",
    processedIn: "packages/kernel/src/evals/evals.module.ts",
    // the options the direct enqueue had: transient failures outside the handler (PG, Redis)
    // retried with backoff; removed once done, failed ones kept (by count)
    opts: {
      attempts: 3,
      backoff: { type: "exponential", delay: 1000 },
      removeOnComplete: true,
      removeOnFail: 1000,
    },
  },
  // `tools/connector-tools-jobs.ts` CONNECTOR_TOOLS_JOB: owed by a deferred connector create, an
  // org admin's save that turns a connector ready, and a personal connector's first member
  // credential, under `connectorToolsJobId` (plugin pages spec §5.2.1)
  "connector-tools-list": {
    queue: "cap-connector-tools",
    idempotent:
      "Lists the connector's current tools and stores them with the drift compare-and-write under the connector's row lock; a second listing finds the same snapshot and changes nothing",
    processedIn: "packages/kernel/src/tools/connector-tools.processor.ts",
    // 5 attempts, 10 s doubling (an endpoint briefly down); finished and failed jobs removed (each
    // owing has its own id); a connector still without tools is picked up by the drift scan
    opts: {
      attempts: 5,
      backoff: { type: "exponential", delay: 10_000 },
      removeOnComplete: true,
      removeOnFail: true,
    },
  },
  // `extensions/db-login-jobs.ts` EXTENSION_DB_RECONCILE_JOB: owed by every writer of an
  // extension login's desired state or generation (`ExtensionDbLogins`, the reconcile's purge
  // settling), under `extension-db-reconcile-<name>-<generation>` (provisioning spec)
  "extension-db-reconcile": {
    queue: "cap-extension-db-reconcile",
    idempotent:
      "Re-reads the login row under the extension's lock and converges the role, schema and handoff to its current desired state, so a duplicate or stale job repeats the same idempotent steps",
    processedIn: "packages/kernel/src/extensions/db-login-reconcile.processor.ts",
    // 10 attempts, 5 s doubling (9 waits, about 43 minutes) for retryable outcomes: a migration holding the
    // schema lock, surviving sessions, a lost provisioner connection; each generation has its own
    // id, so finished and failed jobs are removed
    opts: {
      attempts: 10,
      backoff: { type: "exponential", delay: 5_000 },
      removeOnComplete: true,
      removeOnFail: true,
    },
  },
  // `catalog/template-connector-jobs.ts` TEMPLATE_CONNECTORS_JOB: owed by an install's commit
  // (`PluginInstaller.markInstalled`) and an org switching an extension on
  // (`OrgExtensionConfigs.put`), under `templateConnectorsJobId` (ruling R27)
  "template-connectors-ensure": {
    queue: "cap-template-connectors",
    idempotent:
      "Creates only the template connectors the org never had, each under the org row lock with that rule re-checked, so a second ensure finds them and creates nothing",
    processedIn: "packages/kernel/src/catalog/template-connectors.processor.ts",
    // 8 attempts, 5 s doubling (about 10 minutes: a connector extension enabled by the owing
    // transaction loads on the replica within it); finished and failed jobs removed (each owing
    // has its own id)
    opts: {
      attempts: 8,
      backoff: { type: "exponential", delay: 5_000 },
      removeOnComplete: true,
      removeOnFail: true,
    },
  },
  // `push/jobs.ts` PUSH_FANOUT_JOB: one per trigger event, owed in the event's transaction by
  // `PushOwed` under `pushFanoutJobId` (`push-fanout-<eventId>`, mobile app spec §9.4)
  "push-fanout": {
    queue: "cap-push-deliver",
    idempotent: "Owes delivery jobs under deterministic ids; a repeat owes nothing new",
    processedIn: "packages/kernel/src/push/push-processor.ts",
    // 5 attempts, 5 s doubling (PG briefly unavailable); finished and failed jobs kept a day, so
    // an add of the same id within it is swallowed
    opts: {
      attempts: 5,
      backoff: { type: "exponential", delay: 5_000 },
      removeOnComplete: { age: 86_400 },
      removeOnFail: { age: 86_400 },
    },
  },
  // `push/jobs.ts` PUSH_DELIVER_JOB: one per event and registration, owed by the push fanout
  // under `pushDeliverJobId` (`push-<eventId>-<registrationId>`, mobile app spec §9.4)
  "push-deliver": {
    queue: "cap-push-deliver",
    idempotent:
      "Completed jobs are kept a day under the deterministic id, so a repeated add is swallowed; a missing registration ends the job",
    processedIn: "packages/kernel/src/push/push-processor.ts",
    // 5 attempts, 10 s doubling (transient and rate_limited answers, timeouts); finished and
    // failed jobs kept a day, so an add of the same id within it is swallowed
    opts: {
      attempts: 5,
      backoff: { type: "exponential", delay: 10_000 },
      removeOnComplete: { age: 86_400 },
      removeOnFail: { age: 86_400 },
    },
  },
  // `device-access/conversation-notices.ts` CONVERSATION_NOTICE_JOB: owed by a conversation's
  // deletion with its notice row, under `conversationNoticeJobId` (close tabs on delete §4.1)
  "device-conversation-notice": {
    queue: "cap-kernel-maintenance",
    idempotent:
      "the attempt claims the notice row (a lease) and the service's handling is idempotent; a delivered notice deleted its row, so a repeat finds none",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    opts: { attempts: 1, removeOnComplete: true, removeOnFail: true },
  },
  // `sandbox/loopback-grants.ts` LOOPBACK_REFRESH_JOB: owed by a loopback grant, a revoke, the
  // expiry pass, a root's deletion and every revoking ceiling publication, per (device, service),
  // under `loopbackRefreshJobId` (browser loopback port grants design §4)
  "device-loopback-refresh": {
    queue: "cap-kernel-maintenance",
    idempotent:
      "the refresh sends the whole live set to an ifRunning ensure; a repeat sends the same set and the machine keeps the service",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    opts: {
      attempts: 3,
      backoff: { type: "exponential", delay: 5_000 },
      removeOnComplete: true,
      removeOnFail: true,
    },
  },
  "device-host-intent": {
    queue: "cap-kernel-maintenance",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    idempotent:
      "The host intent is claimed once before ensure. A claimed dispatch is never replayed.",
    opts: { attempts: 5, backoff: { type: "exponential", delay: 2000 }, removeOnComplete: true },
  },
  "device-withdraw": {
    queue: "cap-kernel-maintenance",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    idempotent: "Only the locked generation and current device cursor advance the withdrawal.",
    opts: { attempts: 10, backoff: { type: "exponential", delay: 2000 }, removeOnComplete: true },
  },
  "device-grant": {
    queue: "cap-kernel-maintenance",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    idempotent:
      "Recheck the exact revision, placement or binding under lock. Only an exact receipt clears debt.",
    opts: {
      attempts: 5,
      backoff: { type: "exponential", delay: 2000 },
      removeOnComplete: true,
      removeOnFail: true,
    },
  },
  "device-lower-ceiling": {
    queue: "cap-kernel-maintenance",
    idempotent:
      "Consume only the matching enrollment and revision at the head of the reduction queue after an exact receipt.",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    opts: {
      attempts: 5,
      backoff: { type: "exponential", delay: 2000 },
      removeOnComplete: true,
      removeOnFail: true,
    },
  },
  "service-access-minute": {
    queue: "cap-kernel-maintenance",
    idempotent: "Only one transaction closes a minute and writes its immutable access counts.",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    opts: {
      attempts: 10,
      backoff: { type: "exponential", delay: 5000 },
      removeOnComplete: true,
      removeOnFail: true,
    },
  },
  "service-network-prune": {
    queue: "cap-kernel-maintenance",
    idempotent: "Deletes only expired evidence and already published minutes under a device lock.",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    opts: {
      attempts: 10,
      backoff: { type: "exponential", delay: 5000 },
      removeOnComplete: true,
      removeOnFail: true,
    },
  },
  "sandbox-network-apply": {
    queue: "cap-kernel-maintenance",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    idempotent:
      "Re-read current permission publication and installed evidence under the device lease. Replays never start an instance or install a captured policy.",
    opts: {
      // Retry for three days, retaining failed jobs and pending installation evidence for recovery.
      attempts: 8_640,
      backoff: { type: "fixed", delay: 30000 },
      removeOnComplete: true,
      removeOnFail: false,
    },
  },
  "service-network": {
    queue: "cap-kernel-maintenance",
    idempotent:
      "Only the current generation can publish or acknowledge a service network replacement.",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    opts: {
      attempts: 3,
      backoff: { type: "exponential", delay: 1000 },
      removeOnComplete: true,
      removeOnFail: true,
    },
  },
  // `sandbox/private-hosts.ts` PRIVATE_HOST_REVOKE_JOB: owed by the transaction that revokes a
  // remembered private host (`DevicePrivateHosts.revoke`), under `privateHostRevokeJobId`, and
  // owed again by `PrivateHostKills.sweep` under `<that id>-w<window>` while the kill stays owed.
  // The retries below are a fast path: the row (`kill_acked_at` null) is what keeps it owed
  "device-private-host-revoke": {
    queue: "cap-kernel-maintenance",
    idempotent:
      "kills the row's recorded exec tags and then sets kill_acked_at; an acknowledged row does nothing, and killing a tag that no longer runs is a no-op",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    opts: {
      attempts: 10,
      backoff: { type: "exponential", delay: 5_000 },
      removeOnComplete: true,
      removeOnFail: true,
    },
  },
  // `background/machine-revoked-job.ts` BACKGROUND_MACHINE_REVOKED_JOB: owed by the transaction
  // that revokes a device's machine (`revokeEnrollment`: a logout, a sign-out, a deletion, a
  // replacement, an account sign-out) while a background task still runs on it, under
  // `backgroundMachineRevokedJobId`
  "background-machine-revoked": {
    queue: "cap-kernel-maintenance",
    idempotent:
      "finishes only tasks still running on the revoked machine, each by one conditional update from running, so a second delivery finds none",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    opts: {
      attempts: 10,
      backoff: { type: "exponential", delay: 5_000 },
      removeOnComplete: true,
      removeOnFail: true,
    },
  },
  // `device-access/host-service-stop.ts` HOST_SERVICES_STOP_JOB: owed by the transaction that
  // switches an extension off in an org (`OrgExtensionConfigs`) or on the deployment
  // (`ExtensionAdminOps`), under `hostServicesStopJobId` (local agents spec, call 5)
  "device-host-services-stop": {
    queue: "cap-kernel-maintenance",
    idempotent:
      "Stops the extension's host services on the devices that started one; stopping a service that is not running is a no-op",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    opts: {
      attempts: 10,
      backoff: { type: "exponential", delay: 5_000 },
      removeOnComplete: true,
      removeOnFail: true,
    },
  },
  // `device-access/host-service-stop.ts` DEVICE_PROVIDER_OFF_JOB: owed by the transaction that
  // switches a device provider off in an org or on the deployment (or ends its grant's
  // authority), with its devices' owed stops (`oweHostServicesStopOfProvider`), one per switch-off
  "device-provider-off": {
    queue: "cap-kernel-maintenance",
    idempotent:
      "Publishes the switch-off notice; each gateway re-checks the provider before it closes a machine, and closing an already closed machine is a no-op",
    processedIn: "packages/kernel/src/runtime/maintenance.ts",
    opts: {
      attempts: 5,
      backoff: { type: "exponential", delay: 2_000 },
      removeOnComplete: true,
      removeOnFail: true,
    },
  },
  // `device-access/service-events.ts` SERVICE_EVENTS_JOB: owed by the transaction that stores a
  // device service event (`ServiceEvents.record`, local agents spec Part 1), under
  // `serviceEventsJobId` (one per event)
  "device-service-events": {
    queue: "cap-device-service-events",
    idempotent:
      "the delivery takes the service's lock and hands on only rows not yet marked delivered, in seq order, marking each once its handler resolved; a repeat finds them delivered (handlers get each event at least once)",
    processedIn: "packages/kernel/src/device-access/service-events.ts",
    // 10 attempts from 2 s, doubling (about 17 min in all); removed once done, so the same event
    // reported again owes a job that is not deduped away
    opts: {
      attempts: 10,
      backoff: { type: "exponential", delay: 2_000 },
      removeOnComplete: true,
      removeOnFail: true,
    },
  },
  // `conversations/external/external-calls.ts` EXTERNAL_CALL_JOBS: owed by the transaction that
  // writes a person's message to an external conversation (start, send), their answer to its
  // request, a stop, or its deletion (local agents spec Part 2), under `externalCallJob`
  "external-start": {
    queue: "cap-external-calls",
    idempotent:
      "the delivery goes only while its deliverySeq is the next after the conversation's cursor, which it moves when done; the target's start is idempotent by messageId",
    processedIn: "packages/kernel/src/conversations/external/external-calls.processor.ts",
    opts: EXTERNAL_CALL_OPTS,
  },
  "external-send": {
    queue: "cap-external-calls",
    idempotent:
      "the delivery goes only while its deliverySeq is the next after the conversation's cursor, which it moves when done; the target's send is idempotent by messageId",
    processedIn: "packages/kernel/src/conversations/external/external-calls.processor.ts",
    opts: EXTERNAL_CALL_OPTS,
  },
  "external-answer": {
    queue: "cap-external-calls",
    idempotent:
      "the answer is written once per request (its idempotency key); the target's answer is idempotent by requestId",
    processedIn: "packages/kernel/src/conversations/external/external-calls.processor.ts",
    opts: EXTERNAL_CALL_OPTS,
  },
  "external-stop": {
    queue: "cap-external-calls",
    idempotent:
      "stopping a turn that is not running is a no-op for the target; the job id is per conversation and last seq",
    processedIn: "packages/kernel/src/conversations/external/external-calls.processor.ts",
    opts: EXTERNAL_CALL_OPTS,
  },
  "external-deleted": {
    queue: "cap-external-calls",
    idempotent:
      "releasing what the target holds for a deleted conversation twice releases nothing more; the job id is per conversation and last seq",
    processedIn: "packages/kernel/src/conversations/external/external-calls.processor.ts",
    opts: EXTERNAL_CALL_OPTS,
  },
  // `extensions/run-lifecycle-owe.ts` RUN_LIFECYCLE_JOB: owed by the transaction that starts a
  // run, suspends it on a person, resumes it, ends it (finished, failed, aborted) or declines,
  // expires or gives up on directed work, once per phase of a run (and wait) and plugin
  // (collaboration spec §4.8); delivered by the lifecycle queue's consumer
  "hook-run-lifecycle": {
    queue: "cap-kernel-lifecycle",
    idempotent:
      "the `run.lifecycle` handler sets a display state keyed by the run and phase (the SDK contract: handlers are idempotent); the job id is deterministic per run, phase and wait",
    processedIn: "packages/kernel/src/extensions/lifecycle-hooks.ts",
    opts: {
      attempts: 10,
      backoff: { type: "exponential", delay: 5_000 },
      removeOnComplete: true,
      removeOnFail: { age: 7 * 86_400, count: 1_000 },
    },
  },
  // `extensions/lifecycle-hooks.ts` LIFECYCLE_JOB: owed by the transaction that removes a member,
  // deletes an agent or deletes an org, once per subscribing plugin, under `lifecycleJobId`
  // (memory plugin spec §6.3)
  lifecycle: {
    queue: "cap-kernel-lifecycle",
    idempotent:
      "lifecycle handlers must be idempotent (the SDK contract): they delete what the plugin holds for the removed member, agent or org, and deleting it again is a no-op",
    processedIn: "packages/kernel/src/extensions/lifecycle-hooks.ts",
    // retried while the plugin is not loaded on the replica that took the job (a rolling deploy)
    // or its handler fails: 15 attempts from 2 s, doubling (about 18 h in all); removed once done;
    // a job that failed every attempt is kept a week (the failure must stay visible)
    opts: {
      attempts: 15,
      backoff: { type: "exponential", delay: 2_000 },
      removeOnComplete: true,
      removeOnFail: { age: 7 * 86_400, count: 1_000 },
    },
  },
} as const satisfies Record<string, OutboxJobSpec>;

export type OutboxJobName = keyof typeof OUTBOX_JOBS;

/** The registry's BullMQ options of a job name (none for a name it does not list). */
export function outboxJobOptions(name: string): OutboxJobSpec["opts"] {
  return (OUTBOX_JOBS as Record<string, OutboxJobSpec>)[name]?.opts;
}
