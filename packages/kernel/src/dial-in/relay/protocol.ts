import type { ExtensionContext } from "@capybara-hq/plugin-sdk";
import type { Redis } from "ioredis";
import { deviceNotFound, machineRevoked } from "../../devices/errors.js";
import { ApiError } from "../../errors.js";
import type { KernelLogger } from "../../log.js";
import {
  DeviceRequestNotSentError,
  isDeviceRequestNotSent,
} from "../../sandbox/request-not-sent.js";
import { type DialInConnectionFence, type ReadResult, readStoredResult } from "../envelope.js";
import type { DeviceConnectionInfo, DeviceTargetState, DeviceTargets } from "../targets.js";

/** The device's machine is not connected (no replica holds its lease): the kernel's own error. */
export const deviceOffline = (): ApiError =>
  new ApiError(
    "device.offline",
    "The machine of this device is offline. Start its program on that machine, or pick another device.",
  );

export { DeviceRequestNotSentError, isDeviceRequestNotSent, machineRevoked };

/**
 * A fenced request's result arrived on another connection than the request went out on, or the
 * machine reconnected while a fenced request waited: its answer was sized for the old connection.
 */
export class DialInConnectionChangedError extends Error {
  readonly connectionChanged = true as const;
  constructor() {
    super("The machine's connection changed while the request waited; retry it");
    this.name = "DialInConnectionChangedError";
  }
}

/** A request whose frame does not fit the machine connection's negotiated frame capacity. */
export class DialInFrameTooLargeError extends Error {
  constructor(maxFrameBytes: number) {
    super(
      `The request does not fit the machine connection's frame limit of ${maxFrameBytes} bytes; check the device and deployment frame limits`,
    );
    this.name = "DialInFrameTooLargeError";
  }
}

/**
 * The least a caller waits past the request's deadline while the machine stays connected (the
 * machine answers an elapsed deadline itself; this covers the trip back). Never less than the
 * device lease TTL, so a dead holder's lease cannot end the wait before another replica could
 * take the machine over, and never more than the reconnect grace ({@link answerMarginMs}).
 */
export const RELAY_ANSWER_MARGIN_MS = 10_000;

/**
 * The answer margin for a reconnect grace of `graceMs` and a device lease TTL of `leaseTtlMs`:
 * the larger of {@link RELAY_ANSWER_MARGIN_MS} and the lease TTL, capped at the grace.
 */
export const answerMarginMs = (graceMs: number, leaseTtlMs = 0): number =>
  Math.min(graceMs, Math.max(RELAY_ANSWER_MARGIN_MS, leaseTtlMs));

/** The longest one lease check of a waiting caller may take before it counts as "unknown". */
export const LEASE_CHECK_TIMEOUT_MS = 2000;

/** How often a waiting caller checks that a replica still holds the machine's connection. */
export const HOLDER_POLL_MS = 5000;

/**
 * How much longer than the caller's wait a queued request lives: giving up must still find an
 * untaken request on the list (an expired one would look taken and get a needless cancel).
 */
export const LIST_TTL_MARGIN_MS = 30_000;

/**
 * Appends one frame to the request list and makes sure the list lives at least `ARGV[2]` ms
 * (never shortens the TTL a request with a longer deadline set). Atomic, so the list never exists
 * without a TTL.
 */
export const PUSH_WITH_TTL = `
redis.call('RPUSH', KEYS[1], ARGV[1])
if redis.call('PTTL', KEYS[1]) < tonumber(ARGV[2]) then
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
end
return 1
`;

/**
 * Gives up on a request (ruling R15): removes the exact request frame `ARGV[1]` from the list; only
 * when it is no longer queued (the machine already took it) appends the cancel `ARGV[2]`, with the
 * TTL rule of {@link PUSH_WITH_TTL}. Returns 1 when a cancel was queued.
 */
export const GIVE_UP = `
if redis.call('LREM', KEYS[1], 1, ARGV[1]) > 0 then
  return 0
end
redis.call('RPUSH', KEYS[1], ARGV[2])
if redis.call('PTTL', KEYS[1]) < tonumber(ARGV[3]) then
  redis.call('PEXPIRE', KEYS[1], ARGV[3])
end
return 1
`;

/** Why a call stopped waiting without a result. */
export const ABORTED = Symbol("aborted");
export const GRACE_EXPIRED = Symbol("grace expired");
export const ANSWER_OVERDUE = Symbol("answer overdue");

export type Outcome =
  | { res: ReadResult }
  | { error: typeof ABORTED | typeof GRACE_EXPIRED | typeof ANSWER_OVERDUE | Error };

/** The options of `DialInRelay.request`. */
export interface DialInRequestOptions {
  expectedConnectionId?: string;
  /** How long the machine may take (sent to it as `deadlineMs`). */
  timeoutMs: number;
  /** The caller's signal: aborting gives the request up and rejects with its reason. */
  signal?: AbortSignal;
  /**
   * Kernel-internal: the connection the caller sized its request for. Another current connection
   * refuses the request as not sent before anything is queued. Never from an extension.
   */
  connection?: DialInConnectionFence;
  /**
   * Kernel-internal: the result was sized for the request's connection, so it is accepted only from
   * that connection and the wait ends as soon as the machine reconnects
   * ({@link DialInConnectionChangedError}). Never from an extension.
   */
  fenced?: boolean;
}

/** Narrow live host surface that ordinary request execution reads from `DialInRelay`. */
export interface RelayHost {
  readonly redis: Redis;
  readonly bus: ExtensionContext["bus"];
  readonly log: Pick<KernelLogger, "warn" | "info">;
  readonly targets: Pick<DeviceTargets, "state" | "current">;
  connection(deviceId: string): Promise<DeviceConnectionInfo>;
  transitStart(body: unknown): Promise<number>;
  graceMs(): number;
  marginMs(): number;
  push(deviceId: string, frame: string, ttlMs: number): Promise<void>;
  nudge(deviceId: string, id: string): void;
  leaseCheck(deviceId: string): Promise<boolean | undefined>;
  targetState(deviceId: string): Promise<DeviceTargetState | undefined>;
  giveUp(
    deviceId: string,
    id: string,
    reqJson: string,
    ttlMs: number,
  ): Promise<"removed" | "cancelled" | "unknown">;
  quietly(what: string, deviceId: string, fn: () => Promise<unknown>): Promise<void>;
}

export const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The error of a state that never comes back; undefined for `active` or unknown. */
export function goneError(state: DeviceTargetState | undefined): ApiError | undefined {
  if (state === "deleted") return deviceNotFound();
  if (state === "revoked") return machineRevoked();
  return undefined;
}

/**
 * A stored / published result for request `id` with the kernel's tags stripped
 * ({@link readStoredResult}), or the error it carries. A fenced request accepts only its own
 * connection's result.
 */
export function parseRes(
  raw: unknown,
  id: string,
  connection: DialInConnectionFence,
  fenced: boolean,
): Outcome {
  try {
    const r = readStoredResult(raw);
    if (r.id !== id) throw new Error("the gateway stored a result for another request");
    if (
      fenced &&
      (r.connection.connectionId !== connection.connectionId ||
        r.connection.maxFrameBytes !== connection.maxFrameBytes)
    )
      return { error: new DialInConnectionChangedError() };
    return { res: r };
  } catch (e) {
    return { error: new Error(`the device relay read an invalid result: ${errMsg(e)}`) };
  }
}
