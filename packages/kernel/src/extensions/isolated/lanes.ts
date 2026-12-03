import { randomUUID } from "node:crypto";
import type { StaticExtensionManifest } from "@capybara-hq/plugin-sdk";
import { canonicalJson } from "../../tools/canonical-json.js";
import { type PostgresGate, startPostgresGate } from "./postgres-gate.js";
import {
  createRpcBudget,
  IsolatedRpcError,
  IsolatedRpcPeer,
  type RpcBudget,
  RpcByteChunk,
} from "./rpc.js";
import {
  type ExtensionSandboxOptions,
  ExtensionSandboxUnconfirmedCleanupError,
  startExtensionSandbox,
} from "./sandbox.js";

export const MAX_ISOLATED_LANES = 4;
const IDLE_MS = 60_000;
const ADMISSION_TIMEOUT_MS = 15_000;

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
}
export type BrokerCall = (
  method: string,
  args: unknown[],
  invocation: Invocation,
  signal: AbortSignal,
) => Promise<unknown>;

export interface IsolatedLaneOptions {
  sandbox: Omit<ExtensionSandboxOptions, "signal">;
  entry: string;
  manifest: StaticExtensionManifest;
  configSchemas?: unknown;
  credential: { login: string; url: string; database: string };
  socketDir: string;
  rls: "off" | "scoped" | "enforce";
  signal: AbortSignal;
  broker: BrokerCall;
  quota: IsolatedExtensionQuota;
  revision: string;
  onCrash?: ((retryAfterMs: number) => void) | undefined;
  cleanupFault: () => void;
}

type ProcessKind = "serving" | "control";

const PROCESS_LIMITS = { serving: MAX_ISOLATED_LANES, control: 1 };
const INGRESS_LANES = PROCESS_LIMITS.serving + PROCESS_LIMITS.control;
const LANE_FRAMES_PER_SECOND = Math.floor(512 / INGRESS_LANES);
const LANE_BYTES_PER_SECOND = Math.floor((4 * 1024 * 1024) / INGRESS_LANES);
const MAX_WAITING = 32;
const MAX_WAITING_PER_ORG = 4;
const MAX_CALLS_PER_LANE = 8;
const MAX_CALLS = MAX_ISOLATED_LANES * MAX_CALLS_PER_LANE;
const MAX_PREFLIGHTS_PER_ORG = 8;
const MAX_SERVICES = 32;
const MAX_SERVICES_PER_LANE = Math.floor(MAX_SERVICES / INGRESS_LANES);
const CANCELLATION_GRACE_MS = 250;
const CRASH_HISTORY_MS = 120_000;

interface ProcessIngress {
  budget: RpcBudget;
  requestBudget: RpcBudget;
}

interface ProcessLease extends ProcessIngress {
  release(): void;
}

function processSlots(count: number): (ProcessIngress & { busy: boolean })[] {
  // Keep budgets with the capacity slot when a process is replaced or its revision changes.
  return Array.from({ length: count }, () => ({
    busy: false,
    budget: createRpcBudget({
      framesPerSecond: LANE_FRAMES_PER_SECOND,
      bytesPerSecond: LANE_BYTES_PER_SECOND,
    }),
    requestBudget: createRpcBudget({
      framesPerSecond: Math.floor(LANE_FRAMES_PER_SECOND / 2),
      bytesPerSecond: Math.floor(LANE_BYTES_PER_SECOND / 2),
    }),
  }));
}

export class IsolatedExtensionQuota {
  private readonly processes = {
    serving: processSlots(PROCESS_LIMITS.serving),
    control: processSlots(PROCESS_LIMITS.control),
  };
  private calls = 0;
  private services = 0;
  private readonly preflights = new Map<string | undefined, number>();
  private readonly starts = {
    serving: createRpcBudget({ framesPerSecond: 4, bytesPerSecond: 4 }),
    control: createRpcBudget({ framesPerSecond: 2, bytesPerSecond: 2 }),
  };
  private retryTimer?: ReturnType<typeof setTimeout> | undefined;
  private readonly available = new Set<() => void>();
  private readonly crashes = new Map<string, { at: number; count: number; until: number }>();

  watch(listener: () => void): () => void {
    this.available.add(listener);
    return () => {
      this.available.delete(listener);
    };
  }

  atCapacity(kind: ProcessKind): boolean {
    return this.processes[kind].every((slot) => slot.busy);
  }

  process(kind: ProcessKind): ProcessLease | undefined {
    const slot = this.processes[kind].find((candidate) => !candidate.busy);
    if (!slot) return;
    if (!this.starts[kind].take(1)) {
      if (kind === "serving" && !this.retryTimer) {
        this.retryTimer = setTimeout(() => {
          this.retryTimer = undefined;
          for (const listener of this.available) listener();
        }, 250);
        this.retryTimer.unref();
      }
      return;
    }
    slot.busy = true;
    return {
      budget: slot.budget,
      requestBudget: slot.requestBudget,
      release: () => {
        slot.busy = false;
        for (const listener of this.available) listener();
      },
    };
  }

  call(): () => void {
    if (this.calls >= MAX_CALLS) throw new IsolatedRpcError("overloaded");
    this.calls++;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.calls--;
    };
  }

  admitPreflight(orgId?: string): () => void {
    const count = this.preflights.get(orgId) ?? 0;
    if (count >= MAX_PREFLIGHTS_PER_ORG) throw new IsolatedRpcError("overloaded");
    const release = this.call();
    this.preflights.set(orgId, count + 1);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      const remaining = (this.preflights.get(orgId) ?? 0) - 1;
      if (remaining === 0) this.preflights.delete(orgId);
      else this.preflights.set(orgId, remaining);
      release();
    };
  }

  service(): () => void {
    if (this.services >= MAX_SERVICES) throw new IsolatedRpcError("overloaded");
    this.services++;
    return () => {
      this.services--;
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
  close(): Promise<void>;
  ready: unknown;
  invocations: Map<string, Invocation>;
}

interface LaneProcess {
  orgId: string | undefined;
  stop: AbortController;
  opening: Promise<Lane>;
}

interface ServingLane extends LaneProcess {
  lane?: Lane;
  calls: number;
  lastUsed: number;
  closing: boolean;
  timer?: ReturnType<typeof setTimeout> | undefined;
}

interface Admission {
  key: string;
  mode: "org" | "deployment";
  orgId: string | undefined;
  resolve(lane: ServingLane): void;
  reject(error: IsolatedRpcError): void;
  cleanup(): void;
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
  private readonly unwatch: () => void;
  private readonly lanes = new Map<string, ServingLane>();
  private readonly waiting = new Map<string | undefined, Admission[]>();
  private waitingCount = 0;
  private scheduled = false;
  private sequence = 0;
  private draining?: { forAdmission: Admission; slot: ServingLane } | undefined;
  private control?: LaneProcess | undefined;
  private expected: string | undefined;

  constructor(private readonly options: IsolatedLaneOptions) {
    this.lifetime = AbortSignal.any([options.signal, this.shutdown.signal]);
    this.unwatch = options.quota.watch(() => this.schedule());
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
    const release = this.options.quota.call();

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
      if (scope.mode === "setupCheck") {
        lane = await this.openControl(scope.mode, scope.orgId, callSignal);
      } else {
        const { mode, orgId, role } = scope;
        if (
          (role !== "api" && role !== "worker" && role !== "gateway") ||
          (mode === "org" ? !orgId : orgId !== undefined)
        ) {
          throw new IsolatedRpcError("refused");
        }
        serving = await this.admit(mode, orgId, role, callSignal);
        lane = await waitForLane(serving.opening, callSignal);
      }
      lane.invocations.set(invocation, { ...scope, signal: callSignal, cleanup });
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
      release();
      if (serving) {
        serving.calls--;
        serving.lastUsed = ++this.sequence;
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
    const queue = this.waiting.get(orgId) ?? [];
    if (this.waitingCount >= MAX_WAITING || queue.length >= MAX_WAITING_PER_ORG) {
      return Promise.reject(new IsolatedRpcError("overloaded"));
    }
    return new Promise<ServingLane>((resolve, reject) => {
      const remove = (code: "cancelled" | "overloaded") => {
        this.remove(admission);
        reject(new IsolatedRpcError(code));
        this.schedule();
      };
      const abort = () => remove("cancelled");
      const timer = setTimeout(() => remove("overloaded"), ADMISSION_TIMEOUT_MS);
      timer.unref();
      const admission: Admission = {
        mode,
        orgId,
        key: JSON.stringify([role, mode, orgId]),
        resolve,
        reject,
        cleanup: () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", abort);
        },
      };
      queue.push(admission);
      this.waiting.set(orgId, queue);
      this.waitingCount++;
      signal.addEventListener("abort", abort, { once: true });
      this.schedule();
    });
  }

  private remove(admission: Admission, rotate = false): void {
    const queue = this.waiting.get(admission.orgId);
    const index = queue?.indexOf(admission) ?? -1;
    if (!queue || index < 0) return;
    queue.splice(index, 1);
    this.waitingCount--;
    admission.cleanup();
    if (this.draining?.forAdmission === admission) this.draining = undefined;
    if (queue.length === 0 || rotate) this.waiting.delete(admission.orgId);
    if (rotate && queue.length > 0) this.waiting.set(admission.orgId, queue);
  }

  private schedule(): void {
    if (this.scheduled || this.waitingCount === 0 || this.lifetime.aborted) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      while (!this.lifetime.aborted && this.admitNext()) {
        // Each admission advances the round robin by one organization.
      }
    });
  }

  private admitNext(): boolean {
    for (const [admission] of this.waiting.values()) {
      if (!admission) continue;
      let slot = this.lanes.get(admission.key);
      if (!slot) {
        if (this.options.quota.inBackoff(this.options.revision)) {
          this.remove(admission, true);
          admission.reject(new IsolatedRpcError("overloaded"));
          return true;
        }
        const lease =
          this.lanes.size < MAX_ISOLATED_LANES ? this.options.quota.process("serving") : undefined;
        if (lease) {
          slot = this.openServing(admission, lease);
        } else if (this.options.quota.atCapacity("serving")) {
          this.makeRoomFor(admission);
        }
      }
      if (!slot || slot.closing || slot === this.draining?.slot || slot.calls >= MAX_CALLS_PER_LANE)
        continue;
      this.remove(admission, true);
      clearTimeout(slot.timer);
      slot.calls++;
      slot.lastUsed = ++this.sequence;
      admission.resolve(slot);
      return true;
    }
    return false;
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
    const opening = this.start(
      admission.mode,
      admission.orgId,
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
    slot.timer = setTimeout(() => this.evict(slot), IDLE_MS);
    slot.timer.unref();
  }

  private retire(slot: ServingLane): void {
    slot.closing = true;
    clearTimeout(slot.timer);
  }

  private evict(slot: ServingLane): void {
    this.retire(slot);
    void slot.lane?.close().catch(() => this.options.cleanupFault());
  }

  private async openControl(
    mode: "registration" | "setupCheck",
    orgId?: string,
    admission = this.lifetime,
  ): Promise<Lane> {
    if (this.lifetime.aborted) throw new IsolatedRpcError("closed");
    if (admission.aborted) throw new IsolatedRpcError("cancelled");
    if (this.options.quota.inBackoff(this.options.revision))
      throw new IsolatedRpcError("overloaded");
    const lease = this.options.quota.process("control");
    if (!lease) throw new IsolatedRpcError("overloaded");
    const stop = new AbortController();
    const end = AbortSignal.any([this.lifetime, stop.signal]);
    const opening = this.start(
      mode,
      orgId,
      end,
      AbortSignal.any([end, admission]),
      () => {},
      () => {
        this.control = undefined;
      },
      lease,
    );
    this.control = { orgId, stop, opening };
    return opening;
  }

  private async start(
    mode: InvocationMode | "registration",
    orgId: string | undefined,
    end: AbortSignal,
    admission: AbortSignal,
    retiring: () => void,
    removed: () => void,
    lease: ProcessLease,
  ): Promise<Lane> {
    const nonce = randomUUID();
    const invocations = new Map<string, Invocation>();
    let close: (() => Promise<void>) | undefined;
    let gate: PostgresGate | undefined;
    let closing: Promise<void> | undefined;
    let crashed = false;
    let initialized = false;
    let services = 0;
    const crash = () => {
      if (crashed || closing || end.aborted || (!initialized && admission.aborted)) return;
      crashed = true;
      const delay = this.options.quota.crashed(this.options.revision);
      try {
        this.options.onCrash?.(delay);
      } catch {
        // Diagnostics must leave lane teardown and backoff intact.
      }
    };
    const unexpectedExit = () => {
      crash();
      void close?.().catch(() => this.options.cleanupFault());
    };
    try {
      const { postgresSocket, ...sandboxOptions } = this.options.sandbox;
      if (mode === "org") {
        if (!postgresSocket) throw new IsolatedRpcError("refused");
        gate = await startPostgresGate({
          directory: this.options.socketDir,
          upstreamSocket: postgresSocket,
          login: this.options.credential.login,
          database: this.options.credential.database,
          signal: end,
        });
      }
      const sandbox = await startExtensionSandbox({
        ...sandboxOptions,
        ...(gate && { postgresSocket: gate.socket }),
        signal: admission,
      });
      const rpc = new IsolatedRpcPeer(sandbox.output, sandbox.input, {
        budget: lease.budget,
        requestBudget: lease.requestBudget,
        onClose: unexpectedExit,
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
          if (services >= MAX_SERVICES_PER_LANE) throw new IsolatedRpcError("overloaded");
          const releaseService = this.options.quota.service();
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
      close = () => {
        if (closing) return closing;
        retiring();
        end.removeEventListener("abort", unexpectedExit);
        closing = Promise.resolve().then(async () => {
          const closeGate = gate?.close().catch(() => this.options.cleanupFault());
          let removedSandbox = false;
          try {
            await sandbox.close();
            removedSandbox = true;
          } catch {
            try {
              await sandbox.close();
              removedSandbox = true;
            } catch {
              this.options.cleanupFault();
            }
          }
          await closeGate;
          // An unconfirmed container still owns its process allowance.
          if (removedSandbox) lease.release();
          removed();
        });
        invocations.clear();
        rpc.close(new IsolatedRpcError(end.aborted ? "cancelled" : "closed"));
        return closing;
      };
      end.addEventListener("abort", unexpectedExit, { once: true });
      sandbox.stderr.resume();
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
          { signal: admission, timeoutMs: ADMISSION_TIMEOUT_MS },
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
      return { rpc, close, ready, invocations };
    } catch (error) {
      crash();
      if (close) await close().catch(() => this.options.cleanupFault());
      else {
        retiring();
        await gate?.close().catch(() => this.options.cleanupFault());
        if (error instanceof ExtensionSandboxUnconfirmedCleanupError) this.options.cleanupFault();
        else lease.release();
        removed();
      }
      throw error;
    }
  }

  /** Stop the admitted processes and PostgreSQL gates while their grant is revoked. */
  revokeOrg(orgId?: string): void {
    for (const [queuedOrg, queue] of this.waiting) {
      if (orgId !== undefined && queuedOrg !== orgId) continue;
      for (const admission of [...queue]) {
        this.remove(admission);
        admission.reject(new IsolatedRpcError("refused"));
      }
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
    this.unwatch();
    for (const queue of this.waiting.values()) {
      for (const admission of queue) {
        admission.cleanup();
        admission.reject(new IsolatedRpcError("closed"));
      }
    }
    this.waiting.clear();
    this.waitingCount = 0;
    const openings = [...this.lanes.values()].map((slot) => slot.opening);
    if (this.control) openings.push(this.control.opening);
    await Promise.allSettled(openings.map(async (opening) => (await opening).close()));
  }
}
