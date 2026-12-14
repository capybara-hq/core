import {
  type Channel,
  type ChannelSendArgs,
  ChannelSendError,
  defineExtension,
  type InboundEvent,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";

const connectionSchema = z.object({
  url: z.string().min(1),
  appId: z.string().min(1),
  orgId: z.string().min(1),
});

export default defineExtension({
  name: "isolation-load-channel",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: [
    {
      value: "channel@1",
      purpose: {
        en: "Receive test events and send and edit cards on the fake platform.",
        zh: "从模拟平台接收测试事件并发送和更新卡片。",
      },
    },
  ],
  channelConnectionSchema: connectionSchema,
  setup(ctx) {
    const post = async (
      { config, target, message, signal, idempotencyKey }: ChannelSendArgs,
      messageId?: string,
    ) => {
      const { url, appId, orgId } = connectionSchema.parse(config);
      const card = message.cards?.[0];
      if (card?.kind !== "progress") throw new Error("Expected a progress card");
      const response = await ctx.net.fetch(
        url + (messageId ? "/update" : "/send"),
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            appId,
            target,
            ...(messageId && { messageId }),
            message: {
              text: message.text,
              cards: [{ elements: [{ type: "markdown", content: card.title }] }],
            },
            ...(!messageId && { idempotencyKey }),
          }),
          signal,
        },
        { orgId },
      );
      if (!response.ok) {
        await response.body?.cancel();
        throw new ChannelSendError(`Fake platform HTTP ${response.status}`, { retryable: false });
      }
      return (await response.json()) as { messageId?: string };
    };
    const channel: Channel = {
      connectionSchema,
      features: { cards: true, progress: true, edit: true, threads: false },
      async verify({ config }) {
        const { appId } = connectionSchema.parse(config);
        return { botUserId: appId, botName: "Load", tenantId: appId };
      },
      async connect({ connectionId, config, signal, onEvent }) {
        const { url, appId, orgId } = connectionSchema.parse(config);
        try {
          const response = await ctx.net.fetch(
            `${url}/connect?connection=${encodeURIComponent(connectionId)}`,
            { headers: { "x-app-id": appId }, signal },
            { orgId },
          );
          if (!response.ok || !response.body) {
            await response.body?.cancel();
            throw new Error("Missing channel stream");
          }
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          try {
            while (!signal.aborted) {
              const part = await reader.read();
              if (part.done) throw new Error("Interrupted channel stream");
              buffer += decoder.decode(part.value, { stream: true });
              const lines = buffer.split("\n");
              buffer = lines.pop() ?? "";
              if (buffer.length > 65536) throw new Error("Oversized channel event");
              for (const line of lines) {
                if (!line) continue;
                signal.throwIfAborted();
                await onEvent(JSON.parse(line) as InboundEvent);
              }
            }
          } finally {
            await reader.cancel().catch(() => {});
          }
        } catch (error) {
          if (!signal.aborted) throw error;
        }
      },
      async send(args) {
        const { messageId } = await post(args);
        if (!messageId) throw new ChannelSendError("Missing sent message ID", { retryable: false });
        return { messageId };
      },
      async update(args) {
        await post(args, args.messageId);
      },
    };
    ctx.provide("channel@1", channel);
  },
});
