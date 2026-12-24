import { randomUUID } from "node:crypto";
import {
  extensionPointRefs,
  MODEL_PROVIDER_EXTENSION_POINT_V2,
  type StaticExtensionManifest,
} from "@capybara-hq/plugin-sdk";
import { type IsolatedCapacity, STANDARD_CAPACITY } from "../../config/capacity-presets.js";
import { type LinkedSignal, linkSignals } from "../../linked-signal.js";
import { canonicalJson } from "../../tools/canonical-json.js";
import type { ViewerSnapshot } from "../../ui/viewer-binding.js";
import { untilAborted } from "../../until-aborted.js";
import type { CapacityView, LaneBackend, SandboxStartOptions } from "./backend.js";
import {
  type AdmitOptions,
  type CallbackAdmission,
  CallbackRefusal,
  CallbackScheduler,
  type CallbackSchedulerOptions,
} from "./callback-scheduler.js";
import {
  CHILD_INGRESS_UPDATE,
  childIngressLimits,
  increasedChildIngress,
  laneIngressFactor,
} from "./child-ingress.js";
import {
  childPausedReplySchema,
  type DeviceControl,
  deviceControlFor,
  ISOLATED_DB_LEASE,
  ISOLATED_REQUEST_SUBSCRIPTIONS_PER_LANE,
  invocationUsesConfig,
} from "./child-protocol.js";
import type { CodecInvocation, CodecScope } from "./codecs/index.js";
import { MODEL_TRANSFERS, REVIEWED_SHA512 } from "./codecs/model-transfer.js";
import { IsolatedLaneColdStart, LANE_COLD_START_BUDGET_MS } from "./cold-start.js";
import type { CredentialConfig, WorkspaceBinding } from "./credential-broker.js";
import {
  type LaneDemandSample,
  MINUTE_MS,
  ServingDemand,
  type ServingGroupKey,
  warmLaneFloor,
} from "./demand.js";
import {
  callbackDispatched,
  callbackPressure,
  diagnosticClock,
  type IsolatedChildPauseDiagnostic,
  type IsolatedLaneStopDiagnostic,
  type IsolatedPgAcquireDiagnostic,
  type IsolatedServingDiagnostic,
  type IsolatedServingReservation,
  isolationChildPauseDiagnostics,
  isolationLaneStopDiagnostics,
  isolationPgAcquireDiagnostics,
  isolationServingDiagnostics,
  isolationStageDiagnostics,
  type LaneStartSample,
  publishCallback,
  publishStage,
  stageStamp,
  startDiagnostics,
  timeStage,
  traceCallback,
} from "./diagnostics.js";
import type { LaunchPriority } from "./engine-admission.js";
import {
  type AdmissionIdentity,
  FairQueue,
  type FairRequest,
  fairnessKey,
  type OrgAdmissionPolicy,
} from "./fair-queue.js";
import type { HttpExchange } from "./http-exchange.js";
import {
  ISOLATED_CALL_TIMEOUT_MS,
  IsolatedLaneConfig,
  leaseRemainingMs,
  remainingCallMs,
} from "./lane-config.js";
import {
  foregroundSlots,
  LaneGroup,
  type LanePressure,
  type LaneReservationState,
  laneClassOf,
  laneSlots,
  SCALE_DOWN_MS,
  type ServingLaneClass,
  type ServingMode,
  type WorkKind,
} from "./lane-groups.js";
import { LoopSaturation } from "./loop-saturation.js";
import type {
  AdmissionPath,
  CallLabels,
  IsolationObserver,
  LaneExitReason,
  LaneMode,
  LaneSnapshot,
  LaneStartFailure,
  LaneStartReason,
  LaunchGiveUpReason,
  RejectionReason,
} from "./metrics.js";
import type { ModelCredentialConfig } from "./model-credentials.js";
import type { PgAcquireReport } from "./pg-acquire-metrics.js";
import {
  type PgLaneSocket,
  type PgLease,
  PgLeaseLimitError,
  type PgMultiplexer,
  startPgMultiplexer,
} from "./pg-multiplexer.js";
import type {
  PgUpstreamCredentialSource,
  PgUpstreamRefusal,
  UpstreamTarget,
} from "./pg-upstream.js";
import { type PreflightCause, type PreflightLimit, PreflightSlots } from "./preflight-slots.js";
import { AdaptivePrincipalCap } from "./principal-cap.js";
import { LaneRequestBus, REQUEST_BUS_WAIT_METHOD } from "./request-bus.js";
import {
  childErrorDetail,
  createRpcBudget,
  IsolatedRpcError,
  type IsolatedRpcErrorCode,
  IsolatedRpcPeer,
  MAX_RPC_LEASE_MS,
  type ReservedRpcSlot,
  type RpcBudget,
  RpcByteChunk,
} from "./rpc.js";
import { LocalLaneDrain, SupersededBeforeAdmission, setupGroupReason } from "./rpc-frame.js";
import type { StreamConsumer } from "./rpc-stream.js";
import {
  ExtensionSandboxCapacityError,
  ExtensionSandboxUnconfirmedCleanupError,
} from "./sandbox.js";
import { readSandboxCheck, type SandboxCheck } from "./sandbox-diagnostic.js";
import { serviceUploadSignal } from "./service-upload.js";
import { UnaryPacing } from "./unary-pacing.js";

/**
 * The limits below the `extensionHost.capacity` config (task 1.2c) are read from
 * {@link IsolatedExtensionQuota.limits} at admission and lane start.
 */

export type ServingRole = "api" | "worker" | "gateway";

type InvocationMode = "org" | "deployment" | "setupCheck";

/** Invocation-local authority. No ticket or role lookup is shared across dispatches. */
export interface ModelLaneCall {
  readonly method: string;
  readonly sha512: string;
  readonly stream?: StreamConsumer;
  readonly routeEvidence?: import("./model-gateway.js").ModelRouteEvidence;
  /** A chat stream's idle watchdog (ms): the child's `ctx.net.fetch` inherits it (#2295). */
  readonly idleMs?: number;
  confirm(binding?: WorkspaceBinding): Promise<void>;
  read(payload: unknown): unknown;
  settle(reply: unknown, signal: AbortSignal): Promise<void>;
}
/** Host-only emergency transports share one pool per replica, independent of all child lanes. */
export class DeviceCleanupAllowance {
  private erasing = false;
  tryRunErasure<T>(
    work: (track: (pending: Promise<unknown>) => void) => Promise<T>,
    signal: AbortSignal,
    deadline: number,
    observe: (event: "overdue" | "late") => void,
  ): Promise<T> | undefined {
    return this.run(work, signal, deadline, observe, true);
  }
  private active = 0;
  /** The caller stops waiting at its deadline. A non-cooperative transport
   * still occupies its permit until completion, including after lease loss. */
  tryRun<T>(
    work: (track: (pending: Promise<unknown>) => void) => Promise<T>,
    signal: AbortSignal,
    deadline: number,
    observe: (event: "overdue" | "late") => void,
  ): Promise<T> | undefined {
    return this.run(work, signal, deadline, observe, false);
  }
  private run<T>(
    work: (track: (pending: Promise<unknown>) => void) => Promise<T>,
    signal: AbortSignal,
    deadline: number,
    observe: (event: "overdue" | "late") => void,
    erasure: boolean,
  ): Promise<T> | undefined {
    if (erasure && this.erasing) return;
    const release = this.tryAcquire();
    if (!release) return;
    if (erasure) this.erasing = true;
    let reported = false;
    const overdue = () => {
      if (reported) return;
      reported = true;
      observe("overdue");
    };
    // Lease loss can abort the caller before this deadline. Keep observing
    // the underlying work until it exits, even after that early abort.
    const timer = setTimeout(overdue, Math.ceil(Math.max(0, deadline - performance.now())));
    timer.unref();
    const attempts: Promise<unknown>[] = [];
    const pending = Promise.resolve()
      .then(() => work((attempt) => attempts.push(attempt)))
      .finally(async () => {
        await Promise.allSettled(attempts);
        clearTimeout(timer);
        if (erasure) this.erasing = false;
        release();
        if (reported || performance.now() >= deadline || signal.reason?.name === "TimeoutError") {
          overdue();
          observe("late");
        }
      });
    return untilAborted(pending, signal);
  }

  tryAcquire(): (() => void) | undefined {
    if (this.active >= 2) return;
    this.active++;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.active--;
    };
  }
}

type DeviceWork = "exec" | DeviceControl;
function reservedSlot(work: DeviceWork | undefined): ReservedRpcSlot | undefined {
  if (!work || work === "exec") return;
  return work === "cancel" ? "cancel" : "stop";
}
/** Host-only token. Copying the identifier never transfers lane authority. */
export interface DeviceExecPin {
  readonly invocation: string;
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
  channel?: import("./codecs/channel.js").ChannelExchange;
  channelConfirm?: () => Promise<boolean>;
  channelProbe?: (signal: AbortSignal) => Promise<unknown>;
  /** Scheduling metadata supplied only by the kernel dispatcher. */
  admission?: AdmissionIdentity | undefined;
  diagnosticCallId?: string | undefined;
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
  target?: import("./target-exchange.js").TargetExchange;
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
 * session, across the session's calls ({@link IsolatedLanes.invokeOn}). It counts toward the lane's
 * capacity and keeps the lane from idle reaping and eviction while it lasts; it ends at its deadline
 * (the parent operation's, at most {@link ISOLATED_CALL_TIMEOUT_MS}), on `release()`, and at once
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
    | Pick<import("../deployment-profile.js").DeploymentProfileLease, "assertFresh">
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
   * multiplexer with {@link ISOLATED_DB_LEASE} tokens, one per connection of one invocation; the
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

/** How long scale-up starts wait after the node budget refused one before they check again. */
export const NODE_BUDGET_RECHECK_MS = 1_000;

/** The guard's launch priority for a start reason: work waits on `demand`, not on warm-ups. */
export function launchPriority(reason: LaneStartReason): LaunchPriority {
  return reason === "prewarm" || reason === "cutover" ? "prewarm" : "demand";
}

type ProcessKind = "serving" | "registration" | "setupCheck";
type StartKind = "serving" | "control";
const REGISTRATION_WAIT_MS = 2_000;

/** Keep the previous standard replica ceiling for broker work on shared kernel services. */
const SERVING_CALLBACKS_PER_EXTENSION = 32;
const CONTROL_SERVICES_PER_LANE = 6;
export const CANCELLATION_GRACE_MS = 250;
/**
 * The broker methods of an HTTP route invocation that wait (for write credit or a socket
 * message, at most `HTTP_EXCHANGE_WAIT_MS` per call; plan task 3.2b).
 */
const HTTP_WAIT_METHODS: ReadonlySet<string> = new Set([
  "broker.http.write",
  "broker.http.wait",
  "broker.http.ws.receive",
]);
/**
 * Every wait the RPC peer counts apart: an HTTP route's, and a call's wait for its next request
 * bus event (at most one per call with live request subscriptions, so at most
 * {@link ISOLATED_REQUEST_SUBSCRIPTIONS_PER_LANE} on a lane; #1519 P3.2).
 */
const SERVING_WAIT_METHODS: ReadonlySet<string> = new Set([
  ...HTTP_WAIT_METHODS,
  "broker.net.receive",
  REQUEST_BUS_WAIT_METHOD,
]);
/**
 * Stream reads: each waits for remote bytes (a response body, an object, a model stream) and
 * holds no loop work meanwhile. They count against the extension's callback limit and rate but
 * take none of the principal's callback permits, so a principal's other callbacks never queue
 * behind its open streams (#1519).
 */
const STREAM_READ_METHODS: ReadonlySet<string> = new Set([
  "broker.net.read",
  "broker.storage.read",
  "broker.models.read",
]);
/** The broker methods that take bytes beside their arguments (an `RpcByteChunk`). */
const BINARY_BROKER_METHODS: ReadonlySet<string> = new Set([
  "broker.storage.write",
  "broker.net.chunk",
  "broker.net.send",
  // an isolated route's written response and binary socket messages (plan task 3.2b)
  "broker.http.write",
  "broker.http.ws.send",
  // a codec invocation's result chunks (plan task 3.2e)
  "broker.codec.write",
  "broker.target.chunk",
  // device access uploads and one-chunk request bodies (5.1e PR 2b)
  "broker.deviceAccess.write",
  "broker.deviceAccess.request",
  // a person's host service request body, one chunk at most (5.1e PR 4p)
  "broker.deviceAccess.hostRequest",
  // a route's panel request body, one chunk at most (5.1e PR 3b)
  "broker.deviceAccess.route.request",
]);
const CRASH_HISTORY_MS = 120_000;
const CLEANUP_RETRY_MS = 250;
/**
 * The first pause before a lane starts again after the guard refused its launch at the launch
 * limit. Each next pause doubles up to {@link MAX_LAUNCH_RETRY_MS}, and each is drawn from ±50%
 * of its value, so lanes refused together do not return together.
 */
export const LAUNCH_RETRY_MS = 250;
export const MAX_LAUNCH_RETRY_MS = 2_000;

/** The pause before retry `retry` (0 first): 250 ms × 2^retry, at most 2 s, ±50% jitter. */
export function launchRetryPauseMs(retry: number, random: () => number = Math.random): number {
  const base = Math.min(MAX_LAUNCH_RETRY_MS, LAUNCH_RETRY_MS * 2 ** retry);
  return base * (0.5 + random());
}

/**
 * The guard refused a launch at its launch limit, which frees within seconds (a burst of lane
 * starts across replicas). A limit on sandboxes or memory frees only when sandboxes end: not this.
 */
export function isLaunchLimitRefusal(error: unknown): boolean {
  return error instanceof ExtensionSandboxCapacityError && error.kind === "launches";
}
const MAX_CLEANUP_RETRY_MS = 15_000;

interface ProcessIngress {
  budget: RpcBudget;
  requestBudget: RpcBudget;
}

interface ProcessLease extends ProcessIngress {
  release(): void;
}

interface PendingRemoval {
  remove(): Promise<void>;
  release(): void;
  delay: number;
  timer?: ReturnType<typeof setTimeout> | undefined;
  running: boolean;
}

interface UploadWaiter {
  charge(): number;
  finish(error?: IsolatedRpcError): void;
}

/**
 * Every peer of this extension draws from a one-second frame and byte allowance. A stream-class
 * frame costs one quarter as much as a standard-class frame, even when the two classes overlap
 * during a revision cutover.
 */
class SharedIngress {
  private frames = 1;
  private bytes = 1;
  private updated = performance.now();
  private readonly uploads = new Set<UploadWaiter>();
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly limits: () => IsolatedCapacity) {}

  forClass(laneClass: ServingLaneClass, requests = false): RpcBudget {
    const factor = laneIngressFactor(laneClass) / (requests ? 2 : 1);
    const costs = (size: number) => {
      const limits = this.limits();
      return {
        frame: 1 / (limits.ingressFramesPerSecond * factor),
        bytes: size / (limits.ingressBytesPerSecond * factor),
      };
    };
    const charge = (size: number, spend: boolean) => {
      this.refill();
      const cost = costs(size);
      if (cost.bytes > 1 || cost.frame > 1) return Infinity;
      const deficit = Math.max(cost.frame - this.frames, cost.bytes - this.bytes);
      if (deficit > 1e-12) return Math.ceil(deficit * 1_000);
      if (spend) {
        this.frames = Math.max(0, this.frames - cost.frame);
        this.bytes = Math.max(0, this.bytes - cost.bytes);
      }
      return 0;
    };
    return {
      take: (size, upload) => (!upload || this.uploads.size === 0) && charge(size, true) === 0,
      retryAfter: (size) => Math.max(1, charge(size, false)),
      ...(requests && {
        waitForUpload: (size: number, signal: AbortSignal) =>
          costs(size).bytes <= 1
            ? this.enqueue(size, signal, () => charge(size, true))
            : Promise.reject(new IsolatedRpcError("overloaded")),
      }),
    };
  }

  /** One FIFO across all process leases and classes. A waiter retains one decoded
   * frame, capped at a control plus its RPC wrapper. Whole files keep their original
   * separate transfer reservations. An impossible frame cannot stall followers. */
  private enqueue(size: number, signal: AbortSignal, charge: () => number): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) throw new IsolatedRpcError("cancelled");
      if (this.uploads.size >= 32 || size > 260 * 1024) throw new IsolatedRpcError("overloaded");
      const cancel = () => {
        waiter.finish(new IsolatedRpcError("cancelled"));
        this.drainUploads();
      };
      const waiter: UploadWaiter = {
        charge,
        finish: (error) => {
          this.uploads.delete(waiter);
          signal.removeEventListener("abort", cancel);
          if (error) reject(error);
          else resolve();
        },
      };
      signal.addEventListener("abort", cancel, { once: true });
      this.uploads.add(waiter);
      if (this.uploads.size === 1) this.drainUploads();
    });
  }

  private drainUploads(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    for (const waiter of this.uploads) {
      const delay = waiter.charge();
      if (!Number.isFinite(delay)) waiter.finish(new IsolatedRpcError("overloaded"));
      else if (delay === 0) waiter.finish();
      else {
        this.timer = setTimeout(() => this.drainUploads(), delay);
        this.timer.unref();
        return;
      }
    }
  }

  private refill(): void {
    const now = performance.now();
    const elapsed = Math.max(0, now - this.updated) / 1_000;
    this.updated = now;
    this.frames = Math.min(1, this.frames + elapsed);
    this.bytes = Math.min(1, this.bytes + elapsed);
  }
}

/** An `overloaded` refusal before the call reached a lane, with its reason for the metrics. */
export class IsolatedRejection extends IsolatedRpcError {
  declare readonly reason: RejectionReason;

  declare readonly retryAfterMs: number;

  /** For `preflight_limit`: whether the org's slots or the principal's share was full. */
  declare readonly limit: PreflightLimit | undefined;
  declare readonly preflightCause: PreflightCause | undefined;

  constructor(
    reason: RejectionReason,
    retryAfterMs = 100,
    limit?: PreflightLimit,
    preflightCause?: PreflightCause,
  ) {
    super("overloaded");
    // Not enumerable: the error still compares equal to a plain `overloaded` error.
    Object.defineProperties(this, {
      reason: { value: reason },
      retryAfterMs: { value: Math.max(1, Math.min(60_000, Math.ceil(retryAfterMs))) },
      limit: { value: limit },
      preflightCause: { value: preflightCause },
    });
  }
}

export { preflightHeadroom } from "./preflight-slots.js";

type StartBudget = {
  rate: number;
  budget: ReturnType<typeof createRpcBudget>;
  retryAt?: number | undefined;
};

function startBudget(rate: number): StartBudget {
  return { rate, budget: createRpcBudget({ framesPerSecond: rate, bytesPerSecond: rate }) };
}

export class IsolatedExtensionQuota {
  readonly admission = new FairQueue();
  private readonly processes = { serving: 0, registration: 0, setupCheck: 0 };
  private readonly calls = { unary: 0, stream: 0 };
  private readonly callbacks: CallbackScheduler;
  private readonly preflightSlots: PreflightSlots;
  private readonly principalCap: AdaptivePrincipalCap;
  private readonly pacing: UnaryPacing;
  private readonly pacingNow: () => number;
  private readonly preflights = new Map<string, number>();
  private readonly starts: Record<StartKind, StartBudget>;
  private readonly ingress = new SharedIngress(() => this.limits());
  private readonly requests = new SharedIngress(() => this.limits());

  /**
   * `limits` is read at every admission and lane start (the hot capacity fields apply at once).
   * Without it the quota uses the `standard` preset.
   */
  constructor(
    readonly limits: () => IsolatedCapacity = () => STANDARD_CAPACITY,
    /** Test seam: the callback scheduler's clock, utilization and timer. */
    callbackTiming?: Pick<
      CallbackSchedulerOptions,
      "now" | "utilization" | "setTimer" | "clearTimer"
    >,
  ) {
    this.preflightSlots = new PreflightSlots(
      (limit, cause) => new IsolatedRejection("preflight_limit", undefined, limit, cause),
      callbackTiming,
    );
    this.callbacks = new CallbackScheduler({
      ...callbackTiming,
      hardLimit: SERVING_CALLBACKS_PER_EXTENSION,
      principalLimit: () => this.limits().callbacksPerPrincipal,
      target: () => this.limits().callbackLoopTargetPercent / 100,
    });
    // Members queue on a loaded replica's event loop before it reaches the callback target, so
    // the cap reads its own, lower target (2.2i). Pacing follows the same windows (#1519).
    const capSaturation = new LoopSaturation({
      target: () => this.limits().adaptiveCapLoopTargetPercent / 100,
      ...(callbackTiming?.utilization && { utilization: callbackTiming.utilization }),
      ...(callbackTiming?.now && { now: callbackTiming.now }),
    });
    this.principalCap = new AdaptivePrincipalCap(capSaturation);
    this.pacingNow = capSaturation.now;
    this.pacing = new UnaryPacing(capSaturation, (principal) =>
      this.principalCap.dominant(principal),
    );
    const current = limits();
    this.starts = {
      serving: startBudget(current.startsPerSecond),
      control: startBudget(current.controlStartsPerSecond),
    };
  }

  private processLimit(kind: ProcessKind, limits = this.limits()): number {
    if (kind === "serving") return limits.servingLanes;
    return kind === "registration" ? 1 : Math.min(2, limits.controlLanes);
  }

  private startRate(kind: StartKind, limits: IsolatedCapacity): number {
    return kind === "serving" ? limits.startsPerSecond : limits.controlStartsPerSecond;
  }
  private readonly available = new Set<() => void>();
  private readonly removals = new Set<PendingRemoval>();
  private readonly crashes = new Map<string, { at: number; count: number; until: number }>();

  watch(listener: () => void): () => void {
    this.available.add(listener);
    for (const removal of this.removals) this.scheduleRemoval(removal);
    return () => {
      this.available.delete(listener);
      if (this.available.size !== 0) return;
      for (const removal of this.removals) {
        clearTimeout(removal.timer);
        removal.timer = undefined;
      }
    };
  }

  retryRemoval(remove: PendingRemoval["remove"], release: ProcessLease["release"]): void {
    // Retain the process charge across revisions. Retry only while a live supervisor can use it.
    const removal = { remove, release, delay: CLEANUP_RETRY_MS, running: false };
    this.removals.add(removal);
    this.scheduleRemoval(removal);
  }

  private scheduleRemoval(removal: PendingRemoval): void {
    if (this.available.size === 0 || removal.running || removal.timer) return;
    removal.timer = setTimeout(() => {
      removal.timer = undefined;
      removal.running = true;
      void Promise.resolve()
        .then(removal.remove)
        .then(
          () => {
            this.removals.delete(removal);
            removal.release();
          },
          () => {
            removal.running = false;
            removal.delay = Math.min(removal.delay * 2, MAX_CLEANUP_RETRY_MS);
            this.scheduleRemoval(removal);
          },
        );
    }, removal.delay);
    removal.timer.unref();
  }

  atCapacity(kind: ProcessKind): boolean {
    return this.processes[kind] >= this.processLimit(kind);
  }

  process(kind: ProcessKind, laneClass: ServingLaneClass = "standard"): ProcessLease | undefined {
    const limits = this.limits();
    if (this.processes[kind] >= this.processLimit(kind, limits)) return;
    const startKind = kind === "serving" ? "serving" : "control";
    const rate = this.startRate(startKind, limits);
    if (this.starts[startKind].rate !== rate) this.starts[startKind] = startBudget(rate);
    const starts = this.starts[startKind];
    if (!starts.budget.take(1)) {
      starts.retryAt = performance.now() + (starts.budget.retryAfter?.(1) ?? 1_000 / rate);
      return;
    }
    starts.retryAt = undefined;
    this.processes[kind]++;
    let released = false;
    return {
      budget: this.ingress.forClass(laneClass),
      requestBudget: this.requests.forClass(laneClass, true),
      release: () => {
        if (released) return;
        released = true;
        this.processes[kind]--;
        for (const listener of this.available) listener();
      },
    };
  }

  nextStart(kind: StartKind, now: number): number {
    const due = this.starts[kind].retryAt;
    return due === undefined ? Infinity : Math.max(now + 1, due);
  }

  hasCall(work: WorkKind, laneClass: ServingLaneClass): boolean {
    const limits = this.limits();
    return this.calls[work] < limits.servingLanes * laneSlots(limits, laneClass)[work];
  }

  call(
    work: WorkKind,
    laneClass: ServingLaneClass,
    phase: "serving" | "preflight" = "serving",
  ): () => void {
    if (!this.hasCall(work, laneClass)) {
      throw new IsolatedRejection("call_limit");
    }
    this.calls[work]++;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      // A preflight only unblocks serving work if it can free a saturated call budget.
      const wake =
        this.admission.size > 0 && (phase === "serving" || !this.hasCall(work, laneClass));
      this.calls[work]--;
      if (wake) {
        for (const listener of this.available) listener();
      }
    };
  }

  /** Before grant checks, each revision reserves stop and cancel capacity separately.
   * The caller releases this permit before lane admission. */
  admitDevicePreflight(
    callback: string,
    work: DeviceControl,
    revision: string,
    orgId: string,
    signal?: AbortSignal,
    deadline?: number,
  ): () => void {
    const kind = reservedSlot(work);
    if (!kind || !orgId || deviceControlFor(callback) !== work)
      throw new IsolatedRpcError("refused");
    if (signal?.aborted) throw new IsolatedRpcError("cancelled");
    if (deadline !== undefined) remainingCallMs(deadline);
    // These are kernel preflights only. Even with one serving lane, leave room for a
    // second org without increasing the process cap or the RPC slots on that lane.
    const cap = Math.max(2, this.limits().servingLanes);
    const total = this.boundedPreflight(`${kind}:${revision}`, cap);
    try {
      const org = this.boundedPreflight(
        `org:${JSON.stringify([kind, revision, orgId])}`,
        Math.ceil(cap / 2),
      );
      return () => {
        org();
        total();
      };
    } catch (error) {
      total();
      throw error;
    }
  }

  /**
   * Admits one preflight. A serving call names its kernel-derived fairness principal
   * (`fairnessKey`): it may wait briefly for a slot, and one principal holds at most the org's
   * limit minus {@link preflightHeadroom} ({@link PreflightSlots}). Setup checks keep their
   * immediate refusal.
   */
  admitPreflight(
    orgId?: string,
    _role?: ServingRole,
    setupCheck = false,
    principal?: string,
    signal?: AbortSignal,
    deadlineAt?: number,
    /**
     * Whether the preflight also holds a call budget. A call on a session lease does not: the
     * lease already holds one for the session (3.2d), so its calls never compete with it.
     */
    callBudget = true,
  ): (() => void) | Promise<() => void> {
    if (!setupCheck) {
      const acquired = this.preflightSlots.acquire(
        JSON.stringify(["serving", orgId]),
        principal ?? "service",
        () => this.limits().preflightsPerOrg,
        signal,
        deadlineAt,
      );
      if (!callBudget) return acquired;
      return acquired instanceof Promise
        ? acquired.then((slot) => this.withCallBudget(slot))
        : this.withCallBudget(acquired);
    }
    return this.boundedPreflight(
      "control",
      this.limits().controlWaiters + this.processLimit("setupCheck"),
    );
  }

  private boundedPreflight(key: `${ReservedRpcSlot | "org"}:${string}` | "control", limit: number) {
    const count = this.preflights.get(key) ?? 0;
    if (count >= limit)
      throw new IsolatedRejection(
        "preflight_limit",
        undefined,
        key === "control" || key.startsWith("org:") ? "org" : undefined,
      );
    this.preflights.set(key, count + 1);
    let holding = true;
    return () => {
      if (!holding) return;
      holding = false;
      const remaining = (this.preflights.get(key) ?? 0) - 1;
      if (remaining <= 0) this.preflights.delete(key);
      else this.preflights.set(key, remaining);
    };
  }

  /** A serving preflight also holds a standard unary call budget while it runs. */
  private withCallBudget(slot: () => void): () => void {
    let release: () => void;
    try {
      release = this.call("unary", "standard", "preflight");
    } catch (error) {
      slot();
      throw error;
    }
    return () => {
      release();
      slot();
    };
  }

  /**
   * The unary in-flight cap for a call's principal: `maxUnaryPerPrincipal`, lowered for the
   * dominant principal while the replica's event loop is saturated (plan 2.2i).
   */
  unaryLimit(call: { org: string | undefined; principal: string }, base: number): number {
    return this.principalCap.limit(
      `${call.org ?? ""}\u0000${call.principal}`,
      base,
      this.admission.principalReserved({
        org: call.org,
        principal: call.principal,
        conversation: undefined,
        work: "unary",
        policy: undefined,
      }),
      this.admission.reserved("unary"),
    );
  }

  /**
   * Whether the call's principal must wait before its next unary start: it is the dominant
   * principal and its last start was under one pacing interval ago ({@link UnaryPacing}).
   * Read after {@link IsolatedExtensionQuota.unaryLimit}, which decides dominance.
   */
  unaryPaced(call: { org: string | undefined; principal: string }): boolean {
    const now = this.pacingNow();
    return this.pacing.eligibleAt(`${call.org ?? ""}\u0000${call.principal}`, now) > now;
  }

  /** Records the start of a unary call for pacing. */
  unaryStarted(call: { org: string | undefined; principal: string }): void {
    this.pacing.started(`${call.org ?? ""}\u0000${call.principal}`, this.pacingNow());
  }

  /**
   * When, on the caller's clock at `now`, a paced principal may start again, or Infinity (the
   * lanes' wake). Pacing reads the saturation clock, a seam tests replace.
   */
  nextPacedStart(now: number): number {
    const at = this.pacingNow();
    return now + (this.pacing.nextDue(at) - at);
  }

  /** Brokered callbacks waiting for dispatch on this replica. */
  get waitingCallbacks(): number {
    return this.callbacks.waiting;
  }

  /** Admits one brokered serving callback of `principal` (plan 2.2h, {@link CallbackScheduler}). */
  servingCallback(
    principal: string,
    signals?: readonly (AbortSignal | undefined)[],
    deadlineAt?: number,
    options?: AdmitOptions,
  ): CallbackAdmission | Promise<CallbackAdmission> {
    return this.callbacks.admit(principal, signals, deadlineAt, options);
  }

  /** Callback permits `principal` holds on this replica (for tests and metrics). */
  callbackPermits(principal: string): number {
    return this.callbacks.inFlightOf(principal);
  }

  backoffRemaining(revision: string): number {
    return Math.max(0, (this.crashes.get(revision)?.until ?? 0) - performance.now());
  }

  inBackoff(revision: string): boolean {
    return this.backoffRemaining(revision) > 0;
  }

  crashed(revision: string): number {
    const now = performance.now();
    for (const [key, crash] of this.crashes) {
      if (now - crash.at >= CRASH_HISTORY_MS) this.crashes.delete(key);
    }
    const count = Math.min(7, (this.crashes.get(revision)?.count ?? 0) + 1);
    const delay = Math.min(60_000, 1_000 * 2 ** (count - 1));
    this.crashes.set(revision, { at: now, count, until: now + delay });
    return delay;
  }
}

type BoundInvocation = Invocation & { readonly id: string };

interface LaneIdentity {
  readonly role?: ServingRole;
  readonly modelSha512?: string;
  readonly lane: string;
  readonly mode: InvocationMode | "registration";
  readonly orgId: string | undefined;
  readonly revision: string;
}

function codecScope(
  { lane, mode, orgId, revision }: LaneIdentity,
  { id, role }: BoundInvocation,
): CodecScope {
  if ((mode !== "org" && mode !== "deployment") || role === undefined) {
    throw new IsolatedRpcError("refused");
  }
  return { invocation: id, lane, mode, orgId, revision, role };
}

/**
 * A traced invocation's reply: publishes the child's pauses (bounded, diagnostics only) and returns
 * the value. A reply outside the shape the kernel asked for fails the call as malformed.
 */
export function pausedValue(reply: unknown, callId: string): unknown {
  const parsed = childPausedReplySchema.safeParse(reply);
  if (!parsed.success) throw new IsolatedRpcError("invalid");
  isolationChildPauseDiagnostics.publish({
    callId,
    ...parsed.data.childPause,
  } satisfies IsolatedChildPauseDiagnostic);
  return parsed.data.value;
}

interface Lane {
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

interface LaneProcess {
  orgId: string | undefined;
  stop: AbortController;
  opening: Promise<Lane>;
}

interface ControlProcess extends LaneProcess {
  mode: "registration" | "setupCheck";
  started: boolean;
}

interface ServingLane extends LaneProcess, LaneReservationState {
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

type ServingReservation = {
  slot: ServingLane;
  diagnostic?: IsolatedServingReservation;
  path: AdmissionPath;
  release(): void;
};
type QueueDeadline = { at: number; caller: boolean };

interface Admission {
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

type ServingGroup = LaneGroup<ServingLane, Admission> & { readonly modelRole?: ServingRole };

export interface WarmLaneTarget extends ServingGroupKey {
  count: number;
}

interface ControlAdmission {
  mode: "registration" | "setupCheck";
  orgId: string | undefined;
  signal: AbortSignal;
  resolve(lane: Lane | Promise<Lane>): void;
  reject(error: IsolatedRpcError): void;
  cleanup(): void;
}

/**
 * One warning per key per window: a crash loop restarts a lane after each backoff, and every start
 * fails the same way. The next warning carries how many were suppressed since the last one.
 */
export function warningWindow(
  windowMs: number,
  now: () => number = () => performance.now(),
): (key: string, warn: (suppressed: number) => void) => void {
  const windows = new Map<string, { until: number; suppressed: number }>();
  return (key, warn) => {
    const at = now();
    const window = windows.get(key);
    if (window && at < window.until) {
      window.suppressed++;
      return;
    }
    windows.set(key, { until: at + windowMs, suppressed: 0 });
    warn(window?.suppressed ?? 0);
  };
}

/** Why a lane start failed, for the start failure metric. */
function startFailure(error: unknown, admission: AbortSignal): LaneStartFailure {
  if (error instanceof ExtensionSandboxCapacityError) return "engine_capacity";
  if (admission.aborted) return "cancelled";
  if (error instanceof IsolatedRpcError) {
    if (error.code === "deadline") return "timeout";
    if (error.code === "refused" || error.code === "invalid") return "refused";
    if (error.code === "closed") return "exited";
  }
  return "error";
}

function envelope(value: unknown) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new IsolatedRpcError("invalid");
  }
  return value as Record<string, unknown>;
}

async function waitForLane<T>(opening: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw new IsolatedRpcError("cancelled");
  let abort = () => {};
  const interrupted = new Promise<never>((_resolve, reject) => {
    abort = () => reject(new IsolatedRpcError("cancelled"));
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([opening, interrupted]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

/** Owns only this revision's authenticated pipes, lanes and live invocation handles. */
export class IsolatedLanes {
  /** The reviewed archive digest of a model provider revision's lanes (see `modelProvider`). */
  readonly modelDigest?: string;

  private readonly shutdown = new AbortController();
  private readonly lifetime: AbortSignal;
  private readonly groups = new Map<string, ServingGroup>();
  private readonly waitingControl: ControlAdmission[] = [];
  private readonly execPins = new WeakMap<
    DeviceExecPin,
    { slot: ServingLane; role: ServingRole; signal: AbortSignal }
  >();
  private readonly controls = new Set<ControlProcess>();
  private readonly laneClass: ServingLaneClass;
  private scheduled = false;
  private sequence = 0;
  private expected: string | undefined;
  private wake: ReturnType<typeof setTimeout> | undefined;
  /** Until when scale-up starts wait after the node budget refused one (3.1b). */
  private budgetBlockedUntil = 0;
  private closing: Promise<void> | undefined;
  private demandAt = performance.now() + MINUTE_MS;
  private readonly warmWaiters = new Set<() => void>();
  private readonly warming = new Map<
    ServingGroup,
    {
      reason: "prewarm" | "cutover";
      owner: AbortSignal;
      signal: AbortSignal;
      confirm?: () => boolean;
      deny(): void;
    }
  >();
  /** The revision's PostgreSQL multiplexer, started with its first org lane. */
  private multiplexer: Promise<PgMultiplexer> | undefined;

  constructor(private readonly options: IsolatedLaneOptions) {
    const { stagingDir } = options.backend;
    if (stagingDir !== undefined && stagingDir !== options.socketDir)
      throw new Error("Lane socket directory must match the sandbox staging directory");
    const model = options.modelProvider;
    if (model) {
      const provides = extensionPointRefs(options.manifest.provides ?? []);
      if (
        !REVIEWED_SHA512.test(model.sha512) ||
        provides.length !== 1 ||
        provides[0] !== MODEL_PROVIDER_EXTENSION_POINT_V2
      )
        throw new IsolatedRpcError("refused");
      this.modelDigest = model.sha512;
    }
    this.staged = options.staged === true;
    this.laneClass = laneClassOf(options.manifest, options.quota.limits().laneClass);
    // abort-any(cached): built once in the constructor; lives as long as this revision's lanes
    this.lifetime = AbortSignal.any([options.signal, this.shutdown.signal]);
    if (!this.lifetime.aborted) {
      const unwatch = options.quota.watch(() => this.schedule());
      const observer = options.observer;
      const unobserve = observer?.observeLanes(() => this.snapshot());
      const uncheckpoint = observer?.onCheckpoint(() => this.checkpointBusy());
      this.lifetime.addEventListener(
        "abort",
        () => {
          this.clearWake();
          this.rejectQueued();
          this.options.demand?.forget();
          this.warming.clear();
          this.checkingWarm.clear();
          for (const wake of this.warmWaiters) wake();
          unwatch();
          unobserve?.();
          uncheckpoint?.();
        },
        { once: true },
      );
    }
  }

  private staged: boolean;
  private readonly pendingCalls = new Set<LinkedSignal>();
  private readonly dispatched = new Set<LinkedSignal>();
  private draining: Promise<void> | undefined;
  private resolveDrain?: () => void;
  private drainDeadline = Infinity;
  private drainTimer: ReturnType<typeof setTimeout> | undefined;

  activate(): void {
    this.staged = false;
  }

  readonly admissionIdentity = {};
  private freeze?: { decision: Promise<void>; release: () => void };
  freezeDispatch() {
    if (this.freeze) throw new LocalLaneDrain();
    let release!: () => void;
    const decision = new Promise<void>((resolve) => {
      release = resolve;
    });
    const token = { decision, release };
    this.freeze = token;
    return () => {
      if (this.freeze === token) delete this.freeze;
      release();
    };
  }

  get frozen() {
    return !!this.freeze;
  }

  /** Only unbound dispatch may choose the newly published instance. */
  async beforeAdmission(signal?: AbortSignal, deadline?: number) {
    if (!this.freeze) return;
    // A lookup that selected A can finish after its pipes have gone away. Only
    // the host that observed publication can pair this evidence with a live B.
    signal?.throwIfAborted();
    if (this.draining) throw new SupersededBeforeAdmission(this.admissionIdentity, deadline);
    try {
      await this.waitForDecision(signal, deadline);
    } catch (error) {
      if (
        error instanceof LocalLaneDrain &&
        this.draining &&
        !signal?.aborted &&
        !this.lifetime.aborted
      )
        throw new SupersededBeforeAdmission(this.admissionIdentity, deadline);
      throw error;
    }
  }

  /** A bound call can resume on abort only. Never replay a pinned call against a new child. */
  async waitForDecision(signal?: AbortSignal, deadline?: number) {
    const freeze = this.freeze;
    if (!freeze) return;
    const wait = linkSignals([this.lifetime, signal]);
    try {
      wait.deadline(Math.min(5000, deadline === undefined ? 5000 : remainingCallMs(deadline)));
      await untilAborted(freeze.decision, wait.signal);
      this.assertServing();
    } catch (error) {
      if (wait.signal.aborted && !signal?.aborted && !this.lifetime.aborted)
        throw new IsolatedRpcError("deadline");
      throw error;
    } finally {
      wait.dispose();
    }
  }

  assertServing(): void {
    this.options.profile?.assertFresh();
    if (this.draining || this.freeze) throw new LocalLaneDrain();
    if (this.staged) throw new IsolatedRpcError("refused");
  }

  /** Fence before yielding. A shorter process deadline may supersede a revision deadline. */
  beginDrain(deadlineAt: number): Promise<void> {
    if (!this.draining) {
      this.draining = new Promise<void>((resolve) => {
        this.resolveDrain = resolve;
      });
      // Keep the freeze marker on commit. An org lookup that selected A before
      // publication can reach admission after drain and must still resolve B.
      // Only abort removes the marker to resume dispatch on A.
      this.freeze?.release();
      this.clearWake();
      this.rejectQueued("draining");
      for (const call of this.pendingCalls) call.abort(new LocalLaneDrain());
      this.checkingWarm.clear();
      for (const [group, warm] of this.warming) this.releaseSeed(group, warm.signal);
      for (const wake of this.warmWaiters) wake();
    }
    if (!this.dispatched.size) this.finishDrain();
    else if (deadlineAt < this.drainDeadline) {
      this.drainDeadline = deadlineAt;
      clearTimeout(this.drainTimer);
      this.drainTimer = setTimeout(
        () => this.abortDraining(),
        Math.max(0, Math.ceil(deadlineAt - performance.now())),
      );
      this.drainTimer.unref();
    }
    return this.draining;
  }

  abortDraining(): void {
    if (!this.draining) return;
    for (const call of this.dispatched) call.abort(new LocalLaneDrain());
    // No other generation uses these pipes. Do not add per-call cancellation grace to the deadline.
    this.shutdown.abort(new LocalLaneDrain());
    this.finishDrain();
  }

  private finishDrain(): void {
    clearTimeout(this.drainTimer);
    this.resolveDrain?.();
  }

  private releaseCall(call: LinkedSignal): void {
    this.pendingCalls.delete(call);
    this.dispatched.delete(call);
    if (this.draining && this.dispatched.size === 0) this.finishDrain();
  }

  private get limits(): IsolatedCapacity {
    return this.options.quota.limits();
  }

  /** The multiplexer of this revision's login on this replica, started on first use. */
  private pgMultiplexer(upstream: UpstreamTarget): Promise<PgMultiplexer> {
    if (this.multiplexer) return this.multiplexer;
    const { credential, databaseTimeouts } = this.options;
    const started = startPgMultiplexer({
      directory: this.options.socketDir,
      upstream,
      login: credential.login,
      database: credential.database,
      schema: credential.schema,
      credential: credential.source,
      rls: this.options.rls,
      limits: () => ({
        backendsPerLogin: this.limits.backendsPerLogin,
        backendIdleMs: this.limits.backendIdleMs,
        statementTimeoutMs: databaseTimeouts.statementMs,
        idleInTransactionMs: databaseTimeouts.idleInTransactionMs,
      }),
      ...(this.options.onPgUpstreamRefusal && { onRefusal: this.options.onPgUpstreamRefusal }),
      onCancelUnconfirmed: (transport) => this.options.observer?.pgCancelUnconfirmed(transport),
      signal: this.lifetime,
    });
    this.multiplexer = started;
    // a failed start is tried again by the next org lane
    started.catch(() => {
      if (this.multiplexer === started) this.multiplexer = undefined;
    });
    return started;
  }

  // Non-model lanes continue to multiplex roles. Warm targets have no caller context,
  // so seed only the default role and start other model roles on demand.
  private groupKey(mode: ServingMode, orgId: string | undefined, role?: ServingRole) {
    const key = [this.options.revision, mode, orgId];
    if (this.modelDigest) key.push(role ?? this.options.modelProvider?.warmRole);
    return JSON.stringify(key);
  }

  private getGroup(
    mode: ServingMode,
    orgId: string | undefined,
    role = this.options.modelProvider?.warmRole,
  ): ServingGroup {
    const key = this.groupKey(mode, orgId, role);
    const existing = this.groups.get(key);
    if (existing) return existing;
    const group = Object.assign(
      new LaneGroup<ServingLane, Admission>(key, mode, orgId),
      this.modelDigest && role ? { modelRole: role } : {},
    );
    this.startDemandHistory(group);
    this.groups.set(key, group);
    return group;
  }

  private startDemandHistory(group: ServingGroup): void {
    if (group.demand) {
      // An idle group can receive a new call before its last slot is reaped.
      if (group.minWarm === 0 && this.options.manifest.permissions?.policyHooks?.length)
        group.minWarm = this.configuredWarmFloor();
      return;
    }
    if (
      !this.options.demand ||
      this.groups.size >= this.limits.maxQueued + this.limits.servingLanes
    )
      return;
    group.demand = new ServingDemand(performance.now());
    group.minWarm = this.configuredWarmFloor();
  }

  warmTargets(): WarmLaneTarget[] {
    return [...this.groups.values()].flatMap((group) => {
      if (group.modelRole && group.modelRole !== this.options.modelProvider?.warmRole) return [];
      const count = this.readyLanes(group);
      return count ? [{ mode: group.mode, orgId: group.orgId, count }] : [];
    });
  }

  startupWarmTargets(samples: readonly LaneDemandSample[], replicas: number): WarmLaneTarget[] {
    return samples.map(({ mode, orgId, demand }) => ({
      mode,
      orgId,
      count: this.warmFloor({
        unary: Math.ceil(demand.unary / replicas),
        stream: Math.ceil(demand.stream / replicas),
      }),
    }));
  }

  warmStatus(targets: readonly WarmLaneTarget[]): number {
    let ready = 0;
    for (const { mode, orgId, count } of targets) {
      const group = this.groups.get(this.groupKey(mode, orgId));
      if (group) ready += Math.min(count, this.readyLanes(group));
    }
    return ready;
  }

  /** Bind the last synchronous admission check to this exact deployment seed. */
  storageCutover(group: ServingGroupKey, owner: AbortSignal) {
    const target = this.groups.get(this.groupKey("deployment", undefined));
    if (!target || group !== target) return;
    const seed = this.warming.get(target);
    if (!seed || seed.reason !== "cutover" || seed.owner !== owner) return;
    const current = () =>
      !this.draining && !seed.signal.aborted && this.warming.get(target) === seed;
    return {
      current,
      fence(confirm: () => boolean) {
        seed.confirm = confirm;
      },
    };
  }

  /** Keeps serving admission independent of staging and respects the shared process quota. */
  async prewarm(
    targets: readonly WarmLaneTarget[],
    signal: AbortSignal,
    reason: "prewarm" | "cutover",
  ): Promise<boolean> {
    if (this.draining) return false;
    if (targets.length === 0) return true;
    // abort-any(rare): once per prewarm at startup or cutover
    const stopped = AbortSignal.any([signal, this.lifetime]);
    if (stopped.aborted) return false;
    let denied = false;
    const groups = targets
      .filter(({ count }) => count > 0)
      .map(({ mode, orgId, count }) => {
        const group = this.getGroup(mode, orgId);
        group.stagingWarm = Math.min(count, this.limits.maxLanesPerGroup);

        this.warming.set(group, {
          reason,
          owner: signal,
          signal: stopped,
          deny: () => {
            denied = true;
          },
        });
        return group;
      });
    if (groups.length === 0) return true;
    let check: () => void = () => {};
    const ready = new Promise<boolean>((resolve) => {
      check = () => {
        if (this.draining) resolve(false);
        else if (
          groups.some((group) => {
            const warm = this.warming.get(group);
            return warm !== undefined && warm.signal !== stopped;
          })
        )
          resolve(false);
        else if (groups.every((group) => this.readyLanes(group) >= group.stagingWarm))
          resolve(!denied);
      };
      this.warmWaiters.add(check);
      check();
    });
    try {
      this.schedule();
      return await untilAborted(ready, stopped);
    } catch {
      return false;
    } finally {
      this.warmWaiters.delete(check);
      for (const group of groups) {
        if (this.warming.get(group)?.signal !== stopped) continue;
        this.releaseSeed(group, stopped);
      }
      this.schedule();
    }
  }

  private releaseSeed(group: ServingGroup, signal: AbortSignal): void {
    const warm = this.warming.get(group);
    if (warm?.signal !== signal) return;
    this.warming.delete(group);
    this.checkingWarm.delete(group);
    const ready = this.readyLanes(group);
    if (warm.reason === "prewarm") {
      group.startupWarm = Math.max(group.startupWarm, Math.min(ready, group.stagingWarm));
      if (
        !ready &&
        !group.waiting.length &&
        ![...group.slots].some((slot) => this.callsOn(slot) > 0)
      ) {
        group.minWarm = this.configuredWarmFloor(false);
        if (!group.minWarm && !group.startupWarm) group.demand = undefined;
      }
    }
    group.stagingWarm = 0;
    for (const slot of group.slots) {
      if (slot.seed !== signal) continue;
      slot.seed = undefined;
      if (!slot.ready && !this.callsOn(slot)) {
        this.retire(slot);
        slot.stop.abort();
      }
    }
    this.forgetEmptyGroup(group);
  }

  private readyLanes(group: ServingGroup): number {
    return [...group.slots].filter((slot) => slot.ready && !slot.closing).length;
  }

  private configuredWarmFloor(active = true): number {
    const configured =
      this.options.demand?.configuredFloor() ?? (this.laneClass === "stream" ? 1 : 0);
    // A cold start can consume the entire policy deadline. Keep one lane for known
    // groups under the same authorization and capacity limits as other demand floors.
    if (extensionPointRefs(this.options.manifest.provides ?? []).includes("object-store@1"))
      return Math.max(1, configured);
    return active && this.options.manifest.permissions?.policyHooks?.length
      ? Math.max(1, configured)
      : configured;
  }

  private warmFloor(demand: LaneDemandSample["demand"], active = true): number {
    return warmLaneFloor(
      demand,
      laneSlots(this.limits, this.laneClass),
      this.configuredWarmFloor(active),
      this.limits.maxLanesPerGroup,
    );
  }

  /** The serving and control lanes as the gauges see them. */
  private *snapshot(): Iterable<LaneSnapshot> {
    const capacity = laneSlots(this.limits, this.laneClass);
    for (const group of this.groups.values()) {
      for (const slot of group.slots) {
        const calls = this.callsOn(slot);
        yield {
          ...this.servingLabels(group.mode, "none", slot.orgId),
          state:
            this.draining || slot.closing
              ? "draining"
              : !slot.ready
                ? "starting"
                : calls > 0
                  ? "busy"
                  : "warm",
          calls,
          capacity: capacity.unary + capacity.stream,
        };
      }
    }
    for (const control of this.controls) {
      yield {
        laneClass: "control",
        mode: control.mode,
        role: "none",
        orgId: control.orgId,
        state: control.started ? "busy" : "starting",
        calls: control.started ? 1 : 0,
        capacity: 1,
      };
    }
  }

  private servingLabels(mode: ServingMode, role: string, orgId?: string): CallLabels {
    return { laneClass: this.laneClass, mode, role, orgId };
  }

  private reject(
    labels: CallLabels,
    reason: RejectionReason,
    retryAfterMs = Math.max(100, this.limits.scaleUpQueueMs),
  ): IsolatedRejection {
    this.options.observer?.rejected(labels, reason);
    return new IsolatedRejection(reason, retryAfterMs);
  }

  /** Books the busy time of a lane whose calls just ended, or of every busy lane at a flush. */
  private bookBusy(slot: ServingLane, until = performance.now(), stillBusy = false): void {
    if (slot.busySince === undefined) return;
    this.options.observer?.busy(slot.orgId, until - slot.busySince);
    slot.busySince = stillBusy ? until : undefined;
  }

  private checkpointBusy(): void {
    const now = performance.now();
    for (const group of this.groups.values()) {
      for (const slot of group.slots) {
        if (this.callsOn(slot) > 0) this.bookBusy(slot, now, true);
      }
    }
  }

  async register(): Promise<unknown> {
    const lane = await this.openControl("registration");
    try {
      this.expected = canonicalJson(lane.ready);
      return lane.ready;
    } finally {
      await lane.close();
    }
  }

  async invoke(
    callback: string,
    args: readonly unknown[] | (() => readonly unknown[]),
    scope: Invocation,
  ): Promise<unknown> {
    // diagnostics only (#2308): the kernel's own work from the preflight's end to the send
    const entryAt = stageStamp(scope.diagnosticCallId);
    publishStage(scope.diagnosticCallId, "invoke-scope", scope.diagnosticScopeAt, entryAt);
    const deviceWork = scope.deviceWork;
    const control = reservedSlot(deviceWork);
    const cutoff = control
      ? Math.min(scope.deadline ?? Infinity, performance.now() + 5_000)
      : undefined;
    if (deviceWork) scope = { ...scope };
    if (this.freeze)
      await this.waitForDecision(scope.signal, cutoff ?? scope.codec?.deadline ?? scope.deadline);
    this.assertServing();
    if (this.lifetime.aborted || this.expected === undefined) throw new IsolatedRpcError("closed");
    const now = performance.now();
    const { codec } = scope;
    const expectedWork = callback === "device-provider.exec" ? "exec" : deviceControlFor(callback);
    const parent = scope.execPin && this.execPins.get(scope.execPin);
    if (
      deviceWork !== expectedWork ||
      (deviceWork === "cancel" && !parent) ||
      (scope.execPin !== undefined &&
        (!control ||
          !parent ||
          parent.signal.aborted ||
          parent.slot.closing ||
          parent.slot.lane?.ended.aborted ||
          parent.slot.orgId !== scope.orgId ||
          parent.role !== scope.role)) ||
      (deviceWork &&
        (scope.mode !== "org" ||
          scope.model ||
          (control
            ? scope.lease || scope.work === "stream"
            : !scope.lease || scope.work !== "stream")))
    )
      throw new IsolatedRpcError("refused");
    // The method deadline starts at the ready lane. The stop cutoff also bounds all queue time.
    const requestedDeadline = codec ? codec.deadline : scope.deadline;
    // a leased invocation: a stream or socket route (3.2b), or a leased codec method (3.2e), whose
    // codec deadline then bounds the lease (the WebFetch call's own deadline for web-fetch)
    const leased = scope.lease !== undefined;
    const callCap =
      cutoff ??
      now +
        (leased ? Math.min(scope.lease?.hardMs ?? 0, MAX_RPC_LEASE_MS) : ISOLATED_CALL_TIMEOUT_MS);
    let deadlineAt = Math.min(requestedDeadline ?? Infinity, callCap);
    if (requestedDeadline !== undefined) remainingCallMs(deadlineAt);
    if (scope.signal?.aborted) throw new IsolatedRpcError("cancelled");
    const observer = this.options.observer;
    const labels: CallLabels =
      scope.mode === "setupCheck"
        ? { laneClass: "control", mode: "setupCheck", role: "none", orgId: scope.orgId }
        : this.servingLabels(scope.mode, scope.role ?? "none", scope.orgId);
    const work = scope.work ?? "unary";
    let release: (() => void) | undefined;
    const queueUntil = now + this.limits.maxQueueWaitMs;
    const deadline: QueueDeadline = {
      at: Math.min(queueUntil, deadlineAt),
      caller: deadlineAt <= queueUntil,
    };

    let serving: ServingLane | undefined;
    let lane: Lane | undefined;
    let bound: BoundInvocation | undefined;
    const invocation = scope.codec?.scope.invocation ?? randomUUID();
    const cleanup = new Set<() => Promise<unknown> | undefined>();
    let diagnostic: Omit<IsolatedServingDiagnostic, "sendingAt" | "laneId"> | undefined;
    let bindAt: number | undefined;
    // The lanes, the codec and the grant outlive the call: a linked signal that the finally below
    // aborts, which also detaches it from them (linked-signal.ts).
    let issuedPin: DeviceExecPin | undefined;
    let releasing: number | undefined;
    const call = linkSignals([this.lifetime, scope.codec?.signal, scope.signal]);
    if (deviceWork) call.follow(scope.authoritySignal);
    if (parent) call.follow(parent.signal);
    this.pendingCalls.add(call);
    try {
      if (!scope.codec || scope.codec.deadline > deadlineAt) {
        call.deadline(leased ? leaseRemainingMs(deadlineAt) : remainingCallMs(deadlineAt));
      }
      const callSignal = call.signal;
      let cold = scope.grantChecked === true;
      if (scope.mode === "setupCheck") {
        lane = await this.openControl(scope.mode, scope.orgId, callSignal);
        // A setup check always runs in a process of its own.
        observer?.coldWait(labels);
        cold = true;
      } else {
        const { mode, orgId, role } = scope;
        if (
          (role !== "api" && role !== "worker" && role !== "gateway") ||
          (mode === "org" ? !orgId : orgId !== undefined)
        ) {
          throw new IsolatedRpcError("refused");
        }
        const queuedAt = performance.now();
        publishStage(scope.diagnosticCallId, "invoke-entry", entryAt);
        const reserved = control
          ? await this.admitDeviceControl(
              this.getGroup(mode, orgId, role),
              control,
              labels,
              callSignal,
              deadline,
              parent?.slot,
            )
          : await timeStage(scope.diagnosticCallId, "admission", () =>
              this.admit(
                mode,
                orgId,
                role,
                work,
                callSignal,
                deadline,
                scope,
                callback.startsWith("device-provider."),
              ),
            );
        bindAt = stageStamp(scope.diagnosticCallId);
        serving = reserved.slot;
        release = reserved.release;
        if (deviceWork) observer?.deviceCapacity?.(deviceWork, "reserve");
        if (reserved.diagnostic && scope.diagnosticCallId) {
          diagnostic = {
            ...reserved.diagnostic,
            callId: scope.diagnosticCallId,
            queuedAt: performance.timeOrigin + queuedAt,
          };
        }
        observer?.queued(labels, (performance.now() - queuedAt) / 1_000, reserved.path);
        if (serving.stop.signal.aborted) throw new IsolatedRpcError("refused");
        if (performance.now() >= deadline.at) throw this.expired(labels, deadline);
        if (serving.lane) {
          lane = serving.lane;
        } else if (codec) {
          observer?.coldWait(labels);
          cold = true;
          // The lane start does not count against the method limit: the wait has its own budget,
          // still capped by the parent deadline, and the limit starts once the lane is ready.
          codec.suspendForColdStart();
          deadlineAt = Math.min(codec.deadline, callCap);
          lane = await timeStage(scope.diagnosticCallId, "lane-start", () =>
            this.waitForColdLane(serving as ServingLane, labels, deadlineAt, callSignal, codec),
          );
          bindAt = stageStamp(scope.diagnosticCallId);
        } else {
          observer?.coldWait(labels);
          cold = true;
          lane = await timeStage(scope.diagnosticCallId, "lane-start", () =>
            this.waitForServingLane(serving as ServingLane, labels, deadline, callSignal),
          );
          bindAt = stageStamp(scope.diagnosticCallId);
        }
      }
      if (codec) {
        // The method limit starts at the ready lane, warm or cold (#1519): the kernel's own work
        // and waits before it (preflight, grant check, admission, the lane start) had the lane
        // start budget. Everything the child answers from here on (the ingress update, the config
        // prepare, the invocation) is inside the method limit, so no pre-lane time is banked.
        codec.laneReady();
        deadlineAt = Math.min(codec.deadline, callCap);
        if (codec.deadline > deadlineAt)
          call.deadline(leased ? leaseRemainingMs(deadlineAt) : remainingCallMs(deadlineAt));
      }
      const ingressUpdate = !control && lane.prepareIngress(this.limits);
      if (ingressUpdate) await waitForLane(ingressUpdate, callSignal);
      remainingCallMs(deadlineAt);
      bound = Object.freeze({
        ...scope,
        ...(codec && { deadline: deadlineAt }),
        id: invocation,
        signal: callSignal,
        cleanup,
        requestBus: lane.requestBus,
      });
      codec?.bindLane(codecScope(lane.identity, bound));
      lane.invocations.set(invocation, bound);
      const laneId = lane.identity.lane;
      const result = await this.sendInvoke(
        lane,
        callback,
        invocation,
        args,
        scope.config,
        call,
        deadlineAt,
        leased,
        () => {
          // up to the boundary of the send path's own stages (sendingAt)
          publishStage(scope.diagnosticCallId, "lane-bind", bindAt);
          if (scope.receivedAt !== undefined) {
            observer?.overhead(labels, (performance.now() - scope.receivedAt) / 1000, cold);
          }
          if (deviceWork === "exec" && serving && scope.role && scope.onExecBound) {
            issuedPin = Object.freeze({ invocation });
            this.execPins.set(issuedPin, { slot: serving, role: scope.role, signal: callSignal });
            scope.onExecBound(issuedPin);
          }
          if (deviceWork) observer?.deviceCapacity?.(deviceWork, "dispatch");
          observer?.invoked(scope.orgId);
          if (diagnostic) {
            isolationServingDiagnostics.publish({
              ...diagnostic,
              laneId,
              sendingAt: performance.timeOrigin + performance.now(),
            } satisfies IsolatedServingDiagnostic);
          }
        },
      );
      // a traced call's return to the end of its release below (#2307)
      if (scope.diagnosticCallId !== undefined && isolationStageDiagnostics.hasSubscribers)
        releasing = diagnosticClock();
      return result;
    } catch (error) {
      // before the finally's cleanup: the broker still holds the call's sensitive values
      if (call.signal.reason instanceof IsolatedRpcError) throw call.signal.reason;
      this.handlerFailed(callback, bound, error);
      if (requestedDeadline !== undefined && !(error instanceof IsolatedLaneColdStart)) {
        try {
          remainingCallMs(deadlineAt);
        } catch (deadlineError) {
          if (error instanceof IsolatedRpcError && error.code !== "deadline") {
            try {
              this.options.onMaskedInvokeError?.(error.code);
            } catch {
              // Diagnostics must preserve the caller's deadline result.
            }
          }
          throw deadlineError;
        }
      }
      throw error;
    } finally {
      if (issuedPin) this.execPins.delete(issuedPin);
      this.releaseCall(call);
      call.abort();
      lane?.invocations.delete(invocation);
      for (const dispose of cleanup)
        void Promise.resolve()
          .then(dispose)
          .catch(() => {});
      release?.();
      if (deviceWork && release) observer?.deviceCapacity?.(deviceWork, "release");
      if (serving) {
        serving.lastUsed = ++this.sequence;
        if (this.callsOn(serving) === 0) {
          serving.idleSince = performance.now();
          this.bookBusy(serving);
        }
        this.schedule();
      } else if (lane) {
        await lane.close();
      }
      publishStage(scope.diagnosticCallId, "invoke-release", releasing);
    }
  }

  /** The lanes the live session leases pin (only {@link leaseSession} creates entries). */
  private readonly pinned = new WeakMap<IsolatedSessionLease, Lane>();

  /**
   * Admits a session lease on a serving lane of `scope`'s org (plan task 3.2d): the same admission
   * as a unary call, waiting for a cold lane within {@link LANE_COLD_START_BUDGET_MS}, but the
   * reserved slot is kept until the lease ends instead of when one call settles. See
   * {@link IsolatedSessionLease}. The caller checks the grant first; each call on the lease is its
   * own invocation ({@link invokeOn}) with its own grant check, deadline and database lease.
   */
  async leaseSession(scope: Invocation): Promise<IsolatedSessionLease> {
    if (this.freeze)
      await this.waitForDecision(scope.signal, scope.codec?.deadline ?? scope.deadline);
    this.assertServing();
    if (this.lifetime.aborted || this.expected === undefined) throw new IsolatedRpcError("closed");
    const { mode, orgId, role } = scope;
    if (
      mode !== "org" ||
      !orgId ||
      (role !== "api" && role !== "worker" && role !== "gateway") ||
      scope.codec !== undefined ||
      scope.deviceWork !== undefined
    ) {
      throw new IsolatedRpcError("refused");
    }
    if (scope.signal?.aborted) throw new IsolatedRpcError("cancelled");
    const now = performance.now();
    // never longer than one call may last, and never past the parent operation's deadline
    const deadlineAt = Math.min(scope.deadline ?? Infinity, now + ISOLATED_CALL_TIMEOUT_MS);
    remainingCallMs(deadlineAt);
    const labels = this.servingLabels(mode, role, orgId);
    const queueUntil = now + this.limits.maxQueueWaitMs;
    const deadline: QueueDeadline = {
      at: Math.min(queueUntil, deadlineAt),
      caller: deadlineAt <= queueUntil,
    };
    const wait = linkSignals([this.lifetime, scope.signal]);
    this.pendingCalls.add(wait);
    let reserved: ServingReservation | undefined;
    let lane: Lane | undefined;
    try {
      reserved = await this.admit(mode, orgId, role, "unary", wait.signal, deadline, scope);
      const serving = reserved.slot;
      if (serving.stop.signal.aborted) throw new IsolatedRpcError("refused");
      lane =
        serving.lane ??
        (await this.waitForServingLane(
          serving,
          labels,
          {
            at: Math.min(performance.now() + LANE_COLD_START_BUDGET_MS, deadlineAt),
            caller: true,
          },
          wait.signal,
        ));
      remainingCallMs(deadlineAt);
      this.assertServing();
      if (lane.ended.aborted || serving.stop.signal.aborted) throw new IsolatedRpcError("closed");
    } catch (error) {
      if (reserved) this.endReservation(reserved);
      if (wait.signal.reason instanceof IsolatedRpcError && wait.signal.reason.code === "draining")
        throw wait.signal.reason;
      throw error;
    } finally {
      this.pendingCalls.delete(wait);
      wait.dispose();
    }
    const held = reserved;
    // The lease ends with its lane (stopped, dead, revoked), with the lanes, or at its deadline.
    const life = linkSignals([this.lifetime, held.slot.stop.signal, lane.ended]);
    life.deadline(Math.max(1, Math.ceil(deadlineAt - performance.now())));
    let released = false;
    const end = () => {
      if (released) return;
      released = true;
      this.releaseCall(life);
      life.abort(new IsolatedRpcError("closed"));
      this.endReservation(held);
    };
    life.signal.addEventListener("abort", end, { once: true });
    const lease: IsolatedSessionLease = Object.freeze({
      orgId,
      signal: life.signal,
      deadline: deadlineAt,
      release: end,
    });
    this.pinned.set(lease, lane);
    this.dispatched.add(life);
    if (life.signal.aborted) end();
    return lease;
  }

  /** Gives a reservation back, as an invocation's `finally` does. */
  private endReservation(reserved: ServingReservation): void {
    reserved.release();
    const serving = reserved.slot;
    serving.lastUsed = ++this.sequence;
    if (this.callsOn(serving) === 0) {
      serving.idleSince = performance.now();
      this.bookBusy(serving);
    }
    this.schedule();
  }

  /**
   * One invocation on the lane a session lease pins (plan task 3.2d): bound, sent and cleaned up
   * like {@link invoke}'s, without a new reservation (the lease holds the slot). Fails `closed` when
   * the lease has ended or ends during the call: a session never moves to another lane.
   */
  async invokeOn(
    lease: IsolatedSessionLease,
    callback: string,
    args: readonly unknown[] | (() => readonly unknown[]),
    scope: Invocation,
  ): Promise<unknown> {
    if (this.freeze)
      await this.waitForDecision(scope.signal, scope.codec?.deadline ?? scope.deadline);
    this.assertServing();
    if (scope.deviceWork || callback.startsWith("device-provider."))
      throw new IsolatedRpcError("refused");
    const lane = this.pinned.get(lease);
    if (!lane || lease.signal.aborted || this.lifetime.aborted || lane.ended.aborted)
      throw new IsolatedRpcError("closed");
    if (scope.mode !== "org" || scope.orgId !== lease.orgId) throw new IsolatedRpcError("refused");
    if (scope.signal?.aborted) throw new IsolatedRpcError("cancelled");
    const { codec } = scope;
    // the pinned lane is ready (the lease holds it): the method limit starts now, not the lane
    // start budget the adapter's codec was built with (#1839)
    codec?.laneReady();
    const now = performance.now();
    const deadlineAt = Math.min(
      (codec ? codec.deadline : scope.deadline) ?? Infinity,
      now + ISOLATED_CALL_TIMEOUT_MS,
      lease.deadline,
    );
    const invocation = codec?.scope.invocation ?? randomUUID();
    const cleanup = new Set<() => Promise<unknown> | undefined>();
    let bound: BoundInvocation | undefined;
    const call = linkSignals([this.lifetime, codec?.signal, scope.signal, lease.signal]);
    this.pendingCalls.add(call);
    try {
      call.deadline(remainingCallMs(deadlineAt));
      const ingressUpdate = lane.prepareIngress(this.limits);
      if (ingressUpdate) await waitForLane(ingressUpdate, call.signal);
      remainingCallMs(deadlineAt);
      bound = Object.freeze({
        ...scope,
        ...(codec && { deadline: deadlineAt }),
        id: invocation,
        signal: call.signal,
        cleanup,
        requestBus: lane.requestBus,
      });
      codec?.bindLane(codecScope(lane.identity, bound));
      lane.invocations.set(invocation, bound);
      return await this.sendInvoke(
        lane,
        callback,
        invocation,
        args,
        scope.config,
        call,
        deadlineAt,
        // a session call is unary (at most the call ceiling): never a leased call (3.2b)
        false,
        () => this.options.observer?.invoked(scope.orgId),
      );
    } catch (error) {
      if (call.signal.reason instanceof IsolatedRpcError) throw call.signal.reason;
      this.handlerFailed(callback, bound, error);
      // the session's lane is gone (stopped, dead, revoked) or its lease was released: `closed`;
      // a lease that ran out is the parent operation's deadline
      if (lane.ended.reason instanceof IsolatedRpcError) throw lane.ended.reason;
      if (lane.ended.aborted) throw new IsolatedRpcError("closed");
      if (lease.signal.aborted)
        throw new IsolatedRpcError(performance.now() >= lease.deadline ? "deadline" : "closed");
      throw error;
    } finally {
      this.releaseCall(call);
      call.abort();
      lane.invocations.delete(invocation);
      for (const dispose of cleanup)
        void Promise.resolve()
          .then(dispose)
          .catch(() => {});
    }
  }

  /**
   * The child's own code failed the call and sent its error's sanitized message: the host's warn
   * log gets it (never the caller). An identity source's callbacks are never reported (#1815).
   */
  private handlerFailed(callback: string, bound: Invocation | undefined, error: unknown): void {
    const message = childErrorDetail(error);
    if (message === undefined || !bound || callback.startsWith("identity-source.")) return;
    try {
      this.options.onHandlerFailed?.({
        callback: callback.split(":", 1)[0]?.slice(0, 64) ?? "",
        invocation: bound,
        message,
      });
    } catch {
      // Diagnostics must leave the caller's result intact.
    }
  }

  /** Single send point for serving and setup calls, after the invocation is bound to the lane. */
  private async sendInvoke(
    lane: Lane,
    callback: string,
    invocation: string,
    args: readonly unknown[] | (() => readonly unknown[]),
    config: unknown,
    call: LinkedSignal,
    deadlineAt: number,
    leased: boolean,
    onDispatch: () => void,
  ): Promise<unknown> {
    const { signal } = call;
    const dispatch = async (configVersion?: string) => {
      if (this.freeze) await this.waitForDecision(signal, deadlineAt);
      this.assertServing();
      this.pendingCalls.delete(call);
      this.dispatched.add(call);
      remainingCallMs(deadlineAt);
      const scope = lane.invocations.get(invocation);
      const model = scope?.model;
      if (model) {
        if (
          !scope ||
          model.sha512 !== lane.identity.modelSha512 ||
          lane.identity.mode !== scope.mode ||
          lane.identity.orgId !== scope.orgId ||
          !MODEL_TRANSFERS.has(model.method) ||
          callback !== `model-provider.${model.method.slice(6)}` ||
          !!model.stream !== leased ||
          (!leased && model.method !== "model.embed") ||
          (scope.mode === "deployment" && model.method !== "model.listModels")
        )
          throw new IsolatedRpcError("refused");
        // A mismatched role is a local routing fault. Fail before dispatch without
        // classifying it as a refusal from the credential broker.
        if (lane.identity.role !== scope.role) throw new IsolatedRpcError("failed");
        call.follow(lane.ended);
        await untilAborted(model.confirm(), signal);
        if (signal.aborted || lane.invocations.get(invocation) !== scope)
          throw new IsolatedRpcError("cancelled");
        this.assertServing();
      }
      const payload = typeof args === "function" ? args() : args;
      // a leased call's term is at most the unary ceiling; the kernel renews it up to the deadline
      const timeoutMs = remainingCallMs(deadlineAt);
      const lease = leased ? { hardMs: leaseRemainingMs(deadlineAt) } : undefined;
      onDispatch();
      // a traced call's way from its serving diagnostic's sendingAt to the RPC call (#2307)
      const stageId =
        scope?.diagnosticCallId !== undefined && isolationStageDiagnostics.hasSubscribers
          ? scope.diagnosticCallId
          : undefined;
      const preparing = stageId === undefined ? undefined : diagnosticClock();
      const control = reservedSlot(scope?.deviceWork);
      // A traced plain invocation asks the child for its pauses (diagnostics only, #1519).
      const tracedCall =
        !model &&
        !scope?.deviceWork &&
        scope?.diagnosticCallId !== undefined &&
        isolationChildPauseDiagnostics.hasSubscribers
          ? scope.diagnosticCallId
          : undefined;
      // A traced model stream asks the child for its frame coding only (#1519): its terminal frame
      // is the stream's own, so the child's pauses are not wrapped into it.
      const codedStream =
        !!model?.stream &&
        scope?.diagnosticCallId !== undefined &&
        isolationChildPauseDiagnostics.hasSubscribers &&
        isolationStageDiagnostics.hasSubscribers;
      // The first database connection's lease travels with the request (#1519): issued here,
      // after admission and the grant, bound to this call's signal, so it dies with the call.
      const dbLease = !model && scope ? lane.preissueDbLease(scope) : undefined;
      // Its connection checkout waits travel on its terminal frame, never in a callback of their
      // own: an answer, an error, or the error that acknowledges a cancellation within the grace.
      const pgAcquired = !model && scope ? lane.pgAcquireSink(scope) : undefined;
      publishStage(stageId, "invoke-prepare", preparing);
      const sent = lane.rpc.call(
        model?.stream ? model.method : "invoke",
        {
          callback,
          invocation,
          args: payload,
          ...(configVersion !== undefined && { configVersion }),
          ...((tracedCall !== undefined || codedStream) && { diagnostics: true }),
          ...(dbLease !== undefined && { dbLease }),
          ...(pgAcquired !== undefined && { pgAcquire: true }),
        },
        {
          signal,
          timeoutMs,
          cancelGraceMs: CANCELLATION_GRACE_MS,
          ...(lease && { lease }),
          ...(control && { reservedSlot: control }),
          ...(model?.stream && { stream: model.stream }),
          ...(pgAcquired && { pgAcquire: pgAcquired }),
          // only while a stage subscriber listens, so an untraced call carries nothing (#1519)
          ...(scope?.diagnosticCallId !== undefined &&
            isolationStageDiagnostics.hasSubscribers && {
              diagnosticCallId: scope.diagnosticCallId,
            }),
        },
      );
      const pending =
        tracedCall === undefined ? sent : sent.then((reply) => pausedValue(reply, tracedCall));
      if (scope?.deviceWork === "exec" && scope.settleExec) {
        call.follow(lane.ended);
        const reply = await pending;
        signal.throwIfAborted();
        await untilAborted(scope.settleExec(reply, signal), signal);
        return reply;
      }
      if (!model) return pending;
      const reply = await pending;
      await untilAborted(model.confirm(), signal);
      if (signal.aborted || lane.rpc.closed) throw new IsolatedRpcError("closed");
      await model.settle(reply, signal);
      return reply;
    };
    return invocationUsesConfig(callback, this.options.manifest.name)
      ? lane.configs.withVersion(
          config,
          signal,
          dispatch,
          deadlineAt,
          // the id is looked up only while a stage subscriber listens (#1519)
          isolationStageDiagnostics.hasSubscribers
            ? lane.invocations.get(invocation)?.diagnosticCallId
            : undefined,
        )
      : dispatch();
  }

  private expired(labels: CallLabels, deadline: QueueDeadline): IsolatedRpcError {
    return deadline.caller ? new IsolatedRpcError("deadline") : this.reject(labels, "deadline");
  }

  private async waitForServingLane(
    slot: ServingLane,
    labels: CallLabels,
    deadline: QueueDeadline,
    signal: AbortSignal,
  ): Promise<Lane> {
    const remaining = deadline.at - performance.now();
    if (remaining <= 0) throw this.expired(labels, deadline);
    const expiry = new AbortController();
    const timer = setTimeout(() => expiry.abort(), Math.ceil(remaining));
    timer.unref();
    // The invocation's signal outlives this wait: a linked signal, detached in the finally.
    const wait = linkSignals([signal, expiry.signal]);
    try {
      const lane = await waitForLane(slot.opening, wait.signal);
      if (!signal.aborted && (expiry.signal.aborted || performance.now() >= deadline.at)) {
        throw this.expired(labels, deadline);
      }
      if (signal.aborted) throw new IsolatedRpcError("cancelled");
      return lane;
    } catch (error) {
      if (
        error instanceof IsolatedRpcError &&
        error.code === "cancelled" &&
        (expiry.signal.aborted || performance.now() >= deadline.at)
      ) {
        throw this.expired(labels, deadline);
      }
      throw error;
    } finally {
      clearTimeout(timer);
      wait.dispose();
    }
  }

  /**
   * A codec call's wait for its starting lane: up to {@link LANE_COLD_START_BUDGET_MS}, capped by
   * `hardDeadline` (the call's parent deadline). Running out of the budget fails the call and its
   * codec with {@link IsolatedLaneColdStart}; the caller's abort still ends the wait at once.
   * Concurrent calls of the group wait for the same `slot.opening`: admission reserves the slots of
   * a pending lane before it starts another (tryAdmission).
   */
  private async waitForColdLane(
    slot: ServingLane,
    labels: CallLabels,
    hardDeadline: number,
    signal: AbortSignal,
    codec: CodecInvocation<unknown, unknown>,
  ): Promise<Lane> {
    // Binds only a codec built without a lane start budget (its cold wait is capped by the parent
    // deadline alone). A codec built with one (every isolated adapter call) arrives with
    // `hardDeadline` at its own budget's end, which started before admission: never later than this.
    const budgetEnd = performance.now() + LANE_COLD_START_BUDGET_MS;
    try {
      return await this.waitForServingLane(
        slot,
        labels,
        { at: Math.min(budgetEnd, hardDeadline), caller: true },
        signal,
      );
    } catch (error) {
      // The codec's own lane start budget ran out first (a codec built with one).
      if (codec.signal.reason instanceof IsolatedLaneColdStart) throw codec.signal.reason;
      // The budget ran out, or the lane's own initialize timed out, before the parent deadline.
      if (
        error instanceof IsolatedRpcError &&
        error.code === "deadline" &&
        performance.now() < hardDeadline
      ) {
        const coldStart = new IsolatedLaneColdStart();
        codec.failColdStart(coldStart);
        throw coldStart;
      }
      throw error;
    }
  }

  /** Each serving lane has one stop/settlement permit and one cancellation permit.
   * Neither the ordinary fair queue nor its in-flight limits can prevent dispatch. */
  private admitDeviceControl(
    group: ServingGroup,
    kind: ReservedRpcSlot,
    labels: CallLabels,
    signal: AbortSignal,
    deadline: QueueDeadline,
    pinned?: ServingLane,
  ): Promise<ServingReservation> {
    if (signal.aborted) throw new IsolatedRpcError("cancelled");
    if (performance.now() >= deadline.at) throw this.expired(labels, deadline);
    const candidates = [...group.slots].filter((slot) => !slot.closing);
    const slot =
      pinned ??
      candidates.find((slot) => slot.ready && !slot.reserved.has(kind)) ??
      candidates.find((slot) => !slot.reserved.has(kind)) ??
      candidates.sort((a, b) => a.controlWaiters.size - b.controlWaiters.size)[0] ??
      (!this.options.quota.inBackoff(this.options.revision) &&
      group.slots.size < this.limits.maxLanesPerGroup
        ? this.startServing(group)
        : undefined);
    if (!slot) {
      this.forgetEmptyGroup(group);
      throw new IsolatedRpcError("overloaded");
    }
    const reserve = (path: AdmissionPath): ServingReservation => {
      if (this.callsOn(slot) === 0) slot.busySince = performance.now();
      slot.reserved.add(kind);
      slot.deviceControls++;
      return {
        slot,
        path,
        release: () => {
          slot.reserved.delete(kind);
          slot.deviceControls--;
          for (const wake of slot.controlWaiters) wake();
        },
      };
    };
    if (!slot.reserved.has(kind)) return Promise.resolve(reserve("fast"));
    if (slot.controlWaiters.size >= Math.min(8, this.limits.maxQueuedPerLane))
      throw this.reject(labels, "queue_full");
    return new Promise((resolve, reject) => {
      let timedOut = false;
      const wake = () => {
        const expired = timedOut || performance.now() >= deadline.at;
        if (!expired && !signal.aborted && !slot.closing && slot.reserved.has(kind)) return;
        slot.controlWaiters.delete(wake);
        signal.removeEventListener("abort", wake);
        clearTimeout(timer);
        if (expired) reject(this.expired(labels, deadline));
        else if (signal.aborted || slot.closing)
          reject(new IsolatedRpcError(slot.closing ? "closed" : "cancelled"));
        else resolve(reserve("queued"));
      };
      const timer = setTimeout(
        () => {
          timedOut = true;
          wake();
        },
        Math.max(1, Math.ceil(deadline.at - performance.now())),
      );
      timer.unref();
      slot.controlWaiters.add(wake);
      signal.addEventListener("abort", wake, { once: true });
    });
  }

  private admit(
    mode: ServingMode,
    orgId: string | undefined,
    role: ServingRole,
    work: WorkKind,
    signal: AbortSignal,
    deadline: QueueDeadline,
    scope: Invocation,
    device = false,
  ): Promise<ServingReservation> {
    const labels = this.servingLabels(mode, role, orgId);
    if (deadline.at <= performance.now()) return Promise.reject(this.expired(labels, deadline));
    if (signal.aborted) return Promise.reject(new IsolatedRpcError("cancelled"));
    const key = this.groupKey(mode, orgId, role);
    const group = this.groups.get(key);
    const fair = this.options.quota.admission;
    const identity: Omit<FairRequest, "admit"> = {
      // A new connection does not grant an authenticated device user another stream budget.
      ...fairnessKey(
        orgId,
        device && work === "stream" && scope.admission?.accountId
          ? { accountId: scope.admission.accountId, conversationId: scope.admission.conversationId }
          : scope.admission,
      ),
      ...(device &&
        work === "stream" && {
          deviceStream: scope.deviceWork === "exec" ? "foreground" : "other",
        }),
      work,
      policy: scope.orgAdmissionPolicy,
    };
    const warm = group && this.availableSlot(group, identity, true);
    if (group && warm && fair.size === 0 && !this.blocked(identity)) {
      const reservation = this.claim(group, warm, identity);
      this.schedule();
      return Promise.resolve(reservation);
    }
    const limits = this.limits;
    if (fair.isFull(identity, limits) || (group?.waiting.length ?? 0) >= limits.maxQueuedPerLane) {
      // Picking the warm lane above may have marked a burst that now never queues or reserves.
      group?.forgetIfDrained(identity.principal);
      return Promise.reject(this.reject(labels, "queue_full"));
    }
    return this.enqueue(
      group ?? this.getGroup(mode, orgId, role),
      signal,
      labels,
      deadline,
      identity,
      warm !== undefined,
    );
  }

  private enqueue(
    group: ServingGroup,
    signal: AbortSignal,
    labels: CallLabels,
    deadline: QueueDeadline,
    identity: Omit<FairRequest, "admit">,
    warm: boolean,
  ): Promise<ServingReservation> {
    return new Promise((resolve, reject) => {
      const remove = (error: IsolatedRpcError) => {
        this.remove(group, admission);
        reject(error);
        this.schedule();
      };
      const expire = () => this.expired(labels, deadline);
      const abort = () =>
        remove(performance.now() >= deadline.at ? expire() : new IsolatedRpcError("cancelled"));
      let pending = true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const request: FairRequest = {
        ...identity,
        admit: () => this.tryAdmission(group, admission),
      };
      this.startDemandHistory(group);
      const admission: Admission = {
        demand: group.demand,
        request,
        signal,
        deadline,
        labels,
        principalDeferred: false,
        removeFair: this.options.quota.admission.add(request),
        work: identity.work,
        queuedAt: performance.now(),
        resolve,
        reject,
        cleanup: () => {
          pending = false;
          clearTimeout(timer);
          signal.removeEventListener("abort", abort);
        },
      };
      group.waiting.push(admission);
      group.changeWaiting(request.principal, 1);
      admission.demand?.change(admission.work, 1, performance.now());
      // A warm arrival can run the next fair turn immediately. Older eligible
      // work still has its place, and a same-turn reservation needs no timer.
      if (warm && !this.blocked(identity)) this.options.quota.admission.admitNext();
      if (!pending) return;
      timer = setTimeout(
        () => remove(expire()),
        Math.max(1, Math.ceil(deadline.at - performance.now())),
      );
      timer.unref();
      signal.addEventListener("abort", abort, { once: true });
      this.schedule();
    });
  }

  private remove(group: ServingGroup, admission: Admission, admitted = false): void {
    if (!group.remove(admission)) return;
    group.changeWaiting(admission.request.principal, -1);
    admission.demand?.change(admission.work, -1, performance.now());
    if (!admitted) admission.removeFair();
    admission.cleanup();
    this.forgetEmptyGroup(group);
  }

  private forgetEmptyGroup(group: ServingGroup): void {
    if (
      group.slots.size === 0 &&
      group.waiting.length === 0 &&
      group.crashedAt === undefined &&
      group.minWarm === 0 &&
      group.startupWarm === 0 &&
      !this.warming.has(group) &&
      (!group.demand || group.demand.idleForWindow(performance.now()))
    )
      this.groups.delete(group.key);
  }

  private clearWake(): void {
    clearTimeout(this.wake);
    this.wake = undefined;
  }

  private schedule(): void {
    if (this.draining || this.scheduled || this.lifetime.aborted) return;
    this.scheduled = true;
    queueMicrotask(() => {
      try {
        if (this.draining || this.lifetime.aborted) return;
        this.admitControl();
        while (this.options.quota.admission.admitNext()) {
          // Every reservation consumes its organization's scheduling credit.
        }
        this.reconcile();
      } finally {
        this.scheduled = false;
      }
    });
  }

  private blocked(
    request: Omit<FairRequest, "admit">,
  ): "principal" | "paced" | "org" | "capacity" | undefined {
    const { quota } = this.options;
    const limits = this.limits;
    const unary =
      request.work === "unary"
        ? quota.unaryLimit(request, limits.maxUnaryPerPrincipal)
        : limits.maxUnaryPerPrincipal;
    const blocked =
      quota.admission.blockedBy(
        request,
        unary === limits.maxUnaryPerPrincipal ? limits : { ...limits, maxUnaryPerPrincipal: unary },
        limits.servingLanes * laneSlots(limits, this.laneClass)[request.work],
        foregroundSlots(laneSlots(limits, this.laneClass).stream),
      ) ?? (quota.hasCall(request.work, this.laneClass) ? undefined : "capacity");
    if (blocked || request.work !== "unary") return blocked;
    // The dominant principal's starts are spread over the window (#1519): it waits its turn in
    // the fair queue, and the lanes' wake retries it when its pacing interval ends.
    return quota.unaryPaced(request) ? "paced" : undefined;
  }

  private tryAdmission(group: ServingGroup, admission: Admission): boolean {
    const expired = performance.now() >= admission.deadline.at;
    if (admission.signal.aborted || expired) {
      this.remove(group, admission);
      admission.reject(
        expired
          ? this.expired(admission.labels, admission.deadline)
          : new IsolatedRpcError("cancelled"),
      );
      return false;
    }
    const blocked = this.blocked(admission.request);
    if (blocked) {
      if ((blocked === "principal" || blocked === "paced") && !admission.principalDeferred) {
        admission.principalDeferred = true;
        const adaptive =
          admission.request.work === "unary" &&
          this.options.quota.unaryLimit(admission.request, this.limits.maxUnaryPerPrincipal) <
            this.limits.maxUnaryPerPrincipal;
        this.options.observer?.principalDeferred(
          admission.labels,
          blocked === "paced" ? "paced" : adaptive ? "adaptive" : "fixed",
        );
      }
      return false;
    }
    let slot = this.availableSlot(group, admission.request, true);
    if (!slot) {
      const backoff = this.options.quota.backoffRemaining(this.options.revision);
      if (backoff > 0) {
        this.remove(group, admission);
        admission.reject(this.reject(admission.labels, "crash_backoff", backoff));
        return false;
      }
      // A pending lane can already reserve its slots. Only start a new one once those
      // slots are committed, even if the pending lane has taken a while to initialize.
      slot = this.availableSlot(group, admission.request, false);
      if (!slot && group.shouldGrow(this.limits, this.laneClass, performance.now())) {
        slot = this.startServing(group);
        if (!slot && this.options.quota.atCapacity("serving")) this.makeRoomFor(group);
      }
    }
    if (!slot) return false;
    const reservation = this.claim(group, slot, admission.request, "queued");
    this.remove(group, admission, true);
    admission.resolve(reservation);
    this.schedule();
    return true;
  }

  private availableSlot(
    group: ServingGroup,
    request: Pick<FairRequest, "work" | "principal" | "deviceStream">,
    ready: boolean,
  ): ServingLane | undefined {
    return group.pickSlot(
      request.work,
      request.principal,
      ready,
      this.limits,
      this.laneClass,
      performance.now(),
      request.deviceStream === "foreground",
    );
  }

  private callsOn(slot: ServingLane): number {
    return slot.calls.unary + slot.calls.stream + slot.deviceControls;
  }

  private claim(
    group: ServingGroup,
    slot: ServingLane,
    request: Omit<FairRequest, "admit">,
    path: AdmissionPath = "fast",
  ): ServingReservation {
    const { quota } = this.options;
    const releaseCall = quota.call(request.work, this.laneClass);
    const releaseFair = quota.admission.reserve(request);
    if (request.work === "unary") quota.unaryStarted(request);
    if (this.callsOn(slot) === 0) slot.busySince = performance.now();
    if (request.deviceStream === "foreground") slot.foreground++;
    group.changeReservation(slot, request.work, request.principal, 1);
    this.startDemandHistory(group);
    // A revoked group may begin a new sample history before its old calls finish.
    const demand = group.demand;
    demand?.change(request.work, 1, performance.now());
    slot.lastUsed = ++this.sequence;
    return {
      slot,
      path,
      ...(isolationServingDiagnostics.hasSubscribers && {
        diagnostic: this.servingDiagnostic(slot, request),
      }),
      release: () => {
        if (request.deviceStream === "foreground") slot.foreground--;
        group.changeReservation(slot, request.work, request.principal, -1);
        demand?.change(request.work, -1, performance.now());
        releaseFair();
        releaseCall();
      },
    };
  }

  private servingDiagnostic(
    slot: ServingLane,
    request: Omit<FairRequest, "admit">,
  ): IsolatedServingReservation {
    const limits = this.limits;
    const laneCapacity = laneSlots(limits, this.laneClass)[request.work];
    let ready = 0;
    for (const group of this.groups.values()) {
      for (const serving of group.slots) {
        if (serving.ready && !serving.closing) ready++;
      }
    }
    return {
      reservedAt: performance.timeOrigin + performance.now(),
      principalReserved: this.options.quota.admission.principalReserved(request),
      laneReserved: slot.calls[request.work],
      laneSlots: laneCapacity,
      readySlots: ready * laneCapacity,
      configuredSlots: limits.servingLanes * laneCapacity,
    };
  }

  private makeRoomFor(group: ServingGroup): void {
    let oldest: ServingLane | undefined;
    for (const candidate of this.groups.values()) {
      if (candidate === group || candidate.waiting.length > 0) continue;
      for (const slot of candidate.slots) {
        // Wait for a released process charge before reclaiming another idle slot.
        if (slot.closing) return;
        if (slot.ready && this.callsOn(slot) === 0 && (!oldest || slot.lastUsed < oldest.lastUsed))
          oldest = slot;
      }
    }
    // Reclaiming a slot terminates its child. Only a fresh process can initialize for another
    // org or mode, even if this one has finished all its calls.
    if (oldest) this.evict(oldest);
  }

  private startServing(
    group: ServingGroup,
    warmReason?: "prewarm" | "cutover" | "pressure",
  ): ServingLane | undefined {
    // After the node refused a start (the guard, or its last reading for a scale-up), no start
    // until the recheck: the scheduler wakes then. A scale-up start also waits for the reading to
    // show room; a group's first lane and a crash replacement go to the guard, which decides.
    const now = performance.now();
    if (now < this.budgetBlockedUntil) return;
    const scaleUp =
      warmReason !== undefined ||
      (group.crashedAt === undefined && [...group.slots].some((slot) => !slot.closing));
    if (scaleUp) {
      if (this.options.nodeBudget?.admits(this.laneClass) === false) {
        // recheck after a while (the scheduler wakes then), not on every scheduling pass
        this.budgetBlockedUntil = now + NODE_BUDGET_RECHECK_MS;
        this.options.observer?.rejected(
          { laneClass: this.laneClass, mode: group.mode, role: "none", orgId: group.orgId },
          "node_budget",
        );
        return;
      }
    }
    const lease = this.options.quota.process("serving", this.laneClass);
    if (!lease) return;
    // the lane's slots as configured now: its RPC peer is built for them, admission stays within
    const slots = laneSlots(this.limits, this.laneClass);
    const stop = new AbortController();
    // abort-any(cached): built once per lane process start; lives as long as the lane
    const end = AbortSignal.any([this.lifetime, stop.signal]);
    let lastPressure: { sample: LanePressure; at: number } | undefined;
    const reason: LaneStartReason =
      warmReason ?? (group.crashedAt === undefined ? "demand" : "crash");
    group.crashedAt = undefined;
    const removeSlot = () => {
      group.slots.delete(slot);
      group.forgetSlot(slot);
      this.forgetEmptyGroup(group);
      this.schedule();
    };
    // While an attempt is pending, its removal waits for the retry decision below: a lane whose
    // launch the guard refused at its launch limit keeps its slot, so new calls reserve it rather
    // than start more lanes against the full guard.
    let attemptPending = false;
    let removalRequested = false;
    const attempt = (attemptLease: ProcessLease) =>
      this.start(
        group.mode,
        group.orgId,
        {
          reason,
          role: group.modelRole ?? "none",
          slots,
          onPressure: (sample, at) => {
            if (!slot.ready || slot.closing) return;
            lastPressure = { sample, at };
            this.schedule();
          },
          onUnexpectedExit: () => {
            group.crashedAt = performance.now();
          },
        },
        end,
        end,
        () => this.retire(slot),
        () => {
          if (attemptPending) removalRequested = true;
          else removeSlot();
        },
        attemptLease,
      );
    const opening = this.openWithLaunchRetry(
      group,
      () => slot,
      lease,
      end,
      async (attemptLease) => {
        attemptPending = true;
        removalRequested = false;
        try {
          return await attempt(attemptLease);
        } finally {
          attemptPending = false;
        }
      },
      (retrying) => {
        if (removalRequested && !retrying) removeSlot();
        removalRequested = false;
      },
    );
    const slot: ServingLane = {
      seed: warmReason && warmReason !== "pressure" ? this.warming.get(group)?.signal : undefined,
      orgId: group.orgId,
      stop,
      opening,
      ready: false,
      closing: false,
      foreground: 0,
      deviceControls: 0,
      reserved: new Set(),
      controlWaiters: new Set(),
      calls: { unary: 0, stream: 0 },
      slots,
      unaryByPrincipal: new Map(),
      pressure: (now) =>
        lastPressure && now - lastPressure.at <= 3_000 ? lastPressure.sample : undefined,
      idleSince: performance.now(),
      lastUsed: ++this.sequence,
    };
    group.slots.add(slot);
    void opening.then(
      (lane) => {
        if (end.aborted || (slot.seed?.aborted && !this.callsOn(slot))) {
          this.retire(slot);
          void lane.close().catch(() => this.options.cleanupFault());
          return;
        }
        slot.lane = lane;
        slot.ready = true;
        if (this.callsOn(slot) === 0) slot.idleSince = performance.now();
        this.schedule();
      },
      () => {},
    );
    return slot;
  }

  /**
   * Starts a serving lane, and starts it again while the guard refuses its launch at the launch
   * limit (kind `launches`: freed within seconds). One retry per lane is in flight, after
   * {@link launchRetryPauseMs} (exponential with jitter); the calls reserved on the lane keep
   * waiting for the same opening, each within its own deadline and cold start budget
   * (waitForColdLane). A retry also waits out a hold of every start after a node limit refusal
   * (`budgetBlockedUntil`), never starting during it. It gives up when no call is reserved on the
   * lane any more, when the lane is stopped, once {@link LANE_COLD_START_BUDGET_MS} would pass, or
   * when no process lease is free; a capacity limit (`sandboxes`, `budget`) fails at once.
   */
  private async openWithLaunchRetry(
    group: ServingGroup,
    slot: () => ServingLane,
    lease: ProcessLease,
    end: AbortSignal,
    attempt: (lease: ProcessLease) => Promise<Lane>,
    settle: (retrying: boolean) => void,
  ): Promise<Lane> {
    const labels = this.servingLabels(group.mode, "none", group.orgId);
    const observer = this.options.observer;
    const giveUpAt = performance.now() + LANE_COLD_START_BUDGET_MS;
    let attemptLease = lease;
    let retries = 0;
    for (;;) {
      try {
        const lane = await attempt(attemptLease);
        settle(false);
        if (retries > 0) observer?.launchRetry(labels, "started");
        return lane;
      } catch (error) {
        const transient = isLaunchLimitRefusal(error);
        const waiting = this.callsOn(slot()) > 0;
        const giveUp = (reason: LaunchGiveUpReason): never => {
          settle(false);
          if (retries > 0) observer?.launchRetry(labels, "gave_up", reason);
          // Calls still waiting see a lane that could not start in time, as a deadline (a codec
          // call: its cold start error), never the guard's transient refusal itself.
          if (transient && reason !== "no_waiters" && reason !== "stopped") {
            throw new IsolatedRpcError("deadline");
          }
          throw error;
        };
        if (!transient) giveUp("limit");
        if (!waiting) giveUp("no_waiters");
        if (end.aborted) giveUp("stopped");
        // Wait for the pause, then for any hold of every start (M4 of 3.1b); another lane may
        // extend the hold meanwhile, so check again after each wait.
        let resumeAt = performance.now() + launchRetryPauseMs(retries);
        for (;;) {
          resumeAt = Math.max(resumeAt, this.budgetBlockedUntil);
          if (resumeAt >= giveUpAt) giveUp("timeout");
          await this.pauseForLaunch(resumeAt - performance.now(), end);
          if (end.aborted) giveUp("stopped");
          if (performance.now() >= this.budgetBlockedUntil) break;
        }
        if (this.callsOn(slot()) === 0) giveUp("no_waiters");
        const next = this.options.quota.process("serving", this.laneClass);
        if (!next) giveUp("no_lease");
        settle(true);
        observer?.launchRetry(labels, "retried");
        retries++;
        attemptLease = next as ProcessLease;
      }
    }
  }

  /** The lane's pause before its next launch; a stopped lane ends it at once. */
  private pauseForLaunch(ms: number, end: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      if (end.aborted) {
        resolve();
        return;
      }
      const wait = linkSignals([end]);
      const timer = setTimeout(done, ms);
      timer.unref();
      wait.signal.addEventListener("abort", done, { once: true });
      function done() {
        clearTimeout(timer);
        wait.dispose();
        resolve();
      }
    });
  }

  private reconcile(): void {
    this.clearWake();
    const now = performance.now();
    const limits = this.limits;
    const quota = this.options.quota;
    const backoff = quota.backoffRemaining(this.options.revision);
    const backingOff = backoff > 0;
    let next = this.waitingControl.some(({ mode }) => !quota.atCapacity(mode))
      ? quota.nextStart("control", now)
      : Infinity;
    // A required store cannot receive demand while unready. Its explicit prewarm needs
    // a wake at backoff expiry even when there are no requests to drive the scheduler.
    if (backingOff && this.warming.size) next = Math.min(next, now + backoff);
    // the node budget refused a scale-up start: no growth or warm-up until the recheck
    const budgetBlocked = now < this.budgetBlockedUntil;
    if (budgetBlocked) next = Math.min(next, this.budgetBlockedUntil);
    // a paced principal's queued call is retried when its pacing interval ends
    next = Math.min(next, quota.nextPacedStart(now));
    if (this.options.demand && this.groups.size > 0) {
      if (this.demandAt <= now) {
        this.demandAt = now + MINUTE_MS;
        const samples: LaneDemandSample[] = [];
        for (const group of this.groups.values()) {
          if (!group.demand) continue;
          const demand = group.demand.percentile(now);
          group.minWarm = this.warmFloor(demand, !group.demand.idleForWindow(now));
          // Retain the startup estimate until a complete local demand window replaces it.
          if (group.demand.idleForWindow(now) || group.demand.hasFullWindow(now))
            group.startupWarm = 0;
          if (demand.unary || demand.stream)
            samples.push({ mode: group.mode, orgId: group.orgId, demand });
          this.forgetEmptyGroup(group);
        }
        this.options.demand.report(samples);
      }
      next = Math.min(next, this.demandAt);
    }
    for (const check of this.warmWaiters) check();
    for (const group of this.groups.values()) {
      if (group.crashedAt !== undefined) {
        const forgetAt = group.crashedAt + CRASH_HISTORY_MS;
        if (forgetAt > now) next = Math.min(next, forgetAt);
        else {
          group.crashedAt = undefined;
          this.forgetEmptyGroup(group);
        }
      }
      if (
        !backingOff &&
        !budgetBlocked &&
        !quota.atCapacity("serving") &&
        group.shouldGrowForPressure(limits, this.laneClass, now)
      ) {
        this.startServing(group, "pressure");
        next = Math.min(next, quota.nextStart("serving", now));
      }
      if (!backingOff && !budgetBlocked && group.shouldGrow(limits, this.laneClass, now)) {
        if (group.waiting.length === 0) this.startServing(group);
        if (!quota.atCapacity("serving")) next = Math.min(next, quota.nextStart("serving", now));
      }
      if (
        !backingOff &&
        !budgetBlocked &&
        group.waiting.length === 0 &&
        quota.admission.size === 0
      ) {
        const count = [...group.slots].filter((slot) => !slot.closing).length;
        if (count < group.warmFloor(limits) && !quota.atCapacity("serving")) {
          const retryAt = quota.nextStart("serving", now);
          if (retryAt <= now + 1 || retryAt === Infinity) {
            this.authorizeWarm(group);
          }
          next = Math.min(next, quota.nextStart("serving", now));
        }
      }
      const oldest = group.waiting[0];
      if (oldest && oldest.queuedAt + limits.scaleUpQueueMs > now)
        next = Math.min(next, oldest.queuedAt + limits.scaleUpQueueMs);
      const reapAt = group.reapAt(limits, this.laneClass, now);
      if (reapAt <= now) {
        const low = group.lowSince !== undefined && now - group.lowSince >= SCALE_DOWN_MS;
        const idle = [...group.slots]
          .filter(
            (slot) =>
              slot.ready &&
              !slot.closing &&
              this.callsOn(slot) === 0 &&
              (low || now - slot.idleSince >= limits.idleReapMs),
          )
          .sort((a, b) => a.lastUsed - b.lastUsed)[0];
        if (idle) {
          group.lowSince = now;
          this.evict(idle, "idle_reap");
        }
      } else {
        next = Math.min(next, reapAt);
      }
    }
    if (Number.isFinite(next)) {
      this.wake = setTimeout(() => this.schedule(), Math.max(1, Math.ceil(next - now)));
      this.wake.unref();
    }
  }

  private readonly checkingWarm = new Map<ServingGroup, Promise<boolean>>();

  private authorizeWarm(group: ServingGroup): void {
    if (this.checkingWarm.has(group)) return;
    const staging = this.warming.get(group);
    if (staging?.signal.aborted) return;
    const reason = staging?.reason ?? "prewarm";
    if (!this.options.demand) {
      if (staging) this.startServing(group, reason);
      return;
    }
    const eligible = this.options.demand.authorize(group, staging !== undefined);
    this.checkingWarm.set(group, eligible);
    void eligible
      .catch(() => false)
      .then((allowed) => {
        if (this.checkingWarm.get(group) !== eligible) return;
        this.checkingWarm.delete(group);
        if (this.lifetime.aborted || staging?.signal.aborted || this.warming.get(group) !== staging)
          return;
        if (!allowed || staging?.confirm?.() === false) {
          // Fence earlier openings while their seed owner is still available.
          if (staging) {
            staging.deny();
            this.releaseSeed(group, staging.signal);
          }
          group.stagingWarm = 0;
          group.minWarm = 0;
          group.startupWarm = 0;
          group.demand = undefined;
          this.forgetEmptyGroup(group);
        } else if (!this.options.quota.admission.size && !group.waiting.length) {
          const count = [...group.slots].filter((slot) => !slot.closing).length;
          if (count < group.warmFloor(this.limits)) this.startServing(group, reason);
        }
        this.schedule();
      });
  }

  private retire(slot: ServingLane): void {
    slot.closing = true;
    for (const wake of slot.controlWaiters) wake();
    this.bookBusy(slot);
  }

  private evict(slot: ServingLane, reason: LaneExitReason = "normal"): void {
    if (slot.closing || this.callsOn(slot) !== 0 || !slot.lane) return;
    this.retire(slot);
    // Diagnostics only (#1519): an idle reap's tick and the end of its sandbox's close.
    const reapedAt =
      reason === "idle_reap" && isolationLaneStopDiagnostics.hasSubscribers
        ? diagnosticClock()
        : undefined;
    const closed = slot.lane.close(reason);
    void closed.catch(() => this.options.cleanupFault());
    if (reapedAt !== undefined)
      void closed.then(
        () =>
          isolationLaneStopDiagnostics.publish({
            reapedAt,
            goneAt: diagnosticClock(),
          } satisfies IsolatedLaneStopDiagnostic),
        () => {},
      );
  }

  private async openControl(
    mode: ControlAdmission["mode"],
    orgId?: string,
    signal = this.lifetime,
  ): Promise<Lane> {
    if (this.lifetime.aborted) throw new IsolatedRpcError("closed");
    if (signal.aborted) throw new IsolatedRpcError("cancelled");
    const limits = this.limits;
    const labels: CallLabels = { laneClass: "control", mode, role: "none", orgId };
    if (this.waitingControl.length >= limits.controlWaiters)
      throw this.reject(labels, "queue_full");
    return new Promise<Lane>((resolve, reject) => {
      const stopWaiting = (error: IsolatedRpcError) => {
        this.removeControl(admission);
        reject(error);
        this.schedule();
      };
      const abort = () => stopWaiting(new IsolatedRpcError("cancelled"));
      const timer = setTimeout(
        () => stopWaiting(this.reject(labels, "deadline")),
        mode === "setupCheck" ? limits.controlWaitMs : REGISTRATION_WAIT_MS,
      );
      timer.unref();
      const admission: ControlAdmission = {
        mode,
        orgId,
        signal,
        resolve,
        reject,
        cleanup: () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", abort);
        },
      };
      this.waitingControl.push(admission);
      signal.addEventListener("abort", abort, { once: true });
      this.schedule();
    });
  }

  private removeControl(admission: ControlAdmission): void {
    const index = this.waitingControl.indexOf(admission);
    if (index < 0) return;
    this.waitingControl.splice(index, 1);
    admission.cleanup();
  }

  private admitControl(): void {
    if (this.waitingControl.length === 0 || this.lifetime.aborted) return;
    if (this.options.quota.inBackoff(this.options.revision)) {
      for (const waiting of this.waitingControl.splice(0)) {
        waiting.cleanup();
        waiting.reject(
          this.reject(
            { laneClass: "control", mode: waiting.mode, role: "none", orgId: waiting.orgId },
            "crash_backoff",
          ),
        );
      }
      return;
    }
    for (const admission of [...this.waitingControl]) {
      const lease = this.options.quota.process(admission.mode);
      if (lease) this.startControl(admission, lease);
    }
  }

  private startControl(admission: ControlAdmission, lease: ProcessLease): void {
    this.removeControl(admission);
    const { mode, orgId, signal } = admission;
    const stop = new AbortController();
    // abort-any(rare): once per control process call (registration or setup check)
    const end = AbortSignal.any([this.lifetime, stop.signal]);
    // abort-any(rare): once per control process call (registration or setup check)
    const opening = this.start(
      mode,
      orgId,
      { reason: mode === "registration" ? "registration" : "setup_check", role: "none" },
      end,
      AbortSignal.any([end, signal]),
      () => {},
      () => {
        this.controls.delete(control);
        this.schedule();
      },
      lease,
    );
    const control: ControlProcess = { orgId, mode, stop, opening, started: false };
    this.controls.add(control);
    void opening.then(
      () => {
        control.started = true;
      },
      () => {},
    );
    admission.resolve(opening);
  }

  private async start(
    mode: InvocationMode | "registration",
    orgId: string | undefined,
    measure: {
      reason: LaneStartReason;
      role: ServingRole | "none";
      /** A serving lane's slots, fixed at its creation (its RPC peer's limits). */
      slots?: Record<WorkKind, number>;
      onUnexpectedExit?: () => void;
      onPressure?: (pressure: LanePressure, receivedAt: number) => void;
    },
    end: AbortSignal,
    admission: AbortSignal,
    retiring: () => void,
    removed: () => void,
    lease: ProcessLease,
  ): Promise<Lane> {
    const kind = mode === "registration" || mode === "setupCheck" ? mode : "serving";
    const startedAt = performance.now();
    // Diagnostics only: the start's wall clock and guard requests (#1519)
    const startedWall = startDiagnostics.hasSubscribers ? diagnosticClock() : 0;
    let engineRequests = 0;
    const labels: CallLabels = {
      laneClass: kind === "serving" ? this.laneClass : "control",
      mode,
      role: measure.role,
      orgId,
    };
    const nonce = randomUUID();
    const identity: LaneIdentity = Object.freeze({
      lane: nonce,
      ...(this.modelDigest && {
        modelSha512: this.modelDigest,
        ...(measure.role !== "none" && { role: measure.role }),
      }),
      mode,
      orgId,
      revision: this.options.revision,
    });
    const invocations = new Map<string, BoundInvocation>();
    const ended = new AbortController();
    const requestBus = new LaneRequestBus({
      onDrop: () => {
        try {
          this.options.onRequestBusDrop?.(orgId);
        } catch {
          // Diagnostics must leave delivery intact.
        }
      },
    });
    let close: ((reason?: LaneExitReason) => Promise<void>) | undefined;
    let sandboxCheck: ReturnType<typeof readSandboxCheck> | undefined;
    let pgLane: PgLaneSocket | undefined;
    /**
     * The database lease of `scope`, a live call of this org lane, whether the child asks for it
     * (`db.lease`) or the kernel sends it with the request frame; undefined when it may hold none.
     * The lease carries the kernel-derived principal: borrows waiting for a backend rotate between
     * an org's principals (#1519). Its signal is the bound call's, which follows the grant.
     */
    const dbLeaseOf = (scope: BoundInvocation): PgLease | undefined => {
      if (
        !pgLane ||
        scope.providerProbe ||
        orgId === undefined ||
        (scope.orgId !== undefined && scope.orgId !== orgId) ||
        !scope.signal
      )
        return undefined;
      return {
        orgId,
        principal: fairnessKey(orgId, scope.admission).principal,
        signal: scope.signal,
        ...(scope.diagnosticCallId !== undefined && {
          diagnosticCallId: scope.diagnosticCallId,
        }),
      };
    };
    let closing: Promise<void> | undefined;
    let exitReason: LaneExitReason | undefined;
    let crashed = false;
    let initialized = false;
    let controlCallbacks = 0;
    const crash = (cause: "exited" | "start_failed") => {
      if (crashed || closing || end.aborted || (!initialized && admission.aborted)) return;
      crashed = true;
      if (initialized) measure.onUnexpectedExit?.();
      const delay = this.options.quota.crashed(this.options.revision);
      try {
        this.options.onCrash?.(delay, cause);
      } catch {
        // Diagnostics must leave lane teardown and backoff intact.
      }
    };
    const tearDown = () => {
      void close?.().catch(() => this.options.cleanupFault());
    };
    const unexpectedExit = () => {
      crash(initialized ? "exited" : "start_failed");
      tearDown();
    };
    /** Why an initialized lane ended, once its sandbox is gone. */
    const exited = (): LaneExitReason =>
      crashed
        ? "crash"
        : (exitReason ?? (end.aborted && !this.lifetime.aborted ? "killed" : "normal"));
    try {
      this.options.profile?.assertFresh();
      if (mode === "org") {
        const upstream = this.options.postgres;
        if (!upstream) throw new IsolatedRpcError("refused");
        pgLane = await (await this.pgMultiplexer(upstream)).openLane(nonce);
        end.addEventListener("abort", () => void pgLane?.close().catch(() => {}), {
          once: true,
        });
      }
      const sandbox = await this.options.backend.start(
        {
          session: this.options.session,
          package: this.options.package,
          sandboxId: nonce,
          ...(pgLane && { postgres: pgLane }),
          laneClass: labels.laneClass,
          priority: launchPriority(measure.reason),
          signal: admission,
        },
        { mode, orgId },
      );
      engineRequests = sandbox.engineRequests ?? 0;
      const slots = measure.slots ?? laneSlots(this.limits, this.laneClass);
      const rpc = new IsolatedRpcPeer(sandbox.output, sandbox.input, {
        diagnosticLane: nonce,
        // the kernel grants leases (calls beyond the unary ceiling) and enforces their hard limit
        lease: "grant",
        ...(this.modelDigest && kind === "serving" && { transfers: MODEL_TRANSFERS }),
        // a `failed` call's child error message, kept for the warn log only (handlerFailed)
        acceptErrorDetail: true,
        ...(kind === "serving" && {
          limits: { inFlight: slots.unary + slots.stream },
          uploadSignal: (method, payload) => serviceUploadSignal(invocations, method, payload),
          reservedCallback: (method, payload) => {
            if (
              method !== "broker.device.control" ||
              !payload ||
              typeof payload !== "object" ||
              !("invocation" in payload) ||
              typeof payload.invocation !== "string"
            )
              return;
            return reservedSlot(invocations.get(payload.invocation)?.deviceWork);
          },
          // diagnostics only (#1519): frames are stamped only while a stage subscriber listens;
          // a callback frame belongs to the traced call its invocation was bound for
          frameCoding: {
            active: () => isolationStageDiagnostics.hasSubscribers,
            request: (payload: unknown) =>
              payload &&
              typeof payload === "object" &&
              "invocation" in payload &&
              typeof payload.invocation === "string"
                ? invocations.get(payload.invocation)?.diagnosticCallId
                : undefined,
          },
          // an HTTP route invocation (a stream slot) waits in at most two calls at a time: one
          // for write credit, one for a socket message; and each call with request bus
          // subscriptions in one for its next event; counted apart from the other requests
          waits: {
            methods: SERVING_WAIT_METHODS,
            inFlight: 2 * slots.stream + ISOLATED_REQUEST_SUBSCRIPTIONS_PER_LANE,
          },
        }),
        budget: lease.budget,
        requestBudget: lease.requestBudget,
        onOverloaded: (cause, method) => {
          callbackPressure(this.options.manifest.name, method, cause);
          this.options.observer?.rejected(
            labels,
            cause === "budget" ? "callback_budget" : "callback_limit",
          );
        },
        onClose: (_error, cause) => {
          if (cause === "transport" || (!initialized && cause === "protocol")) unexpectedExit();
          else tearDown();
        },
        handle: async (method, payload, requestSignal) => {
          this.options.profile?.assertFresh();
          const binary = payload instanceof RpcByteChunk ? payload : undefined;
          const frame = envelope(binary?.metadata ?? payload);
          const scope = typeof frame.invocation === "string" && invocations.get(frame.invocation);
          // Count fetches before quota admission, including a second one that never gets a permit.
          const evidence = scope ? scope.model?.routeEvidence : undefined;
          evidence?.enter(method, requestSignal);
          if (
            !scope ||
            end.aborted ||
            Object.keys(frame).length !== 2 ||
            !Object.hasOwn(frame, "invocation") ||
            !Object.hasOwn(frame, "args") ||
            !Array.isArray(frame.args) ||
            scope.signal?.aborted ||
            (binary && !BINARY_BROKER_METHODS.has(method))
          ) {
            throw new IsolatedRpcError("refused");
          }
          const control = reservedSlot(scope.deviceWork);
          // A control cannot request generic broker services, leases or credentials.
          if (!!control !== (method === "broker.device.control"))
            throw new IsolatedRpcError("refused");
          if (method === ISOLATED_DB_LEASE) {
            // Only an org lane has a database socket. The token is good for one connection that
            // serves this invocation, in the lane's org, until the invocation ends.
            const lease = frame.args.length === 0 ? dbLeaseOf(scope) : undefined;
            if (!lease || !pgLane) throw new IsolatedRpcError("refused");
            try {
              // The lease is answered before callback admission, and the child's transactions
              // then wait on the multiplexer socket: no broker permit is held while a borrow waits.
              return pgLane.lease(lease);
            } catch (error) {
              throw new IsolatedRpcError(
                error instanceof PgLeaseLimitError ? "overloaded" : "closed",
              );
            }
          }
          // Diagnostics only: the frame's arrival, admission and settlement for the load harness.
          const traced = traceCallback(scope.diagnosticCallId, method);
          let releaseService: () => void;
          try {
            if (control) {
              // RPC already holds this invocation's sole reserved callback until broker exit.
              releaseService = () => {};
            } else if (
              (scope.http && HTTP_WAIT_METHODS.has(method)) ||
              method === "broker.net.receive" ||
              method === REQUEST_BUS_WAIT_METHOD
            ) {
              // an HTTP route's waits (write credit, socket messages) hold no loop work while
              // they wait, and the exchange allows one of each per invocation, itself bounded by
              // the lane's stream slots; a request bus wait is one per call with subscriptions,
              // bounded by the lane's subscription limit: they do not take the serving callback
              // allowance
              releaseService = () => {};
            } else if (kind === "serving") {
              const { org, principal } = fairnessKey(scope.orgId, scope.admission);
              const pending = this.options.quota.servingCallback(
                `${org ?? ""}\u0000${principal}`,
                [requestSignal, end, scope.signal],
                scope.deadline,
                { permit: !STREAM_READ_METHODS.has(method) },
              );
              const admitted = pending instanceof Promise ? await pending : pending;
              releaseService = admitted.release;
              callbackPressure(this.options.manifest.name, method, "admitted");
              if (admitted.waitedMs > 0) {
                this.options.observer?.callbackQueued(
                  { ...labels, role: scope.role ?? "none" },
                  admitted.waitedMs / 1_000,
                );
              }
            } else {
              // Setup checks keep their own small allowance when serving work is saturated.
              if (controlCallbacks >= CONTROL_SERVICES_PER_LANE)
                throw new IsolatedRpcError("overloaded");
              controlCallbacks++;
              releaseService = () => {
                controlCallbacks--;
              };
            }
          } catch (error) {
            evidence?.invalidate();
            // A callback cancelled while it waited is not a refusal.
            if (!(error instanceof IsolatedRpcError && error.code === "cancelled")) {
              callbackPressure(
                this.options.manifest.name,
                method,
                error instanceof CallbackRefusal
                  ? error.source
                  : kind === "serving"
                    ? "other_refusal"
                    : "control",
              );
              this.options.observer?.rejected(
                { ...labels, role: scope.role ?? "none" },
                "callback_limit",
              );
            }
            if (traced) publishCallback(traced, false);
            throw error;
          }
          try {
            // Counted only once admitted, like the RPC layer's refusals.
            this.options.observer?.callback(scope.orgId, method);
            // The lane and the grant outlive the callback. Handles it returns (net and storage
            // readers) close with the invocation and follow the grant on their own.
            const callback = linkSignals([requestSignal, end, scope.signal]);
            if (traced) callbackDispatched(traced);
            let ok = false;
            try {
              if (method === "broker.dialIn.pull") {
                if (
                  scope.role !== "gateway" ||
                  !scope.dialInPull ||
                  frame.args.length !== 1 ||
                  typeof frame.args[0] !== "string"
                )
                  throw new IsolatedRpcError("refused");
                const chunk = await untilAborted(scope.dialInPull(frame.args[0]), callback.signal);
                callback.signal.throwIfAborted();
                ok = true;
                return chunk;
              }
              if (method === "broker.model.input") {
                const model = scope.model;
                if (!model || frame.args.length !== 1) throw new IsolatedRpcError("refused");
                await untilAborted(model.confirm(), callback.signal);
                if (
                  requestSignal.aborted ||
                  scope.signal?.aborted ||
                  end.aborted ||
                  invocations.get(scope.id) !== scope
                )
                  throw new IsolatedRpcError("cancelled");
                const result = model.read(frame.args[0]);
                ok = true;
                return result;
              }
              if (scope.model) {
                await untilAborted(scope.model.confirm(), callback.signal);
                if (callback.signal.aborted || invocations.get(scope.id) !== scope)
                  throw new IsolatedRpcError("cancelled");
              }
              const handler = traced ? handlerStage(method) : undefined;
              const args = binary ? [...frame.args, binary.bytes] : frame.args;
              const run = () =>
                this.options.broker(
                  method,
                  args,
                  scope,
                  callback.signal,
                  scope.codec ? codecScope(identity, scope) : undefined,
                );
              const result = await (handler
                ? timeStage(scope.diagnosticCallId, handler, run)
                : run());
              ok = true;
              return result;
            } finally {
              if (!ok && method !== "broker.net.fetch" && method !== "broker.net.discard")
                evidence?.invalidate();
              callback.dispose();
              if (traced) publishCallback(traced, ok);
            }
          } finally {
            releaseService();
          }
        },
      });
      close = (reason?: LaneExitReason) => {
        if (closing) return closing;
        exitReason = reason;
        ended.abort(end.reason);
        // every request bus subscription of the lane's calls ends with it
        void requestBus.close();
        retiring();
        end.removeEventListener("abort", tearDown);
        closing = Promise.resolve().then(async () => {
          const closeGate = pgLane?.close().catch(() => this.options.cleanupFault());
          try {
            await sandbox.close();
            await closeGate;
            lease.release();
          } catch {
            this.options.cleanupFault();
            await closeGate;
            this.options.quota.retryRemoval(() => sandbox.close(), lease.release);
          }
          if (initialized) this.options.observer?.laneExited(labels, exited());
          removed();
        });
        invocations.clear();
        rpc.close(
          end.reason instanceof IsolatedRpcError
            ? end.reason
            : new IsolatedRpcError(end.aborted ? "cancelled" : "closed"),
        );
        return closing;
      };
      end.addEventListener("abort", tearDown, { once: true });
      this.options.profile?.assertFresh();
      sandboxCheck = readSandboxCheck(sandbox.stderr, measure.onPressure);
      void sandbox.exited.then(unexpectedExit, unexpectedExit);
      // Registration and setup use the standard receive envelope, like their kernel leases.
      const ingressClass = kind === "serving" ? this.laneClass : "standard";
      let receiveBudget = childIngressLimits(this.limits, ingressClass);
      const response = envelope(
        await rpc.call(
          "initialize",
          {
            entry: this.options.entry,
            ...(this.modelDigest && { modelProvider: true }),
            nonce,
            mode,
            receiveBudget,
            // diagnostics only (#1519): the child stamps its frames from its first traced call on
            ...(isolationChildPauseDiagnostics.hasSubscribers && { diagnostics: true }),
            ...(orgId && { orgId }),
            ...(mode === "org" && {
              db: { login: this.options.credential.login, url: this.options.credential.url },
              rls: this.options.rls,
            }),
          },
          { signal: admission, timeoutMs: this.limits.maxQueueWaitMs },
        ),
      );
      if (
        response.nonce !== nonce ||
        canonicalJson(response.manifest) !== canonicalJson(this.options.manifest) ||
        canonicalJson(response.configSchemas) !== canonicalJson(this.options.configSchemas) ||
        !Array.isArray(response.callbacks)
      ) {
        throw new IsolatedRpcError("refused");
      }
      const ready = response.callbacks;
      if (mode !== "registration" && canonicalJson(ready) !== this.expected) {
        throw new IsolatedRpcError("refused");
      }
      initialized = true;
      const milliseconds = performance.now() - startedAt;
      this.options.observer?.laneStarted(labels, measure.reason, milliseconds / 1000);
      if (startDiagnostics.hasSubscribers)
        startDiagnostics.publish({
          plugin: this.options.manifest.name,
          kind,
          reason: measure.reason,
          milliseconds,
          lane: nonce,
          startedAt: startedWall,
          initializedAt: diagnosticClock(),
          engineRequests,
        } satisfies LaneStartSample);
      let updating: Promise<void> | undefined;
      const prepareIngress = (limits: IsolatedCapacity): Promise<void> | undefined => {
        const requested = childIngressLimits(limits, ingressClass);
        const next = increasedChildIngress(receiveBudget, requested);
        if (!next) return;
        // Keep one update in flight. A lane keeps headroom through later decreases in the
        // kernel ledger, and the next increase only replaces the bucket when necessary.
        if (updating) return updating.then(() => prepareIngress(limits));
        updating = rpc
          .call(CHILD_INGRESS_UPDATE, next, { signal: end })
          .then(() => {
            receiveBudget = next;
          })
          .finally(() => {
            updating = undefined;
          });
        return updating;
      };
      return {
        identity,
        rpc,
        configs: new IsolatedLaneConfig(rpc, orgId),
        close,
        ready,
        invocations,
        prepareIngress,
        ended: ended.signal,
        requestBus,
        preissueDbLease: (scope) => {
          // a device control asks for no lease (the callback refuses it); a model transfer and a
          // revision without tables use no database
          if (
            this.options.declaresTables !== true ||
            scope.mode !== "org" ||
            scope.orgId !== orgId ||
            scope.model ||
            reservedSlot(scope.deviceWork) ||
            end.aborted ||
            invocations.get(scope.id) !== scope
          )
            return undefined;
          const lease = dbLeaseOf(scope);
          return lease && pgLane?.preissue(lease);
        },
        pgAcquireSink: (scope) => {
          // a device control and a model transfer use no database, nor does a revision without
          // tables
          if (
            this.options.declaresTables !== true ||
            mode !== "org" ||
            scope.mode !== "org" ||
            scope.model ||
            reservedSlot(scope.deviceWork)
          )
            return undefined;
          const call = { ...labels, role: scope.role ?? "none" };
          return ({ samples, failed, dropped }) => {
            this.options.observer?.pgAcquireDropped(call, dropped);
            if (samples.length === 0 && failed.length === 0) return;
            if (samples.length > 0) this.options.observer?.pgAcquire(call, samples, "ok");
            if (failed.length > 0) this.options.observer?.pgAcquire(call, failed, "failed");
            if (isolationPgAcquireDiagnostics.hasSubscribers) {
              isolationPgAcquireDiagnostics.publish({
                laneId: nonce,
                ...(scope.diagnosticCallId !== undefined && { callId: scope.diagnosticCallId }),
                at: performance.timeOrigin + performance.now(),
                samples,
                ...(failed.length > 0 && { failed }),
              } satisfies IsolatedPgAcquireDiagnostic);
            }
          };
        },
      };
    } catch (error) {
      const failure = startFailure(error, admission);
      this.options.observer?.laneStartFailed(labels, failure);
      const report = () => {
        if (failure === "engine_capacity" || failure === "cancelled") return;
        const code = error instanceof IsolatedRpcError ? error.code : undefined;
        const reason = setupGroupReason(code);
        const category = reason === undefined ? code : "setup_failed";
        const isolationCheck = sandboxCheck?.();
        try {
          this.options.onStartFailure?.({
            mode,
            ...(orgId !== undefined && { orgId }),
            failure,
            ...((category === "initialization_failed" ||
              category === "setup_failed" ||
              category === "contract_refused") && { category }),
            ...(reason !== undefined && { reason }),
            ...(isolationCheck !== undefined && { isolationCheck }),
          });
        } catch {
          // Diagnostics must leave lane teardown and backoff intact.
        }
      };
      // The guard refusing a launch for lack of capacity is not a crash: no backoff. A refusal for
      // the node's limits holds every start for the recheck interval and refreshes the reading
      // (a refusal for launch slots is transient: the start is simply retried).
      if (failure !== "engine_capacity") crash("start_failed");
      else if (error instanceof ExtensionSandboxCapacityError && error.kind !== "launches") {
        this.budgetBlockedUntil = performance.now() + NODE_BUDGET_RECHECK_MS;
        void this.options.nodeBudget?.refresh().catch(() => {});
      }
      if (close) await close().catch(() => this.options.cleanupFault());
      else {
        await pgLane?.close().catch(() => this.options.cleanupFault());
        if (error instanceof ExtensionSandboxUnconfirmedCleanupError) {
          this.options.cleanupFault();
          this.options.quota.retryRemoval(error.retryRemove, lease.release);
        } else {
          lease.release();
        }
        retiring();
        removed();
      }
      // After closing the sandbox, PID 1 has finished writing its diagnostic.
      report();
      throw error;
    }
  }

  /** Stop the admitted processes and PostgreSQL gates while their grant is revoked. */
  revokeOrg(orgId?: string): void {
    this.clearWake();
    this.options.demand?.forget(orgId);
    for (const group of this.groups.values()) {
      if (orgId !== undefined && group.orgId !== orgId) continue;
      group.crashedAt = undefined;
      group.minWarm = 0;
      group.startupWarm = 0;
      group.stagingWarm = 0;
      group.demand = undefined;
      this.warming.delete(group);
      this.checkingWarm.delete(group);
      for (const admission of [...group.waiting]) {
        this.remove(group, admission);
        admission.reject(new IsolatedRpcError("refused"));
      }
      for (const slot of group.slots) {
        this.retire(slot);
        slot.stop.abort(new IsolatedRpcError("refused"));
      }
      this.forgetEmptyGroup(group);
    }
    for (const admission of [...this.waitingControl]) {
      if (orgId !== undefined && admission.orgId !== orgId) continue;
      this.removeControl(admission);
      admission.reject(new IsolatedRpcError("refused"));
    }
    for (const control of this.controls) {
      if (orgId === undefined || control.orgId === orgId) control.stop.abort();
    }
    this.schedule();
  }

  private rejectQueued(reason: "closed" | "draining" = "closed"): void {
    for (const group of this.groups.values()) {
      for (const admission of [...group.waiting]) {
        this.remove(group, admission);
        admission.reject(
          reason === "draining" ? new LocalLaneDrain() : new IsolatedRpcError(reason),
        );
      }
    }
    for (const admission of this.waitingControl.splice(0)) {
      admission.cleanup();
      admission.reject(reason === "draining" ? new LocalLaneDrain() : new IsolatedRpcError(reason));
    }
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    const openings = [...this.groups.values()].flatMap((group) =>
      [...group.slots].map((slot) => slot.opening),
    );
    openings.push(...[...this.controls].map((control) => control.opening));
    // The host owns the bounded invocation drain. Closing the supervisor cancels any remaining
    // admissions and starts, then waits for each sandbox's cleanup.
    this.shutdown.abort();
    this.closing = Promise.allSettled(
      openings.map(async (opening) => (await opening).close()),
    ).then(async () => {
      this.groups.clear();
      const multiplexer = await this.multiplexer?.catch(() => undefined);
      await multiplexer?.close().catch(() => this.options.cleanupFault());
    });
    return this.closing;
  }
}

/** The inventory's broker handler stage of a callback method (#1519 diagnostics only). */
function handlerStage(method: string): "kv-handler" | "net-handler" | undefined {
  return method.startsWith("broker.kv.")
    ? "kv-handler"
    : method.startsWith("broker.net.")
      ? "net-handler"
      : undefined;
}
