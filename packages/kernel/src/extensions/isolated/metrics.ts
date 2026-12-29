import { AsyncLocalStorage } from "node:async_hooks";
import type {
  Attributes,
  BatchObservableCallback,
  Counter,
  Histogram,
  Meter,
  ObservableGauge,
  UpDownCounter,
} from "@opentelemetry/api";
import { kernelMeter } from "../../infra/metrics/kernel-metrics.js";
import type { GrantUncertainReason } from "./authorization.js";
import type { PreflightCause, PreflightLimit } from "./preflight-slots.js";
import type { ExtensionUsageCounters, UsageCounter } from "./usage.js";

/**
 * The isolated host's metrics (isolation capacity spec 2026-12-04, §7; plan task 1.2c), on the
 * kernel meter (`capybara.kernel`, exported by the OpenTelemetry SDK `capybara start` configures:
 * OTLP or the SDK's Prometheus listener, never a kernel route). The SDK's Prometheus exporter
 * replaces `.` with `_` and appends `_total` to counters, but never adds a unit suffix, so the
 * histogram and gauge names carry their unit themselves: `capybara.isolation.queue_seconds` is
 * scraped as `capybara_isolation_queue_seconds`, the counter `capybara.isolation.lane_starts` as
 * `capybara_isolation_lane_starts_total`, exactly the §7 names (a test serializes them).
 *
 * Lane series carry `plugin`, `revision`, `lane_class`, `mode`, `role` and `org`. `org` is the
 * org id only for the few largest orgs ({@link OrgLabels}); every other org is `other`, and work
 * that belongs to no org (deployment mode, registration) is `none`. Metrics are per replica:
 * sum the counters across replicas.
 *
 * Not defined yet, because the code they measure does not exist: the PostgreSQL multiplexer's
 * `pg_backends`, `pg_wait_seconds` and `pg_cancelled_total` and the guard's
 * `node_sandbox_bytes` (C3), and `credit_wait_seconds` (credit-framed streams, C4).
 */

export type LaneClass = "standard" | "stream" | "control";
export type LaneMode = "org" | "deployment" | "setupCheck" | "registration";
export type LaneState = "starting" | "warm" | "busy" | "draining";
export type AdmissionPath = "fast" | "queued";
/** `crash`: the start that replaces a serving lane whose sandbox exited unexpectedly. */
export type LaneStartReason =
  | "demand"
  | "pressure"
  | "prewarm"
  | "cutover"
  | "crash"
  | "registration"
  | "setup_check";
/**
 * Why an initialized lane ended: `normal` (a planned close: registration or setup check done,
 * room made for another lane, shutdown), `idle_reap`, `crash` (the sandbox exited unexpectedly)
 * or `killed` (stopped by a revocation).
 */
export type LaneExitReason = "normal" | "idle_reap" | "crash" | "killed";
/**
 * Why a lane start failed before `initialize` returned: the guard refused the launch for lack of
 * capacity (`engine_capacity`, not a crash and no backoff), the caller gave up (`cancelled`),
 * `initialize` timed out or was refused, the sandbox exited during start, or anything else.
 */
export type LaneStartFailure =
  | "engine_capacity"
  | "cancelled"
  | "timeout"
  | "refused"
  | "exited"
  | "error";
/**
 * Why isolated work was refused as `overloaded`: a call before it reached a lane (`queue_full`,
 * `deadline`, `call_limit`, `preflight_limit`, `crash_backoff`), or a lane's broker callback
 * (`callback_budget`: the lane's request ingress budget was spent; `callback_limit`: too many
 * callbacks in flight on the lane or the extension).
 */
export type RejectionReason =
  | "queue_full"
  | "deadline"
  | "call_limit"
  | "preflight_limit"
  | "crash_backoff"
  | "callback_budget"
  | "callback_limit"
  /** A scale-up lane start skipped: the node's sandbox budget has no room (plan task 3.1b). */
  | "node_budget";
export type StreamKind = "net" | "storage" | "models" | "upload";

export interface CallLabels {
  laneClass: LaneClass;
  mode: LaneMode;
  role: string;
  orgId: string | undefined;
}

/** One lane as the gauges see it. */
export interface LaneSnapshot extends CallLabels {
  state: LaneState;
  /** Calls in flight on the lane. */
  calls: number;
  /** Calls the lane admits at once. */
  capacity: number;
}

const SECONDS_BUCKETS = [
  0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30,
];

/** Why a lane stopped starting again after launch-limit refusals (the `reason` of `gave_up`). */
export type LaunchGiveUpReason = "timeout" | "no_waiters" | "stopped" | "no_lease" | "limit";

interface Instruments {
  queue: Histogram;
  callbackQueue: Histogram;
  pgAcquire: Histogram;
  pgAcquireDropped: Counter;
  pgCancelUnconfirmed: Counter;
  principalDeferrals: Counter;
  capacityOverrideReadFailures: Counter;
  invalidOrgOverrides: Counter;
  startupWarmups: Counter;
  cutoverColdFallbacks: Counter;
  overhead: Histogram;
  laneStarts: Counter;
  startSeconds: Histogram;
  laneExits: Counter;
  startFailures: Counter;
  launchRetries: Counter;
  networkPolicyReads: Counter;
  coldWait: Counter;
  rejections: Counter;
  searchLogsSuppressed: Counter;
  credentialResponseRewrites: Counter;
  streams: UpDownCounter;
  streamFrames: Counter;
  lanes: ObservableGauge;
  utilization: ObservableGauge;
  epochLag: ObservableGauge;
  nodeSandboxBytes: ObservableGauge;
}

function create(meter: Meter): Instruments {
  const seconds = { unit: "s", advice: { explicitBucketBoundaries: SECONDS_BUCKETS } };
  return {
    queue: meter.createHistogram("capybara.isolation.queue_seconds", {
      ...seconds,
      description: "Time an isolated call waited for a serving lane, by fairness level",
    }),
    callbackQueue: meter.createHistogram("capybara.isolation.callback_queue_seconds", {
      ...seconds,
      description:
        "Time a brokered callback of an isolated call waited for dispatch while the replica's event loop was saturated",
    }),
    pgAcquire: meter.createHistogram("capybara.isolation.pg_acquire_seconds", {
      ...seconds,
      description:
        "Child-reported PostgreSQL connection checkout wait of an isolated call, by outcome (ok: got a connection; failed: a refused lease, a connect error or a cancelled wait) (untrusted)",
    }),
    pgAcquireDropped: meter.createCounter("capybara.isolation.pg_acquire_samples_dropped", {
      unit: "{sample}",
      description:
        "Child-reported PostgreSQL pool acquisition samples of isolated calls that never reached pg_acquire_seconds: beyond the per-call reservoir, or left off an answer near the RPC frame limit (untrusted, at most 1024 per call)",
    }),
    pgCancelUnconfirmed: meter.createCounter("capybara.isolation.pg_cancel_unconfirmed", {
      unit: "{backend}",
      description:
        "PostgreSQL backends the isolated multiplexer destroyed because their cancel request was not confirmed in time, by transport (socket, tcp)",
    }),
    principalDeferrals: meter.createCounter("capybara.isolation.principal_deferrals", {
      unit: "{call}",
      description:
        "Isolated calls that waited because their principal reached its reservation limit (cap fixed or adaptive) or its pacing interval (cap paced)",
    }),
    invalidOrgOverrides: meter.createCounter("capybara.isolation.invalid_org_overrides", {
      unit: "{read}",
      description:
        "Reads of malformed organization capacity overrides, including administrative reads",
    }),
    capacityOverrideReadFailures: meter.createCounter(
      "capybara.isolation.capacity_override_read_failures",
      {
        unit: "{read}",
        description:
          "Org capacity policy reads that refused live admission due to storage errors or timeouts",
      },
    ),
    startupWarmups: meter.createCounter("capybara.isolation.startup_warmups", {
      unit: "{revision}",
      description: "Replica warm-up outcomes per isolated revision, by reason",
    }),
    cutoverColdFallbacks: meter.createCounter("capybara.isolation.cutover_cold_fallbacks", {
      unit: "{cutover}",
      description: "Isolated revision cutovers that reached their warm-up deadline",
    }),
    overhead: meter.createHistogram("capybara.isolation.call_overhead_seconds", {
      ...seconds,
      description:
        "Kernel-side time of an isolated call before its frame is sent to the lane (config, grant check, admission and lane start), warm or cold",
    }),
    laneStarts: meter.createCounter("capybara.isolation.lane_starts", {
      unit: "{lane}",
      description: "Isolated lanes started (until initialize returned), by reason",
    }),
    startSeconds: meter.createHistogram("capybara.isolation.lane_start_seconds", {
      unit: "s",
      advice: { explicitBucketBoundaries: [0.1, 0.25, 0.5, 1, 1.5, 2, 3, 5, 10, 15, 30] },
      description: "Time from a lane start's admission to its initialize returning, by reason",
    }),
    laneExits: meter.createCounter("capybara.isolation.lane_exits", {
      unit: "{lane}",
      description:
        "Initialized isolated lanes that ended, by reason (normal, idle_reap, crash, killed)",
    }),
    networkPolicyReads: meter.createCounter("capybara.isolation.network_policy_reads", {
      unit: "{read}",
      description:
        "Org network policy lookups of isolated ctx.net calls, by result (hit: cached at the fresh grant epoch; miss: read from PostgreSQL)",
    }),
    startFailures: meter.createCounter("capybara.isolation.lane_start_failures", {
      unit: "{lane}",
      description: "Isolated lane starts that failed before initialize returned, by reason",
    }),
    launchRetries: meter.createCounter("capybara.isolation.launch_retries", {
      unit: "{attempt}",
      description:
        "Serving lane launches retried after the guard's launch limit refused them, by outcome (retried per attempt; started or gave_up once per lane that retried)",
    }),
    coldWait: meter.createCounter("capybara.isolation.cold_wait", {
      unit: "{call}",
      description: "Isolated calls that waited on a lane start",
    }),
    rejections: meter.createCounter("capybara.isolation.rejections", {
      unit: "{call}",
      description:
        "Isolated calls refused as overloaded before they reached a lane, broker callbacks refused by a lane's budget or in-flight limit, and running calls whose grant could not be confirmed, by reason",
    }),
    searchLogsSuppressed: meter.createCounter("capybara.isolation.search_logs_suppressed", {
      unit: "{log}",
      description: "Plugin log calls suppressed during isolated web search",
    }),
    credentialResponseRewrites: meter.createCounter(
      "capybara.isolation.credential_response_rewrites",
      {
        unit: "{rewrite}",
        description: "Reflected credentials removed from brokered responses",
      },
    ),
    streams: meter.createUpDownCounter("capybara.isolation.streams", {
      unit: "{stream}",
      description: "Open broker streams (net, storage, model result reads and uploads)",
    }),
    streamFrames: meter.createCounter("capybara.isolation.stream_frames", {
      unit: "{frame}",
      description: "Byte frames carried by broker streams",
    }),
    lanes: meter.createObservableGauge("capybara.isolation.lanes", {
      unit: "{lane}",
      description: "Isolated lanes by state: starting, warm (idle), busy, draining",
    }),
    utilization: meter.createObservableGauge("capybara.isolation.lane_utilization", {
      unit: "1",
      description: "Calls in flight over the call capacity of the running lanes, per lane group",
    }),
    epochLag: meter.createObservableGauge("capybara.isolation.grant_epoch_lag_seconds", {
      unit: "s",
      description:
        "Age of the replica's last successful grant epoch read (absent until isolated work starts)",
    }),
    nodeSandboxBytes: meter.createObservableGauge("capybara.isolation.node_sandbox_bytes", {
      unit: "By",
      description:
        "The node's sandbox memory from its Engine guard: reserved (kind=used) and the budget (kind=budget)",
    }),
  };
}

type LaneSource = () => Iterable<LaneSnapshot>;
type LagSource = () => number | undefined;
type NodeBudgetSource = () => { usedBytes: number; budgetBytes: number } | undefined;

/**
 * Per-process registry behind the observable gauges. Several kernel applications in one process
 * (tests, the load harness) add their sources here and the gauges report their sums.
 */
const laneSources = new Map<LaneSource, { plugin: string; revision: string; org: OrgLabeler }>();
const lagSources = new Set<LagSource>();
const nodeBudgetSources = new Set<NodeBudgetSource>();
let state: { meter: Meter; instruments: Instruments; detach: (() => void) | undefined } | undefined;

function instruments(): Instruments {
  const meter = kernelMeter();
  if (state?.meter === meter) return state.instruments;
  state?.detach?.();
  const created = create(meter);
  const observe: BatchObservableCallback = (result) => {
    const lanes = new Map<string, { attributes: Attributes; value: number }>();
    const groups = new Map<string, { attributes: Attributes; calls: number; capacity: number }>();
    for (const [source, base] of laneSources) {
      for (const lane of source()) {
        const group = attributes(base.plugin, base.revision, lane, base.org);
        const groupKey = JSON.stringify(group);
        const byState = { ...group, state: lane.state };
        const stateKey = JSON.stringify(byState);
        const counted = lanes.get(stateKey) ?? { attributes: byState, value: 0 };
        counted.value += 1;
        lanes.set(stateKey, counted);
        if (lane.state === "starting") continue;
        const total = groups.get(groupKey) ?? { attributes: group, calls: 0, capacity: 0 };
        total.calls += lane.calls;
        total.capacity += lane.capacity;
        groups.set(groupKey, total);
      }
    }
    for (const { attributes: labels, value } of lanes.values()) {
      result.observe(created.lanes, value, labels);
    }
    for (const { attributes: labels, calls, capacity } of groups.values()) {
      result.observe(
        created.utilization,
        capacity === 0 ? 0 : Math.min(1, calls / capacity),
        labels,
      );
    }
    let lag: number | undefined;
    for (const source of lagSources) {
      const value = source();
      if (value !== undefined) lag = Math.max(lag ?? 0, value);
    }
    if (lag !== undefined) result.observe(created.epochLag, lag);
    // one guard per node: every source of a process reads the same node, so the first reading is it
    for (const source of nodeBudgetSources) {
      const reading = source();
      if (!reading) continue;
      result.observe(created.nodeSandboxBytes, reading.usedBytes, { kind: "used" });
      result.observe(created.nodeSandboxBytes, reading.budgetBytes, { kind: "budget" });
      break;
    }
  };
  const gauges = [created.lanes, created.utilization, created.epochLag, created.nodeSandboxBytes];
  meter.addBatchObservableCallback(observe, gauges);
  state = {
    meter,
    instruments: created,
    detach: () => meter.removeBatchObservableCallback(observe, gauges),
  };
  return created;
}

/**
 * A grant with calls in flight fenced without a revocation (#2195): its recheck query failed, or it
 * was unconfirmed at the settle deadline. Counted as a rejection with a fixed `reason`.
 */
export function recordGrantFence(
  plugin: string | undefined,
  reason: GrantUncertainReason,
  calls: number,
): void {
  instruments().rejections.add(calls, { plugin: plugin ?? "none", reason: `grant_${reason}` });
}

export function recordInvalidOrgOverride(plugin: string): void {
  instruments().invalidOrgOverrides.add(1, { plugin });
}

/** Reports the grant epoch's age on this replica until the returned function is called. */
/** One org network policy lookup of the isolated broker (`network-policy-cache.ts`). */
export function recordNetworkPolicyRead(result: "hit" | "miss"): void {
  instruments().networkPolicyReads.add(1, { result });
}

export function observeGrantEpochLag(source: LagSource): () => void {
  instruments();
  lagSources.add(source);
  return () => {
    lagSources.delete(source);
  };
}

/** Reports the node's sandbox memory (from the guard) until the returned function is called. */
export function observeNodeSandboxBytes(source: NodeBudgetSource): () => void {
  instruments();
  nodeBudgetSources.add(source);
  return () => {
    nodeBudgetSources.delete(source);
  };
}

type OrgLabeler = (orgId: string | undefined) => string;

function attributes(
  plugin: string,
  revision: string,
  labels: CallLabels,
  org: OrgLabeler,
): Attributes {
  return {
    plugin,
    revision,
    lane_class: labels.laneClass,
    mode: labels.mode,
    role: labels.role,
    org: org(labels.orgId),
  };
}

/** A short, bounded revision label: the archive digest prefix, or `local` for a source tree. */
export function revisionLabel(revision: string): string {
  return /^[a-f0-9]{64}$/.test(revision) ? revision.slice(0, 12) : "local";
}

/**
 * The org ids that get their own label: at least `minMembers` members, the largest `maxOrgs` of
 * them (ties broken by id so every replica picks the same set). Never more than `maxOrgs`.
 */
export function pickLabelledOrgs(
  counts: readonly { orgId: string; members: number }[],
  minMembers: number,
  maxOrgs: number,
): Set<string> {
  return new Set(
    counts
      .filter(({ members }) => members >= minMembers)
      .sort((a, b) => {
        if (b.members !== a.members) return b.members - a.members;
        if (a.orgId < b.orgId) return -1;
        return a.orgId > b.orgId ? 1 : 0;
      })
      .slice(0, Math.max(0, maxOrgs))
      .map(({ orgId }) => orgId),
  );
}

export const ORG_LABEL_REFRESH_MS = 5 * 60_000;

/**
 * Which orgs get their own `org` label, refreshed lazily (at most every 5 minutes, in the
 * background, by the first label lookup after that) from the member counts. Replica-local and
 * advisory: until the first read completes every org is `other`.
 */
export class OrgLabels {
  private labelled = new Set<string>();
  private readAt = Number.NEGATIVE_INFINITY;
  private reading = false;
  /** The read runs in the context the labels were built in, not in the calling request's. */
  private readonly inOwnContext = AsyncLocalStorage.snapshot();

  constructor(
    private readonly options: {
      /** Member counts of orgs with at least `minMembers`, at most `maxOrgs` rows, largest first. */
      read: (minMembers: number, maxOrgs: number) => Promise<{ orgId: string; members: number }[]>;
      limits: () => { minMembers: number; maxOrgs: number };
      onError?: (err: unknown) => void;
      now?: () => number;
    },
  ) {}

  label = (orgId: string | undefined): string => {
    if (orgId === undefined) return "none";
    this.refreshIfStale();
    return this.labelled.has(orgId) ? orgId : "other";
  };

  /** The current labelled set (tests and diagnostics). */
  current(): ReadonlySet<string> {
    return this.labelled;
  }

  async refresh(): Promise<void> {
    if (this.reading) return;
    this.reading = true;
    this.readAt = this.now();
    try {
      const { minMembers, maxOrgs } = this.options.limits();
      const counts = maxOrgs <= 0 ? [] : await this.options.read(minMembers, maxOrgs);
      this.labelled = pickLabelledOrgs(counts, minMembers, maxOrgs);
    } catch (err) {
      this.options.onError?.(err);
    } finally {
      this.reading = false;
    }
  }

  private refreshIfStale(): void {
    if (this.reading || this.now() - this.readAt < ORG_LABEL_REFRESH_MS) return;
    this.inOwnContext(() => void this.refresh());
  }

  private now(): number {
    return this.options.now?.() ?? performance.now();
  }
}

/** The broker callback family of an RPC method: `broker.kv.get` is `kv`. */
export function callbackFamily(method: string): string {
  const name = method.startsWith("broker.") ? method.slice("broker.".length) : method;
  const family = name.split(".")[0] ?? "";
  return /^[a-z]{1,16}$/.test(family) ? family : "other";
}

/**
 * What one isolated revision reports: metrics labelled with its plugin and revision, and the usage
 * counters of {@link ExtensionUsageCounters}. One per revision; the lanes, the broker and the
 * callback adapters all report through it.
 */
export class IsolationObserver {
  readonly revisionLabel: string;

  constructor(
    readonly plugin: string,
    revision: string,
    private readonly org: OrgLabeler,
    private readonly usage?: ExtensionUsageCounters | undefined,
  ) {
    this.revisionLabel = revisionLabel(revision);
  }

  private labels(call: CallLabels): Attributes {
    return attributes(this.plugin, this.revisionLabel, call, this.org);
  }

  capacityOverrideReadFailed(reason: "error" | "timeout"): void {
    instruments().capacityOverrideReadFailures.add(1, { plugin: this.plugin, reason });
  }

  queued(call: CallLabels, seconds: number, path: AdmissionPath): void {
    instruments().queue.record(seconds, {
      ...this.labels(call),
      fairness_level: "org",
      admission_path: path,
    });
  }

  pgAcquire(call: CallLabels, samples: readonly number[], outcome: "ok" | "failed" = "ok"): void {
    const labels = { ...this.labels(call), outcome };
    const histogram = instruments().pgAcquire;
    for (const seconds of samples) histogram.record(seconds, labels);
  }

  /** Acquisition samples of one call the child could not send (#1519), labelled like the histogram. */
  pgAcquireDropped(call: CallLabels, count: number): void {
    if (count > 0) instruments().pgAcquireDropped.add(count, this.labels(call));
  }

  /**
   * The PostgreSQL multiplexer destroyed a backend whose cancel was not confirmed in time. Labelled
   * by the upstream's transport only: never its host or the login.
   */
  pgCancelUnconfirmed(transport: "socket" | "tcp"): void {
    instruments().pgCancelUnconfirmed.add(1, {
      plugin: this.plugin,
      revision: this.revisionLabel,
      transport,
    });
  }

  /** `adaptive`: the principal's cap was lowered because the replica was saturated (2.2i). */
  /** `paced`: the dominant principal's unary start waits for its pacing interval (#1519). */
  principalDeferred(call: CallLabels, cap: "fixed" | "adaptive" | "paced" = "fixed"): void {
    instruments().principalDeferrals.add(1, { ...this.labels(call), cap });
  }

  overhead(call: CallLabels, seconds: number, cold: boolean): void {
    instruments().overhead.record(seconds, {
      ...this.labels(call),
      temperature: cold ? "cold" : "warm",
    });
  }

  laneStarted(call: CallLabels, reason: LaneStartReason, seconds: number): void {
    const labels = { ...this.labels(call), reason };
    instruments().laneStarts.add(1, labels);
    instruments().startSeconds.record(seconds, labels);
  }

  laneExited(call: CallLabels, reason: LaneExitReason): void {
    instruments().laneExits.add(1, { ...this.labels(call), reason });
  }

  laneStartFailed(call: CallLabels, reason: LaneStartFailure): void {
    instruments().startFailures.add(1, { ...this.labels(call), reason });
  }

  launchRetry(
    call: CallLabels,
    outcome: "retried" | "started" | "gave_up",
    reason?: LaunchGiveUpReason,
  ): void {
    instruments().launchRetries.add(1, {
      ...this.labels(call),
      outcome,
      ...(reason !== undefined && { reason }),
    });
  }

  startupWarmup(reason: "ready" | "read_failed" | "timeout" | "shortfall"): void {
    instruments().startupWarmups.add(1, {
      plugin: this.plugin,
      revision: this.revisionLabel,
      reason,
    });
  }

  cutoverColdFallback(): void {
    instruments().cutoverColdFallbacks.add(1, {
      plugin: this.plugin,
      revision: this.revisionLabel,
    });
  }

  coldWait(call: CallLabels): void {
    instruments().coldWait.add(1, this.labels(call));
  }

  /** A gateway connection gave up after repeated unconfirmed grants (#2195). */
  gatewayGrantClosed(): void {
    instruments().rejections.add(1, {
      plugin: this.plugin,
      revision: this.revisionLabel,
      reason: "grant_gateway_closed",
    });
  }

  /** The last blocking limit and the serving wait queue's decision are independent. */
  rejected(
    call: CallLabels,
    reason: RejectionReason,
    limit?: PreflightLimit,
    cause?: PreflightCause,
  ): void {
    instruments().rejections.add(1, {
      ...this.labels(call),
      reason,
      ...(limit && { limit }),
      ...(reason === "preflight_limit" && cause && { cause }),
    });
  }

  callbackQueued(call: CallLabels, seconds: number): void {
    instruments().callbackQueue.record(seconds, this.labels(call));
  }

  searchLogSuppressed(call: CallLabels): void {
    instruments().searchLogsSuppressed.add(1, this.labels(call));
  }

  credentialResponseRewrite(call: CallLabels): void {
    instruments().credentialResponseRewrites.add(1, this.labels(call));
  }

  streamOpened(call: CallLabels, kind: StreamKind): void {
    instruments().streams.add(1, { ...this.labels(call), kind });
  }

  streamClosed(call: CallLabels, kind: StreamKind): void {
    instruments().streams.add(-1, { ...this.labels(call), kind });
  }

  streamFrame(call: CallLabels, kind: StreamKind): void {
    instruments().streamFrames.add(1, { ...this.labels(call), kind });
    this.count(call.orgId, "stream_frames", 1);
  }

  /** An invocation dispatched to a lane (usage only; the latency metrics cover the rest). */
  invoked(orgId: string | undefined): void {
    this.count(orgId, "invocations", 1);
  }

  callback(orgId: string | undefined, method: string): void {
    this.count(orgId, `broker.${callbackFamily(method)}`, 1);
  }

  /** Request body bytes sent through `ctx.net`. */
  netBytesOut(orgId: string | undefined, bytes: number): void {
    if (bytes > 0) this.count(orgId, "net_bytes_out", bytes);
  }

  busy(orgId: string | undefined, ms: number): void {
    if (ms > 0) this.count(orgId, "busy_lane_ms", Math.round(ms));
  }

  /** Adds this revision's lanes to the gauges until the returned function is called. */
  observeLanes(source: LaneSource): () => void {
    instruments();
    laneSources.set(source, { plugin: this.plugin, revision: this.revisionLabel, org: this.org });
    return () => {
      laneSources.delete(source);
    };
  }

  /** Registers a function that books busy time still running, before each usage flush. */
  onCheckpoint(checkpoint: () => void): () => void {
    return this.usage?.onCheckpoint(checkpoint) ?? (() => {});
  }

  private count(orgId: string | undefined, counter: UsageCounter, amount: number): void {
    if (orgId !== undefined) this.usage?.add(orgId, this.plugin, counter, amount);
  }
}
