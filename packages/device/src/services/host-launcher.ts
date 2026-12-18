import { type ChildProcess, execFile, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type { Writable } from "node:stream";
import { DEVICE_SERVICE_ID_RE } from "@capybara-hq/plugin-sdk";
import { currentBootId } from "../boot-id.js";
import {
  DARWIN_SNAPSHOT,
  exitPending,
  liveRows,
  macOrphanProcesses,
  type ProcessRow,
  parseProcessTable,
  rootPids,
} from "../exec/mac-orphans.js";
import { mkdirDurable, writePrivate } from "../state.js";
import { HostContainment, type HostGroup } from "./host-containment.js";
import type { ServiceLaunch, ServiceLauncher, ServiceProcess } from "./supervisor.js";

/** The service output kept for a failed start's error message. */
const OUTPUT_TAIL = 4096;

/** How long the login shell gets to print its environment. */
export const LOGIN_ENV_TIMEOUT_MS = 10_000;

/** The network key of every host service: it runs with the machine's own network. */
export const HOST_NETWORK_KEY = "host";

/**
 * How long a host service's process group gets after SIGTERM before the whole group is SIGKILLed,
 * when it ends without an explicit stop (its own exit, the lifeline closing).
 */
export const HOST_GROUP_GRACE_MS = 2_000;

/** The most session snapshots a frozen leader's observation takes while Z/E rows hide members. */
const OBSERVE_SCANS = 3;

/** The least SIGTERM grace a group keeps after the observation, within the stop's own grace. */
const MIN_TERM_GRACE_MS = 500;

/** How often a stop checks whether the group it signalled is empty yet. */
const GROUP_CHECK_MS = 25;

/** The environment variable carrying a host launch's token (inherited by its descendants). */
export const HOST_SERVICE_TOKEN_ENV = "CAPYBARA_HOST_SERVICE_TOKEN";

/** A per-launch token: 128 random bits as hex. */
const TOKEN_RE = /^[0-9a-f]{32}$/;

/**
 * The reaper the lifeline guard starts (`node -e <this> <snapshot> <graceMs>`), detached and outside
 * the service's group. The guard hands it a snapshot of the group's members taken as the lifeline
 * closed (`<pid> <pgid> <start>` lines, from `ps` in UTC). After the grace it reads the process
 * table again and SIGKILLs each process whose pid, group and start time are exactly as in the
 * snapshot. A pid or group id reused in the meantime belongs to a process with another start time
 * and is never signalled. If `ps` fails, nothing is sent.
 */
export const REAPER_SOURCE =
  'const{execFileSync}=require("node:child_process");' +
  "const[snap,ms]=process.argv.slice(1);" +
  'const norm=(l)=>l.trim().replace(/\\s+/g," ");' +
  'const want=new Set(String(snap).split("\\n").map(norm).filter(Boolean));' +
  "setTimeout(()=>{let now;" +
  'try{now=execFileSync("/bin/ps",["-axo","pid=,pgid=,lstart="],{encoding:"utf8",env:{LC_ALL:"C",TZ:"UTC0"}})}catch{return}' +
  'for(const l of now.split("\\n")){const t=norm(l);if(t&&want.has(t)){try{process.kill(Number(t.split(" ")[0]),"SIGKILL")}catch{}}}' +
  "},Number(ms));";

/**
 * The guard that runs in the host service's process before its entry (`--import`). fd 3 is the
 * read end of a pipe whose write end only this program holds. When this program ends in any way
 * (an exit, a crash, SIGKILL), the kernel closes that end and the guard ends the service's group:
 * 1. It snapshots the group's members (pid, group, start time).
 * 2. It starts the {@link REAPER_SOURCE} reaper with that snapshot, detached and outside the group,
 *    so the group's SIGTERM cannot end it and it outlives the service.
 * 3. It sends SIGTERM to the group.
 *
 * After the grace, the reaper SIGKILLs every snapshotted member still running as itself, so a
 * member that ignores SIGTERM is killed even when the service itself exited at once. The
 * launch's token ends the guard as a comment, so the service's command line carries it
 * ({@link sweepHostLeftovers}). The guard never holds the event loop open by itself.
 */
function lifelineGuard(graceMs: number, token: string): string {
  const ms = Math.max(0, Math.floor(graceMs));
  return (
    'import{Socket}from"node:net";import{spawn,execFileSync}from"node:child_process";' +
    "let released=false;const l=new Socket({fd:3,readable:true,writable:false});" +
    'l.on("error",()=>{});' +
    // No entry code runs until the parent commits the PID and start time.
    'await new Promise(resolve=>{l.once("data",b=>{if(b.toString()!=="G")process.exit(1);resolve()});l.once("end",()=>{if(!released)process.exit(1)});l.resume()});' +
    "released=true;let ending=false;" +
    'const end=()=>{if(ending)return;ending=true;const g=process.pid;let snap="";' +
    'try{snap=execFileSync("/bin/ps",["-axo","pid=,pgid=,lstart="],{encoding:"utf8",env:{LC_ALL:"C",TZ:"UTC0"}})' +
    '.split("\\n").filter((x)=>x.trim().split(/\\s+/)[1]===String(g)).join("\\n")}catch{}' +
    `try{const r=spawn(process.execPath,["-e",${JSON.stringify(REAPER_SOURCE)},snap,"${ms}"],{detached:true,stdio:"ignore",env:{}});r.on("error",()=>{});r.unref()}catch{}` +
    'try{process.kill(-g,"SIGTERM")}catch{}' +
    `setTimeout(()=>{try{process.kill(-g,"SIGKILL")}catch{}process.exit(1)},${ms}).unref()};` +
    'l.once("end",end);l.once("close",end);l.resume();l.unref();' +
    `//${token}`
  );
}

/** The node option that loads the lifeline guard before the service's entry. */
export function lifelineImport(graceMs: number = HOST_GROUP_GRACE_MS, token = ""): string {
  return `--import=data:text/javascript,${encodeURIComponent(lifelineGuard(graceMs, token))}`;
}

export interface HostServiceLauncherOptions {
  /** The owner's login environment ({@link loginEnvironment}); values are never logged. */
  loginEnv: () => Promise<Record<string, string>>;
  /**
   * Where each running host process is recorded (`<name>.json`: pid, process group, start time,
   * entry, token) until it and its group are gone: the connection's directory, which sandboxed
   * work can neither read nor write. The next program start kills what a previous run left
   * ({@link sweepHostLeftovers}).
   */
  recordDir?: string;
  containment?: HostContainment;
  /** The group grace of an exit on its own ({@link HOST_GROUP_GRACE_MS}). */
  groupGraceMs?: number;
  /** The group grace of the lifeline guard (default: `groupGraceMs`); a test seam. */
  lifelineGraceMs?: number;
  /** Test seams for the two failure boundaries before signaling. */
  observeSessions?: (o?: HostScanOptions) => HostRow[] | Promise<HostRow[]>;
  saveObservation?: typeof recordHostProcess;
  /** A test seam: the spawned child (its `stdio[3]` is the lifeline's write end). */
  onSpawn?: (child: ChildProcess) => void;
}

/** A host process this program started, as {@link HostServiceLauncherOptions.recordDir} keeps it. */
export interface HostProcessRecord {
  pid: number;
  /** Observed descendants are vetoes only, never authority to signal a reused PID. */
  tracked?: number[];
  starts?: Record<number, string>;
  group?: HostGroup;
  containment?: "cgroup" | "process-group";
  /** A clean scan after reparenting cannot reconstruct lost parent links. */
  observation?: "pending" | "session" | "quiesced" | "neverReleased";
  bootId?: string;
  /** Its process group (it leads its own: equal to `pid`). */
  pgid: number;
  /** Start time in epoch milliseconds as the process table reports it (whole seconds). */
  startMs: number;
  /** The entry it runs. */
  entry: string;
  /**
   * The launch's random token: on the service's command line (the guard's comment) and in the
   * environment of the service and its descendants ({@link HOST_SERVICE_TOKEN_ENV}).
   */
  token: string;
}

/** Records a running host process (sync: before anything else can end this program). */
export function recordHostProcess(dir: string, name: string, rec: HostProcessRecord): void {
  mkdirDurable(dir);
  writePrivate(join(dir, `${name}.json`), `${JSON.stringify(rec)}\n`);
}

/** One process as the sweep sees it: its pid and what `ps` shows of it (arguments, environment). */
export interface SweepProcess {
  pid: number;
  /** The command line, and its environment where the system shows it (`ps -E`). */
  text: string;
  /** Linux exposed the command line but denied access to the environment. */
  environmentDenied?: true;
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

/** How long one host process scan (a listing or a session snapshot) may take. */
export const HOST_SCAN_TIMEOUT_MS = 10_000;

/** Bounds and cancels a host process scan; a scan never blocks the event loop on macOS. */
export interface HostScanOptions {
  signal?: AbortSignal;
  /** Kills the scan after this long (default {@link HOST_SCAN_TIMEOUT_MS}). */
  timeoutMs?: number;
  /** The trees' leaders and tracked members ({@link OrphanProcesses.list}). */
  roots?: readonly number[];
  /** A test seam: the Python program of the Darwin session snapshot. */
  snapshot?: string;
}

const SWEEP_PS_ARGS = () => ["-wwE", "-U", String(process.getuid?.() ?? 0), "-o", "pid=,command="];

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

// Legacy callers have no independent session scan. Only track() can exclude
// an unrelated process whose environment Linux protects (e.g. non-dumpable).
async function readProcesses(o: HostScanOptions = {}): Promise<SweepProcess[]> {
  o.signal?.throwIfAborted();
  if (process.platform === "linux") return linuxProcesses("with-sessions");
  return parseSweepProcesses(
    await scanOutput("/bin/ps", SWEEP_PS_ARGS(), { LC_ALL: "C" }, 64 * 1024 * 1024, o, false),
  );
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
function processRow(pid: number): ProcessRow | undefined {
  try {
    return readProcessTable(pid).find((r) => r.pid === pid);
  } catch {
    return undefined;
  }
}

type HostRow = Pick<ProcessRow, "pid" | "ppid" | "pgid" | "sid" | "exiting"> & {
  startMs?: number;
  ticks?: string;
};

const bootUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PF_KTHREAD = 0x00200000;

export function parseLinuxHostRow(pid: number, stat: string): HostRow | undefined {
  // comm may itself contain ')' and spaces. Flags are field 9, counting pid and comm.
  const end = stat.lastIndexOf(") ");
  if (!stat.startsWith(String(pid) + " (") || end < String(pid).length + 2)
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

// A suspended service cannot handle EOF on its own lifeline. Arm an
// independent reader before SIGSTOP so supervisor death during the scan
// cannot strand it. This is cleanup only, never an exit receipt.
const FREEZE_GUARD = `
const {execFileSync}=require("node:child_process");
const [pid,start,left,right]=process.argv.slice(1);
let disarmed=false;
process.stdin.on("data",()=>{disarmed=true});
process.stdin.on("error",()=>{});
process.stdin.on("close",()=>{
  if(disarmed)return;
  try {
    const text=execFileSync("/bin/ps",["-ww","-p",pid,"-o","pid=,pgid=,lstart=,command="],
      {encoding:"utf8",env:{LC_ALL:"C",TZ:"UTC0"},timeout:5000});
    const fields=text.trim().split(/\\s+/);
    if(fields[0]===pid && fields[1]===pid &&
       Date.parse(fields.slice(2,7).join(" ")+" GMT")===Number(start) &&
       fields.slice(7).join(" ").includes(left+right))
      process.kill(Number(pid),"SIGKILL");
  } catch {}
});
process.stdin.resume();
`;

export function guardFrozenLeader(rec: HostProcessRecord) {
  // Keep the complete token out of the guard's command line and environment.
  const guard = spawn(
    process.execPath,
    [
      "-e",
      FREEZE_GUARD,
      String(rec.pid),
      String(rec.startMs),
      rec.token.slice(0, 16),
      rec.token.slice(16),
    ],
    {
      detached: true,
      env: {},
      stdio: ["pipe", "ignore", "ignore"],
    },
  );
  guard.on("error", () => {});
  guard.stdin.on("error", () => {});
  if (!guard.pid) throw Error("Cannot protect host suspension");
  return guard;
}

// The direct child has not been reaped. Check identity and the kernel job
// control stop before enumerating children, then again before terminating it.
function stoppedLeader(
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
  let stopped = state === "T";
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
  if (Date.now() >= deadline) throw Error("Host stop deadline elapsed");
  return stopped;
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
  for (let attempt = 1; ; attempt++) {
    try {
      return linuxHostSessions();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 4 || (code !== "ENOENT" && code !== "ESRCH")) throw error;
    }
  }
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

function track(rec: HostProcessRecord, rows: HostRow[], processes: SweepProcess[]) {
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
  for (const row of rows)
    if (family.has(row.pid)) {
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
function remains(rec: HostProcessRecord, rows: HostRow[]) {
  return rows.some(
    (row) => row.sid === rec.pid || row.pgid === rec.pid || rec.tracked?.includes(row.pid),
  );
}
/** A Z/E row that may hide an unlisted member of the record's tree ({@link exitPending}). */
function exitHidden(rec: HostProcessRecord, listing: HostRow[]) {
  return exitPending(listing, {
    pid: rec.pid,
    ...(rec.tracked && { tracked: rec.tracked }),
    notBeforeMs: rec.startMs,
  });
}

// One sweep per record directory at a time: a sweep reads the records, awaits
// its scans, then decides and mutates them in one synchronous step.
const sweeps = new Map<string, Promise<unknown>>();

/**
 * Kills the processes a previous run of this program left, and only those: a process is killed
 * only when what `ps` shows of it carries a recorded launch's token, i.e. its command line (the
 * service process: the guard's comment) or its environment where the system shows it (its
 * descendants inherit {@link HOST_SERVICE_TOKEN_ENV}). A process whose token cannot be read is
 * never killed: a reused pid or process group of an unrelated process cannot carry a 128-bit
 * random token. If `ps` fails, the sweep logs, kills nothing and keeps the
 * records for the next start and returns null: host services must not start until a sweep
 * succeeds ({@link sweptHostLauncher}), or a new run's services could stand beside the old run's
 * while the kernel takes them for gone. Called when the program starts, before any service is
 * launched; the lifeline guard is the first defense, this the backstop. Returns the pids it killed.
 */
export function sweepHostLeftovers(dir: string, o: SweepOptions = {}): Promise<number[] | null> {
  const run = (sweeps.get(dir) ?? Promise.resolve()).then(() => sweepOnce(dir, o));
  const tail = run.catch(() => {});
  sweeps.set(dir, tail);
  void tail.then(() => {
    if (sweeps.get(dir) === tail) sweeps.delete(dir);
  });
  return run;
}

export interface SweepOptions {
  service?: string;
  sessions?: (o?: HostScanOptions) => HostRow[] | Promise<HostRow[]>;
  containment?: HostContainment;
  confirmExit?: (name: string, token: string) => void;
  processes?: () => SweepProcess[] | Promise<SweepProcess[]>;
  /** Cancels the scans; the records then stay owed. */
  signal?: AbortSignal;
  kill?: typeof process.kill;
  warn?: (line: string) => void;
}

async function sweepOnce(dir: string, o: SweepOptions): Promise<number[] | null> {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : null;
  }
  const files = entries
    .filter((e) => o.service === undefined || e === o.service + ".json")
    .filter((e) => e.endsWith(".json") && DEVICE_SERVICE_ID_RE.test(e.slice(0, -5)))
    .map((e) => join(dir, e));
  if (files.length === 0) return [];
  const containment = o.containment ?? new HostContainment();
  const rebooted = new Set<string>();
  const tokens: string[] = [];
  const records = new Map<string, HostProcessRecord>();
  const texts = new Map<string, string>();
  for (const file of files) {
    let rec: Partial<HostProcessRecord> | undefined;
    try {
      const stat = lstatSync(file);
      if (
        !stat.isFile() ||
        stat.uid !== process.getuid?.() ||
        stat.nlink !== 1 ||
        stat.mode & 0o077
      )
        return null;
      const text = readFileSync(file, "utf8");
      texts.set(file, text);
      rec = JSON.parse(text) as Partial<HostProcessRecord>;
    } catch {
      rec = undefined;
    }
    const valid =
      rec !== undefined &&
      typeof rec.token === "string" &&
      TOKEN_RE.test(rec.token) &&
      typeof rec.startMs === "number" &&
      Number.isSafeInteger(rec.startMs);
    if (
      !valid ||
      !rec?.pid ||
      !Number.isSafeInteger(rec.pid) ||
      rec.pid <= 1 ||
      rec.pgid !== rec.pid ||
      (rec.observation !== undefined &&
        rec.observation !== "pending" &&
        rec.observation !== "session" &&
        rec.observation !== "quiesced" &&
        rec.observation !== "neverReleased")
    )
      return null;
    if (
      rec.tracked !== undefined &&
      (!Array.isArray(rec.tracked) ||
        rec.tracked.some((pid) => !Number.isSafeInteger(pid) || pid <= 1))
    )
      return null;
    records.set(file, rec as HostProcessRecord);
    const boot = currentBootId();
    if (
      boot &&
      bootUuid.test(boot) &&
      typeof rec.bootId === "string" &&
      bootUuid.test(rec.bootId) &&
      boot.toLowerCase() !== rec.bootId.toLowerCase()
    ) {
      rebooted.add(file);
      continue;
    }
    if (
      rec.observation === "session" &&
      !rec.tracked?.every(
        (pid) => typeof rec.starts?.[pid] === "string" && /^\d+$/.test(rec.starts[pid] ?? ""),
      )
    )
      return null;
    if (rec.containment === "cgroup" ? !rec.group : rec.group !== undefined) return null;
    if (!rec.group) containment.downgrade();
    tokens.push(rec.token as string);
  }
  const scan: HostScanOptions = {
    ...(o.signal && { signal: o.signal }),
    roots: rootPids([...records].filter(([file]) => !rebooted.has(file)).map(([, rec]) => rec)),
  };
  let processes: SweepProcess[];
  try {
    processes = await (o.processes ? o.processes() : readProcesses(scan));
  } catch (error) {
    // nothing is killed on a guess; the records stay for the next start
    o.warn?.(
      `Cannot read the process table to stop host services left by a previous run: ${(error as Error).message}; host services stay off until it can be read`,
    );
    return null;
  }
  // Observe descendants while their parent links still exist. Never discard
  // identity on an incomplete scan or infer exit from signal delivery.
  const sessions = o.sessions ?? hostSessions;
  let listing: HostRow[];
  try {
    listing = await sessions(scan);
  } catch {
    return null;
  }
  // The scans ran off the event loop. Decide only over records they started after.
  for (const [file, text] of texts) {
    try {
      if (readFileSync(file, "utf8") !== text) return null;
    } catch {
      return null;
    }
  }
  let pending = false;
  try {
    const rows = liveRows(listing);
    if (rows.some((row) => !Number.isSafeInteger(row.sid) || !row.sid)) return null;
    for (const [file, rec] of records) {
      if (rebooted.has(file)) continue;
      if (rec.group && !containment.groups.empty(rec.group, rec.token, true)) pending = true;
      const count = rec.tracked?.length ?? 0;
      const complete = track(rec, rows, processes);
      if (!complete || rec.tracked?.length !== count) writePrivate(file, JSON.stringify(rec));
      if (!complete) return null;
      if (rec.observation === "pending" && !rec.group) pending = true;
      if (remains(rec, rows) || exitHidden(rec, listing)) pending = true;
    }
  } catch {
    return null;
  }
  const kill = o.kill ?? process.kill;
  const killed: number[] = [];
  for (const p of processes) {
    if (p.pid <= 1 || p.pid === process.pid) continue;
    if (!tokens.some((t) => p.text.includes(t))) continue;
    try {
      kill(p.pid, "SIGKILL");
      killed.push(p.pid);
    } catch {
      // gone meanwhile
    }
  }
  // A delivered signal is not proof. Keep all evidence until a later clean scan.
  if (killed.length || processes.some((p) => tokens.some((t) => p.text.includes(t))))
    return killed.length ? killed : null;
  if (pending) return null;
  for (const [file, rec] of records) {
    const name = basename(file, ".json");
    try {
      // A legacy record can be cleaned up but cannot satisfy a placement token.
      if (rec.observation !== undefined) o.confirmExit?.(name, rec.token);
      rmSync(file, { force: true });
      if (rec.group && !rebooted.has(file)) containment.groups.release(rec.group, rec.token);
    } catch (error) {
      o.warn?.("Cannot confirm host service exit for " + name + ": " + (error as Error).message);
      return null;
    }
  }
  return killed;
}

/** Why a host start is refused while the leftovers of a previous run are not swept. */
export const HOST_SWEEP_PENDING_MESSAGE =
  "Host services are off on this machine for now: capybara-device cannot read the process table to stop the host services a previous run may have left. Let it run ps (check the machine's security settings), then start the service again";

/**
 * `launcher` that launches only once the leftovers of a previous run are swept: `sweep` (a
 * {@link sweepHostLeftovers} pass, true when it could read the process table) runs before each
 * launch until it succeeds once; while it fails, a launch is refused with
 * {@link HOST_SWEEP_PENDING_MESSAGE} (#1556 e5: the kernel forgets the old run's placements on a
 * new run, so none of them may still be running).
 */
export function sweptHostLauncher(
  launcher: ServiceLauncher,
  sweep: () => boolean | Promise<boolean>,
): ServiceLauncher {
  let swept = false;
  const ready = async (): Promise<boolean> => {
    if (!swept) swept = await sweep();
    return swept;
  };
  return {
    ...launcher,
    launch: async (req, signal) => {
      if (!(await ready())) throw new Error(HOST_SWEEP_PENDING_MESSAGE);
      return launcher.launch(req, signal);
    },
  };
}

/**
 * The host service launcher (local agents spec, Part 1): a host service is a plain child process
 * of this program, `node <entry>` as the machine's user, outside the device sandbox: no grant, no
 * roots, the machine's network. Its environment is the owner's login environment (so the agents'
 * CLIs on the login PATH and the real HOME are found) plus what the supervisor sets
 * (`CAPYBARA_SERVICE_SOCKET`, the state, install and workspace directories; never env from the
 * request), and its working directory is its state directory. Only the supervisor calls it, and
 * only for a spec whose files the owner allowed (`HostConsent`).
 *
 * It runs in its own process group, and the group is what ends. However the service ends (a stop,
 * a revoke, a reconcile, the program's end, its own exit, the lifeline closing), a recorded
 * sole leader is killed while stopped so a shutdown handler cannot fork. Otherwise the group gets
 * SIGTERM and then, after the grace, SIGKILL if any member is left, whether or not the service
 * process itself is still alive. A descendant that ignores SIGTERM never outlives it.
 *
 * Lifetime: the placement stays owed through verified exit. The child gets a lifeline (fd 3, a pipe only
 * this program writes) watched by a guard loaded before its entry ({@link lifelineImport}): when
 * this program dies, even by SIGKILL, the pipe closes and the guard ends the group. Each running
 * process is also recorded (pid, group, start time, entry, launch token) in the connection's
 * directory. The next program start kills what still carries a recorded token
 * ({@link sweepHostLeftovers}).
 */
export function hostServiceLauncher(o: HostServiceLauncherOptions): ServiceLauncher {
  const groupGraceMs = o.groupGraceMs ?? HOST_GROUP_GRACE_MS;
  const containment = o.containment ?? new HostContainment();
  return {
    async networkKey() {
      return HOST_NETWORK_KEY;
    },
    async launch(req: ServiceLaunch, signal: AbortSignal): Promise<ServiceProcess> {
      signal.throwIfAborted();
      const login = await o.loginEnv();
      signal.throwIfAborted();
      const [command, ...args] = req.argv;
      if (command === undefined) throw new Error(`The host service ${req.name} has no command`);
      const entry = args[0];
      // proves at the next start that a process left running belongs to this launch
      const token = randomBytes(16).toString("hex");
      // the guard runs first: a node option, set here, never from the request
      const guard = lifelineImport(o.lifelineGraceMs ?? groupGraceMs, token);
      req.verifyBeforeSpawn?.();
      if (req.hostLifecycle && !o.recordDir)
        throw Error("Missing durable host registration directory");
      req.hostLifecycle?.begin(token);
      const child = (() => {
        try {
          signal.throwIfAborted();
          req.verifyBeforeSpawn?.();
          return spawn(command, [guard, ...args], {
            cwd: req.cwd,
            // A login preload must never run before the registration gate.
            env: { ...login, ...req.env, NODE_OPTIONS: undefined, [HOST_SERVICE_TOKEN_ENV]: token },
            stdio: ["ignore", "pipe", "pipe", "pipe"],
            detached: true,
          });
        } catch (error) {
          req.hostLifecycle?.confirmExit(req.name, token);
          throw error;
        }
      })();
      const lifeline = child.stdio[3] as Writable | undefined;
      lifeline?.on("error", () => {});
      let registered: HostProcessRecord | undefined;
      let tail = "";
      const keep = (chunk: Buffer) => {
        tail = (tail + chunk.toString("utf8")).slice(-OUTPUT_TAIL);
      };
      child.stdout?.on("data", keep);
      child.stderr?.on("data", keep);
      const exited = new Promise<{ code: number | null }>((resolve) => {
        child.once("exit", (code) => resolve({ code }));
        // a spawn that failed (a missing runtime) emits error and no exit
        child.once("error", (error) => {
          keep(Buffer.from(String(error.message)));
          if (child.pid === undefined) resolve({ code: null });
        });
      });
      o.onSpawn?.(child);
      const pgid = child.pid;
      /** Signals the whole group (it leads its own: pgid = its pid); false when none is left. */
      const signalGroup = (sig: NodeJS.Signals | 0): boolean => {
        if (pgid === undefined) return false;
        try {
          process.kill(-pgid, sig);
          return true;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ESRCH") return false;
          if (code === "EPERM") return true;
          throw error;
        }
      };
      /**
       * A verified sole leader is killed while stopped. Otherwise dispatch
       * group cleanup without certifying that no unobserved launcher survived.
       */
      let releaseAttempted = false;
      let released = false;
      let quiesced = false;
      let reaping: Promise<void> | undefined;
      const reapGroup = (graceMs: number): Promise<void> => {
        reaping ??= (async () => {
          const deadline = Date.now() + graceMs;
          if (
            registered &&
            !registered.group &&
            o.recordDir &&
            released &&
            child.exitCode === null &&
            child.signalCode === null
          ) {
            let frozen = false;
            let guard: ReturnType<typeof guardFrozenLeader> | undefined;
            try {
              const leader = processRow(registered.pid);
              if (
                !leader ||
                leader.ppid !== process.pid ||
                leader.pgid !== registered.pgid ||
                leader.startMs !== registered.startMs ||
                child.pid !== leader.pid
              )
                throw Error("Host identity changed");
              guard = guardFrozenLeader(registered);
              frozen = child.kill("SIGSTOP");
              if (!frozen) throw Error("Host leader not stopped");
              const starts = new Map<string, string>();
              for (let attempt = 1; ; attempt++) {
                if (
                  process.platform === "linux" &&
                  (guard.exitCode !== null || guard.signalCode !== null || guard.stdin.destroyed)
                )
                  throw Error("Host suspension guard unavailable");
                if (stoppedLeader(registered, deadline, starts)) break;
                const remaining = deadline - Date.now();
                if (process.platform !== "linux" || attempt >= 4 || remaining <= GROUP_CHECK_MS)
                  throw Error("Host leader not stopped");
                await new Promise((resolve) => setTimeout(resolve, GROUP_CHECK_MS));
              }
              // Each scan is bounded by the stop's grace, or by one scan's own
              // timeout when the grace is shorter, as the synchronous scan was.
              const observeBy = Math.max(deadline, Date.now() + HOST_SCAN_TIMEOUT_MS);
              const scan: () => HostScanOptions = () => ({
                signal: AbortSignal.timeout(Math.max(1, observeBy - Date.now())),
                roots: rootPids([registered as HostProcessRecord]),
              });
              const observe = o.observeSessions ?? hostSessions;
              // A fresh Z/E row may hide an unlisted member. The next snapshot drops one
              // that already exited, such as the frozen leader's child. Retry within the
              // grace, then read the live rows as before: unrelated churn never leaves
              // the observation owed. The exit verdict still counts every Z/E row.
              let listing = await observe(scan());
              for (
                let attempt = 1;
                attempt < OBSERVE_SCANS &&
                Date.now() < deadline - MIN_TERM_GRACE_MS &&
                exitHidden(registered, listing);
                attempt++
              )
                listing = await observe(scan());
              const rows = liveRows(listing);
              if (
                !rows.some(
                  (r) =>
                    r.pid === leader.pid &&
                    r.ppid === process.pid &&
                    r.pgid === r.pid &&
                    r.sid === r.pid,
                )
              )
                throw Error("Host leader unavailable before stop");
              // Reviewed services keep every launcher in this session. A session
              // record permits another exit check, never confirmation on its own.
              if (!track(registered, rows, await readProcesses(scan())))
                throw Error("Incomplete family");
              // A lone Linux leader still needs the final frozen check and a verified
              // SIGKILL exit. Keep its durable veto until that proof is complete.
              const observed =
                (process.platform !== "linux" || registered.tracked?.length) &&
                registered.tracked?.every(
                  (pid) =>
                    rows.some((row) => row.pid === pid && row.sid === leader.pid) &&
                    registered?.starts?.[pid],
                )
                  ? { ...registered, observation: "session" as const }
                  : registered;
              if (process.platform === "linux" && Date.now() >= deadline)
                throw Error("Host stop deadline elapsed");
              (o.saveObservation ?? recordHostProcess)(o.recordDir, req.name, observed);
              registered = observed;
              // A Z/E row the retries could not clear may hide a member: never treat the
              // leader as alone; the group gets the normal SIGTERM and then SIGKILL.
              if (
                !registered.tracked?.length &&
                !exitHidden(registered, listing) &&
                stoppedLeader(registered, deadline, starts)
              )
                quiesced = child.kill("SIGKILL");
            } catch {
              // Dispatch cleanup even on a failed observation or durable write.
            } finally {
              if (frozen && !quiesced) {
                try {
                  if (!child.kill("SIGCONT")) signalGroup("SIGKILL");
                } catch {
                  signalGroup("SIGKILL");
                }
              }
              guard?.stdin.end("done");
            }
          }
          if (!quiesced) {
            // The observation may have used the grace: keep a minimum SIGTERM grace.
            const termBy = Math.max(deadline, Date.now() + Math.min(graceMs, MIN_TERM_GRACE_MS));
            signalGroup(released || !registered ? "SIGTERM" : "SIGKILL");
            while (Date.now() < termBy && signalGroup(0))
              await new Promise((resolve) =>
                setTimeout(resolve, Math.min(GROUP_CHECK_MS, termBy - Date.now())),
              );
            if (signalGroup(0)) signalGroup("SIGKILL");
          }
          await exited;
          if (registered?.group && !containment.groups.empty(registered.group, token, true))
            throw Error("Host cgroup exit pending");
          while (signalGroup(0))
            await new Promise((resolve) => setTimeout(resolve, GROUP_CHECK_MS));
        })();
        return reaping;
      };
      const ended = exited.then(async (result) => {
        await reapGroup(groupGraceMs);
        if (registered && (o.recordDir || req.hostLifecycle)) {
          const listing: HostRow[] =
            process.platform === "darwin"
              ? await macOrphanProcesses.list(rootPids([registered]))
              : await hostSessions();
          const rows = liveRows(listing);
          const commands = await readProcesses();
          const complete = track(registered, rows, commands);
          if (
            !complete ||
            remains(registered, rows) ||
            exitHidden(registered, listing) ||
            commands.some((p) => p.text.includes(token))
          ) {
            if (o.recordDir) recordHostProcess(o.recordDir, req.name, registered);
            throw Error("Host session exit pending");
          }
          if (registered.group && !containment.groups.empty(registered.group, token, false))
            throw Error("Host cgroup exit pending");
          if (
            !registered.group &&
            registered.observation !== "session" &&
            releaseAttempted &&
            (!quiesced || child.signalCode !== "SIGKILL")
          )
            throw Error("Host pre-stop observation unavailable");
          if (o.recordDir) {
            const persisted = JSON.parse(
              readFileSync(join(o.recordDir, req.name + ".json"), "utf8"),
            ) as HostProcessRecord;
            if (
              persisted.observation !== registered.observation ||
              persisted.token !== token ||
              persisted.containment !== registered.containment ||
              JSON.stringify(persisted.group) !== JSON.stringify(registered.group) ||
              persisted.pid !== registered.pid ||
              persisted.startMs !== registered.startMs
            )
              throw Error("Host registration changed during exit");
            // Only publish a recoverable result after the child and group have exited.
            // A thrown write of G is ambiguous and cannot reach this point.
            recordHostProcess(o.recordDir, req.name, {
              ...registered,
              observation: releaseAttempted ? "quiesced" : "neverReleased",
            });
          }
          req.hostLifecycle?.confirmExit(req.name, token);
          if (o.recordDir) rmSync(join(o.recordDir, req.name + ".json"), { force: true });
          if (registered.group) containment.groups.release(registered.group, token);
        }
        return result;
      });
      void ended.catch(() => {});
      try {
        const row = child.pid && processRow(child.pid);
        if (!lifeline || !row || row.pgid !== child.pid || entry === undefined)
          throw Error("Missing host launch identity");
        // Persist uncertainty before release, so even a failed observation write or
        // a crash during stop leaves an explicit veto on same-boot recovery.
        const bootId = currentBootId();
        const group = o.recordDir ? containment.select(row.pid, token) : undefined;
        const rec: HostProcessRecord = {
          ...(group ? { group, containment: "cgroup" } : { containment: "process-group" }),
          pid: row.pid,
          pgid: row.pgid,
          startMs: row.startMs,
          entry,
          token,
          observation: "pending",
          ...(bootId && { bootId }),
        };
        try {
          if (o.recordDir) recordHostProcess(o.recordDir, req.name, rec);
        } catch (error) {
          if (group) containment.groups.release(group, token);
          throw error;
        }
        registered = rec;
        signal.throwIfAborted();
        req.verifyBeforeSpawn?.();
        releaseAttempted = true;
        lifeline.write("G");
        released = true;
      } catch (error) {
        // Once a write was attempted its delivery may be uncertain.
        signalGroup("SIGKILL");
        await ended.catch(() => {});
        if (!registered) req.hostLifecycle?.confirmExit(req.name, token);
        throw Error(
          `Cannot record the host service ${req.name}'s process: ${(error as Error).message}`,
        );
      }
      return {
        exited: ended,
        async stop(graceMs) {
          await reapGroup(graceMs);
          await ended;
        },
        output: () => tail,
      };
    },
  };
}

/** Printed by the login shell right before `env -0`: what a profile prints before it is skipped. */
const ENV_MARKER = "\0capybara-device-login-env\0";

/**
 * Parses `env -0` output (NUL-separated `NAME=value` entries) after {@link ENV_MARKER} when it is
 * there, so text a shell profile prints is never read as a variable.
 */
export function parseEnvZero(out: string): Record<string, string> {
  const env: Record<string, string> = {};
  const at = out.lastIndexOf(ENV_MARKER);
  const body = at === -1 ? out : out.slice(at + ENV_MARKER.length);
  for (const entry of body.split("\0")) {
    const eq = entry.indexOf("=");
    if (eq <= 0) continue;
    env[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return env;
}

/**
 * The owner's login environment, captured once per process from `$SHELL -l -c 'env -0'` and
 * cached (a failed capture is retried at the next launch). The values are never logged: an error
 * names only the shell and why it failed.
 */
export function loginEnvironment(
  o: { shell?: string; timeoutMs?: number } = {},
): () => Promise<Record<string, string>> {
  let cached: Promise<Record<string, string>> | undefined;
  return () => {
    cached ??= capture(o.shell ?? process.env.SHELL ?? "/bin/zsh", o.timeoutMs).catch(
      (error: unknown) => {
        cached = undefined;
        throw error;
      },
    );
    return cached;
  };
}

function capture(shell: string, timeoutMs = LOGIN_ENV_TIMEOUT_MS): Promise<Record<string, string>> {
  return new Promise((resolve, reject) => {
    execFile(
      shell,
      ["-l", "-c", "printf '\\0capybara-device-login-env\\0'; env -0"],
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" },
      (error, stdout) => {
        if (error) {
          reject(
            new Error(
              `Cannot read the login environment from ${shell} -l (${error.code ?? error.signal ?? "failed"}); check that the login shell starts`,
            ),
          );
          return;
        }
        resolve(parseEnvZero(stdout));
      },
    );
  });
}
