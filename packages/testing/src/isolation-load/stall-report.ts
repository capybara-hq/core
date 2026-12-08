import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SchedRow } from "./sched-sampler.js";
import { analyzeStalls, type CpuProfile, parseNvp, renderStallMarkdown } from "./stall-analysis.js";
import type { StallRecord } from "./stall-recorder.js";

async function optional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * Reads the stall recorder's files of isolated replica 0 under `outDir/stall` and its log (the
 * trace-gc-nvp lines), and writes `stall-analysis.json` and `stall-report.md` next to them.
 * A missing profile, sampler file or log is reported as absent, not as zero.
 */
export async function writeStallReport(outDir: string, heavyCalls: number): Promise<void> {
  const directory = join(outDir, "stall");
  const record = JSON.parse(
    await readFile(join(directory, "stall-heavy.json"), "utf8"),
  ) as StallRecord;
  const profileText = await optional(join(directory, "stall-heavy.cpuprofile"));
  const schedText = await optional(join(directory, "stall-sched.jsonl"));
  const logText = await optional(join(outDir, "logs", "kernel-isolated-0.log"));
  const analysis = analyzeStalls({
    record,
    ...(profileText && { profile: JSON.parse(profileText) as CpuProfile }),
    ...(schedText && {
      scheduler: schedText
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => JSON.parse(line) as SchedRow),
    }),
    ...(logText && { nvp: parseNvp(logText) }),
  });
  await writeFile(join(directory, "stall-analysis.json"), JSON.stringify({ heavyCalls, analysis }));
  await writeFile(
    join(directory, "stall-report.md"),
    `${renderStallMarkdown(analysis, heavyCalls)}\nHeavy calls on replica 0: ${heavyCalls}. Sampler: ${record.sampler}${schedText ? "" : " (no rows)"}; trace-gc-nvp lines: ${logText ? parseNvp(logText).length : "no log"}.\n`,
  );
}
