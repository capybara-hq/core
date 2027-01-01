import type { ChildProcess } from "node:child_process";
import { join } from "node:path";
import type { ProcessRow } from "../../exec/mac-orphans.js";
import { mkdirDurable, writePrivate } from "../../state.js";
import type { HostContainment, HostGroup } from "../host-containment.js";

/** The service output kept for a failed start's error message. */
export const OUTPUT_TAIL = 4096;

/** The network key of every host service: it runs with the machine's own network. */
export const HOST_NETWORK_KEY = "host";

/**
 * How long a host service's process group gets after SIGTERM before the whole group is SIGKILLed,
 * when it ends without an explicit stop (its own exit, the lifeline closing).
 */
export const HOST_GROUP_GRACE_MS = 2_000;

/** The most session snapshots a frozen leader's observation takes while Z/E rows hide members. */
export const OBSERVE_SCANS = 3;

/** The least SIGTERM grace a group keeps after the observation, within the stop's own grace. */
export const MIN_TERM_GRACE_MS = 500;

/** How often a stop checks whether the group it signalled is empty yet. */
export const GROUP_CHECK_MS = 25;

/** The environment variable carrying a host launch's token (inherited by its descendants). */
export const HOST_SERVICE_TOKEN_ENV = "CAPYBARA_HOST_SERVICE_TOKEN";

/** A per-launch token: 128 random bits as hex. */
export const TOKEN_RE = /^[0-9a-f]{32}$/;

/**
 * How long a Linux session snapshot keeps starting over while processes exit under it. Any process
 * on the machine can spoil one pass, so a fixed number of passes fails on a busy machine.
 */
export const LINUX_SCAN_RETRY_MS = 1_000;

/** How long one host process scan (a listing or a session snapshot) may take. */
export const HOST_SCAN_TIMEOUT_MS = 10_000;

export const BOOT_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type HostRow = Pick<ProcessRow, "pid" | "ppid" | "pgid" | "sid" | "exiting"> & {
  startMs?: number;
  ticks?: string;
};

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

/** One process as the sweep sees it: its pid and what `ps` shows of it (arguments, environment). */
export interface SweepProcess {
  pid: number;
  /** The command line, and its environment where the system shows it (`ps -E`). */
  text: string;
  /** Linux exposed the command line but denied access to the environment. */
  environmentDenied?: true;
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

export interface SweepOptions {
  service?: string;
  sessions?: (o?: HostScanOptions) => HostRow[] | Promise<HostRow[]>;
  containment?: HostContainment;
  /** Synchronous observation before a rebooted launch loses its token. Cannot authorize exit. */
  observeRestart?: (name: string, originalBootId: string) => void;
  /** Finalize or invalidate the exit observation before discarding its launcher. */
  beforeRemove?: (name: string) => void;
  confirmExit?: (name: string, token: string) => void;
  processes?: () => SweepProcess[] | Promise<SweepProcess[]>;
  /** Cancels the scans; the records then stay owed. */
  signal?: AbortSignal;
  kill?: typeof process.kill;
  warn?: (line: string) => void;
}

/** Records a running host process (sync: before anything else can end this program). */
export function recordHostProcess(dir: string, name: string, rec: HostProcessRecord): void {
  mkdirDurable(dir);
  writePrivate(join(dir, `${name}.json`), `${JSON.stringify(rec)}\n`);
}
