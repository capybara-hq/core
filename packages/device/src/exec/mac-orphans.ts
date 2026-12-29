import { execFile } from "node:child_process";
import type { TrustedLaunchIdentity } from "./operation-worker.js";

/**
 * One process as the process table reports it. A Darwin session listing ({@link DARWIN_SNAPSHOT})
 * also keeps the zombie and exiting (Z/E) rows that may hide a fork made during the listing, as
 * `exiting` rows without a session ({@link exitPending}); every other reader leaves them out.
 */
export interface ProcessRow {
  pid: number;
  ppid: number;
  pgid: number;
  sid?: number;
  /** A zombie or exiting process: never a live member, only a veto on exit evidence. */
  exiting?: true;
  /**
   * Start time in epoch milliseconds, truncated to the second as `ps` reports it: the process
   * started somewhere in `[startMs, startMs + 1000)`.
   */
  startMs: number;
}
/** The process table and the signals the reaper sends. Trusted construction input. */
export interface OrphanProcesses {
  /**
   * A snapshot of every live process; throws when the table cannot be read. `roots` are the pids
   * (leaders and tracked members) of the trees the caller checks: only their Z/E rows and vanished
   * members cost the Darwin snapshot a second listing ({@link DARWIN_SNAPSHOT}).
   */
  list(roots?: readonly number[]): Promise<ProcessRow[]>;
  /** Sends `signal` to one process (ESRCH counts as success). */
  signal(pid: number, signal: "SIGSTOP" | "SIGKILL"): void;
  /** SIGKILL to the whole process group `pgid` (ESRCH counts as success). */
  killGroup(pgid: number): void;
  /** Waits a short moment between checks of a killed tree (never used to decide anything). */
  pause(): Promise<void>;
}
/**
 * What the launch identity recorded for an entry proves about its process now:
 * - `gone`: nothing of it can still run (no leader and no member of its process group, or the pid
 *   now belongs to a process that provably is not the one launched);
 * - `ours`: the recorded leader still runs and provably is the launched process;
 * - `unprovable`: something may still run but cannot be proven ours (never killed, never settled).
 */
export type OrphanVerdict = "gone" | "ours" | "unprovable";
/**
 * How long before its recorded launch time a launched process may have started and still be
 * proven ours: the time is taken next to the spawn (the worker, or the native launch callback),
 * so the gap is an event loop turn; a minute bounds what a stepped clock could make look ours.
 */
export const LAUNCH_SLACK_MS = 60_000;
/**
 * A launch identity of an earlier device version has no launch time; its spawn followed the
 * admission check within an IPC send. Only a leader that started this long after the admission
 * deadline is certainly another process.
 */
export const LEGACY_MARGIN_MS = 60 * 60 * 1000;
const SECOND = 1000;

/** The live rows of a listing: zombie and exiting rows are only {@link exitPending} evidence. */
export function liveRows<T extends Pick<ProcessRow, "exiting">>(rows: readonly T[]): T[] {
  return rows.filter((row) => !row.exiting);
}

/** The tree a listing is checked against: its root, observed descendants and start bound. */
export interface ExitRoot {
  pid: number;
  tracked?: readonly number[];
  /** No member of the tree started before this (epoch ms); unknown: any start. */
  notBeforeMs?: number;
}

/**
 * Whether a listing's zombie or exiting rows withhold exit evidence for `root`. A Darwin listing
 * spans several instants: a member can fork after its child's row was read, then exit before its
 * own row is, so only its Z/E row shows that a child may run unlisted. Such a row counts when it
 * can belong to the tree: its pid or group is the root's, it was tracked, or its parent is in the
 * tree (followed through live and exiting rows). When its parent is gone entirely, it counts if
 * that parent is absent from the listing (a reparenting still in flight), or if launchd (pid 1)
 * adopted it and it started no earlier than the tree. Other exits never block. An unrelated
 * adopted row withholds only the scans it appears in (launchd reaps it at once), and the snapshot
 * drops a row already exiting in its previous listing, so one exited before the listing began
 * (a frozen parent's unreaped child) counts once at most. Callers retry; none waits on churn.
 *
 * Known gap (#2078): a descendant that calls setsid and loses its parent link between two scans
 * leaves no row tied to the tree, and Darwin offers no independent evidence for it: no cgroups,
 * kqueue NOTE_TRACK is ENOTSUP, NOTE_FORK names no child, and other processes' environments
 * (the launch token) are hidden. Only an escapee observed while still linked is tracked by pid.
 */
export function exitPending(
  rows: readonly (Pick<ProcessRow, "pid" | "ppid" | "pgid" | "sid" | "exiting"> & {
    startMs?: number;
  })[],
  root: ExitRoot,
): boolean {
  if (!rows.some((row) => row.exiting)) return false;
  const family = new Set<number>([root.pid, ...(root.tracked ?? [])]);
  for (const row of rows) if (row.pgid === root.pid || row.sid === root.pid) family.add(row.pid);
  for (;;) {
    const size = family.size;
    for (const row of rows) if (family.has(row.ppid)) family.add(row.pid);
    if (family.size === size) break;
  }
  const listed = new Set(rows.map((row) => row.pid));
  return rows.some(
    (row) =>
      row.exiting &&
      (family.has(row.pid) ||
        (row.ppid > 1 && !listed.has(row.ppid)) ||
        (row.ppid === 1 &&
          (root.notBeforeMs === undefined ||
            row.startMs === undefined ||
            row.startMs + SECOND > root.notBeforeMs))),
  );
}

/**
 * Every launch is a detached spawn (`setsid`): the launched process leads its own session and
 * process group, so pid = pgid, and a session leader can never move to another group. While the
 * launched process lives its pid cannot be handed out again, so a leader at that pid that started
 * at or before the recorded launch time is the launched one, within {@link LAUNCH_SLACK_MS} (a
 * stepped clock aside). One that certainly started after it (its truncated start is already
 * later) is another process: the launched one is gone. One that looks older than the window is
 * unprovable, never gone: a late record or a stepped clock can make a live leader look too old.
 *
 * A launch identity of an earlier device version has no launch time: a leader that started more
 * than {@link LEGACY_MARGIN_MS} after the admission deadline is another process, any other
 * leader is unprovable.
 *
 * With the leader gone, a member still in the group cannot be proven ours (the group outlived its
 * leader, or a later process reused the pid as a group): unprovable.
 */
export function orphanVerdict(
  identity: TrustedLaunchIdentity,
  admitBeforeMs: number,
  listing: readonly ProcessRow[],
): OrphanVerdict {
  // A Z/E row that may hide an unlisted member turns every "gone" into unprovable.
  const verdict = orphanLiveVerdict(identity, admitBeforeMs, liveRows(listing));
  return verdict === "gone" && exitPending(listing, identityRoot(identity))
    ? "unprovable"
    : verdict;
}

/** The leaders and tracked members a Darwin snapshot relates its Z/E rows to. */
export function rootPids(trees: readonly { pid: number; tracked?: readonly number[] }[]): number[] {
  return [...new Set(trees.flatMap((t) => [t.pid, ...(t.tracked ?? [])]).filter((pid) => pid > 0))];
}

/** The tree of a launch identity: no member started before its launch window. */
export function identityRoot(identity: TrustedLaunchIdentity): ExitRoot {
  return {
    pid: identity.pid,
    ...(identity.tracked && { tracked: identity.tracked }),
    ...(identity.launchedAtMs !== undefined && {
      notBeforeMs: identity.launchedAtMs - LAUNCH_SLACK_MS,
    }),
  };
}

function orphanLiveVerdict(
  identity: TrustedLaunchIdentity,
  admitBeforeMs: number,
  table: readonly ProcessRow[],
): OrphanVerdict {
  const leader = table.find((row) => row.pid === identity.pid);
  const members = table.some(
    (row) =>
      row.pid !== identity.pid &&
      (row.pgid === identity.pid ||
        row.sid === identity.pid ||
        identity.tracked?.includes(row.pid)),
  );
  if (identity.incompleteTree) return "unprovable";
  if (!leader) return members ? "unprovable" : "gone";
  // the pid is in use by another process: ours, if it ever existed, is gone, and so is its group
  // (a pid is never handed out while a group of that id exists)
  if (leader.pgid !== identity.pid || (leader.sid !== undefined && leader.sid !== identity.pid))
    return members ? "unprovable" : "gone";
  if (identity.launchedAtMs !== undefined) {
    // certainly started after the launch (even its truncated start is later)
    if (leader.startMs > identity.launchedAtMs)
      return table.some((row) => identity.tracked?.includes(row.pid)) ? "unprovable" : "gone";
    // possibly started inside the window (its latest possible start reaches it)
    if (leader.startMs + SECOND > identity.launchedAtMs - LAUNCH_SLACK_MS) return "ours";
    return "unprovable";
  }
  return leader.startMs > admitBeforeMs + LEGACY_MARGIN_MS ? "gone" : "unprovable";
}

/** The most one reap waits for a killed tree to disappear before it gives up (retried later). */
const KILL_VERIFY_ATTEMPTS = 100;
/** The most rounds a tree walk takes to stop every descendant (as the live stop path does). */
const FREEZE_ROUNDS = 64;
/**
 * A signal whose failure decides nothing: a group of only zombies answers EPERM on macOS, a
 * process may exit in between. What counts is the table afterwards (see reapOrphans).
 */
const attempt = (send: () => void) => {
  try {
    send();
  } catch {}
};

/**
 * Stops the whole tree of a leader proven ours, then kills it: the leader, every member of its
 * group and every descendant (a command can leave the group with `setsid`, by daemonizing or with
 * job control). Each round reads the table afresh and re-proves the leader before signalling
 * anything; a stopped process can neither exit (its children keep their parent link) nor fork.
 * Returns the processes signalled (pid → start) or "gone" when the leader was no longer ours.
 */
async function freezeAndKill(
  processes: OrphanProcesses,
  identity: TrustedLaunchIdentity,
  admitBeforeMs: number,
): Promise<Map<number, number> | OrphanVerdict> {
  const frozen = new Map<number, number>();
  let rows: ProcessRow[] = [];
  let leaderOurs = false;
  for (let round = 0; round < FREEZE_ROUNDS; round++) {
    const listing = await processes.list(rootPids([identity]));
    rows = liveRows(listing);
    // re-proved on every read, the last one just before the kill
    const verdict = orphanVerdict(identity, admitBeforeMs, listing);
    leaderOurs = verdict === "ours";
    if (!leaderOurs) {
      if (frozen.size === 0) return verdict;
      // the stopped leader was killed by someone else: what was already stopped was proven ours
      // and cannot have exited (stopped), so it is still killed below, by pid and start time
      break;
    }
    const found = rows.filter(
      (row) =>
        !frozen.has(row.pid) &&
        (row.pid === identity.pid ||
          row.pgid === identity.pid ||
          row.sid === identity.pid ||
          frozen.has(row.ppid)),
    );
    if (!found.length) break;
    for (const row of found) {
      attempt(() => processes.signal(row.pid, "SIGSTOP"));
      frozen.set(row.pid, row.startMs);
    }
  }
  for (const row of rows)
    if (frozen.get(row.pid) === row.startMs) attempt(() => processes.signal(row.pid, "SIGKILL"));
  // the group only while its leader is still proven ours on the latest read
  if (leaderOurs) attempt(() => processes.killGroup(identity.pid));
  return frozen;
}

/**
 * Settles recorded launch identities left by an earlier program run (or by workers of this one
 * that already ended): for each, true once nothing of it can still run. A leader proven ours is
 * stopped and killed with its whole tree, and true comes only after the table shows none of that
 * tree and no member of its group; a kill that fails or does not take within the bound leaves
 * false (retried by a later pass). Nothing unprovable is ever signalled.
 */
export async function reapOrphans(
  processes: OrphanProcesses,
  items: readonly { identity: TrustedLaunchIdentity; admitBeforeMs: number }[],
): Promise<boolean[]> {
  const table = await processes.list(rootPids(items.map((item) => item.identity)));
  const settled: (boolean | undefined)[] = [];
  const killed = new Map<number, Map<number, number>>();
  for (const [i, { identity, admitBeforeMs }] of items.entries()) {
    const verdict = orphanVerdict(identity, admitBeforeMs, table);
    if (verdict !== "ours") {
      settled[i] = verdict === "gone";
      continue;
    }
    try {
      const outcome = await freezeAndKill(processes, identity, admitBeforeMs);
      if (outcome instanceof Map) killed.set(i, outcome);
      else settled[i] = outcome === "gone";
    } catch {
      settled[i] = false;
    }
  }
  const remains = (
    listing: readonly ProcessRow[],
    identity: TrustedLaunchIdentity,
    tree: Map<number, number>,
  ) =>
    exitPending(listing, identityRoot(identity)) ||
    liveRows(listing).some(
      (row) =>
        row.pgid === identity.pid ||
        row.sid === identity.pid ||
        identity.tracked?.includes(row.pid) ||
        tree.get(row.pid) === row.startMs,
    );
  for (let attempt = 0; killed.size && attempt < KILL_VERIFY_ATTEMPTS; attempt++) {
    const rows = await processes.list(
      rootPids(
        [...killed].flatMap(([i, tree]) => {
          const { identity } = items[i] as (typeof items)[number];
          return [identity, { pid: identity.pid, tracked: [...tree.keys()] }];
        }),
      ),
    );
    for (const [i, tree] of killed)
      if (!remains(rows, (items[i] as (typeof items)[number]).identity, tree)) {
        killed.delete(i);
        settled[i] = true;
      }
    if (killed.size) await processes.pause();
  }
  return items.map((_, i) => settled[i] === true);
}

/**
 * A closed output channel, including a forcibly drained one, is never exit evidence. The verdict
 * cannot see a setsid descendant that lost its parent link unobserved ({@link exitPending}).
 */
export async function verifyMacCompletion(
  identity: TrustedLaunchIdentity,
  forced: boolean,
  processes: OrphanProcesses = macOrphanProcesses,
) {
  if (forced || identity.incompleteTree) throw Error("Darwin process exit remains pending");
  const listing = await processes.list(rootPids([identity]));
  if (
    exitPending(listing, identityRoot(identity)) ||
    liveRows(listing).some(
      (row) =>
        !Number.isSafeInteger(row.sid) ||
        !row.sid ||
        row.pid === identity.pid ||
        row.pgid === identity.pid ||
        row.sid === identity.pid ||
        identity.tracked?.includes(row.pid),
    )
  )
    throw Error("Darwin process exit remains pending");
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** `lstart` as `ps` prints it in the C locale with `TZ=UTC0`: `Sat Nov 21 04:59:07 2026`. */
function parseUtcStart(text: string): number | undefined {
  const match = /^\w{3}\s+(\w{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/.exec(text);
  if (!match) return undefined;
  const month = MONTHS.indexOf(match[1] as string);
  if (month < 0) return undefined;
  const [day, hours, minutes, seconds, year] = match.slice(2).map(Number) as [
    number,
    number,
    number,
    number,
    number,
  ];
  const ms = Date.UTC(year, month, day, hours, minutes, seconds);
  if (hours > 23 || minutes > 59 || seconds > 59 || new Date(ms).getUTCDate() !== day)
    return undefined;
  return ms;
}

function parseSessionPrefix(
  line: string,
  sessions: boolean,
): { field: string | undefined; sid: number | undefined; body: string } {
  if (!sessions) return { field: undefined, sid: undefined, body: line };
  const field = line.split(" ", 1)[0];
  let sid: number | undefined;
  if (field !== "-" && field !== undefined) {
    sid = Number(field);
    if (!Number.isSafeInteger(sid) || !sid) throw Error("Missing session");
  }
  return { field, sid, body: line.slice(line.indexOf(" ") + 1) };
}

function parseProcessRow(line: string, sessions: boolean): ProcessRow | undefined {
  const { field, sid, body } = parseSessionPrefix(line, sessions);
  const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(body);
  if (!match) throw Error("Invalid process row");
  const [, pid, ppid, pgid, stat, lstart] = match as unknown as string[];
  const exiting = stat?.startsWith("Z") || stat?.includes("E");
  if (exiting && !sessions) return undefined;
  if (field === "-" && !exiting) throw Error("Missing session");
  const startMs = parseUtcStart(lstart as string);
  if (startMs === undefined) throw Error("Invalid process start");
  return {
    ...(sid !== undefined && { sid }),
    pid: Number(pid),
    ppid: Number(ppid),
    pgid: Number(pgid),
    startMs,
    ...(exiting && { exiting: true as const }),
  };
}

/**
 * Parses `ps -axo pid=,ppid=,pgid=,stat=,lstart=` (C locale, UTC); zombies and exiting processes
 * dropped. UTC has no repeated hour, so no start time is ambiguous. With `sessions`, each line
 * starts with its session ({@link DARWIN_SNAPSHOT}), and a Z/E row, whose session `-` cannot be
 * read, is kept as an `exiting` row ({@link exitPending}).
 */
export function parseProcessTable(text: string, sessions = false): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const row = parseProcessRow(line, sessions);
    if (row !== undefined) rows.push(row);
  }
  if (sessions && (!rows.length || new Set(rows.map((r) => r.pid)).size !== rows.length)) {
    throw Error("Incomplete process table");
  }
  return rows;
}

const ignoreGone = (send: () => void) => {
  try {
    send();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
};
// Darwin ps masks sess. A process lost before getsid may have forked since ps,
// so reconcile against a second full listing, including new groups and orphans.
// A listing spans several instants, so a Z/E row may hide a child forked after
// its slot was read. Such rows are printed with session '-' for the caller to
// judge against its tree. A related Z/E row also takes a second listing, which
// drops a row already exiting in the first: it exited before that listing began.
// The arguments are the caller's tree roots. Without them every row is related.
// With them, a row is related when it is in a root's group or session, its
// parent is in the tree, launchd adopted it, or its parent is unlisted. Other
// vanished rows are dropped: their session is their unrelated parent's or new.
export const DARWIN_SNAPSHOT = `
import os, subprocess, sys, time
until = time.monotonic() + 4
roots = set(map(int, sys.argv[1:])) if len(sys.argv) > 1 else None

def check_time():
    if time.monotonic() >= until:
        raise RuntimeError('Unstable Darwin process table')

def listing():
    check_time()
    ps = subprocess.Popen(['/bin/ps','-axo','pid=,ppid=,pgid=,stat=,lstart='],stdout=subprocess.PIPE,text=True)
    try:
        data = ps.communicate(timeout=max(0, until - time.monotonic()))[0]
    except subprocess.TimeoutExpired:
        ps.kill()
        ps.wait()
        raise RuntimeError('Unstable Darwin process table')
    if ps.returncode:
        raise RuntimeError('Process table unavailable')
    table = {}
    exiting = {}
    seen = set()
    for line in data.splitlines():
        fields = line.split()
        pid = int(fields[0])
        if pid in seen:
            raise RuntimeError('Duplicate process')
        seen.add(pid)
        if pid == ps.pid:
            continue
        if fields[3].startswith('Z') or 'E' in fields[3]:
            exiting[pid] = line
            continue
        table[pid] = line
    if not table:
        raise RuntimeError('Empty process table')
    return table, seen, exiting

def identity(line):
    fields = line.split(None, 4)
    return fields[2], fields[4].strip()

def tree(table, sessions):
    if roots is None:
        return set()
    family = set(roots)
    for pid, line in table.items():
        if int(line.split()[2]) in roots or sessions.get(pid) in roots:
            family.add(pid)
    while True:
        size = len(family)
        for pid, line in table.items():
            if int(line.split()[1]) in family:
                family.add(pid)
        if len(family) == size:
            return family

def related(line, family, listed):
    if roots is None:
        return True
    pid, ppid, pgid = map(int, line.split()[:3])
    return (pid in family or ppid in family or pgid in roots or ppid == 1
            or (ppid != 0 and ppid not in listed))

for attempt in range(128):
    if attempt:
        check_time()
        time.sleep((1 + os.urandom(1)[0] % 8) / 1000)
    started = time.time()
    table, _, exiting = listing()
    previous = {}
    sessions = {}
    missing = set()
    for pid in table:
        try:
            sessions[pid] = os.getsid(pid)
        except ProcessLookupError:
            missing.add(pid)
    listed = set(table) | set(exiting)
    family = tree(table, sessions)
    for pid in [pid for pid in missing if not related(table[pid], family, listed)]:
        missing.discard(pid)
        del table[pid]
    hidden = [pid for pid, line in exiting.items() if related(line, family, listed)]
    if missing or hidden:
        current, seen, current_exiting = listing()
        ended = time.time()
        if missing.intersection(seen) or not 0 <= ended - started <= 4:
            continue
        # A session change requires setsid, which changes the group of a
        # non-leader. Reuse evidence only for unchanged rows older than this
        # scan. Pad the second-resolution lstart window for small clock steps.
        recent = {time.strftime('%a %b %e %H:%M:%S %Y', time.gmtime(t))
                  for t in range(int(started) - 2, int(ended) + 2)}
        consistent = True
        listed = set(current) | set(current_exiting)
        for pid, line in list(current.items()):
            if (pid not in sessions or table.get(pid) != line
                    or line.split(None, 4)[4].strip() in recent):
                try:
                    sid = os.getsid(pid)
                except ProcessLookupError:
                    if related(line, tree(current, sessions), listed):
                        consistent = False
                        break
                    del current[pid]
                    continue
                if pid in sessions and sessions[pid] != sid:
                    consistent = False
                    break
                sessions[pid] = sid
        if not consistent:
            continue
        table = current
        previous = exiting
        exiting = current_exiting
    rows = [str(sessions[pid])+' '+line for pid, line in table.items()]
    rows += ['- '+line for pid, line in exiting.items()
             if pid not in previous or identity(previous[pid]) != identity(line)]
    check_time()
    print(*rows, sep='\\n')
    break
else:
    raise RuntimeError('Unstable Darwin process table')
`;
export const macOrphanProcesses: OrphanProcesses = {
  list: (roots) =>
    new Promise((resolve, reject) => {
      execFile(
        "/usr/bin/python3",
        ["-I", "-S", "-c", DARWIN_SNAPSHOT, ...(roots ?? []).map(String)],
        {
          encoding: "utf8",
          timeout: 10_000,
          maxBuffer: 16 * 1024 * 1024,
          env: { LC_ALL: "C", TZ: "UTC0" },
        },
        (error, stdout, stderr) => {
          if (error || stderr) return reject(error ?? Error("Incomplete process snapshot"));
          try {
            resolve(parseProcessTable(stdout, true));
          } catch (failure) {
            reject(failure);
          }
        },
      );
    }),
  signal: (pid, signal) => ignoreGone(() => process.kill(pid, signal)),
  killGroup: (pgid) => ignoreGone(() => process.kill(-pgid, "SIGKILL")),
  pause: () => new Promise((resolve) => setTimeout(resolve, 50)),
};
