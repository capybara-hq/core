import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionPointDeclarations } from "@capybara-hq/plugin-sdk";
import {
  defineExtension,
  type ExtensionContext,
  type ExtensionPermissionDeclarations,
  permissionKeys,
  SDK_VERSION,
  staticManifestOf,
} from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis } from "@capybara-hq/testing";
import { sql } from "kysely";
import { vi } from "vitest";
import {
  closeKernelApp,
  KERNEL_FIXTURE_TRUST,
  kernelAppHttp,
  startKernelApp,
} from "../../src/app.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { openExtensionCli } from "../../src/extensions/cli.js";
import { executionDecision } from "../../src/extensions/execution-realm.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import { ExtensionLifecycle } from "../../src/extensions/lifecycle.js";
import { permissionSetOfPackage, readExtensionPackage } from "../../src/extensions/package.js";
import { grantPurposeRows } from "../../src/extensions/review-hash.js";
import {
  ExtensionRevisionGrants,
  type RevisionIdentity,
} from "../../src/extensions/revision-grants.js";
import { revisionExecutionInput } from "../../src/extensions/revision-review.js";
import { ExtensionRevocations } from "../../src/extensions/revocation.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { prepareKernelDatabase } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import type { KernelOverride } from "../../src/overrides.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import { databaseHandles } from "./database.js";
import { accountsFor } from "./identity.js";
import { pluginTgz } from "./plugin-packages.js";
import { PW, type Req, runConfig, session } from "./runs.js";

/**
 * Two replicas serving one in-process extension under a revision grant, for the revocation
 * dual-replica tests (plan task 1.3e). The sibling drops the fan-out hint, so only the grant epoch
 * reaches it.
 */

export const REVOCATION_FIXTURE = "revocation-dual";
const ENDPOINT_ALIAS = "revocation-test";
const ORG = "6f0d7a52-5d43-4a8e-9a33-0f8b7d0e2c11";
const PERMISSIONS: ExtensionPermissionDeclarations = {
  kv: true,
  bus: true,
  lock: true,
  queue: true,
  tools: ["echo"],
  hooks: ["tool.preExecute"],
  policyHooks: ["tool.preExecute"],
};
/**
 * What `inflight: true` adds (plan task 1.5c): two tools and two public streaming routes whose
 * handlers ignore their signal, so only the kernel can end their in-flight calls.
 */
const INFLIGHT_PERMISSIONS: ExtensionPermissionDeclarations = {
  tools: ["blocked_revoked", "blocked_kept"],
  http: [
    { method: "GET", path: "/stream-revoked", access: "public" },
    { method: "GET", path: "/stream-kept", access: "public" },
  ],
};
const ECHO = {
  name: "echo",
  description: "Echoes its input. Test fixture only.",
  inputSchema: { type: "object" },
};

/** The in-flight fixture's side of the test (`inflight: true`), shared through `globalThis`. */
export interface InflightProbe {
  /** Resolves every blocked tool call made so far and later. */
  release(): void;
  /** A blocked tool call started (by tool name). */
  started(tool: string): void;
  /** A streaming route's request started, with its `req.signal` (by route path). */
  streaming(path: string, signal: AbortSignal): void;
  /** Resolves when the tools are released. */
  released: Promise<void>;
}

declare global {
  var __revocationCtxs: ExtensionContext[] | undefined;
  /** What the fixture's bus subscription (made in setup) received, in order. */
  var __revocationBus: unknown[] | undefined;
  /**
   * The jobs the fixture's queue worker (defined in setup) ran, in order, each with the index in
   * `__revocationCtxs` of the instance that ran it.
   */
  var __revocationJobs: unknown[] | undefined;
  var __revocationInflight: InflightProbe | undefined;
}

const permissionsOf = (inflight: boolean): ExtensionPermissionDeclarations =>
  inflight
    ? {
        ...PERMISSIONS,
        tools: [...(PERMISSIONS.tools ?? []), ...(INFLIGHT_PERMISSIONS.tools ?? [])],
        http: INFLIGHT_PERMISSIONS.http ?? [],
      }
    : PERMISSIONS;

/** Registered by the `inflight: true` fixture: blocked tools and never-ending streams. */
const INFLIGHT_SETUP = `
    for (const name of ["blocked_revoked", "blocked_kept"]) {
      ctx.tools.register(
        { name, description: "Blocks until the test releases it. Test fixture only.", inputSchema: { type: "object" } },
        async () => {
          globalThis.__revocationInflight.started(name);
          // ignores its signal: only the kernel's race can end the call early
          await globalThis.__revocationInflight.released;
          return { content: [{ type: "text", text: name }] };
        },
      );
    }
    for (const path of ["/stream-revoked", "/stream-kept"]) {
      ctx.http.route("GET", path, async (req) => {
        globalThis.__revocationInflight.streaming(path, req.signal);
        let timer;
        // ignores req.signal: it streams until the kernel closes the response
        const body = new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode("data: 0\\n\\n"));
            let n = 0;
            timer = setInterval(() => c.enqueue(new TextEncoder().encode("data: " + ++n + "\\n\\n")), 50);
          },
          cancel() {
            clearInterval(timer);
          },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      });
    }
`;

/** The bus topic the fixture subscribes to in setup. */
export const REVOCATION_TOPIC = "revocation-topic";
/** The queue the fixture's worker (defined in setup) consumes. */
export const REVOCATION_QUEUE = "revocation-jobs";

/** The extension point the `provider: true` fixture provides (a provider the kernel does not call at load). */
export const REVOCATION_PROVIDED = "web-search@1";

async function fixture(
  inflight: boolean,
  provider: boolean,
  privateEndpoint: boolean,
): Promise<Uint8Array> {
  const permissions: ExtensionPermissionDeclarations = {
    ...permissionsOf(inflight),
    ...(privateEndpoint && {
      net: {
        privateEndpoints: [
          { alias: ENDPOINT_ALIAS, purpose: { en: "Reads the test endpoint", zh: "读取测试端点" } },
        ],
      },
    }),
  };
  const provides: ExtensionPointDeclarations = provider ? [REVOCATION_PROVIDED] : [];
  const real = defineExtension({
    name: REVOCATION_FIXTURE,
    version: "1.0.0",
    sdk: "^0.1.0-rc.0",
    provides,
    permissions,
    setup() {},
  });
  const entry = `import { defineExtension } from "@capybara-hq/plugin-sdk";
export default defineExtension({
  name: ${JSON.stringify(REVOCATION_FIXTURE)},
  version: "1.0.0",
  sdk: "^0.1.0-rc.0",
  provides: ${JSON.stringify(provides)},
  permissions: ${JSON.stringify(permissions)},
  async setup(ctx) {
    (globalThis.__revocationCtxs ??= []).push(ctx);
    await ctx.bus.subscribe(${JSON.stringify(REVOCATION_TOPIC)}, async (message) => {
      (globalThis.__revocationBus ??= []).push(message);
    });
    ctx.queue.define(${JSON.stringify(REVOCATION_QUEUE)}, async (data) => {
      // which instance ran it: the index of its ctx among the loaded ones
      (globalThis.__revocationJobs ??= []).push({ ...data, by: (globalThis.__revocationCtxs ?? []).indexOf(ctx) });
    });
    ctx.tools.register(${JSON.stringify(ECHO)}, async () => ({ content: [{ type: "text", text: "echo" }] }));
    ctx.hooks.on("tool.preExecute", async () => undefined, { mode: "policy" });${
      provider
        ? `
    ctx.provide(${JSON.stringify(REVOCATION_PROVIDED)}, { async search() { return { results: [] }; }, extra: { async ping() { return "pong"; } } });`
        : ""
    }${inflight ? INFLIGHT_SETUP : ""}
  },
});
`;
  return pluginTgz({
    manifest: { name: REVOCATION_FIXTURE, version: "1.0.0" },
    extension: { manifest: staticManifestOf(real) as unknown as Record<string, unknown>, entry },
  });
}

export async function startRevocationReplicas(
  /** `worker`: both replicas also run the worker role (extension queue workers run). */
  opts: {
    inflight?: boolean;
    provider?: boolean;
    worker?: boolean;
    privateEndpointOrigin?: string;
  } = {},
) {
  const [postgres, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  const root = await mkdtemp(join(tmpdir(), "capybara-revocation-dual-"));
  const raw = createDb(postgres.url, 2);
  const db = kernelDb(raw);
  const log = createLogger("error");
  const origin = opts.privateEndpointOrigin;
  const config = runConfig(
    { pg: postgres.url, redis: redis.url },
    {
      extensions: [],
      extensionPermissions: { autoApprove: false },
      extensionHost: { dir: join(root, "cache") },
      roles: opts.worker ? ["api", "worker"] : ["api"],
      ...(origin !== undefined && {
        net: {
          privateEndpoints: {
            [ENDPOINT_ALIAS]: {
              origin,
              plugins: [REVOCATION_FIXTURE],
              pathPrefix: "/probe",
              allowLoopback: true,
            },
            "undeclared-test": {
              origin,
              plugins: [REVOCATION_FIXTURE],
              pathPrefix: "/undeclared",
              allowLoopback: true,
            },
          },
        },
      }),
    },
  );
  const apps: Awaited<ReturnType<typeof startKernelApp>>[] = [];
  globalThis.__revocationCtxs = [];
  globalThis.__revocationBus = [];
  globalThis.__revocationJobs = [];
  await prepareKernelDatabase(config.db);
  const cli = await openExtensionCli(config, log);
  const close = async () => {
    await Promise.allSettled(apps.map((app) => closeKernelApp(app)));
    await cli.close();
    await raw.destroy();
    vi.restoreAllMocks();
    globalThis.__revocationCtxs = undefined;
    globalThis.__revocationBus = undefined;
    globalThis.__revocationJobs = undefined;
    await Promise.all([postgres.stop(), redis.stop(), rm(root, { force: true, recursive: true })]);
  };
  try {
    const artifact = await fixture(
      opts.inflight === true,
      opts.provider === true,
      origin !== undefined,
    );
    const sha256 = createHash("sha256").update(artifact).digest("hex");
    await asPlatform("stage the revocation fixture", async () => {
      const review = await cli.installs.ingest(null, artifact, { source: "file", ref: "dual" });
      await cli.ops.install(REVOCATION_FIXTURE, review.sha256, null);
      await cli.ops.enable(REVOCATION_FIXTURE, null);
    });
    const pkg = await db
      .selectFrom("extension_packages")
      .select(["sha512", "version"])
      .where("sha256", "=", sha256)
      .executeTakeFirstOrThrow();
    if (!pkg.sha512) throw new Error("The package digest is recorded at ingest");
    const revision: RevisionIdentity = {
      plugin: REVOCATION_FIXTURE,
      version: pkg.version,
      sha512: pkg.sha512,
    };
    await db.insertInto("orgs").values({ id: ORG, name: "Revocation org", slug: "rev" }).execute();
    await withOrgScope(ORG, () =>
      db
        .insertInto("component_org_switches")
        .values({ org_id: ORG, kind: "extension", component_id: REVOCATION_FIXTURE, enabled: true })
        .execute(),
    );
    // The grant a review of this revision records on this host (no isolation configured): its
    // purpose rows and the full-access realms with every forcing key the decision computes
    // (host.no-isolation, a policy hook, a public route, ...), as the confirm writes them.
    const reviewed = await readExtensionPackage(artifact, {
      maxBytes: config.packages.maxBytes,
      hostSdkVersion: SDK_VERSION,
    });
    const set = permissionSetOfPackage(reviewed);
    const keys = permissionKeys(set);
    const decision = executionDecision({
      ...revisionExecutionInput(reviewed, set),
      host: "not_configured",
    });
    const handles = databaseHandles(raw, log);
    const grant = await new ExtensionRevisionGrants(handles.db, handles.txHost).record({
      revision,
      purposes: grantPurposeRows(set, decision).rows,
      realms: decision.fullAccess,
      reviewHash: "review-dual",
      approvalScope: { mode: "all" },
      source: "review",
      publisher: { evidence: "none" },
      approvedBy: null,
    });

    const overrides: KernelOverride[] = [];
    const ctxs: ExtensionContext[] = [];
    for (const replica of [0, 1]) {
      const loadedBefore = globalThis.__revocationCtxs.length;
      apps.push(
        await startKernelApp(
          {
            ...config,
            extensionHost: { ...config.extensionHost, dir: join(root, `cache-${replica}`) },
          },
          {
            logger: log,
            env: {},
            overrides,
            [KERNEL_FIXTURE_TRUST]: { config: true, installDigests: [sha256] },
          },
          { signals: new EventEmitter() },
        ),
      );
      // the ctx this replica's start loaded (each start loads the fixture once)
      const loaded = globalThis.__revocationCtxs.slice(loadedBefore);
      if (loaded.length !== 1 || !loaded[0])
        throw new Error(`Replica ${replica} loads the fixture once`);
      ctxs.push(loaded[0]);
    }
    const [first, second] = apps;
    const [, siblingCtx] = ctxs;
    if (!first || !second || !siblingCtx) throw new Error("Both replicas load the fixture");
    const sibling = second.get(ExtensionHost);
    const dropped = vi.spyOn(sibling, "fenceRevocation").mockResolvedValue();
    const policyOnSibling = () =>
      withOrgScope(ORG, () =>
        sibling.hooks.run(
          "tool.preExecute",
          {
            orgId: ORG,
            accountId: "account",
            agentId: "agent",
            agentVersion: 1,
            conversationId: "conversation",
            runId: "run",
            step: 1,
            callId: "call",
            toolKey: "echo",
            specHash: "hash",
            input: {},
          },
          new AbortController().signal,
        ),
      );
    const epoch = async () =>
      BigInt(
        (
          await sql<{
            epoch: string;
          }>`SELECT epoch::text AS epoch FROM capybara.extension_grant_epoch`.execute(raw)
        ).rows[0]?.epoch ?? "0",
      );
    const address = second.getHttpServer().address();
    if (address === null || typeof address === "string") throw new Error("The sibling listens");
    return {
      revision,
      keys,
      grantKeys: grant.keys,
      redisUrl: redis.url,
      /** The sibling's HTTP base URL (it listens on a free port). */
      siblingUrl: `http://127.0.0.1:${address.port}`,
      /** The sibling's tool registry (extension tools run through the instance's tracker). */
      siblingTools: second.get(ToolRegistry),
      revocations: first.get(ExtensionRevocations),
      async adminSession(): Promise<{ account: { id: string }; request: Req }> {
        const login = "restore-admin";
        const account = await accountsFor(db).createLocal({
          login,
          password: PW,
          displayName: "Restore admin",
          superAdmin: true,
        });
        const request = await session({ http: kernelAppHttp(first) }, login);
        return { account, request };
      },
      sibling,
      siblingLifecycle: second.get(ExtensionLifecycle),
      siblingCtx,
      /** The first replica's host (where revocations commit). */
      primary: first.get(ExtensionHost),
      /** The ctx of the instance the sibling serves now (a reload replaces it). */
      siblingCurrentCtx: (): ExtensionContext => {
        const current = sibling.current(REVOCATION_FIXTURE) as unknown as
          | { ctx: ExtensionContext }
          | undefined;
        if (!current) throw new Error("The sibling serves no instance of the fixture");
        return current.ctx;
      },
      dropped,
      echoOnSibling: () =>
        sibling.tools().some((t) => t.plugin === REVOCATION_FIXTURE && t.spec.name === "echo"),
      policyOnSibling,
      /** The sibling's computed decision: its lease's refused keys. */
      refusedOnSibling: () =>
        [...(sibling.revocationDecisions(REVOCATION_FIXTURE)[0]?.refused ?? [])].sort(),
      epoch,
      close,
    };
  } catch (err) {
    await close();
    throw err;
  }
}
