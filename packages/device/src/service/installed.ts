import { existsSync, lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { plistPath } from "./launchd.js";
import { systemdUnit, unitPath, unitWantsLink } from "./systemd.js";

/**
 * Whether a login service is installed here for one connection, by its file (the platform decides
 * which one): the file exists as soon as `service install` wrote it, with or without the service
 * running. On Linux the instance counts as installed when the template exists and its enable link
 * does.
 */
export function hasLoginService(
  home: string,
  platform: NodeJS.Platform,
  deviceId: string,
): boolean {
  if (platform === "darwin") return existsSync(plistPath(home, deviceId));
  if (platform === "linux") {
    return existsSync(unitPath(home)) && linkExists(unitWantsLink(home, deviceId));
  }
  return false;
}

function linkExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** Survives an interrupted disable without enabling the unit at the next login. */
export function pendingUninstallPath(home: string, deviceId: string): string {
  return join(dirname(unitPath(home)), `.${systemdUnit(deviceId)}.uninstall-pending`);
}

/** Unlike status or start, logout must also finish a partially removed registration. */
export function needsUninstall(home: string, platform: NodeJS.Platform, deviceId: string): boolean {
  const present = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  if (platform === "linux") {
    return present(unitWantsLink(home, deviceId)) || present(pendingUninstallPath(home, deviceId));
  }
  return platform === "darwin" && present(plistPath(home, deviceId));
}
