// Splits the visual spec files into CI shards by measured duration, not by test count.
//
//   node visual/shard.mjs 1/2                    prints shard 1 of 2: its spec files, one per line
//   node visual/shard.mjs --update <report.json>…  rewrites visual/durations.json from Playwright
//                                                  JSON reports (one per shard of a full run)
//
// Why: Playwright's `--shard` cuts the test list by count in file order, which leaves one shard
// carrying the slowest specs (responsive, fidelity, catalog). Here each file weighs its seconds in
// visual/durations.json (measured in the pinned Playwright container on CI, summing all projects a
// file runs in), and files go heaviest first to the shard with the least time so far (longest
// processing time first; ties by name, so every job computes the same split). A file missing from
// durations.json weighs the median, so a new spec runs at once; stale entries are ignored. Refresh
// the file when timings drift: download the `visual-durations-*` artifacts from a full CI run and
// pass their `visual-report.json` files to `--update`.
//
// Plain Node (no dependencies, no type stripping), so CI runs it before anything is built.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const visualDir = dirname(fileURLToPath(import.meta.url));
const durationsFile = join(visualDir, "durations.json");

/** The spec files the shards share (every `*.spec.ts` in visual/). */
export function specFiles(dir = visualDir) {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".spec.ts"))
    .sort();
}

/**
 * Assigns `files` to `total` shards by `durations` (seconds per file name); returns one sorted
 * list per shard. Unknown files weigh the median of the known ones (1 when none is known).
 */
export function assignShards(files, durations, total) {
  if (!Number.isInteger(total) || total < 1) throw new Error(`invalid shard total ${total}`);
  const known = files
    .map((f) => durations[f])
    .filter((d) => typeof d === "number")
    .sort((a, b) => a - b);
  const median = known.length === 0 ? 1 : known[Math.floor(known.length / 2)];
  const weight = (f) => (typeof durations[f] === "number" ? durations[f] : median);
  const order = [...files].sort((a, b) => weight(b) - weight(a) || a.localeCompare(b));
  const shards = Array.from({ length: total }, () => ({ files: [], time: 0 }));
  for (const f of order) {
    // the first shard with the least time: deterministic
    let target = shards[0];
    for (const s of shards) if (s.time < target.time) target = s;
    target.files.push(f);
    target.time += weight(f);
  }
  return shards.map((s) => s.files.sort());
}

/** Seconds per spec file in Playwright JSON reports (every result across projects, summed). */
export function durationsFromReports(reports) {
  const ms = {};
  const walk = (suite, file) => {
    const name = (suite.file ?? file)?.split("/").pop();
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests ?? []) {
        for (const r of test.results ?? []) ms[name] = (ms[name] ?? 0) + (r.duration ?? 0);
      }
    }
    for (const child of suite.suites ?? []) walk(child, name);
  };
  for (const report of reports) for (const suite of report.suites ?? []) walk(suite, undefined);
  return Object.fromEntries(
    Object.entries(ms)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([f, v]) => [f, Math.max(1, Math.round(v / 1000))]),
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [arg, ...rest] = process.argv.slice(2);
  if (arg === "--update") {
    if (rest.length === 0) throw new Error("--update needs at least one Playwright JSON report");
    const reports = rest.map((f) => JSON.parse(readFileSync(f, "utf8")));
    writeFileSync(durationsFile, `${JSON.stringify(durationsFromReports(reports), null, 2)}\n`);
  } else {
    const m = /^(\d+)\/(\d+)$/.exec(arg ?? "");
    if (m === null) throw new Error("usage: shard.mjs <current>/<total> | --update <report>…");
    const [current, total] = [Number(m[1]), Number(m[2])];
    if (current < 1 || current > total) throw new Error(`no shard ${arg}`);
    const durations = JSON.parse(readFileSync(durationsFile, "utf8"));
    const files = assignShards(specFiles(), durations, total)[current - 1];
    // An empty list would make `playwright test` run every file: refuse instead.
    if (files.length === 0) throw new Error(`shard ${arg} has no spec files: use fewer shards`);
    // Paths as Playwright filters (regular expressions on the file path): `visual/<name>` matches
    // only that file, even when another file's name ends with it.
    console.log(files.map((f) => `visual/${f}`).join("\n"));
  }
}
