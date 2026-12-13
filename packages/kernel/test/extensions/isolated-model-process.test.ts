import { spawn } from "node:child_process";
import { once } from "node:events";
import { Socket } from "node:net";
import { fileURLToPath } from "node:url";
import type {
  EmbedResult,
  ImageGenerateResult,
  ModelInfo,
  ModelProvider,
  ModelRequest,
  ModelStreamEvent,
} from "@capybara-hq/plugin-sdk";
import {
  describeModelProviderConformance,
  MEDIA_SAMPLES,
  pdfBase64,
  redPngBase64,
} from "@capybara-hq/testing";
import { expect, it, vi } from "vitest";
import { modelChat } from "../../src/extensions/isolated/codecs/model-chat.js";
import {
  inlineEmbedding,
  type ModelResultCall,
  readInlineEmbedding,
  readModelResult,
} from "../../src/extensions/isolated/codecs/model-results.js";
import { MODEL_TRANSFERS } from "../../src/extensions/isolated/codecs/model-transfer.js";
import {
  IsolatedRpcError,
  IsolatedRpcPeer,
  type RpcHandler,
} from "../../src/extensions/isolated/rpc.js";

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, promise };
}
async function launch(handle?: RpcHandler) {
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "--conditions=@capybara-hq/source",
      fileURLToPath(new URL("./isolated-model-peer.ts", import.meta.url)),
    ],
    { stdio: ["ignore", "ignore", "inherit", "pipe"] },
  );
  const exit = once(child, "exit");
  const socket = child.stdio[3];
  if (!(socket instanceof Socket)) {
    child.kill();
    throw new Error("Expected a socket pair");
  }
  const peer = new IsolatedRpcPeer(socket, socket, {
    lease: "grant",
    transfers: MODEL_TRANSFERS,
    ...(handle && { handle }),
  });
  const close = async () => {
    peer.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exit;
  };
  const result = (call: ModelResultCall, parent: AbortSignal, ms = 90_000) =>
    inlineEmbedding(call, ms)
      ? readInlineEmbedding(call, parent, (signal) =>
          peer.call("fixture.inline", call, { signal, timeoutMs: ms }),
        )
      : readModelResult(call, parent, (stream, signal) =>
          peer.call(`model.${call.method}`, call, {
            signal,
            stream,
            lease: { hardMs: ms },
            cancelGraceMs: 2000,
          }),
        );
  const chat = (request: ModelRequest, parent: AbortSignal, pause?: string) =>
    modelChat(parent, 10_000, (signal, stream) =>
      peer.call(
        "model.stream",
        { request, pause },
        { signal, stream, lease: { hardMs: 90_000 }, cancelGraceMs: 2000 },
      ),
    );
  try {
    expect(await peer.call("fixture.ready", null)).toBe(child.pid);
    const models = (await result(
      { method: "listModels" },
      new AbortController().signal,
    )) as ModelInfo[];
    const embedding = models.find((m) => m.kind === "embedding")?.embedding;
    const image = models.find((m) => m.kind === "image_generation")?.imageGeneration;
    if (!embedding || !image) throw new Error("Missing model capabilities");
    const provider: ModelProvider = {
      listModels: async (opts) =>
        (await result(
          { method: "listModels" },
          opts?.signal ?? new AbortController().signal,
        )) as ModelInfo[],
      stream: (request, opts) => chat(request, opts.signal),
      embed: async (request, opts) =>
        (await result(
          { method: "embed", request, info: embedding },
          opts.signal,
          60_000,
        )) as EmbedResult,
      generateImage: async (request, opts) =>
        (await result(
          { method: "generateImage", request, info: image },
          opts.signal,
        )) as ImageGenerateResult,
    };
    return {
      peer,
      provider,
      chat,
      result,
      embedding,
      image,
      close,
      kill: () => child.kill("SIGKILL"),
    };
  } catch (error) {
    await close();
    throw error;
  }
}

for (const capabilities of [false, true])
  describeModelProviderConformance(
    capabilities ? "local RPC capability fixture" : "model-fake over local RPC",
    async () => {
      const { provider, close, peer } = await launch();
      if (capabilities) {
        const { image, pdf, text } = MEDIA_SAMPLES;
        try {
          await peer.call("fixture.capabilities", [
            { ...image, data: redPngBase64() },
            { ...pdf, data: pdfBase64(pdf.word), answer: pdf.word },
            { ...text, data: Buffer.from(text.content).toString("base64"), answer: text.word },
          ]);
        } catch (error) {
          await close();
          throw error;
        }
      }
      return {
        plugin: "model-fake",
        model: "fake-1",
        provider,
        expect: {
          thinking: capabilities,
          caching: true,
          embedding: { model: "emb-1", dimensions: 8 },
          imageGeneration: { model: "img-1" },
        },
        teardown: close,
      };
    },
  );

const request: ModelRequest = {
  model: "fake-1",
  messages: [{ role: "user", content: [{ type: "text", text: "echo:hello world" }] }],
  tools: [],
  system: [],
  params: {},
  maxOutputTokens: 256,
};
it.each(["delta", "terminal"])(
  "withholds completion and usage after SIGKILL at %s",
  async (stage) => {
    const reached = gate();
    const lane = await launch((name, payload) => {
      if (name === "fixture.reached" && payload === stage) reached.open();
      return null;
    });
    const seen: ModelStreamEvent[] = [];
    try {
      const run = async () => {
        for await (const item of lane.chat(request, new AbortController().signal, stage))
          seen.push(item);
      };
      const failed = expect(run()).rejects.toMatchObject({ kind: "network" });
      await reached.promise;
      lane.kill();
      await failed;
      expect(seen.some((e) => e.type === "text_delta")).toBe(true);
      expect(seen.some((e) => e.type === "message_complete")).toBe(false);
    } finally {
      await lane.close();
    }
  },
);

it.each(["revoked", "cancelled", "deadline"] as const)(
  "settles an in-flight image on trusted %s and leaves the sibling healthy",
  async (reason) => {
    const active = gate();
    let settled = false;
    const lane = await launch((_name, stage) => {
      if (stage === "image") active.open();
      if (stage === "settled") settled = true;
      return null;
    });
    const parent = new AbortController();
    try {
      const call: ModelResultCall = {
        method: "generateImage",
        request: {
          model: "img-1",
          size: lane.image.defaultSize,
          n: 1,
          prompt: "stall",
          params: {},
        },
        info: lane.image,
      };
      const request = lane.result(call, parent.signal);
      const failed = expect(request).rejects.toMatchObject({
        kind: reason === "deadline" ? "timeout" : "aborted",
      });
      await active.promise;
      parent.abort(new IsolatedRpcError(reason === "revoked" ? "refused" : reason));
      await failed;
      expect(settled).toBe(true);
      expect(lane.peer.closed).toBe(false);
      const live = new AbortController().signal;
      await expect(
        lane.result({ ...call, request: { ...call.request, prompt: "fail auth" } }, live),
      ).rejects.toMatchObject({ kind: "auth" });
      await expect(
        lane.result({ ...call, request: { ...call.request, prompt: "refuse" } }, live),
      ).rejects.toMatchObject({ kind: "refusal" });
      await expect(
        lane.result({ ...call, request: { ...call.request, prompt: "ok" } }, live),
      ).resolves.toMatchObject({ usage: { outputImages: 1 } });
      await expect(
        lane.result(
          { method: "embed", request: { model: "emb-1", input: ["a", "b"] }, info: lane.embedding },
          live,
        ),
      ).resolves.toMatchObject({ usage: { inputTokens: 2 } });
    } finally {
      await lane.close();
    }
  },
);

it("keeps a refused credential request distinct from revocation after a candidate terminal", async () => {
  const reached = gate();
  const lane = await launch((name, stage) => {
    if (name === "broker.secrets.configReference") throw new IsolatedRpcError("refused");
    if (stage === "terminal") reached.open();
    return null;
  });
  const grant = new AbortController();
  try {
    const denied = lane.chat(request, grant.signal, "credential");
    await expect(denied.next()).rejects.toMatchObject({ kind: "auth" });
    expect(grant.signal.aborted).toBe(false);
    const seen: ModelStreamEvent[] = [];
    const run = async () => {
      for await (const item of lane.chat(request, grant.signal, "terminal")) seen.push(item);
    };
    const failed = expect(run()).rejects.toMatchObject({ kind: "aborted" });
    await reached.promise;
    grant.abort(new IsolatedRpcError("refused"));
    await failed;
    expect(seen.some((item) => item.type === "message_complete")).toBe(false);
    expect(lane.peer.closed).toBe(false);
  } finally {
    await lane.close();
  }
});

it("retires an uncooperative child at cancellation grace and serves a fresh call", async () => {
  const reached = gate();
  const lane = await launch((_, stage) => {
    if (stage === "ignore") reached.open();
    return null;
  });
  const controller = new AbortController();
  try {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const stream = lane.chat(request, controller.signal, "ignore");
    await stream.next();
    await reached.promise;
    const failure = expect(stream.next()).rejects.toMatchObject({ kind: "aborted" });
    controller.abort();
    await vi.advanceTimersByTimeAsync(1999);
    expect(lane.peer.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await failure;
    expect(lane.peer.closed).toBe(true);
  } finally {
    vi.useRealTimers();
    await lane.close();
  }
  const fresh = await launch();
  try {
    await expect(fresh.provider.listModels()).resolves.toHaveLength(3);
  } finally {
    await fresh.close();
  }
});
