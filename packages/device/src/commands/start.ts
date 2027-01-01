import type { spawn } from "node:child_process";
import { homedir } from "node:os";
import type { Connection } from "../client.js";
import { CommandLog } from "../command-log.js";
import { DEVICE_ID_PATTERN, machineDirOfConnection } from "../connections.js";
import type { LiveStatus } from "../control/protocol.js";
import { startControlServer } from "../control/server.js";
import { SANDBOX_INSTALL_HINT } from "../exec/sandbox-messages.js";
import { KeepAwake } from "../keep-awake.js";
import {
  beginRun,
  finishRun,
  markCrashed,
  markReconciled,
  needsReconcile,
  operationOpen,
  type RunHandle,
  receiptAdvice,
  recoverLogoutReceipts,
} from "../logout-confirmation.js";
import { hasStores, inspectStores } from "../logout-evidence.js";
import {
  acquireMutation,
  ConnectionBusy,
  type MutationHandle,
  type OwnershipTarget,
  type RuntimeOwner,
} from "../logout-ownership.js";
import { readOperations } from "../operations.js";
import { type ProcessLookup, readRunningPid, removePid, writePid } from "../pid.js";
import { hasLoginService } from "../service/installed.js";
import { rotateServiceLog } from "../service/launchd.js";
import { LAUNCHD_EXIT_MS, SYSTEMD_EXIT_MS, startedByServiceManager } from "../service/manager.js";
import { pendingHostEvents } from "../services/host-events.js";
import { MissingStopReceipt } from "../services/supervisor/host.js";
import { connectStaged, type Revocation, type StagedConnectOptions } from "../staged-connect.js";
import type { StagedDevice } from "../staged-device.js";
import {
  type Credential,
  DEFAULT_KEEP_AWAKE,
  isCurrentCredential,
  type KeepAwakeMode,
  LOG_IN_AGAIN_MESSAGE,
  readCredential,
} from "../state.js";
import { PROGRAM_BIN_PATH, PROGRAM_VERSION } from "../version.js";
import { WakeDetector } from "../wake.js";

export interface StartDeps {
  stateDir: string;
  /** How long a settle-only session waits for what it owes to be acknowledged (default 60 s). */
  settleMs?: number;
  out: (line: string) => void;
  err: (line: string) => void;
  /** Where the login service would be installed, and on which platform (default: this machine). */
  service?: { home: string; platform: NodeJS.Platform };
  /** The process whose signals stop and drain the program. */
  proc?: Pick<NodeJS.Process, "on" | "off" | "pid"> & Partial<Pick<NodeJS.Process, "exit">>;
  kill?: typeof process.kill;
  ps?: ProcessLookup;
  /** The environment (default: process.env): tells whether the service manager started this. */
  env?: Record<string, string | undefined>;
  /**
   * Builds the program's parts for the credential: one verified operation backend, the per-credential session states, the consent and the services.
   */
  createStaged?: (cred: Credential) => Promise<StagedDevice> | StagedDevice;
  connectStaged?: typeof connectStaged;
  /** Whether the OS sandbox can run here (default: the runtime's check, `sandboxAvailability`). */
  sandboxAvailable?: () => { ok: true } | { ok: false; reason: string };
  /** Test seams for keep-awake: the holder's spawn, the wake detector and the check period. */
  keepAwakeSpawn?: typeof spawn;
  wake?: WakeDetector;
  /** How often keep-awake is applied again and a wake is looked for (default 2 s). */
  tickMs?: number;
}

/** `start`: connect and serve in the foreground until stopped, drained, revoked or replaced. */
export async function start(deps: StartDeps): Promise<number> {
  const { stateDir, out, err } = deps;
  const proc = deps.proc ?? process;
  let cred: Credential | undefined;
  try {
    cred = readCredential(stateDir);
  } catch (e) {
    err((e as Error).message);
    return 1;
  }
  if (cred === undefined) {
    // A deliberate stop: exit 0, which the service manager does not restart (launchd
    // `KeepAlive { SuccessfulExit: false }`, systemd `Restart=on-failure`) until someone logs in
    // and starts it.
    err("Not logged in. Run capybara-device login --url <url> first.");
    return 0;
  }
  // Keep the authenticated enrollment for upgrade settlement. Only protocol 10 is spoken.
  if (!isCurrentCredential(cred) && cred.protocol !== 8) {
    err(LOG_IN_AGAIN_MESSAGE);
    return 1;
  }
  if (deps.createStaged === undefined) {
    err("capybara-device start: no execution backend is available in this build");
    return 1;
  }
  // the program still serves without the OS sandbox (host services, approved calls outside it):
  // it reports sandboxed commands unavailable, and says here what to install (in the background:
  // the check never delays serving)
  void (async () => {
    try {
      const available =
        deps.sandboxAvailable?.() ??
        (await import("../exec/sandbox-check.js")).sandboxAvailability();
      if (!available.ok)
        err(
          `Sandboxed commands cannot run here yet (${available.reason}): ${SANDBOX_INSTALL_HINT}.`,
        );
    } catch (e) {
      err(`The OS sandbox check failed: ${(e as Error).message}`);
    }
  })();
  const where = deps.service ?? { home: homedir(), platform: process.platform };
  if (
    DEVICE_ID_PATTERN.test(cred.deviceId) &&
    hasLoginService(where.home, where.platform, cred.deviceId) &&
    !startedByServiceManager(deps.env ?? process.env, cred.deviceId, proc.pid)
  ) {
    // Started in a terminal while a service is installed: say how to control the installed one.
    // The service manager runs exactly this command, so it must keep working, without the hint.
    out(
      `capybara-device runs as a login service on this machine. Restart it with: capybara-device service restart -c ${cred.deviceId}`,
    );
  }
  // registration happens under the connection's mutation lock; the runtime lock is held from
  // here through the last write and the pid file's removal
  let mutation: MutationHandle;
  let runtime: RuntimeOwner;
  try {
    mutation = await acquireMutation({
      machineDir: machineDirOfConnection(stateDir),
      deviceId: cred.deviceId,
    });
  } catch (e) {
    if (!(e instanceof ConnectionBusy)) throw e;
    err(e.message);
    return 1;
  }
  try {
    runtime = await mutation.acquireRuntime(0);
  } catch (e) {
    mutation.release();
    if (!(e instanceof ConnectionBusy)) throw e;
    err(
      `capybara-device is already running. Stop it first: capybara-device stop -c ${cred.deviceId}`,
    );
    return 1;
  }
  try {
    return await registered(deps, cred, proc, where, mutation, runtime);
  } finally {
    mutation.release();
    runtime.release();
  }
}

async function registered(
  deps: StartDeps,
  cred: Credential,
  proc: Pick<NodeJS.Process, "on" | "off" | "pid"> & Partial<Pick<NodeJS.Process, "exit">>,
  where: { home: string; platform: NodeJS.Platform },
  mutation: MutationHandle,
  runtime: RuntimeOwner,
): Promise<number> {
  const { stateDir, out, err } = deps;
  rotateServiceLog(stateDir);
  const running = readRunningPid(stateDir, {
    ...(deps.kill && { kill: deps.kill }),
    ...(deps.ps && { ps: deps.ps }),
  });
  if (running !== undefined && running !== proc.pid) {
    mutation.release();
    err(
      `capybara-device is already running (pid ${running}). Stop it first: capybara-device stop -c ${cred.deviceId}`,
    );
    return 1;
  }
  // Signals arriving while the program is still being prepared are applied once connected.
  let conn: Connection | undefined;
  let stopRequested = false;
  let drainRequested = false;
  let device: StagedDevice | undefined;
  // the live status the control socket answers: built from the credential, then followed through
  // the connection's state changes (never the credential itself)
  const keepAwake = new KeepAwake({
    platform: where.platform,
    pid: proc.pid,
    ...(deps.keepAwakeSpawn && { spawn: deps.keepAwakeSpawn }),
  });
  const wake = deps.wake ?? new WakeDetector();
  // keep awake is a device setting: the deployment sends it after each hello and on change
  let mode: KeepAwakeMode = DEFAULT_KEEP_AWAKE;
  let live: LiveStatus = {
    pid: proc.pid,
    version: PROGRAM_VERSION,
    url: cred.url,
    orgId: cred.orgId,
    deviceId: cred.deviceId,
    connection: "starting",
    since: new Date().toISOString(),
    keepAwake: { mode, held: false },
  };
  let publish: (s: LiveStatus) => void = () => {};
  const setState = (s: { connection: LiveStatus["connection"]; reason?: string }): void => {
    if (live.connection === "draining" && s.connection !== "draining") return;
    const { offlineReason: _old, ...rest } = live;
    const next: LiveStatus = {
      ...rest,
      connection: s.connection,
      ...(s.connection === "offline" && s.reason !== undefined && { offlineReason: s.reason }),
      since: s.connection === live.connection ? live.since : new Date().toISOString(),
    };
    const changed = JSON.stringify(next) !== JSON.stringify(live);
    live = next;
    refresh(changed);
  };
  /**
   * Applies keep-awake for the state now (the device setting, connection, running operations) and follows
   * it in the live status; publishes when the status changed (or `changed` says it did).
   */
  const refresh = (changed = false): void => {
    keepAwake.update({
      mode,
      connected: live.connection === "online",
      busy: (device?.owner?.running?.list().length ?? 0) > 0,
    });
    const { unavailable, ...held } = keepAwake.state();
    const next: LiveStatus = {
      ...live,
      keepAwake: { ...held, ...(unavailable !== undefined && { unavailable }) },
    };
    const moved = changed || JSON.stringify(next) !== JSON.stringify(live);
    live = next;
    if (moved) publish(live);
  };
  /** The deployment's `settings`: keep awake applies at once, without a restart. */
  const onSettings = (s: { keepAwake: KeepAwakeMode }): void => {
    mode = s.keepAwake;
    refresh();
  };
  const tick = (): void => {
    const woke = wake.check();
    if (woke !== undefined) {
      live = { ...live, lastWakeAt: woke };
      (device?.owner?.log ?? new CommandLog(stateDir)).append({
        time: woke,
        op: "wake",
        tag: null,
        actor: null,
        exitCode: null,
      });
      refresh(true);
    } else refresh();
  };
  const onStop = (): void => {
    stopRequested = true;
    conn?.stop();
  };
  const onDrain = (): void => {
    if (drainRequested) return;
    drainRequested = true;
    setState({ connection: "draining" });
    out("Draining: no new commands; stopping when the running ones finish.");
    conn?.drain();
  };
  const ticker = setInterval(tick, deps.tickMs ?? 2000);
  ticker.unref();
  const managed = startedByServiceManager(deps.env ?? process.env, cred.deviceId, proc.pid);
  // The CLI never releases a live program's lock early. If a scan or a predecessor
  // hangs, exit before the manager kills us. Recovery sees the unfinished run.
  let deadline: NodeJS.Timeout | undefined;
  const terminate = () => {
    if (managed && !deadline) {
      deadline = setTimeout(
        () => {
          err(
            "Service shutdown deadline reached. Unconfirmed work requires recovery before logout.",
          );
          proc.exit?.(1);
        },
        where.platform === "darwin" ? LAUNCHD_EXIT_MS : SYSTEMD_EXIT_MS,
      ).unref();
    }
    onStop();
  };
  proc.on("SIGTERM", terminate);
  proc.on("SIGINT", onStop);
  proc.on("SIGUSR2", onDrain);
  writePid(stateDir, proc.pid, PROGRAM_VERSION, PROGRAM_BIN_PATH);
  // the local control socket (decision 3): a path it cannot use leaves the program serving
  const control = await startControlServer({
    stateDir,
    status: () => live,
    running: () => device?.owner?.running?.list() ?? [],
    drain: onDrain,
    stop: onStop,
  }).catch((e: unknown) => ({ unavailable: (e as Error).message }));
  if ("unavailable" in control)
    err(`capybara-device: control socket unavailable: ${control.unavailable}`);
  else publish = (s) => control.publish(s);
  // registered: logout may now take the mutation lock and ask this program to stop
  mutation.release();
  try {
    const served = await serveStaged(
      deps,
      cred,
      { target: mutation.target, runtime, pid: proc.pid },
      {
        stopRequested: () => stopRequested,
        drainRequested: () => drainRequested,
        built: (d) => {
          device = d;
          d.owner?.running?.subscribe(() => refresh());
        },
        connected: (c) => {
          conn = c;
        },
        onState: setState,
        onSettings,
      },
    );
    if (served.open && managed && served.code !== 0) return 0;
    if (served.settleOnly === undefined) return served.code;
    // an open logout or re-login: what was owed is reported, no new work was taken. Under the
    // service manager a deliberate exit 0 (no KeepAlive / Restart= loop); run directly, nonzero
    if (managed) return 0;
    err(
      served.settleOnly === "settled"
        ? `A logout or re-login of ${cred.deviceId} is open: nothing new runs. Finish it: capybara-device logout -c ${cred.deviceId}`
        : `A logout or re-login of ${cred.deviceId} is open and not everything owed was reported. Finish it: capybara-device logout -c ${cred.deviceId}`,
    );
    return 1;
  } finally {
    clearInterval(ticker);
    keepAwake.dispose();
    if (!("unavailable" in control)) await control.close();
    clearTimeout(deadline);
    proc.off("SIGTERM", terminate);
    proc.off("SIGINT", onStop);
    proc.off("SIGUSR2", onDrain);
    removePid(stateDir, proc.pid);
  }
}

/** How long a settle-only session waits for what it owes to be acknowledged (default 60 s). */
export const SETTLE_ONLY_MS = 60_000;

/** The run a {@link serveStaged} call belongs to. */
interface RunContext {
  target: OwnershipTarget;
  runtime: RuntimeOwner;
  pid: number;
}

/** The end of a served run: its exit code, and for a settle-only session whether it settled. */
type Served = { code: number; settleOnly?: "settled" | "unsettled"; open?: boolean };

function readCredentialOrUndefined(stateDir: string): Credential | undefined {
  try {
    return readCredential(stateDir);
  } catch {
    return undefined; // unreadable now: keep serving the credential it started with
  }
}

async function disposeAndFinishRun(
  device: StagedDevice,
  run: RunHandle | undefined,
  err: (line: string) => void,
  pendingLogout = false,
): Promise<void> {
  const failures: unknown[] = [];
  await device.dispose().catch((e: unknown) => {
    failures.push(e);
    // A pending logout names the exact service and tree at its gate.
    if (pendingLogout && run === undefined && e instanceof MissingStopReceipt) return;
    err(`Cleanup failed: ${(e as Error).message}`);
  });
  if (run !== undefined) await finishRun(run, failures);
}

/** The logout CLI has its own final gate. Direct start must explain a blocked logout here. */
function localLogoutResult(
  target: OwnershipTarget,
  dir: string,
  directError?: StartDeps["err"],
  after?: { revoked: boolean },
): Served | undefined {
  const raw = readOperations(target.machineDir, target.deviceId);
  if (typeof raw === "string" || raw.logout?.phase !== "pending") return;
  const left = recoverLogoutReceipts(target);
  const local = left.outstanding.filter((o) => o.receiptService);
  if (local.length) {
    const revoked = !!raw.logout.forget || after?.revoked;
    if (
      !after &&
      !revoked &&
      (pendingHostEvents(dir) || left.outstanding.some((o) => o.settleable))
    )
      return;
    directError?.(
      [
        `The credential of ${target.deviceId} was kept.`,
        ...local.map((o) => o.item),
        revoked
          ? "The deployment revoked this credential. Keep the local records and ask your administrator for help."
          : receiptAdvice(target.deviceId),
      ].join("\n"),
    );
    return { code: 1, open: true };
  }
  if (
    !directError &&
    !left.outstanding.length &&
    !left.indeterminate.length &&
    !pendingHostEvents(dir)
  )
    return { code: 0, open: true };
}

const EVENT_SETTLE_MS = 3000;

function startSettleMonitor(
  conn: Connection,
  target: OwnershipTarget,
  dir: string,
  isOnline: () => boolean,
  onSettled: () => void,
  tickMs: number | undefined,
  settleMs: number | undefined,
): () => void {
  let settled = false;
  const { machineDir, deviceId } = target;
  const raw = readOperations(machineDir, deviceId);
  const pending = typeof raw !== "string" && raw.logout?.phase === "pending";
  const events = pending && pendingHostEvents(dir);
  const owed = pending ? inspectStores(machineDir, deviceId, raw).outstanding : [];
  const brief = owed.some((o) => o.receiptService) || (events && !owed.some((o) => o.settleable));
  const limit = settleMs ?? SETTLE_ONLY_MS;
  let eventDeadline: NodeJS.Timeout | undefined;
  // ends once connected and the cold reader finds nothing a session clears, or at the deadline
  const watch = setInterval(
    () => {
      if (!isOnline() || settled) return;
      const left = inspectStores(
        target.machineDir,
        target.deviceId,
        readOperations(target.machineDir, target.deviceId),
      );
      if (left.outstanding.some((o) => o.settleable) || left.indeterminate.length > 0) return;
      if (events && pendingHostEvents(dir)) {
        // Ordinary reports have their own deadline. Do not spend its remainder on events.
        eventDeadline ??= setTimeout(() => conn.stop(), EVENT_SETTLE_MS).unref();
        return;
      }
      settled = true;
      onSettled();
      conn.drain();
    },
    tickMs ?? (brief ? 100 : 2000),
  );
  watch.unref();
  const deadline = setTimeout(() => conn.stop(), brief ? Math.min(limit, EVENT_SETTLE_MS) : limit);
  deadline.unref();
  return () => {
    clearTimeout(eventDeadline);
    clearInterval(watch);
    clearTimeout(deadline);
  };
}

/**
 * The start proper (device protocol 10), under the runtime lock: a previous run that never wrote
 * its stop is marked crashed and reconciled (runtime verification and command journal recovery:
 * leftovers are stopped or reported lost, never started again) before anything is admitted; then
 * a new run and {@link connectStaged}. With a logout or re-login open the session settles only:
 * it reports what is owed and admits no new work.
 */
async function serveStaged(
  deps: StartDeps & { settleMs?: number; onRevoked?: (why: Revocation) => void },
  cred: Credential,
  ctx: RunContext,
  signals: {
    stopRequested: () => boolean;
    drainRequested: () => boolean;
    built: (device: StagedDevice) => void;
    connected: (conn: Connection) => void;
    onState: NonNullable<StagedConnectOptions["onState"]>;
    onSettings: NonNullable<StagedConnectOptions["onSettings"]>;
  },
): Promise<Served> {
  const { stateDir, out, err } = deps;
  const { machineDir, deviceId } = ctx.target;
  const previous = readOperations(machineDir, deviceId);
  const reconcile = needsReconcile(previous, hasStores(machineDir, deviceId));
  // with a logout or re-login open, even an early failure is a deliberate exit under the manager
  const open = typeof previous !== "string" && operationOpen(previous);
  if (typeof previous !== "string" && previous.run?.state === "running") markCrashed(ctx.runtime);
  let device: StagedDevice;
  try {
    device = await (deps.createStaged as NonNullable<StartDeps["createStaged"]>)(cred);
  } catch (e) {
    err(`Cannot start: ${(e as Error).message}`);
    return { code: 1, open };
  }
  signals.built(device);
  try {
    await device.initialize();
  } catch (error) {
    err(`Cannot verify this device or recover its command journal: ${(error as Error).message}`);
    await device.dispose().catch(() => {});
    return { code: 1, open };
  }
  let run: RunHandle | undefined;
  try {
    if (reconcile) markReconciled(ctx.runtime, ctx.pid);
    if (!signals.stopRequested())
      run = await beginRun({ target: ctx.target }, ctx.runtime, ctx.pid);
  } catch (e) {
    // a record write failed (or the lock was lost): nothing is admitted, what was built is released
    err(`Cannot record this run: ${(e as Error).message}`);
    await device.dispose().catch(() => {});
    return { code: 1, open };
  }
  if (signals.stopRequested()) {
    // stopped before it connected: release what construction acquired
    await disposeAndFinishRun(device, run, err);
    return { code: 0 };
  }
  // the open-operation check and the new run are one record update (above): a logout that opened
  // first is seen there, one that opens later finds the run and stops it
  const settleOnly = run === undefined;
  if (settleOnly) {
    const result = localLogoutResult(ctx.target, cred.dir, deps.onRevoked ? undefined : err);
    if (result) {
      await disposeAndFinishRun(device, run, err, true);
      return result;
    }
    try {
      device.drainTarget?.().lifecycle.beginDrain();
    } catch {
      // no backend to drain: nothing can be admitted through it either
    }
  }
  let online = false;
  let revoked = false;
  const conn = (deps.connectStaged ?? connectStaged)(device, {
    err,
    onState: (s) => {
      if (s.connection === "online") online = true;
      signals.onState(s);
    },
    onSettings: signals.onSettings,
    // read before each reconnect only: a new login while running discards the old credential's
    // state (B-3)
    credential: () => readCredentialOrUndefined(stateDir),
    ...(settleOnly && { settleOnly: true }),
    onRevoked: (why) => {
      revoked = true;
      deps.onRevoked?.(why);
    },
  });
  signals.connected(conn);
  if (signals.drainRequested()) conn.drain();
  let settled = false;
  let stopMonitor: (() => void) | undefined;
  if (settleOnly) {
    out(`capybara-device: settling device ${cred.deviceId} (a logout or re-login is open)`);
    stopMonitor = startSettleMonitor(
      conn,
      ctx.target,
      cred.dir,
      () => online,
      () => {
        settled = true;
      },
      deps.tickMs,
      deps.settleMs,
    );
  } else {
    out(`capybara-device: serving device ${cred.deviceId}`);
  }
  let code: number;
  try {
    code = await conn.done;
  } finally {
    stopMonitor?.();
    // The connection ends only for good (a network loss reconnects inside it and never gets
    // here): stopped or drained here (`stop`, `drain`, SIGTERM / SIGINT), the deployment's stop,
    // the machine deleted or revoked (4003), its credential refused (401), replaced (4002), a new
    // login, an outdated program (426). The program ends, and every service it runs ends with it,
    // host services included, so nothing outside the sandbox outlives the program and the process
    // can exit (the kernel relies on it to settle a deleted device's owed host service stops).
    await disposeAndFinishRun(
      device,
      run,
      err,
      typeof previous !== "string" && previous.logout?.phase === "pending",
    );
  }
  if (!settleOnly) return { code };
  return settlementOutcome(ctx.target, cred.dir, deps.onRevoked ? undefined : err, {
    code,
    revoked,
    settled,
  });
}

function settlementOutcome(
  target: OwnershipTarget,
  dir: string,
  directError: StartDeps["err"] | undefined,
  status: { code: number; revoked: boolean; settled: boolean },
): Served {
  if (directError) {
    const blocked = localLogoutResult(target, dir, directError, status);
    if (blocked) return blocked;
  }
  return { code: status.code, settleOnly: status.settled ? "settled" : "unsettled" };
}

/**
 * Logout's own settle-only session, under the owner's runtime lock: reconciles a crashed run and
 * reports what a session clears, admitting no new work. Whether everything was then found settled
 * is for the caller's gates to judge.
 */
export async function settleConnection(
  deps: Pick<
    StartDeps,
    "stateDir" | "out" | "err" | "createStaged" | "connectStaged" | "tickMs"
  > & {
    settleMs?: number;
  },
  cred: Credential,
  target: OwnershipTarget,
  runtime: RuntimeOwner,
): Promise<{ code: number; revoked?: Revocation }> {
  if (deps.createStaged === undefined) {
    deps.err("capybara-device logout: no execution backend is available in this build");
    return { code: 1 };
  }
  let revoked: Revocation | undefined;
  let online = false;
  const served = await serveStaged(
    {
      ...deps,
      onRevoked: (why) => {
        revoked = why;
      },
    },
    cred,
    { target, runtime, pid: process.pid },
    {
      stopRequested: () => false,
      drainRequested: () => false,
      built: () => {},
      connected: () => {},
      onState: (s) => {
        if (s.connection === "online") online = true;
      },
      onSettings: () => {},
    },
  );
  if (online && !revoked && pendingHostEvents(cred.dir))
    deps.err(
      "Host service events remain unacknowledged. The deployment may not show the final task status.",
    );
  return { code: served.code, ...(revoked !== undefined && { revoked }) };
}
