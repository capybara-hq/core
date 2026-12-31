import type {
  DebtReceipt,
  DeviceStream,
  DialInConnectionInfo,
  DialInMachineFrame,
  ExtensionContext,
  MachineConsent,
} from "@capybara-hq/plugin-sdk";
import type { WebSocket } from "@fastify/websocket";
import type { Redis } from "ioredis";
import type { Keyring } from "../../ctx/secrets.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import type { LeaseHandle, LockService } from "../../infra/lock/lock.service.js";
import type { KernelLogger } from "../../log.js";
import type { ServiceNetworks } from "../../sandbox/service-networks.js";
import type { CallbackBytes, CallbackQueue } from "../callback-limits.js";
import type { DeviceSettingsPush } from "../device-settings.js";
import type { GatewayObservations } from "../gateway-observations.js";
import type { DialInHandlers, DialInServing, DialInUnavailable } from "../handlers.js";
import type { ConnectedCallbacks } from "../isolated-connections.js";
import type { MachineConsents } from "../machine-consent.js";
import type { DialInMachines, MachineIdentity } from "../machines.js";
import type { ObservationController } from "../observation-connection.js";
import type { DialInStreams } from "../streams.js";
import type { RestartChannel } from "./restart-dispatch.js";
import type { SessionReadLane } from "./session-read-binding.js";

/** What the device connection route learns before the upgrade: who connects and what it speaks. */
export type DialInAdmission =
  | { identity: MachineIdentity; serving: DialInServing }
  | { identity: MachineIdentity; unavailable: DialInUnavailable["unavailable"] }
  | null;

/** Why a provider's `onClose` is called. */
export type CloseReason = "offline" | "replaced" | "revoked" | "deleted";

export type ConnectionState = "hello" | "claiming" | "holding" | "closed";

export interface IsolatedFixture {
  db: KernelDb;
  signal: AbortSignal;
}

export interface ProbeEntry {
  pong: () => void;
  cancel: () => void;
}

export type SettlementReceipt = Extract<DialInMachineFrame, { type: "settled" }>;
export type HelloFrame = Extract<DialInMachineFrame, { type: "hello" }>;

/** Minimal handle the gateway holds for each open machine socket. */
export interface ConnectionHandle {
  readonly sessionReads?: SessionReadLane | undefined;
  readonly restart?: RestartChannel | undefined;
  readonly token: string;
  readonly connectionId: string;
  readonly deviceId: string;
  readonly identity: MachineIdentity;
  readonly provider: string;
  readonly state: ConnectionState;
  readonly serving: boolean;
  start(): void;
  openStream(body: unknown, signal: AbortSignal): Promise<DeviceStream>;
  close(code: number, reason: string): Promise<void>;
  closeProviderOff(owe?: boolean): Promise<void>;
  withdrawFixture(signal: AbortSignal): Promise<void>;
  fixtureDrain(): boolean;
}

/** Narrow live host surface `DeviceConnection` reads from `DialInGateway`. */
export interface GatewayHost {
  hasRestartPin(identity: MachineIdentity, pin: string): Promise<boolean>;
  resumeRestart(channel: RestartChannel): void;
  receiveRestart(channel: RestartChannel, wire: Uint8Array): Promise<boolean>;
  readonly callbackBytes: CallbackBytes;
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
  >;
  readonly handlers: Pick<DialInHandlers, "forDevice" | "switchedOff">;
  readonly locks: Pick<LockService, "hold">;
  readonly bus: ExtensionContext["bus"];
  readonly redis: Redis;
  readonly log: Pick<KernelLogger, "info" | "warn">;
  readonly consents: Pick<MachineConsents, "record">;
  readonly networks: Pick<ServiceNetworks, "access">;
  readonly settings: Pick<DeviceSettingsPush, "sendCurrent">;
  readonly keyring: Keyring;
  readonly observations: GatewayObservations;
  pingIntervalMs: number;
  settlementTimeoutMs: number;
  streamOpenTimeoutMs: number;
  reauthEveryMs: number;
  isolatedFixture(): IsolatedFixture | undefined;
  internalAddress(localPort?: number): string;
  graceMs(): number;
  leaseTtlMs(): number;
  maxFrameBytes(): number;
  oweProviderOffStops(identity: MachineIdentity): Promise<void>;
  finish(conn: ConnectionHandle, notify: () => Promise<void>): Promise<void>;
  forget(conn: ConnectionHandle): void;
}

/** Live per-connection adapter passed into gateway submodules (no circular imports). */
export interface ConnectionContext {
  sessionReads?: SessionReadLane | undefined;
  restartIngress?: { pending: number; tail: Promise<void> };
  restart?: RestartChannel | undefined;
  readonly gw: GatewayHost;
  readonly socket: WebSocket;
  readonly identity: MachineIdentity;
  readonly credential: string;
  readonly protocol: string;
  readonly provider: string;
  readonly fixture: IsolatedFixture | undefined;
  readonly streams: DialInStreams;
  readonly token: string;
  readonly connectionId: string;
  readonly deviceId: string;
  readonly ended: AbortController;
  readonly probes: Map<string, ProbeEntry>;
  readonly serving: boolean;
  state: ConnectionState;
  lease: LeaseHandle | undefined;
  ready: boolean;
  draining: boolean;
  effectiveCap: number | undefined;
  binaryStreamData: boolean;
  programRunId: string | undefined;
  helloEpoch: string | undefined;
  observations: ObservationController | undefined;
  isolated: ConnectedCallbacks | undefined;
  callbackQueue: CallbackQueue | undefined;
  deferredReports: number;
  accepted: DialInServing | undefined;
  eventsInFlight: number;
  serviceEventDropWarned: boolean;
  accessInFlight: number;
  accessWrites: Promise<void>;
  handled: Promise<void>;
  chain: Promise<void>;
  closeReason: CloseReason;
  debtReceipt: ((frame: DebtReceipt) => void) | undefined;
  receipt: ((frame: SettlementReceipt) => void) | undefined;
  helloTimer: NodeJS.Timeout | undefined;
  inOrg<T>(fn: () => T): T;
  ownsLease(): Promise<boolean>;
  current(cleanup: boolean, body?: unknown): Promise<boolean>;
  whileHolding(write: () => Promise<unknown>): Promise<void>;
  publishCapacity(): Promise<void>;
  subscribe(topic: string, handler: (payload: unknown) => void): Promise<void>;
  drain(): void;
  startObservations(cap: number): void;
  deliverCallback(text: string, recorded: boolean): Promise<undefined | "redeliver">;
  welcome(hello: HelloFrame, consent: MachineConsent | undefined): Promise<void>;
  store(res: { id: string; body?: unknown }, notSent?: string): Promise<void>;
  close(code: number, reason: string): Promise<void>;
  closeProviderOff(owe?: boolean): Promise<void>;
  info(): DialInConnectionInfo;
}
