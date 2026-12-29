import { createHash, randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { EventEmitter } from "node:events";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import {
  asPlatform,
  type CallbackPressure,
  closeKernelApp,
  createLogger,
  diagnosticCallContext,
  EffectiveConfigs,
  ExtensionAdminOps,
  ExtensionHost,
  ExtensionInstalls,
  ExtensionRegistry,
  ISOLATED_CALLBACK_DIAGNOSTICS,
  ISOLATED_CHILD_FRAME_CODING_DIAGNOSTICS,
  ISOLATED_CHILD_PAUSE_DIAGNOSTICS,
  ISOLATED_LANE_STOP_DIAGNOSTICS,
  ISOLATED_NET_FETCH_DIAGNOSTICS,
  ISOLATED_PG_ACQUIRE_DIAGNOSTICS,
  ISOLATED_PG_BORROW_DIAGNOSTICS,
  ISOLATED_PG_CONNECT_DIAGNOSTICS,
  ISOLATED_PREFLIGHT_DIAGNOSTICS,
  ISOLATED_PRESSURE_DIAGNOSTICS,
  ISOLATED_REDIS_DIAGNOSTICS,
  ISOLATED_RPC_FRAME_DIAGNOSTICS,
  ISOLATED_SERVING_DIAGNOSTICS,
  ISOLATED_STAGE_DIAGNOSTICS,
  ISOLATED_START_DIAGNOSTICS,
  type IsolatedCallbackDiagnostic,
  type IsolatedChildFrameCodingDiagnostic,
  type IsolatedChildPauseDiagnostic,
  type IsolatedLaneStopDiagnostic,
  type IsolatedNetFetchDiagnostic,
  type IsolatedPgAcquireDiagnostic,
  type IsolatedPgBorrowDiagnostic,
  type IsolatedPgConnectDiagnostic,
  type IsolatedPreflightDiagnostic,
  type IsolatedRedisDiagnostic,
  type IsolatedRpcFrameDiagnostic,
  type IsolatedServingDiagnostic,
  type IsolatedStageDiagnostic,
  isIsolatedPoint,
  KERNEL_FIXTURE_TRUST,
  KERNEL_QUERY_DIAGNOSTICS,
  type KernelQueryDiagnostic,
  kernelAppHttp,
  type LaneStartSample,
  ProviderRegistry,
  startKernelApp,
  traceKernelQueries,
  withOrgScope,
} from "@capybara-hq/kernel";
import type { Channel, ToolCallContext, ToolResult } from "@capybara-hq/plugin-sdk";
import {
  createOrg,
  enableOrgExtension,
  grantPackageRevision,
  login,
  waitFor,
} from "../kernel-helpers.js";
import { type ChannelInput, openChannel } from "./channel-session.js";
import { now } from "./clock.js";
import { installHostMetrics } from "./host-metrics.js";
import { FIXTURE_NAMES, loadFixtureSeam, modelLoadMembers, WORKLOADS } from "./infra.js";
import { framesUntil, RpcFrameAggregator } from "./kernel-io-trace.js";
import { recordKernelPauses } from "./kernel-pauses.js";
import { laneThrottle } from "./lane-throttle.js";
import type { Phase } from "./process-metrics.js";
import {
  type Argument,
  type CallResult,
  type FixtureObservation,
  type KernelResources,
  type KernelTrace,
  type LaneStartTrace,
  type LaneStop,
  remoteError,
  type SubscriberFault,
  type WorkerStart,
} from "./process-protocol.js";
import { runModelStream } from "./provider-stream.js";
import { serviceProbes } from "./service-probes.js";

const CALL_SHAPE = { agentId: "isolation-load-agent", conversationId: "isolation-load" };

/**
 * The replica's heap after a full GC and its open handles, for the leak check (#1519): the GC
 * runs synchronously (V8's `gc`, exposed for this call), then the heap in use is read. Handles
 * count the active resources other than timers and immediates (the harness's own come and go).
 */
function kernelResources(): KernelResources {
  setFlagsFromString("--expose-gc");
  (runInNewContext("gc") as () => void)();
  return {
    heapAfterGcBytes: process.memoryUsage().heapUsed,
    handles: process
      .getActiveResourcesInfo()
      .filter((kind) => kind !== "Timeout" && kind !== "Immediate").length,
  };
}

export async function startReplica(config: Extract<WorkerStart, { role: "replica" }>) {
  const metrics = installHostMetrics(WORKLOADS.model.plugin);
  const poolCap = config.config.net.maxConnectionsPerOrigin;
  const members = modelLoadMembers();
  const { official, ...marketplaces } = config.config.marketplaces;
  const app = await startKernelApp(
    {
      ...config.config,
      marketplaces: {
        ...marketplaces,
        official: { enabled: false, url: official.url, mirrors: official.mirrors },
      },
    },
    {
      env: {},
      logger: createLogger("warn"),
      ...(config.kind === "control"
        ? { [KERNEL_FIXTURE_TRUST]: true as const }
        : loadFixtureSeam(config.modelSha512, members)),
    },
    { signals: new EventEmitter() },
  );
  const host = app.get(ExtensionHost);
  const registry = app.get(ExtensionRegistry);
  const providers = app.get(ProviderRegistry);
  const configs = app.get(EffectiveConfigs);
  let gateway: ReturnType<typeof openChannel> | undefined;
  function provider() {
    return registry
      .list("channel")
      .find(
        (entry) =>
          entry.plugin === WORKLOADS.channel.plugin && entry.capability === WORKLOADS.channel.point,
      )?.impl as Channel | undefined;
  }
  function handler(workload: "connector") {
    const { plugin, tool } = WORKLOADS[workload];
    return registry.current(plugin)?.tools.find((entry) => entry.spec.name === tool)?.handler;
  }
  try {
    await waitFor(
      async () => {
        const model = registry
          .list("model-provider")
          .find(
            (entry) =>
              entry.plugin === WORKLOADS.model.plugin && entry.capability === "model-provider@2",
          );
        if (model && isIsolatedPoint(model.impl) !== (config.kind === "isolated"))
          throw new Error("Unexpected model provider placement");
        const channelProvider = provider();
        if (channelProvider && isIsolatedPoint(channelProvider) !== (config.kind === "isolated"))
          throw new Error("Unexpected channel placement");
        return !!(model && channelProvider && (config.installedConnector || handler("connector")));
      },
      110_000,
      "the replica model, channel and connector",
      100,
    );
  } catch (error) {
    await closeKernelApp(app);
    throw error;
  }

  // #1519 review of #2287: a diagnostics subscriber must never throw. Node rethrows a
  // subscriber's error on the next tick as an uncaught exception, which the kernel's process
  // guard counts as fatal, so each subscriber records its error here instead and the run reports
  // it (`subscriberFaults`).
  const subscriberFaults = new Map<string, SubscriberFault>();
  const guarded =
    (subscriber: string, observe: (event: unknown) => void) =>
    (event: unknown): void => {
      try {
        observe(event);
      } catch (error) {
        const fault = subscriberFaults.get(subscriber);
        if (fault) fault.count++;
        else
          subscriberFaults.set(subscriber, {
            subscriber,
            count: 1,
            message: error instanceof Error ? error.message : String(error),
          });
      }
    };
  const serving = new Map<string, IsolatedServingDiagnostic | undefined>();
  const pgAcquires: IsolatedPgAcquireDiagnostic[] = [];
  const servingChannel = channel(ISOLATED_SERVING_DIAGNOSTICS);
  const pgChannel = channel(ISOLATED_PG_ACQUIRE_DIAGNOSTICS);
  // #1519: a traced call's lane throttling, read when it is sent to its lane and after it ended
  // (the Engine socket is passed with diagnostics or for the traced sub-window)
  const throttle =
    config.kind === "isolated" && config.engineSocket
      ? laneThrottle(config.engineSocket)
      : undefined;
  const throttleAtSend = new Map<string, { laneId: string; at: Promise<number | null> }>();
  const observeServing = guarded("observeServing", (event: unknown) => {
    const sample = event as IsolatedServingDiagnostic;
    if (serving.has(sample.callId)) serving.set(sample.callId, sample);
    // only a traced call reads its lane's throttling (two Engine reads)
    if (throttle && serving.has(sample.callId) && traces.has(sample.callId))
      throttleAtSend.set(sample.callId, {
        laneId: sample.laneId,
        at: throttle.read(sample.laneId, true),
      });
  });
  /**
   * Adds what is read after a traced call ended, success or failure alike: the replica's pauses
   * over the call and its lane's throttled time (#2245: once set on failures only).
   */
  const finishTrace = async (
    trace: KernelTrace,
    callId: string,
    measured: { acceptedAt: number; completedAt: number },
  ) => {
    if (pauses) trace.kernelPauses = pauses.between(measured.acceptedAt, measured.completedAt);
    if (throttle) trace.laneThrottledMs = await laneThrottledMs(callId);
  };
  /** The call's lane's throttled time over the call: null when either read is missing. */
  const laneThrottledMs = async (callId: string): Promise<number | null> => {
    const sent = throttleAtSend.get(callId);
    throttleAtSend.delete(callId);
    if (!throttle || !sent) return null;
    const [before, after] = await Promise.all([sent.at, throttle.read(sent.laneId)]);
    return before === null || after === null ? null : Math.max(0, after - before);
  };
  const observePg = guarded("observePg", (event: unknown) => {
    pgAcquires.push(event as IsolatedPgAcquireDiagnostic);
  });
  if (config.kind === "isolated") {
    servingChannel.subscribe(observeServing);
    pgChannel.subscribe(observePg);
  }
  // With diagnostics, each isolated connector call also records the kernel's callback and
  // preflight timings (2.2h step 0).
  const traces = new Map<string, KernelTrace>();
  const callbackChannel = channel(ISOLATED_CALLBACK_DIAGNOSTICS);
  const preflightChannel = channel(ISOLATED_PREFLIGHT_DIAGNOSTICS);
  const observeCallback = guarded("observeCallback", (event: unknown) => {
    const { callId, ...callback } = event as IsolatedCallbackDiagnostic;
    traces.get(callId)?.callbacks.push(callback);
  });
  const observePreflight = guarded("observePreflight", (event: unknown) => {
    const { callId, ...preflight } = event as IsolatedPreflightDiagnostic;
    const trace = traces.get(callId);
    if (trace) {
      trace.preflight = preflight;
      if (config.spans && preflight.policyMs !== undefined) trace.policyMs = preflight.policyMs;
    }
  });
  // With diagnostics every isolated call is traced for the whole run. Otherwise every call of
  // either arm is traced while the step's traced sub-window is open (coordinator ruling on
  // #2287): both arms subscribe the same kernel channels and run the same pause timer, and a
  // control call keeps a trace it never reports, so both bear the same cost.
  const diagnosing = config.kind === "isolated" && config.diagnostics === true;
  let windowOpen = false;
  let subscribed = false;
  const tracing = () => subscribed;
  // a lone model call's frames: diagnostics only
  const framing = diagnosing;
  // #1519: the control arm counts only its connector calls' PostgreSQL round trips (the
  // in-process extension's, on the replica's pools), so the traced-call test can compare the
  // arms' borrows; the count is no sample input
  const controlTracing = config.kind === "control" && config.diagnostics === true;
  const controlRoundTrips = new Map<string, number>();
  // #1519: a traced fence's grant refresh, whose round trips the next traced connector call takes:
  // the cold call joins the grant read the fence started (the cold preflight's reads)
  let fenceTrace: { id: string; queries: NonNullable<KernelTrace["kernelQueries"]> } | undefined;
  // #1519: each traced call's PostgreSQL borrows and Redis commands, and every lane's RPC frame
  // stages by phase (borrows and frames carry what lanes.ts hands the multiplexer and the pipe).
  const borrowChannel = channel(ISOLATED_PG_BORROW_DIAGNOSTICS);
  const connectChannel = channel(ISOLATED_PG_CONNECT_DIAGNOSTICS);
  const redisChannel = channel(ISOLATED_REDIS_DIAGNOSTICS);
  const frameChannel = channel(ISOLATED_RPC_FRAME_DIAGNOSTICS);
  const pauseChannel = channel(ISOLATED_CHILD_PAUSE_DIAGNOSTICS);
  const childCodingChannel = channel(ISOLATED_CHILD_FRAME_CODING_DIAGNOSTICS);
  const netFetchChannel = channel(ISOLATED_NET_FETCH_DIAGNOSTICS);
  const frames = new RpcFrameAggregator();
  let currentPhase: Phase | null = null;
  const observeBorrow = guarded("observeBorrow", (event: unknown) => {
    const { callId, ...borrow } = event as IsolatedPgBorrowDiagnostic;
    const trace = callId === null ? undefined : traces.get(callId);
    if (!trace) return;
    trace.pgBorrows ??= [];
    trace.pgBorrows.push(borrow);
  });
  // #1519: each traced call's PostgreSQL connection handshakes (lease, accept, auth, ready)
  const observeConnect = guarded("observeConnect", (event: unknown) => {
    const { callId, ...connect } = event as IsolatedPgConnectDiagnostic;
    const trace = callId === null ? undefined : traces.get(callId);
    if (!trace) return;
    trace.pgConnects ??= [];
    trace.pgConnects.push(connect);
  });
  const observeRedis = guarded("observeRedis", (event: unknown) => {
    const { callId, ...command } = event as IsolatedRedisDiagnostic;
    const trace = traces.get(callId);
    if (!trace) return;
    trace.redis ??= [];
    trace.redis.push(command);
  });
  // #1519: the child's event-loop stall and GC pause while the traced call ran
  const observePause = guarded("observePause", (event: unknown) => {
    const { callId, ...pause } = event as IsolatedChildPauseDiagnostic;
    const trace = traces.get(callId);
    if (trace) trace.childPause = pause;
  });
  // #1519: the child's own encodes and decodes of the traced call's frames
  const observeChildCoding = guarded("observeChildCoding", (event: unknown) => {
    const { callId, ...coding } = event as IsolatedChildFrameCodingDiagnostic;
    const trace = traces.get(callId);
    if (trace) trace.childFrameCoding = coding;
  });
  // #1519: the stages of each traced call's brokered upstream fetches
  const observeNetFetch = guarded("observeNetFetch", (event: unknown) => {
    const { callId, ...fetch } = event as IsolatedNetFetchDiagnostic;
    const trace = traces.get(callId);
    if (!trace) return;
    trace.netFetches ??= [];
    trace.netFetches.push(fetch);
  });
  // #1519 hardware-derived expectations: each traced call's path stages and the kernel's own
  // PostgreSQL round trips in its preflight
  const stageChannel = channel(ISOLATED_STAGE_DIAGNOSTICS);
  const queryChannel = channel(KERNEL_QUERY_DIAGNOSTICS);
  const observeStage = guarded("observeStage", (event: unknown) => {
    const { callId, ...stage } = event as IsolatedStageDiagnostic;
    const trace = traces.get(callId);
    if (!trace) return;
    trace.stages ??= [];
    trace.stages.push(stage);
  });
  const observeQuery = guarded("observeQuery", (event: unknown) => {
    const { callId, ...query } = event as KernelQueryDiagnostic;
    const counted = controlRoundTrips.get(callId);
    // a pool checkout or an epoch wait is no round trip (#2308)
    if (counted !== undefined && query.wait === undefined)
      controlRoundTrips.set(callId, counted + 1);
    const trace = traces.get(callId);
    if (!trace) {
      if (fenceTrace?.id === callId) fenceTrace.queries.push(query);
      return;
    }
    trace.kernelQueries ??= [];
    trace.kernelQueries.push(query);
  });
  // #1519: every lane start with the RPC frames its lane carried until `initialize` returned
  const startChannel = channel(ISOLATED_START_DIAGNOSTICS);
  const laneStarts: LaneStartTrace[] = [];
  const startFrames = new Map<string, { sent: number; received: number }>();
  const startedLanes = new Set<string>();
  const observeStart = guarded("observeStart", (event: unknown) => {
    const sample = event as LaneStartSample;
    // find the new lane's cgroup now, so its first traced call's throttling can be read
    void throttle?.read(sample.lane);
    laneStarts.push({
      ...sample,
      frames: startFrames.get(sample.lane) ?? { sent: 0, received: 0 },
      phase: currentPhase,
    });
    startFrames.delete(sample.lane);
    startedLanes.add(sample.lane);
  });
  // #1519: the frames of a model stream to its first delta, kept only while one model call runs
  let modelCalls = 0;
  let modelFrames: IsolatedRpcFrameDiagnostic[] | undefined;
  const observeFrame = guarded("observeFrame", (event: unknown) => {
    const frame = event as IsolatedRpcFrameDiagnostic;
    frames.observe(frame, currentPhase);
    if (frame.lane !== null && !startedLanes.has(frame.lane)) {
      const counts = startFrames.get(frame.lane) ?? { sent: 0, received: 0 };
      if (frame.kind === "sent") counts.sent++;
      else counts.received++;
      startFrames.set(frame.lane, counts);
    }
    modelFrames?.push(frame);
  });

  const pressure = channel(ISOLATED_PRESSURE_DIAGNOSTICS);
  const counts = new Map<string, number>();
  const fixtures = new Set<string>(Object.values(WORKLOADS).map((w) => w.plugin));
  const count = guarded("count", (event: unknown) => {
    const { plugin, method, source } = event as CallbackPressure;
    if (!fixtures.has(plugin)) return;
    const key = [plugin, method, source].join("/");
    counts.set(key, (counts.get(key) ?? 0) + 1);
  });
  if (config.kind === "isolated") pressure.subscribe(count);
  const subscribeTracing = () => {
    if (subscribed) return;
    subscribed = true;
    callbackChannel.subscribe(observeCallback);
    preflightChannel.subscribe(observePreflight);
    borrowChannel.subscribe(observeBorrow);
    connectChannel.subscribe(observeConnect);
    redisChannel.subscribe(observeRedis);
    pauseChannel.subscribe(observePause);
    childCodingChannel.subscribe(observeChildCoding);
    netFetchChannel.subscribe(observeNetFetch);
    // every RPC frame: diagnostics only, the traced sub-window needs none of them
    if (diagnosing) frameChannel.subscribe(observeFrame);
    stageChannel.subscribe(observeStage);
    if (!controlTracing) queryChannel.subscribe(observeQuery);
  };
  const unsubscribeTracing = () => {
    if (!subscribed) return;
    subscribed = false;
    callbackChannel.unsubscribe(observeCallback);
    preflightChannel.unsubscribe(observePreflight);
    connectChannel.unsubscribe(observeConnect);
    borrowChannel.unsubscribe(observeBorrow);
    redisChannel.unsubscribe(observeRedis);
    pauseChannel.unsubscribe(observePause);
    childCodingChannel.unsubscribe(observeChildCoding);
    netFetchChannel.unsubscribe(observeNetFetch);
    if (diagnosing) frameChannel.unsubscribe(observeFrame);
    stageChannel.unsubscribe(observeStage);
    if (!controlTracing) queryChannel.unsubscribe(observeQuery);
  };
  if (diagnosing) subscribeTracing();
  // every isolated lane start, traced or not: the lane start rows' raw samples and the leak
  // check's pressure starts (coordinator ruling on the 4.3a gate round)
  if (config.kind === "isolated") startChannel.subscribe(observeStart);
  // every isolated idle reap, the reaper's tick to the container gone: the lane stop check
  // (coordinator ruling on #2287); idle reaps are rare, so it is always on
  const laneStops: LaneStop[] = [];
  const stopChannel = channel(ISOLATED_LANE_STOP_DIAGNOSTICS);
  const observeStop = guarded("observeStop", (event: unknown) => {
    const { reapedAt, goneAt } = event as IsolatedLaneStopDiagnostic;
    laneStops.push({ reapedAt, goneAt });
  });
  if (config.kind === "isolated") stopChannel.subscribe(observeStop);
  if (controlTracing) queryChannel.subscribe(observeQuery);
  // #1519: the replica's own GC pauses and event-loop stalls, read per traced call. The 10 ms
  // timer runs whenever calls are traced, in both arms, so both bear its cost: the whole run with
  // diagnostics, the traced sub-window otherwise.
  let pauses = config.diagnostics === true ? recordKernelPauses() : undefined;

  type CallTiming = () => { acceptedAt: number; completedAt: number; latencyMs: number };

  const beginModelFrameCapture = (): typeof modelFrames => {
    if (!framing) return undefined;
    if (++modelCalls === 1) {
      modelFrames = [];
      return modelFrames;
    }
    modelFrames = undefined;
    return undefined;
  };

  const endModelFrameCapture = (capture: typeof modelFrames): void => {
    if (!framing) return;
    modelCalls--;
    if (modelFrames === capture) modelFrames = undefined;
  };

  const callModel = async (
    orgId: string,
    input: unknown,
    accountId: string,
    acceptedAt: number,
    timing: CallTiming,
  ): Promise<CallResult> => {
    // A lone traced model call keeps its lanes' frames, counted up to the first delta.
    const capture = beginModelFrameCapture();
    // #1519: a traced model stream carries a diagnostic call id of its own (it has no tool
    // dispatch), so its path stages are traced like a connector call's (ruling on #2287)
    const modelCallId = tracing() && (diagnosing || windowOpen) ? randomUUID() : undefined;
    const modelTrace: KernelTrace | undefined = modelCallId ? { callbacks: [] } : undefined;
    if (modelCallId && modelTrace) traces.set(modelCallId, modelTrace);
    const stream = () =>
      withOrgScope(orgId, () =>
        members.run(orgId, accountId, () =>
          runModelStream(providers, orgId, input, AbortSignal.timeout(60_000), config.kind),
        ),
      );
    try {
      const answer = await (modelCallId
        ? diagnosticCallContext.run(modelCallId, stream)
        : stream());
      if (capture && modelFrames === capture && answer.firstDeltaAt !== undefined)
        answer.kernelFrames = framesUntil(capture, acceptedAt, answer.firstDeltaAt);
      const measured = timing();
      if (modelCallId && modelTrace) {
        await finishTrace(modelTrace, modelCallId, measured);
        if (config.kind === "isolated") answer.kernelTrace = modelTrace;
      }
      return { ok: true, answer, ...measured };
    } catch (error) {
      const measured = timing();
      if (modelCallId && modelTrace) await finishTrace(modelTrace, modelCallId, measured);
      return {
        ok: false,
        error: remoteError(error),
        ...(modelTrace && config.kind === "isolated" && { kernelTrace: modelTrace }),
        ...measured,
      };
    } finally {
      if (modelCallId) traces.delete(modelCallId);
      endModelFrameCapture(capture);
    }
  };

  const setupToolTrace = (callId: string): string | undefined => {
    if (config.kind === "isolated") serving.set(callId, undefined);
    if (controlTracing) controlRoundTrips.set(callId, 0);
    if (!(tracing() && (diagnosing || windowOpen))) return undefined;
    const trace: KernelTrace = { callbacks: [] };
    traces.set(callId, trace);
    if (!fenceTrace) return undefined;
    // the fence's refresh read is this call's cold grant read: its round trips so far, and
    // the ones it makes from now on, are the call's
    trace.kernelQueries = fenceTrace.queries;
    const adoptedFence = fenceTrace.id;
    traces.set(adoptedFence, trace);
    fenceTrace = undefined;
    return adoptedFence;
  };

  const callTool = async (
    orgId: string,
    workload: Exclude<Argument<"call">["workload"], "model" | "channel">,
    input: unknown,
    accountId: string,
    timing: CallTiming,
  ): Promise<CallResult> => {
    const run = handler(workload);
    if (!run) {
      return {
        ok: false,
        error: { name: "Error", code: "unloaded", message: "The fixture tool is not loaded" },
        ...timing(),
      };
    }
    const callId = randomUUID();
    const meta: ToolCallContext = {
      orgId,
      accountId,
      ...CALL_SHAPE,
      rootConversationId: CALL_SHAPE.conversationId,
      callId,
      idempotencyKey: createHash("sha256").update(callId).digest("hex"),
      signal: AbortSignal.timeout(60_000),
      config: undefined,
      role: "member",
    };
    const adoptedFence = workload === "connector" ? setupToolTrace(callId) : undefined;
    try {
      // #1519 ruling: the production path. The tool pipeline resolves the extension's effective
      // config for the org before every plugin tool call and passes it in; both arms run it
      // alike, so it is no inventory component and is not traced (coordinator ruling).
      const effective = await withOrgScope(orgId, () =>
        configs.get(orgId, WORKLOADS[workload].plugin),
      );
      if (!effective.ok) throw new Error("The fixture's effective config is not valid");
      meta.config = effective.config;
      // the control arm's counted round trips are the in-process extension's (query-trace.ts:
      // attributed when issued); the isolated arm's kernel traces its own preflight
      const result = await (controlRoundTrips.has(callId)
        ? traceKernelQueries(callId, () => withOrgScope(orgId, () => run(input, meta)))
        : withOrgScope(orgId, () => run(input, meta)));
      const measured = timing();
      const content = (result as ToolResult | undefined)?.content?.[0];
      if (content?.type !== "text") throw new Error("The fixture returned no text content");
      const answer = JSON.parse(content.text) as FixtureObservation;
      const diagnostic = serving.get(callId);
      if (diagnostic) {
        const { callId: _callId, ...stages } = diagnostic;
        answer.serving = stages;
      }
      const trace = traces.get(callId);
      if (trace) {
        await finishTrace(trace, callId, measured);
        // a control call's trace is kept for the equal cost only, never reported
        if (config.kind === "isolated") answer.kernelTrace = trace;
      }
      const roundTrips = controlRoundTrips.get(callId);
      if (roundTrips !== undefined) answer.pgRoundTrips = roundTrips;
      return { ok: true, answer, ...measured };
    } catch (error) {
      const trace = traces.get(callId);
      const measured = timing();
      if (trace) await finishTrace(trace, callId, measured);
      return {
        ok: false,
        error: remoteError(error),
        ...(trace && config.kind === "isolated" && { kernelTrace: trace }),
        ...measured,
      };
    } finally {
      serving.delete(callId);
      traces.delete(callId);
      controlRoundTrips.delete(callId);
      if (adoptedFence) traces.delete(adoptedFence);
      throttleAtSend.delete(callId);
    }
  };

  const probes = config.diagnostics ? serviceProbes(config.config) : undefined;
  const loginOwner = (owner: string) => login({ http: kernelAppHttp(app) }, owner);
  return {
    async stop() {
      await gateway?.close();
      await probes?.stop();
      if (config.kind === "isolated") {
        pressure.unsubscribe(count);
        servingChannel.unsubscribe(observeServing);
        pgChannel.unsubscribe(observePg);
      }
      unsubscribeTracing();
      if (config.kind === "isolated") {
        startChannel.unsubscribe(observeStart);
        stopChannel.unsubscribe(observeStop);
      }
      if (controlTracing) queryChannel.unsubscribe(observeQuery);
      pauses?.stop();
      await closeKernelApp(app);
    },
    pgAcquires: () => pgAcquires,
    rpcFrames: () => frames.rows(),
    laneStarts: () => laneStarts,
    laneStops: () => laneStops,
    subscriberFaults: () => [...subscriberFaults.values()],
    trace({ on }: Argument<"trace">) {
      if (on) {
        subscribeTracing();
        pauses ??= recordKernelPauses();
      } else if (!diagnosing) {
        unsubscribeTracing();
        if (config.diagnostics !== true) {
          pauses?.stop();
          pauses = undefined;
        }
      }
      windowOpen = on;
      return null;
    },
    kernelResources,
    phase: (phase: Phase | null) => {
      currentPhase = phase;
      return probes?.setPhase(phase);
    },
    async serviceProbes() {
      return (await probes?.samples()) ?? [];
    },
    async metrics() {
      const points = await metrics.collect();
      points.push({ name: "harness.model_pool_cap", attributes: {}, value: poolCap });
      for (const [key, value] of counts)
        points.push({ name: "harness.callback_pressure", attributes: { key }, value });
      return points;
    },
    async installConnector({ archive, upgrade }: Argument<"installConnector">) {
      const bytes = Buffer.from(archive, "base64");
      const plugin = WORKLOADS.connector.plugin;
      await asPlatform("stage a scale connector revision", async () => {
        const review = await app
          .get(ExtensionInstalls)
          .ingest(null, bytes, { source: "file", ref: plugin });
        const ops = app.get(ExtensionAdminOps);
        if (upgrade) await grantPackageRevision(app, bytes, { host: "available" });
        await ops.install(plugin, review.sha256, null);
        if (!upgrade) await grantPackageRevision(app, bytes, { host: "available" });
        await ops.enable(plugin, null);
      });
      await host.converge();
      return null;
    },
    async connectorVersion() {
      await host.converge();
      return registry.current(WORKLOADS.connector.plugin)?.version ?? "absent";
    },
    async createOrg({ login: owner, name }: Argument<"createOrg">) {
      const req = await loginOwner(owner);
      const orgId = await createOrg(req, name);
      for (const name of FIXTURE_NAMES) await enableOrgExtension(req, orgId, name);
      return orgId;
    },
    prepareChannel({ orgId, input }: Argument<"prepareChannel">) {
      return withOrgScope(orgId, async () => {
        const active = provider();
        if (!active) throw new Error("Missing channel provider");
        gateway ??= openChannel(active, orgId, input);
        return gateway.prepare(orgId, input);
      });
    },
    async call({ orgId, workload, input, accountId }: Argument<"call">): Promise<CallResult> {
      const acceptedAt = now();
      const begun = performance.now();
      const timing = () => ({
        acceptedAt,
        completedAt: now(),
        latencyMs: performance.now() - begun,
      });
      if (workload === "model") return callModel(orgId, input, accountId, acceptedAt, timing);
      if (workload === "channel") {
        if (!gateway) throw new Error("Missing channel gateway");
        return gateway.result(orgId, input as ChannelInput);
      }
      return callTool(orgId, workload, input, accountId, timing);
    },
    fence({ orgId }: Argument<"fence">) {
      if (!tracing()) {
        void host.refreshIsolatedOrgIntent(orgId).catch(() => {});
        return null;
      }
      // traced: the refresh's round trips wait for the next traced connector call to take them
      const id = `fence-${randomUUID()}`;
      fenceTrace = { id, queries: [] };
      void traceKernelQueries(id, () => host.refreshIsolatedOrgIntent(orgId)).catch(() => {});
      return null;
    },
    dropHints() {
      Object.assign(host, {
        revokeIsolatedInvocations: () => {},
        refreshIsolatedOrgIntent: async () => {},
        revalidateIsolatedInvocations: async () => {},
      });
      return null;
    },
    async disable({ login: owner, orgId, workload }: Argument<"disable">) {
      const req = await loginOwner(owner);
      const response = await req({
        method: "PUT",
        url: `/api/v1/orgs/${encodeURIComponent(orgId)}/extensions/${WORKLOADS[workload].plugin}`,
        payload: { enabled: false },
      });
      if (response.statusCode !== 200) {
        throw new Error(
          `Disabling ${workload} answered HTTP ${response.statusCode}: ${response.body}`,
        );
      }
      return null;
    },
  };
}
