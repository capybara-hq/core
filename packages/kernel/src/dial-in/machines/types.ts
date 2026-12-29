import type { LegacyHostDebt } from "../settlement.js";

export interface SettlementSnapshot {
  fence: string;
  bootId: string;
  attempt: string;
  operations: string[];
  hosts: LegacyHostDebt;
}

/** The machine credential's prefix (`cap_dev_` plus 32 random bytes, base64url). */
export const MACHINE_CREDENTIAL_PREFIX = "cap_dev_";
export const CREDENTIAL_RE = /^cap_dev_[A-Za-z0-9_-]{43}$/;

/**
 * Why a machine was revoked, for the machine and for the provider (`onClose`): `revoked`
 * (signed out, or a sign-in whose credential never reached its program) or `deleted`
 * (its device was deleted), both told to stop first; `replaced` (the device signed in from
 * another machine): no stop, which could reach the replacement instead, and its connection
 * closes as replaced (4002).
 */
export type MachineRevocationReason = "revoked" | "deleted" | "replaced";

/** The payload of `device.revoked.<deviceId>`. */
export interface MachineRevokedMessage {
  machineId: string;
  reason: MachineRevocationReason;
}

/** What a machine credential stands for. */
export interface MachineIdentity {
  machineId: string;
  orgId: string;
  deviceId: string;
  accountId: string;
}

/** The machine connected to a device (its unrevoked row). */
export interface ActiveMachine {
  id: string;
  orgId: string;
  accountId: string;
  name: string;
  os: string;
  arch: string;
  programVersion: string | null;
  lastSeenAt: Date | null;
  createdAt: Date;
}

export interface MachineInput {
  orgId: string;
  deviceId: string;
  accountId: string;
  name: string;
  os: string;
  arch: string;
  programVersion: string;
}

export interface ConnectProgramInfo {
  version: string;
  os: string;
  arch: string;
  bootId?: string;
  runId?: string;
  debtCommitment?: string;
  containment?: "cgroup" | "process-group";
}

export function revocationCause(
  reason: MachineRevocationReason,
): "re-enrolled" | "deleted" | "logout" {
  if (reason === "replaced") return "re-enrolled";
  if (reason === "deleted") return "deleted";
  return "logout";
}

/** Two machine rows (or a login) name the same machine: same name, OS and arch. */
export function sameMachine(
  a: { name: string; os: string; arch: string },
  b: { name: string; os: string; arch: string },
): boolean {
  return a.name === b.name && a.os === b.os && a.arch === b.arch;
}
