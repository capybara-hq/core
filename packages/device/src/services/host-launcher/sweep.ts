import { lstatSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { DEVICE_SERVICE_ID_RE } from "@capybara-hq/plugin-sdk";
import { currentBootId } from "../../boot-id.js";
import { liveRows, rootPids } from "../../exec/mac-orphans.js";
import { writePrivate } from "../../state.js";
import { HostContainment } from "../host-containment.js";
import type { ServiceLauncher } from "../supervisor.js";
import { exitHidden, hostSessions, readProcesses, remains, track } from "./process-scan.js";
import {
  BOOT_UUID_RE,
  type HostProcessRecord,
  type HostRow,
  type HostScanOptions,
  type SweepOptions,
  type SweepProcess,
  TOKEN_RE,
} from "./records.js";

// One sweep per record directory at a time: a sweep reads the records, awaits
// its scans, then decides and mutates them in one synchronous step.
const sweeps = new Map<string, Promise<unknown>>();

// A probe may never delay ordinary cleanup. Any new sweep invalidates
// the read, including one which finishes before the process scan returns.
const probes = new Map<string, AbortController>();

export async function withoutHostSweep(
  dir: string,
  read: (signal: AbortSignal) => Promise<boolean>,
) {
  if (sweeps.has(dir) || probes.has(dir)) return false;
  const ctl = new AbortController();
  probes.set(dir, ctl);
  try {
    return await read(ctl.signal);
  } finally {
    probes.delete(dir);
  }
}

const VALID_OBSERVATIONS = new Set(["pending", "session", "quiesced", "neverReleased"]);

function isValidSweepRecord(rec: Partial<HostProcessRecord> | undefined): rec is HostProcessRecord {
  if (rec === undefined) return false;
  const validCore =
    typeof rec.token === "string" &&
    TOKEN_RE.test(rec.token) &&
    typeof rec.startMs === "number" &&
    Number.isSafeInteger(rec.startMs) &&
    typeof rec.pid === "number" &&
    Number.isSafeInteger(rec.pid) &&
    rec.pid > 1 &&
    rec.pgid === rec.pid;
  if (!validCore) return false;
  if (rec.observation !== undefined && !VALID_OBSERVATIONS.has(rec.observation)) return false;
  if (
    rec.tracked !== undefined &&
    (!Array.isArray(rec.tracked) ||
      rec.tracked.some((pid) => !Number.isSafeInteger(pid) || pid <= 1))
  )
    return false;
  return true;
}

function isRebootedRecord(rec: HostProcessRecord): boolean {
  const boot = currentBootId();
  return Boolean(
    boot &&
      BOOT_UUID_RE.test(boot) &&
      typeof rec.bootId === "string" &&
      BOOT_UUID_RE.test(rec.bootId) &&
      boot.toLowerCase() !== rec.bootId.toLowerCase(),
  );
}

interface LoadedSweepRecords {
  rebooted: Set<string>;
  tokens: string[];
  records: Map<string, HostProcessRecord>;
  texts: Map<string, string>;
}

function loadSweepRecords(
  files: readonly string[],
  containment: HostContainment,
): LoadedSweepRecords | null {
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
    if (!isValidSweepRecord(rec)) return null;
    records.set(file, rec);
    if (isRebootedRecord(rec)) {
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
    tokens.push(rec.token);
  }
  return { rebooted, tokens, records, texts };
}

function recordsUnchanged(texts: ReadonlyMap<string, string>): boolean {
  for (const [file, text] of texts) {
    try {
      if (readFileSync(file, "utf8") !== text) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function evaluateSweepRecords(
  loaded: LoadedSweepRecords,
  containment: HostContainment,
  listing: HostRow[],
  processes: SweepProcess[],
): { ok: true; pending: boolean } | { ok: false } {
  let pending = false;
  try {
    const rows = liveRows(listing);
    if (rows.some((row) => !Number.isSafeInteger(row.sid) || !row.sid)) return { ok: false };
    for (const [file, rec] of loaded.records) {
      if (loaded.rebooted.has(file)) continue;
      if (rec.group && !containment.groups.empty(rec.group, rec.token, true)) pending = true;
      const count = rec.tracked?.length ?? 0;
      const complete = track(rec, rows, processes);
      if (!complete || rec.tracked?.length !== count) writePrivate(file, JSON.stringify(rec));
      if (!complete) return { ok: false };
      if (rec.observation === "pending" && !rec.group) pending = true;
      if (remains(rec, rows) || exitHidden(rec, listing)) pending = true;
    }
  } catch {
    return { ok: false };
  }
  return { ok: true, pending };
}

function killMatchingProcesses(
  processes: readonly SweepProcess[],
  tokens: readonly string[],
  kill: typeof process.kill,
): number[] {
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
  return killed;
}

function finalizeSweepRecords(
  loaded: LoadedSweepRecords,
  containment: HostContainment,
  processes: readonly SweepProcess[],
  o: SweepOptions,
): boolean {
  for (const [file, rec] of loaded.records) {
    const name = basename(file, ".json");
    // A matching token after a reboot contradicts the observation. Veto capture
    // without making a rebooted record authority to signal a process.
    if (
      o.observeRestart &&
      loaded.rebooted.has(file) &&
      rec.bootId &&
      rec.observation !== undefined &&
      !processes.some((p) => p.text.includes(rec.token))
    ) {
      try {
        o.observeRestart(name, rec.bootId);
      } catch {
        // Missing restart evidence leaves trees fenced. Ordinary exit cleanup still runs.
      }
    }
    try {
      // A legacy record can be cleaned up but cannot satisfy a placement token.
      if (rec.observation !== undefined) o.confirmExit?.(name, rec.token);
      o.beforeRemove?.(name);
      rmSync(file, { force: true });
      if (rec.group && !loaded.rebooted.has(file)) containment.groups.release(rec.group, rec.token);
    } catch (error) {
      o.warn?.(`Cannot confirm host service exit for ${name}: ${(error as Error).message}`);
      return false;
    }
  }
  return true;
}

async function sweepOnce(dir: string, o: SweepOptions): Promise<number[] | null> {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : null;
  }
  const files = entries
    .filter((e) => o.service === undefined || e === `${o.service}.json`)
    .filter((e) => e.endsWith(".json") && DEVICE_SERVICE_ID_RE.test(e.slice(0, -5)))
    .map((e) => join(dir, e));
  if (files.length === 0) return [];
  const containment = o.containment ?? new HostContainment();
  const loaded = loadSweepRecords(files, containment);
  if (!loaded) return null;
  const scan: HostScanOptions = {
    ...(o.signal && { signal: o.signal }),
    roots: rootPids(
      [...loaded.records].filter(([file]) => !loaded.rebooted.has(file)).map(([, rec]) => rec),
    ),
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
  if (!recordsUnchanged(loaded.texts)) return null;
  const evaluated = evaluateSweepRecords(loaded, containment, listing, processes);
  if (!evaluated.ok) return null;
  const killed = killMatchingProcesses(processes, loaded.tokens, o.kill ?? process.kill);
  // A delivered signal is not proof. Keep all evidence until a later clean scan.
  if (killed.length || processes.some((p) => loaded.tokens.some((t) => p.text.includes(t))))
    return killed.length ? killed : null;
  if (evaluated.pending) return null;
  return finalizeSweepRecords(loaded, containment, processes, o) ? killed : null;
}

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
  probes.get(dir)?.abort();
  const run = (sweeps.get(dir) ?? Promise.resolve()).then(() => sweepOnce(dir, o));
  const tail = run.catch(() => {});
  sweeps.set(dir, tail);
  void tail.then(() => {
    if (sweeps.get(dir) === tail) sweeps.delete(dir);
  });
  return run;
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
