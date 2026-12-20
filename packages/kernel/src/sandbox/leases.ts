import { createHash, randomUUID } from "node:crypto";
import { Inject, Injectable, Optional } from "@nestjs/common";
import type { Redis } from "ioredis";
import { ApiError } from "../errors.js";
import {
  type LeaseHandle,
  LockService,
  type SharedLeaseHandle,
} from "../infra/lock/lock.service.js";
import {
  redisClockScript,
  type SharedLeaseKeys,
  sharedLeaseReadScript,
} from "../infra/lock/shared-lease.js";
import { KERNEL_LOGGER, REDIS } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";

/**
 * Shared and exclusive sandbox leases (sub-agents spec §10.3; environments spec §4.2): the Redis
 * protocol that lets several holders (every conversation bound to the device, and their
 * sub-agents) use one device's running instance concurrently (shared leases: commands, file
 * reads and writes) while lifecycle changes (create, resume, rebuild, suspend, destroy, reset) stay
 * alone (exclusive leases). Every `device-provider@2` provider runs commands concurrently and kills by tag,
 * so there is no single-holder mode. Keys, env = the device id:
 *
 * - `capk:sandbox:<env>`: the lock key: an exclusive holder's token, or `shared` while shared
 *   leases exist.
 * - `capk:sandbox-users:<env>`: sorted set of shared lease tokens scored by their expiry (ms, Redis
 *   server clock).
 * - `capk:sandbox-intent:<env>`: an exclusive waiter's token (writer preference); while it exists
 *   no new shared lease is granted.
 * - `capk:sandbox-holders:<env>`: hash token → expiry of holders that may have commands running;
 *   a record without a live lease is a crashed holder whose commands (tagged with its token) are
 *   killed by the next acquirer.
 * - `capk:sandbox-path:<env>:<sha256hex(path)>`: a short per-path lease around the kernel's own
 *   read-modify-write of one file.
 * - `capk:sandbox-streams:<env>`: sorted set of stream hold tokens scored by their expiry (an open
 *   viewer, {@link SandboxLeases.streamHold}). A hold is not a lease: it takes no slot and never
 *   blocks a lease. Idle suspension skips a device with a live hold. Network delivery defers
 *   invalidation until the exclusive holder verifies a change. Other exclusive acquisitions
 *   delete the set, and their pending intents also prevent renewal.
 *   That DEL is best effort: when it fails (logged), the device's holds stay until their next
 *   renewal fails (a later exclusive acquisition deleting the set, or an intent pending at a
 *   renewal), so a viewer may outlive that one lifecycle change. A renewal refused this way is a
 *   routine yield, logged at debug (`quietYield`), not a lost lock.
 *
 * The first three keys are a {@link LockService} shared lease (`tryShared` / `tryExclusive`,
 * infra/lock/shared-lease.ts); the holder records and the path leases are this file's. Every key
 * carries a TTL. A holder renews every TTL / 3 (LockService's watchdog) and loses the lease at
 * the renewal deadline (send time of the last successful renewal + 2/3 TTL): its `signal` aborts
 * with {@link SandboxLockLostError}.
 */

/** Prefix of the lock key `capk:sandbox:<deviceId>`. */
export const SANDBOX_LOCK_PREFIX = "capk:sandbox:";
/** TTL of a lease (ms): renewed every TTL / 3 while held. */
export const SANDBOX_LOCK_TTL_MS = 60_000;
const USERS_PREFIX = "capk:sandbox-users:";
const INTENT_PREFIX = "capk:sandbox-intent:";
// Network probes queue like writers, but existing viewers can renew until a change is proven.
const NETWORK_PROBE = "network-probe-";
const HOLDERS_PREFIX = "capk:sandbox-holders:";
const PATH_PREFIX = "capk:sandbox-path:";
const STREAMS_PREFIX = "capk:sandbox-streams:";
/** TTL of a path lease (ms); renewed while held. */
const PATH_LEASE_TTL_MS = 30_000;
/** Shortest life of an exclusive waiter's intent (ms): outlasts event-loop lag between polls. */
const INTENT_TTL_FLOOR_MS = 2000;

/** The device's sandbox is busy: waited longer than `sandbox.lockWaitSeconds` (409). */
export const sandboxBusy = (): ApiError =>
  new ApiError(
    "sandbox.busy",
    "The sandbox of this device is busy with other commands; wait for them to finish and try again",
  );

/** A lease was lost while held, or the record changed under it (generation mismatch). */
export class SandboxLockLostError extends Error {
  /** `lock`: the lease was lost (renewal failed or none succeeded in time); `generation`: the record's fence changed. */
  readonly reason: "lock" | "generation";

  constructor(deviceId: string, reason: "lock" | "generation" = "lock") {
    super(
      reason === "lock"
        ? `sandbox lock lost for device ${deviceId}`
        : `sandbox state of device ${deviceId} changed concurrently (generation mismatch)`,
    );
    this.name = "SandboxLockLostError";
    this.reason = reason;
  }
}

/** Another holder kept writing the same file longer than the path lease wait (model-visible text). */
export class SandboxPathBusyError extends Error {
  constructor() {
    super("another sub-agent is writing this file; try again");
    this.name = "SandboxPathBusyError";
  }
}

export type LeaseKind = "shared" | "exclusive";

/** A lease this process holds. */
export interface SandboxLease {
  readonly kind: LeaseKind;
  readonly token: string;
  readonly deviceId: string;
  /** Aborts with {@link SandboxLockLostError} when the lease is lost. */
  readonly signal: AbortSignal;
  /** Renews once now; false when the lease is lost (the signal then aborts). */
  renew(): Promise<boolean>;
  /** Stops renewing and releases the lease (only this holder's). */
  release(): Promise<void>;
  /** exclusive → shared in one Lua step (same token, same signal); throws if not exclusive. */
  downgrade(): Promise<SandboxLease>;
}

/** KEYS holders; ARGV token, ttl. The hash is kept for at least `ttl`. */
const REGISTER = redisClockScript(`local ttl = tonumber(ARGV[2])
redis.call('HSET', KEYS[1], ARGV[1], now + ttl)
if redis.call('PTTL', KEYS[1]) < ttl then redis.call('PEXPIRE', KEYS[1], ttl) end
return 1`);

/**
 * KEYS lock, users, intent, streams; ARGV token, ttl. Adds a stream hold unless an exclusive lease
 * is held or an intent is pending (0). The set is kept for its longest member.
 */
const STREAM_HOLD = sharedLeaseReadScript(`if redis.call('EXISTS', KEYS[3]) == 1 then return 0 end
if cur and cur ~= 'shared' then return 0 end
redis.call('ZREMRANGEBYSCORE', KEYS[4], '-inf', now)
redis.call('ZADD', KEYS[4], now + tonumber(ARGV[2]), ARGV[1])
local last = redis.call('ZRANGE', KEYS[4], -1, -1, 'WITHSCORES')
redis.call('PEXPIREAT', KEYS[4], tonumber(last[2]))
return 1`);

/**
 * KEYS intent, streams; ARGV token, ttl. Renews a stream hold; 0 (lost) once an exclusive
 * acquisition deleted it, it expired, or a non-probe intent is pending.
 */
const STREAM_RENEW = redisClockScript(`local intent = redis.call('GET', KEYS[1])
if intent and string.sub(intent, 1, ${NETWORK_PROBE.length}) ~= '${NETWORK_PROBE}' then
  redis.call('ZREM', KEYS[2], ARGV[1])
  return 0
end
local score = redis.call('ZSCORE', KEYS[2], ARGV[1])
if not score or tonumber(score) <= now then return 0 end
redis.call('ZADD', KEYS[2], now + tonumber(ARGV[2]), ARGV[1])
local last = redis.call('ZRANGE', KEYS[2], -1, -1, 'WITHSCORES')
redis.call('PEXPIREAT', KEYS[2], tonumber(last[2]))
return 1`);

/** A delayed probe must never invalidate viewers admitted by a successor. */
const END_STREAMS = sharedLeaseReadScript(`if cur ~= ARGV[1] then return 0 end
redis.call('DEL', KEYS[3])
return 1`);

/** KEYS streams. The number of live stream holds. */
/** KEYS streams; ARGV token. 1 while the hold's score lies ahead of the clock. */
const STREAM_LIVE = redisClockScript(`local score = redis.call('ZSCORE', KEYS[1], ARGV[1])
if score and tonumber(score) > now then return 1 end
return 0`);

const STREAM_COUNT = redisClockScript(`return redis.call('ZCOUNT', KEYS[1], '(' .. now, '+inf')`);

/**
 * KEYS lock, users, holders. Returns the holder fields without a live lease, leaving them in place
 * (the caller forgets them only once their revocation is owed durably, {@link
 * SandboxLeases.forgetHolders}); expired fields are dropped without being returned (their
 * operations are past the deadline the device enforces). The caller's own token is live (a shared
 * lease, or the exclusive token in the lock key), so it is never returned.
 */
const DEAD = sharedLeaseReadScript(`local out = {}
local f = redis.call('HGETALL', KEYS[3])
for i = 1, #f, 2 do
  local tok = f[i]
  if tonumber(f[i + 1]) <= now then
    redis.call('HDEL', KEYS[3], tok)
  elseif tok ~= cur and not redis.call('ZSCORE', KEYS[2], tok) then
    table.insert(out, tok)
  end
end
return out`);

const HOLDER_LIVE =
  sharedLeaseReadScript(`if cur == ARGV[1] or redis.call('ZSCORE', KEYS[2], ARGV[1]) then return 1 end
return 0`);

/** The token holds the exclusive lease itself (a shared holder is only in the users set). */
const EXCLUSIVE_LIVE = sharedLeaseReadScript(`if cur == ARGV[1] then return 1 end
return 0`);

const abortReason = (signal: AbortSignal): unknown =>
  signal.reason ?? new DOMException("This operation was aborted", "AbortError");

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortReason(signal));
      return;
    }
    const onAbort = () => {
      clearTimeout(t);
      reject(abortReason(signal));
    };
    const t = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** A signal that aborts with {@link SandboxLockLostError} when `lost` aborts. */
function lostSignal(lost: AbortSignal, env: string): AbortSignal {
  const ctl = new AbortController();
  const abort = () => ctl.abort(new SandboxLockLostError(env));
  if (lost.aborted) abort();
  else lost.addEventListener("abort", abort, { once: true });
  return ctl.signal;
}

/** A path lease this process holds. */
export interface SandboxPathLease {
  /** Aborts with {@link SandboxLockLostError} when the lease is lost. */
  readonly signal: AbortSignal;
  release(): Promise<void>;
}

/** The timings of {@link SandboxLeases} (each defaults as documented). */
export interface SandboxLeaseTimings {
  /** Lease TTL (ms), default {@link SANDBOX_LOCK_TTL_MS}. */
  ttlMs: number;
  /** Poll interval while waiting (ms, jittered up to 2×), default 100. */
  pollMs: number;
  /** Path lease TTL (ms), default {@link PATH_LEASE_TTL_MS}. */
  pathTtlMs: number;
}

/** Optional provider: {@link SandboxLeaseTimings} that replace some defaults (tests make them shorter). */
export const SANDBOX_LEASE_TIMINGS = Symbol("SANDBOX_LEASE_TIMINGS");

/**
 * The lease protocol over {@link LockService}'s shared leases; no state in process beyond the
 * leases this process holds.
 */
@Injectable()
export class SandboxLeases {
  /** Lease TTL (ms). */
  readonly ttlMs: number;
  /** Poll interval while waiting (ms, jittered up to 2×). */
  readonly pollMs: number;
  /** Path lease TTL (ms). */
  readonly pathTtlMs: number;

  constructor(
    @Inject(LockService) private readonly locks: LockService,
    /** The holder records (scripts of this file). */
    @Inject(REDIS) private readonly redis: Pick<Redis, "eval" | "hdel">,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<KernelLogger, "warn">,
    @Optional() @Inject(SANDBOX_LEASE_TIMINGS) timings: Partial<SandboxLeaseTimings> = {},
  ) {
    this.ttlMs = timings.ttlMs ?? SANDBOX_LOCK_TTL_MS;
    this.pollMs = timings.pollMs ?? 100;
    this.pathTtlMs = timings.pathTtlMs ?? PATH_LEASE_TTL_MS;
  }

  /**
   * TTL of an intent (ms): 4 × the poll interval (a jittered wait is up to 2 × the interval plus
   * round trips), at least {@link INTENT_TTL_FLOOR_MS} so event-loop lag cannot let it lapse.
   */
  private get intentTtlMs(): number {
    return Math.max(this.pollMs * 4, INTENT_TTL_FLOOR_MS);
  }

  private keys(env: string): SharedLeaseKeys {
    return {
      lock: `${SANDBOX_LOCK_PREFIX}${env}`,
      users: `${USERS_PREFIX}${env}`,
      intent: `${INTENT_PREFIX}${env}`,
    };
  }

  private wait(signal: AbortSignal): Promise<void> {
    return sleep(this.pollMs + Math.floor(Math.random() * this.pollMs), signal);
  }

  /**
   * A shared lease (`cap` holders at most), polling until one is free; `sandbox.busy` after
   * `capMs`, the signal's reason when it aborts. Not granted while an exclusive lease, an older
   * replica's lock token or another caller's intent exists.
   */
  async acquireShared(
    env: string,
    cap: number,
    signal: AbortSignal,
    capMs: number,
  ): Promise<SandboxLease> {
    const token = randomUUID();
    const deadline = Date.now() + capMs;
    for (;;) {
      if (signal.aborted) throw abortReason(signal);
      const lease = await this.tryShared(env, cap, token);
      if (lease) return lease;
      if (Date.now() + this.pollMs > deadline) throw sandboxBusy();
      await this.wait(signal);
    }
  }

  /**
   * An exclusive lease, polling until no other lease exists; `sandbox.busy` after `capMs` (no cap
   * when omitted), the signal's reason when it aborts. With `intent` the waiter sets the intent
   * (refreshed while it waits) so new shared leases stop being granted; it is cleared on success
   * and when the wait ends otherwise. A network probe preserves existing viewers until
   * the caller invokes endNetworkStreams under the exclusive lease.
   */
  async acquireExclusive(
    env: string,
    signal: AbortSignal,
    capMs?: number,
    o: { intent?: boolean; networkProbe?: boolean } = {},
  ): Promise<SandboxLease> {
    const token = o.networkProbe ? `${NETWORK_PROBE}${randomUUID()}` : randomUUID();
    const deadline = capMs === undefined ? Number.POSITIVE_INFINITY : Date.now() + capMs;
    try {
      for (;;) {
        if (signal.aborted) throw abortReason(signal);
        const lease = await this.tryExclusive(env, { token, intent: o.intent === true });
        if (lease) return lease;
        if (Date.now() + this.pollMs > deadline) throw sandboxBusy();
        await this.wait(signal);
      }
    } catch (e) {
      if (o.intent) {
        await this.clearIntent(env, token).catch((err: unknown) =>
          this.log.warn("cannot clear sandbox intent", { deviceId: env, err }),
        );
      }
      throw e;
    }
  }

  /**
   * One try at an exclusive lease; null when any lease exists. Without `o` (sweeps) it sets no
   * intent. With `o.token` the lease (and, when `o.intent`, the intent set on failure) carries that
   * token, so one waiter can alternate between this and {@link tryShared} with the same token.
   */
  async tryExclusive(
    env: string,
    o: { token?: string; intent?: boolean; unlessStreams?: boolean } = {},
  ): Promise<SandboxLease | null> {
    const h = await this.locks.tryExclusive(
      this.keys(env),
      o.token ?? randomUUID(),
      this.ttlMs,
      o.intent ? this.intentTtlMs : undefined,
    );
    if (!h) return null;
    // The watchdog is already running. Release it on every exit before handoff.
    let handedOff = false;
    try {
      // Check under the lock so no new stream hold can race the idle sweep.
      if (o.unlessStreams && (await this.streamHolds(env)) > 0) return null;
      // A network probe decides under this same lease whether to end the streams.
      if (!h.token.startsWith(NETWORK_PROBE))
        await this.redis
          .eval("return redis.call('DEL', KEYS[1])", 1, `${STREAMS_PREFIX}${env}`)
          .catch((err: unknown) =>
            this.log.warn("cannot end the device's stream holds", { deviceId: env, err }),
          );
      const lease = this.held(env, h);
      handedOff = true;
      return lease;
    } finally {
      if (!handedOff) await h.release();
    }
  }

  /**
   * One try at a shared lease (`cap` holders at most); null when it is not granted. `token` is the
   * lease token; a waiter that set an intent with the same token is let through its own intent
   * (it should then {@link clearIntent}).
   */
  async tryShared(
    env: string,
    cap: number,
    token: string = randomUUID(),
  ): Promise<SandboxLease | null> {
    const h = await this.locks.tryShared(this.keys(env), token, cap, this.ttlMs);
    return h ? this.held(env, h) : null;
  }

  /** Deletes the device's intent when it is `token`'s. */
  async clearIntent(env: string, token: string): Promise<void> {
    await this.locks.releaseIf(this.keys(env).intent, token);
  }

  /** Live shared leases of the device. */
  sharedCount(env: string): Promise<number> {
    return this.locks.sharedCount(this.keys(env));
  }

  /**
   * Records (or refreshes) a holder that may run commands (before its provider calls); `ttlMs`
   * bounds the record.
   */
  async registerHolder(env: string, token: string, ttlMs: number): Promise<void> {
    await this.redis.eval(REGISTER, 1, `${HOLDERS_PREFIX}${env}`, token, ttlMs);
  }

  /**
   * A stream hold on the device (an open viewer): null while an exclusive lease is held or an
   * intent is pending. Renewed every TTL / 3 by LockService's watchdog; `lost` aborts once a
   * renewal fails because a lifecycle change ended the holds or a non-probe intent is pending.
   */
  async streamHold(env: string): Promise<(LeaseHandle & { readonly token: string }) | null> {
    const k = this.keys(env);
    const streams = `${STREAMS_PREFIX}${env}`;
    const token = randomUUID();
    const sentAt = Date.now();
    const ok = await this.redis.eval(
      STREAM_HOLD,
      4,
      k.lock,
      k.users,
      k.intent,
      streams,
      token,
      this.ttlMs,
    );
    if (ok !== 1) return null;
    const handle = await this.locks.keepAlive(
      streams,
      this.ttlMs,
      {
        renew: async () =>
          (await this.redis.eval(STREAM_RENEW, 2, k.intent, streams, token, this.ttlMs)) === 1,
        release: async () => {
          await this.redis.eval("return redis.call('ZREM', KEYS[1], ARGV[1])", 1, streams, token);
        },
        // a hold ending for a lifecycle change is routine, not a lost lock
        quietYield: true,
      },
      sentAt,
    );
    return Object.assign(handle, { token });
  }

  /**
   * Whether the stream hold `token` is still live on the device (its score lies ahead of Redis's
   * clock): a lifecycle change that ended the holds, or a renewal that failed, makes it false.
   */
  async streamHoldLive(env: string, token: string): Promise<boolean> {
    return (await this.redis.eval(STREAM_LIVE, 1, `${STREAMS_PREFIX}${env}`, token)) === 1;
  }

  /** End viewers only while the probe still owns the exclusive lease. */
  async endNetworkStreams(lease: SandboxLease): Promise<void> {
    const k = this.keys(lease.deviceId);
    if (
      lease.kind !== "exclusive" ||
      lease.signal.aborted ||
      (await this.redis.eval(
        END_STREAMS,
        3,
        k.lock,
        k.users,
        `${STREAMS_PREFIX}${lease.deviceId}`,
        lease.token,
      )) !== 1
    )
      throw new SandboxLockLostError(lease.deviceId);
  }

  /** Live stream holds of the device ({@link streamHold}). */
  async streamHolds(env: string): Promise<number> {
    return Number(await this.redis.eval(STREAM_COUNT, 1, `${STREAMS_PREFIX}${env}`));
  }

  /** Deletes a holder record (after its provider calls). */
  async unregisterHolder(env: string, token: string): Promise<void> {
    await this.redis.hdel(`${HOLDERS_PREFIX}${env}`, token);
  }

  /**
   * Tokens of holders without a live lease (crashed holders), read without removing them: a token
   * dies only once, so two readers may both see it and both owe its revocation under the same
   * deterministic job id; {@link forgetHolders} removes them once that is durable.
   */
  async deadHolders(env: string): Promise<string[]> {
    const { lock, users } = this.keys(env);
    return (await this.redis.eval(DEAD, 3, lock, users, `${HOLDERS_PREFIX}${env}`)) as string[];
  }

  /** Keep recovery from racing the dispatcher's own result while its lease is live. */
  async holderLive(env: string, token: string) {
    const { lock, users } = this.keys(env);
    return (await this.redis.eval(HOLDER_LIVE, 2, lock, users, token)) === 1;
  }

  /** Whether `token` still holds the device's exclusive lease (not downgraded, not lost). */
  async exclusiveLive(env: string, token: string) {
    const { lock, users } = this.keys(env);
    return (await this.redis.eval(EXCLUSIVE_LIVE, 2, lock, users, token)) === 1;
  }

  /** Removes crashed holders' records whose revocation is owed durably ({@link deadHolders}). */
  async forgetHolders(env: string, tokens: readonly string[]): Promise<void> {
    if (tokens.length > 0) await this.redis.hdel(`${HOLDERS_PREFIX}${env}`, ...tokens);
  }

  /**
   * A short lease on one path of the sandbox (the kernel's own read-modify-write of a file); waits
   * up to `capMs`, then throws {@link SandboxPathBusyError}. A {@link LockService.hold} lease
   * (renewed every TTL / 3): when it is lost its `signal` aborts.
   */
  async pathLease(
    env: string,
    path: string,
    signal: AbortSignal,
    capMs: number,
  ): Promise<SandboxPathLease> {
    const key = `${PATH_PREFIX}${env}:${createHash("sha256").update(path).digest("hex")}`;
    const token = randomUUID();
    const deadline = Date.now() + capMs;
    let h: LeaseHandle | undefined;
    for (;;) {
      if (signal.aborted) throw abortReason(signal);
      h = await this.locks.hold(key, token, this.pathTtlMs);
      if (h) break;
      if (Date.now() + this.pollMs > deadline) throw new SandboxPathBusyError();
      await this.wait(signal);
    }
    const held = h;
    return { signal: lostSignal(held.lost, env), release: () => held.release() };
  }

  /** A sandbox lease over a held {@link SharedLeaseHandle}, as its current kind. */
  private held(env: string, h: SharedLeaseHandle): SandboxLease {
    return this.view(env, h, lostSignal(h.lost, env), h.kind);
  }

  /** A lease view of `h` as `kind`; a view stops working once the lease changes kind. */
  private view(
    env: string,
    h: SharedLeaseHandle,
    signal: AbortSignal,
    kind: LeaseKind,
  ): SandboxLease {
    const current = () => h.kind === kind;
    return {
      kind,
      token: h.token,
      deviceId: env,
      signal,
      // a Redis error is warned, not thrown: the deadline decides whether the lease is lost
      renew: async () => {
        if (!current()) return false;
        try {
          return await h.renew();
        } catch (err) {
          this.log.warn("sandbox lease renew failed", { deviceId: env, err });
          return !signal.aborted;
        }
      },
      // Any view releases the lease in its current kind (a caller that kept only the exclusive
      // view after a downgrade must not leak the shared lease, which would renew forever)
      release: () => h.release(),
      downgrade: async () => {
        if (!current() || h.kind !== "exclusive") throw new Error("sandbox lease is not exclusive");
        if (signal.aborted) throw abortReason(signal);
        if (!(await h.downgrade())) throw new SandboxLockLostError(env);
        return this.view(env, h, signal, "shared");
      },
    };
  }
}
