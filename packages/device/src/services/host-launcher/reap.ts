import type { ChildProcess } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { liveRows, macOrphanProcesses, rootPids } from "../../exec/mac-orphans.js";
import type { HostContainment } from "../host-containment.js";
import type { ServiceLaunch } from "../supervisor.js";
import { guardFrozenLeader } from "./guards.js";
import {
  exitHidden,
  hostSessions,
  processRow,
  readProcesses,
  remains,
  stoppedLeader,
  track,
} from "./process-scan.js";
import {
  GROUP_CHECK_MS,
  HOST_SCAN_TIMEOUT_MS,
  type HostProcessRecord,
  type HostRow,
  type HostScanOptions,
  type HostServiceLauncherOptions,
  MIN_TERM_GRACE_MS,
  OBSERVE_SCANS,
  recordHostProcess,
} from "./records.js";

export interface HostLaunchState {
  registered: HostProcessRecord | undefined;
  releaseAttempted: boolean;
  released: boolean;
  quiesced: boolean;
  /** Why the pre-stop observation failed; reported as the cause of an unconfirmed exit. */
  observationError?: unknown;
}

/** Signals the whole group (it leads its own: pgid = its pid); false when none is left. */
export function signalProcessGroup(pgid: number | undefined, sig: NodeJS.Signals | 0): boolean {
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
}

async function waitForStoppedLeader(
  registered: HostProcessRecord,
  deadline: number,
  starts: Map<string, string>,
  guard: ReturnType<typeof guardFrozenLeader>,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    if (
      process.platform === "linux" &&
      (guard.exitCode !== null || guard.signalCode !== null || guard.stdin.destroyed)
    )
      throw Error("Host suspension guard unavailable");
    if (stoppedLeader(registered, deadline, starts)) return;
    const remaining = deadline - Date.now();
    if (process.platform !== "linux" || attempt >= 4 || remaining <= GROUP_CHECK_MS)
      throw Error("Host leader not stopped");
    await new Promise((resolve) => setTimeout(resolve, GROUP_CHECK_MS));
  }
}

async function freezeAndObserveLeader(
  child: ChildProcess,
  state: HostLaunchState,
  req: ServiceLaunch,
  o: HostServiceLauncherOptions,
  deadline: number,
  signalGroup: (sig: NodeJS.Signals | 0) => boolean,
): Promise<void> {
  if (
    !state.registered ||
    state.registered.group ||
    !o.recordDir ||
    !state.released ||
    child.exitCode !== null ||
    child.signalCode !== null
  )
    return;
  const registered = state.registered;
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
    await waitForStoppedLeader(registered, deadline, starts, guard);
    // Each scan is bounded by the stop's grace, or by one scan's own
    // timeout when the grace is shorter, as the synchronous scan was.
    const observeBy = Math.max(deadline, Date.now() + HOST_SCAN_TIMEOUT_MS);
    const scan: () => HostScanOptions = () => ({
      signal: AbortSignal.timeout(Math.max(1, observeBy - Date.now())),
      roots: rootPids([registered]),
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
          r.pid === leader.pid && r.ppid === process.pid && r.pgid === r.pid && r.sid === r.pid,
      )
    )
      throw Error("Host leader unavailable before stop");
    // Reviewed services keep every launcher in this session. A session
    // record permits another exit check, never confirmation on its own.
    if (!track(registered, rows, await readProcesses(scan()))) throw Error("Incomplete family");
    // A lone Linux leader still needs the final frozen check and a verified
    // SIGKILL exit. Keep its durable veto until that proof is complete.
    const observed =
      (process.platform !== "linux" || registered.tracked?.length) &&
      registered.tracked?.every(
        (pid) =>
          rows.some((row) => row.pid === pid && row.sid === leader.pid) && registered.starts?.[pid],
      )
        ? { ...registered, observation: "session" as const }
        : registered;
    if (process.platform === "linux" && Date.now() >= deadline)
      throw Error("Host stop deadline elapsed");
    (o.saveObservation ?? recordHostProcess)(o.recordDir, req.name, observed);
    state.registered = observed;
    // A Z/E row the retries could not clear may hide a member: never treat the
    // leader as alone; the group gets the normal SIGTERM and then SIGKILL.
    if (
      !observed.tracked?.length &&
      !exitHidden(observed, listing) &&
      stoppedLeader(observed, deadline, starts)
    )
      state.quiesced = child.kill("SIGKILL");
  } catch (error) {
    // Dispatch cleanup even on a failed observation or durable write.
    state.observationError = error;
  } finally {
    if (frozen && !state.quiesced) {
      try {
        if (!child.kill("SIGCONT")) signalGroup("SIGKILL");
      } catch {
        signalGroup("SIGKILL");
      }
    }
    guard?.stdin.end("done");
  }
}

/**
 * A verified sole leader is killed while stopped. Otherwise dispatch
 * group cleanup without certifying that no unobserved launcher survived.
 */
export async function reapHostGroup(params: {
  child: ChildProcess;
  state: HostLaunchState;
  req: ServiceLaunch;
  o: HostServiceLauncherOptions;
  containment: HostContainment;
  token: string;
  graceMs: number;
  signalGroup: (sig: NodeJS.Signals | 0) => boolean;
  exited: Promise<{ code: number | null }>;
}): Promise<void> {
  const { child, state, req, o, containment, token, graceMs, signalGroup, exited } = params;
  const deadline = Date.now() + graceMs;
  await freezeAndObserveLeader(child, state, req, o, deadline, signalGroup);
  if (!state.quiesced) {
    // The observation may have used the grace: keep a minimum SIGTERM grace.
    const termBy = Math.max(deadline, Date.now() + Math.min(graceMs, MIN_TERM_GRACE_MS));
    signalGroup(state.released || !state.registered ? "SIGTERM" : "SIGKILL");
    while (Date.now() < termBy && signalGroup(0))
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(GROUP_CHECK_MS, termBy - Date.now())),
      );
    if (signalGroup(0)) signalGroup("SIGKILL");
  }
  await exited;
  if (state.registered?.group && !containment.groups.empty(state.registered.group, token, true))
    throw Error("Host cgroup exit pending");
  while (signalGroup(0)) await new Promise((resolve) => setTimeout(resolve, GROUP_CHECK_MS));
}

export async function verifyAndConfirmHostExit(params: {
  child: ChildProcess;
  state: HostLaunchState;
  req: ServiceLaunch;
  o: HostServiceLauncherOptions;
  containment: HostContainment;
  token: string;
}): Promise<void> {
  const { child, state, req, o, containment, token } = params;
  const registered = state.registered;
  if (!registered || (!o.recordDir && !req.hostLifecycle)) return;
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
    state.releaseAttempted &&
    (!state.quiesced || child.signalCode !== "SIGKILL")
  )
    throw Error("Host pre-stop observation unavailable", { cause: state.observationError });
  if (o.recordDir) {
    const persisted = JSON.parse(
      readFileSync(join(o.recordDir, `${req.name}.json`), "utf8"),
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
      observation: state.releaseAttempted ? "quiesced" : "neverReleased",
    });
  }
  req.hostLifecycle?.confirmExit(req.name, token);
  if (o.recordDir) rmSync(join(o.recordDir, `${req.name}.json`), { force: true });
  if (registered.group) containment.groups.release(registered.group, token);
}
