import { fakeGroupMessage, startFakeChannelServer } from "../fake-channel.js";
import { startFakeMcpServer } from "../fake-mcp-server.js";
import { startFakeModelServer } from "../fake-model-server.js";

import type { Argument, UpstreamObservations } from "./process-protocol.js";

/**
 * A fake's URL on `host` (loopback when undefined). Without isolation the fakes listen on
 * loopback; with it they listen on exactly two addresses, never every interface: `host`, the
 * isolation Engine's bridge gateway the isolated arm's sandboxes reach, and loopback for the
 * in-process control arm (an in-process call without an org may not reach a private address).
 */
const onHost = (url: string, host: string | undefined) => {
  const address = host ?? "127.0.0.1";
  return url.replace(
    /^(\w+:\/\/)(?:\[[^\]]+\]|[^/:]+):/,
    `$1${address.includes(":") ? `[${address}]` : address}:`,
  );
};

/**
 * `host`: a host address the isolated arm reaches; the fakes then listen on it and on loopback
 * and report both URLs. Without it they listen on loopback only.
 */
export async function startUpstreams(diagnostics = false, host?: string) {
  const listen = host === undefined ? {} : { host, extraHosts: ["127.0.0.1"] };
  const stops: (() => Promise<unknown>)[] = [];
  const stop = async () => {
    for (const close of stops.reverse()) await close().catch(() => {});
  };
  try {
    const model = await startFakeModelServer((req) => {
      const body = req.body as { deltas?: unknown; intervalMs?: unknown } | undefined;
      if (req.path !== "/stream" || typeof body?.deltas !== "number") {
        return { status: 404, json: { error: "unknown route" } };
      }
      return {
        status: 200,
        sse: Array.from({ length: body.deltas }, (_, index) => ({
          data: JSON.stringify({ index, delta: "token" }),
        })),
        intervalMs: typeof body.intervalMs === "number" ? body.intervalMs : 0,
      };
    }, listen);
    stops.push(() => model.stop());
    // Both arms replay the same keys. Do not return a control-arm message ID to isolation.
    const channel = await startFakeChannelServer({ ...listen, dedupeSends: false });
    stops.push(() => channel.stop());
    const mcp = await startMcpUpstream(diagnostics, host);
    stops.push(mcp.stop);
    // A load run does not need the fake servers' assertion history.
    const trim = setInterval(() => {
      model.requests.length = 0;
      channel.sent.length = 0;
      channel.updated.length = 0;
    }, 5_000).unref();
    stops.push(async () => clearInterval(trim));

    const urls = (on: string | undefined) => ({
      model: onHost(model.url, on),
      channel: onHost(channel.url, on),
      // startMcpUpstream reports both of its URLs itself
      mcp: on === undefined ? mcp.url : (mcp.isolatedUrl ?? mcp.url),
    });
    return {
      urls: { ...urls(undefined), ...(host !== undefined && { isolated: urls(host) }) },
      stop,
      takeObservations: mcp.takeObservations,
      pushChannel({ connectionId, input, accountId }: Argument<"pushChannel">) {
        if (!channel.active(connectionId).length) return false;
        const event = fakeGroupMessage(input.key, accountId, input.text, {
          chatId: input.chatId,
          tenantId: input.appId,
        });
        if (channel.push(connectionId, event) !== 1)
          throw new Error("Expected exactly one load gateway");
        return true;
      },
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

export async function startMcpUpstream(diagnostics = false, host?: string) {
  const listen = host === undefined ? {} : { host, extraHosts: ["127.0.0.1"] };
  let observations: UpstreamObservations = { visits: [], dropped: 0 };
  const mcp = await startFakeMcpServer({
    ...listen,
    ...(diagnostics && {
      onRequestComplete(observation) {
        const id = observation.headers["x-capybara-load-call"];
        if (!id || !/^load-(?:control|isolated)-[0-9]+$/.test(id)) return;
        if (observations.visits.length >= 250_000) {
          observations.dropped++;
          return;
        }
        const { httpMethod, method, elapsedMs, status, completed } = observation;
        observations.visits.push({
          id,
          httpMethod,
          elapsedMs,
          status,
          completed,
          ...(method && { method }),
        });
      },
    }),
    tools: [
      {
        name: "lookup",
        description: "Look a key up.",
        inputSchema: { type: "object", properties: { key: { type: "string" } } },
        handler: async (info) => {
          const key = String(info.args.key);
          // Keep heavy requests in flight long enough to overlap after staggered preflights.
          if (key.startsWith("heavy-")) await new Promise((resolve) => setTimeout(resolve, 25));
          return { content: [{ type: "text", text: `value-of-${key}` }] };
        },
      },
    ],
  });
  const trim = setInterval(() => {
    mcp.calls.length = 0;
    mcp.requests.length = 0;
  }, 5_000).unref();
  return {
    url: onHost(mcp.url, undefined),
    ...(host !== undefined && { isolatedUrl: onHost(mcp.url, host) }),
    takeObservations() {
      const batch = observations;
      observations = { visits: [], dropped: 0 };
      return batch;
    },
    async stop() {
      clearInterval(trim);
      await mcp.stop();
    },
  };
}
