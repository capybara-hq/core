/**
 * The root vitest sequencer (`test.sequence.sequencer` in vitest.config.ts). Vitest hands the root
 * sequencer's `shard()` the files of every project at once, so `--shard=i/n` cuts the whole run by
 * measured duration (`duration-shards.ts`, `tools/ci/test-durations.json`) instead of by file
 * count. `sort()` stays vitest's default. Without `--shard` nothing here runs.
 */
import { readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import { DURATIONS_FILE, type Durations, packShards } from "./duration-shards.ts";

export class DurationSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { root, shard } = this.ctx.config;
    if (!shard) return files;
    const durations = JSON.parse(readFileSync(join(root, DURATIONS_FILE), "utf8")) as Durations;
    const entries = files.map((spec) => ({
      spec,
      path: relative(root, spec.moduleId).split(sep).join("/"),
      project: spec.project.name,
    }));
    const shards = packShards(entries, durations, shard.count);
    return (shards[shard.index - 1] ?? []).map((e) => e.spec);
  }
}
