import type { Readable } from "node:stream";
import type { LanePressure } from "./lane-groups.js";

const count = "(?:[0-9]{1,20}|max|unlimited|absent|invalid)";
const hex = "(?:[0-9a-f]{1,16}|absent|invalid)";
const mode = "(?:ro|not-ro|absent)";
const bool = "(?:true|false)";
const pair = `(?:absent|${count}/${count})`;
const processLimit = "(?:[0-9]{1,20}|max|unlimited|invalid)";
const observations = {
  sandbox_kernel: new RegExp(`^pid=\\d{1,10} uid=\\d{1,10} version=${bool} sentry=${bool}$`),
  user_namespace: new RegExp(`^pid=\\d{1,10} uid=\\d{1,10} remapped=${bool}$`),
  capabilities: new RegExp(`^CapEff=${hex} CapBnd=${hex}$`),
  no_new_privs_seccomp: new RegExp(`^NoNewPrivs=${hex} Seccomp=${hex}$`),
  network: /^external (?:addresses|interfaces)=\d{1,10}$/,
  read_only_mounts: new RegExp(`^(?:/=${mode} /app/extension=${mode}|malformed mountinfo)$`),
  tmp_mount: new RegExp(
    `^noexec=${bool} nosuid=${bool} nodev=${bool} tmpfs=${bool} bytes=${count}$`,
  ),
  resource_profile: /^invalid$/,
  memory_limit: new RegExp(`^memory\\.max=${count} memory\\.swap\\.max=${count}$`),
  process_limit: new RegExp(`^pids\\.max=${count}$`),
  cpu_limit: new RegExp(`^cpu\\.max=${count} ${count}$`),
  nproc: new RegExp(`^nproc=(?:absent|${processLimit}/${processLimit})$`),
  open_files: new RegExp(`^nofile=${pair}$`),
  core_size: new RegExp(`^core=${pair}$`),
  startup_check: /^unavailable$/,
} as const;

type Check = keyof typeof observations;
export type SandboxCheck = { name: Check; observed: string };
const readFailure = /^read failed: (?:ENOENT|EACCES|EPERM|EIO|unavailable)$/;

type CpuCounters = {
  /** Microseconds, monotonic. */
  stamp: number;
  usage: number;
  /** The cgroup's total throttled time (`throttled_usec`), in microseconds. */
  throttledUsec: number;
  quota: number;
  period: number;
};

const cpuLine = /^capybara-cpu-v2 (\d{1,16}) (\d{1,16}) (\d{1,16}) (\d{1,16}) (\d{1,16})$/;

function cpuCounters(line: string): CpuCounters | undefined {
  const match = cpuLine.exec(line);
  if (!match) return;
  const [stamp = 0, usage = 0, throttledUsec = 0, quota = 0, period = 0] = match
    .slice(1)
    .map(Number);
  if (
    ![stamp, usage, throttledUsec, quota, period].every(Number.isSafeInteger) ||
    stamp <= 0 ||
    quota <= 0 ||
    period <= 0
  )
    return;
  return { stamp, usage, throttledUsec, quota, period };
}

/**
 * CPU use of the quota, and the share of elapsed time the lane spent throttled. Throttled time
 * per elapsed time means the same at any CFS period; a share of throttled periods does not (with
 * 10 ms periods far more periods see a short throttle than with 100 ms ones, #1519).
 */
function cpuPressure(previous: CpuCounters, current: CpuCounters): LanePressure | undefined {
  const elapsed = current.stamp - previous.stamp;
  const usage = current.usage - previous.usage;
  const throttled = current.throttledUsec - previous.throttledUsec;
  if (
    elapsed < 500_000 ||
    elapsed > 3_000_000 ||
    usage < 0 ||
    throttled < 0 ||
    current.quota !== previous.quota ||
    current.period !== previous.period
  )
    return;
  const cpu = usage / ((elapsed * current.quota) / current.period);
  // Quota periods can straddle a sample boundary. Ignore physically implausible CPU reports.
  if (cpu > 2) return;
  // At most the whole interval was throttled; a boundary straddle can report a little more.
  return { cpu: Math.min(cpu, 1), throttled: Math.min(throttled / elapsed, 1) };
}

function startupCheck(line: string): SandboxCheck | undefined {
  const match =
    /^The extension sandbox failed its mandatory Linux isolation check: ([a-z_]+) \(([^()\r\n]{1,240})\)\.$/.exec(
      line,
    );
  if (!match?.[1] || !match[2] || !Object.hasOwn(observations, match[1])) return;
  const name = match[1] as Check;
  const observed = match[2];
  if (observations[name].test(observed) || readFailure.test(observed)) return { name, observed };
}

/** Local transport acknowledgement, after a complete allowlisted failure line. */
export const SANDBOX_CHECK_RECEIVED = Symbol("sandboxCheckReceived");

/** Drain stderr with bounded memory. Both the failure line and CPU samples are advisory data. */
export function readSandboxCheck(
  stream: Readable,
  onPressure?: (pressure: LanePressure, receivedAt: number) => void,
  now: () => number = () => performance.now(),
): () => SandboxCheck | undefined {
  const maxLine = 384;
  const maxChunk = maxLine * 4;
  let partial = "";
  let overflow = false;
  let check: SandboxCheck | undefined;
  let previous: CpuCounters | undefined;
  let sampleAt = -Infinity;
  const readLine = (line: string) => {
    if (line.startsWith("capybara-cpu-v2 ")) {
      const time = now();
      if (!onPressure || time - sampleAt < 500) return;
      const current = cpuCounters(line);
      if (!current) return;
      if (previous && current.stamp <= previous.stamp) return;
      const pressure = previous && cpuPressure(previous, current);
      previous = current;
      sampleAt = time;
      if (pressure) onPressure(pressure, time);
    } else if (!check) {
      check = startupCheck(line);
      if (check) stream.emit(SANDBOX_CHECK_RECEIVED);
    }
  };
  stream.on("data", (chunk: Buffer) => {
    if (chunk.length > maxChunk) {
      partial = "";
      overflow = chunk.at(-1) !== 10;
      return;
    }
    const lines = chunk.toString("utf8").split("\n");
    for (const [index, part] of lines.entries()) {
      if (!overflow && partial.length + part.length <= maxLine) partial += part;
      else overflow = true;
      if (index === lines.length - 1) break;
      if (!overflow) readLine(partial);
      partial = "";
      overflow = false;
    }
  });
  stream.on("error", () => {});
  return () => check ?? (!overflow ? startupCheck(partial) : undefined);
}
