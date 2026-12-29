import type { ChannelJobs } from "../channels/jobs.js";
import type { ChannelOutbound } from "../channels/outbound.js";
import type { PromptSuggestionQueue } from "../conversations/prompt-suggestions.js";
import type { TitleQueue } from "../conversations/titles.js";
import { DEVICES_STOP_MS } from "../dial-in/stop-budget.js";
import type { DeploymentProfileLease } from "../extensions/deployment-profile.js";
import type { ExtensionHost } from "../extensions/host.js";
import type { ReplicaIsolationStore } from "../extensions/isolated/status.js";
import type { ExtensionLifecycle } from "../extensions/lifecycle.js";
import type { ExtensionRevocations } from "../extensions/revocation.js";
import type { ReplicaStatusStore } from "../extensions/sources.js";
import type { KernelHttpApp } from "../http/app.js";
import { waitWithin } from "../infra/close-within.js";
import type { GracefulShutdown } from "../infra/lifecycle/graceful-shutdown.service.js";
import type { ReplicaPresence } from "../infra/presence/replica-presence.js";
import type { KernelLogger } from "../log.js";
import type { GatewayRole } from "../roles/gateway-role.js";
import type { WorkerRole } from "../roles/worker-role.js";
import type { UsageReporter } from "../runtime/usage-report.js";

/**
 * The stop phase budgets. Each phase waits `min(its budget, what is left of the total)`, where the
 * total is `STOP_TIMEOUT_MS` (30 s, `GracefulShutdown`) counted from the moment the shutdown
 * began. The isolated drain overlaps the first phases and reserves 2 s for teardown.
 * Other phase caps are migrate 2 s (the start's in-flight kernel migration, aborted, until its
 * session ended) -> http 10 s -> runs 10 s -> plugins 5 s, 27 s in all. The bus subscriber, Redis
 * and the pool are closed after the phases by the infra modules (`onApplicationShutdown`) within
 * what is left of the same 30 s, so the whole stop never takes longer than 30 s.
 * The http phase is one deadline: first the listen in progress finishes (closing while listening
 * would leave the port open), then HTTP closes, both within these 10 s; whatever is still open at
 * the deadline is disconnected.
 * The runs phase: this process's runs get the stop signal, stop at their next step boundary and
 * their jobs go back to the queue; runs over the budget are left to BullMQ's stalled-job handling
 * on another worker (spec 8.5).
 */
export const STOP_BUDGET_MS = {
  migrate: 2_000,
  http: 10_000,
  runs: 10_000,
  plugins: 5_000,
} as const;

/**
 * Minimum time reserved during shutdown for long-lived channel connections to release their leases
 * (starts in parallel with the runs phase and remains guaranteed even if runs exhaust their budget).
 */
const CHANNELS_STOP_MIN_MS = 2_000;

/**
 * Margin reserved inside the runs phase to force-close the worker (the rest of the budget waits
 * for in-flight runs to reach a step boundary).
 */
const RUNS_FORCE_CLOSE_MS = 500;

export interface KernelStopContext {
  readonly log: KernelLogger;
  readonly shutdown: GracefulShutdown;
  readonly startupComplete: boolean;
  readonly listenStarted: boolean;
  readonly httpApp: KernelHttpApp | undefined;
  readonly host: ExtensionHost;
  readonly profile: DeploymentProfileLease;
  readonly extensionLifecycle: ExtensionLifecycle;
  readonly revocations: ExtensionRevocations;
  readonly replicaStatus: ReplicaStatusStore;
  readonly usageReport: UsageReporter;
  readonly titles: TitleQueue;
  readonly suggestions: PromptSuggestionQueue;
  readonly channelJobs: ChannelJobs;
  readonly channelOutbound: ChannelOutbound;
  readonly presence: ReplicaPresence;
  readonly worker: WorkerRole | undefined;
  readonly gateway: GatewayRole | undefined;
  readonly isolationStatus: Pick<ReplicaIsolationStore, "remove"> | undefined;
  clearListening: () => void;
  clearConfigWatch: () => void;
  clearProfileWatch: () => void;
}

type WithinFn = (label: string, p: Promise<unknown>, budgetMs?: number) => Promise<boolean>;

interface DrainTracker {
  drained: boolean;
  within: WithinFn;
}

function createDrainTracker(
  log: KernelLogger,
  shutdown: GracefulShutdown,
  initialDrained: boolean,
): DrainTracker {
  const tracker: DrainTracker = {
    drained: initialDrained,
    within: async (label, p, budgetMs = Number.POSITIVE_INFINITY) => {
      try {
        const remaining = Math.max(0, shutdown.remainingMs() - 2000);
        if (!remaining) {
          tracker.drained = false;
          void p.catch((err) => log.error("shutdown step failed", { step: label, err }));
          return false;
        }
        const done = await waitWithin(p, Math.min(budgetMs, remaining));
        if (!done) {
          tracker.drained = false;
          log.warn("shutdown step timed out", { step: label });
        }
        return done;
      } catch (e) {
        tracker.drained = false;
        log.error("shutdown step failed", { step: label, err: e });
        return false;
      }
    },
  };
  return tracker;
}

async function stopRunsAndQueues(
  ctx: KernelStopContext,
  within: WithinFn,
  scheduledStopped: Promise<void> | undefined,
): Promise<void> {
  // Runs phase: stop claiming runs, let this process's runs stop at their next step boundary and
  // return to the queue, then close the run queue's producer connections. Long-lived channel
  // connections stop in parallel (aborting connect and releasing leases) before plugins close.
  const runsDeadline = Date.now() + STOP_BUDGET_MS.runs;
  const channelsStopped = ctx.gateway?.stopSupervisor();
  const runsBudget =
    Math.min(STOP_BUDGET_MS.runs, ctx.shutdown.remainingMs() - 2000) - RUNS_FORCE_CLOSE_MS;
  const runsDrained = ctx.worker?.drainRuns(Math.max(0, runsBudget));
  if (runsDrained) await within("runs", runsDrained, STOP_BUDGET_MS.runs);
  const evalsDrained = ctx.worker?.drainEvals(
    Math.max(0, runsDeadline - Date.now() - RUNS_FORCE_CLOSE_MS),
  );
  if (evalsDrained) {
    await within("evals", evalsDrained, Math.max(0, runsDeadline - Date.now()));
  }
  if (channelsStopped) {
    // Keep at least 2s to hand back leases so other replicas do not wait for lease expiry (30s default)
    await within(
      "channels",
      channelsStopped,
      Math.max(CHANNELS_STOP_MIN_MS, runsDeadline - Date.now()),
    );
  }
  await within(
    "scheduled-jobs",
    scheduledStopped ?? Promise.resolve(),
    Math.max(0, runsDeadline - Date.now()),
  );
  await within(
    "maintenance",
    ctx.worker?.closeMaintenance() ?? Promise.resolve(),
    Math.max(0, runsDeadline - Date.now()),
  );
  // titles before usage.report: a finishing title call enqueues its usage report
  await within("titles", ctx.titles.stop(), Math.max(0, runsDeadline - Date.now()));
  // prompt suggestions likewise: the call in flight is aborted and its job dropped
  await within(
    "prompt-suggestions",
    ctx.suggestions.stop(),
    Math.max(0, runsDeadline - Date.now()),
  );
  // usage.report: in-flight deliveries are aborted and retried by any replica; before the plugins close
  await within("usage-report", ctx.usageReport.stop(), Math.max(0, runsDeadline - Date.now()));
  // Outbound delivery: return in-flight jobs to the queue so other replicas resume from last_seq,
  // before plugins close
  ctx.channelJobs.close();
  await within(
    "channel-outbound",
    ctx.channelOutbound.close(),
    Math.max(CHANNELS_STOP_MIN_MS, runsDeadline - Date.now()),
  );
}

export async function runKernelStopPhases(ctx: KernelStopContext): Promise<void> {
  const { shutdown, worker, gateway } = ctx;
  const tracker = createDrainTracker(ctx.log, shutdown, ctx.startupComplete);
  const { within } = tracker;

  // The start is not waited for (an extension setup can be arbitrarily slow): `begin()` aborted
  // the start's kernel migration, whose session the migrate phase waits for (the in-flight work
  // of the start sequence); the host close aborts extension migrations and closes the ctx of a
  // setup in progress; the other start steps exit at their checkpoints. A listen in progress is
  // waited for in the http phase (closing while listening would leave the port open).
  // Preserve dispatched isolated requests while revocation hints and the broker remain live.
  const storageDrain = ctx.profile.drainStorage(Math.max(0, shutdown.remainingMs() - 1000));
  const isolatedDrain = within(
    "isolated-drain",
    ctx.host.drainReplica(ctx.profile.signal.aborted ? 0 : shutdown.remainingMs()),
  );
  ctx.httpApp?.abortPluginRequests();
  // Leave the replica presence first: the admin console stops counting this process at once
  await within("presence", ctx.presence.stop(), 1_000);
  // Scheduled jobs (worker role): no new tick, the runs in progress get the stop signal; awaited
  // in the runs phase (before the extension host closes: a job may call an extension)
  const scheduledStopped = worker?.stopSchedules(STOP_BUDGET_MS.http + STOP_BUDGET_MS.runs);
  if (!ctx.listenStarted) {
    tracker.drained =
      (await shutdown.drain(
        Math.min(STOP_BUDGET_MS.migrate, Math.max(0, shutdown.remainingMs() - 2000)),
      )) && tracker.drained;
  }
  ctx.clearConfigWatch();
  gateway?.unwatch();
  await within("webhooks-unsubscribe", gateway?.unsubscribe() ?? Promise.resolve(), 1_000);
  // Device connections: closed (1001) and their leases handed back before the HTTP server
  // closes, so the machines reconnect to another gateway replica at once
  await within("devices", gateway?.stopDevices() ?? Promise.resolve(), DEVICES_STOP_MS);
  // The host finishes any reconcile already in progress.
  await within("plugin-lifecycle", ctx.extensionLifecycle.stop(), 1_000);

  // Listen and ordinary HTTP close share a deadline. Preserve only draining transports.
  const httpDeadline = Date.now() + STOP_BUDGET_MS.http;
  if (ctx.listenStarted) {
    tracker.drained =
      (await shutdown.drain(
        Math.min(STOP_BUDGET_MS.http, Math.max(0, shutdown.remainingMs() - 2000)),
      )) && tracker.drained;
  }
  const http = ctx.httpApp;
  if (
    http &&
    !(await within("http", http.close(isolatedDrain), Math.max(0, httpDeadline - Date.now())))
  ) {
    http.closeAllConnections(true);
  }
  ctx.clearListening();

  await stopRunsAndQueues(ctx, within, scheduledStopped);

  await isolatedDrain;
  http?.finishPluginDrain();
  await within("grant-revocation-hints", ctx.revocations.stop(), 1_000);
  await within(
    "plugins",
    Promise.resolve().then(() => ctx.host.close()),
    STOP_BUDGET_MS.plugins,
  );
  // Remove this replica's load status rows (best effort; crashed replicas' stale rows are cleaned
  // up by reconcile once their heartbeat expires)
  await within("plugin-status", ctx.replicaStatus.removeAll(), 1_000);
  if (ctx.isolationStatus) {
    await within(
      "isolation-status",
      ctx.isolationStatus.remove(ctx.replicaStatus.replicaId),
      1_000,
    );
  }
  if (!(await storageDrain)) tracker.drained = false;
  ctx.clearProfileWatch();
  await within(
    "profile",
    ctx.profile.stop(tracker.drained && shutdown.remainingMs() > 2000),
    1_000,
  );
}
