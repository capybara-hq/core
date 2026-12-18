import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  type IsolatedNetFetchDiagnostic,
  isolationNetFetchDiagnostics,
  tracedNetFetch,
} from "../../src/net/fetch-trace.js";
import { PinnedClientPool } from "../../src/net/pinned-client-pool.js";
import type { LookupFn, NetPolicy } from "../../src/net/public-address.js";

// #1519: the stages of a traced brokered fetch through the pinned client pool, on a real socket.

let server: Server;
let port: number;
beforeAll(async () => {
  server = createServer((_req, res) => res.end("ok"));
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
});
