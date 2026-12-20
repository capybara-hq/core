import {
  defineExtension,
  MODEL_PROVIDER_EXTENSION_POINT_V2,
  ModelError,
  type ModelProvider,
} from "@capybara-hq/plugin-sdk";

import { z } from "zod";

const deployment = z.object({
  baseUrl: z
    .string()
    .default("https://comparison.example")
    .meta({
      purpose: {
        en: "Select the fake model endpoint for tier comparison.",
        zh: "选择用于跨执行层对比的模拟模型端点。",
      },
    }),
});

const common = {
  contextWindow: 4096,
  maxOutputTokens: 128,
  capabilities: { tools: false, vision: false, reasoning: false, midConversationSystem: false },
  parameters: [],
};

export default defineExtension({
  name: "comparison-model",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: [
    {
      value: MODEL_PROVIDER_EXTENSION_POINT_V2,
      purpose: {
        en: "Compare chat, embedding and error responses across execution tiers.",
        zh: "跨执行层比较聊天、向量和错误响应。",
      },
    },
  ],
  config: { deployment },
  permissions: {
    network: [
      {
        value: "comparison.example",
        purpose: {
          en: "Send chat and embedding requests to the comparison test server.",
          zh: "向对比测试服务器发送聊天和向量请求。",
        },
      },
    ],
  },
  setup(ctx) {
    async function call(path: string, signal: AbortSignal, config: unknown, orgId?: string) {
      if (!orgId) throw new ModelError("invalid_request", "Expected org");
      const response = await ctx.net.fetch(
        `${deployment.parse(config ?? {}).baseUrl}/${path}`,
        { method: "POST", signal },
        { orgId },
      );
      const body = await response.json();
      if (response.status === 429) throw new ModelError("rate_limited", "Try later");
      if (!response.ok) throw new ModelError("server", "Request failed");
      return body;
    }
    const provider: ModelProvider = {
      async listModels() {
        return [
          { ...common, id: "chat", displayName: "Chat" },
          {
            ...common,
            id: "embed",
            displayName: "Embedding",
            kind: "embedding",
            embedding: { dimensions: [2], defaultDimensions: 2, maxInputTokens: 256, maxBatch: 4 },
          },
        ];
      },
      async *stream(request, { signal, orgId, config }) {
        const first = request.messages[0];
        const part = first?.role === "user" ? first.content[0] : undefined;
        const text = await call(
          part?.type === "text" && part.text === "limit" ? "limit" : "chat",
          signal,
          config,
          orgId,
        );
        if (typeof text !== "string") throw new ModelError("server", "Missing text");
        yield { type: "text_delta", text };
        yield {
          type: "message_complete",
          content: [{ type: "text", text }],
          stopReason: "end_turn",
          usage: { inputTokens: 2, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      },
      async embed(_request, { signal, orgId, config }) {
        const vector = await call("embed", signal, config, orgId);
        if (!Array.isArray(vector)) throw new ModelError("server", "Missing vector");
        return { vectors: [vector], usage: { inputTokens: 1 } };
      },
    };
    ctx.provide(MODEL_PROVIDER_EXTENSION_POINT_V2, provider);
  },
});
