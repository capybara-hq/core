import { rmSync } from "node:fs";
import { type FetchFn, logoutAtDeployment } from "../api.js";
import { DEVICE_ID_PATTERN, machineDirOfConnection } from "../connections.js";
import { ConnectionBusy, type LogoutOwner, withLogoutOwner } from "../logout-ownership.js";
import { isAlive, type ProcessLookup, readRunningPid } from "../pid.js";
import { needsUninstall } from "../service/installed.js";
import type { RunSystem } from "../service/manager.js";
import {
  type Credential,
  type CredentialPin,
  credentialPath,
  pinCredential,
  samePin,
  selectCredential,
} from "../state.js";
import { serviceCommand } from "./service.js";

export interface LogoutDeps {
  out: (line: string) => void;
  err?: (line: string) => void;
  kill?: typeof process.kill;
  ps?: ProcessLookup;
  sleep?: (ms: number) => Promise<void>;
  /** How long to wait for a running program to exit (default 5 s). */
  waitMs?: number;
  /** Where the connection's login service would be installed, and how to ask the manager. */
  home: string;
  platform: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  run?: RunSystem;
  /** Tells the deployment the credential is given up (default: the global fetch). */
  fetch?: FetchFn;
}

const POLL_MS = 100;

/**
 * `logout` of one connection: removes its login service (which stops it) or stops a running
 * program, gives the credential up at the deployment (which revokes it and shows the device as
 * logged out; unreachable: said, and the device stays listed until it is removed there), then
 * forgets the credential on this machine. Its consent, logs, device directory and workspace stay,
 * and so do the other connections.
 */
export async function logout(
  conn: { stateDir: string; deviceId: string },
  deps: LogoutDeps,
): Promise<number> {
  const err = deps.err ?? deps.out;
  try {
    const machineDir = machineDirOfConnection(conn.stateDir);
    return await withLogoutOwner({ machineDir, deviceId: conn.deviceId }, (owner) =>
      logoutOwned(conn, deps, owner),
    );
  } catch (e) {
    if (!(e instanceof ConnectionBusy)) throw e;
    err(e.message);
    return 1;
  }
}

async function logoutOwned(
  conn: { stateDir: string; deviceId: string },
  deps: LogoutDeps,
  owner: LogoutOwner,
): Promise<number> {
  const { stateDir, deviceId } = conn;
  const { out } = deps;
  const err = deps.err ?? out;
  const kill = deps.kill ?? process.kill;
  const sleep = deps.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  // Pin the one credential first: an unreadable or symlinked one is kept, never removed.
  const pin = pinCredential(stateDir);
  const first = selectCredential(stateDir);
  if ("refused" in pin && "refused" in first && first.refused !== "absent") {
    err(`${pin.refused}. The credential of ${deviceId} was kept.`);
    return 1;
  }
  let uninstall: boolean;
  try {
    uninstall =
      DEVICE_ID_PATTERN.test(deviceId) && needsUninstall(deps.home, deps.platform, deviceId);
  } catch (error) {
    err(`Cannot check the login service for ${deviceId}: ${(error as Error).message}`);
    return 1;
  }
  if (uninstall) {
    // The service manager would restart a signalled program; uninstalling stops it for good.
    const code = await serviceCommand(
      "uninstall",
      {
        stateDir,
        deviceId,
        home: deps.home,
        platform: deps.platform,
        env: deps.env ?? process.env,
        out,
        err,
        ...(deps.run && { run: deps.run }),
        sleep,
        kill,
        ...(deps.ps && { ps: deps.ps }),
      },
      { json: false },
    );
    if (code !== 0) {
      err(`The login service could not be removed; the credential of ${deviceId} was kept.`);
      return code;
    }
  }
  const pid = readRunningPid(stateDir, { kill, ...(deps.ps && { ps: deps.ps }) });
  if (pid !== undefined && pid !== process.pid) {
    out(`Stopping the running capybara-device (pid ${pid}).`);
    try {
      kill(pid, "SIGTERM");
    } catch {
      // It exited in between.
    }
    const waitMs = deps.waitMs ?? 5000;
    let waited = 0;
    while (isAlive(pid, kill) && waited < waitMs) {
      await sleep(POLL_MS);
      waited += POLL_MS;
    }
    if (isAlive(pid, kill)) {
      err(
        `capybara-device (pid ${pid}) is still running. The credential was kept. Retry logout after it stops.`,
      );
      return 1;
    }
  }
  // the running program holds the runtime lock through its last write: wait for its release
  let runtime: Awaited<ReturnType<LogoutOwner["acquireRuntime"]>>;
  try {
    runtime = await owner.acquireRuntime(deps.waitMs);
  } catch (e) {
    if (!(e instanceof ConnectionBusy)) throw e;
    err(`${e.message} The credential was kept. Retry logout after it stops.`);
    return 1;
  }
  try {
    return await forget(stateDir, pin, deps);
  } finally {
    runtime.release();
  }
}

async function forget(
  stateDir: string,
  pin: ReturnType<typeof pinCredential>,
  deps: LogoutDeps,
): Promise<number> {
  const { out } = deps;
  const err = deps.err ?? out;
  const file = credentialPath(stateDir);
  if ("refused" in pin) {
    out("Not logged in.");
    return 0;
  }
  const selected = selectCredential(stateDir);
  const now = pinCredential(stateDir);
  if (!("cred" in selected) || "refused" in now || !samePin(pin, now)) {
    err(`${file} changed during logout; it was kept. Run logout again.`);
    return 1;
  }
  await giveUp(selected.cred, deps.fetch ?? fetch, out);
  const last = pinCredential(stateDir);
  if ("refused" in last || !samePin(pin as CredentialPin, last)) {
    err(`${file} changed during logout; it was kept. Run logout again.`);
    return 1;
  }
  try {
    rmSync(file);
  } catch (e) {
    err(`Could not remove ${file}: ${(e as Error).message}`);
    return 1;
  }
  out("Logged out. The working directory was left in place.");
  return 0;
}

/** Gives the pinned credential up at its deployment; a failure is said, never fatal. */
async function giveUp(cred: Credential, fetchFn: FetchFn, out: (line: string) => void) {
  try {
    await logoutAtDeployment(fetchFn, cred.url.replace(/\/+$/, ""), cred.credential);
  } catch (e) {
    out(
      `The deployment could not be told about this logout (${(e as Error).message}). The credential is removed from this computer, but it stays valid at ${cred.url} until the device is removed there: open Devices on ${cred.url}, choose this device and delete it.`,
    );
  }
}
