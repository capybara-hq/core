import { processMeter } from "./process-metrics.js";
import {
  type ChildMessage,
  type Request,
  remoteError,
  type WorkerStart,
} from "./process-protocol.js";
import { stallRecorder } from "./stall-recorder.js";

type Incoming = { config: WorkerStart } | Request;

async function start(config: WorkerStart) {
  if (config.role === "upstream") {
    const { startUpstreams } = await import("./upstream-worker.js");
    const upstream = await startUpstreams(config.diagnostics, config.host);
    return {
      replica: null,
      ready: upstream.urls,
      pushChannel: upstream.pushChannel,
      stop: upstream.stop,
      observations: upstream.takeObservations,
    };
  }
  if (config.role === "heavy-upstream") {
    const { startMcpUpstream } = await import("./upstream-worker.js");
    const upstream = await startMcpUpstream(config.diagnostics, config.host);
    return {
      replica: null,
      ready: {
        mcp: upstream.url,
        ...(upstream.isolatedUrl !== undefined && { isolatedMcp: upstream.isolatedUrl }),
      },
      stop: upstream.stop,
      observations: upstream.takeObservations,
    };
  }
  const { startReplica } = await import("./replica-worker.js");
  const replica = await startReplica(config);
  return { replica, ready: null, stop: replica.stop, observations: null };
}

const meter = processMeter();
let stall: ReturnType<typeof stallRecorder> | undefined;
let running: ReturnType<typeof start> | undefined;
let stopping: Promise<void> | undefined;

function send(message: ChildMessage) {
  if (process.connected) process.send?.(message, () => {});
}

function stop() {
  stopping ??= (async () => {
    meter.close();
    stall?.close();
    // A parent can disappear during startup. Bound cleanup even if startup itself gets stuck.
    setTimeout(() => process.exit(1), 15_000).unref();
    try {
      await (await running)?.stop();
    } finally {
      if (process.connected) process.disconnect?.();
    }
  })();
  return stopping;
}

process.on(
  "disconnect",
  () =>
    void stop().catch(() => {
      process.exitCode = 1;
    }),
);

async function call(request: Request): Promise<unknown> {
  if (request.method === "phase") {
    const phase = request.argument.phase;
    (await running)?.replica?.phase(phase);
    if (!stall) return meter.transition(phase);
    // Recorder start and export stay outside the measured phases.
    const previous = meter.transition(null);
    await stall.transition(phase);
    meter.transition(phase);
    return previous;
  }
  const worker = await running;
  if (request.method === "upstreamObservations") {
    if (!worker?.observations) throw new Error("The command needs an upstream worker");
    return worker.observations();
  }
  if (request.method === "pushChannel") {
    if (!worker || !("pushChannel" in worker) || !worker.pushChannel)
      throw new Error("Missing channel platform");
    return worker.pushChannel(request.argument);
  }
  const replica = worker?.replica;
  if (!replica) throw new Error("The command needs a started replica");
  switch (request.method) {
    case "prepareChannel":
      return replica.prepareChannel(request.argument);
    case "call":
      return replica.call(request.argument);
    case "createOrg":
      return replica.createOrg(request.argument);
    case "installConnector":
      return replica.installConnector(request.argument);
    case "connectorVersion":
      return replica.connectorVersion();
    case "disable":
      return replica.disable(request.argument);
    case "dropHints":
      return replica.dropHints();
    case "fence":
      return replica.fence(request.argument);
    case "metrics":
      return replica.metrics();
    case "serviceProbes":
      return replica.serviceProbes();
    case "pgAcquires":
      return replica.pgAcquires();
    case "rpcFrames":
      return replica.rpcFrames();
    case "laneStarts":
      return replica.laneStarts();
    case "laneStops":
      return replica.laneStops();
    case "subscriberFaults":
      return replica.subscriberFaults();
    case "trace":
      return replica.trace(request.argument);
    case "kernelResources":
      return replica.kernelResources();
    case "stop":
      throw new Error("stop is handled before dispatch");
    default: {
      // a protocol method without a case here must fail the typecheck, never answer undefined
      const missing: never = request;
      throw new Error(`Unknown method ${(missing as Request).method}`);
    }
  }
}

process.on("message", (message: Incoming) => {
  if ("config" in message) {
    if (message.config.role === "replica" && message.config.stallDirectory) {
      stall ??= stallRecorder(message.config.stallDirectory);
    }
    running ??= start(message.config);
    void running.then(
      (worker) => send({ type: "ready", result: worker.ready }),
      (error: unknown) => {
        send({ type: "failed", error: remoteError(error) });
        void stop().catch(() => {
          process.exitCode = 1;
        });
      },
    );
  } else if (message.method === "stop") {
    void stop().catch(() => {
      process.exitCode = 1;
    });
  } else if (!stopping) {
    void call(message).then(
      (result) => send({ type: "reply", id: message.id, result }),
      (error: unknown) => send({ type: "reply", id: message.id, error: remoteError(error) }),
    );
  }
});
