import { type ChildProcess, execFile, execFileSync, spawn } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DEVICE_SERVICE_ID_RE } from "@capybara-hq/plugin-sdk";
import { type ProcessRow, parseProcessTable } from "../exec/mac-orphans.js";
import { psLookup } from "../pid.js";
import { writePrivate } from "../state.js";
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

/** How often a stop checks whether the group it signalled is empty yet. */
const GROUP_CHECK_MS = 25;

/** How much a recorded start time may differ from the one `ps` reports (whole seconds). */
const START_SLACK_MS = 2_000;

/**
 * The guard that runs in the host service's process before its entry (`--import`): fd 3 is the
 * read end of a pipe whose write end only this program holds. When this program ends in any way
 * (an exit, a crash, SIGKILL), the kernel closes that end and the guard ends the service's process
 * group. It first starts a detached reaper outside the group (so a SIGTERM to the group cannot end
 * it, and it outlives the service) that SIGKILLs the whole group after `graceMs`. Then it sends
 * SIGTERM to the group. A member that ignores SIGTERM is killed even when the service itself exited
 * at once. The guard never holds the event loop open by itself.
 */
function lifelineGuard(graceMs: number): string {
  const ms = Math.max(0, Math.floor(graceMs));
  return (
    'import{Socket}from"node:net";import{spawn}from"node:child_process";' +
    "const l=new Socket({fd:3,readable:true,writable:false});" +
    'l.on("error",()=>{});' +
    "let ending=false;" +
    "const end=()=>{if(ending)return;ending=true;const g=process.pid;" +
    `try{spawn(process.execPath,["-e","setTimeout(()=>{try{process.kill(-"+g+",\\"SIGKILL\\")}catch{}},${ms})"],{detached:true,stdio:"ignore",env:{}}).unref()}catch{}` +
    'try{process.kill(-g,"SIGTERM")}catch{}' +
    `setTimeout(()=>{try{process.kill(-g,"SIGKILL")}catch{}process.exit(1)},${ms}).unref()};` +
    'l.once("end",end);l.once("close",end);l.resume();l.unref();'
  );
}

/** The node option that loads the lifeline guard before the service's entry. */
export function lifelineImport(graceMs: number = HOST_GROUP_GRACE_MS): string {
  return `--import=data:text/javascript,${encodeURIComponent(lifelineGuard(graceMs))}`;
}

export interface HostServiceLauncherOptions {
  /** The owner's login environment ({@link loginEnvironment}); values are never logged. */
  loginEnv: () => Promise<Record<string, string>>;
  /**
   * Where each running host process is recorded (`<name>.json`: pid, process group, start time,
   * entry) until it and its group are gone: the connection's directory, which sandboxed work can
   * neither read nor write. The next program start kills what a previous run left
   * ({@link sweepHostLeftovers}).
   */
  recordDir?: string;
  /** The group grace of an exit on its own ({@link HOST_GROUP_GRACE_MS}). */
  groupGraceMs?: number;
  /** The group grace of the lifeline guard (default: `groupGraceMs`); a test seam. */
  lifelineGraceMs?: number;
  /** A test seam: the spawned child (its `stdio[3]` is the lifeline's write end). */
  onSpawn?: (child: ChildProcess) => void;
}

/** A host process this program started, as {@link HostServiceLauncherOptions.recordDir} keeps it. */
export interface HostProcessRecord {
  pid: number;
  /** Its process group (it leads its own: equal to `pid`). */
  pgid: number;
  /** Start time in epoch milliseconds as the process table reports it (whole seconds). */
  startMs: number;
  /** The entry it runs (its command line contains it). */
  entry: string;
}

/** Records a running host process (sync: before anything else can end this program). */
export function recordHostProcess(dir: string, name: string, rec: HostProcessRecord): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writePrivate(join(dir, `${name}.json`), `${JSON.stringify(rec)}\n`);
}

function dropRecord(dir: string, name: string, pid: number): void {
  const file = join(dir, `${name}.json`);
  try {
    const rec = JSON.parse(readFileSync(file, "utf8")) as Partial<HostProcessRecord>;
    if (rec.pid === pid) rmSync(file, { force: true });
  } catch {
    // already gone, or not ours to judge: the next start's sweep reads it
  }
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

/**
 * Whether a recorded host process's group still runs and is provably the one recorded. If the
 * recorded leader still runs, it must have the recorded start time, process group and entry (a
 * reused pid is not ours). If the leader is gone, its group may still hold members (descendants
 * that ignored SIGTERM). A process group id is not reused while the group has members, and no live
 * process may lead it (pid = pgid: a new group of that id), and every member must have started no
 * earlier than the recorded leader (a descendant cannot be older than its ancestor).
 */
export function recordedGroupIsOurs(
  rec: HostProcessRecord,
  table: readonly ProcessRow[],
  command: (pid: number) => string | undefined,
): boolean {
  const leader = table.find((r) => r.pid === rec.pid);
  if (leader)
    return (
      leader.pgid === rec.pgid &&
      Math.abs(leader.startMs - rec.startMs) <= START_SLACK_MS &&
      (command(rec.pid) ?? "").includes(rec.entry)
    );
  if (table.some((r) => r.pid === rec.pgid)) return false;
  const members = table.filter((r) => r.pgid === rec.pgid);
  return members.length > 0 && members.every((m) => m.startMs >= rec.startMs - START_SLACK_MS);
}

/**
 * Kills every host process group a previous run of this program recorded in `dir` that still runs
 * and is provably the recorded one ({@link recordedGroupIsOurs}): the whole group with SIGKILL,
 * whether or not its leader is still alive. Then it drops the records. Called when the program
 * starts, before any service is launched. No host service runs while its connection's program does
 * not: the lifeline guard ends them when the program dies, and this catches any that outlived it
 * anyway. Returns the process groups it killed.
 */
export function sweepHostLeftovers(
  dir: string,
  o: {
    table?: () => ProcessRow[];
    command?: (pid: number) => string | undefined;
    kill?: typeof process.kill;
  } = {},
): number[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const records = entries.filter(
    (e) => e.endsWith(".json") && DEVICE_SERVICE_ID_RE.test(e.slice(0, -5)),
  );
  if (records.length === 0) return [];
  const table = (o.table ?? (() => readProcessTable()))();
  const command = o.command ?? ((pid: number) => psLookup(pid)?.command);
  const kill = o.kill ?? process.kill;
  const killed: number[] = [];
  for (const entry of records) {
    const file = join(dir, entry);
    let rec: Partial<HostProcessRecord> | undefined;
    try {
      rec = JSON.parse(readFileSync(file, "utf8")) as Partial<HostProcessRecord>;
    } catch {
      rec = undefined;
    }
    if (
      rec &&
      [rec.pid, rec.pgid, rec.startMs].every(
        (n) => typeof n === "number" && Number.isSafeInteger(n),
      ) &&
      (rec.pid as number) > 1 &&
      (rec.pgid as number) > 1 &&
      typeof rec.entry === "string" &&
      recordedGroupIsOurs(rec as HostProcessRecord, table, command)
    ) {
      try {
        kill(-(rec.pgid as number), "SIGKILL");
        killed.push(rec.pgid as number);
      } catch {
        // gone meanwhile
      }
    }
    rmSync(file, { force: true });
  }
  return killed;
}

/**
 * The host service launcher (local agents spec, Part 1): a host service is a plain child process
 * of this program, `node <entry>` as the machine's user, outside the device sandbox: no grant, no
 * roots, the machine's network. Its environment is the owner's login environment (so the agents'
 * CLIs on the login PATH and the real HOME are found) plus what the supervisor sets
 * (`CAPYBARA_SERVICE_SOCKET`, the state, install and workspace directories; never env from the
 * request), and its working directory is its state directory. Only the supervisor calls it, and
 * only for a spec whose files the owner allowed (`HostConsentStore`).
 *
 * It runs in its own process group, and the group is what ends. However the service ends (a stop,
 * a revoke, a reconcile, the program's end, its own exit, the lifeline closing), the group gets
 * SIGTERM and then, after the grace, SIGKILL if any member is left, whether or not the service
 * process itself is still alive. A descendant that ignores SIGTERM never outlives it.
 *
 * Lifetime: no host service outlives this program. The child gets a lifeline (fd 3, a pipe only
 * this program writes) watched by a guard loaded before its entry ({@link lifelineImport}): when
 * this program dies, even by SIGKILL, the pipe closes and the guard ends the group. Each running
 * process is also recorded (pid, group, start time, entry) in the connection's directory. The next
 * program start kills any recorded group still running ({@link sweepHostLeftovers}).
 */
export function hostServiceLauncher(o: HostServiceLauncherOptions): ServiceLauncher {
  const groupGraceMs = o.groupGraceMs ?? HOST_GROUP_GRACE_MS;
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
      // the guard runs first: a node option, set here, never from the request
      const child = spawn(command, [lifelineImport(o.lifelineGraceMs ?? groupGraceMs), ...args], {
        cwd: req.cwd,
        env: { ...login, ...req.env },
        stdio: ["ignore", "pipe", "pipe", "pipe"],
        detached: true,
      });
      o.onSpawn?.(child);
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
          resolve({ code: null });
        });
      });
      const pgid = child.pid;
      /** Signals the whole group (it leads its own: pgid = its pid); false when none is left. */
      const signalGroup = (sig: NodeJS.Signals | 0): boolean => {
        if (pgid === undefined) return false;
        try {
          process.kill(-pgid, sig);
          return true;
        } catch (error) {
          return (error as NodeJS.ErrnoException).code === "EPERM";
        }
      };
      /**
       * Ends the group: SIGTERM now; then, once the group is empty or `graceMs` passed, SIGKILL to
       * whatever of it is left, whether or not the service process itself is still alive (a
       * descendant that ignores SIGTERM). Resolves once the service process is gone and the group
       * was emptied or killed.
       */
      let reaping: Promise<void> | undefined;
      const reapGroup = (graceMs: number): Promise<void> => {
        reaping ??= (async () => {
          const deadline = Date.now() + graceMs;
          signalGroup("SIGTERM");
          while (Date.now() < deadline && signalGroup(0))
            await new Promise((resolve) =>
              setTimeout(resolve, Math.min(GROUP_CHECK_MS, deadline - Date.now())),
            );
          if (signalGroup(0)) signalGroup("SIGKILL");
          await exited;
        })();
        return reaping;
      };
      // the service counts as gone only once its whole group is: a service that exited on its own
      // leaves no descendant behind either, and its record goes last
      const ended = exited.then(async (result) => {
        await reapGroup(groupGraceMs);
        if (o.recordDir && child.pid !== undefined) dropRecord(o.recordDir, req.name, child.pid);
        return result;
      });
      if (o.recordDir && child.pid !== undefined && entry !== undefined) {
        const row = processRow(child.pid);
        try {
          recordHostProcess(o.recordDir, req.name, {
            pid: child.pid,
            pgid: child.pid,
            startMs: row?.startMs ?? Math.floor(Date.now() / 1000) * 1000,
            entry,
          });
        } catch (error) {
          // a process that cannot be recorded is not left running
          signalGroup("SIGKILL");
          await exited;
          throw new Error(
            `Cannot record the host service ${req.name}'s process: ${(error as Error).message}`,
          );
        }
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
