import { getEventListeners } from "node:events";
import type { DeviceStream } from "@capybara-hq/plugin-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { STANDARD_CAPACITY } from "../../src/config/capacity-presets.js";
import { DeviceControls } from "../../src/extensions/isolated/codecs/device-controls.js";
import {
  CodecInvocation,
  type CodecScope,
  CodecSinkBudget,
} from "../../src/extensions/isolated/codecs/index.js";
import {
  DeviceStreamHold,
  heldDeviceStreams,
  reserveLaneStream,
  reserveOrgStream,
} from "../../src/extensions/isolated/device-provider-stream.js";
import { linkSignals } from "../../src/linked-signal.js";

const scope: CodecScope = {
  mode: "org",
  orgId: "org",
  role: "gateway",
  revision: "revision",
  lane: "lane",
  invocation: "call",
};
const connection = {
  machineId: "machine",
  connectionId: "787ab4d8-7e88-4411-ba72-4581311fe927",
  leaseGeneration: "lease",
};

/** The machine side of one gateway stream: messages are pushed, sends are recorded. */
function machine() {
  const queue: Uint8Array[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  let settle!: (value: { reason: string }) => void;
  const closed = new Promise<{ reason: string }>((resolve) => {
    settle = resolve;
  });
  const sent: Uint8Array[] = [];
  const stream: DeviceStream = {
    send: vi.fn(async (message: Uint8Array) => {
      sent.push(Uint8Array.from(message));
    }),
    close: vi.fn((reason?: string) => {
      if (ended) return;
      ended = true;
      settle({ reason: reason ?? "closed" });
      wake?.();
    }),
    closed,
    messages: (async function* () {
      for (;;) {
        while (queue.length) yield queue.shift() as Uint8Array;
        if (ended) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    })(),
  };
  return {
    stream,
    sent,
    push(message: Uint8Array) {
      queue.push(message);
      wake?.();
    },
  };
}

const open: (() => void)[] = [];
afterEach(() => {
  for (const end of open.splice(0)) end();
  vi.useRealTimers();
});

async function setup(recheckMs = 60_000, maxBytes?: number) {
  const caller = new AbortController();
  const invocation = new CodecInvocation<unknown, unknown>(scope, {
    parentDeadline: performance.now() + 60_000,
    maxTimeoutMs: 60_000,
    maxReferences: 4,
    signal: caller.signal,
  });
  let allowed = true;
  let readFails = false;
  const check = vi.fn(async () => {
    if (readFails) throw new Error("redis down");
    return allowed;
  });
  const budget = new CodecSinkBudget();
  const controls = new DeviceControls(invocation, {
    connection,
    deviceId: "device",
    provider: "device-local",
    generation: "generation",
    maxFrameBytes: 160_000,
    check,
    budget,
  });
  const m = machine();
  const ref = controls.openStream({ service: "demo.echo" }, async () => m.stream);
  const tickets = await controls.dispatch(scope, ref);
  // The broker's lifetime: the caller's signal and the invocation.
  const grant = new AbortController();
  const lifetime = linkSignals([grant.signal, invocation.signal]);
  const hold = new DeviceStreamHold(recheckMs, maxBytes);
  const stream = hold.attach(tickets, controls, lifetime.signal);
  const cleanup = vi.fn(() => lifetime.dispose());
  hold.release(cleanup);
  open.push(() => stream.close("test end"));
  return {
    stream,
    hold,
    m,
    cleanup,
    invocation,
    budget,
    grant,
    caller,
    revoke: () => {
      allowed = false;
    },
    failReads: () => {
      readFails = true;
    },
  };
}

async function released(x: Awaited<ReturnType<typeof setup>>) {
  expect(x.cleanup).toHaveBeenCalledOnce();
  expect(x.invocation.signal.aborted).toBe(true);
  expect(x.invocation.referenceCount).toBe(0);
  expect(x.budget.usedBytes).toBe(0);
  expect(x.m.stream.close).toHaveBeenCalledOnce();
  for (const source of [x.grant.signal, x.caller.signal])
    expect(getEventListeners(source, "abort")).toHaveLength(0);
}

it("carries messages both ways and releases everything once on close", async () => {
  const x = await setup();
  const big = new Uint8Array(100_000).fill(7);
  await x.stream.send(big);
  await x.stream.send(new Uint8Array());
  expect(x.m.sent).toEqual([big, new Uint8Array()]);
  x.m.push(Uint8Array.of(1, 2, 3));
  const reader = x.stream.messages[Symbol.asyncIterator]();
  expect(await reader.next()).toEqual({ done: false, value: Uint8Array.of(1, 2, 3) });
  x.stream.close("done");
  x.stream.close("again");
  expect(await x.stream.closed).toEqual({ reason: "done" });
  expect(await reader.next()).toEqual({ done: true, value: undefined });
  await expect(x.stream.send(Uint8Array.of(1))).rejects.toThrow();
  await released(x);
  // A cleanup handed over after the close runs at once.
  const late = vi.fn();
  x.hold.release(late);
  expect(late).toHaveBeenCalledOnce();
});

it("closes a stalled reader's stream without reading or holding its messages", async () => {
  const x = await setup();
  for (let i = 0; i < 8; i++) x.m.push(new Uint8Array(1000).fill(i));
  expect(x.budget.usedBytes).toBe(0);
  x.stream.close("idle");
  expect(await x.stream.closed).toEqual({ reason: "idle" });
  await released(x);
});

it("ends when the machine stream ends, as on connection replacement", async () => {
  const x = await setup();
  const reader = x.stream.messages[Symbol.asyncIterator]();
  const next = reader.next();
  x.m.stream.close("replaced");
  expect(await next).toEqual({ done: true, value: undefined });
  expect(await x.stream.closed).toEqual({ reason: "closed" });
  await released(x);
});

it("releases everything at once when the machine ends the stream, keeping its last messages", async () => {
  const x = await setup();
  x.m.push(Uint8Array.of(1));
  x.m.push(Uint8Array.of(2));
  // The service exited: nobody reads, yet the stream closes and gives back its slots.
  x.m.stream.close("exited");
  expect(await x.stream.closed).toEqual({ reason: "closed" });
  await released(x);
  const reader = x.stream.messages[Symbol.asyncIterator]();
  expect(await reader.next()).toEqual({ done: false, value: Uint8Array.of(1) });
  expect(await reader.next()).toEqual({ done: false, value: Uint8Array.of(2) });
  expect(await reader.next()).toEqual({ done: true, value: undefined });
});

it("closes on grant revocation and on caller abort", async () => {
  const revoked = await setup();
  revoked.grant.abort();
  expect(await revoked.stream.closed).toEqual({ reason: "cancelled" });
  await released(revoked);
  const aborted = await setup();
  aborted.caller.abort();
  expect(await aborted.stream.closed).toEqual({ reason: "cancelled" });
  await released(aborted);
});

it("closes an idle stream once its authority no longer checks, as on an epoch change", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const x = await setup(1000);
  await vi.advanceTimersByTimeAsync(1000);
  expect(x.hold.stream?.ended).toBe(false);
  x.revoke();
  await vi.advanceTimersByTimeAsync(1000);
  expect(await x.stream.closed).toEqual({ reason: "revoked" });
  await released(x);
  expect(vi.getTimerCount()).toBe(0);
});

it("closes an idle stream when its recheck cannot read the authority (fail closed)", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const x = await setup(1000);
  x.failReads();
  await vi.advanceTimersByTimeAsync(1000);
  expect(await x.stream.closed).toEqual({ reason: "revoked" });
  await released(x);
  expect(vi.getTimerCount()).toBe(0);
});

it("closes a bound stream past its byte cap, counting both ways (5.3a)", async () => {
  const sending = await setup(60_000, 10);
  await sending.stream.send(new Uint8Array(6));
  await expect(sending.stream.send(new Uint8Array(6))).rejects.toThrow();
  expect(await sending.stream.closed).toEqual({ reason: "cap" });
  // the refused message never reached the machine
  expect(sending.m.sent).toEqual([new Uint8Array(6)]);
  await released(sending);

  const both = await setup(60_000, 10);
  await both.stream.send(new Uint8Array(6));
  both.m.push(new Uint8Array(4));
  both.m.push(new Uint8Array(1));
  const reader = both.stream.messages[Symbol.asyncIterator]();
  expect(await reader.next()).toEqual({ done: false, value: new Uint8Array(4) });
  // the eleventh byte is over: nothing more is handed out
  expect(await reader.next()).toEqual({ done: true, value: undefined });
  expect(await both.stream.closed).toEqual({ reason: "cap" });
  await released(both);
});

it("an unbound stream has no byte cap", async () => {
  const x = await setup();
  await x.stream.send(new Uint8Array(100_000));
  await x.stream.send(new Uint8Array(100_000));
  expect(x.hold.stream?.ended).toBe(false);
});

it("refuses an operation once the authority fails mid-stream and closes", async () => {
  const x = await setup();
  x.revoke();
  await expect(x.stream.send(Uint8Array.of(1))).rejects.toThrow();
  await x.stream.closed;
  await released(x);
});

it("caps held streams per lane and per org and frees a slot on release", () => {
  const owner = {};
  const limits = { ...STANDARD_CAPACITY, standardStreamsPerLane: 2, maxLanesPerGroup: 2 };
  const lanes = [reserveLaneStream(owner, limits, "a"), reserveLaneStream(owner, limits, "a")];
  expect(() => reserveLaneStream(owner, limits, "a")).toThrow(
    expect.objectContaining({ code: "overloaded" }),
  );
  const other = reserveLaneStream(owner, limits, "b");
  const orgs = Array.from({ length: 4 }, () => reserveOrgStream(owner, limits, "o"));
  expect(() => reserveOrgStream(owner, limits, "o")).toThrow(
    expect.objectContaining({ code: "overloaded" }),
  );
  expect(heldDeviceStreams(owner)).toEqual({ lanes: 3, orgs: 4 });
  lanes[0]?.();
  lanes[0]?.();
  expect(reserveLaneStream(owner, limits, "a")).toBeTypeOf("function");
  orgs[0]?.();
  expect(reserveOrgStream(owner, limits, "o")).toBeTypeOf("function");
  other();
  expect(heldDeviceStreams(owner)).toEqual({ lanes: 2, orgs: 4 });
});

it("runs a cleanup at once when no stream was opened", () => {
  const hold = new DeviceStreamHold();
  const cleanup = vi.fn();
  hold.close("never opened");
  hold.release(cleanup);
  expect(cleanup).toHaveBeenCalledOnce();
  expect(hold.attached).toBe(false);
});
