import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FetchOwners, KernelFetchOwner, withFetchOwner } from "../../src/net/kernel-fetch-owner.js";
import { type LookupFn, NetDeniedError, type NetPolicy } from "../../src/net/public-address.js";
import { NetBodyTooLargeError, safeFetch } from "../../src/net/safe-fetch.js";

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

let server: Server;
let port: number;
let handler: Handler;
let sockets = 0;
let requests = 0;

beforeAll(async () => {
  server = createServer((req, res) => {
    requests++;
    handler(req, res);
  });
  // The socket counts assert reuse, so idle time must never retire a socket. At Node's default of
  // 5 s the server advertises `Keep-Alive: timeout=5`, and undici drops an idle socket after about
  // 3 s: a test worker starved that long between two requests opened a second socket.
  server.keepAliveTimeout = 120_000;
  server.on("connection", () => sockets++);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});
beforeEach(() => {
  server.closeAllConnections();
  sockets = 0;
  requests = 0;
  handler = (_req, res) => res.end("ok");
});

const POLICY: NetPolicy = {
  allowInsecureLoopback: true,
  allowPrivateHosts: [],
  trustedOrigins: [],
};
const init = () => ({ signal: AbortSignal.timeout(10_000) });
const url = (path: string) => `http://localhost:${port}${path}`;

/** A lookup that counts its calls and answers `answer()` (the loopback address by default). */
function countingLookup(answer: () => string = () => "127.0.0.1") {
  const lookup: LookupFn & { calls: number } = Object.assign(
    async () => {
      lookup.calls++;
      return [{ address: answer(), family: 4 }];
    },
    { calls: 0 },
  );
  return lookup;
}

async function read(res: Response): Promise<string> {
  return res.text();
}

describe("KernelFetchOwner", () => {
  it("reuses one socket within an owner; the standalone path opens one per request", async () => {
    const owner = new KernelFetchOwner();
    try {
      for (const path of ["/a", "/b", "/c"]) {
        expect(await read(await owner.fetch(url(path), init(), POLICY))).toBe("ok");
      }
    } finally {
      owner.close();
    }
    expect(sockets).toBe(1);
    sockets = 0;
    for (const path of ["/a", "/b", "/c"]) {
      expect(await read(await safeFetch(url(path), init(), POLICY))).toBe("ok");
    }
    expect(sockets).toBe(3);
  });

  it("gives separate owners separate sockets", async () => {
    const a = new KernelFetchOwner();
    const b = new KernelFetchOwner();
    try {
      await read(await a.fetch(url("/a"), init(), POLICY));
      await read(await b.fetch(url("/b"), init(), POLICY));
      await read(await a.fetch(url("/a"), init(), POLICY));
      await read(await b.fetch(url("/b"), init(), POLICY));
    } finally {
      a.close();
      b.close();
    }
    expect(sockets).toBe(2);
  });

  it("checks DNS on every retry, keeps the retry budget and returns the checkout before the next try", async () => {
    let n = 0;
    handler = (_req, res) => {
      n++;
      res.statusCode = n < 3 ? 503 : 200;
      res.end(n < 3 ? "busy" : "ok");
    };
    const lookup = countingLookup();
    const owner = new KernelFetchOwner();
    try {
      const res = await owner.fetch(url("/retry"), init(), POLICY, {
        lookup,
        retry: { attempts: 3, backoffMs: 1 },
      });
      expect(res.status).toBe(200);
      expect(await read(res)).toBe("ok");
    } finally {
      owner.close();
    }
    expect(requests).toBe(3);
    expect(lookup.calls).toBe(3);
    // a checkout still held by a retried response would make the next try open another socket
    expect(sockets).toBe(1);
  });

  it("returns the last retryable answer after the unchanged attempt budget", async () => {
    handler = (_req, res) => {
      res.statusCode = 503;
      res.end("busy");
    };
    const owner = new KernelFetchOwner();
    try {
      const res = await owner.fetch(url("/down"), init(), POLICY, {
        retry: { attempts: 3, backoffMs: 1 },
      });
      expect(res.status).toBe(503);
      await res.body?.cancel();
    } finally {
      owner.close();
    }
    expect(requests).toBe(3);
  });

  it("refuses a warm route whose name now resolves to a private address", async () => {
    let address = "127.0.0.1";
    const lookup = countingLookup(() => address);
    const owner = new KernelFetchOwner();
    try {
      await read(await owner.fetch(url("/a"), init(), POLICY, { lookup }));
      address = "10.0.0.1";
      const e = await owner.fetch(url("/b"), init(), POLICY, { lookup }).catch((err) => err);
      expect(e).toBeInstanceOf(NetDeniedError);
      expect((e as NetDeniedError).code).toBe("net.private_address");
    } finally {
      owner.close();
    }
    expect(requests).toBe(1);
  });

  it("still refuses redirects and caps bodies", async () => {
    const owner = new KernelFetchOwner();
    try {
      handler = (_req, res) => {
        res.statusCode = 302;
        res.setHeader("location", "https://elsewhere.example/");
        res.end();
      };
      const e = await owner.fetch(url("/r"), init(), POLICY).catch((err) => err);
      expect((e as NetDeniedError).code).toBe("net.redirect");
      handler = (_req, res) => res.end("x".repeat(100));
      await expect(owner.fetch(url("/big"), init(), POLICY, { maxBytes: 10 })).rejects.toThrow(
        NetBodyTooLargeError,
      );
      handler = (_req, res) => {
        res.write("x".repeat(8));
        res.end("x".repeat(8));
      };
      const res = await owner.fetch(url("/chunked"), init(), POLICY, { maxBytes: 10 });
      await expect(res.text()).rejects.toThrow(NetBodyTooLargeError);
    } finally {
      owner.close();
    }
  });

  it("close ends a body being read and a retry wait, and refuses new requests", async () => {
    handler = (_req, res) => {
      res.write("partial");
    };
    const owner = new KernelFetchOwner();
    const res = await owner.fetch(url("/slow"), init(), POLICY);
    const reading = res.text();
    owner.close();
    await expect(reading).rejects.toThrow();

    handler = (_req, res) => {
      res.statusCode = 503;
      res.end("busy");
    };
    const waiting = new KernelFetchOwner();
    const pending = waiting.fetch(url("/down"), init(), POLICY, {
      retry: { attempts: 3, backoffMs: 60_000 },
    });
    // the first attempt answers 503; the owner closes during the backoff
    while (requests < 2) await new Promise((r) => setImmediate(r));
    waiting.close();
    await expect(pending).rejects.toThrow(/Egress owner closed/);
    await expect(waiting.fetch(url("/a"), init(), POLICY)).rejects.toThrow(/Egress owner closed/);
  });
});

describe("FetchOwners", () => {
  it("closes an operation owner when its work settles and live ones when the service stops", async () => {
    const owners = new FetchOwners();
    let kept: ((u: string) => Promise<Response>) | undefined;
    await owners.run(async (fetch) => {
      await read(await fetch(url("/a"), init(), POLICY));
      await read(await fetch(url("/b"), init(), POLICY));
      kept = (u) => fetch(u, init(), POLICY);
    });
    expect(sockets).toBe(1);
    await expect(kept?.(url("/c"))).rejects.toThrow(/Egress owner closed/);

    let release = () => {};
    const blocked = new Promise<void>((r) => {
      release = r;
    });
    let live: ((u: string) => Promise<Response>) | undefined;
    const running = owners.run(async (fetch) => {
      live = (u) => fetch(u, init(), POLICY);
      await blocked;
    });
    await read(await owners.fetch(url("/svc"), init(), POLICY));
    owners.close();
    await expect(live?.(url("/d"))).rejects.toThrow(/Egress owner closed/);
    await expect(owners.fetch(url("/e"), init(), POLICY)).rejects.toThrow(/Egress owner closed/);
    release();
    await running;
  });

  it("withFetchOwner closes its owner after the work", async () => {
    let kept: ((u: string) => Promise<Response>) | undefined;
    await withFetchOwner(async (fetch) => {
      await read(await fetch(url("/a"), init(), POLICY));
      kept = (u) => fetch(u, init(), POLICY);
    });
    await expect(kept?.(url("/b"))).rejects.toThrow(/Egress owner closed/);
  });
});
