import { getEventListeners, once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  type CredentialPlacementDeclaration,
  configJsonSchema,
  credentialPlacementKey,
  platformOnly,
  secret,
} from "@capybara-hq/plugin-sdk";
import { type Agent, MockAgent } from "undici";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { loadConfig } from "../../src/config/load.js";
import type { KernelExtensionContext } from "../../src/ctx/create-ctx.js";
import { createExtensionNet, type KernelNetCredential } from "../../src/ctx/net.js";
import { createScopedSecrets } from "../../src/ctx/secrets.js";
import {
  mergeDeploymentConfig,
  schemaFields,
} from "../../src/extensions/deployment-config-store.js";
import { EffectiveConfigs } from "../../src/extensions/effective-config.js";
import { isolatedDeploymentSchema } from "../../src/extensions/isolated/admission.js";
import { createIsolatedBroker } from "../../src/extensions/isolated/broker.js";
import {
  CodecInvocation,
  type CodecScope,
  CodecSinkBudget,
} from "../../src/extensions/isolated/codecs/index.js";
import { ConfigCredentialBroker } from "../../src/extensions/isolated/credential-broker.js";
import type { Invocation } from "../../src/extensions/isolated/lanes.js";
import {
  modelKeyPresent,
  projectModelConfig,
} from "../../src/extensions/isolated/model-credentials.js";
import {
  createModelGateway,
  type ModelGateway,
  ModelRouteEvidence,
} from "../../src/extensions/isolated/model-gateway.js";
import { parseLoadGate } from "../../src/extensions/org-levels.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { modelConsentKey, reviewModelPath } from "../../src/net/model-routes.js";
import { PinnedClientPool } from "../../src/net/pinned-client-pool.js";
import { modelRoute, type PlatformTransport } from "../../src/net/platform-routes.js";
import { consumeModelStream } from "../../src/runtime/model-call.js";
import { selfSigned } from "../net/self-signed.js";

const listing = {
  id: "catalog",
  scheme: "bearer",
  field: "key",
  operation: "model-provider.listModels",
  destination: { kind: "config-url", field: "url" },
  method: "GET",
  pathPrefix: "/models",
  purpose: { en: "List models", zh: "列出模型" },
  placement: { kind: "bearer" },
} as const satisfies CredentialPlacementDeclaration;
const stream = {
  ...listing,
  id: "chat",
  operation: "model-provider.stream",
  method: "POST",
  destination: { kind: "model-endpoint", field: "endpoints" },
  pathPrefix: "/chat",
} as const;
const url = "https://models.example/v1";
const endpoint = { name: "west", baseUrl: url, models: [{ id: "v/1" }] };
const config = {
  url,
  key: "fixture",
  endpoints: [endpoint],
  keys: { west: "fixture", east: "other" },
};
const org = { scope: "org", orgId: "one" } as const;
const platform = { scope: "platform" } as const;
function setup(
  deployment = false,
  schema = z.object({
    url: platformOnly(z.string()),
    key: platformOnly(secret(z.string())),
  }) as z.ZodTypeAny,
  parent?: AbortSignal,
  orgId = "one",
  declaration: CredentialPlacementDeclaration = { ...stream, field: "keys" },
  modelGateway?: ModelGateway,
  plugin = "fixture",
) {
  const signal = new AbortController();
  const authority = new AbortController();
  const lane: CodecScope = {
    invocation: "invoke",
    revision: "rev",
    role: "worker",
    lane: "lane",
    ...(deployment ? { mode: "deployment" } : { mode: "org", orgId }),
  };
  const timeout = parent ? 86_400_000 : 60_000;
  const codec = new CodecInvocation(lane, {
    parentDeadline: performance.now() + timeout,
    maxTimeoutMs: timeout,
    maxReferences: 4,
    signal: parent ?? signal.signal,
  });

  const generation = vi.fn(() => 1);
  const vendor = vi.fn();
  const scoped = createScopedSecrets({
    namespace: "test",
    keys: new Set([credentialPlacementKey(listing), credentialPlacementKey(declaration)]),
    authorize: async () => authority.signal,
    generation,
    refuse: () => {
      throw new Error("denied");
    },
    store: { get: vi.fn(), set: vi.fn() },
  });
  const credentials = new ConfigCredentialBroker({
    schema,
    revision: "rev",
    declarations: [listing, declaration],
    authorize: scoped.checkConfigReference,
    authorizePlatformListing: scoped.checkPlatformListing,
    retired: authority.signal,
    network: async () => true,
    fetch: vi.fn(),
  });
  const sent = vi.fn(
    async (
      _url: string,
      _init: RequestInit,
      _options: unknown,
      _check: unknown,
      credential: KernelNetCredential,
    ) => {
      const result = await credential.resolve();
      vendor();
      return new Response(result.value === "fixture" ? "ok" : "wrong");
    },
  );
  const network = vi.fn(async () => true);
  const warn = vi.fn();
  const broker = createIsolatedBroker({
    modelUploadBudget: new CodecSinkBudget(131072),
    ctx: { net: { fetch: sent }, modelGateway, log: { warn } } as unknown as KernelExtensionContext,
    revision: "rev",
    plugin,
    current: () => true,
    credentials,
    network,
    effects: vi.fn(),
    keys: vi.fn(),
  });
  const scope: Invocation = {
    mode: lane.mode,
    orgId: lane.orgId,
    codec,
    cleanup: new Set(),
    signal: signal.signal,
    credentialConfig: {
      operation: listing.operation,
      config,
      source: deployment ? "platform" : "copy",
      ...(deployment ? platform : { ...org, orgId }),
    },
  };
  const call = (name: string, ...args: unknown[]) => {
    scope.model?.routeEvidence?.enter(`broker.${name}`, signal.signal);
    return broker(`broker.${name}`, args, scope, signal.signal, lane);
  };
  return {
    broker,
    network,
    warn,
    vendor,
    generation,
    call,
    scope,
    codec,
    sent,
    lane,
    credentials,
    authority,
    signal,
    scoped,
  };
}
const modelSchema = z.object({
  endpoints: z.array(z.unknown()),
  keys: secret(z.record(z.string(), z.string())),
});
const modelConfig = {
  ...org,
  operation: stream.operation,
  model: "west/v/1",
  source: "copy",
  config,
} as const;

describe("model credential scope", () => {
  it("projects effective public fields but only the current scope and operation's secret flags", () => {
    const schema = z.object({
      publicLabel: platformOnly(z.string()),
      key: platformOnly(secret(z.string())),
      orgKey: secret(z.string()),
      other: secret(z.string()),
    });
    const snapshot = { publicLabel: "public", key: "platform", orgKey: "org", other: "unrelated" };
    const declarations = [
      listing,
      { ...listing, id: "org", field: "orgKey" },
      { ...stream, field: "other", destination: { kind: "origin", origin: new URL(url).origin } },
    ] as const;
    const shared = { operation: listing.operation, source: "platform", config: snapshot } as const;
    expect(projectModelConfig(schema, { ...shared, ...platform }, declarations)).toEqual({
      config: { publicLabel: "public" },
      credentialPresent: { key: true },
    });
    expect(
      projectModelConfig(schema, { ...shared, ...platform }, declarations.slice(1))
        .credentialPresent,
    ).toEqual({});
    expect(projectModelConfig(schema, { ...shared, ...org }, declarations)).toEqual({
      config: { publicLabel: "public" },
      credentialPresent: { orgKey: true },
    });
  });
  it("projects public catalog fields with only the authorized platform listing flag or selected model flag", () => {
    const schema = z.object({
      url: platformOnly(z.string()),
      key: platformOnly(secret(z.string())),
      extra: z.string(),
    });
    expect(
      projectModelConfig(
        schema,
        {
          ...platform,
          operation: listing.operation,
          source: "platform",
          config: { ...config, extra: "catalog" },
        },
        [listing],
      ),
    ).toEqual({ config: { url, extra: "catalog" }, credentialPresent: { key: true } });
    const selected = { ...stream, field: "keys" };
    expect(projectModelConfig(modelSchema, modelConfig, [selected])).toEqual({
      config: { endpoints: [endpoint] },
      credentialPresent: { keys: true },
    });
    const keyless = { ...modelConfig, config: { ...config, keys: { east: "other" } } };
    expect(projectModelConfig(modelSchema, keyless, [selected]).credentialPresent).toEqual({
      keys: false,
    });
  });
  it.each([
    "model-provider.stream",
    "model-provider.embed",
    "model-provider.generateImage",
  ] as const)(
    "refuses a same-operation platform-only key at a fixed origin for %s",
    async (operation) => {
      const placement = {
        ...stream,
        operation,
        destination: { kind: "origin", origin: new URL(url).origin },
      } as const;
      for (const platformKey of [false, true]) {
        const schema = z.object({
          key: platformKey ? platformOnly(secret(z.string())) : secret(z.string()),
        });
        const { scope, codec, call, vendor } = setup(false, schema, undefined, "one", placement);
        try {
          scope.credentialConfig = { ...modelConfig, operation };
          const issue = call("secrets.configReference", placement.id);
          if (platformKey) {
            await expect(issue).rejects.toThrow();
            expect(codec.referenceCount).toBe(0);
          } else {
            const secretRef = await issue;
            const result = (await call(
              "net.fetch",
              new URL("/chat", url).href,
              { method: "POST", headers: [] },
              { secretRef },
            )) as { stream: string };
            await call("net.close", result.stream);
            expect(vendor).toHaveBeenCalledOnce();
          }
        } finally {
          codec.close();
        }
      }
    },
  );
  it("refuses a platform-only listing key on an org lane", async () => {
    const { call, codec } = setup();
    try {
      await expect(call("secrets.configReference", "catalog")).rejects.toThrow();
    } finally {
      codec.close();
    }
  });
  it.each([true, false])(
    "serves the authorized listing on the selected scope (deployment=%s)",
    async (deployment) => {
      const { call, codec, sent } = setup(
        deployment,
        deployment ? undefined : z.object({ url: z.string(), key: secret(z.string()) }),
      );
      try {
        const secretRef = await call("secrets.configReference", "catalog");
        const args = [`${url}/models`, { method: "GET", headers: [] }, { secretRef }];
        const result = (await call("net.fetch", ...args)) as { stream: string };
        expect(sent.mock.calls[0]?.[2]).toEqual(deployment ? {} : { orgId: "one" });
        expect(await call("net.read", result.stream)).toMatchObject({
          bytes: new TextEncoder().encode("ok"),
        });
        await call("net.close", result.stream);
        await expect(call("net.fetch", ...args)).rejects.toThrow();
        expect(sent).toHaveBeenCalledTimes(1);
      } finally {
        codec.close();
      }
    },
  );
  it.each([
    ["one", "two"],
    ["one", "platform"],
    ["platform", "one"],
  ])("rejects a live %s listing reference on %s before vendor dispatch", async (from, to) => {
    const listingScope = (id: string) =>
      setup(
        id === "platform",
        id === "platform" ? undefined : z.object({ url: z.string(), key: secret(z.string()) }),
        undefined,
        id,
      );
    const owner = listingScope(from);
    const other = listingScope(to);
    try {
      const secretRef = await owner.call("secrets.configReference", "catalog");
      const args = [`${url}/models`, { method: "GET", headers: [] }, { secretRef }];
      for (const scope of [owner.scope, other.scope]) {
        await expect(
          owner.broker("broker.net.fetch", args, scope, other.signal.signal, other.lane),
        ).rejects.toThrow();
        expect(owner.vendor).not.toHaveBeenCalled();
        expect(owner.sent).not.toHaveBeenCalled();
        expect(owner.codec.referenceCount).toBe(1);
      }
      const result = (await owner.call("net.fetch", ...args)) as { stream: string };
      await owner.call("net.close", result.stream);
      expect(owner.vendor).toHaveBeenCalledOnce();
    } finally {
      owner.codec.close();
      other.codec.close();
    }
  });
  it.each([false, true])(
    "rechecks generation before dispatching a listing (deployment=%s)",
    async (deployment) => {
      const { call, codec, generation, vendor, sent } = setup(
        deployment,
        deployment ? undefined : z.object({ url: z.string(), key: secret(z.string()) }),
      );
      try {
        const issue = () => call("secrets.configReference", "catalog");
        const fetch = (secretRef: unknown) =>
          call("net.fetch", `${url}/models`, { method: "GET", headers: [] }, { secretRef });
        const stale = await issue();
        generation.mockReturnValue(2);
        await expect(fetch(stale)).rejects.toThrow();
        expect(sent).toHaveBeenCalledOnce();
        expect(vendor).not.toHaveBeenCalled();
        const result = (await fetch(await issue())) as { stream: string };
        await call("net.close", result.stream);
        expect(vendor).toHaveBeenCalledOnce();
      } finally {
        codec.close();
      }
    },
  );
  it("requires explicit platform listing authority and refuses every org-only secret operation", async () => {
    const { scope, call, codec, scoped } = setup(true);
    try {
      await expect(
        withOrgScope("one", () => scoped.checkPlatformListing(listing)),
      ).rejects.toThrow();
      await expect(
        call("secrets.reference", "key", { origin: url, use: "bearer" }),
      ).rejects.toThrow();
      await expect(call("secrets.get", "one", "key")).rejects.toThrow();
      await expect(call("net.fetch", url, { method: "GET", headers: [] })).rejects.toThrow();
      scope.credentialConfig = { ...modelConfig };
      await expect(call("secrets.configReference", "chat")).rejects.toThrow();
    } finally {
      codec.close();
    }
  });
  it("refuses an org lane requesting platform discovery", async () => {
    const { scope, codec, call } = setup();
    try {
      scope.credentialConfig = {
        ...platform,
        source: "platform",
        operation: listing.operation,
        config,
      };
      await expect(call("secrets.configReference", "catalog")).rejects.toThrow();
    } finally {
      codec.close();
    }
  });
  it.each([
    z.object({ url: z.string(), key: platformOnly(secret(z.string())) }),
    z.object({ url: platformOnly(z.string()), key: secret(z.string()) }),
  ])("refuses overridable fields during platform discovery", async (schema) => {
    const { call, codec } = setup(true, schema);
    try {
      await expect(call("secrets.configReference", "catalog")).rejects.toThrow();
    } finally {
      codec.close();
    }
  });
  it.each([
    [endpoint, endpoint],
    [{ ...endpoint, name: "east" }],
    [{ ...endpoint, models: [{ id: "other" }] }],
    [{ ...endpoint, models: [{ id: "v/1" }, { id: "v/1" }] }],
  ])("refuses ambiguous or missing endpoint/model matches", async (...endpoints) => {
    const { scope, codec, call } = setup(false, modelSchema);
    try {
      scope.credentialConfig = { ...modelConfig, config: { ...config, endpoints } };
      await expect(call("secrets.configReference", "chat")).rejects.toThrow();
    } finally {
      codec.close();
    }
  });
  it.each(["config-url", "model-endpoint"] as const)(
    "uses an inherited public %s on the org lane without private exemptions",
    async (kind) => {
      const named = kind === "model-endpoint";
      const schema = named ? modelSchema : z.object({ url: z.string(), key: secret(z.string()) });
      const { scope, codec, call, sent, vendor, generation } = setup(false, schema);
      try {
        scope.credentialConfig = named
          ? { ...modelConfig, source: "platform" }
          : { ...org, source: "platform", operation: listing.operation, config };
        const confirm = vi.fn(async () => {});
        scope.model = {
          method: named ? "model.stream" : "model.listModels",
          sha512: "fixture",
          read: vi.fn(),
          settle: vi.fn(),
          confirm,
        };
        const issue = () => call("secrets.configReference", named ? "chat" : "catalog");
        const request = (secretRef: unknown) =>
          call(
            "net.fetch",
            url + (named ? "/chat" : "/models"),
            { method: named ? "POST" : "GET", headers: [] },
            { secretRef },
          );
        const stale = await issue();
        generation.mockReturnValue(2);
        await expect(request(stale)).rejects.toThrow();
        expect(vendor).not.toHaveBeenCalled();
        const changed = await issue();
        confirm.mockRejectedValueOnce(new Error("snapshot changed"));
        await expect(request(changed)).rejects.toThrow();
        expect(vendor).not.toHaveBeenCalled();
        const result = (await request(await issue())) as { stream: string };
        expect(sent.mock.calls.at(-1)?.[2]).toEqual({ orgId: "one", publicOnly: true });
        await call("net.close", result.stream);
        expect(vendor).toHaveBeenCalledOnce();
      } finally {
        codec.close();
      }
    },
  );
  it("refuses inherited config URLs paired with platform-only secrets or destinations", async () => {
    for (const schema of [
      z.object({ url: z.string(), key: platformOnly(secret(z.string())) }),
      z.object({ url: platformOnly(z.string()), key: secret(z.string()) }),
    ]) {
      const { scope, codec, call, sent } = setup(false, schema);
      try {
        scope.credentialConfig = {
          ...org,
          source: "platform",
          operation: listing.operation,
          config,
        };
        await expect(call("secrets.configReference", "catalog")).rejects.toThrow();
        expect(sent).not.toHaveBeenCalled();
      } finally {
        codec.close();
      }
    }
  });
  it("keeps keyless inherited traffic public and refuses child network policy options", async () => {
    const { scope, codec, call, sent } = setup(false, modelSchema);
    const confirm = vi.fn(async () => {});
    scope.model = {
      method: "model.stream",
      sha512: "fixture",
      read: vi.fn(),
      settle: vi.fn(),
      confirm,
    };
    scope.credentialConfig = {
      ...modelConfig,
      source: "platform",
      config: { ...config, keys: {} },
    };
    try {
      const request = (options: unknown) =>
        call("net.fetch", url + "/chat", { method: "POST", headers: [] }, options);
      await expect(request({ publicOnly: false })).rejects.toThrow();
      expect(sent).not.toHaveBeenCalled();
      sent.mockResolvedValueOnce(new Response("ok"));
      const result = (await request({})) as { stream: string };
      expect(confirm).toHaveBeenCalledOnce();
      expect(sent.mock.calls[0]?.[2]).toEqual({ orgId: "one", publicOnly: true });
      expect(sent.mock.calls[0]?.[4]).toBeUndefined();
      await call("net.close", result.stream);
    } finally {
      codec.close();
    }
  });
  it("projects inherited model lists for local platform discovery without any keys", () => {
    const view = projectModelConfig(
      modelSchema,
      { ...platform, source: "platform", config, operation: listing.operation },
      [],
    );
    expect(view).toEqual({ config: { endpoints: config.endpoints }, credentialPresent: {} });
  });
  it("selects the credential from the resolved model and binds the base URL and path", async () => {
    const { scope, codec, call, sent } = setup(false, modelSchema);
    try {
      scope.credentialConfig = modelConfig;
      await expect(call("secrets.configReference", "chat", "east")).rejects.toThrow();
      for (const target of ["https://else.example/v1/chat", `${url}/chat-other`, `${url}/chat`]) {
        const secretRef = await call("secrets.configReference", "chat");
        const request = call("net.fetch", target, { method: "POST", headers: [] }, { secretRef });
        if (target === `${url}/chat`) await expect(request).resolves.toMatchObject({ status: 200 });
        else await expect(request).rejects.toThrow();
      }
      expect(sent).toHaveBeenCalledTimes(1);
      expect(sent.mock.calls[0]?.[2]).toEqual({ orgId: "one" });
    } finally {
      codec.close();
    }
  });
  it.each(["idle", "EOF", "cancel", "lane loss"])(
    "retires issued and claimed references on %s",
    async (reason) => {
      vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
      const lifetime = new AbortController();
      const caller = new AbortController();
      const net = createExtensionNet({
        config: { get: () => ({ net: {} }) as never },
        allowances: { policyFor: async () => ({ allowPrivateHosts: [], trustedOrigins: [] }) },
        plugin: "fixture",
        isolated: true,
        reuseConnections: true,
        signal: lifetime.signal,
        privateEndpointDeclared: () => false,
        privateEndpointGranted: () => ({ allowed: false, reason: "ungranted" }),
        log: { warn: vi.fn() },
      });
      let ready!: (signal: AbortSignal) => void;
      const started = new Promise<AbortSignal>((resolve) => {
        ready = resolve;
      });
      // Hold only the transport. The broker, credential resolution and network lifetime are real.
      const transport = vi
        .spyOn(PinnedClientPool.prototype, "fetchResponse")
        .mockImplementationOnce(
          async (_, init) =>
            new Promise<Response>((_, reject) => {
              init.signal.addEventListener("abort", () => reject(init.signal.reason), {
                once: true,
              });
              ready(init.signal);
            }),
        );
      let fixture!: ReturnType<typeof setup>;
      let request!: Promise<unknown>;
      let pending!: string;
      let baseline!: number;
      const listeners = () => getEventListeners(fixture.authority.signal, "abort").length;
      const start = performance.now();
      const outcome = consumeModelStream(
        async function* (parent) {
          fixture = setup(false, modelSchema, parent);
          const { scope, sent, call } = fixture;
          scope.credentialConfig = modelConfig;
          sent.mockImplementation((url, init, _opts, _check, credential) =>
            net.fetch(url, init, { orgId: "one" }, undefined, credential),
          );
          baseline = listeners();
          pending = (await call("secrets.configReference", "chat")) as string;
          const secretRef = await call("secrets.configReference", "chat");
          request = call(
            "net.fetch",
            `${url}/chat`,
            { method: "POST", headers: [] },
            { secretRef },
          );
          await request;
          throw new Error("unexpected response");
        },
        "west/v/1",
        1000,
        caller.signal,
        vi.fn(),
      ).catch((error: unknown) => error);
      try {
        const active = await Promise.race([
          started,
          outcome.then((err): never => {
            throw err;
          }),
        ]);
        const { codec, credentials, lane, signal } = fixture;
        expect(active.aborted).toBe(false);
        expect(listeners()).toBeGreaterThan(baseline);
        expect(codec.referenceCount).toBe(1);
        expect(codec.deadline - start).toBe(86_400_000);
        if (reason === "EOF") codec.complete();
        else if (reason === "cancel") caller.abort();
        else if (reason === "idle") {
          await vi.advanceTimersByTimeAsync(999);
          expect(active.aborted).toBe(false);
          await vi.advanceTimersByTimeAsync(1);
          expect(await outcome).toMatchObject({ kind: "timeout" });
        } else {
          signal.abort(new Error("lane loss"));
          expect(active.aborted).toBe(true);
          codec.close();
        }
        expect(active.aborted).toBe(true);
        await expect(request).rejects.toThrow();
        await outcome;
        expect(performance.now() - start).toBeLessThan(30_000);
        expect(listeners()).toBe(baseline);
        expect(getEventListeners(codec.signal, "abort")).toHaveLength(0);
        expect(codec.referenceCount).toBe(0);
        expect(
          credentials.claim(
            pending,
            new URL(`${url}/chat`),
            "POST",
            codec,
            lane,
            new AbortController().signal,
            vi.fn(),
            vi.fn(),
          ),
        ).toBeUndefined();
        expect(transport).toHaveBeenCalledOnce();
      } finally {
        caller.abort();
        fixture?.codec.close();
        lifetime.abort();
        transport.mockRestore();
        vi.useRealTimers();
      }
    },
  );
});

describe("private model callback binding", () => {
  it("requires an optional secret string map for an absent endpoint field", () => {
    const map = z.record(z.string(), z.string());
    for (const schema of [
      undefined,
      z.object({}),
      z.object({ keys: secret(map) }),
      z.object({ keys: map.optional() }),
      z.object({ keys: secret(z.string()).optional() }),
      z.object({ keys: secret(z.record(z.string(), z.number())).optional() }),
      z.object({ keys: secret(map).nullable().optional() }),
    ]) {
      expect(() => modelKeyPresent(schema, {}, "keys", "west")).toThrow();
    }
    const schema = z.object({ keys: secret(map).optional() });
    expect(modelKeyPresent(schema, {}, "keys", "west")).toBe(false);
    expect(modelKeyPresent(undefined, { keys: {} }, "keys", "west")).toBe(false);
    const nested = { keys: { west: "fixture" } };
    expect(modelKeyPresent(schema, { nested }, "nested.keys", "west")).toBe(true);
    for (const value of [Object.create({ nested }), { nested: Object.create(nested) }, {}]) {
      expect(() => modelKeyPresent(schema, value, "nested.keys", "west")).toThrow();
    }
    expect(() => modelKeyPresent(schema, Object.create(nested), "keys", "west")).toThrow();
    for (const keys of [
      undefined,
      null,
      [],
      new Map(),
      "invalid",
      Object.create(nested.keys),
      { west: undefined },
      { west: null },
      { west: 1 },
      { west: "" },
      { west: "x".repeat(4097) },
    ]) {
      expect(() => modelKeyPresent(schema, { keys }, "keys", "west")).toThrow();
    }
  });

  it("refuses an absent map both at reference issuance and at redemption", async () => {
    const schema = modelSchema.partial({ keys: true });
    const { scope, codec, call, vendor, sent } = setup(false, schema);
    const snapshot: { endpoints: (typeof endpoint)[]; keys?: Record<string, string> } = {
      endpoints: [endpoint],
    };
    try {
      scope.model = {
        method: "model.stream",
        sha512: "fixture",
        read: vi.fn(),
        settle: vi.fn(),
        confirm: vi.fn(async () => {}),
      };
      scope.credentialConfig = { ...modelConfig, config: snapshot };
      const issue = () => call("secrets.configReference", "chat");
      await expect(issue()).rejects.toMatchObject({ code: "refused" });
      expect(codec.referenceCount).toBe(0);
      snapshot.keys = { west: "fixture" };
      const secretRef = await issue();
      delete snapshot.keys;
      await expect(
        call("net.fetch", `${url}/chat`, { method: "POST", headers: [] }, { secretRef }),
      ).rejects.toThrow();
      expect(sent).toHaveBeenCalledOnce();
      expect(vendor).not.toHaveBeenCalled();
    } finally {
      codec.close();
    }
  });

  it.each(["file", "stored", "empty", "other", "omitted"] as const)(
    "checks isolated endpoint keys through source merging and consent (%s)",
    async (mode) => {
      const plugin = "openai-compatible";
      const route = modelRoute(plugin);
      if (!route) throw Error("Missing route");
      const origin = "https://smoke-model:8080";
      const item = {
        name: "smoke",
        baseUrl: `${origin}/v1`,
        models: [{ id: "echo" }],
      };
      const endpoints = mode === "other" ? [item, { ...item, name: "east" }] : [item];
      const file = mode === "file" ? { apiKeys: { smoke: "file" } } : {};
      const stored = mode === "omitted" ? {} : { apiKeys: { smoke: "stored" } };
      const env: NodeJS.ProcessEnv = {
        CAPYBARA_DB__URL: "postgres://u:p@localhost/db",
        CAPYBARA_REDIS__URL: "redis://localhost:6379",
        CAPYBARA_MASTER_KEY: Buffer.alloc(32, 1).toString("base64"),
        CAPYBARA_EXTENSION_CONFIG__OPENAI_COMPATIBLE__ENDPOINTS: JSON.stringify(endpoints),
      };
      if (mode === "file" || mode === "empty") {
        env.CAPYBARA_EXTENSION_CONFIG__OPENAI_COMPATIBLE__API_KEYS = "{}";
      } else if (mode === "other") {
        env.CAPYBARA_EXTENSION_CONFIG__OPENAI_COMPATIBLE__API_KEYS = '{"east":"fixture"}';
      }
      const dir = mkdtempSync(join(tmpdir(), "model-sources-"));
      let startup: unknown;
      try {
        const path = join(dir, "config.yaml");
        writeFileSync(path, JSON.stringify({ extensionConfig: { [plugin]: file } }));
        const config = await loadConfig({ ...env, CAPYBARA_CONFIG_FILE: path });
        startup = config.extensionConfig[plugin];
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      // An empty env map merges recursively with a file, but covers the entire stored field.
      const expected = {
        file,
        stored: {},
        empty: { apiKeys: {} },
        other: { apiKeys: { east: "fixture" } },
        omitted: {},
      }[mode];
      expect(isDeepStrictEqual(startup, { endpoints, ...expected })).toBe(true);
      const authored = z.object({
        endpoints: z.array(
          z.object({
            name: z.string(),
            baseUrl: z.string(),
            models: z.array(z.object({ id: z.string() })),
          }),
        ),
        apiKeys: secret(z.record(z.string(), z.string().min(1))).default({}),
      });
      const schema = isolatedDeploymentSchema(configJsonSchema(authored));
      const fields = schemaFields(schema).map((field) => field.path);
      const raw = mergeDeploymentConfig(stored, startup, fields);
      const merged = mode === "stored" ? stored : expected;
      expect(isDeepStrictEqual(raw, { endpoints, ...merged })).toBe(true);
      expect(Object.hasOwn(authored.parse(raw), "apiKeys")).toBe(true);
      const loaded = parseLoadGate(schema, raw);
      if (!loaded.success) throw Error("Load gate failed");
      expect(isDeepStrictEqual(loaded.data, raw)).toBe(true);
      expect(Object.hasOwn(loaded.data as object, "apiKeys")).toBe(mode !== "omitted");

      // Follow the platform config. Only the registry and the absence of a copy are fixtures.
      const instance = {
        manifest: { config: { deployment: schema } },
        config: loaded.data,
        extensionConfig: loaded.data,
      };
      const unused = undefined as never;
      const effective = new EffectiveConfigs(
        unused,
        unused,
        unused,
        unused,
        { current: () => instance as never },
        unused,
        unused,
        unused,
      );
      using copy = vi.spyOn(effective, "copyOf").mockResolvedValue(undefined);
      const active = await withOrgScope("one", () => effective.get("one", plugin));
      expect(copy).toHaveBeenCalledExactlyOnceWith("one", plugin);
      if (!active.ok || active.source !== "platform") throw Error("Expected platform config");
      expect(active.config === loaded.data).toBe(true);
      const snapshot = structuredClone(active.config);
      const base = {
        ...modelConfig,
        model: "smoke/echo",
        source: "platform" as const,
        config: snapshot,
      };
      const declaration = { ...stream, field: "apiKeys", pathPrefix: "/chat/completions" };
      if (mode === "file" || mode === "stored") {
        const keyed = projectModelConfig(schema, base, [declaration]);
        expect(keyed.credentialPresent.apiKeys).toBe(true);
        expect(Object.hasOwn(keyed.config, "apiKeys")).toBe(false);
        return;
      }
      const approved = new Set([credentialPlacementKey(declaration)]);
      const consent = modelConsentKey(route, { origin, prefix: "/v1", endpoint: "smoke" });
      const signal = new AbortController().signal;
      const reasons: string[] = [];
      let sends = 0;
      const gateway = createModelGateway({
        route,
        schema,
        read: () => loaded.data,
        origin: () => origin,
        declarations: [declaration],
        generation: () => 1,
        grant: async (key) => {
          if (!approved.has(key)) throw Error("Not approved");
          return signal;
        },
        warn: (_, reason) => reasons.push(reason),
        send: async (request, current) => {
          sends++;
          if (!current() || !request.model?.keyless) throw Error("Not keyless");
          const resolved = await request.model.credential.resolve();
          if (resolved.value !== "") throw Error("Unexpected credential");
          return new Response("ok");
        },
      });
      using project = vi.spyOn(gateway, "project");
      const run = async () => {
        const view = projectModelConfig(schema, base, [declaration]);
        expect(view.credentialPresent.apiKeys).toBe(false);
        const visible = gateway.project(view.config);
        expect(Object.hasOwn(visible, "apiKeys")).toBe(false);
        const { endpoints: projected } = visible as Record<string, unknown>;
        const [selected] = projected as { baseUrl: string }[];
        if (!selected) throw Error("Missing projected endpoint");
        expect(selected.baseUrl).toBe("https://model-route.invalid");
        const { scope, call, codec } = setup(false, schema, undefined, "one", declaration, gateway);
        try {
          scope.model = {
            method: "model.stream",
            sha512: "fixture",
            read: vi.fn(),
            settle: vi.fn(),
            confirm: vi.fn(async () => {}),
          };
          scope.credentialConfig = base;
          const reply = (await call(
            "net.fetch",
            `${selected.baseUrl}/chat/completions`,
            { method: "POST", headers: [] },
            {},
          )) as { stream: string };
          await call("net.close", reply.stream);
        } finally {
          codec.close();
        }
      };
      await expect(run()).rejects.toMatchObject({ code: "refused" });
      expect(sends).toBe(0);
      expect(project.mock.calls.length === 1).toBe(true);
      expect(reasons.includes("consent")).toBe(true);
      approved.add(consent);
      await run();
      expect(project.mock.calls.length === 2).toBe(true);
      expect(sends).toBe(1);
    },
  );

  it("sends an omitted-map request over loopback TLS only after exact model consent", async () => {
    const plugin = "openai-compatible";
    const route = modelRoute(plugin);
    if (!route) throw Error("Missing route");
    const origin = "https://smoke-model:8080";
    const declaration = { ...stream, field: "apiKeys", pathPrefix: "/chat/completions" };
    const schema = isolatedDeploymentSchema(
      configJsonSchema(
        z.object({
          endpoints: z.array(
            z.object({
              name: z.string(),
              baseUrl: z.string(),
              models: z.array(z.object({ id: z.string() })),
            }),
          ),
          apiKeys: secret(z.record(z.string(), z.string())).default({}),
        }),
      ),
    );
    const loaded = parseLoadGate(schema, {
      endpoints: [{ name: "smoke", baseUrl: `${origin}/v1`, models: [{ id: "echo" }] }],
    });
    if (!loaded.success) throw Error("Load gate failed");
    expect(Object.hasOwn(loaded.data as object, "apiKeys")).toBe(false);
    const snapshot = {
      ...modelConfig,
      model: "smoke/echo",
      source: "platform" as const,
      config: loaded.data,
    };
    const tls = selfSigned(["smoke-model"], []);
    const lifetime = new AbortController();
    const received: boolean[] = [];
    const server = createServer(tls, (req, res) => {
      const sensitive = ["authorization", "proxy-authorization", "x-api-key", "cookie"];
      const valid =
        req.method === "POST" &&
        req.url === "/v1/chat/completions" &&
        req.headers.host === "smoke-model:8080" &&
        sensitive.every((name) => !Object.hasOwn(req.headers, name));
      received.push(valid);
      res.writeHead(valid ? 200 : 400).end("K");
    });
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw Error("Missing listener");
      const ports = new Map([["smoke-model:8080", { address: "127.0.0.1", port: address.port }]]);
      const alias = { origin, plugins: [plugin], pathPrefix: "/", allowLoopback: false };
      const net = {
        privateEndpoints: { "llm-gateway": alias },
        noProxy: [],
        maxConnectionsPerOrigin: 1,
      };
      let transport: PlatformTransport | undefined;
      createExtensionNet({
        config: { get: () => ({ net }) as never },
        plugin,
        isolated: true,
        reuseConnections: true,
        signal: lifetime.signal,
        allowances: { policyFor: async () => ({ allowPrivateHosts: [], trustedOrigins: [] }) },
        privateEndpointDeclared: (name) => name === "llm-gateway",
        privateEndpointGranted: (name) =>
          name === "llm-gateway"
            ? { allowed: true, signal: lifetime.signal }
            : { allowed: false, reason: "ungranted" },
        bindPlatform: (send) => {
          transport = send;
        },
        log: { warn: () => {} },
        seams: {
          testResolution: { hosts: new Map(), ports, ca: tls.cert },
          lookup: async () => {
            throw Error("Unexpected DNS");
          },
        },
      });
      if (!transport) throw Error("Missing transport");
      const grants = new Set([credentialPlacementKey(declaration)]);
      let generation = 1;
      let confirmed = true;
      let abortFetch: AbortController | undefined;
      const reasons: string[] = [];
      const gateway = createModelGateway({
        schema,
        route,
        read: () => loaded.data,
        origin: () => origin,
        declarations: [declaration],
        generation: () => generation,
        grant: async (key, missing) => {
          if (!grants.has(key)) {
            abortFetch?.abort();
            if (confirmed) missing?.(() => confirmed && !grants.has(key));
            throw Error("Not approved");
          }
          return lifetime.signal;
        },
        warn: (_, reason) => reasons.push(reason),
        send: transport,
      });
      const view = projectModelConfig(schema, snapshot, [declaration]);
      const visible = gateway.project(view.config);
      const { endpoints } = visible as Record<string, unknown>;
      const selected = (endpoints as { baseUrl: string }[])[0];
      if (!selected) throw Error("Missing endpoint");
      expect(selected.baseUrl === "https://model-route.invalid").toBe(true);
      const { scope, call, codec, sent, broker, lane } = setup(
        false,
        schema,
        undefined,
        "one",
        declaration,
        gateway,
      );
      try {
        const evidence = new ModelRouteEvidence();
        scope.model = {
          routeEvidence: evidence,
          method: "model.stream",
          sha512: "fixture",
          read: vi.fn(),
          settle: vi.fn(),
          confirm: vi.fn(async () => {}),
        };
        scope.credentialConfig = snapshot;
        const run = () =>
          call(
            "net.fetch",
            `${selected.baseUrl}/chat/completions`,
            { method: "POST", headers: [] },
            {},
          );
        await expect(run()).rejects.toMatchObject({ code: "refused" });
        expect(reasons.includes("consent")).toBe(true);
        expect(received).toHaveLength(0);
        expect(evidence.confirmed()).toBe(true);
        generation++;
        expect(evidence.confirmed()).toBe(false);
        confirmed = false;
        const uncertain = new ModelRouteEvidence();
        scope.model = { ...scope.model, routeEvidence: uncertain };
        await expect(run()).rejects.toMatchObject({ code: "refused" });
        expect(uncertain.confirmed()).toBe(false);
        confirmed = true;
        const multiple = new ModelRouteEvidence();
        scope.model = { ...scope.model, routeEvidence: multiple };
        await expect(run()).rejects.toMatchObject({ code: "refused" });
        expect(multiple.confirmed()).toBe(true);
        // The second request is cancelled in the queue and never reaches the broker.
        const queued = new AbortController();
        multiple.enter("broker.net.fetch", queued.signal);
        queued.abort();
        expect(multiple.confirmed()).toBe(false);

        const expired = new ModelRouteEvidence();
        const rpc = new AbortController();
        expired.enter("broker.net.fetch", rpc.signal);
        expired.denied(() => true);
        rpc.abort();
        expect(expired.confirmed()).toBe(false);

        const cancelled = new ModelRouteEvidence();
        scope.model = { ...scope.model, routeEvidence: cancelled };
        abortFetch = new AbortController();
        cancelled.enter("broker.net.fetch", lifetime.signal);
        await expect(
          broker(
            "broker.net.fetch",
            [`${selected.baseUrl}/chat/completions`, { method: "POST", headers: [] }, {}],
            scope,
            abortFetch.signal,
            lane,
          ),
        ).rejects.toMatchObject({ code: "refused" });
        expect(abortFetch.signal.aborted).toBe(true);
        expect(scope.signal?.aborted).toBe(false);
        expect(cancelled.confirmed()).toBe(false);
        abortFetch = undefined;

        const large = new ModelRouteEvidence();
        scope.model = { ...scope.model, routeEvidence: large };
        scope.credentialConfig = { ...snapshot, uploadBytes: 131072 };
        const id = await call("net.upload");
        await call("net.chunk", id, 0, new Uint8Array(65536));
        await call("net.chunk", id, 65536, new Uint8Array(1));
        await expect(
          call(
            "net.fetch",
            `${selected.baseUrl}/chat/completions`,
            { method: "POST", headers: [], upload: { id, size: 65537 } },
            {},
          ),
        ).rejects.toMatchObject({ code: "refused" });
        await call("net.discard", id).catch(() => {});
        expect(large.confirmed()).toBe(true);
        scope.credentialConfig = snapshot;
        expect(received).toHaveLength(0);
        grants.add(modelConsentKey(route, { origin, prefix: "/v1", endpoint: "smoke" }));
        const allowed = new ModelRouteEvidence();
        scope.model = { ...scope.model, routeEvidence: allowed };
        const reply = (await run()) as { status: number; stream: string };
        expect(allowed.confirmed()).toBe(false);
        expect(reply.status === 200).toBe(true);
        const chunk = (await call("net.read", reply.stream)) as { bytes: Uint8Array };
        expect(chunk.bytes.length === 1 && chunk.bytes[0] === 75).toBe(true);
        expect(await call("net.read", reply.stream)).toMatchObject({ done: true });
        expect(received).toEqual([true]);
        expect(sent).not.toHaveBeenCalled();
      } finally {
        try {
          for (const cleanup of scope.cleanup ?? []) await cleanup();
        } finally {
          codec.close();
        }
      }
    } finally {
      lifetime.abort();
      if (server.listening) {
        const closed = once(server, "close");
        server.close();
        server.closeAllConnections();
        await closed;
      }
    }
  });

  it.each([true, false])(
    "binds only the approved endpoint through issue and claim (keyed=%s)",
    async (keyed) => {
      const route = modelRoute("openai-compatible");
      if (!route) throw new Error("missing route");
      const declaration = { ...stream, field: "apiKeys", pathPrefix: "/chat/completions" };
      const origin = "https://models.example";
      const snapshot = {
        endpoints: [endpoint, { ...endpoint, name: "east" }],
        apiKeys: keyed ? { west: "fixture", east: "other" } : { east: "other" },
      };
      const snapshotSchema = z.object({
        endpoints: z.array(z.unknown()),
        apiKeys: secret(z.record(z.string(), z.string())),
      });
      const consent = modelConsentKey(route, { origin, prefix: "/v1", endpoint: "west" });
      const approved = new Set([consent, credentialPlacementKey(declaration)]);
      const seen: string[] = [];
      const reasons: string[] = [];
      const grant = new AbortController();
      let epoch = 1;
      const gateway = createModelGateway({
        route,
        read: () => snapshot,
        origin: () => origin,
        declarations: [declaration],
        generation: () => epoch,
        grant: async (key) => {
          if (!approved.has(key)) throw new Error(origin);
          return grant.signal;
        },
        warn: (orgId, reason) => reasons.push(orgId + " " + reason),
        send: async (request, current) => {
          if (!current() || !request.model) throw new Error("missing model");
          const value = await request.model.credential.resolve();
          seen.push(value.value);
          expect(request.model.keyless).toBe(!keyed);
          return new Response("ok");
        },
      });
      const { scope, call, codec, sent } = setup(
        false,
        snapshotSchema,
        undefined,
        "one",
        declaration,
        gateway,
      );
      const view = gateway.project({ endpoints: snapshot.endpoints });
      expect(JSON.stringify(view)).not.toContain("models.example");
      expect(view).toMatchObject({
        endpoints: [
          { name: "west", models: endpoint.models },
          { name: "east", models: endpoint.models },
        ],
      });
      const requested = "https://model-route.invalid/chat/completions";
      const confirm = vi.fn(async () => {});
      scope.model = {
        method: "model.stream",
        sha512: "fixture",
        read: vi.fn(),
        settle: vi.fn(),
        confirm,
      };
      const base = { ...modelConfig, config: snapshot, source: "platform" as const };
      scope.credentialConfig = base;
      const issue = () => call("secrets.configReference", "chat");
      const run = async (target = requested) => {
        const options =
          keyed || scope.credentialConfig !== base ? { secretRef: await issue() } : {};
        const reply = (await call(
          "net.fetch",
          target,
          { method: "POST", headers: [] },
          options,
        )) as { stream: string };
        await call("net.close", reply.stream);
      };
      try {
        await run();
        expect(seen).toEqual([keyed ? "fixture" : ""]);
        scope.credentialConfig = { ...base, source: "copy" };
        await expect(issue()).rejects.toMatchObject({
          code: "refused",
          message: "Isolated RPC call refused",
        });
        await expect(run()).rejects.toMatchObject({
          code: "refused",
          message: "Isolated RPC call refused",
        });
        scope.credentialConfig = { ...base, model: "east/v/1" };
        await expect(run()).rejects.toMatchObject({
          code: "refused",
          message: "Isolated RPC call refused",
        });
        scope.credentialConfig = base;
        await expect(run(requested + "?x=1")).rejects.toMatchObject({
          code: "refused",
          message: "Isolated RPC call refused",
        });
        await expect(run(url + "/chat/completions")).rejects.toMatchObject({
          code: "refused",
          message: "Isolated RPC call refused",
        });
        confirm.mockImplementationOnce(async () => {
          epoch++;
        });
        await expect(run()).rejects.toMatchObject({
          code: "refused",
          message: "Isolated RPC call refused",
        });
        approved.delete(consent);
        await expect(run()).rejects.toMatchObject({
          code: "refused",
          message: "Isolated RPC call refused",
        });
        expect(seen).toHaveLength(1);
        expect(sent).not.toHaveBeenCalled();
        expect(reasons.every((s) => s.startsWith("one ") && !s.includes(origin))).toBe(true);
      } finally {
        codec.close();
      }
    },
  );
});

describe("anthropic model retrieval", () => {
  const route = modelRoute("anthropic");
  if (!route) throw new Error("missing route");
  const origin = "https://models.example";
  const placement = { kind: "named-header", name: "x-api-key" } as const;
  const declaration = (id: string, operation: string, method: "GET" | "POST", path: string) =>
    ({
      id,
      scheme: "bearer",
      field: "apiKey",
      operation,
      destination: { kind: "config-url", field: "baseUrl" },
      method,
      pathPrefix: path,
      placement,
      purpose: { en: "Models", zh: "模型" },
    }) as CredentialPlacementDeclaration;
  const declarations = [
    declaration("list", "model-provider.listModels", "GET", "/v1/models"),
    declaration("model", "model-provider.stream", "GET", "/v1/models"),
    declaration("chat", "model-provider.stream", "POST", "/v1/messages"),
  ];
  const snapshot = { baseUrl: `${origin}/anthropic`, models: ["claude-x"] };
  it.each(["", "/other", "/other/../claude-x", "/claude-x/y", "/claude-x?", "/claude-x?q=1"])(
    "keeps the public retrieve placement exact for suffix %j",
    async (suffix) => {
      const schema = z.object({ baseUrl: z.string(), apiKey: secret(z.string()) });
      const { scope, codec, call, sent } = setup(
        false,
        schema,
        undefined,
        "one",
        declarations[1],
        undefined,
        "renamed",
      );
      scope.credentialConfig = {
        ...streaming,
        source: "copy",
        config: { ...snapshot, apiKey: "fixture" },
      };
      async function retrieve(tail: string) {
        const secretRef = await call("secrets.configReference", "model");
        return call(
          "net.fetch",
          snapshot.baseUrl + "/v1/models" + tail,
          { method: "GET", headers: [] },
          { secretRef },
        );
      }
      try {
        await retrieve("/claude-x");
        await expect(retrieve(suffix)).rejects.toThrow();
        expect(sent).toHaveBeenCalledOnce();
      } finally {
        codec.close();
      }
    },
  );
  it.each([
    "?beta=true",
    "/batches",
    "/count_tokens",
    "?x=1",
    "?beta=false",
    "?beta=true&x=1",
    "?beta=true&beta=true",
    "?Beta=true",
    "?beta=%74rue",
    "?%62eta=true",
    "?beta=TRUE",
    "?beta=true%00",
    "?beta=true&",
    "?beta=",
    "?",
  ])("enforces the public messages query rule for suffix %s", async (suffix) => {
    const schema = z.object({ baseUrl: z.string(), apiKey: secret(z.string()) });
    const { scope, codec, call, sent } = setup(false, schema, undefined, "one", declarations[2]);
    scope.credentialConfig = {
      ...streaming,
      source: "copy",
      config: { ...snapshot, apiKey: "fixture" },
    };
    const post = async (tail: string) =>
      call(
        "net.fetch",
        snapshot.baseUrl + "/v1/messages" + tail,
        { method: "POST", headers: [] },
        { secretRef: await call("secrets.configReference", "chat") },
      );
    try {
      await post("");
      if (suffix === "?beta=true") {
        await post(suffix);
        expect(sent.mock.calls[1]?.[0]).toBe(snapshot.baseUrl + "/v1/messages?beta=true");
      } else {
        await expect(post(suffix)).rejects.toThrow();
        expect(sent).toHaveBeenCalledOnce();
      }
    } finally {
      codec.close();
    }
  });
  it("reviews and sends the exact optional Anthropic beta query", async () => {
    const chat = declarations[2];
    if (!chat) throw new Error("missing declaration");
    expect(reviewModelPath(chat)).toBe("/v1/messages [?beta=true]");
    const { gate, sent } = gateway();
    await fetchVia(gate, streaming, "/v1/messages?beta=true", "POST", "chat", [
      ["anthropic-beta", "example"],
    ]);
    expect(sent).toEqual(["POST /anthropic/v1/messages?beta=true"]);
  });
  function gateway(read: () => unknown = () => snapshot) {
    const sent: string[] = [];
    const gate = createModelGateway({
      route: route as NonNullable<typeof route>,
      read,
      origin: () => origin,
      declarations,
      generation: () => 1,
      grant: async () => new AbortController().signal,
      warn: () => {},
      send: async (request) => {
        sent.push(`${request.init.method} ${request.model?.binding.prefix}${request.method}`);
        return new Response("ok");
      },
    });
    return { gate, sent };
  }
  const listing = {
    ...org,
    operation: "model-provider.listModels",
    source: "platform",
    config: snapshot,
  } as const;
  const streaming = {
    ...org,
    operation: "model-provider.stream",
    model: "claude-x",
    source: "platform",
    config: snapshot,
  } as const;
  const credential = (id: string): KernelNetCredential => {
    const d = declarations.find((item) => item.id === id);
    if (!d) throw new Error("missing declaration");
    return {
      origin,
      placement,
      authorityKey: credentialPlacementKey(d),
      resolve: async () => ({ value: "fixture", sources: [] }),
    };
  };
  async function fetchVia(
    gate: ModelGateway,
    call: typeof listing | typeof streaming,
    path: string,
    method = "GET",
    id = call.operation === "model-provider.listModels" ? "list" : "model",
    headers: [string, string][] = [],
  ) {
    return withOrgScope("one", async () => {
      const target = gate.select(call, new URL(`https://model-route.invalid${path}`), method);
      if (!target) throw new Error("not routed");
      await target.send(
        { method, redirect: "error", headers },
        credential(id),
        async () => {},
        undefined,
      );
      return target.url.href;
    });
  }
  it("retrieves a configured model in listModels and the call's own model in stream", async () => {
    const { gate, sent } = gateway();
    expect(await fetchVia(gate, listing, "/v1/models/claude-x")).toBe(
      `${origin}/anthropic/v1/models/claude-x`,
    );
    expect(await fetchVia(gate, streaming, "/v1/models/claude-x")).toBe(
      `${origin}/anthropic/v1/models/claude-x`,
    );
    await withOrgScope("one", () => gate.beforeIssue(streaming, "model", async () => {}));
    expect(sent).toEqual([
      "GET /anthropic/v1/models/claude-x",
      "GET /anthropic/v1/models/claude-x",
    ]);
  });
  it("allows only the list GET when the effective config has no catalog", async () => {
    const bare = { baseUrl: snapshot.baseUrl };
    const { gate, sent } = gateway(() => bare);
    const call = { ...listing, config: bare } as never;
    await expect(fetchVia(gate, call, "/v1/models/claude-z")).rejects.toThrow(route.error);
    await fetchVia(gate, call, "/v1/models");
    expect(sent).toEqual(["GET /anthropic/v1/models"]);
  });
  it.each([
    ["a list query", listing, "/v1/models?beta=true", "GET"],
    ["another method", streaming, "/v1/models/claude-x", "POST"],
    ["a query", streaming, "/v1/models/claude-x?beta=true", "GET"],
    ["two segments", streaming, "/v1/models/claude-x/y", "GET"],
    ["the list path in stream", streaming, "/v1/models", "GET"],
    ["a dot segment", listing, "/v1/models/claude-x/..", "GET"],
    ["an encoded slash", listing, "/v1/models/a%2Fclaude-x", "GET"],
    ["another model in stream", streaming, "/v1/models/claude-y", "GET"],
    ["an unconfigured id in listModels", listing, "/v1/models/claude-y", "GET"],
    ["an overlong id", listing, `/v1/models/c${"x".repeat(128)}`, "GET"],
  ] as const)("refuses %s", async (_name, call, path, method) => {
    const { gate, sent } = gateway();
    await expect(fetchVia(gate, call, path, method)).rejects.toThrow(route.error);
    expect(sent).toEqual([]);
  });
  it.each(["Authorization", "Cookie", "X-Api-Key"])("refuses %s set by the child", async (name) => {
    const { gate, sent } = gateway();
    await expect(
      fetchVia(gate, streaming, "/v1/messages?beta=true", "POST", "chat", [[name, "child"]]),
    ).rejects.toThrow(route.error);
    await fetchVia(gate, streaming, "/v1/messages", "POST", "chat", [["accept", "x"]]);
    expect(sent).toEqual(["POST /anthropic/v1/messages"]);
  });
});

describe("vendor-region credential placements", () => {
  const schema = z.object({
    apiKey: secret(z.string()),
    region: z.string().optional(),
    workspaceId: z.string().optional(),
  });
  const vendor = (
    profile: "ark-v1" | "bailian-v1",
    method: "GET" | "POST",
    pathPrefix: string,
  ): CredentialPlacementDeclaration => ({
    id: "chat",
    scheme: "bearer",
    field: "apiKey",
    operation: "model-provider.stream",
    destination: { kind: "vendor-region", profile },
    method,
    pathPrefix,
    placement: { kind: "bearer" },
    purpose: { en: "Chat", zh: "对话" },
  });
  const generation = "/services/aigc/text-generation/generation";
  const query = "page_no=1&page_size=200&supports=inference&language=zh-CN";
  const workspace = "https://ws-1.cn-hongkong.maas.aliyuncs.com";
  const target = workspace + "/api/v1" + generation;
  function workspaceCall() {
    const fixture = setup(
      false,
      schema,
      undefined,
      "one",
      vendor("bailian-v1", "POST", generation),
      undefined,
      "workspace-test",
    );
    fixture.network.mockResolvedValue(false);
    fixture.scope.credentialConfig = {
      ...org,
      operation: "model-provider.stream",
      model: "qwen-plus",
      source: "copy",
      config: { apiKey: "fixture", region: "cn-hongkong", workspaceId: "ws-1" },
    };
    const confirm = vi.fn(async () => {});
    fixture.scope.model = {
      method: "model.stream",
      sha512: "fixture",
      read: vi.fn(),
      settle: vi.fn(),
      confirm,
    };
    const issue = () => fixture.call("secrets.configReference", "chat");
    const fetch = (url: string, secretRef?: unknown, redirect = "error") =>
      fixture.call(
        "net.fetch",
        url,
        { method: "POST", headers: [], redirect },
        secretRef ? { secretRef } : {},
      );
    return { ...fixture, confirm, issue, fetch };
  }
  it("authorizes only the reviewed workspace request without a network entry", async () => {
    const f = workspaceCall();
    try {
      await f.fetch(target, await f.issue());
      expect(f.vendor).toHaveBeenCalledOnce();
      expect(f.confirm).toHaveBeenCalledWith(expect.objectContaining({ epoch: "sameEpoch" }));
      await expect(f.fetch(target)).rejects.toThrow();
      await expect(f.fetch("https://undeclared.example/path")).rejects.toThrow();
      expect(f.sent).toHaveBeenCalledOnce();
    } finally {
      f.codec.close();
    }
  });
  it.each([
    target.replace("ws-1", "ws-2"),
    target.replace(".com/", ".com:8443/"),
    target.replace(".com/", ".com./"),
  ])("rejects a different origin %s", async (url) => {
    const f = workspaceCall();
    try {
      await expect(f.fetch(url, await f.issue())).rejects.toThrow();
      expect(f.sent).not.toHaveBeenCalled();
      expect(f.warn.mock.calls).toEqual([
        [
          "Workspace request refused",
          { code: "workspace_origin", plugin: "workspace-test", orgId: "one" },
        ],
      ]);
      expect(JSON.stringify(f.warn.mock.calls)).not.toContain("ws-1");
      expect(JSON.stringify(f.warn.mock.calls)).not.toContain("fixture");
    } finally {
      f.codec.close();
    }
  });
  it("does not report an aborted transport as a workspace refusal", async () => {
    const f = workspaceCall();
    try {
      const abort = new DOMException("Aborted", "AbortError");
      f.sent.mockRejectedValueOnce(abort);
      await expect(f.fetch(target, await f.issue())).rejects.toBe(abort);
      expect(f.warn).not.toHaveBeenCalled();
    } finally {
      f.codec.close();
    }
  });
  it("keeps a fixed Bailian placement subject to ordinary destination checks", async () => {
    const f = workspaceCall();
    try {
      if (!f.scope.credentialConfig) throw new Error("Missing config");
      f.scope.credentialConfig = {
        ...f.scope.credentialConfig,
        config: { apiKey: "fixture", region: "cn-beijing" },
      };
      await expect(
        f.fetch("https://dashscope.aliyuncs.com/api/v1" + generation, await f.issue()),
      ).rejects.toThrow();
      expect(f.network).toHaveBeenCalledOnce();
      expect(f.sent).not.toHaveBeenCalled();
    } finally {
      f.codec.close();
    }
  });
  it("refuses changed config or placement generation before dispatch", async () => {
    const f = workspaceCall();
    try {
      f.confirm.mockRejectedValueOnce(new Error("changed"));
      await expect(f.fetch(target, await f.issue())).rejects.toThrow();
      expect(f.confirm).toHaveBeenCalledOnce();
      const ref = await f.issue();
      f.generation.mockReturnValue(2);
      await expect(f.fetch(target, ref)).rejects.toThrow();
      expect(f.vendor).not.toHaveBeenCalled();
    } finally {
      f.codec.close();
    }
  });
  it("refuses an off-origin redirect without logging the workspace", async () => {
    const f = workspaceCall();
    const agent = new MockAgent();
    agent.disableNetConnect();
    agent
      .get(workspace)
      .intercept({ path: new URL(target).pathname, method: "POST" })
      .reply(307, "", { headers: { location: "https://other.example/" } });
    const net = createExtensionNet({
      config: { get: () => ({ net: {} }) as never },
      allowances: { policyFor: async () => ({ allowPrivateHosts: [], trustedOrigins: [] }) },
      plugin: "workspace-test",
      isolated: true,
      signal: f.authority.signal,
      privateEndpointDeclared: () => false,
      privateEndpointGranted: () => ({ allowed: false, reason: "ungranted" }),
      log: { warn: f.warn },
      seams: {
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
        dispatcherFor: () => agent as unknown as Agent,
      },
    });
    try {
      f.sent.mockImplementation((url, init, _opts, _check, credential) =>
        net.fetch(url, init, { orgId: "one" }, undefined, credential),
      );
      await expect(f.fetch(target, await f.issue(), "follow")).rejects.toThrow();
      expect(f.sent).not.toHaveBeenCalled();
      await expect(f.fetch(target, await f.issue())).rejects.toThrow();
      agent.assertNoPendingInterceptors();
      const refusal = [
        "Workspace request refused",
        { code: "workspace_redirect", plugin: "workspace-test", orgId: "one" },
      ];
      expect(f.warn.mock.calls).toEqual([refusal, refusal]);
      expect(JSON.stringify(f.warn.mock.calls)).not.toContain("ws-1");
    } finally {
      f.codec.close();
    }
  });
  async function run(
    declaration: CredentialPlacementDeclaration,
    config: object,
    target: string,
    headers: [string, string][] = [],
  ) {
    const { scope, codec, call, sent } = setup(false, schema, undefined, "one", declaration);
    try {
      scope.credentialConfig = {
        ...org,
        operation: "model-provider.stream",
        model: "qwen-plus",
        source: "copy",
        config: { apiKey: "fixture", ...config },
      };
      scope.model = {
        method: "model.stream",
        sha512: "fixture",
        read: vi.fn(),
        settle: vi.fn(),
        confirm: vi.fn(),
      };
      const secretRef = await call("secrets.configReference", "chat");
      await call("net.fetch", target, { method: declaration.method, headers }, { secretRef });
      return sent.mock.calls.map(([url]) => url);
    } finally {
      codec.close();
    }
  }
  it("fetches an image result without a placement and with public-only network checks", async () => {
    const { scope, codec, call, sent } = setup(false, schema);
    scope.credentialConfig = {
      ...org,
      operation: "model-provider.generateImage",
      model: "image",
      source: "copy",
      config: { apiKey: "fixture" },
    };
    try {
      sent.mockResolvedValueOnce(new Response("ok"));
      await call(
        "net.fetch",
        "https://images.example/image.png",
        { method: "GET", headers: [] },
        {},
      );
      expect(sent.mock.calls[0]?.[2]).toMatchObject({ publicOnly: true });
      expect(sent.mock.calls[0]?.[4]).toBeUndefined();
    } finally {
      codec.close();
    }
  });
  it("attaches the key only to the profile's origin on a reviewed request", async () => {
    expect(
      await run(
        vendor("bailian-v1", "POST", generation),
        { region: "cn-hongkong", workspaceId: "ws-1" },
        `https://ws-1.cn-hongkong.maas.aliyuncs.com/api/v1${generation}`,
        [["X-DashScope-SSE", "enable"]],
      ),
    ).toEqual([`https://ws-1.cn-hongkong.maas.aliyuncs.com/api/v1${generation}`]);
    expect(
      await run(
        vendor("bailian-v1", "GET", "/models"),
        {},
        `https://dashscope.aliyuncs.com/api/v1/models?${query}&model=qwen-plus`,
      ),
    ).toHaveLength(1);
    expect(
      await run(
        vendor("ark-v1", "POST", "/chat/completions"),
        { region: "cn-shanghai" },
        "https://ark.cn-shanghai.volces.com/api/v3/chat/completions",
      ),
    ).toHaveLength(1);
  });
  it.each([
    ...["a.evil", "a/..", "a@x", "ABC", "-a", "a-", "ab--c", "a".repeat(64)].map(
      (workspaceId) =>
        [workspaceId, vendor("bailian-v1", "POST", generation), { workspaceId }] as const,
    ),
    [
      "unknown Bailian region",
      vendor("bailian-v1", "POST", generation),
      { region: "unknown", workspaceId: "ws" },
    ],
    ["an unlisted region", vendor("ark-v1", "POST", "/chat/completions"), { region: "cn-x" }],
    ["a workspace with a dot", vendor("bailian-v1", "POST", generation), { workspaceId: "a.b" }],
    ["an xn-- workspace", vendor("bailian-v1", "POST", generation), { workspaceId: "xn--a" }],
    ["a missing workspace", vendor("bailian-v1", "POST", generation), { region: "eu-central-1" }],
    ["an unreviewed path prefix", vendor("ark-v1", "POST", "/chat"), {}],
  ] as const)("refuses to issue a reference for %s", async (_name, declaration, config) => {
    const { scope, codec, call, warn } = setup(false, schema, undefined, "one", declaration);
    scope.credentialConfig = {
      ...org,
      operation: "model-provider.stream",
      model: "qwen-plus",
      source: "copy",
      config: { apiKey: "fixture", ...config },
    };
    try {
      await expect(call("secrets.configReference", "chat")).rejects.toThrow();
      if (
        declaration.destination.kind === "vendor-region" &&
        declaration.destination.profile === "bailian-v1"
      ) {
        expect(warn.mock.calls).toEqual([
          [
            "Workspace request refused",
            { code: "workspace_origin", plugin: "fixture", orgId: "one" },
          ],
        ]);
      } else expect(warn).not.toHaveBeenCalled();
    } finally {
      codec.close();
    }
  });
  it.each([
    [
      "another model in the lookup",
      vendor("bailian-v1", "GET", "/models"),
      `https://dashscope.aliyuncs.com/api/v1/models?${query}&model=qwen-max`,
      [],
    ],
    [
      "an unconfigured region's origin",
      vendor("ark-v1", "POST", "/chat/completions"),
      "https://ark.cn-shanghai.volces.com/api/v3/chat/completions",
      [],
    ],
    [
      "a query on a no-query route",
      vendor("ark-v1", "POST", "/chat/completions"),
      "https://ark.cn-beijing.volces.com/api/v3/chat/completions?x=1",
      [],
    ],
    [
      "an X-DashScope header outside the allowlist",
      vendor("bailian-v1", "POST", generation),
      `https://dashscope.aliyuncs.com/api/v1${generation}`,
      [["x-dashscope-datainspection", "enable"]],
    ],
    [
      "X-Api-Key set by the child",
      vendor("bailian-v1", "POST", generation),
      `https://dashscope.aliyuncs.com/api/v1${generation}`,
      [["x-api-key", "other"]],
    ],
  ] as const)("refuses %s", async (_name, declaration, target, headers) => {
    await expect(
      run(
        declaration,
        {},
        target,
        headers.map(([k, v]) => [k, v]),
      ),
    ).rejects.toThrow();
  });
});
