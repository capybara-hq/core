import { randomUUID } from "node:crypto";
import type { Channel, InboundEvent, OutboundMessage } from "@capybara-hq/plugin-sdk";
import { now } from "./clock.js";
import { type CallResult, ChannelClosed, remoteError } from "./process-protocol.js";

export interface ChannelInput {
  url: string;
  appId: string;
  chatId: string;
  text: string;
  updates: number;
  key: string;
}

type Message = Extract<InboundEvent, { type: "message" }>;
type Delivery = { event: Message; startedAt: number };

// One gateway connection per replica, scoped to this arm's member org. Only the
// driver injects messages. Register the waiter before asking the fake to push.
export function openChannel(provider: Channel, orgId: string, { url, appId }: ChannelInput) {
  const config = { url, appId, orgId };
  const connectionId = randomUUID();
  const holder = new AbortController();
  const pending = new Map<
    string,
    { controller: AbortController; deliver: (event: Message) => void; result: Promise<CallResult> }
  >();
  holder.signal.addEventListener(
    "abort",
    () => {
      for (const item of pending.values()) item.controller.abort(holder.signal.reason);
    },
    { once: true },
  );
  // Preserve the original abort reason for the provider and in-flight samples.
  let closure: ChannelClosed["channelClose"] | undefined;
  const closeChannel = (category: ChannelClosed["channelClose"], reason?: unknown) => {
    if (closure) return;
    closure = category;
    holder.abort(reason);
  };
  const connection = provider
    .connect({
      config,
      connectionId,
      signal: holder.signal,
      async onEvent(event) {
        if (event.type !== "message") throw new Error("Expected a channel message");
        const item = pending.get(event.messageId);
        if (!item) throw new Error("Unexpected inbound key");
        item.deliver(event);
      },
    })
    .then(
      () => closeChannel("connect_returned", new Error("Channel closed early")),
      (error) => closeChannel("connect_rejected", error),
    );

  function check(id: string, input: ChannelInput) {
    if (id !== orgId || input.url !== url || input.appId !== appId)
      throw new Error("Wrong channel connection");
  }
  return {
    prepare(id: string, input: ChannelInput) {
      check(id, input);
      if (closure) throw new ChannelClosed(closure, holder.signal.reason);
      const { key, updates, chatId, text } = input;
      if (pending.has(key) || !Number.isSafeInteger(updates) || updates < 0 || updates > 100)
        throw new Error("Invalid channel input");
      const acceptedAt = now();
      const begun = performance.now();
      const timing = () => ({
        acceptedAt,
        completedAt: now(),
        latencyMs: performance.now() - begun,
      });
      const controller = new AbortController();
      const { signal } = controller;
      const deadline = setTimeout(
        () => controller.abort(new Error("Channel delivery timed out")),
        60000,
      );
      let deliver!: (delivery: Delivery) => void;
      let cancel!: () => void;
      const received = new Promise<Delivery>((resolve, reject) => {
        deliver = resolve;
        cancel = () => reject(signal.reason);
      });
      let delivered = false;
      signal.addEventListener("abort", cancel, { once: true });
      const run = async (): Promise<CallResult> => {
        try {
          const { event, startedAt } = await received;
          const message = (step: number): OutboundMessage => ({
            text: `${event.text} (${step}/${updates})`,
            cards: [
              {
                kind: "progress",
                state: step === updates ? "finished" : "running",
                title: `Step ${step} of ${updates}`,
                steps: [],
                pending: [],
                url,
                urlText: "Load",
              },
            ],
          });
          const args = { config, target: event.target, signal, locale: "en" as const };
          const { messageId } = await provider.send({
            ...args,
            message: message(0),
            idempotencyKey: event.messageId,
          });
          if (!messageId) throw new Error("Channel send returned no message ID");
          let edits = 0;
          for (let step = 1; step <= updates; step++) {
            await provider.update({ ...args, messageId, message: message(step) });
            edits++;
          }
          signal.throwIfAborted();
          return {
            ok: true,
            answer: { startedAt, finishedAt: now(), channelUpdates: edits },
            ...timing(),
          };
        } catch (error) {
          return { ok: false, error: remoteError(error), ...timing() };
        } finally {
          clearTimeout(deadline);
          signal.removeEventListener("abort", cancel);
        }
      };
      pending.set(key, {
        controller,
        result: run(),
        deliver(event) {
          if (
            delivered ||
            event.target.chatId !== chatId ||
            event.target.chatType !== "group" ||
            event.text !== text ||
            event.sender.tenantId !== appId
          )
            throw new Error("Channel event mismatch");
          signal.throwIfAborted();
          delivered = true;
          deliver({ event, startedAt: now() });
        },
      });
      return connectionId;
    },
    async result(id: string, input: ChannelInput) {
      check(id, input);
      const item = pending.get(input.key);
      if (!item) throw new Error("Channel was not prepared");
      try {
        return await item.result;
      } finally {
        pending.delete(input.key);
      }
    },
    async close() {
      closeChannel("shutdown");
      await connection;
      await Promise.all([...pending.values()].map((item) => item.result));
      pending.clear();
    },
  };
}
