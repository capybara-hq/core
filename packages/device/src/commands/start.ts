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
  acquireMutation,
  ConnectionBusy,
  type MutationHandle,
  type RuntimeOwner,
} from "../logout-ownership.js";
import { type ProcessLookup, readRunningPid, removePid, writePid } from "../pid.js";
import { hasLoginService } from "../service/installed.js";
import { rotateServiceLog } from "../service/launchd.js";
import { startedByServiceManager } from "../service/manager.js";
import { connectStaged, type StagedConnectOptions } from "../staged-connect.js";
import type { StagedDevice } from "../staged-device.js";
import {
  type Credential,
  DEFAULT_KEEP_AWAKE,
  isCurrentCredential,
  type KeepAwakeMode,
  LOG_IN_AGAIN_MESSAGE,
  readCredential,
} from "../state.js";
import { PROGRAM_VERSION } from "../version.js";
import { WakeDetector } from "../wake.js";

export interface StartDeps {
  stateDir: string;
  out: (line: string) => void;
  err: (line: string) => void;
  /** Where the login service would be installed, and on which platform (default: this machine). */
  service?: { home: string; platform: NodeJS.Platform };
  /** The process whose signals stop and drain the program. */
  proc?: Pick<NodeJS.Process, "on" | "off" | "pid">;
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
    return await registered(deps, cred, proc, where, mutation);
  } finally {
    mutation.release();
    runtime.release();
  }
}

async function registered(
  deps: StartDeps,
  cred: Credential,
  proc: Pick<NodeJS.Process, "on" | "off" | "pid">,
  where: { home: string; platform: NodeJS.Platform },
  mutation: MutationHandle,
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
  proc.on("SIGTERM", onStop);
  proc.on("SIGINT", onStop);
  proc.on("SIGUSR2", onDrain);
  writePid(stateDir, proc.pid, PROGRAM_VERSION);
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
    return await serveStaged(deps, cred, {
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
    });
  } finally {
    clearInterval(ticker);
    keepAwake.dispose();
    if (!("unavailable" in control)) await control.close();
    proc.off("SIGTERM", onStop);
    proc.off("SIGINT", onStop);
    proc.off("SIGUSR2", onDrain);
    removePid(stateDir, proc.pid);
  }
}

/**
 * The start proper (device protocol 10): runtime verification and command journal recovery, then
 * {@link connectStaged}.
 */
async function serveStaged(
  deps: StartDeps,
  cred: Credential,
  signals: {
    stopRequested: () => boolean;
    drainRequested: () => boolean;
    built: (device: StagedDevice) => void;
    connected: (conn: Connection) => void;
    onState: NonNullable<StagedConnectOptions["onState"]>;
    onSettings: NonNullable<StagedConnectOptions["onSettings"]>;
  },
): Promise<number> {
  const { stateDir, out, err } = deps;
  let device: StagedDevice;
  try {
    device = await (deps.createStaged as NonNullable<StartDeps["createStaged"]>)(cred);
  } catch (e) {
    err(`Cannot start: ${(e as Error).message}`);
    return 1;
  }
  signals.built(device);
  try {
    await device.initialize();
  } catch (error) {
    err(`Cannot verify this device or recover its command journal: ${(error as Error).message}`);
    await device.dispose().catch(() => {});
    return 1;
  }
  if (signals.stopRequested()) {
    // stopped before it connected: release what construction acquired
    await device.dispose().catch((e: unknown) => err(`Cleanup failed: ${(e as Error).message}`));
    return 0;
  }
  const conn = (deps.connectStaged ?? connectStaged)(device, {
    err,
    onState: signals.onState,
    onSettings: signals.onSettings,
    // read before each reconnect only: a new login while running discards the old credential's
    // state (B-3)
    credential: () => {
      try {
        return readCredential(stateDir);
      } catch {
        return undefined; // unreadable now: keep serving the credential it started with
      }
    },
  });
  signals.connected(conn);
  if (signals.drainRequested()) conn.drain();
  out(`capybara-device: serving device ${cred.deviceId}`);
  try {
    return await conn.done;
  } finally {
    // The connection ends only for good (a network loss reconnects inside it and never gets
    // here): stopped or drained here (`stop`, `drain`, SIGTERM / SIGINT), the deployment's stop,
    // the machine deleted or revoked (4003), its credential refused (401), replaced (4002), a new
    // login, an outdated program (426). The program ends, and every service it runs ends with it,
    // host services included, so nothing outside the sandbox outlives the program and the process
    // can exit (the kernel relies on it to settle a deleted device's owed host service stops).
    await device.dispose().catch((e: unknown) => err(`Cleanup failed: ${(e as Error).message}`));
  }
}
