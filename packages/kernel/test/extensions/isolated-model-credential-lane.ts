import { getEventListeners, once } from "node:events";
import { rename, writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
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
import type { IsolatedModelHost } from "../../src/extensions/isolated/model-lane.js";
import type { ExtensionPackageSection } from "../../src/extensions/package.js";
import type { BoundProvider } from "../../src/runtime/providers.js";
import { packPluginDir } from "../helpers/plugin-packages.js";
import { providerRegistryFor } from "../helpers/runtime.js";
import { selfSigned } from "../net/self-signed.js";

const origin = "https://models.example";
const config = {
  baseUrl: origin,
  platformKey: "platform-canary-29c56e99e152",
  key: "org-canary-1c34f59c89cf",
  label: "private",
  publicLabel: "public",
};
const rotated = { ...config, key: "rotated-canary-077f9ad2414d" };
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
  destination:
    id === "stream" || id === "org"
      ? { kind: "config-url", field: "baseUrl" }
      : { kind: "origin", origin },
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
import {ModelError,defineExtension,secret,platformOnly,MODEL_PROVIDER_EXTENSION_POINT_V2} from "@capybara-hq/plugin-sdk";
import {z} from "zod";
import original from "./original.js";
import {createFakeProvider} from "./script.js";
export default defineExtension({...original,
  permissions:{network:[{value:"models.example",purpose:${JSON.stringify(purpose)}}],credentialPlacements:${JSON.stringify(placements)}},
  config:{deployment:z.object({baseUrl:z.string(),platformKey:platformOnly(secret(z.string())),key:secret(z.string()),label:z.string(),publicLabel:platformOnly(z.string())})},
  setup(ctx){
  const provider=createFakeProvider({kv:ctx.kv,models:[{id:"fake-1",noCache:true},{id:"emb-1",kind:"embedding"},{id:"img-1",kind:"image_generation"}]});
  async function fetchFor(id,opts){
    const {config,orgId,credentialPresent}=opts;
    if(config.publicLabel!=="public" || config.key!==undefined || config.platformKey!==undefined ||
       (orgId ? config.label!=="private" || credentialPresent.key!==true || Object.hasOwn(credentialPresent,"platformKey") : config.label!=="private" || credentialPresent.platformKey!==true || Object.keys(credentialPresent).length!==1))throw new Error("projection");
    const forbidden=id==="platform"?["org"]:id==="org"?["platform"]:["platform",id==="stream"?"embed":id==="embed"?"image":"stream"];
    for(const other of forbidden){
      // The host test checks each actual broker refusal, independently of later calls.
      await ctx.secrets.configReference(other).catch(()=>{});
    }
    if(id==="stream")await ctx.secrets.configReference(id);
    const secretRef=await ctx.secrets.configReference(id);
    const init=id==="org"||id==="platform"?{}:{method:"POST",body:"a".repeat(id==="stream"?70000:4)};
    const res=await ctx.net.fetch("${origin}/"+(id==="image"?"generateImage":id),init,{secretRef});
    if(res.status===401){
      const message=await res.text();
      ctx.log.warn(message);
      throw new ModelError("auth",message,{cause:new Error(message)});
    }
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

export type CredentialTrace = { frames: (() => Buffer[])[]; warn: (...args: unknown[]) => void };
type Launch = (
  bytes: Uint8Array,
  brokerFor: (revision: string, section: ExtensionPackageSection) => BrokerCall,
  trace: CredentialTrace,
) => Promise<{
  host: IsolatedModelHost;
  bind(host: IsolatedModelHost): ModelProvider;
  killOrg(): void;
}>;

export function credentialCases(launch: Launch, request: (text: string) => ModelRequest) {
  describe("credentialed fixture", () => {
    const warn = vi.fn();
    const trace: CredentialTrace = { frames: [], warn };
    const failures: unknown[] = [];
    function record(error: unknown): never {
      failures.push(error);
      throw error;
    }
    const refusals = new Set<string>();
    let arrivals = 0;
    const observed = new Set<string>();
    // Include non-enumerable message, details and nested causes. Never print the captured bytes.
    function checkCanaries() {
      const text = inspect([warn.mock.calls, failures], {
        showHidden: true,
        depth: null,
        maxArrayLength: null,
        maxStringLength: null,
        customInspect: false,
      });
      expect(trace.frames.length).toBeGreaterThanOrEqual(2);
      for (const read of trace.frames) {
        for (const [direction, bytes] of read().entries()) {
          expect(
            bytes.length,
            `socket ${trace.frames.indexOf(read)} direction ${direction}`,
          ).toBeGreaterThan(0);
          for (const key of [config.platformKey, config.key, rotated.key]) {
            for (const token of [key, Buffer.from(key).toString("base64")]) {
              expect(bytes.includes(token), "RPC canary").toBe(false);
              expect(text.includes(token), "diagnostic canary").toBe(false);
            }
          }
        }
      }
    }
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
      log: { warn },
    });
    const captured: string[] = [];
    let changed = false;
    let requireRotated = false;
    let staleRequests = 0;
    const current = () => (changed ? rotated : config);
    const replays: (() => Promise<unknown>)[] = [];
    let issuedForFetch: unknown;
    let claimed = false;
    let rotateAfterIssue = false;
    let inherited = false;
    let copyAfterIssue = false;
    const source = () => (inherited ? ("platform" as const) : ("copy" as const));
    let issued = 0;
    let codec: CodecInvocation<unknown, unknown> | undefined;
    let registry: ReturnType<typeof providerRegistryFor>;
    let kill: () => void;

    const limits = { runtime: { streamIdleMs: 10000 }, attachments: { requestMediaBytes: 1024 } };
    const listeners = () => getEventListeners(authority.signal, "abort").length;
    let hold: ((response: ServerResponse) => void) | undefined;
    const server = createServer(tls, (req, res) => {
      arrivals++;
      const path = req.url ?? "";
      const expected =
        path === "/platform" ? config.platformKey : requireRotated ? rotated.key : config.key;
      const placed =
        path === "/embed"
          ? req.headers["x-api-key"] === expected
          : req.headers.authorization === `Bearer ${expected}`;
      let size = 0;
      req.on("data", (chunk: Buffer) => {
        size += chunk.length;
      });
      req.on("end", () => {
        if (!placed) {
          if (requireRotated && req.headers.authorization === `Bearer ${config.key}`) {
            staleRequests++;
            // Exercise the broker's response redaction before the child logs the error.
            res.writeHead(401, { "content-type": "text/plain" }).end(`expired ${config.key}`);
          } else res.writeHead(401).end();
          return;
        }
        observed.add(`${path}:${expected === rotated.key ? "new" : "original"}`);
        if (path === "/stream" && size !== 70000) {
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
      const fixture = await launch(
        await archive(),
        (revision, section) => {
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
            ctx: { net, log: { warn } } as unknown as KernelExtensionContext,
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
            if (scope.model?.method === "model.stream" && method === "broker.net.fetch") {
              const opts = args[2] as { secretRef?: unknown };
              claimed = typeof issuedForFetch === "string" && opts.secretRef === issuedForFetch;
            }
            const result = await broker(method, args, scope, signal, requester).catch((error) => {
              if (method === "broker.secrets.configReference")
                refusals.add(`${scope.model?.method}:${args[0]}`);
              return record(error);
            });
            if (
              scope.model?.method === "model.stream" &&
              method === "broker.secrets.configReference" &&
              args[0] === "stream"
            ) {
              // Retain only a test closure over the exact requester and invocation. A fresh
              // callback signal isolates reference retirement from the original RPC ending.
              issuedForFetch = result;
              replays.push(() =>
                broker(
                  "broker.net.fetch",
                  [`${origin}/stream`, { method: "POST", headers: [] }, { secretRef: result }],
                  scope,
                  new AbortController().signal,
                  requester,
                ),
              );
              issued++;
              if (rotateAfterIssue && issued === 2) changed = true;
              if (copyAfterIssue && issued === 2) inherited = false;
            }
            return result;
          };
        },
        trace,
      );
      kill = fixture.killOrg;
      const impl = fixture.bind({
        ...fixture.host,
        budget,
        config: async (orgId) => ({
          ok: true,
          config: orgId ? current() : config,
          source: orgId ? source() : "platform",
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
          effective: { get: async () => ({ ok: true, config: current(), source: source() }) },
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
      checkCanaries();
    });
    const ref = (model: string) => ({ provider: "model-fake", model });
    it("rejects cross-scope and wrong-operation placements and uses the declared headers", async () => {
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
      expect(observed.has("/embed:original")).toBe(true);
      for (const denial of [
        "model.listModels:platform",
        "model.listModels:org",
        "model.stream:platform",
        "model.stream:embed",
        "model.embed:platform",
        "model.embed:image",
        "model.generateImage:platform",
        "model.generateImage:stream",
      ])
        expect.soft(refusals.has(denial), denial).toBe(true);
      expect(captured.slice(-4)).toEqual(["/org", "/embed", "/org", "/generateImage"]);
    });
    async function complete(provider: BoundProvider) {
      let count = 0;
      try {
        for await (const event of provider.stream(request("echo:test"), {
          signal: lifetime.signal,
        }))
          if (event.type === "message_complete") count++;
      } catch (error) {
        record(error);
      }
      return count;
    }
    it("keeps canaries off both RPC directions, warnings and errors after success, refusal and 401", async () => {
      const { provider } = await registry.resolve("a", ref("fake-1"));
      expect(await complete(provider)).toBe(1);
      expect(observed.has("/stream:original")).toBe(true);
      expect(refusals.has("model.stream:platform")).toBe(true);
      requireRotated = true;
      const before = staleRequests;
      try {
        await expect(complete(provider)).rejects.toMatchObject({ kind: "auth" });
        expect(staleRequests).toBe(before + 1);
        expect(warn).toHaveBeenCalledWith(
          "Broker removed a reflected credential from an outbound response",
        );
        checkCanaries();
      } finally {
        requireRotated = false;
      }
    });
    it("uses the rotated key on a fresh listing and stream after the old key is refused", async () => {
      const { provider } = await registry.resolve("a", ref("fake-1"));
      const before = staleRequests;
      requireRotated = true;
      try {
        await expect(complete(provider)).rejects.toMatchObject({ kind: "auth" });
        expect(staleRequests).toBe(before + 1);
        changed = true;
        const fresh = await registry.resolve("a", ref("fake-1"));
        expect(await complete(fresh.provider)).toBe(1);
        expect(observed.has("/org:new")).toBe(true);
        expect(observed.has("/stream:new")).toBe(true);
        expect(staleRequests).toBe(before + 1);
      } finally {
        changed = false;
        requireRotated = false;
      }
    });
    it("allows inherited public discovery and chat but rejects a switch to an identical org copy", async () => {
      inherited = true;
      try {
        const before = captured.length;
        const { provider } = await registry.resolve("a", ref("fake-1"));
        expect(await complete(provider)).toBe(1);
        expect(captured.slice(before)).toEqual(["/org", "/stream"]);
        issued = 0;
        copyAfterIssue = true;
        const count = arrivals;
        await expect(complete(provider)).rejects.toMatchObject({ kind: "aborted" });
        expect(issued).toBe(2);
        expect(arrivals).toBe(count);
        expect(codec?.referenceCount).toBe(0);
      } finally {
        inherited = false;
        copyAfterIssue = false;
      }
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
            .next()
            .catch(record),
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
        replays.length = 0;
        claimed = false;
        issuedForFetch = undefined;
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
        })().catch(record);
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
          expect(claimed).toBe(true);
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
          // The second handle reached HTTPS. The first was still unclaimed at retirement.
          expect(replays).toHaveLength(2);
          const before = arrivals;
          for (const retry of replays) await expect(retry().catch(record)).rejects.toThrow();
          expect(arrivals).toBe(before);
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
