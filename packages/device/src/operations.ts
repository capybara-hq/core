import { join } from "node:path";
import { type CredentialPin, durableFs, withLockFile, writePrivate } from "./state.js";

/** The state of one run of `start` for a connection. */
export interface RunRecord {
  id: string;
  pid: number;
  bootId: string;
  startedAt: string;
  state: "running" | "stopped" | "crashed" | "reconciled";
}

/** The phases of a logout attempt, in order; each is written before its effect. */
export const LOGOUT_PHASES = [
  "pending",
  "stopped",
  "giveUpSent",
  "givenUp",
  "unlinking",
  "done",
] as const;
export type LogoutPhase = (typeof LOGOUT_PHASES)[number];

/** An open (or finished) logout attempt, bound to the credential it pinned. */
export interface LogoutRecord {
  id: string;
  pin: CredentialPin;
  phase: LogoutPhase;
  /** `revoked`: nothing was sent, the deployment had revoked the credential already. */
  outcome?: "acknowledged" | "offline" | "revoked";
  /**
   * The deployment's own refusal of the pinned credential for good, seen by this attempt's
   * settle-only session: what is only owed as a report to it (a debt report, the /8 settlement)
   * no longer keeps the credential. Local work must still be confirmed stopped.
   */
  forget?: "credential_invalid" | "revoked" | "deleted";
}

/**
 * A connection's operation record: what carries a run and a logout across crashes. Kept under the
 * machine directory, outside the credential and device directories, so it survives logout.
 */
export interface OperationRecord {
  revision: number;
  run?: RunRecord;
  logout?: LogoutRecord;
  /** An open re-login operation; its shape is owned by re-login. Blocks logout and dispatch. */
  relogin?: Record<string, unknown>;
}

/** `<machineDir>/operations/<deviceId>.json`. */
export function operationsPath(machineDir: string, deviceId: string): string {
  return join(machineDir, "operations", `${deviceId}.json`);
}

function parseRecord(text: string): OperationRecord {
  const raw = JSON.parse(text) as OperationRecord;
  if (typeof raw !== "object" || raw === null || !Number.isSafeInteger(raw.revision))
    throw Error("Invalid operation record");
  if (raw.run !== undefined) {
    const r = raw.run;
    if (
      typeof r.id !== "string" ||
      !Number.isSafeInteger(r.pid) ||
      typeof r.bootId !== "string" ||
      typeof r.startedAt !== "string" ||
      !["running", "stopped", "crashed", "reconciled"].includes(r.state)
    )
      throw Error("Invalid run in the operation record");
  }
  if (raw.logout !== undefined) {
    const l = raw.logout;
    if (
      typeof l.id !== "string" ||
      typeof l.pin !== "object" ||
      l.pin === null ||
      !LOGOUT_PHASES.includes(l.phase) ||
      (l.outcome !== undefined && !["acknowledged", "offline", "revoked"].includes(l.outcome)) ||
      (l.forget !== undefined && !["credential_invalid", "revoked", "deleted"].includes(l.forget))
    )
      throw Error("Invalid logout in the operation record");
  }
  if (raw.relogin !== undefined && (typeof raw.relogin !== "object" || raw.relogin === null))
    throw Error("Invalid re-login in the operation record");
  return raw;
}

/** The connection's operation record: absent, unreadable, or the record. */
export function readOperations(
  machineDir: string,
  deviceId: string,
): OperationRecord | "absent" | "unreadable" {
  let text: string;
  try {
    text = durableFs().readFileSync(operationsPath(machineDir, deviceId), "utf8");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unreadable";
  }
  try {
    return parseRecord(text);
  } catch {
    return "unreadable";
  }
}

/**
 * Applies `change` to the record and writes it durably under the record's short lock, `revision`
 * +1. `change` receives undefined for an absent or unreadable record (the caller reconciles such a
 * connection first). A revision that moved before the write (another writer, possibly nested in
 * this process) makes it re-read and reapply. After a thrown write the caller re-reads.
 */
export function updateOperations(
  machineDir: string,
  deviceId: string,
  change: (r: OperationRecord | undefined) => OperationRecord,
): OperationRecord {
  const file = operationsPath(machineDir, deviceId);
  const current = (): OperationRecord | undefined => {
    const r = readOperations(machineDir, deviceId);
    return typeof r === "string" ? undefined : r;
  };
  return withLockFile(`${file.slice(0, -".json".length)}.lock`, () => {
    for (;;) {
      const before = current();
      const next = { ...change(before), revision: (before?.revision ?? 0) + 1 };
      if ((current()?.revision ?? 0) !== (before?.revision ?? 0)) continue;
      writePrivate(file, `${JSON.stringify(next)}\n`);
      return next;
    }
  });
}
