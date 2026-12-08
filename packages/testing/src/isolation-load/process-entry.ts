import { processMeter } from "./process-metrics.js";
import {
  type ChildMessage,
  type Request,
  remoteError,
  type WorkerStart,
} from "./process-protocol.js";

type Incoming = { config: WorkerStart } | Request;

async function start(config: WorkerStart) {
  if (config.role === "upstream") {
    const { startUpstreams } = await import("./upstream-worker.js");
    const upstream = await startUpstreams();
    return { replica: null, ready: upstream.urls, stop: upstream.stop };
  }
  if (config.role === "heavy-upstream") {
    const { startMcpUpstream } = await import("./upstream-worker.js");
    const upstream = await startMcpUpstream();
    return { replica: null, ready: { mcp: upstream.url }, stop: upstream.stop };
  }
  const { startReplica } = await import("./replica-worker.js");
  const replica = await startReplica(config);
  return { replica, ready: null, stop: replica.stop };
}

const meter = processMeter();
let running: ReturnType<typeof start> | undefined;
let stopping: Promise<void> | undefined;

function send(message: ChildMessage) {
  if (process.connected) process.send?.(message, () => {});
}

function stop() {
  stopping ??= (async () => {
    meter.close();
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
  if (request.method === "phase") return meter.transition(request.argument.phase);
  const replica = (await running)?.replica;
  if (!replica) throw new Error("The command needs a started replica");
  switch (request.method) {
    case "call":
      return replica.call(request.argument);
    case "createOrg":
      return replica.createOrg(request.argument);
    case "disable":
      return replica.disable(request.argument);
    case "dropHints":
      return replica.dropHints();
    case "fence":
      return replica.fence(request.argument);
    case "metrics":
      return replica.metrics();
    case "pgAcquires":
      return replica.pgAcquires();
  }
}

process.on("message", (message: Incoming) => {
  if ("config" in message) {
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
