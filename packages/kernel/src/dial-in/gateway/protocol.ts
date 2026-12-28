import { createHash } from "node:crypto";
import { hostname } from "node:os";
import {
  DEVICE_CLOSE_PROVIDER_OFF,
  type MachineConsent,
  parseMachineConsent,
} from "@capybara-hq/plugin-sdk";
import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";
import type { Redis } from "ioredis";
import { HELLO_TIMEOUT_MS, MAX_EVENTS_IN_FLIGHT } from "../callback-limits.js";

export { HELLO_TIMEOUT_MS, MAX_EVENTS_IN_FLIGHT };

/** WebSocket close codes the gateway uses (the program reads 4002, 4003 and 4004). */
export const DEVICE_CLOSE = {
  /** The kernel is shutting down: reconnect (another gateway replica takes over). */
  shutdown: 1001,
  /** A frame larger than `devices.dialIn.maxFrameBytes` (sent by the route, `dial-in/routes.ts`). */
  tooBig: 1009,
  /** The kernel failed (e.g. the database): reconnect. */
  internal: 1011,
  /** The lease was lost (renewal kept failing or the key was taken): reconnect. */
  leaseLost: 4001,
  /** A newer connection of the device took over: the program exits. */
  replaced: 4002,
  /** The machine's credential was revoked: the program exits. */
  revoked: 4003,
  /**
   * The device's provider is switched off for its org or the deployment
   * (`DEVICE_CLOSE_PROVIDER_OFF`): the program must stop every host service (their stops are
   * owed) and keep reconnecting with backoff, without exiting, to confirm the owed stops later.
   */
  providerOff: DEVICE_CLOSE_PROVIDER_OFF,
  /**
   * No valid `hello` first, a frame that is no valid envelope or does not fit the negotiated
   * capacity, or the provider refused the hello (the reason carries its code).
   */
  protocol: 4400,
  /** The lease could not be claimed in time: reconnect. */
  claimTimeout: 4409,
} as const;

/** How often a connection is pinged; two pings without a pong close it. */
export const PING_INTERVAL_MS = 20_000;
/** How long a new connection retries the lease after asking the holder to let go. */
export const CLAIM_TIMEOUT_MS = 5_000;
/** The pause between two tries at the lease while claiming. */
export const CLAIM_RETRY_MS = 250;
/** Traffic marks the machine seen at most this often per connection (the row has its own gate). */
export const TOUCH_EVERY_MS = 30_000;
/**
 * Consecutive failed capacity publications on ping after which a connection closes (its
 * transport key lives three pings, so two misses still leave it readable).
 */
export const MAX_PUBLISH_FAILURES = 3;
/** One replay batch including the active transaction. The device retains unacknowledged reports. */
export const MAX_ACCESS_IN_FLIGHT = 32;
/** How often a held connection re-checks its credential (membership, org, device). */
export const REAUTH_EVERY_MS = 60_000;

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const isUuidV4 = (value: string): boolean => UUID_V4_RE.test(value);

export const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** A WebSocket close reason is at most 123 UTF-8 bytes. */
export const closeReason = (text: string): string => {
  let out = text;
  while (Buffer.byteLength(out) > 123) out = out.slice(0, -1);
  return out;
};

export function rawDataToBuffer(data: Buffer | ArrayBuffer | Buffer[]): Buffer {
  if (Array.isArray(data)) return Buffer.concat(data);
  if (Buffer.isBuffer(data)) return data;
  return Buffer.from(data);
}

export function formatInternalHost(rawHost: string): string {
  if (rawHost === "0.0.0.0" || rawHost === "::") return hostname();
  if (rawHost.includes(":")) return `[${rawHost}]`;
  return rawHost;
}

export function probeKey(id: string): Buffer {
  return Buffer.from(`cp10:${createHash("sha256").update(id, "utf8").digest("hex")}`, "ascii");
}

export async function withinDeviceLimit(
  redis: Redis,
  bucket: string,
  deviceId: string,
  limit: number,
): Promise<boolean> {
  const count = await redis.eval(
    `local n = redis.call("INCR", KEYS[1])
     if n == 1 then redis.call("PEXPIRE", KEYS[1], 60000) end
     return n`,
    1,
    `capk:device-rate:${bucket}:${deviceId}`,
  );
  return Number(count) <= limit;
}

/** A host service event body (`{ op: "service.event", … }`), which the device sends again. */
export const isServiceEvent = (body: unknown): boolean =>
  typeof body === "object" && body !== null && (body as { op?: unknown }).op === "service.event";

/** Reports the kernel mirrors or audits before forwarding the device event. */
export const isMachineSecurityEvent = (body: unknown): boolean =>
  typeof body === "object" &&
  body !== null &&
  [
    "consent",
    "containment",
    "keys",
    "signature.refused",
    "service.network.access",
    "service.network.access.ack",
  ].includes(String((body as { type?: unknown }).type));

/**
 * The machine's consent in a hello body: required by the device protocol
 * (`DEVICE_DIAL_IN_PROTOCOL`), read when present for another dial-in protocol (every dial-in device
 * has an owner); parsed strictly, a `TypeError` naming the field otherwise.
 */
export function helloConsent(protocol: string, body: unknown): MachineConsent | undefined {
  const value =
    typeof body === "object" && body !== null ? (body as { consent?: unknown }).consent : undefined;
  if (value === undefined) {
    if (protocol === DEVICE_DIAL_IN_PROTOCOL) throw new TypeError("consent is required");
    return undefined;
  }
  return parseMachineConsent(value);
}
