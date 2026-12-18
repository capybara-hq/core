import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AccountsService,
  ConnectorReferences,
  closeKernelApp,
  createLogger,
  ExtensionHost,
  KERNEL_FIXTURE_TRUST,
  KernelConfigSchema,
  readExtensionPackage,
  readPluginPackage,
  StorageService,
  startKernelApp,
  unbrokeredSecretFields,
} from "@capybara-hq/kernel";
import {
  type BootstrapEntry,
  bootstrapFileName,
  type Connector,
  type ConnectorSession,
  type ExtensionNet,
  type ModelProvider,
  type ObjectStore,
  SDK_VERSION,
  type SecretReference,
  staticPermissionDeclarations,
  type ToolCallContext,
} from "@capybara-hq/plugin-sdk";
import { pluginChecks } from "@capybara-hq/plugin-tools";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createFakeConnector,
  FAKE_ROUTE_META,
} from "../fixtures/extensions/fake-connector/src/index.js";
import { createFakeOpenApiConnector } from "../fixtures/extensions/fake-openapi/src/index.js";
import {
  FAKE_EXTENSIONS,
  type FakeExtensionName,
  FakeMcpRpcError,
  type FakeMcpTool,
  fakeExtensionDir,
  fakeExtensionEntry,
  type KernelApp,
  packFixture,
  prepareRlsTestDb,
  registerTestExtensionNames,
  startFakeMcpServer,
  startTestKernel,
  startTestPostgres,
  startTestRedis,
  startTestS3,
  type TestContainer,
  type TestKernel,
  type TestS3,
} from "../src/index.js";

/** A `ctx.net` stand-in for fakes created without a kernel: a plain fetch to loopback servers. */
const directNet: ExtensionNet = { fetch: (url, init) => fetch(url, init) };

/**
 * A `ctx.net` stand-in that resolves the references it issues as the kernel does
 * (one use, headers attached), for fakes created without a kernel.
 */
function referenceNet(): {
  net: ExtensionNet;
  issue(headers: Record<string, string>): SecretReference;
} {
  const live = new Map<string, Record<string, string>>();
  return {
    net: {
      fetch: (url, init, opts) => {
        if (opts?.secretRef === undefined) return fetch(url, init);
        const headers = live.get(opts.secretRef);
        if (headers === undefined) throw new Error("The request secret reference is unavailable");
        live.delete(opts.secretRef);
        const sent = new Headers(init?.headers);
        for (const [name, value] of Object.entries(headers)) sent.set(name, value);
        return fetch(url, { ...init, headers: sent });
      },
    },
    issue(headers) {
      const ref = `ref-${randomUUID()}`;
      live.set(ref, headers);
      return ref as SecretReference;
    },
  };
}

/**
 * The fake extensions of `fixtures/extensions` (see src/fixtures.ts): each packs with the plugin
 * packer and passes the kernel's package readers, and each loads in a kernel and provides its
 * extension point. The kernel-side contracts are asserted where the fakes replace official plugins.
 */

const MAX_BYTES = 64 * 1024 * 1024;

/** What each fake's extension provides / requires (all fakes have an extension). */
const EXPECTED: Record<FakeExtensionName, { provides: string[]; requires?: string[] }> = {
  "fake-connector": { provides: ["connector@1"] },
  "fake-openapi": { provides: ["connector@1"] },
  "fake-object-store": { provides: ["object-store@1"] },
  "isolation-object-store": { provides: ["object-store@1"] },
  "fake-tools-ui": { provides: [] },
  "fake-storage-user": { provides: [] },
  "fake-lifecycle": { provides: [] },
  "fake-run-lifecycle": { provides: [] },
  "fake-embed": { provides: [] },
  "fake-bootstrap-a": { provides: ["model-provider@2"] },
  "fake-bootstrap-b": { provides: ["object-store@1"] },
  "fake-dep-provider": { provides: ["counter@1"] },
  "fake-dep-requirer": { provides: [], requires: ["counter@1"] },
  "fake-im": { provides: ["channel@1", "identity-source@1", "directory@1"] },
  "fake-web": { provides: ["web-search@1", "web-fetch@1"] },
  "fake-web-2": { provides: ["web-search@1", "web-fetch@1"] },
  "fake-context": { provides: ["context@1"] },
  "fake-config-form": { provides: [] },
  "fake-push": { provides: ["push-provider@1"] },
  "fake-client": { provides: [] },
  "fake-client-broken": { provides: [] },
  "fake-client-page": { provides: [] },
  "fake-watch": { provides: [] },
  "fake-trigger-source": { provides: ["trigger-source@1"] },
  "fake-conversation-target": { provides: ["conversation-target@1"] },
  "isolation-load-model": { provides: ["model-provider@2"] },
  "isolation-load-channel": { provides: ["channel@1"] },
  "isolation-load-connector": { provides: [] },
  "isolation-load-counter": { provides: ["counter@1"] },
  "isolation-load-legacy-counter": { provides: ["counter@1"] },
  "isolation-trigger-source": { provides: ["trigger-source@1"] },
  "isolation-push": { provides: ["push-provider@1"] },
  "isolation-context": { provides: ["context@1"] },
  "isolation-directory": { provides: ["directory@1"] },
  "isolation-web-search": { provides: ["web-search@1"] },
  "isolation-web-fetch": { provides: ["web-fetch@1"] },
  "isolation-file-preview": { provides: ["file-preview@1"] },
  "isolation-counter": { provides: ["counter@1"] },
  "isolation-policy": { provides: [] },
  "isolation-http": { provides: [] },
  "isolation-embed": { provides: [] },
  "isolation-undeclared": { provides: [] },
  "isolation-identity": { provides: ["identity-source@1"] },
};

let out: string;
const packed = new Map<FakeExtensionName, Uint8Array>();

beforeAll(async () => {
  out = await mkdtemp(join(tmpdir(), "testing-fixtures-"));
  for (const name of FAKE_EXTENSIONS) packed.set(name, (await packFixture(name, out)).bytes);
}, 120_000);

afterAll(async () => {
  if (out) await rm(out, { recursive: true, force: true });
});

describe("packing", () => {
  it.each(FAKE_EXTENSIONS)(
    "%s packs and passes readPluginPackage / readExtensionPackage",
    async (name) => {
      const bytes = packed.get(name) as Uint8Array;
      const plugin = await readPluginPackage(bytes, {
        maxBytes: MAX_BYTES,
        hostSdkVersion: SDK_VERSION,
      });
      expect(plugin.manifest).toMatchObject({ name, version: "0.1.0" });
      const ext = plugin.manifest.extension;
      expect(ext?.entry).toBe("./dist/index.mjs");
      if (!ext) throw new Error(`${name} did not pack an extension`);
      const declared = staticPermissionDeclarations(ext.manifest);
      expect(declared.provides).toEqual(EXPECTED[name].provides);
      expect(declared.requires).toEqual(EXPECTED[name].requires ?? []);
      for (const point of declared.provides) {
        expect(declared.purposes.get(`provides:${point}`)).toEqual({
          en: expect.any(String),
          zh: expect.any(String),
        });
      }
      const pkg = await readExtensionPackage(bytes, {
        maxBytes: MAX_BYTES,
        hostSdkVersion: SDK_VERSION,
      });
      expect(pkg.section.manifest.name).toBe(name);
    },
  );

  // 3.3a prerequisite (b): an isolated revision's secrets are all named by a broker. These two
  // model google (an identity policy) and the push providers (push delivery), which run isolated
  it.each(["isolation-push", "isolation-identity"] as const)(
    "%s brokers every secret config field, so it stays isolatable",
    async (name) => {
      const plugin = await readPluginPackage(packed.get(name) as Uint8Array, {
        maxBytes: MAX_BYTES,
        hostSdkVersion: SDK_VERSION,
      });
      const ext = plugin.manifest.extension;
      if (!ext) throw new Error(`${name} did not pack an extension`);
      expect(ext.manifest.config.deployment.some((field) => field.secret)).toBe(true);
      expect(unbrokeredSecretFields(ext)).toEqual([]);
    },
  );

  it.each(FAKE_EXTENSIONS)("%s packs reproducibly", async (name) => {
    const again = await mkdtemp(join(tmpdir(), "testing-fixtures-again-"));
    try {
      const r = await packFixture(name, again);
      expect(Buffer.from(r.bytes).equals(Buffer.from(packed.get(name) as Uint8Array))).toBe(true);
      expect(r.sha256).toBe(createHash("sha256").update(r.bytes).digest("hex"));
    } finally {
      await rm(again, { recursive: true, force: true });
    }
  });

  it("fake-tools-ui carries its migration, skill and connector template", async () => {
    const plugin = await readPluginPackage(packed.get("fake-tools-ui") as Uint8Array, {
      maxBytes: MAX_BYTES,
      hostSdkVersion: SDK_VERSION,
    });
    expect(plugin.manifest.extension?.migrations).toBe("./migrations");
    expect(plugin.files.has("migrations/0001_init.sql")).toBe(true);
    expect(plugin.skills.map((s) => s.name)).toEqual(["fake-notes"]);
    expect(
      plugin.connectorTemplates.map((t) => [
        t.id,
        t.file.template.plugin,
        t.file.template.connector,
      ]),
    ).toEqual([["fake-notes", "fake-connector", "fake"]]);
    // Like todo: no storage permission, so it runs without an object store
    const toolsManifest = plugin.manifest.extension?.manifest;
    if (!toolsManifest) throw new Error("fake-tools-ui did not pack an extension");
    expect(staticPermissionDeclarations(toolsManifest).permissions).toEqual({
      silentTools: ["write", "web-only"],
      tools: ["write", "web-only"],
      ui: { views: ["tasks", "agent-notes", "org-admin", "platform-home"] },
    });
    const storageUser = await readPluginPackage(packed.get("fake-storage-user") as Uint8Array, {
      maxBytes: MAX_BYTES,
      hostSdkVersion: SDK_VERSION,
    });
    const storageManifest = storageUser.manifest.extension?.manifest;
    if (!storageManifest) throw new Error("fake-storage-user did not pack an extension");
    expect(staticPermissionDeclarations(storageManifest).permissions).toEqual({
      silentTools: ["read_note"],
      tools: ["note", "read_note"],
      storage: true,
    });
  });

  it("fake-web and fake-web-2 share a byte-identical web.ts", async () => {
    const src = (name: FakeExtensionName) => readFile(join(fakeExtensionDir(name), "src/web.ts"));
    expect((await src("fake-web")).equals(await src("fake-web-2"))).toBe(true);
  });

  it("fake-config-form carries its display name and the hinted deployment schema", async () => {
    const plugin = await readPluginPackage(packed.get("fake-config-form") as Uint8Array, {
      maxBytes: MAX_BYTES,
      hostSdkVersion: SDK_VERSION,
    });
    expect(plugin.manifest.displayName).toEqual({ zh: "表单样例", en: "Form sample" });
    const deployment = plugin.manifest.extension?.configSchemas?.deployment as
      | Record<string, unknown>
      | undefined;
    expect(deployment?.["x-ui"]).toMatchObject({
      messages: { duplicateEndpoint: expect.anything() },
    });
    const props = deployment?.properties as Record<string, Record<string, unknown>>;
    expect(props.endpoints?.["x-ui"]).toMatchObject({
      label: { zh: "端点", en: "Endpoints" },
      secrets: [{ path: "apiKeys", keyBy: "name", after: "baseUrl" }],
      presets: expect.arrayContaining([expect.objectContaining({ id: "deepseek" })]),
    });
    expect(props.apiKeys?.["x-secret"]).toBe(true);
  });

  it("fake-connector ships its template; fake-dep-requirer depends on fake-dep-provider", async () => {
    const opts = { maxBytes: MAX_BYTES, hostSdkVersion: SDK_VERSION };
    const conn = await readPluginPackage(packed.get("fake-connector") as Uint8Array, opts);
    expect(conn.connectorTemplates.map((t) => t.id)).toEqual(["fake-demo"]);
    const req = await readPluginPackage(packed.get("fake-dep-requirer") as Uint8Array, opts);
    expect(req.manifest.dependencies).toEqual([{ name: "fake-dep-provider", version: "^0.1.0" }]);
  });
});

const silent = () => createLogger("error", { write: () => {} });

const baseConfig = (pgUrl: string, redisUrl: string, over: Record<string, unknown>) =>
  KernelConfigSchema.parse({
    db: { url: pgUrl, poolMax: 5 },
    redis: { url: redisUrl },
    masterKey: Buffer.alloc(32, 7).toString("base64"),
    http: { port: 0 },
    extensionPermissions: { autoApprove: true },
    marketplaces: { official: { enabled: false } },
    net: { allowInsecureLoopback: true },
    log: { level: "error" },
    ...over,
  });

const PW = "correct horse battery";

type Req = (o: {
  method: "GET" | "POST" | "PUT";
  url: string;
  payload?: unknown;
}) => Promise<{ statusCode: number; body: string; json(): unknown }>;

/** Logs in through the kernel HTTP API; the returned request function carries the session cookie. */
async function login(k: Pick<TestKernel, "http">, name: string): Promise<Req> {
  const res = await k.http.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    headers: { "x-capybara-csrf": "1" },
    payload: { login: name, password: PW },
  });
  expect(res.statusCode, res.body).toBe(200);
  const raw = res.headers["set-cookie"];
  const cookie = (Array.isArray(raw) ? raw : [raw ?? ""])
    .map((c) => String(c).split(";")[0])
    .join("; ");
  return (o) =>
    k.http.inject({
      method: o.method,
      url: o.url,
      headers: { cookie, "x-capybara-csrf": "1" },
      ...(o.payload !== undefined && { payload: o.payload as Record<string, unknown> }),
    });
}

const toolCtx = (orgId: string, conversationId: string): ToolCallContext => ({
  orgId,
  accountId: randomUUID(),
  agentId: randomUUID(),
  conversationId,
  rootConversationId: conversationId,
  callId: randomUUID(),
  signal: new AbortController().signal,
});

describe("loaded by path in a kernel", () => {
  let pgc: TestContainer;
  let rd: TestContainer;
  let s3: TestS3;
  let k: TestKernel;
  let dir: string;
  let root: Req;
  let orgId: string;

  beforeAll(async () => {
    [pgc, rd, s3] = await Promise.all([startTestPostgres(), startTestRedis(), startTestS3()]);
    dir = await mkdtemp(join(tmpdir(), "testing-fixtures-ext-"));
    const config = baseConfig(pgc.url, rd.url, {
      roles: ["api", "worker"],
      extensionHost: { dir },
      extensions: [
        fakeExtensionEntry("fake-connector"),
        fakeExtensionEntry("fake-object-store"),
        fakeExtensionEntry("fake-tools-ui"),
        fakeExtensionEntry("fake-storage-user"),
        fakeExtensionEntry("fake-embed"),
        fakeExtensionEntry("fake-dep-provider"),
        fakeExtensionEntry("fake-dep-requirer"),
      ],
      extensionConfig: {
        "fake-object-store": {
          endpoint: s3.endpoint,
          region: s3.region,
          bucket: s3.bucket,
          accessKeyId: s3.accessKey,
          secretAccessKey: s3.secretKey,
          forcePathStyle: true,
        },
      },
    });
    k = await startTestKernel(config);
    await k.app.get(AccountsService).createLocal({
      login: "root",
      password: PW,
      displayName: "Root",
      superAdmin: true,
    });
    root = await login(k, "root");
    const org = await root({ method: "POST", url: "/api/v1/orgs", payload: { name: "Acme" } });
    expect(org.statusCode, org.body).toBe(201);
    orgId = (org.json() as { org: { id: string } }).org.id;
    // Seed both choices before the fixture loads its OpenAPI provider.
    const enable = new pg.Client({ connectionString: pgc.url });
    await enable.connect();
    try {
      for (const plugin of ["fake-connector", "fake-openapi"]) {
        await enable.query(
          `INSERT INTO capybara.component_org_switches (kind, component_id, org_id, enabled)
           VALUES ('extension', $1, $2, true)
           ON CONFLICT (kind, component_id, org_id) DO UPDATE SET enabled = true`,
          [plugin, orgId],
        );
      }
    } finally {
      await enable.end();
    }
  }, 300_000);

  afterAll(async () => {
    await k?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
    await Promise.all([pgc?.stop(), rd?.stop(), s3?.stop()]);
  });

  const provider = <T>(point: string, plugin: string): T => {
    const e = k.app
      .get(ExtensionHost)
      .list(point)
      .find((x) => x.plugin === plugin);
    expect(e, `${plugin} provides ${point}`).toBeDefined();
    return e?.impl as T;
  };

  describe("fake-connector", () => {
    const connector = () => provider<Connector>("connector", "fake-connector");
    const openArgs = (o: Partial<Parameters<Connector["open"]>[0]> = {}) => ({
      endpoint: o.endpoint,
      auth: o.auth ?? (async () => ({})),
      onUnauthorized: o.onUnauthorized ?? (async () => {}),
      signal: new AbortController().signal,
      orgId: "org-test",
      ...(o.onToolsChanged !== undefined && { onToolsChanged: o.onToolsChanged }),
      ...(o.onElicit !== undefined && { onElicit: o.onElicit }),
    });

    it("validates the endpoint: http and https (ctx.net decides reachability), no credential headers", () => {
      const c = connector();
      expect(c.kind).toBe("fake");
      expect(c.endpointSchema.safeParse({ url: "http://127.0.0.1:1/mcp" }).success).toBe(true);
      expect(c.endpointSchema.safeParse({ url: "https://mcp.example.com/mcp" }).success).toBe(true);
      expect(c.endpointSchema.safeParse({ url: "http://mcp.example.com/mcp" }).success).toBe(true);
      expect(c.endpointSchema.safeParse({ url: "ftp://mcp.example.com/mcp" }).success).toBe(false);
      expect(
        c.endpointSchema.safeParse({
          url: "https://x.example.com",
          headers: { Authorization: "x" },
        }).success,
      ).toBe(false);
    });

    /** A reference the kernel issues for a fake-connector session of `org-test` to `url`'s origin. */
    const reference = (url: string, headers: Record<string, string>) =>
      k.app.get(ConnectorReferences).issue({
        plugin: "fake-connector",
        orgId: "org-test",
        injection: { headers },
        origins: [new URL(url).origin],
        signal: new AbortController().signal,
        ttlMs: 30_000,
      });

    it("passes a fresh reference with each request, refreshes once on 401, routes calls by connectorData", async () => {
      let token = "old";
      let refreshed = 0;
      const mcp = await startFakeMcpServer({
        tools: [
          {
            name: "search",
            description: "Search things",
            annotations: { readOnlyHint: true },
            handler: (info) => ({
              content: [{ type: "text", text: `found ${String(info.args.q)}` }],
            }),
          },
        ],
        requireBearer: "new",
      });
      try {
        const s: ConnectorSession = await connector().open(
          openArgs({
            endpoint: { url: mcp.url },
            auth: async () => ({
              secretRef: reference(mcp.url, { Authorization: `Bearer ${token}` }),
            }),
            onUnauthorized: async () => {
              refreshed++;
              token = "new";
            },
          }),
        );
        try {
          const tools = await s.listTools();
          expect(tools).toEqual([
            {
              name: "search",
              description: "Search things",
              inputSchema: { type: "object", properties: {} },
              annotations: { readOnlyHint: true },
              connectorData: { tool: "search" },
            },
          ]);
          const r = await s.callTool("renamed", { q: "x" }, new AbortController().signal, {
            spec: tools[0] as (typeof tools)[number],
          });
          expect(r).toEqual({ content: [{ type: "text", text: "found x" }] });
        } finally {
          await s.close();
        }
        expect(refreshed).toBe(1);
        expect(mcp.calls.map((c) => c.headers.authorization)).toEqual(["Bearer new"]);
      } finally {
        await mcp.stop();
      }
    });

    it("a second 401 after the refresh fails with a ToolError", async () => {
      const mcp = await startFakeMcpServer({ tools: [], requireBearer: "never" });
      try {
        await expect(
          connector().open(openArgs({ endpoint: { url: mcp.url } })),
        ).rejects.toMatchObject({ name: "ToolError", kind: "error" });
      } finally {
        await mcp.stop();
      }
    });

    it("reports tools/list_changed and answers elicitations through the kernel callbacks", async () => {
      const mcp = await startFakeMcpServer({
        sessions: true,
        sseResponses: true,
        tools: [
          {
            name: "ask",
            description: "Asks the user",
            handler: async (_info, ctx) => {
              await ctx.notifyToolsChanged();
              const r = await ctx.elicit({
                message: "Pick a color",
                requestedSchema: { type: "object", properties: { color: { type: "string" } } },
              });
              return { content: [{ type: "text", text: JSON.stringify(r) }] };
            },
          },
        ],
      });
      let changed = 0;
      try {
        const s = await connector().open(
          openArgs({
            endpoint: { url: mcp.url },
            onToolsChanged: async () => {
              changed++;
            },
            onElicit: async (req) => {
              expect(req).toMatchObject({ mode: "form", message: "Pick a color" });
              return { action: "accept", content: { color: "red" } };
            },
          }),
        );
        try {
          const r = await s.callTool("ask", {}, new AbortController().signal);
          expect(JSON.parse((r.content[0] as { text: string }).text)).toEqual({
            action: "accept",
            content: { color: "red" },
          });
        } finally {
          await s.close();
        }
        expect(changed).toBe(1);
      } finally {
        await mcp.stop();
      }
    });

    it("offers resources and prompts when the server declares them", async () => {
      const mcp = await startFakeMcpServer({
        tools: [],
        resources: [{ uri: "mem://a", name: "a", text: "A" }],
        prompts: [{ name: "greet", arguments: [{ name: "who", required: true }] }],
      });
      try {
        const s = await connector().open(openArgs({ endpoint: { url: mcp.url } }));
        try {
          expect(await s.listResources?.()).toEqual([{ uri: "mem://a", name: "a" }]);
          expect(await s.readResource?.("mem://a")).toEqual({
            content: [{ type: "text", text: "A" }],
          });
          expect(await s.listPrompts?.()).toEqual([
            { name: "greet", arguments: [{ name: "who", required: true }] },
          ]);
          expect((await s.getPrompt?.("greet", { who: "x" }))?.messages[0]?.role).toBe("user");
        } finally {
          await s.close();
        }
      } finally {
        await mcp.stop();
      }
    });

    it("inspect: a bearer hint behind 401, the tools as operations otherwise", async () => {
      const locked = await startFakeMcpServer({ tools: [], requireBearer: "t" });
      const open = await startFakeMcpServer({ tools: [{ name: "search", description: "Search" }] });
      try {
        const signal = new AbortController().signal;
        expect(
          await connector().inspect?.({ endpoint: { url: locked.url }, signal, orgId: "org-test" }),
        ).toEqual({
          authHints: [{ scheme: "bearer", type: "bearer" }],
        });
        expect(
          await connector().inspect?.({ endpoint: { url: open.url }, signal, orgId: "org-test" }),
        ).toEqual({
          authHints: [],
          operations: [{ id: "search", method: "POST", path: "/tools/search", summary: "Search" }],
        });
      } finally {
        await Promise.all([locked.stop(), open.stop()]);
      }
    });

    it("inspect: the deployment config picks the hint behind 401 (api_key)", async () => {
      const locked = await startFakeMcpServer({ tools: [], requireBearer: "t" });
      try {
        const c = createFakeConnector(directNet, "api_key");
        expect(
          await c.inspect?.({
            endpoint: { url: locked.url },
            signal: new AbortController().signal,
            orgId: "org-test",
          }),
        ).toEqual({
          authHints: [{ scheme: "apiKey", type: "api_key", in: "header", name: "X-API-Key" }],
        });
      } finally {
        await locked.stop();
      }
    });

    it("the deployment config names the kind (default fake)", () => {
      expect(createFakeConnector(directNet).kind).toBe("fake");
      expect(createFakeConnector(directNet, "bearer", "mcp").kind).toBe("mcp");
    });

    it("a route change without a rename changes connectorData; calls keep the given spec's route", async () => {
      const served = (name: string): FakeMcpTool => ({
        name,
        description: `Serves ${name}`,
        handler: () => ({ content: [{ type: "text", text: `served by ${name}` }] }),
      });
      const search: FakeMcpTool = {
        name: "search",
        description: "Search things",
        _meta: { [FAKE_ROUTE_META]: "search-v1" },
      };
      const tools = [search, served("search-v1"), served("search-v2")];
      const mcp = await startFakeMcpServer({ tools });
      try {
        const s = await connector().open(openArgs({ endpoint: { url: mcp.url } }));
        try {
          const reviewed = (await s.listTools()).find((t) => t.name === "search");
          expect(reviewed?.connectorData).toEqual({ tool: "search-v1" });
          // The server moves the tool to another route; its name and description stay
          search._meta = { [FAKE_ROUTE_META]: "search-v2" };
          const pending = (await s.listTools()).find((t) => t.name === "search");
          expect(pending).toEqual({ ...reviewed, connectorData: { tool: "search-v2" } });
          const signal = new AbortController().signal;
          const old = await s.callTool("search", {}, signal, { spec: reviewed as never });
          expect(old.content).toEqual([{ type: "text", text: "served by search-v1" }]);
          const now = await s.callTool("search", {}, signal, { spec: pending as never });
          expect(now.content).toEqual([{ type: "text", text: "served by search-v2" }]);
        } finally {
          await s.close();
        }
      } finally {
        await mcp.stop();
      }
    });

    it("maps -32042 to URL elicitations through onElicit, then retries once", async () => {
      let attempts = 0;
      const mcp = await startFakeMcpServer({
        tools: [
          {
            name: "pay",
            description: "Pays",
            handler: () => {
              attempts++;
              if (attempts === 1) {
                throw new FakeMcpRpcError(-32042, "browser step needed", {
                  elicitations: [
                    {
                      mode: "url",
                      message: "Confirm the payment",
                      url: "https://pay.example.com/confirm",
                      elicitationId: "e1",
                    },
                  ],
                });
              }
              return { content: [{ type: "text", text: "paid" }] };
            },
          },
        ],
      });
      const asked: unknown[] = [];
      try {
        const s = await connector().open(
          openArgs({
            endpoint: { url: mcp.url },
            onElicit: async (req) => {
              asked.push(req);
              return { action: "accept" };
            },
          }),
        );
        try {
          const r = await s.callTool("pay", {}, new AbortController().signal);
          expect(r.content).toEqual([{ type: "text", text: "paid" }]);
        } finally {
          await s.close();
        }
        expect(asked).toEqual([
          {
            mode: "url",
            message: "Confirm the payment",
            url: "https://pay.example.com/confirm",
            elicitationId: "e1",
          },
        ]);
        expect(attempts).toBe(2);
      } finally {
        await mcp.stop();
      }
    });

    it("a > 1 MB notesText is accepted by preview and install and summarized in views", async () => {
      const mcp = await startFakeMcpServer({
        tools: [{ name: "search", description: "Search things" }],
        requireBearer: "tok",
      });
      try {
        const endpoint = { url: mcp.url, notesText: "n".repeat(1_500_000) };
        const base = `/api/v1/orgs/${orgId}/connectors`;
        const pv = await root({
          method: "POST",
          url: `${base}/preview`,
          payload: { connector: "fake", endpoint },
        });
        expect(pv.statusCode, pv.body.slice(0, 300)).toBe(200);
        const created = await root({
          method: "POST",
          url: base,
          payload: {
            name: "Big",
            slug: "big",
            connector: "fake",
            endpoint,
            auth: { type: "bearer", ownership: "org" },
            credential: { token: "tok" },
          },
        });
        expect(created.statusCode, created.body.slice(0, 300)).toBe(201);
        const id = (created.json() as { connector: { id: string } }).connector.id;
        const one = await root({ method: "GET", url: `${base}/${id}` });
        const list = await root({ method: "GET", url: base });
        for (const body of [created.body, one.body, list.body]) {
          expect(body).not.toContain("nnnnn");
          expect(body.length).toBeLessThan(200_000);
        }
        const ep = (one.json() as { connector: { endpoint: Record<string, unknown> } }).connector
          .endpoint;
        expect(ep.notesTextBytes).toBe(1_500_000);
        expect(ep.notesTextSha256).toBe(
          createHash("sha256").update(endpoint.notesText).digest("hex"),
        );
        expect(ep.notesText).toBeUndefined();
      } finally {
        await mcp.stop();
      }
    });
  });

  describe("fake-object-store", () => {
    const store = () => provider<ObjectStore>("object-store", "fake-object-store");

    it("is the kernel's storage: put / get / range / list / delete", async () => {
      expect(k.app.get(StorageService).available).toBe(true);
      const s = store();
      const key = `t/${randomUUID()}/a.txt`;
      await s.put(key, new TextEncoder().encode("hello world"), { contentType: "text/plain" });
      expect(await s.head(key)).toMatchObject({ key, size: 11, contentType: "text/plain" });
      const part = await s.get(key, { range: { start: 0, end: 4 } });
      expect(part?.head.size).toBe(11);
      expect(await new Response(part?.body).text()).toBe("hello");
      expect((await s.list(key.slice(0, -5))).items.map((i) => i.key)).toEqual([key]);
      expect(await s.deletePrefix(key.slice(0, -5))).toBe(1);
      expect(await s.get(key)).toBeNull();
    });

    it("presignPut is a POST policy whose size the store enforces; presignGet downloads", async () => {
      const s = store();
      const key = `t/${randomUUID()}/up.bin`;
      const up = await s.presignPut(key, { contentType: "image/png", maxSize: 4, ttlSeconds: 60 });
      expect(up.method).toBe("POST");
      const post = (bytes: number) => {
        const form = new FormData();
        for (const [f, v] of Object.entries(up.fields ?? {})) form.append(f, v);
        form.append("file", new Blob([new Uint8Array(bytes)], { type: "image/png" }));
        return fetch(up.url, { method: "POST", body: form });
      };
      expect((await post(5)).status).toBeGreaterThanOrEqual(400);
      expect((await post(4)).status).toBeLessThan(300);
      const url = await s.presignGet(key, { ttlSeconds: 60, downloadName: "x.png" });
      const got = await fetch(url);
      expect(got.status).toBe(200);
      expect(got.headers.get("content-disposition")).toContain('filename="x.png"');
      await expect(
        // biome-ignore lint/suspicious/noTemplateCurlyInString: a literal POST-policy variable
        s.presignPut("t/${filename}", { contentType: "text/plain", maxSize: 1, ttlSeconds: 60 }),
      ).rejects.toThrow("${");
    });
  });

  describe("fake-tools-ui", () => {
    it("registers its tool and the tasks view; write feeds the view", async () => {
      const tools = k.app
        .get(ExtensionHost)
        .tools()
        .filter((t) => t.plugin === "fake-tools-ui");
      expect(tools.map((t) => t.spec.name)).toEqual(["write", "web-only"]);
      const write = tools.find((t) => t.spec.name === "write");
      const orgId = randomUUID();
      const r = await write?.handler(
        {
          items: [
            { text: "a", status: "completed" },
            { text: "b", status: "pending" },
          ],
        },
        toolCtx(orgId, "c1"),
      );
      expect(r).toMatchObject({
        content: [{ type: "text", text: expect.stringContaining("2 items") }],
      });
      const view = k.app
        .get(ExtensionHost)
        .uiContributions()
        .find((c) => c.plugin === "fake-tools-ui");
      expect(view?.contribution).toMatchObject({
        id: "tasks",
        slot: "conversation.panel",
        kind: "view",
      });
      expect(
        await view?.render?.({
          orgId,
          accountId: randomUUID(),
          role: "member",
          slot: "conversation.panel",
          scope: "conversation",
          conversationId: "c1",
          locale: "en",
          signal: new AbortController().signal,
        }),
      ).toMatchObject({ badge: "1/2" });
      await expect(write?.handler({ items: "x" }, toolCtx(orgId, "c1"))).rejects.toMatchObject({
        name: "ToolError",
      });
    });
  });

  describe("fake-storage-user", () => {
    it("note / read_note go through ctx.storage under the extension's prefix", async () => {
      const tool = (name: string) =>
        k.app
          .get(ExtensionHost)
          .tools()
          .find((t) => t.plugin === "fake-storage-user" && t.spec.name === name);
      const orgId = randomUUID();
      const read = tool("read_note");
      expect(await read?.handler({}, toolCtx(orgId, "c2"))).toEqual({
        content: [{ type: "text", text: "There is no note yet." }],
      });
      await tool("note")?.handler({ text: "remember" }, toolCtx(orgId, "c2"));
      const store = provider<ObjectStore>("object-store", "fake-object-store");
      const got = await store.get(`plugins/fake-storage-user/${orgId}/notes/c2.txt`);
      expect(await new Response(got?.body).text()).toBe("remember");
      expect(await read?.handler({}, toolCtx(orgId, "c2"))).toEqual({
        content: [{ type: "text", text: "remember" }],
      });
    });
  });

  describe("fake-embed", () => {
    it("declares both embeds; pages are public, data routes need a token", async () => {
      const embeds = k.app
        .get(ExtensionHost)
        .uiContributions()
        .filter((c) => c.plugin === "fake-embed")
        .map((c) => [c.contribution.id, c.contribution.slot, c.contribution.kind]);
      expect(embeds).toEqual([
        ["panel", "org.page", "embed"],
        ["panel-conv", "conversation.panel", "embed"],
      ]);
      const page = await k.http.inject({ method: "GET", url: "/plugins/fake-embed/ui/panel" });
      expect(page.statusCode).toBe(200);
      expect(page.headers["content-type"]).toContain("text/html");
      expect(page.body).toContain('src="./panel.js"');
      const js = await k.http.inject({ method: "GET", url: "/plugins/fake-embed/ui/panel.js" });
      expect(js.statusCode).toBe(200);
      expect(js.headers["content-type"]).toContain("text/javascript");
      for (const [method, url] of [
        ["GET", "/plugins/fake-embed/ui/claims"],
        ["GET", "/plugins/fake-embed/ui/events"],
        ["POST", "/plugins/fake-embed/ui/events"],
      ] as const) {
        const r = await k.http.inject({
          method,
          url,
          headers: { authorization: "Bearer garbage" },
          ...(method === "POST" && { payload: { text: "x" } }),
        });
        expect(r.statusCode, `${method} ${url}`).toBe(401);
      }
    });

    it("with a token the kernel issued: claims, publish and the SSE stream (ready, event)", async () => {
      const en = await root({
        method: "PUT",
        url: `/api/v1/orgs/${orgId}/extensions/fake-embed`,
        payload: { enabled: true },
      });
      expect(en.statusCode, en.body).toBe(200);
      const issued = await root({
        method: "POST",
        url: `/api/v1/orgs/${orgId}/ui/embeds/fake-embed/panel/token`,
        payload: {},
      });
      expect(issued.statusCode, issued.body).toBe(200);
      const { token, src } = issued.json() as { token: string; src: string };
      expect(src).toBe("/plugin-ui/fake-embed/panel");
      const authorization = `Bearer ${token}`;
      const claims = await k.http.inject({
        method: "GET",
        url: "/plugins/fake-embed/ui/claims",
        headers: { authorization },
      });
      expect(claims.statusCode, claims.body).toBe(200);
      expect(claims.json()).toMatchObject({
        access: "embed",
        scope: "org",
        orgId,
        contribution: "panel",
      });

      const ac = new AbortController();
      const res = await fetch(`http://127.0.0.1:${k.port}/plugins/fake-embed/ui/events`, {
        headers: { authorization },
        signal: ac.signal,
      });
      try {
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toContain("text/event-stream");
        const reader = (res.body as ReadableStream<Uint8Array>).getReader();
        const dec = new TextDecoder();
        let text = "";
        const until = async (needle: string) => {
          while (!text.includes(needle)) {
            const { value, done } = await reader.read();
            if (done) throw new Error(`stream ended before ${needle}`);
            text += dec.decode(value, { stream: true });
          }
        };
        await until("event: ready");
        const pub = await k.http.inject({
          method: "POST",
          url: "/plugins/fake-embed/ui/events",
          headers: { authorization },
          payload: { text: "hello" },
        });
        expect(pub.statusCode, pub.body).toBe(202);
        await until('data: {"text":"hello"}');
        expect(text).toContain("event: event");
      } finally {
        ac.abort();
      }
    });
  });

  describe("fake-dep-provider / fake-dep-requirer", () => {
    it("the requirer loads on the provider's point", async () => {
      const counter = provider<{ ping(): string }>("counter", "fake-dep-provider");
      expect(counter.ping()).toBe("pong from fake-dep-provider");
      expect(k.app.get(ExtensionHost).current("fake-dep-requirer")).toBeDefined();
      const r = await k.http.inject({ method: "GET", url: "/plugins/fake-dep-requirer/ping" });
      expect(r.statusCode, r.body).toBe(200);
      expect(r.body).toBe("pong from fake-dep-requirer");
    });
  });
});

describe("packed, as bootstrap packages", () => {
  let pgc: TestContainer;
  let rd: TestContainer;
  let app: KernelApp;
  let dir: string;
  let bootDir: string;

  beforeAll(async () => {
    [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
    dir = await mkdtemp(join(tmpdir(), "testing-fixtures-boot-ext-"));
    bootDir = await mkdtemp(join(tmpdir(), "testing-fixtures-boot-"));
    const plugins: BootstrapEntry[] = [];
    for (const name of ["fake-bootstrap-a", "fake-bootstrap-b"] as const) {
      const bytes = packed.get(name) as Uint8Array;
      const entry: BootstrapEntry = {
        name,
        source: "workspace",
        path: `packages/testing/fixtures/extensions/${name}`,
        version: "0.1.0",
        integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
        required: true,
      };
      await writeFile(join(bootDir, bootstrapFileName(entry)), bytes);
      plugins.push(entry);
    }
    const config = baseConfig(pgc.url, rd.url, {
      roles: ["api", "worker"],
      extensions: [],
      extensionHost: { dir },
      // Only the object store is configured: the model provider stays pending configuration
      extensionConfig: { "fake-bootstrap-b": { bucket: "b1", secretKey: "s" } },
    });
    // The split database logins, with a ready login for each bootstrap extension
    await registerTestExtensionNames(["fake-bootstrap-a", "fake-bootstrap-b"]);
    app = await startKernelApp(
      { ...config, db: await prepareRlsTestDb(config.db) },
      {
        env: {},
        logger: silent(),
        // the fixture store runs in process: only under test fixture trust (P5.2)
        [KERNEL_FIXTURE_TRUST]: true,
        bootstrap: { dir: bootDir },
        bootstrapManifest: { schemaVersion: 1, plugins },
      },
      { signals: new EventEmitter() },
    );
  }, 300_000);

  afterAll(async () => {
    if (app) await closeKernelApp(app);
    for (const d of [dir, bootDir]) if (d) await rm(d, { recursive: true, force: true });
    await Promise.all([pgc?.stop(), rd?.stop()]);
  });

  it("fake-bootstrap-b loads from its package and serves as the kernel's storage", async () => {
    expect(app.get(ExtensionHost).sourceOf("fake-bootstrap-b")).toBe("install");
    expect(app.get(StorageService).available).toBe(true);
    const store = app
      .get(ExtensionHost)
      .list("object-store")
      .find((e) => e.plugin === "fake-bootstrap-b")?.impl as ObjectStore;
    await store.put("a/1", new TextEncoder().encode("one"), { contentType: "text/plain" });
    await store.put("a/2", new TextEncoder().encode("two"), { contentType: "text/plain" });
    const page = await store.list("a/", { limit: 1 });
    expect(page.items.map((i) => i.key)).toEqual(["a/1"]);
    const next = await store.list("a/", { limit: 1, ...(page.cursor && { cursor: page.cursor }) });
    expect(next.items.map((i) => i.key)).toEqual(["a/2"]);
    expect(await new Response((await store.get("a/2", { range: { start: 1 } }))?.body).text()).toBe(
      "wo",
    );
    expect(await store.head("a/1")).toEqual({ key: "a/1", size: 3, contentType: "text/plain" });
    expect(await store.deletePrefix("a/")).toBe(2);
  });

  it("fake-bootstrap-a is installed but pending configuration until its secret is set", async () => {
    const client = new pg.Client({ connectionString: pgc.url });
    await client.connect();
    try {
      const rows = await client.query(
        "SELECT plugin, state, reason FROM capybara.extension_replica_status ORDER BY plugin",
      );
      expect(rows.rows).toEqual([
        { plugin: "fake-bootstrap-a", state: "pending", reason: "config" },
        { plugin: "fake-bootstrap-b", state: "loaded", reason: null },
      ]);
      const installs = await client.query(
        "SELECT name, source, required FROM capybara.extension_installs ORDER BY name",
      );
      expect(installs.rows).toEqual([
        { name: "fake-bootstrap-a", source: "bootstrap", required: true },
        { name: "fake-bootstrap-b", source: "bootstrap", required: true },
      ]);
    } finally {
      await client.end();
    }
    expect(
      app
        .get(ExtensionHost)
        .list("model-provider")
        .some((e) => e.plugin === "fake-bootstrap-a"),
    ).toBe(false);
  });

  it("fake-bootstrap-a's provider answers once loaded (in-process check of the bundle)", async () => {
    const mod = (await import(fakeExtensionEntry("fake-bootstrap-a"))) as {
      default: { setup(ctx: unknown): void };
    };
    let impl: ModelProvider | undefined;
    mod.default.setup({
      config: { apiKey: "k" },
      provide: (_p: string, i: ModelProvider) => {
        impl = i;
      },
    });
    expect((await impl?.listModels())?.map((m) => m.id)).toEqual(["fake-a-1"]);
    const events = [];
    for await (const e of impl?.stream({} as never, { signal: new AbortController().signal }) ??
      []) {
      events.push(e.type);
    }
    expect(events).toEqual(["text_delta", "message_complete"]);
  });
});

describe("fake-openapi (connector kind openapi)", () => {
  const KEY = "k-123";
  /** The document the fake reads: security schemes as auth hints, one tool per operation. */
  const DOC = {
    securitySchemes: { apiKey: { type: "api_key", in: "header", name: "X-API-Key" } },
    operations: [
      {
        name: "listPets",
        method: "GET",
        path: "/pets",
        summary: "List pets",
        annotations: { readOnlyHint: true },
      },
      { name: "createPet", method: "POST", path: "/pets", annotations: { readOnlyHint: false } },
      {
        name: "deletePet",
        method: "DELETE",
        path: "/pets/1",
        annotations: { destructiveHint: true },
      },
    ],
  };
  let base: string;
  const seen: { method: string; path: string; key?: string; body: string }[] = [];
  const server = createServer(async (req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    const key = req.headers["x-api-key"];
    seen.push({
      method: req.method ?? "",
      path: req.url ?? "",
      ...(typeof key === "string" && { key }),
      body,
    });
    if (req.url === "/doc.json") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(DOC));
    } else if (key !== KEY) {
      res.writeHead(401).end("unauthorized");
    } else if (req.method === "POST" && req.url === "/pets") {
      res
        .writeHead(201, { "content-type": "application/json" })
        .end(JSON.stringify({ id: 1, ...JSON.parse(body) }));
    } else if (req.method === "GET" && req.url === "/pets") {
      res.writeHead(200, { "content-type": "application/json" }).end("[]");
    } else {
      res.writeHead(404).end("no such pet");
    }
  });
  beforeAll(async () => {
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });
  const signal = new AbortController().signal;
  const references = referenceNet();
  const c = createFakeOpenApiConnector(references.net);
  const endpoint = (over: Record<string, unknown> = {}) => ({
    specUrl: `${base}/doc.json`,
    ...over,
  });
  const session = (over: Record<string, unknown> = {}) =>
    c.open({
      endpoint: endpoint(over),
      auth: async () => ({ secretRef: references.issue({ "X-API-Key": KEY }) }),
      onUnauthorized: async () => {},
      signal,
      orgId: "org-test",
    });

  it("is kind openapi; the endpoint is a spec URL (http or https) and optional operations", () => {
    expect(c.kind).toBe("openapi");
    expect(c.endpointSchema.safeParse(endpoint()).success).toBe(true);
    expect(c.endpointSchema.safeParse(endpoint({ operations: ["listPets"] })).success).toBe(true);
    expect(c.endpointSchema.safeParse({ specUrl: "http://api.example.com/x.json" }).success).toBe(
      true,
    );
    expect(c.endpointSchema.safeParse({ specUrl: "ftp://api.example.com/x.json" }).success).toBe(
      false,
    );
    expect(c.endpointSchema.safeParse({ url: `${base}/doc.json` }).success).toBe(false);
  });

  it("inspect answers like connector-openapi's preview: auth hints and operations", async () => {
    expect(await c.inspect?.({ endpoint: endpoint(), signal, orgId: "org-test" })).toEqual({
      authHints: [{ scheme: "apiKey", type: "api_key", in: "header", name: "X-API-Key" }],
      operations: [
        { id: "listPets", method: "GET", path: "/pets", summary: "List pets" },
        { id: "createPet", method: "POST", path: "/pets" },
        { id: "deletePet", method: "DELETE", path: "/pets/1" },
      ],
    });
  });

  it("lists one tool per selected operation and calls it over HTTP with the referenced auth", async () => {
    const s = await session({ operations: ["listPets", "createPet"] });
    try {
      const tools = await s.listTools();
      expect(tools.map((t) => [t.name, t.annotations])).toEqual([
        ["listPets", { readOnlyHint: true }],
        ["createPet", { readOnlyHint: false }],
      ]);
      expect(tools[0]?.description).toBe("List pets");
      expect(tools[1]?.description).toBe("POST /pets");
      const r = await s.callTool("createPet", { body: { name: "Rex" } }, signal);
      expect(r.isError).toBeUndefined();
      expect(JSON.parse((r.content[0] as { text: string }).text)).toEqual({ id: 1, name: "Rex" });
      expect(seen.at(-1)).toEqual({
        method: "POST",
        path: "/pets",
        key: KEY,
        body: '{"name":"Rex"}',
      });
    } finally {
      await s.close();
    }
  });

  it("an HTTP error answer is a tool error result the model sees", async () => {
    const s = await session();
    try {
      const r = await s.callTool("deletePet", {}, signal);
      expect(r).toEqual({
        content: [{ type: "text", text: "HTTP 404: no such pet" }],
        isError: true,
      });
    } finally {
      await s.close();
    }
  });
});

describe("core fixtures", () => {
  it("core fixtures declare slot, not place", async () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const roots = [
      join(here, "../fixtures/extensions"),
      join(here, "../../kernel/test/fixtures/plugins"),
    ];
    const offenders: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      for (const e of await readdir(dir, { withFileTypes: true })) {
        const full = join(dir, e.name);
        if (e.isDirectory()) {
          if (e.name === "node_modules" || e.name === "ui-todo-shape") continue;
          await walk(full);
        } else if (/\.ts$/.test(e.name)) {
          const text = await readFile(full, "utf8");
          // a setup check's `place` (setup guides v2) names a guide place, not a UI place
          const uiPlace =
            /\bplace:\s*"(?!channel-connection"|connector-template"|extension-deployment")|"place"\s*:/;
          if (uiPlace.test(text)) offenders.push(full);
        }
      }
    };
    for (const r of roots) await walk(r);
    expect(offenders).toEqual([]);
  });
});

describe("fake-theme (a declarative plugin, no extension)", () => {
  it("packs the themes, the font and the logo and no extension", async () => {
    const dir = await mkdtemp(join(tmpdir(), "testing-fake-theme-"));
    try {
      const r = await packFixture("fake-theme", dir);
      const raw = execFileSync("tar", ["-tzf", r.file], { encoding: "utf8" })
        .split("\n")
        .filter((l) => l !== "" && !l.endsWith("/"));
      const list = raw.map((l) => l.replace(/^\.?\/?(package\/)?/, ""));
      expect(list).toEqual(
        expect.arrayContaining([
          ".capybara-plugin/plugin.json",
          "themes/neon-grid.json",
          "themes/paper.json",
          "themes/brand-kit.json",
          "fonts/FakeSans.woff2",
          "logo.svg",
          "brand/illustration.svg",
          "brand/app-512.png",
          "brand/app-mask-512.png",
          "brand/avatars/bot.svg",
          "brand/avatars/cat.png",
        ]),
      );
      // pack ships the files a theme names, not the whole brand/ directory
      expect(list).not.toContain("brand/unnamed.svg");
      expect(list.some((f) => f.startsWith("dist/") || f.startsWith("src/"))).toBe(false);
      const manifest = JSON.parse(
        execFileSync(
          "tar",
          ["-xzOf", r.file, raw[list.indexOf(".capybara-plugin/plugin.json")] ?? ""],
          {
            encoding: "utf8",
          },
        ),
      ) as { extension?: unknown };
      expect(manifest.extension).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("passes the plugin checks (capybara-plugin check)", async () => {
    const plugins = [fakeExtensionDir("fake-theme")];
    const checks = pluginChecks({ plugins, root: plugins[0] as string });
    for (const c of checks) {
      expect(await c.run(), c.name).toEqual([]);
    }
  });
});
