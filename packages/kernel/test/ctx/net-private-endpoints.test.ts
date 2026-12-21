import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { type AddressInfo, connect as netConnect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import {
  ARK_DISCOVERY_KEY,
  type Channel,
  channelCredentialKey,
  configUrlFetch,
  credentialPlacementKey,
  defineExtension,
  type ModelProvider,
  PRIVATE_ENDPOINT_KEY_PREFIX,
  platformOnly,
  NetDeniedError as SdkNetDeniedError,
  secret,
} from "@capybara-hq/plugin-sdk";
import { metrics } from "@opentelemetry/api";
import { Agent, buildConnector } from "undici";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import * as auditWriter from "../../src/audit/full-access.js";
import { channelAuthority } from "../../src/channels/broker.js";
import { envOverrides } from "../../src/config/env.js";
import { resolveConfig } from "../../src/config/load.js";
import { KernelConfigSchema } from "../../src/config/schema.js";
import {
  createExtensionContext,
  type KernelDeps,
  type KernelExtensionContext,
  LiveConfig,
} from "../../src/ctx/create-ctx.js";
import { createExtensionNet, type KernelExtensionNet } from "../../src/ctx/net.js";
import { createDb } from "../../src/db/pool.js";
import { createIsolatedBroker } from "../../src/extensions/isolated/broker.js";
import { ChannelExchange } from "../../src/extensions/isolated/codecs/channel.js";
import { CodecInvocation } from "../../src/extensions/isolated/codecs/index.js";
import type { Invocation } from "../../src/extensions/isolated/lanes.js";
import { IsolationObserver } from "../../src/extensions/isolated/metrics.js";
import { createModelGateway } from "../../src/extensions/isolated/model-gateway.js";
import { RpcByteChunk } from "../../src/extensions/isolated/rpc.js";
import { ExtensionUsageCounters } from "../../src/extensions/isolated/usage.js";
import {
  type GrantSurface,
  leaseStateOf,
  RevisionLeases,
} from "../../src/extensions/revocation-leases.js";
import type { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { modelConsentKey } from "../../src/net/model-routes.js";
import { modelRoute } from "../../src/net/platform-routes.js";
import {
  aliasEnvLines,
  BROKERED_ENDPOINT_PINS,
  type BrokeredEndpointPin,
  PrivateEndpointMissingError,
  platformUrlGaps,
  privateEndpointGaps,
  s3Target,
  undeclaredAliasGaps,
  urlFields,
} from "../../src/net/private-endpoint-preflight.js";
import { type PrivateEndpoint, privateEndpointReview } from "../../src/net/private-endpoints.js";
import { proxyAgent } from "../../src/net/proxy.js";
import type { LookupFn } from "../../src/net/public-address.js";
import { telegramOriginKey } from "../../src/net/telegram-endpoint.js";
import { selfSigned } from "../net/self-signed.js";

// net.privateEndpoints (extension permission model spec, "Egress, configuration and secret
// custody"; pulled forward from plan 3.1c for P1.2b): an alias admits exactly its plugins, origin,
// path prefix and methods for requests made outside an organization. Hostnames resolve through a
// fake DNS table; every checked connection goes to the local fake servers (the dispatcher seam),
// recording the addresses the kernel pinned. No database: the org allowances are a fake.

const arkHost = "ark.cn-beijing.volcengineapi.com";
const NAMES = [
  arkHost,
  "slack.com",
  "files.slack.com",
  "api.telegram.org",
  "gw.internal",
  "other.internal",
  "public.example",
  "meta.internal",
  "loop.internal",
];
const { cert, key } = selfSigned(NAMES, ["127.0.0.1"]);

const DNS: Record<string, string> = {
  "gw.internal": "10.9.0.1",
  "other.internal": "10.9.0.2",
  "engine.internal": "10.9.0.1",
  "data.gw.internal": "10.9.0.1",
  "public.example": "93.184.216.34",
  "meta.internal": "169.254.169.254",
  "loop.internal": "127.0.0.1",
};
const lookup: LookupFn = async (host) => {
  const address = DNS[host];
  if (address === undefined) throw new Error(`no such host ${host}`);
  return [{ address, family: 4 }];
};

type Handler = (req: IncomingMessage, res: ServerResponse) => void;
const ok: Handler = (_req, res) => res.end("ok");
let handler: Handler = ok;
const seen: string[] = [];
const serve = (req: IncomingMessage, res: ServerResponse) => {
  seen.push(`${req.method} ${req.headers.host}${req.url}`);
  handler(req, res);
};

let httpServer: Server;
let tlsServer: Server;
let proxy: Server;
let httpPort: number;
let tlsPort: number;
let proxyPort: number;
const connects: string[] = [];
const pinned: string[][] = [];

const listen = async (s: Server) => {
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return (s.address() as AddressInfo).port;
};
const close = async (s: Server) => {
  s.closeAllConnections();
  await new Promise((r) => s.close(r));
};

type TestConfig = {
  net: {
    allowInsecureLoopback: boolean;
    httpsProxy?: string;
    noProxy: string[];
    privateEndpoints: Record<string, PrivateEndpoint>;
  };
  extensionHost?: { isolation?: { engineUrl: string } };
};
let cfg: TestConfig;
const config = { get: () => cfg } as unknown as KernelConfigService;
const allowances = {
  policyFor: async () => ({ allowPrivateHosts: [] as string[], trustedOrigins: [] as string[] }),
};
const warnings: Record<string, unknown>[] = [];

function toLocalServers(): Agent {
  const connect = buildConnector({ ca: cert });
  return new Agent({ connect: (opts, cb) => connect({ ...opts, hostname: "127.0.0.1" }, cb) });
}

const netServices = {
  config,
  allowances,
  seams: {
    lookup,
    dispatcherFor: (ips: string[]) => {
      pinned.push(ips);
      return toLocalServers();
    },
    proxyDispatcherFor: (u: string) => proxyAgent(u, { ca: cert }),
  },
} satisfies NonNullable<KernelDeps["net"]>;

const aliasKey = `${PRIVATE_ENDPOINT_KEY_PREFIX}llm-gateway`;
const primaryKey = `${PRIVATE_ENDPOINT_KEY_PREFIX}primary`;
const hostManifest = defineExtension({
  name: "anthropic",
  version: "1.0.0",
  sdk: "^0.1.0-rc.0",
  provides: [],
  permissions: {
    net: {
      privateEndpoints: [
        { alias: "llm-gateway", purpose: { en: "Gateway", zh: "网关" } },
        { alias: "primary", purpose: { en: "Primary gateway", zh: "主网关" } },
      ],
    },
  },
  setup() {},
});

function hostContext(o: { packaged: boolean; inProcess?: boolean; keys?: string[] }) {
  let grant: GrantSurface = {
    generation: 1,
    keys: o.keys ?? [aliasKey, primaryKey],
    disabledKeys: [],
    retiredKeys: [],
    realms: {},
    retiredForcing: {},
    state: "approved",
  };
  const epoch = () => "1";
  const leases = new RevisionLeases({
    epochs: { start() {}, fresh: epoch, ensureFresh: async () => epoch() },
    read: async (shas) => new Map(shas.map((sha) => [sha, leaseStateOf(grant)])),
    onUnload() {},
    onRestored() {},
  });
  // Network-only ctx. The queue and bus do not open connections until used.
  const db = createDb("postgres://unused@127.0.0.1:1/unused", 1);
  const deps = {
    db,
    net: netServices,
    locks: { lease: async () => false },
    leases,
    runWorkers: false,
    log: { warn: (_msg: string, fields: Record<string, unknown>) => warnings.push(fields ?? {}) },
  } as unknown as KernelDeps;
  const ctx = createExtensionContext(deps, hostManifest, {}, undefined, {
    sha256: o.packaged ? "a".repeat(64) : null,
    inProcess: o.inProcess ?? true,
    db,
  });
  return {
    ctx,
    async revoke(key = aliasKey) {
      grant = { ...grant, state: "partially_revoked", disabledKeys: [...grant.disabledKeys, key] };
      await leases.fence(hostManifest.name);
    },
  };
}

function makeNet(
  plugin = "anthropic",
  privateEndpointGranted: (alias: string) => boolean | Promise<boolean> = () => true,
) {
  return createExtensionNet({
    ...netServices,
    log: { warn: (_msg, fields) => warnings.push(fields ?? {}) },
    plugin,
    privateEndpointDeclared: () => true,
    privateEndpointGranted: async (alias) =>
      (await privateEndpointGranted(alias))
        ? { allowed: true }
        : { allowed: false, reason: "ungranted" },
    signal: new AbortController().signal,
  });
}

const alias = (over: Partial<PrivateEndpoint> = {}): PrivateEndpoint => ({
  origin: `http://gw.internal:${httpPort}`,
  pathPrefix: "/",
  plugins: ["anthropic"],
  allowLoopback: false,
  ...over,
});

async function refused(p: Promise<unknown>): Promise<SdkNetDeniedError> {
  const e = await p.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(SdkNetDeniedError);
  return e as SdkNetDeniedError;
}

beforeAll(async () => {
  httpServer = createHttpServer(serve);
  httpPort = await listen(httpServer);
  tlsServer = createHttpsServer({ cert, key }, serve);
  tlsPort = await listen(tlsServer);
  // a CONNECT proxy that "resolves" every target to the TLS server
  proxy = createHttpServer((_req, res) => res.writeHead(405).end());
  proxy.on("connect", (req: IncomingMessage, client: Socket, head: Buffer) => {
    connects.push(req.url ?? "");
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
});

afterAll(async () => {
  await Promise.all([close(httpServer), close(tlsServer), close(proxy)]);
});

beforeEach(() => {
  handler = ok;
  seen.length = 0;
  connects.length = 0;
  pinned.length = 0;
  warnings.length = 0;
  cfg = {
    net: {
      allowInsecureLoopback: false,
      noProxy: [],
      privateEndpoints: { "llm-gateway": alias() },
    },
  };
});

describe("ctx.net.fetch: net.privateEndpoints", () => {
  it("admits the granted plugin to the alias origin over http, pinned to the checked address", async () => {
    const res = await makeNet().fetch(`http://gw.internal:${httpPort}/v1/messages`, {
      method: "POST",
      body: "{}",
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
    expect(pinned).toEqual([["10.9.0.1"]]);
    expect(seen).toEqual([`POST gw.internal:${httpPort}/v1/messages`]);
  });

  it("refuses a matching alias without its grant before resolving or connecting", async () => {
    const checked: string[] = [];
    const net = makeNet("anthropic", async (alias) => {
      checked.push(alias);
      return false;
    });
    const e = await refused(net.fetch(`http://gw.internal:${httpPort}/v1/messages`));
    expect(e.code).toBe("net.private_address");
    expect(e.message).toContain("llm-gateway");
    expect(checked).toEqual(["llm-gateway"]);
    expect(pinned).toEqual([]);
    expect(seen).toEqual([]);
  });

  it("selects a declared alias when an undeclared alias is listed first", async () => {
    cfg.net.privateEndpoints = { minio: alias(), "llm-gateway": alias() };
    const { ctx } = hostContext({ packaged: true });
    try {
      expect(await (await ctx.net.fetch(`http://gw.internal:${httpPort}/v1`)).text()).toBe("ok");
    } finally {
      await ctx.close();
    }
  });

  it("refuses a request after a revocation unloaded the instance, not with a stale abort", async () => {
    cfg.net.privateEndpoints = { "llm-gateway": alias() };
    const { ctx, revoke } = hostContext({ packaged: true });
    const target = `http://gw.internal:${httpPort}/v1`;
    expect(await (await ctx.net.fetch(target)).text()).toBe("ok");
    // a request in flight when the instance retires is aborted at once
    handler = () => {};
    const inFlight = ctx.net.fetch(target);
    while (seen.length < 2) await new Promise((r) => setImmediate(r));
    // the revocation, then the host unloads the instance (its ctx.signal aborts) before the
    // extension's next request
    await revoke(aliasKey);
    await ctx.close();
    await expect(inFlight).rejects.toMatchObject({ name: "AbortError" });
    handler = ok;
    const denial = await refused(ctx.net.fetch(target));
    expect(denial.code).toBe("net.private_address");
    expect(denial.message).toContain("revoked");
    expect(seen).toHaveLength(2);
  });

  it("tells a request on a closed instance that the context is closed", async () => {
    cfg.net.privateEndpoints = { "llm-gateway": alias() };
    const { ctx } = hostContext({ packaged: true });
    await ctx.close();
    const error = await ctx.net.fetch(`http://gw.internal:${httpPort}/v1`).catch((e) => e);
    expect(error).not.toMatchObject({ name: "AbortError" });
    expect((error as Error).message).toMatch(/ctx is closed/);
    expect(seen).toHaveLength(0);
  });

  it("reuses a granted alias and switches clients when its key is revoked", async () => {
    cfg.net.privateEndpoints = { primary: alias(), "llm-gateway": alias() };
    const { ctx, revoke } = hostContext({ packaged: true });
    try {
      const target = `http://gw.internal:${httpPort}/v1`;
      expect(await (await ctx.net.fetch(target)).text()).toBe("ok");
      expect(await (await ctx.net.fetch(target)).text()).toBe("ok");
      expect(pinned).toHaveLength(1);
      await revoke(primaryKey);
      expect(await (await ctx.net.fetch(target)).text()).toBe("ok");
      expect(pinned).toHaveLength(2);
      await revoke(aliasKey);
      const denial = await refused(ctx.net.fetch(target));
      expect(denial.message).toContain("revoked");
      expect(warnings.at(-1)).toMatchObject({
        plugin: "anthropic",
        host: "gw.internal",
        code: "net.private_address",
        privateEndpoint: "primary",
      });
      expect(seen).toHaveLength(3);
    } finally {
      await ctx.close();
    }
  });

  it("refuses an undeclared alias even when the endpoint would be public", async () => {
    const origin = `https://public.example:${tlsPort}`;
    cfg.net.privateEndpoints = { undeclared: alias({ origin }) };
    const { ctx } = hostContext({ packaged: true });
    try {
      const denial = await refused(ctx.net.fetch(origin));
      expect(denial.message).toContain("does not declare the private endpoint alias undeclared");
      expect(pinned).toEqual([]);
      expect(seen).toEqual([]);
    } finally {
      await ctx.close();
    }
  });

  it("checks ordinary broker authorization if the active config has no alias", async () => {
    const origin = `https://public.example:${tlsPort}`;
    cfg.net.privateEndpoints = { "llm-gateway": alias({ origin }) };
    const { ctx } = hostContext({ packaged: true, inProcess: false });
    const fetch = ctx.net.fetch.bind(ctx.net);
    ctx.net.fetch = (...args) => {
      cfg.net.privateEndpoints = {};
      return fetch(...args);
    };
    const unavailable = (): never => {
      throw new Error("This fixture uses only ctx.net");
    };
    const broker = createIsolatedBroker({
      ctx,
      plugin: "anthropic",
      current: () => true,
      network: async () => false,
      effects: unavailable,
      keys: unavailable,
    });
    try {
      await expect(
        broker("broker.net.probe", [origin], { mode: "setupCheck" }, new AbortController().signal),
      ).rejects.toMatchObject({ code: "refused" });
      expect(seen).toEqual([]);
    } finally {
      await ctx.close();
    }
  });

  it("refuses a declared private endpoint when the context has no revision lease", async () => {
    const { ctx } = hostContext({ packaged: false });
    try {
      const denial = await refused(ctx.net.fetch(`http://gw.internal:${httpPort}/v1`));
      expect(denial.message).toContain("unavailable in this context");
      expect(pinned).toEqual([]);
      expect(seen).toEqual([]);
    } finally {
      await ctx.close();
    }
  });

  it("asks for approval when a declared alias has no key in the revision grant", async () => {
    const { ctx } = hostContext({ packaged: true, keys: [primaryKey] });
    try {
      const denial = await refused(ctx.net.fetch(`http://gw.internal:${httpPort}/v1`));
      expect(denial.message).toContain("ask a super admin to review and approve this revision");
      expect(seen).toEqual([]);
    } finally {
      await ctx.close();
    }
  });

  it("aborts an in-flight request when the alias key is revoked", async () => {
    const { ctx, revoke } = hostContext({ packaged: true });
    const entered = new Promise<void>((resolve) => {
      handler = () => resolve();
    });
    const result = ctx.net.fetch(`http://gw.internal:${httpPort}/v1`).then(
      () => "resolved",
      () => "aborted",
    );
    try {
      await entered;
      await revoke();
      let settled: string | undefined;
      void result.then((value) => {
        settled = value;
      });
      await expect.poll(() => settled).toBe("aborted");
    } finally {
      await ctx.close();
      await result;
    }
  });

  it("admits isolated setup probes through the host context's real revision lease", async () => {
    cfg.net.privateEndpoints = { minio: alias(), "llm-gateway": alias() };
    const { ctx, revoke } = hostContext({ packaged: true, inProcess: false });
    const unavailable = (): never => {
      throw new Error("This fixture uses only ctx.net");
    };
    const controller = new AbortController();
    const broker = createIsolatedBroker({
      ctx,
      plugin: "anthropic",
      current: () => true,
      network: async () => false,
      effects: unavailable,
      keys: unavailable,
    });
    const target = `http://gw.internal:${httpPort}/v1`;
    const probe = (orgId?: string) =>
      broker("broker.net.probe", [target], { mode: "setupCheck", orgId }, controller.signal);
    try {
      await expect(probe()).resolves.toEqual({ status: 200 });
      await expect(probe("test-org")).rejects.toMatchObject({ code: "refused" });
      // ctx.net refuses these (the alias's methods, then the revoked lease): the child gets a
      // refusal, the closed code it can tell apart from a kernel failure (ctx.net logs the reason)
      cfg.net.privateEndpoints["llm-gateway"] = alias({ methods: ["GET"] });
      await expect(probe()).rejects.toMatchObject({ code: "refused" });
      cfg.net.privateEndpoints["llm-gateway"] = alias();
      await revoke();
      await expect(probe()).rejects.toMatchObject({ name: "IsolatedRpcError", code: "refused" });
      await expect(
        broker("broker.net.fetch", [target], { mode: "deployment" }, controller.signal),
      ).rejects.toMatchObject({ code: "refused" });
      expect(seen).toEqual([`HEAD gw.internal:${httpPort}/v1`]);
    } finally {
      await ctx.close();
    }
  });

  it("refuses another plugin, naming the alias config that would admit it", async () => {
    const e = await refused(makeNet("openai").fetch(`http://gw.internal:${httpPort}/v1`));
    // plain http to a host no alias admits for this plugin: the refusal names the alias too
    expect(e.code).toBe("net.insecure_url");
    expect(e.message).toContain(
      `CAPYBARA_NET__PRIVATE_ENDPOINTS__OPENAI__ORIGIN=http://gw.internal:${httpPort}`,
    );
    const https = await refused(makeNet("openai").fetch(`https://gw.internal:${tlsPort}/v1`));
    expect(https.code).toBe("net.private_address");
    expect(https.message).toContain(
      `CAPYBARA_NET__PRIVATE_ENDPOINTS__OPENAI__ORIGIN=https://gw.internal:${tlsPort}`,
    );
    expect(https.message).toContain(
      `CAPYBARA_NET__PRIVATE_ENDPOINTS__OPENAI__PLUGINS='["openai"]'`,
    );
    expect(seen).toEqual([]);
  });

  it("refuses the same host on another port or scheme", async () => {
    await refused(makeNet().fetch(`https://gw.internal:${tlsPort}/v1`));
    await refused(makeNet().fetch(`http://other.internal:${httpPort}/v1`));
    expect(seen).toEqual([]);
  });

  it("enforces the path prefix and methods, encoded separators included", async () => {
    cfg.net.privateEndpoints = {
      "llm-gateway": alias({ pathPrefix: "/v1", methods: ["GET", "POST"] }),
    };
    const net = makeNet();
    expect((await net.fetch(`http://gw.internal:${httpPort}/v1`)).status).toBe(200);
    expect((await net.fetch(`http://gw.internal:${httpPort}/v1/models`)).status).toBe(200);
    for (const path of [
      "/v10",
      "/admin",
      "/v1%2f..%2fadmin",
      "/v1/..%5cadmin",
      "/v1/..;/admin",
      "/v1;x/models",
      "/v1/%252e%252e/admin",
      "/v1/%2e%2e%3b/admin",
    ]) {
      const e = await refused(net.fetch(`http://gw.internal:${httpPort}${path}`));
      expect(e.code).toBe("net.private_address");
      expect(e.message).not.toContain("admin");
    }
    // dot segments are resolved by the URL parser before the prefix check
    await refused(net.fetch(`http://gw.internal:${httpPort}/v1/../admin`));
    // a `_method` query parameter (Rails, Laravel, Symfony) could too
    await refused(
      net.fetch(`http://gw.internal:${httpPort}/v1?_method=DELETE`, { method: "POST" }),
    );
    await refused(net.fetch(`http://gw.internal:${httpPort}/v1?x=1&_METHOD=put`));
    // a method-override header could make a backend run another method
    await refused(
      net.fetch(`http://gw.internal:${httpPort}/v1`, {
        method: "POST",
        headers: { "X-HTTP-Method-Override": "DELETE" },
      }),
    );
    expect((await net.fetch(`http://gw.internal:${httpPort}/v1`, { method: "post" })).status).toBe(
      200,
    );
    const del = await refused(net.fetch(`http://gw.internal:${httpPort}/v1`, { method: "DELETE" }));
    expect(del.message).toContain("llm-gateway");
    expect(warnings.at(-1)).toMatchObject({ plugin: "anthropic", code: "net.private_address" });
    expect(seen).toEqual([
      `GET gw.internal:${httpPort}/v1`,
      `GET gw.internal:${httpPort}/v1/models`,
      `POST gw.internal:${httpPort}/v1`,
    ]);
  });

  it("never follows a redirect off the origin", async () => {
    handler = (_req, res) =>
      res.writeHead(302, { location: `http://other.internal:${httpPort}/x` }).end();
    const net = makeNet();
    const e = await refused(net.fetch(`http://gw.internal:${httpPort}/a`));
    expect(e.code).toBe("net.redirect");
    const res = await net.fetch(`http://gw.internal:${httpPort}/a`, { redirect: "manual" });
    expect(res.status).toBe(302);
    // following it by hand is a new request, judged on its own: not the alias origin
    handler = ok;
    await refused(net.fetch(res.headers.get("location") as string));
    expect(seen).toEqual([`GET gw.internal:${httpPort}/a`, `GET gw.internal:${httpPort}/a`]);
  });

  it("keeps link-local, metadata and loopback closed unless the alias allows loopback", async () => {
    cfg.net.privateEndpoints = {
      meta: alias({ origin: `http://meta.internal:${httpPort}` }),
      loop: alias({ origin: `http://loop.internal:${httpPort}` }),
    };
    const meta = await refused(makeNet().fetch(`http://meta.internal:${httpPort}/`));
    expect(meta.message).toContain("link-local or cloud metadata");
    const loop = await refused(makeNet().fetch(`http://loop.internal:${httpPort}/`));
    expect(loop.message).toContain("loopback");
    cfg.net.privateEndpoints = {
      loop: alias({ origin: `http://loop.internal:${httpPort}`, allowLoopback: true }),
    };
    expect((await makeNet().fetch(`http://loop.internal:${httpPort}/`)).status).toBe(200);
    expect(pinned).toEqual([["127.0.0.1"]]);
  });

  it("never admits an alias on the isolation Engine API's port, whatever its host", async () => {
    // another host entirely (the Engine may answer on any private address of its host)
    cfg.extensionHost = { isolation: { engineUrl: `http://engine.internal:${httpPort}` } };
    const e = await refused(makeNet().fetch(`http://gw.internal:${httpPort}/`));
    expect(e.message).toContain("isolation Engine API");
    // loopback with allowLoopback on that port: refused too
    cfg.net.privateEndpoints = {
      loop: alias({ origin: `http://loop.internal:${httpPort}`, allowLoopback: true }),
    };
    expect((await refused(makeNet().fetch(`http://loop.internal:${httpPort}/`))).message).toContain(
      "isolation Engine API",
    );
    // the Engine on another port: the alias is admitted
    cfg.net.privateEndpoints = { "llm-gateway": alias() };
    cfg.extensionHost = { isolation: { engineUrl: `http://engine.internal:${httpPort + 1}` } };
    expect((await makeNet().fetch(`http://gw.internal:${httpPort}/`)).status).toBe(200);
    expect(seen).toHaveLength(1);
  });

  it("keeps inherited model traffic public even with a matching org allowance and alias", async () => {
    const origin = `https://gw.internal:${tlsPort}`;
    cfg.net.privateEndpoints = { "llm-gateway": alias({ origin }) };
    const net = createExtensionNet({
      ...netServices,
      plugin: "anthropic",
      isolated: true,
      allowances: {
        policyFor: async () => ({ allowPrivateHosts: ["gw.internal"], trustedOrigins: [origin] }),
      },
      privateEndpointDeclared: () => true,
      privateEndpointGranted: () => ({ allowed: true }),
      signal: new AbortController().signal,
      log: { warn: () => {} },
    });
    const inherited = { orgId: "one", publicOnly: true as const };
    expect((await refused(net.fetch(origin, {}, inherited))).code).toBe("net.private_address");
    expect(seen).toEqual([]);
    expect(await (await net.fetch(`https://public.example:${tlsPort}`, {}, inherited)).text()).toBe(
      "ok",
    );
    expect(await (await net.fetch(origin, {}, { orgId: "one" })).text()).toBe("ok");
  });

  it("leaves org-bound requests to the org's allowances", async () => {
    const e = await refused(
      makeNet().fetch(`http://gw.internal:${httpPort}/v1`, undefined, { orgId: "org-1" }),
    );
    expect(e.code).toBe("net.insecure_url");
    cfg.net.privateEndpoints = {
      "llm-gateway": alias({ origin: `https://gw.internal:${tlsPort}` }),
    };
    const tls = await refused(
      makeNet().fetch(`https://gw.internal:${tlsPort}/v1`, undefined, { orgId: "org-1" }),
    );
    expect(tls.code).toBe("net.private_address");
    expect(seen).toEqual([]);
  });

  it("configUrlFetch: the platform URL reaches the alias without orgId; an org URL does not", async () => {
    const platform = `http://gw.internal:${httpPort}/v1`;
    // an org without an override: the effective URL is the platform's, the call is org-bound
    const own = configUrlFetch(makeNet(), { url: platform, platform, orgId: "org-1" });
    expect((await own(`${platform}/messages`, { method: "POST" })).status).toBe(200);
    // an org's own URL (even another path on the same origin) carries its orgId: no alias
    const org = configUrlFetch(makeNet(), {
      url: `http://gw.internal:${httpPort}/other`,
      platform,
      orgId: "org-1",
    });
    expect((await refused(org(`http://gw.internal:${httpPort}/other/x`))).code).toBe(
      "net.insecure_url",
    );
    expect(seen).toEqual([`POST gw.internal:${httpPort}/v1/messages`]);
  });

  it("bypasses net.httpsProxy for an alias origin, without a net.noProxy entry", async () => {
    cfg.net.httpsProxy = `http://127.0.0.1:${proxyPort}`;
    cfg.net.privateEndpoints = {
      "llm-gateway": alias({ origin: `https://gw.internal:${tlsPort}` }),
    };
    const res = await makeNet().fetch(`https://gw.internal:${tlsPort}/v1`);
    expect(res.status).toBe(200);
    expect(connects).toEqual([]);
    expect(pinned).toEqual([["10.9.0.1"]]);
    // any other https host still tunnels through the proxy
    expect((await makeNet().fetch(`https://public.example:${tlsPort}/x`)).status).toBe(200);
    expect(connects).toEqual([`public.example:${tlsPort}`]);
  });
});

describe("net.privateEndpoints config", () => {
  const parse = (net: unknown, extra: Record<string, unknown> = {}) =>
    KernelConfigSchema.safeParse({
      db: { url: "postgres://u:p@localhost/db" },
      redis: { url: "redis://localhost:6379" },
      masterKey: Buffer.alloc(32, 1).toString("base64"),
      net,
      ...extra,
    });
  const endpoint = (over: Record<string, unknown> = {}) => ({
    privateEndpoints: {
      "object-store": {
        origin: "http://minio.internal:9000",
        plugins: ["object-store-s3"],
        ...over,
      },
    },
  });

  it("accepts an alias and fills its defaults", () => {
    const r = parse(endpoint());
    expect(r.success).toBe(true);
    expect(r.data?.net.privateEndpoints["object-store"]).toEqual({
      origin: "http://minio.internal:9000",
      pathPrefix: "/",
      plugins: ["object-store-s3"],
      allowLoopback: false,
      // an existing alias stays a fetch-only alias
      operations: ["fetch"],
    });
  });

  it.each([
    ["a path in the origin", { origin: "https://gw.internal/v1" }],
    ["credentials", { origin: "https://u:p@gw.internal" }],
    ["another scheme", { origin: "ftp://gw.internal" }],
    ["a metadata address", { origin: "http://169.254.169.254" }],
    ["a loopback origin without allowLoopback", { origin: "http://127.0.0.1:9000" }],
    ["localhost without allowLoopback", { origin: "http://localhost:9000" }],
    ["a mapped loopback IPv6 without allowLoopback", { origin: "http://[::ffff:127.0.0.1]:9000" }],
    ["a prefix with dot segments", { pathPrefix: "/v1/../admin" }],
    ["an encoded prefix", { pathPrefix: "/v1%2f" }],
    ["no plugins", { plugins: [] }],
    ["an unknown method", { methods: ["TRACE"] }],
  ])("refuses %s", (_name, over) => {
    expect(parse(endpoint(over)).success).toBe(false);
  });

  it("accepts loopback with allowLoopback", () => {
    expect(parse(endpoint({ origin: "http://localhost:9000", allowLoopback: true })).success).toBe(
      true,
    );
  });

  it("refuses an upper-case or dotted alias name", () => {
    for (const name of ["Object", "object.store", "-x"]) {
      const r = parse({
        privateEndpoints: { [name]: { origin: "https://gw.internal", plugins: ["a"] } },
      });
      expect(r.success).toBe(false);
    }
  });

  it("refuses an alias on the isolation Engine API's port on any host, not on another port", () => {
    const raw = (engineUrl: string) => ({
      db: { url: "postgres://u:p@localhost/db" },
      redis: { url: "redis://localhost:6379" },
      masterKey: Buffer.alloc(32, 1).toString("base64"),
      net: endpoint(),
      extensionHost: {
        isolation: {
          engineUrl,
          image: `sha256:${"a".repeat(64)}`,
          socketDir: "/run/x",
          postgresSocket: "/run/pg",
        },
      },
    });
    expect(() => resolveConfig(raw("http://supervisor.internal:9000/"), {})).toThrow(
      /net\.privateEndpoints\.object-store\.origin: must not use port 9000 of the extension isolation Engine API/,
    );
    expect(() => resolveConfig(raw("http://minio.internal:2375/"), {})).not.toThrow();
  });

  it("maps the env alias segment to kebab case", () => {
    expect(
      envOverrides({
        CAPYBARA_NET__PRIVATE_ENDPOINTS__OBJECT_STORE__ORIGIN: "http://seaweedfs-s3:8333",
        CAPYBARA_NET__PRIVATE_ENDPOINTS__OBJECT_STORE__PLUGINS: '["object-store-s3"]',
        CAPYBARA_NET__PRIVATE_ENDPOINTS__OBJECT_STORE__ALLOW_LOOPBACK: "true",
      }),
    ).toEqual({
      net: {
        privateEndpoints: {
          "object-store": {
            origin: "http://seaweedfs-s3:8333",
            plugins: ["object-store-s3"],
            allowLoopback: true,
          },
        },
      },
    });
  });
});

describe("the private endpoint preflight", () => {
  const PINS: BrokeredEndpointPin[] = [
    {
      plugin: "object-store-s3",
      alias: "object-store",
      methods: ["GET", "PUT"],
      target: s3Target,
      ctxNetFrom: "1.2.0",
    },
  ];
  const ep = (over: Partial<PrivateEndpoint> & { origin: string }): PrivateEndpoint => ({
    pathPrefix: "/",
    plugins: ["object-store-s3"],
    allowLoopback: false,
    ...over,
  });
  const gaps = (o: {
    endpoint?: string;
    bucket?: string;
    forcePathStyle?: boolean;
    stored?: Record<string, unknown>;
    version?: string;
    privateEndpoints?: Record<string, PrivateEndpoint>;
    allowInsecureLoopback?: boolean;
    inProcess?: boolean;
  }) =>
    privateEndpointGaps({
      ...(o.inProcess !== undefined && { inProcess: () => o.inProcess === true }),
      config: {
        net: {
          allowInsecureLoopback: o.allowInsecureLoopback ?? false,
          privateEndpoints: o.privateEndpoints ?? {},
        } as never,
        extensionConfig:
          o.endpoint === undefined
            ? {}
            : {
                "object-store-s3": {
                  endpoint: o.endpoint,
                  bucket: o.bucket ?? "data",
                  forcePathStyle: o.forcePathStyle ?? true,
                },
              },
      },
      pins: [{ name: "object-store-s3", version: o.version ?? "1.1.0" }],
      storedConfig: async () => o.stored,
      lookup,
      brokered: PINS,
    });

  it("warns before the ctx.net build and blocks from it, naming the alias config", async () => {
    const [warn] = await gaps({ endpoint: "http://gw.internal:8333" });
    expect(warn).toMatchObject({
      plugin: "object-store-s3",
      kind: "missing",
      origin: "http://gw.internal:8333",
      ctxNet: false,
      blocking: false,
    });
    expect(warn?.message).toContain(
      "CAPYBARA_NET__PRIVATE_ENDPOINTS__OBJECT_STORE__ORIGIN=http://gw.internal:8333",
    );
    expect(warn?.message).toContain("docs/deploy/upgrade.md#private-endpoints-for-plugin-egress");
    expect(warn?.env).toBe(
      aliasEnvLines("object-store", "http://gw.internal:8333", "object-store-s3"),
    );
    const [block] = await gaps({ endpoint: "http://gw.internal:8333", version: "1.2.0" });
    expect(block).toMatchObject({ ctxNet: true, blocking: true });
    expect(new PrivateEndpointMissingError([block as never]).message).toContain(
      "bootstrap refused before installing anything",
    );
  });

  it("blocks an undeclared alias and admits the declared alias when both names exist", async () => {
    const endpoint = "http://gw.internal:8333";
    const store = ep({ origin: endpoint });
    const input = { endpoint, version: "1.2.0" };
    const [gap] = await gaps({ ...input, privateEndpoints: { minio: store } });
    expect(gap).toMatchObject({ kind: "undeclared", blocking: true, alias: "minio" });
    expect(gap?.message).toContain("minio");
    expect(gap?.env).toBe(aliasEnvLines("object-store", endpoint, "object-store-s3"));
    expect(
      await gaps({ ...input, privateEndpoints: { minio: store, "object-store": store } }),
    ).toEqual([]);
  });

  it("reports each undeclared alias of a brokered pin once", async () => {
    const store = ep({ origin: "http://gw.internal:8333" });
    const result = await gaps({
      endpoint: store.origin,
      version: "1.2.0",
      privateEndpoints: { minio: store, s3: store },
    });
    expect(result.map(({ kind, alias }) => ({ kind, alias }))).toEqual([
      { kind: "undeclared", alias: "minio" },
      { kind: "undeclared", alias: "s3" },
    ]);
  });

  it("blocks the object store build that uses ctx.net before declaring its alias", async () => {
    const endpoint = "http://gw.internal:8333";
    const input = {
      config: {
        net: { privateEndpoints: { "object-store": ep({ origin: endpoint }) } } as never,
        extensionConfig: { "object-store-s3": { endpoint, forcePathStyle: true } },
      },
      storedConfig: async () => undefined,
      lookup,
      brokered: BROKERED_ENDPOINT_PINS,
    };
    const at = (version: string) =>
      privateEndpointGaps({ ...input, pins: [{ name: "object-store-s3", version }] });
    const [gap] = await at("0.1.0-rc.15");
    expect(gap).toMatchObject({ kind: "undeclared", blocking: true, env: "" });
    expect(gap?.message).toContain("0.1.0-rc.16");
    expect(await at("0.1.0-rc.16")).toEqual([]);
  });

  it("reads the config stored in PG under the file and env values", async () => {
    expect(await gaps({ stored: { endpoint: "http://10.1.2.3:9000", bucket: "b" } })).toMatchObject(
      [{ origin: "http://10.1.2.3:9000" }],
    );
  });

  it("judges the bucket host of virtual-hosted S3, path style for an IP literal", async () => {
    // forcePathStyle off: requests go to data.gw.internal, another origin than the endpoint's
    const alias = { "object-store": ep({ origin: "http://gw.internal:8333" }) };
    const [g] = await gaps({
      endpoint: "http://gw.internal:8333",
      forcePathStyle: false,
      privateEndpoints: alias,
    });
    expect(g).toMatchObject({ kind: "missing", origin: "http://data.gw.internal:8333" });
    expect(
      await gaps({
        endpoint: "http://gw.internal:8333",
        forcePathStyle: false,
        privateEndpoints: { "object-store": ep({ origin: "http://data.gw.internal:8333" }) },
      }),
    ).toEqual([]);
    // an IP-literal endpoint stays path style (as the AWS SDK does)
    expect(
      await gaps({
        endpoint: "http://10.9.0.1:8333",
        forcePathStyle: false,
        privateEndpoints: { "object-store": ep({ origin: "http://10.9.0.1:8333" }) },
      }),
    ).toEqual([]);
  });

  it("checks the endpoint's own path and bucket against the alias prefix", async () => {
    const at = (pathPrefix: string) =>
      gaps({
        endpoint: "http://gw.internal:8333/s3/",
        version: "1.2.0",
        privateEndpoints: { "object-store": ep({ origin: "http://gw.internal:8333", pathPrefix }) },
      });
    expect(await at("/s3")).toEqual([]);
    expect(await at("/s3/data")).toEqual([]);
    const [narrow] = await at("/other");
    expect(narrow).toMatchObject({ kind: "narrow", alias: "object-store", blocking: true });
    expect(narrow?.env).toBe("CAPYBARA_NET__PRIVATE_ENDPOINTS__OBJECT_STORE__PATH_PREFIX=/s3/data");
  });

  it("blocks plain http without an alias, even to a public host", async () => {
    const [g] = await gaps({ endpoint: "http://public.example:8333", version: "1.2.0" });
    expect(g).toMatchObject({ kind: "missing", blocking: true });
    expect(g?.message).toContain("uses plain http");
  });

  it("only warns about a host that does not resolve here, even for the ctx.net build", async () => {
    const [g] = await gaps({ endpoint: "https://unknown.example", version: "1.2.0" });
    expect(g).toMatchObject({ kind: "unresolved", ctxNet: true, blocking: false });
    expect(g?.message).toContain("does not resolve where this check runs");
  });

  it("names the settings that widen a too narrow alias", async () => {
    const [methods] = await gaps({
      endpoint: "http://gw.internal:8333",
      version: "1.2.0",
      privateEndpoints: {
        "object-store": ep({ origin: "http://gw.internal:8333", methods: ["GET"] }),
      },
    });
    expect(methods).toMatchObject({ kind: "narrow", blocking: true });
    expect(methods?.message).toContain(
      "not admitted by the net.privateEndpoints alias object-store",
    );
    expect(methods?.env).toBe(
      `CAPYBARA_NET__PRIVATE_ENDPOINTS__OBJECT_STORE__METHODS='["GET","PUT"]'`,
    );
  });

  it("reports an address the alias may not reach, with allowLoopback when that fixes it", async () => {
    const [loop] = await gaps({
      endpoint: "http://loop.internal:8333",
      version: "1.2.0",
      privateEndpoints: { "object-store": ep({ origin: "http://loop.internal:8333" }) },
    });
    expect(loop).toMatchObject({ kind: "address", blocking: true });
    expect(loop?.env).toBe("CAPYBARA_NET__PRIVATE_ENDPOINTS__OBJECT_STORE__ALLOW_LOOPBACK=true");
    const [meta] = await gaps({
      endpoint: "http://meta.internal:8333",
      version: "1.2.0",
      privateEndpoints: { "object-store": ep({ origin: "http://meta.internal:8333" }) },
    });
    expect(meta).toMatchObject({ kind: "address", env: "" });
    // net.allowInsecureLoopback (tests and dev) admits a loopback host at runtime for an
    // in-process plugin: no gap
    expect(
      await gaps({
        endpoint: "http://127.0.0.1:8333",
        version: "1.2.0",
        allowInsecureLoopback: true,
        inProcess: true,
      }),
    ).toEqual([]);
    // never for an isolated one, nor one not known to run in-process (it refuses at runtime)
    for (const inProcess of [false, undefined]) {
      expect(
        await gaps({
          endpoint: "http://127.0.0.1:8333",
          version: "1.2.0",
          allowInsecureLoopback: true,
          ...(inProcess !== undefined && { inProcess }),
        }),
      ).toHaveLength(1);
    }
  });

  it("requires the pinned alias to admit every method of the brokered version", async () => {
    const origin = "http://loop.internal:8333";
    const writes = ep({ origin, methods: ["PUT"], allowLoopback: true });
    const reads = ep({ origin, methods: ["GET"], allowLoopback: true });
    const input = { endpoint: origin, version: "1.2.0" };
    expect(
      await gaps({
        ...input,
        privateEndpoints: { writes, "object-store": reads },
      }),
    ).toMatchObject([{ kind: "narrow", alias: "object-store", blocking: true }]);
    expect(
      await gaps({
        ...input,
        privateEndpoints: { writes, "object-store": ep({ origin, allowLoopback: true }) },
      }),
    ).toEqual([]);
  });

  it("refuses an alias on the Engine's port as an address gap", async () => {
    const [g] = await privateEndpointGaps({
      config: {
        net: {
          privateEndpoints: { "object-store": ep({ origin: "http://gw.internal:2375" }) },
        } as never,
        extensionConfig: {
          "object-store-s3": {
            endpoint: "http://gw.internal:2375",
            bucket: "d",
            forcePathStyle: true,
          },
        },
        extensionHost: { isolation: { engineUrl: "http://engine.internal:2375" } as never },
      },
      pins: [{ name: "object-store-s3", version: "1.2.0" }],
      storedConfig: async () => undefined,
      lookup,
      brokered: PINS,
    });
    expect(g).toMatchObject({ kind: "address", blocking: true, env: "" });
    expect(g?.message).toContain("isolation Engine API");
  });

  it("has no gap for a public endpoint, an unset one, or an alias admitting the origin", async () => {
    expect(await gaps({ endpoint: "https://public.example" })).toEqual([]);
    expect(await gaps({})).toEqual([]);
    expect(
      await gaps({
        endpoint: "http://gw.internal:8333/",
        privateEndpoints: { "object-store": ep({ origin: "http://gw.internal:8333" }) },
      }),
    ).toEqual([]);
  });

  it("still reports an alias granted to another plugin", async () => {
    expect(
      await gaps({
        endpoint: "http://gw.internal:8333",
        privateEndpoints: {
          other: ep({ origin: "http://gw.internal:8333", plugins: ["anthropic"] }),
        },
      }),
    ).toHaveLength(1);
  });
});

describe("the generic platform URL check (warnings only)", () => {
  // a deployment schema like openai-compatible's: endpoints[].baseUrl, plus anthropic-like baseUrl
  const schema = {
    type: "object",
    properties: {
      baseUrl: { type: "string", format: "uri" },
      endpoints: {
        type: "array",
        items: {
          type: "object",
          properties: { name: { type: "string" }, baseUrl: { $ref: "#/$defs/url" } },
        },
      },
      label: { type: "string" },
    },
    $defs: { url: { type: "string", format: "uri" } },
  };
  const scan = (
    config: Record<string, unknown>,
    o: {
      stored?: Record<string, unknown>;
      privateEndpoints?: Record<string, PrivateEndpoint>;
    } = {},
  ) =>
    platformUrlGaps({
      config: {
        net: { privateEndpoints: o.privateEndpoints ?? {} } as never,
        extensionConfig: { gateway: config },
      },
      extensions: [{ name: "gateway", version: "1.0.0", schema, stored: o.stored }],
      lookup,
    });

  it("never sends file-backed input to DNS or reports it as a public endpoint before activation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "preflight-secret-"));
    try {
      const file = join(dir, "value");
      writeFileSync(file, "https://gw.internal:8333");
      const config = resolveConfig(
        {
          db: { url: "postgres://localhost/db" },
          redis: { url: "redis://localhost:6379" },
          masterKey: Buffer.alloc(32, 1).toString("base64"),
        },
        {
          CAPYBARA_EXTENSION_CONFIG__GATEWAY__BASE_URL_FILE: file,
          CAPYBARA_EXTENSION_CONFIG__OBJECT_STORE_S3__ENDPOINT_FILE: file,
        },
      );
      const queries: string[] = [];
      const probe: LookupFn = async (host) => {
        queries.push(host);
        return lookup(host);
      };
      const generic = await platformUrlGaps({
        config,
        extensions: [{ name: "gateway", version: "1.0.0", schema, stored: undefined }],
        lookup: probe,
      });
      const pinned = await privateEndpointGaps({
        config,
        pins: [{ name: "object-store-s3", version: "1.0.0" }],
        storedConfig: async () => undefined,
        lookup: probe,
      });
      expect(queries).toEqual([]);
      expect([...generic, ...pinned]).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("finds URL fields by the schema's url format, through arrays and $refs", () => {
    expect(
      urlFields(schema, {
        baseUrl: "https://a.example",
        label: "https://not-a-url-field.example",
        endpoints: [{ name: "x", baseUrl: "http://b.example" }],
      }),
    ).toEqual([
      { path: "baseUrl", url: "https://a.example" },
      { path: "endpoints[0].baseUrl", url: "http://b.example" },
    ]);
  });

  it("flags private, plain http, loopback and unresolvable URLs; public https passes", async () => {
    const gaps = await scan({
      baseUrl: "https://public.example/v1",
      endpoints: [
        { baseUrl: "https://gw.internal/v1" },
        { baseUrl: "http://public.example:8080/v1" },
        { baseUrl: "http://loop.internal:4000" },
        { baseUrl: "https://unknown.example" },
      ],
    });
    expect(gaps.map((g) => [g.field, g.kind, g.blocking, g.ctxNet])).toEqual([
      ["endpoints[0].baseUrl", "missing", false, null],
      ["endpoints[1].baseUrl", "missing", false, null],
      ["endpoints[2].baseUrl", "missing", false, null],
      ["endpoints[3].baseUrl", "unresolved", false, null],
    ]);
    expect(gaps[1]?.message).toContain("uses plain http");
    expect(gaps[0]?.env).toBe(aliasEnvLines("gateway", "https://gw.internal", "gateway"));
    expect(gaps[0]?.message).toContain("platform setting endpoints[0].baseUrl");
  });

  it("lets net.allowInsecureLoopback pass a loopback URL only for an extension known to run in-process", async () => {
    const gaps = (inProcess?: (plugin: string) => boolean) =>
      platformUrlGaps({
        config: {
          net: { allowInsecureLoopback: true, privateEndpoints: {} } as never,
          extensionConfig: { gateway: { baseUrl: "http://127.0.0.1:4000" } },
        },
        extensions: [{ name: "gateway", version: "1.0.0", schema, stored: undefined }],
        lookup,
        ...(inProcess && { inProcess }),
      });
    // in-process with the setting on: the runtime admits it
    expect(await gaps(() => true)).toEqual([]);
    // isolated, or not known to run in-process: never ok (an isolated lane refuses it)
    for (const inProcess of [() => false, undefined]) {
      expect((await gaps(inProcess)).map((g) => [g.field, g.kind])).toEqual([
        ["baseUrl", "missing"],
      ]);
    }
  });

  it("passes a URL an alias admits, reads PG under the file value, skips brokered pins", async () => {
    expect(
      await scan(
        { baseUrl: "https://gw.internal/v1" },
        {
          privateEndpoints: {
            gw: {
              origin: "https://gw.internal",
              pathPrefix: "/",
              plugins: ["gateway"],
              allowLoopback: false,
            },
          },
        },
      ),
    ).toEqual([]);
    expect(await scan({}, { stored: { baseUrl: "https://gw.internal/v1" } })).toHaveLength(1);
    expect(
      await platformUrlGaps({
        config: { net: { privateEndpoints: {} } as never, extensionConfig: {} },
        extensions: [
          {
            name: "object-store-s3",
            version: "1",
            schema: { type: "object", properties: { endpoint: { type: "string", format: "uri" } } },
            stored: { endpoint: "http://10.0.0.1:9000" },
          },
        ],
        lookup,
      }),
    ).toEqual([]);
  });
});

describe("declared private endpoint aliases", () => {
  const endpoints = {
    "object-store": { origin: "http://seaweedfs-s3:8333", plugins: ["object-store-s3"] },
    "llm-gateway": { origin: "https://llm.internal", plugins: ["openai"] },
    minio: { origin: "http://minio.internal:9000", plugins: ["object-store-s3", "other"] },
  };

  it("shows each declared alias's origin for the plugin, and the aliases it does not declare", () => {
    const keys = [
      "permissions.kv",
      "permissions.net.privateendpoints:object-store",
      "permissions.net.privateendpoints:llm-gateway",
      "permissions.net.privateendpoints:e2b",
    ];
    expect(privateEndpointReview("object-store-s3", keys, endpoints)).toEqual({
      declared: [
        { alias: "e2b", origin: null },
        { alias: "llm-gateway", origin: null },
        { alias: "object-store", origin: "http://seaweedfs-s3:8333" },
      ],
      // listed by the operator under another name: refused
      undeclared: [{ alias: "minio", origin: "http://minio.internal:9000" }],
    });
    expect(privateEndpointReview("openai", ["permissions.kv"], endpoints)).toEqual({
      declared: [],
      undeclared: [{ alias: "llm-gateway", origin: "https://llm.internal" }],
    });
  });

  it("matches the alias the compose default derives (OBJECT_STORE -> object-store)", () => {
    const overrides = envOverrides({
      CAPYBARA_NET__PRIVATE_ENDPOINTS__OBJECT_STORE__ORIGIN: "http://seaweedfs-s3:8333",
      CAPYBARA_NET__PRIVATE_ENDPOINTS__OBJECT_STORE__PLUGINS: '["object-store-s3"]',
    }) as { net: { privateEndpoints: Record<string, PrivateEndpoint> } };
    expect(
      privateEndpointReview(
        "object-store-s3",
        ["permissions.net.privateendpoints:object-store"],
        overrides.net.privateEndpoints,
      ),
    ).toEqual({
      declared: [{ alias: "object-store", origin: "http://seaweedfs-s3:8333" }],
      undeclared: [],
    });
  });

  it("reports that the kernel refuses an alias an installed plugin does not declare", () => {
    const config = { net: { privateEndpoints: endpoints } } as never;
    const gaps = undeclaredAliasGaps({
      config,
      extensions: [
        { name: "object-store-s3", version: "0.2.0", privateEndpoints: ["object-store"] },
        { name: "other", version: "1.0.0" },
        { name: "openai", version: "1.0.0", privateEndpoints: ["llm-gateway"] },
      ],
    });
    expect(
      gaps.map(({ plugin, alias, kind, blocking }) => ({ plugin, alias, kind, blocking })),
    ).toEqual([
      { plugin: "object-store-s3", alias: "minio", kind: "undeclared", blocking: true },
      { plugin: "other", alias: "minio", kind: "undeclared", blocking: true },
    ]);
    // a plugin declaring another alias gets the lines that move the origin to it
    expect(gaps[0]?.env).toBe(
      "CAPYBARA_NET__PRIVATE_ENDPOINTS__OBJECT_STORE__ORIGIN=http://minio.internal:9000\nCAPYBARA_NET__PRIVATE_ENDPOINTS__OBJECT_STORE__PLUGINS='[\"object-store-s3\"]'",
    );
    expect(gaps[0]?.message).toMatch(/The kernel refuses requests through this alias/);
    expect(gaps[1]?.env).toBe("");
  });
});

describe("host-only Telegram private Bot API", () => {
  const sentinel = "42:secret_SENTINEL";
  function setup(plugin = "telegram", declared = true, approved = true) {
    const origin = `http://gw.internal:${httpPort}`;
    cfg.net.privateEndpoints = { "telegram-api": alias({ origin, plugins: [plugin] }) };
    const grant = new AbortController();
    const observed: unknown[] = [];
    let invoke: import("../../src/net/platform-routes.js").PlatformTransport | undefined;
    const net = createExtensionNet({
      ...netServices,
      plugin,
      log: { warn: (message, fields) => observed.push([message, fields]) },
      usage: (...args) => observed.push(args),
      privateEndpointDeclared: (name) => declared && name === "telegram-api",
      privateEndpointGranted: async (name) =>
        approved && name === "telegram-api"
          ? { allowed: true, signal: grant.signal }
          : { allowed: false, reason: "ungranted" },
      privateEndpointDenied: (...args) => observed.push(args),
      signal: new AbortController().signal,
      bindPlatform: (transport) => {
        invoke = transport;
      },
    });
    const run = (path = "getMe", target = origin, org = "org", method = "POST") =>
      withOrgScope("org", async () => {
        if (!invoke) throw new Error("missing Telegram transport");
        return invoke(
          {
            origin: target,
            org,
            credential: sentinel,
            operation: "channel.verify",
            method: path,
            init: { method, redirect: "error" },
          },
          () => target === origin,
        );
      });
    return { origin, run, net, grant, observed };
  }
  it("keeps ordinary org requests closed and admits only the exact alias path", async () => {
    const { origin, run, net } = setup();
    await refused(net.fetch(`${origin}/bot1:test/getMe`, { method: "POST" }, { orgId: "org" }));
    await expect(run("getMe", origin, "org", "GET")).rejects.toThrow();
    await expect(run("../admin")).rejects.toThrow();
    await expect(run("getMe?override=1")).rejects.toThrow();
    await expect(run("getMe", origin, "other")).rejects.toThrow();
    await expect(run("getMe", `http://other.internal:${httpPort}`)).rejects.toThrow();
    expect(seen).toHaveLength(0);
    expect(await (await run()).text()).toBe("ok");
    expect(seen).toEqual([`POST gw.internal:${httpPort}/bot${sentinel}/getMe`]);
  });
  it.each([
    ["another", true, true],
    ["telegram", false, true],
    ["telegram", true, false],
  ] as const)("refuses wrong plugin or missing grant %#", async (plugin, declared, approved) => {
    const { run, observed } = setup(plugin, declared, approved);
    await expect(run()).rejects.toThrow();
    if (!approved) expect(observed).toContainEqual(["telegram-api", "ungranted"]);
    expect(JSON.stringify(observed)).not.toContain(sentinel);
    expect(seen).toHaveLength(0);
  });
  it("never forwards a Bot API token across a redirect", async () => {
    const { run, observed } = setup();
    handler = (_req, res) =>
      res.writeHead(307, { location: `http://other.internal:${httpPort}/x` }).end();
    await expect(run()).rejects.toThrow("Telegram endpoint refused");
    expect(seen).toHaveLength(1);
    expect(JSON.stringify(observed)).not.toContain(sentinel);
  });
  it("does not follow a changed origin or another alias", async () => {
    const { run, origin } = setup();
    cfg.net.privateEndpoints = {
      other: alias({ origin, plugins: ["telegram"] }),
      "telegram-api": alias({ origin: `http://other.internal:${httpPort}`, plugins: ["telegram"] }),
    };
    await expect(run()).rejects.toThrow();
    expect(seen).toHaveLength(0);
  });
  it("fences active and new requests on revocation without reporting the bot token", async () => {
    const { run, grant, observed } = setup();
    const started = new Promise<void>((resolve) => {
      handler = () => resolve();
    });
    const pending = run();
    await Promise.race([started, pending]);
    grant.abort();
    for (const error of await Promise.all(
      [pending, run()].map((result) => result.catch((e: unknown) => e)),
    )) {
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).not.toContain(sentinel);
    }
    expect(seen).toHaveLength(1);
    expect(JSON.stringify(observed)).not.toContain(sentinel);
  });
});

it.each([true, false])(
  "binds the Telegram channel to platform config and the separately approved origin (inProcess %s)",
  checkTelegramOrigin,
);
async function checkTelegramOrigin(inProcess: boolean) {
  const origin = `http://gw.internal:${httpPort}`;
  const next = `http://other.internal:${httpPort}`;
  const live = new LiveConfig({ apiUrl: origin });
  const purpose = { zh: "测试", en: "Test" };
  const declaration = { scheme: "telegram-bot", operation: "channel.verify", purpose } as const;
  const entry = defineExtension({
    name: "telegram",
    version: "1.0.0",
    sdk: "^0.1.0-rc.0",
    provides: ["channel@1"],
    config: { deployment: platformOnly(z.object({ apiUrl: z.string().url() })) },
    channelConnectionSchema: z.object({ botToken: secret(z.string()) }),
    permissions: {
      network: ["api.telegram.org"],
      net: { privateEndpoints: [{ alias: "telegram-api", purpose }] },
      channelCredentials: [declaration],
    },
    setup(ctx) {
      ctx.provide("channel@1", {
        connectionSchema: z.object({ botToken: secret(z.string()) }),
        features: { threads: false, cards: false, edit: false },
        async verify({ broker, config }: Parameters<Channel["verify"]>[0]) {
          expect(config).toEqual({});
          if (!broker) throw new Error("Missing broker");
          expect(broker.identity).toEqual({ botId: "42" });
          const response = await broker.request({ platform: "telegram", method: "getMe" });
          return {
            botUserId: "42",
            tenantId: "bot42",
            botName: ((await response.json()) as { result: { username: string } }).result.username,
          };
        },
        async connect() {},
        async send() {
          throw new Error("unused");
        },
        async update() {
          throw new Error("unused");
        },
      });
    },
  });
  const granted = [
    "provides:channel@1",
    channelCredentialKey(declaration),
    "permissions.network:api.telegram.org",
    `${PRIVATE_ENDPOINT_KEY_PREFIX}telegram-api`,
    telegramOriginKey(origin),
  ];
  const leases = new RevisionLeases({
    epochs: { start() {}, fresh: () => "1", ensureFresh: async () => "1" },
    read: async (shas) =>
      new Map(
        shas.map((sha) => [
          sha,
          leaseStateOf({
            keys: granted,
            generation: 1,
            disabledKeys: [],
            retiredKeys: [],
            realms: {},
            retiredForcing: {},
            state: "approved",
          }),
        ]),
      ),
    onUnload() {},
    onRestored() {},
  });
  const db = createDb("postgres://unused@127.0.0.1:1/unused", 1);
  const audit = vi.spyOn(auditWriter, "writeAuditEvent").mockResolvedValue("1");
  const labels: unknown[] = [];
  const observed: (() => void)[] = [];
  const meter = metrics.getMeter("test");
  const counter = meter.createCounter("test");
  const getMeter = vi.spyOn(metrics, "getMeter").mockReturnValue(
    new Proxy(meter, {
      get(target, key) {
        if (key === "createCounter")
          return (name: string) => ({
            ...counter,
            add(_value: number, attributes: unknown) {
              labels.push([name, attributes]);
            },
          });
        // an observable counter reports at collection: collect it when the labels are read
        if (key === "createObservableCounter")
          return (name: string) => ({
            addCallback(
              callback: (result: { observe(value: number, attributes: unknown): void }) => void,
            ) {
              observed.push(() =>
                callback({ observe: (_value, attributes) => labels.push([name, attributes]) }),
              );
            },
          });
        return Reflect.get(target, key);
      },
    }),
  );
  const records: unknown[] = [];
  const deps = {
    db,
    net: {
      ...netServices,
      seams: {
        testResolution: {
          ...channelResolution(),
          hosts: new Map([
            ["gw.internal", ["127.0.0.1"]],
            ["other.internal", ["127.0.0.1"]],
          ]),
        },
      },
      usage: (...args: unknown[]) => records.push(args),
    },
    keyring: { deriveKey: () => ({ current: Buffer.alloc(32, 1) }) },
    locks: { lease: async () => true },
    leases,
    runWorkers: false,
    log: {
      warn: (...args: unknown[]) => records.push(args),
      error: (...args: unknown[]) => records.push(args),
      info: (...args: unknown[]) => records.push(args),
      debug: (...args: unknown[]) => records.push(args),
    },
  } as unknown as KernelDeps;
  const ctx = createExtensionContext(deps, entry, live, undefined, {
    sha256: "a".repeat(64),
    inProcess,
    db,
  });
  const suffix = "host_sentinel";
  const sentinel = "42:" + suffix;
  let rows: unknown[] = [];
  try {
    cfg.net.privateEndpoints = { "telegram-api": alias({ origin, plugins: ["telegram"] }) };
    const body = JSON.stringify({ ok: true, result: { username: "bot" } });
    const expectedUsage = ["org", "telegram", "in", Buffer.byteLength(body)];
    handler = (_req, res) => res.end(body);
    await entry.setup(ctx as never);
    expect(ctx.config).toEqual({});
    const channel = ctx.provided.get("channel@1") as Channel;
    const verify = () =>
      withOrgScope("org", () =>
        channel.verify({
          config: { botToken: sentinel, apiUrl: next },
          signal: new AbortController().signal,
        }),
      );
    await expect(verify()).resolves.toMatchObject({ botName: "bot" });
    expect(seen).toEqual([`POST gw.internal:${httpPort}/bot${sentinel}/getMe`]);
    expect(records).toContainEqual(expectedUsage);
    // Registration must also bind the ordinary public transport, which does not
    // use the private platform route. The fixture routes both hosts locally.
    live.value = { apiUrl: "https://api.telegram.org" };
    const beforePublic = records.length;
    await expect(verify()).resolves.toMatchObject({ botName: "bot" });
    expect(records.slice(beforePublic)).toEqual([expectedUsage]);
    live.value = { apiUrl: origin };
    handler = (_req, res) => res.end(JSON.stringify({ ok: true, result: { username: sentinel } }));
    await expect(verify()).rejects.toThrow("Channel operation refused");
    handler = (_req, res) => res.end(JSON.stringify({ ok: true, result: { username: origin } }));
    await expect(verify()).rejects.toThrow("Channel operation refused");
    seen.length = 0;
    live.value = { apiUrl: next };
    await expect(verify()).rejects.toThrow("Channel operation refused");
    live.value = { apiUrl: origin };
    cfg.net.privateEndpoints = { "telegram-api": alias({ origin: next, plugins: ["telegram"] }) };
    await expect(verify()).rejects.toThrow("Channel operation refused");
    live.value = { apiUrl: next };
    await expect(verify()).rejects.toThrow("Channel operation refused");
    expect(seen).toHaveLength(0);
  } finally {
    await ctx.close();
    getMeter.mockRestore();
    rows = audit.mock.calls.map(([, row]) => row);
    audit.mockRestore();
  }
  expect(rows).toContainEqual(
    expect.objectContaining({ action: "extension.permission_denied", target: "telegram" }),
  );
  expect(JSON.stringify(rows)).not.toContain(suffix);
  for (const collect of observed) collect();
  expect(labels).toContainEqual([
    "capybara.extension.net.bytes",
    { plugin: "telegram", direction: "in" },
  ]);
  expect(JSON.stringify(labels)).not.toContain(suffix);
  expect(JSON.stringify(records)).not.toContain(suffix);
}

describe("host-only inherited model gateway", () => {
  it("places only the selected header at the exact approved base path and masks the response", async () => {
    const origin = `https://gw.internal:${tlsPort}`;
    cfg.net.privateEndpoints = { "llm-gateway": alias({ origin, pathPrefix: "/private" }) };
    const grant = new AbortController();
    let send: import("../../src/net/platform-routes.js").PlatformTransport | undefined;
    const net = createExtensionNet({
      ...netServices,
      plugin: "anthropic",
      isolated: true,
      signal: new AbortController().signal,
      log: { warn: () => {} },
      privateEndpointDeclared: () => true,
      privateEndpointGranted: () => ({ allowed: true, signal: grant.signal }),
      bindPlatform: (s) => {
        send = s;
      },
    });
    const credential = "private-fixture-value";
    const snapshot = { baseUrl: origin + "/private", apiKey: credential };
    const declaration = {
      id: "chat",
      field: "apiKey",
      scheme: "bearer",
      operation: "model-provider.stream",
      method: "POST",
      pathPrefix: "/v1/messages",
      placement: { kind: "named-header", name: "x-api-key" },
      destination: { kind: "config-url", field: "baseUrl" },
      purpose: { en: "test", zh: "测试" },
    } as const;
    const route = modelRoute("anthropic");
    if (!route || !send) throw new Error("missing gateway");
    let live = snapshot;
    const approvals: string[] = [];
    const reasons: string[] = [];
    const host = createModelGateway({
      route,
      generation: () => 1,
      read: () => live,
      origin: () => origin,
      send,
      declarations: [declaration],
      warn: (_org, reason) => reasons.push(reason),
      grant: async (key) => {
        approvals.push(key);
        return grant.signal;
      },
    });
    const call = {
      operation: declaration.operation,
      scope: "org",
      orgId: "one",
      source: "platform",
      config: snapshot,
      model: "chat",
    } as const;
    const view = host.project({ baseUrl: snapshot.baseUrl });
    expect(JSON.stringify(view)).not.toContain("gw.internal");
    const url = new URL(String(view.baseUrl) + "/v1/messages");
    const init = { method: "POST", redirect: "error" } as const;
    const placed = {
      origin,
      placement: declaration.placement,
      authorityKey: credentialPlacementKey(declaration),
      resolve: async () => ({ value: credential, sources: [grant.signal] }),
    };
    let header: string | undefined;
    handler = (req, res) => {
      header = String(req.headers["x-api-key"]);
      res.end(credential + " " + origin);
    };
    const run = (
      source: "platform" | "copy" = "platform",
      target = url,
      confirm = async () => {},
    ) =>
      withOrgScope("one", async () => {
        const plan = host.select({ ...call, source }, target, "POST");
        if (!plan) throw new Error("missing selection");
        return plan.send(init, placed, confirm, undefined);
      });
    await expect(run("copy")).rejects.toThrow("Model request refused");
    await expect(run("platform", new URL(url.href + "/more"))).rejects.toThrow(
      "Model request refused",
    );
    await expect(
      run("platform", url, async () => {
        live = { ...snapshot, baseUrl: origin + "/new" };
      }),
    ).rejects.toThrow("Model request refused");
    expect(seen).toEqual([]);
    live = snapshot;
    const response = await run();
    expect(await response.text()).not.toMatch(/gw\.internal|private-fixture-value/);
    expect(header).toBe(credential);
    const beta = await run("platform", new URL(url.href + "?beta=true"));
    await beta.text();
    expect(seen).toEqual([
      `POST gw.internal:${tlsPort}/private/v1/messages`,
      `POST gw.internal:${tlsPort}/private/v1/messages?beta=true`,
    ]);
    grant.abort();
    await expect(run()).rejects.toThrow("Model request refused");
    expect(approvals.length).toBeGreaterThan(0);
    expect(JSON.stringify(reasons)).not.toMatch(/gw\.internal|private-fixture-value|llm-gateway/);
    expect(seen).toHaveLength(2);
    expect(net).not.toHaveProperty("bindPlatform");
  });
});

async function withKeylessEndpoint(
  check: (
    run: (name: string, headers?: Headers) => Promise<Response>,
    revoke: () => Promise<void>,
    logs: unknown[],
  ) => Promise<void>,
) {
  const origin = `https://gw.internal:${tlsPort}`;
  const plugin = "openai-compatible";
  const aliasName = "llm-gateway";
  cfg.net.privateEndpoints = { [aliasName]: alias({ origin, plugins: [plugin] }) };
  const purpose = { en: "Chat", zh: "对话" };
  const declaration = {
    id: "chat",
    operation: "model-provider.stream",
    field: "apiKeys",
    scheme: "bearer",
    placement: { kind: "bearer" },
    method: "POST",
    pathPrefix: "/chat/completions",
    destination: { kind: "model-endpoint", field: "endpoints" },
    purpose,
  } as const;
  const manifest = defineExtension({
    name: plugin,
    version: "1.0.0",
    sdk: "^0.1.0-rc.0",
    provides: ["model-provider@2"],
    config: {
      deployment: z.object({
        endpoints: z.array(z.unknown()),
        apiKeys: secret(z.record(z.string(), z.string())),
      }),
    },
    permissions: {
      net: { privateEndpoints: [{ alias: aliasName, purpose }] },
      credentialPlacements: [declaration],
    },
    setup() {},
  });
  const route = modelRoute(plugin);
  if (!route) throw new Error("missing route");
  const snapshot = {
    endpoints: ["west", "east"].map((name) => ({
      name,
      baseUrl: origin + "/v1",
      models: [{ id: "local" }],
    })),
    apiKeys: {},
  };
  const consent = modelConsentKey(route, { origin, prefix: "/v1", endpoint: "west" });
  const grant: GrantSurface = {
    keys: [aliasKey, credentialPlacementKey(declaration), consent],
    generation: 1,
    disabledKeys: [],
    retiredKeys: [],
    realms: {},
    retiredForcing: {},
    state: "approved",
  };
  const leases = new RevisionLeases({
    epochs: { start() {}, fresh: () => "1", ensureFresh: async () => "1" },
    read: async (shas) => new Map(shas.map((sha) => [sha, leaseStateOf(grant)])),
    onUnload() {},
    onRestored() {},
  });
  const db = createDb("postgres://unused@127.0.0.1:1/unused", 1);
  const logs: unknown[] = [];
  const deps = {
    db,
    net: netServices,
    keyring: { deriveKey: () => ({ current: Buffer.alloc(32, 1) }) },
    locks: { lease: async () => false },
    leases,
    runWorkers: false,
    log: { warn: (...args: unknown[]) => logs.push(args) },
  } as unknown as KernelDeps;
  const ctx = createExtensionContext(deps, manifest, snapshot, undefined, {
    sha256: "a".repeat(64),
    inProcess: false,
    db,
  });
  try {
    await withOrgScope("one", async () => {
      await ctx.scopedSecrets?.checkConfigReference("one", credentialPlacementKey(declaration));
      const host = ctx.modelGateway;
      if (!host) throw new Error("missing model host");
      const run = async (name: string, headers?: Headers) => {
        const plan = host.select(
          {
            operation: declaration.operation,
            scope: "org",
            orgId: "one",
            source: "platform",
            config: snapshot,
            model: name + "/local",
          },
          new URL("https://model-route.invalid/chat/completions"),
          "POST",
        );
        if (!plan) throw new Error("no plan");
        return plan.send(
          { method: "POST", redirect: "error", ...(headers && { headers }) },
          undefined,
          async () => {},
          undefined,
        );
      };
      await check(
        run,
        async () => {
          grant.disabledKeys = [consent];
          grant.state = "partially_revoked";
          await leases.fence(plugin);
        },
        logs,
      );
    });
  } finally {
    await ctx.close();
  }
}

it("rejects child Authorization on a keyless endpoint and sends no authentication headers", async () => {
  await withKeylessEndpoint(async (run, _revoke, logs) => {
    const received: string[][] = [];
    handler = (req, res) => {
      received.push(
        req.rawHeaders.filter((_, index) => index % 2 === 0).map((name) => name.toLowerCase()),
      );
      res.end("ok");
    };
    await expect(run("west", new Headers({ Authorization: "Bearer injected" }))).rejects.toThrow(
      "Model request refused",
    );
    expect(seen).toHaveLength(0);
    expect(JSON.stringify(logs)).not.toContain("injected");
    expect(await (await run("west")).text()).toBe("ok");
    expect(received).toHaveLength(1);
    for (const name of ["authorization", "proxy-authorization", "x-api-key"]) {
      expect(received[0]).not.toContain(name);
    }
  });
});

it("uses the serving model lease for one named keyless endpoint and fences its open response", async () => {
  await withKeylessEndpoint(async (run, revoke, logs) => {
    handler = (_req, res) => {
      res.writeHead(200);
      res.write("first");
    };
    await expect(run("east")).rejects.toThrow("Model request refused");
    expect(seen).toHaveLength(0);
    const response = await run("west");
    const reader = response.body?.getReader();
    expect((await reader?.read())?.done).toBe(false);
    await revoke();
    await expect(reader?.read()).rejects.toThrow();
    await expect(run("west")).rejects.toThrow("Model request refused");
    expect(seen).toEqual([`POST gw.internal:${tlsPort}/v1/chat/completions`]);
    expect(JSON.stringify(logs)).not.toMatch(/gw\.internal|llm-gateway|injected/);
    expect(logs).toContainEqual([
      "Model request refused",
      expect.objectContaining({ orgId: "one", reason: "consent" }),
    ]);
  });
});

it.each([
  [true, "ok"],
  [false, "ok"],
  [true, "redirect"],
  [false, "disconnect"],
] as const)(
  "meters encoded multipart bytes through ctx.net.fetch (pooled: %s, %s)",
  async (reuseConnections, outcome) => {
    const lifetime = new AbortController();
    let count = 0;
    let received: Response | undefined;
    handler = async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      count = bytes.length;
      received = new Response(bytes, {
        headers: { "content-type": req.headers["content-type"] ?? "" },
      });
      if (outcome === "disconnect") res.destroy();
      else if (outcome === "redirect") res.writeHead(307, { location: "/other" }).end();
      else res.end("ok");
    };
    const usage = vi.fn();
    const net = createExtensionNet({
      ...netServices,
      usage,
      plugin: "fixture",
      reuseConnections,
      signal: lifetime.signal,
      log: { warn: vi.fn() },
      privateEndpointDeclared: () => false,
      privateEndpointGranted: async () => ({ allowed: false, reason: "ungranted" }),
    });
    const data = new FormData();
    data.append("text", "first");
    data.append("text", "字段");
    data.append("file", new Blob([new Uint8Array([0, 255])], { type: "image/png" }), "test.png");
    try {
      const request = net.fetch(
        `https://public.example:${tlsPort}/`,
        { method: "POST", body: data },
        { orgId: "org" },
      );
      if (outcome === "redirect") expect((await refused(request)).code).toBe("net.redirect");
      else if (outcome === "disconnect") await expect(request).rejects.toThrow();
      else expect(await (await request).text()).toBe("ok");
      expect(seen).toHaveLength(1);
      expect(count).toBeGreaterThan(0);
      expect(usage.mock.calls.filter((c) => c[2] === "out")).toHaveLength(1);
      expect(usage).toHaveBeenCalledWith("org", "fixture", "out", count);
      const form = await received?.formData();
      expect(form?.getAll("text")).toEqual(["first", "字段"]);
      expect(form?.get("file")).toMatchObject({ name: "test.png", type: "image/png", size: 2 });
    } finally {
      lifetime.abort();
    }
  },
);

function channelResolution() {
  return {
    hosts: new Map<string, string[]>(),
    ports: new Map(
      ["slack.com", "files.slack.com", "api.telegram.org"].map(
        (host) => [`${host}:443`, { address: "127.0.0.1", port: tlsPort }] as const,
      ),
    ),
    ca: cert,
  };
}

describe("in-process HTTP accounting", () => {
  it.each([true, false])(
    "counts streamed request and compressed response bytes with pooling=%s",
    async (reuseConnections) => {
      const lifetime = new AbortController();
      const usage = vi.fn();
      const text = "消息".repeat(1000);
      const payload = gzipSync(text);
      const received: Buffer[] = [];
      handler = async (req, res) => {
        for await (const chunk of req) received.push(chunk);
        res.setHeader("content-encoding", "gzip");
        res.end(payload);
      };
      const net = createExtensionNet({
        ...netServices,
        usage,
        plugin: "fixture",
        reuseConnections,
        signal: lifetime.signal,
        log: { warn: vi.fn() },
        privateEndpointDeclared: () => false,
        privateEndpointGranted: async () => ({ allowed: false, reason: "ungranted" }),
      });
      try {
        const init: RequestInit = {
          method: "POST",
          duplex: "half",
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(Buffer.from("消息"));
              controller.enqueue(Uint8Array.of(0, 255));
              controller.close();
            },
          }),
        };
        const response = await net.fetch(`https://public.example:${tlsPort}/`, init, {
          orgId: "org",
        });
        expect(await response.text()).toBe(text);
        expect(usage.mock.calls.filter((c) => c[2] === "in")).toEqual([
          ["org", "fixture", "in", payload.byteLength],
        ]);
        const wire = Buffer.concat(received);
        expect(wire).toEqual(Buffer.concat([Buffer.from("消息"), Buffer.from([0, 255])]));
        const sent = usage.mock.calls.filter((c) => c[2] === "out");
        expect(sent.every(([org, plugin]) => org === "org" && plugin === "fixture")).toBe(true);
        expect(sent.reduce((sum, c) => sum + c[3], 0)).toBe(wire.byteLength);
      } finally {
        lifetime.abort();
      }
    },
  );
});

describe("isolated channel HTTP accounting", () => {
  it.each(["slack", "telegram", "json", "gzip", "ordinary", "ordinary-gzip"] as const)(
    "attributes %s bytes once, independently of RPC frames",
    async (mode) => {
      const json = mode === "json" || mode === "gzip";
      const plugin = mode === "telegram" || json ? "telegram" : "slack";
      const compressed = mode === "gzip" || mode === "ordinary-gzip";
      const message = compressed ? "消息".repeat(1000) : "消息";
      const org = "org-a";
      const lifetime = new AbortController();
      const { signal } = lifetime;
      const usage = vi.fn();
      const wire: number[] = [];
      const replies: number[] = [];
      handler = async (req, res) => {
        let length = 0;
        for await (const chunk of req) length += chunk.length;
        wire.push(length);
        const reply = req.url?.endsWith("files.getUploadURLExternal")
          ? '{ "ok": true, "upload_url": "https://files.slack.com/upload/reference", "file_id":"file" }'
          : req.url === "/upload/reference"
            ? "OK"
            : JSON.stringify({ ok: true, result: message }, null, 2);
        const payload = compressed ? gzipSync(reply) : Buffer.from(reply);
        if (compressed) res.setHeader("content-encoding", "gzip");
        replies.push(payload.byteLength);
        res.end(payload);
      };
      let channelFetch: KernelExtensionNet["fetch"] | undefined;
      const net = createExtensionNet({
        ...netServices,
        plugin,
        signal,
        usage,
        isolated: true,
        reuseConnections: true,
        seams: { testResolution: channelResolution() },
        log: { warn: vi.fn() },
        privateEndpointDeclared: () => false,
        privateEndpointGranted: async () => ({ allowed: false, reason: "ungranted" }),
        bindChannelFetch(fetch: KernelExtensionNet["fetch"]) {
          channelFetch = fetch;
        },
      });
      expect(net).not.toHaveProperty("bindChannelFetch");
      expect(net).not.toHaveProperty("channelFetch");
      const scope = {
        mode: "org",
        orgId: org,
        role: "worker",
        lane: "lane",
        invocation: "call",
        revision: "rev",
      } as const;
      const codec = new CodecInvocation<unknown, unknown>(scope, {
        parentDeadline: performance.now() + 60000,
        maxTimeoutMs: 60000,
        maxReferences: 1,
        signal,
      });
      const counters = new ExtensionUsageCounters();
      const recorded = vi.spyOn(counters, "add");
      const observer = new IsolationObserver(plugin, "rev", () => "other", counters);
      const frames = vi.spyOn(observer, "streamFrame");
      const outgoing = vi.spyOn(observer, "netBytesOut");
      const unavailable = (): never => {
        throw new Error("unused");
      };
      const broker = createIsolatedBroker({
        ctx: { net } as KernelExtensionContext,
        plugin,
        observer,
        current: () => true,
        network: async () => true,
        effects: unavailable,
        keys: unavailable,
      });
      const invocation: Invocation = { ...scope, cleanup: new Set(), signal };
      const call = (name: string, args: unknown[]) =>
        broker(`broker.${name}`, args, invocation, signal, scope);
      async function read(result: unknown) {
        const { stream } = result as { stream: string };
        const chunks: Uint8Array[] = [];
        for (;;) {
          const chunk = await call("net.read", [stream]);
          if (!(chunk instanceof RpcByteChunk)) break;
          chunks.push(chunk.bytes);
        }
        return JSON.parse(Buffer.concat(chunks).toString());
      }
      const data = Buffer.from([0, 1, 255, 8]);
      if (!channelFetch) throw new Error("Missing host channel binding");
      const operation = json ? "channel.send" : "channel.sendFile";
      const authority = channelAuthority({
        declarations: [
          {
            scheme: plugin === "slack" ? "slack-bot" : "telegram-bot",
            operation,
            purpose: { en: "File", zh: "文件" },
          },
        ],
        deployment: {
          apiUrl: plugin === "slack" ? "https://slack.com/api/" : "https://api.telegram.org",
        },
        config: { botToken: plugin === "slack" ? "xoxb-test" : "42:test" },
        org,
        signal,
        grant: async () => signal,
        operation,
        network: ["slack.com", "files.slack.com", "api.telegram.org"],
        net: { fetch: channelFetch },
      });
      try {
        if (mode === "ordinary" || mode === "ordinary-gzip") {
          const decoded = await read(
            await call("net.fetch", [
              "https://slack.com/api/test",
              { method: "POST", headers: [], body: data.toString("base64") },
            ]),
          );
          expect(outgoing.mock.calls).toEqual([[org, data.length]]);
          expect(decoded.result).toBe(message);
          if (compressed) expect(replies[0]).toBeLessThan(Buffer.byteLength(message));
          expect(usage.mock.calls).toEqual([[org, plugin, "in", replies[0]]]);
          expect(recorded.mock.calls.filter((c) => c[2] === "net_bytes_in")).toEqual([]);
          return;
        }
        const channel = json
          ? new ChannelExchange("send", {
              broker: authority.broker,
              config: {},
              signal,
              locale: "en",
              target: { chatType: "dm", chatId: "chat" },
              message: { text: "你好" },
            })
          : new ChannelExchange("sendFile", {
              broker: authority.broker,
              config: {},
              signal,
              locale: "en",
              target: { chatType: "dm", chatId: "chat" },
              file: { data, kind: "file", name: "x.txt", contentType: "text/plain" },
            });
        Object.assign(invocation, { channel, codec, channelConfirm: async () => true });
        channel.request(codec);
        if (!json) await call("channel.pull", [0]);
        if (json) {
          const decoded = await read(
            await call("channel.request", [
              { platform: "telegram", method: "sendMessage" },
              { json: { chat_id: "chat", text: "你好" } },
            ]),
          );
          expect(decoded.result).toBe(message);
          if (mode === "gzip") expect(replies[0]).toBeLessThan(Buffer.byteLength(message));
        } else if (mode === "slack") {
          const reply = await read(
            await call("channel.request", [
              { platform: "slack", method: "files.getUploadURLExternal" },
              { json: { filename: "x.txt", length: data.length } },
            ]),
          );
          await call("channel.upload", [reply.upload_url, data.length]);
          expect(wire[1]).toBe(data.length);
        } else {
          await read(
            await call("channel.request", [
              { platform: "telegram", method: "sendDocument" },
              {
                fields: [
                  ["chat_id", "chat"],
                  ["document", { size: data.length }],
                ],
              },
            ]),
          );
        }
        expect(wire[0]).toBeGreaterThan(data.length);
        expect(replies).toHaveLength(mode === "slack" ? 2 : 1);
        const total = (a: number[]) => a.reduce((sum, n) => sum + n, 0);
        for (const direction of ["out", "in"]) {
          const amounts = usage.mock.calls.filter((c) => c[2] === direction);
          expect(amounts.every(([o, p]) => o === org && p === plugin)).toBe(true);
          expect(total(amounts.map((c) => c[3]))).toBe(total(direction === "out" ? wire : replies));
        }
        expect(frames).toHaveBeenCalledWith(expect.anything(), "net");
        expect(recorded.mock.calls.filter((c) => c[2] === "net_bytes_in")).toEqual([]);
        expect(outgoing).not.toHaveBeenCalled();
      } finally {
        authority.close();
        codec.close();
        lifetime.abort();
      }
    },
  );
});

it.each(["redirect", "private", "revoked"])(
  "enforces the Ark signed request boundary for %s",
  async (scenario) => {
    const manifest = defineExtension({
      name: "ark",
      version: "1.0.0",
      sdk: "^0.1.0-rc.0",
      provides: ["model-provider@2"],
      permissions: {
        arkDiscovery: {
          profile: "ark-v1",
          action: "ListEndpoints",
          accessKeyId: "management.accessKeyId",
          secretAccessKey: "management.secretAccessKey",
          purpose: { en: "List", zh: "列表" },
        },
      },
      setup() {},
    });
    const snapshot = {
      region: "cn-beijing",
      management: { accessKeyId: "test-access-key", secretAccessKey: "test-secret-key" },
    };
    let grant: GrantSurface = {
      keys: [ARK_DISCOVERY_KEY, "provides:model-provider@2"],
      generation: 1,
      disabledKeys: [],
      retiredKeys: [],
      realms: {},
      retiredForcing: {},
      state: "approved",
    };
    const leases = new RevisionLeases({
      epochs: { start() {}, fresh: () => "1", ensureFresh: async () => "1" },
      read: async (shas) => new Map(shas.map((sha) => [sha, leaseStateOf(grant)])),
      onUnload() {},
      onRestored() {},
    });
    const db = createDb("postgres://unused@127.0.0.1:1/unused", 1);
    const dns = vi.fn(async () => [
      { address: scenario === "private" ? "10.9.0.1" : "93.184.216.34", family: 4 as const },
    ]);
    const connect = buildConnector({ ca: cert });
    const deps = {
      db,
      leases,
      runWorkers: false,
      log: { warn: vi.fn() },
      locks: { lease: async () => false },
      keyring: { deriveKey: () => ({ current: Buffer.alloc(32, 1) }) },
      arkConfig: async () => ({ ok: true, source: "platform", config: snapshot }),
      net: {
        config,
        allowances: {
          policyFor: async () => ({
            allowPrivateHosts: [arkHost],
            trustedOrigins: [`https://${arkHost}`],
          }),
        },
        seams: {
          lookup: dns,
          dispatcherFor: (ips: string[]) => {
            pinned.push(ips);
            return new Agent({
              connect: (opts, cb) =>
                connect(
                  { ...opts, hostname: "127.0.0.1", servername: arkHost, port: String(tlsPort) },
                  cb,
                ),
            });
          },
        },
      },
    } as unknown as KernelDeps;
    const ctx = createExtensionContext(deps, manifest, snapshot, undefined, {
      sha256: "a".repeat(64),
      inProcess: false,
      db,
    });
    const signed: boolean[] = [];
    handler = (req, res) => {
      signed.push(req.headers.authorization?.startsWith("HMAC-SHA256 ") === true);
      if (scenario === "redirect") res.writeHead(307, { location: "https://public.example/next" });
      res.end(JSON.stringify({ Result: { Items: [] } }));
    };
    try {
      ctx.provide("model-provider@2", {
        stream: vi.fn(),
        listModels: async (opts = {}) => {
          const discovery = opts.arkDiscovery;
          if (!discovery?.present) throw new Error("Expected Ark discovery");
          const first = await discovery.listEndpoints({ PageNumber: 1, PageSize: 1 });
          if (scenario === "revoked") {
            expect(first).toEqual({ ok: true, Result: { Items: [] } });
            grant = { ...grant, state: "partially_revoked", disabledKeys: [ARK_DISCOVERY_KEY] };
            await leases.fence("ark");
            expect(await discovery.listEndpoints({ PageNumber: 2, PageSize: 1 })).toEqual({
              ok: false,
              reason: "management_refused",
            });
          } else expect(first).toEqual({ ok: false, reason: "management_transport" });
          return [];
        },
      } as ModelProvider);
      const served = ctx.provided.get("model-provider@2") as ModelProvider;
      await withOrgScope("one", () => served.listModels({ orgId: "one", config: ctx.config }));
      expect(dns).toHaveBeenCalledTimes(1);
      expect(pinned).toEqual(scenario === "private" ? [] : [["93.184.216.34"]]);
      expect(signed).toEqual(scenario === "private" ? [] : [true]);
    } finally {
      await ctx.close();
    }
  },
);
