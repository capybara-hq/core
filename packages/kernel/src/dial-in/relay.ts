import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  DeviceOfflineError,
  DialInAnswerTimeoutError,
  type ExtensionContext,
  parseDialInMachineFrame,
  parseHostServiceStop,
  parseLowerCeiling,
  parseMachineConsent,
  parseServiceAdmission,
  parseServiceNetworkSnapshot,
  SandboxOperationOutcomeUnknownError,
} from "@capybara-hq/plugin-sdk";
import { parseDeviceFrame } from "@capybara-hq/plugin-sdk/device-protocol";
import { Inject, Injectable } from "@nestjs/common";
import type { Redis } from "ioredis";
import { sql } from "kysely";
import { z } from "zod";
import type { Keyring } from "../ctx/secrets.js";
import { deviceNotFound, machineRevoked } from "../devices/errors.js";
import { ApiError } from "../errors.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { currentScope } from "../infra/database/org-scope.js";
import { currentStore } from "../infra/database/transaction-host.js";
import { LockService } from "../infra/lock/lock.service.js";
import { KERNEL_BUS, KERNEL_LOGGER, KEYRING, REDIS } from "../infra/tokens.js";
import { KERNEL_ISOLATION_TEST_SEAMS, type KernelIsolationTestSeams } from "../lifecycle/tokens.js";
import { linkSignals } from "../linked-signal.js";
import type { KernelLogger } from "../log.js";
import type { LocalGateway } from "../sandbox/provider-transports/local.js";
import {
  DeviceProgramRestartedError,
  DeviceRequestNotSentError,
  isDeviceRequestNotSent,
} from "../sandbox/request-not-sent.js";
import { wireScope } from "../sandbox/service-network-snapshot.js";
import {
  SERVICE_REQUEST_MAX_MS,
  SERVICE_REQUEST_OVERHEAD_MS,
} from "../sandbox/service-request-budget.js";
import {
  BOUND_STREAM_MARKER_MARGIN_MS,
  DEVICE_STREAM_BOUND_MAX_LIFETIME_MS,
  isStreamBinding,
  type StreamBinding,
} from "../sandbox/stream-binding.js";
import { type AdmissionContext, signAdmission } from "./admission-mac.js";
import {
  type DialInConnectionFence,
  dispatchPair,
  encodeIsolated,
  HOST_LAUNCH_DEADLINE_MS,
  hostStopOf,
  ISOLATED_EXEC_DEADLINE_MS,
  ISOLATED_UNARY_DEADLINE_MS,
  type IsolatedItem,
  type IsolatedPin,
  isolatedFrame,
  isolatedKeys,
  isolatedWorkBody,
  type QueuedCancel,
  type QueuedRequest,
  type QueuedStop,
  type ReadResult,
  readStoredResult,
  TRANSPORT_BOUND_MS,
  timedBody,
  transitClock,
} from "./envelope.js";
import {
  deviceLeaseKey,
  deviceReqKey,
  deviceReqTopic,
  deviceResKey,
  deviceResTopic,
  deviceTakenKey,
  deviceTransportKey,
} from "./keys.js";
import {
  consumeOnceApproval,
  type ExpectedWork,
  onceApprovalOf,
  onceContext,
  workMatches,
} from "./once-approval.js";
import { type DeviceConnectionInfo, type DeviceTargetState, DeviceTargets } from "./targets.js";

/** The device's machine is not connected (no replica holds its lease): the kernel's own error. */
export const deviceOffline = (): ApiError =>
  new ApiError(
    "device.offline",
    "The machine of this device is offline. Start its program on that machine, or pick another device.",
  );

export { machineRevoked } from "../devices/errors.js";

export { DeviceRequestNotSentError, isDeviceRequestNotSent };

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
const PUSH_WITH_TTL = `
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
const GIVE_UP = `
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
const ABORTED = Symbol("aborted");
const GRACE_EXPIRED = Symbol("grace expired");
const ANSWER_OVERDUE = Symbol("answer overdue");

type Outcome =
  | { res: ReadResult }
  | { error: typeof ABORTED | typeof GRACE_EXPIRED | typeof ANSWER_OVERDUE | Error };

/** The options of {@link DialInRelay.request}. */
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

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * The caller side of the dial-in relay (environments spec §13.4), for every provider serving its
 * devices over the dial-in channel. A request goes onto the device's Redis list
 * (`capk:device-req:<deviceId>`) as a {@link QueuedRequest} fenced to the machine's current
 * connection, and is announced on `device.req.<deviceId>`; whichever gateway replica holds the
 * machine's lease drains the list and sends the envelope `req` to the machine (gateway.ts). The
 * holder stores the machine's `res` under `capk:device-res:<requestId>` and publishes it on
 * `device.res.<requestId>`, tagged with the connection it arrived on (envelope.ts); the relay hands
 * back only the body, never reading it.
 *
 * The caller subscribes to its result topic before pushing and reads the result key once after,
 * and once more before giving up (the run-abort pattern; a publish lost while the subscriber
 * reconnects is still found). While the machine stays connected it waits within its own call for
 * `timeoutMs` plus a short answer margin ({@link answerMarginMs}; then
 * {@link DialInAnswerTimeoutError}); `devices.dialIn.reconnectGraceSeconds` applies only once the
 * lease disappears (checked every {@link HOLDER_POLL_MS}): the wait then ends at most one grace
 * later ({@link DeviceOfflineError}), never later than `timeoutMs` plus the grace, and
 * when the machine is connected again as another run of its program (`programRunId`) it ends at
 * that poll with {@link DeviceProgramRestartedError}: the old run's kept results died with it. A
 * result produced while the machine was disconnected arrives after it reconnects. Giving up (grace,
 * abort, a bad result) removes the request from the list, or queues a `cancel` when the machine
 * already took it (ruling R15). Nothing is kept in process memory beyond the call.
 */
@Injectable()
export class DialInRelay {
  private installation: { controller: AbortController; boot: boolean } | undefined;

  /**
   * The isolated capture as every replica installs it at boot (`IsolatedDeviceWiring`). It is
   * reached only through the isolated device-local point, which only a revision its execution
   * decision placed isolated has: before the 5.3a marking none is, because the provider's forcing
   * key holds every released revision in process.
   */
  installIsolated(db: KernelDb) {
    if (!(db instanceof KernelDb) || this.installation) refused();
    return this.install(db, true);
  }

  /**
   * Test seam: the same capture under the named test admission. It supersedes the boot
   * installation (whose captures then refuse); a second test installation is refused.
   */
  installIsolatedForTest(db: KernelDb, options: KernelIsolationTestSeams) {
    requireDeviceFixture(db, options);
    if (this.installation && !this.installation.boot) refused();
    this.installation?.controller.abort();
    this.installation = undefined;
    return this.install(db, false);
  }

  private install(db: KernelDb, boot: boolean) {
    const controller = new AbortController();
    const installation = { controller, boot };
    this.installation = installation;
    const host = {
      db,
      redis: this.redis,
      keyring: this.keyring,
      bus: this.bus,
      cap: () => this.config.get().devices.dialIn.maxFrameBytes,
      margin: () => this.marginMs(),
      signal: controller.signal,
    };
    return {
      capture: (
        deviceId: string,
        method: Exclude<Operation, { work: unknown }> | "work",
        timeoutMs: number,
        binding?: StreamBinding,
        /** Host-declared work for this capture. */
        work?: CaptureWork,
      ) => captureIsolated(host, deviceId, method, timeoutMs, binding, work),
      /** The answer margin a capture's machine work must leave (`requireBudget`). */
      answerMarginMs: () => host.margin(),
      dispose: () => {
        controller.abort();
        if (this.installation === installation) this.installation = undefined;
      },
    };
  }

  constructor(
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(KERNEL_BUS) private readonly bus: ExtensionContext["bus"],
    @Inject(LockService) private readonly locks: Pick<LockService, "holderOf">,
    @Inject(KernelConfigService) private readonly config: Pick<KernelConfigService, "get">,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<KernelLogger, "warn" | "info">,
    @Inject(DeviceTargets)
    private readonly targets: Pick<DeviceTargets, "state" | "current">,
    @Inject(KEYRING) private readonly keyring: Keyring,
  ) {}

  /** Test seam: the answer margin in ms instead of {@link answerMarginMs} (null: computed). */
  answerMarginOverrideMs: number | null = null;

  /** Whether a gateway replica holds the machine's connection now. */
  async online(deviceId: string): Promise<boolean> {
    const lease = await this.locks.holderOf(deviceLeaseKey(deviceId));
    return (
      lease !== null &&
      !!(await this.redis.exists(deviceTransportKey(deviceId, lease))) &&
      (await this.locks.holderOf(deviceLeaseKey(deviceId))) === lease
    );
  }

  /**
   * The negotiated frame capacity of the machine's current connection (`ctx.dialIn.capacity`):
   * the `maxFrameBytes` the holder published with its lease and sent in `ready`, read from Redis
   * under the exact lease (never current config, never process memory), so any replica answers.
   * Null when no replica holds the machine's connection; throws while the holder has not
   * published its capacity yet ({@link DeviceTargets.current}).
   */
  async capacity(deviceId: string): Promise<{ maxFrameBytes: number } | null> {
    const current = await this.targets.current(deviceId);
    return current ? { maxFrameBytes: current.maxFrameBytes } : null;
  }

  /**
   * The negotiated transport of the machine's current connection. Liveness is checked first
   * (ruling R27): no holder throws `device.not_found` for a deleted device, `device.forbidden` for
   * a revoked machine and `device.offline` ({@link deviceOffline}) otherwise. It carries the
   * program run the connection's hello named (`programRunId`): kernel-internal evidence a request
   * keeps, never put into a frame.
   */
  async connection(deviceId: string): Promise<DeviceConnectionInfo> {
    const current = await this.targets.current(deviceId);
    if (current) return current;
    throw this.goneError(await this.targetState(deviceId)) ?? deviceOffline();
  }

  /**
   * Queues a `stop` for the machine without waiting for an answer (ruling R14), only while a
   * replica holds its connection (an offline machine must not find it on the list later). With
   * `machineId`, the holder hands it only to that machine's connection (across a socket blip too),
   * never to a newer machine of the device.
   */
  async stop(
    deviceId: string,
    reason: "drain" | "stop",
    opts: { machineId?: string } = {},
  ): Promise<void> {
    if (!(await this.online(deviceId))) return;
    const frame: QueuedStop = {
      type: "stop",
      reason,
      ...(opts.machineId !== undefined && { machineId: opts.machineId }),
    };
    await this.push(deviceId, JSON.stringify(frame), this.graceMs() + LIST_TTL_MARGIN_MS);
    await this.bus.publish(deviceReqTopic(deviceId), { id: randomUUID() });
  }

  /**
   * Queues `body` for the machine's current connection as the body of a `req`, without waiting for
   * its answer (best effort: for messages without security meaning, such as the device's settings).
   * Nothing is queued while no replica holds the machine's connection; the frame is fenced to the
   * current connection, so a newer one does not get it (its hello brings what it needs). Returns
   * whether it was queued; never throws.
   */
  async notify(deviceId: string, body: unknown, deadlineMs = 30_000): Promise<boolean> {
    try {
      if (hostStopOf(body)) return false;
      const queuedAt = await this.transitStart(body);
      if (!(await this.online(deviceId))) return false;
      const current = await this.targets.current(deviceId);
      if (!current) return false;
      const id = randomUUID();
      const wire = JSON.stringify({ type: "req", id, deadlineMs, body });
      if (Buffer.byteLength(wire) > current.maxFrameBytes) return false;
      const queued: QueuedRequest = {
        type: "req",
        id,
        deadlineMs,
        body,
        queuedAt,
        connectionId: current.connectionId,
        maxFrameBytes: current.maxFrameBytes,
      };
      await this.push(
        deviceId,
        JSON.stringify(queued),
        this.graceMs() + deadlineMs + LIST_TTL_MARGIN_MS,
      );
      this.nudge(deviceId, id);
      return true;
    } catch (e) {
      this.log.warn("device notification not queued", { deviceId, error: errMsg(e) });
      return false;
    }
  }

  private async transitStart(body: unknown): Promise<number> {
    if (!timedBody(body)) return 0;
    try {
      return (await transitClock(() => this.redis.time()))("start");
    } catch {
      throw new DeviceRequestNotSentError("Unable to establish a reliable relay clock");
    }
  }

  /**
   * Sends `body` to the device's machine as the body of a `req` and resolves the body of its `res`
   * (never read here). Throws {@link DeviceOfflineError} when no replica holds the machine at send
   * time or when it stayed disconnected past the grace, {@link DialInAnswerTimeoutError} when the
   * connected machine did not answer in time, but `device.forbidden` ({@link machineRevoked}) when the machine
   * was revoked and `device.not_found` when the device was deleted (checked whenever the
   * connection is missing, ruling R27); {@link DeviceRequestNotSentError} when the request never
   * reached the machine (its connection changed first), {@link DialInFrameTooLargeError} when it
   * cannot fit, {@link DeviceProgramRestartedError} when the machine's program restarted before
   * answering. On abort the abort reason is thrown.
   */
  async request(deviceId: string, body: unknown, opts: DialInRequestOptions): Promise<unknown> {
    const signal = opts.signal ?? new AbortController().signal;
    signal.throwIfAborted();
    const stop = hostStopOf(body);
    if (stop) {
      if (!opts.expectedConnectionId)
        throw new DeviceRequestNotSentError("Host stop requires a pinned connection");
      body = { op: "service.stopHost", ...stop };
    }
    const queuedAt = await this.transitStart(body);
    let current: DeviceConnectionInfo;
    try {
      // liveness first: a deleted device or a revoked machine keeps its typed error (R27)
      current = await this.connection(deviceId);
    } catch (e) {
      if (e instanceof ApiError && e.code === "device.offline")
        throw new DeviceOfflineError(deviceId, { cause: e });
      throw e;
    }
    const connection: DialInConnectionFence = {
      connectionId: current.connectionId,
      maxFrameBytes: current.maxFrameBytes,
    };
    if (
      (opts.expectedConnectionId !== undefined &&
        opts.expectedConnectionId !== connection.connectionId) ||
      (opts.connection &&
        (connection.connectionId !== opts.connection.connectionId ||
          connection.maxFrameBytes !== opts.connection.maxFrameBytes))
    )
      // nothing was queued: the request was definitely not sent
      throw new DeviceRequestNotSentError(
        "The machine's connection changed before the request was sent; retry it",
      );
    // the program run the request goes to: the drain sends it only on this connection (a newer
    // one refuses it as not sent), so a later connection of another run proves its result lost
    const sentToRun = current.programRunId;
    const fenced = opts.fenced === true || opts.expectedConnectionId !== undefined;
    if (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs <= 0)
      throw new RangeError(`timeoutMs must be a positive number, got ${opts.timeoutMs}`);
    if (body === undefined) throw new TypeError("a dial-in request needs a body");

    const id = randomUUID();
    const deadlineMs = Math.max(1, Math.ceil(opts.timeoutMs));
    const graceMs = this.graceMs();
    const listTtlMs = graceMs + deadlineMs + LIST_TTL_MARGIN_MS;
    const wire = JSON.stringify({ type: "req", id, deadlineMs, body });
    if (Buffer.byteLength(wire) > connection.maxFrameBytes)
      throw new DialInFrameTooLargeError(connection.maxFrameBytes);
    const queued: QueuedRequest = { type: "req", id, deadlineMs, body, queuedAt, ...connection };
    const reqJson = JSON.stringify(queued);
    signal.throwIfAborted();

    let settle!: (r: Outcome) => void;
    const outcome = new Promise<Outcome>((resolve) => {
      let done = false;
      settle = (r) => {
        if (done) return;
        done = true;
        resolve(r);
      };
    });
    const onStored = (raw: unknown) => {
      if (raw !== null && raw !== undefined) settle(this.parseRes(raw, id, connection, fenced));
    };
    const onAbort = () => settle({ error: ABORTED });

    const unsubscribe = await this.bus.subscribe(deviceResTopic(id), (payload) => {
      onStored(payload);
    });
    let timer: NodeJS.Timeout | undefined;
    let stopped = false;
    try {
      signal.addEventListener("abort", onAbort, { once: true });
      // aborted while subscribing: nothing was sent yet
      signal.throwIfAborted();
      await this.push(deviceId, reqJson, listTtlMs);
      this.nudge(deviceId, id);
      onStored(await this.redis.get(deviceResKey(id)));

      // wait until the result, the abort, or `giveUpAt`. While the machine stays connected that is
      // the deadline plus a short answer margin (the machine answers an elapsed deadline itself);
      // the reconnect grace applies only while no replica holds the machine: its loss caps the
      // wait at one grace from then (never extending the old deadline-plus-grace bound), and a
      // reconnect restores the connected bound, at least a margin after the reconnect (a result
      // produced while it was away is delivered then). Checked every poll.
      const startedAt = Date.now();
      const marginMs = this.marginMs();
      const connectedGiveUpAt = startedAt + deadlineMs + marginMs;
      const latestGiveUpAt = startedAt + deadlineMs + graceMs;
      let giveUpAt = connectedGiveUpAt;
      let lostAt: number | null = null;
      const tick = async () => {
        if (stopped) return;
        try {
          // a stalled Redis must not hold the give-up back: no answer in time means "unknown"
          const live = await this.leaseCheck(deviceId);
          if (fenced && live === true) {
            // a fenced request never waits across a reconnect: its answer was sized for this socket
            const now = await this.targets.current(deviceId);
            if (
              now &&
              (now.connectionId !== connection.connectionId ||
                now.maxFrameBytes !== connection.maxFrameBytes)
            ) {
              settle({ error: new DialInConnectionChangedError() });
              return;
            }
          }
          if (!fenced && sentToRun !== undefined && live === true) {
            // results a program keeps for a reconnect live in its memory: once the machine is
            // connected as another run, this request's result can never arrive (unless it was
            // stored before the old run went away, which the last look below still finds)
            const now = await this.targets.current(deviceId).catch(() => null);
            if (now?.programRunId !== undefined && now.programRunId !== sentToRun) {
              this.redis.get(deviceResKey(id)).then(
                (raw) =>
                  raw !== null
                    ? onStored(raw)
                    : settle({ error: new DeviceProgramRestartedError("the request") }),
                () => settle({ error: new DeviceProgramRestartedError("the request") }),
              );
              return;
            }
          }
          if (live === true && lostAt !== null) {
            lostAt = null;
            giveUpAt = Math.max(connectedGiveUpAt, Date.now() + marginMs);
          } else if (live === false && lostAt === null) {
            lostAt = Date.now();
            giveUpAt = Math.min(latestGiveUpAt, lostAt + graceMs);
          }
          if (live === false) {
            // a revoked machine or a deleted device never comes back: fail at once
            const gone = this.goneError(await this.targetState(deviceId));
            if (gone) {
              settle({ error: gone });
              return;
            }
          }
        } catch (e) {
          this.log.warn("device relay lease check failed", { deviceId, error: errMsg(e) });
        }
        if (stopped) return;
        if (Date.now() >= giveUpAt) {
          // a last look at the key: the publish may have been lost while the subscriber reconnected
          const why = lostAt === null ? ANSWER_OVERDUE : GRACE_EXPIRED;
          this.redis.get(deviceResKey(id)).then(
            (raw) => (raw !== null ? onStored(raw) : settle({ error: why })),
            () => settle({ error: why }),
          );
          return;
        }
        schedule();
      };
      const schedule = () => {
        if (stopped) return;
        const wait = Math.max(0, Math.min(HOLDER_POLL_MS, giveUpAt - Date.now()));
        timer = setTimeout(() => void tick(), wait);
      };
      schedule();

      const r = await outcome;
      stopped = true;
      clearTimeout(timer);
      if ("res" in r) {
        // the result's connection tag was checked in parseRes: a later reconnect changes nothing
        await this.quietly("delete the result", deviceId, () => this.redis.del(deviceResKey(id)));
        // only the gateway's marker says a request never reached the machine
        if (r.res.notSent !== undefined) throw new DeviceRequestNotSentError(r.res.notSent);
        if (stop) {
          const response = r.res.body;
          if (
            typeof response === "object" &&
            response !== null &&
            "ok" in response &&
            response.ok === false
          )
            return response;
          const ack = parseDeviceFrame(response, "res");
          if (!ack.ok) throw new Error("Missing host stop receipt");
          parseHostServiceStop(ack.result, stop);
        }
        return r.res.body;
      }
      if (r.error instanceof Error) {
        // a bad answer: drop it, give the request up, report the error
        await this.quietly("delete the result", deviceId, () => this.redis.del(deviceResKey(id)));
      }
      const left = await this.giveUp(deviceId, id, reqJson, listTtlMs);
      if (r.error === ABORTED) {
        this.log.info("device relay wait aborted", { deviceId, waitedMs: Date.now() - startedAt });
        throw signal.reason;
      }
      if (r.error === GRACE_EXPIRED) {
        this.log.warn("device relay gave up: the machine stayed disconnected past the grace", {
          deviceId,
          waitedMs: Date.now() - startedAt,
        });
        throw new DeviceOfflineError(deviceId);
      }
      if (r.error === ANSWER_OVERDUE && left === "removed") {
        // still on the list when given up: the machine never took it, nothing ran
        this.log.warn("device relay gave up: the connected machine never took the request", {
          deviceId,
          deadlineMs,
          waitedMs: Date.now() - startedAt,
        });
        throw new DeviceRequestNotSentError(
          "The connected machine did not take the request within its deadline; nothing ran, retry it",
        );
      }
      if (r.error === ANSWER_OVERDUE) {
        this.log.warn("device relay gave up: the connected machine did not answer in time", {
          deviceId,
          deadlineMs,
          waitedMs: Date.now() - startedAt,
        });
        throw new DialInAnswerTimeoutError(deadlineMs);
      }
      throw r.error;
    } finally {
      stopped = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      await this.quietly("unsubscribe", deviceId, unsubscribe);
    }
  }

  /** {@link online}, or undefined when it takes longer than {@link LEASE_CHECK_TIMEOUT_MS}. */
  private async leaseCheck(deviceId: string): Promise<boolean | undefined> {
    let timer: NodeJS.Timeout | undefined;
    const check = this.online(deviceId);
    check.catch(() => {}); // a late failure after the timeout is not unhandled
    try {
      return await Promise.race([
        check,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), LEASE_CHECK_TIMEOUT_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The device's state ({@link DeviceTargets}), or undefined when it cannot be read within
   * {@link LEASE_CHECK_TIMEOUT_MS} (a failure only logs: the caller keeps its other rules).
   */
  private async targetState(deviceId: string): Promise<DeviceTargetState | undefined> {
    let timer: NodeJS.Timeout | undefined;
    const read = this.targets.state(deviceId);
    read.catch(() => {});
    try {
      return await Promise.race([
        read,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), LEASE_CHECK_TIMEOUT_MS);
        }),
      ]);
    } catch (e) {
      this.log.warn("device relay could not read the device state", {
        deviceId,
        error: errMsg(e),
      });
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  /** The error of a state that never comes back; undefined for `active` or unknown. */
  private goneError(state: DeviceTargetState | undefined): ApiError | undefined {
    if (state === "deleted") return deviceNotFound();
    if (state === "revoked") return machineRevoked();
    return undefined;
  }

  private graceMs(): number {
    return this.config.get().devices.dialIn.reconnectGraceSeconds * 1000;
  }

  private marginMs(): number {
    if (this.answerMarginOverrideMs !== null) return this.answerMarginOverrideMs;
    const d = this.config.get().devices.dialIn;
    return answerMarginMs(d.reconnectGraceSeconds * 1000, d.leaseTtlMs ?? 0);
  }

  private async push(deviceId: string, frame: string, ttlMs: number): Promise<void> {
    await this.redis.eval(PUSH_WITH_TTL, 1, deviceReqKey(deviceId), frame, String(ttlMs));
  }

  /** Announces new frames to the holder; a lost nudge is picked up on the holder's next drain. */
  private nudge(deviceId: string, id: string): void {
    this.bus.publish(deviceReqTopic(deviceId), { id }).catch((e: unknown) => {
      this.log.warn("device relay nudge failed", { deviceId, error: errMsg(e) });
    });
  }

  /** Removes the request from the list, or queues a cancel when the machine took it (R15). */
  /**
   * Gives the request up ({@link GIVE_UP}): `removed` when it was still queued (never sent),
   * `cancelled` when the machine had taken it (a cancel queued), `unknown` when Redis failed.
   */
  private async giveUp(
    deviceId: string,
    id: string,
    reqJson: string,
    ttlMs: number,
  ): Promise<"removed" | "cancelled" | "unknown"> {
    const cancel: QueuedCancel = { type: "cancel", id };
    let left: "removed" | "cancelled" | "unknown" = "unknown";
    await this.quietly("give the request up", deviceId, async () => {
      const queued = await this.redis.eval(
        GIVE_UP,
        1,
        deviceReqKey(deviceId),
        reqJson,
        JSON.stringify(cancel),
        String(ttlMs),
      );
      left = queued === 1 ? "cancelled" : "removed";
      if (queued === 1) this.nudge(deviceId, id);
    });
    return left;
  }

  /** Runs a side step whose failure must not replace the call's outcome: logged, swallowed. */
  private async quietly(what: string, deviceId: string, fn: () => Promise<unknown>) {
    try {
      await fn();
    } catch (e) {
      this.log.warn(`device relay could not ${what}`, { deviceId, error: errMsg(e) });
    }
  }

  /**
   * A stored / published result for request `id` with the kernel's tags stripped
   * ({@link readStoredResult}), or the error it carries. A fenced request accepts only its own
   * connection's result.
   */
  private parseRes(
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
}

function refused(): never {
  throw new Error("Isolated dispatch refused");
}
export function requireDeviceFixture(db: KernelDb, options: KernelIsolationTestSeams) {
  const admission = options[KERNEL_ISOLATION_TEST_SEAMS]?.admission;
  if (
    !(db instanceof KernelDb) ||
    !Object.hasOwn(options, KERNEL_ISOLATION_TEST_SEAMS) ||
    !admission ||
    !Object.hasOwn(admission, "device-local") ||
    !Object.hasOwn(admission["device-local"] ?? {}, "deviceProviderFixture") ||
    admission["device-local"]?.deviceProviderFixture !== true
  )
    refused();
}

export function leaseDigest(holder: string) {
  return createHash("sha256").update("isolated-device-lease-v1\0").update(holder).digest("hex");
}

const publication = z.strictObject({
  isolatedV1: z.literal(true),
  machineId: z.uuid(),
  programRunId: z.uuid(),
  connectionId: z.uuid(),
  maxFrameBytes: z.int().positive(),
  draining: z.literal(true).optional(),
});

/** `work` carries a host-built ordinary request (5.1b T13); `null` reads the pin facts only. */
type Operation =
  | "lowerCeiling"
  | { networkService: string }
  | { work: unknown }
  /** A bound isolated stream to one service (`stream-binding.ts`): facts only, no request. */
  | { stream: string };

/**
 * The work a suspended instance still takes. A resume must first settle the stops owed to the
 * instance and repeat the suspension of an earlier resume with an unknown outcome, so refusing
 * either would leave the device suspended for good. Trees and host services run outside it.
 */
const SUSPENDED_WORK: ReadonlySet<unknown> = new Set([
  "resume",
  "suspend",
  "destroy",
  "kill",
  "stopTree",
  "service.stopHost",
]);

// The host service outlives local sandbox suspension. At both capture and gateway
// recheck, accept only its status and the exact canonical stop built by withTargetStop.
// No routed request, admission, alternate encoding or other daemon operation qualifies.
function localTurnStop(work: unknown): boolean {
  const frame = work as {
    op?: unknown;
    name?: unknown;
    body?: unknown;
    admission?: unknown;
    route?: unknown;
  };
  if (frame.name !== "local-agents.agents") return false;
  if (frame.op === "service.status") return true;
  if (
    frame.op !== "service.request" ||
    frame.admission !== undefined ||
    frame.route !== undefined ||
    typeof frame.body !== "string" ||
    frame.body.length > 128
  )
    return false;
  try {
    const { conversationId } = JSON.parse(Buffer.from(frame.body, "base64").toString("utf8"));
    return (
      z.uuid().safeParse(conversationId).success &&
      frame.body === Buffer.from(JSON.stringify({ op: "stop", conversationId })).toString("base64")
    );
  } catch {
    return false;
  }
}

/** The instance states each isolated work request may target. */
function workStatuses(op: Operation): ("creating" | "running" | "suspended")[] {
  if (typeof op === "string" || !("work" in op)) return ["running"];
  // Capture reads the pin before the host hands over a body; send narrows it.
  if (!op.work) return ["creating", "running", "suspended"];
  const name = (op.work as { op?: unknown }).op;
  if (name === "create") return ["creating"];
  return (name !== undefined && SUSPENDED_WORK.has(name)) || localTurnStop(op.work)
    ? ["running", "suspended"]
    : ["running"];
}
type Transport = Omit<z.infer<typeof publication>, "isolatedV1" | "draining">;

/** One scoped snapshot. The consumer still needs credential, target and drain checks. */
export async function isolatedFacts(
  db: KernelDb,
  deviceId: string,
  op: Operation,
  transport: Transport,
  holder: string,
) {
  const scope = currentScope();
  if (scope?.kind !== "org" || currentStore()) refused();
  const orgId = scope.orgId;
  const rows = await db.db
    .selectFrom("device_machines as m")
    .innerJoin("devices as d", "d.id", "m.device_id")
    .innerJoin("device_instances as i", "i.device_id", "m.device_id")
    .innerJoin("orgs as o", "o.id", "m.org_id")
    .innerJoin("accounts as a", "a.id", "m.account_id")
    .innerJoin("memberships as ms", (j) =>
      j.onRef("ms.account_id", "=", "m.account_id").onRef("ms.org_id", "=", "m.org_id"),
    )
    .leftJoin("permission_authority_epochs as e", (j) =>
      j.on("e.kind", "=", "device").onRef("e.id", "=", "m.device_id"),
    )
    .leftJoin("device_service_networks as n", (j) =>
      j
        .onRef("n.org_id", "=", "m.org_id")
        .onRef("n.device_id", "=", "m.device_id")
        .onRef("n.account_id", "=", "m.account_id")
        .on("n.machine_id", "=", sql<string>`m.id::text`)
        .on(
          "n.service",
          "=",
          typeof op === "object" && "networkService" in op ? op.networkService : "",
        )
        .on("n.expires_at", ">", sql<Date>`clock_timestamp()`),
    )
    .where("m.org_id", "=", orgId)
    .where("d.org_id", "=", orgId)
    .where("i.org_id", "=", orgId)
    .where("m.device_id", "=", deviceId)
    .where("m.revoked_at", "is", null)
    .where("a.status", "=", "active")
    .where("o.deleted_at", "is", null)
    .where("d.deleted_at", "is", null)
    .where("d.owner_kind", "=", "personal")
    .whereRef("d.owner_account_id", "=", "m.account_id")
    .where("d.provider", "=", "device-local")
    .where("i.provider", "=", "device-local")
    .where("i.status", "in", workStatuses(op))
    .where("i.abandoned_at", "is", null)
    .select([
      "m.account_id",
      "m.id",
      "m.consent",
      "m.consent_revision",
      "m.program_run_id",
      "m.pending_ceiling_reductions",
      "i.handle",
      "i.created_at",
      "e.revision as authority",
      "n.service",
      "n.epoch",
      "n.scopes",
      "n.generation as network_generation",
      "n.revision",
      "n.expires_at",
      sql<string>`extract(epoch from i.created_at)::text`.as("created"),
    ])
    .limit(2)
    .execute();
  const [row] = rows;
  if (
    !row ||
    rows.length !== 1 ||
    row.id !== transport.machineId ||
    row.program_run_id !== transport.programRunId ||
    // A device-local instance is the device itself. Only create precedes its handle.
    (row.handle ? row.handle.id !== deviceId : workStatuses(op)[0] !== "creating")
  )
    refused();
  const consent = parseMachineConsent(row.consent);
  if (consent.revision !== row.consent_revision) refused();
  const base = {
    ...transport,
    role: "gateway" as const,
    orgId,
    accountId: row.account_id,
    deviceId,
    instanceId: deviceId,
    epoch: consent.epoch,
    createdAt: row.created,
    dispatchGeneration: dispatchPair(row.authority, row.consent_revision),
    leaseGeneration: leaseDigest(holder),
  };
  const generation = String(row.created_at.getTime());
  if (typeof op === "object" && "work" in op) {
    // The relay never derives this body from kernel rows: the host built it from the
    // admitted call. Bind its exact bytes so the gateway sends nothing else.
    const body = op.work === null ? null : isolatedWorkBody(op.work);
    // A command runs as the acting owner on their own device, never as another account.
    const command = body as { op: string; args: { actor?: { accountId?: unknown } } } | null;
    if (
      (command?.op === "exec" || command?.op === "backgroundStart") &&
      command.args.actor?.accountId !== row.account_id
    )
      refused();
    // A service admission acts for the same owner, on this org's device (the host's build()
    // checks it too; the relay is the second check).
    const request = body as { op: string; admission?: unknown } | null;
    if (request?.op === "service.request" && request.admission !== undefined) {
      const admission = parseServiceAdmission(request.admission);
      if (
        admission.accountId !== row.account_id ||
        admission.orgId !== orgId ||
        admission.deviceId !== deviceId
      )
        refused();
    }
    const pin: IsolatedPin = {
      ...base,
      targetDigest: createHash("sha256")
        .update("isolated-work-v1\0")
        .update(JSON.stringify(body))
        .digest("hex"),
    };
    return { pin, generation, body, expected: undefined };
  }
  if (typeof op === "object" && "stream" in op) {
    // A stream sends no request through the relay: the pin binds the service it opens.
    const pin: IsolatedPin = {
      ...base,
      targetDigest: createHash("sha256")
        .update("isolated-stream-v1\0")
        .update(op.stream)
        .digest("hex"),
    };
    return { pin, generation, body: null, expected: undefined };
  }
  if (op === "lowerCeiling") {
    const head = row.pending_ceiling_reductions[0];
    if (!head) refused();
    const args = parseLowerCeiling(head.lower),
      expected = parseMachineConsent(head.expected);
    if (
      args.epoch !== base.epoch ||
      expected.epoch !== args.epoch ||
      expected.revision !== args.revision ||
      args.revision > consent.revision ||
      (args.outsideSandbox === false && expected.outsideSandbox) ||
      (args.hostServices === false && expected.hostServices)
    )
      refused();
    const pin: IsolatedPin = {
      ...base,
      targetDigest: createHash("sha256").update(JSON.stringify(expected)).digest("hex"),
    };
    return { pin, generation, body: { op: "lowerCeiling" as const, args }, expected };
  }
  if (!row.service || !row.expires_at || !row.scopes || row.epoch !== base.epoch) refused();
  const snapshot = parseServiceNetworkSnapshot({
    service: row.service,
    epoch: row.epoch,
    // The ledger keeps authority and activity metadata that the machine must never receive.
    scopes: row.scopes.map(wireScope),
    revision: Number(row.revision),
    expiresAt: row.expires_at.getTime(),
  });
  if (!row.network_generation) refused();
  const pin: IsolatedPin = {
    ...base,
    targetDigest: createHash("sha256").update(row.network_generation).digest("hex"),
  };
  return { pin, generation, body: { op: "service.network" as const, ...snapshot } };
}

const SAMPLE = `-- isolated:sample
local h=redis.call('GET',KEYS[1])
if not h or redis.call('PTTL',KEYS[1])<=0 then return nil end
local publication=ARGV[1]..h
if redis.call('PTTL',publication)<=0 then return nil end
return {h,redis.call('GET',publication)}`;

async function sample(redis: Redis, deviceId: string, cap: number) {
  const reply = await redis.eval(
    SAMPLE,
    1,
    deviceLeaseKey(deviceId),
    deviceTransportKey(deviceId, ""),
  );
  if (!Array.isArray(reply) || reply.length !== 2) refused();
  const holder = z.uuid().parse(reply[0]);
  const { isolatedV1: _, draining: __, ...transport } = publication.parse(JSON.parse(reply[1]));
  if (transport.maxFrameBytes > cap) refused();
  return { holder, transport };
}

// KEYS: lease, transport, list, outstanding, state, answer, ordinary taken.
// ARGV: holder, original bytes, admission MAC, request id. All changes are one-way.
export const isolatedOwner = `
local nowParts=redis.call('TIME')
local now=nowParts[1]*1000+math.floor(nowParts[2]/1000)
local function owner(item)
 if redis.call('GET',KEYS[1])~=ARGV[1] or redis.call('PTTL',KEYS[1])<=0
 or redis.call('PTTL',KEYS[2])<=0 or redis.call('EXISTS',KEYS[7])~=0 then return false end
 local t=cjson.decode(redis.call('GET',KEYS[2]))
 local p=item.pin
 return t.isolatedV1==true and t.machineId==p.machineId and t.programRunId==p.programRunId
 and t.connectionId==p.connectionId and t.maxFrameBytes==p.maxFrameBytes
end
local function matches()
 return redis.call('HGET',KEYS[5],'raw')==ARGV[2] and redis.call('HGET',KEYS[5],'mac')==ARGV[3]
end
`;
const ENQUEUE = `-- isolated:enqueue
${isolatedOwner}
local item=cjson.decode(ARGV[2])
if not owner(item) or now>=item.expiresAt or item.id~=ARGV[4] then return 0 end
redis.call('ZREMRANGEBYSCORE',KEYS[4],'-inf',now)
-- A stop or other narrowing (a ceiling reduction, a destroy) keeps headroom past the ordinary
-- limit: abandoned long execs fill only ordinary slots, so the kill that ends them is never
-- refused for want of one.
local op=item.request.body.op
local limit=32
if op=='kill' or op=='stopTree' or op=='service.stop' or op=='service.stopHost'
 or op=='lowerCeiling' or op=='destroy' then limit=40 end
if redis.call('LLEN',KEYS[3])>=limit or redis.call('ZCARD',KEYS[4])>=limit
 or redis.call('EXISTS',KEYS[5],KEYS[6])~=0 then return 0 end
redis.call('HSET',KEYS[5],'phase','queued','raw',ARGV[2],'mac',ARGV[3])
redis.call('PEXPIREAT',KEYS[5],item.expiresAt+ARGV[5])
redis.call('ZADD',KEYS[4],item.expiresAt,item.id)
redis.call('RPUSH',KEYS[3],ARGV[2])
for k=3,4 do
 local ttl=item.expiresAt-now+ARGV[6]
 if redis.call('PTTL',KEYS[k])<ttl then redis.call('PEXPIRE',KEYS[k],ttl) end
end
return 1`;

export const isolatedRefuse = `-- isolated:refuse
${isolatedOwner}
if not matches() then return 0 end
local phase=redis.call('HGET',KEYS[5],'phase')
if phase=='refused' then return 1 end
-- Cancellation after reservation closes correlation only. Keep the uncertain mark and
-- charge the outstanding slot until the device confirms the end (its own late answer or a
-- kill naming its tag, see the gateway's ANSWER and RELEASE), or else its original deadline.
if phase=='may-have-sent' and not ARGV[5] then
 redis.call('HSET',KEYS[5],'closed',1)
 return 0
end
if phase~='queued' and phase~='claimed' then return 0 end
redis.call('HSET',KEYS[5],'phase','refused','refusal',ARGV[5] or 'caller')
redis.call('ZREM',KEYS[4],ARGV[4])
redis.call('LREM',KEYS[3],1,ARGV[2])
return 1`;

const RESULT = `-- isolated:result
${isolatedOwner}
if not matches() then return {'unknown'} end
local phase=redis.call('HGET',KEYS[5],'phase')
if phase=='refused' then return {phase} end
local item=cjson.decode(ARGV[2])
if not owner(item) or now>=item.expiresAt then return {'unknown'} end
return {phase,redis.call('GET',KEYS[6])}`;

/** An admitted item: its canonical bytes and its admission MAC (`admission-mac.ts`). */
export interface AdmittedIsolated {
  item: IsolatedItem;
  raw: string;
  mac: string;
}

/** The admission context of an item, as the relay that admits it states it. */
export function admissionContext(item: IsolatedItem): AdmissionContext {
  const once = onceApprovalOf(item.request.body);
  if (once === null) throw new Error("Invalid isolated request");
  return {
    once: onceContext(once),
    orgId: item.pin.orgId,
    deviceId: item.pin.deviceId,
    requestId: item.id,
    connectionId: item.pin.connectionId,
    dispatchGeneration: item.pin.dispatchGeneration,
    expiresAt: item.expiresAt,
  };
}

export function isolatedCommand(
  redis: Redis,
  holder: string,
  { raw, mac, item }: AdmittedIsolated,
) {
  const {
    id,
    pin: { deviceId, connectionId },
  } = item;
  const keys = isolatedKeys(deviceId, connectionId);
  return (script: string, ...extra: string[]) =>
    redis.eval(
      script,
      7,
      deviceLeaseKey(deviceId),
      deviceTransportKey(deviceId, holder),
      keys.list,
      keys.pending,
      keys.state(id),
      keys.result(id),
      deviceTakenKey(id),
      holder,
      raw,
      mac,
      id,
      ...extra,
    );
}

/** KEYS as {@link isolatedOwner}, for the outstanding item. ARGV: the connection's holder, the
 * item's id, the stop's org, account and the tags it both requested and had confirmed stopped
 * (JSON). The holder must still own the connection, as for an answer: a revoked or replaced
 * connection keeps its slots charged. */
const RELEASE = `-- isolated:release
${isolatedOwner}
if redis.call('HEXISTS',KEYS[5],'closed')~=1 or redis.call('HEXISTS',KEYS[5],'ended')==1
 or redis.call('HGET',KEYS[5],'phase')~='may-have-sent' then return 0 end
local item=cjson.decode(redis.call('HGET',KEYS[5],'raw'))
if not owner(item) then return 0 end
local body=item.request.body
if body.op~='exec' or item.pin.orgId~=ARGV[3] or item.pin.accountId~=ARGV[4] then return 0 end
for _,tag in ipairs(cjson.decode(ARGV[5])) do
 if body.args.tag==tag then
  redis.call('HSET',KEYS[5],'ended',1)
  redis.call('ZREM',KEYS[4],ARGV[2])
  return 1
 end
end
return 0`;

/**
 * The device confirmed that the commands of `tags` have ended (an authenticated kill reply on
 * `connectionId`). An abandoned isolated exec of one of them, of the same org and account on that
 * connection, frees its outstanding slot before its original deadline. A request whose caller is
 * still waiting keeps its slot until its own answer. `tags` must be ones the kernel requested.
 */
export async function releaseStoppedExecs(
  redis: Pick<Redis, "zrange" | "eval">,
  stop: {
    deviceId: string;
    connectionId: string;
    /** The lease token of the gateway connection that received the kill's answer. */
    holder: string;
    orgId: string;
    accountId: string;
    tags: string[];
  },
) {
  if (!stop.tags.length) return;
  const keys = isolatedKeys(stop.deviceId, stop.connectionId);
  const tags = JSON.stringify(stop.tags);
  for (const id of await redis.zrange(keys.pending, "0", "-1")) {
    if (!z.uuid().safeParse(id).success) continue;
    await redis.eval(
      RELEASE,
      7,
      deviceLeaseKey(stop.deviceId),
      deviceTransportKey(stop.deviceId, stop.holder),
      keys.list,
      keys.pending,
      keys.state(id),
      keys.result(id),
      deviceTakenKey(id),
      stop.holder,
      id,
      stop.orgId,
      stop.accountId,
      tags,
    );
  }
}

type FixtureHost = {
  redis: Redis;
  /** Signs admitted items (`admission-mac.ts`). */
  keyring: Keyring;
  bus: ExtensionContext["bus"];
  cap: () => number;
  margin: () => number;
  db: KernelDb;
  signal: AbortSignal;
};

/** The default isolated capture: one unary request's lifetime. */
export const ISOLATED_UNARY_CAPTURE_MS = ISOLATED_UNARY_DEADLINE_MS;
/**
 * The longest isolated exec capture: the isolated RPC's hard maximum for a leased call (24 h).
 * The command's own bound (`sandbox.limits.maxCommandSeconds`, the run's time left) is applied by
 * the kernel before the call; this only refuses a capture no exec could need.
 */
export const ISOLATED_EXEC_CAPTURE_MS = ISOLATED_EXEC_DEADLINE_MS;

/**
 * How long a consumed one-time approval's marker is kept: past the longest capture of its command
 * and the expiry margins of its item, so no item that could use the approval outlives its marker.
 */
export const ONCE_MARKER_TTL_MS = ISOLATED_EXEC_CAPTURE_MS + 10 * 60_000;
if (ONCE_MARKER_TTL_MS <= ISOLATED_EXEC_CAPTURE_MS + LIST_TTL_MARGIN_MS)
  throw new Error("The one-time approval marker must outlive every exec capture");
/**
 * The longest bound stream capture: the binding's own lifetime and the marker margin (the
 * viewer's cap closes the stream first). Only a minted stream binding asks for one.
 */
export const ISOLATED_STREAM_CAPTURE_MS =
  DEVICE_STREAM_BOUND_MAX_LIFETIME_MS + BOUND_STREAM_MARKER_MARGIN_MS;

/** The request and its answer, with 30 s for admission, bounded even with a large lease TTL. */
export function serviceCaptureMs(timeoutMs: number, answerMarginMs: number) {
  return Math.max(
    ISOLATED_UNARY_CAPTURE_MS,
    timeoutMs + Math.min(SERVICE_REQUEST_OVERHEAD_MS, answerMarginMs + 30_000),
  );
}

type CaptureWork =
  | ExpectedWork
  | { op: "service.ensure"; name: string }
  | { op: "service.request"; timeoutMs: number };

async function captureIsolated(
  host: FixtureHost,
  deviceId: string,
  operation: Exclude<Operation, { work: unknown }> | "work",
  timeoutMs: number,
  binding?: StreamBinding,
  expectedWork?: CaptureWork,
) {
  const { redis, db, bus, keyring } = host;
  // Only a work capture can declare its intended operation.
  if (expectedWork !== undefined && operation !== "work") refused();
  const stream = typeof operation === "object" && "stream" in operation;
  if (
    currentStore() ||
    currentScope()?.kind !== "org" ||
    host.signal.aborted ||
    !z.uuid().safeParse(deviceId).success ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs >
      (operation === "work"
        ? ISOLATED_EXEC_CAPTURE_MS
        : stream
          ? ISOLATED_STREAM_CAPTURE_MS
          : ISOLATED_UNARY_CAPTURE_MS)
  )
    refused();
  // only a minted binding for this device and service captures a stream (never a plain call)
  if (
    stream !== (binding !== undefined) ||
    (binding &&
      (!isStreamBinding(binding) ||
        binding.deviceId !== deviceId ||
        binding.service !== (operation as { stream: string }).stream))
  )
    refused();
  const work = operation === "work";
  if (
    expectedWork?.op === "service.request" &&
    (!Number.isSafeInteger(expectedWork.timeoutMs) ||
      expectedWork.timeoutMs < 1 ||
      expectedWork.timeoutMs > SERVICE_REQUEST_MAX_MS ||
      timeoutMs > serviceCaptureMs(expectedWork.timeoutMs, host.margin()))
  )
    refused();
  if (expectedWork?.op === "service.ensure" && timeoutMs > HOST_LAUNCH_DEADLINE_MS) refused();
  const long = timeoutMs > ISOLATED_UNARY_CAPTURE_MS;
  const op: Operation = work
    ? { work: null }
    : typeof operation === "string"
      ? z.literal("lowerCeiling").parse(operation)
      : stream
        ? z.strictObject({ stream: z.string().min(1).max(256) }).parse(operation)
        : z.strictObject({ networkService: z.string().min(1).max(128) }).parse(operation);
  const deadline = performance.now() + timeoutMs;
  const lifetime = linkSignals([host.signal]);
  lifetime.deadline(timeoutMs);
  try {
    const now = await transitClock(() => redis.time());
    const queuedAt = now("start");
    let effectiveDeadline = deadline;
    const original = await sample(redis, deviceId, host.cap());
    const { holder, transport } = original;
    // A work capture binds its body at send, when the host transport hands over the frame.
    let workBody: unknown = null;
    const read = () =>
      isolatedFacts(db, deviceId, work ? { work: workBody } : op, transport, holder);
    let facts = await read();
    const { generation } = facts;
    let { pin, body } = facts;
    const id = randomUUID();
    const encode = () =>
      encodeIsolated({
        type: "isolated.req.v1",
        id,
        pin,
        queuedAt,
        expiresAt: queuedAt + timeoutMs,
        request: { deadlineMs: timeoutMs, body },
      });
    // A stream sends nothing through the relay: its send stays refused (no frame is encoded).
    let encoded = work || stream ? undefined : encode();
    // the stream acts for the binding's account, which owns the device, on its own connection
    if (
      binding &&
      (pin.accountId !== binding.accountId ||
        pin.orgId !== binding.orgId ||
        pin.connectionId !== binding.connectionId)
    )
      refused();

    const route = {
      orgId: pin.orgId,
      accountId: pin.accountId,
      deviceId,
      instanceId: pin.instanceId,
      generation,
      machineId: pin.machineId,
      epoch: pin.epoch,
      connectionId: pin.connectionId,
      leaseGeneration: pin.leaseGeneration,
      maxFrameBytes: pin.maxFrameBytes,
    };
    function live() {
      const scope = currentScope();
      if (
        currentStore() ||
        scope?.kind !== "org" ||
        scope.orgId !== pin.orgId ||
        lifetime.signal.aborted ||
        performance.now() >= effectiveDeadline ||
        host.cap() < pin.maxFrameBytes
      )
        refused();
    }
    async function same() {
      live();
      if (!isDeepStrictEqual(await sample(redis, deviceId, host.cap()), original)) refused();
      live();
    }
    await same();
    async function check() {
      try {
        await same();
        if (!isDeepStrictEqual(facts, await read())) refused();
        await same();
      } catch {
        refused();
      }
    }
    let used = false;
    let onceSpent = false;
    let frame = encoded && isolatedFrame(encoded.item);
    let expected = frame && {
      deviceId,
      expectedConnectionId: pin.connectionId,
      maxFrameBytes: pin.maxFrameBytes,
      frame,
    };
    async function bindWork(wire: string) {
      const wrapper = JSON.parse(wire);
      const parsed = isolatedWorkBody(wrapper?.frame?.body);
      if (expectedWork?.op === "service.request") {
        if (parsed.op !== "service.request" || parsed.timeoutMs !== expectedWork.timeoutMs)
          refused();
      } else if (expectedWork?.op === "service.ensure") {
        if (
          parsed.op !== "service.ensure" ||
          !("host" in parsed) ||
          parsed.host !== true ||
          (parsed.spec as { name: string }).name !== expectedWork.name
        )
          refused();
      } else if (long && (parsed as { op: string }).op !== "exec") refused();
      workBody = parsed;
      const bound = await read();
      // Only the body digest may differ from the facts read at capture.
      if (!isDeepStrictEqual({ ...bound.pin, targetDigest: "" }, { ...pin, targetDigest: "" }))
        refused();
      facts = bound;
      ({ pin, body } = bound);
      encoded = encode();
      frame = isolatedFrame(encoded.item);
      expected = {
        deviceId,
        expectedConnectionId: pin.connectionId,
        maxFrameBytes: pin.maxFrameBytes,
        frame,
      };
    }
    async function send(wire: string, signal: AbortSignal) {
      if (used) refused();
      used = true;
      lifetime.follow(signal);
      let run: ReturnType<typeof isolatedCommand> | undefined;
      let attempted = false;
      let unsubscribe: (() => Promise<void>) | undefined;
      let wake = () => {};
      const notify = () => wake();
      lifetime.signal.addEventListener("abort", notify, { once: true });
      try {
        // T08 shortens the admitted budget by time spent in the broker. Preserve the exact
        // shorter duration and charge it from the original transit start, never from enqueue.
        if (Buffer.byteLength(wire) > pin.maxFrameBytes + 4096) refused();
        if (work) await bindWork(wire);
        if (!encoded || !frame || !expected) refused();
        const wrapper = JSON.parse(wire);
        // A host transport times a service network lease itself. The gateway times it again
        // at the final socket send, so only the fixed bound may arrive here, and it is dropped.
        if (timedBody(wrapper?.frame?.body) && wrapper.frame.transportBoundMs !== undefined) {
          if (wrapper.frame.transportBoundMs !== TRANSPORT_BOUND_MS) refused();
          delete wrapper.frame.transportBoundMs;
        }
        const budget = z.int().positive().max(timeoutMs).parse(wrapper?.frame?.deadlineMs);
        if (!isDeepStrictEqual(wrapper, { ...expected, frame: { ...frame, deadlineMs: budget } }))
          refused();
        effectiveDeadline = deadline - timeoutMs + budget;
        const admittedBytes = encodeIsolated({
          ...encoded.item,
          expiresAt: queuedAt + budget,
          request: { deadlineMs: budget, body },
        });
        // an exec or background start is exactly the command the facade stated (its own
        // request, under a standing grant or a one-time approval), never outside the sandbox;
        // a one-time approval is the device owner's
        const approval = onceApprovalOf(body);
        if (
          !workMatches(
            body,
            expectedWork?.op === "service.request" || expectedWork?.op === "service.ensure"
              ? undefined
              : expectedWork,
          ) ||
          approval === null ||
          (approval && approval.accountId !== pin.accountId)
        )
          refused();
        // the MAC from the keyring is what the gateway trusts, never the bytes in Redis alone
        const admittedItem: AdmittedIsolated = {
          ...admittedBytes,
          mac: signAdmission(keyring, admissionContext(admittedBytes.item), admittedBytes.raw),
        };
        run = isolatedCommand(redis, holder, admittedItem);
        live();
        unsubscribe = await bus.subscribe(deviceResTopic(id), notify);
        await check();
        live();
        // consume the approval once, for this request and these bytes (a lost race refuses);
        // the marker outlives every capture of its command
        if (approval) {
          // from here a refusal spends the approval: the caller asks for a new one
          onceSpent = true;
          if (
            !(await consumeOnceApproval(
              redis,
              deviceId,
              approval,
              id,
              admittedItem.raw,
              ONCE_MARKER_TTL_MS,
            ))
          )
            refused();
        }
        attempted = true;
        const admitted = await run(ENQUEUE, String(host.margin()), String(LIST_TTL_MARGIN_MS));
        if (admitted !== 1) {
          attempted = false;
          refused();
        }
        live();
        void bus.publish(deviceReqTopic(deviceId), { id }).catch(() => {});
        for (;;) {
          live();
          const result = await run(RESULT);
          if (!Array.isArray(result) || result[0] === "unknown" || result[0] === "refused")
            refused();
          if (result[0] === "answered") {
            const reply = parseDialInMachineFrame(result[1], pin.maxFrameBytes);
            if (reply.type !== "res" || reply.id !== id) refused();
            // Unsubscribing and the last authority read consume the original, shortened
            // budget too. Redis may have accepted the reply before that budget expired.
            await unsubscribe();
            unsubscribe = undefined;
            await check();
            const end = await transitClock(() => redis.time());
            if (end("end") >= admittedItem.item.expiresAt) refused();
            live();
            return reply;
          }
          live();
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 100);
            wake = () => {
              clearTimeout(timer);
              resolve();
            };
          });
        }
      } catch {
        if (!attempted || !run || (await run(isolatedRefuse).catch(() => 0)) === 1)
          throw new DeviceRequestNotSentError("Isolated request refused");
        // The frame may have reached the machine: never report this as an ordinary failure.
        throw new SandboxOperationOutcomeUnknownError("The isolated device request has no answer");
      } finally {
        lifetime.signal.removeEventListener("abort", notify);
        if (unsubscribe) await unsubscribe().catch(() => {});
      }
    }
    const gateway: LocalGateway = Object.freeze({
      ...route,
      answerMarginMs: host.margin(),
      queuedAt,
      now: () => now("end"),
      uploadNow: async () => (await transitClock(() => redis.time()))("end"),
      requestId: () => id,
      current: async () => {
        await check();
        return { ...route };
      },
      send,
    });
    return {
      gateway,
      deadline,
      signal: lifetime.signal,
      check,
      dispose: () => lifetime.abort(),
      /** Whether this capture's one-time approval was spent (consumed, or already used). */
      onceSpent: () => onceSpent,
      lower: body?.op === "lowerCeiling" ? structuredClone(body.args) : undefined,
      ceiling: structuredClone(facts.expected),
      dispatchGeneration: pin.dispatchGeneration,
      network: (signal: AbortSignal) => {
        if (body?.op !== "service.network") refused();
        return send(JSON.stringify(expected), signal);
      },
    };
  } catch {
    lifetime.abort();
    refused();
  }
}
