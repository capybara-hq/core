import type { spawn } from "node:child_process";
import { homedir } from "node:os";
import type { Connection } from "../client.js";
import { CommandLog } from "../command-log.js";
import { DEVICE_ID_PATTERN } from "../connections.js";
import type { LiveStatus } from "../control/protocol.js";
import { startControlServer } from "../control/server.js";
import { dockerHostProblem, type HostProbes } from "../docker-host.js";
import { KeepAwake } from "../keep-awake.js";
import { type ProcessLookup, readRunningPid, removePid, writePid } from "../pid.js";
import { PolicyStore } from "../policy-store.js";
import { hasLoginService } from "../service/installed.js";
import { rotateServiceLog } from "../service/launchd.js";
import { startedByServiceManager } from "../service/manager.js";
import { connectStaged, type StagedConnectOptions } from "../staged-connect.js";
import type { StagedDevice } from "../staged-device.js";
import {
  type Credential,
  createMissingPolicyFile,
  DEFAULT_POLICY,
  type KeepAwakeMode,
  readCredential,
  readPolicy,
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
   * Builds the program's parts for the credential: the binder, one operation backend per bound
   * generation, the per-credential session states and the owner policy.
   */
  createStaged?: (cred: Credential, policy: PolicyStore) => Promise<StagedDevice> | StagedDevice;
  connectStaged?: typeof connectStaged;
  /** Whether a path is an executable file (default: the file system); for the docker-mode check. */
  hostProbes?: HostProbes;
  /** Test seams for keep-awake: the holder's spawn, the wake detector and the check period. */
  keepAwakeSpawn?: typeof spawn;
  wake?: WakeDetector;
  /** How often the policy is re-read and a wake is looked for (default 2 s). */
  tickMs?: number;
}

/**
 * Printed once when start found no policy.json (a device set up before rc.58, whose `login` wrote
 * none) and wrote the closed ceiling it already ran with.
 */
export const MISSING_POLICY_NOTICE =
  "policy.json was missing, so this machine keeps the sandbox it had: no network host allowed and " +
  "no running outside the sandbox (written to policy.json). To open the sandbox network: " +
  "capybara-device ceiling set --network open";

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
  if (deps.createStaged === undefined) {
    err("capybara-device start: no execution backend is available in this build");
    return 1;
  }
  if (cred.mode === "docker") {
    const problem = dockerHostProblem(deps.service?.platform ?? process.platform, deps.hostProbes);
    if (problem !== undefined) {
      err(
        `Cannot start: ${problem.message} A login service of this device keeps failing to start ` +
          "until that is resolved.",
      );
      return 1;
    }
  }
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
  rotateServiceLog(stateDir);
  const running = readRunningPid(stateDir, {
    ...(deps.kill && { kill: deps.kill }),
    ...(deps.ps && { ps: deps.ps }),
  });
  if (running !== undefined && running !== proc.pid) {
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
  let mode: KeepAwakeMode = (() => {
    try {
      return readPolicy(stateDir).keepAwake;
    } catch {
      return DEFAULT_POLICY.keepAwake;
    }
  })();
  let live: LiveStatus = {
    pid: proc.pid,
    version: PROGRAM_VERSION,
    url: cred.url,
    orgId: cred.orgId,
    deviceId: cred.deviceId,
    mode: cred.mode,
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
   * Applies keep-awake for the state now (policy mode, connection, running operations) and follows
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
  const tick = (): void => {
    try {
      // a change made with `keep-awake` applies here, without a restart; an unreadable file keeps
      // the mode in force
      mode = device?.owner?.store.current().keepAwake ?? readPolicy(stateDir).keepAwake;
    } catch {
      // keep the last mode
    }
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
 * The start proper (device protocol 4): the policy store, the program's parts (binder,
 * per-generation backends, per-credential session state), recovery of a persisted binding, then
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
  },
): Promise<number> {
  const { stateDir, out, err } = deps;
  let device: StagedDevice;
  try {
    const created = createMissingPolicyFile(stateDir);
    const policy = new PolicyStore(stateDir);
    if (created) out(MISSING_POLICY_NOTICE);
    device = await (deps.createStaged as NonNullable<StartDeps["createStaged"]>)(cred, policy);
  } catch (e) {
    err(`Cannot start: ${(e as Error).message}`);
    return 1;
  }
  signals.built(device);
  try {
    // a persisted binding of this credential comes back for same-generation journal recovery
    await device.binder.recover();
  } catch (e) {
    // the program stays unbound; a binding request reports the same problem to the deployment
    err(`The instance binding was not recovered: ${(e as Error).message}`);
  }
  if (signals.stopRequested()) {
    // stopped before it connected: release what construction acquired
    await device.dispose().catch((e: unknown) => err(`Cleanup failed: ${(e as Error).message}`));
    return 0;
  }
  const conn = (deps.connectStaged ?? connectStaged)(device, {
    err,
    onState: signals.onState,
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
  out(`capybara-device: serving device ${cred.deviceId} (${cred.mode} mode)`);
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
