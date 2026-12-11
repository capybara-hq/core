import { isIPv4, isIPv6 } from "node:net";
import type { HttpPermission, RouteCaller } from "@capybara-hq/plugin-sdk";
import type { ThrottlerStorage } from "@nestjs/throttler";
import { ApiError } from "../../errors.js";

/**
 * Rate limits, concurrency and stream lifetimes of declared extension routes (plan task 3.2b).
 *
 * - The rate identity comes only from the verified caller: its account, else the kernel's
 *   verified client IP (Fastify's `request.ip` under `http.trustProxy`; never a raw
 *   `X-Forwarded-For`).
 * - Requests are counted per `plugin, route (METHOD path), identity` in a one-minute window in
 *   the shared throttler storage, every method included; an upgrade counts once.
 * - Open streams and sockets are counted per replica (the effective cap across replicas is
 *   `replicas × concurrent`); lowering a limit leaves open connections alone.
 * - Each limit is the route's declared `limits` value, never above the configured ceiling.
 */

/** `extensionHost.routes`: the ceilings and defaults. */
export interface RouteLimitsConfig {
  publicPerMinute: number;
  accountPerMinute: number;
  publicConcurrent: number;
  accountConcurrent: number;
  publicStreamSeconds: number;
  accountStreamSeconds: number;
  messageBytes: number;
  messagesPerSecond: number;
}

/** Who a request is counted against. */
export type RateIdentity = { kind: "account"; id: string } | { kind: "ip"; ip: string };

/**
 * The rate identity of a verified caller: its account, else the verified client `ip`, an IPv6
 * address counted by its /64 (one client holds a whole /64 and could rotate addresses within
 * it); IPv4 and IPv4-mapped IPv6 addresses count as themselves.
 */
export function rateIdentity(caller: RouteCaller, ip: string): RateIdentity {
  if ("accountId" in caller && typeof caller.accountId === "string" && caller.accountId !== "") {
    return { kind: "account", id: caller.accountId };
  }
  return { kind: "ip", ip: rateAddress(ip) };
}

/** `ip` as the rate limits count it: an IPv6 address as its /64 (`2001:db8:0:1::/64`). */
export function rateAddress(ip: string): string {
  const bare = ip.split("%")[0] ?? ip;
  if (isIPv4(bare)) return bare;
  if (!isIPv6(bare)) return ip;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(bare);
  if (mapped?.[1] && isIPv4(mapped[1])) return mapped[1];
  const groups = expandIPv6(bare);
  if (groups === undefined) return ip;
  return `${groups.slice(0, 4).join(":")}::/64`;
}

/** The eight groups of an IPv6 address, lower case without leading zeros; undefined if malformed. */
function expandIPv6(address: string): string[] | undefined {
  let text = address.toLowerCase();
  // an embedded IPv4 tail (`::ffff:1.2.3.4`, `64:ff9b::1.2.3.4`) becomes two groups
  const tail = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (tail?.[1]) {
    const [a, b, c, d] = tail[1].split(".").map(Number) as [number, number, number, number];
    text = `${text.slice(0, -tail[1].length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return undefined;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...rest];
  if (groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return undefined;
  return groups.map((g) => Number.parseInt(g, 16).toString(16));
}

/** The limits that apply to one request: the declared ones, capped by the configured ceilings. */
export interface EffectiveRouteLimits {
  perMinute: number;
  concurrent: number;
  streamSeconds: number;
  messageBytes: number;
  messagesPerSecond: number;
}

export function effectiveRouteLimits(
  declaration: Pick<HttpPermission, "limits">,
  config: RouteLimitsConfig,
  identity: RateIdentity,
): EffectiveRouteLimits {
  const account = identity.kind === "account";
  const declared = (declaration.limits ?? {}) as Partial<EffectiveRouteLimits>;
  const cap = (value: number | undefined, ceiling: number) =>
    value === undefined ? ceiling : Math.min(value, ceiling);
  return {
    perMinute: cap(declared.perMinute, account ? config.accountPerMinute : config.publicPerMinute),
    concurrent: cap(
      declared.concurrent,
      account ? config.accountConcurrent : config.publicConcurrent,
    ),
    streamSeconds: cap(
      declared.streamSeconds,
      account ? config.accountStreamSeconds : config.publicStreamSeconds,
    ),
    messageBytes: cap(declared.messageBytes, config.messageBytes),
    messagesPerSecond: cap(declared.messagesPerSecond, config.messagesPerSecond),
  };
}

/** The window and throttler name the route limits count under. */
const WINDOW_MS = 60_000;
const THROTTLER = "plugin-route";

/** The throttler storage's all-or-nothing reservation (the Redis storage), which never fails open. */
interface ReservingStorage {
  reserve(
    keys: string[],
    limits: number[],
    ttlMs: number,
  ): Promise<{ allowed: true } | { allowed: false; retryAfterSeconds: number }>;
}

const reserving = (storage: ThrottlerStorage): storage is ThrottlerStorage & ReservingStorage =>
  typeof (storage as Partial<ReservingStorage>).reserve === "function";

/** The storage key of a route and identity (one hash tag: the whole key). */
export function routeRateKey(plugin: string, routeKey: string, identity: RateIdentity): string {
  const who = identity.kind === "account" ? `a:${identity.id}` : `ip:${identity.ip}`;
  return `throttler:{${THROTTLER}:${plugin}:${routeKey}:${who}}`;
}

/**
 * How long a route's rate check may wait for the throttler storage: a slow or disconnected Redis
 * (ioredis queues commands while it reconnects) counts as a storage failure after this, so a
 * Redis stall never becomes every extension route's latency.
 */
export const ROUTE_RATE_TIMEOUT_MS = 300;

/**
 * Counts one request against its route limit: resolves undefined when allowed, or the seconds to
 * wait over it (the caller answers 429 `rate_limited` with `retry-after`). When the storage
 * fails or does not answer within `timeoutMs`, `failClosed` (an isolated route a caller without
 * an account reaches) throws 503 `extension.unavailable`; otherwise the request is let through,
 * like every other kernel rate limit.
 */
export async function takeRouteRate(
  storage: ThrottlerStorage,
  key: string,
  perMinute: number,
  failClosed: boolean,
  timeoutMs = ROUTE_RATE_TIMEOUT_MS,
): Promise<number | undefined> {
  let verdict: { allowed: true } | { allowed: false; retryAfterSeconds: number };
  let timer: NodeJS.Timeout | undefined;
  try {
    const counted = reserving(storage)
      ? storage.reserve([key], [perMinute], WINDOW_MS)
      : storage
          .increment(key, WINDOW_MS, perMinute, 0, THROTTLER)
          .then((r) =>
            r.isBlocked
              ? { allowed: false as const, retryAfterSeconds: Math.max(1, r.timeToBlockExpire) }
              : { allowed: true as const },
          );
    // a late answer after the timeout is dropped (its rejection too)
    counted.catch(() => {});
    verdict = await Promise.race([
      counted,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("rate limit storage timed out")), timeoutMs);
      }),
    ]);
  } catch {
    if (failClosed) {
      throw new ApiError("extension.unavailable", "The route cannot be rate limited right now");
    }
    return undefined;
  } finally {
    clearTimeout(timer);
  }
  return verdict.allowed ? undefined : verdict.retryAfterSeconds;
}

/**
 * Open streams and sockets per route and identity on this replica. `acquire` answers a release
 * (idempotent) or undefined over the limit; the limit is read at each acquire, so lowering it
 * leaves open connections and counts only new ones.
 */
export class RouteSlots {
  private readonly open = new Map<string, number>();

  acquire(key: string, limit: number): (() => void) | undefined {
    const used = this.open.get(key) ?? 0;
    if (used >= limit) return undefined;
    this.open.set(key, used + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.open.get(key) ?? 1) - 1;
      if (left <= 0) this.open.delete(key);
      else this.open.set(key, left);
    };
  }

  /** Open connections on `key` (tests, metrics). */
  count(key: string): number {
    return this.open.get(key) ?? 0;
  }
}
