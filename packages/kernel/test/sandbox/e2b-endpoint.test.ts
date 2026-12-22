import { getEventListeners } from "node:events";
import { Agent } from "undici";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CloudKeyProbe } from "../../src/erasure/cloud-credential-retire.js";
import { E2bInventoryHost } from "../../src/erasure/e2b-inventory.js";
import type { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import type { LookupFn } from "../../src/net/public-address.js";
import { pinCredentials } from "../../src/sandbox/provider-transports/credentials.js";
import { e2bEndpointDigest } from "../../src/sandbox/provider-transports/e2b.js";
import {
  AGENT_DIGEST,
  agentFrame,
  agentResult,
} from "../../src/sandbox/provider-transports/e2b-agent.js";
import {
  E2bEndpoint,
  E2bEndpointError,
  type E2bPrivateDecision,
  e2bEndpointNet,
} from "../../src/sandbox/provider-transports/e2b-endpoint.js";

// The kernel-owned E2B sender (spec N7, F1 rulings): the endpoint pin, the wire check, no
// redirects, and device-e2b's live private-endpoint decision. No database and no E2B: the net is
// a fake (wire tests) or the real kernel net with fake DNS that never connects (grant tests).

const config = { apiUrl: "https://api.e2b.app", domain: "e2b.app", apiKey: "never-read" };
const pin = e2bEndpointDigest("https://api.e2b.app", "e2b.app");
const signal = new AbortController().signal;
const api = (over: object = {}) =>
  JSON.stringify({
    origin: "https://api.e2b.app",
    method: "GET",
    path: "/v2/sandboxes",
    headers: { "X-API-Key": "e2b_key" },
    query: { limit: "1" },
    ...over,
  });
const envd = (over: object = {}) =>
  JSON.stringify({
    origin: "https://49983-sb7.e2b.app",
    method: "POST",
    path: "/process.Process/Start",
    headers: {
      "X-Access-Token": "envd",
      Authorization: "Basic cm9vdDo=",
      "Content-Type": "application/connect+json",
    },
    query: {},
    body: { process: { cmd: "/opt/cap/supervisor" } },
    ...over,
  });

function fakeNet(response = () => new Response(JSON.stringify({ ok: 1 }), { status: 200 })) {
  return { fetch: vi.fn(async (_url: string, _init?: RequestInit) => response()) };
}

async function reason(p: Promise<unknown>) {
  const e = await p.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(E2bEndpointError);
  return (e as E2bEndpointError).reason;
}

describe("E2bEndpoint: the endpoint pin", () => {
  it("sends to the configured endpoint while it is the route's pin", async () => {
    const net = fakeNet(
      () =>
        new Response(JSON.stringify([{ sandboxID: "sb7" }]), {
          status: 200,
          headers: { "x-next-token": "page2" },
        }),
    );
    const endpoint = new E2bEndpoint({ config: async () => config, net });
    await expect(endpoint.sender(pin)(api(), signal)).resolves.toEqual({
      body: [{ sandboxID: "sb7" }],
      nextToken: "page2",
    });
    const [url, init] = net.fetch.mock.calls[0] ?? [];
    expect(url).toBe("https://api.e2b.app/v2/sandboxes?limit=1");
    expect(init).toMatchObject({
      method: "GET",
      redirect: "manual",
      headers: { "X-API-Key": "e2b_key" },
    });
  });

  it("refuses a changed apiUrl or domain, an invalid config and a malformed pin", async () => {
    for (const value of [
      { ...config, apiUrl: "https://api.other.example" },
      { ...config, domain: "other.example" },
      { ...config, apiUrl: "http://api.e2b.app" },
      { ...config, apiUrl: "https://api.e2b.app/v2" },
      undefined,
      {},
    ]) {
      const net = fakeNet();
      const endpoint = new E2bEndpoint({ config: async () => value, net });
      expect(await reason(endpoint.request(pin, api(), signal)), JSON.stringify(value)).toBe(
        "endpoint",
      );
      expect(net.fetch).not.toHaveBeenCalled();
    }
    const net = fakeNet();
    const endpoint = new E2bEndpoint({ config: async () => config, net });
    expect(await reason(endpoint.request(pin.subarray(1), api(), signal))).toBe("endpoint");
    expect(net.fetch).not.toHaveBeenCalled();
  });

  it("re-reads the config for every request, so a change makes the old route unreachable", async () => {
    let value: object = config;
    const net = fakeNet();
    const endpoint = new E2bEndpoint({ config: async () => value, net });
    const send = endpoint.sender(pin);
    await send(api(), signal);
    value = { ...config, apiUrl: "https://api.moved.example" };
    expect(await reason(send(api(), signal))).toBe("endpoint");
    expect(net.fetch).toHaveBeenCalledTimes(1);
  });
});

describe("E2bEndpoint: the wire check", () => {
  const endpoint = (net = fakeNet()) => ({
    net,
    e: new E2bEndpoint({ config: async () => config, net }),
  });

  it("refuses an off-pattern host and the key or a token sent to the wrong host", async () => {
    for (const request of [
      api({ origin: "https://evil.example" }),
      api({ origin: "https://api.e2b.app.evil.example" }),
      envd({ origin: "https://49983-sb7.e2b.app.evil.example" }),
      envd({ origin: "https://49983-SB7.e2b.app" }),
      envd({ origin: "https://49984-sb7.e2b.app" }),
      envd({ origin: "https://49983-sb7.e2b.app:8443" }),
      envd({ origin: "https://49983-a.b.e2b.app" }),
      envd({ origin: "http://49983-sb7.e2b.app" }),
      api({ headers: { "X-API-Key": "k", "X-Access-Token": "t" } }),
      api({ headers: { "X-API-Key": "k", Authorization: "Basic x" } }),
      api({ headers: {} }),
      envd({ headers: { "X-API-Key": "k", "Content-Type": "application/connect+json" } }),
      envd({
        headers: { "X-Access-Token": "t", "X-API-Key": "k", "Content-Type": "application/json" },
      }),
    ]) {
      const { net, e } = endpoint();
      expect(await reason(e.request(pin, request, signal)), request).toBe("wire");
      expect(net.fetch).not.toHaveBeenCalled();
    }
  });

  it("refuses a path that leaves its segments, an unknown header, method or content type", async () => {
    for (const request of [
      api({ path: "/v2/../admin" }),
      api({ path: "//evil.example/x" }),
      api({ path: "/v2/sandboxes?x=1" }),
      api({ path: "v2/sandboxes" }),
      api({ method: "PATCH" }),
      api({ headers: { "X-API-Key": "k", Cookie: "c" } }),
      api({ method: "POST", headers: { "X-API-Key": "k", "Content-Type": "text/plain" }, body: 1 }),
      api({ method: "POST", body: { a: 1 } }),
      api({ extra: 1 }),
      "not json",
    ]) {
      const { net, e } = endpoint();
      expect(await reason(e.request(pin, request, signal)), request).toBe("wire");
      expect(net.fetch).not.toHaveBeenCalled();
    }
  });

  it("caps every request at 15 s, whatever the caller's signal (#2343 ruling)", async () => {
    vi.useFakeTimers();
    try {
      let seen: AbortSignal | undefined;
      const net = {
        fetch: vi.fn(
          (_url: string, init?: RequestInit) =>
            new Promise<Response>((_resolve, reject) => {
              seen = init?.signal ?? undefined;
              seen?.addEventListener("abort", () => reject(seen?.reason), { once: true });
            }),
        ),
      };
      const e = new E2bEndpoint({ config: async () => config, net });
      const pending = e.request(pin, api(), new AbortController().signal).catch((err) => err);
      await vi.advanceTimersByTimeAsync(14_999);
      expect(seen?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(seen?.aborted).toBe(true);
      expect(await pending).toBeInstanceOf(Error);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never follows a redirect", async () => {
    const { e } = endpoint(
      fakeNet(
        () => new Response(null, { status: 307, headers: { location: "https://x.example" } }),
      ),
    );
    expect(await reason(e.request(pin, api(), signal))).toBe("redirect");
  });

  it("frames a Connect request and reads only the first message", async () => {
    const frame = (flags: number, message: object) => {
      const bytes = Buffer.from(JSON.stringify(message));
      const out = Buffer.alloc(5 + bytes.length);
      out.writeUInt8(flags, 0);
      out.writeUInt32BE(bytes.length, 1);
      bytes.copy(out, 5);
      return out;
    };
    const net = fakeNet(
      () =>
        new Response(
          Buffer.concat([frame(0, { event: { start: { pid: 7 } } }), frame(0, { more: 1 })]),
          { status: 200, headers: { "content-type": "application/connect+json" } },
        ),
    );
    const e = new E2bEndpoint({ config: async () => config, net });
    await expect(e.sender(pin)(envd(), signal)).resolves.toEqual({
      body: { event: { start: { pid: 7 } } },
    });
    const sent = (net.fetch.mock.calls[0]?.[1] as RequestInit | undefined)?.body as Uint8Array;
    expect(Buffer.from(sent).subarray(5).toString()).toBe(
      JSON.stringify({ process: { cmd: "/opt/cap/supervisor" } }),
    );
    expect(Buffer.from(sent).readUInt32BE(1)).toBe(sent.length - 5);
  });

  it("uploads one multipart file whose declared size matches", async () => {
    const file = { name: "file", filename: "a.txt", bytes: 3, data: "ok\n" };
    const upload = (body: unknown) =>
      envd({
        path: "/files",
        headers: { "X-Access-Token": "t", "Content-Type": "multipart/form-data" },
        query: { path: "/workspace/a.txt", username: "user" },
        body,
      });
    const net = fakeNet(() => new Response(JSON.stringify([{ path: "/workspace/a.txt" }])));
    const e = new E2bEndpoint({ config: async () => config, net });
    await e.sender(pin)(upload([file]), signal);
    const init = net.fetch.mock.calls[0]?.[1] as RequestInit;
    expect(init.body).toBeInstanceOf(FormData);
    expect(init.headers).toEqual({ "X-Access-Token": "t" });
    const binary = { ...file, encoding: "base64", data: "AP8=", bytes: 2 };
    await e.sender(pin)(upload([binary]), signal);
    const form = net.fetch.mock.calls[1]?.[1]?.body as FormData;
    expect(new Uint8Array(await (form.get("file") as Blob).arrayBuffer())).toEqual(
      Uint8Array.of(0, 255),
    );
    for (const body of [[{ ...binary, data: "AP9=" }], [{ ...file, bytes: 4 }], [file, file], []])
      expect(await reason(e.request(pin, upload(body), signal))).toBe("wire");
  });

  it("returns error statuses from request and throws them from the sender", async () => {
    const net = fakeNet(
      () =>
        new Response(JSON.stringify({ code: 401, message: "Invalid API key" }), { status: 401 }),
    );
    const e = new E2bEndpoint({ config: async () => config, net });
    await expect(e.request(pin, api(), signal)).resolves.toEqual({
      status: 401,
      body: { code: 401, message: "Invalid API key" },
    });
    expect(await reason(e.sender(pin)(api(), signal))).toBe("status");
  });
});

describe("E2bEndpoint: device-e2b's private-endpoint decision", () => {
  const DNS: Record<string, string> = {
    "e2b.internal": "10.9.0.5",
    "49983-sb7.e2b.internal": "10.9.0.6",
    "49983-sb8.e2b.internal": "10.9.0.7",
    "49983-sb9.e2b.internal": "169.254.169.254",
    "api.e2b.app": "93.184.216.34",
  };
  const lookup: LookupFn = async (host) => {
    const address = DNS[host];
    if (address === undefined) throw new Error(`no such host ${host}`);
    return [{ address, family: 4 }];
  };
  const pinned: string[][] = [];
  let cfg: { net: Record<string, unknown> };
  const services = () => ({
    config: { get: () => cfg } as unknown as KernelConfigService,
    allowances: { policyFor: async () => ({ allowPrivateHosts: [], trustedOrigins: [] }) },
    log: { warn: () => {} },
    seams: {
      lookup,
      // A checked request is pinned here and then fails to connect: it never leaves the host.
      dispatcherFor: (ips: string[]) => {
        pinned.push(ips);
        return new Agent({ connect: { timeout: 1 }, connections: 1 });
      },
    },
  });
  const privateConfig = { apiUrl: "https://e2b.internal", domain: "e2b.internal" };
  const privatePin = e2bEndpointDigest("https://e2b.internal", "e2b.internal");
  const alias = (plugins = ["device-e2b"]) => ({
    origin: "https://e2b.internal",
    pathPrefix: "/",
    plugins,
    allowLoopback: false,
  });
  const granted: E2bPrivateDecision = async () => ({ allowed: true });
  const revoked: E2bPrivateDecision = async () => ({ allowed: false, reason: "revoked" });
  const endpointWith = (decision: E2bPrivateDecision) =>
    new E2bEndpoint({
      config: async () => privateConfig,
      net: e2bEndpointNet(services(), decision, signal),
    });
  const denied = async (p: Promise<unknown>) => {
    const e = await p.then(
      () => undefined,
      (err: unknown) => err,
    );
    expect((e as Error)?.name).toBe("NetDeniedError");
    return (e as { code?: string }).code;
  };
  const privateApi = api({ origin: "https://e2b.internal" });

  beforeEach(() => {
    pinned.length = 0;
    cfg = {
      net: {
        allowInsecureLoopback: false,
        noProxy: [],
        maxConnectionsPerOrigin: 4,
        privateEndpoints: { e2b: alias() },
      },
    };
  });

  it("requires a live private grant for a template build", async () => {
    await denied(
      endpointWith(revoked).templateBuild(
        privatePin,
        { method: "GET", path: "/v2/templates", apiKey: "secret" },
        signal,
      ),
    );
    expect(pinned).toEqual([]);
  });
  it("reaches a private E2B only through the e2b alias under a standing decision", async () => {
    // The positive control: the request is checked and pinned to the alias address.
    await endpointWith(granted)
      .request(privatePin, privateApi, signal)
      .catch(() => {});
    expect(pinned).toEqual([["10.9.0.5"]]);
  });

  const privateEnvd = (id: string) => envd({ origin: `https://49983-${id}.e2b.internal` });

  it("shares one bounded pool and shutdown listener across repeated envd requests", async () => {
    const life = new AbortController();
    const endpoint = new E2bEndpoint({
      config: async () => privateConfig,
      net: e2bEndpointNet(services(), granted, life.signal),
    });
    const listeners = () => getEventListeners(life.signal, "abort").length;
    const initial = listeners();
    try {
      for (const id of ["sb7", "sb7", "sb8", "sb7"])
        await endpoint.request(privatePin, privateEnvd(id), life.signal).catch(() => {});
      expect(listeners()).toBe(initial);
      expect(pinned).toEqual([["10.9.0.6"], ["10.9.0.7"]]);
    } finally {
      life.abort();
    }
    expect(listeners()).toBe(0);
  });
  it("validates the raw private envd origin before reading the alias grant", async () => {
    const grant = vi.fn(granted);
    const ep = endpointWith(grant);
    for (const origin of [
      "https://49983-SB7.e2b.internal",
      "https://49983-sb7.e2b.internal.",
      "https://49983-sb7.e2b.internal:443",
      "https://user@49983-sb7.e2b.internal",
      "https://49983-sb7.other.internal",
    ]) {
      expect(await reason(ep.request(privatePin, envd({ origin }), signal))).toBe("wire");
    }
    expect(grant).not.toHaveBeenCalled();
    expect(pinned).toEqual([]);
  });
  it("refuses a forbidden address even when the derived alias is granted", async () => {
    const grant = vi.fn(granted);
    expect(await denied(endpointWith(grant).request(privatePin, privateEnvd("sb9"), signal))).toBe(
      "net.private_address",
    );
    expect(grant).toHaveBeenCalledWith("e2b");
    expect(pinned).toEqual([]);
  });
  it("pins each envd host separately under the API alias and checks each decision", async () => {
    const decision = vi.fn(granted);
    const endpoint = endpointWith(decision);
    for (const id of ["sb7", "sb8"])
      await endpoint.request(privatePin, privateEnvd(id), signal).catch(() => {});
    expect(pinned).toEqual([["10.9.0.6"], ["10.9.0.7"]]);
    expect(decision.mock.calls).toEqual([["e2b"], ["e2b"]]);
  });

  it("keeps the API alias restrictions on each envd request", async () => {
    for (const change of [
      { origin: "https://other.internal" },
      { origin: "https://49983-sb7.e2b.internal" },
      { pathPrefix: "/v2" },
      { methods: ["GET"] },
      { plugins: ["other"] },
    ]) {
      cfg.net.privateEndpoints = { e2b: { ...alias(), ...change } };
      await denied(endpointWith(granted).request(privatePin, privateEnvd("sb7"), signal));
    }
    cfg.net.privateEndpoints = { e2b: alias() };
    await denied(endpointWith(revoked).request(privatePin, privateEnvd("sb7"), signal));
    await denied(endpointWith(granted).request(privatePin, privateEnvd("sb9"), signal));
    expect(pinned).toEqual([]);
  });

  it("fails closed when device-e2b's private-endpoint decision is revoked", async () => {
    expect(
      await denied(endpointWith(revoked).request(privatePin, privateApi, signal)),
    ).toBeTruthy();
    expect(pinned).toEqual([]);
  });

  it("fails closed when the alias no longer lists device-e2b, or is gone", async () => {
    cfg.net.privateEndpoints = { e2b: alias(["object-store-s3"]) };
    expect(await denied(endpointWith(granted).request(privatePin, privateApi, signal))).toBe(
      "net.private_address",
    );
    cfg.net.privateEndpoints = {};
    expect(await denied(endpointWith(granted).request(privatePin, privateApi, signal))).toBe(
      "net.private_address",
    );
    expect(pinned).toEqual([]);
  });

  it("reaches a public apiOrigin without any private decision (erasure after uninstall)", async () => {
    const endpoint = new E2bEndpoint({
      config: async () => config,
      net: e2bEndpointNet(services(), revoked, signal),
    });
    await endpoint.request(pin, api(), signal).catch(() => {});
    expect(pinned).toEqual([["93.184.216.34"]]);
  });
});

describe("the inventory host and the retire probe through the endpoint", () => {
  const route = { routeVersion: "r", engineId: "e", deploymentId: "d", endpointDigest: pin };
  const source = (response: () => Response, value: object = config) => {
    const net = fakeNet(response);
    return {
      net,
      source: { e2bEndpoint: () => new E2bEndpoint({ config: async () => value, net }) },
    };
  };

  it("preserves blank continuation evidence for inventory and transport", async () => {
    const { source: s } = source(() => Response.json([], { headers: { "x-next-token": "" } }));
    const page = await new E2bInventoryHost(s).list(route, "head", "d-mark", undefined, signal);
    expect.soft(page?.nextToken).toBe("");
    const reply = await s.e2bEndpoint().sender(pin)(api(), signal);
    expect(reply.nextToken).toBe("");
  });

  it("lists one page of this deployment's sandboxes with the head key", async () => {
    const { net, source: s } = source(
      () =>
        new Response(JSON.stringify([{ sandboxID: "sb7", metadata: { a: "b" } }]), {
          headers: { "x-next-token": "n2" },
        }),
    );
    const page = await new E2bInventoryHost(s).list(route, "head", "d-mark", "n1", signal);
    expect(page).toEqual({ items: [{ sandboxID: "sb7", metadata: { a: "b" } }], nextToken: "n2" });
    const url = new URL(String(net.fetch.mock.calls[0]?.[0]));
    expect(url.origin + url.pathname).toBe("https://api.e2b.app/v2/sandboxes");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      metadata: "capybara-deployment=d-mark",
      state: "running,paused",
      limit: "100",
      nextToken: "n1",
    });
  });

  it("builds the wire and sends from one config read", async () => {
    const net = fakeNet(() => new Response("[]"));
    const read = vi.fn(async () => config);
    const s = { e2bEndpoint: () => new E2bEndpoint({ config: read, net }) };
    const host = new E2bInventoryHost(s);
    await host.list(route, "head", "d", undefined, signal);
    expect(read).toHaveBeenCalledTimes(1);
    await host.deleteSandbox(route, "head", "sb7", signal);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("throws the endpoint refusal when the route's endpoint changed, and lists nothing closed", async () => {
    const { net, source: s } = source(() => new Response("[]"), { ...config, domain: "x.example" });
    expect(await reason(new E2bInventoryHost(s).list(route, "head", "d", undefined, signal))).toBe(
      "endpoint",
    );
    expect(net.fetch).not.toHaveBeenCalled();
    expect(
      await new E2bInventoryHost().list(route, "head", "d", undefined, signal),
    ).toBeUndefined();
  });

  it("counts a DELETE as done only on 204 or E2B's own 404", async () => {
    const outcome = async (res: () => Response, id = "sb7") =>
      new E2bInventoryHost(source(res).source).deleteSandbox(route, "head", id, signal);
    expect(await outcome(() => new Response(null, { status: 204 }))).toBe("deleted");
    expect(
      await outcome(
        () => new Response(JSON.stringify({ code: 404, message: "not found" }), { status: 404 }),
      ),
    ).toBe("deleted");
    expect(await outcome(() => new Response("gone", { status: 404 }))).toBe("unknown");
    expect(await outcome(() => new Response(null, { status: 500 }))).toBe("unknown");
    expect(await outcome(() => new Response(null, { status: 204 }), "../x")).toBe("unknown");
    expect(await new E2bInventoryHost().deleteSandbox(route, "head", "sb7", signal)).toBe(
      "unknown",
    );
  });

  it("proves a key dead only by an E2B-format 401 at the version's own endpoint", async () => {
    const dead = () =>
      new Response(JSON.stringify({ code: 401, message: "Invalid API key" }), { status: 401 });
    const endpoint = { apiOrigin: "https://api.e2b.app", domain: "e2b.app" };
    expect(await new CloudKeyProbe(source(dead).source).probe(endpoint, "k", signal)).toBe(
      "unauthorized",
    );
    const moved = source(dead, { ...config, apiUrl: "https://api.moved.example" });
    expect(await new CloudKeyProbe(moved.source).probe(endpoint, "k", signal)).toBe("inconclusive");
    expect(moved.net.fetch).not.toHaveBeenCalled();
    expect(await new CloudKeyProbe().probe(endpoint, "k", signal)).toBe("inconclusive");
  });
});

describe("E2bEndpoint: whether a refused request was sent (#2312 PR 4)", () => {
  async function error(p: Promise<unknown>) {
    const e = await p.then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(e).toBeInstanceOf(E2bEndpointError);
    return e as E2bEndpointError;
  }

  it("marks only refusals before the send as not sent", async () => {
    const net = fakeNet(() => new Response("<html>proxy</html>", { status: 200 }));
    const e = new E2bEndpoint({ config: async () => config, net });
    // A changed endpoint and a malformed wire refuse before anything leaves.
    const moved = new E2bEndpoint({
      config: async () => ({ ...config, domain: "other.app" }),
      net,
    });
    expect(await error(moved.request(pin, api(), signal))).toMatchObject({
      reason: "endpoint",
      sent: false,
    });
    expect(await error(e.request(pin, api({ path: "/../x" }), signal))).toMatchObject({
      reason: "wire",
      sent: false,
    });
    expect(net.fetch).not.toHaveBeenCalled();
    // An unreadable reply after the send proves nothing about the effect.
    expect(await error(e.request(pin, api(), signal))).toMatchObject({
      reason: "wire",
      sent: true,
    });
  });

  it("tells E2B's own error format from a bare status", async () => {
    const body = JSON.stringify({ code: 400, message: "bad template" });
    const own = new E2bEndpoint({
      config: async () => config,
      net: fakeNet(() => new Response(body, { status: 400 })),
    });
    expect(await error(own.sender(pin)(api(), signal))).toMatchObject({
      reason: "status",
      status: 400,
      e2bFormat: true,
      sent: true,
    });
    const bare = new E2bEndpoint({
      config: async () => config,
      net: fakeNet(() => new Response(JSON.stringify({ code: 502 }), { status: 400 })),
    });
    expect(await error(bare.sender(pin)(api(), signal))).toMatchObject({ e2bFormat: false });
  });
});

describe("agent v2 framing", () => {
  it("keeps absent, empty and binary stdin distinct in one canonical frame", () => {
    for (const stdin of [undefined, "", "AP8="]) {
      const data = agentFrame({ command: "true", ...(stdin === undefined ? {} : { stdin }) });
      expect(data.readUInt32BE()).toBe(data.length - 4);
      expect(data.subarray(4).toString()).toBe(
        JSON.stringify({
          agentDigest: AGENT_DIGEST,
          command: "true",
          ...(stdin === undefined ? {} : { stdin }),
          v: 2,
        }),
      );
    }
  });
  it("rejects malformed input, digest overrides and oversized bodies before sending", () => {
    for (const stdin of ["A", "YQ", "YR==", " YQ==", "YQ==\n", "!!!!"])
      expect(() => agentFrame({ stdin })).toThrow();
    expect(() => agentFrame({ agentDigest: "other" })).toThrow();
    expect(() => agentFrame({ stdin: "AAAA".repeat(2113536) })).toThrow("8 MiB");
  });
  it("requires a complete, unique terminal result", () => {
    const value = Buffer.from('{"ok":true,"t":"result","value":7}');
    const frame = Buffer.concat([Buffer.alloc(4), value]);
    frame.writeUInt32BE(value.length);
    expect(agentResult(frame)).toEqual(7);
    for (const bad of [
      Buffer.alloc(0),
      frame.subarray(1),
      frame.subarray(0, -1),
      Buffer.concat([frame, frame]),
    ])
      expect(() => agentResult(bad)).toThrow();
  });
});

describe("envd supervisor stream", () => {
  const wrap = (flags: number, obj: unknown) => {
    const data = Buffer.from(JSON.stringify(obj)),
      header = Buffer.alloc(5);
    header[0] = flags;
    header.writeUInt32BE(data.length, 1);
    return Buffer.concat([header, data]);
  };
  const reply = (...frames: Buffer[]) =>
    new Response(Buffer.concat(frames), {
      headers: { "Content-Type": "application/connect+json" },
    });
  const result = Buffer.from('{"ok":true,"t":"result","value":7}');
  const record = Buffer.concat([Buffer.alloc(4), result]);
  record.writeUInt32BE(result.length);
  const start = wrap(0, { event: { start: { pid: 7 } } });
  const output = wrap(0, { event: { data: { stdout: record.toString("base64") } } });
  const end = wrap(0, { event: { end: { exited: true, exitCode: 0 } } });
  const eos = wrap(2, {});
  function run(events: Buffer[], token = vi.fn(async () => "token")) {
    let tag: string;
    const calls: string[] = [];
    const net = {
      fetch: async (url: string, init?: RequestInit) => {
        const path = new URL(url).pathname;
        calls.push(path);
        const data = Buffer.from(init?.body as Uint8Array);
        if (path.endsWith("/Start")) {
          tag = JSON.parse(data.subarray(5).toString()).tag;
          expect(tag).toMatch(/^[a-f0-9-]{36}$/);
          expect(JSON.parse(data.subarray(5).toString())).toEqual({
            tag,
            process: { cmd: "/opt/cap/supervisor", args: ["version"] },
            stdin: true,
          });
          return reply(...events);
        }
        expect(path).toBe("/process.Process/StreamInput");
        const offset = 5 + data.readUInt32BE(1);
        expect(JSON.parse(data.subarray(5, offset).toString())).toEqual({
          start: { process: { tag } },
        });
        expect(JSON.parse(data.subarray(offset + 5).toString())).toEqual({
          data: { input: { stdin: agentFrame({}).toString("base64") } },
        });
        return reply(wrap(0, {}), eos);
      },
    };
    const e = new E2bEndpoint({ config: async () => config, net });
    return { calls, pending: e.runAgent(pin, "sb7", ["version"], agentFrame({}), token, signal) };
  }
  it("streams one framed request to the started supervisor and waits for clean EOF", async () => {
    const { calls, pending } = run([start, output, end, eos]);
    await expect(pending).resolves.toEqual(7);
    expect(calls).toEqual(["/process.Process/Start", "/process.Process/StreamInput"]);
  });
  it("refuses rotated tokens, premature EOF, duplicate starts and Connect errors", async () => {
    for (const events of [
      [wrap(0, { event: { start: { pid: 7 } }, extra: true }), output, end, eos],
      [start, output],
      [start, start, output, end, eos],
      [start, output, end, wrap(2, { error: { code: "internal" } })],
      [start, output, end, eos, output],
    ])
      await expect(run(events).pending).rejects.toThrow();
    const { calls, pending } = run(
      [start, output, end, eos],
      vi.fn(async () => "new").mockResolvedValueOnce("old"),
    );
    await expect(pending).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });
});

it("preserves an empty pipe for E2B without registering an empty echo sentinel", () => {
  const protect = vi.fn();
  expect(pinCredentials({ secureInput: () => "" }, protect, true).secureInput?.()).toBe("");
  expect(protect).not.toHaveBeenCalled();
  expect(() => pinCredentials({ secureInput: () => "" }).secureInput?.()).toThrow();
});

describe("kernel-only E2B template build view", () => {
  const id = "ed037612-1160-4237-a89b-06392cd349ba";
  const path = "/v3/templates";
  const create = {
    method: "POST" as const,
    path,
    apiKey: "key",
    body: { name: "capybara-123-1", cpuCount: 1, memoryMB: 2048 },
    idempotencyKey: id,
  };
  const list = { method: "GET" as const, path: "/v2/templates", apiKey: "key" };
  it("uses the pinned origin and confines the idempotency header to create", async () => {
    const net = fakeNet();
    const client = new E2bEndpoint({ net, config: async () => config });
    await client.templateBuild(pin, create, signal);
    expect(net.fetch).toHaveBeenCalledWith(
      config.apiUrl + path,
      expect.objectContaining({
        headers: { "X-API-Key": "key", "Content-Type": "application/json", "Idempotency-Key": id },
        method: "POST",
        redirect: "manual",
      }),
    );
    const build = `/templates/t1/builds/${id}`;
    for (const request of [
      { ...list, query: { limit: "100", nextToken: "a/b" } },
      { ...list, path: "/templates/aliases/capybara-123-1" },
      { ...list, path: "/templates/t1/builds" },
      { ...list, path: `${build}/status`, query: { logsOffset: "0" } },
      {
        method: "POST" as const,
        path: `/v2${build}`,
        apiKey: "key",
        body: {
          fromImage: "image",
          steps: [{ type: "RUN", args: ["command", "root"], force: true }],
        },
      },
    ]) {
      await client.templateBuild(pin, request, signal);
      expect(net.fetch.mock.calls.at(-1)?.[1]?.headers).not.toHaveProperty("Idempotency-Key");
    }
    expect(net.fetch).toHaveBeenCalledTimes(6);
  });

  it("rejects wrong pins, paths, methods, queries and credentials before sending", async () => {
    const net = fakeNet();
    const client = new E2bEndpoint({ net, config: async () => config });
    expect(await reason(client.templateBuild(Buffer.alloc(32), create, signal))).toBe("endpoint");
    for (const request of [
      { ...list, origin: "https://other.invalid" },
      { ...list, path: "//other.invalid/templates" },
      { ...list, path: "/templates/aliases/.." },
      { ...list, path: "/v2/sandboxes" },
      { ...list, path },
      { ...list, query: { other: "value" } },
      { ...list, body: {} },
      { ...list, idempotencyKey: id },
      { ...create, idempotencyKey: "bad" },
      { ...create, body: { ...create.body, public: true } },
    ])
      expect(await reason(client.templateBuild(pin, request, signal))).toBe("wire");
    for (const request of [
      api({ path: "/v2/templates" }),
      api({ method: "POST", path }),
      api({ headers: { "X-API-Key": "key", "Idempotency-Key": id } }),
    ])
      expect(await reason(client.sender(pin)(request, signal))).toBe("wire");
    expect(
      await reason(
        client
          .cleanup(pin, null)
          .requestFor(pin, () => api({ path: "/templates/aliases/capybara" }), signal),
      ),
    ).toBe("wire");
    expect(net.fetch).not.toHaveBeenCalled();
  });

  it("keeps a plain-text create refusal distinct from a lost response", async () => {
    const net = fakeNet(() => new Response("private", { status: 403 }));
    const client = new E2bEndpoint({ net, config: async () => config });
    expect(await client.templateBuild(pin, create, signal)).toEqual({ status: 403, body: null });
  });

  it("keeps a malformed 404 status without treating the alias as free", async () => {
    const net = fakeNet(() => new Response("<html>private", { status: 404 }));
    const client = new E2bEndpoint({ net, config: async () => config });
    expect(
      await client.templateBuild(pin, { ...list, path: "/templates/aliases/free" }, signal),
    ).toEqual({ status: 404, body: null });
  });

  it("returns only evidence of an E2B 404 and never a provider error message", async () => {
    for (const body of [{ code: 404, message: "private" }, { error: "private" }]) {
      const net = fakeNet(() => new Response(JSON.stringify(body), { status: 404 }));
      const client = new E2bEndpoint({ net, config: async () => config });
      expect(
        await client.templateBuild(pin, { ...list, path: "/templates/aliases/free" }, signal),
      ).toEqual({ status: 404, body: body.code ? { code: 404 } : null });
    }
  });
});
