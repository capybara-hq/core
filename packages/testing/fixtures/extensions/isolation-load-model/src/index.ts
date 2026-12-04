import { defineExtension, ToolError, type ToolSpec } from "@capybara-hq/plugin-sdk";
import { z } from "zod";

/**
 * Load fixture for the isolation-load harness: the I/O shape of a model provider. Tool `stream`
 * posts `{ deltas, intervalMs }` to a `startFakeModelServer` route that answers with that many
 * server-sent events, one every `intervalMs`, reads the body chunk by chunk through `ctx.net` and
 * returns the timings as JSON text: `startedAt` (handler start), `firstDeltaAt`, `finishedAt`
 * (wall-clock milliseconds, `performance.timeOrigin + performance.now()`) and `deltas` (events
 * read). Today a model provider cannot run isolated (its contract has no codec yet), so the harness
 * measures this streaming shape through a tool; both arms run this same code.
 */

const Input = z.object({
  url: z.string().min(1).max(512),
  deltas: z.number().int().min(1).max(10_000),
  intervalMs: z.number().int().min(0).max(60_000),
});

const STREAM: ToolSpec = {
  name: "stream",
  description:
    "Stream server-sent deltas from a fake model endpoint and report the timings. Test fixture only.",
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", maxLength: 512, description: "The fake model endpoint." },
      deltas: { type: "integer", minimum: 1, maximum: 10_000, description: "Events to stream." },
      intervalMs: {
        type: "integer",
        minimum: 0,
        maximum: 60_000,
        description: "Milliseconds between events.",
      },
    },
    required: ["url", "deltas", "intervalMs"],
    additionalProperties: false,
  },
};

const now = () => performance.timeOrigin + performance.now();

export default defineExtension({
  name: "isolation-load-model",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: [],
  permissions: {
    tools: [
      {
        value: "stream",
        purpose: {
          en: "Read server-sent events from the fake model endpoint to measure stream timings.",
          zh: "从模拟模型端点读取服务器推送事件，以测量流式响应耗时。",
        },
      },
    ],
  },
  setup(ctx) {
    ctx.tools.register(STREAM, async (input, call) => {
      const startedAt = now();
      const parsed = Input.safeParse(input);
      if (!parsed.success) throw new ToolError("Pass { url, deltas, intervalMs }.");
      const { url, deltas, intervalMs } = parsed.data;
      const response = await ctx.net.fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deltas, intervalMs }),
        signal: call.signal,
      });
      if (!response.ok || !response.body) {
        throw new ToolError(
          `The fake model endpoint answered HTTP ${response.status}; check its URL and retry.`,
        );
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffered = "";
      let read = 0;
      let firstDeltaAt: number | undefined;
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        buffered += decoder.decode(next.value, { stream: true });
        let boundary = buffered.indexOf("\n\n");
        while (boundary >= 0) {
          if (buffered.slice(0, boundary).includes("data:")) {
            read++;
            firstDeltaAt ??= now();
          }
          buffered = buffered.slice(boundary + 2);
          boundary = buffered.indexOf("\n\n");
        }
      }
      const finishedAt = now();
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ startedAt, firstDeltaAt, finishedAt, deltas: read }),
          },
        ],
      };
    });
  },
});
