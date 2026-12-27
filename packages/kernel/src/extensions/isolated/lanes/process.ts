import { randomUUID } from "node:crypto";
import { canonicalJson } from "../../../tools/canonical-json.js";
import { childIngressLimits } from "../child-ingress.js";
import { MODEL_TRANSFERS } from "../codecs/model-transfer.js";
import {
  callbackPressure,
  diagnosticClock,
  isolationChildPauseDiagnostics,
  type LaneStartSample,
  startDiagnostics,
} from "../diagnostics.js";
import { IsolatedLaneConfig } from "../lane-config.js";
import { type LanePressure, laneSlots, type WorkKind } from "../lane-groups.js";
import type { CallLabels, LaneExitReason, LaneStartFailure, LaneStartReason } from "../metrics.js";
import type { PgLaneSocket } from "../pg-multiplexer.js";
import { LaneRequestBus } from "../request-bus.js";
import { IsolatedRpcError, IsolatedRpcPeer } from "../rpc.js";
import { setupGroupReason } from "../rpc-frame.js";
import {
  ExtensionSandboxCapacityError,
  ExtensionSandboxUnconfirmedCleanupError,
} from "../sandbox.js";
import { readSandboxCheck } from "../sandbox-diagnostic.js";
import {
  envelope,
  type InvocationMode,
  launchPriority,
  NODE_BUDGET_RECHECK_MS,
  type ProcessLease,
  type ServingRole,
  startFailure,
} from "./helpers.js";
import { openWithLaunchRetry } from "./launch-retry.js";
import {
  buildServingRpcOptions,
  createLaneCallbackHandler,
  createPgAcquireSink,
  createPreissueDbLease,
  createPrepareIngress,
} from "./rpc-handler.js";
import {
  type BoundInvocation,
  type ControlAdmission,
  type ControlProcess,
  callsOn,
  type Lane,
  type LaneIdentity,
  type LaneSupervisorContext,
  type ServingGroup,
  type ServingLane,
} from "./types.js";

export interface StartLaneMeasure {
  reason: LaneStartReason;
  role: ServingRole | "none";
  /** A serving lane's slots, fixed at its creation (its RPC peer's limits). */
  slots?: Record<WorkKind, number>;
  onUnexpectedExit?: () => void;
  onPressure?: (pressure: LanePressure, receivedAt: number) => void;
}

export interface StartLaneParams {
  mode: InvocationMode | "registration";
  orgId: string | undefined;
  measure: StartLaneMeasure;
  end: AbortSignal;
  admission: AbortSignal;
  retiring: () => void;
  removed: () => void;
  lease: ProcessLease;
}

function resolveExitReason(
  crashed: boolean,
  exitReason: LaneExitReason | undefined,
  end: AbortSignal,
  lifetime: AbortSignal,
): LaneExitReason {
  if (crashed) return "crash";
  if (exitReason !== undefined) return exitReason;
  return end.aborted && !lifetime.aborted ? "killed" : "normal";
}

function reportLaneStartFailure(params: {
  ctx: LaneSupervisorContext;
  mode: InvocationMode | "registration";
  orgId: string | undefined;
  error: unknown;
  failure: LaneStartFailure;
  sandboxCheck: ReturnType<typeof readSandboxCheck> | undefined;
}): void {
  const { ctx, mode, orgId, error, failure, sandboxCheck } = params;
  if (failure === "engine_capacity" || failure === "cancelled") return;
  const code = error instanceof IsolatedRpcError ? error.code : undefined;
  const reason = setupGroupReason(code);
  const category = reason === undefined ? code : "setup_failed";
  const isolationCheck = sandboxCheck?.();
  try {
    ctx.options.onStartFailure?.({
      mode,
      ...(orgId !== undefined && { orgId }),
      failure,
      ...((category === "initialization_failed" ||
        category === "setup_failed" ||
        category === "contract_refused") && { category }),
      ...(reason !== undefined && { reason }),
      ...(isolationCheck !== undefined && { isolationCheck }),
    });
  } catch {
    // Diagnostics must leave lane teardown and backoff intact.
  }
}

function buildInitializePayload(
  ctx: LaneSupervisorContext,
  nonce: string,
  mode: InvocationMode | "registration",
  orgId: string | undefined,
  receiveBudget: ReturnType<typeof childIngressLimits>,
) {
  return {
    entry: ctx.options.entry,
    ...(ctx.modelDigest && { modelProvider: true }),
    nonce,
    mode,
    receiveBudget,
    // diagnostics only (#1519): the child stamps its frames from its first traced call on
    ...(isolationChildPauseDiagnostics.hasSubscribers && { diagnostics: true }),
    ...(orgId && { orgId }),
    ...(mode === "org" && {
      db: { login: ctx.options.credential.login, url: ctx.options.credential.url },
      rls: ctx.options.rls,
    }),
  };
}

function validateInitializeResponse(
  ctx: LaneSupervisorContext,
  response: Record<string, unknown>,
  nonce: string,
  mode: InvocationMode | "registration",
): unknown[] {
  if (
    response.nonce !== nonce ||
    canonicalJson(response.manifest) !== canonicalJson(ctx.options.manifest) ||
    canonicalJson(response.configSchemas) !== canonicalJson(ctx.options.configSchemas) ||
    !Array.isArray(response.callbacks)
  ) {
    throw new IsolatedRpcError("refused");
  }
  const ready = response.callbacks;
  if (mode !== "registration" && canonicalJson(ready) !== ctx.getExpected()) {
    throw new IsolatedRpcError("refused");
  }
  return ready;
}

function publishLaneStarted(params: {
  ctx: LaneSupervisorContext;
  labels: CallLabels;
  kind: "serving" | "registration" | "setupCheck";
  reason: LaneStartReason;
  nonce: string;
  startedAt: number;
  startedWall: number;
  engineRequests: number;
}): void {
  const { ctx, labels, kind, reason, nonce, startedAt, startedWall, engineRequests } = params;
  const milliseconds = performance.now() - startedAt;
  ctx.options.observer?.laneStarted(labels, reason, milliseconds / 1000);
  if (startDiagnostics.hasSubscribers) {
    startDiagnostics.publish({
      plugin: ctx.options.manifest.name,
      kind,
      reason,
      milliseconds,
      lane: nonce,
      startedAt: startedWall,
      initializedAt: diagnosticClock(),
      engineRequests,
    } satisfies LaneStartSample);
  }
}

async function cleanupFailedLaneStart(params: {
  ctx: LaneSupervisorContext;
  mode: InvocationMode | "registration";
  orgId: string | undefined;
  labels: CallLabels;
  admission: AbortSignal;
  error: unknown;
  crash: (cause: "exited" | "start_failed") => void;
  close: ((reason?: LaneExitReason) => Promise<void>) | undefined;
  pgLane: PgLaneSocket | undefined;
  lease: ProcessLease;
  retiring: () => void;
  removed: () => void;
  sandboxCheck: ReturnType<typeof readSandboxCheck> | undefined;
}): Promise<never> {
  const {
    ctx,
    mode,
    orgId,
    labels,
    admission,
    error,
    crash,
    close,
    pgLane,
    lease,
    retiring,
    removed,
    sandboxCheck,
  } = params;
  const failure = startFailure(error, admission);
  ctx.options.observer?.laneStartFailed(labels, failure);
  // The guard refusing a launch for lack of capacity is not a crash: no backoff. A refusal for
  // the node's limits holds every start for the recheck interval and refreshes the reading
  // (a refusal for launch slots is transient: the start is simply retried).
  if (failure !== "engine_capacity") crash("start_failed");
  else if (error instanceof ExtensionSandboxCapacityError && error.kind !== "launches") {
    ctx.setBudgetBlockedUntil(performance.now() + NODE_BUDGET_RECHECK_MS);
    void ctx.options.nodeBudget?.refresh().catch(() => {});
  }
  if (close) await close().catch(() => ctx.options.cleanupFault());
  else {
    await pgLane?.close().catch(() => ctx.options.cleanupFault());
    if (error instanceof ExtensionSandboxUnconfirmedCleanupError) {
      ctx.options.cleanupFault();
      ctx.options.quota.retryRemoval(error.retryRemove, lease.release);
    } else {
      lease.release();
    }
    retiring();
    removed();
  }
  // After closing the sandbox, PID 1 has finished writing its diagnostic.
  reportLaneStartFailure({ ctx, mode, orgId, error, failure, sandboxCheck });
  throw error;
}

export async function startLaneProcess(
  ctx: LaneSupervisorContext,
  params: StartLaneParams,
): Promise<Lane> {
  const { mode, orgId, measure, end, admission, retiring, removed, lease } = params;
  const kind = mode === "registration" || mode === "setupCheck" ? mode : "serving";
  const startedAt = performance.now();
  // Diagnostics only: the start's wall clock and guard requests (#1519)
  const startedWall = startDiagnostics.hasSubscribers ? diagnosticClock() : 0;
  let engineRequests = 0;
  const labels: CallLabels = {
    laneClass: kind === "serving" ? ctx.laneClass : "control",
    mode,
    role: measure.role,
    orgId,
  };
  const nonce = randomUUID();
  const identity: LaneIdentity = Object.freeze({
    lane: nonce,
    ...(ctx.modelDigest && {
      modelSha512: ctx.modelDigest,
      ...(measure.role !== "none" && { role: measure.role }),
    }),
    mode,
    orgId,
    revision: ctx.options.revision,
  });
  const invocations = new Map<string, BoundInvocation>();
  const ended = new AbortController();
  const requestBus = new LaneRequestBus({
    onDrop: () => {
      try {
        ctx.options.onRequestBusDrop?.(orgId);
      } catch {
        // Diagnostics must leave delivery intact.
      }
    },
  });
  let close: ((reason?: LaneExitReason) => Promise<void>) | undefined;
  let sandboxCheck: ReturnType<typeof readSandboxCheck> | undefined;
  let pgLane: PgLaneSocket | undefined;
  let closing: Promise<void> | undefined;
  let exitReason: LaneExitReason | undefined;
  let crashed = false;
  let initialized = false;
  const crash = (cause: "exited" | "start_failed") => {
    if (crashed || closing || end.aborted || (!initialized && admission.aborted)) return;
    crashed = true;
    if (initialized) measure.onUnexpectedExit?.();
    const delay = ctx.options.quota.crashed(ctx.options.revision);
    try {
      ctx.options.onCrash?.(delay, cause);
    } catch {
      // Diagnostics must leave lane teardown and backoff intact.
    }
  };
  const tearDown = () => {
    void close?.().catch(() => ctx.options.cleanupFault());
  };
  const unexpectedExit = () => {
    crash(initialized ? "exited" : "start_failed");
    tearDown();
  };
  try {
    ctx.options.profile?.assertFresh();
    if (mode === "org") {
      const upstream = ctx.options.postgres;
      if (!upstream) throw new IsolatedRpcError("refused");
      pgLane = await (await ctx.pgMultiplexer(upstream)).openLane(nonce);
      end.addEventListener("abort", () => void pgLane?.close().catch(() => {}), { once: true });
    }
    const sandbox = await ctx.options.backend.start(
      {
        session: ctx.options.session,
        package: ctx.options.package,
        sandboxId: nonce,
        ...(pgLane && { postgres: pgLane }),
        laneClass: labels.laneClass,
        priority: launchPriority(measure.reason),
        signal: admission,
      },
      { mode, orgId },
    );
    engineRequests = sandbox.engineRequests ?? 0;
    const slots = measure.slots ?? laneSlots(ctx.limits(), ctx.laneClass);
    const rpc = new IsolatedRpcPeer(sandbox.output, sandbox.input, {
      diagnosticLane: nonce,
      // the kernel grants leases (calls beyond the unary ceiling) and enforces their hard limit
      lease: "grant",
      ...(ctx.modelDigest && kind === "serving" && { transfers: MODEL_TRANSFERS }),
      // a `failed` call's child error message, kept for the warn log only (handlerFailed)
      acceptErrorDetail: true,
      ...(kind === "serving" && buildServingRpcOptions(invocations, slots)),
      budget: lease.budget,
      requestBudget: lease.requestBudget,
      onOverloaded: (cause, method) => {
        callbackPressure(ctx.options.manifest.name, method, cause);
        ctx.options.observer?.rejected(
          labels,
          cause === "budget" ? "callback_budget" : "callback_limit",
        );
      },
      onClose: (_error, cause) => {
        if (cause === "transport" || (!initialized && cause === "protocol")) unexpectedExit();
        else tearDown();
      },
      handle: createLaneCallbackHandler({
        options: ctx.options,
        identity,
        kind,
        orgId,
        labels,
        end,
        invocations,
        getPgLane: () => pgLane,
      }),
    });
    close = (reason?: LaneExitReason) => {
      if (closing) return closing;
      exitReason = reason;
      ended.abort(end.reason);
      // every request bus subscription of the lane's calls ends with it
      void requestBus.close();
      retiring();
      end.removeEventListener("abort", tearDown);
      closing = Promise.resolve().then(async () => {
        const closeGate = pgLane?.close().catch(() => ctx.options.cleanupFault());
        try {
          await sandbox.close();
          await closeGate;
          lease.release();
        } catch {
          ctx.options.cleanupFault();
          await closeGate;
          ctx.options.quota.retryRemoval(() => sandbox.close(), lease.release);
        }
        if (initialized) {
          ctx.options.observer?.laneExited(
            labels,
            resolveExitReason(crashed, exitReason, end, ctx.lifetime),
          );
        }
        removed();
      });
      invocations.clear();
      rpc.close(
        end.reason instanceof IsolatedRpcError
          ? end.reason
          : new IsolatedRpcError(end.aborted ? "cancelled" : "closed"),
      );
      return closing;
    };
    end.addEventListener("abort", tearDown, { once: true });
    ctx.options.profile?.assertFresh();
    sandboxCheck = readSandboxCheck(sandbox.stderr, measure.onPressure);
    void sandbox.exited.then(unexpectedExit, unexpectedExit);
    // Registration and setup use the standard receive envelope, like their kernel leases.
    const ingressClass = kind === "serving" ? ctx.laneClass : "standard";
    const receiveBudget = childIngressLimits(ctx.limits(), ingressClass);
    const response = envelope(
      await rpc.call("initialize", buildInitializePayload(ctx, nonce, mode, orgId, receiveBudget), {
        signal: admission,
        timeoutMs: ctx.limits().maxQueueWaitMs,
      }),
    );
    const ready = validateInitializeResponse(ctx, response, nonce, mode);
    initialized = true;
    publishLaneStarted({
      ctx,
      labels,
      kind,
      reason: measure.reason,
      nonce,
      startedAt,
      startedWall,
      engineRequests,
    });
    return {
      identity,
      rpc,
      configs: new IsolatedLaneConfig(rpc, orgId),
      close,
      ready,
      invocations,
      prepareIngress: createPrepareIngress(rpc, ingressClass, end, receiveBudget),
      ended: ended.signal,
      requestBus,
      preissueDbLease: createPreissueDbLease({
        declaresTables: ctx.options.declaresTables,
        orgId,
        end,
        invocations,
        getPgLane: () => pgLane,
      }),
      pgAcquireSink: createPgAcquireSink({
        declaresTables: ctx.options.declaresTables,
        mode,
        labels,
        nonce,
        observer: ctx.options.observer,
      }),
    };
  } catch (error) {
    return cleanupFailedLaneStart({
      ctx,
      mode,
      orgId,
      labels,
      admission,
      error,
      crash,
      close,
      pgLane,
      lease,
      retiring,
      removed,
      sandboxCheck,
    });
  }
}

export function startServingLane(
  ctx: LaneSupervisorContext,
  group: ServingGroup,
  warmReason?: "prewarm" | "cutover" | "pressure",
): ServingLane | undefined {
  // After the node refused a start (the guard, or its last reading for a scale-up), no start
  // until the recheck: the scheduler wakes then. A scale-up start also waits for the reading to
  // show room; a group's first lane and a crash replacement go to the guard, which decides.
  const now = performance.now();
  if (now < ctx.getBudgetBlockedUntil()) return;
  const scaleUp =
    warmReason !== undefined ||
    (group.crashedAt === undefined && [...group.slots].some((slot) => !slot.closing));
  if (scaleUp && ctx.options.nodeBudget?.admits(ctx.laneClass) === false) {
    // recheck after a while (the scheduler wakes then), not on every scheduling pass
    ctx.setBudgetBlockedUntil(now + NODE_BUDGET_RECHECK_MS);
    ctx.options.observer?.rejected(
      { laneClass: ctx.laneClass, mode: group.mode, role: "none", orgId: group.orgId },
      "node_budget",
    );
    return;
  }
  const lease = ctx.options.quota.process("serving", ctx.laneClass);
  if (!lease) return;
  // the lane's slots as configured now: its RPC peer is built for them, admission stays within
  const slots = laneSlots(ctx.limits(), ctx.laneClass);
  const stop = new AbortController();
  // abort-any(cached): built once per lane process start; lives as long as the lane
  const end = AbortSignal.any([ctx.lifetime, stop.signal]);
  let lastPressure: { sample: LanePressure; at: number } | undefined;
  const reason: LaneStartReason =
    warmReason ?? (group.crashedAt === undefined ? "demand" : "crash");
  group.crashedAt = undefined;
  const removeSlot = () => {
    group.slots.delete(slot);
    group.forgetSlot(slot);
    ctx.forgetEmptyGroup(group);
    ctx.schedule();
  };
  // While an attempt is pending, its removal waits for the retry decision below: a lane whose
  // launch the guard refused at its launch limit keeps its slot, so new calls reserve it rather
  // than start more lanes against the full guard.
  let attemptPending = false;
  let removalRequested = false;
  const attempt = (attemptLease: ProcessLease) =>
    startLaneProcess(ctx, {
      mode: group.mode,
      orgId: group.orgId,
      measure: {
        reason,
        role: group.modelRole ?? "none",
        slots,
        onPressure: (sample, at) => {
          if (!slot.ready || slot.closing) return;
          lastPressure = { sample, at };
          ctx.schedule();
        },
        onUnexpectedExit: () => {
          group.crashedAt = performance.now();
        },
      },
      end,
      admission: end,
      retiring: () => ctx.retire(slot),
      removed: () => {
        if (attemptPending) removalRequested = true;
        else removeSlot();
      },
      lease: attemptLease,
    });
  const opening = openWithLaunchRetry(
    ctx,
    group,
    () => slot,
    lease,
    end,
    async (attemptLease) => {
      attemptPending = true;
      removalRequested = false;
      try {
        return await attempt(attemptLease);
      } finally {
        attemptPending = false;
      }
    },
    (retrying) => {
      if (removalRequested && !retrying) removeSlot();
      removalRequested = false;
    },
  );
  const slot: ServingLane = {
    seed: warmReason && warmReason !== "pressure" ? ctx.warming.get(group)?.signal : undefined,
    orgId: group.orgId,
    stop,
    opening,
    ready: false,
    closing: false,
    foreground: 0,
    deviceControls: 0,
    reserved: new Set(),
    controlWaiters: new Set(),
    calls: { unary: 0, stream: 0 },
    slots,
    unaryByPrincipal: new Map(),
    pressure: (at) =>
      lastPressure && at - lastPressure.at <= 3_000 ? lastPressure.sample : undefined,
    idleSince: performance.now(),
    lastUsed: ctx.nextSequence(),
  };
  group.slots.add(slot);
  void opening.then(
    (lane) => {
      if (end.aborted || (slot.seed?.aborted && !callsOn(slot))) {
        ctx.retire(slot);
        void lane.close().catch(() => ctx.options.cleanupFault());
        return;
      }
      slot.lane = lane;
      slot.ready = true;
      if (callsOn(slot) === 0) slot.idleSince = performance.now();
      ctx.schedule();
    },
    () => {},
  );
  return slot;
}

export function startControlProcess(
  ctx: LaneSupervisorContext,
  admission: ControlAdmission,
  lease: ProcessLease,
): void {
  const { mode, orgId, signal } = admission;
  const stop = new AbortController();
  // abort-any(rare): once per control process call (registration or setup check)
  const end = AbortSignal.any([ctx.lifetime, stop.signal]);
  // abort-any(rare): once per control process call (registration or setup check)
  const admissionSignal = AbortSignal.any([end, signal]);
  const opening = startLaneProcess(ctx, {
    mode,
    orgId,
    measure: { reason: mode === "registration" ? "registration" : "setup_check", role: "none" },
    end,
    admission: admissionSignal,
    retiring: () => {},
    removed: () => {
      ctx.controls.delete(control);
      ctx.schedule();
    },
    lease,
  });
  const control: ControlProcess = { orgId, mode, stop, opening, started: false };
  ctx.controls.add(control);
  void opening.then(
    () => {
      control.started = true;
    },
    () => {},
  );
  admission.resolve(opening);
}
