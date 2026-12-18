import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// @ts-expect-error the script is plain ESM without types
import { assignShards, durationsFromReports, specFiles } from "../visual/shard.mjs";

type Assign = (files: string[], durations: Record<string, number>, total: number) => string[][];
const assign = assignShards as Assign;
const sum = (files: string[], d: Record<string, number>) =>
  files.reduce((t, f) => t + (d[f] ?? 0), 0);

describe("visual shards by duration", () => {
  it("puts the heaviest file first on the emptiest shard, so the times even out", () => {
    const d = {
      "a.spec.ts": 500,
      "b.spec.ts": 220,
      "c.spec.ts": 150,
      "d.spec.ts": 100,
      "e.spec.ts": 30,
    };
    const shards = assign(Object.keys(d), d, 2);
    expect(shards).toEqual([["a.spec.ts"], ["b.spec.ts", "c.spec.ts", "d.spec.ts", "e.spec.ts"]]);
    expect(shards.map((s) => sum(s, d))).toEqual([500, 500]);
  });

  it("gives every visual spec file exactly one shard, balanced and deterministic", () => {
    const files = specFiles() as string[];
    const d = JSON.parse(
      readFileSync(new URL("../visual/durations.json", import.meta.url), "utf8"),
    ) as Record<string, number>;
    const shards = assign(files, d, 2);
    expect(shards.flat().sort()).toEqual(files);
    expect(assign([...files].reverse(), d, 2)).toEqual(shards);
    expect(shards).toHaveLength(2);
    const [a = 0, b = 0] = shards.map((s) => sum(s, d));
    expect(Math.abs(a - b)).toBeLessThanOrEqual(10);
  });

  it("weighs a file without a measurement as the median", () => {
    const d = { "a.spec.ts": 10, "b.spec.ts": 20, "c.spec.ts": 90 };
    expect(assign(["a.spec.ts", "b.spec.ts", "c.spec.ts", "new.spec.ts"], d, 2)).toEqual([
      ["c.spec.ts"],
      ["a.spec.ts", "b.spec.ts", "new.spec.ts"],
    ]);
  });

  it("sums a JSON report's results per file across projects in seconds", () => {
    const report = {
      suites: [
        {
          file: "composer-editor.interaction.spec.ts",
          specs: [
            {
              tests: [
                { projectName: "chromium", results: [{ duration: 1400 }] },
                { projectName: "webkit", results: [{ duration: 2200 }] },
              ],
            },
          ],
        },
        {
          file: "responsive.spec.ts",
          suites: [{ specs: [{ tests: [{ results: [{ duration: 3100 }] }] }] }],
        },
      ],
    };
    expect(durationsFromReports([report])).toEqual({
      "composer-editor.interaction.spec.ts": 4,
      "responsive.spec.ts": 3,
    });
  });
});
