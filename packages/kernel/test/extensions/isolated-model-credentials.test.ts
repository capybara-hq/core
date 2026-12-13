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
import type { KernelNetCredential } from "../../src/ctx/net.js";
import { createScopedSecrets } from "../../src/ctx/secrets.js";
import { createIsolatedBroker } from "../../src/extensions/isolated/broker.js";
import { CodecInvocation, type CodecScope } from "../../src/extensions/isolated/codecs/index.js";
import { ConfigCredentialBroker } from "../../src/extensions/isolated/credential-broker.js";
import type { Invocation } from "../../src/extensions/isolated/lanes.js";
import { projectModelConfig } from "../../src/extensions/isolated/model-credentials.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";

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
) {
  const signal = new AbortController();
  const authority = new AbortController();
  const lane: CodecScope = {
    invocation: "invoke",
    revision: "rev",
    role: "worker",
    lane: "lane",
    ...(deployment ? { mode: "deployment" } : { mode: "org", orgId: "one" }),
  };
  const codec = new CodecInvocation(lane, {
    parentDeadline: performance.now() + 60_000,
    maxTimeoutMs: 60_000,
    maxReferences: 4,
    signal: signal.signal,
  });
  const declaration = { ...stream, field: "keys" };
  const scoped = createScopedSecrets({
    namespace: "test",
    keys: new Set([credentialPlacementKey(listing), credentialPlacementKey(declaration)]),
    authorize: async () => authority.signal,
    generation: () => 1,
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
      ...(deployment ? platform : org),
    },
  };
  const call = (name: string, ...args: unknown[]) =>
    broker(`broker.${name}`, args, scope, signal.signal, lane);
  return { call, scope, codec, sent, lane, credentials, authority, signal, scoped };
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
  it("projects only platform fields for deployment and only the selected key flag for a model", () => {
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
          config: { ...config, extra: "hidden" },
        },
        [listing],
      ),
    ).toEqual({ config: { url }, credentialPresent: { key: true } });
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
  it("keeps platform defaults off org-overridable endpoints even when both fields are overridable", async () => {
    const { scope, codec, call } = setup(false, modelSchema);
    try {
      scope.credentialConfig = { ...modelConfig, source: "platform" };
      await expect(call("secrets.configReference", "chat")).rejects.toThrow();
    } finally {
      codec.close();
    }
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
    } finally {
      codec.close();
    }
  });
  it.each(["idle", "EOF", "cancel", "lane loss"])(
    "retires issued and claimed references on %s",
    async (reason) => {
      vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
      const { scope, codec, call, credentials, lane, signal, authority } = setup(
        false,
        modelSchema,
      );
      scope.credentialConfig = modelConfig;
      const base = getEventListeners(authority.signal, "abort").length;
      try {
        const id = (await call("secrets.configReference", "chat")) as string;
        const claim = credentials.claim(
          id,
          new URL(`${url}/chat`),
          "POST",
          codec,
          lane,
          signal.signal,
          () => {},
          () => {},
        );
        const live = await withOrgScope("one", () => claim?.resolve());
        expect(live?.value).toBe("fixture");
        const pending = (await call("secrets.configReference", "chat")) as string;
        expect(codec.referenceCount).toBe(1);
        if (reason === "EOF") codec.complete();
        else if (reason === "cancel") codec.close();
        else if (reason === "idle") await vi.advanceTimersByTimeAsync(60_000);
        else signal.abort(new Error(reason));
        expect(codec.referenceCount).toBe(0);
        expect(codec.resolveHandle(pending, lane)).toBeUndefined();
        expect(live?.sources.some((s) => s.aborted)).toBe(true);
        await expect(withOrgScope("one", () => claim?.resolve())).rejects.toThrow();
        expect(getEventListeners(authority.signal, "abort")).toHaveLength(base);
      } finally {
        codec.close();
        vi.useRealTimers();
      }
    },
  );
});
