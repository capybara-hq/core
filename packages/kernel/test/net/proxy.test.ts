import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createHttpServer, type IncomingMessage, type Server } from "node:http";
import { createSecureServer } from "node:http2";
import { createServer as createHttpsServer } from "node:https";
import {
  type AddressInfo,
  createServer as createNetServer,
  connect as netConnect,
  type Socket,
} from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { type FakeGitServer, startFakeGitServer } from "@capybara-hq/testing";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resolveGitCommit } from "../../src/catalog/git-source.js";
import { PinnedClientPool } from "../../src/net/pinned-client-pool.js";
import { bypassesProxy, proxyAgent, proxyUrlProblem } from "../../src/net/proxy.js";
import { type LookupFn, NetDeniedError, type NetPolicy } from "../../src/net/public-address.js";
import {
  checkEgress,
  NetBodyTooLargeError,
  pinnedAgent,
  safeFetch,
} from "../../src/net/safe-fetch.js";
import { selfSigned } from "./self-signed.js";

const { cert, key } = selfSigned(
  ["target.example", "direct.example", "git.example"],
  ["127.0.0.1", "10.1.2.3"],
);

// --- a TLS target and CONNECT proxies (plain http and https) ---

let target: Server;
let targetPort: number;
const targetSeen: { host: string | undefined; url: string }[] = [];

type ProxyMode = "tunnel" | "refuse" | "unsupported";
type ProxyLog = { connects: string[]; auth: (string | undefined)[] };
let mode: ProxyMode = "tunnel";
/** Where the proxy tunnels every CONNECT (it is the proxy that "resolves" the target). */
let tunnelPort = 0;

function onConnect(log: ProxyLog) {
  return (req: IncomingMessage, client: Socket, head: Buffer) => {
    log.connects.push(req.url ?? "");
    log.auth.push(req.headers["proxy-authorization"]);
    if (mode === "unsupported") {
      client.end("HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    if (mode === "refuse") {
      client.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const upstream = netConnect(tunnelPort, "127.0.0.1", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
  };
}

let httpProxy: Server;
let httpsProxy: Server;
let httpProxyPort: number;
let httpsProxyPort: number;
const httpLog: ProxyLog = { connects: [], auth: [] };
const httpsLog: ProxyLog = { connects: [], auth: [] };

const listen = async (s: Server) => {
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return (s.address() as AddressInfo).port;
};
const close = async (s: Server | undefined) => {
  if (!s) return;
  s.closeAllConnections();
  await new Promise((r) => s.close(r));
};

beforeAll(async () => {
  target = createHttpsServer({ cert, key }, (req, res) => {
    targetSeen.push({ host: req.headers.host, url: req.url ?? "" });
    if (req.url === "/pooled-redirect") {
      res.writeHead(302, { location: "/pooled-redirect-destination" }).end();
    } else if (req.url === "/pooled-oversize") {
      res.write(Buffer.alloc(64 * 1024));
      res.end("!");
    } else {
      res.end("ok");
    }
  });
  targetPort = await listen(target);
  httpProxy = createHttpServer((_req, res) => res.writeHead(405).end());
  httpProxy.on("connect", onConnect(httpLog));
  httpProxyPort = await listen(httpProxy);
  httpsProxy = createHttpsServer({ cert, key }, (_req, res) => res.writeHead(405).end());
  httpsProxy.on("connect", onConnect(httpsLog));
  httpsProxyPort = await listen(httpsProxy);
});
afterAll(async () => {
  await Promise.all([close(target), close(httpProxy), close(httpsProxy)]);
});
beforeEach(() => {
  mode = "tunnel";
  tunnelPort = targetPort;
  targetSeen.length = 0;
  for (const l of [httpLog, httpsLog]) {
    l.connects.length = 0;
    l.auth.length = 0;
  }
});

const policy = (over: Partial<NetPolicy> = {}, proxyUrl?: string): NetPolicy => ({
  allowInsecureLoopback: false,
  allowPrivateHosts: [],
  trustedOrigins: [],
  proxy: { url: proxyUrl ?? `http://127.0.0.1:${httpProxyPort}`, noProxy: [] },
  ...over,
});
const init = () => ({ signal: AbortSignal.timeout(5_000) });
const publicLookup: LookupFn = async () => [{ address: "93.184.216.34", family: 4 }];
const viaProxy = {
  lookup: publicLookup,
  proxyDispatcherFor: (u: string) => proxyAgent(u, { ca: cert }),
};

async function denied(p: Promise<unknown>): Promise<NetDeniedError> {
  const e = await p.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(NetDeniedError);
  return e as NetDeniedError;
}

describe("safeFetch through an egress proxy", () => {
  it("tunnels with CONNECT, sends Basic proxy credentials after a public DNS answer", async () => {
    const url = `http://capy:p%40ss@127.0.0.1:${httpProxyPort}`;
    const res = await safeFetch(
      `https://target.example:${targetPort}/x`,
      init(),
      policy({}, url),
      viaProxy,
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
    expect(httpLog.connects).toEqual([`target.example:${targetPort}`]);
    expect(httpLog.auth).toEqual([`Basic ${Buffer.from("capy:p@ss").toString("base64")}`]);
    expect(targetSeen).toEqual([{ host: `target.example:${targetPort}`, url: "/x" }]);
  });

  it("works with an https proxy", async () => {
    const res = await safeFetch(
      `https://target.example:${targetPort}/s`,
      init(),
      policy({}, `https://127.0.0.1:${httpsProxyPort}`),
      {
        lookup: publicLookup,
        proxyDispatcherFor: (u) => proxyAgent(u, { ca: cert, proxyCa: cert }),
      },
    );
    expect(await res.text()).toBe("ok");
    expect(httpsLog.connects).toEqual([`target.example:${targetPort}`]);
    expect(httpsLog.auth).toEqual([undefined]);
  });

  it("refuses a private IP-literal target before contacting the proxy", async () => {
    const e = await denied(safeFetch("https://10.0.0.1/x", init(), policy(), viaProxy));
    expect(e).toMatchObject({ code: "net.private_address", host: "10.0.0.1" });
    // link-local stays refused whatever the exemptions
    const metadata = await denied(
      safeFetch(
        "https://169.254.169.254/latest",
        init(),
        policy({ allowPrivateHosts: ["169.254.0.0/16"] }),
        viaProxy,
      ),
    );
    expect(metadata.code).toBe("net.private_address");
    expect(httpLog.connects).toEqual([]);
  });

  it.each(["10.0.0.8", "127.0.0.1", "169.254.169.254", "198.18.0.1"])(
    "rejects a mixed DNS answer containing %s before CONNECT",
    async (address) => {
      const e = await denied(
        safeFetch(`https://target.example:${targetPort}/x`, init(), policy(), {
          ...viaProxy,
          lookup: async () => [
            { address: "93.184.216.34", family: 4 },
            { address, family: 4 },
          ],
        }),
      );
      expect(e.code).toBe("net.private_address");
      expect(httpLog.connects).toEqual([]);
    },
  );

  it("delegates DNS only for names when explicitly enabled", async () => {
    const p = policy();
    if (p.proxy) p.proxy.resolvesNames = true;
    const options = {
      ...viaProxy,
      lookup: async () => {
        throw new Error("unexpected local DNS");
      },
    };
    const res = await safeFetch(`https://target.example:${targetPort}/x`, init(), p, options);
    expect(await res.text()).toBe("ok");
    const e = await denied(safeFetch("https://10.0.0.1/x", init(), p, options));
    expect(e.code).toBe("net.private_address");
    expect(httpLog.connects).toEqual([`target.example:${targetPort}`]);
  });

  it("fails closed when local resolution fails", async () => {
    const e = await denied(
      safeFetch(`https://target.example:${targetPort}/x`, init(), policy(), {
        ...viaProxy,
        lookup: async () => [],
      }),
    );
    expect(e.code).toBe("net.dns_failed");
    expect(httpLog.connects).toEqual([]);
  });

  it("pins an exempt IP literal directly even with proxy DNS enabled", async () => {
    const p = policy({ allowPrivateHosts: ["10.1.0.0/16"] });
    if (p.proxy) p.proxy.resolvesNames = true;
    const { route } = await checkEgress("https://10.1.2.3/lit", p, {}, init().signal);
    expect(route).toEqual({ ips: ["10.1.2.3"] });
    expect(httpLog.connects).toEqual([]);
  });

  it("goes direct for a noProxy host, resolving and pinning it locally", async () => {
    let lookups = 0;
    const lookup: LookupFn = async () => {
      lookups += 1;
      return [{ address: "127.0.0.1", family: 4 }];
    };
    const p = policy({ trustedOrigins: [`https://direct.example:${targetPort}`] });
    p.proxy = { url: p.proxy?.url ?? "", noProxy: ["example"], resolvesNames: true };
    const pinned: string[][] = [];
    const res = await safeFetch(`https://direct.example:${targetPort}/d`, init(), p, {
      lookup,
      dispatcherFor: (ips) => {
        pinned.push(ips);
        return pinnedAgent(ips, { ca: cert });
      },
      proxyDispatcherFor: () => {
        throw new Error("the proxy must not be used");
      },
    });
    expect(await res.text()).toBe("ok");
    expect(lookups).toBe(1);
    expect(pinned).toEqual([["127.0.0.1"]]);
    expect(httpLog.connects).toEqual([]);
  });

  it("a proxy answering 403 is net.proxy_refused, without the credentials", async () => {
    mode = "refuse";
    const e = await denied(
      safeFetch(
        `https://target.example:${targetPort}/x`,
        init(),
        policy({}, `http://capy:hunter2@127.0.0.1:${httpProxyPort}`),
        viaProxy,
      ),
    );
    expect(e.code).toBe("net.proxy_refused");
    expect(e.host).toBe("target.example");
    expect(e.message).toContain("403");
    expect(e.message).not.toContain("hunter2");
    expect(e.message).not.toContain("capy");
    expect(targetSeen).toEqual([]);
  });

  it("an unreachable proxy fails without echoing the credentials", async () => {
    const closed = createHttpServer();
    const port = await listen(closed);
    await close(closed);
    const e = await safeFetch(
      `https://target.example:${targetPort}/x`,
      init(),
      policy({}, `http://capy:hunter2@127.0.0.1:${port}`),
      viaProxy,
    ).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(Error);
    const text = `${(e as Error).message} ${String((e as { cause?: Error }).cause?.message)}`;
    expect(text).toContain(`127.0.0.1:${port}`);
    expect(text).not.toContain("hunter2");
  });

  it("loopback http under allowInsecureLoopback never goes through the proxy", async () => {
    const plain = createHttpServer((_req, res) => res.end("plain"));
    const port = await listen(plain);
    try {
      const res = await safeFetch(
        `http://127.0.0.1:${port}/`,
        init(),
        policy({ allowInsecureLoopback: true }),
        viaProxy,
      );
      expect(await res.text()).toBe("plain");
      expect(httpLog.connects).toEqual([]);
    } finally {
      await close(plain);
    }
  });
});

/** A raw TCP "proxy" that answers every CONNECT with `answer` (it never tunnels). */
async function rawProxy(answer: (client: Socket) => void) {
  const sockets = new Set<Socket>();
  const server = createNetServer((client) => {
    sockets.add(client);
    client.on("error", () => {});
    client.on("close", () => sockets.delete(client));
    let seen = "";
    client.on("data", (d: Buffer) => {
      if (seen.includes("\r\n\r\n")) return;
      seen += d.toString("latin1");
      if (seen.includes("\r\n\r\n")) answer(client);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://capy:hunter2@127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: async () => {
      for (const c of sockets) c.destroy();
      await new Promise((r) => server.close(r));
    },
  };
}

/** The fetch error's message and its cause's message, joined. */
async function failure(p: Promise<unknown>): Promise<string> {
  const e = await p.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(Error);
  return `${(e as Error).message} ${String((e as { cause?: Error }).cause?.message)}`;
}

describe("the tunnel itself", () => {
  it("refuses a target certificate for another name sent through the tunnel", async () => {
    // TLS to the target runs over the tunnel and verifies the target's hostname, so a proxy (or
    // anything behind it) cannot answer for target.example with another name's certificate
    const other = selfSigned(["other.example"], []);
    const impostor = createHttpsServer({ cert: other.cert, key: other.key }, (_req, res) =>
      res.end("impostor"),
    );
    tunnelPort = await listen(impostor);
    try {
      const text = await failure(
        safeFetch(`https://target.example:${targetPort}/x`, init(), policy(), {
          lookup: publicLookup,
          proxyDispatcherFor: (u) => proxyAgent(u, { ca: [cert, other.cert] }),
        }),
      );
      expect(text).toMatch(/altnames|does not match|ERR_TLS_CERT_ALTNAME_INVALID/i);
      expect(httpLog.connects).toEqual([`target.example:${targetPort}`]);
    } finally {
      await close(impostor);
    }
  });

  it("refuses a malformed CONNECT answer", async () => {
    const proxy = await rawProxy((c) => c.write("garbage\r\n\r\n"));
    try {
      const text = await failure(
        safeFetch(
          `https://target.example:${targetPort}/x`,
          init(),
          policy({}, proxy.url),
          viaProxy,
        ),
      );
      expect(text).toContain("invalid response to CONNECT");
      expect(text).not.toContain("hunter2");
    } finally {
      await proxy.close();
    }
  });

  it("refuses an oversized CONNECT answer head, even when it arrives with its terminator", async () => {
    const proxy = await rawProxy((c) =>
      c.write(`HTTP/1.1 200 OK\r\nX-Pad: ${"a".repeat(20 * 1024)}\r\n\r\n`),
    );
    try {
      const text = await failure(
        safeFetch(
          `https://target.example:${targetPort}/x`,
          init(),
          policy({}, proxy.url),
          viaProxy,
        ),
      );
      expect(text).toContain("the proxy response head is too large");
      expect(targetSeen).toEqual([]);
    } finally {
      await proxy.close();
    }
  });

  it("gives up on a proxy that trickles its answer: one total deadline, not an idle timeout", async () => {
    const timers: NodeJS.Timeout[] = [];
    const proxy = await rawProxy((c) => {
      c.write("HTTP/1.1 200 OK\r\nX-Slow: ");
      // A byte every 50 ms would keep an idle timeout from ever firing
      timers.push(setInterval(() => c.writable && c.write("a"), 50));
    });
    try {
      const started = Date.now();
      const text = await failure(
        safeFetch(`https://target.example:${targetPort}/x`, init(), policy({}, proxy.url), {
          lookup: publicLookup,
          proxyDispatcherFor: (u) => proxyAgent(u, { ca: cert, tunnelTimeoutMs: 400 }),
        }),
      );
      expect(text).toContain("did not answer CONNECT in time");
      expect(text).toContain("127.0.0.1:");
      expect(text).not.toContain("hunter2");
      expect(Date.now() - started).toBeLessThan(3_000);
    } finally {
      for (const t of timers) clearInterval(t);
      await proxy.close();
    }
  });
});

describe("proxy helpers", () => {
  it("bypassesProxy matches an entry and its subdomains only", () => {
    const list = ["internal.example", ".corp.example", "10.0.0.5"];
    expect(bypassesProxy("internal.example", list)).toBe(true);
    expect(bypassesProxy("git.internal.example", list)).toBe(true);
    expect(bypassesProxy("GIT.Corp.Example.", list)).toBe(true);
    expect(bypassesProxy("corp.example", list)).toBe(true);
    expect(bypassesProxy("notinternal.example", list)).toBe(false);
    expect(bypassesProxy("10.0.0.5", list)).toBe(true);
    expect(bypassesProxy("110.0.0.5", list)).toBe(false);
  });

  it("proxyUrlProblem accepts http(s) URLs only and never echoes the value", () => {
    expect(proxyUrlProblem("http://u:secret@proxy:3128")).toBeUndefined();
    expect(proxyUrlProblem("https://proxy.internal")).toBeUndefined();
    expect(proxyUrlProblem("http://secret%zz:x@proxy:3128")).toBe(
      "the user name or password is not valid percent-encoding",
    );
    expect(proxyUrlProblem("http://u:secret%E0%A4%A@proxy:3128")).toBe(
      "the user name or password is not valid percent-encoding",
    );
    for (const bad of ["socks5://u:secret@p:1080", "http://u:secret@p:3128/path", "secret"]) {
      const problem = proxyUrlProblem(bad);
      expect(problem).toBeDefined();
      expect(problem).not.toContain("secret");
    }
  });
});

// --- a git marketplace behind the proxy with delegated DNS ---

describe("git through the egress proxy", () => {
  let git: FakeGitServer;
  let front: tls.Server;
  let tempRoot: string;
  const defaults = tls.getCACertificates("default");

  beforeAll(async () => {
    git = await startFakeGitServer();
    const gitPort = Number(new URL(git.url("x")).port);
    // a TLS front for the fake git server: the proxy tunnels to it
    front = tls.createServer({ cert, key }, (s) => {
      const up = netConnect(gitPort, "127.0.0.1");
      s.pipe(up).pipe(s);
      up.on("error", () => s.destroy());
      s.on("error", () => up.destroy());
    });
    await new Promise<void>((r) => front.listen(0, "127.0.0.1", r));
    tempRoot = await mkdtemp(join(tmpdir(), "proxy-git-test-"));
    // git-source builds its own dispatchers: trust the test certificate process-wide here
    tls.setDefaultCACertificates([...defaults, cert]);
  });
  afterAll(async () => {
    tls.setDefaultCACertificates(defaults);
    await git?.stop();
    if (front) await new Promise((r) => front.close(r));
    if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
  });
  afterEach(() => {
    tunnelPort = targetPort;
  });

  it("resolves a commit through the proxy without local DNS when explicitly delegated", async () => {
    const head = await git.commit("market", { "marketplace.json": "{}" });
    tunnelPort = (front.address() as AddressInfo).port;
    const net = policy();
    if (net.proxy) net.proxy.resolvesNames = true;
    const sha = await resolveGitCommit(
      { url: `https://git.example:${tunnelPort}/market.git` },
      {
        net,
        signal: AbortSignal.timeout(30_000),
        maxBytes: 10 * 1024 * 1024,
        tempRoot,
      },
    );
    expect(sha).toBe(head);
    expect(httpLog.connects.every((c) => c === `git.example:${tunnelPort}`)).toBe(true);
    expect(httpLog.connects.length).toBeGreaterThan(0);
  });
});

describe("pooled HTTP/2 egress", () => {
  it.each(["direct", "connect"] as const)(
    "reuses a TLS session and retires it on reset (%s)",
    async (route) => {
      let completeHeldResponse = () => {};
      let notifyReading = () => {};
      const reading = new Promise<void>((resolve) => {
        notifyReading = resolve;
      });
      const h2 = createSecureServer({ key, cert }, (request, response) => {
        request.resume();
        if (request.url === "/hold") {
          response.write("http2");
          completeHeldResponse = () => response.end("-complete");
        } else response.end("http2");
      });
      const sessions = new Set<import("node:http2").ServerHttp2Session>();
      const closed: Promise<unknown>[] = [];
      h2.on("session", (session) => {
        sessions.add(session);
        closed.push(new Promise((resolve) => session.once("close", resolve)));
        session.on("error", () => {});
      });
      await new Promise<void>((resolve) => h2.listen(0, "127.0.0.1", resolve));
      const port = (h2.address() as AddressInfo).port;
      tunnelPort = port;
      const waits: boolean[] = [];
      const pool = new PinnedClientPool(undefined, 1, undefined, (queued) => waits.push(queued));
      const targetUrl = `https://target.example:${port}/send`;
      const net =
        route === "connect"
          ? policy()
          : policy({ allowInsecureLoopback: true, trustedOrigins: [new URL(targetUrl).origin] });
      if (route === "direct")
        net.proxy = { url: net.proxy?.url ?? "", noProxy: ["target.example"] };
      let lookups = 0;
      let addresses = [{ address: "127.0.0.1", family: 4 }];
      const lookup: LookupFn = async () => {
        lookups++;
        return route === "connect" ? [{ address: "93.184.216.34", family: 4 }] : addresses;
      };
      const request = (url = targetUrl, consume = (response: Response) => response.text()) =>
        pool.fetch(
          url,
          { ...init(), method: "POST", body: "{}" },
          net,
          {
            lookup,
            dispatcherFor: (ips) => pinnedAgent(ips, { ca: cert, allowH2: true }),
            proxyDispatcherFor: (url) => proxyAgent(url, { ca: cert, allowH2: true }),
          },
          consume,
        );
      try {
        expect(await request()).toBe("http2");
        expect(await request()).toBe("http2");
        expect(sessions.size).toBe(1);
        expect(lookups).toBe(2);
        expect(httpLog.connects).toEqual(route === "connect" ? [`target.example:${port}`] : []);
        if (route === "direct") {
          const held = request(new URL("/hold", targetUrl).href, async (response) => {
            notifyReading();
            return response.text();
          });
          void held.catch(() => {});
          await reading;
          // A live H2 response still leaves the session available for multiplexing.
          expect(await request()).toBe("http2");
          expect(sessions.size).toBe(1);
          expect(waits).toEqual([false, false, false, false]);
          addresses = [...addresses, { address: "93.184.216.35", family: 4 }];
          expect(await request()).toBe("http2");
          expect(sessions.size).toBe(2);
          completeHeldResponse();
          await expect(held).resolves.toBe("http2-complete");
        }
        const beforeReset = sessions.size;
        pool.reset();
        await Promise.all(closed);
        expect(await request()).toBe("http2");
        expect(sessions.size).toBe(beforeReset + 1);
      } finally {
        completeHeldResponse();
        pool.close();
        for (const session of sessions) session.destroy();
        await new Promise<void>((resolve) => h2.close(() => resolve()));
      }
    },
  );

  it("reports an egress proxy that cannot establish hostname CONNECT", async () => {
    mode = "unsupported";
    const pool = new PinnedClientPool();
    try {
      await expect(
        pool.fetch(
          `https://target.example:${targetPort}/push`,
          init(),
          policy(),
          viaProxy,
          (response) => response.text(),
        ),
      ).rejects.toMatchObject({ code: "egress.proxy_unsupported" });
      expect(targetSeen).toHaveLength(0);
    } finally {
      pool.close();
    }
  });
});

it("refuses redirects and bounds streamed responses on a warm CONNECT tunnel", async () => {
  const pool = new PinnedClientPool();
  const origin = `https://target.example:${targetPort}`;
  const request = (path: string) =>
    pool.fetch(
      origin + path,
      init(),
      policy(),
      {
        ...viaProxy,
        proxyDispatcherFor: (url) => proxyAgent(url, { ca: cert, allowH2: true }),
        maxBytes: 64 * 1024,
        redirects: "refuse",
      },
      (response) => response.text(),
    );
  try {
    expect(await request("/warm")).toBe("ok");
    await expect(request("/pooled-redirect")).rejects.toMatchObject({ code: "net.redirect" });
    expect(httpLog.connects).toHaveLength(1);
    expect(await request("/rewarm")).toBe("ok");
    const warmTunnels = httpLog.connects.length;
    await expect(request("/pooled-oversize")).rejects.toBeInstanceOf(NetBodyTooLargeError);
    expect(httpLog.connects).toHaveLength(warmTunnels);
    expect(targetSeen.map(({ url }) => url)).toEqual([
      "/warm",
      "/pooled-redirect",
      "/rewarm",
      "/pooled-oversize",
    ]);
  } finally {
    pool.close();
  }
});

it("closes a pending CONNECT immediately when the serving client's authority is revoked", async () => {
  const pool = new PinnedClientPool();
  const authority = new AbortController();
  let onConnect: () => void = () => {};
  let onClose: () => void = () => {};
  const connecting = new Promise<void>((resolve) => {
    onConnect = resolve;
  });
  const closed = new Promise<void>((resolve) => {
    onClose = resolve;
  });
  const proxy = await rawProxy((socket) => {
    socket.once("close", onClose);
    onConnect();
  });
  const request = pool.fetchResponse(
    `https://target.example:${targetPort}/push`,
    init(),
    policy({ proxy: { url: proxy.url, noProxy: [] } }),
    { lookup: publicLookup },
    ["org"],
    [authority.signal],
  );
  void request.catch(() => {});
  try {
    await connecting;
    authority.abort();
    await expect(request).rejects.toMatchObject({ name: "AbortError" });
    await closed;
    expect(targetSeen).toHaveLength(0);
  } finally {
    pool.close();
    await proxy.close();
  }
});
