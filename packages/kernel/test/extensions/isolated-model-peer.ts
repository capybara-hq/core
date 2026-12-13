/** Child end of the codec tests. The inherited socket is private to this process pair. */
import { Socket } from "node:net";
import {
  type ExtensionContext,
  MODEL_PROVIDER_EXTENSION_POINT_V2,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
} from "@capybara-hq/plugin-sdk";
import fake from "../../../../plugins/model-fake/src/index.js";
import { writeModelStream } from "../../src/extensions/isolated/child-streams.js";
import {
  checkedModelEvents,
  MODEL_EVENTS,
} from "../../src/extensions/isolated/codecs/model-events.js";
import {
  type ModelResultCall,
  writeInlineEmbedding,
  writeModelResult,
} from "../../src/extensions/isolated/codecs/model-results.js";
import { MODEL_TRANSFERS } from "../../src/extensions/isolated/codecs/model-transfer.js";
import { IsolatedRpcPeer } from "../../src/extensions/isolated/rpc.js";
import type { StreamHandler } from "../../src/extensions/isolated/rpc-stream.js";

const store = new Map<string, string>();
let provider!: ModelProvider;
await fake.setup({
  config: {
    models: [
      { id: "fake-1" },
      { id: "emb-1", kind: "embedding" },
      { id: "img-1", kind: "image_generation" },
    ],
  },
  kv: {
    get: async (key: string) => store.get(key) ?? null,
    set: async (key: string, value: string) => {
      store.set(key, value);
    },
  },
  provide(point: string, impl: ModelProvider) {
    if (point !== MODEL_PROVIDER_EXTENSION_POINT_V2 || provider)
      throw new Error("Unexpected registration");
    provider = impl;
  },
} as unknown as ExtensionContext);
// Separate optional capability fixture. Match complete sample bytes and exercise opaque replay
// without attributing recognition or reasoning support to the scripted provider.
type Sample = { mediaType: string; data: string; name: string; answer: string };
function withCapabilities(base: ModelProvider, samples: Sample[]): ModelProvider {
  return {
    ...base,
    async listModels(opts) {
      return (await base.listModels(opts)).map((m) =>
        m.id === "fake-1"
          ? {
              ...m,
              capabilities: { ...m.capabilities, vision: true, documents: true, reasoning: true },
            }
          : m,
      );
    },
    async *stream(request, opts): AsyncGenerator<ModelStreamEvent> {
      for (const message of request.messages) {
        if (message.role === "system") continue;
        for (const block of message.content) {
          if (block.type === "thinking" && block.opaque?.data !== "fixture-signature")
            throw new Error("Missing replay signature");
          if (block.type !== "image" && block.type !== "document") continue;
          const source = block.source;
          const sample = samples.find(
            (s) =>
              s.mediaType === block.mediaType &&
              s.name === block.name &&
              source.kind === "base64" &&
              s.data === source.data,
          );
          if (!sample) throw new Error("Invalid media");
          yield { type: "text_delta", text: sample.answer };
          yield {
            type: "message_complete",
            stopReason: "end_turn",
            content: [{ type: "text", text: sample.answer }],
            usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
          return;
        }
      }
      for await (const event of base.stream(request, opts)) {
        if (event.type !== "message_complete" || event.stopReason !== "end_turn") yield event;
        else
          yield {
            ...event,
            content: [
              {
                type: "thinking",
                text: "fixture",
                opaque: { provider: "model-fake", model: request.model, data: "fixture-signature" },
              },
              ...event.content,
            ],
          };
      }
    },
  };
}
const socket = new Socket({ fd: 3, readable: true, writable: true });
const handlers = new Map<string, StreamHandler>();
const peer: IsolatedRpcPeer = new IsolatedRpcPeer(socket, socket, {
  lease: "accept",
  transfers: MODEL_TRANSFERS,
  streams: new Map(
    [...MODEL_TRANSFERS.keys()].map((method) => [
      method,
      async (payload, signal, writer) => {
        const handler = handlers.get(method);
        if (!handler) throw new Error("Unknown fixture method");
        await handler(payload, signal, writer);
      },
    ]),
  ),
  async handle(method, payload, signal) {
    if (method === "fixture.capabilities") {
      provider = withCapabilities(provider, payload as Sample[]);
      return null;
    }
    if (method === "fixture.ready") return process.pid;
    if (method === "fixture.inline") {
      const call = payload as ModelResultCall;
      if (call.method !== "embed" || !provider.embed) throw new Error("Invalid embedding call");
      const embed = provider.embed;
      return writeInlineEmbedding(() => embed(call.request, { signal }));
    }
    throw new Error("Unknown fixture request");
  },
});
async function barrier(stage: string, signal: AbortSignal) {
  await peer.call("fixture.reached", stage, { signal });
  if (!signal.aborted)
    await new Promise<void>((resolve) =>
      signal.addEventListener("abort", () => resolve(), { once: true }),
    );
}
handlers.set("model.stream", async (payload, signal, writer) => {
  const { request, pause } = payload as { request: ModelRequest; pause?: string };
  const source = checkedModelEvents(async function* () {
    if (pause === "credential")
      await peer.call("broker.secrets.configReference", ["chat"], { signal });
    for await (const event of provider.stream(request, { signal })) {
      yield event;
      if (pause === "delta" && event.type === "text_delta") await barrier(pause, signal);
      if (pause === "ignore") {
        await peer.call("fixture.reached", "ignore");
        await new Promise<never>(() => {});
      }
    }
  });
  await writeModelStream(source, writer, signal, MODEL_EVENTS);
  if (pause === "terminal") await barrier(pause, signal);
});
for (const method of ["listModels", "embed", "generateImage"]) {
  handlers.set(`model.${method}`, async (payload, signal, writer) => {
    const call = payload as ModelResultCall;
    if (call.method !== method) throw new Error("Mismatched fixture request");
    await writeModelResult(
      call,
      async () => {
        if (call.method === "listModels") return provider.listModels({ signal });
        if (call.method === "embed" && provider.embed)
          return provider.embed(call.request, { signal });
        if (call.method === "generateImage" && provider.generateImage) {
          const result = provider.generateImage(call.request, { signal });
          if (call.request.prompt === "stall") {
            void peer.call("fixture.reached", "image").catch(() => {});
            try {
              return await result;
            } finally {
              await peer.call("fixture.reached", "settled");
            }
          }
          return result;
        }
        throw new Error("Method unavailable");
      },
      writer,
    );
  });
}
