import { randomUUID } from "node:crypto";
import {
  type DebtReceipt,
  DeviceOfflineError,
  type DeviceStream,
  type DialInConnectionInfo,
  type MachineConsent,
  parseDialInMachineFrame,
} from "@capybara-hq/plugin-sdk";
import { DEVICE_DIAL_IN_PROTOCOL, parseDeviceFrame } from "@capybara-hq/plugin-sdk/device-protocol";
import type { WebSocket } from "@fastify/websocket";
import { withOrgScope, withoutOrgScope } from "../../infra/database/org-scope.js";
import type { LeaseHandle } from "../../infra/lock/lock.service.js";
import { type CallbackQueue, HELLO_TIMEOUT_MS } from "../callback-limits.js";
import { dispatchTarget } from "../envelope.js";
import { DELETE_ADDR, WRITE_ADDR } from "../gateway-scripts.js";
import type { DialInServing } from "../handlers.js";
import type { ConnectedCallbacks } from "../isolated-connections.js";
import { deviceHolderAddrKey, deviceLeaseKey, deviceTransportKey } from "../keys.js";
import type { MachineIdentity } from "../machines.js";
import type { ObservationController } from "../observation-connection.js";
import { publishRestartTransport } from "../restart-transport.js";
import { DEVICES_STOP_MS } from "../stop-budget.js";
import { DialInStreams } from "../streams.js";
import { drainRequestQueue, storeDeviceResult } from "./dispatch.js";
import { dispatchProviderEvent, handleBinaryFrame, handleTextFrame } from "./frames.js";
import { runWelcome } from "./handshake.js";
import { withdrawIsolatedFixture } from "./isolated-relay.js";
import {
  DEVICE_CLOSE,
  errMsg,
  isMachineSecurityEvent,
  MAX_PUBLISH_FAILURES,
  rawDataToBuffer,
  TOUCH_EVERY_MS,
} from "./protocol.js";
import type { RestartChannel } from "./restart-dispatch.js";
import type { SessionReadLane } from "./session-read-binding.js";
import type {
  CloseReason,
  ConnectionContext,
  ConnectionHandle,
  ConnectionState,
  GatewayHost,
  HelloFrame,
  IsolatedFixture,
  ProbeEntry,
  SettlementReceipt,
} from "./types.js";

/**
 * One machine connection on this replica. Its state (the socket, the lease handle, the requests
 * it forwarded) is the socket's own and lives exactly as long as the socket.
 */
export class DeviceConnection implements ConnectionHandle, ConnectionContext {
  readonly fixture: IsolatedFixture | undefined;
  readonly token = randomUUID();
  state: ConnectionState = "hello";
  lease: LeaseHandle | undefined;
  private readonly unsubscribes: (() => Promise<void>)[] = [];
  helloTimer: NodeJS.Timeout | undefined;
  private pingTimer: NodeJS.Timeout | undefined;
  private missedPongs = 0;
  private lastTouch = 0;
  private lastAuth = Date.now();
  /** The drains (and the close after a revocation) run one after another. */
  chain: Promise<void> = Promise.resolve();
  /** Resolves once the lease is handed back (or was never held). */
  private released: Promise<void> | undefined;
  /** Private socket observations never wait on the provider or block consent. */
  accessWrites: Promise<void> = Promise.resolve();
  accessInFlight = 0;
  /** The hello's handling, then each provider event's, one after another (never rejects). */
  handled: Promise<void> = Promise.resolve();
  /** Aborted when the connection closes: the provider's `onHello` stops waiting. */
  readonly ended = new AbortController();
  /** The provider whose `onHello` accepted this connection: it gets `onClose`. */
  isolated: ConnectedCallbacks | undefined;
  callbackQueue: CallbackQueue | undefined;
  deferredReports = 0;
  accepted: DialInServing | undefined;
  /** `event` frames received and not yet handled ({@link MAX_EVENTS_IN_FLIGHT}). */
  eventsInFlight = 0;
  /** A host service event beyond the cap was dropped and logged (once per connection). */
  serviceEventDropWarned = false;
  /** The consent writes running ({@link whileHolding}); the lease is released after them. */
  private consentWrites: Promise<void> = Promise.resolve();
  /** Why the connection closed, for the provider's `onClose` (offline unless set). */
  closeReason: CloseReason = "offline";
  /** {@link closeProviderOff} began (it owes and closes once). */
  private closingProviderOff = false;
  /** This connection's streams (the socket's own state, ended with it). */
  readonly streams: DialInStreams;
  /**
   * The id a connection fences requests and results with (sent to the machine in `ready`).
   * Random and separate from the lease token, which stays internal to the kernel.
   */
  readonly connectionId = randomUUID();
  /** The negotiated capacity: the smaller of the machine's and the kernel's frame limits. */
  effectiveCap: number | undefined;
  /** The hello offered binary `stream-data` (the ready agrees): both sides send it binary. */
  binaryStreamData = false;
  /** The program run the hello named (`programRunId`), published with the capacity. */
  programRunId: string | undefined;
  sessionReads: SessionReadLane | undefined;
  restart: RestartChannel | undefined;
  ready = false;
  observations: ObservationController | undefined;
  debtReceipt: ((frame: DebtReceipt) => void) | undefined;
  receipt: ((frame: SettlementReceipt) => void) | undefined;
  readonly probes = new Map<string, ProbeEntry>();
  // Socket-local only. A new lease holder always rechecks persisted stop debt.
  draining = true;
  /** Consecutive failed capacity publications on ping (this socket's own state). */
  private publishFailures = 0;
  helloEpoch: string | undefined;

  constructor(
    readonly gw: GatewayHost,
    readonly socket: WebSocket,
    readonly identity: MachineIdentity,
    readonly credential: string,
    /** The protocol the route admitted (the serving provider's `permissions.dialIn.protocol`). */
    readonly protocol: string,
    /** The local port the socket arrived on (the holder address's default port when unset). */
    private readonly localPort: number | undefined,
    /** The device's provider when the route admitted it (a device keeps its provider for life). */
    readonly provider: string,
  ) {
    this.fixture =
      protocol === DEVICE_DIAL_IN_PROTOCOL && provider === "device-local"
        ? gw.isolatedFixture?.()
        : undefined;
    this.streams = new DialInStreams(
      identity.deviceId,
      {
        send: (frame) => {
          if (this.state === "closed" || this.socket.readyState !== this.socket.OPEN) return false;
          // a Uint8Array goes as a binary message: only binary stream-data, once agreed
          this.socket.send(frame);
          return true;
        },
        maxFrameBytes: () => this.effectiveCap ?? 0,
        binaryStreamData: () => this.binaryStreamData,
      },
      () => this.gw.streamOpenTimeoutMs,
    );
  }

  async deliverCallback(text: string, recorded: boolean): Promise<undefined | "redeliver"> {
    if (this.state !== "holding") return;
    const frame = parseDialInMachineFrame(text, this.effectiveCap ?? 0);
    if (frame.type !== "event") throw new Error("Expected event");
    return dispatchProviderEvent(
      this,
      frame.body,
      isMachineSecurityEvent(frame.body) ? parseDeviceFrame(frame.body, "event") : undefined,
      recorded,
    );
  }

  private async generation(cleanup: boolean, body?: unknown) {
    if (this.state !== "holding") return undefined;
    let target: ReturnType<typeof dispatchTarget>;
    try {
      target = dispatchTarget(body);
    } catch {
      // Malformed targets cannot authorize a request or a stream.
      return undefined;
    }
    const generation = await this.gw.machines.dispatchGeneration(
      this.identity,
      this.credential,
      cleanup,
      this.draining,
      target,
    );
    if (!generation || !(await this.ownsLease())) return;
    if (!cleanup && !target.network && this.draining) {
      this.draining = false;
      // Clear the display hint without adding a yield between the lease check and send.
      // The regular ping also refreshes it if this publication fails.
      if (this.ready) void this.publishCapacity().catch(() => {});
    }
    return generation;
  }

  async current(cleanup: boolean, body?: unknown): Promise<boolean> {
    return (await this.generation(cleanup, body)) !== undefined;
  }

  async ownsLease(): Promise<boolean> {
    return (
      (await this.gw.redis.get(deviceLeaseKey(this.deviceId))) === this.token &&
      this.state === "holding" &&
      !this.lease?.lost.aborted &&
      this.socket.readyState === this.socket.OPEN
    );
  }

  async publishCapacity(): Promise<void> {
    if (this.effectiveCap === undefined || this.state !== "holding") return;
    if (this.gw.maxFrameBytes() < this.effectiveCap) {
      await this.close(DEVICE_CLOSE.protocol, "Frame capacity changed; reconnect");
      return;
    }
    const ttl = Math.max(this.gw.leaseTtlMs(), this.gw.pingIntervalMs * 3);
    await this.gw.redis.set(
      deviceTransportKey(this.deviceId, this.token),
      JSON.stringify({
        connectionId: this.connectionId,
        machineId: this.identity.machineId,
        maxFrameBytes: this.effectiveCap,
        ...(this.draining && { draining: true }),
        ...(this.fixture && !this.fixture.signal.aborted && { isolatedV1: true }),
        ...(this.programRunId !== undefined && { programRunId: this.programRunId }),
      }),
      "PX",
      ttl,
    );
    await this.writeAddress();
    if (this.restart) await publishRestartTransport(this).catch(() => {});
  }

  /**
   * Where other replicas hop a device stream to: the holder record `{ token, address }` next to
   * the lease (written at ready, refreshed with the capacity), read only under that token.
   */
  private async writeAddress(): Promise<void> {
    await this.gw.redis.eval(
      WRITE_ADDR,
      2,
      deviceLeaseKey(this.deviceId),
      deviceHolderAddrKey(this.deviceId),
      this.token,
      JSON.stringify({ token: this.token, address: this.gw.internalAddress(this.localPort) }),
      String(Math.max(this.gw.leaseTtlMs(), this.gw.pingIntervalMs * 3)),
    );
  }

  /** Whether this connection holds its device and sent `ready` (streams may open). */
  get serving(): boolean {
    return this.state === "holding" && this.ready;
  }

  /** Opens a stream to the machine on this socket ({@link DialInStreams.openStream}). */
  async openStream(body: unknown, signal: AbortSignal): Promise<DeviceStream> {
    const generation = await this.inOrg(() => this.generation(false, body));
    if (!this.serving || generation === undefined) throw new DeviceOfflineError(this.deviceId);
    return this.streams.openStream(
      body,
      signal,
      async () => generation === (await this.inOrg(() => this.generation(false, body))),
    );
  }

  get deviceId(): string {
    return this.identity.deviceId;
  }

  /**
   * Runs `fn` in the device's org (RLS spec §5.3: per-event work of a long connection enters the
   * org its credential resolved). Socket listeners run in the emitter's async context, not the
   * one that registered them, so each enters it again.
   */
  inOrg<T>(fn: () => T): T {
    // never throw inside a socket listener: a device without an org (impossible by the schema)
    // runs unscoped, which fails closed
    const { orgId } = this.identity;
    return orgId ? withOrgScope(orgId, fn) : withoutOrgScope(fn);
  }

  start(): void {
    // the timers armed here keep this scope (timers carry their creator's async context)
    this.inOrg(() => this.arm());
  }

  private arm(): void {
    const { socket } = this;
    this.helloTimer = setTimeout(
      () => this.close(DEVICE_CLOSE.protocol, "hello expected"),
      HELLO_TIMEOUT_MS,
    );
    this.schedulePing();
    socket.on("pong", (data) => {
      if (data.length) {
        this.probes.get(data.toString("hex"))?.pong();
        return;
      }
      this.missedPongs = 0;
      this.inOrg(() => this.traffic());
    });
    socket.on("message", (data, isBinary) => {
      if (this.state === "closed") return;
      this.inOrg(() => this.traffic());
      if (isBinary) {
        this.inOrg(() => this.onBinary(data)).catch((e: unknown) => this.failed("a frame", e));
        return;
      }
      const text = rawDataToBuffer(data).toString("utf8");
      this.inOrg(() => this.onFrame(text)).catch((e: unknown) => this.failed("a frame", e));
    });
    socket.on("close", () => {
      this.inOrg(() => this.shutdown()).catch((e: unknown) => this.failed("the close", e));
    });
  }

  /** @internal Routes a binary WebSocket message through the connection's frame handler. */
  onBinary(data: Buffer | ArrayBuffer | Buffer[]): Promise<void> {
    return handleBinaryFrame(this, data);
  }

  /** @internal Routes a JSON text WebSocket message through the connection's frame handler. */
  onFrame(text: string): Promise<void> {
    return handleTextFrame(this, text);
  }

  /**
   * A rejection of this connection's own handling (a frame, the close): logged and the socket
   * closed 1011 (the machine reconnects). A socket listener never lets a rejection escape: an
   * unhandled one would end the kernel process.
   */
  private failed(during: string, e: unknown): void {
    try {
      this.gw.log.warn(`device connection failed handling ${during}`, {
        deviceId: this.deviceId,
        error: errMsg(e),
      });
      this.close(DEVICE_CLOSE.internal, "internal error").catch(() => {});
    } catch {
      // the logger or the socket failed too: nothing left to report to
    }
  }

  welcome(hello: HelloFrame, consent: MachineConsent | undefined): Promise<void> {
    return runWelcome(this, hello, consent);
  }

  store(res: { id: string; body?: unknown }, notSent?: string): Promise<void> {
    return storeDeviceResult(this, res, notSent);
  }

  /**
   * Runs a write of the machine's consent while this connection holds the device's lease: one that
   * no longer holds it (closed, replaced, taken over) writes nothing. {@link shutdown} waits for a
   * running one before it releases the lease, so a newer connection of the device (which claims
   * the lease only after) records its hello's consent after it: an old socket's late report never
   * lands over the new connection's.
   */
  whileHolding(write: () => Promise<unknown>): Promise<void> {
    if (this.state !== "holding") return Promise.resolve();
    const running = write().then(() => {});
    this.consentWrites = this.consentWrites.then(() => running.catch(() => {}));
    return running;
  }

  startObservations(cap: number): void {
    this.observations = this.gw.observations.open(
      this.socket,
      this.identity,
      { deviceId: this.deviceId, token: this.token, connectionId: this.connectionId },
      cap,
      () => this.serving && this.lease?.lost.aborted === false && this.gw.maxFrameBytes() >= cap,
    );
  }

  /** Subscribes for this connection; a subscription that completes after the close is ended. */
  async subscribe(topic: string, handler: (payload: unknown) => void): Promise<void> {
    const unsubscribe = await this.gw.bus.subscribe(topic, handler);
    if (this.state === "closed") await unsubscribe().catch(() => {});
    else this.unsubscribes.push(unsubscribe);
  }

  /** Queues one drain of the request list after the ones already queued. */
  drain(): void {
    this.chain = this.chain
      .then(() => this.inOrg(() => drainRequestQueue(this)))
      .catch((e: unknown) => {
        this.gw.log.warn("device request drain failed", {
          deviceId: this.deviceId,
          error: errMsg(e),
        });
      });
  }

  withdrawFixture(signal: AbortSignal): Promise<void> {
    return withdrawIsolatedFixture(this, signal);
  }

  fixtureDrain(): boolean {
    return this.draining;
  }

  /** The next ping (a chain of timeouts; the lease renewal is LockService's, not this timer's). */
  private schedulePing(): void {
    this.pingTimer = setTimeout(() => {
      this.ping();
      if (this.state !== "closed") this.schedulePing();
    }, this.gw.pingIntervalMs);
  }

  private ping(): void {
    if (this.state === "closed") return;
    if (this.missedPongs >= 2) {
      this.gw.log.info("device connection missed two pongs", { deviceId: this.deviceId });
      this.socket.terminate();
      void this.shutdown(); // never rejects
      return;
    }
    this.missedPongs++;
    this.socket.ping();
    // a backstop for a lost nudge (the bus delivers at most once)
    if (this.state === "holding" && this.ready) {
      this.streams.checkAll();
      void this.publishCapacity().then(
        () => {
          this.publishFailures = 0;
        },
        (e: unknown) => {
          // the key lives three pings: a transient failure is retried on the next ping, and
          // only failures that would let the key expire close the connection
          this.publishFailures++;
          this.gw.log.warn("could not publish a device connection's capacity", {
            deviceId: this.deviceId,
            failures: this.publishFailures,
            error: errMsg(e),
          });
          if (this.publishFailures >= MAX_PUBLISH_FAILURES)
            void this.close(DEVICE_CLOSE.internal, "Capacity publication failed; reconnect");
        },
      );
      this.drain();
      this.observations?.heartbeat();
    }
    if (this.state === "holding" && Date.now() - this.lastAuth >= this.gw.reauthEveryMs) {
      this.lastAuth = Date.now();
      void this.reauthenticate();
    }
  }

  /**
   * The credential still stands (membership, org and device are read live); a deleted device
   * closes as deleted, like its revocation does. Then the device's provider is still on
   * ({@link checkProvider}): the backstop that bounds a lost switch-off notice to one period.
   */
  private async reauthenticate(): Promise<void> {
    try {
      const id = await this.gw.machines.authenticate(this.credential);
      if (id === null || id.machineId !== this.identity.machineId) {
        const deleted = await this.gw.machines.isDeviceDeleted(this.deviceId);
        this.closeReason = deleted ? "deleted" : "revoked";
        this.close(
          DEVICE_CLOSE.revoked,
          deleted ? "the device was deleted" : "the machine was disconnected",
        );
        return;
      }
      await this.checkProvider();
    } catch (e) {
      this.gw.log.warn("could not re-check a device credential", {
        deviceId: this.deviceId,
        error: errMsg(e),
      });
    }
  }

  /**
   * The periodic check of the device's provider: reads only its switch state
   * (`DialInHandlers.switchedOff`) and closes the machine with {@link DEVICE_CLOSE.providerOff}
   * when it is switched off ({@link closeProviderOff}). A read that fails throws, and the caller
   * keeps the connection (the next check reads again).
   */
  private async checkProvider(): Promise<void> {
    if (this.state !== "holding") return;
    if (await this.gw.handlers.switchedOff(this.identity.orgId, this.provider))
      await this.closeProviderOff();
  }

  /**
   * The device's provider is switched off: unless `owe` is false (the switch-off notice, whose
   * transaction owed them), owes the stop of the host services on the device not owed yet
   * (`DialInMachines.oweProviderOffStops`; a failure is logged), then closes with
   * {@link DEVICE_CLOSE.providerOff}. Runs once per connection: frames arriving meanwhile start
   * no second backstop transaction.
   */
  async closeProviderOff(owe = true): Promise<void> {
    if (this.state === "closed" || this.closingProviderOff) return;
    this.closingProviderOff = true;
    if (owe) await this.inOrg(() => this.gw.oweProviderOffStops(this.identity));
    this.gw.log.info("device provider switched off; closing its machine", {
      deviceId: this.deviceId,
      machineId: this.identity.machineId,
    });
    await this.close(DEVICE_CLOSE.providerOff, "the device's provider is switched off");
  }

  private traffic(): void {
    const now = Date.now();
    if (now - this.lastTouch < TOUCH_EVERY_MS) return;
    this.lastTouch = now;
    this.gw.machines.touch(this.identity.machineId).catch((e: unknown) => {
      this.gw.log.warn("could not mark a machine seen", {
        deviceId: this.deviceId,
        error: errMsg(e),
      });
    });
  }

  /** Closes the socket with `code` and hands the lease back; idempotent. */
  close(code: number, reason: string): Promise<void> {
    if (this.state !== "closed") {
      try {
        this.socket.close(code, reason);
      } catch {
        this.socket.terminate();
      }
    }
    return this.shutdown();
  }

  /**
   * Stops timers and subscriptions, releases the lease (a lost one is abandoned) and tells the
   * provider that accepted the hello why the connection ended (`onClose`).
   */
  shutdown(): Promise<void> {
    if (this.released) return this.released;
    this.state = "closed";
    this.restart = undefined;
    this.observations?.close();
    this.callbackQueue?.dispose();
    this.ready = false;
    clearTimeout(this.helloTimer);
    clearTimeout(this.pingTimer);
    const lease = this.lease;
    // never rejects: timers, listeners and chains call close() without awaiting it
    this.released = (async () => {
      this.ended.abort();
      for (const probe of this.probes.values()) probe.cancel();
      this.streams.closeAll();
      // a consent write already running ends before a newer connection can claim the lease
      await this.consentWrites;
      try {
        await this.gw.redis.del(deviceTransportKey(this.deviceId, this.token));
        if (lease) {
          if (lease.lost.aborted) lease.abandon();
          else await lease.release();
          await this.gw.redis.eval(
            DELETE_ADDR,
            2,
            deviceLeaseKey(this.deviceId),
            deviceHolderAddrKey(this.deviceId),
            this.token,
          );
        }
      } catch (e) {
        this.gw.log.warn("could not release a device lease", {
          deviceId: this.deviceId,
          error: errMsg(e),
        });
      }
      await Promise.all(this.unsubscribes.splice(0).map((u) => u().catch(() => {})));
      if (lease) {
        this.gw.log.info("device disconnected", {
          deviceId: this.deviceId,
          machineId: this.identity.machineId,
        });
      }
      await this.gw.finish(this, () => this.tellClosed());
    })().catch((e: unknown) => {
      this.gw.forget(this);
      this.gw.log.warn("could not end a device connection", {
        deviceId: this.deviceId,
        error: errMsg(e),
      });
    });
    return this.released;
  }

  /** The machine and connection a provider callback is about (a fresh object per call). */
  info(): DialInConnectionInfo {
    return {
      machineId: this.identity.machineId,
      connectionId: this.connectionId,
      orgId: this.identity.orgId,
    };
  }

  /** The provider's `onClose`, after the lease is handed back; its failure is only logged. */
  private async tellClosed(): Promise<void> {
    const accepted = this.accepted;
    this.accepted = undefined;
    const handler = accepted?.handler;
    if (!handler?.onClose) return;
    const deadline = new Error("close deadline");
    let timer: NodeJS.Timeout | undefined;
    try {
      // The connection signal is already aborted. Bound cleanup independently, after release.
      await Promise.race([
        this.inOrg(() => handler.onClose?.(this.deviceId, this.closeReason, this.info())),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(deadline), DEVICES_STOP_MS);
        }),
      ]);
    } catch (error) {
      this.gw.log.warn("device provider failed onClose", {
        deviceId: this.deviceId,
        code: error === deadline ? "timeout" : "failed",
      });
    } finally {
      clearTimeout(timer);
    }
  }
}
