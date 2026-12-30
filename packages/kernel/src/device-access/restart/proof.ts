import { createPublicKey, verify } from "node:crypto";
import {
  decodeLocalRestartMachineFrame,
  isLocalRestartChallengeCurrent,
  type LocalRestartMachineFrame,
  localRestartProofBytes,
} from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import type { RestartProjectionHost } from "./locked.js";
import { type RestartLink, readRestartProbe, restartClock } from "./probe.js";

type Probe = NonNullable<Awaited<ReturnType<typeof readRestartProbe>>>;

function verified(
  probe: Probe,
  reply: Extract<LocalRestartMachineFrame, { type: "restart.proof" }>,
  pin: string,
) {
  try {
    const key = createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(pin, "hex").toString("base64url") },
      format: "jwk",
    });
    return verify(
      null,
      localRestartProofBytes(probe, reply, pin),
      key,
      Buffer.from(reply.proof, "hex"),
    );
  } catch {
    return false;
  }
}

/** Consume in the authenticated owner's transaction. A matching but invalid
 * reply closes the challenge without advancing. Act only after commit. */
export async function acceptRestartProbe(
  host: RestartProjectionHost,
  link: RestartLink,
  wire: Uint8Array,
): Promise<boolean> {
  let reply: LocalRestartMachineFrame;
  try {
    reply = decodeLocalRestartMachineFrame(wire, link.maxBytes);
  } catch {
    return false;
  }
  if (
    reply.type !== "restart.proof" ||
    reply.phase === "confirm" ||
    reply.scope.orgId !== link.orgId ||
    reply.scope.ownerId !== link.accountId ||
    reply.scope.deviceId !== link.deviceId ||
    reply.machineId !== link.machineId ||
    reply.connectionId !== link.connectionId
  )
    return false;
  const snapshotId = reply.scope.snapshotId;
  const probe = await readRestartProbe(host, link, snapshotId, reply.attempt);
  if (!probe) return false;
  // The snapshot read locked this row and checked its pin against the live enrollment.
  const db = host.db.db;
  const parent = await db
    .selectFrom("device_restart_attempts")
    .select(["pin", "phase"])
    .where("org_id", "=", link.orgId)
    .where("snapshot_id", "=", snapshotId)
    .where("account_id", "=", link.accountId)
    .where("machine_id", "=", link.machineId)
    .executeTakeFirstOrThrow();
  const valid = verified(probe, reply, parent.pin);
  if (!(await link.current())) return false;
  const closed = await db
    .updateTable("device_restart_challenges")
    .set({
      closed_at: sql<Date>`date_trunc('milliseconds',clock_timestamp())`,
      verified_outcome: valid ? "proof" : null,
    })
    .where("org_id", "=", link.orgId)
    .where("snapshot_id", "=", snapshotId)
    .where("attempt", "=", probe.attempt)
    .where("connection_id", "=", link.connectionId)
    .where("phase", "=", probe.phase)
    .where("nonce", "=", probe.nonce)
    .where("closed_at", "is", null)
    .where("issued_at", "<=", sql<Date>`clock_timestamp()`)
    .where("deadline", ">", sql<Date>`clock_timestamp()`)
    .returning("attempt")
    .executeTakeFirst();
  if (!closed || !valid) return false;
  if (parent.phase !== "observed") {
    await db
      .updateTable("device_restart_attempts")
      .set({ phase: probe.phase === "prepare" ? "prepared" : "observed" })
      .where("org_id", "=", link.orgId)
      .where("snapshot_id", "=", snapshotId)
      .where("phase", "=", probe.phase === "prepare" ? "preparing" : "prepared")
      .returning("snapshot_id")
      .executeTakeFirstOrThrow();
  }
  if (!(await link.current()) || !isLocalRestartChallengeCurrent(probe, await restartClock(db)))
    throw Error("Restart probe lost before acceptance");
  return true;
}
