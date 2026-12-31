import {
  DeviceOfflineError,
  type DeviceStream,
  DIAL_IN_PROTOCOL_RE,
  DialInStreamElsewhereError,
  type ExtensionContext,
} from "@capybara-hq/plugin-sdk";
import type { WebSocket } from "@fastify/websocket";
import { Inject, Injectable } from "@nestjs/common";
import type { Redis } from "ioredis";
import { openLocalReadHolder } from "../conversations/external/service/local-read-holder.js";
import type { Keyring } from "../ctx/secrets.js";
import type { DeviceProviderOffNotice } from "../device-access/host-service-stop.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../infra/database/org-scope.js";
import { LockService } from "../infra/lock/lock.service.js";
import { KERNEL_BUS, KERNEL_LOGGER, KEYRING, REDIS } from "../infra/tokens.js";
import type { KernelIsolationTestSeams } from "../lifecycle/tokens.js";
import type { KernelLogger } from "../log.js";
import { ServiceNetworks } from "../sandbox/service-networks.js";
import { DialInAccess } from "./access.js";
import { CallbackBytes } from "./callback-limits.js";
import { DeviceSettingsPush } from "./device-settings.js";
import { DeviceConnection } from "./gateway/connection.js";
import {
  CLAIM_RETRY_MS,
  CLAIM_TIMEOUT_MS,
  DEVICE_CLOSE,
  errMsg,
  formatInternalHost,
  HELLO_TIMEOUT_MS,
  MAX_EVENTS_IN_FLIGHT,
  PING_INTERVAL_MS,
  REAUTH_EVERY_MS,
  withinDeviceLimit,
} from "./gateway/protocol.js";
import {
  dispatchRestartNotice,
  type RestartChannel,
  resumeRestart,
} from "./gateway/restart-dispatch.js";
import type { ConnectionHandle, DialInAdmission, GatewayHost } from "./gateway/types.js";
import { GatewayObservations } from "./gateway-observations.js";
import { GatewayRestarts } from "./gateway-restarts.js";
import { READ_ADDR } from "./gateway-scripts.js";
import { DialInHandlers } from "./handlers.js";
import { deviceHolderAddrKey, deviceLeaseKey } from "./keys.js";
import { MachineConsents } from "./machine-consent.js";
import { DialInMachines, type MachineIdentity } from "./machines.js";
import { requireDeviceFixture } from "./relay.js";
import { STREAM_OPEN_TIMEOUT_MS } from "./streams.js";

export {
  CLAIM_RETRY_MS,
  CLAIM_TIMEOUT_MS,
  DEVICE_CLOSE,
  type DialInAdmission,
  HELLO_TIMEOUT_MS,
  MAX_EVENTS_IN_FLIGHT,
  PING_INTERVAL_MS,
};

/**
 * The gateway role's half of the dial-in relay (environments spec §13.4): holds the WebSocket
 * connections of connected machines (`GET /device/connect`, routes.ts) and speaks the dial-in
 * envelope with them. One connection per device across replicas, under the lease
 * `capk:device-lease:<deviceId>` (the newest connection wins: it publishes
 * `device.takeover.<deviceId>` and the holder lets go). A hello is answered by the device's
 * provider (`DialInHandler.onHello`, {@link DialInHandlers}) once the lease is held; only an
 * accepted hello gets `ready`. The holder drains `capk:device-req:<deviceId>` on every
 * `device.req.<deviceId>` nudge, once after `ready` and on every ping, marking each forwarded
 * request taken for its device (`capk:device-taken:<id>`, TTL the reconnect grace plus the
 * request's deadline plus a margin). A `res` is accepted only for a request taken for the socket's
 * device: it is stored under `capk:device-res:<id>` for the rest of that TTL and published on
 * `device.res.<id>`. An `event` goes to the provider's `onFrame` (a machine's consent report,
 * in the hello and in a `consent` event, is recorded first, `MachineConsents`); the close to its
 * `onClose`.
 * `device.revoked.<deviceId>` closes the connection of that machine only (ruling R16). Device
 * streams ({@link DialInStreams}) run straight over the socket, so only the holder opens them; it
 * writes its internal address under `capk:device-holder-addr:<deviceId>` next to the lease for
 * the other replicas to hop to. The sockets are this process's own; everything other replicas
 * need is in Redis.
 */
@Injectable()
export class DialInGateway implements GatewayHost {
  readonly callbackBytes = new CallbackBytes();
  private installation: { db: KernelDb; signal: AbortSignal } | undefined;
  private boot: { dispose: () => Promise<void> } | undefined;
  isolatedFixture() {
    return this.installation;
  }

  /**
   * Isolated serving as every gateway replica installs it at boot: a device-local connection
   * also takes isolated items (one queue peek when its ordinary queue is empty). Only an isolated
   * relay capture enqueues them, and only for a revision placed isolated: none before the 5.3a
   * marking.
   */
  onApplicationBootstrap() {
    if (this.installation || !(this.kdb instanceof KernelDb)) return;
    this.boot = this.install(this.kdb);
  }

  /** The boot installation ends with the process: its controller aborts, its connections withdraw. */
  async onApplicationShutdown() {
    const boot = this.boot;
    this.boot = undefined;
    await boot?.dispose();
  }

  /**
   * Test seam: isolated serving under the named test admission. It supersedes the boot
   * installation; a second test installation is refused.
   */
  async installIsolatedForTest(db: KernelDb, options: KernelIsolationTestSeams) {
    requireDeviceFixture(db, options);
    if (this.installation && !this.boot) throw new Error("Fixture already installed");
    const boot = this.boot;
    this.boot = undefined;
    this.installation = undefined;
    // the boot installation's connections withdraw before the test one serves
    await boot?.dispose();
    if (this.installation) throw new Error("Fixture already installed");
    return this.install(db);
  }

  private install(db: KernelDb) {
    const controller = new AbortController();
    const fixture = { db, signal: controller.signal };
    this.installation = fixture;
    return {
      draining: (id: string) =>
        this.installation === fixture
          ? [...this.connections].find((c) => c.connectionId === id)?.fixtureDrain()
          : undefined,
      dispose: async () => {
        controller.abort();
        if (this.installation === fixture) this.installation = undefined;
        await Promise.all([...this.connections].map((c) => c.withdrawFixture(controller.signal)));
      },
    };
  }

  /** This replica's open connections (the sockets cannot live anywhere else). */
  private readonly connections = new Set<ConnectionHandle>();
  private readonly closing = new Set<Promise<void>>();
  private stopping = false;
  /** How often connections are pinged ({@link PING_INTERVAL_MS}; a test seam). */
  pingIntervalMs = PING_INTERVAL_MS;
  settlementTimeoutMs = 30000;
  /** How long a machine has to answer a stream open ({@link STREAM_OPEN_TIMEOUT_MS}; test seam). */
  streamOpenTimeoutMs = STREAM_OPEN_TIMEOUT_MS;
  /** How often a held connection re-checks its credential ({@link REAUTH_EVERY_MS}; test seam). */
  reauthEveryMs = REAUTH_EVERY_MS;

  constructor(
    @Inject(DialInMachines)
    readonly machines: Pick<
      DialInMachines,
      | "authenticate"
      | "isDeviceDeleted"
      | "recordConnect"
      | "reportProcessGroup"
      | "settlement"
      | "confirmSettlement"
      | "challengeDebt"
      | "acceptDebt"
      | "oweConnectedReductions"
      | "oweConnectedStops"
      | "dispatchGeneration"
      | "touch"
      | "oweProviderOffStops"
    >,
    @Inject(DialInHandlers) readonly handlers: Pick<DialInHandlers, "forDevice" | "switchedOff">,
    @Inject(LockService) readonly locks: Pick<LockService, "hold">,
    @Inject(KERNEL_BUS) readonly bus: ExtensionContext["bus"],
    @Inject(REDIS) readonly redis: Redis,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(KERNEL_LOGGER) readonly log: Pick<KernelLogger, "info" | "warn">,
    @Inject(DialInAccess) access: Pick<DialInAccess, "serveStreams">,
    /** The consent reports of connected machines (mid-connection `consent` events). */
    @Inject(MachineConsents) readonly consents: Pick<MachineConsents, "record">,
    @Inject(ServiceNetworks) readonly networks: Pick<ServiceNetworks, "access">,
    @Inject(DeviceSettingsPush) readonly settings: Pick<DeviceSettingsPush, "sendCurrent">,
    /** Verifies isolated items' admission MACs (`admission-mac.ts`). */
    @Inject(KEYRING) readonly keyring: Keyring,
    /** The database the boot installation reads isolated facts from. */
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(GatewayRestarts) private readonly restarts: GatewayRestarts,
    @Inject(GatewayObservations) readonly observations: GatewayObservations,
  ) {
    // ctx.dialIn.openStream on this process reaches the sockets this gateway holds
    access.serveStreams(this);
  }

  /**
   * This replica's internal origin for device stream hops: `gateway.internalUrl`, else
   * `http://<host>:<http.port>` (with `http.port` 0, the port the connection arrived on). The host
   * is `http.host` when it names one address (a replica on 127.0.0.1 is reached there), otherwise,
   * for a wildcard listener, this machine's hostname.
   */
  internalAddress(localPort?: number): string {
    const c = this.config.get();
    if (c.gateway.internalUrl !== undefined) return c.gateway.internalUrl.replace(/\/+$/, "");
    const port = c.http.port !== 0 ? c.http.port : (localPort ?? 0);
    const host = formatInternalHost(c.http.host);
    return `http://${host}:${port}`;
  }

  restartWakeup(payload: unknown): void {
    void dispatchRestartNotice(this.restarts, this.connections, payload).catch(() => {
      this.log.warn("Restart wakeup dispatch unavailable");
    });
  }

  // Read before recordConnect can establish the first pin. This check only
  // negotiates transport. Every challenge still revalidates its own authority.
  async hasRestartPin(identity: MachineIdentity, pin: string): Promise<boolean> {
    const row = await this.kdb.db
      .selectFrom("device_machines")
      .select("id")
      .where("org_id", "=", identity.orgId)
      .where("account_id", "=", identity.accountId)
      .where("device_id", "=", identity.deviceId)
      .where("id", "=", identity.machineId)
      .where("revoked_at", "is", null)
      .where("program_run_id", "is not", null)
      .where("debt_key_unavailable", "=", false)
      .where("debt_commitment", "=", pin)
      .executeTakeFirst();
    return row !== undefined;
  }

  receiveRestart(channel: RestartChannel, wire: Uint8Array): Promise<boolean> {
    return channel.receive(this.restarts, wire);
  }

  resumeRestart(channel: RestartChannel): void {
    void resumeRestart(this.restarts, channel).catch(() => {
      this.log.warn("Restart reconnect dispatch unavailable");
    });
  }

  /** The connection of `deviceId` this replica holds and serves, if any. */
  private serving(deviceId: string): ConnectionHandle | undefined {
    for (const c of this.connections) if (c.deviceId === deviceId && c.serving) return c;
    return undefined;
  }

  /** Internal holder only. This never dials a device or follows a reconnect. */
  openLocalRead(
    host: Parameters<typeof openLocalReadHolder>[1],
    slot: Parameters<typeof openLocalReadHolder>[2],
    remainingMs: number,
    policy: Parameters<typeof openLocalReadHolder>[4],
  ) {
    return openLocalReadHolder((id) => this.serving(id), host, slot, remainingMs, policy);
  }

  /** Whether this replica holds `deviceId`'s machine socket (past `ready`). */
  holdsLocally(deviceId: string): boolean {
    return this.serving(deviceId) !== undefined;
  }

  /**
   * The id of the connection this replica serves `deviceId`'s machine on, or undefined. A bound
   * isolated stream fixes it at mint and ends once it changes (a reconnect, another holder).
   */
  servingConnectionId(deviceId: string): string | undefined {
    return this.serving(deviceId)?.connectionId;
  }

  /**
   * The internal address of the gateway replica holding `deviceId`'s machine
   * (`capk:device-holder-addr:<deviceId>`, read under the current lease token), or null when no
   * replica holds it or its holder has not recorded its address yet.
   */
  async holderAddress(deviceId: string): Promise<string | null> {
    const r = await this.redis.eval(
      READ_ADDR,
      2,
      deviceLeaseKey(deviceId),
      deviceHolderAddrKey(deviceId),
    );
    return typeof r === "string" ? r : null;
  }

  /**
   * Opens a stream to `deviceId`'s machine over the socket this replica holds
   * ({@link DialInStreams}). Throws `DialInStreamElsewhereError` when another replica holds it
   * (hop to {@link holderAddress}), `DeviceOfflineError` when none does.
   */
  async openStream(
    deviceId: string,
    body: unknown,
    signal: AbortSignal,
    expectedConnectionId?: string,
  ): Promise<DeviceStream> {
    const conn = this.serving(deviceId);
    if (conn && expectedConnectionId !== undefined && conn.connectionId !== expectedConnectionId)
      throw new DeviceOfflineError(deviceId);
    if (conn !== undefined) return conn.openStream(body, signal);
    const holder = await this.redis.get(deviceLeaseKey(deviceId));
    // a connection of this replica still claiming or before ready is not elsewhere
    const mine = [...this.connections].some((c) => c.token === holder);
    if (holder !== null && !mine) throw new DialInStreamElsewhereError(deviceId);
    throw new DeviceOfflineError(deviceId);
  }

  graceMs(): number {
    return this.config.get().devices.dialIn.reconnectGraceSeconds * 1000;
  }

  leaseTtlMs(): number {
    return this.config.get().devices.dialIn.leaseTtlMs;
  }

  maxFrameBytes(): number {
    return this.config.get().devices.dialIn.maxFrameBytes;
  }

  allowConnect(deviceId: string): Promise<boolean> {
    return withinDeviceLimit(this.redis, "connect", deviceId, 30);
  }

  /**
   * Who a `Bearer` machine credential stands for and the provider serving its device (checked
   * before the upgrade): null for an unknown or revoked credential.
   */
  async admit(credential: string): Promise<DialInAdmission> {
    // org-filter: deployment-wide lookup of a machine credential before its org is known
    const identity = await asPlatform("dial-in credential lookup", () =>
      this.machines.authenticate(credential),
    );
    if (identity === null) return null;
    const serving = await withOrgScope(identity.orgId, () =>
      this.handlers.forDevice(identity.deviceId),
    );
    return "unavailable" in serving
      ? { identity, unavailable: serving.unavailable }
      : { identity, serving };
  }

  /**
   * Serves one upgraded socket of a machine until it closes, speaking `protocol` (the route
   * admitted it). The credential and the provider are checked again here, with the socket paused,
   * so a credential revoked or a provider switched off since the upgrade check never gets a
   * connection.
   */
  async accept(
    socket: WebSocket,
    credential: string,
    protocol: string,
    localPort?: number,
  ): Promise<void> {
    socket.pause();
    try {
      if (this.stopping) {
        socket.close(DEVICE_CLOSE.shutdown, "shutting down");
        return;
      }
      const admission = await this.admit(credential);
      if (socket.readyState !== socket.OPEN) return;
      if (this.stopping) {
        socket.close(DEVICE_CLOSE.shutdown, "shutting down");
        return;
      }
      if (!admission) {
        socket.close(DEVICE_CLOSE.revoked, "Reconnect with a current credential");
        return;
      }
      if ("unavailable" in admission && admission.unavailable === "off") {
        // terminal for the program: it stops its host services (owed here too, as a backstop)
        await this.oweProviderOffStops(admission.identity);
        if (socket.readyState === socket.OPEN)
          socket.close(DEVICE_CLOSE.providerOff, "the device's provider is switched off");
        return;
      }
      if (
        !("serving" in admission) ||
        admission.serving.protocol !== protocol ||
        !DIAL_IN_PROTOCOL_RE.test(protocol)
      ) {
        socket.close(DEVICE_CLOSE.protocol, "the device's provider is unavailable");
        return;
      }
      const conn = new DeviceConnection(
        this,
        socket,
        admission.identity,
        credential,
        protocol,
        localPort,
        admission.serving.plugin,
      );
      this.connections.add(conn);
      conn.start();
    } catch (error) {
      this.log.warn("could not authenticate a device connection", { error: errMsg(error) });
      socket.close(DEVICE_CLOSE.internal, "Authentication unavailable; reconnect");
    } finally {
      socket.resume();
    }
  }

  /**
   * How many devices this process holds the connection of (replica presence reports it): only
   * sockets past the hello that hold their device's lease, so a socket still claiming or being
   * replaced by a newer one does not count a device twice.
   */
  connectionCount(): number {
    let n = 0;
    for (const c of this.connections) if (c.serving) n++;
    return n;
  }

  /**
   * The switch-off notice (`device.provider-off`, published by the `device-provider-off` job the
   * switch-off's transaction owed): the provider's switch state is read once per org among the
   * connections this replica holds of its devices (in `orgId`, every org when null), and those of
   * an org where it is off are closed with {@link DEVICE_CLOSE.providerOff} (a notice that raced
   * a switch-on closes nothing; a read that fails leaves the org to its connections' own checks).
   */
  async providerOff(notice: DeviceProviderOffNotice): Promise<void> {
    // one switch-state read per org, then a close of each of its connections (no DB work each:
    // the switch-off's transaction owed their stops)
    const byOrg = new Map<string, ConnectionHandle[]>();
    for (const c of this.connections) {
      if (c.state === "closed" || c.provider !== notice.provider) continue;
      if (notice.orgId !== null && c.identity.orgId !== notice.orgId) continue;
      const list = byOrg.get(c.identity.orgId) ?? [];
      list.push(c);
      byOrg.set(c.identity.orgId, list);
    }
    for (const [orgId, conns] of byOrg) {
      let off: boolean;
      try {
        off = await withOrgScope(orgId, () => this.handlers.switchedOff(orgId, notice.provider));
      } catch (e) {
        // the connections' own checks read again
        this.log.warn("could not read a device provider's switch", {
          orgId,
          plugin: notice.provider,
          error: errMsg(e),
        });
        continue;
      }
      if (off) await Promise.all(conns.map((c) => c.closeProviderOff(false)));
    }
  }

  /** @internal owes a device's host service stops (logged on failure, never thrown). */
  async oweProviderOffStops(identity: MachineIdentity): Promise<void> {
    try {
      await withOrgScope(identity.orgId, () =>
        this.machines.oweProviderOffStops(identity.orgId, identity.deviceId),
      );
    } catch (e) {
      this.log.warn("could not owe a device's host service stops", {
        deviceId: identity.deviceId,
        error: errMsg(e),
      });
    }
  }

  /** @internal Keep a bounded terminal notification visible to drain after dropping the socket. */
  async finish(conn: ConnectionHandle, notify: () => Promise<void>): Promise<void> {
    this.forget(conn);
    const notification = Promise.resolve().then(notify);
    this.closing.add(notification);
    try {
      await notification;
    } finally {
      this.closing.delete(notification);
    }
  }

  /** @internal a connection that ended. */
  forget(conn: ConnectionHandle): void {
    this.connections.delete(conn);
  }

  /** Closes every connection (1001) and hands their leases back. */
  async stop(): Promise<void> {
    this.stopping = true;
    await Promise.all(
      [...this.connections]
        .map((c) => c.close(DEVICE_CLOSE.shutdown, "shutting down"))
        .concat([...this.closing]),
    );
  }
}
