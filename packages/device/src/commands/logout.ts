import { lstatSync, rmSync } from "node:fs";
import { type FetchFn, logoutAtDeployment } from "../api.js";
import { DEVICE_ID_PATTERN } from "../connections.js";
import { ConsentStore } from "../consent/consent-store.js";
import { KeyStore } from "../keys/key-store.js";
import { ReplayStore } from "../keys/replay-store.js";
import { Revocations } from "../keys/revocations.js";
import { SignedStore } from "../keys/signed-store.js";
import { isAlive, type ProcessLookup, readRunningPid } from "../pid.js";
import { hasLoginService } from "../service/installed.js";
import type { RunSystem } from "../service/manager.js";
import { credentialPath, readCredential } from "../state.js";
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
 * forgets the credential on this machine. The signed state goes with it (ruling 1, a clean slate):
 * the pinned keys, the answers signed statements gave in the consent, the replay and revocation
 * lists and the recorded project directories. What the owner answered on the machine, the logs,
 * the device directory and the workspace stay, and so do the other connections.
 */
export async function logout(
  conn: { stateDir: string; deviceId: string },
  deps: LogoutDeps,
): Promise<number> {
  const { stateDir, deviceId } = conn;
  const { out } = deps;
  const err = deps.err ?? out;
  const kill = deps.kill ?? process.kill;
  const sleep = deps.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  if (DEVICE_ID_PATTERN.test(deviceId) && hasLoginService(deps.home, deps.platform, deviceId)) {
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
      err(`capybara-device (pid ${pid}) is still running; it keeps its connection until it exits.`);
    }
  }
  const file = credentialPath(stateDir);
  let kind: ReturnType<typeof lstatSync>;
  try {
    // lstat: a symlink (dangling or not) is removed itself, never followed
    kind = lstatSync(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      out("Not logged in.");
      return 0;
    }
    err(`${file} cannot be examined (${(e as Error).message}); fix its permissions or remove it`);
    return 1;
  }
  if (!kind.isFile() && !kind.isSymbolicLink()) {
    err(`${file} is not a file; remove it by hand, then run logout again`);
    return 1;
  }
  await giveUp(stateDir, deps.fetch ?? fetch, out);
  try {
    rmSync(file);
  } catch (e) {
    err(`Could not remove ${file}: ${(e as Error).message}`);
    return 1;
  }
  const left = clearSignedState(stateDir);
  if (left.length > 0) {
    err(`Could not clear the signed state: ${left.join("; ")}. Remove those files by hand.`);
    return 1;
  }
  out("Logged out. The working directory was left in place.");
  return 0;
}

/**
 * Clears a connection's signed state (`keys.json`, the signed answers in `consent.json`,
 * `replay.json`, `revoked.json`, `signed.json`); returns what could not be cleared.
 */
export function clearSignedState(stateDir: string): string[] {
  const left: string[] = [];
  const steps: [string, () => unknown][] = [
    ["keys.json", () => new KeyStore(stateDir).clear()],
    ["the signed answers in consent.json", () => new ConsentStore(stateDir).clearSigned()],
    ["replay.json", () => new ReplayStore(stateDir).clear()],
    ["revoked.json", () => new Revocations(stateDir).clear()],
    ["signed.json", () => new SignedStore(stateDir).clear()],
  ];
  for (const [what, step] of steps)
    try {
      step();
    } catch (e) {
      left.push(`${what} (${(e as Error).message})`);
    }
  return left;
}

/** Gives the stored credential up at its deployment; a failure is said, never fatal. */
async function giveUp(stateDir: string, fetchFn: FetchFn, out: (line: string) => void) {
  let cred: ReturnType<typeof readCredential>;
  try {
    cred = readCredential(stateDir);
  } catch {
    // unreadable: nothing to give up there; the file is removed below
    return;
  }
  if (cred === undefined) return;
  try {
    await logoutAtDeployment(fetchFn, cred.url.replace(/\/+$/, ""), cred.credential);
  } catch (e) {
    out(
      `The deployment could not be told about this logout (${(e as Error).message}). The credential is removed from this computer, but it stays valid at ${cred.url} until the device is removed there: open Devices on ${cred.url}, choose this device and delete it.`,
    );
  }
}
