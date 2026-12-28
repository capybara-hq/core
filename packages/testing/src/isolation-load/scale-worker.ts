import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCapacity } from "./capacity.js";
import type { Sample } from "./driver.js";
import { ISOLATION_ENV } from "./environment.js";
import { keepFailedStep } from "./failed-steps.js";
import { describeHost } from "./host.js";
import { mixLoad } from "./load-model.js";
import { capacityProfile, scaleProfile } from "./profiles/index.js";
import { type RunResult, runIsolationLoad, WARM_P99_MIN_SAMPLES } from "./run.js";
import { type Command, checkout, type Init, type Ready } from "./scale.js";
import type { Peer } from "./scale-agent.js";
import { SCALE_REFERENCE, summarizePhases } from "./scale-reference.js";
import { armUsage, sampleStep } from "./scale-resources.js";
import { ScaleRound } from "./scale-round.js";
import {
  attachServices,
  type Cleanup,
  cleanup,
  preflight,
  type ScaleServices,
  startServices,
} from "./scale-services.js";

// A successful call alone cannot prove continuity. Include all streams overlapping the
// transition, even those still in progress at publication, and compare with the control.
export function transitionEvidence(
  samples: Pick<Sample, "issuedAt" | "endedAt" | "workload" | "ok" | "deltas" | "latencyMs">[],
  event: { event: string; start: number; end: number },
  target: number,
  controlRate: number,
) {
  const offered = samples.filter((s) => s.issuedAt <= event.end && s.endedAt >= event.start);
  const completed = offered.filter((s) => s.ok && s.endedAt <= event.end).length;
  const failed = offered.filter((s) => !s.ok).length;
  const streams = offered.filter((s) => s.workload === "model");
  const rate =
    streams.reduce(
      (sum, s) => sum + (s.latencyMs > 0 ? ((s.deltas ?? 0) * 1000) / s.latencyMs : 0),
      0,
    ) / Math.max(1, streams.length);
  const loss = controlRate > 0 ? 1 - rate / controlRate : null;
  const pass =
    completed > 0 &&
    failed === 0 &&
    target > 0 &&
    streams.length >= target &&
    loss !== null &&
    loss <= scaleProfile.budgets.modelThroughputLoss;
  return {
    ...event,
    overlapping: offered.length,
    completed,
    failed,
    streams: streams.length,
    rate,
    loss,
    pass,
  };
}

/**
 * Isolated warm samples a window needs for its warm p99. Only the wiring smoke lowers it, so its
 * windows stay minutes long at small member counts; the floor is fixed here, never sent by the
 * controller, so a formal ramp, soak or fairness step always keeps the full floor.
 */
export const SCALE_SMOKE_WARM_SAMPLES = 100;
export function warmSampleFloor(task: Command["task"]) {
  return task === "smoke" ? SCALE_SMOKE_WARM_SAMPLES : WARM_P99_MIN_SAMPLES;
}

function steadyDurationMs(task: Command["task"], fallbackMs: number): number {
  if (task === "normal") return SCALE_REFERENCE.normalMs;
  if (task === "overload") return SCALE_REFERENCE.overloadMs;
  return fallbackMs;
}

async function collectSoakTransitions(
  round: ScaleRound,
  samplesPath: string,
  steadyStreams: number,
  controlDeltasPerSecond: number,
  misses: string[],
) {
  for (const key of ["outageMs", "fenceMs", "revocationMs"]) {
    const ms = round.results[key];
    if (ms === undefined || !(ms >= 0 && ms <= scaleProfile.budgets.revocationMs)) {
      misses.push(key);
    }
  }
  if (round.transitions.length !== round.count + 1) misses.push("missing transition");
  const samples = (await readFile(samplesPath, "utf8"))
    .trim()
    .split("\n")
    .map((row) => JSON.parse(row) as Sample);
  const transitions = [];
  for (const event of round.transitions) {
    const evidence = transitionEvidence(samples, event, steadyStreams, controlDeltasPerSecond);
    if (!evidence.pass) misses.push(event.event);
    transitions.push(evidence);
  }
  return transitions;
}

async function measure(round: ScaleRound, command: Command, index: number) {
  const { members, evidence } = command;
  const { heavy, soak, dir } = round;
  const reports: RunResult[] = [];
  const duration = soak ? scaleProfile.durationMs : (capacityProfile.ramp?.steadyMs ?? 300000);
  // The reference round (scale-reference.ts): `normal` holds N for its window, then the stock
  // one-minute burst; `overload` holds 2N, then falls back to N on the same stack.
  const reference = command.task === "normal" || command.task === "overload";
  const overload = command.task === "overload";
  const steadyMs = steadyDurationMs(command.task, duration);
  const measured = await runCapacity({
    profile: capacityProfile,
    outDir: dir,
    // a scale round judges revocation with its own authority check across hosts
    skipRevocation: true,
    mixes: ["reference"],
    referenceHost: true,
    skipFairness: true,
    minWarmSamples: warmSampleFloor(command.task),
    seed: round.index + 1,
    ramp: {
      startMembers: members,
      maxSteps: 1,
      steadyMs,
      ...(heavy && { burstMs: duration }),
      ...(overload && { burstMs: SCALE_REFERENCE.recoveryMs }),
    },
    runner: async (options) => {
      const step = options.step;
      if (!step?.schedule.burst) throw new Error("Missing step");
      if (heavy) {
        step.heavyPrincipals = 2;
        step.schedule.burst.offered = step.schedule.offered;
      }
      if (overload) step.schedule.burst.offered = mixLoad(members / 2, "reference").steady;
      const result = await runIsolationLoad({
        ...options,
        engineCheck: index === 0 ? "strict" : "running",
        scale: round,
        ...(evidence && { evidence }),
      });
      reports.push(result);
      return result;
    },
  });
  const mix = measured.mixes[0];
  const step = mix?.steps[0];
  const report = reports[0]?.report;
  const isolated = report?.arms.isolated;
  const control = report?.arms.control;
  if (
    !step ||
    !mix ||
    measured.status !== "completed" ||
    !isolated ||
    !control ||
    !report?.windows ||
    !report.services?.postgres ||
    !report.services.redis
  )
    throw new Error("Missing scale evidence");
  const projection = reports[0]?.evidence;
  if (evidence && projection?.version !== evidence) throw new Error("Missing scale400 evidence");
  const misses = [...step.misses];
  if (isolated.samples.failed || control.samples.failed) misses.push("failed calls");
  if (
    heavy &&
    (!isolated.heavy.calls ||
      !control.heavy.calls ||
      isolated.fairness.rise == null ||
      isolated.fairness.rise > scaleProfile.budgets.heavyPrincipalP95Rise ||
      control.fairness.rise == null ||
      control.fairness.rise > scaleProfile.budgets.heavyPrincipalP95Rise)
  )
    misses.push("fairness");
  const readSamples = async (arm: "control" | "isolated") =>
    (await readFile(join(dir, step.dir, `samples-${arm}.jsonl`), "utf8"))
      .trim()
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as Sample);
  const phases = reference
    ? {
        isolated: summarizePhases(await readSamples("isolated")),
        control: summarizePhases(await readSamples("control")),
      }
    : undefined;
  const transitions = soak
    ? await collectSoakTransitions(
        round,
        join(dir, step.dir, "samples-isolated.jsonl"),
        step.offered.steady.modelStreams,
        control.model.deltasPerSecond.mean ?? 0,
        misses,
      )
    : [];
  return {
    members,
    misses,
    windows: report.windows,
    services: report.services,
    image: report.isolation.image,
    sustainable: mix.sustainable,
    usage: { control: armUsage(control), isolated: armUsage(isolated) },
    control: control.samples,
    isolated: isolated.samples,
    // Failed calls by class, so a run's report says what failed, where and when.
    failures: { control: control.rejections.byClass, isolated: isolated.rejections.byClass },
    overhead: report.overhead,
    fairness: heavy
      ? {
          control: control.fairness.rise,
          isolated: isolated.fairness.rise,
          calls: isolated.heavy.calls,
        }
      : undefined,
    transitions,
    ...(phases && { phases }),
    authority: round.results,
    ...(evidence && projection && { evidence: projection }),
  };
}
async function measuredStep(
  round: ScaleRound,
  command: Command,
  index: number,
  containers: Parameters<typeof sampleStep>[0],
) {
  const { value, samples, unavailable } = await sampleStep(containers, () =>
    measure(round, command, index),
  );
  return { ...value, hostResources: { samples, unavailable } };
}
export type Measurement = Awaited<ReturnType<typeof measuredStep>>;

const VALID_TASKS = new Set(["ramp", "soak", "fairness", "smoke", "normal", "overload"]);
const VALID_COMMAND_KEYS = new Set(["task", "members", "evidence"]);

function validateScaleCommand(
  command: Command | { task: "stop" },
  stepIndex: number,
  state: { diagnostic: boolean; smoke: boolean },
): boolean {
  if (!command || typeof command !== "object") throw new Error("Invalid scale command");
  if (
    (state.diagnostic || state.smoke) &&
    (command.task !== "stop" || Object.keys(command).length !== 1)
  ) {
    throw new Error("Invalid scale command after a diagnostic or smoke");
  }
  if ("evidence" in command) {
    if (
      stepIndex !== 0 ||
      command.task !== "ramp" ||
      command.members !== 400 ||
      command.evidence !== "scale400-v1" ||
      Object.keys(command).length !== 3
    ) {
      throw new Error("Invalid scale diagnostic");
    }
    state.diagnostic = true;
  }
  if (command.task === "stop") return false;
  if (
    stepIndex >= 14 ||
    !VALID_TASKS.has(command.task) ||
    (command.task === "overload" && command.members % 2 !== 0) ||
    !Number.isSafeInteger(command.members) ||
    command.members < 1 ||
    // A step carries only its task and members (and a first diagnostic its marker): no
    // field can change how it is measured. A smoke is a session's only step.
    Object.keys(command).some((key) => !VALID_COMMAND_KEYS.has(key)) ||
    (command.task === "smoke" && (stepIndex !== 0 || command.members > 500))
  ) {
    throw new Error("Invalid scale step");
  }
  state.smoke ||= command.task === "smoke";
  return true;
}

async function run(peer: Peer, stack: Cleanup, serviceHost: boolean) {
  const init = await peer.read<Init>();
  if (
    (init.index === 0) !== serviceHost ||
    init.revision !== checkout() ||
    ![2, 3].includes(init.count) ||
    !Number.isInteger(init.index) ||
    init.index < 0 ||
    init.index >= init.count
  )
    throw new Error("Scale agent mismatch");
  await preflight();
  const identity = createHash("sha256")
    .update(await readFile("/etc/machine-id"))
    .digest("hex");
  const host = describeHost();
  if (!host.referenceClass) throw new Error("Outside reference class");
  const owned = init.index === 0 ? await startServices(stack) : undefined;
  const ticket = init.index === 0 ? owned?.ticket : init.ticket;
  if (!ticket) throw new Error("Missing service setup");
  const services = await attachServices(stack, ticket, init.index !== 0);
  await peer.write({
    identity,
    host,
    pgRttMs: services.pgRttMs,
    ...(init.index === 0 && { ticket }),
  } satisfies Ready);
  const state = { diagnostic: false, smoke: false };
  for (let i = 0; ; i++) {
    const command = await peer.read<Command | { task: "stop" }>();
    if (!validateScaleCommand(command, i, state)) return;
    const stepCommand = command as Command;
    const dir = await mkdtemp(join(tmpdir(), "isolation-scale-"));
    const local: ScaleServices = { ...services, redisUrl: `${services.redisUrl}/${2 * i}` };
    const round = new ScaleRound(
      peer,
      init.index,
      init.count,
      local,
      dir,
      stepCommand.task === "soak",
      stepCommand.task === "fairness",
    );
    let keep = false;
    try {
      const value = await measuredStep(round, stepCommand, i, owned?.containers);
      keep = value.misses.includes("failed calls");
      await peer.write({ stage: "measured", value });
    } catch (error) {
      keep = true;
      throw error;
    } finally {
      // The step directory is under the unit's TMPDIR, which systemd removes with the instance:
      // keep a failed step's logs and samples, bounded, in the guard state directory.
      if (keep) await keepStep(dir, `host-${init.index + 1}-step-${i + 1}`);
      await rm(dir, { recursive: true, force: true });
    }
  }
}
async function keepStep(dir: string, label: string) {
  const root = process.env[ISOLATION_ENV.stateDirectory];
  if (!root) return;
  try {
    const kept = await keepFailedStep(dir, root, label);
    console.error(
      `Scale step kept in ${kept.path}: ${kept.files.length} files, ${kept.skipped} skipped`,
    );
  } catch (error) {
    console.error("Scale step could not be kept:", error);
  }
}
export async function scaleWorker(peer: Peer, serviceHost: boolean) {
  const stack: Cleanup = [];
  try {
    await run(peer, stack, serviceHost);
  } finally {
    await cleanup(stack);
  }
  await peer.write("closed");
}
