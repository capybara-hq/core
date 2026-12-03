import { beforeEach, expect, it, vi } from "vitest";
import type { KernelExtensionContext } from "../../src/ctx/create-ctx.js";
import { createIsolatedBroker } from "../../src/extensions/isolated/broker.js";
import type { Invocation } from "../../src/extensions/isolated/lanes.js";
import { RpcByteChunk } from "../../src/extensions/isolated/rpc.js";
import { currentScope } from "../../src/infra/database/org-scope.js";

const current = new AbortController();
const lookup = vi.fn(async () => currentScope());
const put = vi.fn(async () => {});
const owe = vi.fn(async () => {});
const allow = vi.fn(async () => true);
const network = vi.fn(async () => false);
const fetcher = vi.fn(async () => new Response(null));
const modelData = { vectors: Array.from({ length: 120 }, () => Array(128).fill(1.25)) };
const ctx = {
  kv: { set: put },
  people: { get: lookup },
  net: { fetch: fetcher },
  models: { embed: async () => modelData },
  hasEffectQueue: (name: string) => name === "registered",
  outbox: { add: owe },
} as unknown as KernelExtensionContext;
const broker = createIsolatedBroker({
  ctx,
  plugin: "isolated-fixture",
  authorize: allow,
  network,
  effects: () => {
    throw new Error("No effects in this fixture");
  },
  keys: () => {
    throw new Error("No keyring in this fixture");
  },
});
const org: Invocation = { mode: "org", orgId: "org-a" };

beforeEach(() => {
  vi.clearAllMocks();
  allow.mockResolvedValue(true);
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
  allow.mockResolvedValue(false);
  await expect(
    broker("broker.people.get", [{ orgId: "org-a" }], org, current.signal),
  ).rejects.toMatchObject({ code: "refused" });
  expect(put).not.toHaveBeenCalled();
  expect(lookup).not.toHaveBeenCalled();
  expect(fetcher).not.toHaveBeenCalled();
});

it("keeps keys scoped to the admitted organization", async () => {
  await broker("broker.kv.set", ["key", "value", { ttlSeconds: 10 }], org, current.signal);
  expect(put).toHaveBeenCalledWith("org-a:key", "value", { ttlSeconds: 10 });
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
  expect(owe).not.toHaveBeenCalled();
  await broker("broker.queue.add", args, org, current.signal);
  await broker("broker.queue.add", args, org, current.signal);
  expect(owe.mock.calls[0]).toEqual(owe.mock.calls[1]);
  expect(owe).toHaveBeenCalledWith(
    { kind: "queue", orgId: "org-a", queue: "registered", data: { unchanged: true } },
    { idempotencyKey: expect.stringMatching(/^[a-f0-9]{64}$/) },
  );
});
