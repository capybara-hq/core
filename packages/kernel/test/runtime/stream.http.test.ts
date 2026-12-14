import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ModelRequest } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { KernelConfig } from "../../src/config/schema.js";
import { conversationTopic, EventLog } from "../../src/conversations/event-log.js";
import type { ConversationEvent } from "../../src/conversations/events.js";
import { PromptSuggestionStore } from "../../src/conversations/prompt-suggestion-store.js";
import { createBus, createBusSubscriber } from "../../src/ctx/bus.js";
import { createKeyring } from "../../src/ctx/secrets.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { reconstructRequest } from "../../src/evals/reconstruct.js";
import { takeSnapshot, toEvents } from "../../src/evals/snapshot.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { throttlerKey } from "../../src/infra/throttler/named-throttlers.js";
import { throttlerRedisKey } from "../../src/infra/throttler/redis-throttler-storage.js";
import { REDIS } from "../../src/infra/tokens.js";
import { ProviderRegistry } from "../../src/runtime/providers.js";
import { RunDrafts } from "../../src/runtime/run-drafts.js";
import { ConversationStreams } from "../../src/runtime/stream.js";
import { SandboxOperationIntents } from "../../src/sandbox/operation-intents.js";
import { SandboxService } from "../../src/sandbox/sandbox.service.js";
import { truncateTables } from "../helpers/db.js";
import { onlyBuiltins } from "../helpers/disabled-tools.js";
import { asUser, type CookieJar, cookieJar } from "../helpers/http.js";
import { accountsFor, apiTokensFor, sessionsFor } from "../helpers/identity.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import { captureProviderRequests } from "../helpers/provider-capture.js";
import {
  createAgent,
  createConv,
  createOrgWithProviders,
  eventsOf,
  gate,
  PW,
  postMessage,
  type Req,
  runConfig,
  runsOf,
  sleep,
  startKernel,
  type TestKernel,
  waitFor,
  waitForTerminal,
} from "../helpers/runs.js";
import {
  armHold,
  baseSeen,
  clearHold,
  contentFirstInput,
  type DraftFrame,
  type DraftTool,
  draftFrames,
  finishedAfter,
  inputComplete,
  installHold,
  NEW_CONTENT,
  ofType,
  openToolSse,
  pastContent,
  type Sse,
  sha,
  streamedWrite,
  type ToolDelta,
  toolDeltas,
  uninstallHold,
  writeInput,
} from "./streaming-tool-input-support.js";

const SANDBOX_FAKE = fileURLToPath(
  new URL("../fixtures/plugins/device-fake/index.ts", import.meta.url),
);

/** 解析出的一条 SSE 消息；`comment` 为 `:` 开头的注释行（心跳）。 */
interface SseMessage {
  id?: string;
  event?: string;
  data?: string;
  comment?: string;
}

/** 用 fetch 读 SSE 流：逐块解析消息，`until` 等到满足条件的消息。 */
interface SseClient {
  status: number;
  headers: Headers;
  messages: SseMessage[];
  /** 流已结束（服务端关闭）。 */
  ended: Promise<void>;
  isEnded(): boolean;
  until(pred: (msgs: SseMessage[]) => boolean, timeoutMs?: number, label?: string): Promise<void>;
  close(): void;
}

async function openSse(url: string, headers: Record<string, string>): Promise<SseClient> {
  const ac = new AbortController();
  const res = await fetch(url, { headers, signal: ac.signal });
  const messages: SseMessage[] = [];
  const waiters = new Set<() => void>();
  const notify = () => {
    for (const w of [...waiters]) w();
  };
  let ended = false;
  const endedP = (async () => {
    if (!res.body) return;
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        for (let i = buf.indexOf("\n\n"); i >= 0; i = buf.indexOf("\n\n")) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const m: SseMessage = {};
          for (const line of block.split("\n")) {
            if (line.startsWith(":")) m.comment = line.slice(1).trim();
            else {
              const c = line.indexOf(":");
              const k = line.slice(0, c);
              const v = line.slice(c + 1).replace(/^ /, "");
              if (k === "id" || k === "event") m[k] = v;
              else if (k === "data") m.data = m.data === undefined ? v : `${m.data}\n${v}`;
            }
          }
          messages.push(m);
        }
        notify();
      }
    } catch {
      // 客户端主动中止
    } finally {
      ended = true;
      notify();
    }
  })();
  return {
    status: res.status,
    headers: res.headers,
    messages,
    ended: endedP,
    isEnded: () => ended,
    until(pred, timeoutMs = 10_000, label = "sse condition") {
      return new Promise<void>((resolve, reject) => {
        const check = () => {
          if (pred(messages)) {
            cleanup();
            resolve();
          } else if (ended) {
            cleanup();
            reject(new Error(`stream ended before ${label}`));
          }
        };
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error(`timed out waiting for ${label}`));
        }, timeoutMs);
        const cleanup = () => {
          clearTimeout(timer);
          waiters.delete(check);
        };
        waiters.add(check);
        check();
      });
    },
    close: () => ac.abort(),
  };
}

const eventsIn = (msgs: SseMessage[]): ConversationEvent[] =>
  msgs.filter((m) => m.event === "event").map((m) => JSON.parse(m.data as string));
const deltasIn = (msgs: SseMessage[]) =>
  msgs
    .filter((m) => m.event === "delta")
    .map(
      (m) =>
        JSON.parse(m.data as string) as {
          runId: string;
          step: number;
          delta: string;
          text?: string;
        },
    );
const finishedCount = (msgs: SseMessage[]) =>
  eventsIn(msgs).filter((e) => e.type === "run_finished").length;
/**
 * The log once the conversation's `n`th prompt suggestion usage event is written: that event
 * follows `run_finished`, so a replay compared with the log must wait for it too.
 */
const suggestionSettled = (db: KernelSchemaDb, convId: string, n: number) =>
  waitFor(
    async () => {
      const evs = await eventsOf(db, convId);
      const count = evs.filter(
        (e) => e.type === "usage" && e.payload.purpose === "suggestion",
      ).length;
      return count >= n ? evs : null;
    },
    15_000,
    `${n} suggestion usage event(s)`,
  );
const textOf = (e: ConversationEvent | undefined) =>
  e?.type === "assistant_message"
    ? e.payload.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("")
    : "";

/** The `event: draft` frames of a stream. */
const draftsIn = (msgs: SseMessage[]) =>
  msgs
    .filter((m) => m.event === "draft")
    .map(
      (m) =>
        JSON.parse(m.data as string) as {
          runId: string;
          step: number;
          text: string;
          thinking: string;
        },
    );

/**
 * What a client that (re)connected shows for a step's text, followed live as `s` receives it: the
 * draft, then each text delta whose `offset` continues it (one already in the draft is dropped).
 * A delta past the draft is a gap (it was published before the stream subscribed, inside a
 * coalescing window): the client asks `refetch` (the draft route) again until the draft reaches it,
 * which the writer guarantees within a window. Returns at the run's `run_finished`; the step's
 * `assistant_message` replaces a draft the route no longer has (the step finalized meanwhile).
 */
async function resumeLive(
  s: SseClient,
  refetch: () => Promise<string | undefined>,
  runId: string,
  step: number,
): Promise<{ text: string; refetches: number }> {
  let text = "";
  let refetches = 0;
  let i = 0;
  for (;;) {
    while (i < s.messages.length) {
      const m = s.messages[i++] as SseMessage;
      if (m.event === "draft") {
        const d = JSON.parse(m.data as string) as { runId: string; step: number; text: string };
        if (d.runId === runId && d.step === step) text = d.text;
        continue;
      }
      if (m.event === "event") {
        const e = JSON.parse(m.data as string) as ConversationEvent;
        if (e.type === "run_finished") return { text, refetches };
        continue;
      }
      if (m.event !== "delta") continue;
      const d = JSON.parse(m.data as string) as {
        runId: string;
        step: number;
        delta: string;
        text?: string;
        offset?: number;
      };
      if (d.runId !== runId || d.step !== step || d.delta !== "text") continue;
      const t = d.text ?? "";
      const offset = d.offset ?? 0;
      if (offset > text.length) {
        const deadline = Date.now() + 2_000;
        for (;;) {
          refetches++;
          const fresh = await refetch();
          if (fresh !== undefined && fresh.length >= offset) {
            if (fresh.length > text.length) text = fresh;
            break;
          }
          const final = eventsIn(s.messages).find(
            (e) => e.type === "assistant_message" && e.runId === runId,
          );
          if (fresh === undefined && final) return { text: textOf(final), refetches };
          if (Date.now() > deadline) throw new Error(`gap: offset ${offset} beyond ${text.length}`);
          // poll interval of the gap retry (the loop has its own 2 s deadline)
          await sleep(25);
        }
      }
      if (offset + t.length <= text.length) continue;
      text = text.slice(0, offset) + t;
    }
    if (s.isEnded()) throw new Error("stream ended before run_finished");
    // tick of the live-follow loop; it ends at run_finished
    await sleep(10);
  }
}

/** The draft route's text for one step (undefined when it has none). */
const routeText = (req: Req, url: string, step: number) => async () => {
  const r = await req({ method: "GET", url });
  expect(r.statusCode).toBe(200);
  return (r.json() as { drafts: { step: number; text: string }[] }).drafts.find(
    (d) => d.step === step,
  )?.text;
};

/** A reply the fake model streams in 4-character chunks, one every `delayMs`. */
const SLOW_REPLY = "The quick brown fox jumps over the lazy dog, twice over.";

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let redis: Redis;

const urls = () => ({ pg: pgc.url, redis: rd.url });
const STREAM_RUNTIME: Partial<KernelConfig["runtime"]> = {
  sseHeartbeatMs: 100,
  sseRecheckMs: 200,
};

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 5);
  db = kernelDb(raw);
  redis = new Redis(rd.url);
});
afterAll(async () => {
  redis?.disconnect();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

async function resetDb(): Promise<void> {
  await truncateTables(
    raw,
    "capybara.accounts, capybara.orgs, capybara.audit_events, capybara.deployment_settings",
  );
  await redis.flushdb();
}

/** 登录，返回请求函数与 SSE 用的 cookie 头。 */
async function login(
  k: TestKernel,
  name: string,
): Promise<{ req: Req; cookie: () => string; jar: CookieJar }> {
  const jar = cookieJar();
  const req = asUser(k.http, jar);
  const res = await req({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { login: name, password: PW },
  });
  expect(res.statusCode).toBe(200);
  return { req, cookie: () => jar.header() as string, jar };
}

async function account(name: string): Promise<string> {
  return (await accountsFor(db).createLocal({ login: name, password: PW, displayName: name })).id;
}

const streamUrl = (k: TestKernel, orgId: string, convId: string, query = "") =>
  `http://127.0.0.1:${k.port}/api/v1/orgs/${orgId}/conversations/${convId}/stream${query}`;
const draftUrl = (orgId: string, convId: string, runId: string) =>
  `/api/v1/orgs/${orgId}/conversations/${convId}/runs/${runId}/draft`;
const draftKeys = () => redis.keys("capk:run-draft*");

/** Waits for the run's first model call, then for `n` text deltas on `s`; returns the run id. */
async function streaming(s: SseClient, convId: string, n: number): Promise<string> {
  const call = await waitFor(
    async () =>
      (await eventsOf(db, convId)).find((e) => e.type === "model_call" && e.runId !== null),
    10_000,
    "model_call",
  );
  await s.until(
    (m) => deltasIn(m).filter((d) => d.delta === "text").length >= n,
    10_000,
    `${n} text deltas`,
  );
  return call.runId as string;
}

describe("会话 SSE（单副本 api+worker）", () => {
  let k: TestKernel;
  let owner: { req: Req; cookie: () => string };
  let orgId: string;
  let convId: string;

  beforeAll(async () => {
    k = await startKernel(
      runConfig(urls(), {
        roles: ["api", "worker"],
        runtime: { ...STREAM_RUNTIME, conversationStreamMaxPerAccount: 1 },
      }),
    );
  });
  afterAll(async () => {
    await k?.close();
  });
  beforeEach(async () => {
    await resetDb();
    await account("owner");
    owner = await login(k, "owner");
    orgId = await createOrgWithProviders(k, owner.req);
    const agentId = await createAgent(owner.req, orgId);
    convId = await createConv(owner.req, orgId, agentId);
  });

  it("supersedes the oldest stream even when the account opens a different conversation", async () => {
    const agentId = await createAgent(owner.req, orgId);
    const otherId = await createConv(owner.req, orgId, agentId);
    const headers = { cookie: owner.cookie() };
    const first = await openSse(streamUrl(k, orgId, convId), headers);
    try {
      const next = await openSse(streamUrl(k, orgId, otherId), headers);
      try {
        expect(first.status).toBe(200);
        expect(next.status).toBe(200);
        await first.until((frames) => frames.some((f) => f.event === "closed"));
        expect(first.messages.find((f) => f.event === "closed")).toEqual({
          event: "closed",
          data: '{"reason":"superseded"}',
        });
        await first.ended;
        await next.until((frames) => frames.some((f) => f.comment === "ping"));
      } finally {
        next.close();
      }
    } finally {
      first.close();
    }
  });

  it("reconciles the PG terminal event after a real subscriber disconnect loses the final hint", async () => {
    const writer = new Redis(rd.url);
    const reader = new Redis(rd.url, { lazyConnect: true });
    const subscriber = createBusSubscriber(() => reader);
    const bus = createBus(writer, subscriber, "kernel");
    const config = runConfig(urls(), { runtime: { sseHeartbeatMs: 60_000, sseRecheckMs: 100 } });
    const chunks: string[] = [];
    const initial = gate();
    const streams = new ConversationStreams(
      k.app.get(EventLog),
      bus,
      { isAccessible: async () => true },
      { get: () => config },
      { warn: () => {} },
      {
        live: async () => {
          initial.open();
          return [];
        },
      },
      k.app.get(PromptSuggestionStore),
      { promptSuggestionsEnabled: async () => true },
    );
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const stream = await streams.open(
        {
          orgId,
          conversationId: convId,
          viewerAccountId: "owner",
          afterSeq: 0,
          credential: async () => null,
        },
        {
          write: (chunk) => {
            chunks.push(chunk);
          },
          backlog: () => 0,
          end: () => {},
          abort: () => {},
        },
      );
      stream.begin();
      await initial.promise;
      const ended = once(reader, "end");
      reader.disconnect(false);
      await ended;
      const [event] = await withOrgScope(orgId, () =>
        k.app.get(EventLog).append(convId, [
          {
            type: "run_failed",
            payload: { error: { code: "run.internal", message: "terminal while disconnected" } },
          },
        ]),
      );
      await reader.connect();
      expect(chunks.join("")).not.toContain("terminal while disconnected");
      await vi.advanceTimersByTimeAsync(100);
      await waitFor(
        async () => chunks.join("").includes("terminal while disconnected"),
        5_000,
        "PG catch-up after lost Redis hint",
      );
      expect(chunks.join("").match(/terminal while disconnected/g)).toHaveLength(1);
      expect(chunks.join("")).toContain(`id: ${event?.seq}`);
    } finally {
      streams.closeAll();
      vi.useRealTimers();
      await subscriber.close();
      writer.disconnect();
      reader.disconnect();
    }
  });

  it("连接后发 echo → user_message、多个 delta、assistant_message、run_finished，delta 拼起来等于回复", async () => {
    const s = await openSse(streamUrl(k, orgId, convId), { cookie: owner.cookie() });
    try {
      expect(s.status).toBe(200);
      expect(s.headers.get("content-type")).toMatch(/^text\/event-stream/);
      expect(s.headers.get("cache-control")).toBe("no-cache");
      expect(s.headers.get("x-accel-buffering")).toBe("no");
      await postMessage(owner.req, orgId, convId, "echo:hello world");
      await s.until((m) => finishedCount(m) === 1, 15_000, "run_finished");

      const evs = eventsIn(s.messages);
      const types = evs.map((e) => e.type);
      expect(types[0]).toBe("user_message");
      const iUser = types.indexOf("user_message");
      const iAssistant = types.indexOf("assistant_message");
      const iFinished = types.indexOf("run_finished");
      expect(iUser).toBeLessThan(iAssistant);
      expect(iAssistant).toBeLessThan(iFinished);
      // 事件消息带 id = seq，seq 连续且与日志一致
      const ids = s.messages.filter((m) => m.event === "event").map((m) => Number(m.id));
      expect(ids).toEqual(evs.map((e) => e.seq));
      expect(evs.map((e) => e.seq)).toEqual((await eventsOf(db, convId)).map((e) => e.seq));

      const deltas = deltasIn(s.messages).filter((d) => d.delta === "text");
      expect(deltas.length).toBeGreaterThan(1);
      expect(deltas.map((d) => d.text).join("")).toBe("hello world");
      expect(textOf(evs[iAssistant])).toBe("hello world");
      // the deltas come before the assistant_message
      const firstDelta = s.messages.findIndex((m) => m.event === "delta");
      const assistantMsg = s.messages.findIndex(
        (m) => m.event === "event" && JSON.parse(m.data as string).type === "assistant_message",
      );
      expect(firstDelta).toBeLessThan(assistantMsg);
    } finally {
      s.close();
    }
  });

  describe("prompt suggestions", () => {
    const suggestionsIn = (msgs: SseMessage[]) =>
      msgs
        .filter((m) => m.event === "suggestion")
        .map(
          (m) => JSON.parse(m.data as string) as { runId: string; afterSeq: number; text: string },
        );
    const publish = (message: unknown) =>
      redis.publish(`cap:kernel:${conversationTopic(convId)}`, JSON.stringify(message));
    /** Resolves once the stream has processed everything queued before a `changed` hint. */
    const drained = async (s: SseClient) => {
      await publish({ kind: "changed", what: "title" });
      await s.until((m) => m.some((x) => x.event === "changed"), 10_000, "changed frame");
    };
    /** A completed run whose suggestion is stored (the model-fake `suggest:` line). */
    async function suggested(): Promise<{ runId: string; afterSeq: number }> {
      await postMessage(owner.req, orgId, convId, "suggest:Next step");
      const stored = await waitFor(
        async () => k.app.get(PromptSuggestionStore).get(convId),
        15_000,
        "stored suggestion",
      );
      return { runId: stored.runId, afterSeq: stored.afterSeq };
    }

    it("a published prompt_suggestion reaches an open stream as `event: suggestion`", async () => {
      const s = await openSse(streamUrl(k, orgId, convId), { cookie: owner.cookie() });
      try {
        await publish({
          kind: "prompt_suggestion",
          conversationId: convId,
          runId: "run-x",
          afterSeq: 7,
          text: "Run the tests",
        });
        await s.until((m) => m.some((x) => x.event === "suggestion"), 10_000, "suggestion frame");
        expect(suggestionsIn(s.messages)).toEqual([
          { runId: "run-x", afterSeq: 7, text: "Run the tests" },
        ]);
      } finally {
        s.close();
      }
    });

    it("drops a malformed prompt_suggestion message", async () => {
      const s = await openSse(streamUrl(k, orgId, convId), { cookie: owner.cookie() });
      try {
        const base = { kind: "prompt_suggestion", conversationId: convId, runId: "r", text: "t" };
        await publish({ ...base, afterSeq: 1.5 });
        await publish({ ...base, afterSeq: "3" });
        await publish({ ...base, afterSeq: 3, text: 5 });
        await publish({
          kind: "prompt_suggestion",
          conversationId: convId,
          afterSeq: 3,
          text: "t",
        });
        await drained(s);
        expect(suggestionsIn(s.messages)).toEqual([]);
      } finally {
        s.close();
      }
    });

    it("sends a fresh stored suggestion after the catch-up on open", async () => {
      const { runId, afterSeq } = await suggested();
      const s = await openSse(streamUrl(k, orgId, convId), { cookie: owner.cookie() });
      try {
        await s.until((m) => m.some((x) => x.event === "suggestion"), 10_000, "suggestion frame");
        expect(suggestionsIn(s.messages)).toEqual([{ runId, afterSeq, text: "Next step" }]);
        const frame = s.messages.findIndex((x) => x.event === "suggestion");
        const finished = s.messages.findIndex(
          (x) => x.event === "event" && JSON.parse(x.data as string).type === "run_finished",
        );
        expect(finished).toBeGreaterThanOrEqual(0);
        expect(finished).toBeLessThan(frame);
      } finally {
        s.close();
      }
    });

    it("a stale stored suggestion is not sent and its key is deleted", async () => {
      const { runId } = await suggested();
      const store = k.app.get(PromptSuggestionStore);
      // afterSeq 0: the log has a user_message above it
      await store.put(convId, { runId, afterSeq: 0, text: "Old", createdAt: Date.now() });
      const s = await openSse(streamUrl(k, orgId, convId), { cookie: owner.cookie() });
      try {
        await waitFor(async () => (await store.get(convId)) === null, 10_000, "key deleted");
        await drained(s);
        expect(suggestionsIn(s.messages)).toEqual([]);
      } finally {
        s.close();
      }
    });

    it("deleting a stale suggestion keeps a newer one written since the read", async () => {
      const { runId } = await suggested();
      const store = k.app.get(PromptSuggestionStore);
      const stale = { runId, afterSeq: 0, text: "Old", createdAt: 1 };
      const newer = { runId, afterSeq: 1, text: "New", createdAt: 2 };
      await store.put(convId, newer);
      await store.delete(convId, stale);
      expect(await store.get(convId)).toEqual(newer);
      await store.delete(convId, newer);
      expect(await store.get(convId)).toBeNull();
    });

    it("sends nothing on open while the org switch is off", async () => {
      const { runId, afterSeq } = await suggested();
      const res = await owner.req({
        method: "PATCH",
        url: `/api/v1/orgs/${orgId}/settings`,
        payload: { promptSuggestions: "off" },
      });
      expect(res.statusCode, res.body).toBe(200);
      const s = await openSse(streamUrl(k, orgId, convId), { cookie: owner.cookie() });
      try {
        await drained(s);
        expect(suggestionsIn(s.messages)).toEqual([]);
        expect(await k.app.get(PromptSuggestionStore).get(convId)).toMatchObject({
          runId,
          afterSeq,
        });
      } finally {
        s.close();
      }
    });
  });

  it("a compaction progress bus message reaches the stream as `event: compaction`", async () => {
    const s = await openSse(streamUrl(k, orgId, convId), { cookie: owner.cookie() });
    try {
      await redis.publish(
        `cap:kernel:${conversationTopic(convId)}`,
        JSON.stringify({
          kind: "compaction_progress",
          runId: "run-x",
          conversationId: convId,
          agentId: "agent-x",
          phase: "summarizing",
          step: 1,
          chunk: 2,
          chunks: 3,
          chars: 40,
          startedAt: 1000,
        }),
      );
      await s.until((m) => m.some((x) => x.event === "compaction"), 10_000, "compaction frame");
      const frame = JSON.parse(
        s.messages.find((x) => x.event === "compaction")?.data as string,
      ) as Record<string, unknown>;
      expect(frame).toEqual({
        runId: "run-x",
        conversationId: convId,
        agentId: "agent-x",
        phase: "summarizing",
        step: 1,
        chunk: 2,
        chunks: 3,
        chars: 40,
        startedAt: 1000,
      });
    } finally {
      s.close();
    }
  });

  it("after=<seq> replays only later events; Last-Event-ID wins over after; a reconnect neither repeats nor misses", async () => {
    // a manual title: no title call, whose usage event would land after run_finished too
    const renamed = await owner.req({
      method: "PATCH",
      url: `/api/v1/orgs/${orgId}/conversations/${convId}`,
      payload: { title: "Replay" },
    });
    expect(renamed.statusCode, renamed.body).toBe(200);
    await postMessage(owner.req, orgId, convId, "echo:one");
    const all = await suggestionSettled(db, convId, 1);
    const mid = all[2]?.seq as number;

    const a = await openSse(streamUrl(k, orgId, convId, `?after=${mid}`), {
      cookie: owner.cookie(),
    });
    try {
      const want = all.filter((e) => e.seq > mid).map((e) => e.seq);
      await a.until((m) => eventsIn(m).length >= want.length, 10_000, "replay");
      expect(eventsIn(a.messages).map((e) => e.seq)).toEqual(want);
    } finally {
      a.close();
    }

    // disconnected: another run happens meanwhile
    const lastSeen = all.at(-1)?.seq as number;
    await postMessage(owner.req, orgId, convId, "echo:two");
    const now = await suggestionSettled(db, convId, 2);
    const b = await openSse(streamUrl(k, orgId, convId, "?after=0"), {
      cookie: owner.cookie(),
      "last-event-id": String(lastSeen),
    });
    try {
      const replay = now.filter((e) => e.seq > lastSeen).map((e) => e.seq);
      await b.until((m) => eventsIn(m).length >= replay.length, 10_000, "reconnect replay");
      expect(eventsIn(b.messages).map((e) => e.seq)).toEqual(replay);
      // live pushes continue without repeats
      await postMessage(owner.req, orgId, convId, "echo:three");
      const final = await suggestionSettled(db, convId, 3);
      const live = final.filter((e) => e.seq > lastSeen).map((e) => e.seq);
      await b.until((m) => eventsIn(m).length >= live.length, 15_000, "live after replay");
      const seqs = eventsIn(b.messages).map((e) => e.seq);
      expect(new Set(seqs).size).toBe(seqs.length);
      expect(seqs).toEqual(live);
    } finally {
      b.close();
    }
  });

  it("counts one SSE handshake and sends periodic heartbeats", async () => {
    const actor = await db
      .selectFrom("conversations")
      .select("account_id")
      .where("id", "=", convId)
      .executeTakeFirstOrThrow();
    const redis = k.app.get<Redis>(REDIS);
    const key = throttlerRedisKey(
      throttlerKey("api-default", `account:${actor.account_id}`),
      "api-default",
    );
    const before = Number(await redis.get(key));
    const s = await openSse(streamUrl(k, orgId, convId), { cookie: owner.cookie() });
    try {
      await s.until(
        (m) => m.filter((x) => x.comment === "ping").length >= 3,
        3_000,
        "3 heartbeats",
      );
      expect(Number(await redis.get(key))).toBe(before + 1);
    } finally {
      s.close();
    }
  });

  it("会话所有者被移出组织后，复核时关闭流", async () => {
    const bobId = await account("bob");
    await db
      .insertInto("memberships")
      .values({ org_id: orgId, account_id: bobId, role: "member" })
      .execute();
    const bob = await login(k, "bob");
    const agentId = await createAgent(owner.req, orgId);
    const bobConv = await createConv(bob.req, orgId, agentId);
    const s = await openSse(streamUrl(k, orgId, bobConv), { cookie: bob.cookie() });
    try {
      expect(s.status).toBe(200);
      // a recheck period must pass: the stream must stay open while the membership is there
      await sleep(400);
      expect(s.isEnded()).toBe(false);
      await db
        .deleteFrom("memberships")
        .where("org_id", "=", orgId)
        .where("account_id", "=", bobId)
        .execute();
      await vi.waitFor(() => expect(s.isEnded()).toBe(true), { timeout: 3_000, interval: 25 });
    } finally {
      s.close();
    }
  });

  it("未登录 → 401；别人的会话 → 404；非法 Last-Event-ID → 400", async () => {
    const anon = await fetch(streamUrl(k, orgId, convId));
    expect(anon.status).toBe(401);
    expect(((await anon.json()) as { error: { code: string } }).error.code).toBe("auth.required");

    const bobId = await account("bob");
    await db
      .insertInto("memberships")
      .values({ org_id: orgId, account_id: bobId, role: "member" })
      .execute();
    const bob = await login(k, "bob");
    const other = await fetch(streamUrl(k, orgId, convId), { headers: { cookie: bob.cookie() } });
    expect(other.status).toBe(404);
    expect(((await other.json()) as { error: { code: string } }).error.code).toBe(
      "conversation.not_found",
    );

    const bad = await fetch(streamUrl(k, orgId, convId), {
      headers: { cookie: owner.cookie(), "last-event-id": "abc" },
    });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: { code: string } }).error.code).toBe(
      "validation_failed",
    );
  });
});

describe("会话 SSE：live drafts (spec 2026-11-07 §3.2)", () => {
  let k: TestKernel;
  let owner: { req: Req; cookie: () => string };
  let orgId: string;
  let convId: string;

  beforeAll(async () => {
    k = await startKernel(runConfig(urls(), { roles: ["api", "worker"], runtime: STREAM_RUNTIME }));
  });
  afterAll(async () => {
    await k?.close();
  });
  beforeEach(async () => {
    await resetDb();
    await account("owner");
    owner = await login(k, "owner");
    orgId = await createOrgWithProviders(k, owner.req);
    const agentId = await createAgent(owner.req, orgId);
    convId = await createConv(owner.req, orgId, agentId);
  });

  it("a stream opened mid-reply gets the draft after its catch-up, then the deltas; a gap is closed by the route", async () => {
    const a = await openSse(streamUrl(k, orgId, convId), { cookie: owner.cookie() });
    let b: SseClient | undefined;
    try {
      await postMessage(owner.req, orgId, convId, `slow:120:${SLOW_REPLY}`);
      const runId = await streaming(a, convId, 3);
      b = await openSse(streamUrl(k, orgId, convId), { cookie: owner.cookie() });
      const resumed = resumeLive(
        b,
        routeText(owner.req, draftUrl(orgId, convId, runId), 1),
        runId,
        1,
      );
      await b.until((m) => draftsIn(m).length === 1, 5_000, "draft frame");
      await b.until((m) => finishedCount(m) === 1, 15_000, "run_finished");

      const [draft] = draftsIn(b.messages);
      expect(draft).toMatchObject({ runId, step: 1, thinking: "" });
      expect(draft?.text.length).toBeGreaterThan(0);
      expect(SLOW_REPLY.startsWith(draft?.text ?? "x")).toBe(true);
      // the draft follows the catch-up (the run's model_call is logged) and precedes every delta
      const iDraft = b.messages.findIndex((m) => m.event === "draft");
      const iCall = b.messages.findIndex(
        (m) => m.event === "event" && JSON.parse(m.data as string).type === "model_call",
      );
      expect(iCall).toBeGreaterThanOrEqual(0);
      expect(iCall).toBeLessThan(iDraft);
      const iDelta = b.messages.findIndex((m) => m.event === "delta");
      if (iDelta >= 0) expect(iDraft).toBeLessThan(iDelta);
      expect((await resumed).text).toBe(SLOW_REPLY);
      expect(textOf(eventsIn(b.messages).find((e) => e.type === "assistant_message"))).toBe(
        SLOW_REPLY,
      );
      // the step's assistant_message is logged: its draft is gone
      await waitFor(
        async () => ((await draftKeys()).length === 0 ? true : undefined),
        5_000,
        "draft cleared",
      );

      // a stream opened after the run sends no draft
      const c = await openSse(streamUrl(k, orgId, convId), { cookie: owner.cookie() });
      try {
        await c.until((m) => finishedCount(m) === 1, 5_000, "catch-up");
        // negative assertion: no draft frame follows the catch-up
        await sleep(300);
        expect(draftsIn(c.messages)).toEqual([]);
      } finally {
        c.close();
      }
    } finally {
      a.close();
      b?.close();
    }
  });

  it("text deltas carry offsets that add up to the reply", async () => {
    const s = await openSse(streamUrl(k, orgId, convId), { cookie: owner.cookie() });
    try {
      await postMessage(owner.req, orgId, convId, "echo:offsets add up");
      await s.until((m) => finishedCount(m) === 1, 15_000, "run_finished");
      const deltas = deltasIn(s.messages).filter((d) => d.delta === "text") as {
        text?: string;
        offset?: number;
      }[];
      let at = 0;
      for (const d of deltas) {
        expect(d.offset).toBe(at);
        at += d.text?.length ?? 0;
      }
      expect(at).toBe("offsets add up".length);
    } finally {
      s.close();
    }
  });

  it("GET …/runs/:runId/draft: the draft while the step streams, none after; 404 / 401 / 4xx", async () => {
    await postMessage(owner.req, orgId, convId, `slow:120:${SLOW_REPLY}`);
    const call = await waitFor(
      async () => (await eventsOf(db, convId)).find((e) => e.type === "model_call"),
      10_000,
      "model_call",
    );
    const runId = call.runId as string;
    const live = await waitFor(
      async () => {
        const r = await owner.req({ method: "GET", url: draftUrl(orgId, convId, runId) });
        expect(r.statusCode).toBe(200);
        const body = r.json() as { drafts: { step: number; text: string; thinking: string }[] };
        return body.drafts.length > 0 ? body : undefined;
      },
      5_000,
      "a draft",
    );
    expect(live.drafts).toHaveLength(1);
    expect(live.drafts[0]).toMatchObject({ step: 1, thinking: "", tools: [] });
    expect(SLOW_REPLY.startsWith(live.drafts[0]?.text ?? "x")).toBe(true);
    expect(Object.keys(live.drafts[0] ?? {}).sort()).toEqual(["step", "text", "thinking", "tools"]);

    await waitForTerminal(db, convId);
    const after = await owner.req({ method: "GET", url: draftUrl(orgId, convId, runId) });
    expect(after.statusCode).toBe(200);
    expect(after.json()).toEqual({ drafts: [] });

    const unknown = await owner.req({ method: "GET", url: draftUrl(orgId, convId, "run-nope") });
    expect(unknown.statusCode).toBe(404);
    expect((unknown.json() as { error: { code: string } }).error.code).toBe("run.not_found");

    // a run of another conversation of the same owner is unknown here
    const agentId = await createAgent(owner.req, orgId);
    const conv2 = await createConv(owner.req, orgId, agentId);
    const cross = await owner.req({ method: "GET", url: draftUrl(orgId, conv2, runId) });
    expect(cross.statusCode).toBe(404);
    expect((cross.json() as { error: { code: string } }).error.code).toBe("run.not_found");

    const anon = await k.http.inject({ method: "GET", url: draftUrl(orgId, convId, runId) });
    expect(anon.statusCode).toBe(401);

    const bobId = await account("bob");
    await db
      .insertInto("memberships")
      .values({ org_id: orgId, account_id: bobId, role: "member" })
      .execute();
    const bob = await login(k, "bob");
    const other = await bob.req({ method: "GET", url: draftUrl(orgId, convId, runId) });
    expect(other.statusCode).toBe(404);
    expect((other.json() as { error: { code: string } }).error.code).toBe("conversation.not_found");

    // a run id past the parameter bound never reaches the handler (Fastify's maxParamLength)
    const bad = await owner.req({ method: "GET", url: draftUrl(orgId, convId, "x".repeat(101)) });
    expect(bad.statusCode).toBeGreaterThanOrEqual(400);
    expect(bad.statusCode).toBeLessThan(500);
  });

  it("GET …/draft answers no drafts (and warns) when the drafts cannot be read", async () => {
    await postMessage(owner.req, orgId, convId, "echo:done");
    await waitForTerminal(db, convId);
    const runId = (await eventsOf(db, convId)).find((e) => e.type === "model_call")
      ?.runId as string;
    const read = vi.spyOn(k.app.get(RunDrafts), "read").mockRejectedValue(new Error("redis down"));
    // a running run, so live() reaches Redis
    await db.updateTable("runs").set({ status: "running" }).where("id", "=", runId).execute();
    try {
      const r = await owner.req({ method: "GET", url: draftUrl(orgId, convId, runId) });
      expect(r.statusCode).toBe(200);
      expect(r.json()).toEqual({ drafts: [] });
      expect(read).toHaveBeenCalled();
    } finally {
      read.mockRestore();
      await db.updateTable("runs").set({ status: "completed" }).where("id", "=", runId).execute();
    }
  });

  it("a run stopped mid-step leaves no draft: none in Redis, none on a new stream", async () => {
    const a = await openSse(streamUrl(k, orgId, convId), { cookie: owner.cookie() });
    try {
      await postMessage(owner.req, orgId, convId, `slow:150:${SLOW_REPLY}`);
      await streaming(a, convId, 2);
      const stop = await owner.req({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/conversations/${convId}/abort`,
      });
      expect(stop.statusCode).toBe(202);
      await waitForTerminal(db, convId);
      await waitFor(
        async () => ((await draftKeys()).length === 0 ? true : undefined),
        5_000,
        "draft cleared",
      );
      const b = await openSse(streamUrl(k, orgId, convId), { cookie: owner.cookie() });
      try {
        await b.until((m) => eventsIn(m).some((e) => e.type === "run_aborted"), 5_000, "catch-up");
        // negative assertion: no draft frame follows the catch-up
        await sleep(300);
        expect(draftsIn(b.messages)).toEqual([]);
      } finally {
        b.close();
      }
    } finally {
      a.close();
    }
  });
});

describe("会话 SSE（跨副本：运行在 worker 副本，SSE 连在 api 副本）", () => {
  let worker: TestKernel;
  let api: TestKernel;

  beforeAll(async () => {
    [worker, api] = await Promise.all([
      startKernel(runConfig(urls(), { roles: ["worker"], runtime: STREAM_RUNTIME })),
      startKernel(runConfig(urls(), { roles: ["api"], runtime: STREAM_RUNTIME })),
    ]);
  });
  afterAll(async () => {
    await Promise.all([worker?.close(), api?.close()]);
  });

  it("a viewer on the api replica gets the draft of a run streaming on the worker replica", async () => {
    await resetDb();
    await account("owner");
    const owner = await login(api, "owner");
    const orgId = await createOrgWithProviders(api, owner.req);
    const agentId = await createAgent(owner.req, orgId);
    const convId = await createConv(owner.req, orgId, agentId);

    const a = await openSse(streamUrl(api, orgId, convId), { cookie: owner.cookie() });
    let b: SseClient | undefined;
    try {
      await postMessage(owner.req, orgId, convId, `slow:120:${SLOW_REPLY}`);
      const runId = await streaming(a, convId, 3);
      b = await openSse(streamUrl(api, orgId, convId), { cookie: owner.cookie() });
      const resumed = resumeLive(
        b,
        routeText(owner.req, draftUrl(orgId, convId, runId), 1),
        runId,
        1,
      );
      await b.until((m) => draftsIn(m).length === 1, 5_000, "draft frame");
      const r = await owner.req({ method: "GET", url: draftUrl(orgId, convId, runId) });
      expect(r.statusCode).toBe(200);
      const route = (r.json() as { drafts: { text: string }[] }).drafts;
      await b.until((m) => finishedCount(m) === 1, 15_000, "run_finished");
      const [draft] = draftsIn(b.messages);
      expect(draft?.text.length).toBeGreaterThan(0);
      expect(SLOW_REPLY.startsWith(draft?.text ?? "x")).toBe(true);
      // the route on the api replica read the same draft, at least as far
      expect(route[0]?.text.startsWith(draft?.text ?? "x")).toBe(true);
      expect((await resumed).text).toBe(SLOW_REPLY);
    } finally {
      a.close();
      b?.close();
    }
  });

  it("api 副本收到 worker 副本运行的全部增量与事件；停机时关闭进行中的流", async () => {
    await resetDb();
    await account("owner");
    const owner = await login(api, "owner");
    const orgId = await createOrgWithProviders(api, owner.req);
    const agentId = await createAgent(owner.req, orgId);
    const convId = await createConv(owner.req, orgId, agentId);

    const s = await openSse(streamUrl(api, orgId, convId), { cookie: owner.cookie() });
    try {
      await postMessage(owner.req, orgId, convId, "echo:across replicas");
      await s.until((m) => finishedCount(m) === 1, 15_000, "run_finished");
      const evs = eventsIn(s.messages);
      expect(evs.map((e) => e.seq)).toEqual((await eventsOf(db, convId)).map((e) => e.seq));
      const text = deltasIn(s.messages)
        .filter((d) => d.delta === "text")
        .map((d) => d.text)
        .join("");
      expect(text).toBe("across replicas");
      expect(textOf(evs.find((e) => e.type === "assistant_message"))).toBe("across replicas");

      // 停机：进行中的 SSE 连接被关闭，不拖满 HTTP 停机预算
      const t0 = Date.now();
      await api.close();
      await s.ended;
      expect(Date.now() - t0).toBeLessThan(3_000);
    } finally {
      s.close();
    }
  });
});

describe("会话 SSE：凭据复核（R35）", () => {
  let a: TestKernel;
  let b: TestKernel;

  beforeAll(async () => {
    [a, b] = await Promise.all([
      startKernel(runConfig(urls(), { roles: ["api", "worker"], runtime: STREAM_RUNTIME })),
      startKernel(runConfig(urls(), { roles: ["api"], runtime: STREAM_RUNTIME })),
    ]);
  });
  afterAll(async () => {
    await Promise.all([a?.close(), b?.close()]);
  });

  async function setup() {
    await resetDb();
    const ownerId = await account("owner");
    const owner = await login(a, "owner");
    const orgId = await createOrgWithProviders(a, owner.req);
    const agentId = await createAgent(owner.req, orgId);
    const convId = await createConv(owner.req, orgId, agentId);
    return { ownerId, owner, orgId, convId };
  }

  const errorsIn = (msgs: SseMessage[]) =>
    msgs
      .filter((m) => m.event === "error")
      .map((m) => JSON.parse(m.data as string) as { code: string });

  async function endsWithin(s: SseClient, ms: number): Promise<void> {
    await vi.waitFor(() => expect(s.isEnded()).toBe(true), { timeout: ms, interval: 25 });
  }

  it("在另一副本登出 → 一个复核周期内收到 event: error（auth.session_revoked），流结束", async () => {
    const { owner, orgId, convId } = await setup();
    const s = await openSse(streamUrl(a, orgId, convId), { cookie: owner.cookie() });
    try {
      expect(s.status).toBe(200);
      // a recheck period must pass: the stream must stay open before the logout
      await sleep(300);
      expect(s.isEnded()).toBe(false);
      const out = await asUser(b.http, owner.jar)({ method: "POST", url: "/api/v1/auth/logout" });
      expect(out.statusCode).toBe(204);
      await endsWithin(s, 2_000);
      expect(errorsIn(s.messages)).toEqual([{ code: "auth.session_revoked" }]);
      expect(s.messages.at(-1)?.event).toBe("error");
    } finally {
      s.close();
    }
  });

  it("个人令牌被吊销 → 流以 error 帧结束；吊销后的令牌不能再建立流", async () => {
    const { ownerId, orgId, convId } = await setup();
    const tokens = apiTokensFor(db);
    const { token, record } = await tokens.createPersonal(ownerId, { name: "cli" });
    const url = streamUrl(b, orgId, convId);
    const s = await openSse(url, { authorization: `Bearer ${token}` });
    try {
      expect(s.status).toBe(200);
      // a recheck period must pass: the stream must stay open before the revocation
      await sleep(300);
      expect(s.isEnded()).toBe(false);
      await tokens.revoke(record.id, { accountId: ownerId });
      await endsWithin(s, 2_000);
      expect(errorsIn(s.messages)).toEqual([{ code: "auth.required" }]);
    } finally {
      s.close();
    }
    const again = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
    expect(again.status).toBe(401);
  });

  it("access token 到期但会话仍有效 → 流不结束，继续推送", async () => {
    const { ownerId, owner, orgId, convId } = await setup();
    // 与内核相同的密钥，签发 access token 只有 2 秒寿命的会话（配置下限是 60 秒，测试直接构造服务）
    const shortLived = sessionsFor(db, redis, createKeyring(Buffer.alloc(32, 7), []), {
      accessTtlSeconds: 2,
      refreshTtlDays: 1,
    });
    const issued = await shortLived.create(ownerId, {});
    const cookie = `cap_at=${encodeURIComponent(issued.accessToken)}`;
    const s = await openSse(streamUrl(a, orgId, convId), { cookie });
    try {
      expect(s.status).toBe(200);
      // the token's real 2 s lifetime must elapse (the session service has no injected clock)
      await sleep(2_600);
      // 令牌已过期：新请求被拒，但已建立的流仍在
      const expired = await fetch(streamUrl(a, orgId, convId), { headers: { cookie } });
      expect(expired.status).toBe(401);
      expect(((await expired.json()) as { error: { code: string } }).error.code).toBe(
        "auth.token_expired",
      );
      expect(s.isEnded()).toBe(false);
      expect(errorsIn(s.messages)).toEqual([]);
      await postMessage(owner.req, orgId, convId, "echo:still here");
      await s.until((m) => finishedCount(m) === 1, 15_000, "run_finished after expiry");
      // 会话本身被吊销后照样关闭
      await shortLived.revoke(issued.sessionId);
      await endsWithin(s, 2_000);
      expect(errorsIn(s.messages)).toEqual([{ code: "auth.session_revoked" }]);
    } finally {
      s.close();
    }
  });

  it("慢客户端（不读数据）积压超限 → 服务端销毁连接，不等客户端", async () => {
    const { owner, orgId, convId } = await setup();
    // 独立的 api 副本：除了这条慢连接没有别的连接（其他测试留下的 keep-alive 空闲连接会干扰计数）
    const c = await startKernel(runConfig(urls(), { roles: ["api"], runtime: STREAM_RUNTIME }));
    const port = c.port as number;
    expect(await c.http.connections()).toBe(0);
    const sock = connect(port, "127.0.0.1");
    sock.on("error", () => {});
    try {
      await new Promise<void>((resolve) => sock.once("connect", () => resolve()));
      sock.write(
        `GET /api/v1/orgs/${orgId}/conversations/${convId}/stream HTTP/1.1\r\n` +
          `Host: 127.0.0.1\r\nCookie: ${owner.cookie()}\r\n\r\n`,
      );
      const head = await new Promise<string>((resolve) =>
        sock.once("data", (d: Buffer) => resolve(d.toString())),
      );
      expect(head).toMatch(/^HTTP\/1\.1 200/);
      sock.pause(); // 之后不再读：TCP 窗口填满后服务端的写入只能积压在进程内
      expect(await c.http.connections()).toBe(1);

      const channel = `cap:kernel:${conversationTopic(convId)}`;
      const text = "x".repeat(64 * 1024);
      const msg = JSON.stringify({ kind: "delta", runId: "r", step: 1, delta: "text", text });
      for (let i = 0; i < 480; i++) await redis.publish(channel, msg); // ≈30 MiB

      await waitFor(
        async () => (await c.http.connections()) === 0,
        10_000,
        "server to destroy the slow connection",
      );
      await waitFor(
        async () => Number((await redis.pubsub("NUMSUB", channel))[1]) === 0,
        5_000,
        "unsubscribe",
      );
    } finally {
      sock.destroy();
      await c.close();
    }
  });
});

describe("streaming tool input, end to end (spec 2026-11-26)", () => {
  // model-fake streams every tool call as tool_call_start + tool_call_delta, and
  // `streamtool:<ms>:<name>:<json>` pauses between the fragments. The kernel publishes bus deltas
  // `tool_start` / `tool_input` / `tool_base`, keeps the live draft (SSE `event: draft`, the draft
  // route) and, for the builtin `Write` after its file_path closed, reads a display-only base from
  // the device (a `write_base` kernel read) when the conversation had read the file unchanged.
  // Nothing streamed reaches the log or the model.
  const capture = captureProviderRequests();
  let k: TestKernel;
  let root: string;
  let owner: Req;
  let ownerCookie: () => string;
  let orgId: string;
  let agentId: string;
  let workspace: string | undefined;
  const openConv = (convId: string) =>
    openToolSse(
      `http://127.0.0.1:${k.port}/api/v1/orgs/${orgId}/conversations/${convId}/stream`,
      ownerCookie(),
    );

  beforeAll(async () => {
    capture.install();
    installHold();
    await resetDb();
    root = await mkdtemp(join(tmpdir(), "cap-streaming-tool-input-"));
    k = await startKernel(
      runConfig(urls(), {
        roles: ["api", "worker"],
        extensions: [MODEL_FAKE, SANDBOX_FAKE],
        extensionConfig: { "device-fake": { root } },
        runtime: STREAM_RUNTIME,
      }),
    );
    await account("owner");
    const session = await login(k, "owner");
    owner = session.req;
    ownerCookie = session.cookie;
    orgId = await createOrgWithProviders(k, owner);
    const created = await owner({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/agents`,
      payload: {
        definition: {
          name: "Writer",
          instructions: "Write files.",
          model: { provider: "model-fake", model: "fake-1" },
          disabledTools: onlyBuiltins(
            ["Read", "Write", "Agent"].map((name) => ({ kind: "builtin" as const, name })),
          ),
        },
        visibility: "org",
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    agentId = (created.json() as { agent: { id: string } }).agent.id;
  });
  afterAll(async () => {
    uninstallHold();
    capture.restore();
    await k?.close();
    if (root) await rm(root, { recursive: true, force: true });
  });
  beforeEach(() => {
    clearHold();
    capture.reset();
  });

  /** The host directory of the owner's device `/workspace` (the first call starts the device). */
  async function workspaceDir(): Promise<string> {
    if (workspace !== undefined) return workspace;
    const conv = await createConv(owner, orgId, agentId);
    await postMessage(
      owner,
      orgId,
      conv,
      `tool:Read:${JSON.stringify({ file_path: "/workspace/none.txt" })}`,
    );
    await waitForTerminal(db, conv, 1, 30_000);
    const dirs = await readdir(join(root, "filesystems"));
    expect(dirs).toHaveLength(1);
    workspace = join(root, "filesystems", dirs[0] as string, "workspace");
    return workspace;
  }

  async function onDevice(name: string, content: string): Promise<string> {
    await writeFile(join(await workspaceDir(), name), content);
    return `/workspace/${name}`;
  }

  /** A conversation that has read `path` (one run, finished). */
  async function conversationThatRead(path: string): Promise<string> {
    const conv = await createConv(owner, orgId, agentId);
    await postMessage(owner, orgId, conv, `tool:Read:${JSON.stringify({ file_path: path })}`);
    await waitForTerminal(db, conv, 1, 30_000);
    const result = ofType(await eventsOf(db, conv), "tool_result").at(-1);
    expect(result?.payload.isError).toBe(false);
    return conv;
  }

  /** Read-only operations have no intent. Observe the full read, including the provider callback. */
  function observeBaseReads() {
    const reads = vi.spyOn(k.app.get(SandboxService), "withKernelRead");
    onTestFinished(() => {
      reads.mockRestore();
    });
    return (conv: string, runId?: string) =>
      reads.mock.calls.flatMap(([, read], index) =>
        read.purpose === "write_base" &&
        read.claim.conversationId === conv &&
        (runId === undefined || read.claim.runId === runId)
          ? [reads.mock.settledResults[index]?.type]
          : [],
      );
  }

  const toolRows = (conv: string) =>
    db
      .selectFrom("sandbox_operation_intents")
      .select(["operation_id", "method", "state", "call_id", "created_at"])
      .where("conversation_id", "=", conv)
      .where("call_id", "is not", null)
      .orderBy("created_at")
      .execute();

  /**
   * Posts a streamed Write on `conv` with a subscriber open and the provider stream held (see
   * {@link Hold}); `whileHeld` observes the held stream, then the hold is released and the run is
   * waited for. Returns the subscriber and the log.
   */
  async function runStreamed(
    conv: string,
    input: unknown,
    opts: { at?: number; whileHeld?: (sse: Sse) => Promise<void> } = {},
  ) {
    const h = armHold(opts.at);
    const sse = await openConv(conv);
    try {
      sse.after = await postMessage(owner, orgId, conv, streamedWrite(input));
      await opts.whileHeld?.(sse);
    } finally {
      h.release();
    }
    await sse.until(finishedAfter(sse.after), "run_finished");
    return { sse, events: await eventsOf(db, conv) };
  }
  /** Held after `HELD_AT` fragments: past the closed path, long before the input ends. */
  const HELD_AT = 14;
  const heldForBase = { at: HELD_AT, whileHeld: (s: Sse) => s.until(baseSeen, "the tool_base") };
  const heldAtEnd = (input: unknown) => ({
    whileHeld: (s: Sse) => s.until(inputComplete(input), "the whole input"),
  });

  // ---- cases ----

  describe("a streaming Write", () => {
    it("publishes start, input and a base; the log and the result equal a non-streamed run's", async () => {
      const path = await onDevice("a.py", "print('old')\n");
      const conv = await conversationThatRead(path);
      const input = writeInput(path);
      const { sse, events } = await runStreamed(conv, input, heldForBase);
      sse.close();

      const deltas = toolDeltas(sse.messages);
      const starts = deltas.filter((d) => d.delta === "tool_start");
      expect(starts).toHaveLength(1);
      expect(starts[0]?.name).toBe("Write");
      const callId = starts[0]?.callId as string;
      const inputs = deltas.filter((d) => d.delta === "tool_input" && d.callId === callId);
      expect(inputs.length).toBeGreaterThan(2);
      // contiguous offsets whose join is the logged input
      let joined = "";
      for (const d of inputs) {
        expect(d.offset).toBe(joined.length);
        joined += d.text;
      }
      const call = ofType(events, "assistant_message")
        .flatMap((e) => e.payload.content)
        .find((b) => b.type === "tool_call" && b.name === "Write");
      // the streamed call id is the logged call's
      expect(call?.type === "tool_call" && call.id).toBe(callId);
      expect(JSON.parse(joined)).toEqual(input);
      expect(call?.type === "tool_call" && call.input).toEqual(input);
      // exactly one base: the content the conversation read
      const bases = deltas.filter((d) => d.delta === "tool_base");
      expect(bases).toHaveLength(1);
      expect(bases[0]).toMatchObject({
        callId,
        text: "print('old')\n",
        sha256: sha("print('old')\n"),
      });
      // it came while the model was still streaming (the hold), after the call started
      expect(deltas[0]?.delta).toBe("tool_start");
      expect(deltas.indexOf(bases[0] as ToolDelta)).toBeLessThan(deltas.length - 1);
      expect(await readFile(join(await workspaceDir(), "a.py"), "utf8")).toBe(NEW_CONTENT);

      // the same call without streaming: the same assistant message and result
      await onDevice("a.py", "print('old')\n");
      const plain = await conversationThatRead(path);
      await postMessage(owner, orgId, plain, `tool:Write:${JSON.stringify(input)}`);
      await waitForTerminal(db, plain, 2, 30_000);
      const plainEvents = await eventsOf(db, plain);
      const norm = (evs: ConversationEvent[]) => {
        const a = ofType(evs, "assistant_message")
          .at(-1)
          ?.payload.content.map((b) =>
            b.type === "tool_call" ? { name: b.name, input: b.input } : b,
          );
        const r = ofType(evs, "tool_result").at(-1);
        return { a, r: { content: r?.payload.content, isError: r?.payload.isError } };
      };
      expect(norm(events)).toEqual(norm(plainEvents));
      expect(norm(events).r.isError).toBe(false);
    });

    it("is zero drift: reconstruct equals the requests the provider received", async () => {
      const path = await onDevice("drift.py", "x = 1\n");
      capture.reset();
      const conv = await conversationThatRead(path);
      const { sse } = await runStreamed(conv, writeInput(path), heldForBase);
      sse.close();
      const runId = (await runsOf(db, conv)).at(-1)?.id as string;
      const snap = await takeSnapshot(db, orgId, conv, runId, 4_194_304);
      const calls = ofType(toEvents(snap) as ConversationEvent[], "model_call");
      const sent: ModelRequest[] = capture.sent;
      expect(calls).toHaveLength(sent.length);
      expect(sent.length).toBeGreaterThan(0);
      const registry = k.app.get(ProviderRegistry);
      for (const [i, c] of calls.entries()) {
        const info = (
          await withOrgScope(orgId, () =>
            registry.resolve(orgId, { provider: c.payload.provider, model: c.payload.model }),
          )
        ).info;
        const out = reconstructRequest(snap, c.seq, { model: info });
        expect(out.drift).toEqual([]);
        expect(out.request).toEqual(sent[i]);
      }
      // the streamed input never reached the log as its own event
      const types = (await eventsOf(db, conv)).map((e) => String(e.type));
      expect(types.some((t) => t.startsWith("tool_input") || t === "tool_base")).toBe(false);
    });

    it("gives no base for an unread file or a new file; the Write runs as before", async () => {
      const baseReads = observeBaseReads();
      const existing = await onDevice("unread.py", "keep me\n");
      // positive control, same app: a conversation that read a file gets its base while held
      const readPath = await onDevice("control.py", "control\n");
      const control = await conversationThatRead(readPath);
      const withBase = await runStreamed(control, writeInput(readPath), heldForBase);
      withBase.sse.close();
      expect(toolDeltas(withBase.sse.messages).filter((d) => d.delta === "tool_base")).toHaveLength(
        1,
      );
      expect(baseReads(control).length).toBeGreaterThan(0);

      // an existing file the conversation never read: the held stream completes, no read was made
      const conv = await createConv(owner, orgId, agentId);
      const first = await runStreamed(conv, writeInput(existing), heldAtEnd(writeInput(existing)));
      first.sse.close();
      expect(baseReads(conv)).toEqual([]);
      expect(toolDeltas(first.sse.messages).some((d) => d.delta === "tool_base")).toBe(false);
      expect(toolDeltas(first.sse.messages).some((d) => d.delta === "tool_start")).toBe(true);
      const refused = ofType(first.events, "tool_result").at(-1);
      expect(refused?.payload.isError).toBe(true);
      expect(await readFile(join(await workspaceDir(), "unread.py"), "utf8")).toBe("keep me\n");

      // a new file: nothing was read, nothing is there
      const fresh = await createConv(owner, orgId, agentId);
      const fresh_in = writeInput("/workspace/brand-new.py");
      const second = await runStreamed(fresh, fresh_in, heldAtEnd(fresh_in));
      second.sse.close();
      expect(baseReads(fresh)).toEqual([]);
      expect(toolDeltas(second.sse.messages).some((d) => d.delta === "tool_base")).toBe(false);
      expect(ofType(second.events, "tool_result").at(-1)?.payload, "new file result").toMatchObject(
        {
          isError: false,
        },
      );
      expect(await readFile(join(await workspaceDir(), "brand-new.py"), "utf8")).toBe(NEW_CONTENT);
    });

    it("restores tools for a subscriber that joins mid-call, then sends later deltas only", async () => {
      const path = await onDevice("mid.py", "mid = 0\n");
      const conv = await conversationThatRead(path);
      const input = writeInput(path);
      const finalJson = JSON.stringify(input);
      let second: Sse | undefined;
      let t: DraftTool | undefined;
      // held past the base: the second subscriber joins while the call is still streaming
      const { sse: first } = await runStreamed(conv, input, {
        at: HELD_AT,
        whileHeld: async (s) => {
          await s.until(baseSeen, "the tool_base");
          const runId = toolDeltas(s.messages)[0]?.runId as string;
          // the draft route has the call while it still streams; its writes are coalesced (a window
          // of 200 ms), so wait until it holds the base the stream already published
          const draftUrl = `/api/v1/orgs/${orgId}/conversations/${conv}/runs/${runId}/draft`;
          const routeDraft = await waitFor(
            async () => {
              const route = await owner({ method: "GET", url: draftUrl });
              expect(route.statusCode).toBe(200);
              const d = (route.json() as { drafts: DraftFrame[] }).drafts[0];
              return d?.tools[0]?.base !== undefined ? d : null;
            },
            10_000,
            "the draft route to hold the base",
          );
          expect(routeDraft.tools.length).toBeGreaterThan(0);
          expect(routeDraft.tools[0]?.name).toBe("Write");
          expect(finalJson.startsWith(routeDraft.tools[0]?.input as string)).toBe(true);

          second = await openConv(conv);
          second.after = s.after;
          await second.until((m) => draftFrames(m).length > 0, "the draft frame");
          t = (draftFrames(second.messages)[0] as DraftFrame).tools[0];
        },
      });
      first.close();
      const joined = second as Sse;
      await joined.until(finishedAfter(joined.after), "run_finished");
      joined.close();
      const draftTool = t as DraftTool;
      expect(draftTool.name).toBe("Write");
      expect(draftTool.input.length).toBeGreaterThan(0);
      expect(draftTool.input.length).toBeLessThan(finalJson.length);
      expect(finalJson.startsWith(draftTool.input)).toBe(true);
      expect(draftTool.base?.text).toBe("mid = 0\n");
      expect(draftTool.base?.sha256).toBe(sha("mid = 0\n"));
      // later deltas only: no second start or base; each continues the draft and the last one ends
      // the input (a delta published inside a coalescing window may sit past the draft: a client
      // asks the draft route again, so only the text is checked here)
      const later = toolDeltas(joined.messages);
      expect(later.some((d) => d.delta === "tool_start" || d.delta === "tool_base")).toBe(false);
      expect(later.length).toBeGreaterThan(0);
      for (const d of later) {
        const offset = d.offset as number;
        expect(d.text).toBe(finalJson.slice(offset, offset + (d.text as string).length));
      }
      const last = later.at(-1) as ToolDelta;
      expect((last.offset as number) + (last.text as string).length).toBe(finalJson.length);
    });

    it("settles every base read before the Write begins its durable operation", async () => {
      const path = await onDevice("order.py", "order = 1\n");
      const conv = await conversationThatRead(path);
      const baseReads = observeBaseReads();
      const intents = k.app.get(SandboxOperationIntents);
      const begin = intents.begin.bind(intents);
      const atWrite: ReturnType<typeof baseReads>[] = [];
      const spy = vi.spyOn(intents, "begin").mockImplementation((...args) => {
        const [ctx, invocation, , operation] = args;
        if (ctx.holderConversationId === conv && operation === "writeFile")
          atWrite.push(baseReads(conv, invocation.claim.runId));
        return begin(...args);
      });
      onTestFinished(() => {
        spy.mockRestore();
      });
      const { sse, events } = await runStreamed(conv, writeInput(path), heldForBase);
      sse.close();
      const runId = ofType(events, "assistant_message").at(-1)?.runId as string;
      const reads = baseReads(conv, runId);
      expect(reads.length).toBeGreaterThan(0);
      for (const state of reads) expect(state).toBe("fulfilled");
      // Compare with the snapshot at dispatch to catch late starts as well as pending reads.
      expect(atWrite).toEqual([reads]);
      const writes = (await toolRows(conv)).filter((r) => r.method === "writeFile");
      expect(writes).toHaveLength(1);
      expect(writes[0]?.state).toBe("completed");
    });
  });

  describe("a content-first Write (spec 2026-11-27)", () => {
    /** Most of NEW_CONTENT's lines and an old tail: an overwrite the guess should find. */
    const NEAR = `${NEW_CONTENT.split("\n").slice(0, 10).join("\n")}\nold tail\n`;

    it("guesses the file it overwrites while the content streams, then confirms it", async () => {
      const path = await onDevice("guess.py", NEAR);
      const conv = await conversationThatRead(path);
      const input = contentFirstInput(path);
      const { sse, events } = await runStreamed(conv, input, {
        at: pastContent(input),
        whileHeld: async (s) => {
          await s.until(baseSeen, "the guessed tool_base");
          // held before the path closed: no verdict yet
          expect(toolDeltas(s.messages).some((d) => d.delta === "tool_base_verdict")).toBe(false);
        },
      });
      sse.close();
      const deltas = toolDeltas(sse.messages);
      const bases = deltas.filter((d) => d.delta === "tool_base");
      expect(bases).toHaveLength(1);
      expect(bases[0]).toMatchObject({ text: NEAR, sha256: sha(NEAR), guess: { path } });
      const verdicts = deltas.filter((d) => d.delta === "tool_base_verdict");
      expect(verdicts).toEqual([
        expect.objectContaining({ callId: bases[0]?.callId, confirmed: true }),
      ]);
      expect(deltas.indexOf(bases[0] as ToolDelta)).toBeLessThan(
        deltas.indexOf(verdicts[0] as ToolDelta),
      );
      // the call runs as ever
      expect(ofType(events, "tool_result").at(-1)?.payload.isError).toBe(false);
      expect(await readFile(join(await workspaceDir(), "guess.py"), "utf8")).toBe(NEW_CONTENT);
    });

    it("withdraws the guess when the path names another file", async () => {
      const path = await onDevice("near.py", NEAR);
      const conv = await conversationThatRead(path);
      const input = contentFirstInput("/workspace/elsewhere.py");
      const { sse } = await runStreamed(conv, input, {
        at: pastContent(input),
        whileHeld: (s) => s.until(baseSeen, "the guessed tool_base"),
      });
      sse.close();
      const deltas = toolDeltas(sse.messages);
      expect(deltas.filter((d) => d.delta === "tool_base")).toEqual([
        expect.objectContaining({ guess: { path } }),
      ]);
      expect(deltas.filter((d) => d.delta === "tool_base_verdict")).toEqual([
        expect.objectContaining({ confirmed: false }),
      ]);
      expect(await readFile(join(await workspaceDir(), "elsewhere.py"), "utf8")).toBe(NEW_CONTENT);
    });

    it("guesses nothing for content unlike every file the conversation read", async () => {
      const path = await onDevice("unlike.py", "nothing\nalike\nhere\n");
      const conv = await conversationThatRead(path);
      const input = contentFirstInput("/workspace/fresh-guess.py");
      const { sse } = await runStreamed(conv, input, heldAtEnd(input));
      sse.close();
      const deltas = toolDeltas(sse.messages);
      expect(deltas.some((d) => d.delta === "tool_base" || d.delta === "tool_base_verdict")).toBe(
        false,
      );
    });
  });

  // The step-level behaviors that need a stream end or a failure at a chosen moment (the read is
  // awaited by its step with its signal aborted, a reset cancels it, an eval conversation never gets
  // a reader, a sub-agent does) are covered in model-call.test.ts ("streaming Write base reads"):
  // a conversation of kind eval has no route to send a message to, and model-fake can neither fail a
  // tool call mid-stream nor script a sub-agent's second turn.
});
