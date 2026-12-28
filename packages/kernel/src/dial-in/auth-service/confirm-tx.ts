import { randomBytes } from "node:crypto";
import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";
import { sql } from "kysely";
import { type DevicesService, dialInProviderUnavailable } from "../../devices/devices.service.js";
import { deviceNotFound } from "../../devices/errors.js";
import { ApiError } from "../../errors.js";
import { audit } from "../../identity/audit.js";
import { sha256Hex } from "../../identity/hash.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import { can } from "../../orgs/roles.js";
import type { DialInHandlers } from "../handlers.js";
import { type DialInMachines, MACHINE_CREDENTIAL_PREFIX } from "../machines.js";
import { cancelElapsed, lockDevice } from "../relogin-ownership.js";
import {
  type CodeInfo,
  codeInvalid,
  type DeviceMachineInfo,
  type Issued,
  type Proposed,
  type Review,
} from "./protocol.js";

export interface ConfirmTxDeps {
  db: KernelDb;
  devices: Pick<DevicesService, "createDialIn">;
  dialIn: Pick<DialInHandlers, "onInOrg">;
  machines: Pick<DialInMachines, "issue">;
}

/**
 * Shared authority lock preamble for local device confirmation (`proposeIn` and `attachIn`):
 * locks org, membership, account, session, then the device, and cancels any elapsed proposal.
 */
async function lockLocalDeviceForConfirmation(
  deps: Pick<ConfirmTxDeps, "db" | "dialIn">,
  accountId: string,
  sessionId: string,
  orgId: string,
  provider: string,
  deviceId: string,
  protocol: string,
): Promise<void> {
  const org = await deps.db
    .selectFrom("orgs")
    .select("deleted_at")
    .where("id", "=", orgId)
    .forShare()
    .executeTakeFirst();
  const member = await deps.db
    .selectFrom("memberships")
    .select("role")
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .forShare()
    .executeTakeFirst();
  await assertActiveSession(deps.db, accountId, sessionId);
  if (!org || org.deleted_at || !member || !can(member.role, "agents.use"))
    throw new ApiError("auth.session_revoked", "Session has been revoked");
  const served = (await deps.dialIn.onInOrg(orgId)).find((p) => p.plugin === provider);
  if (served === undefined || served.protocol !== protocol) {
    throw dialInProviderUnavailable(provider);
  }
  const device = await lockDevice(deps.db.db, orgId, deviceId);
  if (
    !device ||
    device.deleted_at ||
    device.owner_kind !== "personal" ||
    device.owner_account_id !== accountId ||
    device.provider !== provider
  )
    throw deviceNotFound();
  await cancelElapsed(deps.db.db, orgId, deviceId);
}

/**
 * Records one pending proposal for the reviewed device under the existing authority locks
 * (org, membership, account, session, then the device). The device's active machine must still be
 * exactly the reviewed A. Nothing is revoked, reset or audited here, and the old machine
 * keeps working. An elapsed proposal of the device becomes a minimal cancellation first.
 */
export async function proposeReplacementInTx(
  deps: Pick<ConfirmTxDeps, "db" | "dialIn">,
  accountId: string,
  sessionId: string,
  codeHash: string,
  review: Review,
  info: CodeInfo,
): Promise<Proposed> {
  const { orgId, provider, deviceId } = review;
  await lockLocalDeviceForConfirmation(
    deps,
    accountId,
    sessionId,
    orgId,
    provider,
    deviceId,
    info.machine.protocol,
  );
  const active = await deps.db
    .selectFrom("device_machines")
    .select(["id", "account_id"])
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("revoked_at", "is", null)
    .forUpdate()
    .executeTakeFirst();
  if (active?.id !== review.machineId || active.account_id !== accountId)
    throw new ApiError(
      "device_sign_in.code_invalid",
      "This device review is unknown or stale; reload the page and review the device again",
    );
  const candidate = MACHINE_CREDENTIAL_PREFIX + randomBytes(32).toString("base64url");
  const inserted = await deps.db
    .insertInto("device_relogin")
    .values({
      candidate_hash: sha256Hex(candidate),
      code_hash: codeHash,
      org_id: orgId,
      device_id: deviceId,
      predecessor_id: active.id,
      outcome: "pending",
      account_id: accountId,
      session_id: sessionId,
      provider,
      machine: JSON.stringify(info.machine),
      expires_at: new Date(info.expiresAt),
    })
    .onConflict((oc) => oc.column("code_hash").doNothing())
    .returning("candidate_hash")
    .executeTakeFirst();
  if (!inserted) throw codeInvalid();
  return { deviceId, orgId, candidate, predecessorId: active.id };
}

export async function confirmDeviceInTx(
  deps: ConfirmTxDeps,
  accountId: string,
  sessionId: string,
  input: {
    orgId: string;
    provider: string;
    deviceId?: string | undefined;
    name?: string | undefined;
  },
  info: CodeInfo,
): Promise<Issued> {
  await assertActiveSession(deps.db, accountId, sessionId);
  const { orgId, provider } = input;
  const { machine } = info;
  // the provider takes machines in this org and speaks this program's protocol
  const served = (await deps.dialIn.onInOrg(orgId)).find((p) => p.plugin === provider);
  if (served === undefined || served.protocol !== machine.protocol) {
    throw dialInProviderUnavailable(provider);
  }
  // Never issue into an existing local device here: its replacement waits for its own finish.
  if (input.deviceId !== undefined && served.protocol === DEVICE_DIAL_IN_PROTOCOL)
    throw codeInvalid();
  let deviceId: string;
  if (input.name !== undefined) {
    const name = await findFreeDeviceName(deps.db, orgId, accountId, input.name);
    deviceId = (await deps.devices.createDialIn(orgId, accountId, provider, name)).id;
  } else {
    const env = await deps.db
      .selectFrom("devices")
      .select("id")
      .where("id", "=", input.deviceId as string)
      .where("org_id", "=", orgId)
      .where("owner_kind", "=", "personal")
      .where("owner_account_id", "=", accountId)
      .where("provider", "=", provider)
      .where("deleted_at", "is", null)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!env) throw deviceNotFound();
    deviceId = env.id;
  }
  return issueIntoDevice(deps, accountId, orgId, provider, deviceId, machine);
}

/**
 * Attaches a login to the person's own existing local device that has no active machine
 * (logged out, or its machine signed out): nothing to replace, so the machine is issued
 * straight into it, keeping its id, name, settings and conversation bindings. Under the same
 * locks as a proposal (org, membership, account, session, then the device) the device must be
 * live and theirs, with no active machine and no pending replacement decision (an elapsed one
 * is cancelled first). A device whose machine is active still goes through `proposeReplacementInTx`.
 */
export async function attachLocalInTx(
  deps: Pick<ConfirmTxDeps, "db" | "dialIn" | "machines">,
  accountId: string,
  sessionId: string,
  input: { orgId: string; provider: string; deviceId?: string | undefined },
  info: CodeInfo,
): Promise<Issued> {
  const { orgId, provider } = input;
  const deviceId = input.deviceId as string;
  await lockLocalDeviceForConfirmation(
    deps,
    accountId,
    sessionId,
    orgId,
    provider,
    deviceId,
    info.machine.protocol,
  );
  const pending = await deps.db
    .selectFrom("device_relogin")
    .select("expires_at")
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("outcome", "=", "pending")
    .orderBy("expires_at", "desc")
    .executeTakeFirst();
  if (pending) {
    // After a logout the original computer cannot finish it: it only expires.
    const until = pending.expires_at ? ` at ${new Date(pending.expires_at).toISOString()}` : "";
    throw new ApiError(
      "device_sign_in.code_invalid",
      `This device has a pending replacement approval. It expires on its own${until}; ` +
        "then reload this page and choose the device again",
    );
  }
  const active = await deps.db
    .selectFrom("device_machines")
    .select("id")
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("revoked_at", "is", null)
    .executeTakeFirst();
  // An active machine is replaced only by a reviewed proposal finished on its computer.
  if (active)
    throw new ApiError(
      "device_sign_in.code_invalid",
      "This device review is unknown or stale; reload the page and review the device again",
    );
  return issueIntoDevice(deps, accountId, orgId, provider, deviceId, info.machine);
}

/** Issues the machine into the device and audits `device.machine_connected`. */
async function issueIntoDevice(
  deps: Pick<ConfirmTxDeps, "db" | "machines">,
  accountId: string,
  orgId: string,
  provider: string,
  deviceId: string,
  machine: DeviceMachineInfo,
): Promise<Issued> {
  const { machineId, credential } = await deps.machines.issue({
    orgId,
    deviceId,
    accountId,
    name: machine.name,
    os: machine.os,
    arch: machine.arch,
    programVersion: machine.programVersion,
  });
  await audit(deps.db.db, {
    actorAccountId: accountId,
    orgId,
    action: "device.machine_connected",
    target: deviceId,
    detail: { machineId, provider, ...machine },
  });
  return {
    deviceId,
    machineId,
    accountId,
    grant: { credential, orgId, deviceId },
  };
}

/** Serializes issuance with global sign-out and rechecks the initiating session under the lock. */
async function assertActiveSession(
  db: KernelDb,
  accountId: string,
  sessionId: string,
): Promise<void> {
  const account = await db
    .selectFrom("accounts")
    .select("id")
    .where("id", "=", accountId)
    .where("status", "=", "active")
    .forShare()
    .executeTakeFirst();
  const session = await db
    .selectFrom("sessions")
    .select("id")
    .where("account_id", "=", accountId)
    .where("id", "=", sessionId)
    .where("revoked_at", "is", null)
    .where("expires_at", ">", sql<Date>`now()`)
    .forShare()
    .executeTakeFirst();
  if (!account || !session) throw new ApiError("auth.session_revoked", "Session has been revoked");
}

/** `name`, or `name 2`, `name 3`, … : the first that is none of the person's live names. */
async function findFreeDeviceName(
  db: KernelDb,
  orgId: string,
  accountId: string,
  name: string,
): Promise<string> {
  const taken = new Set(
    (
      await db
        .selectFrom("devices")
        .select("name")
        .where("org_id", "=", orgId)
        .where("owner_account_id", "=", accountId)
        .where("deleted_at", "is", null)
        .where("name", "is not", null)
        .execute()
    ).map((r) => (r.name as string).toLowerCase()),
  );
  let candidate = name;
  for (let n = 2; taken.has(candidate.toLowerCase()); n++) {
    const suffix = ` ${n}`;
    candidate = `${name.slice(0, 64 - suffix.length)}${suffix}`;
  }
  return candidate;
}
