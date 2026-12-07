import { randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import type { StaticExtensionManifest } from "@capybara-hq/plugin-sdk";
import { type IsolatedCapacity, STANDARD_CAPACITY } from "../../config/capacity-presets.js";
import { canonicalJson } from "../../tools/canonical-json.js";
import { ISOLATED_GATE_TOKEN } from "./child-protocol.js";
import type {
  CallLabels,
  IsolationObserver,
  LaneExitReason,
  LaneMode,
  LaneSnapshot,
  LaneStartFailure,
  LaneStartReason,
  RejectionReason,
} from "./metrics.js";
import {
  type GateCredentialSource,
  type GateRefusal,
  GateTokenLimitError,
  type PostgresGate,
  startPostgresGate,
} from "./postgres-gate.js";
import {
  createRpcBudget,
  IsolatedRpcError,
  IsolatedRpcPeer,
  type RpcBudget,
  RpcByteChunk,
} from "./rpc.js";
import {
  ExtensionSandboxCapacityError,
  type ExtensionSandboxOptions,
  ExtensionSandboxUnconfirmedCleanupError,
  startExtensionSandbox,
} from "./sandbox.js";

/**
 * The limits below the `extensionHost.capacity` config (task 1.2c) are read from
 * {@link IsolatedExtensionQuota.limits} at each admission and lane start; the `standard` preset is
 * the set of constants this file had before.
 */

export type ServingRole = "api" | "worker" | "gateway";

type InvocationMode = "org" | "deployment" | "setupCheck";

export interface Invocation {
  orgId?: string | undefined;
  mode: InvocationMode;
  role?: ServingRole;
  config?: unknown;
  signal?: AbortSignal | undefined;
  toolCall?: unknown;
  cleanup?: Set<() => Promise<unknown> | undefined>;
  /** `performance.now()` when the kernel took the call, for the call overhead metric. */
  receivedAt?: number;
  /** Whether the grant was checked against PostgreSQL for this call (a cold grant). */
  grantChecked?: boolean;
}
export type BrokerCall = (
  method: string,
  args: unknown[],
  invocation: Invocation,
  signal: AbortSignal,
) => Promise<unknown>;

export interface IsolatedLaneOptions {
  sandbox: Omit<ExtensionSandboxOptions, "signal" | "stagingDir" | "sandboxId">;
  entry: string;
  manifest: StaticExtensionManifest;
  configSchemas?: unknown;
  /**
   * The child's database endpoint: its login, database and a URL without a password. The child
   * authenticates to its lane's gate with {@link ISOLATED_GATE_TOKEN} tokens; the gate logs in
   * upstream with the password `source` holds in the host.
   */
  credential: { login: string; url: string; database: string; source: GateCredentialSource };
  socketDir: string;
  rls: "off" | "scoped" | "enforce";
  signal: AbortSignal;
  broker: BrokerCall;
  quota: IsolatedExtensionQuota;
  revision: string;
  /**
   * A lane failed: its sandbox exited unexpectedly (`exited`) or its start failed (`start_failed`).
   * The revision backs off for `retryAfterMs`. A guard capacity refusal is not a failure.
   */
  onCrash?: ((retryAfterMs: number, cause: "exited" | "start_failed") => void) | undefined;
  cleanupFault: () => void;
  /**
   * A lane failed to start (not for capacity or cancellation). `stderr` is the bounded tail the
   * child wrote before it was ready, decoded and stripped of control characters: no call has run
   * in it yet, so it holds no org data.
   */
  onStartFailure?:
    | ((report: {
        mode: LaneMode;
        orgId?: string;
        failure: LaneStartFailure;
        stderr: string;
      }) => void)
    | undefined;
  /** The lane's gate refused an upstream login (host warning log; the reason only). */
  onGateRefusal?: ((reason: GateRefusal) => void) | undefined;
  /** Metrics and usage counters of this revision; absent in tests that do not measure. */
  observer?: IsolationObserver | undefined;
}

type ProcessKind = "serving" | "control";

/** Control lanes: each concurrent broker request of a registration or setup check. */
const CONTROL_SERVICES_PER_LANE = 6;
const CANCELLATION_GRACE_MS = 250;
const CRASH_HISTORY_MS = 120_000;
const CLEANUP_RETRY_MS = 250;
const MAX_CLEANUP_RETRY_MS = 15_000;

interface ProcessIngress {
  budget: RpcBudget;
  requestBudget: RpcBudget;
}

interface ProcessLease extends ProcessIngress {
  release(): void;
}

interface PendingRemoval {
  remove(): Promise<void>;
  release(): void;
  delay: number;
  timer?: ReturnType<typeof setTimeout> | undefined;
  running: boolean;
}

function admissionGroup(orgId: string | undefined, role: ServingRole | undefined): string {
  return orgId === undefined ? `deployment:${role ?? "api"}` : `org:${orgId}`;
}

/** The ingress budget of one new lane: the extension's per-replica total split across its lanes. */
function processIngress(limits: IsolatedCapacity): ProcessIngress {
  const lanes = limits.servingLanes + limits.controlLanes;
  const frames = Math.max(2, Math.floor(limits.ingressFramesPerSecond / lanes));
  const bytes = Math.max(2, Math.floor(limits.ingressBytesPerSecond / lanes));
  return {
    budget: createRpcBudget({ framesPerSecond: frames, bytesPerSecond: bytes }),
    requestBudget: createRpcBudget({
      framesPerSecond: Math.floor(frames / 2),
      bytesPerSecond: Math.floor(bytes / 2),
    }),
  };
}

/** An `overloaded` refusal before the call reached a lane, with its reason for the metrics. */
export class IsolatedRejection extends IsolatedRpcError {
  declare readonly reason: RejectionReason;

  constructor(reason: RejectionReason) {
    super("overloaded");
    // Not enumerable: the error still compares equal to a plain `overloaded` error.
    Object.defineProperty(this, "reason", { value: reason });
  }
}

type StartBudget = { rate: number; budget: ReturnType<typeof createRpcBudget> };

function startBudget(rate: number): StartBudget {
  return { rate, budget: createRpcBudget({ framesPerSecond: rate, bytesPerSecond: rate }) };
}

export class IsolatedExtensionQuota {
  private readonly processes = { serving: 0, control: 0 };
  private calls = 0;
  private readonly services = { serving: 0, control: 0 };
  private readonly preflights = new Map<string, number>();
  private readonly starts: Record<ProcessKind, StartBudget>;

  /**
   * `limits` is read at every admission and lane start (the hot capacity fields apply at once).
   * Without it the quota uses the `standard` preset.
   */
  constructor(readonly limits: () => IsolatedCapacity = () => STANDARD_CAPACITY) {
    const current = limits();
    this.starts = {
      serving: startBudget(current.startsPerSecond),
      control: startBudget(current.controlStartsPerSecond),
    };
  }

  private processLimit(kind: ProcessKind, limits = this.limits()): number {
    return kind === "serving" ? limits.servingLanes : limits.controlLanes;
  }

  private startRate(kind: ProcessKind, limits: IsolatedCapacity): number {
    return kind === "serving" ? limits.startsPerSecond : limits.controlStartsPerSecond;
  }
  private readonly retryTimers: Partial<Record<ProcessKind, ReturnType<typeof setTimeout>>> = {};
  private readonly available = new Set<() => void>();
  private readonly removals = new Set<PendingRemoval>();
  private readonly crashes = new Map<string, { at: number; count: number; until: number }>();

  watch(listener: () => void): () => void {
    this.available.add(listener);
    for (const removal of this.removals) this.scheduleRemoval(removal);
    return () => {
      this.available.delete(listener);
      if (this.available.size !== 0) return;
      for (const removal of this.removals) {
        clearTimeout(removal.timer);
        removal.timer = undefined;
      }
    };
  }

  retryRemoval(remove: PendingRemoval["remove"], release: ProcessLease["release"]): void {
    // Retain the process charge across revisions. Retry only while a live supervisor can use it.
    const removal = { remove, release, delay: CLEANUP_RETRY_MS, running: false };
    this.removals.add(removal);
    this.scheduleRemoval(removal);
  }

  private scheduleRemoval(removal: PendingRemoval): void {
    if (this.available.size === 0 || removal.running || removal.timer) return;
    removal.timer = setTimeout(() => {
      removal.timer = undefined;
      removal.running = true;
      void Promise.resolve()
        .then(removal.remove)
        .then(
          () => {
            this.removals.delete(removal);
            removal.release();
          },
          () => {
            removal.running = false;
            removal.delay = Math.min(removal.delay * 2, MAX_CLEANUP_RETRY_MS);
            this.scheduleRemoval(removal);
          },
        );
    }, removal.delay);
    removal.timer.unref();
  }

  atCapacity(kind: ProcessKind): boolean {
    return this.processes[kind] >= this.processLimit(kind);
  }

  process(kind: ProcessKind): ProcessLease | undefined {
    const limits = this.limits();
    if (this.processes[kind] >= this.processLimit(kind, limits)) return;
    const rate = this.startRate(kind, limits);
    if (this.starts[kind].rate !== rate) this.starts[kind] = startBudget(rate);
    if (!this.starts[kind].budget.take(1)) {
      if (!this.retryTimers[kind]) {
        this.retryTimers[kind] = setTimeout(() => {
          delete this.retryTimers[kind];
          for (const listener of this.available) listener();
        }, 1_000 / rate);
        this.retryTimers[kind].unref();
      }
      return;
    }
    this.processes[kind]++;
    let released = false;
    return {
      ...processIngress(limits),
      release: () => {
        if (released) return;
        released = true;
        this.processes[kind]--;
        for (const listener of this.available) listener();
      },
    };
  }

  call(): () => void {
    const limits = this.limits();
    if (this.calls >= limits.servingLanes * limits.callsPerLane) {
      throw new IsolatedRejection("call_limit");
    }
    this.calls++;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.calls--;
    };
  }

  admitPreflight(orgId?: string, role?: ServingRole, setupCheck = false): () => void {
    const key = setupCheck ? "control" : admissionGroup(orgId, role);
    const count = this.preflights.get(key) ?? 0;
    const limits = this.limits();
    const limit = setupCheck ? limits.controlWaiters + 1 : limits.preflightsPerOrg;
    if (count >= limit) throw new IsolatedRejection("preflight_limit");
    const release = setupCheck ? undefined : this.call();
    this.preflights.set(key, count + 1);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      const remaining = (this.preflights.get(key) ?? 0) - 1;
      if (remaining === 0) this.preflights.delete(key);
      else this.preflights.set(key, remaining);
      release?.();
    };
  }

  /** Concurrent broker requests one lane may hold: each serving call can hold one. */
  servicesPerLane(kind: ProcessKind, limits = this.limits()): number {
    return kind === "serving" ? limits.callsPerLane : CONTROL_SERVICES_PER_LANE;
  }

  service(kind: ProcessKind): () => void {
    const limits = this.limits();
    if (this.services[kind] >= this.processLimit(kind, limits) * this.servicesPerLane(kind, limits))
      throw new IsolatedRpcError("overloaded");
    this.services[kind]++;
    return () => {
      this.services[kind]--;
    };
  }

  inBackoff(revision: string): boolean {
    return (this.crashes.get(revision)?.until ?? 0) > performance.now();
  }

  crashed(revision: string): number {
    const now = performance.now();
    for (const [key, crash] of this.crashes) {
      if (now - crash.at >= CRASH_HISTORY_MS) this.crashes.delete(key);
    }
    const count = Math.min(7, (this.crashes.get(revision)?.count ?? 0) + 1);
    const delay = Math.min(60_000, 1_000 * 2 ** (count - 1));
    this.crashes.set(revision, { at: now, count, until: now + delay });
    return delay;
  }
}

interface Lane {
  rpc: IsolatedRpcPeer;
  /** `reason`: why a planned close happens (for the lane exit metric); default `normal`. */
  close(reason?: LaneExitReason): Promise<void>;
  ready: unknown;
  invocations: Map<string, Invocation>;
}

interface LaneProcess {
  orgId: string | undefined;
  stop: AbortController;
  opening: Promise<Lane>;
}

interface ControlProcess extends LaneProcess {
  mode: "registration" | "setupCheck";
  started: boolean;
}

interface ServingLane extends LaneProcess {
  lane?: Lane;
  mode: "org" | "deployment";
  role: ServingRole;
  calls: number;
  lastUsed: number;
  closing: boolean;
  timer?: ReturnType<typeof setTimeout> | undefined;
  /** `performance.now()` since when the lane has had calls (usage: busy lane time). */
  busySince?: number | undefined;
}

interface Admission {
  group: string;
  key: string;
  mode: "org" | "deployment";
  role: ServingRole;
  orgId: string | undefined;
  resolve(lane: ServingLane): void;
  reject(error: IsolatedRpcError): void;
  cleanup(): void;
}

interface ControlAdmission {
  mode: "registration" | "setupCheck";
  orgId: string | undefined;
  signal: AbortSignal;
  resolve(lane: Lane | Promise<Lane>): void;
  reject(error: IsolatedRpcError): void;
  cleanup(): void;
}

/** The most stderr bytes a starting lane keeps for its failure report. */
const START_STDERR_BYTES = 4096;

type StartErrTail = { text(): string };

/**
 * Keeps the last bytes the child writes to stderr until it is ready, then drains the rest unread:
 * once calls run, stderr may carry org data, so nothing after the start is retained.
 */
function startErrTail(stream: Readable, ready: () => boolean): StartErrTail {
  let tail = Buffer.alloc(0);
  stream.on("data", (chunk: Buffer) => {
    if (ready()) {
      tail = Buffer.alloc(0);
      return;
    }
    const joined = Buffer.concat([tail, chunk]);
    tail = joined.subarray(Math.max(0, joined.length - START_STDERR_BYTES));
  });
  stream.on("error", () => {});
  return {
    text: () =>
      tail
        .toString("utf8")
        // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is removed
        .replace(/[\u0000-\u0008\u000b-\u001f\u007f]+/g, " ")
        .trim(),
  };
}

/**
 * One warning per key per window: a crash loop restarts a lane after each backoff, and every start
 * fails the same way. The next warning carries how many were suppressed since the last one.
 */
export function warningWindow(
  windowMs: number,
  now: () => number = () => performance.now(),
): (key: string, warn: (suppressed: number) => void) => void {
  const windows = new Map<string, { until: number; suppressed: number }>();
  return (key, warn) => {
    const at = now();
    const window = windows.get(key);
    if (window && at < window.until) {
      window.suppressed++;
      return;
    }
    windows.set(key, { until: at + windowMs, suppressed: 0 });
    warn(window?.suppressed ?? 0);
  };
}

/** Why a lane start failed, for the start failure metric. */
function startFailure(error: unknown, admission: AbortSignal): LaneStartFailure {
  if (error instanceof ExtensionSandboxCapacityError) return "engine_capacity";
  if (admission.aborted) return "cancelled";
  if (error instanceof IsolatedRpcError) {
    if (error.code === "deadline") return "timeout";
    if (error.code === "refused" || error.code === "invalid") return "refused";
    if (error.code === "closed") return "exited";
  }
  return "error";
}

function envelope(value: unknown) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new IsolatedRpcError("invalid");
  }
  return value as Record<string, unknown>;
}

async function waitForLane(opening: Promise<Lane>, signal: AbortSignal): Promise<Lane> {
  if (signal.aborted) throw new IsolatedRpcError("cancelled");
  let abort = () => {};
  const interrupted = new Promise<never>((_resolve, reject) => {
    abort = () => reject(new IsolatedRpcError("cancelled"));
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([opening, interrupted]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

/** Owns only this revision's authenticated pipes, lanes and live invocation handles. */
export class IsolatedLanes {
  private readonly shutdown = new AbortController();
  private readonly lifetime: AbortSignal;
  private readonly lanes = new Map<string, ServingLane>();
  private readonly waiting = new Map<string, Admission[]>();
  private readonly waitingControl: ControlAdmission[] = [];
  private waitingCount = 0;
  private scheduled = false;
  private sequence = 0;
  private draining?: { forAdmission: Admission; slot: ServingLane } | undefined;
  private control?: ControlProcess | undefined;
  private expected: string | undefined;
  /** Lane keys whose serving lane exited unexpectedly: the next start there replaces a crash. */
  private readonly crashedKeys = new Set<string>();

  constructor(private readonly options: IsolatedLaneOptions) {
    this.lifetime = AbortSignal.any([options.signal, this.shutdown.signal]);
    if (!this.lifetime.aborted) {
      const unwatch = options.quota.watch(() => this.schedule());
      const observer = options.observer;
      const unobserve = observer?.observeLanes(() => this.snapshot());
      const uncheckpoint = observer?.onCheckpoint(() => this.checkpointBusy());
      this.lifetime.addEventListener(
        "abort",
        () => {
          unwatch();
          unobserve?.();
          uncheckpoint?.();
        },
        { once: true },
      );
    }
  }

  private get limits(): IsolatedCapacity {
    return this.options.quota.limits();
  }

  /** The serving and control lanes as the gauges see them. */
  private *snapshot(): Iterable<LaneSnapshot> {
    const callsPerLane = this.limits.callsPerLane;
    for (const slot of this.lanes.values()) {
      yield {
        laneClass: "standard",
        mode: slot.mode,
        role: slot.role,
        orgId: slot.orgId,
        state: slot.closing
          ? "draining"
          : !slot.lane
            ? "starting"
            : slot.calls > 0
              ? "busy"
              : "warm",
        calls: slot.calls,
        capacity: callsPerLane,
      };
    }
    if (this.control) {
      yield {
        laneClass: "control",
        mode: this.control.mode,
        role: "none",
        orgId: this.control.orgId,
        state: this.control.started ? "busy" : "starting",
        calls: this.control.started ? 1 : 0,
        capacity: 1,
      };
    }
  }

  private servingLabels(mode: "org" | "deployment", role: string, orgId?: string): CallLabels {
    return { laneClass: "standard", mode, role, orgId };
  }

  private reject(labels: CallLabels, reason: RejectionReason): IsolatedRejection {
    this.options.observer?.rejected(labels, reason);
    return new IsolatedRejection(reason);
  }

  /** Books the busy time of a lane whose calls just ended, or of every busy lane at a flush. */
  private bookBusy(slot: ServingLane, until = performance.now(), stillBusy = false): void {
    if (slot.busySince === undefined) return;
    this.options.observer?.busy(slot.orgId, until - slot.busySince);
    slot.busySince = stillBusy ? until : undefined;
  }

  private checkpointBusy(): void {
    const now = performance.now();
    for (const slot of this.lanes.values()) {
      if (slot.calls > 0) this.bookBusy(slot, now, true);
    }
  }

  async register(): Promise<unknown> {
    const lane = await this.openControl("registration");
    try {
      this.expected = canonicalJson(lane.ready);
      return lane.ready;
    } finally {
      await lane.close();
    }
  }

  async invoke(callback: string, args: readonly unknown[], scope: Invocation): Promise<unknown> {
    if (this.lifetime.aborted || this.expected === undefined) throw new IsolatedRpcError("closed");
    if (scope.signal?.aborted) throw new IsolatedRpcError("cancelled");
    const observer = this.options.observer;
    const labels: CallLabels =
      scope.mode === "setupCheck"
        ? { laneClass: "control", mode: "setupCheck", role: "none", orgId: scope.orgId }
        : this.servingLabels(scope.mode, scope.role ?? "none", scope.orgId);
    let release: (() => void) | undefined;
    try {
      release = scope.mode === "setupCheck" ? undefined : this.options.quota.call();
    } catch (error) {
      if (error instanceof IsolatedRejection) observer?.rejected(labels, error.reason);
      throw error;
    }

    let serving: ServingLane | undefined;
    let lane: Lane | undefined;
    const invocation = randomUUID();
    const controller = new AbortController();
    const cleanup = new Set<() => Promise<unknown> | undefined>();
    const callSignal = AbortSignal.any([
      controller.signal,
      this.lifetime,
      AbortSignal.timeout(60_000),
      ...(scope.signal ? [scope.signal] : []),
    ]);
    try {
      let cold = scope.grantChecked === true;
      if (scope.mode === "setupCheck") {
        lane = await this.openControl(scope.mode, scope.orgId, callSignal);
        // A setup check always runs in a process of its own.
        observer?.coldWait(labels);
        cold = true;
      } else {
        const { mode, orgId, role } = scope;
        if (
          (role !== "api" && role !== "worker" && role !== "gateway") ||
          (mode === "org" ? !orgId : orgId !== undefined)
        ) {
          throw new IsolatedRpcError("refused");
        }
        const queuedAt = performance.now();
        serving = await this.admit(mode, orgId, role, callSignal);
        observer?.queued(labels, (performance.now() - queuedAt) / 1000);
        if (!serving.lane) {
          observer?.coldWait(labels);
          cold = true;
        }
        lane = await waitForLane(serving.opening, callSignal);
      }
      lane.invocations.set(invocation, { ...scope, signal: callSignal, cleanup });
      if (scope.receivedAt !== undefined) {
        observer?.overhead(labels, (performance.now() - scope.receivedAt) / 1000, cold);
      }
      observer?.invoked(scope.orgId);
      return await lane.rpc.call(
        "invoke",
        { callback, invocation, args, ...(scope.config !== undefined && { config: scope.config }) },
        { signal: callSignal, cancelGraceMs: CANCELLATION_GRACE_MS },
      );
    } finally {
      controller.abort();
      lane?.invocations.delete(invocation);
      for (const dispose of cleanup)
        void Promise.resolve()
          .then(dispose)
          .catch(() => {});
      release?.();
      if (serving) {
        serving.calls--;
        serving.lastUsed = ++this.sequence;
        if (serving.calls === 0) this.bookBusy(serving);
        if (serving.calls === 0 && serving.lane && !serving.closing) this.idle(serving);
        this.schedule();
      } else if (lane) {
        await lane.close();
      }
    }
  }

  private admit(
    mode: "org" | "deployment",
    orgId: string | undefined,
    role: ServingRole,
    signal: AbortSignal,
  ): Promise<ServingLane> {
    if (signal.aborted) return Promise.reject(new IsolatedRpcError("cancelled"));
    const key = JSON.stringify([role, mode, orgId]);
    const warm = this.lanes.get(key);
    if (this.waitingCount === 0 && warm?.lane && this.claim(warm)) return Promise.resolve(warm);
    const group = admissionGroup(orgId, role);
    const queue = this.waiting.get(group) ?? [];
    const limits = this.limits;
    const labels = this.servingLabels(mode, role, orgId);
    if (
      this.waitingCount >= limits.maxQueued ||
      queue.filter((entry) => entry.key === key).length >= limits.maxQueuedPerLane
    ) {
      return Promise.reject(this.reject(labels, "queue_full"));
    }
    return new Promise<ServingLane>((resolve, reject) => {
      const remove = (error: IsolatedRpcError) => {
        this.remove(admission);
        reject(error);
        this.schedule();
      };
      const abort = () => remove(new IsolatedRpcError("cancelled"));
      const timer = setTimeout(
        () => remove(this.reject(labels, "deadline")),
        limits.maxQueueWaitMs,
      );
      timer.unref();
      const admission: Admission = {
        group,
        mode,
        role,
        orgId,
        key,
        resolve,
        reject,
        cleanup: () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", abort);
        },
      };
      queue.push(admission);
      this.waiting.set(group, queue);
      this.waitingCount++;
      signal.addEventListener("abort", abort, { once: true });
      this.schedule();
    });
  }

  private remove(admission: Admission, rotate = false): void {
    const queue = this.waiting.get(admission.group);
    const index = queue?.indexOf(admission) ?? -1;
    if (!queue || index < 0) return;
    queue.splice(index, 1);
    this.waitingCount--;
    admission.cleanup();
    if (this.draining?.forAdmission === admission) this.draining = undefined;
    if (queue.length === 0 || rotate) this.waiting.delete(admission.group);
    if (rotate && queue.length > 0) this.waiting.set(admission.group, queue);
  }

  private schedule(): void {
    if (
      this.scheduled ||
      (this.waitingCount === 0 && this.waitingControl.length === 0) ||
      this.lifetime.aborted
    )
      return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.admitControl();
      while (!this.lifetime.aborted && this.admitNext()) {
        // Each admission advances the round robin by one organization.
      }
    });
  }

  private admitNext(): boolean {
    for (const queue of this.waiting.values()) {
      const roles = new Set<string>();
      for (const admission of queue) {
        if (roles.has(admission.key)) continue;
        roles.add(admission.key);
        if (this.tryAdmission(admission)) return true;
      }
    }
    return false;
  }

  private tryAdmission(admission: Admission): boolean {
    let slot = this.lanes.get(admission.key);
    if (!slot) {
      if (this.options.quota.inBackoff(this.options.revision)) {
        this.remove(admission, true);
        admission.reject(
          this.reject(
            this.servingLabels(admission.mode, admission.role, admission.orgId),
            "crash_backoff",
          ),
        );
        return true;
      }
      const lease =
        this.lanes.size < this.limits.servingLanes
          ? this.options.quota.process("serving")
          : undefined;
      if (lease) {
        slot = this.openServing(admission, lease);
      } else if (this.options.quota.atCapacity("serving")) {
        this.makeRoomFor(admission);
      }
    }
    if (!slot || !this.claim(slot)) return false;
    this.remove(admission, true);
    admission.resolve(slot);
    return true;
  }

  private claim(slot: ServingLane): boolean {
    if (slot.closing || slot === this.draining?.slot || slot.calls >= this.limits.callsPerLane)
      return false;
    clearTimeout(slot.timer);
    if (slot.calls === 0) slot.busySince = performance.now();
    slot.calls++;
    slot.lastUsed = ++this.sequence;
    return true;
  }

  private makeRoomFor(admission: Admission): void {
    const ordered = [...this.lanes.values()].sort((a, b) => a.lastUsed - b.lastUsed);
    if (ordered.some((slot) => slot.closing)) return;
    const idle = ordered.find((slot) => slot.calls === 0 && slot.lane);
    if (idle) {
      this.draining = undefined;
      this.evict(idle);
    } else if (!this.draining && ordered[0]) {
      // Keep this lane reserved for the same waiter as warm lanes renew their calls.
      this.draining = { forAdmission: admission, slot: ordered[0] };
    }
  }

  private openServing(admission: Admission, lease: ProcessLease): ServingLane {
    const stop = new AbortController();
    const end = AbortSignal.any([this.lifetime, stop.signal]);
    // Only the start that replaces the lane that crashed is a `crash` start.
    const reason: LaneStartReason = this.crashedKeys.delete(admission.key) ? "crash" : "demand";
    const opening = this.start(
      admission.mode,
      admission.orgId,
      {
        reason,
        role: admission.role,
        onUnexpectedExit: () => this.crashedKeys.add(admission.key),
      },
      end,
      end,
      () => this.retire(slot),
      () => {
        this.lanes.delete(admission.key);
        if (this.draining?.slot === slot) this.draining = undefined;
        this.schedule();
      },
      lease,
    );
    const slot: ServingLane = {
      orgId: admission.orgId,
      mode: admission.mode,
      role: admission.role,
      stop,
      opening,
      calls: 0,
      lastUsed: ++this.sequence,
      closing: false,
    };
    this.lanes.set(admission.key, slot);
    void opening.then(
      (lane) => {
        slot.lane = lane;
        if (slot.calls === 0 && !slot.closing) {
          this.idle(slot);
          this.schedule();
        }
      },
      () => {},
    );
    return slot;
  }

  private idle(slot: ServingLane): void {
    clearTimeout(slot.timer);
    slot.timer = setTimeout(() => this.evict(slot, "idle_reap"), this.limits.idleReapMs);
    slot.timer.unref();
  }

  private retire(slot: ServingLane): void {
    slot.closing = true;
    clearTimeout(slot.timer);
  }

  private evict(slot: ServingLane, reason: LaneExitReason = "normal"): void {
    this.retire(slot);
    void slot.lane?.close(reason).catch(() => this.options.cleanupFault());
  }

  private async openControl(
    mode: ControlAdmission["mode"],
    orgId?: string,
    signal = this.lifetime,
  ): Promise<Lane> {
    if (this.lifetime.aborted) throw new IsolatedRpcError("closed");
    if (signal.aborted) throw new IsolatedRpcError("cancelled");
    const limits = this.limits;
    const labels: CallLabels = { laneClass: "control", mode, role: "none", orgId };
    if (this.waitingControl.length >= limits.controlWaiters)
      throw this.reject(labels, "queue_full");
    return new Promise<Lane>((resolve, reject) => {
      const stopWaiting = (error: IsolatedRpcError) => {
        this.removeControl(admission);
        reject(error);
        this.schedule();
      };
      const abort = () => stopWaiting(new IsolatedRpcError("cancelled"));
      const timer = setTimeout(
        () => stopWaiting(this.reject(labels, "deadline")),
        limits.controlWaitMs,
      );
      timer.unref();
      const admission: ControlAdmission = {
        mode,
        orgId,
        signal,
        resolve,
        reject,
        cleanup: () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", abort);
        },
      };
      this.waitingControl.push(admission);
      signal.addEventListener("abort", abort, { once: true });
      this.schedule();
    });
  }

  private removeControl(admission: ControlAdmission): void {
    const index = this.waitingControl.indexOf(admission);
    if (index < 0) return;
    this.waitingControl.splice(index, 1);
    admission.cleanup();
  }

  private admitControl(): void {
    const admission = this.waitingControl[0];
    if (!admission || this.lifetime.aborted) return;
    if (this.options.quota.inBackoff(this.options.revision)) {
      for (const waiting of this.waitingControl.splice(0)) {
        waiting.cleanup();
        waiting.reject(
          this.reject(
            { laneClass: "control", mode: waiting.mode, role: "none", orgId: waiting.orgId },
            "crash_backoff",
          ),
        );
      }
      return;
    }
    if (this.control) return;
    const lease = this.options.quota.process("control");
    if (!lease) return;
    this.removeControl(admission);
    const { mode, orgId, signal } = admission;
    const stop = new AbortController();
    const end = AbortSignal.any([this.lifetime, stop.signal]);
    const opening = this.start(
      mode,
      orgId,
      { reason: mode === "registration" ? "registration" : "setup_check", role: "none" },
      end,
      AbortSignal.any([end, signal]),
      () => {},
      () => {
        this.control = undefined;
        this.schedule();
      },
      lease,
    );
    const control: ControlProcess = { orgId, mode, stop, opening, started: false };
    this.control = control;
    void opening.then(
      () => {
        control.started = true;
      },
      () => {},
    );
    admission.resolve(opening);
  }

  private async start(
    mode: InvocationMode | "registration",
    orgId: string | undefined,
    measure: { reason: LaneStartReason; role: string; onUnexpectedExit?: () => void },
    end: AbortSignal,
    admission: AbortSignal,
    retiring: () => void,
    removed: () => void,
    lease: ProcessLease,
  ): Promise<Lane> {
    const kind = mode === "registration" || mode === "setupCheck" ? "control" : "serving";
    const startedAt = performance.now();
    const labels: CallLabels = {
      laneClass: kind === "control" ? "control" : "standard",
      mode,
      role: measure.role,
      orgId,
    };
    const nonce = randomUUID();
    const invocations = new Map<string, Invocation>();
    let close: ((reason?: LaneExitReason) => Promise<void>) | undefined;
    let startErr: StartErrTail | undefined;
    let gate: PostgresGate | undefined;
    let closing: Promise<void> | undefined;
    let exitReason: LaneExitReason | undefined;
    let crashed = false;
    let initialized = false;
    let services = 0;
    const crash = (cause: "exited" | "start_failed") => {
      if (crashed || closing || end.aborted || (!initialized && admission.aborted)) return;
      crashed = true;
      if (initialized) measure.onUnexpectedExit?.();
      const delay = this.options.quota.crashed(this.options.revision);
      try {
        this.options.onCrash?.(delay, cause);
      } catch {
        // Diagnostics must leave lane teardown and backoff intact.
      }
    };
    const tearDown = () => {
      void close?.().catch(() => this.options.cleanupFault());
    };
    const unexpectedExit = () => {
      crash(initialized ? "exited" : "start_failed");
      tearDown();
    };
    /** Why an initialized lane ended, once its sandbox is gone. */
    const exited = (): LaneExitReason =>
      crashed
        ? "crash"
        : (exitReason ?? (end.aborted && !this.lifetime.aborted ? "killed" : "normal"));
    try {
      const { postgresSocket, ...sandboxOptions } = this.options.sandbox;
      if (mode === "org") {
        if (!postgresSocket) throw new IsolatedRpcError("refused");
        gate = await startPostgresGate({
          directory: this.options.socketDir,
          sandboxId: nonce,
          upstreamSocket: postgresSocket,
          login: this.options.credential.login,
          database: this.options.credential.database,
          credential: this.options.credential.source,
          ...(this.options.onGateRefusal && { onRefusal: this.options.onGateRefusal }),
          signal: end,
        });
      }
      const sandbox = await startExtensionSandbox({
        ...sandboxOptions,
        stagingDir: this.options.socketDir,
        sandboxId: nonce,
        ...(gate && { postgresSocket: gate.socket }),
        signal: admission,
      });
      const rpc = new IsolatedRpcPeer(sandbox.output, sandbox.input, {
        budget: lease.budget,
        requestBudget: lease.requestBudget,
        onOverloaded: (cause) =>
          this.options.observer?.rejected(
            labels,
            cause === "budget" ? "callback_budget" : "callback_limit",
          ),
        onClose: (_error, cause) => {
          if (cause === "transport" || (!initialized && cause === "protocol")) unexpectedExit();
          else tearDown();
        },
        handle: async (method, payload, requestSignal) => {
          const binary = payload instanceof RpcByteChunk ? payload : undefined;
          const frame = envelope(binary?.metadata ?? payload);
          const scope = typeof frame.invocation === "string" && invocations.get(frame.invocation);
          if (
            !scope ||
            end.aborted ||
            Object.keys(frame).length !== 2 ||
            !Object.hasOwn(frame, "invocation") ||
            !Object.hasOwn(frame, "args") ||
            !Array.isArray(frame.args) ||
            scope.signal?.aborted ||
            (binary && method !== "broker.storage.write")
          ) {
            throw new IsolatedRpcError("refused");
          }
          if (method === ISOLATED_GATE_TOKEN) {
            // Only an org lane has a gate; the token is good for one connection to it.
            if (!gate || frame.args.length !== 0) throw new IsolatedRpcError("refused");
            try {
              return gate.issueToken();
            } catch (error) {
              throw new IsolatedRpcError(
                error instanceof GateTokenLimitError ? "overloaded" : "closed",
              );
            }
          }
          let releaseService: () => void;
          try {
            if (services >= this.options.quota.servicesPerLane(kind)) {
              throw new IsolatedRpcError("overloaded");
            }
            releaseService = this.options.quota.service(kind);
          } catch (error) {
            this.options.observer?.rejected(labels, "callback_limit");
            throw error;
          }
          // Counted only once admitted, like the RPC layer's refusals.
          this.options.observer?.callback(scope.orgId, method);
          services++;
          try {
            return await this.options.broker(
              method,
              binary ? [...frame.args, binary.bytes] : frame.args,
              scope,
              AbortSignal.any([requestSignal, end, ...(scope.signal ? [scope.signal] : [])]),
            );
          } finally {
            services--;
            releaseService();
          }
        },
      });
      close = (reason?: LaneExitReason) => {
        if (closing) return closing;
        exitReason = reason;
        retiring();
        end.removeEventListener("abort", tearDown);
        closing = Promise.resolve().then(async () => {
          const closeGate = gate?.close().catch(() => this.options.cleanupFault());
          try {
            await sandbox.close();
            await closeGate;
            lease.release();
          } catch {
            this.options.cleanupFault();
            await closeGate;
            this.options.quota.retryRemoval(() => sandbox.close(), lease.release);
          }
          if (initialized) this.options.observer?.laneExited(labels, exited());
          removed();
        });
        invocations.clear();
        rpc.close(new IsolatedRpcError(end.aborted ? "cancelled" : "closed"));
        return closing;
      };
      end.addEventListener("abort", tearDown, { once: true });
      startErr = startErrTail(sandbox.stderr, () => initialized);
      void sandbox.exited.then(unexpectedExit, unexpectedExit);
      const response = envelope(
        await rpc.call(
          "initialize",
          {
            entry: this.options.entry,
            nonce,
            mode,
            ...(orgId && { orgId }),
            ...(mode === "org" && {
              db: { login: this.options.credential.login, url: this.options.credential.url },
              rls: this.options.rls,
            }),
          },
          { signal: admission, timeoutMs: this.limits.maxQueueWaitMs },
        ),
      );
      if (
        response.nonce !== nonce ||
        canonicalJson(response.manifest) !== canonicalJson(this.options.manifest) ||
        canonicalJson(response.configSchemas) !== canonicalJson(this.options.configSchemas) ||
        !Array.isArray(response.callbacks)
      ) {
        throw new IsolatedRpcError("refused");
      }
      const ready = response.callbacks;
      if (mode !== "registration" && canonicalJson(ready) !== this.expected) {
        throw new IsolatedRpcError("refused");
      }
      initialized = true;
      this.options.observer?.laneStarted(
        labels,
        measure.reason,
        (performance.now() - startedAt) / 1000,
      );
      return { rpc, close, ready, invocations };
    } catch (error) {
      const failure = startFailure(error, admission);
      this.options.observer?.laneStartFailed(labels, failure);
      const report = () => {
        if (failure === "engine_capacity" || failure === "cancelled") return;
        try {
          this.options.onStartFailure?.({
            mode,
            ...(orgId !== undefined && { orgId }),
            failure,
            stderr: startErr?.text() ?? "",
          });
        } catch {
          // Diagnostics must leave lane teardown and backoff intact.
        }
      };
      // The guard refusing a launch for lack of capacity is not a crash: no backoff.
      if (failure !== "engine_capacity") crash("start_failed");
      if (close) await close().catch(() => this.options.cleanupFault());
      else {
        retiring();
        await gate?.close().catch(() => this.options.cleanupFault());
        if (error instanceof ExtensionSandboxUnconfirmedCleanupError) {
          this.options.cleanupFault();
          this.options.quota.retryRemoval(error.retryRemove, lease.release);
        } else {
          lease.release();
        }
        removed();
      }
      // After the close: the sandbox's stderr has ended, so the tail is complete.
      report();
      throw error;
    }
  }

  /** Stop the admitted processes and PostgreSQL gates while their grant is revoked. */
  revokeOrg(orgId?: string): void {
    for (const queue of this.waiting.values()) {
      for (const admission of [...queue]) {
        if (orgId !== undefined && admission.orgId !== orgId) continue;
        this.remove(admission);
        admission.reject(new IsolatedRpcError("refused"));
      }
    }
    for (const admission of [...this.waitingControl]) {
      if (orgId !== undefined && admission.orgId !== orgId) continue;
      this.removeControl(admission);
      admission.reject(new IsolatedRpcError("refused"));
    }
    for (const slot of this.lanes.values()) {
      if (orgId !== undefined && slot.orgId !== orgId) continue;
      this.retire(slot);
      slot.stop.abort();
    }
    if (this.control && (orgId === undefined || this.control.orgId === orgId)) {
      this.control.stop.abort();
    }
    this.schedule();
  }

  async close(): Promise<void> {
    this.shutdown.abort();
    for (const queue of this.waiting.values()) {
      for (const admission of queue) {
        admission.cleanup();
        admission.reject(new IsolatedRpcError("closed"));
      }
    }
    this.waiting.clear();
    this.waitingCount = 0;
    for (const admission of this.waitingControl.splice(0)) {
      admission.cleanup();
      admission.reject(new IsolatedRpcError("closed"));
    }
    const openings = [...this.lanes.values()].map((slot) => slot.opening);
    if (this.control) openings.push(this.control.opening);
    await Promise.allSettled(openings.map(async (opening) => (await opening).close()));
  }
}
