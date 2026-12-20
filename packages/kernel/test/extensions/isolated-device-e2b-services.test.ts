import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { serviceRelay } from "../../src/extensions/isolated/e2b-services.js";
import type { BoundDeviceCall } from "../../src/sandbox/provider-dispatch.js";
import { mintStreamBinding } from "../../src/sandbox/stream-binding.js";
import { FakeAgentServices } from "../helpers/fake-agent-services.js";

afterEach(() => vi.useRealTimers());
const service = "demo.browser";
function fixture(ms = 30000, maxBytes = 1000000) {
  let live = true;
  let now = 0;
  const agent = new FakeAgentServices(() => now);
  agent.launches.set(service, {
    tag: "one",
    filesDigest: "digest",
    startedAt: new Date().toISOString(),
  });
  const generation = randomUUID();
  let current = generation;
  const stream = mintStreamBinding({
    provider: "device-e2b",
    orgId: "org",
    deviceId: "device",
    service,
    accountId: "owner",
    conversationId: "c",
    rootConversationId: "c",
    ticketHash: "hash",
    holdToken: "hold",
    connectionId: "unused",
    expiresAt: performance.now() + ms,
    maxBytes,
    holdLive: async () => live,
    connectionLive: () => true,
  });
  const bound = {
    stream,
    provider: stream.provider,
    deviceId: stream.deviceId,
    orgId: stream.orgId,
    principal: { kind: "account", accountId: "owner", conversationId: "c" },
    holder: stream.holdToken,
    signal: new AbortController().signal,
    parentDeadline: stream.expiresAt,
    generation,
  } as BoundDeviceCall;
  const check = async () => {
    if (generation !== current) throw Error("generation changed");
  };
  const invoke = async (verb: string, fields: Record<string, unknown> = {}, ids: string[] = []) =>
    agent.run(verb, ids[0] ?? "", fields);
  const vm = {
    check,
    incarnation: "one",
    renew: vi.fn(async () => {}),
    agent: vi.fn(async (...args: Parameters<typeof invoke>): Promise<unknown> => invoke(...args)),
    closeRelay: vi.fn((id: string) =>
      invoke("service.close", { generation, incarnation: "one" }, [id]),
    ),
  };
  return {
    agent,
    vm,
    bound,
    invoke,
    withdraw() {
      live = false;
    },
    rotate() {
      current = randomUUID();
    },
    advance(ms: number) {
      now += ms;
      agent.sweep();
    },
    open: () => serviceRelay(vm, bound, service),
  };
}
it("rejects replay of the same viewer binding even after close", async () => {
  const f = fixture();
  const s = await f.open();
  s.close();
  await s.closed;
  await expect(f.open()).rejects.toThrow();
  expect(f.vm.agent).toHaveBeenCalledTimes(1);
});
it("kills an idle relay on a generation change without waiting for viewer input", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const s = await f.open();
  f.rotate();
  await vi.advanceTimersByTimeAsync(2500);
  expect(f.agent.relays.size).toBe(0);
  await s.closed;
  expect(f.vm.closeRelay).toHaveBeenCalledOnce();
});
it("discards a poll answer across a generation change", async () => {
  const f = fixture(),
    s = await f.open();
  await s.send(Uint8Array.of(1));
  f.vm.agent.mockImplementationOnce(async (...args) => {
    const reply = await f.invoke(...args);
    f.rotate();
    return reply;
  });
  await expect(s.messages[Symbol.asyncIterator]().next()).rejects.toThrow();
  await s.closed;
  expect(f.agent.relays.size).toBe(0);
});
it("expires a relay when its host cannot deliver close", async () => {
  const f = fixture();
  const s = await f.open();
  f.vm.closeRelay.mockRejectedValueOnce(Error("offline"));
  s.close();
  expect(await s.closed).toMatchObject({ reason: "unconfirmed" });
  f.advance(9999);
  expect(f.agent.relays.size).toBe(1);
  f.advance(1);
  expect(f.agent.relays.size).toBe(0);
});
it.each(["generation", "id", "seq", "incarnation"])(
  "closes on a foreign %s receipt and never retries",
  async (field) => {
    const f = fixture(),
      s = await f.open();
    f.vm.agent.mockImplementationOnce(async (...args) => ({
      ...(await f.invoke(...args)),
      [field]: "other",
    }));
    await expect(s.send(new Uint8Array(65537))).rejects.toThrow();
    await s.closed;
    expect(f.vm.agent.mock.calls.map((c) => c[0])).toEqual(["service.open", "service.send"]);
    expect(f.agent.relays.size).toBe(0);
  },
);
it("rejects noncanonical chunks before returning any partial output", async () => {
  const f = fixture(),
    s = await f.open();
  f.vm.agent.mockImplementationOnce(async (...args) => ({
    ...(await f.invoke(...args)),
    chunk: { bytes: "AA", end: true },
  }));
  await expect(s.messages[Symbol.asyncIterator]().next()).rejects.toThrow();
  await s.closed;
  expect(f.agent.relays.size).toBe(0);
});
it("aborts a blocked send at the viewer deadline", async () => {
  vi.useFakeTimers();
  const f = fixture(),
    s = await f.open();
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  f.vm.agent.mockImplementationOnce(async (...args) => {
    await gate;
    return f.invoke(...args);
  });
  const pending = s.send(Uint8Array.of(1));
  let aborted = false;
  const refusal = pending.catch(() => {
    aborted = true;
  });
  await vi.advanceTimersByTimeAsync(30001);
  expect(f.agent.relays.size).toBe(0);
  const cancelledBeforeReply = aborted;
  resume();
  await refusal;
  expect(cancelledBeforeReply).toBe(true);
});

it("renews the timeout during service and joins the idle loop before closing", async () => {
  vi.useFakeTimers();
  const f = fixture(3600000),
    s = await f.open();
  const lifetime = Number(f.vm.agent.mock.calls[0]?.[1]?.lifetimeMs);
  expect(lifetime).toBeLessThanOrEqual(900000);
  await vi.advanceTimersByTimeAsync(2500);
  expect.soft(f.vm.renew).toHaveBeenCalledOnce();
  s.close();
  await s.closed;
  const steps = f.vm.agent.mock.calls.length;
  await vi.advanceTimersByTimeAsync(10000);
  expect(f.vm.agent).toHaveBeenCalledTimes(steps);
  expect(f.vm.renew).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
  expect(await s.messages[Symbol.asyncIterator]().next()).toMatchObject({ done: true });
});
it("ends an idle viewer on hold withdrawal", async () => {
  vi.useFakeTimers();
  const f = fixture(),
    s = await f.open();
  f.withdraw();
  await vi.advanceTimersByTimeAsync(2500);
  expect(f.agent.relays.size).toBe(0);
  await s.closed;
});
it("does not accept data on a zero-wait renewal", async () => {
  vi.useFakeTimers();
  const f = fixture(),
    s = await f.open();
  f.vm.agent.mockImplementationOnce(async (...args) => ({
    ...(await f.invoke(...args)),
    chunk: { bytes: "AA==", end: true },
  }));
  await vi.advanceTimersByTimeAsync(2500);
  expect(f.agent.relays.size).toBe(0);
  await s.closed;
});
it("refuses a concurrent second send", async () => {
  const f = fixture(),
    s = await f.open();
  const first = s.send(Uint8Array.of(1)).catch(() => {});
  await expect(s.send(Uint8Array.of(2))).rejects.toThrow();
  await first;
  await s.closed;
  expect(f.agent.relays.size).toBe(0);
});
it("serializes concurrent reads and returns EOF on a local close mid-poll", async () => {
  const f = fixture(),
    s = await f.open();
  let signal!: () => void;
  const entered = new Promise<void>((resolve) => {
    signal = resolve;
  });
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  f.vm.agent.mockImplementationOnce(async (...args) => {
    signal();
    await gate;
    return f.invoke(...args);
  });
  const iter = s.messages[Symbol.asyncIterator]();
  const pending = Promise.all([iter.next(), iter.next()]);
  await entered;
  expect(f.vm.agent).toHaveBeenCalledTimes(2);
  s.close();
  resume();
  await expect(pending).resolves.toMatchObject([{ done: true }, { done: true }]);
});
it.each(["partial", "oversized", "total"])("refuses %s relay output", async (kind) => {
  const f = fixture(30000, 20000000),
    s = await f.open();
  let index = 0;
  f.vm.agent.mockImplementation(async (_verb, fields, ids) => {
    const reply = {
      id: ids?.[0],
      generation: fields?.generation,
      incarnation: fields?.incarnation,
    };
    const seq = index++;
    const chunk =
      kind === "partial" && seq > 0
        ? { closed: true }
        : {
            bytes: Buffer.alloc(kind === "oversized" ? 65537 : 65536).toString("base64"),
            end: kind === "oversized" || seq >= 128,
          };
    return { ...reply, seq, chunk };
  });
  await expect(s.messages[Symbol.asyncIterator]().next()).rejects.toThrow();
  expect(index).toBe(kind === "partial" ? 2 : kind === "total" ? 129 : 1);
  await s.closed;
  expect(f.agent.relays.size).toBe(0);
});
