import { randomBytes } from "node:crypto";
import { getEventListeners } from "node:events";
import type { ExtensionPointRef } from "@capybara-hq/plugin-sdk";
import { secret } from "@capybara-hq/plugin-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { HookRegistry, type HookSource } from "../../src/extensions/hooks.js";
import { InflightTracker } from "../../src/extensions/inflight.js";
import { contextCodec, contextReply } from "../../src/extensions/isolated/codecs/context.js";
import {
  counterAck,
  counterCodec,
  counterRequest,
} from "../../src/extensions/isolated/codecs/counter.js";
import {
  CODEC_CONTROL_BYTES,
  CODEC_CREDIT_BYTES,
  CodecCreditWindow,
  encodeCodecFrame,
  validateCodecFrame,
} from "../../src/extensions/isolated/codecs/framing.js";
import {
  type CodecAdmissionScope,
  CodecInvocation,
  CodecRegistry,
  type CodecScope,
} from "../../src/extensions/isolated/codecs/index.js";
import {
  pushApps,
  pushAppsRequest,
  pushProviderCodec,
  pushReply,
  pushRequest,
} from "../../src/extensions/isolated/codecs/push-provider.js";
import {
  triggerLink,
  triggerSourceCodec,
  triggerVisibilityBatches,
  triggerVisible,
} from "../../src/extensions/isolated/codecs/trigger-source.js";
import {
  decodeFrame,
  HEADER_BYTES,
  IsolatedRpcError,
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
  it("bounds push metadata and refuses to prepare a send without a trusted broker", () => {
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
    expect(() => pushRequest(owned, undefined, registration, message, publicConfig)).toThrow(
      IsolatedRpcError,
    );
    const broker = { bind: vi.fn((target: { token: string }) => target.token) };
    const request = pushRequest(owned, broker, registration, message, publicConfig);
    expect(JSON.stringify(request)).not.toContain(registration.token);
    expect(owned.resolveHandle(request.registration.handle, scope)).toBe(registration.token);
    expect(
      owned.resolveHandle(request.registration.handle, { ...scope, mode: "deployment" }),
    ).toBeUndefined();
    expect(() =>
      pushReply(registration, [{ registrationId: "other", status: "delivered" }]),
    ).toThrow(IsolatedRpcError);
    expect(() =>
      pushRequest(
        owned,
        broker,
        { ...registration, token: "a".repeat(4097) },
        message,
        publicConfig,
      ),
    ).toThrow(IsolatedRpcError);
    expect(broker.bind).toHaveBeenCalledExactlyOnceWith(registration, scope);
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
