import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { CapacityConfig } from "@capybara-hq/kernel";
import { parseDuration } from "./profile.js";
import { profileNamed } from "./profiles/index.js";
import { renderMarkdown } from "./report.js";
import { runIsolationLoad } from "./run.js";

const USAGE = `Usage: pnpm --filter @capybara-hq/testing isolation-load [options]

  --profile <name>    ci (default) or full
  --duration <time>   steady duration per arm, e.g. 60s or 5m (default: the profile's)
  --warmup <time>     warm-up per arm (default: the profile's)
  --cold-bursts <n>   cold-grant bursts per arm (default: the profile's)
  --out <dir>         report directory (default: a new directory under the system temp dir)
  --seed <n>          schedule seed (default 1)
  --control-only      run only the in-process arm (hosts without the isolation profile)
  --split-heavy-upstream  route heavy connector calls to a separate fake MCP process
  --diagnostics       collect per-call and shared resource diagnostics
  --heavy-rate <n>    offer heavy connector calls at n per second (open loop, evenly spaced; the
                      profile's heavy concurrency becomes the in-flight cap) instead of the closed loop
  --stall             record and attribute isolated replica 0's heavy-phase stalls (CPU profile,
                      GC, timer gaps, scheduler samples) into <out>/stall
  --capacity <json>   extensionHost.capacity of the isolated arm, e.g. '{"preset":"large"}' or
                      '{"callsPerLane":16,"servingLanes":8}' (default: none, the standard preset)

Exit status: 0 when the run completed or was skipped (budget misses are advisory), 1 when the
harness failed to produce data, 2 on a usage error. See src/isolation-load/README.md.`;

interface CliOptions {
  profile: ReturnType<typeof profileNamed>;
  out?: string;
  durationMs?: number;
  warmupMs?: number;
  coldBursts?: number;
  seed?: number;
  controlOnly: boolean;
  splitHeavyUpstream: boolean;
  diagnostics?: boolean;
  heavyRate?: number;
  stall?: boolean;
  capacity?: CapacityConfig;
}

/** Parses the arguments; throws on a usage error, returns undefined for --help. */
export function parseCli(argv: string[]): CliOptions | undefined {
  const { values } = parseArgs({
    args: argv[0] === "--" ? argv.slice(1) : argv,
    options: {
      profile: { type: "string", default: "ci" },
      duration: { type: "string" },
      warmup: { type: "string" },
      "cold-bursts": { type: "string" },
      out: { type: "string" },
      seed: { type: "string" },
      "control-only": { type: "boolean", default: false },
      "split-heavy-upstream": { type: "boolean", default: false },
      diagnostics: { type: "boolean", default: false },
      "heavy-rate": { type: "string" },
      stall: { type: "boolean", default: false },
      capacity: { type: "string" },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) return undefined;
  const coldBursts =
    values["cold-bursts"] === undefined ? undefined : Number(values["cold-bursts"]);
  if (coldBursts !== undefined && (!Number.isInteger(coldBursts) || coldBursts < 1)) {
    throw new Error("--cold-bursts must be a positive integer");
  }
  const seed = values.seed === undefined ? undefined : Number(values.seed);
  if (seed !== undefined && !Number.isInteger(seed)) throw new Error("--seed must be an integer");
  const heavyRate = values["heavy-rate"] === undefined ? undefined : Number(values["heavy-rate"]);
  if (heavyRate !== undefined && !(Number.isFinite(heavyRate) && heavyRate > 0)) {
    throw new Error("--heavy-rate must be a positive number");
  }
  let capacity: CapacityConfig | undefined;
  if (values.capacity !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(values.capacity);
    } catch {
      throw new Error("--capacity must be a JSON object");
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("--capacity must be a JSON object");
    }
    capacity = parsed as CapacityConfig;
  }
  return {
    profile: profileNamed(values.profile),
    controlOnly: values["control-only"],
    splitHeavyUpstream: values["split-heavy-upstream"],
    ...(values.diagnostics && { diagnostics: true }),
    ...(values.stall && { stall: true }),
    ...(heavyRate !== undefined && { heavyRate }),
    ...(values.out !== undefined && { out: values.out }),
    ...(values.duration !== undefined && { durationMs: parseDuration(values.duration) }),
    ...(values.warmup !== undefined && { warmupMs: parseDuration(values.warmup) }),
    ...(coldBursts !== undefined && { coldBursts }),
    ...(seed !== undefined && { seed }),
    ...(capacity !== undefined && { capacity }),
  };
}

/** Runs the CLI and returns its exit status. */
export async function main(argv: string[]): Promise<number> {
  let cli: CliOptions | undefined;
  try {
    cli = parseCli(argv);
  } catch (error) {
    console.error(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    return 2;
  }
  if (!cli) {
    console.log(USAGE);
    return 0;
  }
  const { profile, out, ...run } = cli;
  const outDir = resolve(out ?? join(tmpdir(), `isolation-load-${profile.name}-${Date.now()}`));
  try {
    const { report, broken } = await runIsolationLoad({
      profile,
      outDir,
      ...run,
      log: (line) => console.error(`[isolation-load] ${line}`),
    });
    console.log(renderMarkdown(report));
    console.error(`[isolation-load] Report written to ${outDir}`);
    if (broken) {
      console.error(`[isolation-load] The harness produced no usable data: ${broken}`);
      return 1;
    }
    return 0;
  } catch (error) {
    console.error(
      `[isolation-load] The harness failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
    );
    console.error(`[isolation-load] Logs and partial output: ${outDir}`);
    return 1;
  }
}
