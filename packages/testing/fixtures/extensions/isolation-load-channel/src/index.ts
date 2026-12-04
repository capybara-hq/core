import { defineExtension, ToolError, type ToolSpec } from "@capybara-hq/plugin-sdk";
import { z } from "zod";

/**
 * Load fixture for the isolation-load harness: the I/O shape of a channel answering an inbound
 * event with a streaming card. Tool `relay` takes the inbound event's text, sends a card to a
 * `startFakeChannelServer` (`POST /send`) and then updates it `updates` times (`POST /update`),
 * all through `ctx.net`, and returns the timings as JSON text: `startedAt`, `finishedAt`
 * (wall-clock milliseconds) and `requests`. Today a channel cannot run isolated (its contract has
 * no codec yet), so the harness drives this shape through a tool; both arms run this same code.
 */

const Input = z.object({
  url: z.string().min(1).max(512),
  appId: z.string().min(1).max(128),
  chatId: z.string().min(1).max(128),
  text: z.string().max(4_000),
  updates: z.number().int().min(0).max(100),
  key: z.string().min(1).max(128),
});

const RELAY: ToolSpec = {
  name: "relay",
  description:
    "Answer an inbound chat event with a card and stream updates to it on a fake chat platform. Test fixture only.",
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", maxLength: 512, description: "The fake platform base URL." },
      appId: { type: "string", maxLength: 128, description: "The bot application id." },
      chatId: { type: "string", maxLength: 128, description: "The chat to answer in." },
      text: { type: "string", maxLength: 4_000, description: "The inbound event text." },
      updates: { type: "integer", minimum: 0, maximum: 100, description: "Card updates." },
      key: { type: "string", maxLength: 128, description: "Idempotency key of the send." },
    },
    required: ["url", "appId", "chatId", "text", "updates", "key"],
    additionalProperties: false,
  },
};

const now = () => performance.timeOrigin + performance.now();

export default defineExtension({
  name: "isolation-load-channel",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: [],
  permissions: {
    tools: [
      {
        value: "relay",
        purpose: {
          en: "Send and update a card on the fake chat platform to measure channel load.",
          zh: "在模拟聊天平台发送和更新卡片，以测量渠道负载。",
        },
      },
    ],
  },
  setup(ctx) {
    ctx.tools.register(RELAY, async (input, call) => {
      const startedAt = now();
      const parsed = Input.safeParse(input);
      if (!parsed.success) throw new ToolError("Pass { url, appId, chatId, text, updates, key }.");
      const { url, appId, chatId, text, updates, key } = parsed.data;
      const target = { chatId, chatType: "group" };
      const post = async (path: string, body: unknown) => {
        const response = await ctx.net.fetch(`${url}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: call.signal,
        });
        if (!response.ok) {
          throw new ToolError(
            `The fake platform answered HTTP ${response.status} on ${path}; check its URL and retry.`,
          );
        }
        return (await response.json()) as { messageId?: string };
      };
      const card = (step: number) => ({
        text: `${text} (${step}/${updates})`,
        cards: [{ elements: [{ type: "markdown", content: `Step ${step} of ${updates}` }] }],
      });
      const sent = await post("/send", { appId, target, message: card(0), idempotencyKey: key });
      if (!sent.messageId)
        throw new ToolError("The fake platform returned no message id; check its URL and retry.");
      for (let step = 1; step <= updates; step++) {
        await post("/update", { appId, target, messageId: sent.messageId, message: card(step) });
      }
      const finishedAt = now();
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ startedAt, finishedAt, requests: updates + 1 }),
          },
        ],
      };
    });
  },
});
