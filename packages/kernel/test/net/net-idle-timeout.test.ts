import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Agent } from "undici";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createExtensionNet } from "../../src/ctx/net.js";
import type { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import type { NetPolicy } from "../../src/net/public-address.js";

// ctx.net.fetch's response body idle bound (#2295): undici's per-request bodyTimeout. A file of its
// own: undici's fast timers are module state, and a fake clock elsewhere in a file would stop them.

type Handler = (req: IncomingMessage, res: ServerResponse) => void;
let server: Server;
let port: number;
let handler: Handler;
const seen: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    seen.push(req.url ?? "");
    handler(req, res);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});
beforeEach(() => {
  seen.length = 0;
  handler = (_req, res) => res.end("ok");
});

const LOOPBACK: NetPolicy = {
  allowInsecureLoopback: true,
  allowPrivateHosts: [],
  trustedOrigins: [],
};
/** undici's body timer ticks every ~500 ms: a bound of 1.5 s fires within about 1.5 to 2.5 s. */
const BOUND_MS = 1_500;
const MARGIN_MS = 500;

const idleNet = (reuseConnections: boolean) => {
  const life = new AbortController();
  const net = createExtensionNet({
    config: {
      get: () => ({ net: { allowInsecureLoopback: true, noProxy: [] } }),
    } as unknown as Pick<KernelConfigService, "get">,
    allowances: { policyFor: async () => LOOPBACK },
    log: { warn: () => {} },
    plugin: "idle-test",
    privateEndpointDeclared: () => false,
    privateEndpointGranted: () => ({ allowed: false, reason: "ungranted" }),
    signal: life.signal,
    reuseConnections,
  });
  return { net, close: () => life.abort() };
};
const url = () => `http://127.0.0.1:${port}/stream`;

it.each([false, true])(
  "keeps an idle stream alive below its stated bound and cuts it at the bound (pool: %s)",
  async (reuseConnections) => {
    // The server goes quiet for the bound minus a margin three times, then for good.
    const gaps = [BOUND_MS - MARGIN_MS, BOUND_MS - MARGIN_MS, BOUND_MS - MARGIN_MS];
    handler = (_req, res) => {
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      const next = (index: number) => {
        res.write(`${index}\n`);
        const gap = gaps[index];
        if (gap !== undefined) setTimeout(() => next(index + 1), gap).unref();
      };
      next(0);
    };
    const { net, close } = idleNet(reuseConnections);
    try {
      const response = await withOrgScope("a", () =>
        net.fetch(url(), {}, { idleTimeoutMs: BOUND_MS }),
      );
      const reader = (response.body as ReadableStream<Uint8Array>).getReader();
      const decoder = new TextDecoder();
      let text = "";
      let lastChunkAt = performance.now();
      let failure: unknown;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          text += decoder.decode(value, { stream: true });
          lastChunkAt = performance.now();
        }
      } catch (error) {
        failure = error;
      }
      const silentFor = performance.now() - lastChunkAt;
      // every gap below the bound survived; the silence past it ended the body
      expect(text).toBe("0\n1\n2\n3\n");
      expect((failure as { cause?: { code?: string } } | undefined)?.cause?.code).toBe(
        "UND_ERR_BODY_TIMEOUT",
      );
      expect(silentFor).toBeGreaterThanOrEqual(BOUND_MS - 50);
    } finally {
      close();
    }
  },
);

it("sends the 300 s default when the request states no bound, and the stated one otherwise", async () => {
  const { net, close } = idleNet(true);
  const dispatch = vi.spyOn(Agent.prototype, "dispatch");
  try {
    await withOrgScope("a", async () => {
      await (await net.fetch(url())).text();
      await (await net.fetch(url(), {}, { idleTimeoutMs: 1_234 })).text();
      await (
        await net.fetch(url(), { signal: AbortSignal.timeout(5_000) }, { idleTimeoutMs: 0 })
      ).text();
    });
    expect(dispatch.mock.calls.map(([options]) => options.bodyTimeout)).toEqual([
      300_000, 1_234, 0,
    ]);
  } finally {
    dispatch.mockRestore();
    close();
  }
});

it("refuses 0 without a signal, and a malformed bound, before any I/O", async () => {
  const { net, close } = idleNet(false);
  try {
    await expect(
      withOrgScope("a", () => net.fetch(url(), {}, { idleTimeoutMs: 0 })),
    ).rejects.toThrow(/idleTimeoutMs 0 \(no idle bound\) needs an init\.signal/);
    await expect(
      withOrgScope("a", () => net.fetch(url(), {}, { idleTimeoutMs: -5 })),
    ).rejects.toThrow(/must be an integer from 0/);
    expect(seen).toEqual([]);
  } finally {
    close();
  }
});
