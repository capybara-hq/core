import { getEventListeners } from "node:events";
import {
  type CredentialPlacementDeclaration,
  credentialPlacementKey,
  platformOnly,
  secret,
} from "@capybara-hq/plugin-sdk";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { KernelExtensionContext } from "../../src/ctx/create-ctx.js";
import { createExtensionNet, type KernelNetCredential } from "../../src/ctx/net.js";
import { createScopedSecrets } from "../../src/ctx/secrets.js";
import { createIsolatedBroker } from "../../src/extensions/isolated/broker.js";
import { CodecInvocation, type CodecScope } from "../../src/extensions/isolated/codecs/index.js";
import { ConfigCredentialBroker } from "../../src/extensions/isolated/credential-broker.js";
import type { Invocation } from "../../src/extensions/isolated/lanes.js";
import { projectModelConfig } from "../../src/extensions/isolated/model-credentials.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { PinnedClientPool } from "../../src/net/pinned-client-pool.js";
import { consumeModelStream } from "../../src/runtime/model-call.js";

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
  const broker = createIsolatedBroker({
    ctx: { net: { fetch: sent } } as unknown as KernelExtensionContext,
    revision: "rev",
    plugin: "fixture",
    current: () => true,
    credentials,
    network: async () => true,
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
  const call = (name: string, ...args: unknown[]) =>
    broker(`broker.${name}`, args, scope, signal.signal, lane);
  return {
    broker,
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
