import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { resolveCapacity } from "@capybara-hq/kernel";
import type { CapacityReport } from "./capacity.js";
import { referenceClass } from "./host.js";
import { comparisonReplicas, mixLoad } from "./load-model.js";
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
import { checkout } from "./scale.js";
import { aliases } from "./scale-agent.js";
import { rejectExternalServices } from "./scale-services.js";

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

// brokenReason checks coverage, status and the two allowed null policies first.
function compareWindow(rows: BudgetResult[]) {
  for (const row of rows) {
    const threshold = thresholds[row.id];
    if (!threshold || !Object.hasOwn(thresholds, row.id)) continue;
    const [limit, unit] = threshold;
    const target =
      unit === "ratio" ? `<= ${limit * 100}%` : `<= ${limit}${unit === "ms" ? " ms" : ""}`;
    same(row.unit, unit, "unit");
    same(row.target, target, "target");
    if (row.value === null) continue;
    requireEvidence(row.nullPolicy === undefined && Number.isFinite(row.value), "value");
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
  const { steady, burst } = mixLoad(members, "reference");
  // Fairness uses the ordinary single-replica comparison pool, unlike scheduled ramp steps.
  if (fair) steady.modelStreams = comparisonReplicas(steady.modelStreams, 1).length;
  const { model, channel, cold, heavy } = profile.load;
  same(
    report.load,
    {
      org: "capacity",
      members,
      replicas: 1,
      heavyPrincipals: fair ? 1 : 0,
      durationMs: fair ? profile.durationMs : steadyMs + burstMs,
      warmupMs: profile.warmupMs,
      offered: { ...steady, heavyConcurrency: heavy.concurrency },
      ...(!fair && { burstOffered: burst }),
      model,
      channel,
      cold: fair ? cold : { ...cold, bursts: 86 },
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
        fair ? profile.durationMs / 2 : i === 0 ? steadyMs : burstMs,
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
    return { report, ...checkReport(report, summary.host, approval, members, mode) };
  };
  const result = await runRamp(ramp, async (members, index) => {
    const step = mix.steps[index];
    const dir = `reference/step-${String(index + 1).padStart(2, "0")}-${members}`;
    requireEvidence(step && step.members === members && step.dir === dir, "step");
    same(step.offered, mixLoad(members, "reference"), "offer");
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
      memberRise: on.report.arms.isolated?.fairness.rise,
      controlRise: on.report.arms.control?.fairness.rise,
      overBudget: false,
    },
    "cap-on summary",
  );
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

/** Local admission only. Reserve the output atomically after all evidence passes. */
export async function prepareScale400(
  argv: string[],
  reservation: Scale400Reservation,
  {
    env = process.env,
    read = readFile,
    create = mkdir,
    localBuild = currentBuild,
    canonical = realpath,
  }: {
    localBuild?: typeof currentBuild;
    canonical?: (dir: string) => Promise<string>;
    env?: NodeJS.ProcessEnv;
    read?: Read;
    create?: (path: string) => Promise<void>;
  } = {},
) {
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
  await create(out);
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
