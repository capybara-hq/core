import { describe, expect, it } from "vitest";
import {
  averageRuns,
  durationKey,
  durationsFromLog,
  fullMainRunShards,
  medianSeconds,
  packShards,
  type ShardFile,
  shardLoads,
} from "../src/duration-shards.ts";

const file = (path: string, project = "node"): ShardFile => ({ path, project });

/** Durations of files in the `node` project, written by path. */
function node(byPath: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(byPath).map(([p, s]) => [durationKey("node", p), s]));
}

function keys(shards: ShardFile[][]): string[][] {
  return shards.map((s) => s.map((f) => `${f.project}:${f.path}`));
}

describe("packShards", () => {
  it("puts the longest files first onto the lightest shard", () => {
    const byPath = { a: 10, b: 9, c: 6, d: 5, e: 4, f: 3, g: 2, h: 1 };
    const durations = node(byPath);
    const files = Object.keys(byPath).map((p) => file(p));
    const shards = packShards(files, durations, 3);
    // a(10) | b(9) | c(6); d(5) -> c (11); e(4) -> b (13); f(3) -> a (13); g(2) -> c (13); h -> a
    expect(shards.map((s) => s.map((f) => f.path))).toEqual([
      ["a", "f", "h"],
      ["b", "e"],
      ["c", "d", "g"],
    ]);
    expect(shardLoads(shards, durations)).toEqual([14, 13, 13]);
  });

  it("balances far better than equal file counts when durations are skewed", () => {
    const byPath: Record<string, number> = { slow1: 100, slow2: 100 };
    for (let i = 0; i < 20; i++) byPath[`fast${String(i).padStart(2, "0")}`] = 10;
    const durations = node(byPath);
    const files = Object.keys(byPath).map((p) => file(p));
    const loads = shardLoads(packShards(files, durations, 2), durations);
    expect(Math.max(...loads) - Math.min(...loads)).toBe(0);
  });

  it("weighs a file missing from the durations with the median of the known ones", () => {
    const durations = node({ a: 1, b: 2, c: 30, d: 40, e: 50 });
    expect(medianSeconds(durations)).toBe(30);
    expect(medianSeconds({ a: 1, b: 3 })).toBe(2);
    expect(medianSeconds({})).toBe(1);
    // new(30 as median) ties c on weight; the order is weight, then path.
    const files = ["a", "b", "c", "d", "e", "new"].map((p) => file(p));
    const shards = packShards(files, durations, 2);
    // e(50) | d(40); c(30) -> d (70); new(30) -> e (80); b(2) -> d (72); a(1) -> d (73)
    expect(shards.map((s) => s.map((f) => f.path))).toEqual([
      ["e", "new"],
      ["d", "c", "b", "a"],
    ]);
    expect(shardLoads(shards, durations)).toEqual([80, 73]);
  });

  it("is deterministic whatever order the files arrive in", () => {
    const durations: Record<string, number> = {};
    const files: ShardFile[] = [];
    for (let i = 0; i < 60; i++) {
      const path = `packages/p${i % 7}/test/f${i}.test.ts`;
      const project = i % 3 === 0 ? "kernel-integration" : "node";
      durations[durationKey(project, path)] = (i * 37) % 11; // many ties: the tie-breaks decide
      files.push(file(path, project));
    }
    const first = keys(packShards(files, durations, 10));
    const reversed = keys(packShards([...files].reverse(), durations, 10));
    const shuffled = keys(
      packShards(
        [...files].sort((a, b) => (a.path.length % 5) - (b.path.length % 5)),
        durations,
        10,
      ),
    );
    expect(reversed).toEqual(first);
    expect(shuffled).toEqual(first);
  });

  it("assigns every file to exactly one shard and covers all files", () => {
    const durations: Record<string, number> = {};
    const files: ShardFile[] = [];
    for (let i = 0; i < 97; i++) {
      const path = `t/${i}.test.ts`;
      if (i % 4 !== 0) durations[durationKey("node", path)] = (i % 13) + 0.5;
      files.push(file(path));
    }
    // the same path in two projects is two runs of it: both get placed
    files.push(file("t/1.test.ts", "kernel-unit"));
    for (const total of [1, 2, 3, 10, 98, 120]) {
      const shards = packShards(files, durations, total);
      expect(shards).toHaveLength(total);
      const placed = keys(shards).flat();
      expect(new Set(placed).size).toBe(placed.length);
      expect([...placed].sort()).toEqual(keys([files]).flat().sort());
    }
  });

  it("weighs a file run by two projects per project, so its time is not counted twice", () => {
    const durations = {
      [durationKey("node", "shared.test.ts")]: 10,
      [durationKey("kernel-unit", "shared.test.ts")]: 2,
      [durationKey("node", "other.test.ts")]: 8,
    };
    const files = [file("shared.test.ts"), file("shared.test.ts", "kernel-unit")];
    files.push(file("other.test.ts"));
    const shards = packShards(files, durations, 2);
    expect(keys(shards)).toEqual([
      ["node:shared.test.ts"],
      ["node:other.test.ts", "kernel-unit:shared.test.ts"],
    ]);
    expect(shardLoads(shards, durations)).toEqual([10, 10]);
  });

  it("rejects an invalid shard total", () => {
    expect(() => packShards([file("a")], {}, 0)).toThrow(/shard total/);
    expect(() => packShards([file("a")], {}, 1.5)).toThrow(/shard total/);
  });
});

describe("durationsFromLog", () => {
  const esc = "\u001b";
  const log = [
    "2026-12-18T04:49:20.0000000Z Run pnpm exec vitest run --passWithNoTests --shard=1/10",
    `2026-12-18T04:49:28.3824911Z  ${esc}[32m✓${esc}[39m ${esc}[30m${esc}[45m design ${esc}[49m${esc}[39m packages/design/test/table.test.tsx ${esc}[2m(${esc}[22m${esc}[2m50 tests${esc}[22m${esc}[2m)${esc}[22m${esc}[32m 1244${esc}[2mms${esc}[22m${esc}[39m`,
    "2026-12-18T04:49:29.6800229Z  ✓  kernel-integration  packages/kernel/test/a b/x.test.ts (12 tests | 2 skipped) 61003ms",
    "2026-12-18T04:49:29.7000000Z  ✓  node  packages/device/test/fast.test.ts (3 tests) 4ms",
    "2026-12-18T04:51:21.7445149Z  ↓  kernel-container  packages/kernel/test/catalog/claude-live.test.ts (1 test | 1 skipped)",
    "2026-12-18T04:51:22.0000000Z  ❯  node  packages/sdk/test/broken.test.ts (4 tests | 1 failed) 2500ms",
    '2026-12-18T04:51:23.0000000Z {"level":30,"msg":"✓ not a file line (1 test) 5ms"}',
    "2026-12-18T04:59:28.6793434Z  Test Files  189 passed | 2 skipped (191)",
  ].join("\n");

  it("reads seconds per repo-relative file from vitest's per-file lines", () => {
    expect(durationsFromLog(log)).toEqual({
      "design:packages/design/test/table.test.tsx": 1.2,
      "kernel-integration:packages/kernel/test/a b/x.test.ts": 61,
      "node:packages/device/test/fast.test.ts": 0.1,
      "kernel-container:packages/kernel/test/catalog/claude-live.test.ts": 0.1,
      "node:packages/sdk/test/broken.test.ts": 2.5,
    });
  });

  it("keeps one entry per project for a file two projects ran, never their sum", () => {
    const twice = [
      "2026-12-18T04:49:29.0000000Z  ✓  node  packages/x/test/shared.test.ts (3 tests) 4000ms",
      "2026-12-18T04:49:30.0000000Z  ✓  kernel-unit  packages/x/test/shared.test.ts (3 tests) 1000ms",
    ].join("\n");
    const d = durationsFromLog(twice);
    expect(d).toEqual({
      "node:packages/x/test/shared.test.ts": 4,
      "kernel-unit:packages/x/test/shared.test.ts": 1,
    });
    expect(Object.values(d).reduce((a, b) => a + b, 0)).toBe(5);
  });
});

describe("averageRuns", () => {
  it("averages each file and project over the runs that ran it", () => {
    const runA = [{ "node:b.test.ts": 10, "node:a.test.ts": 1 }, { "web:b.test.ts": 2 }];
    const runB = [{ "node:b.test.ts": 4 }, { "node:c.test.ts": 0.25 }];
    const merged = averageRuns([runA, runB]);
    expect(merged).toEqual({
      "node:a.test.ts": 1,
      "node:b.test.ts": 7,
      "node:c.test.ts": 0.3,
      "web:b.test.ts": 2,
    });
    expect(Object.keys(merged)).toEqual([
      "node:a.test.ts",
      "node:b.test.ts",
      "node:c.test.ts",
      "web:b.test.ts",
    ]);
  });
});

describe("fullMainRunShards", () => {
  const run = { event: "push", head_branch: "main", path: ".github/workflows/ci.yml" };
  const shardJobs = (n: number, total = n) =>
    Array.from({ length: n }, (_, i) => ({
      id: 100 + i,
      name: `test (${i + 1}/${total})`,
      conclusion: "success" as string | null,
    }));
  const other = { id: 1, name: "ci", conclusion: "success" };

  it("returns the shard jobs of a full push run on main in shard order", () => {
    const jobs = [other, ...shardJobs(10).reverse()];
    expect(fullMainRunShards(run, jobs, 10).map((j) => j.name)).toEqual(
      Array.from({ length: 10 }, (_, i) => `test (${i + 1}/10)`),
    );
  });

  it("refuses a pull request run, a dispatch and another branch", () => {
    expect(() => fullMainRunShards({ ...run, event: "pull_request" }, shardJobs(10), 10)).toThrow(
      /push run on main.*pull_request/,
    );
    expect(() =>
      fullMainRunShards({ ...run, event: "workflow_dispatch" }, shardJobs(10), 10),
    ).toThrow(/push run on main/);
    expect(() => fullMainRunShards({ ...run, head_branch: "fix/x" }, shardJobs(10), 10)).toThrow(
      /push run on main.*fix\/x/,
    );
  });

  it("refuses another workflow", () => {
    const isolation = { ...run, path: ".github/workflows/isolation-load.yml" };
    expect(() => fullMainRunShards(isolation, shardJobs(10), 10)).toThrow(/ci\.yml/);
  });

  it("refuses a partial run: fewer shards, missing or failed shards", () => {
    expect(() => fullMainRunShards(run, shardJobs(1), 10)).toThrow(/10 test shards.*1\/1/);
    expect(() => fullMainRunShards(run, shardJobs(9, 10), 10)).toThrow(/missing.*10\/10/);
    const failed = shardJobs(10);
    (failed[3] as { conclusion: string | null }).conclusion = "failure";
    (failed[6] as { conclusion: string | null }).conclusion = null;
    expect(() => fullMainRunShards(run, failed, 10)).toThrow(
      /test \(4\/10\): failure, test \(7\/10\): running/,
    );
    expect(() => fullMainRunShards(run, [other], 10)).toThrow(/no "test \(i\/n\)" jobs/);
  });
});
