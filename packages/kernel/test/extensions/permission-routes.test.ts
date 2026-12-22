import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineExtension, SDK_VERSION, staticManifestOf } from "@capybara-hq/plugin-sdk";
import {
  grantPackageRevision,
  startTestPostgres,
  startTestRedis,
  TEST_MASTER_KEY,
  type TestContainer,
} from "@capybara-hq/testing";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CatalogScopeService } from "../../src/catalog/catalog-scope.service.js";
import { BrowserKillExposures } from "../../src/client/kill-exposures.service.js";
import type { KernelConfig } from "../../src/config/schema.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { ExtensionAdminOps } from "../../src/extensions/admin-ops.js";
import { BootstrapReviewService } from "../../src/extensions/bootstrap-review.js";
import { enabledExtensionsByOrg, isExtensionEnabled } from "../../src/extensions/enabled.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import { ExtensionInstalls } from "../../src/extensions/installs.js";
import {
  assertIsolatedSection,
  isolatedDeploymentSchema,
} from "../../src/extensions/isolated/admission.js";
import { CodecInvocation } from "../../src/extensions/isolated/codecs/index.js";
import { ConfigCredentialBroker } from "../../src/extensions/isolated/credential-broker.js";
import {
  IsolationStatusReader,
  ReplicaIsolationStore,
} from "../../src/extensions/isolated/status.js";
import { permissionSetOfPackage, readExtensionPackage } from "../../src/extensions/package.js";
import type { PermissionReviewView } from "../../src/extensions/permissions.schemas.js";
import { ExtensionPermissions } from "../../src/extensions/permissions.service.js";
import { ExtensionRegistry } from "../../src/extensions/registry.js";
import { ExtensionRevisionApprovals } from "../../src/extensions/revision-approvals.js";
import {
  ExtensionRevisionGrants,
  effectiveKeys,
  RevisionGrantError,
} from "../../src/extensions/revision-grants.js";
import { RevisionReviews } from "../../src/extensions/revision-review.js";
import { ExtensionRevocations } from "../../src/extensions/revocation.js";
import { ReplicaStatusStore, replicaReportId } from "../../src/extensions/sources.js";
import {
  CleanupFenceError,
  StorageCleanupPolicy,
} from "../../src/extensions/storage-cleanup-policy.js";
import { ApiTokenService } from "../../src/identity/api-tokens.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { PLATFORM_EXCLUSIONS } from "../../src/platform/exclusions.js";
import { ExtensionPermissionOperations } from "../../src/platform/ops/extension-permissions.ops.js";
import { PlatformOperations } from "../../src/platform/registry.js";
import { ProviderRegistry } from "../../src/runtime/providers.js";
import { ConnectorContent } from "../../src/tools/connector-content.js";
import { ToolDrift } from "../../src/tools/drift.js";
import { ToolPipeline } from "../../src/tools/pipeline.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import { accountsFor } from "../helpers/identity.js";
import { approveBody, approveUrl, reviewUrl } from "../helpers/permissions.js";
import { bootstrapFixture, pluginTgz } from "../helpers/plugin-packages.js";
import {
  ageSessionAuthentication,
  createAgent,
  createConv,
  createOrg,
  enableModelProviders,
  eventsOf,
  PW,
  postMessage,
  type Req,
  reauthenticate,
  runConfig,
  session,
  startKernel,
  type TestKernel,
  waitFor,
  waitForTerminal,
} from "../helpers/runs.js";

/**
 * The extension permission routes (plan task 1.4a) and the isolation status (1.4j): inventory,
 * review, a person's approval (the revision grant and, until 1.5a, the legacy snapshot), revocation,
 * the isolation projection, the org admins' full-access disclosure and the scope edit that only
 * narrows through the Platform tool.
 */

const purpose = { zh: "调用接口", en: "Calls the API" };
const MAX_BYTES = 4 * 1024 * 1024;
const sha512 = (b: Uint8Array) => createHash("sha512").update(b).digest("hex");

let pgc: TestContainer;
let rd: TestContainer;
let db: KernelSchemaDb;
let destroyDb: () => Promise<void>;
let pluginsDir: string;
let k: TestKernel;
let admin: Req;
let member: Req;
let otherBoss: Req;
let orgA: string;
let orgB: string;
let rootId: string;

const tgz = (name: string, version = "1.0.0", blocked = false) =>
  pluginTgz({
    manifest: { name, version },
    packageName: `@acme/plugin-${name}`,
    extension: {
      // a blocked revision keeps its permission without a purpose
      purposes: !blocked,
      entry: "export default {}",
      manifest: {
        permissions: {
          network: [{ value: "api.example.com", purpose }],
          kv: { purpose: { zh: "缓存", en: "Caches" } },
          // a permission without a purpose blocks the review
          ...(blocked && { secrets: true }),
        },
      } as never,
    },
  });

/** Stores and installs an extension directly (no catalog item). */
async function installed(name: string, version = "1.0.0", blocked = false) {
  const bytes = await tgz(name, version, blocked);
  const review = await asPlatform("store the package", () =>
    k.app.get(ExtensionInstalls).ingest(null, bytes, { source: "file", ref: `${name}-${version}` }),
  );
  await asPlatform("install it", () =>
    k.app.get(ExtensionAdminOps).install(name, review.sha256, null),
  );
  return { bytes, sha256: review.sha256, sha512: sha512(bytes) };
}

const getReview = async (name: string): Promise<PermissionReviewView> => {
  const res = await admin({ method: "GET", url: reviewUrl(name) });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<PermissionReviewView>();
};

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  await migrate(pgc.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  const raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  destroyDb = () => raw.destroy();
  pluginsDir = await mkdtemp(join(tmpdir(), "kernel-permission-routes-"));
  const config: KernelConfig = runConfig(
    { pg: pgc.url, redis: rd.url },
    {
      roles: ["api", "worker"],
      extensionHost: { dir: pluginsDir },
      packages: { maxBytes: MAX_BYTES },
      // pr-alias declares object-store; the operator also lists it under minio
      net: {
        privateEndpoints: {
          "object-store": { origin: "http://store.internal:9000", plugins: ["pr-alias"] },
          minio: { origin: "http://minio.internal:9000", plugins: ["pr-alias"] },
        },
      } as never,
    },
  );
  k = await startKernel(config, { env: {} });
  const accounts = accountsFor(db);
  rootId = (
    await accounts.createLocal({ login: "root", password: PW, displayName: "R", superAdmin: true })
  ).id;
  const memberId = (await accounts.createLocal({ login: "mem", password: PW, displayName: "M" }))
    .id;
  await accounts.createLocal({ login: "boss2", password: PW, displayName: "B2" });
  admin = await session(k, "root");
  member = await session(k, "mem");
  otherBoss = await session(k, "boss2");
  orgA = await createOrg(admin, "Org A");
  orgB = await createOrg(otherBoss, "Org B");
  await db
    .insertInto("memberships")
    .values({ org_id: orgA, account_id: memberId, role: "member" })
    .execute();
});

afterAll(async () => {
  await k?.close();
  await destroyDb?.();
  if (pluginsDir) await rm(pluginsDir, { recursive: true, force: true });
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

describe("access", () => {
  it("is for super admins only", async () => {
    for (const url of [
      "/api/v1/admin/extension-permissions",
      "/api/v1/admin/extension-isolation",
      reviewUrl("x"),
    ]) {
      const res = await member({ method: "GET", url });
      expect(res.statusCode, url).toBe(403);
    }
  });

  it("refuses members' approve and revoke", async () => {
    for (const path of ["approve", "revoke"]) {
      const res = await member({
        method: "POST",
        url: `/api/v1/admin/extension-permissions/x/${path}`,
        payload: { revision: { version: "1.0.0", sha512: "0".repeat(128) }, reviewHash: "x" },
      });
      expect(res.statusCode, path).toBe(403);
    }
  });

  it("has no Platform operation that approves: a human security consent exclusion", () => {
    const route = "POST /api/v1/admin/extension-permissions/:name/approve";
    expect(
      k.app
        .get(PlatformOperations)
        .all()
        .filter((op) => op.mirrors.includes(route)),
    ).toEqual([]);
    expect(PLATFORM_EXCLUSIONS.find((e) => e.route === route)).toMatchObject({
      category: "human-only",
      reason: expect.stringContaining("Human security consent"),
    });
  });
});

describe("private endpoints beside the review", () => {
  it("reads whether a plugin runs in-process from the app's extension registry", () => {
    const service = k.app.get(ExtensionPermissions) as unknown as { registry: unknown };
    expect(service.registry).toBe(k.app.get(ExtensionRegistry));
  });

  it("shows the declared alias's origin and flags an alias the plugin does not declare", async () => {
    const bytes = await pluginTgz({
      manifest: { name: "pr-alias", version: "1.0.0" },
      packageName: "@acme/plugin-pr-alias",
      extension: {
        entry: "export default {}",
        manifest: {
          permissions: {
            net: {
              privateEndpoints: [
                { alias: "object-store", purpose: { zh: "访问内部存储", en: "Reach the store" } },
              ],
            },
          },
        } as never,
      },
    });
    const ingested = await asPlatform("store the package", () =>
      k.app.get(ExtensionInstalls).ingest(null, bytes, { source: "file", ref: "pr-alias-1.0.0" }),
    );
    await asPlatform("install it", () =>
      k.app.get(ExtensionAdminOps).install("pr-alias", ingested.sha256, null),
    );
    const view = await getReview("pr-alias");
    expect(view.privateEndpoints).toEqual({
      declared: [{ alias: "object-store", origin: "http://store.internal:9000" }],
      undeclared: [{ alias: "minio", origin: "http://minio.internal:9000" }],
    });
    // the declared alias is a reviewed row; its origin is not (deployment config)
    expect(
      view.review.display.rows.find(
        (r: { key: string }) => r.key === "permissions.net.privateendpoints:object-store",
      ),
    ).toMatchObject({ risk: "sensitive", en: "Reach the store" });
    // the health scan reads enabled installs (as the replicas run them)
    await db
      .updateTable("extension_installs")
      .set({ desired_state: "enabled" })
      .where("name", "=", "pr-alias")
      .execute();
    const health = await admin({ method: "GET", url: "/api/v1/admin/overview/health" });
    expect(health.statusCode, health.body).toBe(200);
    expect(
      (health.json().privateEndpointGaps as { plugin: string; kind: string; alias: string }[])
        .filter((g) => g.plugin === "pr-alias")
        .map(({ kind, alias }) => ({ kind, alias })),
    ).toEqual([{ kind: "undeclared", alias: "minio" }]);
  });
});

describe("private endpoints in the catalog import review (#1536)", () => {
  it("carries the aliases as configured now, outside the review hash", async () => {
    const bytes = await pluginTgz({
      manifest: { name: "pr-alias-cat", version: "1.0.0" },
      packageName: "@acme/plugin-pr-alias-cat",
      extension: {
        entry: "export default {}",
        manifest: {
          permissions: {
            net: {
              privateEndpoints: [
                { alias: "object-store", purpose: { zh: "访问内部存储", en: "Reach the store" } },
              ],
            },
          },
        } as never,
      },
    });
    const prepared = await admin({
      method: "POST",
      url: "/api/v1/admin/catalog/import/file",
      headers: { "content-type": "application/octet-stream" },
      payload: Buffer.from(bytes),
    });
    expect(prepared.statusCode, prepared.body).toBe(200);
    const { stagingId, review } = prepared.json() as {
      stagingId: string;
      review: {
        reviewHash: string;
        extension: { revision: { hash: string; acknowledge: string[] }; privateEndpoints: unknown };
      };
    };
    // the alias is not configured for this plugin: declared, no origin
    expect(review.extension.privateEndpoints).toEqual({
      declared: [{ alias: "object-store", origin: null }],
      undeclared: [],
    });
    // the operator configures the alias for it, and lists it under another alias (net config is
    // read at every review; not hot, so the read is substituted here)
    const config = k.app.get(KernelConfigService);
    const before = config.get();
    const spy = vi.spyOn(config, "get").mockReturnValue({
      ...before,
      net: {
        ...before.net,
        privateEndpoints: {
          ...(before.net.privateEndpoints ?? {}),
          "object-store": {
            origin: "http://store.internal:9000",
            plugins: ["pr-alias", "pr-alias-cat"],
          },
          legacy: { origin: "http://legacy.internal:80", plugins: ["pr-alias-cat"] },
        },
      },
    } as never);
    try {
      const reopened = await admin({
        method: "GET",
        url: `/api/v1/admin/catalog/imports/${stagingId}`,
      });
      expect(reopened.statusCode, reopened.body).toBe(200);
      const again = reopened.json().review as typeof review;
      expect(again.extension.privateEndpoints).toEqual({
        declared: [{ alias: "object-store", origin: "http://store.internal:9000" }],
        undeclared: [{ alias: "legacy", origin: "http://legacy.internal:80" }],
      });
      // deployment config, not part of the review: both hashes stay the same
      expect(again.reviewHash).toBe(review.reviewHash);
      expect(again.extension.revision.hash).toBe(review.extension.revision.hash);
      // and the staged review still confirms with the hash the person read
      const confirmed = await admin({
        method: "POST",
        url: `/api/v1/admin/catalog/imports/${stagingId}/confirm`,
        payload: {
          reviewHash: review.reviewHash,
          fullAccessAcknowledgement: {
            reviewHash: review.extension.revision.hash,
            realms: review.extension.revision.acknowledge,
          },
        },
      });
      expect(confirmed.statusCode, confirmed.body).toBe(201);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("platform credential policy", () => {
  const archive = (name: string, marked: boolean) =>
    pluginTgz({
      manifest: { name, version: "1.0.0" },
      packageName: `@acme/plugin-${name}`,
      extension: {
        manifest: {
          provides: ["directory@1"],
          config: {
            deployment: ["apiUrl", "appId", "appSecret"].map((path) => ({
              path,
              secret: path === "appSecret",
              hot: false,
            })),
          },
          permissions: {
            credentialPlacements: [
              {
                id: "login-app",
                operation: "directory.listMembers",
                scheme: "credential-exchange",
                ...(marked && { platformCredential: true }),
                destination: { kind: "config-url", field: "apiUrl" },
                pathPrefix: "/open-apis/tenant/v2/tenant/query",
                method: "GET",
                placement: { kind: "bearer" },
                purpose,
                exchange: {
                  destination: { kind: "config-url", field: "apiUrl" },
                  path: "/open-apis/auth/v3/tenant_access_token/internal",
                  fields: [
                    { name: "app_id", configField: "appId" },
                    { name: "app_secret", configField: "appSecret" },
                  ],
                  tokenPath: ["tenant_access_token"],
                  expiresInPath: ["expire"],
                },
              },
            ],
          },
        } as never,
        section: {
          configSchemas: {
            deployment: {
              type: "object",
              properties: {
                apiUrl: { type: "string", "x-platform-only": true },
                appId: { type: "string", "x-platform-only": true },
                appSecret: { type: "string", "x-platform-only": true, "x-secret": true },
              },
            },
          },
        },
      },
    });

  async function install(name: string, bytes: Uint8Array) {
    await asPlatform("install a directory credential fixture", async () => {
      const stored = await k.app
        .get(ExtensionInstalls)
        .ingest(null, bytes, { source: "file", ref: name });
      await k.app.get(ExtensionAdminOps).install(name, stored.sha256, null);
    });
    return getReview(name);
  }

  async function bootstrapReview(bytes: Uint8Array, marked: boolean) {
    const fixture = await bootstrapFixture([{ bytes, required: true }]);
    try {
      await asPlatform("review the directory pin", async () => {
        const bootstrap = k.app.get(BootstrapReviewService);
        const inputs = await bootstrap.collect({
          manifest: fixture.manifest,
          dir: fixture.dir,
          network: false,
          declared: false,
        });
        const batch = await bootstrap.review(inputs);
        expect(batch.entries).toMatchObject([{ status: "approvable" }]);
        if (marked)
          await expect(bootstrap.approve(inputs, batch.hash, "config")).rejects.toThrow(
            "signed-in super admin",
          );
      });
    } finally {
      await fixture.cleanup();
    }
  }

  describe("unmarked Lark login-app", () => {
    const name = "pr-old-login";
    let bytes: Uint8Array;
    let section: Awaited<ReturnType<typeof readExtensionPackage>>["section"];
    beforeAll(async () => {
      bytes = await archive(name, false);
      ({ section } = await readExtensionPackage(bytes, {
        maxBytes: MAX_BYTES,
        hostSdkVersion: SDK_VERSION,
      }));
    });

    it("keeps the archive readable in bootstrap, review and decisions", async () => {
      await bootstrapReview(bytes, false);
      const view = await install(name, bytes);
      expect(view.review.blocked).toBeUndefined();
      expect(view.review.display.rows.some((row) => row.key.includes("login-app"))).toBe(true);
      const decisions = await asPlatform("read installed grants", () =>
        k.app.get(ExtensionRevisionApprovals).decisions(name),
      );
      expect(decisions).toHaveLength(1);
      expect(decisions[0]?.status).not.toBe("unreadable");
    });

    it("refuses isolated admission", () => {
      expect(() => assertIsolatedSection(section)).toThrow(/override-level/);
    });

    function invocation() {
      const controller = new AbortController();
      const call = new CodecInvocation(
        {
          invocation: "test",
          lane: "directory",
          role: "worker",
          mode: "org",
          orgId: orgA,
          revision: "rev",
        },
        { parentDeadline: performance.now() + 5000, maxTimeoutMs: 5000, maxReferences: 1 },
      );
      const broker = (schema: unknown) =>
        new ConfigCredentialBroker({
          revision: "rev",
          schema: isolatedDeploymentSchema(schema),
          declarations: section.manifest.permissions.credentialPlacements ?? [],
          authorize: async () => ({ generation: 1, signal: controller.signal }),
          network: async () => true,
          fetch: async () => new Response("unused"),
          retired: controller.signal,
        });
      const issue = (issuer: ConfigCredentialBroker) =>
        issuer.issue(
          "login-app",
          {
            operation: "directory.listMembers",
            source: "platform",
            config: { apiUrl: "https://vendor.example", appId: "app", appSecret: "secret" },
          },
          call,
          orgA,
          controller.signal,
        );
      const claim = (owner: ConfigCredentialBroker, id: string) =>
        owner.claim(
          id,
          new URL("https://vendor.example/open-apis/tenant/v2/tenant/query"),
          "GET",
          call,
          call.laneScope(),
          controller.signal,
          () => {},
          () => {},
        );
      return {
        archived: broker(section.configSchemas?.deployment),
        broker,
        issue,
        claim,
        close() {
          call.close();
          controller.abort();
        },
      };
    }

    it("refuses reference issue for the archived platform inputs", async () => {
      const ctx = invocation();
      try {
        await expect(ctx.issue(ctx.archived)).rejects.toMatchObject({ code: "refused" });
      } finally {
        ctx.close();
      }
    });

    it("refuses claim even for a live reference with the same placement key", async () => {
      const ctx = invocation();
      try {
        // Issue against an override-level schema to reach claim independently. The declaration,
        // invocation, scope, target and key stay identical. Only the input ownership changes.
        const issuer = ctx.broker({
          type: "object",
          properties: {
            apiUrl: { type: "string", "x-platform-only": true },
            appId: { type: "string" },
            appSecret: { type: "string", "x-secret": true },
          },
        });
        const control = await ctx.issue(issuer);
        expect(ctx.claim(issuer, control)).toBeDefined();
        const id = await ctx.issue(issuer);
        expect(() => ctx.claim(ctx.archived, id)).toThrow(
          expect.objectContaining({ code: "refused" }),
        );
      } finally {
        ctx.close();
      }
    });
  });

  it("skips automatic approval for a marked placement", async () => {
    const name = "pr-auto-login";
    const bytes = await archive(name, true);
    const pkg = await readExtensionPackage(bytes, {
      maxBytes: MAX_BYTES,
      hostSdkVersion: SDK_VERSION,
    });
    const result = await asPlatform("try automatic grant", () =>
      k.app.get(RevisionReviews).autoGrant({
        revision: { plugin: name, version: "1.0.0", sha512: sha512(bytes) },
        pkg,
        set: permissionSetOfPackage(pkg),
        approvalScope: { mode: "all" },
      }),
    );
    expect(result).toMatchObject({
      status: "skipped",
      reason: expect.stringContaining("Platform credentials"),
    });
  });

  it("refuses a bootstrap preseed for a marked placement", async () => {
    await bootstrapReview(await archive("pr-pin-login", true), true);
  });

  it("requires a web session for platform credential confirmation", async () => {
    const name = "pr-session-login";
    const view = await install(name, await archive(name, true));
    const keys = view.review.display.rows
      .filter((row) => row.platformCredential)
      .map((row) => row.key);
    expect(keys).toHaveLength(1);
    const payload = {
      ...approveBody(view),
      fullAccessAcknowledgement: {
        reviewHash: view.review.hash,
        realms: view.review.acknowledge,
        platformCredentialKeys: keys,
      },
    };
    const created = await admin({
      method: "POST",
      url: "/api/v1/me/tokens",
      payload: { name: "platform-review" },
    });
    const denied = await k.http.inject({
      method: "POST",
      url: approveUrl(name),
      payload,
      headers: { authorization: `Bearer ${created.json().token}` },
    });
    expect(denied.statusCode, denied.body).toBe(403);
    expect(denied.json().error.code).toBe("auth.session_required");
    const approved = await admin({ method: "POST", url: approveUrl(name), payload });
    expect(approved.statusCode, approved.body).toBe(200);
  });
});

describe("review and approve", () => {
  it("reviews the installed revision and hands the Platform tool off to the confirm page", async () => {
    const { sha512: digest } = await installed("pr-review");
    const view = await getReview("pr-review");
    expect(view).toMatchObject({
      plugin: "pr-review",
      revision: { version: "1.0.0", sha512: digest },
      review: { consent: { kind: "review" }, acknowledge: ["server"] },
      confirmUrl: "/admin/plugins/extensions/pr-review/permissions",
      // the live isolation state beside the review (not bound by its hash)
      isolation: "not_configured",
      // where each realm runs on this host: no isolation configured, so the server is in-process
      placement: { server: "full-access", browser: "none", device: "none" },
      // no private endpoint alias declared, so none to show
      privateEndpoints: { declared: [], undeclared: [] },
    });
    expect(view.review.hash).toMatch(/^review:v1:[0-9a-f]{64}$/);
    const op = k.app.get(PlatformOperations).get("extensions.permission-review");
    expect(op?.handoff?.({ name: "pr-review" } as never, view, {} as never)).toMatchObject({
      kind: "handoff",
      target: { type: "link", url: "/admin/plugins/extensions/pr-review/permissions" },
    });
  });

  it("refuses an acknowledgement of a blocked review, writing nothing (#1512)", async () => {
    const { sha512: digest } = await installed("pr-blocked", "1.0.0", true);
    const view = await getReview("pr-blocked");
    expect(view.review.blocked).toContain("missing purposes");
    const approve = (extra: Record<string, unknown>) =>
      admin({
        method: "POST",
        url: "/api/v1/admin/extension-permissions/pr-blocked/approve",
        payload: {
          revision: { version: "1.0.0", sha512: digest },
          reviewHash: view.review.hash,
          ...extra,
        },
      });
    const res = await approve({
      fullAccessAcknowledgement: { reviewHash: view.review.hash, realms: view.review.acknowledge },
    });
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ error: { code: "extension.permission_review_blocked" } });
    expect(
      await db
        .selectFrom("extension_revision_grants")
        .select("plugin")
        .where("plugin", "=", "pr-blocked")
        .execute(),
    ).toEqual([]);
  });

  it("refuses another revision, another review and a wrong acknowledgement, writing nothing", async () => {
    await installed("pr-refuse");
    const view = await getReview("pr-refuse");
    const post = (payload: Record<string, unknown>) =>
      admin({ method: "POST", url: approveUrl("pr-refuse"), payload });
    const good = approveBody(view);
    for (const [payload, code] of [
      [
        { ...good, revision: { ...view.revision, version: "9.9.9" } },
        "extension.permission_review_stale",
      ],
      [{ ...good, reviewHash: `review:v1:${"0".repeat(64)}` }, "extension.permission_review_stale"],
      [
        { ...good, fullAccessAcknowledgement: { reviewHash: view.review.hash, realms: [] } },
        "plugin.full_access_ack_invalid",
      ],
    ] as const) {
      const res = await post(payload as Record<string, unknown>);
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json()).toMatchObject({ error: { code } });
    }
    expect(
      await db
        .selectFrom("extension_revision_grants")
        .select("plugin")
        .where("plugin", "=", "pr-refuse")
        .execute(),
    ).toEqual([]);
  });

  it("refuses a missing acknowledgement without writing a grant or legacy snapshot", async () => {
    await installed("pr-approve");
    const view = await getReview("pr-approve");
    const { fullAccessAcknowledgement: _, ...withoutAck } = approveBody(view);
    const first = await admin({
      method: "POST",
      url: approveUrl("pr-approve"),
      payload: withoutAck,
    });
    expect(first.statusCode, first.body).toBe(409);
    expect(first.json()).toMatchObject({ error: { code: "plugin.full_access_ack_invalid" } });
    const second = await admin({
      method: "POST",
      url: approveUrl("pr-approve"),
      payload: approveBody(await getReview("pr-approve")),
    });
    expect(second.statusCode, second.body).toBe(200);
    expect(second.json()).toMatchObject({ grant: { status: "granted", generation: 1 } });
    const grant = await db
      .selectFrom("extension_revision_grants")
      .selectAll()
      .where("plugin", "=", "pr-approve")
      .executeTakeFirstOrThrow();
    expect(grant).toMatchObject({
      source: "review",
      authority: "super_admin",
      approval_scope: "all",
    });
  });

  it("rolls the grant back when promoting the install fails: one transaction", async () => {
    await installed("pr-atomic");
    const view = await getReview("pr-atomic");
    // only this plugin's promotion fails (a background auto grant may promote another meanwhile)
    const store = k.app.get(ExtensionRevisionGrants);
    const promote = store.promote.bind(store);
    const legacy = vi
      .spyOn(store, "promote")
      .mockImplementation((revision) =>
        revision.plugin === "pr-atomic"
          ? Promise.reject(new Error("promote failed"))
          : promote(revision),
      );
    try {
      const res = await admin({
        method: "POST",
        url: approveUrl("pr-atomic"),
        payload: approveBody(view),
      });
      expect(res.statusCode, res.body).toBe(500);
    } finally {
      legacy.mockRestore();
    }
    expect(
      await db
        .selectFrom("extension_revision_grants")
        .select("plugin")
        .where("plugin", "=", "pr-atomic")
        .execute(),
    ).toEqual([]);
  });

  it("records an operator grant for the review the CLI printed", async () => {
    await installed("pr-operator");
    const permissions = k.app.get(ExtensionPermissions);
    const view = await permissions.review("pr-operator", { operator: true });
    expect(view.review.display.authority).toBe("operator");
    // a super admin's review hash is not the operator's: another authority is another display
    expect((await getReview("pr-operator")).review.hash).not.toBe(view.review.hash);
    const grant = await permissions.approveAsOperator("pr-operator", {
      revision: view.revision,
      reviewHash: view.review.hash,
      fullAccessAcknowledgement: { reviewHash: view.review.hash, realms: ["server"] },
    });
    expect(grant).toMatchObject({ status: "granted" });
    expect(
      await db
        .selectFrom("extension_revision_grants")
        .select(["source", "authority", "approved_by"])
        .where("plugin", "=", "pr-operator")
        .executeTakeFirstOrThrow(),
    ).toEqual({ source: "operator_cli", authority: "operator", approved_by: null });
  });
});

describe("inventory and revocation", () => {
  it("lists the grant with its serving and withdrawn keys, and revokes keys and the whole grant", async () => {
    const { sha512: digest } = await installed("pr-revoke");
    // enabled: the host places it on its next convergence
    const enabled = await admin({
      method: "POST",
      url: "/api/v1/admin/extensions/pr-revoke/enable",
    });
    expect(enabled.statusCode, enabled.body).toBe(200);
    await admin({
      method: "POST",
      url: approveUrl("pr-revoke"),
      payload: approveBody(await getReview("pr-revoke")),
    });
    const entryOf = async () => {
      const res = await admin({ method: "GET", url: "/api/v1/admin/extension-permissions" });
      expect(res.statusCode, res.body).toBe(200);
      return res.json().entries.find((e: { plugin: string }) => e.plugin === "pr-revoke");
    };
    const entry = await entryOf();
    expect(entry).toMatchObject({
      status: "granted",
      revision: { version: "1.0.0", sha512: digest },
      grant: { state: "approved", realms: { server: ["host.no-isolation"] }, withdrawn: [] },
      placements: [],
    });
    expect(entry).not.toHaveProperty("executions");
    // the replica converged on the approved revision (it reports its load result: this fixture's
    // module is no extension, so it records no placement, only that it tried)
    await waitFor(
      async () =>
        (await db
          .selectFrom("extension_replica_status")
          .select("state")
          .where("plugin", "=", "pr-revoke")
          .where("sha256", "is not", null)
          .executeTakeFirst()) !== undefined,
      20_000,
      "the replica's report on the approved revision",
    );
    const revoke = (payload: Record<string, unknown>) =>
      admin({
        method: "POST",
        url: "/api/v1/admin/extension-permissions/pr-revoke/revoke",
        payload,
      });
    const revision = { version: "1.0.0", sha512: digest };
    const generation = (await entryOf()).grant.generation;
    const successor = await revoke({ revision, generation: generation + 1 });
    expect(successor.statusCode, successor.body).toBe(409);
    expect(successor.json().error.code).toBe("extension.permission_review_stale");
    expect((await entryOf()).grant).toMatchObject({ generation, state: "approved" });
    const unknown = await revoke({ revision, keys: ["permissions.secrets"] });
    expect(unknown.statusCode, unknown.body).toBe(409);
    expect(unknown.json()).toMatchObject({ error: { code: "extension.permission_keys_unknown" } });
    const payload = { revision, keys: ["permissions.kv"], reason: "not needed" };
    await ageSessionAuthentication(db, rootId);
    const stale = await revoke(payload);
    expect(stale.statusCode, stale.body).toBe(403);
    expect(stale.json().error.code).toBe("auth.reauth_required");
    expect((await entryOf()).grant).toMatchObject({ state: "approved", withdrawn: [] });

    await reauthenticate(admin);
    const partial = await revoke(payload);
    expect(partial.statusCode, partial.body).toBe(200);
    expect(partial.json()).toMatchObject({
      grant: { state: "partially_revoked", withdrawn: ["permissions.kv"] },
      withdrawn: ["permissions.kv"],
    });
    expect(await entryOf()).toMatchObject({
      status: "partially_revoked",
      grant: { withdrawn: ["permissions.kv"] },
    });
    const pat = await k.app.get(ApiTokenService).createPersonal(rootId, { name: "containment" });
    await ageSessionAuthentication(db, rootId);
    const whole = await k.http.inject({
      method: "POST",
      url: "/api/v1/admin/extension-permissions/pr-revoke/revoke",
      payload: { revision, generation },
      headers: { authorization: `Bearer ${pat.token}` },
    });
    expect(whole.statusCode, whole.body).toBe(200);
    expect(whole.json()).toMatchObject({ grant: { state: "revoked", serving: [] } });
    await reauthenticate(admin);
    const again = await revoke({ revision });
    expect(again.statusCode, again.body).toBe(404);
    expect(again.json()).toMatchObject({ error: { code: "extension.permission_grant_not_found" } });
  });
});

async function importScoped(
  name: string,
  scope: "named" | "optional",
  bytes?: Uint8Array,
  orgs = [orgA],
): Promise<string> {
  const prepared = await admin({
    method: "POST",
    url: "/api/v1/admin/catalog/import/file",
    headers: { "content-type": "application/octet-stream" },
    payload: Buffer.from(bytes ?? (await tgz(name))),
  });
  expect(prepared.statusCode, prepared.body).toBe(200);
  const { stagingId } = prepared.json();
  const orgQuery = scope === "named" ? orgs.map((org) => `&orgs=${org}`).join("") : "";
  const scoped = await admin({
    method: "GET",
    url: `/api/v1/admin/catalog/imports/${stagingId}?scope=${scope}${orgQuery}`,
  });
  expect(scoped.statusCode, scoped.body).toBe(200);
  const { review } = scoped.json();
  const confirmed = await admin({
    method: "POST",
    url: `/api/v1/admin/catalog/imports/${stagingId}/confirm`,
    payload: {
      reviewHash: review.reviewHash,
      scope,
      ...(scope === "named" && { orgs }),
      fullAccessAcknowledgement: {
        reviewHash: review.extension.revision.hash,
        realms: review.extension.revision.acknowledge,
      },
    },
  });
  expect(confirmed.statusCode, confirmed.body).toBe(201);
  expect(confirmed.json()).toMatchObject({ grant: { status: "granted" } });
  return confirmed.json().item.id;
}

describe("restoring reviewed revoked keys", () => {
  async function revoked(name: string, key: string, also: string[] = [], fromCatalog = false) {
    if (fromCatalog) await importScoped(name, "named");
    else await installed(name);
    const review = await getReview(name);
    const approved = await admin({
      method: "POST",
      url: approveUrl(name),
      payload: approveBody(review),
    });
    expect(approved.statusCode, approved.body).toBe(200);
    const revoke = (keys?: string[]) =>
      admin({
        method: "POST",
        url: `/api/v1/admin/extension-permissions/${name}/revoke`,
        payload: { revision: review.revision, ...(keys && { keys }) },
      });
    const keys = [key, ...also].sort();
    const withdrawn = await revoke(keys);
    expect(withdrawn.statusCode, withdrawn.body).toBe(200);
    const current = await getReview(name);
    const restore = current.restoration;
    expect(restore).toMatchObject({ generation: 1, disabledKeys: keys });
    expect(restore?.choices.map((choice) => choice.key)).toEqual(keys);
    if (!restore) throw new Error("The permission review must include the restore snapshot");
    const payload = {
      revision: current.revision,
      reviewHash: restore.hash,
      generation: restore.generation,
      disabledKeys: restore.disabledKeys,
      keys: [key],
    };
    const url = `/api/v1/admin/extension-permissions/${name}/restore`;
    return { url, payload, revoke };
  }

  it("restores the selected keys and audits exactly what became available", async () => {
    const key = "permissions.kv";
    const server = "execution.full-access:server";
    const { url, payload } = await revoked("pr-restore", key, [server]);
    const restored = await admin({ method: "POST", url, payload });
    expect(restored.statusCode, restored.body).toBe(200);
    expect(restored.json()).toMatchObject({
      restored: [key],
      grant: { state: "partially_revoked", withdrawn: [server] },
    });
    expect((await getReview("pr-restore")).restoration).toMatchObject({ disabledKeys: [server] });
    expect((await admin({ method: "POST", url, payload })).statusCode).toBe(409);
    expect(
      await db
        .selectFrom("audit_events")
        .select(["actor_account_id", "detail"])
        .where("action", "=", "extension.permission_keys_restored")
        .where("target", "=", "pr-restore")
        .execute(),
    ).toEqual([
      {
        actor_account_id: rootId,
        detail: expect.objectContaining({ generation: 1, restored: [key] }),
      },
    ]);
  });

  it("rejects PATs, non-admins, and stale generations or revocation snapshots", async () => {
    const { url, payload, revoke } = await revoked("pr-restore-stale", "permissions.kv");
    const { token } = await k.app
      .get(ApiTokenService)
      .createPersonal(rootId, { name: "no-restore" });
    const viaToken = await k.http.inject({
      method: "POST",
      url,
      payload,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(viaToken.statusCode, viaToken.body).toBe(403);
    expect(viaToken.json().error.code).toBe("auth.session_required");
    expect((await member({ method: "POST", url, payload })).statusCode).toBe(403);
    for (const stale of [
      { ...payload, generation: 2 },
      { ...payload, disabledKeys: ["permissions.bus"] },
    ]) {
      const denied = await admin({ method: "POST", url, payload: stale });
      expect(denied.statusCode, denied.body).toBe(409);
      expect(denied.json().error.code).toBe("extension.permission_review_stale");
    }
    const whole = await revoke();
    expect(whole.statusCode, whole.body).toBe(200);
    expect((await getReview("pr-restore-stale")).restoration).toBeUndefined();
    expect((await admin({ method: "POST", url, payload })).statusCode).toBe(409);
  });

  it("refuses unreviewed or effective keys, stale hashes and identities, and extra realm consent", async () => {
    const { url, payload } = await revoked("pr-restore-binding", "permissions.kv");
    for (const key of ["permissions.network:api.example.com", "permissions.outbox"]) {
      const rejected = await admin({ method: "POST", url, payload: { ...payload, keys: [key] } });
      expect(rejected.statusCode, rejected.body).toBe(409);
      expect(rejected.json().error.code).toBe("extension.permission_keys_unknown");
    }
    for (const altered of [
      { ...payload, revision: { ...payload.revision, version: "2.0.0" } },
      { ...payload, revision: { ...payload.revision, sha512: "f".repeat(128) } },
      { ...payload, reviewHash: `restore:v1:${"f".repeat(64)}` },
    ]) {
      const rejected = await admin({ method: "POST", url, payload: altered });
      expect(rejected.statusCode, rejected.body).toBe(409);
      expect(rejected.json().error.code).toBe("extension.permission_review_stale");
    }
    const extra = await admin({
      method: "POST",
      url,
      payload: {
        ...payload,
        fullAccessAcknowledgement: { reviewHash: payload.reviewHash, realms: ["server"] },
      },
    });
    expect(extra.statusCode, extra.body).toBe(409);
    expect(extra.json().error.code).toBe("plugin.full_access_ack_invalid");
    const revision = { plugin: "pr-restore-binding", ...payload.revision };
    await asPlatform("retire the reviewed grant", () =>
      k.app.get(ExtensionRevisionGrants).retire(revision, rootId),
    );
    expect((await getReview(revision.plugin)).restoration).toBeUndefined();
    expect((await admin({ method: "POST", url, payload })).statusCode).toBe(409);
  });

  it("requires a fresh review after a whole revocation even when the remaining keys were retired", async () => {
    const plugin = "pr-restore-whole";
    const { url, payload, revoke } = await revoked(plugin, "permissions.kv");
    const grants = k.app.get(ExtensionRevisionGrants);
    const revision = { plugin, ...payload.revision };
    await asPlatform("retire the remaining keys before revoking the whole grant", async () => {
      const current = await grants.get(revision);
      if (!current) throw new Error("expected the partly revoked grant");
      await grants.retireKeys(revision, effectiveKeys(current), rootId);
    });
    const whole = await revoke();
    expect(whole.statusCode, whole.body).toBe(200);
    expect((await getReview(plugin)).restoration).toBeUndefined();
    expect((await admin({ method: "POST", url, payload })).statusCode).toBe(409);
  });

  it("rechecks current review limits inside restoration", async () => {
    const { url, payload } = await revoked("pr-restore-policy", "permissions.kv");
    const reviews = k.app.get(RevisionReviews);
    const prepare = reviews.prepare.bind(reviews);
    const blocked: typeof reviews.prepare = async (facts) => ({
      ...(await prepare(facts)),
      blocked: "test permission policy has changed",
    });
    vi.spyOn(reviews, "prepare").mockImplementationOnce(blocked).mockImplementationOnce(blocked);
    const view = await getReview("pr-restore-policy");
    expect(view.review.blocked).toBe("test permission policy has changed");
    expect(view.restoration).toBeUndefined();
    const response = await admin({ method: "POST", url, payload });
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json().error).toMatchObject({
      code: "extension.permission_review_blocked",
      message: expect.stringMatching(/Review the extension again/),
    });
    expect((await getReview("pr-restore-policy")).restoration?.disabledKeys).toEqual(payload.keys);
  });

  it("refuses restoration and web or operator approval when required official publisher proof is missing", async () => {
    const plugin = "pr-restore-publisher";
    const { url, payload } = await revoked(plugin, "permissions.kv", [], true);
    const item = await db
      .selectFrom("extension_installs")
      .select("catalog_item_id")
      .where("name", "=", plugin)
      .executeTakeFirstOrThrow();
    if (!item.catalog_item_id) throw new Error("expected the catalogue install");
    await db
      .updateTable("catalog_items")
      .set({ marketplace_id: "official" })
      .where("id", "=", item.catalog_item_id)
      .execute();
    await db
      .updateTable("catalog_item_versions")
      .set({ source: "marketplace", source_detail: "{}" })
      .where("item_id", "=", item.catalog_item_id)
      .execute();
    const response = await admin({ method: "POST", url, payload });
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json().error).toMatchObject({
      code: "extension.permission_review_blocked",
      message: expect.stringContaining("publisher proof"),
    });
    const view = await getReview(plugin);
    const approved = await admin({
      method: "POST",
      url: approveUrl(plugin),
      payload: approveBody(view),
    });
    expect(approved.statusCode, approved.body).toBe(409);
    expect(approved.json().error).toMatchObject({
      code: "extension.permission_review_blocked",
      message: expect.stringContaining("publisher proof"),
    });
    const permissions = k.app.get(ExtensionPermissions);
    const operator = await permissions.review(plugin, { operator: true });
    await expect(
      permissions.approveAsOperator(plugin, {
        revision: operator.revision,
        reviewHash: operator.review.hash,
        fullAccessAcknowledgement: {
          reviewHash: operator.review.hash,
          realms: operator.review.acknowledge,
        },
      }),
    ).rejects.toMatchObject({
      code: "extension.permission_review_blocked",
      message: expect.stringContaining("publisher proof"),
    });
    expect((await getReview(plugin)).restoration?.generation).toBe(payload.generation);
  });

  it("rejects approval when publisher evidence changes after preparing the review", async () => {
    const plugin = "pr-approve-publisher-race";
    const itemId = await importScoped(plugin, "named");
    const view = await getReview(plugin);
    const revision = { plugin, ...view.revision };
    const grants = k.app.get(ExtensionRevisionGrants);
    await grants.revoke(revision, rootId);
    const pending = await getReview(plugin);
    expect(pending.review.display.publisher.evidence).toBe("none");

    const reviews = k.app.get(RevisionReviews);
    const prepare = reviews.prepare.bind(reviews);
    vi.spyOn(reviews, "prepare").mockImplementationOnce(async (input) => {
      const prepared = await prepare(input);
      await db
        .updateTable("catalog_items")
        .set({ marketplace_id: "official" })
        .where("id", "=", itemId)
        .execute();
      // Model the persisted proof from a completed catalog update while the approval was prepared.
      await db
        .updateTable("catalog_item_versions")
        .set({
          source: "marketplace",
          source_detail: JSON.stringify({
            publisherProof: { publisher: { evidence: "verified" } },
          }),
        })
        .where("item_id", "=", itemId)
        .execute();
      return prepared;
    });
    const response = await admin({
      method: "POST",
      url: approveUrl(plugin),
      payload: approveBody(pending),
    });
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json().error.code).toBe("extension.permission_review_stale");
    expect(await grants.get(revision)).toMatchObject({ state: "revoked", generation: 1 });

    const fresh = await getReview(plugin);
    expect(fresh.review.display.publisher.evidence).toBe("verified");
    const approved = await admin({
      method: "POST",
      url: approveUrl(plugin),
      payload: approveBody(fresh),
    });
    expect(approved.statusCode, approved.body).toBe(200);
    expect(await grants.get(revision)).toMatchObject({
      state: "approved",
      generation: 2,
      publisherEvidence: "verified",
    });
  });

  it("restores the only revoked key when it is full access forced on this host", async () => {
    const plugin = "pr-restore-forced-realm";
    const key = "execution.full-access:server";
    await installed(plugin);
    const view = await getReview(plugin);
    const accepted = await admin({
      method: "POST",
      url: approveUrl(plugin),
      payload: approveBody(view),
    });
    expect(accepted.statusCode, accepted.body).toBe(200);
    const revision = { plugin, ...view.revision };
    const grants = k.app.get(ExtensionRevisionGrants);
    const grant = await grants.get(revision);
    if (!grant) throw new Error("The approved revision must have a grant");
    const retiredKeys = grant.keys.filter((permission) => permission !== key);
    expect(retiredKeys).not.toHaveLength(0);
    await grants.retireKeys(revision, retiredKeys, rootId);
    const permissionUrl = `/api/v1/admin/extension-permissions/${plugin}`;
    const withdrawn = await admin({
      method: "POST",
      url: `${permissionUrl}/revoke`,
      payload: { revision: view.revision, keys: [key] },
    });
    expect(withdrawn.statusCode, withdrawn.body).toBe(200);
    expect(await grants.get(revision)).toMatchObject({ state: "revoked", disabledKeys: [key] });

    const current = await getReview(plugin);
    expect(current.review.blocked).toBeDefined();
    const disallowed = await admin({
      method: "POST",
      url: approveUrl(plugin),
      payload: approveBody(current),
    });
    expect(disallowed.statusCode, disallowed.body).toBe(409);
    expect(disallowed.json().error.code).toBe("extension.permission_review_blocked");
    if (!current.restoration) throw new Error("The forced-realm key must be restorable");
    const { hash, generation, disabledKeys } = current.restoration;
    const restored = await admin({
      method: "POST",
      url: `${permissionUrl}/restore`,
      payload: {
        revision: current.revision,
        reviewHash: hash,
        generation,
        disabledKeys,
        keys: [key],
        fullAccessAcknowledgement: { reviewHash: hash, realms: ["server"] },
      },
    });
    expect(restored.statusCode, restored.body).toBe(200);
    expect(restored.json().restored).toEqual([key]);
    expect(await grants.get(revision)).toMatchObject({
      state: "approved",
      disabledKeys: [],
      retiredKeys: [...retiredKeys].sort(),
    });
  });

  it("requires fresh consent for exactly the full-access realm being restored", async () => {
    const key = "execution.full-access:server";
    const { url, payload } = await revoked("pr-restore-realm", key);
    const missing = await admin({ method: "POST", url, payload });
    expect(missing.statusCode, missing.body).toBe(409);
    expect(missing.json().error.code).toBe("plugin.full_access_ack_invalid");
    const wrong = await admin({
      method: "POST",
      url,
      payload: {
        ...payload,
        fullAccessAcknowledgement: { reviewHash: payload.reviewHash, realms: ["browser"] },
      },
    });
    expect(wrong.statusCode, wrong.body).toBe(409);
    const allowed = await admin({
      method: "POST",
      url,
      payload: {
        ...payload,
        fullAccessAcknowledgement: { reviewHash: payload.reviewHash, realms: ["server"] },
      },
    });
    expect(allowed.statusCode, allowed.body).toBe(200);
    expect(allowed.json().restored).toEqual([key]);
  });

  it("restores a required extension's key without widening its existing named grant", async () => {
    const plugin = "pr-restore-required-scope";
    const key = "permissions.kv";
    const { url, payload } = await revoked(plugin, key, [], true);
    await db
      .updateTable("extension_installs")
      .set({ required: true })
      .where("name", "=", plugin)
      .execute();
    const view = await getReview(plugin);
    expect(view.review.display.approvalScope.mode).toBe("all");
    const restored = await admin({ method: "POST", url, payload });
    expect(restored.statusCode, restored.body).toBe(200);
    expect(restored.json()).toMatchObject({
      restored: [key],
      grant: { approvalScope: { mode: "named", orgs: [orgA] } },
    });
  });

  it("copies restoration to organization audit only for a restored full-access realm", async () => {
    const plugin = "pr-restore-org-audit";
    const realm = "execution.full-access:server";
    const key = "permissions.kv";
    const { url, payload } = await revoked(plugin, realm, [key], true);
    const first = await admin({
      method: "POST",
      url,
      payload: {
        ...payload,
        fullAccessAcknowledgement: { reviewHash: payload.reviewHash, realms: ["server"] },
      },
    });
    expect(first.statusCode, first.body).toBe(200);
    const current = await getReview(plugin);
    const restore = current.restoration;
    if (!restore) throw new Error("the ordinary key is still revoked");
    const second = await admin({
      method: "POST",
      url,
      payload: {
        revision: current.revision,
        reviewHash: restore.hash,
        generation: restore.generation,
        disabledKeys: restore.disabledKeys,
        keys: [key],
      },
    });
    expect(second.statusCode, second.body).toBe(200);
    const copies = await withOrgScope(orgA, () =>
      db
        .selectFrom("audit_events")
        .select("detail")
        .where("org_id", "=", orgA)
        .where("target", "=", plugin)
        .where("action", "=", "extension.permission_keys_restored")
        .execute(),
    );
    expect(copies).toEqual([
      {
        detail: expect.objectContaining({
          restored: [realm],
          realms: { server: ["host.no-isolation"] },
        }),
      },
    ]);
  });
});

describe("isolation status", () => {
  it("is only not_configured without the supervisor, and probes nothing", async () => {
    const res = await admin({ method: "GET", url: "/api/v1/admin/extension-isolation" });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ state: "not_configured" });
    expect(k.app.get(ExtensionHost).isolationRecord().probe).toBeUndefined();
    // the replica still records its placements, as not configured
    await waitFor(
      async () =>
        (await db.selectFrom("extension_replica_isolation").select("state").execute()).length > 0,
      20_000,
      "this replica's isolation row",
    );
    expect(
      await db
        .selectFrom("extension_replica_isolation")
        .select(["state", "failed_check", "probed_at"])
        .execute(),
    ).toEqual([{ state: "not_configured", failed_check: null, probed_at: null }]);
  });

  it("aggregates the live replicas of a configured deployment: failing if any fails", async () => {
    const configured = {
      get: () => ({
        ...k.app.get(KernelConfigService).get(),
        extensionHost: {
          ...k.app.get(KernelConfigService).get().extensionHost,
          isolation: {
            engineUrl: "http://127.0.0.1:1/",
            image: `sha256:${"0".repeat(64)}`,
            socketDir: "/tmp",
            postgresSocket: "/tmp/.s.PGSQL.5432",
          },
        },
      }),
    };
    const reader = new IsolationStatusReader({ db } as never, configured as never);
    const [a, b, stale] = [randomUUID(), randomUUID(), randomUUID()];
    await db.deleteFrom("extension_replica_isolation").execute();
    expect(await reader.deployment()).toBe("unknown");
    expect(await reader.hostIsolation()).toBe("failing");
    const row = (replica: string, over: Record<string, unknown>) => ({
      replica_id: replica,
      state: "available" as const,
      failed_check: null,
      message: null,
      placement: "[]",
      http_replica_id: null,
      probed_at: new Date(),
      ...over,
    });
    await db
      .insertInto("extension_replica_isolation")
      .values([
        row(a, {}),
        row(b, {
          state: "failing",
          failed_check: "image",
          message:
            "The isolated runtime image must be a local Linux image without declared volumes",
          placement: JSON.stringify([
            { plugin: "iso-p", version: "1.0.0", placement: "unavailable", host: "failing" },
          ]),
        }),
        row(stale, {
          state: "failing",
          failed_check: "engine_runtime",
          message: "x",
          heartbeat_at: new Date(0),
        }),
      ])
      .execute();
    const status = await reader.replicas();
    expect(status.state).toBe("failing");
    expect(status.replicas).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          replicaId: replicaReportId(a, TEST_MASTER_KEY),
          state: "available",
          failedCheck: null,
        }),
        expect.objectContaining({
          replicaId: replicaReportId(b, TEST_MASTER_KEY),
          state: "failing",
          failedCheck: "image",
        }),
      ]),
    );
    expect(status.replicas).toHaveLength(2);
    expect(
      status.replicas.find((r) => r.replicaId === replicaReportId(b, TEST_MASTER_KEY)),
    ).not.toHaveProperty("message");
    expect(status.paused).toEqual([
      {
        plugin: "iso-p",
        version: "1.0.0",
        replicas: [replicaReportId(b, TEST_MASTER_KEY)],
        serving: "unknown",
        servingVersions: [],
      },
    ]);
    expect((await reader.replicaPlacements()).get("iso-p")).toEqual([
      {
        replicaId: replicaReportId(b, TEST_MASTER_KEY),
        version: "1.0.0",
        placement: "unavailable",
        host: "failing",
      },
    ]);
    await db.deleteFrom("extension_replica_isolation").where("replica_id", "=", b).execute();
    expect(await reader.deployment()).toBe("available");
    await db
      .deleteFrom("extension_replica_isolation")
      .where("replica_id", "in", [a, stale])
      .execute();
  });
});

describe("the isolation rows each replica writes", () => {
  const configuredConfig = () => {
    const base = k.app.get(KernelConfigService).get();
    return {
      get: () => ({
        ...base,
        extensionHost: {
          ...base.extensionHost,
          isolation: {
            engineUrl: "http://127.0.0.1:1/",
            image: `sha256:${"0".repeat(64)}`,
            socketDir: "/tmp",
            postgresSocket: "/tmp/.s.PGSQL.5432",
          },
        },
      }),
    };
  };

  it("records a configured replica's probe, nothing before its first probe, and prunes and removes", async () => {
    const store = new ReplicaIsolationStore({ db } as never, configuredConfig() as never);
    const replica = randomUUID();
    await store.write(replica, { probe: undefined, placement: [] });
    const rowOf = () =>
      db
        .selectFrom("extension_replica_isolation")
        .select(["state", "failed_check", "message"])
        .where("replica_id", "=", replica)
        .executeTakeFirst();
    expect(await rowOf()).toBeUndefined();
    await store.write(replica, {
      probe: {
        result: {
          ok: false,
          check: "postgres_socket",
          message: "The isolated runtime requires a real local socket",
        },
        at: new Date(),
      },
      placement: [],
    });
    expect(await rowOf()).toEqual({
      state: "failing",
      failed_check: "postgres_socket",
      message: null,
    });
    await store.write(replica, { probe: { result: { ok: true }, at: new Date() }, placement: [] });
    expect(await rowOf()).toMatchObject({ state: "available", failed_check: null });
    await db
      .updateTable("extension_replica_isolation")
      .set({ heartbeat_at: new Date(0) })
      .where("replica_id", "=", replica)
      .execute();
    expect(await store.prune(60)).toBeGreaterThanOrEqual(1);
    expect(await rowOf()).toBeUndefined();
    await store.write(replica, { probe: { result: { ok: true }, at: new Date() }, placement: [] });
    await store.remove(replica);
    expect(await rowOf()).toBeUndefined();
  });

  it("binds reviews to the configured profile, never to the supervisor's readiness", async () => {
    const reader = new IsolationStatusReader({ db } as never, configuredConfig() as never);
    const replica = randomUUID();
    expect(await reader.reviewProfile()).toBe("available");
    await db
      .insertInto("extension_replica_isolation")
      .values({
        replica_id: replica,
        state: "failing",
        failed_check: "image",
        message: "x",
        placement: "[]",
        http_replica_id: null,
        probed_at: new Date(),
      })
      .execute();
    expect(await reader.deployment()).toBe("failing");
    expect(await reader.reviewProfile()).toBe("available");
    // a replica without the supervisor binds the same profile while a configured one is live
    const unconfigured = new IsolationStatusReader({ db } as never, k.app.get(KernelConfigService));
    expect(await unconfigured.reviewProfile()).toBe("available");
    await db.deleteFrom("extension_replica_isolation").where("replica_id", "=", replica).execute();
  });
});

describe("catalog: the org disclosure and the scope edit", () => {
  let itemId: string;

  beforeAll(async () => {
    itemId = await importScoped("pr-catalog", "named");
  });

  const servingPlugin = "pr-scope-serving";
  const servingPackage = (name: string, version: string) => {
    const permissions = {
      http: [{ method: "GET", path: "/ping", access: "member" }],
      tools: ["ping", "ask_ping"],
      silentTools: [
        {
          value: "ping",
          purpose: {
            en: "Run the fixture's scope probe without asking.",
            zh: "无需确认即可探测夹具的组织范围。",
          },
        },
        {
          value: "ask_ping",
          purpose: { en: "Probe the fixture scope.", zh: "探测夹具的组织范围。" },
        },
      ],
      ui: { views: ["scope"] },
    };
    const ui = [
      { id: "scope", title: { zh: "范围", en: "Scope" }, slot: "org.page", kind: "view" },
    ];
    return pluginTgz({
      manifest: { name, version },
      extension: {
        manifest: { permissions, ui },
        entry: `
          import { defineExtension } from "@capybara-hq/plugin-sdk";
          export default defineExtension({
            name: ${JSON.stringify(name)}, version: ${JSON.stringify(version)},
            sdk: "^0.1.0-rc.0", provides: [],
            permissions: ${JSON.stringify(permissions)}, ui: ${JSON.stringify(ui)},
            setup(ctx) {
              ctx.http.registerRouter({ "GET /ping": async () => new Response("pong") });
              ctx.ui.view("scope", async () => ({ blocks: [{ type: "heading", text: "Scope" }] }));
              ctx.tools.register({
                name: "ping", description: "Replies with pong.", inputSchema: { type: "object" },
                annotations: { readOnlyHint: true },
              }, async () => ({ content: [{ type: "text", text: "pong" }] }));
              ctx.tools.register({
                name: "ask_ping", description: "Replies with pong after approval.",
                inputSchema: { type: "object" }, defaultPolicy: "ask",
                annotations: { readOnlyHint: true },
              }, async () => ({ content: [{ type: "text", text: "pong" }] }));
            },
          });
        `,
      },
    });
  };

  it("serves the covered org through UI, tools and HTTP when catalog scope drifts wider", async () => {
    const id = await importScoped(
      servingPlugin,
      "named",
      await servingPackage(servingPlugin, "1.0.0"),
    );
    const host = k.app.get(ExtensionHost);
    expect(await getReview(servingPlugin)).toMatchObject({
      isolation: "not_configured",
      placement: { server: "full-access" },
    });
    // The instance can be published before the import's epoch reaches the replica.
    // During revalidation the synchronous admin view correctly falls back to "ask".
    const { epoch } = await db
      .selectFrom("extension_grant_epoch")
      .select("epoch")
      .where("id", "=", 1)
      .executeTakeFirstOrThrow();
    await waitFor(
      async () => {
        const seen = host["grantEpoch"].fresh();
        return (
          seen !== undefined &&
          BigInt(seen) >= BigInt(epoch) &&
          host.current(servingPlugin)?.confirmSilentTool("ping")
        );
      },
      undefined,
      "the imported silent tool grant at the new epoch",
    );
    const installed = await admin({
      method: "GET",
      url: `/api/v1/admin/extensions/${servingPlugin}`,
    });
    expect(installed.statusCode, installed.body).toBe(200);
    expect(installed.json()).toMatchObject({
      toolDefaults: { ping: "allow", ask_ping: "ask" },
      permissions: expect.arrayContaining([
        expect.objectContaining({
          category: "silentTools",
          entries: expect.arrayContaining([
            expect.objectContaining({ value: "ask_ping", granted: true }),
          ]),
        }),
      ]),
    });
    await db.updateTable("catalog_items").set({ scope: "all" }).where("id", "=", id).execute();
    const token = async (req: Req) => {
      const response = await req({
        method: "POST",
        url: "/api/v1/me/tokens",
        payload: { name: "scope serve" },
      });
      expect([200, 201]).toContain(response.statusCode);
      return response.json().token as string;
    };
    const [tokenA, tokenB] = await Promise.all([token(member), token(otherBoss)]);
    const route = (bearer: string, orgId: string) =>
      k.http.inject({
        method: "GET",
        url: `/plugins/${servingPlugin}/orgs/${orgId}/ping`,
        headers: { authorization: `Bearer ${bearer}` },
      });
    const view = (req: Req, orgId: string) =>
      req({ method: "GET", url: `/api/v1/orgs/${orgId}/ui/views/${servingPlugin}/scope` });
    const hasTool = (orgId: string) =>
      withOrgScope(orgId, async () => {
        const { tools } = await k.app.get(ToolRegistry).forAgent(orgId, { source: "web" });
        return tools.some((tool) => tool.key === `plugin__${servingPlugin}__ping`);
      });

    const allowedRoute = await route(tokenA, orgA);
    expect(allowedRoute.statusCode, allowedRoute.body).toBe(200);
    expect((await view(member, orgA)).statusCode).toBe(200);
    expect(await hasTool(orgA)).toBe(true);
    expect((await route(tokenB, orgB)).statusCode).toBe(404);
    expect((await view(otherBoss, orgB)).statusCode).toBe(404);
    expect(await hasTool(orgB)).toBe(false);
    expect(
      await asPlatform("compare the two organizations' serving access", () =>
        enabledExtensionsByOrg(db, [servingPlugin]).execute(),
      ),
    ).toEqual([{ org_id: orgA, plugin: servingPlugin }]);

    const enabled = (orgId: string) =>
      withOrgScope(orgId, () => isExtensionEnabled(db, orgId, servingPlugin));
    await db.updateTable("catalog_items").set({ builtin: true }).where("id", "=", id).execute();
    try {
      expect(await enabled(orgA)).toBe(true);
      expect(await enabled(orgB)).toBe(false);
    } finally {
      await db.updateTable("catalog_items").set({ builtin: false }).where("id", "=", id).execute();
    }
    await db
      .updateTable("extension_installs")
      .set({ required: true })
      .where("name", "=", servingPlugin)
      .execute();
    try {
      expect(await enabled(orgA)).toBe(true);
      expect(await enabled(orgB)).toBe(false);
    } finally {
      await db
        .updateTable("extension_installs")
        .set({ required: false })
        .where("name", "=", servingPlugin)
        .execute();
    }
  });

  it.each(["the model response", "tool dispatch"])(
    "rejects a tool call when its org loses grant membership during %s",
    async (phase) => {
      const duringResponse = phase === "the model response";
      const plugin = duringResponse ? "pr-scope-model" : "pr-scope-call";
      const tool = `plugin__${plugin}__ping`;
      const bytes = await servingPackage(plugin, "1.0.0");
      await importScoped(plugin, "named", bytes);
      await waitFor(async () => k.app.get(ExtensionHost).current(plugin) !== undefined);
      await enableModelProviders(k, orgA);
      const agent = await createAgent(admin, orgA);
      const conv = await createConv(admin, orgA, agent);
      let modelSawTool = false;
      let withdrew = false;
      const withdraw = async () => {
        const result = await asPlatform("withdraw the tool plugin's grant membership", () =>
          db
            .deleteFrom("extension_revision_grant_orgs")
            .where("plugin", "=", plugin)
            .where("sha512", "=", sha512(bytes))
            .where("org_id", "=", orgA)
            .executeTakeFirst(),
        );
        expect(result.numDeletedRows).toBe(1n);
        withdrew = true;
      };

      const providers = k.app.get(ProviderRegistry);
      const resolve = providers.resolve.bind(providers);
      const providerSpy = vi.spyOn(providers, "resolve").mockImplementation(async (...args) => {
        const resolved = await resolve(...args);
        const provider = resolved.provider;
        return {
          ...resolved,
          provider: {
            ...provider,
            async *stream(request, options) {
              if (!modelSawTool && request.tools.some(({ name }) => name === tool)) {
                modelSawTool = true;
                if (duringResponse) await withdraw();
              }
              yield* provider.stream(request, options);
            },
          },
        };
      });
      const pipeline = k.app.get(ToolPipeline);
      const execute = pipeline.execute.bind(pipeline);
      const executeSpy = vi.spyOn(pipeline, "execute").mockImplementation(async (...args) => {
        // The pipeline has resolved the target call; unrelated tool listings cannot withdraw early.
        if (!duringResponse && !withdrew && args[0].key === tool) await withdraw();
        return execute(...args);
      });

      try {
        await postMessage(admin, orgA, conv, `tool:${tool}:{}`);
        await waitForTerminal(db, conv, 1, 20_000);
        expect(modelSawTool).toBe(true);
        expect(withdrew).toBe(true);
        const events = await eventsOf(db, conv);
        const results = events.filter((event) => event.type === "tool_result");
        expect(results.map(({ payload }) => payload)).toEqual([
          expect.objectContaining({
            toolKey: tool,
            isError: true,
            ...(!duringResponse && {
              content: `Tool "${tool}" is unavailable: its plugin is not enabled in this organization.`,
            }),
          }),
        ]);
      } finally {
        providerSpy.mockRestore();
        executeSpy.mockRestore();
      }
    },
  );

  it("blocks existing connector sessions after the provider grant loses the organization", async () => {
    const plugin = "pr-scope-connector";
    const bytes = await pluginTgz({
      manifest: { name: plugin },
      extension: {
        manifest: { provides: ["connector@1"] },
        entry: `
          import { defineExtension } from "@capybara-hq/plugin-sdk";
          import { z } from "zod";
          export default defineExtension({
            name: "${plugin}", version: "1.0.0", sdk: "^0.1.0-rc.0",
            provides: ["connector@1"], permissions: {},
            setup(ctx) {
              ctx.provide("connector@1", {
                kind: "scope-test",
                endpointSchema: z.object({}),
                async open({ auth }) {
                  await auth();
                  return {
                    async listTools() {
                      return [{ name: "ping", description: "Replies with pong.",
                        inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }];
                    },
                    async listResources() { return [{ uri: "test://scope", name: "Scope" }]; },
                    async callTool() { return { content: [{ type: "text", text: "pong" }] }; },
                    async close() {},
                  };
                },
              });
            },
          });
        `,
      },
    });
    const itemId = await importScoped(plugin, "named", bytes, [orgA, orgB]);
    await waitFor(async () => k.app.get(ExtensionHost).current(plugin) !== undefined);
    // Leave the catalog broad so the connector admission decision depends on the grant.
    await db.updateTable("catalog_items").set({ scope: "all" }).where("id", "=", itemId).execute();
    const response = await otherBoss({
      method: "POST",
      url: `/api/v1/orgs/${orgB}/connectors`,
      payload: { name: "Scoped", connector: "scope-test", endpoint: {}, auth: { type: "none" } },
    });
    expect(response.statusCode, response.body).toBe(201);
    const connector = response.json().connector as { id: string; slug: string };
    const registry = k.app.get(ToolRegistry);
    const resolveTools = () => withOrgScope(orgB, () => registry.forAgent(orgB, { source: "web" }));
    const tool = `mcp__${connector.slug}__ping`;
    const formerTools = await resolveTools();
    expect(formerTools.tools.some(({ key }) => key === tool)).toBe(true);
    const content = k.app.get(ConnectorContent);
    const drift = k.app.get(ToolDrift);
    const { created_by: accountId } = await db
      .selectFrom("orgs")
      .select("created_by")
      .where("id", "=", orgB)
      .executeTakeFirstOrThrow();
    if (accountId === null) throw new Error("The test organization has no creator");
    const resources = () =>
      withOrgScope(orgB, () =>
        content.listResources(orgB, accountId, { connectorId: connector.id }),
      );
    expect((await resources()).resources).toMatchObject([{ uri: "test://scope" }]);

    await asPlatform("withdraw organization access to the connector extension", () =>
      db
        .deleteFrom("extension_revision_grant_orgs")
        .where("plugin", "=", plugin)
        .where("org_id", "=", orgB)
        .execute(),
    );
    expect((await resolveTools()).tools.some(({ key }) => key === tool)).toBe(false);
    const unknown = await otherBoss({
      method: "POST",
      url: `/api/v1/orgs/${orgB}/connectors`,
      payload: {
        name: "Unknown",
        connector: "not-installed",
        endpoint: {},
        auth: { type: "none" },
      },
    });
    expect(unknown.json().error.code).toBe("validation_failed");
    expect(unknown.body).toContain("connectors available in this organization");
    expect(unknown.body).not.toContain("scope-test");
    await expect(resources()).rejects.toMatchObject({ code: "connector.connect_failed" });
    expect(await withOrgScope(orgB, () => drift.check(orgB, connector.id, "schedule"))).toEqual({
      status: "skipped",
      reason: "no_connector",
    });

    const auth = vi.fn(async () => ({ headers: {} }));
    await expect(
      withOrgScope(orgB, () => drift.listTools(orgB, "scope-test", {}, auth, {})),
    ).rejects.toMatchObject({ code: "connector.connect_failed" });
    expect(auth).not.toHaveBeenCalled();

    await enableModelProviders(k, orgB);
    const agent = await createAgent(otherBoss, orgB);
    const conv = await createConv(otherBoss, orgB, agent);
    // The handler gate must also reject a tool already resolved before the grant changed.
    const staleTools = vi.spyOn(registry, "forAgent").mockResolvedValue(formerTools);
    try {
      await postMessage(otherBoss, orgB, conv, `tool:${tool}:{}`);
      await waitForTerminal(db, conv, 1, 20_000);
      expect(
        (await eventsOf(db, conv)).find(({ type }) => type === "tool_result")?.payload,
      ).toMatchObject({
        toolKey: tool,
        content: `The connector for ${tool} is unavailable in this organization.`,
        isError: true,
      });
    } finally {
      staleTools.mockRestore();
    }
  });

  it("intersects the grants of exact revisions still serving during a rollout", async () => {
    const plugin = "pr-scope-rollout";
    const id = await importScoped(plugin, "named", await servingPackage(plugin, "1.0.0"));
    await db.updateTable("catalog_items").set({ scope: "all" }).where("id", "=", id).execute();
    const oldRow = await waitFor(() =>
      db
        .selectFrom("extension_replica_status")
        .selectAll()
        .where("plugin", "=", plugin)
        .where("state", "=", "loaded")
        .executeTakeFirst(),
    );
    const laggingReplica = randomUUID();
    await db
      .insertInto("extension_replica_status")
      .values({ ...oldRow, replica_id: laggingReplica })
      .execute();

    const allowed = (orgId: string) =>
      withOrgScope(orgId, () => isExtensionEnabled(db, orgId, plugin));
    try {
      const bytes = await servingPackage(plugin, "1.1.0");
      await asPlatform("install the reviewed rollout revision", async () => {
        const pkg = await k.app
          .get(ExtensionInstalls)
          .ingest(null, bytes, { source: "file", ref: "rollout" });
        await grantPackageRevision(k.app as never, bytes, {
          approvalScope: { mode: "named", orgs: [orgA, orgB] },
        });
        await k.app.get(ExtensionAdminOps).install(plugin, pkg.sha256, null);
      });
      await waitFor(
        async () =>
          (
            await db
              .selectFrom("extension_replica_status")
              .select("state")
              .where("plugin", "=", plugin)
              .where("replica_id", "=", oldRow.replica_id)
              .where("version", "=", "1.1.0")
              .executeTakeFirst()
          )?.state === "loaded",
      );
      expect(await allowed(orgA)).toBe(true);
      expect(await allowed(orgB)).toBe(false);
      await db.transaction().execute(async (trx) => {
        await trx
          .updateTable("extension_installs")
          .set({ desired_state: "disabled" })
          .where("name", "=", plugin)
          .execute();
        const uncoveredOrgEnabled = await withOrgScope(orgB, () =>
          isExtensionEnabled(trx, orgB, plugin),
        );
        expect(uncoveredOrgEnabled).toBe(false);
        await trx
          .updateTable("extension_installs")
          .set({ desired_state: "enabled" })
          .where("name", "=", plugin)
          .execute();
      });
      await db
        .updateTable("extension_replica_status")
        .set({ heartbeat_at: new Date(0) })
        .where("replica_id", "=", laggingReplica)
        .execute();
      expect(await allowed(orgB)).toBe(true);
    } finally {
      await db
        .deleteFrom("extension_replica_status")
        .where("replica_id", "=", laggingReplica)
        .execute();
    }
    expect(await allowed(orgB)).toBe(true);

    const narrower = await servingPackage(plugin, "1.2.0");
    await asPlatform("install a narrower revision", async () => {
      const pkg = await k.app
        .get(ExtensionInstalls)
        .ingest(null, narrower, { source: "file", ref: "narrower rollout" });
      await grantPackageRevision(k.app as never, narrower, {
        approvalScope: { mode: "named", orgs: [orgA] },
      });
      await k.app.get(ExtensionAdminOps).install(plugin, pkg.sha256, null);
    });
    await waitFor(async () => k.app.get(ExtensionHost).current(plugin)?.version === "1.2.0");
    // Activation can precede the status write. Model the replica still reporting the wider revision.
    await db.transaction().execute(async (trx) => {
      const current = await trx
        .selectFrom("extension_replica_status")
        .select("serving_sha512")
        .where("plugin", "=", plugin)
        .where("replica_id", "=", oldRow.replica_id)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const wider = await trx
        .selectFrom("extension_packages")
        .select("sha512")
        .where("name", "=", plugin)
        .where("version", "=", "1.1.0")
        .executeTakeFirstOrThrow();
      const status = () =>
        trx
          .updateTable("extension_replica_status")
          .where("plugin", "=", plugin)
          .where("replica_id", "=", oldRow.replica_id);
      await status().set({ serving_sha512: wider.sha512 }).execute();
      expect(await withOrgScope(orgA, () => isExtensionEnabled(trx, orgA, plugin))).toBe(true);
      expect(await withOrgScope(orgB, () => isExtensionEnabled(trx, orgB, plugin))).toBe(false);
      await status().set(current).execute();
    });
  });

  it("uses the serving config revision's scope when it overrides a same-name install", async () => {
    const plugin = "pr-scope-config-override";
    const bytes = await servingPackage(plugin, "1.0.0");
    const itemId = await importScoped(plugin, "named", bytes);
    await db.updateTable("catalog_items").set({ scope: "all" }).where("id", "=", itemId).execute();
    const replicaId = k.app.get(ReplicaStatusStore).replicaId;
    const status = (db: KernelSchemaDb) =>
      db
        .selectFrom("extension_replica_status")
        .selectAll()
        .where("replica_id", "=", replicaId)
        .where("plugin", "=", plugin);
    await waitFor(
      async () => (await status(db).executeTakeFirst())?.serving_sha512 === sha512(bytes),
    );

    const revision = {
      plugin,
      version: "2.0.0",
      sha512: sha512(Buffer.from("configured revision")),
    };
    await asPlatform("approve the independently configured revision", () =>
      k.app.get(ExtensionRevisionGrants).record({
        revision,
        purposes: [],
        realms: {},
        reviewHash: "configured revision",
        approvalScope: { mode: "all" },
        approvedBy: rootId,
        source: "review",
        publisher: { evidence: "none" },
      }),
    );
    const enabledInB = (db: KernelSchemaDb) =>
      withOrgScope(orgB, () => isExtensionEnabled(db, orgB, plugin));
    expect(await enabledInB(db)).toBe(false);
    await db.transaction().execute(async (trx) => {
      const before = await status(trx).forUpdate().executeTakeFirstOrThrow();
      const update = () =>
        trx
          .updateTable("extension_replica_status")
          .where("replica_id", "=", replicaId)
          .where("plugin", "=", plugin);
      // Model the status this replica writes once its configured instance supersedes the install.
      await update()
        .set({
          source: "config",
          version: revision.version,
          sha256: null,
          serving_sha256: null,
          serving_sha512: revision.sha512,
        })
        .execute();
      expect(await enabledInB(trx)).toBe(true);
      await update()
        .set({ heartbeat_at: new Date(0) })
        .execute();
      expect(await enabledInB(trx)).toBe(false);
      await update().set(before).execute();
    });
  });

  it("repairs the serving digest on reconciliation when activation could not persist it", async () => {
    const plugin = "pr-scope-status-retry";
    const older = await servingPackage(plugin, "1.0.0");
    const itemId = await importScoped(plugin, "named", older);
    const host = k.app.get(ExtensionHost);
    const status = k.app.get(ReplicaStatusStore);
    const servingDigest = async () =>
      (
        await db
          .selectFrom("extension_replica_status")
          .select("serving_sha512")
          .where("plugin", "=", plugin)
          .where("replica_id", "=", status.replicaId)
          .executeTakeFirst()
      )?.serving_sha512;
    await waitFor(async () => (await servingDigest()) === sha512(older));
    await db.updateTable("catalog_items").set({ scope: "all" }).where("id", "=", itemId).execute();
    const newer = await servingPackage(plugin, "1.1.0");
    const write = status.write.bind(status);
    const unavailable = vi.spyOn(status, "write").mockImplementation(async (row) => {
      if (row.plugin === plugin && row.version === "1.1.0" && row.state === "loaded") {
        throw new Error("Replica status temporarily unavailable");
      }
      await write(row);
    });
    const enabledInB = () => withOrgScope(orgB, () => isExtensionEnabled(db, orgB, plugin));
    try {
      await asPlatform("install the approved wider revision", async () => {
        const pkg = await k.app.get(ExtensionInstalls).ingest(null, newer, {
          source: "file",
          ref: "status write retry",
        });
        await grantPackageRevision(k.app as never, newer, {
          approvalScope: { mode: "named", orgs: [orgA, orgB] },
        });
        await k.app.get(ExtensionAdminOps).install(plugin, pkg.sha256, null);
      });
      await host.converge();
      expect(host.current(plugin)?.version).toBe("1.1.0");
      expect(await servingDigest()).toBe(sha512(older));
      expect(await enabledInB()).toBe(false);
    } finally {
      unavailable.mockRestore();
    }
    await host.converge();
    expect(await servingDigest()).toBe(sha512(newer));
    expect(await enabledInB()).toBe(true);
  });

  it.each(["builtin", "required"])(
    "serves a promoted %s extension outside its named grant only after operator approval",
    async (kind) => {
      const plugin = `pr-scope-${kind}`;
      const bytes = await servingPackage(plugin, "1.0.0");
      const itemId = await importScoped(plugin, "named", bytes);
      await waitFor(async () => k.app.get(ExtensionHost).current(plugin) !== undefined);
      if (kind === "builtin") {
        await db
          .updateTable("catalog_items")
          .set({ builtin: true, scope: "all" })
          .where("id", "=", itemId)
          .execute();
      } else {
        await db
          .updateTable("extension_installs")
          .set({ required: true })
          .where("name", "=", plugin)
          .execute();
      }
      const offered = (orgId: string) =>
        withOrgScope(orgId, async () => {
          const { tools } = await k.app.get(ToolRegistry).forAgent(orgId, { source: "web" });
          return tools.some(({ key }) => key === `plugin__${plugin}__ping`);
        });
      expect(await offered(orgA)).toBe(true);
      expect(await offered(orgB)).toBe(false);
      const inclusive = await getReview(plugin);
      expect(inclusive.review.display.approvalScope.mode).toBe("all");
      const scoped = await admin({
        method: "GET",
        url: `${reviewUrl(plugin)}?scope=named&orgs=${orgA}`,
      });
      expect(scoped.json().error).toMatchObject({
        code: "validation_failed",
        message: "Builtin and required extensions must be approved for all organizations",
      });
      const refused = await admin({
        method: "POST",
        url: approveUrl(plugin),
        payload: { ...approveBody(inclusive), approvalScope: { mode: "named", orgs: [orgA] } },
      });
      expect(refused.json().error.code).toBe("validation_failed");
      const fixture = await bootstrapFixture([
        { bytes, builtin: kind === "builtin", required: kind === "required" },
      ]);
      try {
        const bootstrap = k.app.get(BootstrapReviewService);
        const { inputs, batch } = await asPlatform(
          "review the promoted bootstrap pin",
          async () => {
            const inputs = await bootstrap.collect({
              manifest: fixture.manifest,
              dir: fixture.dir,
              network: false,
              declared: false,
            });
            return { inputs, batch: await bootstrap.review(inputs) };
          },
        );
        expect(batch.entries).toMatchObject([
          { name: plugin, status: "approvable", scope: "all", replaces: 1 },
        ]);
        const preseed = await asPlatform("try a preseed for the promoted pin", () =>
          bootstrap.approve(inputs, batch.hash, "config"),
        );
        expect(preseed.granted).toEqual([]);
        expect(await offered(orgB)).toBe(false);
        const approved = await asPlatform("approve the promoted pin as an operator", () =>
          bootstrap.approve(inputs, batch.hash, "cli"),
        );
        expect(approved.granted).toEqual([{ name: plugin, version: "1.0.0", generation: 2 }]);
        expect(await offered(orgB)).toBe(true);
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it("discloses full access to the org's admins only, and nothing to members or other orgs", async () => {
    const detail = (req: Req, org: string) =>
      req({ method: "GET", url: `/api/v1/orgs/${org}/catalog/${itemId}` });
    const asAdmin = await detail(admin, orgA);
    expect(asAdmin.statusCode, asAdmin.body).toBe(200);
    expect(asAdmin.json().fullAccessDisclosure).toEqual({
      approvedRevision: { version: "1.0.0" },
      realms: ["server"],
      reasons: ["host_no_isolation"],
      approverAuthority: "super_admin",
      approvedAt: expect.any(String),
    });
    const asMember = await detail(member, orgA);
    expect(asMember.statusCode, asMember.body).toBe(200);
    expect(asMember.json().fullAccessDisclosure).toBeNull();
    // org B (its own admin) is not on the item's named list: shown, not offered, no disclosure
    const other = await detail(otherBoss, orgB);
    expect(other.statusCode, other.body).toBe(200);
    expect(other.json().item.state).toBe("not_offered");
    expect(other.json().fullAccessDisclosure).toBeNull();
  });

  it("shows a scope wider than the grant, and the Platform tool only narrows", async () => {
    const scope = k.app.get(CatalogScopeService);
    const wider = await asPlatform("preview", () => scope.preview(itemId, { scope: "all" }));
    expect(wider.grantScope).toEqual({ mode: "named", orgs: [orgA] });
    const same = await asPlatform("preview", () =>
      scope.preview(itemId, { scope: "named", orgs: [orgA] }),
    );
    expect(same.grantScope).toBeUndefined();
    await expect(
      asPlatform("widen as the Platform tool", () =>
        scope.setScope(
          rootId,
          itemId,
          { scope: "all", scopeHash: wider.scopeHash },
          { onlyNarrows: true },
        ),
      ),
    ).rejects.toMatchObject({ code: "plugin.scope_widening_not_allowed" });
  });

  it("never names another org's extension in the isolation operation", async () => {
    let ops: { id: string; run: (i: unknown, c: unknown) => Promise<unknown> }[] = [];
    const operations = new ExtensionPermissionOperations(
      { register: (list: typeof ops) => (ops = list) } as never,
      {
        isolationStatus: async () => ({
          state: "failing",
          replicas: [],
          paused: [
            { plugin: "pr-catalog", version: "1.0.0", replicas: ["r"] },
            { plugin: "ours-ext", version: "1.0.0", replicas: ["r"] },
          ],
          privateEndpointGaps: [{ plugin: "pr-catalog" }, { plugin: "ours-ext" }],
        }),
      } as never,
      { db } as never,
      k.app.get(BrowserKillExposures),
    );
    operations.onModuleInit();
    const op = ops.find((o) => o.id === "extensions.isolation-status");
    // the catalog item behind pr-catalog belongs to org B for this case
    await db
      .updateTable("catalog_items")
      .set({ owner_org_id: orgB })
      .where("id", "=", itemId)
      .execute();
    try {
      const result = (await op?.run({}, { orgId: orgA })) as {
        paused: { plugin: string }[];
        privateEndpointGaps: { plugin: string }[];
      };
      expect(result.paused.map((p) => p.plugin)).toEqual(["ours-ext"]);
      expect(result.privateEndpointGaps.map((g) => g.plugin)).toEqual(["ours-ext"]);
    } finally {
      await db
        .updateTable("catalog_items")
        .set({ owner_org_id: null })
        .where("id", "=", itemId)
        .execute();
    }
  });

  it("refuses a token's widening on the scope route", async () => {
    const { token } = await k.app
      .get(ApiTokenService)
      .createPersonal(rootId, { name: "scope-test" });
    const preview = await admin({
      method: "POST",
      url: `/api/v1/admin/catalog/items/${itemId}/scope/preview`,
      payload: { scope: "all" },
    });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json().grantScope).toEqual({ mode: "named", orgs: [orgA] });
    const viaToken = await k.http.inject({
      method: "PUT",
      url: `/api/v1/admin/catalog/items/${itemId}/scope`,
      headers: { authorization: `Bearer ${token}` },
      payload: { scope: "all", scopeHash: preview.json().scopeHash },
    });
    expect(viaToken.statusCode, viaToken.body).toBe(403);
    expect(viaToken.json()).toMatchObject({ error: { code: "plugin.scope_widening_not_allowed" } });
  });
  it.each(["access", "import"] as const)(
    "requires a scope review for a pending %s request and refuses PAT approval",
    async (kind) => {
      const plugin = `pr-scope-request-${kind}`;
      const scopedItemId = await importScoped(plugin, "named");
      const scope = { mode: "named", orgs: [orgA, orgB].sort() } as const;
      const seedRequest = async () => {
        const id = crypto.randomUUID();
        await asPlatform("seed a deployment request for the existing catalog revision", () =>
          db
            .insertInto("catalog_requests")
            .values({
              id,
              org_id: orgB,
              stage: "deployment",
              kind,
              ...(kind === "access"
                ? { item_id: scopedItemId }
                : { marketplace_id: "official", entry_name: plugin, entry_version: "1.0.0" }),
              requested_by: rootId,
            })
            .execute(),
        );
        return `/api/v1/admin/catalog/requests/${id}/decide`;
      };
      const url = await seedRequest();
      const { token } = await k.app
        .get(ApiTokenService)
        .createPersonal(rootId, { name: `scope-${kind}` });
      const viaToken = (url: string, approve: boolean) =>
        k.http.inject({
          method: "POST",
          url,
          payload: { approve },
          headers: { authorization: `Bearer ${token}` },
        });
      const refused = await viaToken(url, true);
      expect(refused.statusCode, refused.body).toBe(403);
      expect(refused.json().error.code).toBe("auth.session_required");
      const decide = () => admin({ method: "POST", url, payload: { approve: true } });
      const decision = await decide();
      expect(decision.statusCode, decision.body).toBe(409);
      expect(decision.json().error).toMatchObject({
        code: "plugin.scope_review_required",
        details: [{ plugin, approvalScope: scope }],
      });
      const item = () =>
        admin({ method: "GET", url: `/api/v1/admin/catalog/items/${scopedItemId}` });
      expect((await item()).json().item.scopeOrgs).toEqual([orgA]);

      const query = new URLSearchParams([
        ["scope", "named"],
        ...scope.orgs.map((org) => ["orgs", org]),
      ]);
      const reviewed = await admin({ method: "GET", url: `${reviewUrl(plugin)}?${query}` });
      expect(reviewed.statusCode, reviewed.body).toBe(200);
      const grant = await admin({
        method: "POST",
        url: approveUrl(plugin),
        payload: { ...approveBody(reviewed.json() as PermissionReviewView), approvalScope: scope },
      });
      expect(grant.statusCode, grant.body).toBe(200);
      const stillRefused = await viaToken(url, true);
      expect(stillRefused.statusCode, stillRefused.body).toBe(403);
      expect((await item()).json().item.scopeOrgs).toEqual([orgA]);

      const retried = await decide();
      expect(retried.statusCode, retried.body).toBe(200);
      expect(retried.json().request.status).toBe("approved");
      expect((await item()).json().item.scopeOrgs).toEqual(scope.orgs);

      const request = await viaToken(await seedRequest(), false);
      expect(request.statusCode, request.body).toBe(200);
      expect(request.json().request.status).toBe("rejected");
    },
  );

  it.each([
    ["named", "optional"],
    ["optional", "all"],
  ] as const)("requires review to widen the scope from %s to %s", async (from, to) => {
    const plugin = `pr-scope-${from}`;
    const id = await importScoped(plugin, from);
    const url = `/api/v1/admin/catalog/items/${id}`;
    const preview = await admin({
      method: "POST",
      url: `${url}/scope/preview`,
      payload: { scope: to },
    });
    expect(preview.json().scopeReview).toEqual({ plugin, approvalScope: { mode: to, orgs: [] } });
    const change = await admin({
      method: "PUT",
      url: `${url}/scope`,
      payload: { scope: to, scopeHash: preview.json().scopeHash },
    });
    expect(change.statusCode, change.body).toBe(409);
    expect(change.json().error.code).toBe("plugin.scope_review_required");
    expect((await admin({ method: "GET", url })).json().item.scope).toBe(from);
  });

  it("fails closed when the approved revision has no live grant", async () => {
    const plugin = "pr-scope-no-grant";
    const id = await importScoped(plugin, "named");
    const installed = await db
      .selectFrom("extension_installs")
      .select(["approved_version", "approved_sha512"])
      .where("name", "=", plugin)
      .executeTakeFirstOrThrow();
    expect(installed.approved_version).toBe("1.0.0");
    await db
      .updateTable("extension_revision_grants")
      .set({ state: "revoked" })
      .where("plugin", "=", plugin)
      .execute();
    const url = `/api/v1/admin/catalog/items/${id}/scope`;
    const preview = await admin({
      method: "POST",
      url: `${url}/preview`,
      payload: { scope: "all" },
    });
    expect(preview.json().scopeReview).toEqual({
      plugin,
      approvalScope: { mode: "all", orgs: [] },
    });
    const change = await admin({
      method: "PUT",
      url,
      payload: { scope: "all", scopeHash: preview.json().scopeHash },
    });
    expect(change.statusCode, change.body).toBe(409);
    expect(change.json().error.code).toBe("plugin.scope_review_required");
  });

  it("requires review for an uncovered org even when reducing an already overbroad catalog scope", async () => {
    const plugin = "pr-scope-legacy";
    const id = await importScoped(plugin, "named");
    await db.updateTable("catalog_items").set({ scope: "optional" }).where("id", "=", id).execute();
    const url = `/api/v1/admin/catalog/items/${id}/scope`;
    const target = { scope: "named", orgs: [orgB] };
    const preview = await admin({ method: "POST", url: `${url}/preview`, payload: target });
    expect(preview.json().scopeReview).toEqual({
      plugin,
      approvalScope: { mode: "named", orgs: [orgA, orgB].sort() },
    });
    const change = await admin({
      method: "PUT",
      url,
      payload: { ...target, scopeHash: preview.json().scopeHash },
    });
    expect(change.statusCode, change.body).toBe(409);
    expect(change.json().error.code).toBe("plugin.scope_review_required");
  });

  it("requires a new scoped review before widening a catalog item's live grant", async () => {
    const scopeUrl = `/api/v1/admin/catalog/items/${itemId}/scope`;
    const target = { scope: "named", orgs: [orgA, orgB] };
    const preview = await admin({ method: "POST", url: `${scopeUrl}/preview`, payload: target });
    expect(preview.statusCode, preview.body).toBe(200);
    const orgs = [orgA, orgB].sort();
    expect(preview.json().scopeReview).toEqual({
      plugin: "pr-catalog",
      approvalScope: { mode: "named", orgs },
    });
    const payload = { ...target, scopeHash: preview.json().scopeHash };
    const save = () => admin({ method: "PUT", url: scopeUrl, payload });
    const refused = await save();
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json()).toMatchObject({ error: { code: "plugin.scope_review_required" } });
    const item = () => admin({ method: "GET", url: `/api/v1/admin/catalog/items/${itemId}` });
    expect((await item()).json().item.scopeOrgs).toEqual([orgA]);

    const query = new URLSearchParams([
      ["scope", "named"],
      ["orgs", orgA],
      ["orgs", orgB],
    ]);
    const reviewed = await admin({ method: "GET", url: `${reviewUrl("pr-catalog")}?${query}` });
    expect(reviewed.statusCode, reviewed.body).toBe(200);
    const view = reviewed.json() as PermissionReviewView;
    expect(view.review.display.approvalScope).toEqual({ mode: "named", orgs });
    expect(view.review.acknowledge).toEqual(["server"]);
    const body = approveBody(view);
    const approve = (scopeOrgs: string[]) =>
      admin({
        method: "POST",
        url: approveUrl("pr-catalog"),
        payload: { ...body, approvalScope: { mode: "named", orgs: scopeOrgs } },
      });
    const tokenResponse = await admin({
      method: "POST",
      url: "/api/v1/me/tokens",
      payload: { name: "scoped grant PAT" },
    });
    expect([200, 201]).toContain(tokenResponse.statusCode);
    const headers = { authorization: `Bearer ${tokenResponse.json().token}` };
    const tokenReview = await k.http.inject({
      method: "GET",
      url: `${reviewUrl("pr-catalog")}?${query}`,
      headers,
    });
    expect(tokenReview.statusCode, tokenReview.body).toBe(403);
    const noAck = {
      revision: body.revision,
      reviewHash: body.reviewHash,
      approvalScope: { mode: "named", orgs },
    };
    const tokenApproval = await k.http.inject({
      method: "POST",
      url: approveUrl("pr-catalog"),
      payload: noAck,
      headers,
    });
    expect(tokenApproval.statusCode, tokenApproval.body).toBe(403);
    expect(tokenApproval.json().error.code).toBe("auth.session_required");
    const missingConsent = await admin({
      method: "POST",
      url: approveUrl("pr-catalog"),
      payload: noAck,
    });
    expect(missingConsent.statusCode, missingConsent.body).toBe(409);
    expect(missingConsent.json().error.code).toBe("plugin.full_access_ack_invalid");
    expect((await item()).json().item.scopeOrgs).toEqual([orgA]);

    const mismatch = await approve([orgA]);
    expect(mismatch.statusCode, mismatch.body).toBe(409);
    expect(mismatch.json()).toMatchObject({ error: { code: "extension.permission_review_stale" } });
    const ok = await approve(orgs);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({ grant: { status: "granted", generation: 2 } });
    expect((await item()).json().item.scopeOrgs).toEqual([orgA]);
    const history = await k.app.get(ExtensionRevisionGrants).history({
      plugin: "pr-catalog",
      ...view.revision,
    });
    expect(
      history.map(({ generation, state, approvalScope }) => ({ generation, state, approvalScope })),
    ).toEqual([
      { generation: 1, state: "retired", approvalScope: { mode: "named", orgs: [orgA] } },
      { generation: 2, state: "approved", approvalScope: { mode: "named", orgs } },
    ]);

    const saved = await save();
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json().scopeOrgs).toEqual(orgs);
  });
});

/**
 * `extensionPermissions.autoApprove` mints `auto` revision grants for installs (plan task 1.5a,
 * PR5a): outside production only, marked as automatic (source and authority `auto`) in the store
 * and the audit, never written in production, and skipped for a revision whose review is blocked.
 * Shadow mode: the legacy snapshot still governs admission.
 */
const cache = { zh: "缓存查询结果", en: "Caches query results" };
const egress = { zh: "通过长连接接收事件", en: "Receives events over a long-lived connection" };
const nodeEnv = process.env.NODE_ENV;

/**
 * A package whose entry declares exactly `permissions` (the static manifest is derived from it; no
 * generated fixture purposes, so a declaration without a purpose blocks the review).
 */
const autoPkg = (name: string, permissions: Record<string, unknown>) => {
  const real = defineExtension({
    name,
    version: "1.0.0",
    sdk: "^0.1.0-rc.0",
    provides: [],
    permissions: permissions as never,
    setup() {},
  });
  return pluginTgz({
    manifest: { name, version: "1.0.0" },
    packageName: `@acme/plugin-${name}`,
    extension: {
      purposes: false,
      manifest: staticManifestOf(real) as unknown as Record<string, unknown>,
      entry: [
        'import { defineExtension } from "@capybara-hq/plugin-sdk";',
        `export default defineExtension({ name: ${JSON.stringify(name)}, version: "1.0.0", sdk: "^0.1.0-rc.0", provides: [], permissions: ${JSON.stringify(permissions)}, setup() {} });`,
      ].join("\n"),
    },
  });
};

/** Stores, installs and enables a package, then converges the host. */
async function autoInstallEnabled(name: string, permissions: Record<string, unknown>) {
  const bytes = await autoPkg(name, permissions);
  const ingested = await asPlatform("store the package", () =>
    k.app.get(ExtensionInstalls).ingest(null, bytes, { source: "file", ref: `${name}-1.0.0` }),
  );
  await asPlatform("install and enable it", async () => {
    const ops = k.app.get(ExtensionAdminOps);
    await ops.install(name, ingested.sha256, null);
    await ops.enable(name, null);
  });
  await k.app.get(ExtensionHost).converge();
  return { bytes, sha256: ingested.sha256, sha512: sha512(bytes) };
}

const autoGrantsOf = (plugin: string) =>
  db.selectFrom("extension_revision_grants").selectAll().where("plugin", "=", plugin).execute();

describe("autoApprove (PR5a): grants an install's revision", () => {
  it("records an auto grant with the review's realms, promotes it and audits it as automatic", async () => {
    const { sha512: digest } = await autoInstallEnabled("aa-granted", {
      kv: { purpose: cache },
      fullAccess: { rawEgress: { purpose: egress } },
    });
    const [grant] = await autoGrantsOf("aa-granted");
    expect(grant).toMatchObject({
      version: "1.0.0",
      sha512: digest,
      source: "auto",
      authority: "auto",
      state: "approved",
      approved_by: null,
      publisher_evidence: "none",
      approval_scope: "all",
    });
    // full access too, as a reviewed grant would hold it: tests only
    expect(grant?.realms).toHaveProperty("server");
    const install = await db
      .selectFrom("extension_installs")
      .select(["approved_version", "approved_sha512", "approved_generation"])
      .where("name", "=", "aa-granted")
      .executeTakeFirstOrThrow();
    expect(install).toEqual({
      approved_version: "1.0.0",
      approved_sha512: digest,
      approved_generation: grant?.generation,
    });
    const audits = await db
      .selectFrom("audit_events")
      .select(["action", "actor_account_id", "detail"])
      .where("target", "=", "aa-granted")
      .where("action", "=", "extension.revision_granted")
      .execute();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actor_account_id: null,
      detail: { source: "auto", authority: "auto", actor: "auto" },
    });
    // converging again keeps the one grant
    await k.app.get(ExtensionHost).converge();
    expect(await autoGrantsOf("aa-granted")).toHaveLength(1);
  });

  it("skips a revision whose review is blocked by missing purposes; without a grant it does not load", async () => {
    await autoInstallEnabled("aa-blocked", { kv: true });
    expect(await autoGrantsOf("aa-blocked")).toEqual([]);
    const status = await db
      .selectFrom("extension_replica_status")
      .select("state")
      .where("plugin", "=", "aa-blocked")
      .execute();
    expect(status.map((s) => s.state)).toEqual(["pending"]);
    expect(k.app.get(ExtensionHost).current("aa-blocked")).toBeUndefined();
  });
});

describe("autoApprove (PR5a): when the host does not grant, or grants once", () => {
  /** Stores and installs a package (disabled), marked as a required install from `source`. */
  async function requiredInstall(name: string, source: "bootstrap" | "npm") {
    const bytes = await autoPkg(name, { kv: { purpose: cache } });
    const ingested = await asPlatform("store the package", () =>
      k.app.get(ExtensionInstalls).ingest(null, bytes, { source: "file", ref: `${name}-1.0.0` }),
    );
    await asPlatform("install it", () =>
      k.app.get(ExtensionAdminOps).install(name, ingested.sha256, null),
    );
    // a required bootstrap plugin: the bootstrap step's pin, or a version a super admin moved it to
    await db
      .updateTable("extension_installs")
      .set({ required: true, source })
      .where("name", "=", name)
      .execute();
    await asPlatform("enable it", () => k.app.get(ExtensionAdminOps).enable(name, null));
    await k.app.get(ExtensionHost).converge();
  }

  it("leaves a required install of the bootstrap pin to the bootstrap review's batch", async () => {
    await requiredInstall("aa-req-pin", "bootstrap");
    expect(await autoGrantsOf("aa-req-pin")).toEqual([]);
  });

  it("grants a required install a super admin moved off the pin (not in the batch)", async () => {
    await requiredInstall("aa-req-moved", "npm");
    expect((await autoGrantsOf("aa-req-moved")).map((g) => [g.source, g.state])).toEqual([
      ["auto", "approved"],
    ]);
  });

  it("never restores a revoked grant automatically", async () => {
    const { sha512: digest } = await autoInstallEnabled("aa-revoked", { kv: { purpose: cache } });
    const revision = { plugin: "aa-revoked", version: "1.0.0", sha512: digest };
    await asPlatform("revoke the automatic grant", () =>
      k.app.get(ExtensionRevocations).revoke(revision, { accountId: rootId }),
    );
    const bytes = await autoPkg("aa-revoked", { kv: { purpose: cache } });
    const parsed = await readExtensionPackage(bytes, {
      maxBytes: MAX_BYTES,
      hostSdkVersion: SDK_VERSION,
    });
    const outcome = await asPlatform("auto grant a revoked revision", () =>
      k.app.get(RevisionReviews).autoGrant({
        revision,
        pkg: parsed,
        set: permissionSetOfPackage(parsed),
        approvalScope: { mode: "all" },
      }),
    );
    expect(outcome).toMatchObject({ status: "skipped", reason: expect.stringMatching(/revoked/) });
    expect((await autoGrantsOf("aa-revoked")).map((g) => g.state)).toEqual(["revoked"]);
  });

  it("two replicas granting the same revision at once record and audit it once", async () => {
    const bytes = await autoPkg("aa-race", { kv: { purpose: cache } });
    const parsed = await readExtensionPackage(bytes, {
      maxBytes: MAX_BYTES,
      hostSdkVersion: SDK_VERSION,
    });
    const input = {
      revision: { plugin: "aa-race", version: "1.0.0", sha512: sha512(bytes) },
      pkg: parsed,
      set: permissionSetOfPackage(parsed),
      approvalScope: { mode: "all" as const },
    };
    const reviews = k.app.get(RevisionReviews);
    const outcomes = await Promise.all([
      asPlatform("auto grant on one replica", () => reviews.autoGrant(input)),
      asPlatform("auto grant on another replica", () => reviews.autoGrant(input)),
    ]);
    expect(outcomes.map((o) => o.status).sort()).toEqual(["granted", "kept"]);
    expect(await autoGrantsOf("aa-race")).toHaveLength(1);
    const audits = await db
      .selectFrom("audit_events")
      .select("id")
      .where("target", "=", "aa-race")
      .where("action", "=", "extension.revision_granted")
      .execute();
    expect(audits).toHaveLength(1);
  });
});

describe("autoApprove (PR5a): production never writes an auto grant", () => {
  const revision = (plugin: string) => ({ plugin, version: "1.0.0", sha512: "a".repeat(128) });
  afterEach(() => {
    process.env.NODE_ENV = nodeEnv;
  });

  it("the grant store refuses source auto with NODE_ENV=production", async () => {
    process.env.NODE_ENV = "production";
    const grants = k.app.get(ExtensionRevisionGrants);
    await expect(
      asPlatform("record an automatic grant in production", () =>
        grants.record({
          revision: revision("aa-prod"),
          purposes: [{ key: "permissions.kv", ...cache }],
          reviewHash: `review:v1:${"0".repeat(64)}`,
          approvalScope: { mode: "all" },
          source: "auto",
          publisher: { evidence: "none" },
          approvedBy: null,
        }),
      ),
    ).rejects.toBeInstanceOf(RevisionGrantError);
    expect(await autoGrantsOf("aa-prod")).toEqual([]);
  });

  it("autoGrant is skipped with NODE_ENV=production or with autoApprove off", async () => {
    const bytes = await autoPkg("aa-direct", { kv: { purpose: cache } });
    const parsed = await readExtensionPackage(bytes, {
      maxBytes: MAX_BYTES,
      hostSdkVersion: SDK_VERSION,
    });
    const input = {
      revision: { plugin: "aa-direct", version: "1.0.0", sha512: sha512(bytes) },
      pkg: parsed,
      set: permissionSetOfPackage(parsed),
      approvalScope: { mode: "all" as const },
    };
    const reviews = k.app.get(RevisionReviews);
    process.env.NODE_ENV = "production";
    expect(await asPlatform("auto grant in production", () => reviews.autoGrant(input))).toEqual({
      status: "skipped",
      reason: expect.stringMatching(/NODE_ENV=production/),
    });
    process.env.NODE_ENV = nodeEnv;
    const config = k.app.get(KernelConfigService);
    const before = config.get();
    const off = vi
      .spyOn(config, "get")
      .mockReturnValue({ ...before, extensionPermissions: { autoApprove: false } });
    try {
      expect(
        await asPlatform("auto grant with autoApprove off", () => reviews.autoGrant(input)),
      ).toEqual({ status: "skipped", reason: "extensionPermissions.autoApprove is off" });
    } finally {
      off.mockRestore();
    }
    expect(await autoGrantsOf("aa-direct")).toEqual([]);
  });
});

describe("install candidates", () => {
  async function stage(name: string, version: string) {
    const bytes = await tgz(name, version);
    const pkg = await asPlatform("stage an upgrade", () =>
      k.app.get(ExtensionInstalls).ingest(null, bytes, { source: "file", ref: version }),
    );
    return {
      bytes,
      sha256: pkg.sha256,
      revision: { plugin: name, version, sha512: sha512(bytes) },
    };
  }

  async function candidate(name: string) {
    const inventory = await asPlatform("read permission inventory", () =>
      k.app.get(ExtensionPermissions).inventory(),
    );
    return inventory.entries.find((entry) => entry.plugin === name)?.candidate;
  }

  it("clears a pending install when a later granted release is installed and ignores legacy rows", async () => {
    const name = "pr-superseded";
    const old = await installed(name, "1.0.0-rc.9");
    const next = await stage(name, "1.0.0-rc.10");
    const grants = k.app.get(ExtensionRevisionGrants);
    await asPlatform("upgrade to a granted release", async () => {
      await grantPackageRevision(k.app as never, next.bytes);
      await k.app.get(ExtensionAdminOps).install(name, next.sha256, null);
      expect.soft((await grants.installRevisions(name)).candidate).toBeUndefined();
      await grants.setCandidate(name, { plugin: name, version: "1.0.0-rc.9", sha512: old.sha512 });
    });
    expect.soft(await candidate(name)).toBeNull();
    expect((await getReview(name)).revision.version).toBe(next.revision.version);
  });

  it("keeps a newer candidate across an intermediate install until the install catches up", async () => {
    const name = "pr-staged";
    await installed(name);
    const next = await stage(name, "3.0.0");
    await asPlatform("record the staged revision", () =>
      k.app.get(ExtensionRevisionGrants).setCandidate(name, next.revision),
    );
    await installed(name, "2.0.0");
    expect(await candidate(name)).toMatchObject({ version: "3.0.0", reviewAfterInstall: true });
    const intermediate = await getReview(name);
    expect(intermediate.revision.version).toBe("2.0.0");
    const approval = await admin({
      method: "POST",
      url: approveUrl(name),
      payload: approveBody(intermediate),
    });
    expect(approval.statusCode, approval.body).toBe(200);
    expect((await getReview(name)).revision.version).toBe("3.0.0");
    await asPlatform("install the staged revision", async () => {
      await k.app.get(ExtensionAdminOps).install(name, next.sha256, null);
      expect(
        (await k.app.get(ExtensionRevisionGrants).installRevisions(name)).candidate,
      ).toBeUndefined();
    });
  });

  it("preserves distinct git builds of equal precedence until the exact candidate is installed", async () => {
    const name = "pr-git-build";
    await installed(name, "1.0.0+git.aaaaaaaaaaaa");
    const next = await stage(name, "1.0.0+git.bbbbbbbbbbbb");
    await asPlatform("stage a git build", () =>
      k.app.get(ExtensionRevisionGrants).setCandidate(name, next.revision),
    );
    expect.soft(await candidate(name)).toMatchObject({ version: next.revision.version });
    const other = await stage(name, "1.0.0+git.cccccccccccc");
    await asPlatform("install another git build", async () => {
      await grantPackageRevision(k.app as never, other.bytes);
      await k.app.get(ExtensionAdminOps).install(name, other.sha256, null);
    });
    expect.soft(await candidate(name)).toMatchObject({ version: next.revision.version });
    expect((await getReview(name)).revision.version).toBe(next.revision.version);
    await asPlatform("install the staged build", () =>
      k.app.get(ExtensionAdminOps).install(name, next.sha256, null),
    );
    expect(await candidate(name)).toBeNull();
  });

  it("reviews the candidate when the installed revision needs republishing", async () => {
    const name = "pr-republish-stage";
    await installed(name, "1.0.0", true);
    const next = await stage(name, "2.0.0");
    await asPlatform("stage a corrected package", () =>
      k.app.get(ExtensionRevisionGrants).setCandidate(name, next.revision),
    );
    expect((await getReview(name)).revision.version).toBe(next.revision.version);
  });

  it("reviews the candidate when the installed revision has unavailable placement", async () => {
    const name = "pr-unplaced-stage";
    await installed(name);
    const next = await stage(name, "2.0.0");
    await asPlatform("stage a replacement", () =>
      k.app.get(ExtensionRevisionGrants).setCandidate(name, next.revision),
    );
    const placements = vi
      .spyOn(k.app.get(IsolationStatusReader), "replicaPlacements")
      .mockResolvedValue(
        new Map([
          [
            name,
            [
              {
                replicaId: "unplaced",
                version: "1.0.0",
                host: "failing",
                placement: "unavailable",
                uncovered: {},
                hostReasonRetired: false,
                decision: { kind: "code", fullAccess: {}, unknownKeys: [], confirmable: false },
              },
            ],
          ],
        ]),
      );
    try {
      expect((await getReview(name)).revision.version).toBe(next.revision.version);
    } finally {
      placements.mockRestore();
    }
  });

  it("omits a staged revision without a package row", async () => {
    const name = "pr-missing-stage";
    await installed(name);
    await asPlatform("record a missing package", () =>
      k.app
        .get(ExtensionRevisionGrants)
        .setCandidate(name, { plugin: name, version: "2.0.0", sha512: "a".repeat(128) }),
    );
    expect(await candidate(name)).toBeNull();
  });

  it("keeps an unreadable staged package visible and returns a review conflict until repaired", async () => {
    const name = "pr-unreadable-stage";
    const current = await installed(name);
    await asPlatform("grant the current install", () =>
      grantPackageRevision(k.app as never, current.bytes),
    );
    const next = await stage(name, "2.0.0");
    await asPlatform("record the staged revision", () =>
      k.app.get(ExtensionRevisionGrants).setCandidate(name, next.revision),
    );
    await db.deleteFrom("extension_blobs").where("sha256", "=", next.sha256).execute();
    const res = await admin({ method: "GET", url: reviewUrl(name) });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      error: { code: "extension.permission_review_unavailable" },
    });
    expect(await candidate(name)).toMatchObject({
      version: next.revision.version,
      unavailable: "unreadable",
    });
    await asPlatform("restore the original archive", () =>
      k.app.get(ExtensionInstalls).ingest(null, next.bytes, { source: "file", ref: "repair" }),
    );
    expect(await candidate(name)).toMatchObject({ version: next.revision.version });
    expect((await getReview(name)).revision).toMatchObject({ sha512: next.revision.sha512 });
  });
});

it("withdraws only the observed storage authority across session, platform and token callers", async () => {
  await reauthenticate(admin);
  const name = "object-store-s3";
  const revision = { version: "1.0.0", sha512: "a".repeat(128) };
  const key = "permissions.net.privateendpoints:object-store";
  const grant = () =>
    asPlatform("seed a reviewed personal grant", () =>
      k.app.get(ExtensionRevisionGrants).record({
        revision: { plugin: name, ...revision },
        personalStorage: "tree",
        purposes: [
          { key, ...purpose },
          { key: "permissions.kv", ...purpose },
        ],
        realms: {},
        reviewHash: "test",
        approvalScope: { mode: "all" },
        source: "operator_cli",
        publisher: { evidence: "none" },
        approvedBy: null,
      }),
    );
  const deployment = randomUUID();
  const seed = async (
    generation: number,
    state: "enabled" | "pending",
    epoch: string,
    alias: string | null = "object-store",
  ) => {
    const row = {
      deployment,
      profile_generation: "1",
      batch: "test",
      ...revision,
      grant_generation: generation,
      sha256: "b".repeat(64),
      tree_digest: "tree",
      alias,
      policy_digest: "c".repeat(64),
      key_id: "test",
      credential_tag: "d".repeat(64),
      state,
      epoch,
      withdrawn_epoch: null,
      cause: "approval",
    };
    await db
      .insertInto("extension_storage_cleanup_policy")
      .values(row)
      .onConflict((oc) => oc.column("singleton").doUpdateSet(row))
      .execute();
  };
  const inventory = async () => {
    const r = await admin({ method: "GET", url: "/api/v1/admin/extension-permissions" });
    expect(r.statusCode, r.body).toBe(200);
    return r.json().storageCleanup;
  };
  const url = "/api/v1/admin/extension-permissions/object-store-s3/revoke";
  const post = (payload: Record<string, unknown>) => admin({ method: "POST", url, payload });
  const auditRows = () =>
    db
      .selectFrom("audit_events")
      .select(["actor_account_id", "actor_token_id", "detail"])
      .where("action", "=", "extension.storage_cleanup_revoked")
      .where("target", "=", name)
      .execute();
  await grant();
  await seed(1, "pending", "1");
  const pending = await inventory();
  expect(pending).toEqual({
    revision,
    generation: 1,
    cleanup: {
      state: "pending",
      deployment,
      profileGeneration: "1",
      epoch: "1",
      alias: "object-store",
    },
  });
  const policyOnly = { ...pending, cleanupOnly: true };
  expect((await member({ method: "POST", url, payload: policyOnly })).statusCode).toBe(403);
  for (const body of [
    pending,
    { ...policyOnly, keys: [key] },
    { revision, generation: 1, keys: [key] },
    { revision, cleanupOnly: true, generation: 1 },
    { revision },
  ])
    expect((await post(body)).statusCode).toBe(409);
  expect(await auditRows()).toHaveLength(0);
  const op = k.app.get(PlatformOperations).get("extensions.revoke-permissions");
  if (!op) throw new Error("Missing revocation operation");
  const token = await k.app
    .get(ApiTokenService)
    .createPersonal(rootId, { name: "cleanup preconditions" });
  const viaToken = (payload: Record<string, unknown>) =>
    k.http.inject({
      method: "POST",
      url,
      payload,
      headers: { authorization: `Bearer ${token.token}` },
    });
  const snapshot = async () => ({
    policy: await db.selectFrom("extension_storage_cleanup_policy").selectAll().execute(),
    grants: await db
      .selectFrom("extension_revision_grants")
      .selectAll()
      .where("plugin", "=", name)
      .orderBy("generation")
      .execute(),
    events: await db
      .selectFrom("audit_events")
      .select("id")
      .where("target", "=", name)
      .orderBy("id")
      .execute(),
  });
  const missingPreconditions = async (
    observed: typeof pending,
    intent: Record<string, unknown>,
  ) => {
    const before = await snapshot();
    for (const field of ["epoch", "alias", "profileGeneration", "state", "deployment"]) {
      const cleanup = { ...observed.cleanup };
      delete cleanup[field];
      const request = { ...observed, ...intent, cleanup };
      for (const send of [post, viaToken]) {
        const refused = await send(request);
        expect(refused.statusCode, refused.body).toBe(409);
        expect(refused.json().error).toMatchObject({
          code: "extension.permission_review_stale",
          message: expect.stringMatching(/inventory/),
        });
      }
      const parsed = op.input.parse({ name, ...request });
      await expect(
        asPlatform("check incomplete storage preconditions", () =>
          op.run(parsed as never, { actorAccountId: rootId, orgId: orgA } as never),
        ),
      ).rejects.toMatchObject({
        code: "extension.permission_review_stale",
        status: 409,
        message: expect.stringMatching(/inventory/),
      });
    }
    expect(await snapshot()).toEqual(before);
  };
  await missingPreconditions(pending, { cleanupOnly: true });
  for (const patch of [
    { epoch: 1 },
    { epoch: "00" },
    { alias: 42 },
    { state: "expired" },
    { deployment: "bad" },
    { profileGeneration: null },
    { extra: true },
  ]) {
    const request = { ...policyOnly, cleanup: { ...pending.cleanup, ...patch } };
    expect((await post(request)).statusCode).toBe(400);
    expect((await viaToken(request)).statusCode).toBe(400);
    expect(op.input.safeParse({ name, ...request }).success).toBe(false);
  }
  expect(await auditRows()).toHaveLength(0);
  const input = op.input.parse({ name, ...policyOnly });
  const result = await asPlatform("withdraw a pending consent", () =>
    op.run(input as never, { actorAccountId: rootId, orgId: orgA } as never),
  );
  expect(result).toMatchObject({
    withdrawn: [],
    grant: { state: "approved" },
    cleanup: { fenced: true, epoch: "2", drain: "drained" },
  });
  expect((await post(policyOnly)).statusCode).toBe(409);
  const disabled = await inventory();
  const policy = k.app.get(StorageCleanupPolicy);
  const finish = policy.finishAliasWithdrawal.bind(policy);
  const intercepted = vi
    .spyOn(policy, "finishAliasWithdrawal")
    .mockImplementationOnce(async (p) => {
      await finish(p);
      throw new CleanupFenceError();
    });
  try {
    expect((await post({ ...disabled, keys: [key] })).statusCode).toBe(409);
    expect(intercepted).toHaveBeenCalledOnce();
    expect(await inventory()).toEqual(disabled);
    expect(await auditRows()).toHaveLength(1);
  } finally {
    intercepted.mockRestore();
  }
  const alias = await post({ ...disabled, keys: [key] });
  expect(alias.statusCode, alias.body).toBe(200);
  expect(alias.json()).toMatchObject({ withdrawn: [key], cleanup: { fenced: true, epoch: "3" } });
  expect((await post({ ...disabled, keys: [key] })).statusCode).toBe(409);
  expect((await post({ revision, generation: 1 })).statusCode).toBe(200);
  await grant();
  await asPlatform("restore the independently revoked key before a new approval", () =>
    k.app.get(ExtensionRevisionGrants).restoreKeys({ plugin: name, ...revision }, [key], null, {
      generation: 2,
      disabledKeys: [key],
    }),
  );
  await seed(2, "enabled", "10");
  const live = await inventory();
  expect((await post({ revision, generation: 2 })).statusCode).toBe(200);
  const historical = await inventory();
  expect(historical.cleanup).toMatchObject({ state: "whole", epoch: "10" });
  await missingPreconditions(historical, { keys: [key] });
  expect((await post({ ...live, keys: [key] })).statusCode).toBe(409);
  const pat = await k.app.get(ApiTokenService).createPersonal(rootId, { name: "historical" });
  const payload = { ...historical, keys: [key], reason: "close original alias" };
  const response = await k.http.inject({
    method: "POST",
    url,
    payload,
    headers: { authorization: `Bearer ${pat.token}` },
  });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json()).toMatchObject({
    grant: { state: "revoked", generation: 2 },
    withdrawn: [],
    cleanup: { fenced: true, epoch: "11", drain: "drained" },
  });
  expect((await post(payload)).statusCode).toBe(409);
  await grant();
  await seed(3, "enabled", "20", null);
  const publicPolicy = await inventory();
  expect((await post(payload)).statusCode).toBe(409);
  const withdrawn = await post({ ...publicPolicy, cleanupOnly: true });
  expect(withdrawn.statusCode, withdrawn.body).toBe(200);
  expect(withdrawn.json()).toMatchObject({
    grant: { state: "approved", generation: 3 },
    withdrawn: [],
    cleanup: { epoch: "21", fenced: true },
  });
  await seed(3, "enabled", "22");
  const bound = await inventory();
  expect((await post({ ...bound, keys: [key, "permissions.kv"] })).statusCode).toBe(409);
  const removed = await post({ ...bound, keys: [key] });
  expect(removed.statusCode, removed.body).toBe(200);
  expect(removed.json()).toMatchObject({
    grant: { state: "partially_revoked", generation: 3 },
    withdrawn: [key],
    cleanup: { epoch: "23", fenced: true },
  });
  const rows = await auditRows();
  expect(rows).toHaveLength(5);
  expect(rows).toContainEqual(
    expect.objectContaining({
      actor_account_id: rootId,
      actor_token_id: expect.any(String),
      detail: expect.objectContaining({
        reason: payload.reason,
        oldEpoch: "10",
        generation: 2,
        mode: "historical",
      }),
    }),
  );
});
