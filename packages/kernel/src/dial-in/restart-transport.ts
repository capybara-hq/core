import type { Redis } from "ioredis";
import { z } from "zod";
import type { ConnectionContext } from "./gateway/types.js";
import { deviceLeaseKey, deviceRestartKey, deviceTransportKey } from "./keys.js";

// Publish separately from the strict isolated relay format. No pin, consent,
// work or proofs are stored here. An old writer cannot name a new lease.
export async function publishRestartTransport(conn: ConnectionContext) {
  const channel = conn.restart;
  if (!channel?.live() || !channel.link.hint || !conn.programRunId) return;
  const { deviceId, machineId, connectionId, bootId, maxBytes } = channel.link;
  await conn.gw.redis.set(
    deviceRestartKey(deviceId, conn.token),
    JSON.stringify({
      machineId,
      connectionId,
      bootId,
      hint: channel.link.hint,
      programRunId: conn.programRunId,
      maxFrameBytes: maxBytes,
    }),
    "PX",
    Math.max(conn.gw.leaseTtlMs(), conn.gw.pingIntervalMs * 3),
  );
}

const sample = `
local holder = redis.call('GET', KEYS[1])
if not holder or redis.call('PTTL', KEYS[1]) <= 0 then return nil end
local transport = ARGV[1] .. holder
local restart = ARGV[2] .. holder
if redis.call('PTTL', transport) <= 0 or redis.call('PTTL', restart) <= 0 then return nil end
return {redis.call('GET', transport), redis.call('GET', restart)}
`;
const ordinary = z.object({
  machineId: z.uuid(),
  connectionId: z.uuidv4(),
  programRunId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/),
  maxFrameBytes: z.int().min(1024),
});
const boot = z.uuidv4().refine((id) => id === id.toLowerCase());
const negotiated = z.strictObject({
  ...ordinary.shape,
  bootId: boot,
  hint: z.strictObject({ placementId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/), bootId: boot }),
});

// A routing hint only. The gateway rechecks the authenticated enrollment,
// live socket and lease. The new-work drain must not block stop recovery.
export async function readRestartTransport(redis: Redis, deviceId: string, machineId: string) {
  const reply = await redis.eval(
    sample,
    1,
    deviceLeaseKey(deviceId),
    deviceTransportKey(deviceId, ""),
    deviceRestartKey(deviceId, ""),
  );
  if (!Array.isArray(reply) || reply.length !== 2) return null;
  const [raw, marker] = reply;
  if (typeof raw !== "string" || typeof marker !== "string") return null;
  try {
    const current = ordinary.parse(JSON.parse(raw));
    const restart = negotiated.parse(JSON.parse(marker));
    if (
      current.machineId !== machineId ||
      restart.machineId !== machineId ||
      current.connectionId !== restart.connectionId ||
      current.programRunId !== restart.programRunId ||
      current.maxFrameBytes !== restart.maxFrameBytes
    )
      return null;
    return restart;
  } catch {
    return null;
  }
}
