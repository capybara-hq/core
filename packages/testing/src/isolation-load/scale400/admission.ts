import { execFileSync } from "node:child_process";
import { mkdir, readFile, realpath } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { resolveCapacity } from "@capybara-hq/kernel";
import type { CapacityReport } from "../capacity.js";
import { stepPlan } from "../capacity.js";
import type { HeavyRateStats } from "../driver.js";
import { referenceClass } from "../host.js";
import { mixLoad } from "../load-model.js";
import { D3_BUDGETS as limits } from "../profile.js";
import { capacityProfile as profile } from "../profiles/capacity.js";
import { runRamp } from "../ramp.js";
import {
  type ArmReport,
  brokenReason,
  evaluateBudgets,
  ISOLATED_CHANNEL_BACKLOG,
  ISOLATED_MODEL_FAILURE,
  type IsolationLoadReport,
  overheadOf,
  stepMisses,
} from "../report.js";
import { COLD_P99_MIN_SAMPLES } from "../run.js";
import { checkout } from "../scale.js";
import { aliases } from "../scale-agent.js";
import { rejectExternalServices } from "../scale-services.js";
import {
  type Approval,
  compareWindow,
  controlRamp,
  digest,
  formal,
  type Read,
  requireEvidence,
  type Scale400Reservation,
  same,
  standard,
  verified,
} from "./common.js";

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

function expectedPhaseDuration(
  fair: boolean,
  phaseIndex: number,
  plan: { steadyMs: number; burstMs: number },
) {
  if (fair) return profile.durationMs / 2;
  return phaseIndex === 0 ? plan.steadyMs : plan.burstMs;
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
      same(w.end - w.start, expectedPhaseDuration(fair, i, plan), "phase length");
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
    return { report, ...checkReport(report, summary.host, approval, members, mode, ramp) };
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
