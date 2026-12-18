import { createHash, randomUUID } from "node:crypto";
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
  type UiContribution,
} from "@capybara-hq/plugin-sdk";
import {
  prepareRlsTestDb,
  registerTestExtensionNames,
  startTestPostgres,
  startTestRedis,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import { vi } from "vitest";
import {
  closeKernelApp,
  KERNEL_FIXTURE_TRUST,
  kernelAppHttp,
  startKernelApp,
} from "../../src/app.js";
import { ClientBuilds } from "../../src/client/client-builds.service.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { ServiceEvents } from "../../src/device-access/service-events.js";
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
import { createLogger } from "../../src/log.js";
import type { KernelOverride } from "../../src/overrides.js";
import { SetupChecksService } from "../../src/setup/setup-checks.service.js";
import { PrefixedStorage } from "../../src/storage/storage.service.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import { UiViews } from "../../src/ui/views.js";
import { MemoryObjectStore } from "../storage/memory-store.js";
import { databaseHandles, NO_OUTBOX } from "./database.js";
import { accountsFor } from "./identity.js";
import { pluginTgz } from "./plugin-packages.js";
import { PW, type Req, runConfig, session } from "./runs.js";
import { seedGuideFiles } from "./setup-guides.js";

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
    { method: "GET", path: "/stream-revoked", access: "public", response: "stream" },
    { method: "GET", path: "/stream-kept", access: "public", response: "stream" },
  ],
};
const CALL_PERMISSIONS: ExtensionPermissionDeclarations = {
  setupChecks: ["check-revoked", "check-kept", "check-unloaded"],
  client: true,
  ui: {
    views: ["view-revoked", "view-kept"],
    components: ["board", "removed-board"],
    actions: ["board"],
    queries: ["board"],
  },
  deviceAccess: {
    services: ["svc-revoked", "svc-kept"],
    hostServices: ["svc-revoked", "svc-kept"],
  },
};
const CALL_UI: UiContribution[] = [
  ...(["view-revoked", "view-kept"] as const).map(
    (id): UiContribution => ({
      id,
      title: { en: id, zh: id },
      slot: "platform.page",
      kind: "view",
    }),
  ),
  ...(["board", "removed-board"] as const).map(
    (id): UiContribution => ({
      id,
      title: { en: id, zh: id },
      slot: "platform.page",
      kind: "component",
    }),
  ),
];
const CHECK_GUIDE = "withdrawal-checks";
const CHECK_DOC =
  "# Withdrawal checks\n\n::check check-revoked Withdrawn check\n\n::check check-kept Unaffected check\n\n::check check-unloaded Unloaded check\n";
const CALL_SETUP = `
    const hold = (kind, id, signal) => globalThis.__revocationCalls.hold(kind + ":" + id, signal);
    for (const id of ["check-revoked", "check-kept", "check-unloaded"]) {
      ctx.setup.check(id, {
        place: "extension-deployment",
        async run({ signal }) {
          await hold("check", id, signal);
          return { status: "ok" };
        },
      });
    }
    for (const id of ["view-revoked", "view-kept", "board", "removed-board"]) {
      ctx.ui.view(id, async ({ signal }) => {
        await hold("view", id, signal);
        return { blocks: [] };
      });
    }
    for (const id of ["board", "removed-board"]) {
      ctx.ui.action(id, async ({ signal }) => {
        await hold("action", id, signal);
        return {};
      });
      ctx.ui.query(id, async ({ signal }) => {
        await hold("query", id, signal);
        return { ok: true };
      });
    }
    for (const service of ["svc-revoked", "svc-kept"]) {
      ctx.deviceAccess.onServiceEvent(service, async (event) => {
        const probe = globalThis.__revocationCalls;
        try {
          await hold("service", service);
          if (service === "svc-revoked") {
            try {
              await ctx.deviceAccess.hostRequest(
                { orgId: event.orgId, accountId: event.accountId, deviceId: event.deviceId },
                { service, body: event.body },
              );
              probe.hostRequest(undefined);
            } catch (error) {
              probe.hostRequest(error);
            }
          }
        } finally {
          probe.serviceFinished(service);
        }
      });
    }
`;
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
  var __revocationCalls:
    | {
        hold(id: string, signal?: AbortSignal): Promise<void>;
        hostRequest(error: unknown): void;
        serviceFinished(service: string): void;
      }
    | undefined;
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
const inflightSetup = (silentTool: boolean) => `
    for (const name of ["blocked_revoked", "blocked_kept"]) {
      ctx.tools.register(
        {
          name, description: "Blocks until the test releases it. Test fixture only.",
          inputSchema: { type: "object" },
          ...(${silentTool} && name === "blocked_kept" && { defaultPolicy: "allow" }),
        },
        async () => {
          globalThis.__revocationInflight.started(name);
          // ignores its signal: only the kernel's race can end the call early
          await globalThis.__revocationInflight.released;
          return { content: [{ type: "text", text: name }] };
        },
      );
    }
    for (const path of ["/stream-revoked", "/stream-kept"]) {
      ctx.http.registerRouter({ ["GET " + path]: async (req) => {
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
      } });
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
  extendedInflight: boolean,
  silentTool: boolean,
): Promise<Uint8Array> {
  const permissions: ExtensionPermissionDeclarations = {
    ...permissionsOf(inflight),
    ...(silentTool && {
      silentTools: [
        {
          value: "blocked_kept",
          purpose: {
            zh: "无需确认即可启动测试调用。",
            en: "Starts the held fixture call without asking.",
          },
        },
      ],
    }),
    ...(extendedInflight && CALL_PERMISSIONS),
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
    ...(extendedInflight && { ui: CALL_UI }),
    setup() {},
  });
  const entry = `import { defineExtension } from "@capybara-hq/plugin-sdk";
export default defineExtension({
  name: ${JSON.stringify(REVOCATION_FIXTURE)},
  version: "1.0.0",
  sdk: "^0.1.0-rc.0",
  provides: ${JSON.stringify(provides)},
  permissions: ${JSON.stringify(permissions)},
  ${extendedInflight ? `ui: ${JSON.stringify(CALL_UI)},` : ""}
  async setup(ctx) {
    (globalThis.__revocationCtxs ??= []).push(ctx);
    await ctx.bus.subscribe(${JSON.stringify(REVOCATION_TOPIC)}, async (message) => {
      (globalThis.__revocationBus ??= []).push(message);
    });
    ctx.queue.define(${JSON.stringify(REVOCATION_QUEUE)}, async (data) => {
      // which instance ran it: the index of its ctx among the loaded ones
      (globalThis.__revocationJobs ??= []).push({ ...data, by: (globalThis.__revocationCtxs ?? []).indexOf(ctx) });
    });
    ctx.tools.register(${JSON.stringify({ ...ECHO, ...(silentTool && { defaultPolicy: "allow" }) })}, async () => ({ content: [{ type: "text", text: "echo" }] }));
    ctx.hooks.on("tool.preExecute", async () => undefined, { mode: "policy" });${
      provider
        ? `
    ctx.provide(${JSON.stringify(REVOCATION_PROVIDED)}, { async search() { return { results: [] }; }, extra: { async ping() { return "pong"; } } });`
        : ""
    }${inflight ? inflightSetup(silentTool) : ""}${extendedInflight ? CALL_SETUP : ""}
  },
});
`;
  const clientPath = "./dist/client/client.mjs";
  const clientCode = "export default {};";
  return pluginTgz({
    manifest: { name: REVOCATION_FIXTURE, version: "1.0.0" },
    ...(extendedInflight && { files: { "dist/client/client.mjs": clientCode } }),
    extension: {
      manifest: staticManifestOf(real) as unknown as Record<string, unknown>,
      entry,
      ...(extendedInflight && {
        section: {
          client: {
            entry: clientPath,
            realm: "inPage",
            apiVersion: 1,
            integrity: {
              [clientPath]: `sha384-${createHash("sha384").update(clientCode).digest("base64")}`,
            },
          },
        },
      }),
    },
  });
}

export async function startRevocationReplicas(
  /** `worker`: both replicas also run the worker role (extension queue workers run). */
  opts: {
    inflight?: boolean;
    extendedInflight?: boolean;
    silentTool?: boolean;
    provider?: boolean;
    worker?: boolean;
    privateEndpointOrigin?: string;
  } = {},
) {
  const [postgres, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  const root = await mkdtemp(join(tmpdir(), "capybara-revocation-dual-"));
  const raw = createDb(postgres.url, 2);
  const db = kernelDb(raw);
  const warnings: { plugin: string; tool: string }[] = [];
  const log = opts.silentTool
    ? createLogger("warn", {
        write: (line) => {
          const record = JSON.parse(line);
          if (
            record.msg ===
            "Extension tool asks to run silently without declaring permissions.silentTools"
          ) {
            warnings.push({ plugin: record.plugin, tool: record.tool });
          }
        },
      })
    : createLogger("error");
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
  // split database roles: the fixture's own login, provisioned like the worker does
  await registerTestExtensionNames([REVOCATION_FIXTURE]);
  config.db = await prepareRlsTestDb(config.db);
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
    if (opts.extendedInflight) {
      const store = new MemoryObjectStore();
      cli.app
        .get(ClientBuilds)
        .useCliStorage(new PrefixedStorage({ provider: () => store, plugins: async () => [] }));
    }
    const artifact = await fixture(
      opts.inflight === true || opts.silentTool === true,
      opts.provider === true,
      origin !== undefined,
      opts.extendedInflight === true,
      opts.silentTool === true,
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
    if (opts.extendedInflight) {
      const itemId = randomUUID();
      const files = await seedGuideFiles(db, { [`guides/${CHECK_GUIDE}.md`]: CHECK_DOC });
      await db
        .insertInto("catalog_items")
        .values({
          id: itemId,
          name: REVOCATION_FIXTURE,
          package_name: `@test/plugin-${REVOCATION_FIXTURE}`,
          publisher: "Test",
          description: "Revocation checks",
          latest_version: pkg.version,
          policy: "allow",
          disabled: false,
        })
        .execute();
      await db
        .insertInto("catalog_item_versions")
        .values({
          item_id: itemId,
          version: pkg.version,
          manifest: JSON.stringify({
            schemaVersion: 1,
            name: REVOCATION_FIXTURE,
            version: pkg.version,
            publisher: "Test",
            description: "Revocation checks",
            setupGuides: [{ id: CHECK_GUIDE, place: "extension-deployment" }],
          }),
          source: "file",
          source_ref: "withdrawal",
          object_prefix: null,
          files: JSON.stringify(files),
          size: 1000,
        })
        .execute();
    }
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
    const grant = await new ExtensionRevisionGrants(handles.db, handles.txHost, NO_OUTBOX).record({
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
      siblingApp: second,
      primaryTools: first.get(ToolRegistry),
      warnings,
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
      db,
      orgId: ORG,
      get siblingViews() {
        return second.get(UiViews);
      },
      get siblingServiceEvents() {
        return second.get(ServiceEvents);
      },
      runSiblingCheck: (accountId: string, id: string) =>
        second
          .get(SetupChecksService)
          .deploymentRun(accountId, REVOCATION_FIXTURE, CHECK_GUIDE, id, {}),
      siblingCheckStates: (accountId: string) =>
        second.get(SetupChecksService).deploymentStates(accountId, REVOCATION_FIXTURE, CHECK_GUIDE),
      siblingLifecycle: second.get(ExtensionLifecycle),
      siblingCtx,
      /** The first replica's host (where revocations commit). */
      primary: first.get(ExtensionHost),
      /**
       * Resolves once both replicas' permission leases have confirmed the fixture's silent tool
       * `name`: the confirmed state its `defaultPolicy: "allow"` reads (a lease confirms after the
       * load, asynchronously). Throws when either replica refuses it.
       */
      async confirmSilentOnBoth(name: string): Promise<void> {
        const instances = [first.get(ExtensionHost), sibling].map((host) =>
          host.current(REVOCATION_FIXTURE),
        );
        const confirmed = await Promise.all(
          instances.map((instance) => instance?.confirmSilentTool(name) ?? false),
        );
        if (!confirmed.every(Boolean)) {
          throw new Error(`A replica did not confirm the silent tool ${name}`);
        }
      },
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
