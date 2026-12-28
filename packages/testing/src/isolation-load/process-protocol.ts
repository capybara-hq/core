import type {
  IsolatedCallbackDiagnostic,
  IsolatedChildFrameCodingDiagnostic,
  IsolatedChildPauseDiagnostic,
  IsolatedNetFetchDiagnostic,
  IsolatedPgAcquireDiagnostic,
  IsolatedPgBorrowDiagnostic,
  IsolatedPgConnectDiagnostic,
  IsolatedPreflightDiagnostic,
  IsolatedRedisDiagnostic,
  IsolatedServingDiagnostic,
  IsolatedStageDiagnostic,
  KernelConfig,
  KernelQueryDiagnostic,
  LaneStartSample,
} from "@capybara-hq/kernel";
import type { ChannelInput } from "./channel-session.js";
import type { MetricPoint } from "./host-metrics.js";
import type { Workload } from "./infra.js";
import type { RpcFrameRow } from "./kernel-io-trace.js";
import type { KernelPauses } from "./kernel-pauses.js";
import type { Phase, ProcessPhase } from "./process-metrics.js";
import type { ServiceProbe } from "./resource-diagnostics.js";

export interface FixtureObservation {
  startedAt: number;
  finishedAt: number;
  serving?: Omit<IsolatedServingDiagnostic, "callId">;
  firstDeltaAt?: number;
  deltas?: number;
  channelUpdates?: number;
  connectorTiming?: {
    cacheHit?: boolean;
    acquireMs?: number;
    firstSqlMs?: number;
    upsertMs?: number;
    getMs?: number;
    setMs?: number;
    kvMs: number;
    sqlMs: number;
    upstreamMs: number;
  };
  kernelTrace?: KernelTrace;
  /**
   * The control arm's connector call with diagnostics: its PostgreSQL round trips, one per query
   * on the replica's pools (the in-process extension's), for the traced-call test (#1519).
   */
  pgRoundTrips?: number;
  /**
   * A lone traced model call's frames, written and received by the kernel, from its acceptance to
   * its first delta (#1519 hardware-derived expectations).
   */
  kernelFrames?: { sent: number; received: number; callbacks: Partial<Record<string, number>> };
}

/** A lane start with the RPC frames its lane carried until `initialize` returned (#1519). */
export interface LaneStartTrace extends LaneStartSample {
  frames: { sent: number; received: number };
  /** The driver phase the lane start completed in (null outside the phases). */
  phase: Phase | null;
}

/** The kernel's own view of an isolated call: its brokered callbacks and its preflight. */
export interface KernelResources {
  heapAfterGcBytes: number;
  /** Active handles and requests (`process.getActiveResourcesInfo`), timers excluded. */
  handles: number;
}

export interface KernelTrace {
  policyMs?: number;
  callbacks: Omit<IsolatedCallbackDiagnostic, "callId">[];
  preflight?: Omit<IsolatedPreflightDiagnostic, "callId">;
  /** The call's PostgreSQL borrows (#1519 instrumentation). */
  pgBorrows?: Omit<IsolatedPgBorrowDiagnostic, "callId">[];
  /** The call's PostgreSQL connection handshakes (#1519 instrumentation). */
  pgConnects?: Omit<IsolatedPgConnectDiagnostic, "callId">[];
  /** The Redis commands of the call's callbacks (#1519 instrumentation). */
  redis?: Omit<IsolatedRedisDiagnostic, "callId">[];
  /** The child's longest event-loop stall and GC pause while the call ran (#1519). */
  childPause?: Omit<IsolatedChildPauseDiagnostic, "callId">;
  /** The child's own encodes and decodes of the call's frames (#1519). */
  childFrameCoding?: Omit<IsolatedChildFrameCodingDiagnostic, "callId">;
  /** The stages of the call's brokered upstream fetches (#1519). */
  netFetches?: Omit<IsolatedNetFetchDiagnostic, "callId">[];
  /** The call's path stages with their schedstat wait (#1519 hardware-derived expectations). */
  stages?: Omit<IsolatedStageDiagnostic, "callId">[];
  /**
   * The kernel's own PostgreSQL round trips in the call's preflight, one per query, with a traced
   * fence's grant refresh that a cold call joins (#1519).
   */
  kernelQueries?: Omit<KernelQueryDiagnostic, "callId">[];
  /** The replica's GC pauses and event-loop stalls that overlapped the call (#1519). */
  kernelPauses?: KernelPauses;
  /** The call's lane's `throttled_usec` delta over the call, ms; null: not measured (#1519). */
  laneThrottledMs?: number | null;
}

/** Timing values are captured inside the replica even when the handler refuses the call. */
export type CallResult = {
  acceptedAt: number;
  completedAt: number;
  latencyMs: number;
} & (
  | { ok: true; answer: FixtureObservation }
  | { ok: false; error: RemoteError; kernelTrace?: KernelTrace }
);

type ChannelClose = "connect_returned" | "connect_rejected" | "shutdown";

// A failed connection can reject the next prepareChannel request. Keep its
// origin distinct from a refusal of that request, without forwarding provider text.
export class ChannelClosed extends Error {
  readonly code?: string;
  constructor(
    readonly channelClose: ChannelClose,
    reason: unknown,
  ) {
    super("Load channel closed");
    this.name = "ChannelClosed";
    const code = (reason as { code?: unknown } | null)?.code;
    if (
      typeof code === "string" &&
      [
        "refused",
        "closed",
        "cancelled",
        "draining",
        "overloaded",
        "deadline",
        "failed",
        "invalid",
        "initialization_failed",
        "setup_failed",
        "contract_refused",
      ].includes(code)
    ) {
      this.name = "IsolatedRpcError";
      this.code = code;
    }
  }
}

/** One idle-reaped lane's stop on the host wall clock (#1519 lane stop check). */
export interface LaneStop {
  reapedAt: number;
  goneAt: number;
}

/**
 * A replica's diagnostics subscriber that threw (#2287 review): how often and its first error.
 * The subscriber records it instead of throwing, so the traces it feeds are incomplete.
 */
export interface SubscriberFault {
  subscriber: string;
  count: number;
  message: string;
}

export interface RemoteError {
  channelClose?: ChannelClose;
  message: string;
  name: string;
  code?: string;
}

export type WorkerStart =
  | { role: "upstream"; diagnostics?: true; host?: string }
  | { role: "heavy-upstream"; diagnostics?: true; host?: string }
  | {
      role: "replica";
      kind: "control" | "isolated";
      config: KernelConfig;
      modelSha512?: string;
      installedConnector?: boolean;
      diagnostics?: true;
      spans?: true;
      /** Record the heavy phase's stalls into this directory (plan 2.7a-3). */
      stallDirectory?: string;
      /**
       * The Engine socket, to read a traced call's lane throttling (#1519): with diagnostics, or
       * for the traced sub-window.
       */
      engineSocket?: string;
    };

export type UpstreamUrls = { model: string; channel: string; mcp: string };
/**
 * The fakes' URLs: on loopback (the in-process control arm), and, when started with a host, the
 * same servers on that host address (the isolated arm: an isolated extension never reaches
 * loopback).
 */
export type StartResult<T extends WorkerStart> = T extends { role: "upstream" }
  ? UpstreamUrls & { isolated?: UpstreamUrls }
  : T extends { role: "heavy-upstream" }
    ? Pick<UpstreamUrls, "mcp"> & { isolatedMcp?: string }
    : null;

export interface UpstreamObservation {
  id: string;
  httpMethod: string;
  method?: string;
  elapsedMs: number;
  status: number;
  completed: boolean;
}

export interface UpstreamObservations {
  visits: UpstreamObservation[];
  dropped: number;
}

interface Methods {
  prepareChannel: [{ orgId: string; input: ChannelInput }, string];
  pushChannel: [{ connectionId: string; input: ChannelInput; accountId: string }, boolean];
  upstreamObservations: [undefined, UpstreamObservations];
  serviceProbes: [undefined, ServiceProbe[]];
  phase: [{ phase: Phase | null }, ProcessPhase | null];
  metrics: [undefined, MetricPoint[]];
  pgAcquires: [undefined, IsolatedPgAcquireDiagnostic[]];
  rpcFrames: [undefined, RpcFrameRow[]];
  laneStarts: [undefined, LaneStartTrace[]];
  /** Every idle reap the replica observed, its tick to the container gone (#1519). */
  laneStops: [undefined, LaneStop[]];
  subscriberFaults: [undefined, SubscriberFault[]];
  /**
   * Opens or closes the traced sub-window (#1519, coordinator ruling on #2287): the kernel's
   * diagnostic channels and the pause timer, the same in both arms, and every call traced.
   */
  trace: [{ on: boolean }, null];
  /** The replica's heap after a full GC and its open handles (#1519 leak check). */
  kernelResources: [undefined, KernelResources];
  createOrg: [{ login: string; name: string }, string];
  call: [{ orgId: string; workload: Workload; input: unknown; accountId: string }, CallResult];
  fence: [{ orgId: string }, null];
  installConnector: [{ archive: string; upgrade: boolean }, null];
  connectorVersion: [undefined, string];
  dropHints: [undefined, null];
  disable: [{ login: string; orgId: string; workload: Workload }, null];
  stop: [undefined, null];
}

export type Method = keyof Methods;
export type Argument<M extends Method> = Methods[M][0];
export type Result<M extends Method> = Methods[M][1];

export type Request = {
  [M in Method]: { id: number; method: M; argument: Argument<M> };
}[Method];

export type ChildMessage =
  | { type: "ready"; result: StartResult<WorkerStart> }
  | { type: "failed"; error: RemoteError }
  | { type: "reply"; id: number; result: unknown }
  | { type: "reply"; id: number; error: RemoteError };

export function remoteError(error: unknown): RemoteError {
  const code =
    (error as { code?: unknown } | null)?.code ?? (error as { kind?: unknown } | null)?.kind;
  const refused = code === "refused";
  let name = "Error";
  let message = String(error);
  if (refused) {
    name = "IsolatedRpcError";
    message = "Isolated RPC call refused";
  } else if (error instanceof Error) {
    name = error.name;
    message = error.message;
  }
  return {
    name,
    message,
    ...(typeof code === "string" && { code }),
    ...(error instanceof ChannelClosed && { channelClose: error.channelClose }),
  };
}
