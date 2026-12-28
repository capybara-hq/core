import { randomBytes } from "node:crypto";
import { getEventListeners } from "node:events";
import type { ExtensionPointRef, FilePreviewArgs } from "@capybara-hq/plugin-sdk";
import { secret, ToolError, WebProviderError } from "@capybara-hq/plugin-sdk";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { HookRegistry, type HookSource } from "../../src/extensions/hooks.js";
import { InflightTracker } from "../../src/extensions/inflight.js";
import { contextCodec, contextReply } from "../../src/extensions/isolated/codecs/context.js";
import {
  COUNTER_READ_TIMEOUT_MS,
  counterAck,
  counterCodec,
  counterReadReply,
  counterReadRequest,
  counterRequest,
} from "../../src/extensions/isolated/codecs/counter.js";
import { directoryCodec, directoryReply } from "../../src/extensions/isolated/codecs/directory.js";
import {
  filePreviewCodec,
  previewInvocationRequest,
  previewReply,
  previewSources,
  pullPreview,
  readPreview,
} from "../../src/extensions/isolated/codecs/file-preview.js";
import {
  CODEC_CONTROL_BYTES,
  CODEC_CREDIT_BYTES,
  CodecCreditWindow,
  encodeCodecFrame,
  validateCodecFrame,
} from "../../src/extensions/isolated/codecs/framing.js";
import {
  policyDecision,
  policyRequest,
  policyVerdict,
  pullPolicy,
  readPolicy,
} from "../../src/extensions/isolated/codecs/hooks.js";
import {
  CODEC_SINK_CHUNK_BYTES,
  CODEC_SINK_MAX_BYTES,
  type CodecAdmissionScope,
  CodecInvocation,
  CodecRegistry,
  type CodecScope,
  CodecSink,
  CodecSinkBudget,
} from "../../src/extensions/isolated/codecs/index.js";
import { projectProviderConfig } from "../../src/extensions/isolated/codecs/provider-config.js";
import {
  pushApps,
  pushAppsRequest,
  pushDeliveryRequest,
  pushProviderCodec,
  pushReply,
} from "../../src/extensions/isolated/codecs/push-provider.js";
import {
  triggerLink,
  triggerSourceCodec,
  triggerVisibilityBatches,
  triggerVisible,
} from "../../src/extensions/isolated/codecs/trigger-source.js";
import {
  fetchReply,
  fetchRequest,
  runFetch,
  WEB_FETCH_MAX_CHARS,
  WEB_FETCH_MAX_MS,
  WEB_FETCH_NET_LIMIT,
  webFetchChars,
  webFetchCodec,
  webFetchSinkBytes,
} from "../../src/extensions/isolated/codecs/web-fetch.js";
import {
  runSearch,
  searchReply,
  searchRequest,
  webSearchCodec,
} from "../../src/extensions/isolated/codecs/web-search.js";
import { IsolatedLaneColdStart } from "../../src/extensions/isolated/cold-start.js";
import { PushDeliveryBinding } from "../../src/extensions/isolated/push-broker.js";
import {
  decodeFrame,
  HEADER_BYTES,
  IsolatedRpcError,
  jsonBytes,
  RpcByteChunk,
  type RpcFrame,
  readFrameHeader,
} from "../../src/extensions/isolated/rpc-frame.js";

vi.mock("node:crypto", async (importOriginal) => {
  const crypto = await importOriginal<typeof import("node:crypto")>();
  return { ...crypto, randomBytes: vi.fn(crypto.randomBytes) };
});

const scope: CodecScope = {
  invocation: "call",
  lane: "lane",
  role: "api",
  mode: "org",
  revision: "revision",
  orgId: "org",
};

function invocation(
  options: Partial<ConstructorParameters<typeof CodecInvocation<string, string>>[1]> = {},
  owner: CodecAdmissionScope = scope,
) {
  return new CodecInvocation<string, string>(owner, {
    parentDeadline: performance.now() + 100,
    maxTimeoutMs: 200,
    maxReferences: 4,
    ...options,
  });
}

describe("isolated codec registry", () => {
  it("starts empty and resolves only explicitly registered versions", () => {
    const registry = new CodecRegistry();
    const method = { maxTimeoutMs: 100 };
    expect(registry.get("model-provider@2")).toBeUndefined();
    registry.register({ point: "model-provider@2", methods: { stream: method } });
    method.maxTimeoutMs = 200;
    expect(registry.get("model-provider@2")?.methods.stream).toEqual({ maxTimeoutMs: 100 });
    expect(registry.get("model-provider@1")).toBeUndefined();
    expect(() => registry.register({ point: "model-provider@1", methods: {} })).toThrow(
      IsolatedRpcError,
    );
    const malformed = "private invalid point" as ExtensionPointRef;
    expect(() => registry.register({ point: malformed, methods: {} })).toThrow(
      new IsolatedRpcError("invalid"),
    );
    expect(() => registry.register({ point: "model-provider@2", methods: {} })).toThrow();
    expect(() =>
      registry.register({ point: "channel@1", methods: { connect: { maxTimeoutMs: Infinity } } }),
    ).toThrow();
  });

  it("lets only a leased method run past the unary RPC ceiling (3.2e)", () => {
    const registry = new CodecRegistry();
    expect(() =>
      registry.register({ point: "channel@1", methods: { connect: { maxTimeoutMs: 60_001 } } }),
    ).toThrow(new IsolatedRpcError("invalid"));
    registry.register({
      point: "channel@1",
      methods: { connect: { maxTimeoutMs: 600_000, lease: true }, ping: { maxTimeoutMs: 60_000 } },
    });
    expect(registry.get("channel@1")?.methods).toEqual({
      connect: { maxTimeoutMs: 600_000, lease: true },
      ping: { maxTimeoutMs: 60_000 },
    });
  });
});

const reply = (payload: unknown): RpcFrame => ({ v: 1, id: 1, t: "reply", payload });

function validateEncoded(frame: Buffer) {
  const { length, binary } = readFrameHeader(frame);
  expect(length).toBe(frame.length - HEADER_BYTES);
  validateCodecFrame(decodeFrame(frame.subarray(HEADER_BYTES), binary, 100), length);
}

describe("isolated codec framing", () => {
  it("measures the whole Control envelope in UTF-8 bytes on both paths", () => {
    const overhead = Buffer.byteLength(JSON.stringify(reply("")));
    const padding = CODEC_CONTROL_BYTES - overhead;
    const payload = "é".repeat(Math.floor(padding / 2)) + "a".repeat(padding % 2);
    const frame = encodeCodecFrame(reply(payload));
    expect(frame.byteLength).toBe(CODEC_CONTROL_BYTES + HEADER_BYTES);
    validateEncoded(frame);
    expect(() => encodeCodecFrame(reply(`${payload}a`))).toThrow("Invalid isolated RPC frame");
    expect(() => validateCodecFrame(reply(`${payload}a`), CODEC_CONTROL_BYTES + 1)).toThrow(
      "Invalid isolated RPC frame",
    );
  });

  it("caps raw Credit chunks and reports errors without frame contents", () => {
    const chunk = (size: number) =>
      reply(new RpcByteChunk("private metadata", new Uint8Array(size)));
    validateEncoded(encodeCodecFrame(chunk(CODEC_CREDIT_BYTES)));
    expect(() => encodeCodecFrame(chunk(CODEC_CREDIT_BYTES + 1))).toThrow(
      /^Invalid isolated RPC frame$/,
    );
    expect(() => validateCodecFrame(chunk(CODEC_CREDIT_BYTES + 1), CODEC_CONTROL_BYTES)).toThrow(
      /^Invalid isolated RPC frame$/,
    );
    expect(() => encodeCodecFrame(chunk(0))).toThrow(/^Invalid isolated RPC frame$/);
    expect(() =>
      encodeCodecFrame(reply(new RpcByteChunk("s".repeat(CODEC_CONTROL_BYTES), new Uint8Array(1)))),
    ).toThrow(/^Invalid isolated RPC frame$/);
  });

  it("accounts for credit and total bytes independently in each direction", () => {
    const upload = new CodecCreditWindow(CODEC_CREDIT_BYTES + 8);
    const download = new CodecCreditWindow(CODEC_CREDIT_BYTES + 8);
    expect(() => upload.consume(1)).toThrow("budget exhausted");
    upload.grant(CODEC_CREDIT_BYTES + 2);
    expect(() => download.consume(1)).toThrow("budget exhausted");
    expect(() => upload.consume(CODEC_CREDIT_BYTES + 1)).toThrow("Invalid isolated RPC frame");
    upload.consume(CODEC_CREDIT_BYTES);
    expect(() => upload.grant(7)).toThrow("budget exhausted");
    upload.grant(6);
    upload.consume(8);
    expect(() => upload.grant(1)).toThrow("budget exhausted");
    expect(() => upload.consume(1)).toThrow("budget exhausted");
    download.grant(1);
    expect(() => download.grant(Number.MAX_SAFE_INTEGER + 1)).toThrow("Invalid isolated RPC frame");
    expect(() => download.consume(0)).toThrow("Invalid isolated RPC frame");
    download.consume(1);
  });
});

describe("isolated codec invocation", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    vi.clearAllMocks();
  });
  afterEach(() => vi.useRealTimers());

  it("uses 128 bits of cryptographic randomness for each distinct handle and callback ID", () => {
    const owned = invocation({ maxReferences: 512 });
    const ids = Array.from({ length: 256 }, () => [
      owned.issueHandle("resource"),
      owned.issueCallback("handler"),
    ]).flat();
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every((id) => /^[a-f0-9]{32}$/.test(id))).toBe(true);
    expect(randomBytes).toHaveBeenCalledTimes(ids.length);
    expect(vi.mocked(randomBytes).mock.calls.every(([size]) => size === 16)).toBe(true);
    owned.close();
  });

  it("refuses lookup and release in the same table for a mismatched requester scope", () => {
    const owned = invocation();
    const handle = owned.issueHandle("resource");
    const callback = owned.issueCallback("handler");
    expect(owned.resolveHandle(handle, scope)).toBe("resource");
    expect(owned.resolveCallback(callback, scope)).toBe("handler");
    expect(owned.resolveHandle(callback, scope)).toBeUndefined();
    expect(owned.resolveCallback(handle, scope)).toBeUndefined();
    for (const otherScope of [
      { ...scope, invocation: "other" },
      { ...scope, lane: "other" },
      { ...scope, mode: "deployment" as const },
      { ...scope, role: "worker" as const },
      { ...scope, revision: "other" },
      { ...scope, orgId: "other" },
    ]) {
      expect(owned.resolveHandle(handle, otherScope)).toBeUndefined();
      expect(owned.resolveCallback(callback, otherScope)).toBeUndefined();
      expect(owned.releaseHandle(handle, otherScope)).toBe(false);
      expect(owned.releaseCallback(callback, otherScope)).toBe(false);
    }
    expect(owned.resolveHandle(handle, { ...scope })).toBe("resource");
    expect(owned.resolveCallback(callback, { ...scope })).toBe("handler");
    expect(owned.releaseHandle(handle, scope)).toBe(true);
    expect(owned.releaseCallback(callback, scope)).toBe(true);
    owned.complete();
  });

  it("starts the budget before lane selection and binds the actual lane only once", async () => {
    const { lane, ...beforeAdmission } = scope;
    const owned = invocation({}, beforeAdmission);
    expect(() => owned.issueHandle("resource")).toThrow(IsolatedRpcError);
    await vi.advanceTimersByTimeAsync(25);
    expect(owned.remainingMs()).toBe(75);
    expect(() => owned.bindLane({ ...scope, mode: "deployment" })).toThrow(IsolatedRpcError);
    owned.bindLane({ ...beforeAdmission, lane });
    const handle = owned.issueHandle("resource");
    const callback = owned.issueCallback("handler");
    expect(() => owned.bindLane({ ...scope, lane: "elsewhere" })).toThrow(IsolatedRpcError);
    expect(owned.resolveHandle(handle, scope)).toBe("resource");
    expect(owned.resolveCallback(callback, scope)).toBe("handler");
    owned.complete();
  });

  it("leaves a cold lane start out of the method limit and re-bases it, capped by the parent", async () => {
    const { lane, ...beforeAdmission } = scope;
    const owned = invocation({ parentDeadline: performance.now() + 1_000, maxTimeoutMs: 100 });
    const unbound = invocation(
      { parentDeadline: performance.now() + 1_000, maxTimeoutMs: 100 },
      beforeAdmission,
    );
    expect(() => owned.suspendForColdStart()).toThrow(IsolatedRpcError);
    owned.close();
    unbound.suspendForColdStart();
    expect(unbound.deadline).toBe(performance.now() + 1_000);
    expect(() => unbound.suspendForColdStart()).toThrow(IsolatedRpcError);
    // The lane takes longer than the method limit to start: the invocation stays live.
    await vi.advanceTimersByTimeAsync(300);
    expect(unbound.signal.aborted).toBe(false);
    unbound.laneReady();
    expect(unbound.remainingMs()).toBe(100);
    unbound.bindLane({ ...beforeAdmission, lane });
    await vi.advanceTimersByTimeAsync(100);
    expect(unbound.signal.reason).toMatchObject({ code: "deadline" });

    const late = invocation(
      { parentDeadline: performance.now() + 500, maxTimeoutMs: 100 },
      beforeAdmission,
    );
    late.suspendForColdStart();
    await vi.advanceTimersByTimeAsync(450);
    late.laneReady();
    // Re-based on the ready lane, but never past the parent deadline.
    expect(late.remainingMs()).toBe(50);
    late.close();

    const failed = invocation({ parentDeadline: performance.now() + 500 }, beforeAdmission);
    failed.suspendForColdStart();
    const reason = new IsolatedRpcError("deadline");
    failed.failColdStart(reason);
    expect(failed.signal.reason).toBe(reason);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("starts the method limit at the ready lane with a lane start budget, never banking time", async () => {
    const { lane, ...beforeAdmission } = scope;
    const budget = { parentDeadline: performance.now() + 1_000, maxTimeoutMs: 100 };
    const owned = invocation({ ...budget, laneStartBudgetMs: 400 }, beforeAdmission);
    // Before the lane: the lane start budget from construction, not the method limit.
    expect(owned.deadline).toBe(performance.now() + 400);
    await vi.advanceTimersByTimeAsync(300);
    expect(owned.signal.aborted).toBe(false);
    // A cold wait changes nothing: the invocation is already before its lane.
    owned.suspendForColdStart();
    expect(owned.deadline).toBe(performance.now() + 100);
    owned.laneReady();
    // The extension gets exactly its method limit from the ready lane.
    expect(owned.remainingMs()).toBe(100);
    owned.bindLane({ ...beforeAdmission, lane });
    await vi.advanceTimersByTimeAsync(100);
    expect(owned.signal.reason).toMatchObject({ code: "deadline" });
    expect(owned.signal.reason).not.toBeInstanceOf(IsolatedLaneColdStart);

    // A fast pre-lane phase does not lend the extension its unused budget either.
    const fast = invocation({ ...budget, laneStartBudgetMs: 400 }, beforeAdmission);
    fast.laneReady();
    expect(fast.remainingMs()).toBe(100);
    fast.close();

    // Running out of the lane start budget is a cold start, not the extension's timeout.
    const cold = invocation({ ...budget, laneStartBudgetMs: 400 }, beforeAdmission);
    await vi.advanceTimersByTimeAsync(400);
    expect(cold.signal.reason).toBeInstanceOf(IsolatedLaneColdStart);
    expect(() => cold.laneReady()).toThrow(IsolatedLaneColdStart);
    expect(() => cold.remainingMs()).toThrow(IsolatedLaneColdStart);

    // The parent deadline still caps the pre-lane phase, and its expiry is a plain deadline.
    const parent = invocation(
      { parentDeadline: performance.now() + 200, maxTimeoutMs: 100, laneStartBudgetMs: 400 },
      beforeAdmission,
    );
    expect(parent.deadline).toBe(performance.now() + 200);
    await vi.advanceTimersByTimeAsync(150);
    parent.laneReady();
    expect(parent.remainingMs()).toBe(50);
    await vi.advanceTimersByTimeAsync(50);
    expect(parent.signal.reason).toMatchObject({ code: "deadline" });
    expect(parent.signal.reason).not.toBeInstanceOf(IsolatedLaneColdStart);

    // The caller's abort still ends it at once, before the lane.
    const caller = new AbortController();
    const aborted = invocation(
      {
        parentDeadline: performance.now() + 1_000,
        maxTimeoutMs: 100,
        laneStartBudgetMs: 400,
        signal: caller.signal,
      },
      beforeAdmission,
    );
    caller.abort();
    expect(aborted.signal.reason).toMatchObject({ code: "cancelled" });
    expect(() => invocation({ ...budget, laneStartBudgetMs: 0 }, beforeAdmission)).toThrow(
      IsolatedRpcError,
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it("expires and releases references under the invocation and reference deadlines", async () => {
    const owned = invocation({ maxReferences: 2 });
    const short = owned.issueHandle("short", performance.now() + 10);
    const long = owned.issueHandle("long", performance.now() + 10_000);
    expect(() => owned.issueCallback("over budget")).toThrow("budget exhausted");
    await vi.advanceTimersByTimeAsync(10);
    expect(owned.resolveHandle(short, scope)).toBeUndefined();
    const callback = owned.issueCallback("handler");
    expect(owned.releaseCallback(callback, scope)).toBe(true);
    expect(owned.resolveCallback(callback, scope)).toBeUndefined();
    expect(owned.resolveHandle(long, scope)).toBe("long");
    await vi.advanceTimersByTimeAsync(90);
    expect(owned.resolveHandle(long, scope)).toBeUndefined();
    expect(owned.referenceCount).toBe(0);
    expect(owned.signal.reason).toMatchObject({ code: "deadline" });
  });

  it.each([
    { parentMs: 100, methodMs: 50 },
    { parentMs: 50, methodMs: 100 },
  ])(
    "spends the same invocation's queue time before dispatch ($parentMs/$methodMs ms)",
    async ({ parentMs, methodMs }) => {
      const owned = invocation({
        parentDeadline: performance.now() + parentMs,
        maxTimeoutMs: methodMs,
      });
      expect(owned.remainingMs()).toBe(50);
      await vi.advanceTimersByTimeAsync(25);
      let release!: (value: string) => void;
      const reply = new Promise<string>((resolve) => {
        release = resolve;
      });
      const dispatch = vi.fn((signal: AbortSignal) => {
        expect(signal).toBe(owned.signal);
        expect(owned.remainingMs()).toBe(25);
        return reply;
      });
      const run = owned.run(dispatch);
      const checked = expect(run).rejects.toMatchObject({ code: "deadline" });
      await vi.advanceTimersByTimeAsync(25);
      await checked;
      release("late");
      expect(() => owned.remainingMs()).toThrow("deadline exceeded");
      await expect(owned.run(dispatch)).rejects.toMatchObject({ code: "deadline" });
      expect(dispatch).toHaveBeenCalledTimes(1);
    },
  );

  it("rejects a result past the monotonic deadline before the timer runs", async () => {
    let now = 1;
    const owned = invocation({ parentDeadline: 51, now: () => now });
    await expect(
      owned.run(async () => {
        now = 51;
        return "late";
      }),
    ).rejects.toMatchObject({ code: "deadline" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels pending work and clears resources without exposing the parent reason", async () => {
    const parent = new AbortController();
    const owned = invocation({ signal: parent.signal });
    const handle = owned.issueHandle("resource");
    const pending = owned.run(() => new Promise(() => {}));
    parent.abort(new Error("private reason"));
    await expect(pending).rejects.toThrow(/^Isolated RPC call cancelled$/);
    expect(owned.resolveHandle(handle, scope)).toBeUndefined();
    expect(owned.referenceCount).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves no timer or reference after 1,000 completions, cancellations and expiries", async () => {
    const invocations = Array.from({ length: 1_000 }, (_, index) => {
      const parent = new AbortController();
      const owned = invocation({ signal: parent.signal }, { ...scope, invocation: String(index) });
      owned.issueHandle("resource");
      owned.issueCallback("handler");
      return { owned, parent };
    });
    expect(vi.getTimerCount()).toBe(1_000);
    await Promise.all(
      invocations.map(async ({ owned, parent }, index) => {
        if (index % 3 === 0) {
          await expect(owned.run(async () => "success")).resolves.toBe("success");
          expect(getEventListeners(owned.signal, "abort")).toHaveLength(0);
          owned.complete();
          expect(owned.signal.reason).toMatchObject({ code: "closed" });
        }
        if (index % 3 === 1) parent.abort();
      }),
    );
    expect(vi.getTimerCount()).toBe(333);
    await vi.advanceTimersByTimeAsync(100);
    expect(vi.getTimerCount()).toBe(0);
    expect(invocations.every(({ owned }) => owned.referenceCount === 0)).toBe(true);
    expect(
      invocations.every(({ parent }) => getEventListeners(parent.signal, "abort").length === 0),
    ).toBe(true);
  });
});

describe("single-response provider codecs", () => {
  it("bounds push metadata and passes only a scoped registration handle", () => {
    const owned = invocation({ now: () => 0, parentDeadline: 100 });
    const registration = { id: "r1", platform: "ios" as const, appId: "a", token: "secret" };
    const message = {
      title: "App",
      body: "Done",
      path: "/inbox",
      threadId: "t1",
      collapseId: "event-1",
      origin: "https://example.com",
    };
    expect(pushProviderCodec.methods.apps.maxTimeoutMs).toBe(2_000);
    expect(pushProviderCodec.methods.send.maxTimeoutMs).toBe(15_000);
    expect(pushApps(["a".repeat(255)])).toHaveLength(1);
    const config = z.object({
      app: z.string(),
      token: secret(z.string()),
      missing: secret(z.string().optional()),
    });
    const publicConfig = pushAppsRequest(config, { app: "one", token: "secret", extra: "ignored" });
    expect(publicConfig).toEqual({
      publicConfig: { app: "one" },
      credentialPresent: { token: true, missing: false },
    });
    expect(() => pushApps(["a".repeat(256)])).toThrow(IsolatedRpcError);
    const openToken = vi.fn(() => registration.token);
    const binding = new PushDeliveryBinding(openToken);
    const request = pushDeliveryRequest(owned, binding, registration, message, publicConfig);
    expect(JSON.stringify(request)).not.toContain(registration.token);
    expect(owned.resolveHandle(request.registration.handle, scope)).toBe(binding);
    expect(openToken).not.toHaveBeenCalled();
    expect(
      owned.resolveHandle(request.registration.handle, { ...scope, mode: "deployment" }),
    ).toBeUndefined();
    expect(() =>
      pushReply(registration, [{ registrationId: "other", status: "delivered" }]),
    ).toThrow(IsolatedRpcError);
    expect(() =>
      pushDeliveryRequest(
        owned,
        binding,
        { ...registration, appId: "a".repeat(256) },
        message,
        publicConfig,
      ),
    ).toThrow(IsolatedRpcError);
    owned.complete();
  });

  it("keeps trigger results within the authenticated subset and plugin path", () => {
    expect(triggerSourceCodec.methods.subjectLink.maxTimeoutMs).toBe(2_000);
    expect(triggerSourceCodec.methods.visible.maxTimeoutMs).toBe(60_000);
    const accountIds = Array.from({ length: 260 }, (_, i) => `account-${i}`);
    expect(
      [
        ...triggerVisibilityBatches({
          orgId: "org",
          accountIds,
          subject: { kind: "item", id: "one", title: "Item" },
        }),
      ].map((batch) => batch.accountIds.length),
    ).toEqual([256, 4]);
    expect(triggerVisible(["one", "two"], ["two"])).toEqual(["two"]);
    expect(() => triggerVisible(["one"], ["outside"])).toThrow(IsolatedRpcError);
    expect(() => triggerVisible(["one"], ["one", "one"])).toThrow(IsolatedRpcError);
    expect(triggerLink("collab", "/p/collab/item/2")).toBe("/p/collab/item/2");
    expect(() => triggerLink("collab", "/p/collab/%2e%2e/other")).toThrow(IsolatedRpcError);
    expect(() => triggerLink("collab", "/p/collab/".padEnd(2049, "a"))).toThrow(IsolatedRpcError);
  });

  it("bounds context by UTF-8 bytes at the codec's run-start deadline", () => {
    expect(contextCodec.methods.provide.maxTimeoutMs).toBe(2_000);
    const text = "é".repeat(16_384);
    expect(contextReply({ text })).toEqual({ text });
    expect(() => contextReply({ text: `${text}a` })).toThrow(IsolatedRpcError);
  });

  it("preserves only owner-scoped local title usage across counter isolation", () => {
    const event = {
      eventId: "conversation/9",
      purpose: "title",
      orgId: "o1",
      accountId: "owner",
      conversationKind: "local",
      conversationId: "conversation",
      runId: "",
      provider: "fake",
      model: "model",
      usage: { inputTokens: 2, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 },
      occurredAt: "2026-12-08T01:00:00.000Z",
    };
    expect(counterRequest({ ...event, prompt: "private" })).toStrictEqual(event);
    for (const invalid of [
      { purpose: "step" },
      { purpose: "embedding" },
      { accountId: undefined },
      { accountId: "" },
      { conversationId: undefined },
      { conversationId: "" },
      { runId: undefined },
      { runId: "run" },
      { agentId: "agent" },
      { agentVersion: 1 },
      { parent: { conversationId: "main", runId: "run", callId: "call" } },
      { extension: "extension" },
    ]) {
      expect(() => counterRequest({ ...event, ...invalid })).toThrow(IsolatedRpcError);
    }
    const native = { ...event, conversationKind: "chat", agentId: "agent" };
    expect(counterRequest(native)).toStrictEqual(native);
  });

  it("projects only one durable usage event and preserves its id on each attempt", () => {
    expect(counterCodec.methods.report.maxTimeoutMs).toBe(60_000);
    const event = {
      eventId: "conversation/7",
      purpose: "step",
      orgId: "o1",
      provider: "fake",
      model: "model",
      usage: { inputTokens: 2, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 },
      occurredAt: "2026-12-08T01:00:00.000Z",
      prompt: "private",
    };
    expect(counterRequest(event)).toEqual(counterRequest(event));
    expect(counterRequest(event)).toMatchObject({ eventId: "conversation/7", usage: event.usage });
    expect(counterRequest(event)).not.toHaveProperty("prompt");
    expect(counterRequest({ ...event, purpose: "loop_check" })).toMatchObject({
      purpose: "loop_check",
      usage: event.usage,
    });
    expect(() => counterRequest([event, event])).toThrow(IsolatedRpcError);
    expect(() => counterAck("ignored output")).toThrow(IsolatedRpcError);
  });
});

it("delivers one report per revision and preserves the hook-only adapter", async () => {
  const payload = {
    eventId: "conversation/7",
    purpose: "step" as const,
    orgId: "o1",
    provider: "fake",
    model: "model",
    usage: { inputTokens: 2, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 },
    occurredAt: "2026-12-08T01:00:00.000Z",
  };
  const hook = vi.fn();
  const oldHook = vi.fn();
  const report = vi.fn().mockRejectedValueOnce(new Error("retry"));
  const make = (handler: typeof hook): HookSource => ({
    name: "counter",
    inflight: new InflightTracker("counter"),
    hooks: [{ mount: "usage.report", mode: "observe", handler }],
  });
  const old = make(oldHook);
  const next = {
    ...make(hook),
    provided: new Map([["counter@1" as const, { report }]]),
    permissions: { permissions: { hooks: ["usage.report"] } },
  };
  let active: HookSource[] = [old];
  const registry = new HookRegistry({
    instances: () => active,
    current: () => active.at(-1),
    enabledPlugins: async () => new Set(["counter"]),
    effectiveConfig: async () => ({ ok: true, source: "copy", config: { marker: "effective" } }),
    locks: { lease: async () => true },
    config: () => ({ hooks: { timeoutMs: 250 } }),
    log: { info() {}, warn() {}, error() {} },
  });
  const signal = new AbortController().signal;
  const deliver = async () => {
    for (const { handler } of registry.handlers("usage.report")) await handler(payload, signal);
  };
  await deliver();
  expect(oldHook).toHaveBeenCalledTimes(1);
  active = [next];
  await expect(deliver()).rejects.toThrow("retry");
  await deliver();
  expect(hook).not.toHaveBeenCalled();
  expect(report.mock.calls.map(([event]) => event.eventId)).toEqual([
    payload.eventId,
    payload.eventId,
  ]);
  expect(report.mock.calls[1]?.[2]).toEqual({ config: { marker: "effective" } });
  active = [old, next];
  await deliver();
  expect(oldHook).toHaveBeenCalledTimes(2);
  expect(report).toHaveBeenCalledTimes(3);
  expect(hook).not.toHaveBeenCalled();
});

describe("counter read codec", () => {
  const day = {
    day: "2026-12-10",
    from: "2026-12-10T00:00:00.000Z",
    to: "2026-12-11T00:00:00.000Z",
  };
  const row = {
    day: "2026-12-10",
    metric: "messages",
    unit: "count",
    count: 3,
    observedAt: "2026-12-10T01:00:00.000Z",
  };

  it("bounds the read by the overview's source deadline and up to seven days", () => {
    expect(counterCodec.methods.readUsageCounters.maxTimeoutMs).toBe(COUNTER_READ_TIMEOUT_MS);
    expect(counterReadRequest({ orgId: "org", tz: "UTC", days: [day] })).toEqual({
      orgId: "org",
      tz: "UTC",
      days: [day],
    });
    for (const bad of [
      { orgId: "org", tz: "UTC", days: [] },
      { orgId: "org", tz: "UTC", days: Array.from({ length: 8 }, () => day) },
      { orgId: "", tz: "UTC", days: [day] },
      // the host binds config and the signal: they never cross as request fields
      { orgId: "org", tz: "UTC", days: [day], config: { token: "secret" } },
    ]) {
      expect(() => counterReadRequest(bad)).toThrow(expect.objectContaining({ code: "invalid" }));
    }
  });

  it("accepts bounded observations and refuses anything else as invalid", () => {
    expect(counterReadReply([row])).toEqual([row]);
    expect(counterReadReply([])).toEqual([]);
    for (const bad of [
      Array.from({ length: 129 }, () => row),
      [{ ...row, metric: "Bad Metric" }],
      [{ ...row, unit: "" }],
      [{ ...row, count: -1 }],
      [{ ...row, day: "yesterday" }],
      [{ ...row, extra: true }],
      { observations: [row] },
      null,
    ]) {
      expect(() => counterReadReply(bad)).toThrow(expect.objectContaining({ code: "invalid" }));
    }
  });
});

describe("directory and web search codecs", () => {
  it("binds the method limits and rejects malformed directory continuations", () => {
    expect(directoryCodec.methods.configured.maxTimeoutMs).toBe(2_000);
    expect(directoryCodec.methods.listMembers.maxTimeoutMs).toBe(60_000);
    expect(webSearchCodec.methods.configured.maxTimeoutMs).toBe(2_000);
    expect(() => directoryReply({ members: [], next: 42 })).toThrow(
      new IsolatedRpcError("invalid"),
    );
    expect(directoryReply({ members: [] })).toEqual({ members: [] });
  });

  it("projects public config and carries credential presence without credential values", () => {
    const schema = z.object({
      nested: z.object({ token: secret(z.string()), region: z.string() }),
    });
    const config = { nested: { token: "credential canary", region: "region" } };
    expect(projectProviderConfig(schema, config)).toEqual({
      config: { nested: { region: "region" } },
      credentialPresent: { "nested.token": true },
    });
  });

  it("limits accepted search results after filtering and carries only the error kind", async () => {
    const call = searchRequest({
      query: "private search canary",
      config: {},
      orgId: "org",
      maxResults: 1,
      allowedDomains: ["example.test"],
    });
    await expect(
      runSearch(call, async () => ({
        results: [
          { title: "wrong domain", url: "https://other.test" },
          { title: "first accepted", url: "https://example.test" },
          { title: "overflow", url: "https://example.test/2" },
        ],
      })),
    ).resolves.toEqual({ results: [{ title: "first accepted", url: "https://example.test/" }] });
    const error = await runSearch(call, async () => {
      throw new WebProviderError(call.query, { kind: "auth" });
    });
    expect(error).toEqual({ error: "auth" });
    expect(() => searchReply(error, 1)).toThrow("Isolated search provider failed");
  });

  it("rejects a search response exceeding the byte cap even with one result", async () => {
    const call = searchRequest({ query: "news", config: {}, orgId: "org", maxResults: 1 });
    await expect(
      runSearch(call, async () => ({
        results: [
          {
            title: "news",
            url: "https://example.test",
            snippet: "界".repeat(CODEC_CONTROL_BYTES / 2),
          },
        ],
      })),
    ).rejects.toBeInstanceOf(IsolatedRpcError);
  });
});

describe("file preview codec", () => {
  function share(size: number, open: (signal: AbortSignal) => Promise<ReadableStream<Uint8Array>>) {
    const call = invocation({ parentDeadline: performance.now() + 1000, maxTimeoutMs: 1000 });
    const args: FilePreviewArgs = {
      source: "share",
      orgId: "org",
      shareId: "share",
      file: { id: "share", name: "notes.txt", size, contentType: "text/plain" },
      locale: "en",
      config: { url: "https://signed.example", key: "internal/storage/key" },
      read: vi.fn(),
      signal: call.signal,
    };
    previewSources.set(args, { open, deadline: call.deadline });
    return { call, args };
  }

  it("puts only selected file metadata and an opaque reference in share Control", async () => {
    const data = new Uint8Array(CODEC_CREDIT_BYTES + 1).fill(42);
    const { call, args } = share(
      data.length,
      async () =>
        new ReadableStream({
          start(controller) {
            controller.enqueue(data);
            controller.close();
          },
        }),
    );
    try {
      const control = previewInvocationRequest(args, data.length, call);
      expect(control).toEqual({
        source: "share",
        orgId: "org",
        shareId: "share",
        file: args.file,
        locale: "en",
        handle: expect.stringMatching(/^[a-f0-9]{32}$/),
      });
      expect(JSON.stringify(control)).not.toMatch(
        /signed\.example|internal\/storage\/key|bytes|accountId|conversationId/,
      );
      expect(() =>
        pullPreview(control.handle, call, { ...scope, revision: "another" }, call.signal),
      ).toThrow(new IsolatedRpcError("refused"));
      expect(() =>
        pullPreview(control.handle, call, { ...scope, lane: "another" }, call.signal),
      ).toThrow(new IsolatedRpcError("refused"));
      const sizes: number[] = [];
      const out = await readPreview(data.length, async () => {
        const chunk = await pullPreview(control.handle, call, scope, call.signal);
        if (chunk instanceof RpcByteChunk) sizes.push(chunk.bytes.length);
        return chunk;
      });
      expect(sizes).toEqual([CODEC_CREDIT_BYTES, 1]);
      expect(out).toEqual(data);
    } finally {
      call.close();
    }
  });

  it("cancels the selected file at the first oversized chunk", async () => {
    const cancel = vi.fn();
    const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
      controller.enqueue(new Uint8Array(3));
    });
    const open = vi.fn(async () => new ReadableStream({ pull, cancel }, { highWaterMark: 0 }));
    const { call, args } = share(2, open);
    try {
      const control = previewInvocationRequest(args, 10, call);
      await expect(pullPreview(control.handle, call, scope, call.signal)).rejects.toMatchObject({
        code: "invalid",
      });
      expect(pull).toHaveBeenCalledTimes(1);
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(open).toHaveBeenCalledTimes(1);
    } finally {
      call.close();
    }
  });

  it("enforces both the view limits and the Control reply cap", () => {
    const block = { kind: "markdown", text: "a short paragraph" };
    expect(() => previewReply({ blocks: Array.from({ length: 51 }, () => block) })).toThrow(
      new IsolatedRpcError("invalid"),
    );
    expect(() => previewReply({ blocks: [], extra: "界".repeat(CODEC_CONTROL_BYTES / 2) })).toThrow(
      IsolatedRpcError,
    );
  });

  it("closes a live reader at expiry and rejects a malformed view", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const cancel = vi.fn();
      const { call, args } = share(
        2,
        async () =>
          new ReadableStream({
            start(controller) {
              controller.enqueue(Uint8Array.of(1));
            },
            cancel,
          }),
      );
      const control = previewInvocationRequest(args, 10, call);
      await expect(pullPreview(control.handle, call, scope, call.signal)).resolves.toBeInstanceOf(
        RpcByteChunk,
      );
      await vi.runOnlyPendingTimersAsync();
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(() => pullPreview(control.handle, call, scope, call.signal)).toThrow(
        new IsolatedRpcError("refused"),
      );
      expect(filePreviewCodec.methods.render.maxTimeoutMs).toBe(10_000);
      expect(() => previewReply({ blocks: "not a view" })).toThrow(new IsolatedRpcError("invalid"));
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("codec result sink (3.2e)", () => {
  const bytes = (size: number) => new Uint8Array(size).fill(97);

  it("holds chunks up to its cap and hands them over once", () => {
    const sink = new CodecSink(10);
    sink.write(bytes(4));
    sink.write(bytes(6));
    expect(() => sink.write(bytes(1))).toThrow(new IsolatedRpcError("refused"));
    expect(sink.take().toString()).toBe("a".repeat(10));
    // after the reply took it, nothing more is accepted
    expect(() => sink.write(bytes(1))).toThrow(new IsolatedRpcError("refused"));
  });

  it("refuses empty, oversized and non-byte chunks, and never grows past its hard cap", () => {
    const sink = new CodecSink(CODEC_SINK_MAX_BYTES * 4);
    expect(sink.maxBytes).toBe(CODEC_SINK_MAX_BYTES);
    for (const chunk of [bytes(0), bytes(CODEC_SINK_CHUNK_BYTES + 1), "text", [1, 2]]) {
      expect(() => sink.write(chunk)).toThrow(new IsolatedRpcError("refused"));
    }
    sink.write(bytes(CODEC_SINK_CHUNK_BYTES));
    expect(() => new CodecSink(0)).toThrow(new IsolatedRpcError("invalid"));
  });

  it("copies each chunk, so the writer cannot change what was written", () => {
    const sink = new CodecSink(4);
    const chunk = bytes(4);
    sink.write(chunk);
    chunk.fill(98);
    expect(sink.take().toString()).toBe("aaaa");
  });

  it("is refused once its invocation ends, by completion or abort", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const aborted = new AbortController();
      const owned = invocation({ sinkBytes: 8, signal: aborted.signal });
      owned.sink?.write(bytes(2));
      aborted.abort();
      expect(() => owned.sink?.write(bytes(2))).toThrow(new IsolatedRpcError("refused"));
      expect(owned.sink?.take().byteLength).toBe(0);
      const done = invocation({ sinkBytes: 8 });
      done.complete();
      expect(() => done.sink?.write(bytes(2))).toThrow(new IsolatedRpcError("refused"));
      expect(invocation().sink).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts net.fetch requests against the invocation's bound", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const bounded = invocation({ netFetchLimit: 2 });
      expect([bounded.takeNetFetch(), bounded.takeNetFetch()]).toEqual([true, true]);
      expect(bounded.netFetchCount).toEqual({ count: 2, exceeded: false });
      expect(bounded.takeNetFetch()).toBe(false);
      expect(bounded.netFetchCount).toEqual({ count: 3, exceeded: true });
      const unbounded = invocation();
      for (let i = 0; i < 50; i++) expect(unbounded.takeNetFetch()).toBe(true);
      expect(() => invocation({ netFetchLimit: -1 })).toThrow(new IsolatedRpcError("invalid"));
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("codec result sink budget (3.2e L1)", () => {
  const bytes = (size: number) => new Uint8Array(size).fill(97);

  it("holds every sink of the replica to one budget and frees it when they close", () => {
    const budget = new CodecSinkBudget(10);
    const first = new CodecSink(8, budget);
    const second = new CodecSink(8, budget);
    first.write(bytes(6));
    second.write(bytes(4));
    expect(budget.usedBytes).toBe(10);
    // over the budget: overloaded, nothing kept, and the sink stays refused
    expect(() => second.write(bytes(1))).toThrow(new IsolatedRpcError("overloaded"));
    expect(second.overloaded).toBe(true);
    first.close();
    expect(budget.usedBytes).toBe(4);
    expect(() => second.write(bytes(1))).toThrow(new IsolatedRpcError("overloaded"));
    second.close();
    second.close();
    expect(budget.usedBytes).toBe(0);
  });

  it("keeps a taken result reserved until its invocation ends", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const budget = new CodecSinkBudget(100);
      const owned = invocation({ sinkBytes: 50, sinkBudget: budget });
      owned.sink?.write(bytes(30));
      expect(owned.sink?.take().byteLength).toBe(30);
      expect(budget.usedBytes).toBe(30);
      owned.complete();
      expect(budget.usedBytes).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails a fetch whose page did not fit as unavailable, whatever the child answers", async () => {
    const budget = new CodecSinkBudget(4);
    const sink = new CodecSink(webFetchSinkBytes(10), budget);
    const call = fetchRequest({
      url: "https://example.test/",
      orgId: "org",
      maxChars: 10,
      config: {},
    });
    const reply = await runFetch(
      call,
      async () => ({ finalUrl: "https://example.test/", markdown: "abcdefgh" }),
      async (chunk) => sink.write(chunk),
    );
    expect(reply).toEqual({ error: "unavailable" });
    // a child claiming success is still refused by the kernel's own sink state
    expect(() =>
      fetchReply({ finalUrl: "https://example.test/", chars: 0 }, sink, { exceeded: false }, 10),
    ).toThrow(
      new WebProviderError("The replica has no room for another fetched page now", {
        kind: "unavailable",
      }),
    );
  });
});

describe("web fetch codec (3.2e)", () => {
  const call = fetchRequest({
    url: "https://example.test/page",
    orgId: "org",
    maxChars: 5,
    config: { readerUrl: "https://r.example" },
    credentialPresent: { apiKey: true },
  });

  async function fetched(markdown: string, request = call) {
    const sink = new CodecSink(webFetchSinkBytes(request.maxChars));
    const reply = await runFetch(
      request,
      async () => ({ finalUrl: "https://example.test/final", title: "Title", markdown }),
      async (chunk) => sink.write(chunk),
    );
    return { reply, sink };
  }

  it("binds a leased fetch and a unary configured probe", () => {
    expect(webFetchCodec.methods.configured).toEqual({ maxTimeoutMs: 2_000 });
    expect(webFetchCodec.methods.fetch).toEqual({ maxTimeoutMs: WEB_FETCH_MAX_MS, lease: true });
    expect(WEB_FETCH_NET_LIMIT).toBe(10);
  });

  it("sizes the sink from the page limit, within its hard cap", () => {
    expect(webFetchChars(400_000)).toBe(400_000);
    expect(webFetchSinkBytes(400_000)).toBe(1_600_000);
    // a larger page limit raises the sink with it, up to the hard cap
    expect(webFetchChars(10_000_000)).toBe(WEB_FETCH_MAX_CHARS);
    expect(webFetchSinkBytes(WEB_FETCH_MAX_CHARS)).toBe(CODEC_SINK_MAX_BYTES);
    expect(() => fetchRequest({ ...call, maxChars: WEB_FETCH_MAX_CHARS + 1 })).toThrow(
      IsolatedRpcError,
    );
    // public config and presence only: no other field, and presence is boolean
    expect(() => fetchRequest({ ...call, apiKey: "secret" })).toThrow(IsolatedRpcError);
    expect(() => fetchRequest({ ...call, credentialPresent: { apiKey: "secret" } })).toThrow(
      IsolatedRpcError,
    );
  });

  it("cuts the markdown to maxChars, sends it through the sink and checks it on return", async () => {
    const { reply, sink } = await fetched("héllo wörld");
    expect(reply).toEqual({ finalUrl: "https://example.test/final", title: "Title", chars: 5 });
    expect(fetchReply(reply, sink, { exceeded: false }, 300_000)).toEqual({
      finalUrl: "https://example.test/final",
      title: "Title",
      markdown: "héllo",
    });
  });

  it("writes a page larger than one chunk in chunks", async () => {
    const request = fetchRequest({ ...call, maxChars: 300_000 });
    const writes: number[] = [];
    const sink = new CodecSink(webFetchSinkBytes(request.maxChars));
    const reply = await runFetch(
      request,
      async () => ({ finalUrl: "https://example.test/", markdown: "a".repeat(300_000) }),
      async (chunk) => {
        writes.push(chunk.byteLength);
        sink.write(chunk);
      },
    );
    expect(writes.every((size) => size <= CODEC_SINK_CHUNK_BYTES)).toBe(true);
    expect(writes.reduce((a, b) => a + b, 0)).toBe(300_000);
    expect(fetchReply(reply, sink, { exceeded: false }, 300_000).markdown).toHaveLength(300_000);
  });

  it("refuses a reply longer than the characters asked for", async () => {
    // single-byte characters fit the four-bytes-a-character sink well past maxChars
    const sink = new CodecSink(webFetchSinkBytes(5));
    sink.write(new TextEncoder().encode("abcdefgh"));
    expect(() =>
      fetchReply({ finalUrl: "https://example.test/", chars: 8 }, sink, { exceeded: false }, 5),
    ).toThrow(new IsolatedRpcError("invalid"));
  });

  it("refuses markdown that does not match the reply's length or is not UTF-8", async () => {
    const { reply, sink } = await fetched("hello");
    expect(() => fetchReply({ ...reply, chars: 4 }, sink, { exceeded: false }, 300_000)).toThrow(
      new IsolatedRpcError("invalid"),
    );
    const broken = new CodecSink(8);
    broken.write(new Uint8Array([0xc3]));
    expect(() => fetchReply({ ...reply, chars: 1 }, broken, { exceeded: false }, 300_000)).toThrow(
      new IsolatedRpcError("invalid"),
    );
    expect(() =>
      fetchReply({ ...reply, markdown: "x" }, new CodecSink(8), { exceeded: false }, 300_000),
    ).toThrow(IsolatedRpcError);
  });

  it("turns a request the broker refused into unavailable, and passes the call's end on", async () => {
    const failing = (code: "refused" | "closed") =>
      runFetch(
        call,
        async () => {
          throw new IsolatedRpcError(code);
        },
        async () => {},
      );
    await expect(failing("refused")).resolves.toEqual({ error: "unavailable" });
    await expect(failing("closed")).rejects.toEqual(new IsolatedRpcError("closed"));
  });

  it("carries only the provider's error kind", async () => {
    const error = await runFetch(
      call,
      async () => {
        throw new WebProviderError("private canary", { kind: "blocked" });
      },
      async () => {},
    );
    expect(error).toEqual({ error: "blocked" });
    expect(() => fetchReply(error, undefined, { exceeded: false }, 300_000)).toThrow(
      new WebProviderError("Isolated fetch provider failed", { kind: "blocked" }),
    );
    await expect(
      runFetch(
        call,
        async () => {
          throw new Error("private canary");
        },
        async () => {},
      ),
    ).resolves.toEqual({ error: "unavailable" });
  });

  it("turns a fetch past its request bound into an actionable tool error", async () => {
    const error = { error: "unavailable" };
    expect(() => fetchReply(error, undefined, { exceeded: true }, 300_000)).toThrow(ToolError);
    expect(() => fetchReply(error, undefined, { exceeded: true }, 300_000)).toThrow(
      /more than 10 network requests \(redirects included\); fetch the final URL directly/,
    );
  });
});

describe("policy decisions", () => {
  it("counts large strings exactly with and without JSON escaping", () => {
    for (const suffix of ["", '"', "\\", "\n", "\u0001", "\ud800", "\udfff"]) {
      const value = "中😀".repeat(3000) + suffix;
      expect(jsonBytes(value, 50000)).toBe(Buffer.byteLength(JSON.stringify(value)));
    }
  });
  it("returns reserved bytes if the input handle cannot be issued", () => {
    const budget = new CodecSinkBudget();
    const codec = invocation({ maxReferences: 1 });
    try {
      codec.issueHandle("busy");
      expect(() => policyRequest({ input: "x".repeat(20000) }, codec, budget)).toThrow(
        new IsolatedRpcError("overloaded"),
      );
      expect(budget.usedBytes).toBe(0);
    } finally {
      codec.close();
    }
  });
  it.each([16383, 16384, 16385, 150000])(
    "bounds UTF-8 inline input at 16 KiB (%i bytes)",
    async (size) => {
      // Exercise the byte boundary independently of elapsed time under CPU contention.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      const codec = invocation();
      try {
        const event = {
          input: `中${"x".repeat(size - Buffer.byteLength(JSON.stringify({ input: "中" })))}`,
        };
        const value = policyRequest(event, codec, new CodecSinkBudget());
        expect(value.kind).toBe(size <= 16384 ? "inline" : "read");
        if (value.kind === "read") {
          for (const other of [
            { orgId: "foreign" },
            { lane: "other" },
            { invocation: "expired" },
            { revision: "old" },
          ]) {
            expect(() => pullPolicy(value.handle, codec, { ...scope, ...other })).toThrow();
          }
          await expect(readPolicy(value, async () => ({ done: true }))).rejects.toThrow();
        }
        expect(await readPolicy(value, async (id) => pullPolicy(id, codec, scope))).toEqual(event);
        expect(codec.referenceCount).toBe(0);
        if (value.kind === "read") expect(() => pullPolicy(value.handle, codec, scope)).toThrow();
      } finally {
        codec.close();
        vi.useRealTimers();
      }
    },
  );
  it("charges large inputs across revisions and restores capacity on completion or cancellation", async () => {
    const event = { input: "中😀".repeat(3000) };
    const size = Buffer.byteLength(JSON.stringify(event));
    const budget = new CodecSinkBudget(size);
    // Assert shared byte accounting independently of the invocation deadline.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const first = invocation();
    const other = invocation({}, { ...scope, revision: "other" });
    try {
      const request = policyRequest(event, first, budget);
      expect(budget.usedBytes).toBe(size);
      expect(() => policyRequest(event, other, budget)).toThrow(new IsolatedRpcError("overloaded"));
      expect(other.referenceCount).toBe(0);
      expect(policyRequest({ input: "small" }, other, budget).kind).toBe("inline");
      expect(await readPolicy(request, async (id) => pullPolicy(id, first, scope))).toEqual(event);
      first.complete();
      expect(budget.usedBytes).toBe(0);
      policyRequest(event, other, budget);
      expect(budget.usedBytes).toBe(size);
      other.close();
      expect(budget.usedBytes).toBe(0);
    } finally {
      first.close();
      other.close();
    }
  });
  it("refuses oversized decisions and a closed input handle", () => {
    expect(() => policyVerdict({ deny: "中".repeat(6000) })).toThrow();
    expect(() => policyDecision({ kind: "deny", reason: "x".repeat(16384) })).toThrow();
    const codec = invocation();
    const input = policyRequest({ text: "x".repeat(20000) }, codec, new CodecSinkBudget());
    codec.close();
    if (input.kind !== "read") throw new Error("expected a handle");
    expect(() => pullPolicy(input.handle, codec, scope)).toThrow();
  });
});
