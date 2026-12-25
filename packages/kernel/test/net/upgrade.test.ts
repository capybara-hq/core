import { createServer as createHttpServer, type IncomingMessage, type Server } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { type AddressInfo, isIP, connect as netConnect, type Socket } from "node:net";
import {
  type ExtensionWebSocket,
  type ExtensionWebSocketCloseEvent,
  NetDeniedError as SdkNetDeniedError,
} from "@capybara-hq/plugin-sdk";
import { Agent, buildConnector } from "undici";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type WebSocket from "ws";
import { WebSocketServer } from "ws";
import {
  createExtensionNet,
  fenceExtensionNet,
  type KernelNetCredential,
} from "../../src/ctx/net.js";
import { ApiError } from "../../src/errors.js";
import type { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import type { PrivateEndpoint } from "../../src/net/private-endpoints.js";
import type { LookupFn } from "../../src/net/public-address.js";
import {
  UPGRADE_LIMIT_DEFAULTS,
  UpgradeLimiter,
  type UpgradeLimitsConfig,
} from "../../src/net/upgrade-limits.js";
import { recordChannelMeasurement } from "../helpers/channel-measurement.js";
import { selfSigned } from "./self-signed.js";

// ctx.net.websocket / ctx.net.upgrade (plan task 3.1c): the destination authorized before any I/O,
// one DNS check and a socket dialed to the checked address only, the handshake verified, validated
// redirects, caps scoped to upgraded connections, backpressure, and the lifetime (caller, ctx.signal,
// revocation, alias lease). Hostnames resolve through a fake DNS table; the upgrade connector's
// dial seam sends every checked connection to the local fake servers, recording the addresses the
// kernel pinned. No database: the org allowances are a fake.

const NAMES = ["ws.example", "ws2.example", "gw.internal", "rebind.example", "many.example"];
const { cert, key } = selfSigned(NAMES, ["127.0.0.1"]);

const DNS: Record<string, string> = {
  "ws.example": "93.184.216.34",
  "ws2.example": "93.184.216.35",
  "gw.internal": "10.9.0.1",
  "meta.internal": "169.254.169.254",
  "loop.internal": "127.0.0.1",
};
const lookups: string[] = [];
/** The checked addresses of many.example, in the order DNS gave them. */
const MANY = ["2606:4700:4700::1111", "93.184.216.41", "93.184.216.42"] as const;
/** What the fakes do with an address: refuse the connection, or (proxy only) never answer. */
const broken = new Map<string, "refused" | "silent">();
let rebindAnswers: string[] = [];
const lookup: LookupFn = async (host) => {
  lookups.push(host);
  if (host === "rebind.example") {
    const address = rebindAnswers.shift() ?? "10.0.0.1";
    return [{ address, family: address.includes(":") ? 6 : 4 }];
  }
  if (host === "mixed.example")
    return [
      { address: "93.184.216.34", family: 4 },
      { address: "10.0.0.1", family: 4 },
    ];
  if (host === "empty.example") return [];
  if (host === "many.example") return MANY.map((address) => ({ address, family: isIP(address) }));
  if (host === "wrong.example") return [{ address: "93.184.216.34", family: 4 }];
  const address = DNS[host];
  if (address === undefined) throw new Error(`no such host ${host}`);
  return [{ address, family: 4 }];
};

/** A wait for a condition (no fixed sleeps): polls every {@link POLL_MS}. */
const POLL_MS = 10;
async function until(check: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

type Seen = {
  path: string;
  host: string | undefined;
  authorization: string | undefined;
  apiKey: string | undefined;
  protocols: string | undefined;
};
const seen: Seen[] = [];
/** Server sides of accepted WebSockets, newest last. */
const peers: WebSocket[] = [];
const peerCloses: number[] = [];
/** Server sides of handshakes the fake holds without answering. */
const held: Socket[] = [];
let pingsSeen = 0;

const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });
const quiet = new WebSocketServer({ noServer: true, autoPong: false });
for (const server of [wss, quiet]) {
  server.on("connection", (ws) => {
    peers.push(ws);
    ws.on("ping", () => pingsSeen++);
    ws.on("message", (data, binary) => {
      // echo, except the bulk test's sink
      if (!String(data).startsWith("sink")) ws.send(data, { binary });
    });
    ws.on("close", (code) => peerCloses.push(code));
  });
}

/** The proxy and custom headers of each handshake, as the fake servers received them. */
const handshakeHeadersSeen: Record<string, string | string[] | undefined>[] = [];
const PROXY_HEADERS = {
  forwarded: "for=203.0.113.9;host=evil.example;proto=https",
  "x-forwarded-host": "evil.example",
  "x-forwarded-proto": "http",
  "x-forwarded-for": "203.0.113.9",
  "x-forwarded-port": "8443",
};

function onUpgrade(req: IncomingMessage, socket: Socket, head: Buffer) {
  const path = req.url ?? "/";
  if ("servername" in socket) serverNames.push(socket.servername);
  handshakeHeadersSeen.push(
    Object.fromEntries(
      [...Object.keys(PROXY_HEADERS), "x-custom"].map((name) => [name, req.headers[name]]),
    ),
  );
  seen.push({
    path,
    host: req.headers.host,
    authorization: req.headers.authorization,
    apiKey: req.headers["x-api-key"] as string | undefined,
    protocols: req.headers["sec-websocket-protocol"],
  });
  socket.on("error", () => {});
  const raw = (lines: string[]) => socket.end(`${lines.join("\r\n")}\r\n\r\n`);
  const loop = /^\/loop\/(\d+)$/.exec(path);
  if (loop) {
    raw(["HTTP/1.1 302 Found", `Location: /loop/${Number(loop[1]) + 1}`, "Content-Length: 0"]);
    return;
  }
  if (path === "/same") return raw(["HTTP/1.1 302 Found", "Location: /ws", "Content-Length: 0"]);
  if (path.startsWith("/cross")) {
    const port = (req.socket.address() as AddressInfo).port;
    return raw([
      "HTTP/1.1 307 Temporary Redirect",
      `Location: wss://ws2.example:${port}/ws`,
      "Content-Length: 0",
    ]);
  }
  if (path === "/to-private") {
    return raw([
      "HTTP/1.1 302 Found",
      `Location: wss://gw.internal:${tlsPort}/ws`,
      "Content-Length: 0",
    ]);
  }
  if (path === "/bad-accept") {
    return raw([
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      "Sec-WebSocket-Accept: bm90LXRoZS1yaWdodC1kaWdlc3Q=",
    ]);
  }
  if (path === "/hang") {
    // never answers: the handshake deadline (or a revocation) ends it
    held.push(socket);
    return;
  }
  if (path === "/a/redirect")
    return raw(["HTTP/1.1 302 Found", "Location: /ws", "Content-Length: 0"]);
  if (path === "/tcp") {
    if (req.headers.upgrade !== "tcp") return raw(["HTTP/1.1 400 Bad Request"]);
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: tcp\r\nConnection: Upgrade\r\n\r\n");
    if (head.length > 0) socket.write(head);
    socket.pipe(socket);
    return;
  }
  if (path === "/no-switch") {
    return raw(["HTTP/1.1 403 Forbidden", "X-Reason: nope", "Content-Length: 0"]);
  }
  const server = path === "/quiet" ? quiet : wss;
  server.handleUpgrade(req, socket, head, (ws) => server.emit("connection", ws, req));
}

let tlsServer: Server;
let httpServer: Server;
let proxy: Server;
let secureProxy: Server;
let secureProxyPort: number;
const serverNames: unknown[] = [];
let tlsPort: number;
let httpPort: number;
let proxyPort: number;
const connects: string[] = [];
/** The checked addresses the connector dialed (the dial seam). */
const dialed: string[][] = [];
/** The status the proxies refuse every CONNECT with (0: they tunnel). */
let connectStatus = 0;
let onDial: (() => void) | undefined;
/** A port nothing listens on. */
let closedPort: number;

/** Every socket the fakes accepted: upgraded ones outlive closeAllConnections. */
const sockets = new Set<Socket>();
const listen = async (s: Server) => {
  s.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return (s.address() as AddressInfo).port;
};

type TestConfig = {
  net: {
    allowInsecureLoopback: boolean;
    httpsProxy?: string;
    proxyResolvesNames?: boolean;
    noProxy: string[];
    privateEndpoints: Record<string, PrivateEndpoint>;
    upgrades: UpgradeLimitsConfig;
  };
};
let cfg: TestConfig;
const config = { get: () => cfg } as unknown as KernelConfigService;
const allowances = {
  policyFor: async () => ({ allowPrivateHosts: [] as string[], trustedOrigins: [] as string[] }),
};
const usage: [string, string, string, number][] = [];
const warnings: Record<string, unknown>[] = [];

type NetOptions = {
  plugin?: string;
  signal?: AbortSignal;
  limiter?: UpgradeLimiter;
  grant?: () => { allowed: true; signal?: AbortSignal } | { allowed: false; reason: "ungranted" };
  declared?: boolean;
  override?: number | ApiError;
  isolated?: boolean;
};
function makeNet(o: NetOptions = {}) {
  const fetchConnect = buildConnector({ ca: cert });
  return createExtensionNet({
    config,
    allowances,
    ...(o.limiter !== undefined && { upgrades: o.limiter }),
    upgradeOverride: async () => {
      if (o.override instanceof ApiError) throw o.override;
      return o.override;
    },
    usage: (orgId, plugin, direction, bytes) => usage.push([orgId, plugin, direction, bytes]),
    seams: {
      lookup,
      // plain fetch goes to the TLS server too
      dispatcherFor: () =>
        new Agent({
          connect: (opts, cb) =>
            fetchConnect({ ...opts, hostname: "127.0.0.1", port: String(tlsPort) }, cb),
        }),
      upgrade: {
        ca: cert,
        proxyCa: cert,
        dial: (ips, port) => {
          dialed.push([...ips]);
          onDial?.();
          const refuse = ips.some((ip) => broken.has(ip));
          return { address: "127.0.0.1", port: refuse ? closedPort : port };
        },
      },
    },
    log: { warn: (_msg, fields) => warnings.push(fields ?? {}) },
    plugin: o.plugin ?? "slack",
    privateEndpointDeclared: () => o.declared ?? true,
    privateEndpointGranted: () => o.grant?.() ?? { allowed: true },
    signal: o.signal ?? new AbortController().signal,
    reuseConnections: true,
    ...(o.isolated === true && { isolated: true }),
  });
}

async function refused(p: Promise<unknown>): Promise<SdkNetDeniedError> {
  const e = await p.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(SdkNetDeniedError);
  return e as SdkNetDeniedError;
}

function closeEvent(ws: ExtensionWebSocket): Promise<ExtensionWebSocketCloseEvent> {
  return new Promise((resolve) => ws.addEventListener("close", resolve, { once: true }));
}

async function nextMessage(ws: ExtensionWebSocket): Promise<unknown> {
  return new Promise((resolve) =>
    ws.addEventListener("message", (event) => resolve(event.data), { once: true }),
  );
}

const wsUrl = (path = "/ws", host = "ws.example") => `wss://${host}:${tlsPort}${path}`;
const gwAlias = (over: Partial<PrivateEndpoint> = {}): PrivateEndpoint => ({
  origin: `http://gw.internal:${httpPort}`,
  pathPrefix: "/",
  plugins: ["slack"],
  allowLoopback: false,
  operations: ["websocket"],
  ...over,
});
const opened: ExtensionWebSocket[] = [];
const track = (ws: ExtensionWebSocket) => {
  opened.push(ws);
  return ws;
};

beforeAll(async () => {
  tlsServer = createHttpsServer({ cert, key }, (_req, res) => res.end("fetched"));
  tlsServer.on("upgrade", onUpgrade);
  tlsPort = await listen(tlsServer);
  httpServer = createHttpServer((_req, res) => res.end("plain"));
  httpServer.on("upgrade", onUpgrade);
  httpPort = await listen(httpServer);
  // a CONNECT proxy that sends every target to the TLS server
  proxy = createHttpServer((_req, res) => res.writeHead(405).end());
  secureProxy = createHttpsServer({ cert, key });
  for (const tunnel of [proxy, secureProxy])
    tunnel.on("connect", (req: IncomingMessage, client: Socket, head: Buffer) => {
      connects.push(req.url ?? "");
      const fault = broken.get((req.url ?? "").replace(/:\d+$/, "").replace(/^\[|\]$/g, ""));
      if (connectStatus) return client.end(`HTTP/1.1 ${connectStatus} Refused\r\n\r\n`);
      if (fault === "silent") return;
      if (fault === "refused") return client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      const upstream = netConnect(tlsPort, "127.0.0.1", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      upstream.on("error", () => client.destroy());
      client.on("error", () => upstream.destroy());
    });
  proxyPort = await listen(proxy);
  secureProxyPort = await listen(secureProxy);
  const unused = createHttpServer();
  closedPort = await listen(unused);
  await new Promise((r) => unused.close(r));
});

afterAll(async () => {
  for (const socket of sockets) socket.destroy();
  for (const s of [tlsServer, httpServer, proxy, secureProxy]) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
});

beforeEach(() => {
  cfg = {
    net: {
      allowInsecureLoopback: false,
      noProxy: [],
      privateEndpoints: {},
      upgrades: { ...UPGRADE_LIMIT_DEFAULTS },
    },
  };
  seen.length = 0;
  handshakeHeadersSeen.length = 0;
  held.length = 0;
  dialed.length = 0;
  broken.clear();
  onDial = undefined;
  connectStatus = 0;
  lookups.length = 0;
  connects.length = 0;
  serverNames.length = 0;
  usage.length = 0;
  warnings.length = 0;
  peerCloses.length = 0;
  pingsSeen = 0;
});

afterEach(() => {
  for (const ws of opened.splice(0)) {
    if (ws.readyState === ws.OPEN) ws.close();
  }
  for (const peer of peers.splice(0)) peer.terminate();
});

describe("ctx.net.websocket: checks before and at connect time", () => {
  it("exchanges messages over a socket pinned to the checked address", async () => {
    const ws = track(await makeNet().websocket(wsUrl(), { protocols: ["v1", "v2"] }));
    expect(ws.readyState).toBe(1);
    expect(ws.extensions).toBe("");
    expect(dialed).toEqual([["93.184.216.34"]]);
    expect(seen[0]?.host).toBe(`ws.example:${tlsPort}`);
    const reply = nextMessage(ws);
    ws.send("hello");
    expect(await reply).toBe("hello");
    ws.binaryType = "arraybuffer";
    const binary = nextMessage(ws);
    ws.send(new Uint8Array([1, 2, 3]));
    expect(new Uint8Array((await binary) as ArrayBuffer)).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("refuses a private, link-local or loopback destination before connecting", async () => {
    const net = makeNet();
    expect((await refused(net.websocket(`wss://gw.internal:${tlsPort}/ws`))).code).toBe(
      "net.private_address",
    );
    expect((await refused(net.websocket(`wss://meta.internal:${tlsPort}/ws`))).message).toMatch(
      /link-local or cloud metadata/,
    );
    expect((await refused(net.websocket(`wss://loop.internal:${tlsPort}/ws`))).message).toMatch(
      /loopback/,
    );
    expect((await refused(net.websocket(`ws://ws.example:${httpPort}/ws`))).code).toBe(
      "net.insecure_url",
    );
    expect(dialed).toEqual([]);
    expect(seen).toEqual([]);
  });

  it("refuses an alias the plugin is listed for but does not declare, before connecting", async () => {
    cfg.net.privateEndpoints = { gateway: gwAlias() };
    const e = await refused(
      makeNet({ declared: false }).websocket(`ws://gw.internal:${httpPort}/ws`),
    );
    expect(e.message).toMatch(/does not declare the private endpoint alias gateway/);
    expect(dialed).toEqual([]);
  });

  it("dials the address it checked when DNS answers differently afterwards (rebinding)", async () => {
    rebindAnswers = ["93.184.216.40", "10.0.0.1"];
    const ws = track(await makeNet().websocket(wsUrl("/ws", "rebind.example")));
    expect(lookups.filter((h) => h === "rebind.example")).toHaveLength(1);
    expect(dialed).toEqual([["93.184.216.40"]]);
    expect(ws.readyState).toBe(1);
  });

  it("checks local DNS before opening a CONNECT tunnel", async () => {
    cfg.net.httpsProxy = `http://127.0.0.1:${proxyPort}`;
    const ws = track(await makeNet().websocket("wss://ws.example/ws"));
    expect(connects).toEqual(["ws.example:443"]);
    expect(dialed).toEqual([]);
    expect(lookups).toEqual(["ws.example"]);
    const reply = nextMessage(ws);
    ws.send("through the tunnel");
    expect(await reply).toBe("through the tunnel");
  });

  it.each(["http", "https"])(
    "pins each public-only hop through a %s proxy and keeps the reviewed TLS identity",
    async (scheme) => {
      cfg.net.httpsProxy = `${scheme}://127.0.0.1:${scheme === "https" ? secureProxyPort : proxyPort}`;
      rebindAnswers = ["93.184.216.40", "2606:4700:4700::1111"];
      const net = makeNet();
      const ws = track(
        await net.websocket("wss://rebind.example:8443/same", {
          publicOnly: true,
          redirect: "follow",
          orgId: "org-a",
        }),
      );
      expect(connects).toEqual(["93.184.216.40:8443", "[2606:4700:4700::1111]:8443"]);
      expect(serverNames).toEqual(["rebind.example", "rebind.example"]);
      expect(seen.map((x) => x.host)).toEqual(["rebind.example:8443", "rebind.example:8443"]);
      expect(lookups).toEqual(["rebind.example", "rebind.example"]);
      expect(dialed).toEqual([]);
      const closed = closeEvent(ws);
      fenceExtensionNet(net, "org-a");
      expect((await closed).code).toBe(1008);
    },
  );

  it("cancels a pending public-only handshake through the tunnel", async () => {
    cfg.net.httpsProxy = `http://127.0.0.1:${proxyPort}`;
    const caller = new AbortController();
    const limiter = new UpgradeLimiter();
    const opening = makeNet({ limiter }).websocket("wss://ws.example/hang", {
      publicOnly: true,
      signal: caller.signal,
    });
    const outcome = expect(opening).rejects.toThrow();
    await until(() => held.length === 1, "the pinned handshake");
    expect(connects).toEqual(["93.184.216.34:443"]);
    const closed = new Promise((resolve) => (held[0] as Socket).once("close", resolve));
    caller.abort();
    await outcome;
    await closed;
    expect(limiter.openFor("slack")).toBe(0);
  });

  it("rejects a mismatched certificate behind a pinned tunnel", async () => {
    cfg.net.httpsProxy = `http://127.0.0.1:${proxyPort}`;
    await expect(
      makeNet().websocket("wss://wrong.example/ws", { publicOnly: true }),
    ).rejects.toThrow(/cert|altnames/i);
    expect(connects).toEqual(["93.184.216.34:443"]);
    expect(seen).toEqual([]);
  });

  it.each(["gw.internal", "mixed.example", "empty.example"])(
    "refuses public-only CONNECT before dialing for %s",
    async (host) => {
      cfg.net.httpsProxy = `http://127.0.0.1:${proxyPort}`;
      await refused(makeNet().websocket(`wss://${host}/ws`, { publicOnly: true }));
      expect(connects).toEqual([]);
      expect(dialed).toEqual([]);
    },
  );

  describe.each(["direct", "pinned tunnel"] as const)(
    "a host with several addresses, %s",
    (path) => {
      const tunnel = path === "pinned tunnel";
      const url = () => wsUrl("/ws", "many.example");
      /** The addresses tried, in order. */
      const tried = () =>
        tunnel
          ? connects.map((c) => c.replace(`:${tlsPort}`, "").replace(/^\[|\]$/g, ""))
          : dialed.flat();
      beforeEach(() => {
        if (tunnel) cfg.net.httpsProxy = `http://127.0.0.1:${proxyPort}`;
      });

      it("tries the checked addresses in order and keeps the reviewed name", async () => {
        broken.set(MANY[0], "refused").set(MANY[1], "refused");
        track(await makeNet().websocket(url(), { publicOnly: true }));
        expect(tried()).toEqual(MANY);
        expect(lookups).toEqual(["many.example"]);
        expect(serverNames).toEqual(["many.example"]);
        expect(seen.map((x) => x.host)).toEqual([`many.example:${tlsPort}`]);
      });

      it("stops at the first address that answers", async () => {
        track(await makeNet().websocket(url(), { publicOnly: true }));
        expect(tried()).toEqual([MANY[0]]);
      });

      it("fails once every address failed, without another lookup", async () => {
        for (const ip of MANY) broken.set(ip, "refused");
        const limiter = new UpgradeLimiter();
        await expect(makeNet({ limiter }).websocket(url(), { publicOnly: true })).rejects.toThrow(
          tunnel ? /HTTP 502/ : /ECONNREFUSED/,
        );
        expect(tried()).toEqual(MANY);
        expect(lookups).toEqual(["many.example"]);
        expect(seen).toEqual([]);
        expect(limiter.openFor("slack")).toBe(0);
      });

      it("tries no further address once the caller cancelled", async () => {
        for (const ip of MANY) broken.set(ip, tunnel ? "silent" : "refused");
        const caller = new AbortController();
        if (!tunnel) onDial = () => caller.abort();
        const opening = makeNet().websocket(url(), { publicOnly: true, signal: caller.signal });
        const outcome = expect(opening).rejects.toThrow();
        await until(() => tried().length === 1, "the first address");
        caller.abort();
        await outcome;
        expect(tried()).toEqual([MANY[0]]);
      });
    },
  );

  it("leaves time for the next address when one never answers", async () => {
    cfg.net.httpsProxy = `http://127.0.0.1:${proxyPort}`;
    cfg.net.upgrades.handshakeTimeoutMs = 3000;
    broken.set(MANY[0], "silent");
    track(await makeNet().websocket("wss://many.example/ws", { publicOnly: true }));
    expect(connects).toEqual([`[${MANY[0]}]:443`, `${MANY[1]}:443`]);
  });

  it("asks a proxy without CONNECT only once", async () => {
    cfg.net.httpsProxy = `http://127.0.0.1:${proxyPort}`;
    connectStatus = 405;
    await expect(
      makeNet().websocket("wss://many.example/ws", { publicOnly: true }),
    ).rejects.toMatchObject({ code: "egress.proxy_unsupported" });
    expect(connects).toHaveLength(1);
  });

  it("refuses delegated proxy resolution even for a literal but honors direct bypasses", async () => {
    cfg.net.httpsProxy = `http://127.0.0.1:${proxyPort}`;
    cfg.net.proxyResolvesNames = true;
    await expect(
      makeNet().websocket("wss://93.184.216.34/ws", { publicOnly: true }),
    ).rejects.toThrow("socket_address_unpinned");
    cfg.net.noProxy = ["ws.example"];
    track(await makeNet().websocket(wsUrl(), { publicOnly: true }));
    expect(connects).toEqual([]);
    expect(dialed).toEqual([["93.184.216.34"]]);
  });

  it("times out a handshake the server never answers", async () => {
    cfg.net.upgrades.handshakeTimeoutMs = 200;
    await expect(makeNet().websocket(wsUrl("/hang"))).rejects.toThrow(
      /did not complete within 200 ms/,
    );
  });

  it("refuses a 101 answer with a wrong Sec-WebSocket-Accept", async () => {
    await expect(makeNet().websocket(wsUrl("/bad-accept"))).rejects.toThrow(/Sec-WebSocket-Accept/);
  });

  it("refuses kernel-owned handshake headers", async () => {
    await expect(
      makeNet().websocket(wsUrl(), { headers: { "sec-websocket-key": "x" } }),
    ).rejects.toThrow(TypeError);
  });
});

describe("proxy headers of a handshake (#1519)", () => {
  const sent = { ...PROXY_HEADERS, "x-custom": "kept" };
  const expectStripped = () => {
    expect(handshakeHeadersSeen).toHaveLength(1);
    expect(handshakeHeadersSeen[0]?.["x-custom"]).toBe("kept");
    for (const name of Object.keys(PROXY_HEADERS)) {
      expect(handshakeHeadersSeen[0]?.[name], name).toBeUndefined();
    }
  };

  it("drops Forwarded and X-Forwarded-* from a WebSocket handshake without a credential", async () => {
    track(await makeNet().websocket(wsUrl(), { headers: sent }));
    expectStripped();
  });

  it("drops them from an upgrade handshake without a credential", async () => {
    cfg.net.privateEndpoints = {
      engine: gwAlias({ operations: ["upgrade"], upgradeTokens: ["tcp"] }),
    };
    const result = await makeNet().upgrade(`http://gw.internal:${httpPort}/tcp`, {
      protocol: "tcp",
      headers: sent,
    });
    expect(result.status).toBe(101);
    result.socket?.close();
    expectStripped();
  });

  it("still refuses Forwarded and X-Forwarded-Host on a credentialed handshake, before sending", async () => {
    const credential: KernelNetCredential = {
      origin: `https://ws.example:${tlsPort}`,
      resolve: async () => ({ value: "credential-value", sources: [] }),
    };
    for (const name of ["forwarded", "x-forwarded-host"] as const) {
      await expect(
        makeNet().websocket(
          wsUrl(),
          { orgId: "org-a", headers: { [name]: PROXY_HEADERS[name] } },
          credential,
        ),
      ).rejects.toThrow("The credentialed request failed.");
      await expect(
        makeNet().upgrade(
          `https://ws.example:${tlsPort}/tcp`,
          { protocol: "tcp", orgId: "org-a", headers: { [name]: PROXY_HEADERS[name] } },
          credential,
        ),
      ).rejects.toThrow("The credentialed request failed.");
    }
    expect(handshakeHeadersSeen).toEqual([]);
    // the same handshakes without them go through
    track(await makeNet().websocket(wsUrl(), { orgId: "org-a" }, credential));
    const upgraded = await makeNet().upgrade(
      `https://ws.example:${tlsPort}/tcp`,
      { protocol: "tcp", orgId: "org-a" },
      credential,
    );
    expect(upgraded.status).toBe(101);
    upgraded.socket?.close();
    expect(handshakeHeadersSeen).toHaveLength(2);
  });
});

describe("ctx.net.websocket: redirects of the handshake", () => {
  it("refuses a redirect unless the caller asks to follow it", async () => {
    const e = await refused(makeNet().websocket(wsUrl("/same")));
    expect(e).toMatchObject({ code: "net.redirect", status: 302 });
  });

  it("follows a same-origin redirect, rechecking the hop", async () => {
    const ws = track(await makeNet().websocket(wsUrl("/same"), { redirect: "follow" }));
    expect(seen.map((s) => s.path)).toEqual(["/same", "/ws"]);
    expect(dialed).toEqual([["93.184.216.34"], ["93.184.216.34"]]);
    expect(lookups).toEqual(["ws.example", "ws.example"]);
    expect(ws.readyState).toBe(1);
  });

  it("refuses a cross-origin redirect: the other origin never receives a request", async () => {
    const e = await refused(
      makeNet().websocket(wsUrl("/cross"), {
        redirect: "follow",
        protocols: ["token.abc"],
        headers: { "x-api-key": "caller-key", authorization: "Bearer caller-token" },
      }),
    );
    expect(e).toMatchObject({ code: "net.redirect", status: 307 });
    expect(e.message).toMatch(
      new RegExp(
        `another origin \\(https://ws2\\.example:${tlsPort}\\); cross-origin redirects of a WebSocket or upgrade handshake are not followed`,
      ),
    );
    // only the first origin saw the request and its tokens; ws2.example was never dialed
    expect(seen).toEqual([
      {
        path: "/cross",
        host: `ws.example:${tlsPort}`,
        authorization: "Bearer caller-token",
        apiKey: "caller-key",
        protocols: "token.abc",
      },
    ]);
    expect(dialed).toEqual([["93.184.216.34"]]);
    expect(lookups).toEqual(["ws.example"]);
  });

  it("refuses a cross-origin hop of a credentialed handshake", async () => {
    const credential: KernelNetCredential = {
      origin: `https://ws.example:${tlsPort}`,
      resolve: async () => ({ value: "credential-value", sources: [] }),
    };
    const e = await refused(
      makeNet().websocket(wsUrl("/cross"), { redirect: "follow", orgId: "org-a" }, credential),
    );
    expect(e.code).toBe("net.redirect");
    expect(e.message).toBe("The credentialed request was refused.");
    expect(seen.map((s) => s.authorization)).toEqual(["Bearer credential-value"]);
  });

  it("refuses a redirect to another (private) origin before resolving it", async () => {
    const e = await refused(makeNet().websocket(wsUrl("/to-private"), { redirect: "follow" }));
    expect(e.code).toBe("net.redirect");
    expect(dialed).toHaveLength(1);
    expect(lookups).toEqual(["ws.example"]);
  });

  it("moves the reservation when a same-origin hop lands under another alias", async () => {
    cfg.net.privateEndpoints = {
      entry: gwAlias({ pathPrefix: "/a", limits: { maxConnections: 5 } }),
      feed: gwAlias({ pathPrefix: "/ws", limits: { maxConnections: 1 } }),
    };
    const limiter = new UpgradeLimiter();
    const net = makeNet({ limiter });
    const direct = await net.websocket(`ws://gw.internal:${httpPort}/ws`);
    // the redirect lands under `feed`, already at its one connection
    const e = await refused(
      net.websocket(`ws://gw.internal:${httpPort}/a/redirect`, { redirect: "follow" }),
    );
    expect(e.code).toBe("egress.upgrade_limit");
    expect(e.message).toMatch(/private endpoint feed admits 1 at a time/);
    expect(limiter.openFor("slack")).toBe(1);
    const closed = closeEvent(direct);
    direct.close();
    await closed;
    const moved = track(
      await net.websocket(`ws://gw.internal:${httpPort}/a/redirect`, { redirect: "follow" }),
    );
    expect(seen.map((s) => s.path)).toEqual(["/ws", "/a/redirect", "/a/redirect", "/ws"]);
    // counted once, against `feed`: a second direct connection to it is refused
    expect(limiter.openFor("slack")).toBe(1);
    expect((await refused(net.websocket(`ws://gw.internal:${httpPort}/ws`))).message).toMatch(
      /private endpoint feed/,
    );
    expect(moved.readyState).toBe(1);
  });

  it("refuses the fourth redirect", async () => {
    const e = await refused(makeNet().websocket(wsUrl("/loop/0"), { redirect: "follow" }));
    expect(e.code).toBe("net.redirect");
    expect(e.message).toMatch(/more than 3 times/);
    expect(seen.map((s) => s.path)).toEqual(["/loop/0", "/loop/1", "/loop/2", "/loop/3"]);
  });
});

describe("ctx.net.websocket: connection caps", () => {
  it("closes with 1009 on a message over maxMessageBytes, either way", async () => {
    cfg.net.upgrades.maxMessageBytes = 1024;
    const inbound = track(await makeNet().websocket(wsUrl()));
    const closedIn = closeEvent(inbound);
    await until(() => peers.length === 1, "the server side");
    peers[0]?.send(Buffer.alloc(2048));
    expect((await closedIn).code).toBe(1009);

    const outbound = track(await makeNet().websocket(wsUrl()));
    const closedOut = closeEvent(outbound);
    expect(() => outbound.send(new Uint8Array(2048))).toThrow(/maxMessageBytes/);
    expect((await closedOut).code).toBe(1009);
    await until(() => peerCloses.includes(1009), "the peer to see 1009");
  });

  it("closes with 1008 past an alias's byte ceiling", async () => {
    cfg.net.privateEndpoints = { gateway: gwAlias({ limits: { maxBytesIn: 100 } }) };
    const ws = track(await makeNet().websocket(`ws://gw.internal:${httpPort}/ws`));
    const closed = closeEvent(ws);
    ws.send("x".repeat(150));
    expect(await closed).toMatchObject({ code: 1008, reason: "received byte limit" });
  });

  it("keeps a quiet live WebSocket open past the idle timeout with pings, closes a dead one", async () => {
    cfg.net.upgrades.idleSeconds = 0.3;
    cfg.net.upgrades.pingSeconds = 0.05;
    const live = track(await makeNet().websocket(wsUrl()));
    // more pings answered than fit in the idle timeout: the connection outlived it
    await until(() => pingsSeen >= 10, "pings across the idle timeout");
    expect(live.readyState).toBe(1);

    const dead = track(await makeNet().websocket(wsUrl("/quiet")));
    expect(await closeEvent(dead)).toMatchObject({ code: 1001, reason: "idle" });
  });

  it("refuses past the per-instance, per-extension and per-org caps with egress.upgrade_limit", async () => {
    cfg.net.upgrades.perInstancePerOrg = 2;
    const net = makeNet();
    track(await net.websocket(wsUrl()));
    track(await net.websocket(wsUrl()));
    const e = await refused(net.websocket(wsUrl()));
    expect(e.code).toBe("egress.upgrade_limit");
    expect(e.message).toMatch(/perInstancePerOrg/);
    // another org of the same instance has its own count
    track(await net.websocket(wsUrl(), { orgId: "org-a" }));

    cfg.net.upgrades = { ...UPGRADE_LIMIT_DEFAULTS, perExtension: 2 };
    const shared = new UpgradeLimiter();
    track(await makeNet({ limiter: shared }).websocket(wsUrl()));
    track(await makeNet({ limiter: shared }).websocket(wsUrl()));
    expect((await refused(makeNet({ limiter: shared }).websocket(wsUrl()))).message).toMatch(
      /perExtension/,
    );
    // another extension is counted on its own
    track(await makeNet({ limiter: shared, plugin: "lark" }).websocket(wsUrl()));

    cfg.net.upgrades = { ...UPGRADE_LIMIT_DEFAULTS, perOrg: 2 };
    const org = new UpgradeLimiter();
    track(await makeNet({ limiter: org }).websocket(wsUrl(), { orgId: "org-a" }));
    track(await makeNet({ limiter: org, plugin: "lark" }).websocket(wsUrl(), { orgId: "org-a" }));
    expect(
      (
        await refused(
          makeNet({ limiter: org, plugin: "teams" }).websocket(wsUrl(), { orgId: "org-a" }),
        )
      ).message,
    ).toMatch(/perOrg/);
    // no org: the deployment's own connections have no per-org cap
    track(await makeNet({ limiter: org, plugin: "teams" }).websocket(wsUrl()));
  });

  it("does not dial when the org capacity reader refuses an invalid override", async () => {
    const override = new ApiError(
      "extension.admission_refused",
      "Invalid organization capacity override",
    );
    await expect(makeNet({ override }).websocket(wsUrl(), { orgId: "org-a" })).rejects.toBe(
      override,
    );
    expect(dialed).toEqual([]);
    expect(handshakeHeadersSeen).toEqual([]);
  });

  it("lets a capacity override lower an extension's share of an org, never raise it", async () => {
    const lowered = new UpgradeLimiter();
    track(await makeNet({ limiter: lowered, override: 1 }).websocket(wsUrl(), { orgId: "org-a" }));
    const e = await refused(
      makeNet({ limiter: lowered, override: 1 }).websocket(wsUrl(), { orgId: "org-a" }),
    );
    expect(e.message).toMatch(/capacity override maxUpgrades/);

    cfg.net.upgrades = { ...UPGRADE_LIMIT_DEFAULTS, perOrg: 2 };
    const capped = new UpgradeLimiter();
    track(await makeNet({ limiter: capped, override: 10 }).websocket(wsUrl(), { orgId: "org-a" }));
    track(await makeNet({ limiter: capped, override: 10 }).websocket(wsUrl(), { orgId: "org-a" }));
    await refused(
      makeNet({ limiter: capped, override: 10 }).websocket(wsUrl(), { orgId: "org-a" }),
    );
  });

  it("releases a refused or closed connection's counts", async () => {
    cfg.net.upgrades.perExtension = 1;
    const limiter = new UpgradeLimiter();
    const net = makeNet({ limiter });
    await refused(net.websocket(`wss://gw.internal:${tlsPort}/ws`));
    expect(limiter.openFor("slack")).toBe(0);
    const ws = await net.websocket(wsUrl());
    expect(limiter.openFor("slack")).toBe(1);
    const closed = closeEvent(ws);
    ws.close();
    await closed;
    expect(limiter.openFor("slack")).toBe(0);
  });
});

describe("upgrade caps never apply to plain fetch", () => {
  it("serves fetch at once while the extension is at its upgrade cap and its byte bucket is empty", async () => {
    // 65 536 bytes per minute: after one full bucket, 1 000 more bytes wait about 0.9 s
    cfg.net.upgrades = {
      ...UPGRADE_LIMIT_DEFAULTS,
      perExtension: 1,
      bytesPerMinutePerExtension: 65_536,
    };
    const net = makeNet({ limiter: new UpgradeLimiter() });
    const ws = track(await net.websocket(wsUrl()));
    await until(() => peers.length === 1, "the server side");
    const received: number[] = [];
    peers[0]?.removeAllListeners("message");
    peers[0]?.on("message", (data: Buffer) => received.push(data.byteLength));
    ws.send(`sink${"x".repeat(65_532)}`);
    ws.send(`sink${"y".repeat(996)}`);
    expect((await refused(net.websocket(wsUrl()))).code).toBe("egress.upgrade_limit");
    const response = await net.fetch(`https://ws.example:${tlsPort}/plain`);
    expect(await response.text()).toBe("fetched");
    // the delayed message has not left yet: fetch did not wait for the bucket
    expect(received).toEqual([65_536]);
    // nothing is dropped: the second message arrives once the bucket refilled
    await until(() => received.length === 2, "the delayed message");
    expect(received).toEqual([65_536, 1_000]);
  });
});

describe("ctx.net.websocket: backpressure", () => {
  it("stops reading while the extension does not consume, and loses nothing", async () => {
    const ws = track(await makeNet().websocket(wsUrl()));
    await until(() => peers.length === 1, "the server side");
    const peer = peers[0] as WebSocket;
    const chunk = Buffer.alloc(256 * 1024, 7);
    const total = 64;
    for (let n = 0; n < total; n++) peer.send(chunk);
    // the kernel holds at most 1 MiB: the rest stays queued at the server
    await until(() => peer.bufferedAmount > 4 * 1024 * 1024, "the server to queue unread bytes");
    let bytes = 0;
    for await (const message of ws) {
      bytes += (message as Uint8Array).byteLength;
      if (bytes >= total * chunk.byteLength) break;
    }
    expect(bytes).toBe(total * chunk.byteLength);
  });

  it("refuses to queue more than 1 MiB unsent; drain() waits for the network", async () => {
    // 65 536 bytes per minute: after one full bucket, 1 000 more bytes wait about 0.9 s
    cfg.net.upgrades = { ...UPGRADE_LIMIT_DEFAULTS, bytesPerMinutePerExtension: 65_536 };
    const ws = track(await makeNet({ limiter: new UpgradeLimiter() }).websocket(wsUrl()));
    ws.send(`sink${"x".repeat(65_532)}`);
    ws.send(`sink${"y".repeat(996)}`);
    expect(ws.bufferedAmount).toBeGreaterThanOrEqual(1_000);
    expect(() => ws.send(`sink${"z".repeat(1024 * 1024 - 4)}`)).toThrow(/await drain/);
    await ws.drain();
    expect(ws.bufferedAmount).toBe(0);
  });
});

describe("ctx.net.websocket: lifetime", () => {
  it("closes on the caller's signal, ctx.signal and revocation with the kernel's codes", async () => {
    const caller = new AbortController();
    const a = await makeNet().websocket(wsUrl(), { signal: caller.signal });
    caller.abort();
    expect((await closeEvent(a)).code).toBe(1000);

    const instance = new AbortController();
    const b = await makeNet({ signal: instance.signal }).websocket(wsUrl());
    const closedB = closeEvent(b);
    instance.abort();
    expect(await closedB).toMatchObject({ code: 1001, reason: "going away" });

    const net = makeNet();
    const forOrg = await net.websocket(wsUrl(), { orgId: "org-a" });
    const forOther = track(await net.websocket(wsUrl(), { orgId: "org-b" }));
    const closedOrg = closeEvent(forOrg);
    fenceExtensionNet(net, "org-a");
    expect(await closedOrg).toMatchObject({ code: 1008, reason: "permission revoked" });
    expect(forOther.readyState).toBe(1);
    const closedOther = closeEvent(forOther);
    fenceExtensionNet(net);
    expect((await closedOther).code).toBe(1008);
    await until(() => peerCloses.filter((c) => c === 1008).length === 2, "the peer to see 1008");
  });

  it("aborts a handshake in flight when the org's network is revoked", async () => {
    const limiter = new UpgradeLimiter();
    const net = makeNet({ limiter });
    const opening = net.websocket(wsUrl("/hang"), { orgId: "org-a" });
    const outcome = opening.then(
      () => "opened",
      (e: Error) => e.message,
    );
    await until(() => held.length === 1, "the held handshake");
    const server = held[0] as Socket;
    const serverClosed = new Promise((resolve) => server.once("close", resolve));
    fenceExtensionNet(net, "org-b");
    expect(limiter.openFor("slack")).toBe(1);
    fenceExtensionNet(net, "org-a");
    expect(await outcome).toMatch(/was stopped: the extension's network permission was revoked/);
    await serverClosed;
    // nothing was registered: the counts are back to zero and the instance's org slot is free
    expect(limiter.openFor("slack")).toBe(0);
    held.length = 0;
  });

  it("ends the async iterator when the kernel closes the socket", async () => {
    const net = makeNet();
    const ws = await net.websocket(wsUrl());
    const reading = (async () => {
      for await (const _ of ws) {
        // nothing arrives
      }
    })();
    fenceExtensionNet(net);
    await expect(reading).rejects.toThrow(/closed by the kernel \(1008/);
  });

  it("closes an alias connection when its grant's lease is revoked", async () => {
    cfg.net.privateEndpoints = { gateway: gwAlias() };
    const lease = new AbortController();
    const ws = await makeNet({ grant: () => ({ allowed: true, signal: lease.signal }) }).websocket(
      `ws://gw.internal:${httpPort}/ws`,
    );
    expect(dialed).toEqual([["10.9.0.1"]]);
    const closed = closeEvent(ws);
    lease.abort();
    expect((await closed).code).toBe(1008);
  });

  it("refuses a new connection after ctx.signal ended", async () => {
    const instance = new AbortController();
    instance.abort();
    await expect(makeNet({ signal: instance.signal }).websocket(wsUrl())).rejects.toThrow(
      /ctx is closed; net.websocket is not allowed after close/,
    );
  });

  it("applies the same upgrade transport to brokered isolated calls", async () => {
    const net = makeNet({ isolated: true });
    track(await net.websocket(wsUrl()));
    const result = await net.upgrade(wsUrl("/tcp").replace("wss:", "https:"), { protocol: "tcp" });
    result.socket?.close();
    expect(dialed).toHaveLength(2);
  });
});

describe("ctx.net.upgrade and private endpoint operations", () => {
  const tcpAlias = (over: Partial<PrivateEndpoint> = {}) =>
    gwAlias({ operations: ["upgrade"], upgradeTokens: ["tcp"], ...over });

  it("switches protocols through an upgrade alias and carries bytes both ways", async () => {
    cfg.net.privateEndpoints = { engine: tcpAlias() };
    const result = await makeNet().upgrade(`http://gw.internal:${httpPort}/tcp`, {
      protocol: "tcp",
      method: "POST",
    });
    expect(result.status).toBe(101);
    const socket = result.socket;
    if (!socket) throw new Error("no socket");
    const writer = socket.writable.getWriter();
    await writer.write(new TextEncoder().encode("ping"));
    const reader = socket.readable.getReader();
    const { value } = await reader.read();
    expect(new TextDecoder().decode(value)).toBe("ping");
    socket.close();
    expect(await socket.closed).toEqual({ code: 1000, reason: "" });
  });

  it("returns another status without a socket", async () => {
    cfg.net.privateEndpoints = { engine: tcpAlias() };
    const result = await makeNet().upgrade(`http://gw.internal:${httpPort}/no-switch`, {
      protocol: "tcp",
    });
    expect(result.status).toBe(403);
    expect(result.socket).toBeUndefined();
    expect(result.headers.get("x-reason")).toBe("nope");
  });

  it("admits only the alias's operations, plugins and upgrade tokens", async () => {
    cfg.net.privateEndpoints = { gateway: gwAlias({ operations: ["fetch"] }) };
    expect((await refused(makeNet().websocket(`ws://gw.internal:${httpPort}/ws`))).message).toMatch(
      /does not allow WebSockets/,
    );

    cfg.net.privateEndpoints = { gateway: gwAlias() };
    track(await makeNet().websocket(`ws://gw.internal:${httpPort}/ws`));
    // a plugin the alias does not list gets public addresses only
    expect(
      (await refused(makeNet({ plugin: "lark" }).websocket(`ws://gw.internal:${httpPort}/ws`)))
        .code,
    ).toBe("net.insecure_url");
    // a WebSocket alias does not admit plain requests
    expect((await refused(makeNet().fetch(`http://gw.internal:${httpPort}/`))).message).toMatch(
      /does not allow plain requests/,
    );

    cfg.net.privateEndpoints = { engine: tcpAlias() };
    expect(
      (await refused(makeNet().upgrade(`http://gw.internal:${httpPort}/tcp`, { protocol: "h2c" })))
        .message,
    ).toMatch(/does not allow the upgrade token h2c/);
    expect(seen).toHaveLength(1);
  });

  it("applies an alias's idle limit tighter than the default", async () => {
    cfg.net.privateEndpoints = { engine: tcpAlias({ limits: { idleSeconds: 0.2 } }) };
    const result = await makeNet().upgrade(`http://gw.internal:${httpPort}/tcp`, {
      protocol: "tcp",
    });
    expect(await result.socket?.closed).toEqual({ code: 1001, reason: "idle" });
  });

  it("caps connections through an alias with limits.maxConnections", async () => {
    cfg.net.privateEndpoints = { gateway: gwAlias({ limits: { maxConnections: 1 } }) };
    const limiter = new UpgradeLimiter();
    track(await makeNet({ limiter }).websocket(`ws://gw.internal:${httpPort}/ws`));
    expect(
      (await refused(makeNet({ limiter }).websocket(`ws://gw.internal:${httpPort}/ws`))).message,
    ).toMatch(/limits.maxConnections/);
  });
});

describe("metering of in-process egress", () => {
  it("counts an org's upgrade and fetch bytes per (org, plugin), and no-org work in metrics only", async () => {
    const net = makeNet();
    const ws = track(await net.websocket(wsUrl(), { orgId: "org-a" }));
    const reply = nextMessage(ws);
    ws.send("12345");
    await reply;
    await (
      await net.fetch(
        `https://ws.example:${tlsPort}/`,
        { method: "POST", body: "abc" },
        { orgId: "org-a" },
      )
    ).text();
    const noOrg = track(await net.websocket(wsUrl()));
    const echoed = nextMessage(noOrg);
    noOrg.send("zz");
    await echoed;
    expect(usage.slice(0, 2)).toEqual([
      ["org-a", "slack", "out", 5],
      ["org-a", "slack", "in", 5],
    ]);
    // A small response can arrive before fetch resolves and records the request body.
    expect(usage.slice(2).sort((a, b) => a[2].localeCompare(b[2]))).toEqual([
      ["org-a", "slack", "in", 7],
      ["org-a", "slack", "out", 3],
    ]);
  });
});

import { vi } from "vitest";
import { ConnectionGuard } from "../../src/net/upgrade.js";
import { ByteBucket } from "../../src/net/upgrade-limits.js";

it("keeps Slack control deadlines separate from traffic and other sockets", () => {
  vi.useFakeTimers();
  try {
    const make = () => {
      const close = vi.fn(),
        ping = vi.fn();
      const guard = new ConnectionGuard(
        {
          plugin: "slack",
          kind: "websocket",
          maxMessageBytes: 1024,
          idleMs: 60000,
          bucket: new ByteBucket(100000),
          meter: vi.fn(),
          slackHeartbeat: true,
        },
        close,
        ping,
      );
      guard.start();
      return { guard, close, ping };
    };
    const a = make(),
      b = make();
    b.guard.serverPing();
    for (let tick = 1; tick <= 6; tick++) {
      a.guard.received(1);
      b.guard.pong();
      vi.advanceTimersByTime(5000);
      if (tick === 3) expect(a.close).not.toHaveBeenCalled();
      if (tick === 4) expect(a.close).toHaveBeenCalledTimes(1);
      if (tick < 6) expect(b.close).not.toHaveBeenCalled();
    }
    expect(b.close).toHaveBeenCalledTimes(1);
    expect(a.ping).toHaveBeenCalledTimes(3);
    a.guard.stop();
    b.guard.stop();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

/** A Slack heartbeat guard on fake timers whose clock runs `lag()` ms late (a busy event loop). */
function slackGuard(lag: () => number) {
  const now = vi.spyOn(performance, "now").mockImplementation(() => Date.now() + lag());
  const close = vi.fn(),
    ping = vi.fn();
  const guard = new ConnectionGuard(
    {
      plugin: "slack",
      kind: "websocket",
      maxMessageBytes: 1024,
      idleMs: 600000,
      bucket: new ByteBucket(100000),
      meter: vi.fn(),
      slackHeartbeat: true,
    },
    close,
    ping,
  );
  guard.start();
  guard.serverPing();
  return { guard, close, ping, restore: () => now.mockRestore() };
}

it("keeps a Slack socket whose pongs come in time when the ping ticks run late", () => {
  vi.useFakeTimers();
  // Each tick runs 50 ms later than the one before (load); every pong comes 1 ms after its ping
  let lag = 0;
  const s = slackGuard(() => lag);
  try {
    for (let tick = 1; tick <= 6; tick++) {
      vi.advanceTimersByTime(5000);
      expect(s.ping).toHaveBeenCalledTimes(tick);
      vi.advanceTimersByTime(1);
      s.guard.pong();
      s.guard.serverPing();
      lag += 50;
    }
    expect(s.close).not.toHaveBeenCalled();
  } finally {
    s.guard.stop();
    s.restore();
    vi.useRealTimers();
  }
});

it("still expires a Slack socket after 5 s without a pong to its ping", () => {
  vi.useFakeTimers();
  const s = slackGuard(() => 0);
  try {
    vi.advanceTimersByTime(5000);
    vi.advanceTimersByTime(1);
    s.guard.pong();
    s.guard.serverPing();
    // The next ping is never answered: the tick 5 s after it expires the socket
    vi.advanceTimersByTime(4999);
    expect(s.ping).toHaveBeenCalledTimes(2);
    expect(s.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(5000);
    expect(s.close).toHaveBeenCalledWith({ code: 1008, reason: "heartbeat expired", why: "idle" });
    expect(s.ping).toHaveBeenCalledTimes(2);
  } finally {
    s.guard.stop();
    s.restore();
    vi.useRealTimers();
  }
});

import type { KernelExtensionContext } from "../../src/ctx/create-ctx.js";
import { createIsolatedBroker } from "../../src/extensions/isolated/broker.js";
import { childNet } from "../../src/extensions/isolated/child-streams.js";
import type { Invocation } from "../../src/extensions/isolated/lanes.js";

it("meters multi-frame WebSocket messages once through the isolated child and broker", async () => {
  const controller = new AbortController();
  const scope: Invocation = {
    mode: "org",
    orgId: "org-a",
    cleanup: new Set(),
    signal: controller.signal,
  };
  const unavailable = (): never => {
    throw new Error("unused");
  };
  const broker = createIsolatedBroker({
    ctx: { net: makeNet({ isolated: true }) } as KernelExtensionContext,
    plugin: "slack",
    current: () => true,
    network: async (url) => url.hostname === "ws.example",
    effects: unavailable,
    keys: unavailable,
  });
  const net = childNet(
    async <T>(
      domain: string,
      method: string,
      args: unknown[],
      signal?: AbortSignal | null,
      bytes?: Uint8Array,
    ) =>
      (await broker(
        `broker.${domain}.${method}`,
        bytes ? [...args, bytes] : args,
        scope,
        signal ?? controller.signal,
      )) as T,
    () => controller.signal,
    () => false,
  );
  const ws = await net.websocket?.(wsUrl());
  if (!ws) throw new Error("missing socket");
  const value = "字".repeat(30000);
  const read = ws[Symbol.asyncIterator]();
  ws.send(value);
  await ws.drain();
  expect((await read.next()).value).toBe(value);
  expect(usage).toEqual([
    ["org-a", "slack", "out", 90000],
    ["org-a", "slack", "in", 90000],
  ]);
  ws.close();
  expect((await read.next()).done).toBe(true);
  expect(scope.cleanup?.size).toBe(0);
});

it.each(["websocket", "upgrade"] as const)(
  "closes an established isolated %s when its authority is withdrawn",
  async (kind) => {
    const authority = new AbortController();
    const signal = new AbortController().signal;
    const scope: Invocation = {
      mode: "org",
      orgId: "org-a",
      signal,
      authoritySignal: authority.signal,
      cleanup: new Set(),
    };
    const net = makeNet({ isolated: true });
    let closed: Promise<unknown> | undefined;
    const originalWs = net.websocket.bind(net);
    const originalUpgrade = net.upgrade.bind(net);
    net.websocket = async (...args) => {
      const ws = await originalWs(...args);
      closed = closeEvent(ws);
      return ws;
    };
    net.upgrade = async (...args) => {
      const reply = await originalUpgrade(...args);
      closed = reply.socket?.closed;
      return reply;
    };
    const unavailable = (): never => {
      throw new Error("unused");
    };
    const broker = createIsolatedBroker({
      ctx: { net } as KernelExtensionContext,
      plugin: "slack",
      current: () => true,
      network: async (url) => url.hostname === "ws.example",
      effects: unavailable,
      keys: unavailable,
    });
    const call = (method: string, ...args: unknown[]) =>
      broker(`broker.net.${method}`, args, scope, signal);
    try {
      const opened = (await (kind === "websocket"
        ? call(kind, wsUrl(), { headers: [] })
        : call(kind, `https://ws.example:${tlsPort}/tcp`, { headers: [], protocol: "tcp" }))) as {
        id: string;
      };
      expect(closed).toBeDefined();
      const start = performance.now();
      authority.abort();
      await closed;
      if (process.env.CAPYBARA_TEST_CHANNEL_EVIDENCE)
        recordChannelMeasurement("channel socket cleanup", {
          kind,
          elapsedMs: performance.now() - start,
        });
      expect(signal.aborted).toBe(false);
      await expect(call("receive", opened.id, 0)).rejects.toMatchObject({ code: "refused" });
      await expect(call("send", opened.id, 0, 2, Buffer.from("late"))).rejects.toMatchObject({
        code: "refused",
      });
    } finally {
      authority.abort();
      for (const close of scope.cleanup ?? []) await close();
    }
  },
);
