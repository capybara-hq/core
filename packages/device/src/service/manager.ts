import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { hasLoginService } from "./installed.js";
import { launchdLabel, plistBinPath, plistNodePath, plistPath } from "./launchd.js";
import { systemdUnit, unitBinPath, unitNodePath, unitPath } from "./systemd.js";

/**
 * Runs a system command and returns its standard output; throws when it fails (the default,
 * execFileSync, throws an error carrying the exit `status` and `stderr`).
 */
export type RunSystem = (cmd: string, args: string[]) => string;

export function defaultRunSystem(cmd: string, args: string[]): string {
  return execFileSync(cmd, args, { stdio: "pipe", encoding: "utf8" });
}

/** Leave time for exit before the service manager's default hard kill. */
export const LAUNCHD_EXIT_MS = 18_000;
export const SYSTEMD_EXIT_MS = 85_000;

/** Where the login service lives: the user's home, the platform, and (macOS) the GUI domain's uid. */
export interface ServiceWhere {
  home: string;
  platform: NodeJS.Platform;
  uid?: number;
  /** The connection whose service this is. */
  deviceId: string;
}

/** The launchd domain and service target of the agent. */
export function launchdTarget(
  uid: number | undefined,
  deviceId: string,
): { domain: string; service: string } {
  const domain = `gui/${uid ?? process.getuid?.() ?? 501}`;
  return { domain, service: `${domain}/${launchdLabel(deviceId)}` };
}

/**
 * What the service manager says of the login service: whether launchd has it loaded (systemd:
 * whether the unit is active), and the pid of the program it runs now, if any.
 */
export interface ManagerState {
  loaded: boolean;
  pid?: number;
}

/** The job's own `pid = N` line in `launchctl print` output (absent while it is not running). */
function launchdPid(printed: string): number | undefined {
  const m = /^\s*pid = (\d+)\s*$/m.exec(printed);
  const pid = m === null ? Number.NaN : Number(m[1]);
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

/** Uninstall needs positive evidence before removing the registration used by logout retries. */
export function confirmedUnloaded(where: ServiceWhere, run: RunSystem): boolean {
  if (where.platform === "darwin") {
    const { service } = launchdTarget(where.uid, where.deviceId);
    try {
      run("launchctl", ["print", service]);
      return false;
    } catch (error) {
      const failure = error as { status?: number; stderr?: string | Buffer };
      const missing = `Could not find service "${launchdLabel(where.deviceId)}" in domain`;
      if (failure?.status === 113 && failure.stderr?.toString().includes(missing)) return true;
      throw error;
    }
  }
  if (where.platform === "linux") {
    const unit = systemdUnit(where.deviceId);
    const state = run("systemctl", ["--user", "show", "-p", "ActiveState", "--value", unit]);
    return state.trim() === "inactive";
  }
  return false;
}

/** Asks launchd or systemd about the login service; a manager that cannot be asked says "not loaded". */
export function managerState(where: ServiceWhere, run: RunSystem): ManagerState {
  if (where.platform === "darwin") {
    try {
      const printed = run("launchctl", ["print", launchdTarget(where.uid, where.deviceId).service]);
      const pid = launchdPid(String(printed ?? ""));
      return { loaded: true, ...(pid !== undefined && { pid }) };
    } catch {
      return { loaded: false };
    }
  }
  if (where.platform === "linux") {
    try {
      run("systemctl", ["--user", "is-active", "--quiet", systemdUnit(where.deviceId)]);
    } catch {
      return { loaded: false };
    }
    try {
      const out = run("systemctl", [
        "--user",
        "show",
        "-p",
        "MainPID",
        "--value",
        systemdUnit(where.deviceId),
      ]);
      const pid = Number(String(out ?? "").trim());
      return { loaded: true, ...(Number.isInteger(pid) && pid > 0 && { pid }) };
    } catch {
      return { loaded: true };
    }
  }
  return { loaded: false };
}

/** The fallback bin path recorded in the installed service file, or undefined (no file, or unreadable). */
export function serviceBinPath(where: ServiceWhere): string | undefined {
  if (!hasLoginService(where.home, where.platform, where.deviceId)) return undefined;
  try {
    if (where.platform === "darwin") {
      return plistBinPath(readFileSync(plistPath(where.home, where.deviceId), "utf8"));
    }
    return unitBinPath(readFileSync(unitPath(where.home), "utf8"));
  } catch {
    return undefined;
  }
}

/** The fallback Node path recorded in the installed service file, or undefined (no file, or unreadable). */
export function serviceNodePath(where: ServiceWhere): string | undefined {
  if (!hasLoginService(where.home, where.platform, where.deviceId)) return undefined;
  try {
    if (where.platform === "darwin") {
      return plistNodePath(readFileSync(plistPath(where.home, where.deviceId), "utf8"));
    }
    return unitNodePath(readFileSync(unitPath(where.home), "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * The version of the package at `binPath` (`<package>/bin/capybara-device.mjs`), read from its
 * `package.json`: the installed version at this path. Undefined when it cannot be read.
 */
export function packageVersionAt(binPath: string): string | undefined {
  try {
    const raw = readFileSync(join(dirname(dirname(binPath)), "package.json"), "utf8");
    const version = (JSON.parse(raw) as { version?: unknown }).version;
    return typeof version === "string" ? version : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether this process was started by the service manager: launchd sets `XPC_SERVICE_NAME` to the
 * connection's agent label (a terminal on macOS sets it to `0` or the terminal app's), systemd sets
 * `INVOCATION_ID`. A shell inside a systemd-run terminal inherits `INVOCATION_ID` too; systemd 248+
 * also sets `SYSTEMD_EXEC_PID`, which names this process only when systemd started it.
 */
export function startedByServiceManager(
  env: Record<string, string | undefined>,
  deviceId: string,
  pid: number = process.pid,
): boolean {
  if (env.XPC_SERVICE_NAME === launchdLabel(deviceId)) return true;
  return startedBySystemd(env, pid);
}

/** The launchd label of the login service before the connection layout (one per machine). */
export const OLD_LAUNCHD_LABEL = "top.capybara.device";

/**
 * Whether this process was started by the login service of the layout before connections: the
 * launchd agent `top.capybara.device` or the systemd unit `capybara-device.service`. Both run a
 * plain `start`; every per-connection service passes `--connection`, so a plain `start` started
 * by systemd is the old unit. Never reads or changes the old agent or unit.
 */
export function startedByOldLoginService(
  env: Record<string, string | undefined>,
  pid: number = process.pid,
): boolean {
  return env.XPC_SERVICE_NAME === OLD_LAUNCHD_LABEL || startedBySystemd(env, pid);
}

/** Whether systemd started this process (see startedByServiceManager). */
function startedBySystemd(env: Record<string, string | undefined>, pid: number): boolean {
  if ((env.INVOCATION_ID ?? "") === "") return false;
  return env.SYSTEMD_EXEC_PID === undefined || env.SYSTEMD_EXEC_PID === String(pid);
}
