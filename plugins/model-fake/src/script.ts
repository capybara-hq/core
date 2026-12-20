import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";
import {
  type ContentBlock,
  type ImageGenerateRequest,
  type ImageSize,
  type ModelCacheInfo,
  type ModelCallOptions,
  ModelError,
  type ModelErrorKind,
  type ModelInfo,
  type ModelKind,
  type ModelParameter,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
  type StopReason,
} from "@capybara-hq/plugin-sdk";

/** 插件用到的 ctx.kv 子集。 */
export interface Kv {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, opts: { ttlSeconds: number }): Promise<void>;
}

/** 可被 signal 中止的等待；中止时 reject。 */
export type Sleep = (ms: number, signal: AbortSignal) => Promise<void>;

export interface FakeModelConfig {
  id: string;
  contextWindow?: number | undefined;
  streamIdleTimeoutMs?: number | undefined;
  /** 声明支持图片输入（默认 false：内核把图片换成文字占位）。 */
  vision?: boolean | undefined;
  /** 声明支持文档输入（默认 false）。 */
  documents?: boolean | undefined;
  /** What the model does (default chat). */
  kind?: ModelKind | undefined;
  publisher?: string | undefined;
  /** Embedding output dimensions (default [8, 16]); the first is the default. */
  dimensions?: number[] | undefined;
  /** Most inputs per embed call (default 4). */
  maxBatch?: number | undefined;
  /** Most images per generateImage call (image_generation models; default 4). */
  maxImages?: number | undefined;
  /** Most reference images per generateImage call (image_generation models; default 2). */
  maxReferenceImages?: number | undefined;
  /** The sizes of an image_generation model (default 1024x1024, 1536x1024, 1024x1536; the first is the default). */
  imageSizes?: ImageSize[] | undefined;
  /** Omit the cache declaration and count no cache tokens. */
  noCache?: boolean | undefined;
  /** The prompt cache the model declares (default {@link FAKE_CACHE}). */
  cache?:
    | (Omit<ModelCacheInfo, "defaultTtl" | "minTokens"> & {
        defaultTtl?: number | undefined;
        minTokens?: number | undefined;
      })
    | undefined;
}

/** The prompt cache model-fake declares by default (an Anthropic-like explicit cache). */
export const FAKE_CACHE: ModelCacheInfo = {
  mechanism: "explicit",
  ttlOptions: [300, 3600],
  defaultTtl: 300,
  ttlIsMinimum: false,
  refreshOnHit: true,
  ttlClock: "request_start",
  minTokens: 1,
  guaranteed: true,
};

/**
 * A valid 1x1 PNG, base64. `@capybara-hq/testing` exports `FAKE_PNG_BASE64` with the same value
 * (a test keeps them equal); plugins import no testing package, so the value lives here too.
 */
export const FAKE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";

/**
 * The PNG for image `index`: index 0 is the shared sample; the others carry a `tEXt` chunk
 * ("index\0<i>") before IEND, so each image has different bytes and stays a valid PNG.
 */
export function fakePng(index: number): string {
  if (index === 0) return FAKE_PNG_BASE64;
  const png = Buffer.from(FAKE_PNG_BASE64, "base64");
  const body = png.subarray(0, png.length - 12);
  const iend = png.subarray(png.length - 12);
  const type = Buffer.from("tEXt");
  const data = Buffer.from(`index\0${index}`, "latin1");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([type, data])));
  return Buffer.concat([body, length, type, data, crc, iend]).toString("base64");
}

// capybara:allow-module-state a read-only constant list (copied before use)
const IMAGE_SIZES: ImageSize[] = [
  { width: 1024, height: 1024 },
  { width: 1536, height: 1024 },
  { width: 1024, height: 1536 },
];

const CHUNK_CHARS = 4;
/** The default pause between chunks, so a caller can abort while the stream is in progress. */
const DEFAULT_CHUNK_DELAY_MS = 2;
/**
 * A standard text reply streams in at most this many chunks: a long reply (an echoed 100k-character
 * brief) grows its chunks instead of its chunk count, so its stream time stays bounded on a busy
 * machine. Replies up to 1024 characters keep 4-character chunks.
 */
const MAX_STD_CHUNKS = 256;

/** A standard text reply: small chunks with the default pause, at most MAX_STD_CHUNKS of them. */
function stdText(text: string): Plan {
  return {
    kind: "text",
    text,
    chunk: Math.max(CHUNK_CHARS, Math.ceil(text.length / MAX_STD_CHUNKS)),
    delayMs: DEFAULT_CHUNK_DELAY_MS,
  };
}

/**
 * The parameters every model declares: the three-step effort (recorded only; it does not change the
 * output), the output cap knob (the kernel lowers it to the window and the reply is cut there) and
 * the vendor parameter `model-fake.style` (`shout` upper-cases the reply), for tests and the demo
 * UI. None has a default: an unset one does not enter the request parameters.
 */
const parameters = (): ModelParameter[] => [
  {
    key: "effort",
    standard: "effort",
    schema: { type: "string", enum: ["low", "medium", "high"] },
    label: { zh: "思考深度", en: "Effort" },
    description: {
      zh: "假模型只记录该值，不影响输出",
      en: "Recorded only; the fake model's output does not change",
    },
  },
  {
    key: "maxOutputTokens",
    standard: "maxOutputTokens",
    schema: { type: "integer", minimum: 1 },
    label: { zh: "输出上限", en: "Max output tokens" },
    description: {
      zh: "每次回复的最大 token 数；上下文窗口余量更小时内核会再收紧",
      en: "Maximum tokens per reply; the kernel lowers it when the window leaves less room",
    },
  },
  {
    key: "model-fake.style",
    schema: { type: "string", enum: ["plain", "shout"] },
    label: { zh: "回复风格", en: "Reply style" },
    description: { zh: "shout 时回复全部转大写", en: "shout upper-cases the whole reply" },
  },
];
function isErrorKind(kind: string): kind is ModelErrorKind {
  const kinds: readonly ModelErrorKind[] = [
    "rate_limited",
    "overloaded",
    "server",
    "timeout",
    "network",
    "auth",
    "invalid_request",
    "context_overflow",
    "aborted",
  ];
  return (kinds as readonly string[]).includes(kind);
}

/** 用 AbortSignal.timeout 做单次请求内的本地等待：到点或被调用方中止即返回，中止时抛 aborted。 */
const defaultSleep: Sleep = async (ms, signal) => {
  const timeout = AbortSignal.timeout(ms);
  await new Promise<void>((resolve) => {
    if (signal.aborted || timeout.aborted) return resolve();
    const done = () => {
      signal.removeEventListener("abort", done);
      timeout.removeEventListener("abort", done);
      resolve();
    };
    signal.addEventListener("abort", done);
    timeout.addEventListener("abort", done);
  });
  if (signal.aborted) throw new ModelError("aborted", "Request aborted");
};

const tokens = (chars: number): number => Math.ceil(chars / 4);

function abortError(): ModelError {
  return new ModelError("aborted", "Request aborted");
}

function waitForAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) return reject(abortError());
    signal.addEventListener("abort", () => reject(abortError()), { once: true });
  });
}

function inputChars(req: ModelRequest): number {
  let n = 0;
  for (const s of req.system) n += s.text.length;
  for (const m of req.messages) {
    if (m.role === "system") {
      n += m.content.length;
      continue;
    }
    for (const b of m.content) {
      if (b.type === "text" || b.type === "thinking") n += b.text.length;
      else if (b.type === "tool_result") n += b.content.length;
      else if (b.type === "tool_call") n += b.name.length + JSON.stringify(b.input ?? null).length;
      // image / document 不计入（媒体映射见 M5 T4）
    }
  }
  return n;
}

/** 最后一条 user 消息里的媒体块：`<类型> <mediaType> <解码后字节数> bytes[ <name>]`，以 `; ` 连接。 */
function mediaSummary(req: ModelRequest): string {
  for (let i = req.messages.length - 1; i >= 0; i--) {
    const m = req.messages[i];
    if (m?.role !== "user") continue;
    const parts: string[] = [];
    for (const b of m.content) {
      if (b.type !== "image" && b.type !== "document") continue;
      const size =
        b.source.kind === "base64" ? `${Buffer.from(b.source.data, "base64").length} bytes` : "ref";
      parts.push(`${b.type} ${b.mediaType} ${size}${b.name !== undefined ? ` ${b.name}` : ""}`);
    }
    return parts.length > 0 ? parts.join("; ") : "none";
  }
  return "none";
}

/**
 * The kernel's sender line (run context spec §4): a separate first text block `From <name>` or
 * `From <name> (<role>)` before the message's own blocks. Scripts read the message without it.
 */
const SENDER_LINE = /^From [^\n]+$/;

/** The text of every user message in order (sender line stripped, tool results skipped). */
function userTexts(req: ModelRequest): string[] {
  const out: string[] = [];
  for (const m of req.messages) {
    if (m.role !== "user") continue;
    const first = m.content[0];
    const blocks =
      m.content.length > 1 && first?.type === "text" && SENDER_LINE.test(first.text)
        ? m.content.slice(1)
        : m.content;
    out.push(blocks.map((b) => (b.type === "text" ? b.text : "")).join(""));
  }
  return out;
}

/** 最后一条 user 消息：文本，以及它是否带 tool_result。 */
function lastUser(req: ModelRequest): { text: string; hasToolResult: boolean; result: string } {
  for (let i = req.messages.length - 1; i >= 0; i--) {
    const m = req.messages[i];
    if (m?.role !== "user") continue;
    let text = "";
    let result = "";
    let hasToolResult = false;
    const first = m.content[0];
    const blocks =
      m.content.length > 1 && first?.type === "text" && SENDER_LINE.test(first.text)
        ? m.content.slice(1)
        : m.content;
    for (const b of blocks) {
      if (b.type === "text") text += b.text;
      else if (b.type === "tool_result") {
        hasToolResult = true;
        result += b.content;
      }
    }
    return { text, hasToolResult, result };
  }
  return { text: "", hasToolResult: false, result: "" };
}

type Plan =
  | { kind: "text"; text: string; chunk: number; delayMs: number; failAfter?: ModelError }
  | {
      kind: "tool";
      name: string;
      input: unknown;
      more?: { name: string; input: unknown }[];
      /** `slowtool:`: wait this long before the call (a message can arrive while it streams). */
      delayMs?: number;
      /** `streamtool:`: wait this long between the fragments of the streamed input. */
      streamMs?: number;
      /** `compact-tool:`: called even under `toolChoice: "none"` (a model that ignores it). */
      ignoresToolChoice?: true;
    }
  | { kind: "stall" }
  | { kind: "fail"; error: ModelError };

/**
 * `toolChoice: "none"`：不得调用工具——工具调用计划改为说明文本（脚本指令）或按无工具回复（默认的「只有一个工具时调用它」）。
 */
function plan(req: ModelRequest): Plan {
  const p = scripted(req);
  if (p.kind !== "tool" || req.toolChoice !== "none" || p.ignoresToolChoice) return p;
  const { text } = lastUser(req);
  const t = text.startsWith("tool:")
    ? `Tool calls are disabled; would call ${p.name}.`
    : `You said: ${text}`;
  return stdText(t);
}

function scripted(req: ModelRequest): Plan {
  const { text, hasToolResult, result } = lastUser(req);

  // The prompt suggestion call: its instruction is the last user message, so the script lines are
  // read from the earlier ones. `suggest-fail:<kind>` fails the call, `suggest:<text>` is the exact
  // reply (`suggest:tool:<name>:<json>` makes a tool call), else `Suggestion: <earliest user text>`.
  if (req.purpose === "suggestion") {
    const earlier = userTexts(req).slice(0, -1);
    const failLine = earlier.find((t) => t.startsWith("suggest-fail:"));
    if (failLine !== undefined) {
      const kind = failLine.slice("suggest-fail:".length).trim();
      return {
        kind: "fail",
        error: isErrorKind(kind)
          ? new ModelError(kind, `Scripted ${kind} failure`)
          : new ModelError("invalid_request", `Unknown failure kind "${kind}"`),
      };
    }
    const line = earlier.find((t) => t.startsWith("suggest:"));
    if (line !== undefined) {
      const reply = line.slice("suggest:".length);
      if (reply.startsWith("tool:")) {
        const { purpose: _purpose, ...rest } = req;
        return scripted({
          ...rest,
          messages: [{ role: "user", content: [{ type: "text", text: reply }] }],
        });
      }
      return stdText(reply);
    }
    return stdText(`Suggestion: ${(userTexts(req)[0] ?? "").slice(0, 40)}`);
  }
  // The summary call. Directives are user messages of their own, so they act only on the
  // in-context form (the conversation's own messages); the transcript form wraps every message in
  // one `<transcript>` text. `compact-fail:<kind>` fails the call, `compact-tool:<name>:<json>`
  // calls a tool even under `toolChoice: "none"`, `compact-cutoff:once` answers past the output
  // cap (`max_tokens`) unless the last user message carries the kernel's retry note (it names the
  // output token limit), `compact-cutoff:always` does so every time.
  if (req.purpose === "compaction") {
    const lines = userTexts(req);
    const failLine = lines.find((t) => t.startsWith("compact-fail:"));
    if (failLine !== undefined) {
      const kind = failLine.slice("compact-fail:".length).trim();
      return {
        kind: "fail",
        error: isErrorKind(kind)
          ? new ModelError(kind, `Scripted ${kind} failure`)
          : new ModelError("invalid_request", `Unknown failure kind "${kind}"`),
      };
    }
    for (const line of lines) {
      const call = /^compact-tool:([^:]+):([\s\S]*)$/.exec(line);
      if (!call) continue;
      try {
        return {
          kind: "tool",
          name: call[1] as string,
          input: JSON.parse(call[2] as string),
          ignoresToolChoice: true,
        };
      } catch {
        return {
          kind: "fail",
          error: new ModelError("invalid_request", "compact-tool directive carries invalid JSON"),
        };
      }
    }
    const cutoff = lines.find((t) => t.startsWith("compact-cutoff:"));
    if (cutoff !== undefined) {
      const always = cutoff.slice("compact-cutoff:".length).trim() === "always";
      if (always || !text.includes("output token limit")) {
        // one character past the cap the stream cuts at (maxOutputTokens * 4)
        return {
          kind: "text",
          text: "x".repeat(req.maxOutputTokens * 4 + 1),
          chunk: 1024,
          delayMs: 0,
        };
      }
    }
    return stdText(`Summary: ${text.slice(0, 200)}`);
  }
  if (text.startsWith("echo:")) return stdText(text.slice(5));
  // media:：回显收到的媒体块（类型、mediaType、字节数），供 e2e 核对模型确实收到了字节
  if (text.startsWith("media:")) return stdText(`Media: ${mediaSummary(req)}`);
  const slow = /^slow:(\d+):([\s\S]*)$/.exec(text);
  if (slow) {
    return { kind: "text", text: slow[2] as string, chunk: CHUNK_CHARS, delayMs: Number(slow[1]) };
  }
  const slowFail = /^slowfail:(\d+):([\s\S]*)$/.exec(text);
  if (slowFail) {
    return {
      kind: "text",
      text: slowFail[2] as string,
      chunk: CHUNK_CHARS,
      delayMs: Number(slowFail[1]),
      failAfter: new ModelError("invalid_request", "Scripted failure after streaming"),
    };
  }
  if (text === "stall") return { kind: "stall" };
  if (text.startsWith("fail:")) {
    const kind = text.slice(5).trim();
    if (!isErrorKind(kind)) {
      return {
        kind: "fail",
        error: new ModelError("invalid_request", `Unknown failure kind "${kind}"`),
      };
    }
    return {
      kind: "fail",
      error: new ModelError(kind, `Scripted ${kind} failure`),
    };
  }
  // `tools:[{"name":…,"input":…},…]`: several calls in one assistant message
  const multi = /^tools:(\[[\s\S]*\])$/.exec(text);
  if (multi) {
    try {
      const calls = JSON.parse(multi[1] as string) as { name: string; input: unknown }[];
      const [first, ...more] = calls;
      if (first === undefined) throw new Error("empty");
      return { kind: "tool", name: first.name, input: first.input, more };
    } catch {
      return {
        kind: "fail",
        error: new ModelError("invalid_request", "tools directive carries invalid JSON"),
      };
    }
  }
  // `slowtool:<ms>:<name>:<json>`: the tool call after a wait (the step is still streaming)
  const slowTool = /^slowtool:(\d+):([^:]+):([\s\S]*)$/.exec(text);
  if (slowTool) {
    try {
      return {
        kind: "tool",
        name: slowTool[2] as string,
        input: JSON.parse(slowTool[3] as string),
        delayMs: Number(slowTool[1]),
      };
    } catch {
      return {
        kind: "fail",
        error: new ModelError("invalid_request", "slowtool directive carries invalid JSON"),
      };
    }
  }
  // `streamtool:<ms>:<name>:<json>`: the input streams in fragments, <ms> apart
  const streamTool = /^streamtool:(\d+):([^:]+):([\s\S]*)$/.exec(text);
  if (streamTool) {
    try {
      return {
        kind: "tool",
        name: streamTool[2] as string,
        input: JSON.parse(streamTool[3] as string),
        streamMs: Number(streamTool[1]),
      };
    } catch {
      return {
        kind: "fail",
        error: new ModelError("invalid_request", "streamtool directive carries invalid JSON"),
      };
    }
  }
  const tool = /^tool:([^:]+):([\s\S]*)$/.exec(text);
  if (tool) {
    try {
      return { kind: "tool", name: tool[1] as string, input: JSON.parse(tool[2] as string) };
    } catch {
      return {
        kind: "fail",
        error: new ModelError("invalid_request", "tool directive carries invalid JSON"),
      };
    }
  }
  const long = /^long:(\d+)$/.exec(text);
  if (long) {
    const words = Array.from({ length: Number(long[1]) }, (_, i) => `word${i + 1}`);
    return { kind: "text", text: words.join(" "), chunk: 64, delayMs: 0 };
  }
  if (hasToolResult) return stdText(`Tool result: ${result}`);
  // a request offering exactly one tool, with no script directive: call it with an empty input
  // (the conformance suite's tool round trip). Agents have every tool by default (tools default-on
  // spec), so with several tools an ordinary message gets an ordinary reply.
  const only = req.tools.length === 1 ? req.tools[0] : undefined;
  if (only !== undefined) return { kind: "tool", name: only.name, input: {} };
  return stdText(`You said: ${text}`);
}

/** A deterministic vector of `dim` values in [-1, 1], seeded by the sha256 of the text. */
function embedVector(text: string, dim: number): number[] {
  const out: number[] = [];
  for (let block = 0; out.length < dim; block++) {
    const h = createHash("sha256").update(`${block}:${text}`).digest();
    for (let i = 0; i + 1 < h.length && out.length < dim; i += 2) {
      out.push((h.readUInt16BE(i) / 65535) * 2 - 1);
    }
  }
  return out;
}

export interface FakeProviderOptions {
  kv: Kv;
  models?: readonly FakeModelConfig[];
  /** Reads the models of a per-call config (`opts.config`); undefined keeps the setup models. */
  modelsOf?: (config: unknown) => readonly FakeModelConfig[] | undefined;
  /** 测试注入；默认用可中止的 node:timers/promises 等待（单次请求内的本地等待，不是共享状态）。 */
  sleep?: Sleep;
}

export function createFakeProvider(opts: FakeProviderOptions): ModelProvider {
  const sleep = opts.sleep ?? defaultSleep;
  const ERROR_KINDS: readonly string[] = [
    "rate_limited",
    "overloaded",
    "server",
    "timeout",
    "network",
    "auth",
    "invalid_request",
    "context_overflow",
    "aborted",
    "refusal",
  ] satisfies ModelErrorKind[];
  function cacheOf(c: FakeModelConfig["cache"]): ModelCacheInfo {
    if (c === undefined) return structuredClone(FAKE_CACHE);
    const { defaultTtl, minTokens, ...rest } = structuredClone(c);
    return {
      ...rest,
      ...(defaultTtl !== undefined ? { defaultTtl } : {}),
      ...(minTokens !== undefined ? { minTokens } : {}),
    };
  }
  function infosOf(models: readonly FakeModelConfig[] | undefined): ModelInfo[] {
    const configured = models !== undefined && models.length > 0 ? models : [{ id: "fake-1" }];
    return configured.map((m) => {
      const embedding = m.kind === "embedding";
      const dims = m.dimensions ?? [8, 16];
      return {
        id: m.id,
        displayName: m.id,
        ...(m.kind !== undefined ? { kind: m.kind } : {}),
        ...(m.publisher !== undefined ? { publisher: m.publisher } : {}),
        ...(embedding
          ? {
              embedding: {
                dimensions: dims,
                defaultDimensions: m.dimensions?.[0] ?? 8,
                maxInputTokens: 512,
                maxBatch: m.maxBatch ?? 4,
              },
            }
          : {}),
        ...(m.kind === "image_generation"
          ? {
              imageGeneration: {
                sizes: (m.imageSizes ?? IMAGE_SIZES).map((z) => ({ ...z })),
                defaultSize: { ...(m.imageSizes ?? IMAGE_SIZES)[0] } as ImageSize,
                maxImages: m.maxImages ?? 4,
                maxReferenceImages: m.maxReferenceImages ?? 2,
                outputMediaTypes: ["image/png" as const],
              },
            }
          : {}),
        ...(!m.noCache ? { cache: cacheOf(m.cache) } : {}),
        contextWindow: m.contextWindow ?? 32000,
        maxOutputTokens: 4096,
        capabilities: {
          tools: true,
          vision: m.vision ?? false,
          documents: m.documents ?? false,
          reasoning: false,
          midConversationSystem: true,
        },
        ...(m.streamIdleTimeoutMs !== undefined
          ? { streamIdleTimeoutMs: m.streamIdleTimeoutMs }
          : {}),
        parameters: parameters(),
      };
    });
  }
  const setupInfos = infosOf(opts.models);
  /** The models for one call: the per-call config's list when present, else the setup list. */
  function infosFor(call: ModelCallOptions | undefined): ModelInfo[] {
    if (call?.config === undefined || opts.modelsOf === undefined) return setupInfos;
    const models = opts.modelsOf(call.config);
    return models === undefined ? setupInfos : infosOf(models);
  }

  /**
   * Cacheable system prefix: the first appearance counts as a cache write, a repeat as a cache read
   * (hit records live in kv for the request's tier: `req.cacheTtl ?? defaultTtl` seconds; a hit
   * re-sets the record with that TTL when the model declares `refreshOnHit`; a model without a
   * cache counts nothing). A model with no `ttlOptions` and no `defaultTtl` ignores `cacheTtl`,
   * reports no tier (`ttl` null) and keeps its records for 300 seconds.
   * `cachedChars` is the prefix length in characters, deducted from inputTokens (inputTokens counts
   * only the uncached part).
   */
  async function cacheUsage(
    req: ModelRequest,
    call: ModelCallOptions | undefined,
  ): Promise<{ read: number; write: number; cachedChars: number; ttl: number | null }> {
    const info = infosFor(call).find((i) => i.id === req.model);
    const none = { read: 0, write: 0, cachedChars: 0, ttl: null };
    if (info?.cache === undefined || info.cache.mechanism === "none") return none;
    const hasOptions = info.cache.ttlOptions.length > 0;
    // the tier reported in cacheWriteByTtl; null when the model declares no lifetime at all
    const tier = (hasOptions ? req.cacheTtl : undefined) ?? info.cache.defaultTtl ?? null;
    const storeTtl = tier ?? 300;
    const cached = req.system.filter((s) => s.cache).map((s) => s.text);
    const prefix = cached.join("\n");
    if (prefix === "") return none;
    const key = `model-fake:prefix:${createHash("sha256").update(prefix).digest("hex")}`;
    const cachedChars = cached.reduce((n, t) => n + t.length, 0);
    if ((await opts.kv.get(key)) !== null) {
      if (info.cache.refreshOnHit) {
        await opts.kv.set(key, String(cachedChars), { ttlSeconds: storeTtl });
      }
      return { read: tokens(cachedChars), write: 0, cachedChars, ttl: tier };
    }
    await opts.kv.set(key, String(cachedChars), { ttlSeconds: storeTtl });
    return { read: 0, write: tokens(cachedChars), cachedChars, ttl: tier };
  }

  return {
    async listModels(call) {
      return infosFor(call).map((i) => structuredClone(i));
    },

    async embed(req, call) {
      if (call.signal.aborted) throw abortError();
      const info = infosFor(call).find((i) => i.id === req.model && i.kind === "embedding");
      if (info?.embedding === undefined) {
        throw new ModelError("invalid_request", `Unknown embedding model "${req.model}"`);
      }
      const failure = /^fail:(\w+)/.exec(req.input[0] ?? "");
      if (failure && ERROR_KINDS.includes(failure[1] as string)) {
        throw new ModelError(failure[1] as ModelErrorKind, `scripted failure: ${failure[1]}`);
      }
      const dim = req.dimensions ?? info.embedding.defaultDimensions;
      if (!info.embedding.dimensions.includes(dim)) {
        throw new ModelError("invalid_request", `Unsupported dimensions ${dim}`);
      }
      if (req.input.length > info.embedding.maxBatch) {
        throw new ModelError("invalid_request", "Too many inputs in one embed call");
      }
      return {
        vectors: req.input.map((t) => embedVector(t, dim)),
        usage: { inputTokens: req.input.reduce((n, t) => n + Math.ceil(t.length / 4), 0) },
      };
    },

    async generateImage(req: ImageGenerateRequest, call) {
      const { signal } = call;
      if (signal.aborted) throw abortError();
      const info = infosFor(call).find(
        (i) => i.id === req.model && i.kind === "image_generation",
      )?.imageGeneration;
      if (info === undefined) {
        throw new ModelError("invalid_request", `Unknown image model "${req.model}"`);
      }
      if (!info.sizes.some((z) => z.width === req.size.width && z.height === req.size.height)) {
        throw new ModelError("invalid_request", "Unsupported image size");
      }
      if (!Number.isInteger(req.n) || req.n < 1 || req.n > info.maxImages) {
        throw new ModelError("invalid_request", "Unsupported image count");
      }
      if ((req.referenceImages?.length ?? 0) > info.maxReferenceImages) {
        throw new ModelError("invalid_request", "Too many reference images");
      }
      const [word, arg] = req.prompt.trim().split(/\s+/);
      if (word === "refuse") throw new ModelError("refusal", "Scripted refusal");
      if (word === "stall") return await waitForAbort(signal);
      if (word === "fail") {
        const kind =
          arg !== undefined && ERROR_KINDS.includes(arg) ? (arg as ModelErrorKind) : "server";
        throw new ModelError(kind, `scripted failure: ${kind}`);
      }
      const count = word === "short" ? req.n - 1 : req.n;
      return {
        images: Array.from({ length: count }, (_, i) => ({
          mediaType: "image/png" as const,
          data: word === "url" ? "https://example.invalid/x.png" : fakePng(i),
        })),
        revisedPrompt: `revised: ${req.prompt}`,
        usage: {
          inputTokens: tokens(req.prompt.length),
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputImages: req.n,
        },
      };
    },

    async *stream(req, call): AsyncGenerator<ModelStreamEvent> {
      const { signal } = call;
      if (!infosFor(call).some((i) => i.id === req.model && (i.kind ?? "chat") === "chat")) {
        throw new ModelError("invalid_request", `Unknown model "${req.model}"`);
      }
      if (signal.aborted) throw abortError();
      const p = plan(req);
      if (p.kind === "fail") throw p.error;
      if (p.kind === "stall") return await waitForAbort(signal);

      const cache = await cacheUsage(req, call);
      const usage = (outChars: number) => ({
        inputTokens: tokens(inputChars(req) - cache.cachedChars),
        outputTokens: tokens(outChars),
        cacheReadTokens: cache.read,
        cacheWriteTokens: cache.write,
        ...(cache.write > 0 && cache.ttl !== null
          ? { cacheWriteByTtl: [{ ttl: cache.ttl, tokens: cache.write }] }
          : {}),
      });

      if (p.kind === "tool") {
        if (p.delayMs !== undefined && p.delayMs > 0) await sleep(p.delayMs, signal);
        const calls = [{ name: p.name, input: p.input }, ...(p.more ?? [])];
        const content: ContentBlock[] = calls.map((c, i) => ({
          type: "tool_call",
          id: `call_${createHash("sha256")
            .update(
              `${req.messages.length}:${i === 0 ? "" : `${i}:`}${c.name}:${JSON.stringify(c.input)}`,
            )
            .digest("hex")
            .slice(0, 12)}`,
          name: c.name,
          input: c.input,
        }));
        for (const c of content) {
          if (c.type !== "tool_call") continue;
          yield { type: "tool_call_start", id: c.id, name: c.name };
          const json = JSON.stringify(c.input ?? null);
          for (let i = 0; i < json.length; i += CHUNK_CHARS) {
            if (i > 0 && p.streamMs !== undefined && p.streamMs > 0)
              await sleep(p.streamMs, signal);
            if (signal.aborted) throw abortError();
            yield { type: "tool_call_delta", id: c.id, input: json.slice(i, i + CHUNK_CHARS) };
          }
        }
        yield {
          type: "message_complete",
          content,
          stopReason: "tool_use",
          usage: usage(
            calls.reduce((n, c) => n + c.name.length + JSON.stringify(c.input ?? null).length, 0),
          ),
        };
        return;
      }

      let text = req.params["model-fake.style"] === "shout" ? p.text.toUpperCase() : p.text;
      let stopReason: StopReason = "end_turn";
      if (text.length > req.maxOutputTokens * 4) {
        text = text.slice(0, req.maxOutputTokens * 4);
        stopReason = "max_tokens";
      }
      for (let i = 0; i < text.length; i += p.chunk) {
        if (i > 0 && p.delayMs > 0) await sleep(p.delayMs, signal);
        if (signal.aborted) throw abortError();
        yield { type: "text_delta", text: text.slice(i, i + p.chunk) };
      }
      if (p.failAfter) {
        // slowfail：输出完文本后再停一下，然后失败（不产生 message_complete）
        if (p.delayMs > 0) await sleep(p.delayMs, signal);
        throw p.failAfter;
      }
      if (signal.aborted) throw abortError();
      yield {
        type: "message_complete",
        content: text === "" ? [] : [{ type: "text", text }],
        stopReason,
        usage: usage(text.length),
      };
    },
  };
}
