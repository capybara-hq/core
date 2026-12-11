import { EventEmitter } from "node:events";
import type { ExtensionManifest, RouteSocketMessage } from "@capybara-hq/plugin-sdk";
import type { ThrottlerStorage } from "@nestjs/throttler";
import { describe, expect, it, vi } from "vitest";
import { routeLimitsOverCeilings } from "../../src/extensions/instance.js";
import {
  effectiveRouteLimits,
  type RouteLimitsConfig,
  RouteSlots,
  rateAddress,
  rateIdentity,
  routeRateKey,
  takeRouteRate,
} from "../../src/extensions/routes/rate-limits.js";
import { createRouteSocket, type WsSocket } from "../../src/extensions/routes/socket.js";

const ceilings: RouteLimitsConfig = {
  publicPerMinute: 300,
  accountPerMinute: 600,
  publicConcurrent: 4,
  accountConcurrent: 16,
  publicStreamSeconds: 900,
  accountStreamSeconds: 3600,
  messageBytes: 65536,
  messagesPerSecond: 50,
};

describe("route rate identity and limits (plan task 3.2b)", () => {
  it("counts an account caller by account and anyone else by the verified ip", () => {
    expect(
      rateIdentity(
        { access: "member", accountId: "a1", orgId: "o", role: "member" } as never,
        "1.2.3.4",
      ),
    ).toEqual({
      kind: "account",
      id: "a1",
    });
    expect(rateIdentity({ access: "public" }, "1.2.3.4")).toEqual({ kind: "ip", ip: "1.2.3.4" });
    expect(routeRateKey("p", "POST /hook", { kind: "ip", ip: "1.2.3.4" })).toBe(
      "throttler:{plugin-route:p:POST /hook:ip:1.2.3.4}",
    );
  });

  it("counts an IPv6 caller by its /64, IPv4 and mapped IPv4 by the address (#1852 L2)", () => {
    expect(rateAddress("2001:db8:0:1:aaaa:bbbb:cccc:dddd")).toBe("2001:db8:0:1::/64");
    // another address of the same /64, written differently, is the same identity
    expect(rateAddress("2001:0DB8:0000:0001::1")).toBe("2001:db8:0:1::/64");
    expect(rateAddress("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(rateAddress("2001:db8:0:2::1")).toBe("2001:db8:0:2::/64");
    expect(rateAddress("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
    expect(rateAddress("::1")).toBe("0:0:0:0::/64");
    expect(rateAddress("203.0.113.7")).toBe("203.0.113.7");
    expect(rateAddress("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(rateIdentity({ access: "public" }, "2001:db8:0:1::99")).toEqual({
      kind: "ip",
      ip: "2001:db8:0:1::/64",
    });
  });

  it("takes the declared limit, never above the ceiling of the caller's kind", () => {
    const ip = { kind: "ip", ip: "x" } as const;
    const account = { kind: "account", id: "a" } as const;
    expect(effectiveRouteLimits({}, ceilings, ip)).toEqual({
      perMinute: 300,
      concurrent: 4,
      streamSeconds: 900,
      messageBytes: 65536,
      messagesPerSecond: 50,
    });
    expect(effectiveRouteLimits({}, ceilings, account).perMinute).toBe(600);
    const lowered = { ...ceilings, publicPerMinute: 10 };
    expect(
      effectiveRouteLimits({ limits: { perMinute: 100, concurrent: 2 } }, lowered, ip),
    ).toMatchObject({
      perMinute: 10,
      concurrent: 2,
    });
  });

  it("lists the declared limits above the deployment's ceilings (warned at load, #1852 L4)", () => {
    const manifest = {
      name: "p",
      permissions: {
        http: [
          {
            method: "GET",
            path: "/ws",
            access: "public",
            response: "websocket",
            limits: { concurrent: 5 },
          },
          { method: "GET", path: "/me", access: "member", limits: { concurrent: 5 } },
        ],
      },
    } as unknown as ExtensionManifest;
    expect(routeLimitsOverCeilings(manifest, ceilings)).toEqual([
      "GET /ws limits.concurrent 5 is above the deployment's 4",
    ]);
  });

  it("fails open on a storage error, closed when asked", async () => {
    const broken = {
      increment: vi.fn(async () => {
        throw new Error("down");
      }),
    } as unknown as ThrottlerStorage;
    await expect(takeRouteRate(broken, "k", 1, false)).resolves.toBeUndefined();
    await expect(takeRouteRate(broken, "k", 1, true)).rejects.toMatchObject({
      code: "extension.unavailable",
    });
    const reserving = {
      increment: vi.fn(),
      reserve: vi.fn(async () => ({ allowed: false, retryAfterSeconds: 7 })),
    } as unknown as ThrottlerStorage;
    await expect(takeRouteRate(reserving, "k", 1, true)).resolves.toBe(7);
  });

  it("treats a storage that does not answer in time as failed: open, or closed when asked (#1852 L3)", async () => {
    const stalled = {
      increment: vi.fn(),
      reserve: vi.fn(() => new Promise<never>(() => {})),
    } as unknown as ThrottlerStorage;
    await expect(takeRouteRate(stalled, "k", 1, false, 5)).resolves.toBeUndefined();
    await expect(takeRouteRate(stalled, "k", 1, true, 5)).rejects.toMatchObject({
      code: "extension.unavailable",
    });
  });

  it("holds slots per key; a lowered limit leaves open ones and counts new ones", () => {
    const slots = new RouteSlots();
    const a = slots.acquire("k", 2);
    const b = slots.acquire("k", 2);
    expect(a && b).toBeTruthy();
    expect(slots.acquire("k", 2)).toBeUndefined();
    // lowered to 1: both stay open, a new one waits until one fewer than the new limit is open
    expect(slots.acquire("k", 1)).toBeUndefined();
    a?.();
    a?.();
    expect(slots.count("k")).toBe(1);
    expect(slots.acquire("k", 1)).toBeUndefined();
    b?.();
    expect(slots.acquire("k", 1)).toBeTruthy();
  });
});

/** A `ws` socket double: records what the kernel sent and closed. */
class FakeWs extends EventEmitter implements WsSocket {
  readyState = 1;
  bufferedAmount = 0;
  sent: { data: string | Buffer; binary: boolean }[] = [];
  closed: { code: number | undefined; reason: string | undefined } | undefined;
  pings = 0;
  terminated = false;
  send(data: string | Buffer, opts: { binary: boolean }) {
    this.sent.push({ data, binary: opts.binary });
  }
  close(code?: number, reason?: string) {
    this.closed ??= { code, reason };
    this.readyState = 2;
  }
  ping() {
    this.pings += 1;
  }
  terminate() {
    this.terminated = true;
  }
  /** The client's message. */
  receive(data: string | Uint8Array) {
    this.emit("message", Buffer.from(data), typeof data !== "string");
  }
  /** The close handshake finished. */
  finish(code: number) {
    this.emit("close", code, Buffer.from(""));
  }
}

describe("the kernel-owned route socket (plan task 3.2b)", () => {
  const limits = { messageBytes: 8, messagesPerSecond: 2 };

  it("holds messages until the handler listens, then delivers them in order", () => {
    const ws = new FakeWs();
    const { socket } = createRouteSocket(ws, limits, { pingMs: 1e9 });
    ws.receive("one");
    ws.receive(new Uint8Array([1, 2]));
    const got: RouteSocketMessage[] = [];
    socket.onMessage((m) => got.push(m));
    expect(got).toEqual(["one", new Uint8Array([1, 2])]);
  });

  it("closes 1009 on a message over messageBytes, either way", () => {
    const inbound = new FakeWs();
    createRouteSocket(inbound, limits, { pingMs: 1e9 });
    inbound.receive("123456789");
    expect(inbound.closed?.code).toBe(1009);
    const outbound = new FakeWs();
    createRouteSocket(outbound, limits, { pingMs: 1e9 }).socket.send("123456789");
    expect(outbound.sent).toEqual([]);
    expect(outbound.closed?.code).toBe(1009);
  });

  it("closes 1008 over messagesPerSecond, counted per second", () => {
    let t = 10_000;
    const ws = new FakeWs();
    const { socket } = createRouteSocket(ws, limits, { pingMs: 1e9, now: () => t });
    socket.onMessage(() => {});
    ws.receive("a");
    ws.receive("b");
    t += 1000;
    ws.receive("c");
    ws.receive("d");
    expect(ws.closed).toBeUndefined();
    ws.receive("e");
    expect(ws.closed?.code).toBe(1008);
  });

  it("closes 1008 when the client does not read", () => {
    const ws = new FakeWs();
    ws.bufferedAmount = 8 * 16;
    createRouteSocket(ws, limits, { pingMs: 1e9 }).socket.send("x");
    expect(ws.closed).toEqual({ code: 1008, reason: "client not reading" });
  });

  it("lets the extension close only with 1000 or 3000–4999", () => {
    const ws = new FakeWs();
    const { socket } = createRouteSocket(ws, limits, { pingMs: 1e9 });
    expect(() => socket.close(1001)).toThrow(RangeError);
    socket.close(4000, "bye");
    expect(ws.closed).toEqual({ code: 4000, reason: "bye" });
  });

  it("aborts its signal and tells close listeners once the socket closed", () => {
    const ws = new FakeWs();
    const { socket, end } = createRouteSocket(ws, limits, { pingMs: 1e9 });
    const codes: number[] = [];
    socket.onClose((code) => codes.push(code));
    end(1001, "going away");
    expect(ws.closed?.code).toBe(1001);
    expect(socket.signal.aborted).toBe(false);
    ws.finish(1001);
    expect(socket.signal.aborted).toBe(true);
    expect(codes).toEqual([1001]);
  });

  it("drops a client that answers no ping", () => {
    vi.useFakeTimers();
    try {
      const ws = new FakeWs();
      createRouteSocket(ws, limits, { pingMs: 1000 });
      vi.advanceTimersByTime(1000);
      expect(ws.pings).toBe(1);
      ws.emit("pong");
      vi.advanceTimersByTime(1000);
      expect(ws.terminated).toBe(false);
      vi.advanceTimersByTime(1000);
      expect(ws.terminated).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
