import { startFakeChannelServer } from "../fake-channel.js";
import { startFakeMcpServer } from "../fake-mcp-server.js";
import { startFakeModelServer } from "../fake-model-server.js";

export async function startUpstreams() {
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
    });
    stops.push(() => model.stop());
    const channel = await startFakeChannelServer();
    stops.push(() => channel.stop());
    const mcp = await startMcpUpstream();
    stops.push(mcp.stop);
    // A load run does not need the fake servers' assertion history.
    const trim = setInterval(() => {
      model.requests.length = 0;
      channel.sent.length = 0;
      channel.updated.length = 0;
    }, 5_000).unref();
    stops.push(async () => clearInterval(trim));

    return { urls: { model: model.url, channel: channel.url, mcp: mcp.url }, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

export async function startMcpUpstream() {
  const mcp = await startFakeMcpServer({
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
    url: mcp.url,
    async stop() {
      clearInterval(trim);
      await mcp.stop();
    },
  };
}
