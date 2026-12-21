import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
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
import type { Redis } from "ioredis";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../src/errors.js";
import { IsolatedInvocationGrants } from "../../src/extensions/isolated/authorization.js";
import { CodecSinkBudget } from "../../src/extensions/isolated/codecs/index.js";
import { checkModelCancellation } from "../../src/extensions/isolated/codecs/model-cancellation.js";
import { ModelInputs } from "../../src/extensions/isolated/codecs/model-input.js";
import { chatRequest, resultRequest } from "../../src/extensions/isolated/codecs/model-request.js";
import type { ModelResultCall } from "../../src/extensions/isolated/codecs/model-results.js";
import { MODEL_TRANSFERS } from "../../src/extensions/isolated/codecs/model-transfer.js";
import {
  createRpcBudget,
  IsolatedRpcError,
  IsolatedRpcPeer,
  type RpcBudget,
  type RpcHandler,
} from "../../src/extensions/isolated/rpc.js";
import type { StreamConsumer } from "../../src/extensions/isolated/rpc-stream.js";
import { linkSignals } from "../../src/linked-signal.js";
import { buildModelRequest } from "../../src/runtime/context/build.js";
import { checkEmbeddingInput } from "../../src/runtime/context/tokens.js";
import {
  prepareEmbedding,
  prepareImageGeneration,
  prepareModelStream,
} from "../../src/runtime/providers.js";
import { providerRegistryFor } from "../helpers/runtime.js";
import { AGENT, Log } from "../runtime/context/fixtures.js";

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, promise };
}
function createResettableBudget(): RpcBudget & { reset(): void } {
  let current = createRpcBudget();
  return {
    take: (bytes) => current.take(bytes),
    retryAfter: (bytes) => current.retryAfter?.(bytes) ?? Infinity,
    reset() {
      current = createRpcBudget();
    },
  };
}

async function spawnPeer() {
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
  const rpcBudget = createResettableBudget();
  let activeHandle: RpcHandler | undefined;
  const peer = new IsolatedRpcPeer(socket, socket, {
    lease: "grant",
    budget: rpcBudget,
    transfers: MODEL_TRANSFERS,
    async handle(method, payload, signal, terminal) {
      if (!activeHandle) throw new IsolatedRpcError("refused");
      return activeHandle(method, payload, signal, terminal);
    },
  });
  const terminate = async () => {
    activeHandle = undefined;
    peer.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exit;
  };
  try {
    const ready = (await peer.call("fixture.ready", null)) as { pid: number };
    expect(ready.pid).toBe(child.pid);
  } catch (error) {
    await terminate();
    throw error;
  }
  const attach = async (handle?: RpcHandler, flags: string[] = [], closePeerOnRelease = false) => {
    if (peer.closed) throw new Error("Peer is closed");
    rpcBudget.reset();
    const budget = new CodecSinkBudget();
    const inputs = new ModelInputs(budget);
    const instance = new AbortController();
    let epoch = "initial";
    let authorized = true;
    const scope = { plugin: "model-fake", orgId: "org" };
    const grants = new IsolatedInvocationGrants(
      { start() {}, fresh: () => epoch, ensureFresh: async () => epoch },
      8,
    );
    let pulls = 0;
    activeHandle = async (method, payload, signal, terminal) => {
      if (method === "fixture.pull") {
        pulls++;
        // This fixture peer serves exactly one org and revision. Recheck its authority
        // before each read, including when the epoch changes between two credits.
        if (flags.includes("pausePull") && pulls === 2)
          await handle?.("pull", null, signal, terminal);
        const readGrant = await grants.issue(
          scope,
          async () => authorized,
          undefined,
          instance.signal,
        );
        if (!readGrant) throw new IsolatedRpcError("refused");
        try {
          checkModelCancellation(readGrant.signal);
          checkModelCancellation(signal);
          return inputs.read(payload);
        } finally {
          readGrant.release();
        }
      }
      if (!handle) throw new IsolatedRpcError("refused");
      return handle(method, payload, signal, terminal);
    };
    const close = async () => {
      instance.abort();
      activeHandle = undefined;
      if (closePeerOnRelease) await terminate();
    };
    const dispatch = (method: string, signal: AbortSignal, ms: number, pause?: string) => {
      const deadline = performance.now() + ms;
      return {
        inputs,
        signal,
        deadline,
        async send(input: unknown, caller: AbortSignal, stream?: StreamConsumer) {
          const grant = await grants.issue(
            scope,
            async () => authorized,
            undefined,
            instance.signal,
          );
          if (!grant) throw new ApiError("agent.model_unavailable", "Grant refused");
          const link = linkSignals([caller, grant.signal, grant.authoritySignal]);
          try {
            const remaining = Math.floor(deadline - performance.now());
            if (remaining <= 0) throw new IsolatedRpcError("deadline");
            const reply = await peer.call(
              stream ? `model.${method}` : "fixture.inline",
              method === "stream" ? { input, pause } : input,
              {
                signal: link.signal,
                cancelGraceMs: 2000,
                ...(stream
                  ? { stream, lease: { hardMs: remaining }, timeoutMs: remaining }
                  : { timeoutMs: remaining }),
              },
            );
            if (!(await grant.confirm?.())) throw new IsolatedRpcError("cancelled");
            checkModelCancellation(link.signal);
            return reply;
          } catch (error) {
            checkModelCancellation(link.signal);
            throw error;
          } finally {
            link.dispose();
            grant.release();
          }
        },
      };
    };
    const result = async (call: ModelResultCall, parent: AbortSignal, ms = 90_000) => {
      // This fixture constructs a provider directly, outside ProviderRegistry.resolve.
      if (call.method === "embed") checkEmbeddingInput(call.request, call.info.maxInputTokens);
      return resultRequest(call, dispatch(call.method, parent, ms));
    };
    try {
      const methods = (await peer.call("fixture.reset", flags)) as {
        pid: number;
        embed: boolean;
        generateImage: boolean;
      };
      expect(methods.pid).toBe(child.pid);
      const models = (await result(
        { method: "listModels" },
        new AbortController().signal,
      )) as ModelInfo[];
      const embedding = models.find((m) => m.kind === "embedding")?.embedding;
      const image = models.find((m) => m.kind === "image_generation")?.imageGeneration;

      const model = models.find((m) => m.id === "fake-1");
      if (!model) throw new Error("Missing chat model");
      const chat = (request: ModelRequest, parent: AbortSignal, pause?: string) =>
        chatRequest(
          request,
          model,
          24 * 1024 * 1024,
          10_000,
          dispatch("stream", parent, 90_000, pause),
        );
      const provider: ModelProvider = {
        listModels: async (opts) =>
          (await result(
            { method: "listModels" },
            opts?.signal ?? new AbortController().signal,
          )) as ModelInfo[],
        stream: (request, opts) => chat(request, opts.signal),
      };
      if (methods.embed && embedding) {
        provider.embed = async (request, opts) =>
          (await result(
            { method: "embed", request, info: embedding },
            opts.signal,
            60_000,
          )) as EmbedResult;
      }
      if (methods.generateImage && image) {
        provider.generateImage = async (request, opts) =>
          (await result(
            { method: "generateImage", request, info: image },
            opts.signal,
          )) as ImageGenerateResult;
      }
      return {
        pid: methods.pid,
        model,
        budget,
        pulls: () => pulls,
        revoke: () => {
          authorized = false;
          grants.revoke(scope);
        },
        withdraw: () => {
          authorized = false;
          epoch = "changed";
        },
        peer,
        provider,
        chat,
        result,
        get embedding() {
          if (!embedding) throw new Error("Missing embedding fixture");
          return embedding;
        },
        get image() {
          if (!image) throw new Error("Missing image fixture");
          return image;
        },
        close,
        kill: () => child.kill("SIGKILL"),
      };
    } catch (error) {
      await close();
      throw error;
    }
  };
  return { attach, terminate };
}

type PeerProcess = Awaited<ReturnType<typeof spawnPeer>>;
let shared: PeerProcess | undefined;
beforeAll(async () => {
  shared = await spawnPeer();
});
afterAll(async () => {
  await shared?.terminate();
  shared = undefined;
});

function acquire(handle?: RpcHandler, flags: string[] = []) {
  if (!shared) throw new Error("Shared model peer not initialized");
  return shared.attach(handle, flags, false);
}

for (const capabilities of [false, true])
  describeModelProviderConformance(
    capabilities ? "local RPC capability fixture" : "model-fake over local RPC",
    async () => {
      const { provider, close, peer, model } = await acquire();
      if (capabilities) {
        const { image, pdf, text } = MEDIA_SAMPLES;
        try {
          await peer.call("fixture.capabilities", [
            { ...image, data: redPngBase64() },
            { ...pdf, data: pdfBase64(pdf.word), answer: pdf.word },
            { ...text, data: Buffer.from(text.content).toString("base64"), answer: text.word },
          ]);
          Object.assign(
            model,
            (await provider.listModels()).find((m) => m.id === model.id),
          );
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
describe("process retirement", () => {
  let disposable: PeerProcess | undefined;

  beforeEach(async () => {
    disposable = await spawnPeer();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await disposable?.terminate();
    disposable = undefined;
  });

  it.each(["delta", "terminal"])(
    "withholds completion and usage after SIGKILL at %s",
    async (stage) => {
      const reached = gate();
      if (!disposable) throw new Error("Disposable model peer not initialized");
      const lane = await disposable.attach(
        (name, payload) => {
          if (name === "fixture.reached" && payload === stage) reached.open();
          return null;
        },
        [],
        true,
      );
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

  it("retires an uncooperative child at cancellation grace and serves a fresh call", async () => {
    const reached = gate();
    if (!disposable) throw new Error("Disposable model peer not initialized");
    const lane = await disposable.attach(
      (_, stage) => {
        if (stage === "ignore") reached.open();
        return null;
      },
      [],
      true,
    );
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
    const fresh = await acquire();
    try {
      expect(fresh.pid).not.toBe(lane.pid);
      await expect(fresh.provider.listModels()).resolves.toHaveLength(3);
    } finally {
      await fresh.close();
    }
  });
});

it.each(["revoked", "cancelled", "deadline"] as const)(
  "settles an in-flight image on trusted %s and leaves the sibling healthy",
  async (reason) => {
    const active = gate();
    let settled = false;
    const lane = await acquire((_name, stage) => {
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
  const lane = await acquire((name, stage) => {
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

function registryFor(impl: ModelProvider) {
  const cache = new Map<string, string>();
  return providerRegistryFor(
    { list: () => [{ plugin: "model-fake", capability: "model-provider@2", impl }] },
    {
      get: async (key: string) => cache.get(key) ?? null,
      set: async (key: string, value: string) => cache.set(key, value),
    } as unknown as Redis,
  );
}
const ref = (model: string) => ({ provider: "model-fake", model });
const live = new AbortController().signal;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

it.each([
  { flags: ["noEmbed"] },
  { flags: ["noImage"] },
  { flags: ["noImage", "noEmbed"] },
  { flags: ["noImage", "noEmbed", "chatOnly"] },
])("preserves absent methods through the registry $flags", async ({ flags }) => {
  const lane = await acquire(undefined, flags);
  try {
    const registry = registryFor(lane.provider);
    const { provider } = await registry.resolve("org", ref("fake-1"));
    const ids = (await registry.list("org"))[0]?.models.map((m) => m.id);
    expect(ids).toEqual(
      flags.includes("chatOnly")
        ? ["fake-1"]
        : flags.includes("noEmbed")
          ? ["fake-1", "img-1"]
          : ["fake-1", "emb-1", "img-1"],
    );
    for (const [flag, method, id, kind] of [
      ["noEmbed", "embed", "emb-1", "embedding"],
      ["noImage", "generateImage", "img-1", "image_generation"],
    ] as const) {
      expect(method in provider).toBe(!flags.includes(flag));
      const result = registry.resolve("org", ref(id), { kind });
      if (flags.includes(flag))
        await expect(result).rejects.toMatchObject({ code: "agent.model_unavailable" });
      else await expect(result).resolves.toMatchObject({ info: { id } });
    }
  } finally {
    await lane.close();
  }
});

it("preserves resolved media, history and tools through request policy and credited child reads", async () => {
  const seen: unknown[] = [];
  const lane = await acquire(
    (name, value) => {
      if (name === "fixture.digest") seen.push(value);
      return null;
    },
    ["vision", "digest"],
  );
  try {
    const { provider, info } = await registryFor(lane.provider).resolve("org", ref("fake-1"));
    const log = new Log();
    const id = randomUUID();
    const data = Buffer.alloc(300_001, 7);
    const mediaType = "image/png";
    log.add(
      {
        type: "user_message",
        payload: {
          authorAccountId: "acc",
          content: [
            { type: "text", text: "echo:hello world" },
            { type: "image", mediaType, source: { kind: "ref", fileId: id } },
          ],
        },
      },
      null,
    );
    const build = () =>
      buildModelRequest({
        events: log.events,
        agent: AGENT,
        agentVersion: 1,
        model: info,
        step: 0,
        media: new Map([[id, { mediaType, data }]]),
        mediaInfo: new Map([
          [
            id,
            { size: data.length, etag: "tag", pages: null, uri: `capybara://attachments/${id}` },
          ],
        ]),
      }).request;
    const first = build();
    expect(JSON.stringify(first.messages)).toContain(data.toString("base64"));
    log.add(
      {
        type: "user_message",
        payload: { authorAccountId: "acc", content: [{ type: "text", text: "echo:next" }] },
      },
      null,
    );
    const next = build();
    expect(next.messages.slice(0, first.messages.length)).toEqual(first.messages);
    next.tools.push({
      name: "lookup",
      description: "lookup",
      inputSchema: { type: "object", description: "x".repeat(270000) },
    });
    seen.length = 0;
    for (const req of [first, next]) {
      const hooks = { has: () => true, run: vi.fn(async () => ({ allowed: true as const })) };
      const open = await prepareModelStream(
        provider,
        req,
        { ...ref(info.id), orgId: "org", purpose: "eval", hooks, step: 0, attempt: 0 },
        live,
      );
      expect(hooks.run).toHaveBeenCalledOnce();
      expect(JSON.stringify(hooks.run.mock.calls)).not.toContain(data.toString("base64"));
      const events: ModelStreamEvent[] = [];
      for await (const event of open(live)) events.push(event);
      expect(events.at(-1)).toMatchObject({ type: "message_complete" });
    }
    expect(seen).toEqual([digest(first), digest(next)]);
    expect(lane.pulls()).toBeGreaterThan(12);
    expect(lane.budget.usedBytes).toBe(0);
  } finally {
    await lane.close();
  }
});

it("routes both embedding sizes and reference images once, with no dispatch for a denied or oversized input", async () => {
  const seen: unknown[] = [];
  const lane = await acquire(
    (name, value) => {
      if (name === "fixture.digest") seen.push(value);
      return null;
    },
    ["digest"],
  );
  try {
    const registry = registryFor(lane.provider);
    const { provider } = await registry.resolve("org", ref("emb-1"), { kind: "embedding" });
    const img = await registry.resolve("org", ref("img-1"), { kind: "image_generation" });
    const site = {
      ...ref("emb-1"),
      orgId: "org",
      purpose: "embedding" as const,
      extension: "test",
      embeddingPurpose: "test",
    };
    seen.length = 0;
    await expect(
      prepareEmbedding(
        provider,
        { ...site, input: ["deny"] },
        {
          has: () => true,
          run: async () => ({ allowed: false, plugin: "policy", cause: "deny", reason: "Denied" }),
        },
        live,
      ),
    ).rejects.toMatchObject({ code: "model.hook_denied" });
    for (const input of [
      ["a", "b"],
      Array.from({ length: 140 }, (_, idx) => String(idx).padStart(2048, "x")),
      ["x".repeat(2049), "a"],
    ]) {
      const observer = { has: () => true, run: vi.fn(async () => ({ allowed: true as const })) };
      const embed = await prepareEmbedding(provider, { ...site, input }, observer, live);
      expect(observer.run).toHaveBeenCalledExactlyOnceWith(
        "model.request",
        { ...site, input },
        live,
      );
      const req = { model: site.model, input };
      const answer = embed(req, { signal: live });
      if (input[0]?.length === 2049) {
        await expect(answer).rejects.toMatchObject({ kind: "invalid_request" });
        continue;
      }
      const result = await answer;
      expect(observer.run).toHaveBeenCalledOnce();
      expect(result.vectors).toHaveLength(input.length);
      expect(result.usage.inputTokens).toBe(input.length === 2 ? 2 : 140 * 512);
      expect(seen.at(-1)).toBe(digest({ method: "embed", request: req, info: lane.embedding }));
      expect(lane.pulls() > 0).toBe(input.length > 2);
    }
    const data = Buffer.alloc(300_001, 17);
    const size = lane.image.defaultSize;
    const generate = await prepareImageGeneration(
      img.provider,
      () => ({
        ...ref("img-1"),
        orgId: "org",
        purpose: "image",
        prompt: "ok",
        size,
        n: 1,
        referenceImages: [
          { type: "media_omitted", kind: "image", mediaType: "image/png", size: data.length },
        ],
      }),
      undefined,
      live,
      ref("img-1"),
    );
    const req = {
      model: "img-1",
      size,
      prompt: "ok",
      params: {},
      n: 1,
      referenceImages: [{ mediaType: "image/png" as const, data: data.toString("base64") }],
    };
    const before = lane.pulls();
    await expect(generate(req, { signal: live })).resolves.toMatchObject({
      usage: { outputImages: 1 },
    });
    expect(lane.pulls()).toBeGreaterThan(before);
    expect(seen).toHaveLength(3);
    expect(seen.at(-1)).toBe(digest({ method: "generateImage", request: req, info: lane.image }));
    expect(lane.budget.usedBytes).toBe(0);
  } finally {
    await lane.close();
  }
});

it.each(["revoke", "withdraw"] as const)(
  "checks the grant on in-flight %s and refuses the next admission",
  async (action) => {
    const active = gate();
    let settled = false;
    let armed = false;
    const lane = await acquire(
      (method, stage) => {
        if (stage === "image") active.open();
        if (stage === "settled") settled = true;
        if (armed && method === "fixture.digest" && action === "withdraw") lane.withdraw();
        return null;
      },
      ["digest"],
    );
    try {
      const { provider } = await registryFor(lane.provider).resolve("org", ref("img-1"), {
        kind: "image_generation",
      });
      const size = lane.image.defaultSize;
      const prompt = action === "revoke" ? "stall" : "ok";
      const generate = await prepareImageGeneration(
        provider,
        () => ({
          ...ref("img-1"),
          orgId: "org",
          purpose: "image",
          prompt,
          size,
          n: 1,
          referenceImages: [],
        }),
        undefined,
        live,
        ref("img-1"),
      );
      const req = { model: "img-1", size, prompt, params: {}, n: 1 };
      armed = true;
      const failed = expect(generate(req, { signal: live })).rejects.toMatchObject({
        kind: "aborted",
      });
      if (action === "revoke") {
        await active.promise;
        lane.revoke();
      }
      await failed;
      expect(live.aborted).toBe(false);
      if (action === "revoke") expect(settled).toBe(true);
      await expect(generate(req, { signal: live })).rejects.toMatchObject({
        code: "agent.model_unavailable",
      });
      expect(lane.budget.usedBytes).toBe(0);
    } finally {
      await lane.close();
    }
  },
);

it("revokes while the child is reading a large input, before provider entry", async () => {
  const paused = gate();
  const resume = gate();
  const seen: unknown[] = [];
  const lane = await acquire(
    async (method, value) => {
      if (method === "pull") {
        paused.open();
        await resume.promise;
      }
      if (method === "fixture.digest") seen.push(value);
      return null;
    },
    ["digest", "pausePull"],
  );
  try {
    seen.length = 0;
    const run = lane.chat(
      { ...request, system: [{ text: "x".repeat(300000), cache: true }] },
      live,
    );
    const failure = expect(run.next()).rejects.toMatchObject({ kind: "aborted" });
    await paused.promise;
    expect(lane.budget.usedBytes).toBeGreaterThan(300000);
    lane.revoke();
    resume.open();
    await failure;
    expect(lane.pulls()).toBe(2);
    expect(seen).toEqual([]);
    expect(lane.budget.usedBytes).toBe(0);
  } finally {
    resume.open();
    await lane.close();
  }
});
