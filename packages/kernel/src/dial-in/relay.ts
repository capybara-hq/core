import { randomUUID } from "node:crypto";
import type { ExtensionContext } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import type { Redis } from "ioredis";
import type { Keyring } from "../ctx/secrets.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { LockService } from "../infra/lock/lock.service.js";
import { KERNEL_BUS, KERNEL_LOGGER, KEYRING, REDIS } from "../infra/tokens.js";
import type { KernelIsolationTestSeams } from "../lifecycle/tokens.js";
import type { KernelLogger } from "../log.js";
import type { StreamBinding } from "../sandbox/stream-binding.js";
import {
  hostStopOf,
  type QueuedCancel,
  type QueuedRequest,
  type QueuedStop,
  timedBody,
  transitClock,
} from "./envelope.js";
import { deviceLeaseKey, deviceReqKey, deviceReqTopic, deviceTransportKey } from "./keys.js";
import {
  type CaptureOperation,
  type CaptureWork,
  captureIsolated,
} from "./relay/isolated-capture.js";
import { isolatedFacts } from "./relay/isolated-facts.js";
import {
  type AdmittedIsolated,
  admissionContext,
  ISOLATED_EXEC_CAPTURE_MS,
  ISOLATED_STREAM_CAPTURE_MS,
  ISOLATED_UNARY_CAPTURE_MS,
  isolatedCommand,
  isolatedOwner,
  isolatedRefuse,
  leaseDigest,
  ONCE_MARKER_TTL_MS,
  refused,
  releaseStoppedExecs,
  requireDeviceFixture,
  serviceCaptureMs,
} from "./relay/isolated-scripts.js";
import {
  answerMarginMs,
  DeviceRequestNotSentError,
  DialInConnectionChangedError,
  DialInFrameTooLargeError,
  type DialInRequestOptions,
  deviceOffline,
  errMsg,
  GIVE_UP,
  goneError,
  HOLDER_POLL_MS,
  isDeviceRequestNotSent,
  LEASE_CHECK_TIMEOUT_MS,
  LIST_TTL_MARGIN_MS,
  machineRevoked,
  PUSH_WITH_TTL,
  RELAY_ANSWER_MARGIN_MS,
  type RelayHost,
} from "./relay/protocol.js";
import { executeRelayRequest } from "./relay/request.js";
import { type DeviceConnectionInfo, type DeviceTargetState, DeviceTargets } from "./targets.js";

export {
  type AdmittedIsolated,
  admissionContext,
  answerMarginMs,
  DeviceRequestNotSentError,
  DialInConnectionChangedError,
  DialInFrameTooLargeError,
  type DialInRequestOptions,
  deviceOffline,
  HOLDER_POLL_MS,
  ISOLATED_EXEC_CAPTURE_MS,
  ISOLATED_STREAM_CAPTURE_MS,
  ISOLATED_UNARY_CAPTURE_MS,
  isDeviceRequestNotSent,
  isolatedCommand,
  isolatedFacts,
  isolatedOwner,
  isolatedRefuse,
  LEASE_CHECK_TIMEOUT_MS,
  LIST_TTL_MARGIN_MS,
  leaseDigest,
  machineRevoked,
  ONCE_MARKER_TTL_MS,
  RELAY_ANSWER_MARGIN_MS,
  releaseStoppedExecs,
  requireDeviceFixture,
  serviceCaptureMs,
};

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
 * `DialInAnswerTimeoutError`); `devices.dialIn.reconnectGraceSeconds` applies only once the
 * lease disappears (checked every {@link HOLDER_POLL_MS}): the wait then ends at most one grace
 * later (`DeviceOfflineError`), never later than `timeoutMs` plus the grace, and
 * when the machine is connected again as another run of its program (`programRunId`) it ends at
 * that poll with `DeviceProgramRestartedError`: the old run's kept results died with it. A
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
        method: CaptureOperation,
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
    throw goneError(await this.targetState(deviceId)) ?? deviceOffline();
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

  /**
   * Sends `body` to the device's machine as the body of a `req` and resolves the body of its `res`
   * (never read here). Throws `DeviceOfflineError` when no replica holds the machine at send
   * time or when it stayed disconnected past the grace, `DialInAnswerTimeoutError` when the
   * connected machine did not answer in time, but `device.forbidden` ({@link machineRevoked}) when
   * the machine was revoked and `device.not_found` when the device was deleted (checked whenever
   * the connection is missing, ruling R27); {@link DeviceRequestNotSentError} when the request
   * never reached the machine (its connection changed first), {@link DialInFrameTooLargeError}
   * when it cannot fit, `DeviceProgramRestartedError` when the machine's program restarted before
   * answering. On abort the abort reason is thrown.
   */
  async request(deviceId: string, body: unknown, opts: DialInRequestOptions): Promise<unknown> {
    return executeRelayRequest(this.relayHost(), deviceId, body, opts);
  }

  private relayHost(): RelayHost {
    return {
      redis: this.redis,
      bus: this.bus,
      log: this.log,
      targets: this.targets,
      connection: (deviceId) => this.connection(deviceId),
      transitStart: (body) => this.transitStart(body),
      graceMs: () => this.graceMs(),
      marginMs: () => this.marginMs(),
      push: (deviceId, frame, ttlMs) => this.push(deviceId, frame, ttlMs),
      nudge: (deviceId, id) => this.nudge(deviceId, id),
      leaseCheck: (deviceId) => this.leaseCheck(deviceId),
      targetState: (deviceId) => this.targetState(deviceId),
      giveUp: (deviceId, id, reqJson, ttlMs) => this.giveUp(deviceId, id, reqJson, ttlMs),
      quietly: (what, deviceId, fn) => this.quietly(what, deviceId, fn),
    };
  }

  private async transitStart(body: unknown): Promise<number> {
    if (!timedBody(body)) return 0;
    try {
      return (await transitClock(() => this.redis.time()))("start");
    } catch {
      throw new DeviceRequestNotSentError("Unable to establish a reliable relay clock");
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
}
