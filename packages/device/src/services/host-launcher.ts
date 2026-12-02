import { type ChildProcess, execFile, spawn } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DEVICE_SERVICE_ID_RE } from "@capybara-hq/plugin-sdk";
import { type ProcessLookup, psLookup } from "../pid.js";
import { writePrivate } from "../state.js";
import type { ServiceLaunch, ServiceLauncher, ServiceProcess } from "./supervisor.js";

/** The service output kept for a failed start's error message. */
const OUTPUT_TAIL = 4096;

/** How long the login shell gets to print its environment. */
export const LOGIN_ENV_TIMEOUT_MS = 10_000;

/** The network key of every host service: it runs with the machine's own network. */
export const HOST_NETWORK_KEY = "host";

/** How much a recorded start time may differ from the one `ps` reports (whole seconds). */
const START_SLACK_MS = 2_000;

/**
 * Runs in the host service's process before its entry (`--import`): fd 3 is the read end of a
 * pipe whose write end only this program holds. When this program ends in any way (an exit, a
 * crash, SIGKILL), the kernel closes that end, the guard reads end of file and ends the service's
 * process group (SIGTERM, then SIGKILL two seconds later). It holds the event loop open for nothing.
 */
const LIFELINE_GUARD =
  'import{Socket}from"node:net";' +
  "const l=new Socket({fd:3,readable:true,writable:false});" +
  'l.on("error",()=>{});' +
  "let ending=false;" +
  "const end=()=>{if(ending)return;ending=true;" +
  'try{process.kill(-process.pid,"SIGTERM")}catch{}' +
  'setTimeout(()=>{try{process.kill(-process.pid,"SIGKILL")}catch{}process.exit(1)},2000).unref()};' +
  'l.once("end",end);l.once("close",end);l.resume();l.unref();';

/** The node option that loads {@link LIFELINE_GUARD} before the service's entry. */
export const LIFELINE_IMPORT = `--import=data:text/javascript,${encodeURIComponent(LIFELINE_GUARD)}`;

export interface HostServiceLauncherOptions {
  /** The owner's login environment ({@link loginEnvironment}); values are never logged. */
  loginEnv: () => Promise<Record<string, string>>;
  /**
   * Where each running host process is recorded (`<name>.json`: pid, start time, entry) until it
   * exits: the connection's directory, which sandboxed work can neither read nor write. The next
   * program start kills what a previous run left ({@link sweepHostLeftovers}).
   */
  recordDir?: string;
  /** A test seam: the spawned child (its `stdio[3]` is the lifeline's write end). */
  onSpawn?: (child: ChildProcess) => void;
}

/** A host process this program started, as {@link HostServiceLauncherOptions.recordDir} keeps it. */
interface HostProcessRecord {
  pid: number;
  /** ISO 8601, as `ps` reported the start. */
  startedAt: string;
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

/**
 * Kills every host process a previous run of this program recorded in `dir` and that still runs
 * (the same pid, start time and entry: a reused pid is left alone), with its whole process group,
 * then drops the records. Called when the program starts, before any service is launched: no host
 * service runs while its connection's program does not (the lifeline guard ends them when the
 * program dies; this catches one that outlived it anyway). Returns the pids it killed.
 */
export function sweepHostLeftovers(
  dir: string,
  o: { ps?: ProcessLookup; kill?: typeof process.kill } = {},
): number[] {
  const ps = o.ps ?? psLookup;
  const kill = o.kill ?? process.kill;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const killed: number[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json") || !DEVICE_SERVICE_ID_RE.test(entry.slice(0, -5))) continue;
    const file = join(dir, entry);
    let rec: Partial<HostProcessRecord> | undefined;
    try {
      rec = JSON.parse(readFileSync(file, "utf8")) as Partial<HostProcessRecord>;
    } catch {
      rec = undefined;
    }
    if (
      rec &&
      typeof rec.pid === "number" &&
      Number.isSafeInteger(rec.pid) &&
      rec.pid > 1 &&
      typeof rec.startedAt === "string" &&
      typeof rec.entry === "string"
    ) {
      const info = ps(rec.pid);
      const recorded = Date.parse(rec.startedAt);
      if (
        info?.started !== undefined &&
        Math.abs(info.started.getTime() - recorded) <= START_SLACK_MS &&
        info.command.includes(rec.entry)
      ) {
        try {
          // its whole group: what it started goes with it (it leads its own group)
          kill(-rec.pid, "SIGKILL");
          killed.push(rec.pid);
        } catch {
          try {
            kill(rec.pid, "SIGKILL");
            killed.push(rec.pid);
          } catch {
            // gone meanwhile
          }
        }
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
 * only for a spec whose files the owner allowed (`HostConsentStore`). It runs in its own process
 * group, which `stop` ends as a whole (what the service started goes with it).
 *
 * Lifetime: no host service outlives this program. The child gets a lifeline (fd 3, a pipe only
 * this program writes) watched by a guard loaded before its entry ({@link LIFELINE_GUARD}): when
 * this program dies, even by SIGKILL, the pipe closes and the service ends its group. Each running
 * process is also recorded (pid, start time, entry) in the connection's directory, and the next
 * program start kills any recorded process still running ({@link sweepHostLeftovers}).
 */
export function hostServiceLauncher(o: HostServiceLauncherOptions): ServiceLauncher {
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
      const child = spawn(command, [LIFELINE_IMPORT, ...args], {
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
      let gone = false;
      void exited.then(() => {
        gone = true;
        if (o.recordDir && child.pid !== undefined) dropRecord(o.recordDir, req.name, child.pid);
      });
      if (o.recordDir && child.pid !== undefined && entry !== undefined) {
        const started = psLookup(child.pid)?.started;
        try {
          recordHostProcess(o.recordDir, req.name, {
            pid: child.pid,
            startedAt: (started ?? new Date()).toISOString(),
            entry,
          });
        } catch (error) {
          // a process that cannot be recorded is not left running
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            child.kill("SIGKILL");
          }
          await exited;
          throw new Error(
            `Cannot record the host service ${req.name}'s process: ${(error as Error).message}`,
          );
        }
      }
      const kill = (sig: NodeJS.Signals) => {
        if (gone || child.pid === undefined) return;
        try {
          // the whole process group: what the service started ends with it
          process.kill(-child.pid, sig);
        } catch {
          try {
            child.kill(sig);
          } catch {
            // already gone
          }
        }
      };
      return {
        exited,
        async stop(graceMs) {
          kill("SIGTERM");
          let timer: NodeJS.Timeout | undefined;
          await Promise.race([
            exited,
            new Promise<void>((resolve) => {
              timer = setTimeout(() => {
                kill("SIGKILL");
                resolve();
              }, graceMs);
            }),
          ]);
          clearTimeout(timer);
          await exited;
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
