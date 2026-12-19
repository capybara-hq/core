import { execFileSync } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import fs from "node:fs";
import { mkdir, readFile, realpath } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { resolveCapacity } from "@capybara-hq/kernel";
import type { LoadedSample } from "./calibration-entry.js";
import type { CapacityReport } from "./capacity.js";
import { stepPlan } from "./capacity.js";
import type { HeavyRateStats } from "./driver.js";
import {
  type Calibration,
  canonicalJson,
  checkCalibration,
  expectationRulesHash,
  type PathVariant,
  pathStats,
  pinnedVariant,
  postRunVariant,
  ratioAbovePin,
  recalibrationDrift,
  sha256,
  verifySeal,
  windowExpectations,
} from "./expectation.js";
import {
  isExpectationTarget,
  judgedByExpectation,
  replayExpectationWindow,
} from "./expectation-run.js";
import { referenceClass } from "./host.js";
import { mixLoad } from "./load-model.js";
import { D3_BUDGETS as limits } from "./profile.js";
import { capacityProfile as profile } from "./profiles/capacity.js";
import { runRamp } from "./ramp.js";
import {
  type ArmReport,
  type BudgetResult,
  brokenReason,
  evaluateBudgets,
  ISOLATED_CHANNEL_BACKLOG,
  ISOLATED_MODEL_FAILURE,
  type IsolationLoadReport,
  overheadOf,
  stepMisses,
} from "./report.js";
import { COLD_P99_MIN_SAMPLES } from "./run.js";
import { checkout, type Init, measureTogether, type Ready } from "./scale.js";
import {
  aliases,
  type Peer,
  privateServiceAddress,
  remoteAgent,
  scalePorts,
} from "./scale-agent.js";
import { rejectExternalServices, type ServiceTicket } from "./scale-services.js";
import type { Measurement } from "./scale-worker.js";

// Supplied by the independent reservation, never derived from the evidence files.
export interface Scale400Reservation {
  manifestSha256: string;
  revision: string;
  clean: boolean;
}
interface Binding {
  sha256: string;
  reports: Record<string, string>;
}
interface Approval {
  revision: string;
  clean: boolean;
  image: string;
  a: string;
  hosts: { alias: string; identity: string }[];
  baseline: Binding;
  control: Binding;
}
type Read = (path: string) => Promise<Buffer>;
function requireEvidence(ok: unknown, field: string): asserts ok {
  if (!ok) throw new Error(`Invalid scale400 evidence (${field})`);
}
function same(actual: unknown, expected: unknown, field: string) {
  requireEvidence(isDeepStrictEqual(actual, expected), field);
}
const digest = (s: string) => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);
async function verified<T>(read: Read, path: string, sha256: string): Promise<T> {
  requireEvidence(digest(sha256), "missing digest");
  const bytes = await read(path);
  same(createHash("sha256").update(bytes).digest("hex"), sha256, "digest");
  return JSON.parse(bytes.toString("utf8"));
}

const standard = { laneClass: "standard" } as const;
const stock = profile.ramp;
if (!stock) throw new Error("Missing capacity ramp");
const { steadyMs, burstMs, startMembers, growth, bisect, maxSteps } = stock;
const formal = { steadyMs, burstMs, startMembers, growth, bisect, maxSteps };
const controlRamp = { ...formal, startMembers: 400, maxSteps: 1 };
/** Setup, drain, export and cleanup around the two measured arms. */
export const SCALE400_MARGIN_MS = 15 * 60_000;
/**
 * The diagnostic's deadline: control then isolated at the 400 step's planned windows, which the
 * capacity plan lengthens to the warm-sample floor (#2217), plus the margin. Derived from the same
 * plan the worker runs, so a change to the windows moves the deadline with it.
 */
export function scale400DeadlineMs() {
  const plan = stepPlan(profile, controlRamp, mixLoad(400, "reference"));
  return 2 * (profile.warmupMs + plan.steadyMs + plan.burstMs) + SCALE400_MARGIN_MS;
}
const thresholds: Record<string, [number, BudgetResult["unit"]]> = {
  "warm-p95": [limits.warmP95Ms, "ms"],
  "warm-p99": [limits.warmP99Ms, "ms"],
  "cold-p95": [limits.coldP95Ms, "ms"],
  "cold-p99": [limits.coldP99Ms, "ms"],
  rejections: [limits.rejections, "count"],
  "cold-wait": [limits.coldWaitRatio, "ratio"],
  "lane-start-p95": [limits.laneStartP95Ms, "ms"],
  "lane-start-p99": [limits.laneStartP99Ms, "ms"],
  "model-first-delta": [limits.modelFirstDeltaP95Ms, "ms"],
  "model-throughput": [limits.modelThroughputLoss, "ratio"],
};

// brokenReason checks coverage, status and the two allowed null policies first. A row the
// hardware-derived expectation judged (#2287) is replayed by checkExpectations instead: the fixed
// D3 limits stay only in its target text, never in the comparison.
function compareWindow(rows: BudgetResult[]) {
  for (const row of rows) {
    const stockLimit = thresholds[row.id]?.[0];
    const quantile = row.id.endsWith("p99") ? "p99" : "p95";
    if (
      judgedByExpectation(row) &&
      stockLimit !== undefined &&
      isExpectationTarget(row.target, quantile, stockLimit)
    ) {
      // its verdict and target are the expectation's (replayed by checkExpectations in
      // admission); the D3 limit is only in the target text
      same(row.unit, "ms", "unit");
      requireEvidence(
        row.value === null
          ? row.nullPolicy === "expectation-no-data"
          : row.nullPolicy === undefined && Number.isFinite(row.value),
        "value",
      );
      continue;
    }
    const threshold = thresholds[row.id];
    if (!threshold || !Object.hasOwn(thresholds, row.id)) continue;
    const [limit, unit] = threshold;
    const target =
      unit === "ratio" ? `<= ${limit * 100}%` : `<= ${limit}${unit === "ms" ? " ms" : ""}`;
    same(row.unit, unit, "unit");
    same(row.target, target, "target");
    if (row.value === null) continue;
    requireEvidence(row.nullPolicy === undefined && Number.isFinite(row.value), "value");
    if (row.id === "cold-wait")
      requireEvidence(row.value >= 0 && row.value <= 1, "cold wait fraction");
    if (row.id.startsWith("lane-start-")) requireEvidence(row.value >= 0, "lane latency");
    if (unit === "count")
      requireEvidence(Number.isSafeInteger(row.value) && row.value >= 0, "count");
    same(row.status, row.value <= limit ? "PASS" : "MISS", "comparison");
  }
  same(
    rows.find((r) => r.id === "lane-start-p95")?.value === null,
    rows.find((r) => r.id === "lane-start-p99")?.value === null,
    "lane starts",
  );
}

const json = (value: unknown) =>
  value === undefined ? undefined : (JSON.parse(JSON.stringify(value)) as unknown);
/** Equal as the JSON a report records (absent and undefined fields are the same). */
function sameJson(actual: unknown, expected: unknown, field: string) {
  same(json(actual), json(expected), field);
}

/**
 * A step's hardware-derived expectations (#2287), never trusted from the report: E is recomputed
 * from the step's recorded raw inputs (the calibrations and the control arm's loaded chain
 * samples) with the run's own functions, every seal is checked, and every latency row is replayed
 * with the recomputed E through the run's row builder. The side files are not in the manifest: the
 * bound report's seal pins the calibration before by SHA-256, and the chain samples and the
 * calibration after must reproduce the sealed E, checks and drift, so a substitute changes nothing.
 */
async function checkExpectations(read: Read, dir: string, report: IsolationLoadReport) {
  const e = report.expectations;
  requireEvidence(e && e.mode === "formal", "expectations");
  const rules = expectationRulesHash();
  same(e.rulesSha256, rules, "expectation rules");
  const input = async <T>(name: string) =>
    JSON.parse((await read(join(dir, name))).toString("utf8")) as T;
  const before = await input<Calibration>("calibration-before.json");
  const after = await input<Calibration>("calibration-after.json");
  const chain =
    await input<Record<"control" | "isolated", Record<string, LoadedSample[]>>>(
      "chain-samples.json",
    );
  const beforeCheck = checkCalibration(before, "formal");
  sameJson(e.before, beforeCheck, "calibration before");
  sameJson(e.after, checkCalibration(after, "formal", { laneStart: false }), "calibration after");
  const drift = recalibrationDrift(before, after);
  sameJson(e.drift, drift, "drift");
  const path = pathStats(before.path);
  const variants = [
    pinnedVariant(beforeCheck, path),
    drift.ok ? undefined : postRunVariant(drift, path, after),
  ].filter((v): v is PathVariant => v !== undefined);
  sameJson(
    e.variants,
    variants.length > 0
      ? variants.map(({ name, components }) => ({ name, components }))
      : undefined,
    "variants",
  );
  // the calibration's own voiding reasons cannot be dropped from the record
  for (const reason of beforeCheck.reasons.filter((r) => !ratioAbovePin(r)))
    requireEvidence(e.reasons.includes(reason), "calibration reasons");
  requireEvidence(e.usable === (e.reasons.length === 0), "usable");
  const calibration = { usable: e.usable, reasons: e.reasons };
  const calibrationSha256 = sha256(canonicalJson(before));
  const windows = report.windows;
  requireEvidence(windows, "windows");
  same(
    e.windows.map((w) => w.window),
    ["steady", "burst"],
    "expectation windows",
  );
  const flips: string[] = [];
  for (const window of e.windows) {
    const phase = window.window as "steady" | "burst";
    const sealed = window.sealed;
    requireEvidence(
      verifySeal(sealed) &&
        sealed.window === phase &&
        sealed.rulesSha256 === rules &&
        sealed.calibrationSha256 === calibrationSha256,
      "expectation seal",
    );
    const expectations = windowExpectations(chain.control?.[phase] ?? [], before);
    sameJson(sealed.expectations, expectations, "E");
    same(window.isolatedChainSamples, chain.isolated?.[phase]?.length ?? 0, "isolated chain");
    const replay = replayExpectationWindow({
      budgets: windows[phase],
      reference: profile.budgets,
      window,
      expectations,
      calibration,
      path,
      variants,
    });
    requireEvidence(!("refused" in replay), "expectation replay");
    sameJson(windows[phase], replay.budgets, "latency rows");
    sameJson(window.rows, replay.rows, "expectation rows");
    flips.push(...replay.flips);
  }
  // a usable record had no flip; a flip makes the run no data, which the rows then carry
  if (e.usable) sameJson(e.flips ?? [], flips, "flips");
}

function completed(report: CapacityReport | IsolationLoadReport, approval: Approval) {
  requireEvidence(
    report.harness === "isolation-load" &&
      report.profile === "capacity" &&
      report.status === "completed" &&
      report.skipReason === undefined,
    "completion",
  );
  requireEvidence(
    referenceClass(report.host) &&
      Number.isSafeInteger(report.host.cpus) &&
      Number.isSafeInteger(report.host.memoryBytes),
    "reference class",
  );
  if ("kind" in report) {
    same(report.kind, "capacity", "kind");
    same(report.host.source?.checkout, approval.revision, "checkout");
    same(report.host.image, approval.image, "image");
  } else {
    same(report.source?.checkout, approval.revision, "checkout");
    same(report.isolation.image, approval.image, "image");
  }
}

// Whole-arm distributions can disprove a window verdict but cannot recover the split.
function checkConnectors(arm: ArmReport, windows: IsolationLoadReport["windows"]) {
  const { calls, failures, warm, cold } = arm.workloads.connector;
  const attempts = arm.samples.cold;
  const successes = calls - failures;
  const fenced = arm.samples.fenced;
  requireEvidence(
    [warm.count, cold.count, attempts, fenced].every((n) => Number.isSafeInteger(n) && n >= 0) &&
      fenced + attempts <= arm.samples.total &&
      attempts <= calls &&
      cold.count <= attempts &&
      attempts - cold.count <= failures &&
      warm.count + cold.count <= successes &&
      successes - warm.count - cold.count <= fenced,
    "connector counts",
  );
  const phases = windows ? 2 : 1;
  for (const summary of [warm, cold]) {
    const { count, p95, p99 } = summary;
    requireEvidence(
      count >= phases &&
        typeof p95 === "number" &&
        Number.isFinite(p95) &&
        p95 >= 0 &&
        typeof p99 === "number" &&
        Number.isFinite(p99) &&
        p99 >= p95,
      "connector comparisons",
    );
  }
  if (!windows || arm.kind !== "isolated") return;
  const finite = [windows.steady, windows.burst].filter((rows) =>
    rows.some((r) => r.id === "cold-p99" && Number.isFinite(r.value)),
  ).length;
  // A floor only waives p99. The other window still needs at least one success for p95.
  const minimum = finite * COLD_P99_MIN_SAMPLES + (2 - finite);
  requireEvidence(
    cold.count >= minimum && (finite > 0 || cold.count <= 2 * (COLD_P99_MIN_SAMPLES - 1)),
    "cold sample floor",
  );
}

function checkFairnessModels(report: IsolationLoadReport) {
  const { isolated, control } = report.arms;
  requireEvidence(isolated && control, "fairness arms");
  for (const arm of [isolated, control]) {
    const { firstDelta, deltasPerSecond } = arm.model;
    requireEvidence(
      arm.modelWindows === undefined &&
        Number.isSafeInteger(firstDelta.count) &&
        firstDelta.count > 0 &&
        typeof firstDelta.p95 === "number" &&
        Number.isFinite(firstDelta.p95) &&
        firstDelta.p95 >= 0 &&
        typeof deltasPerSecond.mean === "number" &&
        Number.isFinite(deltasPerSecond.mean) &&
        deltasPerSecond.mean > 0,
      "fairness model metrics",
    );
  }
  const expected = evaluateBudgets({
    profile: profile.name,
    budgets: limits,
    tokensPerSecond: profile.load.model.tokensPerSecond,
    isolated,
    control,
    overhead: overheadOf(isolated, control),
    revocation: { status: "skipped", reason: "single replica" },
  });
  for (const id of ["model-first-delta", "model-throughput"]) {
    const comparison = expected.find((row) => row.id === id);
    const rows = report.budgets.filter((row) => row.id === id);
    const actual = rows[0];
    requireEvidence(
      comparison &&
        Number.isFinite(comparison.value) &&
        (comparison.status === "PASS" || comparison.status === "MISS") &&
        rows.length === 1 &&
        actual &&
        actual.unit === comparison.unit &&
        actual.target === comparison.target &&
        actual.value === comparison.value &&
        actual.status === comparison.status &&
        actual.nullPolicy === undefined,
      "fairness model control",
    );
  }
}

function checkReport(
  report: IsolationLoadReport,
  host: CapacityReport["host"],
  approval: Approval,
  members: number,
  mode: "step" | "on" | "off",
  ramp: { steadyMs: number; burstMs: number },
) {
  requireEvidence(
    !("kind" in report) && report.version === 1 && report.isolation.available === true,
    "report",
  );
  completed(report, approval);
  for (const key of ["node", "cpus", "memoryBytes"] as const)
    same(report.host[key], host[key], "A host");
  const fair = mode !== "step";
  const config = mode === "off" ? { ...standard, adaptiveCapLoopTargetPercent: 100 } : standard;
  same(report.capacity, { config, resolved: resolveCapacity(config) }, "capacity");
  same(report.diagnosticsEnabled, fair, "diagnostics");
  const offered = mixLoad(members, "reference");
  const { steady, burst } = offered;
  const { model, channel, cold, heavy } = profile.load;
  // The step's lengthened windows and cold bursts, from the plan runCapacity itself runs.
  const plan = stepPlan(profile, ramp, offered);
  // A fairness run drives its heavy principal at the profile's fixed demand (#2187).
  // run.ts copies the driver's stats into the report's offered load; its type omits them.
  const heavyRate = (report.load?.offered as { heavyRate?: HeavyRateStats } | undefined)?.heavyRate;
  if (fair)
    requireEvidence(
      heavyRate &&
        heavyRate.perSecond === heavy.fairnessRate &&
        [heavyRate.offered, heavyRate.sent, heavyRate.capDrops, heavyRate.failed].every(
          (n) => Number.isSafeInteger(n) && n >= 0,
        ) &&
        heavyRate.sent > 0 &&
        heavyRate.offered === heavyRate.sent + heavyRate.capDrops &&
        heavyRate.failed === 0,
      "heavy rate",
    );
  same(
    report.load,
    {
      org: "capacity",
      members,
      replicas: 1,
      heavyPrincipals: fair ? 1 : 0,
      durationMs: fair ? profile.durationMs : plan.steadyMs + plan.burstMs,
      warmupMs: profile.warmupMs,
      offered: {
        ...steady,
        heavyConcurrency: heavy.concurrency,
        ...(fair && { heavyRate }),
      },
      ...(!fair && { burstOffered: burst }),
      model,
      channel,
      cold: fair ? cold : { ...cold, bursts: plan.coldBursts },
      seed: 1,
    },
    "load",
  );
  const elapsed = (kind: "control" | "isolated") => {
    const arm = report.arms[kind];
    requireEvidence(arm && arm.kind === kind && arm.replicas === 1, "arm");
    const { ok, failed, total } = arm.samples;
    requireEvidence(
      [ok, failed, total].every((n) => Number.isSafeInteger(n) && n >= 0) &&
        total === ok + failed &&
        total > 0,
      "samples",
    );
    const groups = [arm.workloads.model, arm.workloads.channel, arm.workloads.connector, arm.heavy];
    requireEvidence(
      groups.every(
        ({ calls, failures }) =>
          Number.isSafeInteger(calls) &&
          Number.isSafeInteger(failures) &&
          failures >= 0 &&
          calls >= failures,
      ) &&
        groups.reduce((n, w) => n + w.calls, 0) === total &&
        groups.reduce((n, w) => n + w.failures, 0) === failed,
      "workload totals",
    );
    requireEvidence(
      arm.workloads.model.warm.count > 0 &&
        arm.workloads.model.warm.count <= arm.workloads.model.calls - arm.workloads.model.failures,
      "model counts",
    );
    checkConnectors(arm, report.windows);
    if (kind === "control" || fair) requireEvidence(ok > 0 && !failed, "failed calls");
    const ms = Date.parse(arm.window.end) - Date.parse(arm.window.start);
    requireEvidence(ms > 0, "elapsed");
    for (const [i, w] of arm.channel.windows.entries()) {
      requireEvidence(
        Number.isFinite(w.start) &&
          Number.isFinite(w.end) &&
          w.rate === steady.inboundEventsPerSecond,
        "channel plan",
      );
      same(
        w.end - w.start,
        fair ? profile.durationMs / 2 : i === 0 ? plan.steadyMs : plan.burstMs,
        "phase length",
      );
    }
    if (fair) {
      requireEvidence(
        Number.isSafeInteger(arm.heavy.calls) && arm.heavy.calls > 0 && arm.heavy.failures === 0,
        "heavy calls",
      );
      const { rise, withoutHeavyP95, withHeavyP95 } = arm.fairness;
      requireEvidence(
        rise !== null &&
          Number.isFinite(rise) &&
          withoutHeavyP95 !== null &&
          withoutHeavyP95 > 0 &&
          withHeavyP95 !== null &&
          withHeavyP95 >= 0 &&
          Math.abs(withHeavyP95 / withoutHeavyP95 - 1 - rise) < 1e-12,
        "rise",
      );
      if (kind === "control" || mode === "on")
        requireEvidence(rise <= limits.heavyPrincipalP95Rise, "fairness limit");
    } else same(arm.heavy.calls, 0, "ramp heavy");
    return ms;
  };
  const elapsedMs = { control: elapsed("control"), isolated: elapsed("isolated") };
  const broken = brokenReason(report);
  if (broken)
    requireEvidence(
      !fair &&
        [ISOLATED_MODEL_FAILURE, ISOLATED_CHANNEL_BACKLOG, "the isolated arm"].some((prefix) =>
          broken.startsWith(prefix),
        ),
      "broken report",
    );
  if (fair) {
    requireEvidence(
      !report.windows && !report.budgets.some((row) => row.status.startsWith("invalid")),
      "fairness comparison",
    );
    checkFairnessModels(report);
    const rows = report.budgets.filter((row) => row.id === "heavy-principal");
    const rise = report.arms.isolated?.fairness.rise;
    requireEvidence(typeof rise === "number", "isolated rise");
    requireEvidence(
      rows.length === 1 &&
        rows[0]?.value === rise &&
        rows[0].status === (rise <= limits.heavyPrincipalP95Rise ? "PASS" : "MISS"),
      "fairness budget",
    );
  }
  return { elapsedMs, broken };
}

async function replay(read: Read, path: string, approval: Approval, role: "baseline" | "control") {
  const binding = approval[role];
  const summary = await verified<CapacityReport>(read, path, binding.sha256);
  same(summary.kind, "capacity", "summary");
  completed(summary, approval);
  requireEvidence(summary.host.referenceClass === true && summary.replicas === 1, "single host");
  requireEvidence(
    typeof summary.host.node === "string" && summary.host.node.trim(),
    "Node version",
  );
  same(summary.capacity, standard, "standard lane");
  const ramp = role === "baseline" ? formal : controlRamp;
  same(summary.ramp, ramp, "ramp");
  const references = summary.mixes.filter((m) => m.mix === "reference");
  const mix = references[0];
  requireEvidence(
    mix && references.length === 1 && (role === "baseline" || summary.mixes.length === 1),
    "reference mix",
  );
  const support = async (dir: string, members: number, mode: "step" | "on" | "off") => {
    const report = await verified<IsolationLoadReport>(
      read,
      join(dirname(path), dir, "report.json"),
      binding.reports[dir] ?? "",
    );
    const checked = checkReport(report, summary.host, approval, members, mode, ramp);
    if (mode === "step") await checkExpectations(read, join(dirname(path), dir), report);
    return { report, ...checked };
  };
  const result = await runRamp(ramp, async (members, index) => {
    const step = mix.steps[index];
    const dir = `reference/step-${String(index + 1).padStart(2, "0")}-${members}`;
    requireEvidence(step && step.members === members && step.dir === dir, "step");
    same(step.offered, mixLoad(members, "reference"), "offer");
    const { coldBursts: _, ...planned } = stepPlan(profile, ramp, step.offered);
    same(step.windows, planned, "step windows");
    const { report, broken, elapsedMs } = await support(dir, members, "step");
    const windows = report.windows;
    requireEvidence(windows, "windows");
    same(step.budgets, windows, "summary windows");
    compareWindow(windows.steady);
    compareWindow(windows.burst);
    const misses = broken ? [`overloaded: ${broken}`] : stepMisses(windows, report.load);
    const pass = misses.length === 0;
    same(step.misses, misses, "misses");
    same(step.pass, pass, "pass");
    return { members, pass, misses, detail: elapsedMs };
  });
  const members = result.sustainable?.members;
  const lowerBound = result.stop === "max-steps";
  requireEvidence(
    members &&
      members > 0 &&
      mix.steps.length === result.steps.length &&
      mix.stop === result.stop &&
      mix.sustainable?.members === members &&
      mix.sustainable.lowerBound === lowerBound,
    "ladder",
  );
  same(Object.keys(binding.reports).length, mix.steps.length + 2, "support count");
  const on = await support("reference/fairness-cap-on", members, "on");
  const off = await support("reference/fairness-cap-off", members, "off");
  same(
    mix.fairness,
    {
      members,
      atSustainable: true,
      memberRise: on.report.arms.isolated?.fairness.rise,
      controlRise: on.report.arms.control?.fairness.rise,
      overBudget: false,
      heavyRate: profile.load.heavy.fairnessRate,
    },
    "cap-on summary",
  );
  // A formal reference round with a functional gate skipped or failed is a failed round.
  same(summary.gates, { formal: true, failed: [] }, "round gates");
  return {
    machine: {
      node: summary.host.node,
      cpus: summary.host.cpus,
      memoryBytes: summary.host.memoryBytes,
    },
    sha256: binding.sha256,
    members,
    lowerBound,
    elapsedMs: result.steps.map((s) => s.detail),
    capOffRise: off.report.arms.isolated?.fairness.rise,
  };
}

function currentBuild() {
  return {
    revision: checkout(),
    clean: execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }).length === 0,
  };
}

// Race each operation separately so a late resolution cannot resume admission.
async function admissionStep<T>(signal: AbortSignal, start: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    const result = await Promise.race([start(), interrupted]);
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

/** Local admission only. Reserve the output atomically after all evidence passes. */
export async function prepareScale400(
  argv: string[],
  reservation: Scale400Reservation,
  {
    env = process.env,
    read: source,
    create = mkdir,
    localBuild = currentBuild,
    canonical: resolveDir = realpath,
  }: {
    localBuild?: typeof currentBuild;
    canonical?: (dir: string) => Promise<string>;
    env?: NodeJS.ProcessEnv;
    read?: (path: string, signal: AbortSignal) => Promise<Buffer>;
    create?: (path: string) => Promise<void>;
  } = {},
  signal: AbortSignal = new AbortController().signal,
) {
  signal.throwIfAborted();
  const read: Read = (path) =>
    admissionStep(signal, () => (source ? source(path, signal) : readFile(path, { signal })));
  const canonical = (dir: string) => admissionStep(signal, () => resolveDir(dir));
  rejectExternalServices(env);
  const args = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i],
      value = argv[i + 1] ?? "";
    requireEvidence(
      key &&
        ["--size", "--baseline", "--control", "--out"].includes(key) &&
        !args.has(key) &&
        value.trim() &&
        !value.startsWith("-"),
      "arguments",
    );
    args.set(key, value);
  }
  const size = args.get("--size"),
    base = args.get("--baseline"),
    control = args.get("--control"),
    out = args.get("--out");
  const targets = aliases(env.CAPYBARA_SCALE_AGENTS ?? "");
  requireEvidence(
    env.CAPYBARA_SCALE_SERVICE_ALIAS === undefined ||
      env.CAPYBARA_SCALE_SERVICE_ALIAS === targets[0],
    "service host",
  );
  requireEvidence(
    size === String(targets.length) && base && control && out && base !== control,
    "selection",
  );
  requireEvidence(
    reservation.clean === true && /^[0-9a-f]{40}$/.test(reservation.revision),
    "reservation",
  );
  same(localBuild(), { revision: reservation.revision, clean: true }, "local build");
  const approval = await verified<Approval>(
    read,
    join(dirname(base), "scale400-manifest.json"),
    reservation.manifestSha256,
  );
  requireEvidence(
    approval.clean === true &&
      approval.revision === reservation.revision &&
      typeof approval.image === "string" &&
      approval.image.trim(),
    "build",
  );
  const hosts = approval.hosts;
  same(
    hosts.map((h) => h.alias),
    targets,
    "inventory",
  );
  requireEvidence(
    hosts.every((h) => digest(h.identity)) &&
      new Set(hosts.map((h) => h.identity)).size === targets.length &&
      hosts[0]?.identity === approval.a,
    "A",
  );
  requireEvidence(approval.baseline.sha256 !== approval.control.sha256, "distinct roles");
  const { machine, ...baseline } = await replay(read, base, approval, "baseline");
  const { machine: other, ...single } = await replay(read, control, approval, "control");
  same(machine, other, "A hardware and Node");
  // mkdir is nonrecursive. Resolve the existing parent before checking for symlink aliases.
  const destination = resolve(await canonical(dirname(out)), basename(out));
  for (const file of [base, control]) {
    const path = relative(await canonical(dirname(file)), destination);
    requireEvidence(path === ".." || path.startsWith(`..${sep}`), "output separation");
  }
  await admissionStep(signal, () => create(out));
  return {
    out,
    hosts,
    revision: approval.revision,
    image: approval.image,
    manifestSha256: reservation.manifestSha256,
    baseline,
    control: single,
  };
}

const phases = ["steady", "burst"] as const;
const kinds = ["control", "isolated"] as const;
const offers = mixLoad(400, "reference");
type Window = NonNullable<Measurement["evidence"]>["control"]["steady"];
type Phase = (typeof phases)[number];

function count(n: number) {
  requireEvidence(Number.isSafeInteger(n) && n >= 0, "count");
  return n;
}
function metric(n: number) {
  requireEvidence(Number.isFinite(n) && n >= 0, "metric");
  return n;
}

function checkedWindow(w: Window, phase: Phase) {
  same(w.offered, offers[phase], "offer");
  requireEvidence(metric(w.durationMs) > 0, "duration");
  const workload = ({ calls, failures, warm }: Window["workloads"]["model"]) => {
    requireEvidence(count(failures) + count(warm) <= count(calls), "calls");
    return { calls, failures, warm };
  };
  const connector = { ...workload(w.workloads.connector), cold: count(w.workloads.connector.cold) };
  const model = workload(w.workloads.model);
  const channel = workload(w.workloads.channel);
  requireEvidence(
    connector.warm &&
      model.warm &&
      connector.cold + connector.warm + connector.failures <= connector.calls,
    "observations",
  );
  const { firstDelta, rateCount, meanRate } = w.model;
  requireEvidence(
    firstDelta === model.warm &&
      rateCount === model.warm &&
      meanRate !== null &&
      metric(meanRate) > 0,
    "model",
  );
  const { digest: hash, scheduled, issued, accepted, completed, eventual, failed } = w.channel;
  requireEvidence(
    digest(hash) &&
      scheduled === issued &&
      issued === channel.calls &&
      failed === channel.failures &&
      count(eventual) + failed === issued &&
      count(accepted) <= issued &&
      count(completed) > 0 &&
      completed <= accepted &&
      completed <= eventual &&
      channel.warm <= completed,
    "delivery",
  );
  return {
    offered: { ...offers[phase] },
    durationMs: w.durationMs,
    fenced: count(w.fenced),
    workloads: { connector, model, channel },
    model: { firstDelta, rateCount, meanRate },
    channel: { digest: hash, scheduled, issued, accepted, completed, eventual, failed },
  };
}

function checkedArm(row: Measurement, kind: (typeof kinds)[number]) {
  const source = row.evidence?.[kind];
  requireEvidence(source, "arm");
  const windows = {
    steady: checkedWindow(source.steady, "steady"),
    burst: checkedWindow(source.burst, "burst"),
  };
  let total = 0,
    failed = 0,
    fenced = 0,
    successes = 0,
    possibleColdFailures = 0;
  for (const w of Object.values(windows)) {
    const { connector, model, channel } = w.workloads;
    const failures = connector.failures + model.failures + channel.failures;
    // Late channel successes may be fenced. Completed calls outside warm must be fenced.
    const fencedConnectors = connector.calls - connector.failures - connector.warm - connector.cold;
    const fencedModels = model.calls - model.failures - model.warm;
    const required = fencedConnectors + fencedModels + (w.channel.completed - channel.warm);
    const extra = w.fenced - required;
    requireEvidence(
      extra >= 0 && extra <= failures + w.channel.eventual - w.channel.completed,
      "fenced",
    );
    possibleColdFailures += Math.min(
      connector.failures,
      failures + w.channel.eventual - w.channel.completed - extra,
    );
    total += connector.calls + model.calls + channel.calls;
    failed += failures;
    fenced += w.fenced;
    successes += connector.cold;
  }
  const cold = count(row[kind].cold);
  requireEvidence(cold >= successes && cold <= successes + possibleColdFailures, "cold attempts");
  const samples = { total: count(total), failed, ok: total - failed, fenced, cold };
  same(row[kind], samples, "arm totals");
  return { windows, samples };
}

// The stock floor tag, or the same null row once the expectation judged it (#2287 replaces the
// tag with its own no-data policy: the measured value is null either way).
function isFloor(row: BudgetResult) {
  return (
    row.id === "cold-p99" &&
    row.value === null &&
    (row.nullPolicy === "cold-sample-floor" || row.nullPolicy === "expectation-no-data") &&
    row.status === "MISS"
  );
}

// A valid local floor survives unrelated arm, comparison and resource errors.
function verifiedFloor(row: Measurement, phase: Phase) {
  const cold = row.evidence?.isolated?.[phase]?.workloads?.connector?.cold;
  if (cold === undefined || !Number.isSafeInteger(cold) || cold < 0 || cold >= COLD_P99_MIN_SAMPLES)
    return false;
  const rows = row.windows?.[phase];
  if (!Array.isArray(rows)) return false;
  const matches = rows.filter((r) => r?.id === "cold-p99");
  const [budget] = matches;
  return (
    matches.length === 1 &&
    budget !== undefined &&
    isFloor(budget) &&
    budget.unit === "ms" &&
    (budget.nullPolicy === "expectation-no-data"
      ? isExpectationTarget(budget.target, "p99", limits.coldP99Ms)
      : budget.target === `<= ${limits.coldP99Ms} ms`)
  );
}

function checkedBudgets(rows: BudgetResult[], control: Window, isolated: Window) {
  requireEvidence(Array.isArray(rows), "budgets");
  const applicable = rows.filter((b) => Object.hasOwn(thresholds, b.id));
  same(applicable.map((b) => b.id).sort(), Object.keys(thresholds).sort(), "coverage");
  for (const b of applicable) {
    requireEvidence(b.status === "PASS" || b.status === "MISS", "comparison");
    if (b.id === "cold-p99") {
      same(isFloor(b), isolated.workloads.connector.cold < COLD_P99_MIN_SAMPLES, "floor");
      if (isFloor(b)) continue;
    }
    if (b.value === null) {
      requireEvidence(
        b.id.startsWith("lane-start-") && b.status === "PASS" && b.nullPolicy === "no-lane-start",
        "null",
      );
    }
    if (b.id === "model-throughput") {
      const baseline = control.model.meanRate;
      requireEvidence(baseline && isolated.model.meanRate, "rates");
      same(b.value, (baseline - isolated.model.meanRate) / baseline, "throughput");
    }
  }
  compareWindow(applicable);
  return applicable.map(({ id, status, value, nullPolicy }) => ({
    id,
    status,
    value,
    ...(nullPolicy && { nullPolicy }),
  }));
}

function checkedResources(row: Measurement, slot: number) {
  const usage = (kind: (typeof kinds)[number]) => {
    const { kernel, processes } = row.usage[kind];
    return {
      kernel: {
        cpuCores: metric(kernel.cpuCores),
        rssPeakBytes: count(kernel.rssPeakBytes),
        rssMeanBytes: metric(kernel.rssMeanBytes),
      },
      processes: processes?.map(({ role, phases }) => {
        requireEvidence(["driver", "upstream", "heavy-upstream"].includes(role), "process");
        return {
          role,
          phases: phases.map(({ phase, cpuCores, rssPeakBytes }) => {
            requireEvidence(["warmup", "steady-a", "steady-b"].includes(phase), "phase");
            return { phase, cpuCores: metric(cpuCores), rssPeakBytes: count(rssPeakBytes) };
          }),
        };
      }),
    };
  };
  const service = ({ cpuNs, memoryBytes }: { cpuNs: number; memoryBytes: number }) => ({
    cpuNs: count(cpuNs),
    memoryBytes: count(memoryBytes),
  });
  const { unavailable, samples } = row.hostResources;
  requireEvidence(Array.isArray(samples) && samples.length >= 2, "resources");
  return {
    usage: { control: usage("control"), isolated: usage("isolated") },
    hostResources: {
      unavailable: count(unavailable),
      samples: samples.map((sample) => {
        const { elapsedMs, busyPercent, nonFreeBytes } = sample;
        requireEvidence(busyPercent === null || metric(busyPercent) <= 100, "cpu");
        const host = {
          elapsedMs: metric(elapsedMs),
          busyPercent,
          nonFreeBytes: count(nonFreeBytes),
        };
        if (slot !== 0) {
          requireEvidence(!("postgres" in sample || "valkey" in sample), "service host");
          return host;
        }
        requireEvidence("postgres" in sample && "valkey" in sample, "services");
        return { ...host, postgres: service(sample.postgres), valkey: service(sample.valkey) };
      }),
    },
  };
}

function capture(slot: number, row: Measurement, image: string) {
  const invalid: string[] = [],
    warnings: string[] = [],
    shortages: Phase[] = [],
    misses: string[] = [];
  const summary = { slot, invalid, warnings, shortages, misses };
  try {
    requireEvidence(
      row.members === 400 && row.image === image && row.evidence?.version === "scale400-v1",
      "measurement",
    );
    for (const phase of phases) {
      if (verifiedFloor(row, phase)) shortages.push(phase);
    }
    const arm = (kind: (typeof kinds)[number]) => {
      try {
        return checkedArm(row, kind);
      } catch {
        invalid.push(`${kind} arm`);
        return undefined;
      }
    };
    const control = arm("control"),
      isolated = arm("isolated");
    if (!control || !isolated) {
      misses.push(...shortages.map((phase) => `cold-p99 (${phase})`));
      return summary;
    }
    if (control.samples.failed) invalid.push("control failure");
    const windows: Partial<Record<Phase, ReturnType<typeof checkedBudgets>>> = {};
    for (const phase of phases) {
      const a = control.windows[phase],
        b = isolated.windows[phase];
      if (a.channel.digest !== b.channel.digest || a.channel.scheduled !== b.channel.scheduled)
        invalid.push(`${phase} schedule`);
      for (const kind of kinds) {
        const w = kind === "control" ? a : b;
        if (w.workloads.connector.cold === 0) invalid.push(`${kind} ${phase} missing cold samples`);
        if (w.workloads.connector.warm < 20) warnings.push(`${kind} ${phase} few warm samples`);
      }
      try {
        const budgets = checkedBudgets(row.windows[phase], a, b);
        windows[phase] = budgets;
        for (const budget of budgets)
          if (budget.status === "MISS") misses.push(`${budget.id} (${phase})`);
      } catch {
        invalid.push(`${phase} comparison`);
        if (shortages.includes(phase)) misses.push(`cold-p99 (${phase})`);
      }
    }
    const { steady, burst } = isolated.windows;
    const modelFailures = steady.workloads.model.failures + burst.workloads.model.failures;
    const modelCalls = steady.workloads.model.calls + burst.workloads.model.calls;
    const channelFailures = steady.channel.failed + burst.channel.failed;
    const channelCalls = steady.channel.issued + burst.channel.issued;
    requireEvidence(Array.isArray(row.misses), "misses");
    const first = row.misses[0];
    const backlog = ["steady-a", "steady-b"].some(
      (phase) => first === `overloaded: ${ISOLATED_CHANNEL_BACKLOG} (${phase})`,
    );
    const overload = modelFailures
      ? `overloaded: ${ISOLATED_MODEL_FAILURE} (${modelFailures} of ${modelCalls} steady calls failed)`
      : backlog
        ? first
        : channelFailures
          ? `overloaded: the isolated arm failed ${channelFailures} of ${channelCalls} channel deliveries`
          : undefined;
    const expected = overload ? [overload] : [...misses];
    if (overload) misses.push("overload");
    if (isolated.samples.failed || control.samples.failed) {
      expected.push("failed calls");
      misses.push("failed calls");
    }
    if (!isDeepStrictEqual(row.misses, expected)) invalid.push("stock misses");
    return {
      ...summary,
      members: 400,
      windows,
      control: control.samples,
      isolated: isolated.samples,
      evidence: { version: "scale400-v1", control: control.windows, isolated: isolated.windows },
      ...checkedResources(row, slot),
    };
  } catch {
    invalid.push("invalid measurement");
    return summary;
  }
}

type Row = ReturnType<typeof capture>;
interface Slot {
  index: number;
  peer: Peer;
  stage: string;
  barriers: string[];
  pending?: Promise<unknown>;
}
type ControllerEvent = {
  source: "controller";
  phase: "admission" | "bootstrap" | "initialization" | "measurement" | "cleanup" | "publication";
  slot?: number;
  stage?: string;
  reason: string;
};
type Failure = ControllerEvent | { source: "worker"; slot: number; stage: string; reason: string };
export interface Scale400Snapshot {
  rows: Row[];
  stages: { slot: number; stage: string; barriers: string[] }[];
  failure?: Failure;
  controllerEvents: ControllerEvent[];
}
const sequence = [
  ...kinds.flatMap((kind) => [
    "database",
    "orgs",
    `ready-${kind}`,
    `steady-${kind}`,
    `drained-${kind}`,
    "workers-closed",
  ]),
  "measured",
];

function privateAddress(value: unknown) {
  try {
    privateServiceAddress(value);
    return true;
  } catch {
    return false;
  }
}

function validTicket(ticket: ServiceTicket | undefined): ticket is ServiceTicket {
  return (
    !!ticket &&
    Object.keys(ticket).length === 7 &&
    privateAddress(ticket.address) &&
    ticket.pgPort === scalePorts.postgres &&
    ticket.redisPort === scalePorts.valkey &&
    digest(ticket.nonce) &&
    digest(ticket.password) &&
    digest(ticket.redisPassword) &&
    typeof ticket.ca === "string" &&
    !!ticket.ca.trim()
  );
}

function syncDirectory(path: string) {
  const fd = fs.openSync(path, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

const checkpointFile = "scale400-diagnostic.json";
const candidateFile = "scale400-candidate.json";

// Neither file alone certifies success. Only the controller can return the independent
// confirmation after both replacements and their directory syncs have succeeded.
function publish(dir: string, record: unknown, file = checkpointFile) {
  const bytes = Buffer.from(`${JSON.stringify(record)}\n`);
  const temp = join(dir, ".scale400.tmp");
  const fd = fs.openSync(temp, "wx", 0o600);
  let renamed = false;
  try {
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, join(dir, file));
    renamed = true;
    syncDirectory(dir);
    return bytes;
  } finally {
    if (!renamed) fs.rmSync(temp, { force: true });
  }
}

function commitment(bytes: Buffer, confirmation: string) {
  return createHmac("sha256", confirmation).update(bytes).digest("hex");
}

function classifyRows(rows: Row[]) {
  if (rows.some((r) => r.invalid.length)) return "invalid";
  if (rows.some((r) => r.shortages.length)) return "insufficient evidence";
  return rows.some((r) => r.misses.length) ? "observed miss" : "observed within budgets";
}

function publishable(
  state: Scale400Snapshot & {
    size: number;
    cancelled: boolean;
    outputFailed: boolean;
    cleanup: CleanupState[];
  },
) {
  return (
    !state.failure &&
    !state.cancelled &&
    !state.outputFailed &&
    (state.size === 2 || state.size === 3) &&
    state.rows.length === state.size &&
    state.rows.every((r, i) => r.slot === i) &&
    state.cleanup.length === state.size &&
    state.cleanup.every((c, i) => c.slot === i && c.acknowledged && c.released && !c.errors.length)
  );
}

/** Supply only the confirmation retained independently by the reservation owner. */
export async function readScale400(dir: string, confirmation?: string) {
  const bytes = await readFile(join(dir, checkpointFile));
  const record = JSON.parse(bytes.toString("utf8")) as Omit<
    Awaited<ReturnType<typeof measureScale400>>,
    "confirmation"
  >;
  requireEvidence(
    record.kind === "scale400-diagnostic" &&
      record.status === "incomplete" &&
      record.reconciliationRequired === true &&
      record.classification === "incomplete",
    "checkpoint",
  );
  if (!confirmation || !digest(confirmation) || !publishable(record)) return record;
  try {
    const candidate = JSON.parse(await readFile(join(dir, candidateFile), "utf8"));
    if (
      candidate.kind !== "scale400-candidate" ||
      candidate.commitment !== commitment(bytes, confirmation)
    )
      return record;
  } catch {
    return record;
  }
  return {
    ...record,
    status: "complete",
    reconciliationRequired: false,
    classification: classifyRows(record.rows),
  };
}

function bounded<T>(operation: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Scale400 timeout")), ms);
    operation.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function cleanupState(slot: number) {
  return { slot, acknowledged: false, released: false, errors: [] as string[] };
}
type CleanupState = ReturnType<typeof cleanupState>;

function release(peer: Peer, state: CleanupState) {
  try {
    peer.close();
    state.released = true;
  } catch {
    state.errors.push("transport close failed");
  }
}

async function closeSlots(
  slots: Slot[],
  cleanup: CleanupState[],
  progress: (state: CleanupState, stopping?: boolean) => void,
) {
  const deadline = performance.now() + 300000;
  const remaining = () => Math.max(0, deadline - performance.now());
  const ready = new Set<Slot>();
  for (const slot of slots) {
    const state = cleanup[slot.index];
    if (!state) continue;
    if (slot.stage === "ready" || slot.stage === "measured") ready.add(slot);
    else {
      state.errors.push("disconnected before command loop");
      release(slot.peer, state);
      progress(state);
    }
  }
  // All blocked transports have been disconnected before waiting for their readers.
  const pending = slots.flatMap((s) => (s.pending ? [s.pending] : []));
  if (pending.length) {
    await bounded(Promise.allSettled(pending), Math.min(5000, remaining())).catch(() => {
      for (const slot of slots) if (slot.pending) cleanup[slot.index]?.errors.push("drain timeout");
    });
  }
  for (const slot of [...ready].reverse()) {
    const state = cleanup[slot.index];
    if (!state) continue;
    try {
      if (slot.pending || !remaining()) {
        state.errors.push("stop unavailable");
        continue;
      }
      slot.stage = "stopping";
      progress(state, true);
      if (!remaining()) throw new Error("Shutdown deadline");
      await bounded(slot.peer.write({ task: "stop" }), Math.min(30000, remaining()));
      if (!remaining()) throw new Error("Shutdown deadline");
      const timeout = Math.min(120000, remaining());
      const reading = slot.peer.read(timeout);
      slot.pending = reading;
      const reply = await bounded(reading, timeout);
      delete slot.pending;
      if (reply !== "closed") throw new Error("Wrong cleanup reply");
      state.acknowledged = true;
      slot.stage = "closed";
    } catch {
      state.errors.push("stop unconfirmed");
    } finally {
      release(slot.peer, state);
      progress(state);
    }
  }
}

/** Separate local controller. Input approval and host reconciliation belong to the reservation. */
export async function measureScale400(
  argv: string[],
  reservation: Scale400Reservation,
  options: Parameters<typeof prepareScale400>[2] = {},
  {
    signal,
    checkpoint,
  }: {
    signal?: AbortSignal;
    checkpoint?: (snapshot: Scale400Snapshot) => Promise<void>;
  } = {},
) {
  const slots: Slot[] = [];
  const rows = new Map<number, Row>();
  let failure: Failure | undefined;
  const controllerEvents: ControllerEvent[] = [];
  const admission = new AbortController();
  let phase: ControllerEvent["phase"] = "admission";
  let stopping = false;
  let sealed = false;
  let activeSlot: number | undefined;
  let interrupt!: () => void;
  const interrupted = new Promise<void>((resolve) => {
    interrupt = resolve;
  });
  const latch = (event: Failure) => {
    failure ??= event;
    if (event.source === "controller") controllerEvents.push(event);
    stopping = true;
    interrupt();
  };
  const controllerFailure = (reason: string, slot?: number) => {
    latch({
      source: "controller",
      phase,
      reason,
      ...(slot !== undefined && { slot, stage: slots[slot]?.stage ?? "bootstrap" }),
    });
  };
  const interruptRun = (reason: string) => {
    const pending = slots.filter((slot) => slot.pending);
    const slot =
      phase === "measurement" ? (pending.length === 1 ? pending[0]?.index : undefined) : activeSlot;
    controllerFailure(reason, slot);
    if (phase === "admission")
      admission.abort(
        new Error(
          `Scale400 admission ${reason === "cancelled" ? "cancelled" : "timeout"}. Reconcile any pending reservation.`,
        ),
      );
  };
  const workerFailure = (slot: number, reason: string) => {
    latch({ source: "worker", slot, stage: slots[slot]?.stage ?? "bootstrap", reason });
  };
  const fail = (slot: number, reason: string): never => {
    if (reason === "checkpoint failure") controllerFailure(reason, slot);
    else workerFailure(slot, reason);
    throw new Error("Incomplete scale400 measurement");
  };
  const active = () => {
    if (stopping) throw new Error("Scale400 stopped");
  };
  let cancelled = false;
  const cancel = () => {
    cancelled = true;
    interruptRun("cancelled");
  };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const name of signals) process.on(name, cancel);
  signal?.addEventListener("abort", cancel);
  if (signal?.aborted) cancel();
  const timer = setTimeout(() => interruptRun("measurement timeout"), scale400DeadlineMs());
  try {
    const plan = await prepareScale400(argv, reservation, options, admission.signal);
    phase = "bootstrap";
    const size = plan.hosts.length;
    const cleanup = plan.hosts.map((_, i) => cleanupState(i));
    const snapshot = (): Scale400Snapshot => ({
      rows: [...rows.values()].sort((a, b) => a.slot - b.slot),
      stages: slots.map(({ index, stage, barriers }) => ({
        slot: index,
        stage,
        barriers: [...barriers],
      })),
      ...(failure && { failure }),
      controllerEvents: [...controllerEvents],
    });
    let outputFailed = false;
    const record = (final = false) => {
      const state = snapshot();
      const uncertain =
        !final || !publishable({ ...state, size, cancelled, outputFailed, cleanup });
      const classification = uncertain ? "incomplete" : classifyRows(state.rows);
      return {
        kind: "scale400-diagnostic",
        size,
        revision: plan.revision,
        manifestSha256: plan.manifestSha256,
        baselineSha256: plan.baseline.sha256,
        controlSha256: plan.control.sha256,
        status: uncertain ? "incomplete" : "complete",
        classification,
        reconciliationRequired: uncertain,
        cancelled,
        outputFailed,
        streams: {
          steady: size * offers.steady.modelStreams,
          burst: size * offers.burst.modelStreams,
        },
        unmeasured: ["soak", "transition", "authority", "fairness"],
        ...state,
        cleanup: structuredClone(cleanup),
      };
    };
    const save = (slot: number) => {
      if (sealed) return;
      try {
        publish(plan.out, record());
      } catch {
        outputFailed = true;
        fail(slot, "checkpoint failure");
      }
    };
    try {
      syncDirectory(dirname(resolve(plan.out)));
      publish(plan.out, record());
    } catch {
      throw new Error("Initial scale400 checkpoint failed");
    }

    // Racing the interrupt also releases the write timer if a transport never drains.
    const send = (peer: Peer, value: unknown) =>
      bounded(Promise.race([peer.write(value), interrupted]), 30000);
    let saving = Promise.resolve();
    const observe = (slot: Slot) => {
      let next = 0;
      const read = async () => {
        const frame = await slot.peer.read<{ stage: string; value: Measurement }>();
        if (sealed) throw new Error("Late frame");
        if (!frame || next >= sequence.length || frame.stage !== sequence[next++])
          return fail(slot.index, "barrier mismatch");
        slot.stage = frame.stage;
        if (frame.stage !== "measured") {
          slot.barriers.push(frame.stage);
          save(slot.index);
        } else {
          if (rows.has(slot.index)) return fail(slot.index, "duplicate slot");
          rows.set(slot.index, capture(slot.index, frame.value, plan.image));
          save(slot.index);
          const state = snapshot();
          saving = saving.then(async () => {
            if (!sealed && checkpoint) await checkpoint(structuredClone(state));
          });
          await saving.catch(() => {
            outputFailed = true;
            fail(slot.index, "checkpoint failure");
          });
        }
        return frame;
      };
      // Forward the leader's barrier data only to measureTogether.
      return {
        async write(value: unknown) {
          active();
          if (slot.stage === "ready") slot.stage = "command";
          await send(slot.peer, value).catch(() => fail(slot.index, "worker failure"));
        },
        async read() {
          active();
          if (slot.pending) return fail(slot.index, "concurrent read");
          slot.pending = read();
          try {
            return await slot.pending;
          } catch (error) {
            if (stopping) throw error;
            return fail(slot.index, "worker failure");
          } finally {
            delete slot.pending;
          }
        },
      } as Peer;
    };
    const execute = async () => {
      for (const [index, host] of plan.hosts.entries()) {
        active();
        activeSlot = index;
        const peer = await remoteAgent(host.alias, index === 0);
        if (slots.some((slot) => slot.peer === peer)) fail(index, "duplicate transport");
        if (stopping) {
          const state = cleanup[index];
          if (state) release(peer, state);
          return;
        }
        slots.push({ index, peer, stage: "bootstrap", barriers: [] });
        save(index);
      }
      phase = "initialization";
      let ticket: ServiceTicket | undefined;
      for (const slot of slots) {
        active();
        const index = slot.index;
        activeSlot = index;
        slot.stage = "init";
        await send(slot.peer, {
          index,
          count: size,
          revision: plan.revision,
          ...(ticket && { ticket }),
        } satisfies Init);
        active();
        const reading = slot.peer.read<Ready>(300000);
        slot.pending = reading;
        const ready = await reading.finally(() => {
          delete slot.pending;
        });
        active();
        if (index === 0) ticket = ready.ticket;
        if (
          !validTicket(ticket) ||
          (index !== 0 && ready.ticket !== undefined) ||
          ready.identity !== plan.hosts[index]?.identity ||
          ready.host.referenceClass !== true ||
          !Number.isSafeInteger(ready.host.cpus) ||
          !Number.isSafeInteger(ready.host.memoryBytes) ||
          !referenceClass(ready.host) ||
          !Number.isFinite(ready.pgRttMs) ||
          ready.pgRttMs < 0
        )
          fail(index, "invalid ready");
        slot.stage = "ready";
        save(index);
      }
      active();
      phase = "measurement";
      activeSlot = undefined;
      await measureTogether(slots.map(observe), {
        task: "ramp",
        members: 400,
        evidence: "scale400-v1",
      });
    };
    let closing: Promise<void> | undefined;
    const shutdown = () => {
      stopping = true;
      closing ??= closeSlots(slots, cleanup, (state, stoppingSlot) => {
        activeSlot = stoppingSlot ? state.slot : undefined;
        try {
          publish(plan.out, record());
        } catch {
          outputFailed = true;
          controllerFailure("cleanup checkpoint failed", state.slot);
          state.errors.push("cleanup checkpoint failed");
        }
      });
      return closing;
    };
    try {
      await Promise.race([execute(), interrupted]);
    } catch {
      if (!failure) {
        if (activeSlot !== undefined) workerFailure(activeSlot, "worker failure");
        else controllerFailure("measurement failure");
      }
    } finally {
      clearTimeout(timer);
      phase = "cleanup";
      activeSlot = undefined;
      await shutdown();
      sealed = true;
    }
    phase = "publication";
    let durable = false;
    try {
      const bytes = publish(plan.out, record());
      durable = true;
      const result = record(true);
      if (result.status !== "complete") return { ...result, confirmation: undefined };
      const confirmation = randomBytes(32).toString("hex");
      publish(
        plan.out,
        { kind: "scale400-candidate", commitment: commitment(bytes, confirmation) },
        candidateFile,
      );
      if (cancelled) return { ...record(), confirmation: undefined };
      return { ...result, confirmation };
    } catch {
      outputFailed = true;
      controllerFailure("checkpoint failure");
      const incomplete = record();
      try {
        publish(plan.out, incomplete);
      } catch {
        if (!durable) throw new Error("Scale400 checkpoint failed; reconcile independently");
      }
      return { ...incomplete, confirmation: undefined };
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
    for (const name of signals) process.off(name, cancel);
  }
}
