import { PassThrough } from "node:stream";
import {
  type EmbedResult,
  type ImageGenerateResult,
  ModelError,
  type ModelInfo,
} from "@capybara-hq/plugin-sdk";
import type { Redis } from "ioredis";
import { expect, it, vi } from "vitest";
import {
  inlineEmbedding,
  type ModelResultCall,
  readInlineEmbedding,
  readModelResult,
  writeInlineEmbedding,
  writeModelResult,
} from "../../src/extensions/isolated/codecs/model-results.js";
import { MODEL_TRANSFERS } from "../../src/extensions/isolated/codecs/model-transfer.js";
import { IsolatedRpcError, IsolatedRpcPeer } from "../../src/extensions/isolated/rpc.js";
import { encodeRecord } from "../../src/extensions/isolated/rpc-frame.js";
import type { StreamHandler } from "../../src/extensions/isolated/rpc-stream.js";
import { providerRegistryFor } from "../helpers/runtime.js";

const parent = new AbortController().signal;
const size = { width: 1, height: 1 };
const image: ModelResultCall = {
  method: "generateImage",
  request: { model: "im", prompt: "p", size, n: 1, params: {} },
  info: {
    sizes: [size],
    defaultSize: size,
    maxImages: 1,
    maxReferenceImages: 0,
    outputMediaTypes: ["image/png"],
  },
};
const embed: ModelResultCall = {
  method: "embed",
  request: { model: "em", input: ["a", "b"] },
  info: { maxInputTokens: 10, maxBatch: 2, defaultDimensions: 2, dimensions: [2] },
};
const result: EmbedResult = {
  vectors: [
    [1, 2],
    [3, 4],
  ],
  usage: { inputTokens: 2 },
};
const picture: ImageGenerateResult = {
  images: [{ mediaType: "image/png", data: Buffer.alloc(300_000, 12).toString("base64") }],
  usage: {
    inputTokens: 1,
    outputTokens: 0,
    outputImages: 1,
    cacheWriteTokens: 0,
    cacheReadTokens: 0,
  },
};
async function roundTrip(
  call: ModelResultCall,
  run: () => Promise<ModelInfo[] | EmbedResult | ImageGenerateResult>,
) {
  return transfer(call, (_, __, writer) => writeModelResult(call, run, writer));
}

async function transfer(call: ModelResultCall, handler: StreamHandler) {
  const a = new PassThrough(),
    b = new PassThrough();
  const sender = new IsolatedRpcPeer(a, b, { lease: "grant", transfers: MODEL_TRANSFERS });
  const receiver = new IsolatedRpcPeer(b, a, {
    lease: "accept",
    transfers: MODEL_TRANSFERS,
    streams: new Map([...MODEL_TRANSFERS.keys()].map((name) => [name, handler])),
  });
  try {
    return await readModelResult(call, parent, (stream, signal) =>
      sender.call(`model.${call.method}`, null, {
        signal,
        lease: { hardMs: 90_000 },
        timeoutMs: 90_000,
        stream,
      }),
    );
  } finally {
    sender.close();
    receiver.close();
  }
}
it("retains exact vector order and a large image through completion", async () => {
  expect(await roundTrip(embed, async () => result)).toEqual(result);
  expect(await roundTrip(image, async () => picture)).toEqual(picture);
});
it("delivers a credited list only after all pages", async () => {
  const list = Array.from({ length: 400 }, (_, i) => ({
    id: String(i),
    displayName: "x".repeat(800),
    contextWindow: 1024,
    maxOutputTokens: 128,
    parameters: [],
    capabilities: { tools: false, vision: false, reasoning: false, midConversationSystem: false },
  }));
  expect(await roundTrip({ method: "listModels" }, async () => list)).toEqual(list);
});
const chat = {
  id: "first",
  displayName: "Chat",
  contextWindow: 1024,
  maxOutputTokens: 128,
  capabilities: { tools: false, vision: false, reasoning: false, midConversationSystem: false },
};
function decodeListing(...rows: unknown[]) {
  return transfer({ method: "listModels" }, async (_, __, writer) => {
    for (const [index, value] of rows.entries())
      await writer.append(encodeRecord({ type: "item", index, value }, 4096));
    await writer.append(encodeRecord({ type: "complete", count: rows.length }, 4096));
  });
}

const nonChat = [
  "embedding",
  "image_generation",
  "video_generation",
  "text_to_speech",
  "rerank",
  "speech_to_text",
  "foo",
];
it.each(nonChat)("accepts inapplicable token limits for %s", async (kind) => {
  const row = {
    ...chat,
    id: kind,
    displayName: kind,
    kind,
    parameters: [],
    contextWindow: 0,
    maxOutputTokens: 0,
  };
  expect(await decodeListing(row)).toEqual([row]);
});

it.each([undefined, "chat", ...nonChat])("validates each token limit for kind %s", async (kind) => {
  const invalid = [undefined, -1, 1.5];
  if (kind === undefined || kind === "chat") invalid.push(0);
  for (const field of ["contextWindow", "maxOutputTokens"]) {
    for (const value of invalid) {
      await expect(
        decodeListing({ ...chat, kind, parameters: [], [field]: value }),
      ).rejects.toMatchObject({ kind: "server" });
    }
  }
});

const catalog = [
  { ...chat, parameters: [] },
  { ...chat, id: "bad", parameters: null },
  { ...chat, id: "missing", kind: "chat" },
  { ...chat, id: "last", parameters: [] },
];

function mixedCatalog(count?: number) {
  const data = new Map<string, string>();
  const warn = vi.fn();
  const listModels = vi.fn(async () => {
    const rows = await transfer({ method: "listModels" }, async (_, __, writer) => {
      for (const [index, value] of catalog.entries()) {
        await writer.append(encodeRecord({ type: "item", index, value }, 4096));
      }
      if (count !== undefined) await writer.append(encodeRecord({ type: "complete", count }, 4096));
    });
    expect(data.size).toBe(0);
    expect(warn).not.toHaveBeenCalled();
    expect(rows).toStrictEqual(catalog);
    return rows;
  });
  const registry = providerRegistryFor(
    { list: () => [{ plugin: "p", capability: "model-provider@2", impl: { listModels } }] },
    {
      get: async (key: string) => data.get(key) ?? null,
      set: async (key: string, value: string) => data.set(key, value),
    } as unknown as Redis,
    { warn },
  );
  return { registry, data, warn, listModels };
}

it("drops only invalid chat declarations after verifying the full mixed catalog", async () => {
  const { registry, warn, listModels } = mixedCatalog(catalog.length);
  const listed = await registry.list("org");
  expect(listed[0]?.models.map((m) => m.id)).toEqual(["first", "last"]);
  expect(warn.mock.calls).toEqual(
    ["bad", "missing"].map((model) => [
      "model dropped from the provider's list",
      expect.objectContaining({ model, provider: "p", problem: "invalid parameter declarations" }),
    ]),
  );
  await expect(registry.resolve("org", { provider: "p", model: "last" })).resolves.toMatchObject({
    info: { id: "last" },
  });
  await expect(registry.resolve("org", { provider: "p", model: "bad" })).rejects.toMatchObject({
    code: "agent.model_unavailable",
  });
  expect(listModels).toHaveBeenCalledOnce();
});

it.each([
  [2, "server"],
  [undefined, "network"],
] as const)("rejects a mixed catalog with final count %s without caching", async (count, kind) => {
  const { registry, data, warn } = mixedCatalog(count);
  await expect(registry.resolve("org", { provider: "p", model: "first" })).rejects.toMatchObject({
    name: "ProviderListError",
    cause: { kind },
  });
  expect(data.size).toBe(0);
  expect(warn).not.toHaveBeenCalled();
});

it("still requires an array for non-chat parameters", async () => {
  await expect(
    roundTrip(
      { method: "listModels" },
      async () => [{ ...chat, kind: "embedding", parameters: null }] as unknown as ModelInfo[],
    ),
  ).rejects.toMatchObject({ kind: "server" });
});

it.each([
  { ...result, vectors: [[1, 2]] },
  { ...result, vectors: [[1, 2], [3]] },
  {
    ...result,
    vectors: [
      [1, 2],
      [3, Number.NaN],
    ],
  },
  { ...result, usage: { inputTokens: 21 } },
  { ...result, usage: { inputTokens: 1, price: 2 } },
])("rejects an invalid vector batch %#", async (value) => {
  await expect(roundTrip(embed, async () => value)).rejects.toMatchObject({ kind: "server" });
});
it.each([
  { ...picture, images: [] },
  { ...picture, images: [{ mediaType: "image/png", data: "https://example.org/image" }] },
  { ...picture, images: [{ mediaType: "image/png", data: "A===" }] },
  { ...picture, images: [{ mediaType: "image/jpeg", data: "AAAA" }] },
  { ...picture, usage: { ...picture.usage, outputImages: 2 } },
  { ...picture, usage: { ...picture.usage, currency: "USD" } },
])("rejects invalid image result %#", async (value) => {
  await expect(roundTrip(image, async () => value as ImageGenerateResult)).rejects.toMatchObject({
    kind: "server",
  });
});
it("preserves a provider failure without retrying", async () => {
  const run = vi.fn(async () => {
    throw new ModelError("refusal", "private");
  });
  await expect(roundTrip(image, run)).rejects.toMatchObject({ kind: "refusal" });
  expect(run).toHaveBeenCalledOnce();
});
it.each([
  { type: "item", index: 1, value: {} },
  { type: "complete", count: 1 },
])("refuses inconsistent list framing %#", async (record) => {
  await expect(
    readModelResult(
      { method: "listModels" },
      parent,
      async (consumer) => consumer.decode(record).value,
    ),
  ).rejects.toMatchObject({ kind: "server" });
});
it("rejects undeclared dimensions and sizes before dispatch", async () => {
  const run = vi.fn();
  await expect(
    readModelResult({ ...embed, request: { ...embed.request, dimensions: 3 } }, parent, run),
  ).rejects.toMatchObject({ kind: "invalid_request" });
  await expect(
    readModelResult(
      { ...image, request: { ...image.request, size: { height: 2, width: 1 } } },
      parent,
      run,
    ),
  ).rejects.toMatchObject({ kind: "invalid_request" });
  expect(run).not.toHaveBeenCalled();
});

it("selects Control before dispatch only for bounded short embedding calls", async () => {
  expect(inlineEmbedding(embed, 60_000)).toBe(true);
  expect(inlineEmbedding(embed, 60_001)).toBe(false);
  expect(
    inlineEmbedding(
      { ...embed, info: { ...embed.info, dimensions: [8192], defaultDimensions: 8192 } },
      10,
    ),
  ).toBe(false);
  expect(inlineEmbedding(image, 10)).toBe(false);
  expect(inlineEmbedding({ method: "listModels" }, 10)).toBe(false);
  const run = vi.fn(async () => result);
  await expect(
    readInlineEmbedding(embed, parent, () => writeInlineEmbedding(run)),
  ).resolves.toEqual(result);
  expect(run).toHaveBeenCalledOnce();
  await expect(
    readInlineEmbedding(embed, parent, async () => ({ type: "embedding", ...result, price: 1 })),
  ).rejects.toMatchObject({ kind: "server" });
});
it.each(["inline", "paged"])(
  "rechecks the trusted signal after a tentative %s result",
  async (mode) => {
    const authority = new AbortController();
    const revoke = () => authority.abort(new IsolatedRpcError("refused"));
    const request =
      mode === "inline"
        ? readInlineEmbedding(embed, authority.signal, async () => {
            revoke();
            return { type: "embedding", ...result };
          })
        : readModelResult({ method: "listModels" }, authority.signal, async (consumer) => {
            const end = consumer.decode({ type: "complete", count: 0 });
            revoke();
            return end.value;
          });
    await expect(request).rejects.toMatchObject({ kind: "aborted" });
  },
);
it("does not dispatch a revoked call and distinguishes credential refusal", async () => {
  const authority = new AbortController();
  const denied = vi.fn(async () => {
    throw new IsolatedRpcError("refused");
  });
  authority.abort(new IsolatedRpcError("refused"));
  await expect(readModelResult(embed, authority.signal, denied)).rejects.toMatchObject({
    kind: "aborted",
  });
  expect(denied).not.toHaveBeenCalled();
  await expect(readModelResult(embed, parent, denied)).rejects.toMatchObject({ kind: "auth" });
});
