import { createServer } from "node:http";
import { networkInterfaces } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { startFakeModelServer } from "../src/index.js";
import { listenOn } from "../src/listen.js";

let stop: (() => Promise<void>) | undefined;
afterEach(async () => {
  await stop?.();
  stop = undefined;
});

describe("startFakeModelServer", () => {
  it("emits SSE events in order and records requests", async () => {
    const s = await startFakeModelServer(() => ({
      status: 200,
      sse: [{ event: "a", data: "1" }, { data: "2" }],
    }));
    stop = s.stop;
    const res = await fetch(`${s.url}/v1/x`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test": "y" },
      body: JSON.stringify({ hello: "world" }),
    });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(await res.text()).toBe("event: a\ndata: 1\n\ndata: 2\n\n");
    expect(s.requests).toHaveLength(1);
    expect(s.requests[0]?.path).toBe("/v1/x");
    expect(s.requests[0]?.body).toEqual({ hello: "world" });
    expect(s.requests[0]?.headers["x-test"]).toBe("y");
  });
  it("paces events one per intervalMs and ends after the last one", async () => {
    const s = await startFakeModelServer(() => ({
      status: 200,
      sse: [{ data: "1" }, { data: "2" }, { data: "3" }],
      intervalMs: 20,
    }));
    stop = s.stop;
    const res = await fetch(`${s.url}/stream`, { method: "POST", body: "{}" });
    const reader = res.body?.getReader();
    if (!reader) throw new Error("no body");
    const decoder = new TextDecoder();
    const arrivals: number[] = [];
    let text = "";
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      text += decoder.decode(next.value);
      arrivals.push(performance.now());
    }
    expect(text).toBe("data: 1\n\ndata: 2\n\ndata: 3\n\n");
    // Paced writes arrive as separate chunks spread over at least two intervals.
    expect(arrivals.length).toBe(3);
    expect((arrivals.at(-1) ?? 0) - (arrivals[0] ?? 0)).toBeGreaterThanOrEqual(30);
  });
  it("answers 500 when routes throws", async () => {
    const s = await startFakeModelServer(() => {
      throw new Error("boom");
    });
    stop = s.stop;
    const res = await fetch(`${s.url}/z`, { method: "POST", body: "{}" });
    expect(res.status).toBe(500);
  });
  it("returns json with status", async () => {
    const s = await startFakeModelServer(() => ({ status: 429, json: { err: 1 } }));
    stop = s.stop;
    const res = await fetch(`${s.url}/z`, { method: "POST", body: "{}" });
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ err: 1 });
  });
  it("json response carries optional extra headers", async () => {
    const s = await startFakeModelServer(() => ({
      status: 429,
      json: { err: 1 },
      headers: { "retry-after": "7" },
    }));
    stop = s.stop;
    const res = await fetch(`${s.url}/z`, { method: "POST", body: "{}" });
    expect(res.headers.get("retry-after")).toBe("7");
    expect(res.headers.get("content-type")).toBe("application/json");
  });
  it("stall sends headers only", async () => {
    const s = await startFakeModelServer(() => ({ stall: true }));
    stop = s.stop;
    const ac = new AbortController();
    const res = await fetch(`${s.url}/z`, { method: "POST", body: "{}", signal: ac.signal });
    expect(res.status).toBe(200);
    const reader = res.body?.getReader();
    const raced = await Promise.race([
      reader?.read(),
      new Promise((r) => setTimeout(() => r("timeout"), 200)),
    ]);
    expect(raced).toBe("timeout");
    ac.abort();
  });

  // A non-loopback IPv4 address of this machine, if it has one.
  const lan = Object.values(networkInterfaces())
    .flat()
    .find((info) => info?.family === "IPv4" && !info.internal)?.address;

  it.skipIf(lan === undefined)(
    "allocates the shared port on loopback before binding the LAN address",
    async () => {
      const server = createServer();
      const { port, closeExtras } = await listenOn(server, lan as string, ["127.0.0.1"]);
      try {
        expect(server.address()).toMatchObject({ address: "127.0.0.1", port });
      } finally {
        await closeExtras();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  it.skipIf(lan === undefined)(
    "serves one state on the host and the extra addresses, and nowhere else",
    async () => {
      const s = await startFakeModelServer(() => ({ status: 200, json: { ok: true } }), {
        host: lan as string,
        extraHosts: ["127.0.0.1"],
      });
      stop = s.stop;
      expect(s.url).toBe(`http://${lan}:${new URL(s.url).port}`);
      const loopback = s.url.replace(lan as string, "127.0.0.1");
      expect((await fetch(`${s.url}/a`)).status).toBe(200);
      expect((await fetch(`${loopback}/b`)).status).toBe(200);
      expect(s.requests.map((r) => r.path)).toEqual(["/a", "/b"]);
      // Not on the wildcard: ::1 on the same port answers nothing.
      await expect(fetch(s.url.replace(lan as string, "[::1]"))).rejects.toThrow();
    },
  );
});
