import type { Redis } from "ioredis";
import type { Expression } from "kysely";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import type { LeaseHandle } from "../../infra/lock/lock.service.js";

export function pausedChannelProvider(db: KernelSchemaDb, plugin: Expression<string>) {
  return db
    .selectFrom("platform_capability_denials")
    .select("point")
    .where("point", "=", "channel")
    .where("extension", "=", plugin);
}

/** Long-connection lease key (kernel lock): value is the holder's random token. */
export const channelLeaseKey = (connectionId: string) => `capk:channel-lease:${connectionId}`;

/**
 * Gateway heartbeats, one ZSET per channel plugin (Ruling R3): members are process replica ids of the
 * gateways that have that plugin loaded, scores the Redis server time (ms) of the member's last
 * lease-renewal round. Live = score > server now - `leaseTtlMs`. Per plugin, so a gateway that cannot
 * load a plugin does not count toward that plugin's share.
 */
export const gatewayReplicasKey = (plugin: string) => `capk:gateway-replicas:${plugin}`;

/** Bus topic published after an over-share replica handed a connection back (claim-only nudge). */
export const CHANNEL_HANDOFF_TOPIC = "channel.handoff";

/**
 * Handoff marker written when an over-share replica gives a connection back: value = that replica's
 * id, PX = 2 x `scanIntervalMs`. The releasing replica does not claim the connection while it exists.
 */
export const channelHandoffKey = (connectionId: string) => `capk:channel-handoff:${connectionId}`;

/** Rate-limit key of the "no live gateway" warning (one line per check interval, cluster-wide). */
export const gatewayMissingWarnedKey = "capk:gateway-missing-warned";

/**
 * Upper bound of the connections one gateway replica holds: `ceil(runnable / live) + slack`, with
 * `live < 1` treated as 1. With `rank` (this replica's index among the live replicas sorted by id)
 * the remainder goes to the lowest ranks only, so the per-replica targets add up to exactly
 * `runnable + live * slack`: with slack 0, 4 connections on 3 replicas split 2 / 1 / 1 instead of
 * leaving a newcomer with nothing next to two replicas that each sit at the ceiling. Rank 0 (the
 * default) gets the full ceiling.
 */
export function shareTarget(runnable: number, live: number, slack: number, rank = 0): number {
  const n = Math.max(1, live);
  return Math.floor(runnable / n) + (rank < runnable % n ? 1 : 0) + slack;
}

/** Maximum backoff duration for consecutive failures. */
export const MAX_BACKOFF_MS = 300_000;
/** Retention duration (seconds) for consecutive failure counters. */
export const FAILS_TTL_SECONDS = 3600;
/**
 * Maximum wait time for plugin `connect` to return after abort: the lease continues renewing while
 * waiting; on timeout renewal stops without releasing so the lease expires naturally after one TTL.
 */
export const SETTLE_MS = 5_000;
/** Maximum character length of `last_error`. */
export const MAX_ERROR_CHARS = 1000;

/**
 * Heartbeat with the Redis server clock (replica wall clocks may drift): for each key, ZADD the
 * member, trim members older than one TTL and refresh the key's expiry. KEYS = heartbeat keys to
 * write; ARGV = [member, ttlMs, ...stale keys to leave].
 */
export const HEARTBEAT = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local ttl = tonumber(ARGV[2])
for _, k in ipairs(KEYS) do
  redis.call('ZADD', k, now, ARGV[1])
  redis.call('ZREMRANGEBYSCORE', k, '-inf', now - ttl)
  redis.call('PEXPIRE', k, ttl * 2)
end
for i = 3, #ARGV do
  redis.call('ZREM', ARGV[i], ARGV[1])
end
return now
`;

/**
 * Live members per heartbeat key, by the Redis server clock: returns one array per key (in KEYS
 * order) of members with score > now - ARGV[1].
 */
const LIVE = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local out = {}
for i, k in ipairs(KEYS) do
  out[i] = redis.call('ZRANGEBYSCORE', k, '(' .. (now - tonumber(ARGV[1])), '+inf')
end
return out
`;

/** Live heartbeat members of each plugin (Redis server clock). */
export async function liveGateways(
  redis: Redis,
  plugins: string[],
  ttlMs: number,
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (plugins.length === 0) return out;
  const res = (await redis.eval(
    LIVE,
    plugins.length,
    ...plugins.map(gatewayReplicasKey),
    ttlMs,
  )) as string[][];
  plugins.forEach((p, i) => {
    out.set(p, res[i] ?? []);
  });
  return out;
}

/** A long connection currently held by this process. */
export interface Held {
  orgId: string;
  /** Plugin providing this connection (used to release when its instance is revoked or replaced). */
  plugin: string;
  /** The lease `capk:channel-lease:<id>` (LockService renews it; `lost` drops the connection). */
  lease: LeaseHandle;
  abort: AbortController;
  done: Promise<void>;
  startedAt: number;
  /** Timestamp of the most recent successful renewal. */
  renewedAt: number;
  /** Whether the connection has stayed up for a full lease period and cleared its failure count. */
  stable: boolean;
}

export const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
