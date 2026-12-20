import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { serviceRelay } from "../../src/extensions/isolated/e2b-services.js";
import type { BoundDeviceCall } from "../../src/sandbox/provider-dispatch.js";
import { mintStreamBinding } from "../../src/sandbox/stream-binding.js";
import { FakeAgentServices } from "../helpers/fake-agent-services.js";

afterEach(() => vi.useRealTimers());
const service = "demo.browser";
function fixture() {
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
    expiresAt: performance.now() + 30000,
    maxBytes: 1000000,
    holdLive: async () => true,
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
    agent: vi.fn(async (...args: Parameters<typeof invoke>): Promise<unknown> => invoke(...args)),
    closeRelay: vi.fn((id: string) => invoke("service.close", { generation }, [id])),
  };
  return {
    agent,
    vm,
    bound,
    invoke,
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
it.each(["generation", "id", "seq"])(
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
