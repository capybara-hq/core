import { generateKeyPairSync } from "node:crypto";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import {
  type BrokeredPushProvider,
  defineExtension,
  PUSH_TOKEN_PLACEHOLDER as marker,
  PUSH_PROVIDER_EXTENSION_POINT,
  type PushDeliveryEndpoint,
  type PushProvider,
  type PushResult,
  platformOnly,
  PUSH_PROJECT_PLACEHOLDER as projectMarker,
  pushDeliveryKey,
  pushExchangeKey,
  secret,
} from "@capybara-hq/plugin-sdk";
import { Agent, buildConnector } from "undici";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createExtensionContext, type KernelDeps, LiveConfig } from "../../src/ctx/create-ctx.js";
import { createDb } from "../../src/db/pool.js";
import { CodecInvocation } from "../../src/extensions/isolated/codecs/index.js";
import {
  pushAppsRequest,
  pushDeliveryRequest,
} from "../../src/extensions/isolated/codecs/push-provider.js";
import { PushBroker, PushDeliveryBinding } from "../../src/extensions/isolated/push-broker.js";
import { IsolatedRpcError } from "../../src/extensions/isolated/rpc-frame.js";
import {
  type GrantSurface,
  leaseStateOf,
  RevisionLeases,
} from "../../src/extensions/revocation-leases.js";
import type { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { asPlatform } from "../../src/infra/database/org-scope.js";
import type { LookupFn } from "../../src/net/public-address.js";
import { testResolutionOf } from "../../src/net/safe-fetch.js";
import { pushCredentialPaths } from "../../src/push/credential-mask.js";
import { BROKERED_PUSH_SEND, type KernelPushProvider } from "../../src/push/isolated-delivery.js";
import { selfSigned } from "../net/self-signed.js";

// An in-process revision with a brokered push implementation delivers through the kernel's push
// broker, like an isolated one: the plugin's template and classify never see the device token or
// the credential (an API guarantee: code in the kernel's process is not isolated by it).

const NAMES = ["push.example.com", "oauth.example.com", "undeclared.example.com"];
const { cert, key } = selfSigned(NAMES, ["127.0.0.1"]);
// a public answer, as a real vendor resolves; the dispatcher seam reaches the local server
const lookup: LookupFn = async () => [{ address: "93.184.216.34", family: 4 }];
const DEVICE = "device-token-0123456789abcdef";
const SECRET = "bearer-secret-value";

type Seen = {
  method: string;
  host: string;
  path: string;
  headers: Record<string, string>;
  body: string;
};
let server: Server;
let port: number;
const seen: Seen[] = [];
let answer: (req: Seen) => { status: number; body: string } = () => ({ status: 200, body: "{}" });

beforeAll(async () => {
  server = createHttpsServer({ cert, key }, (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const s: Seen = {
        method: req.method ?? "",
        host: req.headers.host ?? "",
        path: req.url ?? "",
        headers: Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, String(v)])),
        body: Buffer.concat(chunks).toString("utf8"),
      };
      seen.push(s);
      const a = answer(s);
      res.writeHead(a.status, { "content-type": "application/json" }).end(a.body);
    });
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
  answer = () => ({ status: 200, body: "{}" });
});

/** Reaches the local TLS server whatever the hostname, keeping SNI and the checked addresses. */
function toLocalServer(): Agent {
  const connect = buildConnector({ ca: cert });
  return new Agent({
    connect: (opts, cb) => connect({ ...opts, hostname: "127.0.0.1", port: String(port) }, cb),
  });
}

const bearerEndpoint = (): PushDeliveryEndpoint => ({
  id: "deliver",
  origin: "https://push.example.com",
  method: "POST",
  path: `/send/${marker}`,
  token: { kind: "path-segment" },
  credential: { scheme: "bearer", field: "credential" },
  purpose: { en: "Send to the device", zh: "投递到设备" },
});

const googleEndpoint = (): PushDeliveryEndpoint => ({
  id: "deliver",
  origin: "https://push.example.com",
  method: "POST",
  path: `/v1/projects/${projectMarker}/messages:send`,
  token: { kind: "body-field", pointer: "/message/token" },
  credential: {
    scheme: "google-service-account",
    accountField: "credential",
    exchange: { origin: "https://oauth.example.com", path: "/token", scope: "https://x/scope" },
  },
  purpose: { en: "Send to the device", zh: "投递到设备" },
});

const Config = platformOnly(
  z.object({
    apps: z.array(z.string()).default(["com.example.app"]),
    credential: secret(z.string()).optional(),
  }),
);

/** The deployment config the extension read at the start of its setup. */
let configAtSetup: unknown;

/** What the plugin's brokered implementation received (to prove no token or credential). */
const pluginSaw: unknown[] = [];

function brokered(endpoint: PushDeliveryEndpoint, templateOrigin?: string): BrokeredPushProvider {
  return {
    apps: (args) => {
      pluginSaw.push(args);
      return (args.publicConfig.apps as string[] | undefined) ?? [];
    },
    template: (args) => {
      pluginSaw.push(args);
      return {
        endpointId: endpoint.id,
        origin: templateOrigin ?? endpoint.origin,
        method: "POST",
        path: endpoint.path,
        headers: [["content-type", "application/json"]],
        body:
          endpoint.token.kind === "body-field"
            ? { message: { token: marker, notification: { title: args.message.title } } }
            : { title: args.message.title },
      };
    },
    classify: (args): PushResult => {
      pluginSaw.push(args);
      const status = args.response.status;
      return status === 200
        ? { registrationId: args.registration.id, status: "delivered" }
        : {
            registrationId: args.registration.id,
            status: "failed",
            kind: status === 401 ? "auth" : "transient",
            message: `HTTP ${status}`,
          };
    },
  };
}

/** The same brokered implementation as methods of a class instance. */
function brokeredInstance(endpoint: PushDeliveryEndpoint): BrokeredPushProvider {
  const impl = brokered(endpoint);
  class Brokered implements BrokeredPushProvider {
    apps(args: Parameters<BrokeredPushProvider["apps"]>[0]) {
      return impl.apps(args);
    }
    template(args: Parameters<BrokeredPushProvider["template"]>[0]) {
      return impl.template(args);
    }
    classify(args: Parameters<BrokeredPushProvider["classify"]>[0]) {
      return impl.classify(args);
    }
  }
  return new Brokered();
}

function trustedSend() {
  return vi.fn<PushProvider["send"]>(async ({ registrations }) =>
    registrations.map((r) => ({ registrationId: r.id, status: "delivered" as const })),
  );
}

/** An in-process (trusted) revision's ctx with a real lease over `keys`, on the test's network. */
function inProcess(o: {
  endpoint: PushDeliveryEndpoint;
  credential: string;
  withBrokered?: boolean;
  /** Provide the brokered implementation as a class instance instead of a plain object. */
  brokeredClass?: boolean;
  /** Declare no push endpoint (no permissions.pushDelivery). */
  noPushDelivery?: boolean;
  /** The deployment config schema and value (default: Config with the credential). */
  schema?: z.ZodTypeAny;
  config?: LiveConfig;
  send?: PushProvider["send"];
  /** The net seams instead of the test's lookup and dispatcher (the isolation test resolution). */
  seams?: Record<string, unknown>;
  /** The origin the plugin's template names instead of the endpoint's. */
  templateOrigin?: string;
  /** Extra `permissions.network` hosts. */
  network?: string[];
}) {
  const provides = `provides:${PUSH_PROVIDER_EXTENSION_POINT}`;
  const keys = [provides, pushDeliveryKey(o.endpoint)];
  const exchange = pushExchangeKey(o.endpoint);
  if (exchange) keys.push(exchange);
  let grant: GrantSurface = {
    generation: 1,
    keys,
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
  const config = { get: () => ({ net: { allowInsecureLoopback: true, noProxy: [] } }) };
  const db = createDb("postgres://unused@127.0.0.1:1/unused", 1);
  const send = o.send ?? trustedSend();
  const manifest = defineExtension({
    name: "push-in-process",
    version: "1.0.0",
    sdk: "^0.1.0-rc.0",
    provides: [PUSH_PROVIDER_EXTENSION_POINT],
    permissions: {
      network: ["push.example.com", "oauth.example.com", ...(o.network ?? [])],
      ...(o.noPushDelivery !== true && { pushDelivery: [o.endpoint] }),
    } as never,
    config: { deployment: o.schema ?? Config },
    setup(ctx) {
      // what the extension reads first, before it provides anything
      configAtSetup = structuredClone(ctx.config);
      ctx.provide(PUSH_PROVIDER_EXTENSION_POINT, {
        apps: () => ["com.example.app"],
        send,
        ...(o.withBrokered !== false && {
          brokered: o.brokeredClass
            ? brokeredInstance(o.endpoint)
            : brokered(o.endpoint, o.templateOrigin),
        }),
      });
    },
  });
  const deps = {
    db,
    net: {
      config: config as unknown as KernelConfigService,
      allowances: { policyFor: async () => ({ allowPrivateHosts: [], trustedOrigins: [] }) },
      seams: o.seams ?? { lookup, dispatcherFor: () => toLocalServer() },
    },
    locks: { lease: async () => false },
    leases,
    runWorkers: false,
    log: { warn: () => {}, info: () => {}, error: () => {}, debug: () => {} },
  } as unknown as KernelDeps;
  const ctx = createExtensionContext(
    deps,
    manifest,
    o.config ?? { apps: ["com.example.app"], credential: o.credential },
    undefined,
    { sha256: "a".repeat(64), inProcess: true, db },
  );
  return {
    ctx,
    manifest,
    send,
    async setup() {
      await manifest.setup(ctx as never);
      // an activated instance's lease is confirmed
      await leases.fence("push-in-process");
      const provider = ctx.provided.get(PUSH_PROVIDER_EXTENSION_POINT) as KernelPushProvider;
      return provider;
    },
    async revoke(key: string) {
      grant = { ...grant, state: "partially_revoked", disabledKeys: [...grant.disabledKeys, key] };
      await leases.fence("push-in-process");
    },
  };
}

const registration = { id: "reg-1", platform: "ios" as const, appId: "com.example.app" };
const message = {
  title: "Hello",
  body: "",
  path: "/c/1",
  threadId: "t-1",
  collapseId: "c-1",
  origin: "https://app.example.com",
};

async function deliver(provider: KernelPushProvider) {
  const send = provider[BROKERED_PUSH_SEND];
  if (!send) throw new Error("Expected the brokered push send");
  return asPlatform("test push delivery", () =>
    send({
      registration,
      openToken: () => DEVICE,
      message,
      signal: AbortSignal.timeout(10_000),
    }),
  );
}

describe("in-process brokered push", () => {
  beforeEach(() => {
    pluginSaw.length = 0;
  });

  it("delivers through the broker; the plugin never sees the device token or the credential", async () => {
    const h = inProcess({ endpoint: bearerEndpoint(), credential: SECRET });
    try {
      const provider = await h.setup();
      expect(await provider.apps()).toEqual(["com.example.app"]);
      // the trusted send is not the delivery path any more
      await expect(
        provider.send({ registrations: [], message, signal: AbortSignal.timeout(1000) }),
      ).rejects.toThrow();
      expect(await deliver(provider)).toEqual([{ registrationId: "reg-1", status: "delivered" }]);
      expect(h.send).not.toHaveBeenCalled();
      expect(seen).toHaveLength(1);
      expect(seen[0]?.path).toBe(`/send/${DEVICE}`);
      expect(seen[0]?.headers.authorization).toBe(`Bearer ${SECRET}`);
      const plugin = JSON.stringify(pluginSaw);
      expect(pluginSaw.length).toBeGreaterThanOrEqual(3);
      expect(plugin).not.toContain(DEVICE);
      expect(plugin).not.toContain(SECRET);
    } finally {
      await h.ctx.close();
    }
  });

  it("refuses once the pushDelivery key is revoked", async () => {
    const endpoint = bearerEndpoint();
    const h = inProcess({ endpoint, credential: SECRET });
    try {
      const provider = await h.setup();
      await deliver(provider);
      await h.revoke(pushDeliveryKey(endpoint));
      await expect(deliver(provider)).rejects.toThrow();
      expect(seen).toHaveLength(1);
    } finally {
      await h.ctx.close();
    }
  });

  it.each([
    { shape: "a plain object", brokeredClass: false },
    { shape: "a class instance", brokeredClass: true },
  ])(
    "refuses the brokered callbacks ($shape) once the provides key is revoked",
    async ({ brokeredClass }) => {
      const h = inProcess({ endpoint: bearerEndpoint(), credential: SECRET, brokeredClass });
      try {
        const provider = await h.setup();
        await deliver(provider);
        expect(seen).toHaveLength(1);
        await h.revoke(`provides:${PUSH_PROVIDER_EXTENSION_POINT}`);
        const before = pluginSaw.length;
        await expect(deliver(provider)).rejects.toThrow();
        await expect(Promise.resolve().then(() => provider.apps())).rejects.toThrow();
        // neither the template nor apps ran in the plugin, and nothing was sent
        expect(pluginSaw).toHaveLength(before);
        expect(seen).toHaveLength(1);
      } finally {
        await h.ctx.close();
      }
    },
  );

  it("hides the push credential from ctx.config from the start of setup, through hot changes", async () => {
    // a nested credential field
    const Nested = platformOnly(
      z.object({
        apps: z.array(z.string()).default(["com.example.app"]),
        vendor: z.object({ token: secret(z.string()), team: z.string() }),
      }),
    );
    const endpoint = {
      ...bearerEndpoint(),
      credential: { scheme: "bearer" as const, field: "vendor.token" },
    };
    const live = new LiveConfig({
      apps: ["com.example.app"],
      vendor: { token: SECRET, team: "T1" },
    });
    const h = inProcess({ endpoint, credential: SECRET, schema: Nested, config: live });
    try {
      const provider = await h.setup();
      expect(configAtSetup).toEqual({ apps: ["com.example.app"], vendor: { team: "T1" } });
      expect(h.ctx.config).toEqual({ apps: ["com.example.app"], vendor: { team: "T1" } });
      // a hot change: the new value is hidden as well, and the broker uses it
      live.value = { apps: ["com.example.app"], vendor: { token: "rotated-secret", team: "T2" } };
      expect(h.ctx.config).toEqual({ apps: ["com.example.app"], vendor: { team: "T2" } });
      expect(JSON.stringify(h.ctx.config)).not.toContain("rotated-secret");
      await deliver(provider);
      expect(seen.at(-1)?.headers.authorization).toBe("Bearer rotated-secret");
    } finally {
      await h.ctx.close();
    }
  });

  it("hides a JSON credential field (a service account) from ctx.config", async () => {
    const account = JSON.stringify({
      private_key: "-----BEGIN PRIVATE KEY-----x",
      client_email: "a@b",
    });
    const h = inProcess({ endpoint: googleEndpoint(), credential: account });
    try {
      await h.setup();
      expect(configAtSetup).toEqual({ apps: ["com.example.app"] });
      expect(JSON.stringify(h.ctx.config)).not.toContain("PRIVATE KEY");
    } finally {
      await h.ctx.close();
    }
  });

  it("finds the credential paths whatever form the provides declaration takes", () => {
    const base = {
      permissions: { pushDelivery: [bearerEndpoint()] },
      config: { deployment: Config },
    };
    for (const provides of [
      [PUSH_PROVIDER_EXTENSION_POINT],
      [{ value: PUSH_PROVIDER_EXTENSION_POINT, purpose: { en: "Push", zh: "推送" } }],
    ]) {
      expect(pushCredentialPaths({ ...base, provides } as never)).toEqual(["credential"]);
    }
    expect(pushCredentialPaths({ ...base, provides: [] } as never)).toEqual([]);
  });

  it("leaves ctx.config as it is for a revision that declares no push endpoint", async () => {
    const h = inProcess({
      endpoint: bearerEndpoint(),
      credential: SECRET,
      withBrokered: false,
      noPushDelivery: true,
    });
    try {
      await h.setup();
      expect(configAtSetup).toEqual({ apps: ["com.example.app"], credential: SECRET });
      expect(h.ctx.config).toEqual({ apps: ["com.example.app"], credential: SECRET });
    } finally {
      await h.ctx.close();
    }
  });

  it("drops the exchanged token after a 401, and after classify reports auth", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const account = JSON.stringify({
      type: "service_account",
      project_id: "fixture-project",
      client_email: "push@example.com",
      private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    });
    const statuses: number[] = [];
    answer = (req) =>
      req.host.startsWith("oauth.example.com")
        ? {
            status: 200,
            body: JSON.stringify({
              access_token: "exchanged",
              expires_in: 3600,
              token_type: "Bearer",
            }),
          }
        : { status: statuses.shift() ?? 200, body: "{}" };
    const h = inProcess({ endpoint: googleEndpoint(), credential: account });
    const exchanges = () => seen.filter((s) => s.host.startsWith("oauth.example.com")).length;
    try {
      const provider = await h.setup();
      await deliver(provider);
      await deliver(provider);
      expect(exchanges()).toBe(1);
      statuses.push(401);
      expect(await deliver(provider)).toEqual([
        expect.objectContaining({ status: "failed", kind: "auth" }),
      ]);
      await deliver(provider);
      expect(exchanges()).toBe(2);
      expect(JSON.stringify(pluginSaw)).not.toContain("exchanged");
    } finally {
      await h.ctx.close();
    }
  });

  it("keeps the trusted send path for an in-process revision without a brokered implementation", async () => {
    const h = inProcess({ endpoint: bearerEndpoint(), credential: SECRET, withBrokered: false });
    try {
      const provider = await h.setup();
      expect(provider[BROKERED_PUSH_SEND]).toBeUndefined();
      await provider.send({
        registrations: [{ ...registration, token: DEVICE }],
        message,
        signal: AbortSignal.timeout(1000),
      });
      expect(h.send).toHaveBeenCalledTimes(1);
      expect(seen).toHaveLength(0);
    } finally {
      await h.ctx.close();
    }
  });

  it("sends the same request bytes as the isolated path for the same revision", async () => {
    const endpoint = bearerEndpoint();
    const h = inProcess({ endpoint, credential: SECRET });
    try {
      await deliver(await h.setup());
    } finally {
      await h.ctx.close();
    }
    const inProcessRequest = seen.splice(0);
    // the isolated host: the child's template arrives as JSON and goes to its revision's broker
    const life = new AbortController();
    const codec = new CodecInvocation<unknown, unknown>(
      {
        invocation: "i",
        lane: "lane",
        mode: "deployment",
        orgId: undefined,
        role: "worker",
        revision: "a".repeat(64),
      },
      { maxTimeoutMs: 10_000, maxReferences: 1, parentDeadline: performance.now() + 10_000 },
    );
    const binding = new PushDeliveryBinding(() => DEVICE);
    try {
      const request = JSON.parse(
        JSON.stringify(
          pushDeliveryRequest(
            codec,
            binding,
            registration,
            message,
            pushAppsRequest(Config, { apps: ["com.example.app"], credential: SECRET }),
          ),
        ),
      );
      const template = JSON.parse(
        JSON.stringify(await brokered(endpoint).template({ ...request, signal: codec.signal })),
      );
      const isolatedFetch = vi.fn(async (url: string, init: RequestInit) => ({ url, init }));
      const isolatedBroker = new PushBroker({
        revision: "a".repeat(64),
        schema: Config,
        endpoints: [endpoint],
        config: () => ({ apps: ["com.example.app"], credential: SECRET }),
        retired: life.signal,
        authorize: async () => ({ signal: life.signal, generation: 1 }),
        network: async () => true,
        fetch: async (url, init, consume) => {
          await isolatedFetch(url, init);
          return consume(new Response("{}"));
        },
        rewritten: () => {},
      });
      await isolatedBroker.deliver(
        codec,
        codec.laneScope(),
        request.registration.handle,
        template,
        codec.signal,
      );
      const [url, init] = isolatedFetch.mock.calls[0] ?? [];
      const sent = inProcessRequest[0];
      expect(sent).toBeDefined();
      expect(`https://${sent?.host}${sent?.path}`.replace(`:${port}`, "")).toBe(url);
      expect(sent?.body).toBe(String(init?.body));
      const headers = new Headers(init?.headers);
      for (const [name, value] of headers) expect(sent?.headers[name]).toBe(value);
      expect(sent?.method).toBe(init?.method);
    } finally {
      codec.close();
      life.abort();
    }
  });
});

describe("brokered push with the isolation test resolution (KERNEL_ISOLATION_TEST_SEAMS.net)", () => {
  // the reviewed origin is https://push.example.com (port 443); the fake listens on a random port
  const resolution = (
    extra: Record<string, readonly string[] | { address: string; port: number }> = {},
  ) => ({
    testResolution: testResolutionOf(
      { "push.example.com:443": { address: "127.0.0.1", port }, ...extra },
      cert,
    ),
  });

  it("delivers the reviewed origin to the fake's random port; Host stays the reviewed host", async () => {
    const h = inProcess({ endpoint: bearerEndpoint(), credential: SECRET, seams: resolution() });
    try {
      const provider = await h.setup();
      expect(await deliver(provider)).toEqual([{ registrationId: "reg-1", status: "delivered" }]);
      expect(seen).toHaveLength(1);
      expect(seen[0]?.host).toBe("push.example.com");
      expect(seen[0]?.path).toBe(`/send/${DEVICE}`);
      expect(seen[0]?.headers.authorization).toBe(`Bearer ${SECRET}`);
    } finally {
      await h.ctx.close();
    }
  });

  it("control: the undeclared origin's mapping reaches the fake once the manifest declares it", async () => {
    const h = inProcess({
      endpoint: { ...bearerEndpoint(), origin: "https://undeclared.example.com" },
      credential: SECRET,
      network: ["undeclared.example.com"],
      seams: resolution({ "undeclared.example.com:443": { address: "127.0.0.1", port } }),
    });
    try {
      const provider = await h.setup();
      expect(await deliver(provider)).toEqual([{ registrationId: "reg-1", status: "delivered" }]);
      expect(seen.map((r) => r.host)).toEqual(["undeclared.example.com"]);
    } finally {
      await h.ctx.close();
    }
  });

  it("refuses a destination the manifest does not declare, even when the seam maps it to the fake", async () => {
    const h = inProcess({
      endpoint: bearerEndpoint(),
      credential: SECRET,
      // the undeclared origin is mapped to the fake's port and covered by its certificate, so
      // without the declared-destination check the delivery would reach the fake
      seams: resolution({ "undeclared.example.com:443": { address: "127.0.0.1", port } }),
      templateOrigin: "https://undeclared.example.com",
      // the network declaration allows the host: only the push endpoint declaration differs
      // from the control above
      network: ["undeclared.example.com"],
    });
    try {
      const provider = await h.setup();
      const error = await deliver(provider).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(IsolatedRpcError);
      expect((error as IsolatedRpcError).code).toBe("refused");
      expect(seen).toHaveLength(0);
    } finally {
      await h.ctx.close();
    }
  });
});
