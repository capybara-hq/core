import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CatalogScopeService } from "../../src/catalog/catalog-scope.service.js";
import type { KernelConfig } from "../../src/config/schema.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { ExtensionAdminOps } from "../../src/extensions/admin-ops.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import { ExtensionInstalls } from "../../src/extensions/installs.js";
import { IsolationStatusReader } from "../../src/extensions/isolated/status.js";
import { ExtensionPermissions } from "../../src/extensions/permissions.service.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { asPlatform } from "../../src/infra/database/org-scope.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { PLATFORM_EXCLUSIONS } from "../../src/platform/exclusions.js";
import { PlatformOperations } from "../../src/platform/registry.js";
import { accountsFor } from "../helpers/identity.js";
import { approveBody, approveUrl, reviewUrl } from "../helpers/permissions.js";
import { pluginTgz } from "../helpers/plugin-packages.js";
import {
  createOrg,
  PW,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
  waitFor,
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

const tgz = (name: string, version = "1.0.0") =>
  pluginTgz({
    manifest: { name, version },
    packageName: `@acme/plugin-${name}`,
    extension: {
      entry: "export default {}",
      manifest: {
        permissions: {
          network: [{ value: "api.example.com", purpose }],
          kv: { purpose: { zh: "缓存", en: "Caches" } },
        },
      } as never,
    },
  });

/** Stores and installs an extension directly (no catalog item). */
async function installed(name: string, version = "1.0.0") {
  const bytes = await tgz(name, version);
  const review = await asPlatform("store the package", () =>
    k.app.get(ExtensionInstalls).ingest(null, bytes, { source: "file", ref: `${name}-${version}` }),
  );
  await asPlatform("install it", () =>
    k.app.get(ExtensionAdminOps).install(name, review.sha256, null),
  );
  return { bytes, sha256: review.sha256, sha512: sha512(bytes) };
}

const getReview = async (name: string) => {
  const res = await admin({ method: "GET", url: reviewUrl(name) });
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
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

describe("review and approve", () => {
  it("reviews the installed revision and hands the Platform tool off to the confirm page", async () => {
    const { sha512: digest } = await installed("pr-review");
    const view = await getReview("pr-review");
    expect(view).toMatchObject({
      plugin: "pr-review",
      revision: { version: "1.0.0", sha512: digest },
      review: { consent: { kind: "review" }, acknowledge: ["server"] },
      confirmUrl: "/admin/plugins/extensions/pr-review/permissions",
    });
    expect(view.review.hash).toMatch(/^review:v1:[0-9a-f]{64}$/);
    const op = k.app.get(PlatformOperations).get("extensions.permission-review");
    expect(op?.handoff?.({ name: "pr-review" } as never, view, {} as never)).toMatchObject({
      kind: "handoff",
      target: { type: "link", url: "/admin/plugins/extensions/pr-review/permissions" },
    });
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

  it("records the grant and the legacy snapshot; without the acknowledgement only the snapshot", async () => {
    await installed("pr-approve");
    const view = await getReview("pr-approve");
    const { fullAccessAcknowledgement: _, ...withoutAck } = approveBody(view);
    const first = await admin({
      method: "POST",
      url: approveUrl("pr-approve"),
      payload: withoutAck,
    });
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toMatchObject({
      grant: { status: "skipped", reason: expect.stringContaining("acknowledged review") },
    });
    expect(
      await db
        .selectFrom("extension_permission_snapshots")
        .select("plugin")
        .where("plugin", "=", "pr-approve")
        .execute(),
    ).toHaveLength(1);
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
    expect(await entryOf()).toMatchObject({
      status: "granted",
      revision: { version: "1.0.0", sha512: digest },
      grant: { state: "approved", realms: { server: ["host.no-isolation"] }, withdrawn: [] },
    });
    // each replica records where it would run it after its convergence (1.3b's shadow placements)
    await waitFor(
      async () => ((await entryOf())?.executions ?? []).length > 0,
      20_000,
      "the replica's shadow placement",
    );
    const revoke = (payload: Record<string, unknown>) =>
      admin({
        method: "POST",
        url: "/api/v1/admin/extension-permissions/pr-revoke/revoke",
        payload,
      });
    const revision = { version: "1.0.0", sha512: digest };
    const unknown = await revoke({ revision, keys: ["permissions.secrets"] });
    expect(unknown.statusCode, unknown.body).toBe(409);
    expect(unknown.json()).toMatchObject({ error: { code: "extension.permission_keys_unknown" } });
    const partial = await revoke({ revision, keys: ["permissions.kv"], reason: "not needed" });
    expect(partial.statusCode, partial.body).toBe(200);
    expect(partial.json()).toMatchObject({
      grant: { state: "partially_revoked", withdrawn: ["permissions.kv"] },
      withdrawn: ["permissions.kv"],
    });
    expect(await entryOf()).toMatchObject({
      status: "partially_revoked",
      grant: { withdrawn: ["permissions.kv"] },
    });
    const whole = await revoke({ revision });
    expect(whole.json()).toMatchObject({ grant: { state: "revoked", serving: [] } });
    const again = await revoke({ revision });
    expect(again.statusCode, again.body).toBe(404);
    expect(again.json()).toMatchObject({ error: { code: "extension.permission_grant_not_found" } });
  });
});

describe("isolation status", () => {
  it("is only not_configured without the supervisor, and probes nothing", async () => {
    const res = await admin({ method: "GET", url: "/api/v1/admin/extension-isolation" });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ state: "not_configured" });
    expect(k.app.get(ExtensionHost).isolationRecord().probe).toBeUndefined();
    // the replica still records its shadow placements, as not configured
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
      shadow: "[]",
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
          shadow: JSON.stringify([
            { plugin: "iso-p", version: "1.0.0", would: "unavailable", host: "failing" },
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
    expect(status.replicas.map((r) => [r.replicaId, r.state, r.failedCheck])).toEqual(
      [
        [a, "available", null],
        [b, "failing", "image"],
      ].sort((x, y) => String(x[0]).localeCompare(String(y[0]))),
    );
    expect(status.paused).toEqual([{ plugin: "iso-p", version: "1.0.0", replicas: [b] }]);
    await db.deleteFrom("extension_replica_isolation").where("replica_id", "=", b).execute();
    expect(await reader.deployment()).toBe("available");
    await db
      .deleteFrom("extension_replica_isolation")
      .where("replica_id", "in", [a, stale])
      .execute();
  });
});

describe("catalog: the org disclosure and the scope edit", () => {
  let itemId: string;

  beforeAll(async () => {
    const prepared = await admin({
      method: "POST",
      url: "/api/v1/admin/catalog/import/file",
      headers: { "content-type": "application/octet-stream" },
      payload: Buffer.from(await tgz("pr-catalog")),
    });
    expect(prepared.statusCode, prepared.body).toBe(200);
    const { stagingId, review } = prepared.json();
    const confirmed = await admin({
      method: "POST",
      url: `/api/v1/admin/catalog/imports/${stagingId}/confirm`,
      payload: {
        reviewHash: review.reviewHash,
        scope: "named",
        orgs: [orgA],
        fullAccessAcknowledgement: {
          reviewHash: review.extension.revision.hash,
          realms: review.extension.revision.acknowledge,
        },
      },
    });
    expect(confirmed.statusCode, confirmed.body).toBe(201);
    expect(confirmed.json()).toMatchObject({ grant: { status: "granted" } });
    itemId = confirmed.json().item.id;
  });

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
});
