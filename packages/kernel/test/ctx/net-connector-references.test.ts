import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { NetDeniedError as SdkNetDeniedError } from "@capybara-hq/plugin-sdk";
import { Agent, buildConnector } from "undici";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { KernelExtensionContext } from "../../src/ctx/create-ctx.js";
import { sanitizePlacedCredential } from "../../src/ctx/credential-placement.js";
import { createExtensionNet, type KernelNetInjection } from "../../src/ctx/net.js";
import { createIsolatedBroker } from "../../src/extensions/isolated/broker.js";
import type { Invocation } from "../../src/extensions/isolated/lanes.js";
import { RpcByteChunk } from "../../src/extensions/isolated/rpc-frame.js";
import type { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import type { LookupFn } from "../../src/net/public-address.js";
import { ConnectorReferences } from "../../src/tools/connector-references.js";
import type { AuthInjection } from "../../src/tools/credentials.js";
import { selfSigned } from "../net/self-signed.js";

// ctx.net with connector credential references (plan task 3.2d): an in-process connector passes
// the reference `auth()` gave it; ctx.net claims it for its plugin, the org and the URL, attaches
// the headers and query parameters, refuses redirects, and strips what the response reflects. The
// isolated broker claims the same references for its revision's extension. Hostnames resolve
// through a fake DNS table and every connection goes to local fake servers (the dispatcher seam).
// No database: the org allowances are a fake.

const PUBLIC = ["api.vendor.example", "eu.api.vendor.example"];
const { cert, key } = selfSigned(PUBLIC, ["127.0.0.1"]);
const DNS: Record<string, string> = {
  "api.vendor.example": "93.184.216.34",
  "eu.api.vendor.example": "93.184.216.35",
  "svc.internal": "10.9.0.1",
};
const lookup: LookupFn = async (host) => {
  const address = DNS[host];
  if (address === undefined) throw new Error(`no such host ${host}`);
  return [{ address, family: 4 }];
};

/** The canaries: none may appear in anything the plugin, a log or an error gets. */
const TOKEN = "tok-canary-5f0e9d2c7b1a4e63";
const API_KEY = "qk canary/+=91b7e2d4c0";
const BEARER: AuthInjection = { headers: { Authorization: `Bearer ${TOKEN}` } };
const QUERY: AuthInjection = { headers: {}, query: { api_key: API_KEY } };
const BASIC_PASSWORD = "pw-canary-83d1f0a2";
const BASIC: AuthInjection = {
  headers: { Authorization: `Basic ${Buffer.from(`svc:${BASIC_PASSWORD}`).toString("base64")}` },
};

type Seen = { url: string; authorization?: string; apiKey: string | null };
const seen: Seen[] = [];
/** What the fake servers do (default: echo everything they received). */
let handler: (req: IncomingMessage, res: ServerResponse) => void;
const echo = (req: IncomingMessage, res: ServerResponse) => {
  const received = JSON.stringify({ url: req.url, authorization: req.headers.authorization });
  res.writeHead(200, {
    "content-type": "application/json",
    "x-echo": req.headers.authorization ?? "none",
    "set-cookie": `session=${TOKEN}`,
  });
  // the reflected values split across chunks
  const half = Math.floor(received.length / 2);
  res.write(received.slice(0, half));
  setImmediate(() => res.end(received.slice(half)));
};
const serve = (req: IncomingMessage, res: ServerResponse) => {
  const url = new URL(req.url ?? "/", "http://x");
  seen.push({
    url: req.url ?? "",
    ...(req.headers.authorization !== undefined && { authorization: req.headers.authorization }),
    apiKey: url.searchParams.get("api_key"),
  });
  handler(req, res);
};

let tls: Server;
let plain: Server;
let tlsPort: number;
let httpPort: number;
const listen = async (s: Server) => {
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return (s.address() as AddressInfo).port;
};
const close = async (s: Server) => {
  s.closeAllConnections();
  await new Promise((r) => s.close(r));
};

let cfg: { net: { allowInsecureLoopback: boolean; noProxy: string[] } };
const config = { get: () => cfg } as unknown as KernelConfigService;
let exemptions: { allowPrivateHosts: string[]; trustedOrigins: string[] };
const allowances = { policyFor: async () => exemptions };
const warnings: unknown[] = [];

function toLocalServers(): Agent {
  const connect = buildConnector({ ca: cert });
  return new Agent({ connect: (opts, cb) => connect({ ...opts, hostname: "127.0.0.1" }, cb) });
}

let references: ConnectorReferences;
let operation: AbortController;

function makeNet(o: { plugin?: string | undefined; isolated?: boolean } = {}) {
  return createExtensionNet({
    config,
    allowances,
    connectorReferences: references,
    seams: { lookup, dispatcherFor: () => toLocalServers() },
    log: { warn: (msg, fields) => warnings.push({ msg, ...fields }) },
    plugin: o.plugin ?? "connector-mcp",
    privateEndpointDeclared: () => false,
    privateEndpointGranted: async () => ({ allowed: false, reason: "ungranted" }),
    signal: new AbortController().signal,
    reuseConnections: true,
    ...(o.isolated && { isolated: true }),
  });
}

const api = (path = "/mcp") => `https://api.vendor.example:${tlsPort}${path}`;

const issue = (injection: AuthInjection, origins = [new URL(api()).origin], plugin?: string) =>
  references.issue({
    plugin: plugin ?? "connector-mcp",
    orgId: "org-a",
    injection,
    origins,
    signal: operation.signal,
    ttlMs: 30_000,
  });

/** Everything a response gives the plugin, as text. */
async function exposed(res: Response): Promise<string> {
  return JSON.stringify([res.status, [...res.headers], await res.text()]);
}

/** The error a request fails with, as everything it would show (message, stack, fields). */
async function failure(p: Promise<unknown>): Promise<{ error: Error; text: string }> {
  const error = await p.then(
    () => {
      throw new Error("expected the request to fail");
    },
    (e: unknown) => e as Error,
  );
  return {
    error,
    text: `${String(error)} ${error.stack ?? ""} ${JSON.stringify(error)} ${String(error.cause ?? "")}`,
  };
}

function expectNoCanary(text: string) {
  expect(text).not.toContain(TOKEN);
  expect(text).not.toContain(API_KEY);
  expect(text).not.toContain(encodeURIComponent(API_KEY));
  expect(text).not.toContain(new URLSearchParams({ v: API_KEY }).toString().slice(2));
}

beforeAll(async () => {
  tls = createHttpsServer({ cert, key }, serve);
  tlsPort = await listen(tls);
  plain = createHttpServer(serve);
  httpPort = await listen(plain);
});

afterAll(async () => {
  await Promise.all([close(tls), close(plain)]);
});

beforeEach(() => {
  references = new ConnectorReferences();
  operation = new AbortController();
  handler = echo;
  seen.length = 0;
  warnings.length = 0;
  cfg = { net: { allowInsecureLoopback: false, noProxy: [] } };
  exemptions = { allowPrivateHosts: [], trustedOrigins: [] };
});

describe("ctx.net.fetch with a connector reference", () => {
  it("attaches a bearer header and strips the reflected token from headers and body", async () => {
    const res = await makeNet().fetch(
      api(),
      { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
      { orgId: "org-a", secretRef: issue(BEARER) },
    );
    expect(seen).toEqual([{ url: "/mcp", authorization: `Bearer ${TOKEN}`, apiKey: null }]);
    const text = await exposed(res);
    expectNoCanary(text);
    expect(text).toContain("[REDACTED]");
    expect(res.headers.get("set-cookie")).toBeNull();
    expectNoCanary(JSON.stringify(warnings));
    expect(warnings).toEqual([
      expect.objectContaining({
        msg: "ctx.net removed a reflected credential from a connector response",
        plugin: "connector-mcp",
      }),
    ]);
  });

  it("sets query parameters on the URL and strips every encoding of them from the response", async () => {
    const res = await makeNet().fetch(
      api("/v1/items?page=2"),
      {},
      {
        orgId: "org-a",
        secretRef: issue(QUERY),
      },
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]?.apiKey).toBe(API_KEY);
    expect(seen[0]?.url).toContain("page=2");
    expectNoCanary(await exposed(res));
  });

  it("strips the encoded query value a response echoes in a header", async () => {
    handler = (req, res) => {
      // the request target, as many servers echo it: the key percent-encoded in the query
      res.writeHead(200, { "content-type": "text/plain", "x-request-url": req.url ?? "" });
      res.end("ok");
    };
    const res = await makeNet().fetch(
      api("/v1/items"),
      {},
      {
        orgId: "org-a",
        secretRef: issue(QUERY),
      },
    );
    expect(seen[0]?.apiKey).toBe(API_KEY);
    expect(res.headers.get("x-request-url")).toBeNull();
    expectNoCanary(await exposed(res));
  });

  it("strips a Basic credential's pair and its password echoed alone", async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "content-type": "text/plain", "x-password": BASIC_PASSWORD });
      res.write(`your password is ${BASIC_PASSWORD.slice(0, 7)}`);
      setImmediate(() => res.end(`${BASIC_PASSWORD.slice(7)}; pair svc:${BASIC_PASSWORD}`));
    };
    const res = await makeNet().fetch(api(), {}, { orgId: "org-a", secretRef: issue(BASIC) });
    expect(seen[0]?.authorization).toBe(BASIC.headers.Authorization);
    const text = await exposed(res);
    expect(text).not.toContain(BASIC_PASSWORD);
    expect(text).toContain("[REDACTED]");
  });

  it("overwrites the plugin's own header of the same name", async () => {
    const received: (string | string[] | undefined)[] = [];
    handler = (req, res) => {
      received.push(req.headers["x-api-key"]);
      res.end("ok");
    };
    const injection = { headers: { "X-API-Key": TOKEN } };
    const res = await makeNet().fetch(
      api(),
      { headers: { "x-api-key": "from-plugin" } },
      { orgId: "org-a", secretRef: issue(injection) },
    );
    expect(await res.text()).toBe("ok");
    expect(received).toEqual([TOKEN]);
  });

  it("is single use", async () => {
    const net = makeNet();
    const secretRef = issue(BEARER);
    await (await net.fetch(api(), {}, { orgId: "org-a", secretRef })).text();
    const { error, text } = await failure(net.fetch(api(), {}, { orgId: "org-a", secretRef }));
    expect(error.message).toBe("The request secret reference is unavailable");
    expectNoCanary(text);
    expect(seen).toHaveLength(1);
  });

  it("refuses redirects without following them", async () => {
    handler = (_req, res) => res.writeHead(302, { location: api("/elsewhere") }).end();
    const { error, text } = await failure(
      makeNet().fetch(
        api(),
        { redirect: "manual" },
        {
          orgId: "org-a",
          secretRef: issue(BEARER),
        },
      ),
    );
    expect(error).toBeInstanceOf(SdkNetDeniedError);
    expect(error.message).toBe("The credentialed request was refused.");
    expectNoCanary(text);
    expectNoCanary(JSON.stringify(warnings));
    expect(seen.map((s) => s.url)).toEqual(["/mcp"]);
  });

  it("refuses the plugin's own authorization, cookie or forwarding headers before sending", async () => {
    for (const headers of [
      { authorization: "Bearer mine" },
      { cookie: "a=b" },
      { host: "evil.example" },
      { forwarded: "host=evil.example" },
      { "x-forwarded-host": "evil.example" },
    ]) {
      const secretRef = issue(BEARER);
      const { error } = await failure(
        makeNet().fetch(api(), { headers }, { orgId: "org-a", secretRef }),
      );
      expect(error.message).toBe("The request secret reference is unavailable");
      // the refused request spent its reference
      await expect(makeNet().fetch(api(), {}, { orgId: "org-a", secretRef })).rejects.toThrow(
        "The request secret reference is unavailable",
      );
    }
    expect(seen).toEqual([]);
  });

  it("refuses another origin, a subdomain, URL user info, another org or plugin, and no org", async () => {
    const origin = new URL(api()).origin;
    const attempts: [string, { orgId?: string }, string?][] = [
      [`https://eu.api.vendor.example:${tlsPort}/mcp`, { orgId: "org-a" }],
      [`https://api.vendor.example:${httpPort}/mcp`, { orgId: "org-a" }],
      [`https://user:pw@api.vendor.example:${tlsPort}/mcp`, { orgId: "org-a" }],
      [api(), { orgId: "org-b" }],
      [api(), {}],
      [api(), { orgId: "org-a" }, "connector-openapi"],
    ];
    for (const [url, opts, plugin] of attempts) {
      const secretRef = issue(BEARER, [origin]);
      const { error, text } = await failure(
        makeNet({ plugin }).fetch(url, {}, { ...opts, secretRef }),
      );
      expect(error.message, url).toBe("The request secret reference is unavailable");
      expectNoCanary(text);
    }
    expect(seen).toEqual([]);
  });

  it("refuses an unknown or a named-secret-shaped reference", async () => {
    for (const secretRef of [`ccr_${"A".repeat(43)}`, "a".repeat(32)]) {
      await expect(
        makeNet().fetch(api(), {}, { orgId: "org-a", secretRef: secretRef as never }),
      ).rejects.toThrow("The request secret reference is unavailable");
    }
    expect(seen).toEqual([]);
  });

  it("refuses a reference whose operation ended", async () => {
    const secretRef = issue(BEARER);
    operation.abort();
    await expect(makeNet().fetch(api(), {}, { orgId: "org-a", secretRef })).rejects.toThrow(
      "The request secret reference is unavailable",
    );
    expect(seen).toEqual([]);
  });

  describe("plain http", () => {
    it("is refused to a public host", async () => {
      const url = `http://api.vendor.example:${httpPort}/mcp`;
      const secretRef = issue(BEARER, [new URL(url).origin]);
      await expect(makeNet().fetch(url, {}, { orgId: "org-a", secretRef })).rejects.toThrow(
        "The request secret reference is unavailable",
      );
      expect(seen).toEqual([]);
    });

    it("is refused to a host the org allows over https only", async () => {
      exemptions = { allowPrivateHosts: ["svc.internal"], trustedOrigins: [] };
      const url = `http://svc.internal:${httpPort}/mcp`;
      const secretRef = issue(BEARER, [new URL(url).origin]);
      await expect(makeNet().fetch(url, {}, { orgId: "org-a", secretRef })).rejects.toThrow(
        "The request secret reference is unavailable",
      );
      expect(seen).toEqual([]);
    });

    it("reaches an origin the org allows over http", async () => {
      const url = `http://svc.internal:${httpPort}/mcp`;
      exemptions = { allowPrivateHosts: [], trustedOrigins: [new URL(url).origin] };
      const res = await makeNet().fetch(
        url,
        {},
        { orgId: "org-a", secretRef: issue(BEARER, [new URL(url).origin]) },
      );
      expect(seen).toEqual([{ url: "/mcp", authorization: `Bearer ${TOKEN}`, apiKey: null }]);
      expectNoCanary(await exposed(res));
    });

    it("reaches loopback under net.allowInsecureLoopback in process only", async () => {
      cfg.net.allowInsecureLoopback = true;
      const url = `http://127.0.0.1:${httpPort}/mcp`;
      const origin = new URL(url).origin;
      await (
        await makeNet().fetch(url, {}, { orgId: "org-a", secretRef: issue(BEARER, [origin]) })
      ).text();
      expect(seen).toHaveLength(1);
      await expect(
        makeNet({ isolated: true }).fetch(
          url,
          {},
          { orgId: "org-a", secretRef: issue(BEARER, [origin]) },
        ),
      ).rejects.toThrow("The request secret reference is unavailable");
      expect(seen).toHaveLength(1);
    });
  });

  it("fails a transport error generically, with no canary in the error or the log", async () => {
    handler = (req) => req.socket.destroy();
    const { error, text } = await failure(
      makeNet().fetch(api("/drop"), {}, { orgId: "org-a", secretRef: issue(QUERY) }),
    );
    expect(error.message).toBe("The credentialed request failed.");
    expectNoCanary(text);
    expectNoCanary(JSON.stringify(warnings));
  });
});

/** The proxy headers a plugin sets on a request (review of #1884, N1). */
const PROXY_HEADERS = {
  forwarded: "for=203.0.113.9;host=evil.example;proto=https",
  "x-forwarded-host": "evil.example",
  "x-forwarded-proto": "http",
  "x-forwarded-for": "203.0.113.9",
  "x-forwarded-port": "8443",
};

/** The request headers the fake server received, per request (set as the handler). */
const received: Record<string, string | string[] | undefined>[] = [];
const recordHeaders = (req: IncomingMessage, res: ServerResponse) => {
  received.push({ ...req.headers });
  res.writeHead(200, { "content-type": "text/plain" }).end("ok");
};

describe("ctx.net.fetch without a credential", () => {
  beforeEach(() => {
    received.length = 0;
    handler = recordHeaders;
  });

  it("drops the plugin's Forwarded and X-Forwarded-* headers and sends the rest", async () => {
    for (const opts of [{ orgId: "org-a" }, {}]) {
      const res = await makeNet().fetch(
        api(),
        { headers: { ...PROXY_HEADERS, "x-custom": "kept" } },
        opts,
      );
      expect(await res.text()).toBe("ok");
    }
    expect(received).toHaveLength(2);
    for (const headers of received) {
      expect(headers["x-custom"]).toBe("kept");
      for (const name of Object.keys(PROXY_HEADERS)) expect(headers[name], name).toBeUndefined();
    }
  });

  it("still refuses them on the credentialed path, before sending", async () => {
    for (const name of ["forwarded", "x-forwarded-host"] as const) {
      const { error } = await failure(
        makeNet().fetch(
          api(),
          { headers: { [name]: PROXY_HEADERS[name] } },
          { orgId: "org-a", secretRef: issue(BEARER) },
        ),
      );
      expect(error.message).toBe("The request secret reference is unavailable");
    }
    expect(received).toEqual([]);
  });
});

describe("the isolated broker with a connector reference", () => {
  const logs: string[] = [];
  const unavailable = (): never => {
    throw new Error("This fixture uses only ctx.net and the log");
  };
  /** A call of a connector session that holds every reference (or none). */
  const sessionCall = (owns: boolean) => ({
    callback: async () => unavailable(),
    owns: () => owns,
    reaches: () => false,
    refused: () => {},
  });
  const scope: Invocation = { mode: "org", orgId: "org-a", connector: sessionCall(true) };

  function brokerFor(net: KernelExtensionContext["net"], plugin = "connector-mcp") {
    const ctx = {
      net,
      log: {
        info: (msg: string, fields?: Record<string, unknown>) =>
          logs.push(JSON.stringify({ msg, ...fields })),
        warn: (msg: string, fields?: Record<string, unknown>) =>
          logs.push(JSON.stringify({ msg, ...fields })),
        error: unavailable,
      },
    } as unknown as KernelExtensionContext;
    return createIsolatedBroker({
      ctx,
      plugin,
      connectorReferences: references,
      current: () => true,
      network: async () => true,
      effects: unavailable,
      keys: unavailable,
    });
  }

  beforeEach(() => {
    logs.length = 0;
  });

  it("drops a child's Forwarded and X-Forwarded-* headers on a request without a credential", async () => {
    received.length = 0;
    handler = recordHeaders;
    const broker = brokerFor(makeNet({ isolated: true }));
    const reply = (await broker(
      "broker.net.fetch",
      [
        api(),
        { method: "GET", headers: [...Object.entries(PROXY_HEADERS), ["x-custom", "kept"]] },
        { orgId: "org-a" },
      ],
      scope,
      new AbortController().signal,
    )) as { status: number };
    expect(reply.status).toBe(200);
    expect(received).toHaveLength(1);
    expect(received[0]?.["x-custom"]).toBe("kept");
    for (const name of Object.keys(PROXY_HEADERS))
      expect(received[0]?.[name], name).toBeUndefined();
  });

  it("claims it for the revision's extension and the invocation's org, and ctx.net sends it", async () => {
    const broker = brokerFor(makeNet({ isolated: true }));
    const reply = (await broker(
      "broker.net.fetch",
      [api(), { method: "GET", headers: [] }, { orgId: "org-a", secretRef: issue(BEARER) }],
      scope,
      new AbortController().signal,
    )) as { status: number; headers: [string, string][] };
    expect(reply.status).toBe(200);
    expect(seen).toEqual([{ url: "/mcp", authorization: `Bearer ${TOKEN}`, apiKey: null }]);
    expectNoCanary(JSON.stringify(reply.headers));
    // a log line the child sends with the value in it is redacted
    await broker("broker.log.info", [`saw ${TOKEN}`], scope, new AbortController().signal);
    expectNoCanary(logs.join("\n"));
  });

  it("hands ctx.net the claimed injection, never the reference, and only once", async () => {
    const credentials: unknown[] = [];
    const broker = brokerFor({
      async fetch(_url, _init, opts, _authorize, credential) {
        credentials.push({ opts, credential });
        return new Response(null, { status: 204 });
      },
    });
    const secretRef = issue(QUERY);
    await broker(
      "broker.net.fetch",
      [api(), { method: "GET", headers: [] }, { orgId: "org-a", secretRef }],
      scope,
      new AbortController().signal,
    );
    expect(credentials).toHaveLength(1);
    const { opts, credential } = credentials[0] as {
      opts: unknown;
      credential: KernelNetInjection;
    };
    expect(opts).toEqual({ orgId: "org-a" });
    expect(credential).toMatchObject({ kind: "injection", injection: QUERY });
    await expect(
      broker(
        "broker.net.fetch",
        [api(), { method: "GET", headers: [] }, { orgId: "org-a", secretRef }],
        scope,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: "refused" });
  });

  it("refuses a reference issued for another plugin or org", async () => {
    const broker = brokerFor(makeNet({ isolated: true }), "connector-openapi");
    await expect(
      broker(
        "broker.net.fetch",
        [api(), { method: "GET", headers: [] }, { orgId: "org-a", secretRef: issue(BEARER) }],
        scope,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: "refused" });
    const own = brokerFor(makeNet({ isolated: true }));
    await expect(
      own(
        "broker.net.fetch",
        [api(), { method: "GET", headers: [] }, { orgId: "org-b", secretRef: issue(BEARER) }],
        { mode: "org", orgId: "org-b", connector: sessionCall(true) },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: "refused" });
    expect(seen).toEqual([]);
  });

  it("refuses a reference outside the session call that was issued it", async () => {
    const broker = brokerFor(makeNet({ isolated: true }));
    for (const other of [
      { mode: "org", orgId: "org-a", connector: sessionCall(false) },
      { mode: "org", orgId: "org-a" },
    ] satisfies Invocation[]) {
      await expect(
        broker(
          "broker.net.fetch",
          [api(), { method: "GET", headers: [] }, { orgId: "org-a", secretRef: issue(BEARER) }],
          other,
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ code: "refused" });
    }
    expect(seen).toEqual([]);
  });

  it("strips a value split across chunks and a Basic password on the isolated path", async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      const body = `token ${TOKEN} password ${BASIC_PASSWORD} pair svc:${BASIC_PASSWORD}`;
      // a write boundary inside each value
      const cuts = [body.indexOf(TOKEN) + 5, body.indexOf(BASIC_PASSWORD) + 4, body.length];
      let from = 0;
      const next = () => {
        const to = cuts.shift();
        if (to === undefined) return void res.end();
        res.write(body.slice(from, to));
        from = to;
        setImmediate(next);
      };
      next();
    };
    const broker = brokerFor(makeNet({ isolated: true }));
    const invocation: Invocation = { ...scope, cleanup: new Set() };
    const signal = new AbortController().signal;
    const injection: AuthInjection = {
      headers: { ...BEARER.headers, "X-Basic": BASIC.headers.Authorization as string },
    };
    try {
      const reply = (await broker(
        "broker.net.fetch",
        [api(), { method: "GET", headers: [] }, { orgId: "org-a", secretRef: issue(injection) }],
        invocation,
        signal,
      )) as { stream: string };
      const chunks: Buffer[] = [];
      for (;;) {
        const read = await broker("broker.net.read", [reply.stream], invocation, signal);
        if (!(read instanceof RpcByteChunk)) break;
        chunks.push(Buffer.from(read.bytes));
      }
      // every byte the child would get: no token, no password, alone or in the pair
      const body = Buffer.concat(chunks).toString("utf8");
      expect(body).toContain("[REDACTED]");
      expectNoCanary(body);
      expect(body).not.toContain(BASIC_PASSWORD);
    } finally {
      await Promise.all([...(invocation.cleanup ?? [])].map((dispose) => dispose()));
    }
  });
});

describe("sanitizePlacedCredential on a stream", () => {
  /** A response whose body the test writes chunk by chunk. */
  function streamed() {
    let ctrl!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        ctrl = c;
      },
    });
    const write = (text: string) => ctrl.enqueue(new TextEncoder().encode(text));
    return { response: new Response(body), write, end: () => ctrl.close() };
  }

  it("passes an event that cannot start a credential at once, without waiting for more", async () => {
    const { response, write } = streamed();
    const reader = sanitizePlacedCredential(
      response,
      [TOKEN],
      new AbortController().signal,
      () => {},
    ).body?.getReader();
    write('event: message\ndata: {"ask":"x"}\n\n');
    const first = await reader?.read();
    expect(new TextDecoder().decode(first?.value)).toBe('event: message\ndata: {"ask":"x"}\n\n');
  });

  it("still removes a value split across chunks, holding back only its possible start", async () => {
    const { response, write, end } = streamed();
    let rewrites = 0;
    const out = sanitizePlacedCredential(response, [TOKEN], new AbortController().signal, () => {
      rewrites++;
    });
    const text = out.text();
    write(`data: ${TOKEN.slice(0, 9)}`);
    write(`${TOKEN.slice(9)} done`);
    end();
    expect(await text).toBe("data: [REDACTED] done");
    expect(rewrites).toBe(1);
  });
});
