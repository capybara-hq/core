import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { type ProcessChecks, type RunningProgram, readRunning } from "../pid.js";
import { hasLoginService, pendingUninstallPath } from "../service/installed.js";
import { plistContent, plistPath, type ServiceSpec } from "../service/launchd.js";
import { installLauncher } from "../service/launcher.js";
import {
  confirmedUnloaded,
  defaultRunSystem,
  LAUNCHD_EXIT_MS,
  launchdTarget,
  type ManagerState,
  managerState,
  packageVersionAt,
  type RunSystem,
  type ServiceWhere,
  serviceBinPath,
  serviceNodePath,
} from "../service/manager.js";
import {
  systemdUnit,
  unitContent,
  unitPath,
  unitWantsDir,
  unitWantsLink,
} from "../service/systemd.js";
import { stateDir, writePrivate } from "../state.js";
import { NODE_ENGINE, PROGRAM_BIN_PATH } from "../version.js";

export type ServiceAction = "install" | "uninstall" | "start" | "stop" | "restart" | "status";

export interface ServiceDeps {
  /** The connection directory: the pid file, service.log. */
  stateDir: string;
  /** The connection this service runs. */
  deviceId: string;
  home: string;
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  out: (line: string) => void;
  err: (line: string) => void;
  /**
   * Runs a system command and returns its output; throws when it fails (default: execFileSync,
   * whose error carries the exit `status` and `stderr`).
   */
  run?: RunSystem;
  /** Only the standalone command can remove an orphan when the manager cannot be queried. */
  canRemoveOrphan?: () => boolean;
  /** Waits between service manager checks (default: setTimeout). */
  sleep?: (ms: number) => Promise<void>;
  /** How the pid file's program is checked (default: `kill(pid, 0)` and `ps`). */
  kill?: typeof process.kill;
  ps?: ProcessChecks["ps"];
  uid?: number;
  nodePath?: string;
  binPath?: string;
}

/**
 * What the service needs from the installing shell: PATH (the tools a command runs). The state
 * directory is always `~/.capybara/device`, so nothing else carries over.
 */
export function serviceEnv(env: Record<string, string | undefined>): Record<string, string> {
  const path = env.PATH;
  return { PATH: path !== undefined && path !== "" ? path : "/usr/local/bin:/usr/bin:/bin" };
}

/** How often launchctl is asked whether the old service is gone. */
export const SERVICE_POLL_MS = 200;
/** Asynchronous launchd shutdown plus time to observe the exit. */
export const SERVICE_GONE_TIMEOUT_MS = LAUNCHD_EXIT_MS + 2_000;
/** How long `service start|restart` wait for the program to be running. */
export const SERVICE_UP_TIMEOUT_MS = 10_000;
/** The waits before each retry of a `launchctl bootstrap` that failed with error 5. */
export const BOOTSTRAP_BACKOFF_MS = [500, 1000, 2000] as const;

/**
 * `service install|uninstall|status`: runs `capybara-device start` at login (launchd) or boot
 * (systemd user), removes it, or reports whether it is loaded and running.
 */
export async function serviceCommand(
  action: ServiceAction,
  deps: ServiceDeps,
  options: { json?: boolean } = {},
): Promise<number> {
  const run = deps.run ?? defaultRunSystem;
  const spec: ServiceSpec = {
    launcherPath: join(stateDir(deps.home), "service.sh"),
    nodePath: deps.nodePath ?? process.execPath,
    binPath: deps.binPath ?? PROGRAM_BIN_PATH,
    stateDir: deps.stateDir,
    deviceId: deps.deviceId,
    env: serviceEnv(deps.env),
  };
  try {
    const jsonStatus = action === "status" && options.json === true;
    if (deps.platform === "darwin" || deps.platform === "linux") {
      if (jsonStatus) return statusJson(deps, run);
      if (action === "install") installLauncher(spec.launcherPath);
    }
    if (deps.platform === "darwin") return await launchd(action, spec, deps, run);
    if (deps.platform === "linux") return await systemd(action, spec, deps, run);
  } catch (e) {
    deps.err(
      `capybara-device service ${action} failed: ${e instanceof Error ? e.message : String(e)}`,
    );
    return 1;
  }
  deps.err("capybara-device service needs macOS (launchd) or Linux (systemd).");
  return 1;
}

/** The text launchctl printed for a failed call (its stderr, else the error message). */
function failureText(e: unknown): string {
  const stderr = (e as { stderr?: unknown }).stderr;
  const text =
    stderr instanceof Uint8Array || typeof stderr === "string" ? String(stderr).trim() : "";
  if (text !== "") return text;
  return e instanceof Error ? e.message : String(e);
}

/**
 * `launchctl bootstrap` failed with error 5 (Input/output error): typically the previous instance
 * of the service is still being booted out.
 */
function isBootstrapIoError(e: unknown): boolean {
  return (e as { status?: unknown }).status === 5 || /Bootstrap failed: 5:/.test(failureText(e));
}

/** The pid file's program, checked to be this program (never trusted on the file alone). */
function running(deps: ServiceDeps): RunningProgram | undefined {
  return readRunning(deps.stateDir, {
    ...(deps.kill && { kill: deps.kill }),
    ...(deps.ps && { ps: deps.ps }),
  });
}

function where(deps: ServiceDeps): ServiceWhere {
  return {
    home: deps.home,
    platform: deps.platform,
    deviceId: deps.deviceId,
    ...(deps.uid !== undefined && { uid: deps.uid }),
  };
}

/**
 * A follow-up command in a message: it always names the connection (`-c <device id>`), because a
 * machine with a second connection refuses a command without one, and a hint must be copyable.
 */
function notInstalled(deps: ServiceDeps): string {
  return `capybara-device service is not installed. Install it: ${serviceHint(deps.deviceId, "install")}`;
}

export function serviceHint(deviceId: string, action: ServiceAction): string {
  return `capybara-device service ${action} -c ${deviceId}`;
}

/** The CLI bin uses env node, so the inspecting CLI runs on the shell's Node. */
function nodeReport(program: RunningProgram | undefined) {
  if (!program?.nodePath || !program.nodeVersion) return undefined;
  const { nodePath, nodeVersion } = program;
  const nodeWarnings: string[] = [];
  if (nodePath !== process.execPath || nodeVersion !== process.version) {
    nodeWarnings.push(
      `The shell uses Node ${process.version} at ${process.execPath}. Reinstall the service from the intended shell to refresh PATH.`,
    );
  }
  // The device package declares a single inclusive minimum (>=major.minor[.patch]).
  const min = NODE_ENGINE?.match(/^>=(\d+)\.(\d+)(?:\.(\d+))?$/);
  const running = nodeVersion.match(/^v?(\d+)\.(\d+)\.(\d+)$/);
  if (!min || !running)
    nodeWarnings.push("Could not verify the service Node version against engines.node.");
  else {
    for (const index of [1, 2, 3]) {
      const diff = Number(running[index]) - Number(min[index] ?? 0);
      if (diff < 0)
        nodeWarnings.push(
          `The service requires Node ${NODE_ENGINE}. Upgrade Node and reinstall the service.`,
        );
      if (diff !== 0) break;
    }
  }
  return { nodePath, nodeVersion, nodeWarnings };
}

/**
 * One status report, in four shapes: not installed; installed but not loaded; loaded but the
 * program is not running (it exited: the reason is in service.log); running, with its pid and
 * version, plus a restart line when the package the service file runs is a different version (a
 * stale daemon after an upgrade). Exit code 0 only when running.
 */
function reportStatus(deps: ServiceDeps, run: RunSystem): number {
  const at = where(deps);
  if (!hasLoginService(at.home, at.platform, at.deviceId)) {
    deps.out(notInstalled(deps));
    return 1;
  }
  const state = managerState(at, run);
  if (!state.loaded) {
    deps.out(
      `capybara-device service is installed but not loaded. Start it: ${serviceHint(deps.deviceId, "start")}`,
    );
    return 1;
  }
  if (state.pid === undefined) {
    deps.out(
      "capybara-device service is loaded, but the program is not running: it exited. The reason " +
        `is at the end of ${join(deps.stateDir, "service.log")}; once it is fixed: ` +
        serviceHint(deps.deviceId, "restart"),
    );
    return 1;
  }
  const current = running(deps);
  const program = current?.pid === state.pid ? current : undefined;
  const version = program?.version;
  deps.out(
    `capybara-device service is loaded; running (pid ${state.pid}, ${version ?? "version unknown"}).`,
  );
  const report = nodeReport(program);
  if (report) {
    deps.out(`Service Node ${report.nodeVersion} at ${report.nodePath}`);
    for (const warning of report.nodeWarnings) deps.out(`Warning: ${warning}`);
  } else deps.out("Service Node unknown (no matching runtime record).");
  const bin = program?.binPath ?? serviceBinPath(at);
  const installed = bin === undefined ? undefined : packageVersionAt(bin);
  if (installed !== undefined && version !== installed) {
    deps.out(`installed ${installed} — restart it: ${serviceHint(deps.deviceId, "restart")}`);
  }
  return 0;
}

/**
 * `service status --json`: one object on stdout, the same facts as the human report. Exit code 0
 * only when running, like the human report. Use the verified process's package when known,
 * otherwise report the recorded installation.
 */
function statusJson(deps: ServiceDeps, run: RunSystem): number {
  const at = where(deps);
  const installed = hasLoginService(at.home, at.platform, at.deviceId);
  const state = installed ? managerState(at, run) : { loaded: false as const };
  const pid = "pid" in state ? state.pid : undefined;
  const current = pid === undefined ? undefined : running(deps);
  const program = current?.pid === pid ? current : undefined;
  const bin = program?.binPath ?? (installed ? serviceBinPath(at) : undefined);
  const runningVersion = program?.version;
  const installedVersion = bin === undefined ? undefined : packageVersionAt(bin);
  const report = nodeReport(program);
  const nodePath = installed && !report ? serviceNodePath(at) : undefined;
  deps.out(
    JSON.stringify({
      installed,
      loaded: state.loaded,
      running: pid !== undefined,
      ...(pid !== undefined && { pid }),
      ...(runningVersion !== undefined && { runningVersion }),
      ...(installedVersion !== undefined && { installedVersion }),
      ...(nodePath !== undefined && { nodePath }),
      ...report,
      ...(bin !== undefined && { binPath: bin }),
      binExists: bin !== undefined && existsSync(bin),
    }),
  );
  return pid !== undefined ? 0 : 1;
}

/**
 * Refuses to start the service while a program started outside it runs (`capybara-device start`
 * in a terminal): two programs would fight over the one connection of this device.
 */
function foregroundRunning(deps: ServiceDeps, state: ManagerState): boolean {
  const program = running(deps);
  if (program === undefined || program.pid === state.pid) return false;
  deps.err(
    `capybara-device is already running outside the service (pid ${program.pid}). Stop it first: capybara-device stop`,
  );
  return true;
}

/** Waits until the service manager runs the program (a pid other than `previous`). */
async function cameUp(
  deps: ServiceDeps,
  run: RunSystem,
  sleep: (ms: number) => Promise<void>,
  previous: number | undefined,
): Promise<boolean> {
  // systemctl already waited for the stop job. Only launchd may still be stopping
  // the previous program while we poll for its replacement.
  const shutdown =
    deps.platform === "darwin" && previous !== undefined ? SERVICE_GONE_TIMEOUT_MS : 0;
  for (let waited = 0; ; waited += SERVICE_POLL_MS) {
    const pid = managerState(where(deps), run).pid;
    if (pid !== undefined && pid !== previous) return true;
    if (waited >= shutdown + SERVICE_UP_TIMEOUT_MS) return false;
    await sleep(SERVICE_POLL_MS);
  }
}

/** The failure of a start or restart whose program is not running afterwards. */
function didNotComeBack(deps: ServiceDeps, action: "start" | "restart"): number {
  deps.err(
    `capybara-device service ${action} failed: the program is not running. The reason is at the ` +
      `end of ${join(deps.stateDir, "service.log")}.`,
  );
  return 1;
}

function uninstallState(
  deps: ServiceDeps,
  run: RunSystem,
  firstQuery: boolean,
): "pending" | "confirmed" | "orphan" {
  try {
    return confirmedUnloaded(where(deps), run) ? "confirmed" : "pending";
  } catch (error) {
    // Once launchd reported a loaded job, a later query failure cannot clear that observation.
    if (!firstQuery || !deps.canRemoveOrphan?.()) throw error;
    deps.err("Could not confirm service termination. Removing only the orphaned registration.");
    return "orphan";
  }
}

interface LaunchdContext {
  action: ServiceAction;
  file: string;
  domain: string;
  service: string;
  deps: ServiceDeps;
  run: RunSystem;
  sleep: (ms: number) => Promise<void>;
}

/** Boots the service out and waits until launchd has let it go (bootout returns before that). */
async function launchdBootout(ctx: LaunchdContext): Promise<void> {
  try {
    ctx.run("launchctl", ["bootout", ctx.service]);
  } catch {
    // Not loaded yet / already gone.
  }
  for (let waited = 0; ; waited += SERVICE_POLL_MS) {
    const pending =
      ctx.action === "uninstall"
        ? uninstallState(ctx.deps, ctx.run, waited === 0) === "pending"
        : managerState(where(ctx.deps), ctx.run).loaded;
    if (!pending) return;
    if (waited >= SERVICE_GONE_TIMEOUT_MS) {
      if (ctx.action === "uninstall") throw new Error(`launchd still has ${ctx.service} loaded`);
      return;
    }
    await ctx.sleep(SERVICE_POLL_MS);
  }
}

/** Boots the plist in, retrying launchd's transient "previous instance still going" error. */
async function launchdBootstrap(ctx: LaunchdContext): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    try {
      ctx.run("launchctl", ["bootstrap", ctx.domain, ctx.file]);
      return true;
    } catch (e) {
      if (!isBootstrapIoError(e)) throw e;
      const backoff = BOOTSTRAP_BACKOFF_MS[attempt];
      if (backoff === undefined) {
        ctx.deps.err(
          `launchctl bootstrap failed ${attempt + 1} times (${failureText(e)}). ` +
            `The previous capybara-device service may still be stopping: wait a few seconds and try again. ` +
            `launchctl print ${ctx.service} shows what launchd knows of it.`,
        );
        return false;
      }
      await ctx.sleep(backoff);
      await launchdBootout(ctx);
    }
  }
}

async function launchdStartOrRestart(
  action: "start" | "restart",
  ctx: LaunchdContext,
): Promise<number> {
  if (!hasLoginService(ctx.deps.home, "darwin", ctx.deps.deviceId)) {
    ctx.deps.err(notInstalled(ctx.deps));
    return 1;
  }
  const state = managerState(where(ctx.deps), ctx.run);
  if (action === "start" && state.pid !== undefined) {
    ctx.deps.out("The capybara-device login service is already running.");
    return 0;
  }
  if (foregroundRunning(ctx.deps, state)) return 1;
  if (state.loaded) {
    // Loaded: run the program again from the plist's bin (a newer package takes effect); a
    // loaded service whose program exited is started without a kill.
    ctx.run(
      "launchctl",
      state.pid === undefined ? ["kickstart", ctx.service] : ["kickstart", "-k", ctx.service],
    );
  } else if (!(await launchdBootstrap(ctx))) {
    return 1;
  }
  if (!(await cameUp(ctx.deps, ctx.run, ctx.sleep, state.pid))) {
    return didNotComeBack(ctx.deps, action);
  }
  ctx.deps.out(
    action === "restart"
      ? "Restarted the capybara-device login service."
      : "Started the capybara-device login service.",
  );
  return 0;
}

async function launchdStop(ctx: LaunchdContext): Promise<number> {
  if (!hasLoginService(ctx.deps.home, "darwin", ctx.deps.deviceId)) {
    ctx.deps.err(notInstalled(ctx.deps));
    return 1;
  }
  if (!managerState(where(ctx.deps), ctx.run).loaded) {
    ctx.deps.out("The capybara-device login service is not running.");
    return 0;
  }
  // Unload, never a signal: KeepAlive would start a program that exits non-zero straight back.
  await launchdBootout(ctx);
  if (managerState(where(ctx.deps), ctx.run).loaded) {
    ctx.deps.err(
      `capybara-device service stop failed: launchd still has the service loaded. Check with: launchctl print ${ctx.service}`,
    );
    return 1;
  }
  ctx.deps.out(
    `Stopped the capybara-device login service; running commands ended. It starts again at the next login or with: ${serviceHint(ctx.deps.deviceId, "start")}`,
  );
  return 0;
}

async function launchd(
  action: ServiceAction,
  spec: ServiceSpec,
  deps: ServiceDeps,
  run: RunSystem,
): Promise<number> {
  if (action === "status") return reportStatus(deps, run);
  const { domain, service } = launchdTarget(deps.uid, deps.deviceId);
  const ctx: LaunchdContext = {
    action,
    file: plistPath(deps.home, deps.deviceId),
    domain,
    service,
    deps,
    run,
    sleep: deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))),
  };
  if (action === "start" || action === "restart") return launchdStartOrRestart(action, ctx);
  if (action === "stop") return launchdStop(ctx);
  if (action === "install") {
    mkdirSync(dirname(ctx.file), { recursive: true });
    mkdirSync(spec.stateDir, { recursive: true });
    if (existsSync(ctx.file) || managerState(where(deps), run).loaded) await launchdBootout(ctx);
    writeFileSync(ctx.file, plistContent(spec));
    if (!(await launchdBootstrap(ctx))) return 1;
    deps.out(`Installed ${ctx.file}; capybara-device now starts at login.`);
    return 0;
  }
  await launchdBootout(ctx);
  rmSync(ctx.file, { force: true });
  deps.out("Removed the capybara-device login service.");
  return 0;
}

/** Makes sure the enable link of an instance exists (`systemctl enable` makes the same link). */
function ensureWantsLink(home: string, deviceId: string, template: string): void {
  const link = unitWantsLink(home, deviceId);
  try {
    lstatSync(link);
    return;
  } catch {
    // Not there yet.
  }
  mkdirSync(unitWantsDir(home), { recursive: true });
  symlinkSync(template, link);
}

/** Whether any `capybara-device@*.service` instance is still enabled. */
function anyInstance(home: string): boolean {
  try {
    return readdirSync(unitWantsDir(home)).some((n) => /^capybara-device@.+\.service$/.test(n));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return false;
  }
}

async function systemdControl(
  action: "start" | "stop" | "restart",
  unit: string,
  deps: ServiceDeps,
  run: RunSystem,
  sleep: (ms: number) => Promise<void>,
): Promise<number> {
  if (!hasLoginService(deps.home, "linux", deps.deviceId)) {
    deps.err(notInstalled(deps));
    return 1;
  }
  const state = managerState(where(deps), run);
  if (action === "start" && state.loaded) {
    deps.out("The capybara-device login service is already running.");
    return 0;
  }
  if (action === "stop" && !state.loaded) {
    deps.out("The capybara-device login service is not running.");
    return 0;
  }
  if (action !== "stop" && !state.loaded && foregroundRunning(deps, state)) return 1;
  run("systemctl", ["--user", action, unit]);
  if (action === "stop") {
    if (managerState(where(deps), run).loaded) {
      deps.err(
        `capybara-device service stop failed: the unit is still active. Check with: systemctl --user status ${unit}`,
      );
      return 1;
    }
    deps.out(
      `Stopped the capybara-device login service; running commands ended. It starts again at the next login or with: ${serviceHint(deps.deviceId, "start")}`,
    );
    return 0;
  }
  if (!(await cameUp(deps, run, sleep, state.pid))) return didNotComeBack(deps, action);
  deps.out(
    action === "start"
      ? "Started the capybara-device login service."
      : "Restarted the capybara-device login service.",
  );
  return 0;
}

function systemdUninstall(file: string, unit: string, deps: ServiceDeps, run: RunSystem): number {
  try {
    run("systemctl", ["--user", "stop", unit]);
  } catch {
    // A retry can find the unit already gone. Require an independent state query below.
  }
  const state = uninstallState(deps, run, true);
  if (state === "pending") throw new Error(`systemd did not confirm that ${unit} is inactive`);
  const pending = pendingUninstallPath(deps.home, deps.deviceId);
  if (state === "confirmed" && hasLoginService(deps.home, "linux", deps.deviceId)) {
    // disable can unlink before failing. Leave a retry path that never starts the service.
    writePrivate(pending, "");
    run("systemctl", ["--user", "disable", unit]);
  }
  rmSync(unitWantsLink(deps.home, deps.deviceId), { force: true });
  // The template is shared: it goes with the last instance.
  if (!anyInstance(deps.home)) rmSync(file, { force: true });
  try {
    run("systemctl", ["--user", "daemon-reload"]);
  } catch {
    // No user manager: nothing is loaded.
  }
  rmSync(pending, { force: true });
  deps.out("Removed the capybara-device user service.");
  return 0;
}

async function systemd(
  action: ServiceAction,
  spec: ServiceSpec,
  deps: ServiceDeps,
  run: RunSystem,
): Promise<number> {
  if (action === "status") return reportStatus(deps, run);
  const file = unitPath(deps.home);
  const unit = systemdUnit(deps.deviceId);
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  if (action === "start" || action === "stop" || action === "restart") {
    return systemdControl(action, unit, deps, run, sleep);
  }
  if (action === "install") {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, unitContent(spec));
    run("systemctl", ["--user", "daemon-reload"]);
    run("systemctl", ["--user", "enable", unit]);
    ensureWantsLink(deps.home, deps.deviceId, file);
    // restart, not start: a unit already running (an earlier install) picks up the new file.
    // systemctl waits for the stop and start jobs, so nothing is left in flight.
    run("systemctl", ["--user", "restart", unit]);
    // Only uninstall clears its marker. A concurrent disable may have replaced it during restart.
    deps.out(
      `Installed ${file}; capybara-device now starts at login. A user unit runs only while you have a session unless you run: loginctl enable-linger $USER`,
    );
    return 0;
  }
  return systemdUninstall(file, unit, deps, run);
}
