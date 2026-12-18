import { getEventListeners } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { type AddressInfo, BlockList } from "node:net";
import { metrics } from "@opentelemetry/api";
import { MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics";
import { Agent, buildConnector, fetch as undiciFetch } from "undici";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createExtensionNet, createPushEgress, fenceExtensionNet } from "../../src/ctx/net.js";
import type { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { linkSignals } from "../../src/linked-signal.js";
import { PinnedClientPool } from "../../src/net/pinned-client-pool.js";
import {
  type LookupFn,
  NetDeniedError,
  type NetPolicy,
  resolvePublic,
} from "../../src/net/public-address.js";
import {
  describeFetchError,
  NetBodyTooLargeError,
  pinnedAgent,
  safeFetch,
} from "../../src/net/safe-fetch.js";

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

let server: Server;
let port: number;
let handler: Handler;
const seen: { remoteAddress: string | undefined; host: string | undefined; url: string }[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    seen.push({
      remoteAddress: req.socket.remoteAddress,
      host: req.headers.host,
      url: req.url ?? "",
    });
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
const STRICT: NetPolicy = { ...LOOPBACK, allowInsecureLoopback: false };
const init = () => ({ signal: AbortSignal.timeout(5_000) });

async function denied(p: Promise<unknown>): Promise<NetDeniedError> {
  const e = await p.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(NetDeniedError);
  return e as NetDeniedError;
}

describe("pinnedAgent", () => {
  it("connects to the pinned address without resolving the hostname", async () => {
    // `.invalid` never resolves (RFC 6761): the request can only arrive through the pin
    const agent = pinnedAgent(["127.0.0.1"]);
    try {
      const res = await undiciFetch(`http://rebind.invalid:${port}/p`, { dispatcher: agent });
      expect(await res.text()).toBe("ok");
    } finally {
      await agent.close();
    }
    expect(seen).toEqual([
      { remoteAddress: "127.0.0.1", host: `rebind.invalid:${port}`, url: "/p" },
    ]);
  });
});

describe("safeFetch", () => {
  it("fetches from a loopback server under allowInsecureLoopback", async () => {
    const res = await safeFetch(`http://127.0.0.1:${port}/a`, init(), LOOPBACK);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
    expect(seen).toHaveLength(1);
  });

  it("connects to the checked address: a second (rebinding) answer is never used", async () => {
    // The first answer is the one checked; any later lookup would answer an address nothing
    // listens on. The request still reaches the server on the checked address, and the lookup
    // ran exactly once: the connection is pinned, there is no second DNS lookup.
    const answers = ["127.0.0.1", "10.255.255.1"];
    let calls = 0;
    const lookup: LookupFn = async () => {
      const address = answers[Math.min(calls, answers.length - 1)] as string;
      calls += 1;
      return [{ address, family: 4 }];
    };
    const res = await safeFetch(`http://localhost:${port}/pinned`, init(), LOOPBACK, { lookup });
    expect(await res.text()).toBe("ok");
    expect(calls).toBe(1);
    expect(seen).toEqual([
      { remoteAddress: "127.0.0.1", host: `localhost:${port}`, url: "/pinned" },
    ]);
  });

  it("sends the request through the dispatcher pinned to the checked addresses", async () => {
    const lookup: LookupFn = async () => [{ address: "127.0.0.1", family: 4 }];
    const built: string[][] = [];
    const dispatched: string[] = [];
    const dispatcherFor = (ips: string[]) => {
      built.push(ips);
      const agent = pinnedAgent(ips);
      const dispatch = agent.dispatch.bind(agent);
      agent.dispatch = (o, h) => {
        dispatched.push(`${String(o.origin)}${o.path}`);
        return dispatch(o, h);
      };
      return agent;
    };
    const res = await safeFetch(`http://localhost:${port}/seam`, init(), LOOPBACK, {
      lookup,
      dispatcherFor,
    });
    expect(await res.text()).toBe("ok");
    expect(built).toEqual([["127.0.0.1"]]);
    expect(dispatched).toEqual([`http://localhost:${port}/seam`]);
    expect(seen).toHaveLength(1);
  });

  it("refuses a host that resolves to a private address before connecting", async () => {
    const lookup: LookupFn = async () => [{ address: "10.0.0.1", family: 4 }];
    const e = await denied(
      safeFetch("https://rebind.example/marketplace.json", init(), STRICT, { lookup }),
    );
    expect(e).toMatchObject({ code: "net.private_address", host: "rebind.example" });
    expect((await denied(safeFetch("https://[::ffff:192.168.0.1]/x", init(), STRICT))).code).toBe(
      "net.private_address",
    );
    expect(seen).toHaveLength(0);
  });

  it("stops waiting for a hanging DNS lookup when the signal aborts", async () => {
    const hang: LookupFn = () => new Promise(() => {});
    const ac = new AbortController();
    const p = safeFetch("https://slow.example/", { signal: ac.signal }, STRICT, { lookup: hang });
    ac.abort(new Error("gave up"));
    await expect(p).rejects.toThrow("gave up");
  });

  it("refuses http except to loopback under allowInsecureLoopback", async () => {
    expect((await denied(safeFetch(`http://127.0.0.1:${port}/`, init(), STRICT))).code).toBe(
      "net.insecure_url",
    );
    expect((await denied(safeFetch("http://example.com/", init(), LOOPBACK))).code).toBe(
      "net.insecure_url",
    );
    expect((await denied(safeFetch("ftp://example.com/", init(), LOOPBACK))).code).toBe(
      "net.insecure_url",
    );
    expect(seen).toHaveLength(0);
  });

  it("allows http to exactly a trusted origin configured as http (an internal npm registry)", async () => {
    const origin = `http://127.0.0.1:${port}`;
    const trusting: NetPolicy = { ...STRICT, trustedOrigins: [origin] };
    const res = await safeFetch(`${origin}/registry`, init(), trusting);
    expect(res.status).toBe(200);
    await res.body?.cancel();
    // another port of the same host is another origin
    expect((await denied(safeFetch(`http://127.0.0.1:1/`, init(), trusting))).code).toBe(
      "net.insecure_url",
    );
    expect(seen).toHaveLength(1);
  });

  it("refuses a 3xx with net.redirect and never follows it", async () => {
    handler = (_req, res) => {
      res.writeHead(302, { location: `http://127.0.0.1:${port}/elsewhere` });
      res.end();
    };
    const e = await denied(safeFetch(`http://127.0.0.1:${port}/start`, init(), LOOPBACK));
    expect(e.code).toBe("net.redirect");
    expect(e.message).toMatch(/redirect \(302\)/);
    expect(seen.map((s) => s.url)).toEqual(["/start"]);
  });

  it("passes a 304 through (conditional requests are not redirects)", async () => {
    handler = (_req, res) => {
      res.writeHead(304, { etag: '"v1"' });
      res.end();
    };
    const res = await safeFetch(`http://127.0.0.1:${port}/`, init(), LOOPBACK);
    expect(res.status).toBe(304);
    expect(res.headers.get("etag")).toBe('"v1"');
  });

  it("maxBytes aborts a large streamed body", async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      const chunk = Buffer.alloc(64 * 1024, 1);
      let n = 0;
      const pump = () => {
        while (n < 64) {
          n += 1;
          if (!res.write(chunk)) {
            res.once("drain", pump);
            return;
          }
        }
        res.end();
      };
      pump();
    };
    const res = await safeFetch(`http://127.0.0.1:${port}/big`, init(), LOOPBACK, {
      maxBytes: 100_000,
    });
    await expect(res.arrayBuffer()).rejects.toBeInstanceOf(NetBodyTooLargeError);
  });

  it("maxBytes refuses a declared content-length over the limit before reading", async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "content-length": "5000" });
      res.end(Buffer.alloc(5000));
    };
    await expect(
      safeFetch(`http://127.0.0.1:${port}/declared`, init(), LOOPBACK, { maxBytes: 1000 }),
    ).rejects.toBeInstanceOf(NetBodyTooLargeError);
  });

  it("a body within maxBytes reads in full", async () => {
    handler = (_req, res) => res.end(Buffer.alloc(1000, 7));
    const res = await safeFetch(`http://127.0.0.1:${port}/small`, init(), LOOPBACK, {
      maxBytes: 1000,
    });
    expect((await res.arrayBuffer()).byteLength).toBe(1000);
  });
});

describe("safeFetch retry", () => {
  const retry = { attempts: 3, backoffMs: 0 };
  const url = () => `http://127.0.0.1:${port}/r`;

  it("retries a 502 and returns the next answer", async () => {
    let calls = 0;
    handler = (_req, res) => {
      calls += 1;
      if (calls === 1) res.writeHead(502).end("error code: 502");
      else res.end("ok");
    };
    const res = await safeFetch(url(), init(), LOOPBACK, { retry });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
    expect(calls).toBe(2);
  });

  it("retries a dropped connection", async () => {
    let calls = 0;
    handler = (req, res) => {
      calls += 1;
      if (calls === 1) req.socket.destroy();
      else res.end("ok");
    };
    const res = await safeFetch(url(), init(), LOOPBACK, { retry });
    expect(await res.text()).toBe("ok");
    expect(calls).toBe(2);
  });

  it("returns the last 5xx after the attempts are used up", async () => {
    let calls = 0;
    handler = (_req, res) => {
      calls += 1;
      res.writeHead(503).end("down");
    };
    const res = await safeFetch(url(), init(), LOOPBACK, { retry });
    expect(res.status).toBe(503);
    expect(calls).toBe(3);
  });

  it("does not retry a 500, a 404, a redirect or a refusal", async () => {
    for (const status of [500, 404]) {
      let calls = 0;
      handler = (_req, res) => {
        calls += 1;
        res.writeHead(status).end();
      };
      expect((await safeFetch(url(), init(), LOOPBACK, { retry })).status).toBe(status);
      expect(calls).toBe(1);
    }
    let calls = 0;
    handler = (_req, res) => {
      calls += 1;
      res.writeHead(302, { location: "http://example.com/" }).end();
    };
    await denied(safeFetch(url(), init(), LOOPBACK, { retry }));
    await denied(safeFetch(url(), init(), STRICT, { retry }));
    expect(calls).toBe(1);
  });

  it("does not retry without the option", async () => {
    let calls = 0;
    handler = (_req, res) => {
      calls += 1;
      res.writeHead(502).end();
    };
    expect((await safeFetch(url(), init(), LOOPBACK)).status).toBe(502);
    expect(calls).toBe(1);
  });

  it("stops waiting between tries when the caller aborts", async () => {
    handler = (_req, res) => res.writeHead(502).end();
    const ac = new AbortController();
    const p = safeFetch(url(), { signal: ac.signal }, LOOPBACK, {
      retry: { attempts: 3, backoffMs: 60_000 },
    });
    // the first answer is a 502, so the call is now in its backoff
    while (seen.length === 0) await new Promise((r) => setImmediate(r));
    ac.abort(new Error("stop"));
    await expect(p).rejects.toThrow("stop");
  });
});

describe("describeFetchError", () => {
  it("names undici's cause and the proxy setting for a connection failure", () => {
    const cause = Object.assign(new Error("connect ETIMEDOUT 20.205.243.166:443"), {
      code: "ETIMEDOUT",
    });
    const msg = describeFetchError(new TypeError("fetch failed", { cause }));
    expect(msg).toContain("ETIMEDOUT");
    expect(msg).toContain("net.httpsProxy");
  });

  it("leaves other errors as they are", () => {
    expect(describeFetchError(new Error("boom"))).toBe("boom");
    expect(describeFetchError("x")).toBe("x");
  });
});

it("reuses a checked connection and drops it when DNS fails revalidation", async () => {
  const pool = new PinnedClientPool();
  const url = `http://pool.invalid:${port}/p`;
  const policy = { ...LOOPBACK, trustedOrigins: [new URL(url).origin] };
  const clients: ReturnType<typeof pinnedAgent>[] = [];
  let addresses = ["127.0.0.1"];
  const lookup: LookupFn = async () => addresses.map((address) => ({ address, family: 4 }));
  const fetch = () =>
    pool.fetch(
      url,
      init(),
      policy,
      {
        lookup,
        dispatcherFor(ips) {
          const agent = pinnedAgent(ips);
          clients.push(agent);
          return agent;
        },
      },
      (response) => response.text(),
    );
  try {
    expect(await fetch()).toBe("ok");
    expect(await fetch()).toBe("ok");
    expect(clients).toHaveLength(1);
    addresses = ["169.254.169.254"];
    await expect(fetch()).rejects.toBeInstanceOf(NetDeniedError);
    expect(clients[0]?.destroyed).toBe(true);
  } finally {
    pool.close();
  }
});

function latch() {
  let release = () => {};
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { ready, release };
}

function poolFixture(idleMs?: number, progressMs?: number) {
  const pool = new PinnedClientPool(idleMs, 1, progressMs);
  const url = `http://pool.invalid:${port}/p`;
  const policy = { ...LOOPBACK, trustedOrigins: [new URL(url).origin] };
  const clients: ReturnType<typeof pinnedAgent>[] = [];
  const dispatcherFor = () => {
    const agent = pinnedAgent(["127.0.0.1"]);
    clients.push(agent);
    return agent;
  };
  const addresses = [{ address: "93.184.216.34", family: 4 }];
  const read = (response: Response) => response.text();
  return { pool, url, policy, clients, dispatcherFor, addresses, read };
}

it.each(["changed addresses", "temporary DNS failure"])(
  "retires an active resolver route without cutting off its response (%s)",
  async (reason) => {
    const f = poolFixture();
    const reading = latch();
    let finish = () => {};
    let calls = 0;
    handler = (_req, res) => {
      if (++calls > 1) {
        res.end("second");
        return;
      }
      res.write("first");
      finish = () => {
        res.end(" complete");
      };
    };
    const request = (lookup: LookupFn, consume = f.read) =>
      f.pool.fetch(f.url, init(), f.policy, { lookup, dispatcherFor: f.dispatcherFor }, consume);
    const first = request(
      async () => [...f.addresses, { address: "93.184.216.35", family: 4 }],
      (response) => {
        reading.release();
        return f.read(response);
      },
    );
    try {
      await reading.ready;
      if (reason === "changed addresses") {
        await expect(request(async () => f.addresses)).resolves.toBe("second");
        expect(f.clients).toHaveLength(2);
      } else {
        await expect(
          request(async () => {
            throw new Error("DNS temporarily unavailable");
          }),
        ).rejects.toMatchObject({ code: "net.dns_failed" });
      }
      expect(f.clients[0]?.closed).toBe(true);
      expect(f.clients[0]?.destroyed).toBe(false);
      finish();
      await expect(first).resolves.toBe("first complete");
    } finally {
      finish();
      f.pool.close();
      await first.catch(() => {});
    }
  },
);

it("keeps pools revision-local and only reclaims idle response checkouts", async () => {
  const a = poolFixture(20);
  const b = poolFixture(20);
  const reading = latch();
  const done = latch();
  const request = (fixture: ReturnType<typeof poolFixture>, consume = fixture.read) =>
    fixture.pool.fetch(
      fixture.url,
      init(),
      fixture.policy,
      {
        lookup: async () => fixture.addresses,
        dispatcherFor: fixture.dispatcherFor,
      },
      consume,
    );
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await request(a);
    await request(b);
    expect(a.clients[0]).not.toBe(b.clients[0]);
    const active = request(a, async (response) => {
      reading.release();
      await done.ready;
      return a.read(response);
    });
    await reading.ready;
    await vi.advanceTimersByTimeAsync(20);
    expect(a.clients[0]?.destroyed).toBe(false);
    expect(b.clients[0]?.destroyed).toBe(true);
    done.release();
    await expect(active).resolves.toBe("ok");
    await vi.advanceTimersByTimeAsync(20);
    expect(a.clients[0]?.destroyed).toBe(true);
  } finally {
    done.release();
    a.pool.close();
    b.pool.close();
    vi.useRealTimers();
  }
});

it.each(["dns", "request", "response"])(
  "fences pooled requests immediately during %s",
  async (phase) => {
    const f = poolFixture();
    const entered = latch();
    const resume = latch();
    if (phase !== "dns") {
      handler = (_req, res) => {
        if (phase === "request") entered.release();
        else res.write("partial");
        void resume.ready.then(() => res.end("end"));
      };
    }
    const inFlight = f.pool.fetch(
      f.url,
      init(),
      f.policy,
      {
        async lookup() {
          if (phase === "dns") {
            entered.release();
            await resume.ready;
          }
          return f.addresses;
        },
        dispatcherFor: f.dispatcherFor,
      },
      async (response) => {
        entered.release();
        await resume.ready;
        return f.read(response);
      },
    );
    try {
      await entered.ready;
      const captured = f.clients[0];
      f.pool.reset();
      await expect(inFlight).rejects.toThrow("Egress client retired");
      if (phase === "dns") expect(f.clients).toHaveLength(0);
      else expect(captured?.destroyed).toBe(true);
      resume.release();
      handler = (_req, res) => res.end("new epoch");
      await expect(
        f.pool.fetch(
          f.url,
          init(),
          f.policy,
          {
            lookup: async () => f.addresses,
            dispatcherFor: f.dispatcherFor,
          },
          f.read,
        ),
      ).resolves.toBe("new epoch");
      expect(f.clients).toHaveLength(phase === "dns" ? 1 : 2);
    } finally {
      resume.release();
      f.pool.close();
      await inFlight.catch(() => {});
    }
  },
);

class PoolReader extends MetricReader {
  protected async onForceFlush(): Promise<void> {}
  protected async onShutdown(): Promise<void> {}
}

function servingPool(limit: number) {
  const life = new AbortController();
  const held: ServerResponse[] = [];
  handler = (req, res) => {
    if (req.url !== "/hold") return res.end("ok");
    held.push(res);
    res.write("held");
  };
  const settings = { allowInsecureLoopback: true, noProxy: [], maxConnectionsPerOrigin: limit };
  const net = createExtensionNet({
    config: { get: () => ({ net: settings }) } as unknown as Pick<KernelConfigService, "get">,
    allowances: { policyFor: async () => LOOPBACK },
    log: { warn: () => {} },
    plugin: "pool-test",
    privateEndpointDeclared: () => false,
    privateEndpointGranted: () => ({ allowed: false, reason: "ungranted" }),
    signal: life.signal,
    reuseConnections: true,
  });
  settings.maxConnectionsPerOrigin = 8;
  const request = (org: string, path: string, authority?: AbortSignal) =>
    withOrgScope(org, () =>
      net.fetch(`http://127.0.0.1:${port}/${path}`, {}, undefined, undefined, undefined, authority),
    );
  return { life, net, held, request };
}

it.each(["authority", "org fence", "instance retirement"])(
  "never sends a queued H1 request after %s",
  async (trigger) => {
    const { life, net, held, request } = servingPool(1);
    const authority = new AbortController();
    const dispatch = vi.spyOn(Agent.prototype, "dispatch");
    try {
      // Both requests must share the same authority and origin to occupy one client.
      const response = await request("a", "hold", authority.signal);
      const body = response.text().catch(() => undefined);
      const queued = request("a", "queued", authority.signal).then((r) => r.text());
      const result = Promise.allSettled([queued]);
      await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(2));
      expect(seen.map((r) => r.url)).toEqual(["/hold"]);
      if (trigger === "authority") authority.abort();
      else if (trigger === "org fence") fenceExtensionNet(net, "a");
      else life.abort();
      held[0]?.end();
      const [outcome] = await result;
      await body;
      if (trigger === "instance retirement") {
        const replacement = servingPool(1);
        try {
          expect(await (await replacement.request("b", "independent")).text()).toBe("ok");
        } finally {
          replacement.life.abort();
        }
      } else {
        expect(await (await request("b", "independent")).text()).toBe("ok");
      }
      expect(seen.map((r) => r.url)).toEqual(["/hold", "/independent"]);
      // Instance shutdown retires the pool epoch before the individual request aborts.
      const reason =
        trigger === "instance retirement"
          ? { message: "Egress client retired" }
          : { name: "AbortError" };
      expect(outcome).toMatchObject({ status: "rejected", reason });
    } finally {
      life.abort();
      dispatch.mockRestore();
    }
  },
);

// #1519: every pooled request pays this path, and its fixed costs showed up as lost
// throughput. A warm, uncontended request keeps the same checks with none of the repeated work.
it("refuses a warm host that now resolves to a private address, and a warmed metadata literal", async () => {
  // the remembered address answers: a public answer, checked and remembered, then a private one
  const strict = { ...STRICT, extension: { privateHint: "x" } };
  for (let i = 0; i < 2; i++) {
    await expect(
      resolvePublic("api.example", strict, async () => [{ address: "93.184.216.34", family: 4 }]),
    ).resolves.toEqual(["93.184.216.34"]);
  }
  await expect(
    resolvePublic("api.example", strict, async () => [{ address: "10.0.0.5", family: 4 }]),
  ).rejects.toMatchObject({ code: "net.private_address" });
  // through a warm pool: a loopback host may answer loopback only, never a private address
  const f = poolFixture();
  const url = `http://localhost:${port}/p`;
  const options = (address: string) => ({
    lookup: async () => [{ address, family: 4 }],
    dispatcherFor: f.dispatcherFor,
  });
  try {
    for (let i = 0; i < 2; i++) {
      const response = await f.pool.fetchResponse(url, init(), LOOPBACK, options("127.0.0.1"));
      expect(await response.text()).toBe("ok");
    }
    await expect(
      f.pool.fetchResponse(url, init(), LOOPBACK, options("10.0.0.5")),
    ).rejects.toMatchObject({ code: "net.private_address" });
    const metadata = `http://169.254.169.254:${port}/latest`;
    for (let i = 0; i < 2; i++) {
      await expect(
        f.pool.fetchResponse(metadata, init(), LOOPBACK, options("127.0.0.1")),
      ).rejects.toMatchObject({ code: "net.insecure_url" });
      await expect(
        f.pool.fetchResponse(
          metadata,
          init(),
          { ...LOOPBACK, trustedOrigins: [new URL(metadata).origin] },
          options("127.0.0.1"),
        ),
      ).rejects.toMatchObject({ code: "net.private_address" });
    }
  } finally {
    f.pool.close();
  }
});

it("never reuses a client after the plugin rotates its credential header", async () => {
  const dispatch = vi.spyOn(Agent.prototype, "dispatch");
  const { life, net } = servingPool(8);
  const call = (key: string) =>
    withOrgScope("a", async () => {
      const response = await net.fetch(`http://127.0.0.1:${port}/k`, {
        headers: { authorization: `Bearer ${key}` },
      });
      return response.text();
    });
  try {
    for (const key of ["first", "first", "second", "second", "first"]) {
      expect(await call(key)).toBe("ok");
    }
    // one client per credential: the rotated header never reaches the first one's client
    const [a1, a2, b1, b2, a3] = dispatch.mock.contexts;
    expect(a2).toBe(a1);
    expect(b2).toBe(b1);
    expect(b1).not.toBe(a1);
    expect(a3).toBe(a1);
  } finally {
    dispatch.mockRestore();
    life.abort();
  }
});

it("keeps the warm pooled request path free of repeated per-request work", async () => {
  const { life, request } = servingPool(8);
  const RealResponse = globalThis.Response;
  let responses = 0;
  globalThis.Response = class extends RealResponse {
    constructor(...args: ConstructorParameters<typeof Response>) {
      super(...args);
      responses++;
    }
  };
  const stats = vi.spyOn(Agent.prototype, "stats", "get");
  const compose = vi.spyOn(Agent.prototype, "compose");
  const checks = vi.spyOn(BlockList.prototype, "check");
  try {
    expect(await (await request("a", "warm")).text()).toBe("ok");
    responses = 0;
    for (const spy of [stats, compose, checks]) spy.mockClear();
    for (const path of ["one", "two", "three"]) {
      expect(await (await request("a", path)).text()).toBe("ok");
    }
    expect({
      // one Response per request: the pool tracks the body inside the one safeFetch builds
      responses,
      // the wait metric reads the pool's stats only when a dispatch left the pool busy
      stats: stats.mock.calls.length,
      // no per-request dispatcher Proxy
      compose: compose.mock.calls.length,
      // the address answers of the fixed tables are remembered
      checks: checks.mock.calls.length,
    }).toEqual({ responses: 3, stats: 0, compose: 0, checks: 0 });
  } finally {
    globalThis.Response = RealResponse;
    stats.mockRestore();
    compose.mockRestore();
    checks.mockRestore();
    life.abort();
  }
});

it("counts the live successor but not a cancelled waiter as a pool start", async () => {
  const reader = new PoolReader();
  const provider = new MeterProvider({ readers: [reader] });
  expect(metrics.setGlobalMeterProvider(provider)).toBe(true);
  const dispatch = vi.spyOn(Agent.prototype, "dispatch");
  const { life, net, held, request } = servingPool(2);
  try {
    const first = await Promise.all([request("a", "hold"), request("a", "hold")]);
    expect(held).toHaveLength(2);
    const stop = new AbortController();
    const waiting = withOrgScope("a", () =>
      net.fetch(`http://127.0.0.1:${port}/cancelled`, { signal: stop.signal }),
    );
    const cancelled = expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(3));
    stop.abort();
    await cancelled;
    // Let a real request behind the cancelled entry prove the queue drained past it.
    const next = request("a", "queued").then((response) => response.text());
    void next.catch(() => {});
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(4));
    for (const res of held) res.end();
    expect(await next).toBe("ok");
    expect(await Promise.all(first.map((response) => response.text()))).toEqual(["held", "held"]);
    expect(seen.map((r) => r.url)).toEqual(["/hold", "/hold", "/queued"]);
    const points = (await reader.collect()).resourceMetrics.scopeMetrics
      .flatMap((scope) => scope.metrics)
      .find((m) => m.descriptor.name === "capybara.extension.net.pool_wait_seconds")?.dataPoints;
    expect(points).toHaveLength(2);
    expect(points?.find((p) => p.attributes.queued === true)?.value).toMatchObject({ count: 1 });
    expect(points?.find((p) => p.attributes.queued === false)?.value).toMatchObject({ count: 2 });
  } finally {
    life.abort();
    dispatch.mockRestore();
    metrics.disable();
    await provider.shutdown();
  }
});

it.each([1, 2])(
  "queues only the next H1 request at a configured cap of %i per org",
  async (limit) => {
    const reader = new PoolReader();
    const provider = new MeterProvider({ readers: [reader] });
    expect(metrics.setGlobalMeterProvider(provider)).toBe(true);
    const dispatch = vi.spyOn(Agent.prototype, "dispatch");
    const { life, held, request } = servingPool(limit);
    try {
      const first = await Promise.all(Array.from({ length: limit }, () => request("a", "hold")));
      expect(held).toHaveLength(limit);
      const next = request("a", "queued").then((r) => r.text());
      void next.catch(() => {});
      await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(limit + 1));
      expect(await (await request("b", "independent")).text()).toBe("ok");
      expect(seen.map((r) => r.url)).not.toContain("/queued");
      held[0]?.end();
      expect(await next).toBe("ok");
      for (const res of held.slice(1)) res.end();
      expect(await Promise.all(first.map((r) => r.text()))).toEqual(Array(limit).fill("held"));
      const points = (await reader.collect()).resourceMetrics.scopeMetrics
        .flatMap((scope) => scope.metrics)
        .find((m) => m.descriptor.name === "capybara.extension.net.pool_wait_seconds")?.dataPoints;
      expect(points).toHaveLength(2);
      for (const queued of [false, true]) {
        const point = points?.find((p) => p.attributes.queued === queued);
        if (!point || typeof point.value !== "object" || !("sum" in point.value))
          throw new Error("Missing wait histogram");
        expect(point.attributes).toEqual({ plugin: "pool-test", queued });
        expect(point.value.count).toBe(queued ? 1 : limit + 1);
        if (queued) expect(point.value.sum).toBeGreaterThan(0);
        else expect(point.value.sum).toBe(0);
      }
    } finally {
      life.abort();
      dispatch.mockRestore();
      metrics.disable();
      await provider.shutdown();
    }
  },
);

it("serving ctx.net reuses sockets only within the same instance, org and authority", async () => {
  const url = `http://127.0.0.1:${port}/pool`;
  const a = new AbortController();
  const b = new AbortController();
  const grant = new AbortController();
  const sockets = new Set<number | undefined>();
  handler = (req, res) => {
    sockets.add(req.socket.remotePort);
    res.end("ok");
  };
  const instances = [a, b].map(({ signal }) =>
    createExtensionNet({
      config: {
        get: () => ({ net: { allowInsecureLoopback: true, noProxy: [] } }),
      } as unknown as Pick<KernelConfigService, "get">,
      allowances: { policyFor: async () => LOOPBACK },
      log: { warn: () => {} },
      plugin: "pool-test",
      privateEndpointDeclared: () => false,
      privateEndpointGranted: () => ({ allowed: false, reason: "ungranted" }),
      signal,
      reuseConnections: true,
      // A single H1 socket makes sequential reuse observable without relying on the pool's
      // scheduling across multiple idle clients.
      seams: { dispatcherFor: (ips) => pinnedAgent(ips, { allowH2: true }) },
    }),
  );
  const read = async (index: number, org: string, authority?: AbortSignal) => {
    const instance = instances[index];
    if (!instance) throw new Error("Missing test instance");
    const response = await withOrgScope(org, () =>
      instance.fetch(url, {}, undefined, undefined, undefined, authority),
    );
    return response.text();
  };

  try {
    expect(await read(0, "a", grant.signal)).toBe("ok");
    expect(await read(0, "a", grant.signal)).toBe("ok");
    expect(sockets.size).toBe(1);
    expect(await read(0, "b")).toBe("ok");
    expect(await read(1, "a")).toBe("ok");
    expect(sockets.size).toBe(3);
    grant.abort();
    await expect(read(0, "a", grant.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(await read(0, "a", new AbortController().signal)).toBe("ok");
    expect(await read(0, "b")).toBe("ok");
    expect(sockets.size).toBe(4);
    const first = instances[0];
    if (!first) throw new Error("Missing test instance");
    fenceExtensionNet(first, "b");
    expect(await read(0, "b")).toBe("ok");
    expect(sockets.size).toBe(5);
    expect(seen).toHaveLength(7);
  } finally {
    a.abort();
    b.abort();
  }
});

it("releases an aborted request independently of a shared grant and destroys a draining route on revocation", async () => {
  const f = poolFixture();
  const grant = new AbortController();
  const request = new AbortController();
  const first = latch();
  const finish = latch();
  handler = (_req, res) => {
    if (seen.length === 1) {
      res.write("partial");
      first.release();
      void finish.ready.then(() => res.end("end"));
    } else res.end("next");
  };
  let addresses = f.addresses;
  const fetch = (signal = init().signal) =>
    f.pool.fetchResponse(
      f.url,
      { signal },
      f.policy,
      { lookup: async () => addresses, dispatcherFor: f.dispatcherFor },
      ["org"],
      [grant.signal],
    );
  try {
    const old = await fetch();
    await first.ready;
    addresses = [{ address: "93.184.216.35", family: 4 }];
    expect(await (await fetch()).text()).toBe("next");
    expect(f.clients).toHaveLength(2);
    expect(f.clients[0]?.destroyed).toBe(false);
    await fetch(request.signal);
    request.abort();
    expect(f.clients[1]?.destroyed).toBe(false);
    grant.abort();
    expect(f.clients.every((agent) => agent.destroyed)).toBe(true);
    await expect(old.text()).rejects.toMatchObject({ name: "AbortError" });
  } finally {
    finish.release();
    f.pool.close();
  }
});

it("retires an overlapping DNS set while an earlier connection is still pending", async () => {
  const f = poolFixture();
  const connecting = latch();
  const connectOld = latch();
  let answers = [{ address: "93.184.216.35", family: 4 }, ...f.addresses];
  const oldClient = new Agent({
    connect(options, callback) {
      connecting.release();
      void connectOld.ready.then(() =>
        buildConnector({})({ ...options, hostname: "127.0.0.1" }, callback),
      );
    },
  });
  const fetch = (dispatcherFor: (ips: string[]) => Agent) =>
    f.pool.fetchResponse(f.url, init(), f.policy, {
      lookup: async () => answers,
      dispatcherFor,
    });

  const earlier = fetch(() => oldClient);
  void earlier.catch(() => {});
  try {
    await connecting.ready;
    answers = f.addresses;
    expect(await (await fetch(f.dispatcherFor)).text()).toBe("ok");
    expect(f.clients).toHaveLength(1);
    expect(oldClient.closed).toBe(true);
    expect(oldClient.destroyed).toBe(false);
    connectOld.release();
    expect(await (await earlier).text()).toBe("ok");
    expect(seen).toHaveLength(2);
  } finally {
    connectOld.release();
    f.pool.close();
    await earlier.catch(() => {});
  }
});

it("keeps a body alive past the idle limit while reads make progress", async () => {
  const f = poolFixture(10, 50);
  let send = (_chunk: string) => {};
  let finish = () => {};
  handler = (_req, res) => {
    res.write("first");
    send = (chunk) => res.write(chunk);
    finish = () => res.end();
  };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const response = await f.pool.fetchResponse(f.url, init(), f.policy, {
      lookup: async () => f.addresses,
      dispatcherFor: f.dispatcherFor,
    });
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Missing response body");
    const decoder = new TextDecoder();
    expect(decoder.decode((await reader.read()).value)).toBe("first");
    for (const chunk of ["second", "third", "fourth"]) {
      await vi.advanceTimersByTimeAsync(30);
      send(chunk);
      expect(decoder.decode((await reader.read()).value)).toBe(chunk);
    }
    finish();
    expect((await reader.read()).done).toBe(true);
    await vi.advanceTimersByTimeAsync(10);
    expect(f.clients[0]?.destroyed).toBe(true);
  } finally {
    finish();
    f.pool.close();
    vi.useRealTimers();
  }
});

it.each(["finalization", "progress timeout"])(
  "cancels unread bodies and releases their checkout once on %s",
  async (cleanup) => {
    const f = poolFixture(10, 5000);
    const closed = latch();
    const finalizers = vi.spyOn(FinalizationRegistry.prototype, "register");
    handler = (_req, res) => {
      res.write("unread");
      res.once("close", closed.release);
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const request = () =>
        f.pool.fetchResponse(f.url, init(), f.policy, {
          lookup: async () => f.addresses,
          dispatcherFor: f.dispatcherFor,
        });
      const response = await request();
      await vi.advanceTimersByTimeAsync(10);
      expect(f.clients[0]?.destroyed).toBe(false);
      if (cleanup === "finalization") {
        // Invoke the actual held callback deterministically. The test itself holds the body.
        const registered = finalizers.mock.calls.find(([target]) => target === response.body);
        const finalize = registered?.[1];
        expect(typeof finalize).toBe("function");
        (finalize as () => void)();
      } else {
        await vi.advanceTimersByTimeAsync(4990);
      }
      await closed.ready;
      await expect(response.text()).rejects.toThrow(/stopped making progress|response abandoned/);
      handler = (_req, res) => res.end("next");
      expect(await (await request()).text()).toBe("next");
      expect(f.clients).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(10);
      expect(f.clients[0]?.destroyed).toBe(true);
    } finally {
      finalizers.mockRestore();
      f.pool.close();
      vi.useRealTimers();
    }
  },
);

it("keeps other tenants warm while a saturated tenant uses checked one-shot dispatchers", async () => {
  const f = poolFixture();
  handler = (req, res) => {
    if (req.url === "/hold") res.write("partial");
    else res.end("ok");
  };
  const acquire = (name: string, tenant: string, path: string, dns = f.addresses) => {
    const url = `http://${name}.invalid:${port}${path}`;
    return f.pool.fetchResponse(
      url,
      init(),
      { ...f.policy, trustedOrigins: [new URL(url).origin] },
      { lookup: async () => dns, dispatcherFor: f.dispatcherFor },
      [tenant],
      [],
      [tenant, tenant],
    );
  };
  const read = async (name: string, tenant: string) => (await acquire(name, tenant, "/ok")).text();
  try {
    expect(await read("other", "b")).toBe("ok");
    const held = await Promise.all(
      Array.from({ length: 16 }, (_, i) => acquire(`held-${i}`, "a", "/hold")),
    );
    expect(held).toHaveLength(16);
    expect(f.clients).toHaveLength(17);
    await expect(
      acquire("fallback", "a", "/denied", [{ address: "169.254.169.254", family: 4 }]),
    ).rejects.toMatchObject({ code: "net.private_address" });
    expect(f.clients).toHaveLength(17);
    expect(seen).toHaveLength(17);
    expect(await read("fallback", "a")).toBe("ok");
    expect(f.clients[17]?.destroyed).toBe(true);
    expect(await read("fallback", "a")).toBe("ok");
    expect(f.clients[18]?.destroyed).toBe(true);
    expect(await read("other", "b")).toBe("ok");
    expect(f.clients).toHaveLength(19);
    expect(f.clients[0]?.destroyed).toBe(false);
    await Promise.all(held.map((response) => response.body?.cancel()));
  } finally {
    f.pool.close();
  }
});

it.each(["empty", "error", "cancel"])(
  "releases the streaming checkout once on %s",
  async (kind) => {
    const f = poolFixture(15);
    const finish = latch();
    handler = (_req, res) => {
      if (seen.length > 1) res.end("next");
      else if (kind === "empty") res.writeHead(204).end();
      else {
        res.write("partial");
        if (kind === "error") void finish.ready.then(() => res.destroy());
      }
    };
    const request = () =>
      f.pool.fetchResponse(f.url, init(), f.policy, {
        lookup: async () => f.addresses,
        dispatcherFor: f.dispatcherFor,
      });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const response = await request();
      if (kind === "empty") expect(response.body).toBeNull();
      else if (kind === "error") {
        finish.release();
        await expect(response.text()).rejects.toThrow();
      } else {
        await response.body?.cancel();
        await response.body?.cancel();
      }
      expect(await (await request()).text()).toBe("next");
      expect(f.clients).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(15);
      expect(f.clients[0]?.destroyed).toBe(true);
    } finally {
      finish.release();
      f.pool.close();
      vi.useRealTimers();
    }
  },
);

describe("pool requests follow their long-lived signals only while they run", () => {
  const listeners = (signal: AbortSignal) => getEventListeners(signal, "abort").length;
  const epochOf = (pool: PinnedClientPool) =>
    (pool as unknown as { epoch: AbortController }).epoch.signal;

  function streaming() {
    let finish = () => {};
    handler = (_req, res) => {
      res.write("first");
      finish = () => res.end(" last");
    };
    return () => finish();
  }

  async function open(trigger: "authority" | "epoch" | "client" | "none") {
    const f = poolFixture();
    const finish = streaming();
    const authority = new AbortController();
    const caller = new AbortController();
    const epoch = epochOf(f.pool);
    // The caller's own link for the request: the pool follows its sources on it and disposes it.
    const shared = linkSignals([caller.signal]);
    const released = vi.spyOn(shared, "dispose");
    const response = await f.pool.fetchResponse(
      f.url,
      { signal: shared.signal },
      f.policy,
      { lookup: async () => f.addresses, dispatcherFor: f.dispatcherFor },
      [],
      [authority.signal],
      ["org-a", undefined],
      shared,
    );
    const reader = response.body?.getReader();
    expect((await reader?.read())?.done).toBe(false);
    // While the body is open the request follows the caller, the pool epoch and the authority.
    expect([listeners(caller.signal), listeners(epoch), listeners(authority.signal)]).toEqual([
      1, 1, 2,
    ]);
    expect(released).not.toHaveBeenCalled();
    if (trigger === "authority") authority.abort(new Error("revoked"));
    if (trigger === "epoch") f.pool.reset();
    if (trigger === "client") f.pool.revokeOrg("org-a");
    return { f, finish, authority, caller, epoch, released, reader };
  }

  it.each(["authority", "epoch", "client"] as const)(
    "cuts an open body at once when its %s aborts",
    async (trigger) => {
      const { f, finish, caller, epoch, authority, released, reader } = await open(trigger);
      try {
        // The server never finishes: only the abort can end the read.
        await expect(reader?.read()).rejects.toBeDefined();
        expect(released).toHaveBeenCalledTimes(1);
        expect([listeners(caller.signal), listeners(epoch)]).toEqual([0, 0]);
        // The authority keeps only the pooled client's own revocation listener, if any client
        // is still pooled.
        expect(listeners(authority.signal)).toBeLessThanOrEqual(1);
      } finally {
        finish();
        f.pool.close();
      }
    },
  );

  it("detaches from the caller, the epoch and the authority once the body ends", async () => {
    const { f, finish, caller, epoch, authority, released, reader } = await open("none");
    try {
      finish();
      let done = false;
      while (!done) done = (await reader?.read())?.done ?? true;
      expect(released).toHaveBeenCalledTimes(1);
      // What remains on the authority is the pooled client's revocation listener.
      expect([listeners(caller.signal), listeners(epoch), listeners(authority.signal)]).toEqual([
        0, 0, 1,
      ]);
    } finally {
      f.pool.close();
    }
  });

  it("ends the checkout when handing a chunk to the reader throws", async () => {
    const { f, finish, caller, epoch, released, reader } = await open("none");
    const enqueue = vi
      .spyOn(ReadableStreamDefaultController.prototype, "enqueue")
      .mockImplementationOnce(() => {
        throw new Error("reader gone");
      });
    try {
      finish();
      await expect(reader?.read()).rejects.toThrow("reader gone");
      expect(released).toHaveBeenCalledTimes(1);
      expect([listeners(caller.signal), listeners(epoch)]).toEqual([0, 0]);
    } finally {
      enqueue.mockRestore();
      f.pool.close();
    }
  });

  it("detaches pool.fetch from its caller and the epoch after the consumer returns", async () => {
    const f = poolFixture();
    handler = (_req, res) => res.end("ok");
    const caller = new AbortController();
    try {
      await expect(
        f.pool.fetch(
          f.url,
          { signal: caller.signal },
          f.policy,
          { lookup: async () => f.addresses, dispatcherFor: f.dispatcherFor },
          f.read,
        ),
      ).resolves.toBe("ok");
      expect([listeners(caller.signal), listeners(epochOf(f.pool))]).toEqual([0, 0]);
    } finally {
      f.pool.close();
    }
  });
});

it("serving ctx.net follows ctx.signal only while a request runs and still cuts an open body", async () => {
  const url = `http://127.0.0.1:${port}/linked`;
  const listeners = (signal: AbortSignal) => getEventListeners(signal, "abort").length;
  const life = new AbortController();
  const net = createExtensionNet({
    config: {
      get: () => ({ net: { allowInsecureLoopback: true, noProxy: [] } }),
    } as unknown as Pick<KernelConfigService, "get">,
    allowances: { policyFor: async () => LOOPBACK },
    log: { warn: () => {} },
    plugin: "linked-test",
    privateEndpointDeclared: () => false,
    privateEndpointGranted: () => ({ allowed: false, reason: "ungranted" }),
    signal: life.signal,
    reuseConnections: true,
  });
  // The pool's own close listener stays for the instance's lifetime.
  const baseline = listeners(life.signal);
  let finish = () => {};
  handler = (_req, res) => {
    res.write("first");
    finish = () => res.end(" last");
  };
  try {
    const caller = new AbortController();
    const done = await withOrgScope("a", () => net.fetch(url, { signal: caller.signal }));
    finish();
    expect(await done.text()).toBe("first last");
    await expect(
      withOrgScope("a", () => net.fetch("http://127.0.0.1:1/unreachable", {})),
    ).rejects.toBeDefined();
    expect([listeners(life.signal), listeners(caller.signal)]).toEqual([baseline, 0]);

    const open = await withOrgScope("a", () => net.fetch(url, {}));
    const reader = open.body?.getReader();
    expect((await reader?.read())?.done).toBe(false);
    expect(listeners(life.signal)).toBe(baseline + 1);
    life.abort(new Error("unloaded"));
    await expect(reader?.read()).rejects.toBeDefined();
  } finally {
    finish();
    life.abort();
  }
});

describe("net.allowInsecureLoopback by lane", () => {
  const services = (allowInsecureLoopback: boolean) => ({
    config: {
      get: () => ({ net: { allowInsecureLoopback, noProxy: [] } }),
    } as unknown as Pick<KernelConfigService, "get">,
    allowances: { policyFor: async () => LOOPBACK },
  });
  const net = (allowInsecureLoopback: boolean, isolated?: boolean) =>
    createExtensionNet({
      ...services(allowInsecureLoopback),
      log: { warn: () => {} },
      plugin: "loopback-test",
      privateEndpointDeclared: () => false,
      privateEndpointGranted: () => ({ allowed: false, reason: "ungranted" }),
      signal: new AbortController().signal,
      ...(isolated !== undefined && { isolated }),
    });
  const url = () => `http://127.0.0.1:${port}/loop`;

  it("an in-process extension reaches plain http loopback only when the setting is on", async () => {
    expect(await (await net(true).fetch(url())).text()).toBe("ok");
    await expect(net(false).fetch(url())).rejects.toMatchObject({ name: "NetDeniedError" });
  });

  it("an isolated extension never reaches plain http loopback, the setting on or not", async () => {
    await expect(net(true, true).fetch(url())).rejects.toMatchObject({ name: "NetDeniedError" });
    await expect(net(false, true).fetch(url())).rejects.toMatchObject({ name: "NetDeniedError" });
    expect(seen).toHaveLength(0);
  });

  it("an isolated extension is refused a name resolving to 127.0.0.2, [::1] and a redirect to loopback", async () => {
    const origin = `http://gw.example:${port}`;
    const isolatedNet = createExtensionNet({
      config: {
        get: () => ({ net: { allowInsecureLoopback: true, noProxy: [] } }),
      } as unknown as Pick<KernelConfigService, "get">,
      // the org allows the redirector's exact origin (a private address)
      allowances: {
        policyFor: async () => ({ allowPrivateHosts: [], trustedOrigins: [origin] }),
      },
      seams: {
        lookup: async (host: string) =>
          host === "loop2.example"
            ? [{ address: "127.0.0.2", family: 4 }]
            : [{ address: "10.1.2.3", family: 4 }],
        // every connection reaches the local server, whatever address was checked
        dispatcherFor: () =>
          new Agent({
            connect: (opts, cb) =>
              buildConnector({})({ ...opts, hostname: "127.0.0.1", port: String(port) }, cb),
          }),
      },
      log: { warn: () => {} },
      plugin: "loopback-test",
      privateEndpointDeclared: () => false,
      privateEndpointGranted: () => ({ allowed: false, reason: "ungranted" }),
      signal: new AbortController().signal,
      isolated: true,
    });
    const refused = (p: Promise<unknown>) =>
      expect(p).rejects.toMatchObject({ name: "NetDeniedError" });
    await refused(isolatedNet.fetch(`http://loop2.example:${port}/x`, {}, { orgId: "o" }));
    await refused(isolatedNet.fetch(`http://[::1]:${port}/x`, {}, { orgId: "o" }));
    expect(seen).toHaveLength(0);
    // an allowed origin that redirects to loopback: the redirect is never followed
    handler = (_req, res) => {
      res.writeHead(302, { location: `http://127.0.0.1:${port}/inside` }).end();
    };
    await expect(isolatedNet.fetch(`${origin}/redirect`, {}, { orgId: "o" })).rejects.toMatchObject(
      { name: "NetDeniedError", code: "net.redirect" },
    );
    expect(seen.map((s) => s.url)).toEqual(["/redirect"]);
  });

  it("isolated push egress refuses loopback; in-process push egress follows the setting", async () => {
    const life = new AbortController();
    try {
      const read = (egress: ReturnType<typeof createPushEgress>) =>
        egress.fetch(url(), { signal: AbortSignal.timeout(5_000) }, (r) => r.text());
      await expect(
        read(createPushEgress(services(true), life.signal, { isolated: true })),
      ).rejects.toMatchObject({ name: "NetDeniedError" });
      expect(seen).toHaveLength(0);
      expect(await read(createPushEgress(services(true), life.signal))).toBe("ok");
    } finally {
      life.abort();
    }
  });
});
