import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { IsolatedPgAcquireDiagnostic } from "@capybara-hq/kernel";
import { type InvocationTiming, invocationTiming } from "./admission-diagnostics.js";
import type { Arm, ArmKind } from "./arm.js";
import {
  type ChannelPlan,
  type ChannelProbe,
  channelSchedule,
  replayChannel,
} from "./channel-windows.js";
import { now } from "./clock.js";
import { monitorRunnerCpu, type RunnerCpu } from "./cpu-diagnostics.js";
import type { Infra, Workload } from "./infra.js";
import { upstreamUrls } from "./infra.js";
import {
  type KernelIoTiming,
  type KernelNetTiming,
  kernelIoTiming,
  kernelNetTiming,
} from "./kernel-io-trace.js";
import {
  comparisonReplicas,
  type Mix,
  mixLoad,
  type OfferedLoad,
  poissonGapMs,
  seededRandom,
  steadyLoad,
  zipfSampler,
} from "./load-model.js";
import { type CallResiduals, callResiduals } from "./member-stages.js";
import type { Phase } from "./process-metrics.js";
import type { FixtureObservation, KernelTrace } from "./process-protocol.js";
import type { IsolationLoadProfile } from "./profile.js";

export type { Phase };

/**
 * How a sample counts: `warm` (a cached grant), `cold` (a probe issued right after a grant fence),
 * or `fenced` (background traffic on a replica during a fence window, kept out of both).
 */
export type SampleKind = "warm" | "cold" | "fenced";

export interface Sample {
  arm: ArmKind;
  phase: Phase;
  workload: Workload;
  principal: "member" | "heavy";
  /** Zipf rank of the member (0 is the most active), or the heavy principal's index. */
  member: number;
  replica: number;
  kind: SampleKind;
  /** Wall-clock milliseconds in the driver, for phase and fence classification. */
  issuedAt: number;
  endedAt: number;
  /** Monotonic elapsed time from the replica accepting the call to its handler reply. */
  latencyMs: number;
  replicaAcceptedAt?: number;
  replicaCompletedAt?: number;
  /** Driver round trip, including IPC and both event loops. Diagnostic only. */
  driverRoundTripMs?: number;
  diagnosticId?: string;
  /**
   * Issued in the step's traced sub-window (#1519, coordinator ruling on #2287): traced in full,
   * for `T_c` and the tail attribution only, never for a latency verdict. Its phase is `warmup`.
   */
  traced?: true;
  residuals?: CallResiduals;
  handlerMs?: number;
  channelDueAt?: number;
  channelUpdates?: number;
  mcp?: { requests: number; completed: number; serverMs?: number; roles: string[] };
  connectorTiming?: FixtureObservation["connectorTiming"];
  ok: boolean;
  /** Why the call failed: the isolated RPC error code when there is one. */
  reason?: string;
  /** Replica acceptance to tool or model handler entry, including lane admission and transport. */
  dispatchMs?: number;
  timing?: InvocationTiming;
  /** Replica acceptance to the first streamed delta (model workload). */
  firstDeltaMs?: number;
  deltas?: number;
  /** The kernel's view of the call's callbacks and preflight (diagnostics, isolated arm). */
  kernel?: KernelTiming;
}

export interface KernelTiming {
  /** The child's longest event-loop stall and GC pause while the call ran (#1519). */
  childPause?: KernelTrace["childPause"];
  /** The child's own encodes and decodes of the call's frames (#1519), when traced. */
  childFrameCoding?: KernelTrace["childFrameCoding"];
  policyMs?: number;
  methods?: KernelTrace["callbacks"];
  callbacks: number;
  /** Frame arrival in the kernel to callback admission, summed over the call's callbacks. */
  callbackAdmissionMs: number;
  /** Callback admission to broker settlement, summed: the kernel's own handling. */
  callbackHandlingMs: number;
  preflightMs?: number;
  /** Of `preflightMs`, the time spent in the grant check (shared or the call's own). */
  preflightGrantMs?: number;
  preflight?: "admitted" | "preflight_limit";
  /** PostgreSQL borrow and Redis stages (#1519 instrumentation), when traced. */
  io?: KernelIoTiming;
  /** The `ctx.net.fetch` path's stages and body delivery (#1519), when traced. */
  net?: KernelNetTiming;
  /** The call's path stages with their schedstat wait (#1519 hardware-derived expectations). */
  stages?: KernelTrace["stages"];
  /** The kernel's own PostgreSQL round trips in the call's preflight (#1519). */
  kernelQueries?: KernelTrace["kernelQueries"];
  /** The replica's GC pauses and event-loop stalls that overlapped the call (#1519). */
  pauses?: KernelTrace["kernelPauses"];
  /** The call's lane's throttled time over the call, ms; null: not measured (#1519). */
  laneThrottledMs?: number | null;
}

export function kernelTiming(trace: KernelTrace): KernelTiming {
  let callbackAdmissionMs = 0;
  let callbackHandlingMs = 0;
  for (const { arrivedAt, dispatchedAt, settledAt } of trace.callbacks) {
    const dispatched = dispatchedAt ?? settledAt;
    callbackAdmissionMs += Math.max(0, dispatched - arrivedAt);
    callbackHandlingMs += Math.max(0, settledAt - dispatched);
  }
  const io = kernelIoTiming(trace.pgBorrows, trace.redis, trace.pgConnects);
  const net = kernelNetTiming(trace.netFetches, trace.callbacks);
  return {
    ...(io && { io }),
    ...(net && { net }),
    ...(trace.childPause && { childPause: trace.childPause }),
    ...(trace.childFrameCoding && { childFrameCoding: trace.childFrameCoding }),
    ...(trace.stages && { stages: trace.stages }),
    ...(trace.kernelQueries && { kernelQueries: trace.kernelQueries }),
    ...(trace.kernelPauses && { pauses: trace.kernelPauses }),
    ...(trace.laneThrottledMs !== undefined && { laneThrottledMs: trace.laneThrottledMs }),
    ...(trace.policyMs !== undefined && {
      methods: trace.callbacks,
      policyMs: trace.policyMs,
    }),
    callbacks: trace.callbacks.length,
    callbackAdmissionMs,
    callbackHandlingMs,
    ...(trace.preflight && {
      preflightMs: Math.max(0, trace.preflight.endedAt - trace.preflight.startedAt),
      ...(trace.preflight.grantMs !== undefined && { preflightGrantMs: trace.preflight.grantMs }),
      preflight: trace.preflight.outcome,
    }),
  };
}

export interface FenceWindow {
  replica: number;
  start: number;
  end: number;
}

export interface DriverResult {
  samples: Sample[];
  fences: FenceWindow[];
  channelPlans?: ChannelPlan[];
  channelProbes?: ChannelProbe[];
  /** Wall-clock bounds of the measured (steady) window. */
  window: { start: number; end: number };
  offered: OfferedLoad & { heavyConcurrency: number; heavyRate?: HeavyRateStats };
  heavyStartedAt?: number;
  runnerCpu?: RunnerCpu;
  pgAcquires?: IsolatedPgAcquireDiagnostic[];
  /** The traced sub-window, when the step ran one. */
  tracedWindow?: TracedWindowResult;
}

/**
 * The step's traced sub-window (#1519, coordinator ruling on #2287): after the warm-up and before
 * the untraced verdict windows, at the same steady load, with every call of the arm traced.
 */
export interface TracedWindowOptions {
  /** The longest the sub-window runs (`RULES.tracedWindowMaxMs`, a self-test's share). */
  maxMs: number;
  /** Whether the sub-window's samples have enough tails (`RULES.tracedTails` per tail row). */
  enough(samples: readonly Sample[]): boolean;
}

export interface TracedWindowResult {
  start: number;
  end: number;
  /** False: the sub-window stopped at its maximum duration, so the attribution is partial. */
  complete: boolean;
}

/** A capacity ramp step's phases (plan 2.7a). */
export interface StepSchedule {
  offered: OfferedLoad;
  steadyMs: number;
  burst?: { offered: OfferedLoad; durationMs: number };
}

/** What a fixed-rate heavy principal offered and what the in-flight cap let through. */
export interface HeavyRateStats {
  perSecond: number;
  offered: number;
  sent: number;
  /** Offers dropped at the driver because the in-flight cap was full. */
  capDrops: number;
  failed: number;
}

/**
 * Offer times (ms after the heavy phase starts) of a fixed-rate heavy principal: evenly spaced,
 * so two runs with the same rate and duration offer the identical stream.
 */
/**
 * Poisson arrivals at `perSecond` until `active()` turns false or the returned stop is called.
 * A rate of zero schedules nothing: a burst adds no inbound events (they scale with members, not
 * runs), and an infinite gap handed to a timer would fire every millisecond instead.
 */
export function scheduleArrivals(
  perSecond: number,
  random: () => number,
  onArrival: () => void,
  active: () => boolean,
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const next = () => {
    if (!active()) return;
    const gap = poissonGapMs(perSecond, random);
    if (!Number.isFinite(gap)) return;
    timer = setTimeout(() => {
      onArrival();
      next();
    }, gap);
  };
  next();
  return () => clearTimeout(timer);
}

export function heavyOfferTimes(perSecond: number, durationMs: number): number[] {
  if (!(perSecond > 0)) throw new Error("The heavy rate must be positive");
  const gap = 1000 / perSecond;
  const count = Math.floor(durationMs / gap);
  return Array.from({ length: count }, (_, i) => i * gap);
}

/**
 * Admits offers against an in-flight cap: `offer()` returns false (a cap drop) when `cap` calls
 * are already outstanding, otherwise it counts the call until `settle()`.
 */
export function inflightCap(cap: number) {
  let inflight = 0;
  return {
    offer(): boolean {
      if (inflight >= cap) return false;
      inflight++;
      return true;
    },
    settle() {
      inflight--;
    },
    get inflight() {
      return inflight;
    },
  };
}

function reasonOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && code !== "") return code;
  const value = (error as { name?: unknown } | null)?.name;
  const name = typeof value === "string" ? value : "error";
  if (name === "TimeoutError" || name === "AbortError") return "deadline";
  return name === "Error" ? "error" : name;
}

/**
 * Drives one arm through warm-up and the steady window (first half without, second half with the
 * heavy principals), with cold-grant probes spread over the steady window. Model streams are a
 * closed loop of one stream per run; connector calls and inbound channel events are open-loop
 * Poisson arrivals. Members are drawn from a Zipf distribution.
 */
export async function drive(opts: {
  arm: Arm;
  infra: Infra;
  profile: IsolationLoadProfile;
  members: number;
  heavyPrincipals: number;
  seed: number;
  /**
   * Heavy connector calls offered per second (open loop, evenly spaced, split across the heavy
   * principals) instead of the closed loop; the profile's concurrency becomes the in-flight cap.
   */
  heavyRate?: number;
  /**
   * A capacity ramp step (plan 2.7a): `steady-a` offers `offered` for `steadyMs`, then `steady-b`
   * is the burst, offering `burst.offered` for `burst.durationMs`. Without it, the load is the §1
   * steady load for `members` and `steady-b` turns the heavy principals on.
   */
  schedule?: StepSchedule;
  /** Keep member demand at the ramp's steady offer while adding the heavy principal. */
  fairnessMix?: Mix;
  /** Run the traced sub-window between the warm-up and `steady-a`. */
  tracedWindow?: TracedWindowOptions;
  onPhase(phase: Phase | null): Promise<void>;
}): Promise<DriverResult> {
  const { arm, infra, profile } = opts;
  const urls = upstreamUrls(infra, arm.kind);
  const failure = new AbortController();
  const signal = AbortSignal.any([infra.processes.signal, failure.signal]);
  const pause = (ms: number) => delay(ms, undefined, { signal });
  const random = seededRandom(opts.seed);
  // A fixed-rate heavy stream draws its keys from its own source, so the member schedule does
  // not depend on how many heavy calls the replica completed.
  const heavyRandom = opts.heavyRate === undefined ? random : seededRandom(opts.seed + 7_919);
  const zipf = zipfSampler(opts.members, profile.load.zipfExponent, random);
  const replicas = arm.replicas.length;
  const offered =
    opts.schedule?.offered ??
    (opts.fairnessMix ? mixLoad(opts.members, opts.fairnessMix).steady : steadyLoad(opts.members));
  // Pin closed loops so different completion rates cannot concentrate streams on one replica.
  const targets =
    opts.schedule || opts.fairnessMix
      ? undefined
      : comparisonReplicas(offered.modelStreams, replicas);
  if (targets) offered.modelStreams = targets.length;
  const accounts = Array.from({ length: opts.members }, () => randomUUID());
  const heavyAccounts = Array.from({ length: opts.heavyPrincipals }, () => randomUUID());
  const samples: Sample[] = [];
  const fences: FenceWindow[] = [];
  const intervalMs = Math.round(1000 / profile.load.model.tokensPerSecond);
  const streamMs = profile.load.model.streamLength * intervalMs;
  let phase: Phase = "warmup";
  let running = true;
  let heavyOn = false;
  let rotation = 0;
  const prepareChannel = channelSchedule(
    opts.seed,
    opts.members,
    profile.load.zipfExponent,
    replicas,
  );
  const schedule = opts.schedule;
  const half = schedule ? schedule.steadyMs : profile.durationMs / 2;
  const second = schedule ? (schedule.burst?.durationMs ?? 0) : profile.durationMs - half;
  const channelPlans: ChannelPlan[] = [];
  const warmup = prepareChannel(offered.inboundEventsPerSecond, profile.warmupMs);
  const first = prepareChannel(offered.inboundEventsPerSecond, half);
  const last = prepareChannel(
    schedule?.burst?.offered.inboundEventsPerSecond ?? offered.inboundEventsPerSecond,
    second,
  );
  // The traced sub-window's inbound channel events at the steady rate, so it carries the same load
  // (and the channel's gateway stream never idles through it). Drawn after the verdict windows'
  // batches, so their schedules and digests do not depend on whether a sub-window runs.
  const tracedChannel =
    opts.tracedWindow && prepareChannel(offered.inboundEventsPerSecond, opts.tracedWindow.maxMs);
  let connectorSequence = 0;
  // the traced sub-window: every call issued while it is open is traced
  let tracing = false;
  const tracedOutstanding = new Set<Promise<unknown>>();
  const outstanding = new Set<Promise<unknown>>();
  const nextReplica = () => rotation++ % replicas;

  const inputs: Record<
    Exclude<Workload, "channel">,
    (heavy: boolean, diagnosticId?: string) => unknown
  > = {
    model: () => ({
      url: `${urls.model}/stream`,
      deltas: profile.load.model.streamLength,
      intervalMs,
    }),
    connector: (heavy, diagnosticId) => ({
      url: (heavy ? urls.heavyMcp : undefined) ?? urls.mcp,
      key: `${heavy ? "heavy" : "key"}-${Math.floor((heavy ? heavyRandom : random)() * 500)}`,
      ...(diagnosticId && { diagnosticId, ...(infra.spans && { spans: true }) }),
    }),
  };

  const issue = (
    workload: Workload,
    principal: Sample["principal"],
    member: number,
    replica: number,
    kind: SampleKind,
    channel?: { chatId: string; key: string; dueAt: number },
  ): Promise<Sample> => {
    const account =
      principal === "heavy" ? (heavyAccounts[member] as string) : (accounts[member] as string);
    const at = phase;
    const issuedAt = now();
    const started = performance.now();
    const traced = tracing;
    const diagnosticId =
      workload === "connector" && (infra.diagnostics || traced)
        ? `load-${arm.kind}-${++connectorSequence}`
        : undefined;
    const settle = (fields: Partial<Sample> & { ok: boolean }): Sample => {
      const sample: Sample = {
        arm: arm.kind,
        phase: at,
        workload,
        principal,
        member,
        replica,
        kind,
        issuedAt,
        ...(channel && { channelDueAt: channel.dueAt }),
        endedAt: now(),
        latencyMs: 0,
        driverRoundTripMs: performance.now() - started,
        ...(diagnosticId && { diagnosticId }),
        ...(traced && { traced: true as const }),
        ...fields,
      };
      if (sample.ok && workload === "connector") sample.residuals = callResiduals(sample);
      samples.push(sample);
      return sample;
    };
    if (workload === "channel" && !channel) throw new Error("Channel offer missing");
    const call = arm
      .call(
        replica,
        workload,
        workload === "channel"
          ? {
              url: urls.channel,
              appId: "isolation-load",
              chatId: channel?.chatId,
              key: channel?.key,
              text: "Inbound event",
              updates: profile.load.channel.updatesPerInbound,
            }
          : inputs[workload](principal === "heavy", diagnosticId),
        account,
        principal === "heavy" && member > 0,
      )
      .then(
        (result) => {
          const timing = {
            endedAt: now(),
            driverRoundTripMs: performance.now() - started,
            latencyMs: result.latencyMs,
            replicaAcceptedAt: result.acceptedAt,
            replicaCompletedAt: result.completedAt,
          };
          if (!result.ok)
            return settle({
              ...timing,
              ok: false,
              reason: reasonOf(result.error),
              ...(result.kernelTrace && { kernel: kernelTiming(result.kernelTrace) }),
            });
          const answer = result.answer;
          return settle({
            ...timing,
            ...(answer.serving && {
              timing: invocationTiming(
                answer.serving,
                result.acceptedAt,
                answer.startedAt,
                answer.finishedAt,
                result.completedAt,
              ),
            }),
            ok: true,
            ...(answer.channelUpdates !== undefined && { channelUpdates: answer.channelUpdates }),
            handlerMs: answer.finishedAt - answer.startedAt,
            ...(answer.connectorTiming && { connectorTiming: answer.connectorTiming }),
            dispatchMs: answer.startedAt - result.acceptedAt,
            ...(answer.firstDeltaAt !== undefined && {
              firstDeltaMs: answer.firstDeltaAt - result.acceptedAt,
            }),
            ...(answer.deltas !== undefined && { deltas: answer.deltas }),
            ...(answer.kernelTrace && { kernel: kernelTiming(answer.kernelTrace) }),
          });
        },
        (error: unknown) => {
          failure.abort(error);
          return settle({ ok: false, reason: reasonOf(error) });
        },
      );
    outstanding.add(call);
    void call.finally(() => outstanding.delete(call));
    if (traced) {
      tracedOutstanding.add(call);
      void call.finally(() => tracedOutstanding.delete(call));
    }
    return call;
  };

  // One stream per run, back to back. A failed stream waits out its nominal length so a refused
  // admission does not turn into a tight retry loop.
  // Streams at or above this index stop after their current stream: a burst below the steady
  // offer (the 4.3b recovery, back from 2N to N) lowers the closed loop instead of adding to it.
  let streamLimit = Number.POSITIVE_INFINITY;
  const streamer = async (target?: number, index = 0) => {
    while (running && !signal.aborted && index < streamLimit) {
      const begun = performance.now();
      const sample = await issue("model", "member", zipf(), target ?? nextReplica(), "warm");
      const rest = streamMs - (performance.now() - begun);
      if (!sample.ok && rest > 0 && running) await pause(rest).catch(() => {});
    }
  };

  const replay = (batch: ReturnType<typeof prepareChannel>, start: number, duration: number) => {
    const expected = phase;
    const end = start + duration;
    const plan: ChannelPlan = {
      phase,
      start,
      end,
      scheduled: batch.offers.length,
      digest: batch.digest,
      rate: batch.rate,
    };
    channelPlans.push(plan);
    return replayChannel(
      batch,
      plan,
      now,
      () => running && !signal.aborted && phase === expected,
      (offer, dueAt) => {
        void issue("channel", "member", offer.member, offer.replica, "warm", { ...offer, dueAt });
      },
    );
  };

  const arrivals = (perSecond: number) =>
    scheduleArrivals(
      perSecond,
      random,
      () => void issue("connector", "member", zipf(), nextReplica(), "warm"),
      () => running && !signal.aborted,
    );

  // An automation: back-to-back connector calls at a fixed concurrency.
  const heavyWorker = async (principal: number) => {
    while (running && heavyOn && !signal.aborted) {
      const sample = await issue("connector", "heavy", principal, principal % replicas, "warm");
      if (!sample.ok && running) await pause(50).catch(() => {});
    }
  };

  const heavyStats: HeavyRateStats | undefined =
    opts.heavyRate === undefined
      ? undefined
      : { perSecond: opts.heavyRate, offered: 0, sent: 0, capDrops: 0, failed: 0 };
  // The fixed-rate heavy stream: offers on a fixed schedule, dropped when the cap is full.
  const heavyStream = async (stats: HeavyRateStats, durationMs: number) => {
    const cap = inflightCap(opts.heavyPrincipals * profile.load.heavy.concurrency);
    const begun = performance.now();
    let index = 0;
    for (const at of heavyOfferTimes(stats.perSecond, durationMs)) {
      if (!running || !heavyOn || signal.aborted) return;
      const wait = at - (performance.now() - begun);
      if (wait > 0) await pause(wait).catch(() => {});
      if (!running || !heavyOn || signal.aborted) return;
      stats.offered++;
      if (!cap.offer()) {
        stats.capDrops++;
        continue;
      }
      stats.sent++;
      const principal = index++ % opts.heavyPrincipals;
      void issue("connector", "heavy", principal, principal % replicas, "warm").then((sample) => {
        cap.settle();
        if (!sample.ok) stats.failed++;
      });
    }
  };

  const coldProbe = async (replica: number) => {
    const start = now();
    await arm.fenceGrant(replica);
    if (!running || signal.aborted) return;
    const burst = Array.from({ length: profile.load.cold.burstSize }, (_, _i) =>
      issue("connector", "member", zipf(), replica, "cold"),
    );
    await Promise.all(burst);
    fences.push({ replica, start, end: now() });
  };

  const runTracedSubWindow = async (
    limit: TracedWindowOptions,
    probeEvery: number,
  ): Promise<TracedWindowResult> => {
    // The traced sub-window (coordinator ruling on #2287): the same steady load, every call of
    // the arm traced, cold bursts at the steady window's period, until every tail row has its
    // tails or the maximum passes. Then no new call is traced, the traced calls in flight
    // settle and only then tracing stops, so the verdict windows run untraced.
    await arm.trace(true);
    const traceStart = now();
    const begun = performance.now();
    tracing = true;
    // ends with the sub-window: the replay stops once the phase moves on to steady-a
    if (tracedChannel) stops.push(replay(tracedChannel, now(), limit.maxMs));
    let tracedProbes = 0;
    const tracedProbeTimer = setInterval(() => {
      if (!tracing) return;
      const probe = coldProbe(tracedProbes++ % replicas).catch((error: unknown) =>
        failure.abort(error),
      );
      outstanding.add(probe);
      tracedOutstanding.add(probe);
      void probe.then(() => {
        outstanding.delete(probe);
        tracedOutstanding.delete(probe);
      });
    }, probeEvery);
    const tracedSamples = () => samples.filter((s) => s.traced);
    let complete = limit.enough(tracedSamples());
    while (!complete && performance.now() - begun < limit.maxMs) {
      await pause(Math.min(1_000, Math.max(1, limit.maxMs - (performance.now() - begun))));
      complete = limit.enough(tracedSamples());
    }
    tracing = false;
    clearInterval(tracedProbeTimer);
    while (tracedOutstanding.size > 0) await Promise.allSettled([...tracedOutstanding]);
    signal.throwIfAborted();
    await arm.trace(false);
    return { start: traceStart, end: now(), complete: limit.enough(tracedSamples()) };
  };

  const applySecondPhaseLoad = (secondDuration: number) => {
    // The burst adds the difference to the steady load: more streams and faster arrivals. A
    // burst below the steady offer replaces it instead: the extra streams end after their current
    // stream and the arrivals restart at the burst rate.
    const burst = schedule?.burst?.offered;
    if (burst && burst.toolInvocationsPerSecond < offered.toolInvocationsPerSecond) {
      if (burst.modelStreams > offered.modelStreams)
        throw new Error("A lower burst cannot add model streams");
      streamLimit = burst.modelStreams;
      steadyArrivals();
      stops.push(arrivals(burst.toolInvocationsPerSecond));
    } else if (burst) {
      for (let index = offered.modelStreams; index < burst.modelStreams; index++) {
        streamers.push(streamer(undefined, index));
      }
      stops.push(arrivals(burst.toolInvocationsPerSecond - offered.toolInvocationsPerSecond));
    }
    if (heavyStats) {
      heavy.push(heavyStream(heavyStats, secondDuration));
      return;
    }
    for (let index = 0; index < opts.heavyPrincipals; index++) {
      for (let worker = 0; worker < profile.load.heavy.concurrency; worker++) {
        heavy.push(
          pause(worker * 2).then(
            () => heavyWorker(index),
            () => {},
          ),
        );
      }
    }
  };

  await opts.onPhase("warmup");
  const streamers = Array.from({ length: offered.modelStreams }, (_, i) =>
    streamer(targets?.[i], i),
  );
  const steadyArrivals = arrivals(offered.toolInvocationsPerSecond);
  const stops = [steadyArrivals, replay(warmup, now(), profile.warmupMs)];
  const heavy: Promise<void>[] = [];
  let probeTimer: NodeJS.Timeout | undefined;
  let stopRunnerCpu: (() => RunnerCpu) | undefined;
  let tracedWindow: TracedWindowResult | undefined;
  const probeEvery = (half + second) / (profile.load.cold.bursts + 1);
  try {
    // A timer clamps a non-finite or sub-millisecond period to 1 ms: never probe in a tight loop.
    if (!Number.isFinite(probeEvery) || probeEvery < 1) {
      throw new Error(
        `The cold probes need a period of at least 1 ms (${probeEvery} ms from ${profile.load.cold.bursts} bursts)`,
      );
    }
    await pause(profile.warmupMs);
    if (opts.tracedWindow) tracedWindow = await runTracedSubWindow(opts.tracedWindow, probeEvery);
    await opts.onPhase("steady-a");
    phase = "steady-a";
    const start = now();
    stops.push(replay(first, start, half));
    let probes = 0;
    probeTimer = setInterval(() => {
      if (!running || probes >= profile.load.cold.bursts) return;
      const probe = coldProbe(probes++ % replicas).catch((error: unknown) => failure.abort(error));
      outstanding.add(probe);
      void probe.then(() => outstanding.delete(probe));
    }, probeEvery);
    await pause(half);
    await opts.onPhase("steady-b");
    phase = "steady-b";
    const heavyStartedAt = now();
    if (second > 0) stops.push(replay(last, heavyStartedAt, second));
    stopRunnerCpu = monitorRunnerCpu();
    heavyOn = true;
    applySecondPhaseLoad(second);
    await pause(second);
    const end = now();
    running = false;
    const runnerCpu = stopRunnerCpu();
    await opts.onPhase(null);
    return {
      samples,
      channelPlans,
      fences,
      window: { start, end },
      heavyStartedAt,
      runnerCpu,
      ...(tracedWindow && { tracedWindow }),
      offered: {
        ...offered,
        heavyConcurrency: profile.load.heavy.concurrency,
        ...(heavyStats && { heavyRate: heavyStats }),
      },
    };
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    running = false;
    heavyOn = false;
    stopRunnerCpu?.();
    clearInterval(probeTimer);
    for (const stop of stops) stop();
    await Promise.allSettled([...streamers, ...heavy, ...outstanding]);
    signal.throwIfAborted();
  }
}

/** Background samples issued on a replica while its grants were fenced count as neither. */
export function classify(result: DriverResult): Sample[] {
  return result.samples.map((sample) =>
    sample.kind === "warm" &&
    result.fences.some(
      (fence) =>
        fence.replica === sample.replica &&
        sample.issuedAt >= fence.start &&
        sample.issuedAt <= fence.end,
    )
      ? { ...sample, kind: "fenced" }
      : sample,
  );
}
