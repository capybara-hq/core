/**
 * Rebuilds tools/ci/test-durations.json from the `test (i/n)` jobs of ci.yml runs.
 *
 *   pnpm ci:durations <run-id>…   full push runs of ci.yml on `main` whose test shards all
 *                                 succeeded (anything else is refused); a file's seconds in a
 *                                 project are its mean over the runs
 *
 * Reads vitest's per-file lines from the job logs through `gh` (needs `gh auth`), writes the file
 * sorted by key and prints the per-shard balance before (each run's own shards) and after (the
 * duration split for the same files). See tools/ci/README.md, "Test shards by duration".
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { FULL_SHARDS } from "./affected.ts";
import {
  averageRuns,
  DURATIONS_FILE,
  durationsFromLog,
  fullMainRunShards,
  packShards,
  parseDurationKey,
  type RunInfo,
  type RunJob,
  shardLoads,
} from "./duration-shards.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const REPO = "capybara-hq/core";

function gh(args: string[]): string {
  return execFileSync("gh", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}

function shardLogs(runId: string): string[] {
  const run = JSON.parse(gh(["api", `repos/${REPO}/actions/runs/${runId}`])) as RunInfo;
  const pages = JSON.parse(
    gh(["api", "--paginate", "--slurp", `repos/${REPO}/actions/runs/${runId}/jobs?per_page=100`]),
  ) as { jobs: RunJob[] }[];
  let shards: RunJob[];
  try {
    shards = fullMainRunShards(
      run,
      pages.flatMap((p) => p.jobs),
      FULL_SHARDS,
    );
  } catch (e) {
    console.error(`run ${runId}: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
  return shards.map((j) =>
    gh(["api", "--allow-escape-sequences", `repos/${REPO}/actions/jobs/${j.id}/logs`]),
  );
}

const args = process.argv.slice(2);
if (args.length === 0 || !args.every((a) => /^\d+$/.test(a))) {
  console.error("usage: pnpm ci:durations <run-id>…  (full push runs of ci.yml on main)");
  process.exit(2);
}
// One entry per run, one log per shard job of that run.
const runs = args.map(shardLogs);

const perRun = runs.map((logs) => logs.map(durationsFromLog));
const durations = averageRuns(perRun);
writeFileSync(`${root}${DURATIONS_FILE}`, `${JSON.stringify(durations, null, 2)}\n`);

const sum = (xs: number[]) => Math.round(xs.reduce((a, b) => a + b, 0));
const files = Object.keys(durations).map(parseDurationKey);
console.log(
  `${DURATIONS_FILE}: ${files.length} files, ${sum(Object.values(durations))} s in total`,
);
perRun.forEach((shards, i) => {
  const loads = shards.map((s) => sum(Object.values(s)));
  console.log(`run ${args[i]}, its shards (s): ${loads.join(" ")} (max ${Math.max(...loads)})`);
});
const n = Math.max(...perRun.map((r) => r.length));
const after = shardLoads(packShards(files, durations, n), durations).map((s) => Math.round(s));
console.log(`by duration, ${n} shards (s): ${after.join(" ")} (max ${Math.max(...after)})`);
