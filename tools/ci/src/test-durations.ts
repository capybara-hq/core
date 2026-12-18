/**
 * Rebuilds tools/ci/test-durations.json from the `test (i/n)` jobs of ci.yml runs.
 *
 *   pnpm ci:durations <run-id>…           green full runs on `main` (their shards ran every file);
 *                                         a file's seconds are its mean over the runs
 *   pnpm ci:durations --log <file>…       the shard job logs of one run, saved earlier
 *
 * Reads vitest's per-file lines from the job logs through `gh` (needs `gh auth`), writes the file
 * sorted by path and prints the per-shard balance before (the run's own shards) and after (the
 * duration split for the same files). See tools/ci/README.md, "Test shards by duration".
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  averageRuns,
  DURATIONS_FILE,
  durationsFromLog,
  packShards,
  shardLoads,
} from "./duration-shards.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const REPO = "capybara-hq/core";

function gh(args: string[]): string {
  return execFileSync("gh", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}

interface Job {
  id: number;
  name: string;
  conclusion: string | null;
}

function shardLogs(runId: string): string[] {
  const jobs = JSON.parse(
    gh(["api", "--paginate", "--slurp", `repos/${REPO}/actions/runs/${runId}/jobs?per_page=100`]),
  ) as { jobs: Job[] }[];
  const tests = jobs.flatMap((p) => p.jobs).filter((j) => /^test \(\d+\/\d+\)$/.test(j.name));
  if (tests.length === 0) throw new Error(`run ${runId} has no "test (i/n)" jobs`);
  const unfinished = tests.filter((j) => j.conclusion !== "success");
  if (unfinished.length > 0) {
    const names = unfinished.map((j) => `${j.name}: ${j.conclusion ?? "running"}`).join(", ");
    throw new Error(`use a green run; these test jobs did not succeed: ${names}`);
  }
  return tests
    .sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }))
    .map((j) => gh(["api", "--allow-escape-sequences", `repos/${REPO}/actions/jobs/${j.id}/logs`]));
}

const args = process.argv.slice(2);
// One entry per run, one log per shard job of that run.
const runs: string[][] | undefined =
  args[0] === "--log" && args.length > 1
    ? [args.slice(1).map((f) => readFileSync(f, "utf8"))]
    : args.length > 0 && args.every((a) => /^\d+$/.test(a))
      ? args.map(shardLogs)
      : undefined;
if (runs === undefined) {
  console.error("usage: pnpm ci:durations <run-id>… | --log <job-log>…");
  process.exit(2);
}

const perRun = runs.map((logs) => logs.map(durationsFromLog));
const durations = averageRuns(perRun);
writeFileSync(`${root}${DURATIONS_FILE}`, `${JSON.stringify(durations, null, 2)}\n`);

const sum = (xs: number[]) => Math.round(xs.reduce((a, b) => a + b, 0));
const files = Object.keys(durations).map((path) => ({ path, project: "" }));
console.log(
  `${DURATIONS_FILE}: ${files.length} files, ${sum(Object.values(durations))} s in total`,
);
perRun.forEach((shards, i) => {
  const loads = shards.map((s) => sum(Object.values(s)));
  const label = args[0] === "--log" ? "logs" : `run ${args[i]}`;
  console.log(`${label}, its shards (s): ${loads.join(" ")} (max ${Math.max(...loads)})`);
});
const n = Math.max(...perRun.map((r) => r.length));
const after = shardLoads(packShards(files, durations, n), durations).map((s) => Math.round(s));
console.log(`by duration, ${n} shards (s): ${after.join(" ")} (max ${Math.max(...after)})`);
