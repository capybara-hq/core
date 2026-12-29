import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { parseCommandLine, USAGE, UsageError } from "./args.js";
import { drain, drainAndWait } from "./commands/drain.js";
import { login } from "./commands/login.js";
import { logout } from "./commands/logout.js";
import { outsideSandboxCommand } from "./commands/outside-sandbox.js";

import { serviceCommand } from "./commands/service.js";
import { servicesCommand } from "./commands/services.js";
import { type StartDeps, start } from "./commands/start.js";
import { status } from "./commands/status.js";
import { stop } from "./commands/stop.js";
import {
  type ConnectionInfo,
  ConnectionSelectError,
  connectionDir,
  DEVICE_ID_PATTERN,
  resolveConnection,
  scanConnections,
  unreadableConnections,
} from "./connections.js";
import { consentLanguage } from "./consent/texts.js";
import { stamped } from "./log-timestamp.js";
import { operationOpen } from "./logout-confirmation.js";
import { ConnectionBusy, withLogoutOwner } from "./logout-ownership.js";
import { readOperations } from "./operations.js";
import type { ProcessLookup } from "./pid.js";
import { hasLoginService, needsUninstall } from "./service/installed.js";
import { type RunSystem, startedByOldLoginService } from "./service/manager.js";
import type { StagedDevice } from "./staged-device.js";
import { type Credential, credentialPath, stateDir } from "./state.js";

export interface CliEnv {
  env?: Record<string, string | undefined>;
  home?: string;
  platform?: NodeJS.Platform;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  openBrowser?: (url: string) => void;
  out?: (line: string) => void;
  err?: (line: string) => void;
  /** Builds the program's parts (the binder and the operation backends). */
  createStaged?: (cred: Credential) => Promise<StagedDevice> | StagedDevice;
  /** Connects a staged program (a test seam for logout's settle-only session). */
  connectStaged?: StartDeps["connectStaged"];
  kill?: typeof process.kill;
  /** Runs a system command for `service` and `stop` and returns its output (default: execFileSync). */
  runSystem?: RunSystem;
  /** Looks a process up by pid, to check a pid file names this program (default: `ps`). */
  ps?: ProcessLookup;
  /** Standard input is a terminal (default: `process.stdin.isTTY`): a confirmation may be asked. */
  stdinIsTTY?: boolean;
  /** Whether the OS sandbox can run here, for `login` (default: the runtime's check). */
  sandboxAvailable?: () => { ok: true } | { ok: false; reason: string; broken?: true };
  /** Linux: why the machine directory cannot hold command overlays, for `login` (a test seam). */
  filesystemProblem?: (dir: string) => string | undefined;
  /** Linux: reads a `/proc/sys/...` value, for `login` (a test seam). */
  sysctl?: (path: string) => string | undefined;
  /** Asks one question on the terminal and resolves the answer (default: node:readline). */
  ask?: (question: string) => Promise<string>;
  /** Reads one line of standard input, for `login --json`'s answer (default: node:readline). */
  readLine?: () => Promise<string | undefined>;
}

/** Asks one question on the process's terminal. */
async function askOnTerminal(question: string): Promise<string> {
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

/** The program's parts for a connection: loaded on demand, only start needs them. */
export function defaultCreateStaged(stateDir: string, home: string, log?: (line: string) => void) {
  return async (cred: Credential): Promise<StagedDevice> => {
    const { createStagedDevice } = await import("./staged-device.js");
    return createStagedDevice({ cred, stateDir, home, ...(log && { log }) });
  };
}

/** The connection `logout` removes: a readable one, or an unreadable one named by its device id. */
function logoutTarget(
  selector: string | undefined,
  machineDir: string,
): { stateDir: string; deviceId: string } {
  try {
    const c = resolveConnection(selector, machineDir);
    return { stateDir: c.stateDir, deviceId: c.deviceId };
  } catch (e) {
    if (selector !== undefined && DEVICE_ID_PATTERN.test(selector)) {
      const scan = scanConnections(machineDir);
      // an unreadable credential (refused there, never removed), or an attempt that removed the
      // credential and was interrupted before it closed: resumed by its exact device id
      const record = readOperations(machineDir, selector);
      const open =
        typeof record !== "string" &&
        record.logout !== undefined &&
        record.logout.phase !== "done" &&
        scan.credentialless.includes(selector);
      if (open || scan.unreadable.some((u) => u.deviceId === selector))
        return { stateDir: connectionDir(machineDir, selector), deviceId: selector };
    }
    throw e;
  }
}

function credentialAbsent(dir: string): boolean {
  // Never follow a symlink in the connection layout or mistake a dangling link for absence.
  try {
    for (const path of [dirname(dir), dir]) {
      if (!lstatSync(path).isDirectory()) return false;
    }
    lstatSync(credentialPath(dir));
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/**
 * The connection `service uninstall|status` act on: a readable one, or an exact device id whose
 * service is installed although its connection no longer resolves (its credential is gone), so
 * that service can always be removed.
 */
function serviceTarget(
  selector: string | undefined,
  action: string,
  machineDir: string,
  home: string,
  platform: NodeJS.Platform,
): { stateDir: string; deviceId: string; canRemoveOrphan?: () => boolean } {
  try {
    return resolveConnection(selector, machineDir);
  } catch (e) {
    if (
      (action === "uninstall" || action === "status") &&
      selector !== undefined &&
      DEVICE_ID_PATTERN.test(selector) &&
      (action === "uninstall" ? needsUninstall : hasLoginService)(home, platform, selector)
    ) {
      const dir = connectionDir(machineDir, selector);
      const target = { stateDir: dir, deviceId: selector };
      // Require absence both on entry and at cleanup. Logout never receives this fallback.
      if (action === "uninstall" && credentialAbsent(dir)) {
        return { ...target, canRemoveOrphan: () => credentialAbsent(dir) };
      }
      return target;
    }
    throw e;
  }
}

/**
 * Whether `start` failing to resolve means there is no connection to serve (it exits 0), not a
 * connection that is broken or an ambiguous choice (those exit 1 with their message). Throws when
 * the connections cannot be scanned.
 */
function isNothingToStart(e: unknown, selector: string | undefined, machineDir: string): boolean {
  if (!(e instanceof ConnectionSelectError) || e.code === "ambiguous") return false;
  const broken = unreadableConnections(machineDir);
  return selector === undefined
    ? broken.length === 0
    : !broken.some((u) => u.deviceId === selector);
}

/** What the old login service's plain `start` prints before it exits 0 and stays stopped. */
export const OLD_LOGIN_SERVICE_MESSAGE =
  "Started by the login service of the old layout (launchd top.capybara.device, systemd " +
  "capybara-device.service); not starting. Remove it with capybara-device service uninstall " +
  "from the old version (or delete its file by hand), then run capybara-device service install " +
  "-c <deviceId>.";

interface CliContext {
  io: CliEnv;
  out: (line: string) => void;
  err: (line: string) => void;
  platform: NodeJS.Platform;
  home: string;
  machineDir: string;
}

type ParsedCommand = ReturnType<typeof parseCommandLine>;

function resolveConnected(
  selector: string | undefined,
  ctx: CliContext,
): ConnectionInfo | undefined {
  try {
    return resolveConnection(selector, ctx.machineDir);
  } catch (e) {
    ctx.err((e as Error).message);
    return undefined;
  }
}

function runLogin(
  cmd: Extract<ParsedCommand, { command: "login" }>,
  ctx: CliContext,
): Promise<number> {
  const { io, machineDir, home, platform, out, err } = ctx;
  const env = io.env ?? process.env;
  return login(cmd, {
    machineDir,
    home,
    platform,
    out,
    err,
    ...(io.fetch && { fetch: io.fetch }),
    ...(io.sleep && { sleep: io.sleep }),
    ...(io.openBrowser && { openBrowser: io.openBrowser }),
    ...(io.sandboxAvailable && { sandboxAvailable: io.sandboxAvailable }),
    ...(io.filesystemProblem && { filesystemProblem: io.filesystemProblem }),
    ...(io.sysctl && { sysctl: io.sysctl }),
    ...((io.stdinIsTTY ?? process.stdin.isTTY === true) && { ask: io.ask ?? askOnTerminal }),
    ...(io.readLine && { readLine: io.readLine }),
    lang: consentLanguage({ env, platform }),
    env,
  });
}

function runLogout(
  cmd: Extract<ParsedCommand, { command: "logout" }>,
  ctx: CliContext,
): Promise<number> | number {
  const { io, machineDir, home, platform, out, err } = ctx;
  let conn: { stateDir: string; deviceId: string };
  try {
    conn = logoutTarget(cmd.connection, machineDir);
  } catch (e) {
    err((e as Error).message);
    return 1;
  }
  return logout(conn, {
    out,
    err,
    home,
    platform,
    ...(cmd.cancel && { cancel: true }),
    createStaged: io.createStaged ?? defaultCreateStaged(conn.stateDir, home, out),
    ...(io.connectStaged && { connectStaged: io.connectStaged }),
    ...(io.fetch && { fetch: io.fetch }),
    ...(io.env && { env: io.env }),
    ...(io.runSystem && { run: io.runSystem }),
    ...(io.sleep && { sleep: io.sleep }),
    ...(io.kill && { kill: io.kill }),
    ...(io.ps && { ps: io.ps }),
  });
}

function runStart(
  cmd: Extract<ParsedCommand, { command: "start" }>,
  ctx: CliContext,
): Promise<number> | number {
  const { io, machineDir, home, platform, out, err } = ctx;
  // Every per-connection service passes --connection: a plain start by a service manager is
  // the old login service. Exit 0 keeps it stopped (launchd SuccessfulExit false, systemd
  // Restart=on-failure); it would otherwise serve or loop on "already running".
  if (cmd.connection === undefined && startedByOldLoginService(io.env ?? process.env)) {
    stamped(err)(OLD_LOGIN_SERVICE_MESSAGE);
    return 0;
  }
  let conn: ConnectionInfo;
  try {
    conn = resolveConnection(cmd.connection, machineDir);
  } catch (e) {
    let nothing: boolean;
    try {
      nothing = isNothingToStart(e, cmd.connection, machineDir);
    } catch (scan) {
      err((scan as Error).message);
      return 1;
    }
    if (!nothing) {
      err((e as Error).message);
      return 1;
    }
    // A logged-out connection's service stays stopped: exit 0 is not restarted by the
    // service manager (launchd SuccessfulExit false, systemd Restart=on-failure).
    stamped(err)(
      cmd.connection === undefined
        ? "Not logged in. Run capybara-device login --url <url> first."
        : `No connection ${cmd.connection} on this machine; nothing to start.`,
    );
    return 0;
  }
  const dir = conn.stateDir;
  // The service log has no other clock: every line `start` writes carries a timestamp.
  return start({
    service: { home, platform },
    stateDir: dir,
    out: stamped(out),
    err: stamped(err),
    createStaged: io.createStaged ?? defaultCreateStaged(dir, home, stamped(out)),
    ...(io.connectStaged && { connectStaged: io.connectStaged }),
    ...(io.env && { env: io.env }),
    ...(io.kill && { kill: io.kill }),
    ...(io.ps && { ps: io.ps }),
    ...(io.sandboxAvailable && { sandboxAvailable: io.sandboxAvailable }),
  });
}

function runDrain(
  cmd: Extract<ParsedCommand, { command: "drain" }>,
  ctx: CliContext,
): Promise<number> | number {
  const dir = resolveConnected(cmd.connection, ctx)?.stateDir;
  if (dir === undefined) return 1;
  const { io, out, err } = ctx;
  if (cmd.wait !== true) {
    return drain(dir, out, err, {
      ...(io.kill && { kill: io.kill }),
      ...(io.ps && { ps: io.ps }),
    });
  }
  return drainAndWait(dir, out, err, {
    ...(io.kill && { kill: io.kill }),
    ...(io.ps && { ps: io.ps }),
    ...(io.sleep && { sleep: io.sleep }),
    ...(cmd.timeoutSeconds !== undefined && { timeoutMs: cmd.timeoutSeconds * 1000 }),
  });
}

async function runService(
  cmd: Extract<ParsedCommand, { command: "service" }>,
  ctx: CliContext,
): Promise<number> {
  const { io, machineDir, home, platform, out, err } = ctx;
  let conn: ReturnType<typeof serviceTarget>;
  try {
    conn = serviceTarget(cmd.connection, cmd.action, machineDir, home, platform);
  } catch (e) {
    err((e as Error).message);
    return 1;
  }
  const action = cmd.action;
  const serve = () =>
    serviceCommand(
      action,
      {
        stateDir: conn.stateDir,
        deviceId: conn.deviceId,
        ...(conn.canRemoveOrphan && { canRemoveOrphan: conn.canRemoveOrphan }),
        home,
        platform,
        env: io.env ?? process.env,
        out,
        err,
        ...(io.runSystem && { run: io.runSystem }),
        ...(io.sleep && { sleep: io.sleep }),
        ...(io.kill && { kill: io.kill }),
        ...(io.ps && { ps: io.ps }),
      },
      { json: cmd.json === true },
    );
  // a service change is a change of the connection: it waits for no logout and races none
  if (action === "status") return serve();
  try {
    // removing or stopping the service is a change of the connection: held throughout.
    // Starting it is checked under the lock but run without it: the program the manager
    // starts takes that lock itself to register
    if (action === "uninstall" || action === "stop") {
      return await withLogoutOwner({ machineDir, deviceId: conn.deviceId }, serve);
    }
    const refused = await withLogoutOwner({ machineDir, deviceId: conn.deviceId }, async (owner) =>
      operationOpen(owner.record()),
    );
    if (refused) {
      err(
        `A logout or re-login of ${conn.deviceId} is open; the service was not changed. Finish it: capybara-device logout -c ${conn.deviceId}`,
      );
      return 1;
    }
    return await serve();
  } catch (e) {
    if (!(e instanceof ConnectionBusy)) throw e;
    err(e.message);
    return 1;
  }
}

/** Runs one command line and returns the exit code. */
export async function runCli(argv: string[], io: CliEnv = {}): Promise<number> {
  const out = io.out ?? ((l: string) => console.log(l));
  const err = io.err ?? ((l: string) => console.error(l));
  const platform = io.platform ?? process.platform;
  if (platform !== "darwin" && platform !== "linux") {
    err("capybara-device runs on macOS and Linux. On Windows run it inside WSL2.");
    return 1;
  }
  let cmd: ParsedCommand;
  try {
    cmd = parseCommandLine(argv);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    err(`${e.message}\n${USAGE}`);
    return 2;
  }
  const home = io.home ?? homedir();
  const ctx: CliContext = { io, out, err, platform, home, machineDir: stateDir(home) };
  switch (cmd.command) {
    case "help":
      out(USAGE);
      return 0;
    case "login":
      return runLogin(cmd, ctx);
    case "logout":
      return runLogout(cmd, ctx);
    case "status":
      return status(ctx.machineDir, cmd.connection, cmd.json, out, err, {
        home,
        platform,
        ...(io.kill && { kill: io.kill }),
        ...(io.ps && { ps: io.ps }),
      });
    case "start":
      return runStart(cmd, ctx);
    case "stop": {
      const dir = resolveConnected(cmd.connection, ctx)?.stateDir;
      if (dir === undefined) return 1;
      return stop(dir, out, err, {
        service: { home, platform },
        ...(io.kill && { kill: io.kill }),
        ...(io.ps && { ps: io.ps }),
        ...(io.runSystem && { run: io.runSystem }),
      });
    }
    case "drain":
      return runDrain(cmd, ctx);
    case "services": {
      // consent is per device registration: the connection's own file
      const dir = resolveConnected(cmd.connection, ctx)?.stateDir;
      if (dir === undefined) return 1;
      return servicesCommand(cmd, { stateDir: dir, out, err });
    }
    case "outside-sandbox": {
      // consent is per device registration: the connection's own file
      const dir = resolveConnected(cmd.connection, ctx)?.stateDir;
      if (dir === undefined) return 1;
      return outsideSandboxCommand(cmd, {
        stateDir: dir,
        out,
        err,
        lang: consentLanguage({ env: io.env ?? process.env, platform }),
        ...((io.stdinIsTTY ?? process.stdin.isTTY === true) && { ask: io.ask ?? askOnTerminal }),
      });
    }
    case "service":
      return runService(cmd, ctx);
  }
}
