import {
  defineExtension,
  MODEL_PROVIDER_EXTENSION_POINT_V2,
  type ModelProvider,
  platformOnly,
  secret,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";

/**
 * Test fake for the bootstrap step: a model provider (`model-provider@2`) whose deployment config
 * has a required secret `apiKey`, so an unconfigured deployment leaves it pending configuration
 * (as the image's model provider is). Once configured it offers one model `fake-a-1` that answers
 * every request with `fake-bootstrap-a`; it never calls a network service.
 */

/** Platform-only as a whole: the platform must set the key before the extension loads. */
const DeploymentConfig = platformOnly(
  z.object({
    apiKey: secret(z.string().min(1)).meta({
      purpose: {
        en: "Read the test API key for bootstrap credential checks.",
        zh: "读取测试 API 密钥以检查引导凭据。",
      },
    }),
    baseUrl: z
      .string()
      .url()
      .optional()
      .meta({
        purpose: {
          en: "Read the test model endpoint for bootstrap checks.",
          zh: "读取用于引导检查的测试模型端点。",
        },
      }),
  }),
);

const REPLY = "fake-bootstrap-a";

const provider: ModelProvider = {
  async listModels() {
    return [
      {
        id: "fake-a-1",
        displayName: "Fake A 1",
        contextWindow: 8192,
        maxOutputTokens: 1024,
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
  async *stream() {
    yield { type: "text_delta", text: REPLY };
    yield {
      type: "message_complete",
      content: [{ type: "text", text: REPLY }],
      stopReason: "end_turn",
      usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
    };
  },
};

export default defineExtension({
  name: "fake-bootstrap-a",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: [
    {
      value: MODEL_PROVIDER_EXTENSION_POINT_V2,
      purpose: {
        en: "Exercise bootstrap installation with a test model provider.",
        zh: "使用测试模型提供方验证引导安装。",
      },
    },
  ],
  config: { deployment: DeploymentConfig },
  setup(ctx) {
    ctx.provide(MODEL_PROVIDER_EXTENSION_POINT_V2, provider);
  },
});
