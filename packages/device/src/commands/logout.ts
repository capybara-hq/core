import { randomUUID } from "node:crypto";
import { type FetchFn, giveUpAtDeployment } from "../api.js";
import { connectionDir, DEVICE_ID_PATTERN, machineDirOfConnection } from "../connections.js";
import type { OrphanProcesses } from "../exec/mac-orphans.js";
import { legacyWorkLeft } from "../legacy-settlement.js";
import {
  needsReconcile,
  readConfirmation,
  receiptAdvice,
  recoverLogoutReceipts,
} from "../logout-confirmation.js";
import { hasStores, inspectLogout } from "../logout-evidence.js";
import {
  ConnectionBusy,
  type LogoutOwner,
  type RuntimeOwner,
  withLogoutOwner,
} from "../logout-ownership.js";
import { type LogoutRecord, type OperationRecord, readOperations } from "../operations.js";
import { isAlive, type ProcessLookup, readRunningPid } from "../pid.js";
import { needsUninstall } from "../service/installed.js";
import type { RunSystem } from "../service/manager.js";
import { pendingHostEvents } from "../services/host-events.js";
import type { StagedDevice } from "../staged-device.js";
import {
  type Credential,
  type CredentialPin,
  credentialPath,
  samePin,
  selectPinned,
  unlinkPinned,
} from "../state.js";
import { serviceCommand } from "./service.js";
import { type StartDeps, settleConnection } from "./start.js";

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
  /** Builds the connection's parts for the settle-only session (default: none, settle skipped). */
  createStaged?: (cred: Credential) => Promise<StagedDevice> | StagedDevice;
  connectStaged?: StartDeps["connectStaged"];
  /** How long the settle-only session waits for its reports to be acknowledged. */
  settleMs?: number;
  tickMs?: number;
  /** `--cancel`: close an attempt that has not given the credential up yet. */
  cancel?: boolean;
  /** A test seam: called after each phase write and effect; a throw is a crash there. */
  crashAt?: (label: string) => void;
  /** The process table the /8 leftovers are checked against (default: the platform's). */
  legacyProcesses?: OrphanProcesses;
}

const POLL_MS = 100;

/** Why a gate refused: the credential is kept and no deployment request was made. */
export class LogoutBlocked extends Error {
  override name = "LogoutBlocked";
  constructor(
    readonly local: readonly string[],
    readonly report: readonly string[],
    advice?: string,
  ) {
    super(
      [
        "Retry logout after the original work has stopped and its evidence is verified.",
        ...local.map((l) => `  unconfirmed here: ${l}`),
        ...report.map((r) => `  still to report to the deployment: ${r}`),
        ...(advice ? [advice] : []),
      ].join("\n"),
    );
  }
}

/**
 * A gate: the pin unchanged (except at `unlink`, where only the pinned file may be removed), the
 * connection's work confirmed stopped, and the cold reader finding nothing owed and nothing it
 * cannot judge, the original /8 credential's settlement included.
 */
export function checkLogout(
  owner: LogoutOwner,
  pin: CredentialPin,
  phase: "giveUp" | "unlink",
  opts: { revoked?: boolean } = {},
) {
  const local: string[] = [];
  const report: string[] = [];
  const dir = connectionDir(owner.target.machineDir, owner.target.deviceId);
  const now = selectPinned(dir);
  if ("refused" in now || !samePin(now.pin, pin))
    local.push(`the credential is not the one this logout pinned (${phase})`);
  const raw = readOperations(owner.target.machineDir, owner.target.deviceId);
  const found = inspectLogout(owner.target.machineDir, pin, raw);
  const missing = found.outstanding.some((o) => o.receiptService);
  const confirmed = readConfirmation(owner, opts);
  for (const o of found.outstanding) {
    // revoked for good: a report owed to the deployment can no longer be made, nor is it needed
    if (opts.revoked && o.reportOnly) continue;
    (o.reportOnly ? report : local).push(o.item);
  }
  local.push(...found.indeterminate);
  if (!confirmed && !missing && (local.length || !report.length))
    local.push("the last run is not confirmed stopped");
  if (local.length || report.length) {
    const cancellable =
      typeof raw !== "string" &&
      (raw.logout?.phase === "pending" || raw.logout?.phase === "stopped");
    throw new LogoutBlocked(
      local,
      report,
      missing && cancellable && !opts.revoked ? receiptAdvice(pin.deviceId) : undefined,
    );
  }
}

/**
 * `logout` of one connection, under its mutation lock, through durable phases: open the attempt
 * (start then settles only), stop the login service or the program and reconcile what it left,
 * gate 1, give the pinned credential up, gate 2, then remove exactly the pinned file. A rerun
 * resumes an open attempt from its phase; nothing is skipped and a give-up is resent only with
 * the pinned credential. Consent, journals, logs, workspace and other connections stay.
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
    if (e instanceof ConnectionBusy) {
      err(e.message);
      return 1;
    }
    if (e instanceof LogoutBlocked) {
      err(`The credential of ${conn.deviceId} was kept. ${e.message}`);
      return 1;
    }
    throw e;
  }
}

const open = (r: OperationRecord | undefined): LogoutRecord | undefined =>
  r?.logout !== undefined && r.logout.phase !== "done" ? r.logout : undefined;

function cancelLogoutAttempt(
  owner: LogoutOwner,
  attempt: LogoutRecord | undefined,
  deviceId: string,
  out: (line: string) => void,
  err: (line: string) => void,
): number {
  if (attempt === undefined) {
    out(`No logout of ${deviceId} is open.`);
    return 0;
  }
  if (attempt.phase !== "pending" && attempt.phase !== "stopped") {
    err(
      `The credential of ${deviceId} was already given up; the logout cannot be cancelled. Run logout again to finish it.`,
    );
    return 1;
  }
  owner.update((r) => {
    const { logout: _closed, ...rest } = r ?? { revision: 0 };
    return rest as OperationRecord;
  });
  out(
    `Cancelled the logout of ${deviceId}. Ordinary start is permitted again. This does not clear outstanding work, restart services or restore permissions.`,
  );
  return 0;
}

function openLogoutAttempt(
  owner: LogoutOwner,
  stateDir: string,
  deviceId: string,
  out: (line: string) => void,
  err: (line: string) => void,
  crash: (label: string) => void,
): { attempt: LogoutRecord } | { code: number } {
  // 1. pin the one credential: an unreadable or symlinked one is kept, never removed
  const selected = selectPinned(stateDir);
  if ("refused" in selected) {
    if (selected.refused === "absent") {
      out("Not logged in.");
      return { code: 0 };
    }
    err(`${selected.reason}. The credential of ${deviceId} was kept.`);
    return { code: 1 };
  }
  // 2. open the attempt before any stop: from now on start dispatches nothing
  const opened: LogoutRecord = { id: randomUUID(), pin: selected.pin, phase: "pending" };
  owner.update((r) => ({ ...(r ?? { revision: 0 }), logout: opened }));
  crash("after pending");
  return { attempt: opened };
}

type SetLogoutPhase = (phase: LogoutRecord["phase"], extra?: Partial<LogoutRecord>) => LogoutRecord;

async function giveUpPinnedCredential(
  attempt: LogoutRecord,
  conn: { stateDir: string; deviceId: string },
  deps: LogoutDeps,
  pinned: () => Credential | undefined,
  setPhase: SetLogoutPhase,
  crash: (label: string) => void,
): Promise<{ attempt: LogoutRecord } | { code: number }> {
  const { stateDir, deviceId } = conn;
  const { out } = deps;
  const err = deps.err ?? out;
  let current = attempt;
  // 5. give up, with the pinned credential only; a resumed attempt resends it (idempotent)
  if (current.phase === "stopped") {
    current = setPhase("giveUpSent");
    crash("after giveUpSent");
  }
  const cred = pinned();
  if (cred === undefined) {
    err(
      `${credentialPath(stateDir)} is not the credential this logout pinned; it was kept. Restore it, then run logout again.`,
    );
    return { code: 1 };
  }
  const sent = await giveUpAtDeployment(
    deps.fetch ?? fetch,
    cred.url.replace(/\/+$/, ""),
    cred.credential,
  );
  crash("after fetch");
  if (sent.result === "failed") {
    err(
      `The deployment could not confirm this logout (${sent.message}). The credential of ${deviceId} was kept. Run logout again.`,
    );
    return { code: 1 };
  }
  if (sent.result === "offline") {
    out(
      `The deployment could not be reached (${sent.message}). The credential is removed from this computer, but it stays valid at ${cred.url} until the device is removed there: open Devices on ${cred.url}, choose this device and delete it.`,
    );
  }
  current = setPhase("givenUp", { outcome: sent.result });
  crash("after givenUp");
  return { attempt: current };
}

async function logoutOwned(
  conn: { stateDir: string; deviceId: string },
  deps: LogoutDeps,
  owner: LogoutOwner,
): Promise<number> {
  const { stateDir, deviceId } = conn;
  const { out } = deps;
  const err = deps.err ?? out;
  const crash = deps.crashAt ?? (() => {});
  const record = owner.record();
  if (record?.relogin !== undefined) {
    err(
      `A re-login of ${deviceId} is open; finish it first. The credential of ${deviceId} was kept.`,
    );
    return 1;
  }
  let attempt = open(record);
  if (deps.cancel) return cancelLogoutAttempt(owner, attempt, deviceId, out, err);
  if (attempt === undefined) {
    const opened = openLogoutAttempt(owner, stateDir, deviceId, out, err, crash);
    if ("code" in opened) return opened.code;
    attempt = opened.attempt;
  }
  const { pin } = attempt;
  const setPhase: SetLogoutPhase = (phase, extra = {}) => {
    const next = owner.update((r) => {
      const base = r ?? { revision: 0 };
      if (base.logout?.id !== attempt?.id) throw new Error("The logout attempt changed meanwhile");
      return { ...base, logout: { ...(base.logout as LogoutRecord), ...extra, phase } };
    });
    return next.logout as LogoutRecord;
  };
  /** The credential, still the pinned file: what a give-up may send. */
  const pinned = (): Credential | undefined => {
    const now = selectPinned(stateDir);
    return "cred" in now && samePin(now.pin, pin) ? now.cred : undefined;
  };

  /**
   * A gate. Once the deployment revoked the credential for good (`forget`), what is only owed as a
   * report to it no longer keeps the credential; the /8 work the original journal launched must
   * then be provably gone here, as every other local item must be.
   */
  const gate = async (at: "giveUp" | "unlink"): Promise<void> => {
    const revoked = attempt?.forget !== undefined;
    if (revoked) {
      const left = await legacyWorkLeft(stateDir, deviceId, deps.platform, deps.legacyProcesses);
      if (left.length > 0) throw new LogoutBlocked(left, []);
    }
    checkLogout(owner, pin, at, { revoked });
  };

  if (attempt.phase === "pending") {
    // 3. stop the login service or the program, wait for its runtime lock, reconcile and settle
    const stopped = await stopWork(conn, deps, owner);
    if (stopped === undefined) return 1;
    let revoked: LogoutRecord["forget"];
    try {
      crash("after stop");
      // a session that could not settle everything leaves it to the gate below to name
      revoked = (await settle(conn, deps, owner, stopped, pinned)).revoked;
    } finally {
      stopped.release();
    }
    // the deployment's own refusal of the pinned credential, recorded before any gate uses it
    if (revoked !== undefined) attempt = setPhase("pending", { forget: revoked });
    // 4. gate 1: nothing is given up while anything here is unconfirmed or owed
    await gate("giveUp");
    attempt = setPhase("stopped");
    crash("after stopped");
  } else if (attempt.phase === "stopped") {
    // resumed before the give-up: gate 1 again, nothing may have opened meanwhile
    await gate("giveUp");
  }
  if (attempt.phase === "stopped" && attempt.forget !== undefined) {
    // revoked at the deployment already: nothing to give up, no request
    out(
      `The deployment revoked the credential of ${deviceId} (${attempt.forget}); what it still owed there can no longer be reported and is dropped.`,
    );
    attempt = setPhase("givenUp", { outcome: "revoked" });
    crash("after givenUp");
  }
  if (attempt.phase === "stopped" || attempt.phase === "giveUpSent") {
    const givenUp = await giveUpPinnedCredential(attempt, conn, deps, pinned, setPhase, crash);
    if ("code" in givenUp) return givenUp.code;
    attempt = givenUp.attempt;
  }
  if (attempt.phase === "givenUp") {
    // 6. gate 2, then remove exactly the pinned file
    await gate("unlink");
    attempt = setPhase("unlinking");
    crash("after unlinking");
  }
  return finalizeRemoval(owner, stateDir, pin, deps, () => crash("after unlink"));
}

/**
 * The last phase: removes the credential only while it is the pinned file, syncs the directory
 * and closes the attempt (`done`). A replaced file is kept: the attempt closes without it and says so.
 */
export async function finalizeRemoval(
  owner: LogoutOwner,
  stateDir: string,
  pin: CredentialPin,
  deps: Pick<LogoutDeps, "out" | "err">,
  afterUnlink: () => void = () => {},
): Promise<number> {
  const err = deps.err ?? deps.out;
  const removed = unlinkPinned(stateDir, pin);
  afterUnlink();
  owner.update((r) => {
    const base = r ?? { revision: 0 };
    return base.logout === undefined
      ? base
      : { ...base, logout: { ...base.logout, phase: "done" } };
  });
  if (removed === "changed") {
    err(
      `${credentialPath(stateDir)} was replaced after its credential was given up; the new file was kept. Run logout again to log it out.`,
    );
    return 1;
  }
  deps.out("Logged out. The working directory was left in place.");
  return 0;
}

/** The runtime lock of a stopped connection, held while logout settles it. */
type Stopped = RuntimeOwner;

/** Removes the login service or stops the running program, then waits for its runtime lock. */
async function stopWork(
  conn: { stateDir: string; deviceId: string },
  deps: LogoutDeps,
  owner: LogoutOwner,
): Promise<Stopped | undefined> {
  const { stateDir, deviceId } = conn;
  const { out } = deps;
  const err = deps.err ?? out;
  const kill = deps.kill ?? process.kill;
  const sleep = deps.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  let uninstall: boolean;
  try {
    uninstall =
      DEVICE_ID_PATTERN.test(deviceId) && needsUninstall(deps.home, deps.platform, deviceId);
  } catch (error) {
    err(`Cannot check the login service for ${deviceId}: ${(error as Error).message}`);
    return undefined;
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
      return undefined;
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
      return undefined;
    }
  }
  // the running program holds the runtime lock through its last write: wait for its release
  try {
    return await owner.acquireRuntime(deps.waitMs);
  } catch (e) {
    if (!(e instanceof ConnectionBusy)) throw e;
    err(`${e.message} The credential was kept. Retry logout after it stops.`);
    return undefined;
  }
}

/**
 * Reconciles a crashed run and reports what only a session clears, through one settle-only
 * session, when anything needs it; nothing otherwise (a connection never used, or one whose last
 * run stopped with nothing owed).
 */
async function settle(
  conn: { stateDir: string; deviceId: string },
  deps: LogoutDeps,
  owner: LogoutOwner,
  runtime: RuntimeOwner,
  pinned: () => Credential | undefined,
): Promise<{ code: number; revoked?: LogoutRecord["forget"] }> {
  const { machineDir, deviceId } = owner.target;
  const raw = readOperations(machineDir, deviceId);
  const cred = pinned();
  if (!cred) return { code: 1 };
  const owed = recoverLogoutReceipts(owner.target).outstanding.some((o) => o.settleable);
  const events = pendingHostEvents(cred.dir);
  if (!needsReconcile(raw, hasStores(machineDir, deviceId)) && !owed && !events) return { code: 0 };
  if (deps.createStaged === undefined) return { code: 1 };
  const result = await settleConnection(
    {
      stateDir: conn.stateDir,
      out: deps.out,
      err: deps.err ?? deps.out,
      createStaged: deps.createStaged,
      ...(deps.connectStaged && { connectStaged: deps.connectStaged }),
      ...(deps.tickMs !== undefined && { tickMs: deps.tickMs }),
      ...(deps.settleMs !== undefined && { settleMs: deps.settleMs }),
    },
    cred,
    owner.target,
    runtime,
  );
  if (events && pendingHostEvents(cred.dir))
    (deps.err ?? deps.out)(
      "Host service events remain unacknowledged. The deployment may not show the final task status.",
    );
  return result;
}
