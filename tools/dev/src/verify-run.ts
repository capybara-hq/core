import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadWorkspace, planFromFiles, type Workspace } from "@capybara-hq/ci/affected";
import { selectFastTests } from "./related-tests.ts";
import { findUpstream, readRemotes } from "./remotes.ts";
import { type Check, printReport } from "./report.ts";
import {
  baseChecks,
  changesetWarning,
  fastBaseCheck,
  fastSteps,
  localTestPlan,
  safePlan,
  tryChangedFiles,
  type VerifyStep,
  verifySteps,
} from "./verify.ts";
import {
  acquireVerifyLock,
  isTruthyEnv,
  resolveVerifyEnv,
  resolveVerifyLockPath,
} from "./verify-guard.ts";

const defaultRoot = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");

export interface VerifyCliOptions {
  root?: string;
  env?: NodeJS.ProcessEnv;
}

/** Runs the steps in order and collects one check each (a step without a command is a skip). */
function runVerifySteps(
  steps: VerifyStep[],
  root: string,
  env: NodeJS.ProcessEnv,
  json: boolean,
  say: (s: string) => void,
): Check[] {
  const checks: Check[] = [];
  for (const step of steps) {
    if (step.cmd === null) {
      checks.push({ id: step.id, title: step.title, status: "skip", detail: step.note ?? "" });
      continue;
    }
    const label = step.label ?? step.cmd.join(" ");
    say(`\n==> ${step.title}: ${label}`);
    if (step.note) say(step.note);
    const [cmd, ...args] = step.cmd as [string, ...string[]];
    const r = spawnSync(cmd, args, {
      cwd: root,
      env,
      encoding: "utf8",
      stdio: json ? "pipe" : "inherit",
      maxBuffer: 256 * 1024 * 1024,
    });
    const ok = r.status === 0;
    const tail = json
      ? `${r.stdout ?? ""}${r.stderr ?? ""}`.trimEnd().split("\n").slice(-20).join("\n")
      : "";
    checks.push({
      id: step.id,
      title: step.title,
      status: ok ? "pass" : "fail",
      detail: ok
        ? `${label}${step.note ? ` (${step.note})` : ""}`
        : `exit ${r.status ?? "signal"}${tail ? `\n${tail}` : ""}`,
    });
  }
  return checks;
}

/**
 * The fast check's base from local git state only: never a fetch. `git rev-parse` reads the local
 * remote-tracking ref, which may be stale; CI on the PR compares with the real main.
 */
function resolveFastBase(root: string, env: NodeJS.ProcessEnv): ReturnType<typeof fastBaseCheck> {
  const upstream = findUpstream(readRemotes(root, env), "core");
  if (upstream === null) return fastBaseCheck(null, null, null);
  const ref = `${upstream.remote}/main`;
  const sha = spawnSync("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
    cwd: root,
    env,
    encoding: "utf8",
  });
  if (sha.status !== 0) return fastBaseCheck(upstream.remote, null, null);
  const mb = spawnSync("git", ["merge-base", "HEAD", sha.stdout.trim()], {
    cwd: root,
    env,
    encoding: "utf8",
  });
  return fastBaseCheck(
    upstream.remote,
    sha.stdout.trim(),
    mb.status === 0 ? mb.stdout.trim() : null,
  );
}

function runFastVerify(opts: {
  root: string;
  env: NodeJS.ProcessEnv;
  full: boolean;
  allTests: boolean;
  planOnly: boolean;
  json: boolean;
  say: (s: string) => void;
}): number {
  const { root, env, full, allTests, planOnly, json, say } = opts;
  // No fetch, no plan, no changeset warning; the base steps use the local upstream ref if any.
  if (full) say("--fast takes precedence over --full");
  const resolved = resolveFastBase(root, env);
  const head: Check[] = resolved.check === null ? [] : [resolved.check];
  if (resolved.base !== null) {
    say(`base: ${resolved.base.ref} (${resolved.base.sha}, not fetched)`);
  }
  const selection = allTests
    ? { files: null, total: 0, reason: "--all-tests" }
    : selectFastTests(root, resolved.base?.mergeBase ?? null);
  const steps = fastSteps(resolved.base, selection);
  if (planOnly) {
    // A testing aid: the same step list, reported without spawning anything.
    const checks: Check[] = [
      ...head,
      ...steps.map((step) => ({
        id: step.id,
        title: step.title,
        status: step.cmd === null ? ("skip" as const) : ("planned" as const),
        detail: [step.label ?? step.cmd?.join(" "), step.note].filter(Boolean).join("; "),
      })),
    ];
    if (json) return printReport(checks, true);
    for (const c of checks) console.log(`${c.id}: ${c.detail}`);
    return 0;
  }
  const checks = [...head, ...runVerifySteps(steps, root, env, json, say)];
  say(
    "\nfast check only; run the tests of the files you changed, CI runs the affected tests before merge",
  );
  say("");
  return printReport(checks, json);
}

/** Runs `verify-cli` with the given arguments and returns its exit code. */
export function runVerifyCli(argv: string[], opts: VerifyCliOptions = {}): number {
  const root = opts.root ?? defaultRoot;
  const env = opts.env ?? process.env;
  const json = argv.includes("--json");
  const full = argv.includes("--full");
  const fast = argv.includes("--fast");
  const allTests = argv.includes("--all-tests");
  const planOnly = argv.includes("--plan-only");
  const noLock =
    argv.includes("--no-lock") ||
    planOnly ||
    isTruthyEnv(env.CAPYBARA_VERIFY_NO_LOCK) ||
    isTruthyEnv(env.CI);
  // In --json mode stdout carries only the report; progress goes to stderr.
  const say = (s: string) => (json ? console.error(s) : console.log(s));

  const lock = noLock
    ? null
    : acquireVerifyLock({ lockPath: resolveVerifyLockPath(root, env), cwd: root, say });

  try {
    const locked = lock?.acquired ?? false;
    const guarded = planOnly
      ? { env, applied: [], cpuCount: 0 }
      : resolveVerifyEnv(env, { locked });
    if (guarded.applied.length > 0) {
      say(
        `[verify] resource guard: ${guarded.applied.join(" ")} ` +
          `(${guarded.cpuCount} cores, ${locked ? "lock held" : "no lock"})`,
      );
    }
    const runEnv = guarded.env;
    if (fast) return runFastVerify({ root, env: runEnv, full, allTests, planOnly, json, say });
    return runPlannedVerify({ root, env: runEnv, full, json, say });
  } finally {
    lock?.release();
  }
}

function runPlannedVerify(opts: {
  root: string;
  env: NodeJS.ProcessEnv;
  full: boolean;
  json: boolean;
  say: (s: string) => void;
}): number {
  const { root, env, full, json, say } = opts;

  const upstream = findUpstream(readRemotes(root, env), "core");
  if (upstream === null) {
    return printReport(
      [
        {
          id: "remotes",
          title: "Upstream remote",
          status: "fail",
          detail: "no remote points to github.com/capybara-hq/core",
          fix: "git remote add upstream https://github.com/capybara-hq/core.git",
        },
      ],
      json,
    );
  }
  const fetched = spawnSync("git", ["fetch", upstream.remote, "main"], {
    cwd: root,
    env,
    stdio: "pipe",
  });
  const mb = spawnSync("git", ["merge-base", "HEAD", `${upstream.remote}/main`], {
    cwd: root,
    env,
    encoding: "utf8",
  });
  const resolved = baseChecks(
    upstream.remote,
    fetched.status === 0,
    mb.status === 0 ? mb.stdout.trim() : null,
  );
  const listed = resolved.base === null ? null : tryChangedFiles(root, resolved.base);
  if (resolved.base === null || listed === null || listed.files === null) {
    const checks = [...resolved.checks, ...(listed?.check ? [listed.check] : [])];
    return printReport(checks, json);
  }
  const base = resolved.base;
  const files = listed.files;
  let ws: Workspace | null = null;
  const plan = safePlan(() => {
    ws = loadWorkspace(root);
    return planFromFiles(files, ws);
  });
  say(`base: ${base}`);
  say(`changed files: ${files.length}`);
  say(`plan: ${plan.reason}`);

  const loaded = ws as Workspace | null;
  const local = plan.all && !full && loaded !== null ? localTestPlan(files, loaded) : null;
  if (local !== null)
    say(`local tests: ${local.reason}${local.test ? `: ${local.testDirs.join(", ")}` : ""}`);

  const checks: Check[] = [...resolved.checks];
  checks.push(...runVerifySteps(verifySteps(plan, base, { full, local }), root, env, json, say));
  const warning = ws === null ? null : changesetWarning(files, ws, root);
  if (warning !== null) checks.push(warning);
  say("");
  return printReport(checks, json);
}
