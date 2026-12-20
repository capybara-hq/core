import {
  isModelError,
  MODEL_PROVIDER_EXTENSION_POINT_V2,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
} from "@capybara-hq/plugin-sdk";
import { FAKE_PNG_BASE64 } from "@capybara-hq/testing";
import { describe, expect, it, vi } from "vitest";
import plugin from "../src/index.js";
import {
  createFakeProvider,
  FAKE_CACHE,
  FAKE_PNG_BASE64 as FAKE_PNG_BASE64_LOCAL,
  type Kv,
  type Sleep,
} from "../src/script.js";

function memKv(): Kv & { store: Map<string, string>; ttls: number[] } {
  const store = new Map<string, string>();
  const ttls: number[] = [];
  return {
    store,
    ttls,
    get: async (k) => store.get(k) ?? null,
    set: async (k, v, o) => {
      ttls.push(o.ttlSeconds);
      store.set(k, v);
    },
  };
}

const req = (text: string, over: Partial<ModelRequest> = {}): ModelRequest => ({
  model: "fake-1",
  system: [{ text: "sys", cache: true }],
  messages: [{ role: "user", content: [{ type: "text", text }] }],
  tools: [],
  maxOutputTokens: 1024,
  params: {},
  ...over,
});

async function run(
  p: ModelProvider,
  r: ModelRequest,
  signal = new AbortController().signal,
): Promise<ModelStreamEvent[]> {
  const out: ModelStreamEvent[] = [];
  for await (const ev of p.stream(r, { signal })) out.push(ev);
  return out;
}
const complete = (evs: ModelStreamEvent[]) => {
  const c = evs.at(-1);
  if (c?.type !== "message_complete") throw new Error("no complete");
  return c;
};
const noSleep: Sleep = async () => {};
const mk = (sleep: Sleep = noSleep) => createFakeProvider({ kv: memKv(), sleep });

describe("model-fake", () => {
  it("lists the default model", async () => {
    const [m] = await mk().listModels();
    expect(m).toMatchObject({ id: "fake-1", contextWindow: 32000 });
    expect(m?.capabilities).toMatchObject({
      tools: true,
      vision: false,
      reasoning: false,
    });
  });

  it("provides model-provider@2", () => {
    expect(plugin.provides).toEqual([MODEL_PROVIDER_EXTENSION_POINT_V2]);
  });

  it("declares effort (three tiers), the maxOutputTokens knob and model-fake.style; no capabilities.effort", async () => {
    const [m] = await mk().listModels();
    expect(m?.capabilities).not.toHaveProperty("effort");
    expect(m?.parameters).toEqual([
      {
        key: "effort",
        standard: "effort",
        schema: { type: "string", enum: ["low", "medium", "high"] },
        label: { zh: "思考深度", en: "Effort" },
        description: expect.any(Object),
      },
      {
        key: "maxOutputTokens",
        standard: "maxOutputTokens",
        schema: { type: "integer", minimum: 1 },
        label: { zh: "输出上限", en: "Max output tokens" },
        description: expect.any(Object),
      },
      {
        key: "model-fake.style",
        schema: { type: "string", enum: ["plain", "shout"] },
        label: { zh: "回复风格", en: "Reply style" },
        description: expect.any(Object),
      },
    ]);
  });

  it("model-fake.style: shout upper-cases the reply (deltas and final content); plain leaves it", async () => {
    const evs = await run(
      mk(),
      req("echo:Hello there", { params: { "model-fake.style": "shout" } }),
    );
    const deltas = evs.flatMap((e) => (e.type === "text_delta" ? [e.text] : []));
    expect(deltas.join("")).toBe("HELLO THERE");
    expect(complete(evs).content).toEqual([{ type: "text", text: "HELLO THERE" }]);
    const plain = await run(mk(), req("echo:Hello", { params: { "model-fake.style": "plain" } }));
    expect(complete(plain).content).toEqual([{ type: "text", text: "Hello" }]);
  });

  it("echo streams 4-char chunks", async () => {
    const evs = await run(mk(), req("echo:abcdefghij"));
    const deltas = evs.flatMap((e) => (e.type === "text_delta" ? [e.text] : []));
    expect(deltas).toEqual(["abcd", "efgh", "ij"]);
    expect(complete(evs).content).toEqual([{ type: "text", text: "abcdefghij" }]);
    expect(complete(evs).stopReason).toBe("end_turn");
  });

  it("a long echo streams in at most 256 chunks, so its stream time stays bounded", async () => {
    // under the request's output cap (1024 tokens, 4096 characters)
    const long = "x".repeat(4_000);
    const evs = await run(mk(), req(`echo:${long}`));
    const deltas = evs.flatMap((e) => (e.type === "text_delta" ? [e.text] : []));
    expect(deltas.length).toBeLessThanOrEqual(256);
    expect(deltas[0]).toHaveLength(Math.ceil(4_000 / 256));
    expect(deltas.join("")).toBe(long);
    // up to 1024 characters the chunks stay 4 characters long
    const edge = await run(mk(), req(`echo:${"y".repeat(1024)}`));
    expect(edge.filter((e) => e.type === "text_delta")).toHaveLength(256);
  });

  it("default reply", async () => {
    const evs = await run(mk(), req("hi"));
    expect(complete(evs).content).toEqual([{ type: "text", text: "You said: hi" }]);
  });

  it("slow waits <ms> between chunks", async () => {
    const waits: number[] = [];
    const evs = await run(
      mk(async (ms) => {
        waits.push(ms);
      }),
      req("slow:250:abcdefgh"),
    );
    expect(waits).toEqual([250]);
    expect(complete(evs).content).toEqual([{ type: "text", text: "abcdefgh" }]);
  });

  it("slowtool:<ms>:<name>:<json> waits <ms>, then calls the tool", async () => {
    const waits: number[] = [];
    const evs = await run(
      mk(async (ms) => {
        waits.push(ms);
      }),
      req('slowtool:300:Lookup:{"q":"x"}'),
    );
    expect(waits).toEqual([300]);
    expect(complete(evs).stopReason).toBe("tool_use");
    expect(complete(evs).content).toMatchObject([
      { type: "tool_call", name: "Lookup", input: { q: "x" } },
    ]);
  });

  it("slowfail:<ms>:<text> streams the text, then fails without completing (non-retryable)", async () => {
    const waits: number[] = [];
    const seen: string[] = [];
    const provider = mk(async (ms) => {
      waits.push(ms);
    });
    const err = await (async () => {
      for await (const e of provider.stream(req("slowfail:300:abcdefgh"), {
        signal: new AbortController().signal,
      })) {
        if (e.type === "text_delta") seen.push(e.text);
        if (e.type === "message_complete") throw new Error("must not complete");
      }
    })().catch((e: unknown) => e);
    expect(seen).toEqual(["abcd", "efgh"]);
    expect(waits).toEqual([300, 300]);
    expect(isModelError(err) && err.kind).toBe("invalid_request");
    expect(isModelError(err) && err.retryable).toBe(false);
  });

  it("stall emits nothing until abort", async () => {
    const ac = new AbortController();
    const p = run(mk(), req("stall"), ac.signal);
    queueMicrotask(() => ac.abort());
    const err = await p.catch((e: unknown) => e);
    expect(isModelError(err) && err.kind).toBe("aborted");
  });

  it("fail:<kind> throws ModelError", async () => {
    const err = await run(mk(), req("fail:rate_limited")).catch((e: unknown) => e);
    expect(isModelError(err)).toBe(true);
    if (isModelError(err)) {
      expect(err.kind).toBe("rate_limited");
      expect(err.retryable).toBe(true);
    }
    const e2 = await run(mk(), req("fail:auth")).catch((e: unknown) => e);
    expect(isModelError(e2) && e2.retryable).toBe(false);
  });

  it("tool emits a tool_call", async () => {
    const evs = await run(mk(), req('tool:get_weather:{"city":"Paris"}'));
    const c = complete(evs);
    expect(c.stopReason).toBe("tool_use");
    expect(c.content[0]).toMatchObject({
      type: "tool_call",
      name: "get_weather",
      input: { city: "Paris" },
    });
  });

  it("tools:[…] emits several tool_calls in one message, in order, with distinct ids", async () => {
    const calls = [
      { name: "get_weather", input: { city: "Paris" } },
      { name: "get_weather", input: { city: "Paris" } },
      { name: "get_time", input: {} },
    ];
    const c = complete(await run(mk(), req(`tools:${JSON.stringify(calls)}`)));
    expect(c.stopReason).toBe("tool_use");
    const blocks = c.content.filter((b) => b.type === "tool_call");
    expect(blocks.map((b) => [b.name, b.input])).toEqual(calls.map((x) => [x.name, x.input]));
    expect(new Set(blocks.map((b) => b.id)).size).toBe(3);
    // the first call's id is what a single tool: directive gives (existing scripts do not drift)
    const single = complete(await run(mk(), req('tool:get_weather:{"city":"Paris"}')));
    const one = single.content[0];
    expect(one?.type === "tool_call" && blocks[0]?.id === one.id).toBe(true);
  });

  it("tools:[…] with invalid JSON or an empty list fails with invalid_request", async () => {
    for (const text of ["tools:[not json]", "tools:[]"]) {
      const err = await run(mk(), req(text)).catch((e: unknown) => e);
      expect(isModelError(err) && err.kind).toBe("invalid_request");
    }
  });

  it("toolChoice none: never emits a tool call (tool directive and default tool call become text)", async () => {
    const tools = [{ name: "get_weather", description: "d", inputSchema: { type: "object" } }];
    const directive = complete(
      await run(mk(), req('tool:get_weather:{"city":"Paris"}', { tools, toolChoice: "none" })),
    );
    expect(directive.stopReason).toBe("end_turn");
    expect(directive.content.every((b) => b.type === "text")).toBe(true);
    const plain = complete(await run(mk(), req("hello", { tools, toolChoice: "none" })));
    expect(plain.stopReason).toBe("end_turn");
    expect(plain.content).toEqual([{ type: "text", text: "You said: hello" }]);
    // auto / absent: a single offered tool is called as usual
    const auto = complete(await run(mk(), req("hello", { tools, toolChoice: "auto" })));
    expect(auto.stopReason).toBe("tool_use");
  });

  it("an ordinary message with several tools offered gets an ordinary reply", async () => {
    const tools = [
      { name: "a", description: "d", inputSchema: { type: "object" } },
      { name: "b", description: "d", inputSchema: { type: "object" } },
    ];
    const c = complete(await run(mk(), req("hello", { tools })));
    expect(c.stopReason).toBe("end_turn");
    expect(c.content).toEqual([{ type: "text", text: "You said: hello" }]);
  });

  it("declares tool support", async () => {
    const [m] = await mk().listModels();
    expect(m?.capabilities.tools).toBe(true);
  });

  it("long:<n> outputs n words", async () => {
    const c = complete(await run(mk(), req("long:50")));
    const text = c.content[0]?.type === "text" ? c.content[0].text : "";
    expect(text.split(" ")).toHaveLength(50);
  });

  it("usage: inputTokens is the uncached part (ceil(chars/4)); cached prefix reported as cacheWrite then cacheRead via kv with TTL 300", async () => {
    const kv = memKv();
    const p = createFakeProvider({ kv, sleep: noSleep });
    const r = req("echo:abcde", { system: [{ text: "x".repeat(40), cache: true }] });
    const u1 = complete(await run(p, r)).usage;
    expect(u1.inputTokens).toBe(Math.ceil(10 / 4));
    expect(u1.outputTokens).toBe(2);
    expect(u1.cacheReadTokens).toBe(0);
    expect(u1.cacheWriteTokens).toBe(10);
    const u2 = complete(await run(p, r)).usage;
    expect(u2.inputTokens).toBe(Math.ceil(10 / 4));
    expect(u2.cacheReadTokens).toBe(10);
    expect(u2.cacheWriteTokens).toBe(0);
    // the hit re-sets the entry with the same tier TTL (refreshOnHit: true)
    expect(kv.ttls).toEqual([300, 300]);
  });

  it("a hit refreshes the entry with the tier TTL of the request", async () => {
    const kv = memKv();
    const p = createFakeProvider({ kv, sleep: noSleep });
    const r = req("echo:a", { system: [{ text: "x".repeat(40), cache: true }], cacheTtl: 3600 });
    await run(p, r);
    await run(p, r);
    expect(kv.ttls).toEqual([3600, 3600]);
    const u3 = complete(await run(p, r)).usage;
    expect(u3.cacheReadTokens).toBeGreaterThan(0);
    expect(kv.ttls).toEqual([3600, 3600, 3600]);
  });

  it("a model without ttlOptions or defaultTtl reports no tier and ignores cacheTtl", async () => {
    const kv = memKv();
    const implicit = {
      mechanism: "implicit" as const,
      ttlOptions: [],
      ttlIsMinimum: false,
      refreshOnHit: false,
      ttlClock: "unknown" as const,
      guaranteed: false,
    };
    const p = createFakeProvider({
      kv,
      sleep: noSleep,
      models: [{ id: "fake-1", cache: implicit }],
    });
    const r = req("echo:a", { system: [{ text: "x".repeat(40), cache: true }], cacheTtl: 3600 });
    const u1 = complete(await run(p, r)).usage;
    expect(u1.cacheWriteTokens).toBeGreaterThan(0);
    expect(u1).not.toHaveProperty("cacheWriteByTtl");
    const u2 = complete(await run(p, r)).usage;
    expect(u2.cacheReadTokens).toBeGreaterThan(0);
    // storage falls back to 300 s, whatever cacheTtl says; refreshOnHit false: no re-set
    expect(kv.ttls).toEqual([300]);
  });

  it("declares FAKE_CACHE by default and no cache for a noCache model", async () => {
    const [m] = await mk().listModels();
    expect(m?.cache).toEqual(FAKE_CACHE);
    const p = createFakeProvider({
      kv: memKv(),
      sleep: noSleep,
      models: [{ id: "fake-1", noCache: true }],
    });
    const [n] = await p.listModels();
    expect(n).not.toHaveProperty("cache");
  });

  it("honors cacheTtl: write by ttl, kv TTL, then a read on the repeat", async () => {
    const kv = memKv();
    const p = createFakeProvider({ kv, sleep: noSleep });
    const r = req("echo:a", { system: [{ text: "x".repeat(40), cache: true }], cacheTtl: 3600 });
    const u1 = complete(await run(p, r)).usage;
    expect(u1.cacheWriteTokens).toBeGreaterThan(0);
    expect(u1.cacheWriteByTtl).toEqual([{ ttl: 3600, tokens: u1.cacheWriteTokens }]);
    expect(kv.ttls).toEqual([3600]);
    const u2 = complete(await run(p, r)).usage;
    expect(u2.cacheReadTokens).toBeGreaterThan(0);
    expect(u2.cacheWriteTokens).toBe(0);
    const u3 = complete(
      await run(createFakeProvider({ kv: memKv(), sleep: noSleep }), req("echo:a")),
    ).usage;
    expect(u3.cacheWriteByTtl).toEqual([{ ttl: 300, tokens: u3.cacheWriteTokens }]);
  });

  it("a noCache model reports no cache tokens", async () => {
    const p = createFakeProvider({
      kv: memKv(),
      sleep: noSleep,
      models: [{ id: "fake-1", noCache: true }],
    });
    const r = req("echo:a", { system: [{ text: "x".repeat(40), cache: true }] });
    for (let i = 0; i < 2; i++) {
      const u = complete(await run(p, r)).usage;
      expect(u.cacheReadTokens).toBe(0);
      expect(u.cacheWriteTokens).toBe(0);
      expect(u.inputTokens).toBeGreaterThanOrEqual(10);
    }
  });

  it("supports mid-conversation system messages", async () => {
    const c = complete(
      await run(
        mk(),
        req("x", {
          messages: [
            { role: "user", content: [{ type: "text", text: "a" }] },
            { role: "system", content: "Reminder" },
            { role: "user", content: [{ type: "text", text: "echo:ok" }] },
          ],
        }),
      ),
    );
    expect(c.content).toEqual([{ type: "text", text: "ok" }]);
    expect((await mk().listModels())[0]?.capabilities.midConversationSystem).toBe(true);
  });

  it("reads a turn's script without the kernel's sender line (run context spec §4)", async () => {
    const turn = (blocks: string[]) =>
      req("x", {
        messages: [{ role: "user", content: blocks.map((text) => ({ type: "text", text })) }],
      });
    const labelled = complete(await run(mk(), turn(["From Wang Fang (owner)", "echo:ok"])));
    expect(labelled.content).toEqual([{ type: "text", text: "ok" }]);
    // a lone "From …" message is the person's own text
    const alone = complete(await run(mk(), turn(["From here"])));
    expect(alone.content).toEqual([{ type: "text", text: "You said: From here" }]);
  });

  it("compaction request replies with Summary of first 200 chars", async () => {
    const long = "y".repeat(300);
    const c = complete(
      await run(
        mk(),
        req(long, { system: [{ text: "Summarize.", cache: false }], purpose: "compaction" }),
      ),
    );
    expect(c.content).toEqual([{ type: "text", text: `Summary: ${"y".repeat(200)}` }]);
  });

  describe("compaction directives (the conversation's own user messages)", () => {
    const user = (text: string): ModelRequest["messages"][number] => ({
      role: "user",
      content: [{ type: "text", text }],
    });
    const assistant: ModelRequest["messages"][number] = {
      role: "assistant",
      content: [{ type: "text", text: "ok" }],
    };
    /** An in-context summary request: the conversation, then the instruction (and the note). */
    const summary = (line: string, tail: string[] = ["Summarize the conversation above."]) =>
      req("", {
        purpose: "compaction",
        tools: [{ name: "Bash", description: "Run", inputSchema: { type: "object" } }],
        toolChoice: "none",
        maxOutputTokens: 50,
        messages: [
          user(line),
          assistant,
          { role: "user", content: tail.map((text) => ({ type: "text", text })) },
        ],
      });
    const retryNote =
      "Your previous answer to this request stopped at the output token limit before it was finished.";

    it("compact-fail:<kind> fails the summary call with that kind", async () => {
      const err = await run(mk(), summary("compact-fail:invalid_request")).catch((e: unknown) => e);
      expect(isModelError(err) && err.kind).toBe("invalid_request");
    });

    it("compact-tool:<name>:<json> calls the tool even under toolChoice none", async () => {
      const c = complete(await run(mk(), summary('compact-tool:Bash:{"command":"ls"}')));
      expect(c.stopReason).toBe("tool_use");
      expect(c.content).toMatchObject([
        { type: "tool_call", name: "Bash", input: { command: "ls" } },
      ]);
    });

    it("compact-cutoff:once stops at max_tokens until the request carries the retry note", async () => {
      const first = complete(await run(mk(), summary("compact-cutoff:once")));
      expect(first.stopReason).toBe("max_tokens");
      const retried = complete(
        await run(mk(), summary("compact-cutoff:once", ["Summarize.", retryNote])),
      );
      expect(retried.stopReason).toBe("end_turn");
      expect(retried.content).toEqual([
        { type: "text", text: `Summary: ${`Summarize.${retryNote}`.slice(0, 200)}` },
      ]);
    });

    it("compact-cutoff:always stops at max_tokens on the retry too", async () => {
      const c = complete(
        await run(mk(), summary("compact-cutoff:always", ["Summarize.", retryNote])),
      );
      expect(c.stopReason).toBe("max_tokens");
    });

    it("a line inside a transcript (not a user message of its own) is no directive", async () => {
      const c = complete(
        await run(
          mk(),
          req("<transcript>\nUser: compact-fail:server\n</transcript>", { purpose: "compaction" }),
        ),
      );
      expect(c.stopReason).toBe("end_turn");
    });

    it("leaves the main run's replies to these lines unchanged", async () => {
      const a = complete(await run(mk(), req("compact-fail:server")));
      expect(a.content).toEqual([{ type: "text", text: "You said: compact-fail:server" }]);
    });
  });

  describe("suggestion purpose", () => {
    const user = (text: string): ModelRequest["messages"][number] => ({
      role: "user",
      content: [{ type: "text", text }],
    });
    const assistant = (text: string): ModelRequest["messages"][number] => ({
      role: "assistant",
      content: [{ type: "text", text }],
    });
    const sugg = (texts: string[]): ModelRequest =>
      req("", {
        purpose: "suggestion",
        messages: texts.flatMap((t, i) => (i === 0 ? [user(t)] : [assistant("ok"), user(t)])),
      });

    it("replies with the first 40 chars of the earliest user text", async () => {
      const c = complete(
        await run(mk(), sugg(["a".repeat(60), "second", "Suggest the next message"])),
      );
      expect(c.content).toEqual([{ type: "text", text: `Suggestion: ${"a".repeat(40)}` }]);
    });

    it("replies exactly with the text of an earlier suggest: line", async () => {
      const c = complete(await run(mk(), sugg(["suggest:NONE", "later", "Suggest"])));
      expect(c.content).toEqual([{ type: "text", text: "NONE" }]);
    });

    it("turns suggest:tool: into a tool call", async () => {
      const c = complete(await run(mk(), sugg(['suggest:tool:Bash:{"command":"ls"}', "Suggest"])));
      expect(c.stopReason).toBe("tool_use");
      expect(c.content).toMatchObject([
        { type: "tool_call", name: "Bash", input: { command: "ls" } },
      ]);
    });

    it("suggest-fail:<kind> fails the suggestion call with that kind", async () => {
      const err = await run(mk(), sugg(["suggest-fail:overloaded", "Suggest"])).catch(
        (e: unknown) => e,
      );
      expect(isModelError(err) && err.kind).toBe("overloaded");
    });

    it("leaves the main run's replies to these lines unchanged", async () => {
      const a = complete(await run(mk(), req("suggest:NONE")));
      expect(a.content).toEqual([{ type: "text", text: "You said: suggest:NONE" }]);
      const b = complete(await run(mk(), req("suggest-fail:server")));
      expect(b.content).toEqual([{ type: "text", text: "You said: suggest-fail:server" }]);
    });
  });

  it("unknown model is invalid_request", async () => {
    const err = await run(mk(), req("hi", { model: "nope" })).catch((e: unknown) => e);
    expect(isModelError(err) && err.kind).toBe("invalid_request");
  });

  it("vision / documents are off by default and can be enabled per model", async () => {
    const [m] = await mk().listModels();
    expect(m?.capabilities).toMatchObject({ vision: false, documents: false });
    const p = createFakeProvider({
      kv: memKv(),
      sleep: noSleep,
      models: [{ id: "fake-1", vision: true, documents: true }],
    });
    const [v] = await p.listModels();
    expect(v?.capabilities).toMatchObject({ vision: true, documents: true });
  });

  it("media: lists the media blocks of the last user message with their decoded sizes", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2]).toString("base64");
    const r = req("media:", {
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "media:" },
            {
              type: "image",
              mediaType: "image/png",
              source: { kind: "base64", data: png },
              name: "chart.png",
            },
            {
              type: "document",
              mediaType: "text/plain",
              source: { kind: "base64", data: Buffer.from("hello").toString("base64") },
            },
          ],
        },
      ],
    });
    const text = (complete(await run(mk(), r)).content[0] as { text: string }).text;
    expect(text).toBe("Media: image image/png 6 bytes chart.png; document text/plain 5 bytes");
  });

  it("media: without media blocks says so", async () => {
    const text = (complete(await run(mk(), req("media:"))).content[0] as { text: string }).text;
    expect(text).toBe("Media: none");
  });

  it("deployment config accepts vision / documents per model", () => {
    const models = [{ id: "fake-1", vision: true, documents: true }];
    expect(plugin.config?.deployment?.parse({ models })).toEqual({ models });
  });
});

describe("model-fake cache config", () => {
  const cache = {
    mechanism: "explicit",
    ttlOptions: [300],
    defaultTtl: 300,
    ttlIsMinimum: false,
    refreshOnHit: true,
    ttlClock: "request_start",
    guaranteed: true,
  };
  it("accepts a valid cache and rejects an invalid declaration", () => {
    const deployment = plugin.config?.deployment;
    const parse = (c: unknown) => deployment?.safeParse({ models: [{ id: "m", cache: c }] });
    expect(parse(cache)?.success).toBe(true);
    expect(parse("none")?.success).toBe(false);
    expect(deployment?.safeParse({ models: [{ id: "m", noCache: true }] }).success).toBe(true);
    expect(deployment?.safeParse({ models: [{ id: "m", noCache: true, cache }] }).success).toBe(
      false,
    );
    expect(parse({ ...cache, defaultTtl: 60 })?.success).toBe(false);
  });

  it("honors a cacheTtl outside the declared ttlOptions as given", async () => {
    const kv = memKv();
    const p = createFakeProvider({ kv, sleep: noSleep });
    const r = req("echo:a", { system: [{ text: "x".repeat(40), cache: true }], cacheTtl: 42 });
    const u = complete(await run(p, r)).usage;
    expect(u.cacheWriteByTtl).toEqual([{ ttl: 42, tokens: u.cacheWriteTokens }]);
    expect(kv.ttls).toEqual([42]);
  });

  it("loads on a host SDK without validateModelCache and skips the check", async () => {
    vi.resetModules();
    vi.doMock("@capybara-hq/plugin-sdk", async (importOriginal) => {
      const { validateModelCache: _, ...rest } =
        await importOriginal<typeof import("@capybara-hq/plugin-sdk")>();
      return rest;
    });
    try {
      const { default: old } = await import("../src/index.js");
      const parsed = old.config?.deployment?.safeParse({
        models: [{ id: "m", cache: { ...cache, defaultTtl: 60 } }],
      });
      expect(parsed?.success).toBe(true);
    } finally {
      vi.doUnmock("@capybara-hq/plugin-sdk");
      vi.resetModules();
    }
  });
});

describe("model-fake kinds and embeddings", () => {
  const embedProvider = () =>
    createFakeProvider({
      kv: memKv(),
      models: [{ id: "fake-1" }, { id: "emb-1", kind: "embedding", publisher: "fake" }],
      modelsOf: (c) => (c as { models?: { id: string }[] }).models,
    });
  const sig = () => ({ signal: new AbortController().signal });

  it("lists an embedding model with its embedding info", async () => {
    const models = await embedProvider().listModels();
    const emb = models.find((m) => m.id === "emb-1");
    expect(emb?.kind).toBe("embedding");
    expect(emb?.embedding).toEqual({
      dimensions: [8, 16],
      defaultDimensions: 8,
      maxInputTokens: 512,
      maxBatch: 4,
    });
    expect(models.find((m) => m.id === "fake-1")?.kind).toBeUndefined();
  });

  it("embeds deterministically, in order, at the requested dimension", async () => {
    const p = embedProvider();
    const a = await p.embed?.({ model: "emb-1", input: ["hello", "world"], dimensions: 16 }, sig());
    const b = await p.embed?.({ model: "emb-1", input: ["world", "hello"], dimensions: 16 }, sig());
    expect(a?.vectors).toHaveLength(2);
    expect(a?.vectors[0]).toHaveLength(16);
    expect(a?.vectors[0]).toEqual(b?.vectors[1]);
    expect(a?.vectors[0]).not.toEqual(a?.vectors[1]);
    expect(a?.vectors.flat().every((v) => v >= -1 && v <= 1)).toBe(true);
    expect(a?.usage.inputTokens).toBe(4);
    const d = await p.embed?.({ model: "emb-1", input: ["x"] }, sig());
    expect(d?.vectors[0]).toHaveLength(8);
  });

  it("throws the scripted ModelError kind and rejects unknown models", async () => {
    const p = embedProvider();
    await expect(
      p.embed?.({ model: "emb-1", input: ["fail:rate_limited"] }, sig()),
    ).rejects.toMatchObject({ kind: "rate_limited" });
    await expect(p.embed?.({ model: "fake-1", input: ["x"] }, sig())).rejects.toMatchObject({
      kind: "invalid_request",
    });
  });

  it("lists the per-call config's models instead of the setup ones", async () => {
    const models = await embedProvider().listModels({ config: { models: [{ id: "org-1" }] } });
    expect(models.map((m) => m.id)).toEqual(["org-1"]);
  });

  it("uses the setup models when the per-call config has no models field", async () => {
    const models = await embedProvider().listModels({ config: {} });
    expect(models.map((m) => m.id)).toEqual(["fake-1", "emb-1"]);
  });

  it("rejects batches over maxBatch, unsupported dimensions and chat models", async () => {
    const p = createFakeProvider({
      kv: memKv(),
      models: [{ id: "fake-1" }, { id: "e", kind: "embedding", dimensions: [4, 2], maxBatch: 2 }],
    });
    const info = (await p.listModels()).find((m) => m.id === "e")?.embedding;
    expect(info).toMatchObject({ dimensions: [4, 2], defaultDimensions: 4, maxBatch: 2 });
    await expect(p.embed?.({ model: "e", input: ["a", "b", "c"] }, sig())).rejects.toMatchObject({
      kind: "invalid_request",
    });
    await expect(
      p.embed?.({ model: "e", input: ["a"], dimensions: 3 }, sig()),
    ).rejects.toMatchObject({ kind: "invalid_request" });
    expect((await p.embed?.({ model: "e", input: ["a"] }, sig()))?.vectors[0]).toHaveLength(4);
  });

  it("refuses to stream an embedding model", async () => {
    await expect(run(embedProvider(), req("hi", { model: "emb-1" }))).rejects.toMatchObject({
      kind: "invalid_request",
    });
  });

  it("treats an unknown fail kind as plain text", async () => {
    const r = await embedProvider().embed?.({ model: "emb-1", input: ["fail:bogus"] }, sig());
    expect(r?.vectors).toHaveLength(1);
  });
});

describe("model-fake extension per-call config", () => {
  it("raises invalid_request for an invalid per-call config", async () => {
    const provided: ModelProvider[] = [];
    const ctx = {
      config: {},
      kv: memKv(),
      provide: (_p: unknown, impl: ModelProvider) => provided.push(impl),
    };
    await (plugin as unknown as { setup(c: unknown): Promise<void> | void }).setup(ctx);
    await expect(provided[0]?.listModels({ config: { models: "nope" } })).rejects.toMatchObject({
      kind: "invalid_request",
    });
    const ok = await provided[0]?.listModels({ config: { models: [{ id: "x" }] } });
    expect(ok?.map((m) => m.id)).toEqual(["x"]);
  });
});

describe("model-fake image generation", () => {
  const provider = () =>
    createFakeProvider({
      kv: memKv(),
      models: [{ id: "fake-1" }, { id: "img-1", kind: "image_generation" }],
    });
  const imgReq = (prompt: string, n = 1) => ({
    model: "img-1",
    prompt,
    size: { width: 1024, height: 1024 },
    n,
    params: {},
  });
  const sig = () => ({ signal: new AbortController().signal });

  it("keeps its PNG constant equal to the testing package's", () => {
    expect(FAKE_PNG_BASE64_LOCAL).toBe(FAKE_PNG_BASE64);
  });

  it("lists the scripted image generation info", async () => {
    const models = await provider().listModels();
    expect(models.find((m) => m.id === "img-1")?.imageGeneration).toEqual({
      sizes: [
        { width: 1024, height: 1024 },
        { width: 1536, height: 1024 },
        { width: 1024, height: 1536 },
      ],
      defaultSize: { width: 1024, height: 1024 },
      maxImages: 4,
      maxReferenceImages: 2,
      outputMediaTypes: ["image/png"],
    });
    expect(models.find((m) => m.id === "fake-1")?.imageGeneration).toBeUndefined();
  });

  it("returns n distinct valid PNGs, the first the shared sample", async () => {
    const res = await provider().generateImage?.(imgReq("a cat", 3), sig());
    const data = (res?.images ?? []).map((i) => i.data);
    expect(data[0]).toBe(FAKE_PNG_BASE64);
    expect(new Set(data).size).toBe(3);
    for (const d of data) {
      expect(Buffer.from(d, "base64").subarray(1, 4).toString()).toBe("PNG");
    }
    expect(res?.images.every((i) => i.mediaType === "image/png")).toBe(true);
    expect(res?.usage.outputImages).toBe(3);
    expect(res?.revisedPrompt).toBe("revised: a cat");
  });

  it("refuse script raises refusal", async () => {
    await expect(provider().generateImage?.(imgReq("refuse this"), sig())).rejects.toMatchObject({
      kind: "refusal",
      message: "Scripted refusal",
    });
  });

  it("fail script raises the named kind", async () => {
    await expect(
      provider().generateImage?.(imgReq("fail rate_limited"), sig()),
    ).rejects.toMatchObject({ kind: "rate_limited" });
  });

  it("stall waits for abort", async () => {
    const ac = new AbortController();
    let settled = false;
    const pending = provider().generateImage?.(imgReq("stall"), { signal: ac.signal });
    pending?.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await Promise.resolve();
    expect(settled).toBe(false);
    ac.abort();
    await expect(pending).rejects.toMatchObject({ kind: "aborted" });
  });

  it("short returns one image too few", async () => {
    const res = await provider().generateImage?.(imgReq("short", 3), sig());
    expect(res?.images).toHaveLength(2);
  });

  it("url returns a URL instead of base64", async () => {
    const res = await provider().generateImage?.(imgReq("url"), sig());
    expect(res?.images[0]?.data).toBe("https://example.invalid/x.png");
  });

  it("rejects non-image models, bad sizes and too many images", async () => {
    const p = provider();
    await expect(
      p.generateImage?.({ ...imgReq("x"), model: "fake-1" }, sig()),
    ).rejects.toMatchObject({ kind: "invalid_request" });
    await expect(
      p.generateImage?.({ ...imgReq("x"), size: { width: 1, height: 1 } }, sig()),
    ).rejects.toMatchObject({ kind: "invalid_request" });
    await expect(p.generateImage?.(imgReq("x", 5), sig())).rejects.toMatchObject({
      kind: "invalid_request",
    });
  });

  it("honours maxImages and maxReferenceImages config", async () => {
    const p = createFakeProvider({
      kv: memKv(),
      models: [{ id: "img-2", kind: "image_generation", maxImages: 2, maxReferenceImages: 0 }],
    });
    const info = (await p.listModels())[0]?.imageGeneration;
    expect(info?.maxImages).toBe(2);
    expect(info?.maxReferenceImages).toBe(0);
  });

  it("honours imageSizes config: the first size is the default", async () => {
    const imageSizes = [
      { width: 1024, height: 1024 },
      { width: 2048, height: 2048 },
    ];
    const p = createFakeProvider({
      kv: memKv(),
      models: [{ id: "img-3", kind: "image_generation", imageSizes }],
    });
    const info = (await p.listModels())[0]?.imageGeneration;
    expect(info?.sizes).toEqual(imageSizes);
    expect(info?.defaultSize).toEqual({ width: 1024, height: 1024 });
    const res = await p.generateImage?.(
      { ...imgReq("x"), model: "img-3", size: { width: 2048, height: 2048 } },
      sig(),
    );
    expect(res?.images).toHaveLength(1);
  });

  it("streams a tool call's input", async () => {
    const input = { file_path: "/w/a.txt", content: "hi" };
    const evs = await run(mk(), req(`tool:Write:${JSON.stringify(input)}`));
    const final = complete(evs).content.find((b) => b.type === "tool_call");
    const tool = evs.filter((e) => e.type === "tool_call_start" || e.type === "tool_call_delta");
    expect(final?.type === "tool_call" && tool[0]).toEqual({
      type: "tool_call_start",
      id: final?.type === "tool_call" ? final.id : "",
      name: "Write",
    });
    const deltas = tool.flatMap((e) => (e.type === "tool_call_delta" ? [e.input] : []));
    expect(deltas.length).toBeGreaterThan(1);
    expect(deltas.join("")).toBe(JSON.stringify(input));
  });

  it("streams each call of a multi-call message in order", async () => {
    const evs = await run(
      mk(),
      req('tools:[{"name":"A","input":{"x":1}},{"name":"B","input":{"y":2}}]'),
    );
    const starts = evs.flatMap((e) => (e.type === "tool_call_start" ? [e.name] : []));
    expect(starts).toEqual(["A", "B"]);
    const ids = complete(evs).content.flatMap((b) => (b.type === "tool_call" ? [b.id] : []));
    expect(evs.flatMap((e) => (e.type === "tool_call_start" ? [e.id] : []))).toEqual(ids);
  });

  it("streamtool waits between fragments", async () => {
    const waits: number[] = [];
    const sleep: Sleep = async (ms) => {
      waits.push(ms);
    };
    const input = { content: "0123456789" };
    const json = JSON.stringify(input);
    const evs = await run(mk(sleep), req(`streamtool:7:Write:${json}`));
    const n = evs.filter((e) => e.type === "tool_call_delta").length;
    expect(n).toBeGreaterThan(1);
    expect(waits).toEqual(Array.from({ length: n - 1 }, () => 7));
  });
});
