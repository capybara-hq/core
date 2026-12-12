import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
  type CredentialPlacementDeclaration,
  credentialPlacementKey,
  PUSH_TOKEN_PLACEHOLDER,
  type PushDeliveryEndpoint,
  pushDeliveryKey,
  secret,
  secretReferenceKey,
} from "@capybara-hq/plugin-sdk";
import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { Agent, buildConnector } from "undici";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { KernelConfigSchema } from "../../src/config/schema.js";
import type { KernelExtensionContext } from "../../src/ctx/create-ctx.js";
import { createExtensionNet, createPushEgress } from "../../src/ctx/net.js";
import { createScopedSecrets } from "../../src/ctx/secrets.js";
import { createDb } from "../../src/db/pool.js";
import { GrantEpoch } from "../../src/extensions/grant-epoch.js";
import { createIsolatedBroker } from "../../src/extensions/isolated/broker.js";
import { CodecInvocation, type CodecScope } from "../../src/extensions/isolated/codecs/index.js";
import { pushDeliveryRequest } from "../../src/extensions/isolated/codecs/push-provider.js";
import {
  ConfigCredentialBroker,
  type CredentialConfig,
} from "../../src/extensions/isolated/credential-broker.js";
import type { Invocation } from "../../src/extensions/isolated/lanes.js";
import { PushBroker, PushDeliveryBinding } from "../../src/extensions/isolated/push-broker.js";
import { IsolatedRpcPeer, RpcByteChunk } from "../../src/extensions/isolated/rpc.js";
import { leaseStateOf, RevisionLeases } from "../../src/extensions/revocation-leases.js";
import { selfSigned } from "../net/self-signed.js";

const plugin = "secret-fixture";
const credential = "fixture-private-bearer";
const { cert, key } = selfSigned(["vendor.test", "other.test"], []);
const childSource = `
  import { createChildSession } from "./packages/kernel/src/extensions/isolated/child-session.ts";
  import { IsolatedRpcPeer } from "./packages/kernel/src/extensions/isolated/rpc.ts";
  const session = createChildSession(
    process.argv[1],
    (method, payload, options) => rpc.call(method, payload, options),
    { postgresDir: "/gate" },
  );
  const rpc = new IsolatedRpcPeer(process.stdin, process.stdout, {
    handle: session.handle,
    onClose: () => { void session.close(); },
  });
`;
const pluginSource = `
  export default {
    name: "${plugin}", version: "1.0.0", sdk: "*", provides: [],
    permissions: { tools: ["vendor"] },
    setup(ctx) {
      const secrets = ctx.secrets;
      ctx.tools.register({ name: "vendor", description: "Use the reviewed vendor.", inputSchema: {} },
        async ({ origin, url, reference, issueOnly }) => {
          const handle = reference ?? await secrets.reference("token", { origin, use: "bearer" });
          if (issueOnly) return handle;
          const response = await ctx.net.fetch(url, { redirect: "manual" }, { secretRef: handle });
          return { handle, status: response.status, headers: [...response.headers], body: await response.text() };
        });
    },
  };
`;

/** Launch the production child session and RPC peer in a separate process over test-owned pipes. */
async function child(
  root: string,
  orgId: string | undefined,
  broker: ReturnType<typeof createIsolatedBroker>,
) {
  const worker = spawn(
    process.execPath,
    [
      "--conditions=@capybara-hq/source",
      "--import",
      "tsx",
      "--input-type=module",
      "--eval",
      childSource,
      root,
    ],
    {
      stdio: ["pipe", "pipe", "inherit"],
      env: { ...process.env, TSX_TSCONFIG_PATH: "tsconfig.base.json" },
    },
  );
  const exited = once(worker, "exit");
  const active = new Map<string, Invocation>();
  // every byte the kernel sends the child, for the canary checks
  const toChild: Buffer[] = [];
  const tap = new PassThrough();
  tap.on("data", (chunk: Buffer) => toChild.push(Buffer.from(chunk)));
  tap.pipe(worker.stdin);
  const rpc = new IsolatedRpcPeer(worker.stdout, tap, {
    handle(method, payload, signal) {
      // a binary broker call (a codec result chunk) carries its bytes beside its arguments
      const binary = payload instanceof RpcByteChunk;
      const { invocation, args } = (binary ? payload.metadata : payload) as {
        invocation: string;
        args: unknown[];
      };
      const scope = active.get(invocation);
      if (!scope) throw new Error("Missing test invocation");
      const all = binary ? [...args, payload.bytes] : args;
      return broker(method, all, scope, signal, scope.codec?.laneScope());
    },
  });
  const close = async () => {
    rpc.close();
    // the peer may destroy the tap, which then never ends the pipe: end the child's input itself
    worker.stdin.end();
    await exited;
  };
  try {
    await rpc.call("initialize", {
      mode: orgId === undefined ? "deployment" : "org",
      nonce: "fixture-nonce",
      entry: "index.mjs",
      ...(orgId !== undefined && {
        orgId,
        db: {
          login: "secret_fixture",
          url: "postgresql://secret_fixture@localhost/db?host=%2Fgate",
        },
      }),
    });
    if (orgId !== undefined)
      await rpc.call("config.prepare", {
        orgId,
        version: "fixture-config",
        config: {},
        retire: [],
      });
  } catch (error) {
    await close();
    throw error;
  }
  let number = 0;
  return {
    close,
    sent: () => Buffer.concat(toChild),
    async push(origin: string, path: string, token: string, endpointId = "push") {
      const invocation = `push-${++number}`;
      const codec = new CodecInvocation<unknown, unknown>(
        {
          invocation,
          mode: "deployment",
          role: "worker",
          revision: "fixture-sha256",
          lane: "fixture-lane",
        },
        { maxTimeoutMs: 5000, parentDeadline: performance.now() + 5000, maxReferences: 1 },
      );
      const binding = new PushDeliveryBinding(() => token);
      const request = pushDeliveryRequest(
        codec,
        binding,
        { id: "registration", platform: "ios", appId: "fixture" },
        {
          title: "Notice",
          body: "Body",
          path: "/",
          threadId: "thread",
          collapseId: "collapse",
          origin,
        },
        { publicConfig: { origin, path, endpointId }, credentialPresent: { key: true } },
      );
      active.set(invocation, { mode: "deployment", role: "worker", codec, signal: codec.signal });
      try {
        const answer = await rpc.call("invoke", {
          invocation,
          callback: "push-provider.send",
          args: [request],
        });
        if (!binding.confirmResponse) throw new Error("No broker response");
        await binding.confirmResponse();
        return answer;
      } finally {
        codec.close();
        active.delete(invocation);
      }
    },
    async invoke(
      input: Record<string, unknown>,
      provider?: {
        operation: CredentialConfig["operation"];
        config: unknown;
        source?: CredentialConfig["source"];
        args: unknown;
        /** A result sink of this many bytes (a `web-fetch.fetch` page). */
        sinkBytes?: number;
        /** Receives the codec invocation before it ends (its sink). */
        onCodec?: (codec: CodecInvocation<unknown, unknown>) => void;
      },
    ) {
      const invocation = String(++number);
      const lifetime = new AbortController();
      const cleanup: NonNullable<Invocation["cleanup"]> = new Set();
      const scope: CodecScope = {
        invocation,
        orgId,
        mode: "org",
        role: "worker",
        revision: "fixture-sha256",
        lane: "fixture-lane",
      };
      const codec =
        provider &&
        new CodecInvocation<unknown, unknown>(scope, {
          maxTimeoutMs: 10_000,
          parentDeadline: performance.now() + 10_000,
          maxReferences: 16,
          signal: lifetime.signal,
          ...(provider.sinkBytes !== undefined && { sinkBytes: provider.sinkBytes }),
        });
      active.set(invocation, {
        mode: "org",
        orgId,
        signal: lifetime.signal,
        cleanup,
        ...(provider &&
          codec && {
            codec,
            credentialConfig: {
              operation: provider.operation,
              config: provider.config,
              source: provider.source ?? "copy",
            },
          }),
      });
      try {
        const answer = await rpc.call("invoke", {
          invocation,
          ...(provider
            ? { callback: provider.operation, args: [provider.args] }
            : { configVersion: "fixture-config", callback: "tool:vendor", args: [input, {}] }),
        });
        if (codec) provider?.onCodec?.(codec);
        return answer;
      } finally {
        lifetime.abort();
        active.delete(invocation);
        await Promise.all([...cleanup].map((dispose) => dispose()));
      }
    },
  };
}

it("keeps Bearer credentials in the host and rejects replay between invocations and replicas", async () => {
  const root = await mkdtemp(join(tmpdir(), "capybara-secret-child-"));
  const requests: { url: string | undefined; authorization: string | undefined }[] = [];
  let otherOrigin: string;
  const vendor = createServer({ cert, key }, (req, res) => {
    requests.push({ url: req.url, authorization: req.headers.authorization });
    if (req.url === "/redirect") {
      res.writeHead(302, { location: `${otherOrigin}/other` }).end();
    } else {
      res.writeHead(200, { "x-echo": credential, "x-vendor": "vendor" }).end("ok");
    }
  });
  const children: Awaited<ReturnType<typeof child>>[] = [];
  try {
    await writeFile(join(root, "index.mjs"), pluginSource);
    vendor.listen(0, "127.0.0.1");
    await once(vendor, "listening");
    const { port } = vendor.address() as AddressInfo;
    const origin = `https://vendor.test:${port}`;
    otherOrigin = `https://other.test:${port}`;
    const connect = buildConnector({ ca: cert });
    const config = KernelConfigSchema.parse({
      db: { url: "postgresql://fixture@localhost/db" },
      redis: { url: "redis://localhost" },
      masterKey: Buffer.alloc(32, 7).toString("base64"),
      marketplaces: { official: { enabled: false } },
    });
    const net = createExtensionNet({
      config: { get: () => config },
      allowances: { policyFor: async () => ({ allowPrivateHosts: [], trustedOrigins: [] }) },
      log: { warn() {} },
      plugin,
      privateEndpointDeclared: () => false,
      privateEndpointGranted: () => ({ allowed: false, reason: "ungranted" }),
      signal: new AbortController().signal,
      seams: {
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
        dispatcherFor: () =>
          new Agent({ connect: (opts, cb) => connect({ ...opts, hostname: "127.0.0.1" }, cb) }),
      },
    });
    const store = {
      get: async () => credential,
      async set() {
        throw new Error("Unexpected write");
      },
    };
    // Each host has its own broker and live-invocation map for the same revision and durable store.
    const replica = () =>
      createIsolatedBroker({
        plugin,
        revision: "fixture-sha256",
        ctx: {
          net,
          scopedSecrets: createScopedSecrets({
            namespace: plugin,
            store,
            keys: new Set([secretReferenceKey("token", { origin, use: "bearer" })]),
            authorize: async () => new AbortController().signal,
            refuse() {
              throw new Error("Not authorized");
            },
          }),
        } as KernelExtensionContext,
        current: () => true,
        network: async () => true,
        effects() {
          throw new Error("Unexpected effect");
        },
        keys() {
          throw new Error("Unexpected key");
        },
      });

    const first = replica();
    const owner = await child(root, "org-a", first);
    children.push(owner);
    const otherOrg = await child(root, "org-b", first);
    children.push(otherOrg);
    const sibling = await child(root, "org-a", replica());
    children.push(sibling);
    const answer = await owner.invoke({ origin, url: `${origin}/ok` });
    expect(answer).toEqual({
      handle: expect.stringMatching(/^[A-Za-z0-9_-]{32}$/),
      status: 200,
      headers: expect.arrayContaining([["x-vendor", "vendor"]]),
      body: "ok",
    });
    expect(JSON.stringify(answer)).not.toContain(credential);
    expect(JSON.stringify(answer)).not.toContain("x-echo");
    const reference = await owner.invoke({ origin, issueOnly: true });
    expect(reference).toMatch(/^[A-Za-z0-9_-]{32}$/);
    for (const lane of [owner, otherOrg, sibling]) {
      await expect(lane.invoke({ url: `${origin}/replay`, reference })).rejects.toMatchObject({
        code: "refused",
      });
    }
    await expect(
      owner.invoke({ origin, url: `${otherOrigin}/wrong-origin` }),
    ).rejects.toMatchObject({
      code: "refused",
    });
    await expect(owner.invoke({ origin, url: `${origin}/redirect` })).rejects.toBeDefined();
    expect(requests).toEqual([
      { url: "/ok", authorization: `Bearer ${credential}` },
      { url: "/redirect", authorization: `Bearer ${credential}` },
    ]);
  } finally {
    await Promise.all(children.map((lane) => lane.close()));
    vendor.closeAllConnections();
    await new Promise<void>((resolve) => vendor.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

it("evicts a cached directory token from the sibling through the grant epoch", async () => {
  const postgres = await startTestPostgres();
  const db = createDb(postgres.url, 3);
  const root = await mkdtemp(join(tmpdir(), "capybara-credential-placement-"));
  const lanes: Awaited<ReturnType<typeof child>>[] = [];
  const epochs: GrantEpoch[] = [];
  const life = new AbortController();
  const requests: { url: string | undefined; auth: string | undefined; body: string }[] = [];
  const tenantToken = "fixture-lark-derived-token";
  const vendor = createServer({ cert, key }, async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    requests.push({
      url: req.url,
      auth: req.headers.authorization,
      body: Buffer.concat(chunks).toString(),
    });
    if (req.url === "/exchange") {
      res.end(JSON.stringify({ code: 0, tenant_access_token: tenantToken, expire: 3_600 }));
    } else if (req.url === "/slack" || req.url === "/search") {
      res.end("ok");
    } else {
      // The raw token is reflected deliberately and must not be visible in the child.
      res.writeHead(200, { "x-echo": tenantToken });
      res.write(tenantToken.slice(0, 10));
      res.end(tenantToken.slice(10));
    }
  });
  try {
    await sql`create table credential_test_grant (epoch integer not null, allowed boolean not null)`.execute(
      db,
    );
    await sql`insert into credential_test_grant values (1, true)`.execute(db);
    const read = async () => {
      const result = await sql<{
        epoch: number;
        allowed: boolean;
      }>`select * from credential_test_grant`.execute(db);
      const grant = result.rows[0];
      if (!grant) throw new Error("Credential grant fixture is absent");
      return grant;
    };
    await writeFile(
      join(root, "index.mjs"),
      `
      export default {
        name: "${plugin}", version: "1.0.0", sdk: "*", provides: ["directory@1", "web-search@1"],
        setup(ctx) {
          ctx.provide("directory@1", {
            async listMembers({ orgId, config, credentialPresent, signal }) {
              const slack = config.kind === "slack";
              const secretField = slack ? "botToken" : "appSecret";
              if (config[secretField] !== undefined || credentialPresent[secretField] !== true)
                throw new Error("Unexpected configuration projection");
              const ref = await ctx.secrets.configReference(slack ? "slack" : "tenant");
              const res = await ctx.net.fetch(config.url + (slack ? "/slack" : "/members"), { signal }, { orgId, secretRef: ref });
              return { members: [{
                externalId: "member", tenantId: "tenant", active: true, emailVerified: false,
                displayName: await res.text(),
              }] };
            },
          });
          ctx.provide("web-search@1", {
            async search({ orgId, config, credentialPresent, signal }) {
              if (config.apiKey !== undefined || credentialPresent.apiKey !== true)
                throw new Error("Unexpected configuration projection");
              const ref = await ctx.secrets.configReference("jina");
              const res = await ctx.net.fetch(config.url + "/search", { signal }, { orgId, secretRef: ref });
              return { results: [{ title: await res.text(), url: "https://result.example" }] };
            },
          });
        },
      };
    `,
    );
    vendor.listen(0, "127.0.0.1");
    await once(vendor, "listening");
    const { port } = vendor.address() as AddressInfo;
    const origin = `https://vendor.test:${port}`;
    const declaration: CredentialPlacementDeclaration = {
      id: "tenant",
      operation: "directory.listMembers",
      scheme: "credential-exchange",
      destination: { kind: "origin", origin },
      pathPrefix: "/members",
      method: "GET",
      placement: { kind: "bearer" },
      purpose: { en: "Synchronize directory", zh: "Synchronize directory" },
      exchange: {
        destination: { kind: "origin", origin },
        path: "/exchange",
        fields: [
          { name: "app_id", configField: "appId" },
          { name: "app_secret", configField: "appSecret" },
        ],
        tokenPath: ["tenant_access_token"],
        expiresInPath: ["expire"],
        successCodePath: ["code"],
      },
    };
    const slack: CredentialPlacementDeclaration = {
      id: "slack",
      operation: "directory.listMembers",
      scheme: "bearer",
      field: "botToken",
      destination: { kind: "origin", origin },
      pathPrefix: "/slack",
      method: "GET",
      placement: { kind: "bearer" },
      purpose: { en: "Synchronize directory", zh: "Synchronize directory" },
    };
    const jina: CredentialPlacementDeclaration = {
      id: "jina",
      operation: "web-search.search",
      scheme: "bearer",
      field: "apiKey",
      destination: { kind: "config-url", field: "url" },
      pathPrefix: "/search",
      method: "GET",
      placement: { kind: "bearer" },
      purpose: { en: "Search", zh: "Search" },
    };
    const declarations = [declaration, slack, jina];
    const permission = credentialPlacementKey(declaration);
    const keysAllowed = declarations.map(credentialPlacementKey);
    const netConfig = KernelConfigSchema.parse({
      db: { url: "postgresql://fixture@localhost/db" },
      redis: { url: "redis://localhost" },
      masterKey: Buffer.alloc(32, 7).toString("base64"),
      marketplaces: { official: { enabled: false } },
    });
    const connect = buildConnector({ ca: cert });
    const net = createExtensionNet({
      config: { get: () => netConfig },
      allowances: { policyFor: async () => ({ allowPrivateHosts: [], trustedOrigins: [] }) },
      log: { warn() {} },
      plugin,
      signal: life.signal,
      privateEndpointDeclared: () => false,
      privateEndpointGranted: () => ({ allowed: false, reason: "ungranted" }),
      seams: {
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
        dispatcherFor: () =>
          new Agent({ connect: (opts, cb) => connect({ ...opts, hostname: "127.0.0.1" }, cb) }),
      },
    });
    const replica = () => {
      const epoch = new GrantEpoch({
        read: async () => String((await read()).epoch),
        maxAgeMs: 3_000,
        onChange: () => {
          void leases.epochChanged();
        },
        onSettleDeadline: () => {
          leases.fenceStale();
        },
        onExpired: () => {
          leases.fenceAll();
        },
      });
      const leases = new RevisionLeases({
        epochs: epoch,
        read: async (keys) => {
          const { allowed, epoch } = await read();
          const state = leaseStateOf({
            generation: epoch,
            keys: keysAllowed,
            disabledKeys: allowed ? [] : [permission],
            realms: {},
            retiredForcing: {},
            retiredKeys: [],
            state: "approved",
          });
          return new Map(keys.map((id) => [id, state]));
        },
        onUnload() {},
        onRestored() {},
      });
      epochs.push(epoch);
      const lease = leases.open({ plugin, sha256: "f".repeat(64), inProcess: false });
      if (!lease) throw new Error("Expected a revision lease");
      const network = async () => true;
      const credentials = new ConfigCredentialBroker({
        revision: "fixture-sha256",
        schema: z.object({
          url: z.string(),
          appId: z.string().optional(),
          appSecret: secret(z.string()).optional(),
          botToken: secret(z.string()).optional(),
          apiKey: secret(z.string()).optional(),
        }),
        declarations,
        network,
        fetch: net.fetch,
        retired: life.signal,
        authorize: async (_org, key) => {
          if (!(await lease.check(key))) throw new Error("Revoked");
          const generation = lease.current()?.generation;
          if (generation === undefined) throw new Error("No confirmed generation");
          return { signal: lease.signal(key), generation };
        },
      });
      return createIsolatedBroker({
        credentials,
        ctx: { net, log: { warn() {} } } as unknown as KernelExtensionContext,
        plugin,
        revision: "fixture-sha256",
        network,
        current: () => true,
        effects() {
          throw new Error("Unexpected effect");
        },
        keys() {
          throw new Error("Unexpected keyring");
        },
      });
    };
    lanes.push(await child(root, "org-a", replica()));
    const siblingBroker = replica();
    lanes.push(await child(root, "org-a", siblingBroker));
    lanes.push(await child(root, "org-b", siblingBroker));
    const provider = {
      operation: "directory.listMembers" as const,
      config: { url: origin, appId: "application", appSecret: "fixture-lark-app-secret" },
      args: {
        orgId: "org-a",
        config: { url: origin, appId: "application" },
        credentialPresent: { appSecret: true },
      },
    };
    const [first, sibling, otherOrg] = lanes;
    if (!first || !sibling || !otherOrg) throw new Error("Expected two isolated replicas");
    await expect(first.invoke({}, provider)).resolves.toMatchObject({
      members: [{ displayName: "[REDACTED]" }],
    });
    await expect(sibling.invoke({}, provider)).resolves.toMatchObject({
      members: [{ displayName: "[REDACTED]" }],
    });
    await expect(sibling.invoke({}, provider)).resolves.toBeDefined();
    await expect(
      otherOrg.invoke({}, { ...provider, args: { ...provider.args, orgId: "org-b" } }),
    ).resolves.toBeDefined();
    expect(requests.filter(({ url }) => url === "/exchange")).toHaveLength(3);
    expect(requests.filter(({ url }) => url === "/members")).toHaveLength(4);
    expect(requests[0]?.body).toBe(
      '{"app_id":"application","app_secret":"fixture-lark-app-secret"}',
    );
    expect(requests[1]?.auth).toBe(`Bearer ${tenantToken}`);

    const slackCall = {
      operation: "directory.listMembers" as const,
      config: { url: origin, kind: "slack", botToken: "xoxb-fixture" },
      args: {
        orgId: "org-a",
        config: { url: origin, kind: "slack" },
        credentialPresent: { botToken: true },
      },
    };
    await expect(sibling.invoke({}, slackCall)).resolves.toMatchObject({
      members: [{ displayName: "ok" }],
    });
    expect(requests.at(-1)?.auth).toBe("Bearer xoxb-fixture");
    const jinaCall = {
      operation: "web-search.search" as const,
      config: { url: origin, apiKey: "jina-fixture" },
      args: {
        orgId: "org-a",
        config: { url: origin },
        credentialPresent: { apiKey: true },
        query: "news",
        maxResults: 1,
      },
    };
    await expect(sibling.invoke({}, jinaCall)).resolves.toMatchObject({
      results: [{ title: "ok" }],
    });
    expect(requests.at(-1)?.auth).toBe("Bearer jina-fixture");
    const beforeBlocked = requests.length;
    await expect(sibling.invoke({}, { ...jinaCall, source: "platform" })).rejects.toMatchObject({
      code: "refused",
    });
    expect(requests).toHaveLength(beforeBlocked);

    await sql`update credential_test_grant set epoch = epoch + 1, allowed = false`.execute(db);
    const revoked = performance.now();
    await vi.waitFor(
      async () => {
        await expect(sibling.invoke({}, provider)).rejects.toBeDefined();
      },
      { timeout: 5_000, interval: 50 },
    );
    expect(performance.now() - revoked).toBeLessThan(5_000);
    const before = requests.length;
    await expect(sibling.invoke({}, provider)).rejects.toBeDefined();
    expect(requests).toHaveLength(before);
    await expect(sibling.invoke({}, slackCall)).resolves.toBeDefined();

    await sql`update credential_test_grant set epoch = epoch + 1, allowed = true`.execute(db);
    await vi.waitFor(
      async () => {
        await expect(sibling.invoke({}, provider)).resolves.toBeDefined();
      },
      { timeout: 5_000, interval: 50 },
    );
    expect(requests.filter(({ url }) => url === "/exchange")).toHaveLength(4);
  } finally {
    life.abort();
    for (const epoch of epochs) epoch.stop();
    await Promise.all(lanes.map((lane) => lane.close()));
    vendor.closeAllConnections();
    await new Promise<void>((resolve) => vendor.close(() => resolve()));
    await db.destroy();
    await postgres.stop();
    await rm(root, { recursive: true, force: true });
  }
});

it("classifies a sanitized APNs response in the child and fences cached credentials across replicas", async () => {
  const root = await mkdtemp(join(tmpdir(), "capybara-push-child-"));
  const postgres = await startTestPostgres();
  const db = createDb(postgres.url, 4);
  const life = new AbortController();
  const epochs: GrantEpoch[] = [];
  const workers: Awaited<ReturnType<typeof child>>[] = [];
  const registrationToken = "fixture-device/token";
  const requests: { auth: string | undefined; path: string | undefined }[] = [];
  const vendor = createServer({ cert, key }, (req, res) => {
    requests.push({ auth: req.headers.authorization, path: req.url });
    res.writeHead(410, { "x-echo": req.headers.authorization ?? "" });
    res.write("fixture-device");
    res.end("%2Ftoken");
  });
  const keyPair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  try {
    await sql`create table push_test_grant (epoch integer not null, allowed boolean not null)`.execute(
      db,
    );
    await sql`insert into push_test_grant values (1, true)`.execute(db);
    const read = async () => {
      const grant = (
        await sql<{ epoch: number; allowed: boolean }>`select * from push_test_grant`.execute(db)
      ).rows[0];
      if (!grant) throw new Error("Push grant fixture is absent");
      return grant;
    };
    await writeFile(
      join(root, "index.mjs"),
      `
      export default {
        name: "${plugin}", version: "1.0.0", sdk: "*", provides: ["push-provider@1"],
        setup(ctx) {
          ctx.provide("push-provider@1", {
            apps: () => ["fixture"],
            async send() { throw new Error("Trusted implementation must stay outside the child"); },
            brokered: {
              apps: () => ["fixture"],
              template({ config, registration }) {
                if (Object.hasOwn(registration, "token") || !config.credentialPresent.key)
                  throw new Error("Unexpected child config");
                const { origin, path, endpointId } = config.publicConfig;
                return { endpointId, origin, method: "POST", path, body: { aps: { alert: "Notice" } } };
              },
              classify({ response, registration }) {
                if (response.status !== 410 || response.body !== "[REDACTED]" ||
                    response.headers.some(([name]) => name === "x-echo"))
                  throw new Error("The response must be sanitized");
                return { registrationId: registration.id, status: "unregistered" };
              },
            },
          });
        },
      };
    `,
    );
    vendor.listen(0, "127.0.0.1");
    await once(vendor, "listening");
    const { port } = vendor.address() as AddressInfo;
    const origin = `https://vendor.test:${port}`;
    const declaration: PushDeliveryEndpoint = {
      id: "push",
      origin,
      method: "POST",
      path: `/3/device/${PUSH_TOKEN_PLACEHOLDER}`,
      token: { kind: "path-segment" },
      credential: {
        scheme: "apns-provider-token",
        privateKeyField: "key",
        teamIdField: "teamId",
        keyIdField: "keyId",
      },
      purpose: { en: "Send a fixture push", zh: "发送测试通知" },
    };
    const other = { ...declaration, id: "other", path: `/other/${PUSH_TOKEN_PLACEHOLDER}` };
    const permission = pushDeliveryKey(declaration);
    const config = KernelConfigSchema.parse({
      db: { url: "postgresql://test@localhost/db" },
      redis: { url: "redis://localhost" },
      masterKey: Buffer.alloc(32, 7).toString("base64"),
      marketplaces: { official: { enabled: false } },
    });
    const connect = buildConnector({ ca: cert });
    const replica = () => {
      const epoch = new GrantEpoch({
        read: async () => String((await read()).epoch),
        maxAgeMs: 3_000,
        onChange: () => {
          void leases.epochChanged();
        },
        onSettleDeadline: () => leases.fenceStale(),
        onExpired: () => leases.fenceAll(),
      });
      const leases = new RevisionLeases({
        epochs: epoch,
        read: async (keys) => {
          const { allowed, epoch } = await read();
          const state = leaseStateOf({
            generation: epoch,
            keys: [permission, pushDeliveryKey(other)],
            disabledKeys: allowed ? [] : [permission],
            retiredKeys: [],
            retiredForcing: {},
            realms: {},
            state: "approved",
          });
          return new Map(keys.map((id) => [id, state]));
        },
        onUnload() {},
        onRestored() {},
      });
      epochs.push(epoch);
      const lease = leases.open({ plugin, sha256: "f".repeat(64), inProcess: false });
      if (!lease) throw new Error("Expected a revision lease");
      const egress = createPushEgress(
        {
          config: { get: () => config },
          allowances: { policyFor: async () => ({ allowPrivateHosts: [], trustedOrigins: [] }) },
          seams: {
            lookup: async () => [{ address: "93.184.216.34", family: 4 }],
            dispatcherFor: () =>
              new Agent({ connect: (opts, cb) => connect({ ...opts, hostname: "127.0.0.1" }, cb) }),
          },
        },
        life.signal,
      );
      const pushBroker = new PushBroker({
        revision: "fixture-sha256",
        schema: z.object({
          key: z.string().meta({ secret: true, platformOnly: true }),
          teamId: z.string().meta({ platformOnly: true }),
          keyId: z.string().meta({ platformOnly: true }),
        }),
        endpoints: [declaration, other],
        config: () => ({
          key: keyPair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
          teamId: "TEAM000001",
          keyId: "KEY0000001",
        }),
        retired: life.signal,
        authorize: async (key) => {
          if (!(await lease.check(key))) throw new Error("Denied");
          const generation = lease.current()?.generation;
          if (generation === undefined) throw new Error("No confirmed generation");
          return { generation, signal: lease.signal(key) };
        },
        network: async () => true,
        fetch: egress.fetch,
        resetConnections: egress.reset,
        rewritten() {},
      });
      return {
        fence: () => lease.signal(permission),
        broker: createIsolatedBroker({
          plugin,
          revision: "fixture-sha256",
          pushBroker,
          ctx: {} as KernelExtensionContext,
          current: () => true,
          network: async () => true,
          effects() {
            throw new Error("Unexpected effect");
          },
          keys() {
            throw new Error("Unexpected key");
          },
        }),
      };
    };
    const a = replica();
    const b = replica();
    const first = await child(root, undefined, a.broker);
    workers.push(first);
    const sibling = await child(root, undefined, b.broker);
    workers.push(sibling);
    for (const worker of workers) {
      await expect(worker.push(origin, declaration.path, registrationToken)).resolves.toEqual([
        { registrationId: "registration", status: "unregistered" },
      ]);
    }
    expect(requests).toHaveLength(2);
    expect(
      requests.every(
        ({ auth, path }) =>
          auth?.startsWith("Bearer ") && path === "/3/device/fixture-device%2Ftoken",
      ),
    ).toBe(true);

    const fenced = b.fence();
    await sql`update push_test_grant set epoch = epoch + 1, allowed = false`.execute(db);
    const revoked = performance.now();
    await vi.waitFor(() => expect(fenced.aborted).toBe(true), { timeout: 5_000, interval: 50 });
    expect(performance.now() - revoked).toBeLessThan(5_000);
    await expect(sibling.push(origin, declaration.path, registrationToken)).rejects.toMatchObject({
      code: "refused",
    });
    expect(requests).toHaveLength(2);
    await expect(
      sibling.push(origin, other.path, registrationToken, other.id),
    ).resolves.toBeDefined();
    expect(requests).toHaveLength(3);
  } finally {
    life.abort();
    for (const epoch of epochs) epoch.stop();
    await Promise.all(workers.map((worker) => worker.close()));
    if (vendor.listening) {
      vendor.closeAllConnections();
      await new Promise<void>((resolve) => vendor.close(() => resolve()));
    }
    await db.destroy();
    await postgres.stop();
    await rm(root, { recursive: true, force: true });
  }
});

it("keeps a web fetch provider's key in the host: one reference per request, never a child frame (3.3a)", async () => {
  const root = await mkdtemp(join(tmpdir(), "capybara-web-fetch-child-"));
  const canary = "reader-key-canary-1f6b2d8e9a3c4705";
  const life = new AbortController();
  const requests: { url: string | undefined; method: string | undefined; auth: unknown }[] = [];
  const vendor = createServer({ cert, key }, (req, res) => {
    requests.push({ url: req.url, method: req.method, auth: req.headers.authorization });
    req.resume();
    req.on("end", () => res.end(`page ${req.url}`));
  });
  let lane: Awaited<ReturnType<typeof child>> | undefined;
  try {
    await writeFile(
      join(root, "index.mjs"),
      `
      export default {
        name: "${plugin}", version: "1.0.0", sdk: "*", provides: ["web-fetch@1"],
        setup(ctx) {
          ctx.provide("web-fetch@1", {
            async fetch({ url, orgId, config, credentialPresent, signal }) {
              if (config.apiKey !== undefined || credentialPresent.apiKey !== true)
                throw new Error("Unexpected configuration projection");
              const read = async (path, ref) => {
                const res = await ctx.net.fetch(config.readerUrl + path, { method: "POST", body: url, signal }, { orgId, secretRef: ref });
                return res.text();
              };
              const first = await ctx.secrets.configReference("reader");
              const a = await read("/read", first);
              const b = await read("/read", await ctx.secrets.configReference("reader"));
              // a reference works once: replaying the first one is refused by the host
              const replay = await read("/read", first).then(() => "replayed", () => "replay refused");
              return { finalUrl: url, markdown: [a, b, replay].join("|") };
            },
          });
        },
      };
    `,
    );
    vendor.listen(0, "127.0.0.1");
    await once(vendor, "listening");
    const { port } = vendor.address() as AddressInfo;
    const origin = `https://vendor.test:${port}`;
    const reader: CredentialPlacementDeclaration = {
      id: "reader",
      operation: "web-fetch.fetch",
      scheme: "bearer",
      field: "apiKey",
      destination: { kind: "config-url", field: "readerUrl" },
      pathPrefix: "/read",
      method: "POST",
      placement: { kind: "bearer" },
      purpose: { en: "Read pages", zh: "Read pages" },
    };
    const netConfig = KernelConfigSchema.parse({
      db: { url: "postgresql://fixture@localhost/db" },
      redis: { url: "redis://localhost" },
      masterKey: Buffer.alloc(32, 7).toString("base64"),
      marketplaces: { official: { enabled: false } },
    });
    const connect = buildConnector({ ca: cert });
    const net = createExtensionNet({
      config: { get: () => netConfig },
      allowances: { policyFor: async () => ({ allowPrivateHosts: [], trustedOrigins: [] }) },
      log: { warn() {} },
      plugin,
      signal: life.signal,
      privateEndpointDeclared: () => false,
      privateEndpointGranted: () => ({ allowed: false, reason: "ungranted" }),
      seams: {
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
        dispatcherFor: () =>
          new Agent({ connect: (opts, cb) => connect({ ...opts, hostname: "127.0.0.1" }, cb) }),
      },
    });
    const credentials = new ConfigCredentialBroker({
      revision: "fixture-sha256",
      schema: z.object({ readerUrl: z.string(), apiKey: secret(z.string()).optional() }),
      declarations: [reader],
      network: async () => true,
      fetch: net.fetch,
      retired: life.signal,
      authorize: async () => ({ signal: life.signal, generation: 1 }),
    });
    const logs: string[] = [];
    lane = await child(
      root,
      "org-a",
      createIsolatedBroker({
        credentials,
        ctx: {
          net,
          log: { warn: (line: string) => logs.push(line) },
        } as unknown as KernelExtensionContext,
        plugin,
        revision: "fixture-sha256",
        network: async () => true,
        current: () => true,
        effects() {
          throw new Error("Unexpected effect");
        },
        keys() {
          throw new Error("Unexpected keyring");
        },
      }),
    );
    let page = "";
    const answer = await lane.invoke(
      {},
      {
        operation: "web-fetch.fetch",
        config: { readerUrl: origin, apiKey: canary },
        args: {
          url: "https://example.test/article",
          orgId: "org-a",
          maxChars: 1_000,
          config: { readerUrl: origin },
          credentialPresent: { apiKey: true },
        },
        sinkBytes: 4_000,
        onCodec: (codec) => {
          page = codec.sink?.take().toString("utf8") ?? "";
        },
      },
    );
    expect(answer).toMatchObject({ finalUrl: "https://example.test/article" });
    expect(page).toBe("page /read|page /read|replay refused");
    // the kernel placed the key on both requests, and the replay never left the host
    expect(requests).toEqual([
      { url: "/read", method: "POST", auth: `Bearer ${canary}` },
      { url: "/read", method: "POST", auth: `Bearer ${canary}` },
    ]);
    // the canary: in no byte the kernel sent the child, nor in a log line
    const sent = lane.sent().toString("latin1");
    expect(sent.length).toBeGreaterThan(0);
    for (const text of [sent, logs.join("\n")]) {
      expect(text).not.toContain(canary);
      expect(text).not.toContain(Buffer.from(canary).toString("base64"));
    }
  } finally {
    life.abort();
    await lane?.close();
    vendor.closeAllConnections();
    await new Promise<void>((resolve) => vendor.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
