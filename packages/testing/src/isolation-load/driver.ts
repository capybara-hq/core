import { randomUUID } from "node:crypto";
import type { IsolatedPgAcquireDiagnostic } from "@capybara-hq/kernel";
import { type InvocationTiming, invocationTiming } from "./admission-diagnostics.js";
import type { Arm, ArmKind } from "./arm.js";
import { now } from "./clock.js";
import type { HeavyPhaseCpu } from "./cpu-diagnostics.js";
import type { Infra, Workload } from "./infra.js";
import {
  type OfferedLoad,
  poissonGapMs,
  seededRandom,
  steadyLoad,
  zipfSampler,
} from "./load-model.js";
import type { IsolationLoadProfile } from "./profile.js";

export type Phase = "warmup" | "steady-a" | "steady-b";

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
  /** Wall-clock milliseconds at issue and at settle. */
  issuedAt: number;
  endedAt: number;
  latencyMs: number;
  ok: boolean;
  /** Why the call failed: the isolated RPC error code when there is one. */
  reason?: string;
  /** Issue to the fixture handler's first line: grant check, admission wait, lane start, transport. */
  diagnosticCallId?: string;
  dispatchMs?: number;
  timing?: InvocationTiming;
  /** Issue to the first streamed delta (model workload). */
  firstDeltaMs?: number;
  deltas?: number;
}

export interface FenceWindow {
  replica: number;
  start: number;
  end: number;
}

export interface DriverResult {
  samples: Sample[];
  fences: FenceWindow[];
  /** Wall-clock bounds of the measured (steady) window. */
  window: { start: number; end: number };
  heavyStartedAt?: number;
  heavyCpu?: HeavyPhaseCpu;
  pgAcquires?: readonly IsolatedPgAcquireDiagnostic[];
  offered: OfferedLoad & { heavyConcurrency: number };
}

function reasonOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && code !== "") return code;
  const name = error instanceof Error ? error.name : "error";
  if (name === "TimeoutError" || name === "AbortError") return "deadline";
  return name === "Error" ? "error" : name;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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
}): Promise<DriverResult> {
  const { arm, infra, profile } = opts;
  const random = seededRandom(opts.seed);
  const zipf = zipfSampler(opts.members, profile.load.zipfExponent, random);
  const offered = steadyLoad(opts.members);
  const accounts = Array.from({ length: opts.members }, () => randomUUID());
  const heavyAccounts = Array.from({ length: opts.heavyPrincipals }, () => randomUUID());
  const samples: Sample[] = [];
  const fences: FenceWindow[] = [];
  const replicas = arm.replicas.length;
  const intervalMs = Math.round(1000 / profile.load.model.tokensPerSecond);
  const streamMs = profile.load.model.streamLength * intervalMs;
  let phase: Phase = "warmup";
  let running = true;
  let heavyOn = false;
  let rotation = 0;
  let sequence = 0;
  const outstanding = new Set<Promise<unknown>>();
  const nextReplica = () => rotation++ % replicas;

  const inputs: Record<Workload, (heavy: boolean) => unknown> = {
    model: () => ({
      url: `${infra.model.url}/stream`,
      deltas: profile.load.model.streamLength,
      intervalMs,
    }),
    channel: () => ({
      url: infra.channel.url,
      appId: "isolation-load",
      chatId: `chat-${zipf()}`,
      text: "Inbound event",
      updates: profile.load.channel.updatesPerInbound,
      key: `inbound-${++sequence}`,
    }),
    connector: (heavy: boolean) => ({
      url: heavy ? infra.heavyMcpUrl : infra.mcp.url,
      key: `${heavy ? "heavy" : "key"}-${Math.floor(random() * 500)}`,
    }),
  };

  const issue = (
    workload: Workload,
    principal: Sample["principal"],
    member: number,
    replica: number,
    kind: SampleKind,
  ): Promise<Sample> => {
    const account =
      principal === "heavy" ? (heavyAccounts[member] as string) : (accounts[member] as string);
    const at = phase;
    const issuedAt = now();
    const started = performance.now();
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
        endedAt: now(),
        latencyMs: performance.now() - started,
        ...fields,
      };
      samples.push(sample);
      return sample;
    };
    const call = arm.call(replica, workload, inputs[workload](principal === "heavy"), account).then(
      (answer) =>
        settle({
          ok: true,
          ...(answer.diagnosticCallId && { diagnosticCallId: answer.diagnosticCallId }),
          dispatchMs: answer.startedAt - issuedAt,
          ...(answer.serving && {
            timing: invocationTiming(
              answer.serving,
              issuedAt,
              answer.startedAt,
              answer.finishedAt,
              now(),
            ),
          }),
          ...(answer.firstDeltaAt !== undefined && {
            firstDeltaMs: answer.firstDeltaAt - issuedAt,
          }),
          ...(answer.deltas !== undefined && { deltas: answer.deltas }),
        }),
      (error: unknown) => {
        const failure = (error as { fixtureFailure?: unknown } | null)?.fixtureFailure;
        const sample = settle({ ok: false, reason: reasonOf(error) });
        if (failure) Object.assign(sample, { fixtureFailure: failure });
        return sample;
      },
    );
    outstanding.add(call);
    void call.finally(() => outstanding.delete(call));
    return call;
  };

  // One stream per run, back to back. A failed stream waits out its nominal length so a refused
  // admission does not turn into a tight retry loop.
  const streamer = async () => {
    while (running) {
      const begun = performance.now();
      const sample = await issue("model", "member", zipf(), nextReplica(), "warm");
      const rest = streamMs - (performance.now() - begun);
      if (!sample.ok && rest > 0 && running) await pause(rest);
    }
  };

  const arrivals = (perSecond: number, workload: Workload) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const next = () => {
      if (!running) return;
      timer = setTimeout(
        () => {
          void issue(workload, "member", zipf(), nextReplica(), "warm");
          next();
        },
        poissonGapMs(perSecond, random),
      );
    };
    next();
    return () => clearTimeout(timer);
  };

  // Keep each heavy principal on one replica to exercise its local reservation cap.
  // Member traffic still goes to replicas in round robin.
  const heavyWorker = async (principal: number) => {
    while (running && heavyOn) {
      const sample = await issue("connector", "heavy", principal, principal % replicas, "warm");
      if (!sample.ok && running) await pause(50);
    }
  };

  const coldProbe = async (replica: number) => {
    const start = now();
    arm.fenceGrant(replica);
    const burst = Array.from({ length: profile.load.cold.burstSize }, () =>
      issue("connector", "member", zipf(), replica, "cold"),
    );
    await Promise.all(burst);
    fences.push({ replica, start, end: now() });
  };

  const streamers = Array.from({ length: offered.modelStreams }, () => streamer());
  const stops = [
    arrivals(offered.toolInvocationsPerSecond, "connector"),
    arrivals(offered.inboundEventsPerSecond, "channel"),
  ];
  const heavy: Promise<void>[] = [];

  await pause(profile.warmupMs);
  phase = "steady-a";
  const start = now();
  const half = profile.durationMs / 2;
  const probeEvery = profile.durationMs / (profile.load.cold.bursts + 1);
  let probes = 0;
  const probeTimer = setInterval(() => {
    if (!running || probes >= profile.load.cold.bursts) return;
    const replica = probes++ % replicas;
    void coldProbe(replica);
  }, probeEvery);
  await pause(half);
  phase = "steady-b";
  const heavyStartedAt = now();
  const finishHeavyCpu = arm.startHeavyCpu?.();
  heavyOn = true;
  for (let index = 0; index < opts.heavyPrincipals; index++) {
    for (let worker = 0; worker < profile.load.heavy.concurrency; worker++) {
      // Spread the first preflights so the workers reach serving admission.
      heavy.push(pause(worker * 2).then(() => heavyWorker(index)));
    }
  }
  await pause(profile.durationMs - half);
  const end = now();
  const heavyCpu = finishHeavyCpu?.();
  running = false;
  heavyOn = false;
  clearInterval(probeTimer);
  for (const stop of stops) stop();
  await Promise.all([...streamers, ...heavy]);
  await Promise.allSettled([...outstanding]);
  return {
    samples,
    fences,
    window: { start, end },
    heavyStartedAt,
    ...(heavyCpu && { heavyCpu }),
    ...(arm.pgAcquires && { pgAcquires: arm.pgAcquires }),
    offered: { ...offered, heavyConcurrency: profile.load.heavy.concurrency },
  };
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
