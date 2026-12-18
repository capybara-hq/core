/**
 * Splits test files into CI shards by measured duration, not by file count.
 *
 * Vitest's own `--shard` cuts the hash-sorted file list into equal counts, so the shard that draws
 * the slow kernel files ran twice as long as the lightest one. Here each file weighs its seconds
 * from `tools/ci/test-durations.json` (measured on a full `main` run of ci.yml), and the files go,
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

/** Seconds per repo-relative test file path. */
export type Durations = Readonly<Record<string, number>>;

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

function weigher(durations: Durations): (path: string) => number {
  const median = medianSeconds(durations);
  return (path) => {
    const d = Object.hasOwn(durations, path) ? durations[path] : undefined;
    return typeof d === "number" && Number.isFinite(d) ? d : median;
  };
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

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
    .map((f) => ({ f, w: weight(f.path) }))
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
  return shards.map((s) => s.reduce((sum, f) => sum + weight(f.path), 0));
}

/**
 * Merges measurements: `runs[r][s]` is shard `s` of run `r`. A file's seconds are the mean over
 * the runs that ran it (its shards summed within a run, in case two projects run it), rounded to
 * 0.1 s; the result is sorted by path.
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
// Skipped files (↓) print no duration.
const FILE_LINE =
  /^\s*[✓❯×↓]\s+(?:\S+\s+)?(\S.*?\.test\.[cm]?[jt]sx?) \(\d+ tests?[^)]*\)(?: (\d+)ms)?\s*$/;

/**
 * Seconds per file from the log of a vitest run with the default reporter (the CI `test` jobs).
 * The time is the file's own run time as vitest prints it (hooks and tests, not module import);
 * rounded to 0.1 s, at least 0.1 s so a skipped file still counts.
 */
export function durationsFromLog(log: string): Record<string, number> {
  const ms: Record<string, number> = {};
  for (const raw of log.split("\n")) {
    const line = raw.replace(ANSI, "").replace(TIMESTAMP, "").trimEnd();
    const m = FILE_LINE.exec(line);
    if (!m) continue;
    const path = m[1] as string;
    ms[path] = (ms[path] ?? 0) + Number(m[2] ?? 0);
  }
  return Object.fromEntries(
    Object.entries(ms).map(([p, v]) => [p, Math.max(0.1, Math.round(v / 100) / 10)]),
  );
}
