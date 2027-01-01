import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { CapacityConfig } from "@capybara-hq/kernel";
import { runCapacity } from "./capacity.js";
import { renderCapacityMarkdown } from "./capacity-report.js";
import { parseEnvFile } from "./environment.js";
import { isMix, MIX_NAMES, type Mix } from "./load-model.js";
import { parseDuration } from "./profile.js";
import { profileNamed } from "./profiles/index.js";
import type { RampConfig } from "./ramp.js";
import { renderMarkdown } from "./report.js";
import { runIsolationLoad } from "./run.js";

const USAGE = `Usage: pnpm --filter @capybara-hq/testing isolation-load [options]

  --profile <name>    ci (default), smoke (correctness only), capacity or scale
  --baseline <path>   capacity-report.json for scale, with replica aliases in CAPYBARA_SCALE_AGENTS
  --duration <time>   steady duration per arm, e.g. 60s or 5m (default: the profile's)
  --warmup <time>     warm-up per arm (default: the profile's)
  --cold-bursts <n>   cold-grant bursts per arm (default: the profile's)
  --out <dir>         report directory (default: a new directory under the system temp dir)
  --seed <n>          schedule seed (default 1)
  --control-only      run only the in-process arm (hosts without the isolation profile)
  --split-heavy-upstream  route heavy connector calls to a separate fake MCP process
  --spans             add connector subspans to diagnostics (ci only)
  --diagnostics       collect per-call and shared resource diagnostics
  --heavy-rate <n>    offer heavy connector calls at n per second (open loop, evenly spaced; the
                      profile's heavy concurrency becomes the in-flight cap) instead of the closed loop;
                      with capacity, the fairness phase's demand (default the profile's 50/s)
  --stall             record and attribute isolated replica 0's heavy-phase stalls (CPU profile,
                      GC, timer gaps, scheduler samples) into <out>/stall
  --capacity <json>   extensionHost.capacity of both arms, e.g. '{"preset":"large"}' or
                      '{"callsPerLane":16,"servingLanes":8}' (default: standard lane class)
  --reference-host    a run on a deployment host (e.g. prod): test containers only on the dedicated
                      dockerd named by DOCKER_HOST, no CAPYBARA_TEST_*_URL, an empty dedicated
                      isolation Engine and state directory; anything else refuses to start
  --prod-env <file>   the deployment's env file (KEY=VALUE): its CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR
                      (or legacy _SOCKET) and _STATE_DIRECTORY are refused as the harness's own

Ramp profiles (capacity):
  --mixes <list>      comma-separated mixes to run (reference, model-heavy, channel-heavy,
                      connector-heavy; default: all), to split a long run into windows
  --start-members <n> members of the first step (default 500)
  --growth <x>        members factor per step (default 1.25)
  --max-steps <n>     steps at most, bisection included (default 12)
  --steady <time>     steady window per step (default 5m)
  --burst <time>      burst window per step (default 1m)
  --no-bisect         no step between the last pass and the first miss
  --fairness <time>   fairness phase at the sustainable load (default 10m)
  --postgres-host <text>  the PostgreSQL host as you describe it, e.g. "4 vCPU / 16 GiB, same host"
  --redis-host <text>     the Redis host, likewise

Exit status: 0 when the run completed or was skipped (budget misses are advisory), 1 when the
harness failed to produce data, 2 on a usage error. See src/isolation-load/README.md.`;

interface RampCliOptions {
  mixes?: Mix[];
  ramp: Partial<RampConfig & { steadyMs: number; burstMs: number }>;
  fairnessMs?: number;
  hosts?: { postgres?: string; redis?: string };
}

interface CliOptions {
  baseline?: string;
  profile: ReturnType<typeof profileNamed>;
  out?: string;
  durationMs?: number;
  warmupMs?: number;
  coldBursts?: number;
  seed?: number;
  controlOnly: boolean;
  splitHeavyUpstream: boolean;
  diagnostics?: boolean;
  spans?: boolean;
  heavyRate?: number;
  stall?: boolean;
  capacity?: CapacityConfig;
  ramp?: RampCliOptions;
  referenceHost?: boolean;
  prodEnvFile?: string;
}

/** A window length: zero would size the step's cold probes by a division by zero. */
function positiveDuration(name: string, text: string): number {
  const ms = parseDuration(text);
  if (!(ms > 0)) throw new Error(`--${name} must be longer than zero`);
  return ms;
}

function parseCapacityJson(raw: string | undefined): CapacityConfig | undefined {
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("--capacity must be a JSON object");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("--capacity must be a JSON object");
  }
  return parsed as CapacityConfig;
}

function positiveArg(name: string, text: string | undefined, integer: boolean): number | undefined {
  if (text === undefined) return undefined;
  const value = Number(text);
  if (!(Number.isFinite(value) && value > 0 && (!integer || Number.isInteger(value)))) {
    throw new Error(`--${name} must be a positive ${integer ? "integer" : "number"}`);
  }
  return value;
}

function parseRampCliOptions(values: {
  mixes?: string | undefined;
  "start-members"?: string | undefined;
  growth?: string | undefined;
  "max-steps"?: string | undefined;
  "no-bisect": boolean;
  steady?: string | undefined;
  burst?: string | undefined;
  fairness?: string | undefined;
  "postgres-host"?: string | undefined;
  "redis-host"?: string | undefined;
}): RampCliOptions {
  const mixes = values.mixes?.split(",").map((mix) => mix.trim());
  for (const mix of mixes ?? []) {
    if (!isMix(mix)) {
      throw new Error(`--mixes: unknown mix "${mix}" (use ${MIX_NAMES.join(", ")})`);
    }
  }
  const startMembers = positiveArg("start-members", values["start-members"], true);
  const growth = positiveArg("growth", values.growth, false);
  if (growth !== undefined && growth <= 1) throw new Error("--growth must be greater than 1");
  const maxSteps = positiveArg("max-steps", values["max-steps"], true);
  return {
    ...(mixes && { mixes: mixes as Mix[] }),
    ramp: {
      ...(startMembers !== undefined && { startMembers }),
      ...(growth !== undefined && { growth }),
      ...(maxSteps !== undefined && { maxSteps }),
      ...(values["no-bisect"] && { bisect: false }),
      ...(values.steady !== undefined && { steadyMs: positiveDuration("steady", values.steady) }),
      ...(values.burst !== undefined && { burstMs: positiveDuration("burst", values.burst) }),
    },
    ...(values.fairness !== undefined && {
      fairnessMs: positiveDuration("fairness", values.fairness),
    }),
    ...((values["postgres-host"] || values["redis-host"]) && {
      hosts: {
        ...(values["postgres-host"] && { postgres: values["postgres-host"] }),
        ...(values["redis-host"] && { redis: values["redis-host"] }),
      },
    }),
  };
}

function validateScaleFlags(
  profileName: string,
  baseline: string | undefined,
  argv: string[],
): void {
  if (profileName === "scale") {
    const allowed = new Set(["--profile", "--baseline", "--out"]);
    const hasExtra = argv.some(
      (a) => a.startsWith("-") && a !== "--" && !allowed.has(a.split("=")[0] ?? ""),
    );
    if (!baseline || hasExtra) throw new Error("Scale takes --baseline and --out only");
    return;
  }
  if (baseline !== undefined) throw new Error("--baseline needs scale");
}

/** Parses the arguments; throws on a usage error, returns undefined for --help. */
export function parseCli(argv: string[]): CliOptions | undefined {
  const { values } = parseArgs({
    args: argv[0] === "--" ? argv.slice(1) : argv,
    options: {
      baseline: { type: "string" },
      profile: { type: "string", default: "ci" },
      duration: { type: "string" },
      warmup: { type: "string" },
      "cold-bursts": { type: "string" },
      out: { type: "string" },
      seed: { type: "string" },
      "control-only": { type: "boolean", default: false },
      "split-heavy-upstream": { type: "boolean", default: false },
      spans: { type: "boolean", default: false },
      diagnostics: { type: "boolean", default: false },
      "heavy-rate": { type: "string" },
      stall: { type: "boolean", default: false },
      capacity: { type: "string" },
      mixes: { type: "string" },
      "start-members": { type: "string" },
      growth: { type: "string" },
      "max-steps": { type: "string" },
      steady: { type: "string" },
      burst: { type: "string" },
      "no-bisect": { type: "boolean", default: false },
      fairness: { type: "string" },
      "postgres-host": { type: "string" },
      "redis-host": { type: "string" },
      "reference-host": { type: "boolean", default: false },
      "prod-env": { type: "string" },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) return undefined;
  const coldBursts = positiveArg("cold-bursts", values["cold-bursts"], true);
  const seed = values.seed === undefined ? undefined : Number(values.seed);
  if (seed !== undefined && !Number.isInteger(seed)) throw new Error("--seed must be an integer");
  if (values.spans && values.profile !== "ci") throw new Error("--spans needs the ci profile");
  const heavyRate = positiveArg("heavy-rate", values["heavy-rate"], false);
  const capacity = parseCapacityJson(values.capacity);
  const profile = profileNamed(values.profile);
  validateScaleFlags(profile.name, values.baseline, argv);
  let ramp: RampCliOptions | undefined;
  if (profile.ramp) {
    ramp = parseRampCliOptions(values);
  } else if (
    values.mixes !== undefined ||
    values.steady !== undefined ||
    values.burst !== undefined
  ) {
    throw new Error(`The ramp options need a ramp profile (capacity), not ${profile.name}`);
  }
  return {
    profile,
    ...(ramp && { ramp }),
    controlOnly: values["control-only"],
    splitHeavyUpstream: values["split-heavy-upstream"],
    ...(values.spans && { spans: true }),
    ...((values.diagnostics || values.spans) && { diagnostics: true }),
    ...(values.stall && { stall: true }),
    ...(heavyRate !== undefined && { heavyRate }),
    ...(values.out !== undefined && { out: values.out }),
    ...(values.duration !== undefined && { durationMs: parseDuration(values.duration) }),
    ...(values.warmup !== undefined && { warmupMs: parseDuration(values.warmup) }),
    ...(coldBursts !== undefined && { coldBursts }),
    ...(seed !== undefined && { seed }),
    ...(values.baseline && { baseline: values.baseline }),
    ...(capacity !== undefined && { capacity }),
    ...(values["reference-host"] && { referenceHost: true }),
    ...(values["prod-env"] !== undefined && { prodEnvFile: values["prod-env"] }),
  };
}

function formatError(error: unknown): string {
  return error instanceof Error ? (error.stack ?? error.message) : String(error);
}

async function runCapacityCli(
  profile: CliOptions["profile"],
  outDir: string,
  ramp: RampCliOptions,
  run: Omit<CliOptions, "profile" | "out" | "ramp" | "prodEnvFile">,
  prodEnv: Record<string, string> | undefined,
): Promise<number> {
  if (run.controlOnly) {
    console.error("A ramp judges added overhead on every step: it needs both arms");
    return 2;
  }
  try {
    const report = await runCapacity({
      profile,
      outDir,
      ...ramp,
      ...(run.warmupMs !== undefined && { warmupMs: run.warmupMs }),
      ...(run.seed !== undefined && { seed: run.seed }),
      ...(run.capacity !== undefined && { capacity: run.capacity }),
      ...(run.referenceHost && { referenceHost: true }),
      ...(run.heavyRate !== undefined && { heavyRate: run.heavyRate }),
      ...(prodEnv && { prodEnv }),
      log: (line) => console.error(`[isolation-load] ${line}`),
    });
    console.log(renderCapacityMarkdown(report));
    console.error(`[isolation-load] Capacity report written to ${outDir}`);
    return 0;
  } catch (error) {
    console.error(`[isolation-load] The capacity run failed: ${formatError(error)}`);
    console.error(`[isolation-load] Partial output: ${outDir}`);
    return 1;
  }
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
  const { profile, out, ramp, prodEnvFile, ...run } = cli;
  const outDir = resolve(out ?? join(tmpdir(), `isolation-load-${profile.name}-${Date.now()}`));
  if (profile.name === "scale" && cli.baseline) {
    try {
      const { runScale } = await import("./scale.js");
      return (await runScale(outDir, cli.baseline)) ? 0 : 1;
    } catch {
      console.error(
        "Scale failed. Check the reference report, local SSH setup and disposable services.",
      );
      return 1;
    }
  }
  let prodEnv: Record<string, string> | undefined;
  if (prodEnvFile !== undefined) {
    try {
      prodEnv = parseEnvFile(await readFile(prodEnvFile, "utf8"));
    } catch (error) {
      console.error(`--prod-env: cannot read ${prodEnvFile}: ${String(error)}`);
      return 2;
    }
  }
  if (ramp) return runCapacityCli(profile, outDir, ramp, run, prodEnv);
  try {
    const { report, broken } = await runIsolationLoad({
      profile,
      outDir,
      ...run,
      ...(prodEnv && { prodEnv }),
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
    console.error(`[isolation-load] The harness failed: ${formatError(error)}`);
    console.error(`[isolation-load] Logs and partial output: ${outDir}`);
    return 1;
  }
}
