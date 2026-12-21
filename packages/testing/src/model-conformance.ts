import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  assertValidDeclarations,
  type ContentBlock,
  EFFORT_VALUES,
  isModelError,
  isValidImageGenerationInfo,
  type ModelInfo,
  type ModelParameter,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
  type ModelUsage,
  type ParamValue,
  sanitizeParams,
  validateCacheWriteByTtl,
  validateEmbedResult,
  validateImageGenerateResult,
  validateModelCache,
  validateParams,
} from "@capybara-hq/plugin-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pdfBase64, redPngBase64 } from "./media-samples.js";

import {
  isolatedProfile,
  type ModelUpstream,
  openPackedModel,
  type PackedModel,
} from "./packed-model.js";

interface TargetCommon {
  model: string;
  expect: {
    thinking: boolean;
    caching: boolean;
    /** Set when the provider lists an embedding model: runs the embedding cases. */
    embedding?: { model: string; dimensions: number };
    /** Set when the provider lists an image generation model: runs the image cases. */
    imageGeneration?: { model: string };
  };
  /** caching 用例的稳定前缀大小（约 token 数），默认 5000。 */
  cachePrefixTokens?: number;
  teardown(): Promise<void>;
}

/**
 * The provider under test (`model-provider@2`) and its plugin name (checks the key prefix of
 * vendor-specific parameters).
 */
export type ConformanceTarget = TargetCommon & { plugin: string; provider: ModelProvider };

type Complete = Extract<ModelStreamEvent, { type: "message_complete" }>;

/**
 * Checks a model's cache declaration with the SDK's `validateModelCache` (null when valid or
 * absent). `info` is undefined when the provider does not list the model. With `expectCaching`
 * (the target's `expect.caching`), a model that declares no cache or `mechanism: "none"` is also
 * a problem.
 */
export function checkCacheDeclaration(
  info: ModelInfo | undefined,
  expectCaching = false,
): string | null {
  if (info === undefined) return "model is not listed";
  const problem = validateModelCache(info.cache);
  if (problem !== null) return problem;
  if (expectCaching && (info.cache === undefined || info.cache.mechanism === "none")) {
    return 'expect.caching is true but the model declares no prompt cache (cache absent or mechanism "none")';
  }
  return null;
}

/**
 * Checks the write tiers of a call made with `cacheTtl`: when `usage.cacheWriteByTtl` is present
 * it may hold only that ttl. Returns the problem, or `null` (also when no tiers are reported).
 */
export function checkCacheWriteTiers(usage: ModelUsage, cacheTtl: number): string | null {
  const other = (usage.cacheWriteByTtl ?? []).find((tier) => tier.ttl !== cacheTtl);
  if (other === undefined) return null;
  return `cacheWriteByTtl reports ttl ${other.ttl} for a request with cacheTtl ${cacheTtl}`;
}

/** The suite's request: `params` defaults to `{}`. */
type SuiteRequest = Omit<ModelRequest, "params"> & { params?: ModelRequest["params"] };

function streamOf(
  t: ConformanceTarget,
  req: SuiteRequest,
  signal: AbortSignal,
): AsyncIterable<ModelStreamEvent> {
  const { params, ...rest } = req;
  return t.provider.stream({ ...rest, params: params ?? {} }, { signal });
}

/**
 * Checks a stream's tool events against its final message: every delta follows its call's start,
 * each call starts once, and the deltas of each started call join to JSON whose parsed value
 * equals the final call's input (structurally: key order does not matter). A started call with
 * no final call of its id is allowed. Returns the problems (empty when fine); a stream with no
 * tool events passes.
 */
export function checkToolStream(
  events: ModelStreamEvent[],
  done: Extract<ModelStreamEvent, { type: "message_complete" }>,
): string[] {
  const problems: string[] = [];
  const streamed = new Map<string, string>();
  for (const e of events) {
    if (e.type === "tool_call_start") {
      // a repeated start keeps the input streamed so far
      if (streamed.has(e.id)) problems.push(`repeated tool_call_start for id ${e.id}`);
      else streamed.set(e.id, "");
    } else if (e.type === "tool_call_delta") {
      const soFar = streamed.get(e.id);
      if (soFar === undefined) problems.push(`tool_call_delta for unknown id ${e.id}`);
      else streamed.set(e.id, soFar + e.input);
    }
  }
  for (const [id, json] of streamed) {
    const call = done.content.find((b) => b.type === "tool_call" && b.id === id);
    // a started call without a final call of that id is allowed (spec §3)
    if (call?.type !== "tool_call") continue;
    let same = false;
    try {
      same = isDeepStrictEqual(JSON.parse(json), call.input);
    } catch {}
    if (!same) problems.push(`streamed input of ${id} does not parse to the final input`);
  }
  return problems;
}

/**
 * `@2` 参数声明检查：每个模型的 `parameters` 须通过 `assertValidDeclarations`，
 * 每个声明的默认值须通过 `validateParams`。返回问题列表（形如 `<模型 id>: <原因>`），无问题为空。
 */
export function checkDeclaredParameters(plugin: string, models: ModelInfo[]): string[] {
  const problems: string[] = [];
  for (const m of models) {
    try {
      assertValidDeclarations(plugin, m.parameters);
    } catch (e) {
      problems.push(`${m.id}: ${e instanceof Error ? e.message : String(e)}`);
      continue;
    }
    for (const d of m.parameters) {
      if (d.default === undefined) continue;
      const r = validateParams(m.parameters, { [d.key]: d.default });
      if (!r.ok) problems.push(`${m.id}: default of ${r.issues.map((i) => i.message).join("; ")}`);
    }
  }
  return problems;
}

const enumOf = (decl: ModelParameter[], key: string): string[] => {
  const s = decl.find((d) => d.key === key)?.schema;
  return s?.type === "string" && "enum" in s ? s.enum : [];
};

/**
 * thinking replay 用例的 `@2` 参数：按模型的声明取最高一档 effort、thinking 取 `summarized`（否则 `on`），
 * 未声明的不设置；其余已声明参数补默认值。目的是让思考尽量稳定出现（adaptive 思考在简单问题上会跳过思考）。
 */
export function thinkingReplayParams(decl: ModelParameter[]): Record<string, ParamValue> {
  const want: Record<string, ParamValue> = {};
  const efforts = enumOf(decl, "effort");
  const top = [...EFFORT_VALUES].reverse().find((e) => efforts.includes(e));
  if (top !== undefined) want.effort = top;
  const thinking = enumOf(decl, "thinking");
  const mode = ["summarized", "on"].find((m) => thinking.includes(m));
  if (mode !== undefined) want.thinking = mode;
  return sanitizeParams(decl, want).value;
}

/** thinking replay 的提问：需要多步推理的短应用题（简单算式可能让 adaptive 思考直接跳过）。 */
const THINKING_PROMPT =
  "A shop sells pencils at 3 for $2. Maria buys 27 pencils and pays with a $50 bill. " +
  "How much change does she get? Work it out, then answer with just the amount.";

async function collect(
  t: ConformanceTarget,
  req: SuiteRequest,
  signal: AbortSignal = new AbortController().signal,
): Promise<{ events: ModelStreamEvent[]; done: Complete }> {
  const events: ModelStreamEvent[] = [];
  for await (const ev of streamOf(t, req, signal)) events.push(ev);
  const completes = events.filter((e) => e.type === "message_complete");
  expect(completes).toHaveLength(1);
  expect(events[events.length - 1]?.type).toBe("message_complete");
  return { events, done: completes[0] as Complete };
}

/**
 * 媒体用例的样本与期望答案。夹具服务按原生格式认出这些样本后回答对应的词，所以夹具模式也能证明
 * 插件把媒体块映射成了供应商认得的形状。
 */
export const MEDIA_SAMPLES = {
  /** 64×64 纯红 PNG；期望回答含 "red"。 */
  image: { mediaType: "image/png", name: "red.png", answer: "red" },
  /** 一页 PDF，只印这个词。 */
  pdf: { mediaType: "application/pdf", name: "fruit.pdf", word: "PINEAPPLE" },
  /** 纯文本文档，内容是 {@link MEDIA_SAMPLES.text.content}。 */
  text: {
    mediaType: "text/plain",
    name: "note.txt",
    content: "The secret word is MANGO.\n",
    word: "MANGO",
  },
} as const;

const textOf = (content: ContentBlock[]): string =>
  content.map((b) => (b.type === "text" ? b.text : "")).join("");

/** The model-provider conformance suite (`@2`): every provider plugin should pass it. */
export function describeModelProviderConformance(
  name: string,
  setup: (() => Promise<ConformanceTarget>) | IsolatedModelConformance,
): void {
  if (typeof setup !== "function") {
    const profile = isolatedProfile();
    if (
      !profile &&
      (process.env.CAPYBARA_TEST_REQUIRE_ISOLATION === "1" ||
        process.env.CAPYBARA_TEST_REQUIRE_ISOLATION_LOAD === "1")
    ) {
      it(`${name} requires the Linux isolation tier`, () => {
        throw new Error(
          "Set CAPYBARA_TEST_ISOLATION_ENGINE_SOCKET and CAPYBARA_TEST_ISOLATION_STATE_DIRECTORY on Linux",
        );
      });
      return;
    }
    describe.skipIf(!profile)(`isolated ${name}`, () => {
      describeModelProviderConformance(name, async () => ({
        ...setup,
        ...(await openPackedModel(setup, setup.upstream)),
      }));
    });
    return;
  }
  describe(`model-provider conformance: ${name}`, () => {
    let t: ConformanceTarget;
    beforeAll(async () => {
      t = await setup();
    });
    afterAll(async () => {
      await t?.teardown();
    });

    const base = (over: Partial<SuiteRequest> = {}): SuiteRequest => ({
      model: t.model,
      system: [{ text: "You are a concise assistant.", cache: true }],
      messages: [{ role: "user", content: [{ type: "text", text: "Say hello." }] }],
      tools: [],
      maxOutputTokens: 1024,
      ...over,
    });
    const weather = {
      name: "get_weather",
      description: "Get the current weather for a city.",
      inputSchema: {
        type: "object",
        properties: { city: { type: "string" } },
        required: ["city"],
      },
    };

    it("streams text", async () => {
      const { events, done } = await collect(t, base());
      const deltas = events.flatMap((e) => (e.type === "text_delta" ? [e.text] : []));
      expect(deltas.length).toBeGreaterThan(0);
      expect(deltas.join("")).toBe(textOf(done.content));
      expect(done.stopReason).toBe("end_turn");
    });

    it("tool round trip", async () => {
      const first = base({
        tools: [weather],
        messages: [
          { role: "user", content: [{ type: "text", text: "What is the weather in Paris?" }] },
        ],
      });
      const { events, done } = await collect(t, first);
      expect(done.stopReason).toBe("tool_use");
      expect(checkToolStream(events, done)).toEqual([]);
      const call = done.content.find((b) => b.type === "tool_call");
      expect(call).toBeDefined();
      if (call?.type !== "tool_call") return;
      expect(typeof call.input).toBe("object");
      expect(call.input).not.toBeNull();
      const second = await collect(
        t,
        base({
          tools: [weather],
          messages: [
            ...first.messages,
            { role: "assistant", content: done.content },
            {
              role: "user",
              content: [
                { type: "tool_result", callId: call.id, content: "Sunny, 22C", isError: false },
              ],
            },
          ],
        }),
      );
      expect(second.done.content.some((b) => b.type === "text")).toBe(true);
    });

    /** The thinking case's parameters, see {@link thinkingReplayParams}. */
    const thinkingOver = async (): Promise<Partial<SuiteRequest>> => {
      const info = (await t.provider.listModels()).find((m) => m.id === t.model);
      return { params: thinkingReplayParams(info?.parameters ?? []) };
    };

    it("declares valid parameters", async () => {
      expect(checkDeclaredParameters(t.plugin, await t.provider.listModels())).toEqual([]);
    });

    it("thinking replay", async (ctx) => {
      if (!t.expect.thinking) return ctx.skip();
      // at the top effort tier reasoning tokens count toward the output limit too: 1024 is not
      // enough (gpt-5-nano hits max_tokens on the second turn), so raise it
      const over = { ...(await thinkingOver()), maxOutputTokens: 8192 };
      const first = base({
        ...over,
        messages: [{ role: "user", content: [{ type: "text", text: THINKING_PROMPT }] }],
      });
      const { done } = await collect(t, first);
      expect(done.content.some((b) => b.type === "thinking")).toBe(true);
      const second = await collect(
        t,
        base({
          ...over,
          messages: [
            ...first.messages,
            { role: "assistant", content: done.content },
            { role: "user", content: [{ type: "text", text: "Now double that amount." }] },
          ],
        }),
      );
      expect(second.done.stopReason).toBe("end_turn");
    });

    /**
     * The caching cases' request: a long stable system prefix marked for caching; a `tag` makes
     * the prefix distinct from every other request's.
     */
    const cachingRequest = (over: Partial<SuiteRequest> = {}, tag = ""): SuiteRequest =>
      base({
        system: [
          {
            text: `Stable prefix${tag}. ${"Reference material. ".repeat(Math.ceil((t.cachePrefixTokens ?? 5000) / 4))}`,
            cache: true,
          },
        ],
        ...over,
      });

    it("declares a valid cache", async () => {
      const info = (await t.provider.listModels()).find((m) => m.id === t.model);
      expect(checkCacheDeclaration(info, t.expect.caching)).toBeNull();
    });

    it("caching", async (ctx) => {
      if (!t.expect.caching) return ctx.skip();
      const req = cachingRequest();
      await collect(t, req);
      const second = await collect(t, req);
      expect(second.done.usage.cacheReadTokens).toBeGreaterThan(0);
    });

    it("cache ttl options", async (ctx) => {
      const info = (await t.provider.listModels()).find((m) => m.id === t.model);
      const options = info?.cache?.ttlOptions ?? [];
      if (options.length === 0) return ctx.skip();
      // each option gets its own prefix (the ttl plus a nonce), so each request writes rather
      // than reading an entry an earlier request left; a plugin that drops cacheTtl then reports
      // the wrong tier
      const nonce = randomUUID();
      for (const cacheTtl of options) {
        const req = cachingRequest({ cacheTtl }, ` (ttl ${cacheTtl}, ${nonce})`);
        const { done } = await collect(t, req);
        expect(done.stopReason).toBe("end_turn");
        expect(validateCacheWriteByTtl(done.usage)).toBeNull();
        expect(checkCacheWriteTiers(done.usage, cacheTtl)).toBeNull();
      }
    });

    it("usage", async () => {
      const { done } = await collect(t, base());
      // inputTokens 只是未缓存部分：缓存命中时可能为 0，所以看三类输入之和
      const u = done.usage;
      expect(u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens).toBeGreaterThan(0);
      expect(u.outputTokens).toBeGreaterThan(0);
      expect(validateCacheWriteByTtl(u)).toBeNull();
    });

    it("mid-conversation system", async () => {
      const { done } = await collect(
        t,
        base({
          messages: [
            { role: "user", content: [{ type: "text", text: "Say hello." }] },
            { role: "assistant", content: [{ type: "text", text: "Hello." }] },
            { role: "system", content: "Reminder: keep answers under ten words." },
            { role: "user", content: [{ type: "text", text: "Say goodbye." }] },
          ],
        }),
      );
      expect(done.content.length).toBeGreaterThan(0);
    });

    /** The model's declared capabilities (null when it is not listed). */
    const caps = async (): Promise<ModelInfo["capabilities"] | null> => {
      const info = (await t.provider.listModels()).find((m) => m.id === t.model);
      return info?.capabilities ?? null;
    };
    const ask = (block: ContentBlock, question: string): SuiteRequest =>
      base({
        messages: [{ role: "user", content: [block, { type: "text", text: question }] }],
      });

    it("user message with image", async (ctx) => {
      if ((await caps())?.vision !== true) return ctx.skip();
      const s = MEDIA_SAMPLES.image;
      const { done } = await collect(
        t,
        ask(
          {
            type: "image",
            mediaType: s.mediaType,
            name: s.name,
            source: { kind: "base64", data: redPngBase64() },
          },
          "What is the color of this image? Answer with one word.",
        ),
      );
      expect(done.stopReason).toBe("end_turn");
      expect(textOf(done.content).toLowerCase()).toContain(s.answer);
    });

    it("user message with PDF document", async (ctx) => {
      if ((await caps())?.documents !== true) return ctx.skip();
      const s = MEDIA_SAMPLES.pdf;
      const { done } = await collect(
        t,
        ask(
          {
            type: "document",
            mediaType: s.mediaType,
            name: s.name,
            source: { kind: "base64", data: pdfBase64(s.word) },
          },
          "What single word is printed in this PDF? Answer with just the word.",
        ),
      );
      expect(done.stopReason).toBe("end_turn");
      expect(textOf(done.content).toUpperCase()).toContain(s.word);
    });

    it("user message with text document", async (ctx) => {
      if ((await caps())?.documents !== true) return ctx.skip();
      const s = MEDIA_SAMPLES.text;
      const { done } = await collect(
        t,
        ask(
          {
            type: "document",
            mediaType: s.mediaType,
            name: s.name,
            source: { kind: "base64", data: Buffer.from(s.content, "utf8").toString("base64") },
          },
          "What is the secret word in the attached file? Answer with just the word.",
        ),
      );
      expect(done.stopReason).toBe("end_turn");
      expect(textOf(done.content).toUpperCase()).toContain(s.word);
    });

    describe("embedding", () => {
      const inputs = ["alpha", "bravo", "charlie"];
      const run = async () => {
        const emb = t.expect.embedding;
        const provider = t.provider as ModelProvider;
        if (!emb || !provider.embed)
          throw new Error("the target declares embedding but has no embed");
        const models = await provider.listModels();
        const info = models.find((m) => m.id === emb.model)?.embedding;
        if (!info) throw new Error(`model ${emb.model} lists no embedding info`);
        if (!Number.isInteger(info.maxBatch) || info.maxBatch < 1) {
          throw new Error(`model ${emb.model} must list a positive integer embedding.maxBatch`);
        }
        const input = inputs.slice(0, Math.min(3, info.maxBatch));
        const req = { model: emb.model, input, dimensions: emb.dimensions };
        const embed = provider.embed.bind(provider);
        const res = await embed(req, { signal: new AbortController().signal });
        return { req, res, info, embed };
      };

      it("embeds a batch in order", async (ctx) => {
        if (!t.expect.embedding) return ctx.skip();
        const { req, res, embed } = await run();
        expect(res.vectors).toHaveLength(req.input.length);
        for (const v of res.vectors) expect(v).toHaveLength(t.expect.embedding.dimensions);
        expect(res.usage.inputTokens).toBeGreaterThanOrEqual(0);
        if (req.input.length === 1) return;

        // Compare with single inputs by distance to allow for rounding across batch sizes.
        for (const [index, text] of req.input.entries()) {
          const single = await embed(
            { ...req, input: [text] },
            { signal: new AbortController().signal },
          );
          expect(single.vectors).toHaveLength(1);
          const [reference] = single.vectors;
          if (!reference) throw new Error("missing single-input vector");
          expect(reference).toHaveLength(req.dimensions);
          const distances = res.vectors.map((vector) =>
            vector.reduce((sum, value, i) => sum + (value - (reference[i] ?? Number.NaN)) ** 2, 0),
          );
          expect(distances.indexOf(Math.min(...distances))).toBe(index);
        }
      });

      it("embed result passes validateEmbedResult", async (ctx) => {
        if (!t.expect.embedding) return ctx.skip();
        const { req, res, info } = await run();
        expect(validateEmbedResult(req, info, res)).toBeNull();
      });
    });

    describe("image generation", () => {
      const run = async (n: number) => {
        const img = t.expect.imageGeneration;
        const provider = t.provider as ModelProvider;
        if (!img || !provider.generateImage) {
          throw new Error("the target declares imageGeneration but has no generateImage");
        }
        const models = await provider.listModels();
        const info = models.find((m) => m.id === img.model)?.imageGeneration;
        if (!info) throw new Error(`model ${img.model} lists no imageGeneration`);
        const req = {
          model: img.model,
          prompt: "a small red square",
          size: info.defaultSize,
          n,
          params: {},
        };
        const res = await provider.generateImage(req, { signal: new AbortController().signal });
        return { req, res, info };
      };

      it("lists valid imageGeneration info", async (ctx) => {
        const img = t.expect.imageGeneration;
        if (!img) return ctx.skip();
        const models = await t.provider.listModels();
        const info = models.find((m) => m.id === img.model)?.imageGeneration;
        expect(isValidImageGenerationInfo(info)).toBe(true);
      });

      it("generates one image that passes validateImageGenerateResult", async (ctx) => {
        if (!t.expect.imageGeneration) return ctx.skip();
        const { req, res, info } = await run(1);
        expect(validateImageGenerateResult(req, info, res)).toBeNull();
      });

      // A model that returns one image per call declares maxImages 1; the kernel never asks it
      // for more, so the suite does not either.
      it("generates two images when the model allows it", async (ctx) => {
        const img = t.expect.imageGeneration;
        if (!img) return ctx.skip();
        const listed = (await t.provider.listModels()).find((m) => m.id === img.model);
        if ((listed?.imageGeneration?.maxImages ?? 0) < 2) return ctx.skip();
        const { req, res, info } = await run(2);
        expect(res.images).toHaveLength(2);
        expect(validateImageGenerateResult(req, info, res)).toBeNull();
      });
    });

    it("abort", async () => {
      const ac = new AbortController();
      const it = streamOf(t, base(), ac.signal)[Symbol.asyncIterator]();
      const firstEv = await it.next();
      expect(firstEv.done).toBe(false);
      ac.abort();
      let err: unknown;
      try {
        // 事件不再继续产出：中止后最多再得到已缓冲的事件，随后必须抛错而不是正常结束
        for (;;) {
          const r = await it.next();
          if (r.done) break;
          expect(r.value.type).not.toBe("message_complete");
        }
      } catch (e) {
        err = e;
      }
      expect(isModelError(err)).toBe(true);
      if (isModelError(err)) expect(err.kind).toBe("aborted");
    });
  });
}

export type IsolatedModelConformance = PackedModel &
  Omit<TargetCommon, "teardown"> & {
    /** Omit for a self-contained provider such as model-fake. */
    upstream?: ModelUpstream;
  };

/** Register the entire conformance suite on the real isolated tier. */
export function runModelProviderConformance(target: IsolatedModelConformance): void {
  describeModelProviderConformance(target.plugin, target);
}
