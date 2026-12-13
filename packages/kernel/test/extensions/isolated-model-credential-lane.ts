import { getEventListeners, once } from "node:events";
import { rename, writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type CredentialPlacementDeclaration,
  credentialPlacementKey,
  type ModelProvider,
  type ModelRequest,
} from "@capybara-hq/plugin-sdk";
import type { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import type { KernelExtensionContext } from "../../src/ctx/create-ctx.js";
import { createExtensionNet } from "../../src/ctx/net.js";
import { createScopedSecrets } from "../../src/ctx/secrets.js";
import { isolatedDeploymentSchema } from "../../src/extensions/isolated/admission.js";
import { createIsolatedBroker } from "../../src/extensions/isolated/broker.js";
import {
  type CodecInvocation,
  CodecSinkBudget,
} from "../../src/extensions/isolated/codecs/index.js";
import { ConfigCredentialBroker } from "../../src/extensions/isolated/credential-broker.js";
import type { BrokerCall } from "../../src/extensions/isolated/lanes.js";
import type { FixtureHost } from "../../src/extensions/isolated/model-lane.js";
import type { ExtensionPackageSection } from "../../src/extensions/package.js";
import { packPluginDir } from "../helpers/plugin-packages.js";
import { providerRegistryFor } from "../helpers/runtime.js";
import { selfSigned } from "../net/self-signed.js";

const config = {
  platformKey: "test-platform",
  key: "test-org",
  label: "private",
  publicLabel: "public",
};
const origin = "https://models.example";
const purpose = { en: "Authorize model calls", zh: "授权模型调用" };
const placements: CredentialPlacementDeclaration[] = (
  ["platform", "org", "stream", "embed", "generateImage"] as const
).map((id) => ({
  id: id === "generateImage" ? "image" : id,
  scheme: "bearer",
  field: id === "platform" ? "platformKey" : "key",
  operation:
    id === "platform" || id === "org"
      ? ("model-provider.listModels" as const)
      : (`model-provider.${id}` as const),
  destination: { kind: "origin", origin },
  method: id === "platform" || id === "org" ? "GET" : "POST",
  pathPrefix: `/${id}`,
  purpose,
  placement: id === "embed" ? { kind: "named-header", name: "x-api-key" } : { kind: "bearer" },
}));

async function archive() {
  return packPluginDir(
    fileURLToPath(new URL("../../../../plugins/model-fake", import.meta.url)),
    async (copy) => {
      await rename(join(copy, "src/index.ts"), join(copy, "src/original.ts"));
      await writeFile(
        join(copy, "src/index.ts"),
        `
import {defineExtension,secret,platformOnly,MODEL_PROVIDER_EXTENSION_POINT_V2} from "@capybara-hq/plugin-sdk";
import {z} from "zod";
import original from "./original.js";
import {createFakeProvider} from "./script.js";
export default defineExtension({...original,
  permissions:{network:[{value:"models.example",purpose:${JSON.stringify(purpose)}}],credentialPlacements:${JSON.stringify(placements)}},
  config:{deployment:z.object({platformKey:platformOnly(secret(z.string())),key:secret(z.string()),label:z.string(),publicLabel:platformOnly(z.string())})},
  setup(ctx){
  const provider=createFakeProvider({kv:ctx.kv,models:[{id:"fake-1",cache:"none"},{id:"emb-1",kind:"embedding"},{id:"img-1",kind:"image_generation"}]});
  async function fetchFor(id,opts){
    const {config,orgId,credentialPresent}=opts;
    if(config.publicLabel!=="public" || config.key!==undefined || config.platformKey!==undefined ||
       (orgId ? config.label!=="private" || credentialPresent.key!==true || Object.hasOwn(credentialPresent,"platformKey") : config.label!==undefined || credentialPresent.key!==undefined || credentialPresent.platformKey!==true))throw new Error("projection");
    if(id==="platform"||id==="org"){
      const refused=await ctx.secrets.configReference(id==="platform"?"org":"platform").then(()=>false,()=>true);
      if(!refused)throw new Error("cross-scope reference");
    }
    if(id==="stream")await ctx.secrets.configReference(id);
    const secretRef=await ctx.secrets.configReference(id);
    const init=id==="org"||id==="platform"?{}:{method:"POST",body:"a".repeat(id==="stream"?70000:4)};
    const res=await ctx.net.fetch("${origin}/"+(id==="image"?"generateImage":id),init,{secretRef});
    if(!res.ok)throw new Error("upstream");
  }
  ctx.provide(MODEL_PROVIDER_EXTENSION_POINT_V2,{
    async listModels(opts){await fetchFor(opts.orgId?"org":"platform",opts);return provider.listModels(opts)},
    async *stream(req,opts){await fetchFor("stream",opts);yield* provider.stream(req,opts)},
    async embed(req,opts){await fetchFor("embed",opts);return provider.embed(req,opts)},
    async generateImage(req,opts){await fetchFor("image",opts);return provider.generateImage(req,opts)}
  });
}});
`,
      );
    },
  );
}

type Launch = (
  bytes: Uint8Array,
  brokerFor: (revision: string, section: ExtensionPackageSection) => BrokerCall,
) => Promise<{
  host: FixtureHost;
  bind(host: FixtureHost): ModelProvider;
  killOrg(): void;
}>;

export function credentialCases(launch: Launch, request: (text: string) => ModelRequest) {
  describe("credentialed fixture", () => {
    const lifetime = new AbortController(),
      authority = new AbortController();
    const budget = new CodecSinkBudget();
    const scoped = createScopedSecrets({
      namespace: "model-fake",
      keys: new Set(placements.map(credentialPlacementKey)),
      authorize: async () => authority.signal,
      generation: () => 1,
      refuse: () => {
        throw new Error("denied");
      },
      store: { get: vi.fn(), set: vi.fn() },
    });
    const tls = selfSigned(["models.example"], []);
    const ports = new Map<string, { address: string; port: number }>();
    const netConfig = KernelConfigSchema.parse({
      db: { url: "postgresql://fixture@localhost/db" },
      redis: { url: "redis://localhost" },
      masterKey: Buffer.alloc(32, 7).toString("base64"),
      marketplaces: { official: { enabled: false } },
    });
    const net = createExtensionNet({
      config: { get: () => netConfig },
      seams: { testResolution: { hosts: new Map(), ports, ca: tls.cert } },
      allowances: { policyFor: async () => ({ allowPrivateHosts: [], trustedOrigins: [] }) },
      plugin: "model-fake",
      isolated: true,
      reuseConnections: true,
      signal: lifetime.signal,
      privateEndpointDeclared: () => false,
      privateEndpointGranted: () => ({ allowed: false, reason: "ungranted" }),
      log: { warn: vi.fn() },
    });
    const captured: string[] = [];
    let changed = false;
    let rotateAfterIssue = false;
    let issued = 0;
    let codec: CodecInvocation<unknown, unknown> | undefined;
    let registry: ReturnType<typeof providerRegistryFor>;
    let kill: () => void;

    const limits = { runtime: { streamIdleMs: 10000 }, attachments: { requestMediaBytes: 1024 } };
    const listeners = () => getEventListeners(authority.signal, "abort").length;
    let hold: ((response: ServerResponse) => void) | undefined;
    const server = createServer(tls, (req, res) => {
      const path = req.url ?? "";
      const placed =
        path === "/embed"
          ? req.headers["x-api-key"] === "test-org"
          : req.headers.authorization ===
            (path === "/platform" ? "Bearer test-platform" : "Bearer test-org");
      let size = 0;
      req.on("data", (chunk: Buffer) => {
        size += chunk.length;
      });
      req.on("end", () => {
        if (!placed || (path === "/stream" && size !== 70000)) {
          res.writeHead(400).end();
          return;
        }
        captured.push(path);
        if (path === "/stream" && hold) {
          hold(res);
          return;
        }
        res.writeHead(204).end();
      });
    });
    beforeAll(async () => {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      ports.set("models.example:443", {
        address: "127.0.0.1",
        port: (server.address() as AddressInfo).port,
      });
      const fixture = await launch(await archive(), (revision, section) => {
        const credentials = new ConfigCredentialBroker({
          schema: isolatedDeploymentSchema(section.configSchemas?.deployment),
          revision,
          declarations: section.manifest.permissions?.credentialPlacements ?? [],
          authorize: scoped.checkConfigReference,
          authorizePlatformListing: scoped.checkPlatformListing,
          retired: lifetime.signal,
          network: async () => true,
          fetch: net.fetch,
        });
        const broker = createIsolatedBroker({
          ctx: { net } as unknown as KernelExtensionContext,
          revision,
          plugin: "model-fake",
          current: () => true,
          network: async () => true,
          credentials,
          modelUploadBudget: budget,
          effects: vi.fn(),
          keys: vi.fn(),
        });
        return async (method, args, scope, signal, requester) => {
          if (scope.model?.method === "model.stream") codec = scope.codec;
          const result = await broker(method, args, scope, signal, requester);
          if (
            scope.model?.method === "model.stream" &&
            method === "broker.secrets.configReference"
          ) {
            issued++;
            if (rotateAfterIssue && issued === 2) changed = true;
          }
          return result;
        };
      });
      kill = fixture.killOrg;
      const impl = fixture.bind({
        ...fixture.host,
        budget,
        config: async (orgId) => ({
          ok: true,
          config: changed ? { ...config, key: "rotated" } : config,
          source: orgId ? "copy" : "platform",
        }),
      });
      registry = providerRegistryFor(
        {
          list: () => [{ plugin: "model-fake", capability: "model-provider@2", impl }],
          current: () => ({
            manifest: { name: "model-fake" } as never,
            config,
            extensionConfig: config,
          }),
        },
        { get: async () => null, set: async () => "OK" } as unknown as Redis,
        undefined,
        {
          modelLimits: limits,
          effective: { get: async () => ({ ok: true, config, source: "copy" }) },
        },
      );
      expect((await registry.listWithStatus())[0]).toMatchObject({ status: "ok" });
      expect((await registry.listWithStatus("a"))[0]).toMatchObject({ status: "ok" });
      expect(captured).toEqual(["/platform", "/org"]);
      // Each credential fingerprint owns a pooled client with one persistent authority
      // listener. Warm the stream partition before measuring per-invocation cleanup.
      const { provider } = await registry.resolve("a", ref("fake-1"));
      for await (const _event of provider.stream(request("echo:warm"), {
        signal: lifetime.signal,
      })) {
        // Drain through verified completion.
      }
      expect(captured.at(-1)).toBe("/stream");
    });
    afterAll(async () => {
      lifetime.abort();
      const remaining = listeners();
      authority.abort();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      expect(remaining).toBe(0);
    });
    const ref = (model: string) => ({ provider: "model-fake", model });
    it("places the named header and bearer on single-result methods", async () => {
      const signal = new AbortController().signal;
      const emb = await registry.resolve("a", ref("emb-1"), { kind: "embedding" });
      await expect(
        emb.provider.embed?.({ model: "emb-1", input: ["x"] }, { signal }),
      ).resolves.toMatchObject({ usage: { inputTokens: 1 } });
      const image = await registry.resolve("a", ref("img-1"), { kind: "image_generation" });
      const size = image.info.imageGeneration?.defaultSize;
      if (!size) throw new Error("missing size");
      await expect(
        image.provider.generateImage?.(
          { model: "img-1", prompt: "cat", size, n: 1, params: {} },
          { signal },
        ),
      ).resolves.toMatchObject({ usage: { outputImages: 1 } });
      expect(captured.slice(-4)).toEqual(["/org", "/embed", "/org", "/generateImage"]);
    });
    it("cancels a stream when config changes between reference issue and upload", async () => {
      const { provider } = await registry.resolve("a", ref("fake-1"));
      const start = captured.length;
      issued = 0;
      rotateAfterIssue = true;
      try {
        await expect(
          provider
            .stream(request("echo:test"), { signal: new AbortController().signal })
            [Symbol.asyncIterator]()
            .next(),
        ).rejects.toMatchObject({ kind: "aborted" });
        expect(issued).toBe(2);
        expect(captured).toHaveLength(start);
        expect(codec?.referenceCount).toBe(0);
        expect(budget.usedBytes).toBe(0);
      } finally {
        changed = false;
        rotateAfterIssue = false;
      }
    });
    it.each(["EOF", "idle", "cancel", "lane loss"])(
      "retires pending and claimed stream credentials on %s",
      async (reason) => {
        const caller = new AbortController();
        limits.runtime.streamIdleMs = reason === "idle" ? 1000 : 10000;
        const { provider } = await registry.resolve("a", ref("fake-1"));
        const baseline = listeners();
        issued = 0;
        codec = undefined;
        const started = new Promise<ServerResponse>((resolve) => {
          hold = resolve;
        });
        const run = (async () => {
          let complete = 0;
          for await (const event of provider.stream(request("echo:test"), {
            signal: caller.signal,
          }))
            if (event.type === "message_complete") complete++;
          return complete;
        })();
        try {
          const active = await Promise.race([
            started,
            run.then(() => {
              throw new Error("missing dispatch");
            }),
          ]);
          const live = codec as CodecInvocation<unknown, unknown> | undefined;
          if (!live) throw new Error("missing codec");
          expect(issued).toBe(2);
          expect(live.referenceCount).toBe(1);
          expect(listeners()).toBeGreaterThan(baseline);
          expect(active.destroyed).toBe(false);
          if (reason === "EOF") {
            active.writeHead(204).end();
            expect(await run).toBe(1);
          } else {
            const closed = once(active, "close");
            const rejected = expect(run).rejects.toMatchObject({
              kind: reason === "idle" ? "timeout" : reason === "cancel" ? "aborted" : "network",
            });
            if (reason === "cancel") caller.abort();
            if (reason === "lane loss") kill();
            await rejected;
            await closed;
            expect(active.writableFinished).toBe(false);
          }
          expect(live.signal.aborted).toBe(true);
          expect(live.referenceCount).toBe(0);
          expect(listeners()).toBe(baseline);
          expect(budget.usedBytes).toBe(0);
        } finally {
          caller.abort();
          hold = undefined;
          await run.catch(() => {});
        }
      },
    );
  });
}
