import { describe, expect, it } from "vitest";
import {
  averageRuns,
  durationsFromLog,
  medianSeconds,
  packShards,
  type ShardFile,
  shardLoads,
} from "../src/duration-shards.ts";

const file = (path: string, project = "node"): ShardFile => ({ path, project });

function keys(shards: ShardFile[][]): string[][] {
  return shards.map((s) => s.map((f) => `${f.project}:${f.path}`));
}

describe("packShards", () => {
  it("puts the longest files first onto the lightest shard", () => {
    const durations = { a: 10, b: 9, c: 6, d: 5, e: 4, f: 3, g: 2, h: 1 };
    const files = Object.keys(durations).map((p) => file(p));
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
    const durations: Record<string, number> = { slow1: 100, slow2: 100 };
    for (let i = 0; i < 20; i++) durations[`fast${String(i).padStart(2, "0")}`] = 10;
    const files = Object.keys(durations).map((p) => file(p));
    const loads = shardLoads(packShards(files, durations, 2), durations);
    expect(Math.max(...loads) - Math.min(...loads)).toBe(0);
  });

  it("weighs a file missing from the durations with the median of the known ones", () => {
    const durations = { a: 1, b: 2, c: 30, d: 40, e: 50 };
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
      durations[path] = (i * 37) % 11; // many equal weights: the tie-breaks decide
      files.push(file(path, i % 3 === 0 ? "kernel-integration" : "node"));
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
      if (i % 4 !== 0) durations[path] = (i % 13) + 0.5;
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
      "packages/design/test/table.test.tsx": 1.2,
      "packages/kernel/test/a b/x.test.ts": 61,
      "packages/device/test/fast.test.ts": 0.1,
      "packages/kernel/test/catalog/claude-live.test.ts": 0.1,
      "packages/sdk/test/broken.test.ts": 2.5,
    });
  });
});

describe("averageRuns", () => {
  it("sums a file's shards within a run, then averages over the runs that ran it", () => {
    const runA = [{ "b.test.ts": 10, "a.test.ts": 1 }, { "b.test.ts": 2 }];
    const runB = [{ "b.test.ts": 4 }, { "c.test.ts": 0.25 }];
    const merged = averageRuns([runA, runB]);
    expect(merged).toEqual({ "a.test.ts": 1, "b.test.ts": 8, "c.test.ts": 0.3 });
    expect(Object.keys(merged)).toEqual(["a.test.ts", "b.test.ts", "c.test.ts"]);
  });
});
