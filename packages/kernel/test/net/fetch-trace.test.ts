import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createServer as createTlsServer } from "node:tls";
import { fetch } from "undici";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  type IsolatedNetFetchDiagnostic,
  isolationNetFetchDiagnostics,
  tracedNetFetch,
} from "../../src/net/fetch-trace.js";
import { PinnedClientPool } from "../../src/net/pinned-client-pool.js";
import type { LookupFn, NetPolicy } from "../../src/net/public-address.js";
import { pinnedAgent, safeFetch } from "../../src/net/safe-fetch.js";
import { selfSigned } from "./self-signed.js";

// #1519: the stages of a traced brokered fetch through the pinned client pool, on a real socket.

let server: Server;
let port: number;
beforeAll(async () => {
  let flaky = 0;
  server = createServer((req, res) => {
    if (req.url === "/echo") {
      // a streamed answer: the request body back, in chunks
      res.writeHead(200, { "content-type": "text/plain" });
      req.on("data", (chunk: Buffer) => res.write(chunk));
      req.on("end", () => res.end());
      return;
    }
    // the first request of every pair is a transient failure
    if (req.url === "/flaky" && flaky++ % 2 === 0) {
      res.statusCode = 503;
      res.end();
      return;
    }
    res.end("ok");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

const policy: NetPolicy = {
  allowInsecureLoopback: true,
  allowPrivateHosts: [],
  trustedOrigins: [],
};
const lookup: LookupFn = async () => [{ address: "127.0.0.1", family: 4 }];

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function fetchOnce(pool: PinnedClientPool) {
  return pool
    .fetchResponse(
      `http://localhost:${port}/`,
      { signal: AbortSignal.timeout(5_000) },
      policy,
      { lookup },
      ["org-1"],
      [],
      ["org-1", undefined],
    )
    .then((response) => response.text());
}

describe("traced brokered fetch", () => {
  it("publishes nothing for an untraced fetch", async () => {
    const pool = new PinnedClientPool();
    cleanups.push(() => pool.close());
    // No subscriber: the fetch runs untouched.
    await expect(tracedNetFetch("call-1", () => fetchOnce(pool))).resolves.toBe("ok");
    const events: IsolatedNetFetchDiagnostic[] = [];
    const sink = (event: unknown) => events.push(event as IsolatedNetFetchDiagnostic);
    isolationNetFetchDiagnostics.subscribe(sink);
    cleanups.push(() => isolationNetFetchDiagnostics.unsubscribe(sink));
    // A subscriber, but no diagnostic call id, or a fetch outside a traced callback.
    await expect(tracedNetFetch(undefined, () => fetchOnce(pool))).resolves.toBe("ok");
    await expect(fetchOnce(pool)).resolves.toBe("ok");
    expect(events).toEqual([]);
  });

  it("reports the stages, the lookup and a new then a reused socket", async () => {
    const pool = new PinnedClientPool();
    cleanups.push(() => pool.close());
    const events: IsolatedNetFetchDiagnostic[] = [];
    const sink = (event: unknown) => events.push(event as IsolatedNetFetchDiagnostic);
    isolationNetFetchDiagnostics.subscribe(sink);
    cleanups.push(() => isolationNetFetchDiagnostics.unsubscribe(sink));
    await expect(tracedNetFetch("call-1", () => fetchOnce(pool))).resolves.toBe("ok");
    await expect(tracedNetFetch("call-2", () => fetchOnce(pool))).resolves.toBe("ok");
    expect(events).toEqual([
      expect.objectContaining({ callId: "call-1", lookups: 1, connects: 1, reused: 0, ok: true }),
      expect.objectContaining({ callId: "call-2", lookups: 1, connects: 0, reused: 1, ok: true }),
    ]);
    for (const event of events) {
      const marks = [
        event.startedAt,
        event.checkStartedAt,
        event.checkedAt,
        event.requestStartedAt,
        event.headersAt,
      ];
      expect(marks.every((mark) => typeof mark === "number")).toBe(true);
      expect([...(marks as number[])].sort((a, b) => a - b)).toEqual(marks);
      // tracedNetFetch here wraps the body read too, so it ends after the headers
      expect(event.endedAt).toBeGreaterThanOrEqual(event.headersAt as number);
    }
    const [opened] = events as [IsolatedNetFetchDiagnostic];
    expect(opened.connectMs).toBeGreaterThan(0);
    expect(opened.connectMs).toBeLessThanOrEqual(
      (opened.requestStartedAt as number) - (opened.checkedAt as number),
    );
  });

  it("reports a refused fetch with the stages it never reached unset", async () => {
    const pool = new PinnedClientPool();
    cleanups.push(() => pool.close());
    const events: IsolatedNetFetchDiagnostic[] = [];
    const sink = (event: unknown) => events.push(event as IsolatedNetFetchDiagnostic);
    isolationNetFetchDiagnostics.subscribe(sink);
    cleanups.push(() => isolationNetFetchDiagnostics.unsubscribe(sink));
    const refused = tracedNetFetch("call-3", () =>
      pool.fetchResponse(
        `http://localhost:${port}/`,
        { signal: AbortSignal.timeout(5_000) },
        { ...policy, allowInsecureLoopback: false },
        { lookup },
      ),
    );
    await expect(refused).rejects.toThrow();
    expect(events).toEqual([
      expect.objectContaining({
        callId: "call-3",
        checkedAt: null,
        requestStartedAt: null,
        headersAt: null,
        connects: 0,
        ok: false,
      }),
    ]);
  });

  it("keeps a streamed request and response body intact while traced", async () => {
    const events: IsolatedNetFetchDiagnostic[] = [];
    const sink = (event: unknown) => events.push(event as IsolatedNetFetchDiagnostic);
    isolationNetFetchDiagnostics.subscribe(sink);
    cleanups.push(() => isolationNetFetchDiagnostics.unsubscribe(sink));
    const parts = ["first ", "second ", "third"];
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const part = parts.shift();
        if (part === undefined) controller.close();
        else controller.enqueue(new TextEncoder().encode(part));
      },
    });
    const text = await tracedNetFetch("call-4", () =>
      safeFetch(
        `http://localhost:${port}/echo`,
        {
          method: "POST",
          body,
          duplex: "half",
          signal: AbortSignal.timeout(5_000),
        } as RequestInit & {
          signal: AbortSignal;
        },
        policy,
        { lookup },
      ).then((response) => response.text()),
    );
    expect(text).toBe("first second third");
    expect(events).toEqual([expect.objectContaining({ callId: "call-4", connects: 1, ok: true })]);
    expect(events[0]?.headersAt).toEqual(expect.any(Number));
  });

  it("keeps the first attempt's marks and sums the counts over retries", async () => {
    const events: IsolatedNetFetchDiagnostic[] = [];
    const sink = (event: unknown) => events.push(event as IsolatedNetFetchDiagnostic);
    isolationNetFetchDiagnostics.subscribe(sink);
    cleanups.push(() => isolationNetFetchDiagnostics.unsubscribe(sink));
    const response = await tracedNetFetch("call-5", () =>
      safeFetch(`http://localhost:${port}/flaky`, { signal: AbortSignal.timeout(5_000) }, policy, {
        lookup,
        retry: { attempts: 2, backoffMs: 1 },
      }),
    );
    expect(response.status).toBe(200);
    await response.text();
    const [event] = events as [IsolatedNetFetchDiagnostic];
    expect(events).toHaveLength(1);
    // both attempts resolved the host; the marks stay ordered (the first attempt's)
    expect(event).toMatchObject({ callId: "call-5", lookups: 2, ok: true });
    const marks = [event.startedAt, event.checkStartedAt, event.checkedAt, event.requestStartedAt];
    expect([...(marks as number[])].sort((a, b) => a - b)).toEqual(marks);
  });

  it("offers the same ALPN protocols over TLS traced and untraced", async () => {
    const { cert, key } = selfSigned(["localhost"], ["127.0.0.1"]);
    const offered: string[][] = [];
    // The server only records the client's offer, then hangs up: the request itself fails.
    const tlsServer = createTlsServer({
      cert,
      key,
      ALPNCallback: ({ protocols }) => {
        offered.push(protocols);
        return undefined;
      },
    });
    tlsServer.on("secureConnection", (socket) => socket.destroy());
    tlsServer.on("tlsClientError", () => {});
    await new Promise<void>((resolve) => tlsServer.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => tlsServer.close());
    const url = `https://localhost:${(tlsServer.address() as AddressInfo).port}/`;
    const attempt = () => {
      const agent = pinnedAgent(["127.0.0.1"], { ca: cert });
      return fetch(url, { dispatcher: agent, signal: AbortSignal.timeout(5_000) })
        .catch(() => undefined)
        .finally(() => agent.close());
    };
    const sink = () => {};
    isolationNetFetchDiagnostics.subscribe(sink);
    cleanups.push(() => isolationNetFetchDiagnostics.unsubscribe(sink));
    await attempt();
    await tracedNetFetch("call-6", attempt);
    expect(offered).toHaveLength(2);
    expect(offered[1]).toEqual(offered[0]);
    expect(offered[0]).toContain("h2");
  });
});
