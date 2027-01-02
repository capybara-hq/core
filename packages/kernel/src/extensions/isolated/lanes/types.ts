import type { StaticExtensionManifest } from "@capybara-hq/plugin-sdk";
import type { IsolatedCapacity } from "../../../config/capacity-presets.js";
import type { LocalReadScope } from "../../../device-access/local-read-person.js";
import type { ExternalCallCorrelation } from "../../../infra/logging/refusal-diagnostics.js";
import type { LinkedSignal } from "../../../linked-signal.js";
import type { ViewerSnapshot } from "../../../ui/viewer-binding.js";
import type { CapacityView, LaneBackend, SandboxStartOptions } from "../backend.js";
import type { CodecInvocation, CodecScope } from "../codecs/index.js";
import type { CredentialConfig, WorkspaceBinding } from "../credential-broker.js";
import type { LaneDemandSample, ServingDemand, ServingGroupKey } from "../demand.js";
import type { IsolatedServingReservation } from "../diagnostics.js";
import type { AdmissionIdentity, FairRequest, OrgAdmissionPolicy } from "../fair-queue.js";
import type { HttpExchange } from "../http-exchange.js";
import type { IsolatedLaneConfig } from "../lane-config.js";
import type {
  LaneGroup,
  LaneReservationState,
  ServingLaneClass,
  ServingMode,
  WorkKind,
} from "../lane-groups.js";
import type {
  AdmissionPath,
  CallLabels,
  IsolationObserver,
  LaneExitReason,
  LaneMode,
  LaneSnapshot,
  LaneStartFailure,
  RejectionReason,
} from "../metrics.js";
import type { ModelCredentialConfig } from "../model-credentials.js";
import type { PgAcquireReport } from "../pg-acquire-metrics.js";
import type { PgMultiplexer } from "../pg-multiplexer.js";
import type {
  PgUpstreamCredentialSource,
  PgUpstreamRefusal,
  UpstreamTarget,
} from "../pg-upstream.js";
import type { LaneRequestBus } from "../request-bus.js";
import {
  IsolatedRpcError,
  type IsolatedRpcErrorCode,
  type IsolatedRpcPeer,
  type ReservedRpcSlot,
} from "../rpc.js";
import type { setupGroupReason } from "../rpc-frame.js";
import type { StreamConsumer } from "../rpc-stream.js";
import type { SandboxCheck } from "../sandbox-diagnostic.js";
import type {
  DeviceExecPin,
  DeviceWork,
  InvocationMode,
  QueueDeadline,
  ServingRole,
} from "./helpers.js";
import type { IsolatedExtensionQuota, IsolatedRejection } from "./quota.js";

/** Invocation-local authority. No ticket or role lookup is shared across dispatches. */
export interface ModelLaneCall {
  readonly method: string;
  readonly sha512: string;
  readonly stream?: StreamConsumer;
  readonly routeEvidence?: import("../model-gateway.js").ModelRouteEvidence;
  /** A chat stream's idle watchdog (ms): the child's `ctx.net.fetch` inherits it (#2295). */
  readonly idleMs?: number;
  confirm(binding?: WorkspaceBinding): Promise<void>;
  read(payload: unknown): unknown;
  settle(reply: unknown, signal: AbortSignal): Promise<void>;
}

export interface Invocation {
  connectionCheck?: () => Promise<boolean>;
  dialInPull?: (handle: string) => Promise<unknown>;
  /** Hand the exec exchange its routing token immediately before dispatch. */
  onExecBound?: (pin: DeviceExecPin) => void;
  /** Required for cancellation. Also binds related stop work to that exact lane. */
  execPin?: DeviceExecPin;
  /** Selected by the kernel dispatcher, never copied from the child. */
  deviceWork?: DeviceWork;
  /** Validate the terminal result while the foreground lease is still charged. */
  settleExec?: (reply: unknown, signal: AbortSignal) => Promise<void>;
  arkDiscovery?: import("@capybara-hq/plugin-sdk").ArkDiscovery;
  model?: ModelLaneCall;
  orgId?: string | undefined;
  mode: InvocationMode;
  role?: ServingRole;
  /** Kernel-selected reservation type. Invocations without an explicit type are unary. */
  work?: WorkKind;
  /**
   * A leased invocation (plan task 3.2b): it may outlive the unary ceiling up to `hardMs`, in
   * terms the kernel renews while it is open (`RpcCallOptions.lease`). Kernel-selected only.
   */
  lease?: { hardMs: number };
  /** The kernel side of an HTTP route invocation (`http.*` broker methods; plan task 3.2b). */
  http?: HttpExchange;
  channel?: import("../codecs/channel.js").ChannelExchange;
  channelConfirm?: () => Promise<boolean>;
  channelProbe?: (signal: AbortSignal) => Promise<unknown>;
  /** Scheduling metadata supplied only by the kernel dispatcher. */
  admission?: AdmissionIdentity | undefined;
  diagnosticCallId?: string | undefined;
  /** Host-internal correlation for external-call refusal diagnostics (never sent to child). */
  refusalCorrelation?: ExternalCallCorrelation | undefined;
  /** When the traced call's preflight ended (`invoke-scope`, #2308); diagnostics only. */
  diagnosticScopeAt?: number | undefined;
  orgAdmissionPolicy?: OrgAdmissionPolicy | undefined;
  config?: unknown;
  signal?: AbortSignal | undefined;
  authoritySignal?: AbortSignal | undefined;
  /**
   * Absolute cutoff from trusted kernel dispatch, on the performance.now() clock. With a codec the
   * codec's deadline governs instead (re-based after a cold lane start); the bound invocation
   * carries the deadline in effect.
   */
  deadline?: number | undefined;
  codec?: CodecInvocation<unknown, unknown>;
  /** Only a binary result is allowed. Recheck the live owner binding on receipt. */
  localRead?: () => LocalReadScope;
  confirmLocalReadGrant?: () => Promise<boolean>;
  target?: import("../target-exchange.js").TargetExchange;
  /** Trusted method policy for the live call. */
  credentialConfig?: CredentialConfig | ModelCredentialConfig;
  /** Host-only proof that this exact startup listing is still the gate's probe. */
  storageProbe?: () => boolean;
  providerProbe?: boolean;
  privateSearch?: boolean;
  toolCall?: unknown;
  /**
   * A watched wait's watcher call (`watch: true`), never a handler's: only its `ifRunning`
   * `ctx.deviceAccess.request` reads it (5.1e PR 2b). Nothing else treats it as a tool call.
   */
  watchCall?: unknown;
  /**
   * A unary route invocation's host scope (5.1e PR 3b), never the child's: the `RouteCaller` the
   * kernel's route guard handed the handler, the viewer read once from the request while the
   * handler ran (or null), and the device access deadline, `DEVICE_ACCESS_ROUTE_BUDGET_MS` after
   * the call was received (`performance.now()` clock).
   */
  route?: {
    readonly caller: object;
    readonly viewer: ViewerSnapshot | null;
    readonly deadline: number;
  };
  /**
   * An org UI action's or query's person (5.1e PR 4p): the kernel's own handle, never the child's,
   * and the deadline of the UI call (`performance.now()` clock). The invocation's host service
   * calls run for it while both hold.
   */
  person?: {
    readonly handle: import("@capybara-hq/plugin-sdk").DevicePersonHandle;
    readonly deadline: number;
  };
  cleanup?: Set<() => Promise<unknown> | undefined>;
  /** `performance.now()` when the kernel took the call, for the call overhead metric. */
  receivedAt?: number;
  /** Whether the grant was checked against PostgreSQL for this call (a cold grant). */
  grantChecked?: boolean;
  /**
   * The connector session call this invocation is (plan task 3.2d): the only way the child's
   * `connector.callback` broker calls reach the session's kernel callbacks, and only while this
   * invocation is live.
   */
  connector?: IsolatedConnectorCallScope | undefined;
  /**
   * The request bus subscriptions of the lane the call is bound to (#1519 P3.2): set by the lanes
   * when they bind the call, never by its caller. `bus.subscribe` inside the call adds to it.
   */
  requestBus?: LaneRequestBus | undefined;
}

/** A connector session call's kernel side, as the broker reaches it (isolated/connector-adapter). */
export interface IsolatedConnectorCallScope {
  callback(id: unknown, payload: unknown, signal: AbortSignal): Promise<unknown>;
  /** Whether this session's `auth` issued `ref`: only its own session may claim a reference. */
  owns(ref: string): boolean;
  /**
   * Whether a broker request of this call may go to `url`: its origin is one of the session's
   * endpoint origins (the URL fields of the endpoint the kernel opened the session with), and the
   * call is live. Only the destination: `ctx.net`'s rules still decide the request.
   */
  reaches(url: URL): boolean;
  /**
   * The broker refused a request of this call: its destination (`reason` absent) or a `ctx.net`
   * rule (`reason`, the kernel's English text). The call then fails with an actionable ToolError
   * naming the host, unless the plugin threw its own ToolError.
   */
  refused(host: string, reason?: string): void;
}

/**
 * A session lease (plan task 3.2d): one admitted serving slot held on one lane for a pinned
 * session, across the session's calls (`IsolatedLanes.invokeOn`). It counts toward the lane's
 * capacity and keeps the lane from idle reaping and eviction while it lasts; it ends at its deadline
 * (the parent operation's, at most `ISOLATED_CALL_TIMEOUT_MS`), on `release()`, and at once
 * when its lane stops, dies or is revoked, or the lanes close: then `signal` aborts and every call
 * on it fails `closed`. It holds no database connection and no broker authority.
 */
export interface IsolatedSessionLease {
  readonly orgId: string;
  readonly signal: AbortSignal;
  /** Absolute, on the `performance.now()` clock. */
  readonly deadline: number;
  release(): void;
}

export type BrokerCall = (
  method: string,
  args: unknown[],
  invocation: Invocation,
  signal: AbortSignal,
  requester?: CodecScope,
) => Promise<unknown>;

export interface IsolatedLaneOptions {
  /**
   * Present only for a revision that provides `model-provider@2`: `sha512` is the archive digest
   * of the reviewed revision (the one its grant is bound to, never a child descriptor); its lanes
   * serve the model registration, keyed per serving role, and `warmRole` is the role warm targets
   * seed.
   */
  modelProvider?: { sha512: string; warmRole: ServingRole };
  staged?: boolean | undefined;
  /** Starts every lane's sandbox: the host's one backend (the `path` benchmarks: in process). */
  backend: LaneBackend;
  profile?:
    | Pick<import("../../deployment-profile.js").DeploymentProfileLease, "assertFresh">
    | undefined;
  /** The extension host incarnation shared by all its lanes. */
  session: string;
  /** The reviewed package tree and its file digests, checked again at every sandbox start. */
  package: SandboxStartOptions["package"];
  /**
   * Where the revision's PostgreSQL multiplexer reaches the server (a Unix socket, or TCP with
   * verified TLS). Absent: org lanes are refused, as they have no database.
   */
  postgres?: UpstreamTarget | undefined;
  entry: string;
  manifest: StaticExtensionManifest;
  /**
   * Whether the revision's kernel-derived permission set has tables (its migration SQL, as its
   * grant was reviewed; not the manifest's `migrations.tables` annotation). Only then does an
   * invocation's request carry its first database lease (#1519). Absent: none is pre-issued.
   */
  declaresTables?: boolean | undefined;
  configSchemas?: unknown;
  /**
   * The child's database endpoint: its login, database and a URL without a password, and the
   * extension's schema. The child authenticates to its lane's socket of the revision's PostgreSQL
   * multiplexer with `ISOLATED_DB_LEASE` tokens, one per connection of one invocation; the
   * multiplexer logs in upstream with the password `source` holds in the host.
   */
  credential: {
    login: string;
    url: string;
    database: string;
    schema: string;
    source: PgUpstreamCredentialSource;
  };
  /** The login's statement and idle-in-transaction timeouts, the multiplexer's watchdogs. */
  databaseTimeouts: { statementMs: number; idleInTransactionMs: number };
  socketDir: string;
  rls: "off" | "scoped" | "enforce";
  signal: AbortSignal;
  broker: BrokerCall;
  quota: IsolatedExtensionQuota;
  revision: string;
  demand?:
    | {
        configuredFloor(): number | undefined;
        report(samples: readonly LaneDemandSample[]): void;
        forget(orgId?: string): void;
        authorize(group: ServingGroupKey, staging: boolean): Promise<boolean>;
      }
    | undefined;
  /**
   * A lane failed: its sandbox exited unexpectedly (`exited`) or its start failed (`start_failed`).
   * The revision backs off for `retryAfterMs`. A guard capacity refusal is not a failure.
   */
  onCrash?: ((retryAfterMs: number, cause: "exited" | "start_failed") => void) | undefined;
  cleanupFault: () => void;
  /** Report a typed RPC error whose caller-facing result became a deadline error. */
  onMaskedInvokeError?: (code: IsolatedRpcErrorCode) => void;
  /**
   * A call failed in the child's own code (`failed`) and the child sent its error's sanitized
   * message (`childErrorDetail`): for the host's warn log only, never the caller. Not called for
   * an identity source's callbacks, whose refusals the kernel never logs (#1815, #1821).
   */
  onHandlerFailed?: (report: {
    /** The callback's kind (its id up to the first `:`), never the rest of the child's id. */
    callback: string;
    /**
     * The BOUND invocation, before its cleanup ran: the broker redacts the sensitive values it
     * recorded for it (`IsolatedBroker.childLogText`).
     */
    invocation: Invocation;
    message: string;
  }) => void;
  /** A call's request bus subscriptions dropped an event (queue full or too large): once a call. */
  onRequestBusDrop?: (orgId: string | undefined) => void;
  /**
   * A lane failed to start outside capacity or cancellation. Diagnostics carry a fixed RPC
   * category or allowlisted PID 1 observations.
   */
  onStartFailure?:
    | ((report: {
        mode: LaneMode;
        orgId?: string;
        failure: LaneStartFailure;
        category?: "initialization_failed" | "setup_failed" | "contract_refused";
        reason?: ReturnType<typeof setupGroupReason>;
        isolationCheck?: SandboxCheck;
      }) => void)
    | undefined;
  /** The multiplexer refused an upstream login (host warning log; the reason only). */
  onPgUpstreamRefusal?: ((reason: PgUpstreamRefusal) => void) | undefined;
  /** Metrics and usage counters of this revision; absent in tests that do not measure. */
  observer?:
    | (IsolationObserver & {
        deviceCapacity?: (work: DeviceWork, event: "reserve" | "dispatch" | "release") => void;
      })
    | undefined;
  /**
   * The node budget as last read from the guard (plan task 3.1b): whether a sandbox of a class
   * would be admitted for this process now. Scale-up starts (`pressure`, `prewarm`, `cutover`, a
   * further `demand` lane) are skipped when it says no; a group's first lane and crash
   * replacements always go to the guard. A guard refusal for the node's limits (`sandboxes`,
   * `budget`) holds every start for the recheck interval and refreshes the reading. Absent: no
   * check.
   */
  nodeBudget?: CapacityView | undefined;
}

export type BoundInvocation = Invocation & { readonly id: string };

export interface LaneIdentity {
  readonly role?: ServingRole;
  readonly modelSha512?: string;
  readonly lane: string;
  readonly mode: InvocationMode | "registration";
  readonly orgId: string | undefined;
  readonly revision: string;
}

export interface Lane {
  identity: LaneIdentity;
  rpc: IsolatedRpcPeer;
  configs: IsolatedLaneConfig;
  prepareIngress(limits: IsolatedCapacity): Promise<void> | undefined;
  /** `reason`: why a planned close happens (for the lane exit metric); default `normal`. */
  close(reason?: LaneExitReason): Promise<void>;
  ready: unknown;
  invocations: Map<string, BoundInvocation>;
  /** Aborts when the lane starts closing, for any reason (session leases end with it). */
  ended: AbortSignal;
  /** Its calls' request bus subscriptions, all ended when the lane closes. */
  requestBus: LaneRequestBus;
  /**
   * A lease token for the first database connection of `scope`, a call bound to this lane, sent
   * with its request frame (#1519): only for an org lane of a revision whose permission set has
   * tables, a call that may lease (the `db.lease` callback's rules) and a lane with headroom for
   * pre-issued tokens.
   */
  preissueDbLease(scope: BoundInvocation): string | undefined;
  /**
   * Where the connection checkout waits of `scope`, a call bound to this lane, go when they
   * arrive on its terminal frame, an answer or an error (#1519): only for an org lane of a
   * revision whose permission set has tables and a call that may use the database; undefined
   * otherwise (no field on the request frame).
   */
  pgAcquireSink(scope: BoundInvocation): ((report: PgAcquireReport) => void) | undefined;
}

export interface LaneProcess {
  orgId: string | undefined;
  stop: AbortController;
  opening: Promise<Lane>;
}

export interface ControlProcess extends LaneProcess {
  mode: "registration" | "setupCheck";
  started: boolean;
}

export interface ServingLane extends LaneProcess, LaneReservationState {
  foreground: number;
  deviceControls: number;
  readonly reserved: Set<ReservedRpcSlot>;
  readonly controlWaiters: Set<() => void>;
  lane?: Lane;
  seed?: AbortSignal | undefined;
  lastUsed: number;
  /** `performance.now()` since when the lane has had calls (usage: busy lane time). */
  busySince?: number | undefined;
}

export type ServingReservation = {
  slot: ServingLane;
  diagnostic?: IsolatedServingReservation;
  path: AdmissionPath;
  release(): void;
};

export interface Admission {
  demand: ServingDemand | undefined;
  request: FairRequest;
  signal: AbortSignal;
  deadline: QueueDeadline;
  labels: CallLabels;
  removeFair(): void;
  principalDeferred: boolean;
  work: WorkKind;
  queuedAt: number;
  resolve(reservation: ServingReservation): void;
  reject(error: IsolatedRpcError): void;
  cleanup(): void;
}

export type ServingGroup = LaneGroup<ServingLane, Admission> & { readonly modelRole?: ServingRole };

export interface ControlAdmission {
  mode: "registration" | "setupCheck";
  orgId: string | undefined;
  signal: AbortSignal;
  resolve(lane: Lane | Promise<Lane>): void;
  reject(error: IsolatedRpcError): void;
  cleanup(): void;
}

export interface WarmingEntry {
  reason: "prewarm" | "cutover";
  owner: AbortSignal;
  signal: AbortSignal;
  confirm?: () => boolean;
  deny(): void;
}

export interface ExecPinBinding {
  slot: ServingLane;
  role: ServingRole;
  signal: AbortSignal;
}

/**
 * Shared supervisor state and callbacks passed from the `IsolatedLanes` facade into focused
 * submodules under `./lanes/*`, keeping imports strictly acyclic and preserving test spies on
 * `IsolatedLanes` instance methods (`waitForDecision`, `waitForServingLane`, `sendInvoke`).
 */
export interface LaneSupervisorContext {
  readonly options: IsolatedLaneOptions;
  readonly modelDigest: string | undefined;
  readonly laneClass: ServingLaneClass;
  readonly lifetime: AbortSignal;
  readonly groups: Map<string, ServingGroup>;
  readonly waitingControl: ControlAdmission[];
  readonly controls: Set<ControlProcess>;
  readonly execPins: WeakMap<DeviceExecPin, ExecPinBinding>;
  readonly pinned: WeakMap<IsolatedSessionLease, Lane>;
  readonly pendingCalls: Set<LinkedSignal>;
  readonly dispatched: Set<LinkedSignal>;
  readonly warmWaiters: Set<() => void>;
  readonly warming: Map<ServingGroup, WarmingEntry>;
  readonly checkingWarm: Map<ServingGroup, Promise<boolean>>;
  limits(): IsolatedCapacity;
  isFrozen(): boolean;
  isDraining(): boolean;
  getExpected(): string | undefined;
  nextSequence(): number;
  getBudgetBlockedUntil(): number;
  setBudgetBlockedUntil(until: number): void;
  getDemandAt(): number;
  setDemandAt(at: number): void;
  clearWake(): void;
  setWake(timer: ReturnType<typeof setTimeout>): void;
  groupKey(mode: ServingMode, orgId: string | undefined, role?: ServingRole): string;
  getGroup(mode: ServingMode, orgId: string | undefined, role?: ServingRole): ServingGroup;
  startDemandHistory(group: ServingGroup): void;
  forgetEmptyGroup(group: ServingGroup): void;
  servingLabels(mode: ServingMode, role: string, orgId?: string): CallLabels;
  reject(labels: CallLabels, reason: RejectionReason, retryAfterMs?: number): IsolatedRejection;
  expired(labels: CallLabels, deadline: QueueDeadline): IsolatedRpcError;
  bookBusy(slot: ServingLane, until?: number, stillBusy?: boolean): void;
  retire(slot: ServingLane): void;
  evict(slot: ServingLane, reason?: LaneExitReason): void;
  schedule(): void;
  releaseCall(call: LinkedSignal): void;
  endReservation(reserved: ServingReservation): void;
  pgMultiplexer(upstream: UpstreamTarget): Promise<PgMultiplexer>;
  startServing(
    group: ServingGroup,
    warmReason?: "prewarm" | "cutover" | "pressure",
  ): ServingLane | undefined;
  startControl(admission: ControlAdmission, lease: import("./helpers.js").ProcessLease): void;
  openControl(mode: ControlAdmission["mode"], orgId?: string, signal?: AbortSignal): Promise<Lane>;
  admitDeviceControl(
    group: ServingGroup,
    kind: ReservedRpcSlot,
    labels: CallLabels,
    signal: AbortSignal,
    deadline: QueueDeadline,
    pinned?: ServingLane,
  ): Promise<ServingReservation>;
  admit(
    mode: ServingMode,
    orgId: string | undefined,
    role: ServingRole,
    work: WorkKind,
    signal: AbortSignal,
    deadline: QueueDeadline,
    scope: Invocation,
    device?: boolean,
  ): Promise<ServingReservation>;
  waitForDecision(signal?: AbortSignal, deadline?: number): Promise<void>;
  assertServing(): void;
  waitForServingLane(
    slot: ServingLane,
    labels: CallLabels,
    deadline: QueueDeadline,
    signal: AbortSignal,
  ): Promise<Lane>;
  sendInvoke(
    lane: Lane,
    callback: string,
    invocation: string,
    args: readonly unknown[] | (() => readonly unknown[]),
    config: unknown,
    call: LinkedSignal,
    deadlineAt: number,
    leased: boolean,
    onDispatch: () => void,
  ): Promise<unknown>;
}

export function codecScope(
  { lane, mode, orgId, revision }: LaneIdentity,
  { id, role }: BoundInvocation,
): CodecScope {
  if ((mode !== "org" && mode !== "deployment") || role === undefined) {
    throw new IsolatedRpcError("refused");
  }
  return { invocation: id, lane, mode, orgId, revision, role };
}

export function callsOn(slot: ServingLane): number {
  return slot.calls.unary + slot.calls.stream + slot.deviceControls;
}

export function readyLanes(group: ServingGroup): number {
  return [...group.slots].filter((slot) => slot.ready && !slot.closing).length;
}

export function slotState(
  draining: boolean,
  slot: ServingLane,
  calls: number,
): LaneSnapshot["state"] {
  if (draining || slot.closing) return "draining";
  if (!slot.ready) return "starting";
  return calls > 0 ? "busy" : "warm";
}
