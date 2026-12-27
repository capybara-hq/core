import { createHash } from "node:crypto";
import type { LocalObservationMachineFrame } from "@capybara-hq/plugin-sdk";
import type { Redis } from "ioredis";
import type { ObservationService } from "../conversations/external/local-observation-bindings.js";
import { TRANSPORT_BOUND_MS, transitClock } from "./envelope.js";
import { deviceLeaseKey } from "./keys.js";
import { leaseDigest } from "./relay.js";

/** Supplied by the authenticated lease holder. Never serialize this into a device frame. */
export type ObservationConnection = Readonly<{
  deviceId: string;
  token: string;
  connectionId: string;
}>;
type Registration = Extract<LocalObservationMachineFrame, { type: "register" }>;
type Retirement = Extract<LocalObservationMachineFrame, { type: "retire" }>;
type Launch = Pick<Registration, "generation" | "incarnation">;

const LIVE_MS = 60_000;
// A conservative per-connection bound on remembered incarnations. Exhaustion
// disables new registrations until reconnect, never retirement or device work.
const INCARNATIONS = 256;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function observationKeys(c: ObservationConnection): [string, string, string] {
  const key = `capk:observation:${c.deviceId}:${leaseDigest(c.token)}`;
  return [deviceLeaseKey(c.deviceId), key, `${key}:spent`];
}

// The caller resolves this scope from the kernel's current authority, never a device payload.
export function observationScope(s: ObservationService): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        s.orgId,
        s.accountId,
        s.deviceId,
        s.machineId,
        s.epoch,
        s.instanceId,
        s.placementId,
        s.digest,
      ]),
    )
    .digest("hex");
}

const LEASE = `
local lease, state, spent = KEYS[1], KEYS[2], KEYS[3]
local token, connection = ARGV[1], ARGV[2]
if redis.call('GET', lease) ~= token then return 0 end
local ttl = redis.call('PTTL', lease)
if ttl <= 0 then return 0 end
local keep = ttl + ${LIVE_MS}
`;

// AOF can restore the entire lease and active generation inside a receipt's lifetime.
// Compare the process identity in the same script as every serving operation.
// Restricted INFO access disables observations, but never blocks shutdown.
const SERVER = `
local server = string.match(redis.call('INFO','server'), 'run_id:(%x+)%s')
if not server or #server ~= 40 then return 0 end
`;

// The separate spent key prevents recreating a spent reservation if the active hash is evicted.
// Neither a missing hash nor a missing receipt can be repaired on a heartbeat.
const LIFECYCLE =
  LEASE +
  `
local op = ARGV[3]
local owner = redis.call('HGET', state, 'connection')
local receipt = redis.call('GET', spent)
if (owner and owner ~= connection) or (receipt and receipt ~= connection) then return 0 end
if op == 'shutdown' then
  redis.call('SET', spent, connection, 'PX', keep)
  redis.call('DEL', state)
  redis.call('HSET', state, 'connection', connection, 'phase', 'closed')
  redis.call('PEXPIRE', state, keep)
  return 1
end
${SERVER}
if server ~= ARGV[4] then return 0 end
local t = redis.call('TIME')
local now = t[1]*1000 + math.floor(t[2]/1000)
local sampled = tonumber(ARGV[5])
if not sampled or now < sampled or now - sampled >= ${TRANSPORT_BOUND_MS} then return 0 end
if op == 'reserve' then
  if receipt or redis.call('EXISTS', state) ~= 0 then return 0 end
  redis.call('SET', spent, connection, 'PX', keep)
  redis.call('HSET', state, 'connection', connection, 'phase', 'pending', 'sample', ARGV[5], 'server', server)
  redis.call('PEXPIREAT', state, sampled + ${TRANSPORT_BOUND_MS})
  return 1
end
if op ~= 'activate' or not receipt or not owner or
   redis.call('HGET', state, 'phase') ~= 'pending' or
   redis.call('HGET', state, 'server') ~= server or
   redis.call('HGET', state, 'sample') ~= ARGV[5] then return 0 end
redis.call('HSET', state, 'phase', 'active', 'highest', '0', 'count', '0')
redis.call('PEXPIRE', state, ${LIVE_MS})
redis.call('PEXPIRE', spent, keep)
return 1
`;

const LIVE =
  LEASE +
  SERVER +
  `
if redis.call('HGET', state, 'server') ~= server or
   redis.call('GET', spent) ~= connection or
   redis.call('HGET', state, 'connection') ~= connection or
   redis.call('HGET', state, 'phase') ~= 'active' then return 0 end
`;

// Prefix for atomic use by subsequent challenge/accept/read scripts. ARGV[1..5]
// are the lease token, connection ID, service generation, incarnation and scope.
export const MATCH_OBSERVATION_SERVICE =
  LIVE +
  `
if redis.call('HGET', state, 'highest') ~= ARGV[3] or
   redis.call('HGET', state, 'generation') ~= ARGV[3] or
   redis.call('HGET', state, 'incarnation') ~= ARGV[4] or
   redis.call('HGET', state, 'scope') ~= ARGV[5] then return 0 end
`;

const SERVICE =
  LIVE +
  `
local op = ARGV[3]
if op == 'heartbeat' then
  redis.call('PEXPIRE', state, ${LIVE_MS})
  redis.call('PEXPIRE', spent, keep)
  return 1
end
local generation, incarnation = tonumber(ARGV[4]), ARGV[5]
local highest = tonumber(redis.call('HGET', state, 'highest'))
local active = redis.call('HGET', state, 'incarnation')
if active and op == 'retire' and active == incarnation and
   redis.call('HGET', state, 'generation') == ARGV[4] then
  redis.call('HDEL', state, 'incarnation', 'scope', 'generation')
  return 1
end
-- A later launch may already have retired while its authorization was pending.
-- Fence it without losing the ability to retire the earlier active service.
if not highest or generation <= highest then return 0 end
local count = tonumber(redis.call('HGET', state, 'count'))
if not count or redis.call('HEXISTS', state, 'seen:'..incarnation) == 1 then return 0 end
if count >= ${INCARNATIONS} then
  -- Exhaustion refuses every subsequent launch. Advance only the fixed-size
  -- fence so a replacement cannot leave its predecessor observable.
  redis.call('HSET', state, 'highest', ARGV[4])
  return 0
end
if active and op == 'register' then return 0 end
redis.call('HSET', state, 'highest', ARGV[4], 'count', count+1, 'seen:'..incarnation, '1')
if op == 'register' then
  redis.call('HSET', state, 'generation', ARGV[4], 'incarnation', incarnation, 'scope', ARGV[6])
end
return 1
`;

function valid({ generation, incarnation }: Launch) {
  return (
    Number.isInteger(generation) &&
    generation > 0 &&
    generation <= 0xffffffff &&
    typeof incarnation === "string" &&
    UUID.test(incarnation)
  );
}

/** One disposable transport per gateway. All generation state is shared in Redis. */
export class ObservationGenerations {
  private client: Redis | undefined;
  private connected: Promise<void> | undefined;
  private closed = false;

  constructor(private readonly source: Redis) {}

  close(): void {
    this.closed = true;
    this.client?.disconnect();
  }

  private async connect(): Promise<Redis> {
    if (this.closed) throw new Error("Observation transport closed");
    if (!this.client || this.client.status === "end") {
      const client = this.source.duplicate({
        lazyConnect: true,
        enableOfflineQueue: false,
        autoResendUnfulfilledCommands: false,
        retryStrategy: null,
        reconnectOnError: null,
        maxRetriesPerRequest: 0,
        commandTimeout: TRANSPORT_BOUND_MS,
        connectTimeout: TRANSPORT_BOUND_MS,
      });
      client.on("error", () => {
        /* Commands fail closed at their callers. */
      });
      this.client = client;
      this.connected = client.connect();
    }
    const client = this.client;
    await this.connected;
    if (this.closed || client.status !== "ready")
      throw new Error("Observation transport unavailable");
    return client;
  }

  private async run(c: ObservationConnection, script: string, ...args: (string | number)[]) {
    try {
      const redis = await this.connect();
      return (
        (await redis.eval(script, 3, ...observationKeys(c), c.token, c.connectionId, ...args)) === 1
      );
    } catch {
      // Redis errors may include the command arguments. Never forward the lease token.
      return false;
    }
  }

  /** Call once during authenticated ready. Check local socket state after the
   * reservation acknowledges and before promoting it. A lost reply is final. */
  async reserve(c: ObservationConnection) {
    try {
      const redis = await this.connect();
      let sample = 0;
      let server = "";
      const clock = await transitClock(async () => {
        const [info, time] = await Promise.all([redis.info("server"), redis.time()]);
        server = /^run_id:([a-f0-9]{40})$/m.exec(info)?.[1] ?? "";
        sample = Number(time[0]) * 1000 + Math.floor(Number(time[1]) / 1000);
        return time;
      });
      clock("start");
      if (!server) return undefined;
      const args = [...observationKeys(c), c.token, c.connectionId];
      if ((await redis.eval(LIFECYCLE, 3, ...args, "reserve", server, sample)) !== 1)
        return undefined;
      let consumed = false;
      return async (stillReady: () => boolean) => {
        if (consumed) return false;
        consumed = true;
        try {
          clock("end");
          if (this.closed || !stillReady()) return false;
          return (await redis.eval(LIFECYCLE, 3, ...args, "activate", server, sample)) === 1;
        } catch {
          return false;
        }
      };
    } catch {
      return undefined;
    }
  }

  shutdown(c: ObservationConnection) {
    return this.run(c, LIFECYCLE, "shutdown");
  }

  heartbeat(c: ObservationConnection) {
    return this.run(c, SERVICE, "heartbeat");
  }

  async register(c: ObservationConnection, service: ObservationService, frame: Registration) {
    if (
      !valid(frame) ||
      c.deviceId !== service.deviceId ||
      frame.placementId !== service.placementId ||
      frame.digest !== service.digest
    )
      return false;
    return this.run(
      c,
      SERVICE,
      "register",
      frame.generation,
      frame.incarnation,
      observationScope(service),
    );
  }

  async retire(c: ObservationConnection, frame: Retirement) {
    if (!valid(frame)) return false;
    return this.run(c, SERVICE, "retire", frame.generation, frame.incarnation);
  }

  async matches(c: ObservationConnection, service: ObservationService, frame: Launch) {
    if (!valid(frame) || c.deviceId !== service.deviceId) return false;
    return this.run(
      c,
      `${MATCH_OBSERVATION_SERVICE}return 1`,
      frame.generation,
      frame.incarnation,
      observationScope(service),
    );
  }
}
