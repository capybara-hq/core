import {
  defineExtension,
  MODEL_PROVIDER_EXTENSION_POINT_V2,
  ModelError,
  type ModelProvider,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";

const input = z.strictObject({
  url: z.string().min(1).max(512),
  deltas: z.number().int().min(1).max(10_000),
  intervalMs: z.number().int().min(0).max(60_000),
});

const delta = z
  .string()
  .transform((line, ctx) => {
    try {
      return JSON.parse(line) as unknown;
    } catch {
      ctx.addIssue({ code: "custom", message: "Invalid SSE JSON" });
      return z.NEVER;
    }
  })
  .pipe(z.strictObject({ index: z.number().int().nonnegative(), delta: z.literal("token") }));

export default defineExtension({
  name: "isolation-load-model",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: [
    {
      value: MODEL_PROVIDER_EXTENSION_POINT_V2,
      purpose: {
        en: "Stream paced chat deltas from the harness model server.",
        zh: "从压测模型服务按指定速率读取聊天增量。",
      },
    },
  ],
  setup(ctx) {
    const provider: ModelProvider = {
      async listModels() {
        return [
          {
            id: "paced",
            displayName: "Paced chat",
            contextWindow: 32000,
            maxOutputTokens: 10000,
            capabilities: {
              tools: false,
              vision: false,
              reasoning: false,
              midConversationSystem: false,
            },
            parameters: [],
          },
        ];
      },
      async *stream(request, { signal, orgId }) {
        const startedAt = performance.timeOrigin + performance.now();
        const parsed = input.safeParse(request.params);
        if (
          !orgId ||
          !parsed.success ||
          request.model !== "paced" ||
          request.maxOutputTokens !== parsed.data.deltas
        )
          throw new ModelError("invalid_request", "Invalid load profile");
        const { url, deltas, intervalMs } = parsed.data;
        const response = await ctx.net.fetch(
          url,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ deltas, intervalMs }),
            signal,
          },
          { orgId },
        );
        if (!response.ok || !response.body) {
          await response.body?.cancel();
          throw new ModelError("network", "Missing model stream");
        }
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffered = "";
        let read = 0;
        try {
          for (;;) {
            const next = await reader.read();
            if (next.done) break;
            buffered += decoder.decode(next.value, { stream: true });
            for (
              let boundary = buffered.indexOf("\n\n");
              boundary >= 0;
              boundary = buffered.indexOf("\n\n")
            ) {
              const frame = buffered.slice(0, boundary);
              buffered = buffered.slice(boundary + 2);
              const event = frame.startsWith("data: ")
                ? delta.safeParse(frame.slice(6))
                : undefined;
              if (!event?.success || event.data.index !== read || read >= deltas)
                throw new ModelError("server", "Invalid model delta");
              read++;
              yield { type: "text_delta", text: event.data.delta };
            }
          }
          if (buffered + decoder.decode() || read !== deltas)
            throw new ModelError("network", "Incomplete model stream");
        } finally {
          await reader.cancel();
          reader.releaseLock();
        }
        yield {
          type: "message_complete",
          // Only handler entry travels with the terminal. Delivery is measured by the caller.
          content: [
            {
              type: "text",
              text: "token".repeat(read),
              opaque: { provider: "isolation-load-model", model: request.model, data: startedAt },
            },
          ],
          stopReason: "end_turn",
          usage: { inputTokens: 1, outputTokens: read, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
    };
    ctx.provide(MODEL_PROVIDER_EXTENSION_POINT_V2, provider);
  },
});
