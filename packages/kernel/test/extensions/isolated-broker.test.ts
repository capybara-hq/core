import { getEventListeners } from "node:events";
import {
  type CredentialPlacementDeclaration,
  type ExtensionContext,
  platformOnly,
  SECRET_RAW_READ_KEY_PREFIX,
  secret,
  secretReferenceKey,
} from "@capybara-hq/plugin-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { KernelExtensionContext } from "../../src/ctx/create-ctx.js";
import {
  prepareCredentialPlacement,
  sanitizePlacedCredential,
} from "../../src/ctx/credential-placement.js";
import type { ExtensionEffects } from "../../src/ctx/durable-effects.service.js";
import { bindCredentialResponse, credentialResponseSignals } from "../../src/ctx/net.js";
import { createScopedSecrets } from "../../src/ctx/secrets.js";
import { createIsolatedBroker } from "../../src/extensions/isolated/broker.js";
import { childNet, type InvokeBroker } from "../../src/extensions/isolated/child-streams.js";
import { ChannelExchange } from "../../src/extensions/isolated/codecs/channel.js";
import {
  CodecInvocation,
  type CodecScope,
  CodecSinkBudget,
} from "../../src/extensions/isolated/codecs/index.js";
import { ConfigCredentialBroker } from "../../src/extensions/isolated/credential-broker.js";
import { HttpExchange } from "../../src/extensions/isolated/http-exchange.js";
import type { Invocation } from "../../src/extensions/isolated/lanes.js";
import { IsolationObserver } from "../../src/extensions/isolated/metrics.js";
import { IsolatedRpcError, RpcByteChunk } from "../../src/extensions/isolated/rpc.js";
import { currentScope } from "../../src/infra/database/org-scope.js";
import { createLogger } from "../../src/log.js";
import {
  type IsolatedNetFetchDiagnostic,
  isolationNetFetchDiagnostics,
  type NetFetchTrace,
  netFetchTrace,
} from "../../src/net/fetch-trace.js";
import { NetDeniedError } from "../../src/net/public-address.js";
import { MemoryObjectStore } from "../storage/memory-store.js";

/**
 * Counts zod schemas built after import (2.7c(a)): a schema built per call cost the broker about
 * 37% of its CPU on the isolation-load heavy phase. The wrappers keep zod's behaviour.
 */
const zodBuilt = vi.hoisted(() => ({ count: 0 }));
vi.mock("zod", async (importOriginal) => {
  const actual = await importOriginal<typeof import("zod")>();
  const counted = <F extends (...args: never[]) => unknown>(build: F): F =>
    ((...args: Parameters<F>) => {
      zodBuilt.count++;
      return build(...args);
    }) as F;
  return {
    ...actual,
    z: {
      ...actual.z,
      strictObject: counted(actual.z.strictObject),
      string: counted(actual.z.string),
      number: counted(actual.z.number),
    },
  };
});

const current = new AbortController();
const lookup = vi.fn(async () => currentScope());
const put = vi.fn(async () => {});
const increment = vi.fn(async () => 1);
const owe = vi.fn(async () => {});
const oweQueueJob = vi.fn(async () => {});
const checkQueuePermission = vi.fn(async () => {});
const admitStagedEffect = vi.fn(async (_effect: unknown) => {});
const emit = vi.fn(async () => {});
const post = vi.fn(async () => {});
const publish = vi.fn(async () => {});
const resolveInbox = vi.fn(async () => {});
const prepare = vi.fn(async () => {});
const invalidate = vi.fn(async () => {});
const allow = vi.fn(() => true);
const network = vi.fn(async () => false);
const fetcher = vi.fn<ExtensionContext["net"]["fetch"]>(async () => new Response(null));
const getObject = vi.fn<ExtensionContext["storage"]["get"]>(async () => null);
const putObject = vi.fn<ExtensionContext["storage"]["put"]>(async () => ({
  key: "key",
  size: 0,
  contentType: "application/octet-stream",
}));
const logs: string[] = [];
const log = createLogger("info", { write: (line) => logs.push(line) });
log.addOrgSecrets(["org-credential-value"]);
const modelData = { vectors: Array.from({ length: 120 }, () => Array(128).fill(1.25)) };
const ctx = {
  kv: { set: put, incr: increment },
  people: { get: lookup },
  net: { fetch: fetcher },
  storage: { get: getObject, put: putObject },
  log,
  models: { embed: async () => modelData },
  hasEffectQueue: (name: string) => name === "registered",
  checkQueuePermission,
  outbox: { add: owe },
  oweQueueJob,
  admitStagedEffect,
  bus: { publish },
  inbox: { post, resolve: resolveInbox },
  ui: { invalidate },
  triggers: { emit },
} as unknown as KernelExtensionContext;
const org: Invocation = { mode: "org", orgId: "org-a" };
let broker: ReturnType<typeof createIsolatedBroker>;
const observer = new IsolationObserver("isolated-fixture", "test", () => "other");

beforeEach(() => {
  vi.clearAllMocks();
  allow.mockReturnValue(true);
  network.mockResolvedValue(false);
  logs.length = 0;
  broker = createIsolatedBroker({
    ctx,
    observer,
    plugin: "isolated-fixture",
    current: allow,
    network,
    effects: () => ({ prepare }) as unknown as ExtensionEffects,
    keys: () => {
      throw new Error("No keyring in this fixture");
    },
  });
});

it("refuses http calls outside a live HTTP route invocation (#1859 L1)", async () => {
  const exchange = new HttpExchange(new Uint8Array(200_000));
  const routed: Invocation = { mode: "deployment", http: exchange };
  // an invocation that is no route invocation has no exchange
  await expect(broker("broker.http.read", [], org, current.signal)).rejects.toMatchObject({
    code: "refused",
  });
  // the route invocation, while live
  await expect(broker("broker.http.read", [], routed, current.signal)).resolves.toBeDefined();
  // revoked: the grant is no longer current
  allow.mockReturnValue(false);
  await expect(broker("broker.http.read", [], routed, current.signal)).rejects.toMatchObject({
    code: "refused",
  });
  allow.mockReturnValue(true);
  // ended
  exchange.finish();
  await expect(broker("broker.http.read", [], routed, current.signal)).rejects.toMatchObject({
    code: "refused",
  });
});

describe("codec invocations (3.2e)", () => {
  const scope: CodecScope = {
    invocation: "fetch",
    lane: "lane",
    role: "api",
    mode: "org",
    revision: "revision",
    orgId: "org-a",
  };
  const codecOf = (
    options: { sinkBytes?: number; netFetchLimit?: number; sinkBudget?: CodecSinkBudget } = {},
  ) =>
    new CodecInvocation<unknown, unknown>(scope, {
      parentDeadline: performance.now() + 60_000,
      maxTimeoutMs: 60_000,
      maxReferences: 1,
      ...options,
    });

  it("writes result chunks only into a live invocation's sink", async () => {
    const codec = codecOf({ sinkBytes: 8 });
    const call = { ...org, codec };
    await expect(
      broker("broker.codec.write", [new Uint8Array([104, 105])], call, current.signal),
    ).resolves.toBeNull();
    // no sink, a second argument, or past the cap
    await expect(
      broker(
        "broker.codec.write",
        [new Uint8Array(1)],
        { ...org, codec: codecOf() },
        current.signal,
      ),
    ).rejects.toMatchObject({ code: "refused" });
    await expect(
      broker("broker.codec.write", [new Uint8Array(1), 1], call, current.signal),
    ).rejects.toMatchObject({ code: "refused" });
    await expect(
      broker("broker.codec.write", [new Uint8Array(7)], call, current.signal),
    ).rejects.toMatchObject({ code: "refused" });
    // ended
    codec.close();
    await expect(
      broker("broker.codec.write", [new Uint8Array(1)], call, current.signal),
    ).rejects.toMatchObject({ code: "refused" });
  });

  it("answers overloaded past the replica's sink budget and logs it once (L1)", async () => {
    const codec = codecOf({ sinkBytes: 64, sinkBudget: new CodecSinkBudget(4) });
    const call = { ...org, codec };
    const write = (size: number) =>
      broker("broker.codec.write", [new Uint8Array(size)], call, current.signal);
    await write(4);
    await expect(write(1)).rejects.toMatchObject({ code: "overloaded" });
    await expect(write(1)).rejects.toMatchObject({ code: "overloaded" });
    const warned = logs.filter((line) => line.includes("sink budget exhausted"));
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain('"plugin":"isolated-fixture"');
    expect(warned[0]).toContain('"orgId":"org-a"');
    codec.close();
  });

  it("refuses net.fetch past the invocation's bound and logs closed fields only", async () => {
    network.mockResolvedValue(true);
    const codec = codecOf({ netFetchLimit: 2 });
    const call = { ...org, codec };
    const fetch = (url: string) =>
      broker("broker.net.fetch", [url, { method: "GET", headers: [] }], call, current.signal);
    await fetch("https://example.test/1");
    await fetch("https://example.test/2");
    await expect(fetch("https://example.test/private-path-canary")).rejects.toMatchObject({
      code: "refused",
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(codec.netFetchCount).toEqual({ count: 3, exceeded: true });
    const warned = logs.find((line) => line.includes("network request bound"));
    expect(warned).toContain('"hops":3');
    expect(warned).toContain('"orgId":"org-a"');
    expect(warned).toContain('"plugin":"isolated-fixture"');
    expect(warned).not.toContain("example.test");
    codec.close();
  });
});

describe("the child's response body idle bound (#2295)", () => {
  const fetchWith = (opts: unknown, scope: Invocation = org) =>
    broker(
      "broker.net.fetch",
      ["https://example.test/stream", { method: "GET", headers: [] }, opts],
      scope,
      current.signal,
    );
  const sentOptions = () => fetcher.mock.calls.at(-1)?.[2];

  it("refuses 0 without the request's own signal before any request", async () => {
    network.mockResolvedValue(true);
    await expect(fetchWith({ idleTimeoutMs: 0 })).rejects.toMatchObject({ code: "refused" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([-1, 1.5, 2_147_483_648, "60000"])("refuses the malformed bound %s", async (bound) => {
    network.mockResolvedValue(true);
    await expect(fetchWith({ idleTimeoutMs: bound })).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("passes a stated bound, and 0 from a signalled request, to ctx.net", async () => {
    network.mockResolvedValue(true);
    await fetchWith({ idleTimeoutMs: 45_000 });
    expect(sentOptions()).toEqual({ orgId: "org-a", idleTimeoutMs: 45_000 });
    await fetchWith({ idleTimeoutMs: 0, signalled: true });
    expect(sentOptions()).toEqual({ orgId: "org-a", idleTimeoutMs: 0 });
    await fetchWith(undefined);
    expect(sentOptions()).toEqual({ orgId: "org-a" });
  });

  it("the child's shim refuses 0 without a signal and marks a signalled request", async () => {
    const send = vi.fn(async () => ({ status: 200, statusText: "", headers: [] }));
    const net = childNet(
      send as unknown as InvokeBroker,
      () => current.signal,
      () => false,
      () => false,
    );
    const url = "https://example.test/stream";
    await expect(net.fetch(url, {}, { idleTimeoutMs: 0 })).rejects.toThrow(
      /idleTimeoutMs 0 \(no idle bound\) needs an init\.signal/,
    );
    expect(send).not.toHaveBeenCalled();
    const own = new AbortController();
    await net.fetch(url, { signal: own.signal }, { idleTimeoutMs: 0 });
    await net.fetch(url, {}, { idleTimeoutMs: 45_000 });
    await net.fetch(url);
    expect(
      send.mock.calls.map((call) => (call as unknown[])[2] as unknown[]).map((a) => a[2]),
    ).toEqual([{ idleTimeoutMs: 0, signalled: true }, { idleTimeoutMs: 45_000 }, undefined]);
  });

  it("gives a model stream's fetch the model's idle bound behind its watchdog", async () => {
    network.mockResolvedValue(true);
    const model = { idleMs: 90_000 } as NonNullable<Invocation["model"]>;
    await fetchWith(undefined, { ...org, model });
    expect(sentOptions()).toEqual({ orgId: "org-a", idleTimeoutMs: 95_000 });
    await fetchWith({ idleTimeoutMs: 10_000 }, { ...org, model });
    expect(sentOptions()).toEqual({ orgId: "org-a", idleTimeoutMs: 10_000 });
  });
});

describe("a ctx.net refusal reaches the child as a refusal, any other error as a failure", () => {
  const denied = () =>
    new NetDeniedError(
      "net.redirect",
      "vendor.example",
      "Redirects are refused for a credentialed request to vendor.example.",
    );
  const call = (scope: Invocation) =>
    broker(
      "broker.net.fetch",
      ["https://vendor.example/page", { method: "GET", headers: [] }],
      scope,
      current.signal,
    );

  it.each([
    ["a tool", () => ({ ...org }) as Invocation],
    [
      "a web fetch",
      () =>
        ({
          ...org,
          codec: new CodecInvocation<unknown, unknown>(
            {
              invocation: "fetch",
              lane: "lane",
              role: "api",
              mode: "org",
              revision: "revision",
              orgId: "org-a",
            },
            {
              parentDeadline: performance.now() + 60_000,
              maxTimeoutMs: 60_000,
              maxReferences: 1,
              netFetchLimit: 10,
            },
          ),
        }) as Invocation,
    ],
  ])("%s: a refused request is `refused`; another error passes unchanged", async (_name, of) => {
    network.mockResolvedValue(true);
    fetcher.mockRejectedValueOnce(denied());
    await expect(call(of())).rejects.toEqual(new IsolatedRpcError("refused"));
    // not a network refusal: unchanged, so the child sees a failure (`failed`) as before
    const boom = new Error("socket hang up");
    fetcher.mockRejectedValueOnce(boom);
    await expect(call(of())).rejects.toBe(boom);
  });
});

it("uses the admitted organization and refuses an organization supplied by the child", async () => {
  await expect(
    broker("broker.people.get", [{ orgId: "org-b" }], org, current.signal),
  ).rejects.toMatchObject({ code: "refused" });
  expect(lookup).not.toHaveBeenCalled();
  await expect(
    broker("broker.people.get", [{ orgId: "org-a" }], org, current.signal),
  ).resolves.toEqual({ kind: "org", orgId: "org-a" });
});

it("denies setup writes, stale admission and undeclared network calls", async () => {
  await expect(
    broker(
      "broker.kv.set",
      ["key", "value", { ttlSeconds: 10 }],
      { ...org, mode: "setupCheck" },
      current.signal,
    ),
  ).rejects.toMatchObject({ code: "refused" });
  await expect(
    broker(
      "broker.net.fetch",
      ["https://example.test", { method: "GET", headers: [] }],
      org,
      current.signal,
    ),
  ).rejects.toMatchObject({ code: "refused" });
  allow.mockReturnValue(false);
  await expect(
    broker("broker.people.get", [{ orgId: "org-a" }], org, current.signal),
  ).rejects.toMatchObject({ code: "refused" });
  expect(put).not.toHaveBeenCalled();
  expect(lookup).not.toHaveBeenCalled();
  expect(fetcher).not.toHaveBeenCalled();
});

it("builds no zod schema while serving callbacks (2.7c(a))", async () => {
  // The first calls may load lazily what the broker needs; the counted calls are the steady ones.
  const serve = async () => {
    await broker("broker.kv.set", ["key", "value", { ttlSeconds: 10 }], org, current.signal);
    await broker("broker.kv.incr", ["count", { ttlSeconds: 10 }], org, current.signal);
    await broker(
      "broker.queue.add",
      ["registered", { unchanged: true }, { jobId: "caller-key" }],
      org,
      current.signal,
    );
  };
  await serve();
  const before = zodBuilt.count;
  for (let call = 0; call < 5; call++) await serve();
  expect(zodBuilt.count - before).toBe(0);
  expect(put).toHaveBeenCalledWith("org-a:key", "value", { ttlSeconds: 10 });
  expect(increment).toHaveBeenCalledWith("org-a:count", { ttlSeconds: 10 });
});

it("refuses upgrades without a live org invocation", async () => {
  network.mockResolvedValue(true);
  for (const scope of [
    org,
    { mode: "deployment" } as Invocation,
    { ...org, mode: "setupCheck" } as Invocation,
  ]) {
    for (const method of ["broker.net.websocket", "broker.net.upgrade"]) {
      await expect(
        broker(method, ["wss://socket.example/feed", {}], scope, current.signal),
      ).rejects.toMatchObject({ code: "refused" });
    }
  }
  expect(fetcher).not.toHaveBeenCalled();
});

it("keeps keys scoped to the admitted organization", async () => {
  await broker("broker.kv.set", ["key", "value", { ttlSeconds: 10 }], org, current.signal);
  expect(put).toHaveBeenCalledWith("org-a:key", "value", { ttlSeconds: 10 });
});

it("acknowledges a completed KV write when its revision is revoked during the write", async () => {
  put.mockImplementationOnce(async () => {
    allow.mockReturnValue(false);
  });
  await expect(
    broker("broker.kv.set", ["key", "value", { ttlSeconds: 10 }], org, current.signal),
  ).resolves.toBeUndefined();
  await expect(
    broker("broker.kv.set", ["key", "new value", { ttlSeconds: 10 }], org, current.signal),
  ).rejects.toMatchObject({ code: "refused" });
  expect(put).toHaveBeenCalledTimes(1);
});

it.each([
  { method: "bus.publish", args: ["changed", {}], apply: publish },
  { method: "queue.add", args: ["registered", {}, {}], apply: oweQueueJob },
  { method: "inbox.post", args: [{ orgId: "org-a" }, { idempotencyKey: "post" }], apply: post },
  { method: "triggers.emit", args: [{ orgId: "org-a" }, { idempotencyKey: "emit" }], apply: emit },
  { method: "outbox.add", args: [{ orgId: "org-a" }, { idempotencyKey: "add" }], apply: owe },
  { method: "inbox.resolve", args: [{ orgId: "org-a" }], apply: resolveInbox },
  {
    method: "outbox.stage",
    args: [{ kind: "queue", orgId: "org-a", queue: "registered", data: {} }, "stage"],
    apply: prepare,
  },
  { method: "ui.invalidate", args: [{ orgId: "org-a" }], apply: invalidate },
])(
  "acknowledges a completed $method effect when the grant is revoked",
  async ({ method, args, apply }) => {
    apply.mockImplementationOnce(async () => {
      allow.mockReturnValue(false);
    });
    await expect(broker(`broker.${method}`, args, org, current.signal)).resolves.toBeUndefined();
    // The follow-up request uses the same arguments but never reaches the effect.
    await expect(broker(`broker.${method}`, args, org, current.signal)).rejects.toMatchObject({
      code: "refused",
    });
    expect(apply).toHaveBeenCalledTimes(1);
  },
);

it("refuses a network request if the grant is revoked while checking the policy", async () => {
  network.mockImplementationOnce(async () => {
    allow.mockReturnValue(false);
    return true;
  });
  await expect(
    broker(
      "broker.net.fetch",
      ["https://example.test", { method: "POST", headers: [] }],
      org,
      current.signal,
    ),
  ).rejects.toMatchObject({ code: "refused" });
  expect(fetcher).not.toHaveBeenCalled();
});

it("acknowledges a completed network request without exposing headers or handles after revocation", async () => {
  network.mockResolvedValue(true);
  const cancel = vi.fn();
  fetcher.mockImplementationOnce(async () => {
    allow.mockReturnValue(false);
    return new Response(new ReadableStream({ cancel }), {
      status: 201,
      statusText: "Confidential",
      headers: { "X-Secret": "private" },
    });
  });
  await expect(
    broker(
      "broker.net.fetch",
      ["https://example.test", { method: "POST", headers: [] }],
      org,
      current.signal,
    ),
  ).resolves.toEqual({ status: 201, statusText: "", headers: [] });
  expect(cancel).toHaveBeenCalledTimes(1);
});

it("returns the storage receipt when cancellation races with a completed upload", async () => {
  const finish = new AbortController();
  const store = new MemoryObjectStore();
  putObject.mockImplementationOnce(async (_orgId, key, body, options) => {
    const receipt = await store.put(key, body, options);
    finish.abort();
    return receipt;
  });
  const contentType = "application/octet-stream";
  const bytes = new Uint8Array([1, 2, 3]);
  const id = await broker(
    "broker.storage.openPut",
    ["org-a", "key", { contentType }],
    org,
    current.signal,
  );
  await broker("broker.storage.write", [id, bytes], org, current.signal);
  await expect(broker("broker.storage.finishPut", [id], org, finish.signal)).resolves.toEqual({
    key: "key",
    size: 3,
    contentType,
  });
  expect(store.objects.get("key")?.data).toEqual(bytes);
});

it("withholds read data if the revision is revoked before the read returns", async () => {
  lookup.mockImplementationOnce(async () => {
    allow.mockReturnValue(false);
    return currentScope();
  });
  await expect(
    broker("broker.people.get", [{ orgId: "org-a" }], org, current.signal),
  ).rejects.toMatchObject({ code: "refused" });
});

it("returns large model results using bounded binary pulls under the admitted handle", async () => {
  const opening = await broker("broker.models.embed", [{ orgId: "org-a" }], org, current.signal);
  const { stream, bytes } = opening as { stream: string; bytes: number };
  expect(bytes).toBeGreaterThan(64 * 1024);
  await expect(
    broker("broker.models.read", [stream], { ...org }, current.signal),
  ).rejects.toMatchObject({ code: "refused" });
  const chunks: Buffer[] = [];
  for (;;) {
    const frame = await broker("broker.models.read", [stream], org, current.signal);
    if (!(frame instanceof RpcByteChunk)) {
      expect(frame).toEqual({ done: true });
      break;
    }
    expect(frame.bytes.length).toBeLessThanOrEqual(64 * 1024);
    chunks.push(Buffer.from(frame.bytes));
  }
  expect(JSON.parse(Buffer.concat(chunks).toString("utf8"))).toEqual(modelData);
});

it("owes only a registered queue job and derives the ID from the extension effect", async () => {
  const args = ["registered", { unchanged: true }, { jobId: "caller-key" }];
  await expect(
    broker("broker.queue.add", ["invented", {}, {}], org, current.signal),
  ).rejects.toMatchObject({ code: "refused" });
  expect(oweQueueJob).not.toHaveBeenCalled();
  await broker("broker.queue.add", args, org, current.signal);
  await broker("broker.queue.add", args, org, current.signal);
  expect(oweQueueJob.mock.calls[0]).toEqual(oweQueueJob.mock.calls[1]);
  expect(oweQueueJob).toHaveBeenCalledWith(
    { kind: "queue", orgId: "org-a", queue: "registered", data: { unchanged: true } },
    { idempotencyKey: expect.stringMatching(/^[a-f0-9]{64}$/) },
  );
  // ctx.queue.add is governed by permissions.queue: it never goes through ctx.outbox.add
  expect(owe).not.toHaveBeenCalled();
  expect(admitStagedEffect).not.toHaveBeenCalled();
});

it("checks permissions.queue before refusing an unknown queue, as the in-process add does", async () => {
  // an extension without permissions.queue can define no queue: its add must reach the
  // permission check (actionable, audited), not the unknown-queue refusal (#1519)
  const denied = new Error(
    "extension isolation-undeclared: not allowed; declare permissions.queue",
  );
  checkQueuePermission.mockRejectedValueOnce(denied);
  await expect(broker("broker.queue.add", ["invented", {}, {}], org, current.signal)).rejects.toBe(
    denied,
  );
  // declared and served: the unknown queue is still refused, nothing owed
  await expect(
    broker("broker.queue.add", ["invented", {}, {}], org, current.signal),
  ).rejects.toMatchObject({ code: "refused" });
  expect(checkQueuePermission).toHaveBeenCalledTimes(2);
  expect(oweQueueJob).not.toHaveBeenCalled();
});

it.each([
  { kind: "queue", orgId: "org-a", queue: "registered", data: {} },
  { kind: "inbox.resolve", orgId: "org-a", accountId: "acct", postKey: "post" },
  { kind: "inbox.post", data: { orgId: "org-a", accountId: "acct", title: "T" } },
  { kind: "trigger", data: { orgId: "org-a", type: "item.created" } },
])("stages a $kind effect only after its direct form's checks pass", async (effect) => {
  admitStagedEffect.mockRejectedValueOnce(new Error("the platform revoked the grant"));
  await expect(
    broker("broker.outbox.stage", [effect, "stage"], org, current.signal),
  ).rejects.toThrow(/revoked/);
  expect(admitStagedEffect).toHaveBeenCalledWith(effect);
  expect(prepare).not.toHaveBeenCalled();
  await broker("broker.outbox.stage", [effect, "stage"], org, current.signal);
  expect(prepare).toHaveBeenCalledTimes(1);
});

it.each([
  {
    method: "net.fetch",
    args: ["https://example.test", { method: "GET", headers: [] }],
    signal: () => fetcher.mock.calls[0]?.[1]?.signal,
  },
  {
    method: "storage.get",
    args: ["org-a", "key"],
    signal: () => getObject.mock.calls[0]?.[2]?.signal,
  },
  {
    method: "storage.openPut",
    args: ["org-a", "key", { contentType: "application/octet-stream" }],
    signal: () => putObject.mock.calls[0]?.[3]?.signal,
  },
])("propagates request cancellation to $method", async ({ method, args, signal }) => {
  const invocation = new AbortController();
  const request = new AbortController();
  network.mockResolvedValue(true);
  await broker(
    `broker.${method}`,
    args,
    { ...org, signal: invocation.signal },
    AbortSignal.any([request.signal, invocation.signal]),
  );
  request.abort();
  expect(signal()?.aborted).toBe(true);
  expect(invocation.signal.aborted).toBe(false);
});

it("logs bounded, redacted messages at their reported severity", async () => {
  const message = `Worker reported org-credential-value\n${"a".repeat(4096)}`;
  await broker(
    "broker.log.warn",
    [message, { plugin: "spoofed", token: "arbitrary" }],
    org,
    current.signal,
  );
  await broker("broker.log.error", ["The second log exceeded the rate limit"], org, current.signal);
  expect(logs).toHaveLength(1);
  const entry = JSON.parse(logs[0] ?? "{}");
  expect(entry).toMatchObject({
    level: "warn",
    extensionMessage: expect.stringContaining("Worker reported [REDACTED]"),
  });
  expect(entry.extensionMessage.length).toBeLessThanOrEqual(1024);
  expect(entry.extensionMessage).not.toContain("\n");
  expect(logs[0]).not.toMatch(/arbitrary|spoofed|org-credential-value/);
});

it("throttles repeated logs for one organization without suppressing another organization's logs", async () => {
  for (const [orgId, message] of [
    ["log-org-a", "First organization's log"],
    ["log-org-a", "Repeated log"],
    ["log-org-b", "Second organization's log"],
  ] as const) {
    await broker("broker.log.info", [message], { mode: "org", orgId }, current.signal);
  }
  expect(logs.map((line) => JSON.parse(line).extensionMessage)).toEqual([
    "First organization's log",
    "Second organization's log",
  ]);
});

it("refuses malformed log entries without recording child data", async () => {
  await expect(
    broker("broker.log.info", [{ unsafe: "content" }], org, current.signal),
  ).rejects.toMatchObject({ code: "refused" });
  await expect(
    broker("broker.log.debug", ["debug is unavailable"], org, current.signal),
  ).rejects.toMatchObject({ code: "refused" });
  expect(logs).toEqual([]);
});

function secretFixture() {
  const purpose = { origin: "https://vendor.example", use: "bearer" } as const;
  const value = "sensitive-fixture-value";
  const get = vi.fn(async () => value);
  const authorize = vi.fn(async () => new AbortController().signal);
  const referenceKey = secretReferenceKey("api-key", purpose);
  const keys = new Set([referenceKey]);
  let time = 0;
  const createBroker = (revision: string, namespace = "isolated-fixture") =>
    createIsolatedBroker({
      ctx: {
        ...ctx,
        net: {
          async fetch(_url, _init, _opts, _authorizeWithoutAlias, credential) {
            if (credential !== undefined && "resolve" in credential) await credential.resolve();
            return new Response(null, { status: 204 });
          },
        },
        scopedSecrets: createScopedSecrets({
          namespace,
          store: { get, set: vi.fn(async () => {}) },
          keys,
          authorize,
          refuse: () => {
            throw new Error("Not authorized");
          },
        }),
      },
      revision,
      secretClock: () => time,
      plugin: "isolated-fixture",
      current: allow,
      network: async () => true,
      effects: () => {
        throw new Error("Unexpected effect");
      },
      keys: () => {
        throw new Error("Unexpected effect keys");
      },
    });
  const call = createBroker("fixture-sha256");
  const issue = (scope = org, name = "api-key") =>
    call("broker.secrets.reference", [name, purpose], scope, current.signal);
  const redeem = (secretRef: unknown, scope = org, url: string = purpose.origin, dispatch = call) =>
    dispatch(
      "broker.net.fetch",
      [url, { method: "GET", headers: [] }, { secretRef }],
      scope,
      current.signal,
    );
  return {
    call,
    createBroker,
    issue,
    redeem,
    get,
    keys,
    authorize,
    value,
    expire: () => (time += 30_000),
  };
}

it("mints opaque references without enumerating or decrypting any stored secret", async () => {
  const { call, issue, get, keys, value } = secretFixture();
  const refused = { code: "refused" };
  await expect(issue()).resolves.toMatch(/^[A-Za-z0-9_-]{32}$/);
  await expect(issue(org, "unknown")).rejects.toMatchObject(refused);
  await expect(issue({ ...org, mode: "setupCheck" })).rejects.toMatchObject(refused);
  await expect(call("broker.secrets.list", [], org, current.signal)).rejects.toMatchObject(refused);
  await expect(
    call("broker.secrets.get", ["org-a", "api-key"], org, current.signal),
  ).rejects.toMatchObject(refused);
  keys.add(`${SECRET_RAW_READ_KEY_PREFIX}api-key`);
  await expect(
    call("broker.secrets.get", ["org-b", "api-key"], org, current.signal),
  ).rejects.toMatchObject(refused);
  expect(get).not.toHaveBeenCalled();
  await expect(call("broker.secrets.get", ["org-a", "api-key"], org, current.signal)).resolves.toBe(
    value,
  );
  expect(get).toHaveBeenCalledExactlyOnceWith("org-a", "api-key");
  await call("broker.log.warn", [`Unexpected ${value}`], org, current.signal);
  expect(logs.join("")).toContain("[REDACTED]");
  expect(logs.join("")).not.toContain(value);
});

it("refuses references outside their invocation, organization, revision, origin, and deadline", async () => {
  const { createBroker, issue, redeem, get, expire } = secretFixture();
  const refused = { code: "refused" };
  const id = await issue();
  await expect(redeem(id, { ...org })).rejects.toMatchObject(refused);
  await expect(redeem(id, { ...org, orgId: "org-b" })).rejects.toMatchObject(refused);
  await expect(redeem(id, org, undefined, createBroker("other-sha256"))).rejects.toMatchObject(
    refused,
  );
  await expect(redeem(id, org, "https://vendor.example:8443")).rejects.toMatchObject(refused);
  await expect(redeem(id)).rejects.toMatchObject(refused);
  const expiring = await issue();
  expire();
  await expect(redeem(expiring)).rejects.toMatchObject(refused);
  expect(get).not.toHaveBeenCalled();
});

it("consumes a reference before a concurrent request can read the same credential", async () => {
  const { issue, redeem, get, value } = secretFixture();
  let started: () => void = () => {};
  const opened = new Promise<void>((resolve) => {
    started = resolve;
  });
  let release: (value: string) => void = () => {};
  const secret = new Promise<string>((resolve) => {
    release = resolve;
  });
  get.mockImplementationOnce(() => {
    started();
    return secret;
  });
  const id = await issue();
  const first = redeem(id);
  await opened;
  try {
    await expect(redeem(id)).rejects.toMatchObject({ code: "refused" });
  } finally {
    release(value);
  }
  await expect(first).resolves.toMatchObject({ status: 204 });
  expect(get).toHaveBeenCalledTimes(1);
});

it("refuses a reference when its grant is revoked during decryption", async () => {
  const { issue, redeem, authorize, get, value } = secretFixture();
  const id = await issue();
  get.mockImplementationOnce(async () => {
    authorize.mockResolvedValue(AbortSignal.abort());
    return value;
  });
  await expect(redeem(id)).rejects.toMatchObject({ code: "refused" });
});

it("keeps opaque reference IDs out of diagnostics", async () => {
  const { call, issue } = secretFixture();
  const id = await issue();
  await call("broker.log.warn", [`Unexpected ${id}`], org, current.signal);
  expect(logs.join("")).toContain("[REDACTED]");
  expect(logs.join("")).not.toContain(id);
});

it("requires organization-scoped write authority without revealing the stored value", async () => {
  const { call, keys, get } = secretFixture();
  const getArgs = ["org-a", "api-key"];
  const setArgs = [...getArgs, "write-only-value"];
  const refused = { code: "refused" };
  await expect(call("broker.secrets.set", setArgs, org, current.signal)).rejects.toMatchObject(
    refused,
  );
  keys.add("permissions.secrets");
  await expect(
    call("broker.secrets.set", ["org-b", ...setArgs.slice(1)], org, current.signal),
  ).rejects.toMatchObject(refused);
  await expect(call("broker.secrets.set", setArgs, org, current.signal)).resolves.toBeUndefined();
  await expect(call("broker.secrets.get", getArgs, org, current.signal)).rejects.toMatchObject(
    refused,
  );
  expect(get).not.toHaveBeenCalled();
  await call("broker.log.error", [`Unexpected ${setArgs[2]}`], org, current.signal);
  expect(logs.join("")).toContain("[REDACTED]");
  expect(logs.join("")).not.toContain(setArgs[2]);
});

it("counts suppressed search logs and still logs ordinary plugin events", async () => {
  const suppressed = vi.spyOn(observer, "searchLogSuppressed");
  try {
    const query = "private web query canary";
    const search = { ...org, role: "worker" as const, privateSearch: true };
    await broker("broker.log.warn", [query], search, current.signal);
    await broker("broker.log.error", [query], search, current.signal);
    await broker("broker.log.warn", ["ordinary plugin event"], org, current.signal);
    expect(suppressed).toHaveBeenCalledTimes(2);
    expect(suppressed).toHaveBeenCalledWith({
      laneClass: "standard",
      orgId: "org-a",
      role: "worker",
      mode: "org",
    });
    expect(logs.join("")).not.toContain(query);
    expect(logs.join("")).toContain("ordinary plugin event");
  } finally {
    suppressed.mockRestore();
  }
});

it("denies egress during a provider configuration probe", async () => {
  network.mockResolvedValue(true);
  await expect(
    broker(
      "broker.net.fetch",
      ["https://example.test", { method: "GET", headers: [] }],
      { ...org, providerProbe: true },
      current.signal,
    ),
  ).rejects.toMatchObject({ code: "refused" });
  expect(fetcher).not.toHaveBeenCalled();
});

const destination = { kind: "origin", origin: "https://vendor.example" } as const;
const operation = "web-search.search" as const;
const configPolicy: CredentialPlacementDeclaration = {
  id: "search",
  scheme: "bearer",
  placement: { kind: "bearer" },
  operation,
  field: "key",
  destination: { kind: "config-url", field: "url" },
  method: "GET",
  pathPrefix: "/",
  purpose: { en: "Search", zh: "Search" },
};

it("validates host placement slots before resolving a credential", async () => {
  expect(() =>
    prepareCredentialPlacement(
      { kind: "named-header", name: "x-api-key" },
      {
        headers: { "X-Api-Key": "forged" },
      },
    ),
  ).toThrow();
  expect(() =>
    prepareCredentialPlacement({ kind: "named-header", name: "x-forwarded-host" }, {}),
  ).toThrow();
  const named = prepareCredentialPlacement({ kind: "named-header", name: "x-api-key" }, {});
  expect(new Headers(named("actual").headers).get("x-api-key")).toBe("actual");
  const body = {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: '{"auth":{"other":1}}',
  };
  expect(() =>
    prepareCredentialPlacement({ kind: "body-field", path: ["auth", "other"] }, body),
  ).toThrow();
  expect(() =>
    prepareCredentialPlacement({ kind: "body-field", path: ["__proto__", "key"] }, body),
  ).toThrow();
  const insert = prepareCredentialPlacement({ kind: "body-field", path: ["auth", "key"] }, body);
  expect(insert("actual").body).toBe('{"auth":{"other":1,"key":"actual"}}');
});

it("removes credentials split across response chunks and in headers", async () => {
  const source = new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from("before private-"));
      controller.enqueue(Buffer.from("token after"));
      controller.close();
    },
  });
  const rewrite = vi.fn();
  const safe = sanitizePlacedCredential(
    new Response(source, {
      headers: { "x-echo": "private-token", "content-length": "26" },
    }),
    ["private-token"],
    current.signal,
    rewrite,
  );
  await expect(safe.text()).resolves.toBe("before [REDACTED] after");
  expect(safe.headers.has("x-echo")).toBe(false);
  expect(safe.headers.has("content-length")).toBe(false);
  expect(rewrite).toHaveBeenCalledTimes(2);
});

it.each([
  {
    label: "platform source on overridable URL",
    source: "platform",
    pinned: false,
    allowed: false,
  },
  {
    label: "platform source on platform-only URL",
    source: "platform",
    pinned: true,
    allowed: true,
  },
  { label: "org copy on overridable URL", source: "copy", pinned: false, allowed: true },
] as const)(
  "checks Jina's $label and rejects replay across scopes",
  async ({ source, pinned, allowed }) => {
    const auth = new AbortController();
    const scope: CodecScope = {
      invocation: "test",
      lane: "lane",
      role: "api",
      mode: "org",
      revision: "rev",
      orgId: "org-a",
    };
    const call = new CodecInvocation(scope, {
      parentDeadline: performance.now() + 5000,
      maxTimeoutMs: 5000,
      maxReferences: 1,
    });
    const credentials = new ConfigCredentialBroker({
      revision: scope.revision,
      schema: z.object({
        key: secret(z.string()),
        url: pinned ? platformOnly(z.string()) : z.string(),
      }),
      declarations: [configPolicy],
      authorize: async () => ({ signal: auth.signal, generation: 1 }),
      network: async () => true,
      fetch: async () => new Response("unused"),
      retired: auth.signal,
    });
    try {
      const pending = credentials.issue(
        "search",
        {
          operation,
          config: { key: "fixture-token", url: destination.origin },
          source,
        },
        call,
        "org-a",
        current.signal,
      );
      if (!allowed) {
        await expect(pending).rejects.toMatchObject({ code: "refused" });
        return;
      }
      const id = await pending;
      const url = new URL(destination.origin);
      const claim = (requester: CodecScope) =>
        credentials.claim(
          id,
          url,
          "GET",
          call,
          requester,
          current.signal,
          () => {},
          () => {},
        );
      expect(claim({ ...scope, orgId: "org-b" })).toBeUndefined();
      const listening = getEventListeners(auth.signal, "abort").length;
      const ref = claim(scope);
      const resolved = await ref?.resolve();
      expect(resolved).toMatchObject({ value: "fixture-token" });
      // plan 2.7a-4: the request follows these bounds itself; nothing stays attached to them
      expect(resolved?.sources).toEqual(
        expect.arrayContaining([current.signal, call.signal, auth.signal]),
      );
      expect(resolved?.timeoutMs).toBeGreaterThan(0);
      expect(getEventListeners(auth.signal, "abort")).toHaveLength(listening);
      expect(claim(scope)).toBeUndefined();
    } finally {
      call.close();
      auth.abort();
    }
  },
);

describe("a placement's claim window and request budget (3.3a prerequisite (c))", () => {
  const scope: CodecScope = {
    invocation: "test",
    lane: "lane",
    role: "api",
    mode: "org",
    revision: "rev",
    orgId: "org-a",
  };

  async function claimed(
    op: CredentialPlacementDeclaration["operation"],
    invocationMs: number,
    waitBeforeClaimMs = 0,
  ) {
    const auth = new AbortController();
    const call = new CodecInvocation(scope, {
      parentDeadline: performance.now() + invocationMs,
      maxTimeoutMs: invocationMs,
      maxReferences: 1,
    });
    const credentials = new ConfigCredentialBroker({
      revision: scope.revision,
      schema: z.object({ key: secret(z.string()), url: z.string() }),
      declarations: [{ ...configPolicy, operation: op }],
      authorize: async () => ({ signal: auth.signal, generation: 1 }),
      network: async () => true,
      fetch: async () => new Response("unused"),
      retired: auth.signal,
    });
    const id = await credentials.issue(
      "search",
      {
        ...(op === "model-provider.stream" ||
        op === "model-provider.generateImage" ||
        op === "model-provider.embed"
          ? { operation: op, scope: "org" as const, orgId: "org-a", model: "m" }
          : op === "model-provider.listModels"
            ? { operation: op, scope: "org" as const, orgId: "org-a" }
            : { operation: op }),
        config: { key: "fixture-token", url: destination.origin },
        source: "copy",
      },
      call,
      "org-a",
      current.signal,
    );
    await vi.advanceTimersByTimeAsync(waitBeforeClaimMs);
    const ref = credentials.claim(
      id,
      new URL(destination.origin),
      "GET",
      call,
      scope,
      current.signal,
      () => {},
      () => {},
    );
    return { ref, auth, call };
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  });
  afterEach(() => vi.useRealTimers());

  it.each([
    { op: "web-search.search", budget: 30_000 },
    { op: "directory.listMembers", budget: 30_000 },
    { op: "web-fetch.fetch", budget: 600_000 },
    { op: "model-provider.listModels", budget: 300_000 },
    { op: "model-provider.stream", budget: 86_400_000 },
    { op: "model-provider.embed", budget: 600_000 },
    { op: "model-provider.generateImage", budget: 600_000 },
  ] as const)("lets a $op request run for its budget from the claim", async ({ op, budget }) => {
    const { ref, auth, call } = await claimed(op, budget + 1_000);
    const resolved = await ref?.resolve();
    expect(resolved?.timeoutMs).toBe(budget);
    call.close();
    auth.abort();
  });

  it("never lets a request outlive its invocation", async () => {
    const { ref, auth, call } = await claimed("web-fetch.fetch", 120_000);
    expect((await ref?.resolve())?.timeoutMs).toBe(120_000);
    call.close();
    auth.abort();
  });

  it("still has to be claimed within 30 s of issue, whatever the budget", async () => {
    const { ref, auth, call } = await claimed("web-fetch.fetch", 900_000, 30_001);
    expect(ref).toBeUndefined();
    call.close();
    auth.abort();
  });

  it("keeps a long fetch's request bound to the placement's authority", async () => {
    const { ref, auth, call } = await claimed("web-fetch.fetch", 900_000);
    const resolved = await ref?.resolve();
    // the request follows the authority lease: revoking the placement key ends it at once
    expect(resolved?.sources).toContain(auth.signal);
    call.close();
    auth.abort();
  });
});

it("refuses already buffered response bytes when the credential grant ends", async () => {
  const grant = new AbortController();
  const response = new Response(new Uint8Array(65_537));
  credentialResponseSignals.set(response, grant.signal);
  network.mockResolvedValue(true);
  fetcher.mockResolvedValueOnce(response);
  const invocation: Invocation = { ...org, cleanup: new Set() };
  try {
    const opened = (await broker(
      "broker.net.fetch",
      ["https://vendor.example", { method: "GET", headers: [] }],
      invocation,
      current.signal,
    )) as { stream: string };
    const first = await broker("broker.net.read", [opened.stream], invocation, current.signal);
    expect(first).toBeInstanceOf(RpcByteChunk);
    grant.abort();
    await expect(
      broker("broker.net.read", [opened.stream], invocation, current.signal),
    ).rejects.toMatchObject({ code: "refused" });
  } finally {
    grant.abort();
    await Promise.all([...(invocation.cleanup ?? [])].map((dispose) => dispose()));
  }
});

it("releases a credentialed response's lifetime when its reader closes, is refused or is cleaned up", async () => {
  network.mockResolvedValue(true);
  const open = async (grant: AbortController, invocation: Invocation) => {
    const release = vi.fn();
    const response = new Response(new Uint8Array(16));
    bindCredentialResponse(response, grant.signal, release);
    fetcher.mockResolvedValueOnce(response);
    const opened = (await broker(
      "broker.net.fetch",
      ["https://vendor.example", { method: "GET", headers: [] }],
      invocation,
      current.signal,
    )) as { stream?: string };
    return { opened, release };
  };

  // Read to the end: the reader closes and releases the lifetime once.
  const reading: Invocation = { ...org, cleanup: new Set() };
  const read = await open(new AbortController(), reading);
  const stream = read.opened.stream as string;
  while (
    !((await broker("broker.net.read", [stream], reading, current.signal)) as { done?: true }).done
  ) {}
  expect(read.release).toHaveBeenCalledTimes(1);

  // A grant that already ended: the body is refused and the lifetime released at once.
  const revoked = new AbortController();
  revoked.abort();
  const refused = await open(revoked, { ...org, cleanup: new Set() });
  expect(refused.opened.stream).toBeUndefined();
  expect(refused.release).toHaveBeenCalledTimes(1);

  // Never read: the invocation's cleanup closes the reader and releases the lifetime.
  const abandoned: Invocation = { ...org, cleanup: new Set() };
  const unread = await open(new AbortController(), abandoned);
  expect(unread.release).not.toHaveBeenCalled();
  await Promise.all([...(abandoned.cleanup ?? [])].map((dispose) => dispose()));
  expect(unread.release).toHaveBeenCalledTimes(1);
});

it("shares a cold directory exchange while each caller keeps its own cancellation", async () => {
  const lease = new AbortController();
  const abandoned = new AbortController();
  let resolveUpstream!: (response: Response) => void;
  const upstream = new Promise<Response>((resolve) => {
    resolveUpstream = resolve;
  });
  const reads = vi.fn(() => "application-secret");
  const config = {
    appId: "application",
    get appSecret() {
      return reads();
    },
  };
  const policy = {
    id: "tenant",
    scheme: "credential-exchange",
    operation: "directory.listMembers",
    destination,
    pathPrefix: "/members",
    method: "GET",
    placement: { kind: "bearer" },
    purpose: { en: "Read members", zh: "Read members" },
    exchange: {
      destination,
      path: "/exchange",
      fields: [
        { name: "app_id", configField: "appId" },
        { name: "app_secret", configField: "appSecret" },
      ],
      tokenPath: ["token"],
      expiresInPath: ["expires"],
    },
  } satisfies CredentialPlacementDeclaration;
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) => upstream);
  const credentials = new ConfigCredentialBroker({
    revision: "rev",
    schema: z.object({ appId: z.string(), appSecret: secret(z.string()) }),
    declarations: [policy],
    authorize: async () => ({ signal: lease.signal, generation: 1 }),
    network: async () => true,
    fetch,
    retired: lease.signal,
  });
  const calls: CodecInvocation<unknown, unknown>[] = [];
  async function invoke(invocation: string, signal: AbortSignal) {
    const scope: CodecScope = {
      invocation,
      lane: "lane",
      role: "worker",
      mode: "org",
      orgId: "org",
      revision: "rev",
    };
    const call = new CodecInvocation<unknown, unknown>(scope, {
      parentDeadline: performance.now() + 10_000,
      maxTimeoutMs: 10_000,
      maxReferences: 1,
      signal,
    });
    calls.push(call);
    const handle = await credentials.issue(
      "tenant",
      {
        operation: policy.operation,
        config,
        source: "copy",
      },
      call,
      "org",
      signal,
    );
    const credential = credentials.claim(
      handle,
      new URL("/members", destination.origin),
      "GET",
      call,
      scope,
      signal,
      () => {},
      () => {},
    );
    if (!credential) throw new Error("Expected credential");
    return credential.resolve();
  }
  try {
    const first = invoke("first", abandoned.signal);
    const failure = expect(first).rejects.toBeDefined();
    const second = invoke("second", lease.signal);
    await vi.waitFor(() => expect(reads.mock.calls.length).toBeGreaterThanOrEqual(4));
    expect(fetch).toHaveBeenCalledTimes(1);
    abandoned.abort();
    await failure;
    expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
    resolveUpstream(Response.json({ token: "derived-token", expires: 3_600 }));
    await expect(second).resolves.toMatchObject({ value: "derived-token" });
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    lease.abort();
    for (const call of calls) call.close();
    resolveUpstream(Response.json({ token: "cleanup", expires: 30 }));
  }
});

it("reserves a shared slot before dialing and fences duplex directions by invocation and sequence", async () => {
  const owner: Invocation = { ...org, signal: current.signal, cleanup: new Set() };
  const invoke = (method: string, ...args: unknown[]) =>
    broker(`broker.net.${method}`, args, owner, current.signal);
  const close = vi.fn(),
    write = vi.fn();
  const upgrade = vi.fn(async () => ({
    status: 101,
    headers: new Headers({ upgrade: "tcp", "set-cookie": "private", "x-debug": "hidden" }),
    socket: {
      close,
      closed: Promise.resolve({ code: 1000, reason: "" }),
      readable: new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new Uint8Array(70000));
          c.close();
        },
      }),
      writable: new WritableStream<Uint8Array>({ write }),
    },
  }));
  ctx.net.upgrade = upgrade;
  try {
    const open = () =>
      invoke("upgrade", "https://engine.example/socket", { protocol: "tcp", headers: [] });
    await expect(open()).rejects.toMatchObject({ code: "refused" });
    expect(upgrade).not.toHaveBeenCalled();
    network.mockResolvedValue(true);
    const pending = Array.from({ length: 4 }, open);
    await expect(open()).rejects.toMatchObject({ code: "refused" });
    const [first] = await Promise.all(pending);
    expect(first).toMatchObject({ headers: [["upgrade", "tcp"]] });
    const { id } = first as { id: string };
    expect(upgrade).toHaveBeenCalledTimes(4);
    await expect(
      broker("broker.net.receive", [id, 0], { ...owner }, current.signal),
    ).rejects.toMatchObject({ code: "refused" });
    await expect(invoke("read", id)).rejects.toMatchObject({ code: "refused" });
    await invoke("send", id, 0, 2, Buffer.from("hello"));
    expect(write).toHaveBeenCalledTimes(1);
    await expect(invoke("send", id, 0, 2, Buffer.from("again"))).rejects.toMatchObject({
      code: "refused",
    });
    const part = (await invoke("receive", id, 0)) as RpcByteChunk;
    expect(part.bytes.length).toBe(65536);
    await expect(invoke("receive", id, 0)).rejects.toMatchObject({ code: "refused" });
    expect(((await invoke("receive", id, 1)) as RpcByteChunk).bytes.length).toBe(4464);
    expect(await invoke("receive", id, 2)).toMatchObject({ done: true });
    for (const cleanup of owner.cleanup ?? []) await cleanup();
    expect(close).toHaveBeenCalledTimes(4);
    await expect(invoke("send", id, 1, 2, Buffer.from("late"))).rejects.toMatchObject({
      code: "refused",
    });
  } finally {
    delete ctx.net.upgrade;
  }
});

it("refuses an upload until the invocation has pulled the entire host attachment", async () => {
  const sender = {
    mode: "org",
    orgId: "org-a",
    role: "worker",
    lane: "file",
    invocation: "upload",
    revision: "test",
  } as const;
  const codec = new CodecInvocation<unknown, unknown>(sender, {
    maxReferences: 1,
    netFetchLimit: 64,
    maxTimeoutMs: 15000,
    parentDeadline: performance.now() + 15000,
  });
  const upload = vi.fn(async () => {});
  const data = Buffer.alloc(65537, 4);
  const channel = new ChannelExchange("sendFile", {
    broker: {
      configVersion: "v1",
      credentialPresent: {},
      request: vi.fn(),
      upload,
      openSocket: vi.fn(),
    },
    config: {},
    signal: current.signal,
    locale: "en",
    target: { chatId: "chat", chatType: "dm" },
    file: { name: "data", contentType: "text/plain", kind: "file", data },
  });
  channel.request(codec);
  const owner: Invocation = {
    ...org,
    role: "worker",
    channel,
    codec,
    channelConfirm: async () => true,
  };
  const call = (method: string, ...args: unknown[]) =>
    broker(`broker.channel.${method}`, args, owner, current.signal, sender);
  try {
    await expect(call("pull", 65536)).rejects.toThrow();
    await call("pull", 0);
    await expect(call("upload", "handle", data.length)).rejects.toThrow();
    expect(upload).not.toHaveBeenCalled();
    await call("pull", 65536);
    await call("upload", "handle", data.length);
    expect(upload).toHaveBeenCalledExactlyOnceWith("handle", data, current.signal);
  } finally {
    codec.close();
  }
});

it.each([
  { label: "refuses a platform-only secret", restricted: true },
  { label: "allows an inherited override-level Slack directory token", restricted: false },
])("an unmarked fixed-origin org placement $label", async ({ restricted }) => {
  const operation = restricted ? "web-search.search" : "directory.listMembers";
  const scope: CodecScope = {
    invocation: "org-call",
    lane: "directory",
    role: "worker",
    mode: "org",
    orgId: "org-a",
    revision: "rev",
  };
  const call = new CodecInvocation(scope, {
    parentDeadline: performance.now() + 5000,
    maxTimeoutMs: 5000,
    maxReferences: 1,
  });
  const credentials = new ConfigCredentialBroker({
    revision: scope.revision,
    schema: z.object({ key: restricted ? platformOnly(secret(z.string())) : secret(z.string()) }),
    declarations: [{ ...configPolicy, operation, destination }],
    authorize: async () => ({ signal: current.signal, generation: 1 }),
    network: async () => true,
    fetch: async () => new Response("unused"),
    retired: current.signal,
  });
  try {
    const result = credentials.issue(
      "search",
      { operation, config: { key: "fixture" }, source: "platform" },
      call,
      "org-a",
      current.signal,
    );
    if (restricted) await expect(result).rejects.toMatchObject({ code: "refused" });
    else await expect(result).resolves.toEqual(expect.any(String));
  } finally {
    call.close();
  }
});

it("binds a reviewed platform exchange to one POST and one exact tenant query", async () => {
  const scope: CodecScope = {
    invocation: "tenant",
    lane: "directory",
    role: "worker",
    mode: "org",
    orgId: "org-a",
    revision: "rev",
  };
  const call = new CodecInvocation(scope, {
    parentDeadline: performance.now() + 5000,
    maxTimeoutMs: 5000,
    maxReferences: 1,
  });
  const target = { kind: "config-url", field: "apiUrl" } as const;
  const path = "/open-apis/tenant/v2/tenant/query";
  const policy = {
    id: "login-app",
    operation: "directory.listMembers",
    platformCredential: true,
    scheme: "credential-exchange",
    destination: target,
    pathPrefix: path,
    method: "GET",
    placement: { kind: "bearer" },
    purpose: { en: "Compare tenants", zh: "核对租户" },
    exchange: {
      destination: target,
      path: "/exchange",
      fields: [
        { name: "app_id", configField: "appId" },
        { name: "app_secret", configField: "appSecret" },
      ],
      tokenPath: ["tenant_access_token"],
      expiresInPath: ["expire"],
    },
  } satisfies CredentialPlacementDeclaration;
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) =>
    Response.json({ tenant_access_token: "fixture", expire: 3600 }),
  );
  let generation = 1;
  const credentials = new ConfigCredentialBroker({
    revision: scope.revision,
    schema: z.object({
      apiUrl: platformOnly(z.string()),
      appId: platformOnly(z.string()),
      appSecret: platformOnly(secret(z.string())),
    }),
    declarations: [policy],
    authorize: async () => ({ signal: current.signal, generation }),
    network: async () => true,
    fetch,
    retired: current.signal,
  });
  async function claim(
    suffix = "",
    method = "GET",
    redirect: "follow" | "manual" | "error" = "error",
    afterIssue?: () => void,
  ) {
    const id = await credentials.issue(
      "login-app",
      {
        operation: policy.operation,
        config: { apiUrl: destination.origin, appId: "app", appSecret: "secret" },
        source: "platform",
      },
      call,
      "org-a",
      current.signal,
    );
    afterIssue?.();
    return credentials.claim(
      id,
      new URL(path + suffix, destination.origin),
      method,
      call,
      scope,
      current.signal,
      () => {},
      () => {},
      redirect,
    );
  }
  try {
    for (const suffix of ["/", "/other", "?", "?x=1", "#fragment"])
      await expect(claim(suffix)).rejects.toMatchObject({ code: "refused" });
    await expect(claim("", "POST")).rejects.toMatchObject({ code: "refused" });
    for (const mode of ["follow", "manual"] as const)
      await expect(claim("", "GET", mode)).rejects.toMatchObject({ code: "refused" });
    const revoked = await claim();
    generation++;
    await expect(revoked?.resolve()).rejects.toMatchObject({ code: "refused" });
    expect(fetch).not.toHaveBeenCalled();
    await expect((await claim())?.resolve()).resolves.toMatchObject({ value: "fixture" });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.slice(0, 2)).toEqual([
      `${destination.origin}/exchange`,
      expect.objectContaining({ method: "POST", redirect: "error" }),
    ]);
    await expect(
      claim("", "GET", "error", () => {
        policy.id = "different";
      }),
    ).rejects.toMatchObject({ code: "refused" });
  } finally {
    call.close();
  }
});

describe("net.fetch spans (#1519 diagnostics)", () => {
  const fetchFrom = (scope: Invocation) =>
    broker(
      "broker.net.fetch",
      ["https://vendor.example/page", { method: "GET", headers: [] }],
      scope,
      current.signal,
    );

  it("leaves an untraced fetch alone and traces one with a diagnostic call id", async () => {
    network.mockResolvedValue(true);
    const seen: (NetFetchTrace | undefined)[] = [];
    fetcher.mockImplementation(async () => {
      seen.push(netFetchTrace());
      return new Response(null);
    });
    // no subscriber: nothing is traced, even with a call id
    await fetchFrom({ ...org, diagnosticCallId: "call-1" } as Invocation);
    const events: IsolatedNetFetchDiagnostic[] = [];
    const sink = (event: unknown) => events.push(event as IsolatedNetFetchDiagnostic);
    isolationNetFetchDiagnostics.subscribe(sink);
    try {
      // a subscriber, but an untraced call: the handler runs outside any trace
      await fetchFrom(org);
      expect(events).toEqual([]);
      await fetchFrom({ ...org, diagnosticCallId: "call-2" } as Invocation);
    } finally {
      isolationNetFetchDiagnostics.unsubscribe(sink);
    }
    expect(seen.slice(0, 2)).toEqual([undefined, undefined]);
    expect(seen[2]).toMatchObject({ callId: "call-2" });
    expect(events).toEqual([expect.objectContaining({ callId: "call-2", ok: true })]);
  });
});

it("rejects DashScope headers even on a named secret reference in a model call", async () => {
  const { call, issue, get } = secretFixture();
  const lane: CodecScope = {
    mode: "org",
    orgId: "org-a",
    invocation: "model",
    role: "api",
    revision: "fixture-sha256",
    lane: "lane",
  };
  const codec = new CodecInvocation(lane, {
    parentDeadline: performance.now() + 60000,
    maxTimeoutMs: 60000,
    maxReferences: 2,
  });
  const scope: Invocation = { ...org, codec };
  try {
    const secretRef = await issue(scope);
    scope.credentialConfig = {
      scope: "org",
      orgId: "org-a",
      config: {},
      source: "copy",
      operation: "model-provider.stream",
      model: "x",
    };
    await expect(
      call(
        "broker.net.fetch",
        [
          "https://vendor.example/chat",
          { method: "POST", headers: [["x-dashscope-sse", "enable"]] },
          { secretRef },
        ],
        scope,
        current.signal,
        lane,
      ),
    ).rejects.toThrow();
    expect(get).not.toHaveBeenCalled();
  } finally {
    codec.close();
  }
});
