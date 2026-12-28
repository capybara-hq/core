/**
 * Splits test files into CI shards by measured duration, not by file count.
 *
 * Vitest's own `--shard` cuts the hash-sorted file list into equal counts, so the shard that draws
 * the slow kernel files ran twice as long as the lightest one. Here each file weighs its seconds
 * in its project (`durationKey`) from `tools/ci/test-durations.json` (measured on full push runs
 * of ci.yml on `main`), and the files go,
 * heaviest first, to the shard with the least time so far (longest processing time first; ties
 * by path, then project, then the lowest shard index, so every job computes the same split). A
 * file missing from the durations weighs their median, so a new test runs at once; stale entries
 * are ignored. The sequencer (`duration-sequencer.ts`) applies it; `test-durations.ts` refreshes
 * the file. Same idea as `apps/web/e2e/shard.mjs` for the e2e specs.
 */

/** The durations file, relative to the repository root (vitest's `root`). */
export const DURATIONS_FILE = "tools/ci/test-durations.json";

/** One test file as vitest runs it: a path can run in more than one project. */
export interface ShardFile {
  /** Repo-relative path with forward slashes. */
  path: string;
  project: string;
}

/**
 * Seconds per test file run, keyed by {@link durationKey}: the unit vitest shards is a file in one
 * project, so a file two projects run has two entries and is never counted twice.
 */
export type Durations = Readonly<Record<string, number>>;

/** The durations key of a file in a project: `<project>:<repo-relative path>`. */
export function durationKey(project: string, path: string): string {
  return `${project}:${path}`;
}

/** The file and project of a durations key. */
export function parseDurationKey(key: string): ShardFile {
  const at = key.indexOf(":");
  return { project: key.slice(0, at), path: key.slice(at + 1) };
}

/** The median of the known durations (1 when none is known). */
export function medianSeconds(durations: Durations): number {
  const values = Object.values(durations)
    .filter((d) => typeof d === "number" && Number.isFinite(d))
    .sort((a, b) => a - b);
  if (values.length === 0) return 1;
  const mid = Math.floor(values.length / 2);
  const upper = values[mid] as number;
  return values.length % 2 === 1 ? upper : ((values[mid - 1] as number) + upper) / 2;
}

function weigher(durations: Durations): (f: ShardFile) => number {
  const median = medianSeconds(durations);
  return (f) => {
    const key = durationKey(f.project, f.path);
    const d = Object.hasOwn(durations, key) ? durations[key] : undefined;
    return typeof d === "number" && Number.isFinite(d) ? d : median;
  };
}

function compare(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Assigns `files` to `total` shards (index 0 is shard 1). Every file lands in exactly one shard;
 * the result depends only on the set of files, not on the order they arrive in.
 */
export function packShards<T extends ShardFile>(
  files: readonly T[],
  durations: Durations,
  total: number,
): T[][] {
  if (!Number.isInteger(total) || total < 1) throw new Error(`invalid shard total ${total}`);
  const weight = weigher(durations);
  const order = files
    .map((f) => ({ f, w: weight(f) }))
    .sort((a, b) => b.w - a.w || compare(a.f.path, b.f.path) || compare(a.f.project, b.f.project));
  const shards = Array.from({ length: total }, () => ({ files: [] as T[], time: 0 }));
  for (const { f, w } of order) {
    let target = shards[0] as (typeof shards)[number];
    for (const s of shards) if (s.time < target.time) target = s;
    target.files.push(f);
    target.time += w;
  }
  return shards.map((s) => s.files);
}

/** Summed weight per shard (unknown files at the median), for reports and tests. */
export function shardLoads(shards: readonly (readonly ShardFile[])[], durations: Durations) {
  const weight = weigher(durations);
  return shards.map((s) => s.reduce((sum, f) => sum + weight(f), 0));
}

/**
 * Merges measurements: `runs[r][s]` is shard `s` of run `r`. A key's seconds are the mean over the
 * runs that ran it, rounded to 0.1 s; the result is sorted by key.
 */
export function averageRuns(runs: readonly (readonly Durations[])[]): Record<string, number> {
  const total: Record<string, number> = {};
  const count: Record<string, number> = {};
  for (const run of runs) {
    const inRun: Record<string, number> = {};
    for (const shard of run) {
      for (const [path, s] of Object.entries(shard)) inRun[path] = (inRun[path] ?? 0) + s;
    }
    for (const [path, s] of Object.entries(inRun)) {
      total[path] = (total[path] ?? 0) + s;
      count[path] = (count[path] ?? 0) + 1;
    }
  }
  return Object.fromEntries(
    Object.keys(total)
      .sort(compare)
      .map((p) => [p, Math.round(((total[p] as number) / (count[p] as number)) * 10) / 10]),
  );
}

// "<timestamp> " prefix of GitHub Actions log lines.
const TIMESTAMP = /^\d{4}-\d\d-\d\dT[\d:.]+Z ?/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: matches the ANSI escape character.
const ANSI = /\u001b\[[0-9;]*m/g;
// Vitest's default reporter, one line per file: `✓  project  path (N tests | M skipped) 1234ms`.
// Skipped files (↓) print no duration; without projects there is no project label.
const FILE_LINE =
  /^\s*[✓❯×↓]\s+(?:(\S+)\s+)?(\S.*?\.test\.[cm]?[jt]sx?) \(\d+ tests?[^)]*\)(?: (\d+)ms)?\s*$/;

/**
 * Seconds per file and project ({@link durationKey}) from the log of a vitest run with the default reporter (the CI `test` jobs).
 * The time is the file's own run time as vitest prints it (hooks and tests, not module import);
 * rounded to 0.1 s, at least 0.1 s so a skipped file still counts.
 */
export function durationsFromLog(log: string): Record<string, number> {
  const ms: Record<string, number> = {};
  for (const raw of log.split("\n")) {
    const line = raw.replace(ANSI, "").replace(TIMESTAMP, "").trimEnd();
    const m = FILE_LINE.exec(line);
    if (!m) continue;
    const key = durationKey(m[1] ?? "", m[2] as string);
    ms[key] = (ms[key] ?? 0) + Number(m[3] ?? 0);
  }
  return Object.fromEntries(
    Object.entries(ms).map(([p, v]) => [p, Math.max(0.1, Math.round(v / 100) / 10)]),
  );
}

/** What `pnpm ci:durations` reads of a workflow run (`GET /repos/…/actions/runs/<id>`). */
export interface RunInfo {
  event: string;
  head_branch: string | null;
  path: string;
}

/** What it reads of a job of that run. */
export interface RunJob {
  id: number;
  name: string;
  conclusion: string | null;
}

const SHARD_JOB = /^test \((\d+)\/(\d+)\)$/;

/**
 * The `test (i/n)` jobs of `run` in shard order, if it is a full push run of ci.yml on `main`
 * whose every shard succeeded (n = `fullShards`); throws otherwise. A PR run tests only the
 * affected directories, so its file times would replace the full set with a part.
 */
export function fullMainRunShards(
  run: RunInfo,
  jobs: readonly RunJob[],
  fullShards: number,
): RunJob[] {
  if (!run.path.endsWith(".github/workflows/ci.yml")) {
    throw new Error(`not a run of .github/workflows/ci.yml but of ${run.path}`);
  }
  if (run.event !== "push" || run.head_branch !== "main") {
    throw new Error(
      `use a push run on main; this one is a ${run.event} run on ${run.head_branch ?? "no branch"}`,
    );
  }
  const shards = jobs
    .map((j) => ({ j, m: SHARD_JOB.exec(j.name) }))
    .filter((x): x is { j: RunJob; m: RegExpExecArray } => x.m !== null)
    .map(({ j, m }) => ({ j, index: Number(m[1]), total: Number(m[2]) }))
    .sort((a, b) => a.index - b.index);
  if (shards.length === 0) throw new Error('the run has no "test (i/n)" jobs');
  const wrongTotal = shards.find((s) => s.total !== fullShards);
  if (wrongTotal) {
    throw new Error(
      `a full run has ${fullShards} test shards, this one ran ${wrongTotal.j.name}: not a full run`,
    );
  }
  const missing = Array.from({ length: fullShards }, (_, i) => i + 1)
    .filter((i) => shards.filter((s) => s.index === i).length !== 1)
    .map((i) => `test (${i}/${fullShards})`);
  if (missing.length > 0) throw new Error(`missing or repeated shard jobs: ${missing.join(", ")}`);
  const failed = shards.filter((s) => s.j.conclusion !== "success");
  if (failed.length > 0) {
    const names = failed.map((s) => `${s.j.name}: ${s.j.conclusion ?? "running"}`).join(", ");
    throw new Error(`use a green run; these test jobs did not succeed: ${names}`);
  }
  return shards.map((s) => s.j);
}
