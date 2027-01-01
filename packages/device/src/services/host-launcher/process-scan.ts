import { execFile, execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  DARWIN_SNAPSHOT,
  exitPending,
  type ProcessRow,
  parseProcessTable,
} from "../../exec/mac-orphans.js";
import {
  HOST_SCAN_TIMEOUT_MS,
  type HostProcessRecord,
  type HostRow,
  type HostScanOptions,
  LINUX_SCAN_RETRY_MS,
  type SweepProcess,
} from "./records.js";

const SWEEP_PS_ARGS = () => ["-wwE", "-U", String(process.getuid?.() ?? 0), "-o", "pid=,command="];

const PF_KTHREAD = 0x00200000;

/** Runs a scan program off the event loop; it is killed on timeout or abort. */
function scanOutput(
  file: string,
  args: string[],
  env: Record<string, string>,
  maxBuffer: number,
  o: HostScanOptions,
  failOnStderr: boolean,
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (o.signal?.aborted) return reject(o.signal.reason);
    execFile(
      file,
      args,
      {
        encoding: "utf8",
        env,
        maxBuffer,
        timeout: o.timeoutMs ?? HOST_SCAN_TIMEOUT_MS,
        killSignal: "SIGKILL",
        ...(o.signal && { signal: o.signal }),
      },
      (error, stdout, stderr) => {
        if (error) return reject(error);
        if (failOnStderr && stderr) return reject(Error("Incomplete host process snapshot"));
        resolve(stdout);
      },
    );
  });
}

function linuxProcesses(mode: "strict" | "with-sessions"): SweepProcess[] {
  const rows: SweepProcess[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const dir = join("/proc", name);
    try {
      if (statSync(dir).uid !== process.getuid?.()) continue;
      const cmd = readFileSync(join(dir, "cmdline"), "utf8");
      if (!cmd) continue;
      try {
        rows.push({
          pid: Number(name),
          text: `${cmd} ${readFileSync(join(dir, "environ"), "utf8")}`,
        });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (mode === "strict" || (code !== "EACCES" && code !== "EPERM")) throw error;
        rows.push({ pid: Number(name), text: cmd, environmentDenied: true });
      }
    } catch (error) {
      if (!["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
  return rows;
}

function parseSweepProcesses(out: string): SweepProcess[] {
  const rows: SweepProcess[] = [];
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!m && line.trim()) throw Error("Incomplete host process listing");
    if (m) rows.push({ pid: Number(m[1]), text: m[2] as string });
  }
  return rows;
}

/**
 * This user's processes with their command lines and, where the system shows it, their
 * environment (`ps -E`; macOS shows no other process's environment, so there only the command
 * line counts). Throws when `ps` fails.
 */
export function readSweepProcesses(): SweepProcess[] {
  if (process.platform === "linux") return linuxProcesses("strict");
  return parseSweepProcesses(
    execFileSync("/bin/ps", SWEEP_PS_ARGS(), {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: HOST_SCAN_TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
      env: { LC_ALL: "C" },
    }),
  );
}

// Legacy callers have no independent session scan. Only track() can exclude
// an unrelated process whose environment Linux protects (e.g. non-dumpable).
export async function readProcesses(
  o: HostScanOptions = {},
  failOnStderr = false,
): Promise<SweepProcess[]> {
  o.signal?.throwIfAborted();
  if (process.platform === "linux") return linuxProcesses("with-sessions");
  return parseSweepProcesses(
    await scanOutput(
      "/bin/ps",
      SWEEP_PS_ARGS(),
      { LC_ALL: "C" },
      64 * 1024 * 1024,
      o,
      failOnStderr,
    ),
  );
}

/** The live process table (C locale, UTC; zombies left out), read synchronously. */
export function readProcessTable(pid?: number): ProcessRow[] {
  const out = execFileSync(
    "/bin/ps",
    pid === undefined
      ? ["-axo", "pid=,ppid=,pgid=,stat=,lstart="]
      : ["-o", "pid=,ppid=,pgid=,stat=,lstart=", "-p", String(pid)],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 10_000,
      maxBuffer: 16 * 1024 * 1024,
      env: { LC_ALL: "C", TZ: "UTC0" },
    },
  );
  return parseProcessTable(out);
}

/** The process row of `pid` now, or undefined (gone, or `ps` failed). */
export function processRow(pid: number): ProcessRow | undefined {
  try {
    return readProcessTable(pid).find((r) => r.pid === pid);
  } catch {
    return undefined;
  }
}

export function parseLinuxHostRow(pid: number, stat: string): HostRow | undefined {
  // comm may itself contain ')' and spaces. Flags are field 9, counting pid and comm.
  const end = stat.lastIndexOf(") ");
  if (!stat.startsWith(`${String(pid)} (`) || end < String(pid).length + 2)
    throw Error("Invalid Linux process identity");
  const fields = stat
    .slice(end + 2)
    .trimEnd()
    .split(" ");
  const state = fields[0];
  const flags = Number(fields[6]);
  if (
    !state ||
    !/^[RSDZTtXxKWPI]$/.test(state) ||
    !/^\d+$/.test(fields[6] ?? "") ||
    !Number.isSafeInteger(flags) ||
    flags > 0xffffffff
  )
    throw Error("Incomplete Linux process state");
  if (flags & PF_KTHREAD) return;
  const ppid = Number(fields[1]),
    pgid = Number(fields[2]),
    sid = Number(fields[3]);
  // The kernel detaches an exiting process from its group and session just before its entry goes:
  // the same as an entry that is already gone.
  if (fields[2] === "-1" && fields[3] === "-1")
    throw Object.assign(Error("Linux process is being released"), { code: "ESRCH" });
  if (
    !fields.slice(1, 4).every((v) => /^\d+$/.test(v)) ||
    ![ppid, pgid, sid].every(Number.isSafeInteger) ||
    pgid <= 0 ||
    sid <= 0
  )
    throw Error("Invalid Linux process session");
  if (state === "Z" || state === "X" || state === "x") return;
  const ticks = fields[19];
  return { pid, ppid, pgid, sid, ...(ticks && { ticks }) };
}

function verifyLinuxTaskSet(
  rec: HostProcessRecord,
  starts: Map<string, string>,
  leaderStopped: boolean,
): boolean {
  let stopped = leaderStopped;
  const tasks = join("/proc", String(rec.pid), "task");
  const ids = readdirSync(tasks);
  if (
    !ids.includes(String(rec.pid)) ||
    (starts.size && (ids.length !== starts.size || ids.some((id) => !starts.has(id))))
  )
    throw Error("Host task set changed");
  // Check every task even when another task is still running. Only a complete,
  // identity-consistent sample may be retried while the group stop propagates.
  for (const id of ids) {
    const stat = readFileSync(join(tasks, id, "stat"), "utf8");
    const task = parseLinuxHostRow(Number(id), stat);
    const status = stat[stat.lastIndexOf(") ") + 2];
    if (
      !task ||
      task.ppid !== process.pid ||
      task.pgid !== rec.pgid ||
      task.sid !== rec.pid ||
      !task.ticks ||
      !/^\d+$/.test(task.ticks) ||
      (starts.has(id) && starts.get(id) !== task.ticks) ||
      !status ||
      !/^[RSDIT]$/.test(status)
    )
      throw Error("Invalid host task identity or state");
    starts.set(id, task.ticks);
    if (status !== "T") stopped = false;
  }
  return stopped;
}

// The direct child has not been reaped. Check identity and the kernel job
// control stop before enumerating children, then again before terminating it.
export function stoppedLeader(
  rec: HostProcessRecord,
  deadline: number,
  starts: Map<string, string>,
): boolean {
  const remaining = process.platform === "linux" ? deadline - Date.now() : 5000;
  if (remaining <= 0) throw Error("Host stop deadline elapsed");
  const line = execFileSync(
    "/bin/ps",
    ["-o", "pid=,ppid=,pgid=,stat=,lstart=", "-p", String(rec.pid)],
    {
      encoding: "utf8",
      env: { LC_ALL: "C", TZ: "UTC0" },
      timeout: Math.min(5000, remaining),
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  const [row] = parseProcessTable(line);
  if (
    !row ||
    row.pid !== rec.pid ||
    row.ppid !== process.pid ||
    row.pgid !== rec.pgid ||
    row.startMs !== rec.startMs
  )
    throw Error("Host identity changed");
  const state = line.trim().split(/\s+/)[3]?.[0];
  if (process.platform !== "linux") return process.platform === "darwin" && state === "T";
  if (!state || !/^[RSDIT]$/.test(state)) throw Error("Invalid host stop state");
  const stopped = verifyLinuxTaskSet(rec, starts, state === "T");
  if (Date.now() >= deadline) throw Error("Host stop deadline elapsed");
  return stopped;
}

function linuxHostSessions(): HostRow[] {
  const rows: HostRow[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const stat = readFileSync(join("/proc", name, "stat"), "utf8");
    const row = parseLinuxHostRow(Number(name), stat);
    if (row) {
      if (!row.ticks || !/^\d+$/.test(row.ticks)) throw Error("Missing Linux start time");
      rows.push(row);
    }
  }
  if (!rows.length) throw Error("Missing Linux process table");
  return rows;
}

/**
 * Every process with its session. On macOS the snapshot (one or two `ps` listings plus `getsid`,
 * up to its four-second budget) runs in a child process, so a scan never blocks the event loop;
 * it is killed on timeout or abort and then rejects, leaving whatever it was to prove owed. Its
 * Z/E rows come back as `exiting` rows ({@link exitPending}).
 */
export async function hostSessions(o: HostScanOptions = {}): Promise<HostRow[]> {
  o.signal?.throwIfAborted();
  if (process.platform === "darwin") {
    const out = await scanOutput(
      "/usr/bin/python3",
      ["-I", "-S", "-c", o.snapshot ?? DARWIN_SNAPSHOT, ...(o.roots ?? []).map(String)],
      { LC_ALL: "C", TZ: "UTC0" },
      16 * 1024 * 1024,
      o,
      true,
    ).catch((error: unknown) => {
      throw o.signal?.aborted
        ? o.signal.reason
        : Error("Incomplete host process snapshot", { cause: error });
    });
    return parseProcessTable(out, true);
  }
  if (process.platform !== "linux") throw Error("Host session evidence unavailable");
  // A process can exit between readdir and stat. Discard the entire partial
  // snapshot so a child created during that interval is included on the next pass.
  const retryBy = Date.now() + LINUX_SCAN_RETRY_MS;
  for (;;) {
    try {
      return linuxHostSessions();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if ((code !== "ENOENT" && code !== "ESRCH") || Date.now() >= retryBy) throw error;
    }
    // Let other work run between passes: each one reads all of /proc synchronously.
    await new Promise((resolve) => setImmediate(resolve));
    o.signal?.throwIfAborted();
  }
}

function collectFamily(
  rec: HostProcessRecord,
  rows: HostRow[],
  processes: SweepProcess[],
): Set<number> {
  // A detached leader cannot leave its original group. A reused PID in
  // another session is not a root for discovering this service's children.
  const family = new Set(rec.tracked ?? []);
  for (const p of processes) if (p.text.includes(rec.token)) family.add(p.pid);
  for (const row of rows) if (row.sid === rec.pid || row.pgid === rec.pid) family.add(row.pid);
  for (;;) {
    const n = family.size;
    for (const row of rows) if (family.has(row.ppid)) family.add(row.pid);
    if (n === family.size) break;
  }
  family.delete(rec.pid);
  return family;
}

export function track(rec: HostProcessRecord, rows: HostRow[], processes: SweepProcess[]) {
  const family = collectFamily(rec, rows, processes);
  // Never append a token-only PID to a session receipt. The process can
  // disappear between the two listings. Keep the last known identity pairs.
  const starts = { ...rec.starts };
  const seen = new Map(rows.map((r) => [r.pid, r]));
  // A missing environment is harmless only for an independently identified
  // outsider. Record, token, group, session and descendant matches all veto it.
  for (const p of processes) {
    if (!p.environmentDenied) continue;
    const row = seen.get(p.pid);
    if (!row || p.pid === rec.pid || row.ppid === rec.pid || family.has(p.pid))
      throw Error("Incomplete host process identity");
  }
  let complete = !processes.some((p) => p.text.includes(rec.token) && !seen.has(p.pid));
  for (const row of rows) {
    if (!family.has(row.pid)) continue;
    const start = row.ticks ?? row.startMs?.toString();
    if (!start || !/^\d+$/.test(start) || (starts[row.pid] && starts[row.pid] !== start)) {
      complete = false;
      continue;
    }
    starts[row.pid] = start;
  }
  if (!rec.containment && rec.observation !== "session") {
    rec.tracked = [...family];
    return true;
  }
  rec.starts = starts;
  rec.tracked = [...family].filter((pid) => starts[pid] !== undefined);
  if (!complete || family.size !== rec.tracked.length) {
    rec.observation = "pending";
    return false;
  }
  return true;
}

export function remains(rec: HostProcessRecord, rows: HostRow[]) {
  return rows.some(
    (row) => row.sid === rec.pid || row.pgid === rec.pid || rec.tracked?.includes(row.pid),
  );
}

/** A Z/E row that may hide an unlisted member of the record's tree ({@link exitPending}). */
export function exitHidden(rec: HostProcessRecord, listing: HostRow[]) {
  return exitPending(listing, {
    pid: rec.pid,
    ...(rec.tracked && { tracked: rec.tracked }),
    notBeforeMs: rec.startMs,
  });
}
