import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SDK_VERSION } from "@capybara-hq/plugin-sdk";
import {
  type FakeNpmRegistry,
  fakeExtensionEntry,
  startFakeNpmRegistry,
  startTestPostgres,
  startTestRedis,
  startTestS3,
  type TestContainer,
  type TestS3,
} from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PlatformComponents } from "../../src/catalog/platform-components.js";
import { type PluginConfirmResult, PluginImport } from "../../src/catalog/plugin-import.js";
import { PlatformPluginUpdater } from "../../src/catalog/plugin-upgrade.js";
import type { KernelConfig } from "../../src/config/schema.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { ExtensionAdminOps } from "../../src/extensions/admin-ops.js";
import { mayPrewarmInstall } from "../../src/extensions/approved-permissions.js";
import { ExtensionDbLogins } from "../../src/extensions/db-logins.js";
import { executionDecision } from "../../src/extensions/execution-realm.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import { InstallAttempts } from "../../src/extensions/install-attempts.js";
import { ExtensionInstalls } from "../../src/extensions/installs.js";
import { IsolationStatusReader } from "../../src/extensions/isolated/status.js";
import { PluginInstallLock } from "../../src/extensions/locks.js";
import { permissionSetOfPackage, readExtensionPackage } from "../../src/extensions/package.js";
import { permissionKeys } from "../../src/extensions/permission-set.js";
import { ExtensionPermissions } from "../../src/extensions/permissions.service.js";
import { grantPurposeRows } from "../../src/extensions/review-hash.js";
import { ExtensionRevisionApprovals } from "../../src/extensions/revision-approvals.js";
import {
  type ExecutionRealm,
  ExtensionRevisionGrants,
  type PublisherIdentity,
  type RevisionIdentity,
} from "../../src/extensions/revision-grants.js";
import { RevisionReviews } from "../../src/extensions/revision-review.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { asPlatform } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { PlatformOperations } from "../../src/platform/registry.js";
import { accountsFor } from "../helpers/identity.js";
import { fixturePublisherProof, pluginTgz } from "../helpers/plugin-packages.js";
import {
  createOrg,
  PW,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";
import { skillPlugin } from "./packages.js";

/**
 * Review, upgrade and provenance (extension permission model plan tasks 1.3a and 1.3d): the
 * catalog prepare binds the revision's permission review, a person's confirm records its grant
 * when full-access confirmation names every required realm and binds it to the review hash.
 * Continuity carries the approved grant's
 * authority, and the install's approved / candidate revision follows the deployment.
 */

const purpose = { zh: "调用接口", en: "Calls the API" };
const MAX_BYTES = 4 * 1024 * 1024;

let pgc: TestContainer;
let rd: TestContainer;
let s3: TestS3;
let reg: FakeNpmRegistry;
let db: KernelSchemaDb;
let destroyDb: () => Promise<void>;
let pluginsDir: string;
let k: TestKernel;
let admin: Req;
let adminId: string;

const tgz = (name: string, version: string, hosts = ["api.example.com"]) =>
  pluginTgz({
    manifest: { name, version },
    packageName: `@acme/plugin-${name}`,
    extension: {
      entry: "export default {}",
      manifest: {
        permissions: { network: hosts.map((value) => ({ value, purpose })) },
      } as never,
    },
  });

/** A revision with a permission that has no purpose: its review is blocked. */
const tgzBlocked = (name: string, version: string) =>
  pluginTgz({
    manifest: { name, version },
    packageName: `@acme/plugin-${name}`,
    extension: {
      purposes: false,
      entry: "export default {}",
      manifest: {
        permissions: {
          network: [{ value: "api.example.com", purpose }],
          secrets: true,
        },
      } as never,
    },
  });

const sha512 = (bytes: Uint8Array) => createHash("sha512").update(bytes).digest("hex");

interface PermissionReview {
  revision: RevisionIdentity;
  hash: string;
  consent: { kind: string; reason?: string; generation?: number };
  acknowledge: ExecutionRealm[];
  blocked?: string;
  display: { execution: { realms: Record<string, string[]> } };
}

async function prepare(bytes: Uint8Array) {
  const res = await admin({
    method: "POST",
    url: "/api/v1/admin/catalog/import/file",
    headers: { "content-type": "application/octet-stream" },
    payload: Buffer.from(bytes),
  });
  expect(res.statusCode, res.body).toBe(200);
  const body = res.json() as {
    stagingId: string;
    review: { reviewHash: string; extension: { revision: PermissionReview } };
  };
  return {
    stagingId: body.stagingId,
    review: body.review,
    permission: body.review.extension.revision,
  };
}

async function reopen(stagingId: string, orgId?: string) {
  const res = await admin({
    method: "GET",
    url: `/api/v1/admin/catalog/imports/${stagingId}${orgId ? `?scope=named&orgs=${orgId}` : ""}`,
  });
  expect(res.statusCode, res.body).toBe(200);
  const { review } = res.json() as {
    review: { reviewHash: string; extension: { revision: PermissionReview } };
  };
  return { stagingId, review, permission: review.extension.revision };
}

const confirm = (stagingId: string, body: Record<string, unknown>) =>
  admin({
    method: "POST",
    url: `/api/v1/admin/catalog/imports/${stagingId}/confirm`,
    payload: body,
  });

const grantRows = (plugin: string) =>
  db
    .selectFrom("extension_revision_grants")
    .selectAll()
    .where("plugin", "=", plugin)
    .orderBy("version")
    .orderBy("generation")
    .execute();

const installRow = (plugin: string) =>
  db
    .selectFrom("extension_installs")
    .select(["version", "approved_version", "approved_generation", "candidate_version"])
    .where("name", "=", plugin)
    .executeTakeFirstOrThrow();

// This test kernel auto-approves installs for other fixtures. Keep the real review and
// promotion paths, but exclude the development-only background writer for this plugin.
function suppressBackgroundAutoGrant(plugin: string) {
  const host = k.app.get(ExtensionHost);
  const autoGrantInstall = (
    host as unknown as { autoGrantInstall(name: string): Promise<void> }
  ).autoGrantInstall.bind(host);
  return vi
    .spyOn(host as unknown as { autoGrantInstall(name: string): Promise<void> }, "autoGrantInstall")
    .mockImplementation((name) => (name === plugin ? Promise.resolve() : autoGrantInstall(name)));
}

async function autoPromoteInstalledUpdate(plugin: string, version: string): Promise<void> {
  const approvals = k.app.get(ExtensionRevisionApprovals);
  await asPlatform("auto-grant the installed update before its review is confirmed", async () => {
    const current = await approvals.installedRevision(plugin);
    if (current === undefined) throw new Error("Expected the update's installed revision");
    expect(current.revision.version).toBe(version);
    await k.app.get(RevisionReviews).autoGrant({
      revision: current.revision,
      pkg: { section: current.section },
      set: current.set,
      approvalScope: current.approvalScope,
    });
    await approvals.promoteIfCurrent(current.revision);
    expect(await installRow(plugin)).toMatchObject({ approved_version: version });
    expect(await k.app.get(ExtensionRevisionGrants).live(current.revision)).toMatchObject({
      source: "auto",
      publisherEvidence: "none",
    });
  });
}

beforeAll(async () => {
  [pgc, rd, s3] = await Promise.all([startTestPostgres(), startTestRedis(), startTestS3()]);
  await migrate(pgc.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  const raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  destroyDb = () => raw.destroy();
  pluginsDir = await mkdtemp(join(tmpdir(), "kernel-revision-review-"));
  reg = await startFakeNpmRegistry({
    packages: await Promise.all(
      ["1.0.0", "1.1.0"].map(async (version) => ({
        name: "@acme/plugin-rr-http",
        version,
        tgz: await tgz("rr-http", version),
      })),
    ),
  });
  const config: KernelConfig = runConfig(
    { pg: pgc.url, redis: rd.url },
    {
      roles: ["api", "worker"],
      extensionHost: { dir: pluginsDir },
      packages: { maxBytes: MAX_BYTES, npmRegistry: reg.url },
      // object storage for a declarative plugin's skills
      extensions: [fakeExtensionEntry("fake-object-store")],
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
    },
  );
  k = await startKernel(config, { env: {} });
  adminId = (
    await accountsFor(db).createLocal({
      login: "root",
      password: PW,
      displayName: "R",
      superAdmin: true,
    })
  ).id;
  admin = await session(k, "root");
});

afterAll(async () => {
  await k?.close();
  await destroyDb?.();
  if (pluginsDir) await rm(pluginsDir, { recursive: true, force: true });
  await reg?.stop();
  await Promise.all([pgc?.stop(), rd?.stop(), s3?.stop()]);
});

describe("prepare binds the permission review", () => {
  it("shows the revision, its realms and the re-consent it needs", async () => {
    const bytes = await tgz("rr-prep", "1.0.0");
    const { permission } = await prepare(bytes);
    expect(permission.revision).toEqual({
      plugin: "rr-prep",
      version: "1.0.0",
      sha512: sha512(bytes),
    });
    expect(permission.hash).toMatch(/^review:v1:[0-9a-f]{64}$/);
    // the test host runs without isolation: host.no-isolation forces server full access
    expect(permission.display.execution.realms).toEqual({ server: ["host.no-isolation"] });
    expect(permission.consent).toEqual({
      kind: "review",
      reason: "there is no approved revision to continue",
    });
    expect(permission.acknowledge).toEqual(["server"]);
    expect(permission.blocked).toBeUndefined();
  });
});

describe("confirm and the full-access acknowledgement (1.3d)", () => {
  it("refuses an acknowledgement for another hash, a missing or an extra realm, writing nothing", async () => {
    const { stagingId, review, permission } = await prepare(await tgz("rr-ack", "1.0.0"));
    for (const [ack, why] of [
      [{ reviewHash: `review:v1:${"0".repeat(64)}`, realms: ["server"] }, "another review"],
      [{ reviewHash: permission.hash, realms: [] }, "not acknowledged"],
      [{ reviewHash: permission.hash, realms: ["server", "device"] }, "needs no full-access"],
    ] as const) {
      const res = await confirm(stagingId, {
        reviewHash: review.reviewHash,
        fullAccessAcknowledgement: ack,
      });
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json()).toMatchObject({
        error: { code: "plugin.full_access_ack_invalid", message: expect.stringContaining(why) },
      });
    }
    expect(await grantRows("rr-ack")).toEqual([]);
    // the staging is untouched: a confirm with the right acknowledgement still works
    const ok = await confirm(stagingId, {
      reviewHash: review.reviewHash,
      fullAccessAcknowledgement: { reviewHash: permission.hash, realms: ["server"] },
    });
    expect(ok.statusCode, ok.body).toBe(201);
  });

  it("refuses a missing acknowledgement without consuming staging or writing the catalog", async () => {
    const { stagingId, review, permission } = await prepare(await tgz("rr-noack", "1.0.0"));
    const res = await confirm(stagingId, { reviewHash: review.reviewHash });
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ error: { code: "plugin.full_access_ack_invalid" } });
    expect(await grantRows("rr-noack")).toEqual([]);
    expect(
      await db.selectFrom("catalog_items").select("id").where("name", "=", "rr-noack").execute(),
    ).toEqual([]);
    expect(
      await db
        .selectFrom("extension_installs")
        .select("name")
        .where("name", "=", "rr-noack")
        .execute(),
    ).toEqual([]);

    const retried = await confirm(stagingId, {
      reviewHash: review.reviewHash,
      fullAccessAcknowledgement: { reviewHash: permission.hash, realms: permission.acknowledge },
    });
    expect(retried.statusCode, retried.body).toBe(201);
  });

  it("does not expose bootstrap candidate confirmation through the import endpoint", async () => {
    const candidate = await asPlatform("stage a bootstrap candidate", async () =>
      k.app.get(PluginImport).prepare(null, await tgz("rr-bootstrap", "1.0.0"), {
        kind: "bootstrap",
        ref: "bootstrap:rr-bootstrap@1.0.0",
      }),
    );
    const res = await confirm(candidate.stagingId, { reviewHash: candidate.review.reviewHash });
    expect(res.statusCode, res.body).toBe(404);
    expect(res.json()).toMatchObject({ error: { code: "plugin.staging_not_found" } });
    expect(await grantRows("rr-bootstrap")).toEqual([]);
  });

  it("with it records a review grant bound to the chosen scope, then approves the deployed revision", async () => {
    const bytes = await tgz("rr-grant", "1.0.0");
    const initial = await prepare(bytes);
    const scoped = await admin({
      method: "GET",
      url: `/api/v1/admin/catalog/imports/${initial.stagingId}?scope=all`,
    });
    expect(scoped.statusCode, scoped.body).toBe(200);
    const { stagingId } = initial;
    const { review } = scoped.json();
    const permission = review.extension.revision;
    // the confirm's grant asks for the extension's login itself, not only the
    // legacy approval beside it
    const logins = k.app.get(ExtensionDbLogins);
    const desireOnGrant = logins.desireOnGrant.bind(logins);
    const callers: string[] = [];
    const spy = vi.spyOn(logins, "desireOnGrant").mockImplementation(async (name) => {
      callers.push(new Error().stack ?? "");
      return desireOnGrant(name);
    });
    let res: Awaited<ReturnType<typeof confirm>>;
    try {
      res = await confirm(stagingId, {
        reviewHash: review.reviewHash,
        scope: "all",
        fullAccessAcknowledgement: { reviewHash: permission.hash, realms: ["server"] },
      });
    } finally {
      spy.mockRestore();
    }
    expect(callers.some((stack) => stack.includes("src/extensions/revision-review.ts"))).toBe(true);
    expect(
      await db
        .selectFrom("extension_db_logins")
        .select("desired")
        .where("name", "=", "rr-grant")
        .executeTakeFirst(),
    ).toEqual({ desired: "active" });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json()).toMatchObject({ grant: { status: "granted", generation: 1 } });
    const [grant] = await grantRows("rr-grant");
    expect(grant).toMatchObject({
      version: "1.0.0",
      sha512: sha512(bytes),
      source: "review",
      authority: "super_admin",
      approval_scope: "all",
      approved_by: adminId,
      publisher_evidence: "none",
      realms: { server: ["host.no-isolation"] },
      state: "approved",
    });
    expect(grant?.keys).toEqual([
      "execution.full-access:server",
      "permissions.network:api.example.com",
    ]);
    expect(grant?.review_hash).toBe(permission.hash);
    expect(grant?.review_hash).not.toBe(initial.permission.hash);
    const audits = await db
      .selectFrom("audit_events")
      .select(["action", "detail"])
      .where("target", "=", "rr-grant")
      .where("action", "=", "extension.revision_granted")
      .execute();
    expect(audits).toHaveLength(1);
    expect(audits[0]?.detail).toMatchObject({
      acknowledged: ["server"],
      acknowledgedReviewHash: permission.hash,
      preparedReviewHash: permission.hash,
      reviewHash: grant?.review_hash,
      authority: "super_admin",
    });
    expect(await installRow("rr-grant")).toMatchObject({
      approved_version: "1.0.0",
      approved_generation: 1,
      candidate_version: null,
    });
    const decision = (await k.app.get(ExtensionRevisionApprovals).decisions()).find(
      (d) => d.revision.plugin === "rr-grant",
    );
    expect(decision).toMatchObject({ status: "granted", wouldServe: true });
  });

  it("records an operator grant when the CLI confirms its import review", async () => {
    const name = "rr-cli-import";
    const bytes = await tgz(name, "1.0.0");
    const importer = k.app.get(PluginImport);
    const prepared = await asPlatform("prepare the operator's import", () =>
      importer.prepare(null, bytes, { kind: "file", ref: "cli" }, { operator: true }),
    );
    const revision = prepared.review.extension?.revision;
    expect(revision?.display.authority).toBe("operator");
    if (!revision) throw new Error("The fixture has an extension");
    const body = {
      reviewHash: prepared.review.reviewHash,
      fullAccessAcknowledgement: { reviewHash: revision.hash, realms: revision.acknowledge },
    };
    await expect(
      asPlatform("refuse an implicit operator import", () =>
        importer.confirm(null, prepared.stagingId, body),
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(await grantRows(name)).toEqual([]);
    const confirmed = await asPlatform("confirm the operator's import", () =>
      importer.confirm(null, prepared.stagingId, body, { operator: true }),
    );
    expect(confirmed.grant).toMatchObject({ status: "granted" });
    expect(await grantRows(name)).toEqual([
      expect.objectContaining({ source: "operator_cli", authority: "operator", approved_by: null }),
    ]);
  });

  it("re-consents an upgrade whose publisher is not verified", async () => {
    await prepareAndGrant("rr-up", "1.0.0");
    const { stagingId, review, permission } = await prepare(await tgz("rr-up", "1.1.0"));
    expect(permission.consent).toEqual({
      kind: "review",
      reason: "continuity needs the same verified publisher",
    });
    const res = await confirm(stagingId, {
      reviewHash: review.reviewHash,
      fullAccessAcknowledgement: { reviewHash: permission.hash, realms: ["server"] },
    });
    expect(res.json()).toMatchObject({ grant: { status: "granted" } });
    expect(await installRow("rr-up")).toMatchObject({ approved_version: "1.1.0" });
  });

  it("takes the acknowledgement on the import-and-update route too", async () => {
    await prepareAndGrant("rr-upd", "1.0.0");
    const { stagingId, review, permission } = await prepare(await tgz("rr-upd", "1.1.0"));
    const preview = await admin({
      method: "GET",
      url: `/api/v1/admin/catalog/imports/${stagingId}/update-preview`,
    });
    expect(preview.statusCode, preview.body).toBe(200);
    const update = (ack?: Record<string, unknown>) =>
      admin({
        method: "POST",
        url: `/api/v1/admin/catalog/imports/${stagingId}/update`,
        payload: {
          reviewHash: review.reviewHash,
          diffHash: preview.json().diffHash,
          fullAccessAcknowledgement: ack,
        },
      });
    for (const ack of [
      undefined,
      { reviewHash: permission.hash, realms: [] },
      { reviewHash: `review:v1:${"0".repeat(64)}`, realms: ["server"] },
    ]) {
      const refused = await update(ack);
      expect(refused.statusCode, refused.body).toBe(409);
      expect(refused.json()).toMatchObject({ error: { code: "plugin.full_access_ack_invalid" } });
    }
    expect(await installRow("rr-upd")).toMatchObject({ version: "1.0.0" });
    expect((await grantRows("rr-upd")).map((g) => g.version)).toEqual(["1.0.0"]);
    const done = await update({ reviewHash: permission.hash, realms: ["server"] });
    expect(done.statusCode, done.body).toBe(201);
    expect((await grantRows("rr-upd")).map((g) => [g.version, g.source])).toEqual([
      ["1.0.0", "review"],
      ["1.1.0", "review"],
    ]);
    expect(await installRow("rr-upd")).toMatchObject({ approved_version: "1.1.0" });
  });

  it("rechecks the reviewed import's grant under the upgrade install lock", async () => {
    const name = "rr-import-upgrade-race";
    await prepareAndGrant(name, "1.0.0");
    const { stagingId, review, permission } = await prepare(await tgz(name, "1.1.0"));
    const preview = await admin({
      method: "GET",
      url: `/api/v1/admin/catalog/imports/${stagingId}/update-preview`,
    });
    expect(preview.statusCode, preview.body).toBe(200);

    const components = k.app.get(PlatformComponents);
    const prepareSync = components.prepareSync.bind(components);
    const spy = vi.spyOn(components, "prepareSync").mockImplementationOnce(async (...args) => {
      const prepared = await prepareSync(...args);
      await k.app.get(ExtensionRevisionGrants).revoke(permission.revision, null);
      return prepared;
    });
    try {
      const result = await admin({
        method: "POST",
        url: `/api/v1/admin/catalog/imports/${stagingId}/update`,
        payload: {
          reviewHash: review.reviewHash,
          diffHash: preview.json().diffHash,
          fullAccessAcknowledgement: {
            reviewHash: permission.hash,
            realms: permission.acknowledge,
          },
        },
      });
      expect(result.statusCode, result.body).toBe(409);
      expect(result.json().error).toMatchObject({
        code: "plugin.imported_not_updated",
        details: [expect.objectContaining({ code: "plugin.full_access_ack_invalid" })],
      });
      expect(await installRow(name)).toMatchObject({ version: "1.0.0" });
      const failure = await asPlatform("read the refused import upgrade audit", () =>
        db
          .selectFrom("audit_events")
          .select("detail")
          .where("detail", "is not", null)
          .where(sql<string>`detail->>'name'`, "=", name)
          .where("action", "=", "plugin.platform_update_failed")
          .executeTakeFirstOrThrow(),
      );
      expect(failure.detail).toMatchObject({ step: "extension", rolledBack: true });
    } finally {
      spy.mockRestore();
    }
  });

  it.each(["abort", "erased", "other", "failure", "scope", "success", "capacity"] as const)(
    "frozen catalog %s binds browser confirmation to publication",
    async (mode) => {
      const name = `rr-frozen-${mode}`;
      await prepareAndGrant(name, "1.1.0");
      const entry = "./dist/client/client.mjs";
      const code = "export default {}";
      const sri = `sha384-${createHash("sha384").update(code).digest("base64")}`;
      const target = await prepare(
        await pluginTgz({
          manifest: { name, version: "1.0.0" },
          packageName: `@acme/plugin-${name}`,
          extension: {
            manifest: { permissions: { client: true } },
            section: {
              client: { entry, realm: "inPage", apiVersion: 1, integrity: { [entry]: sri } },
            },
          },
          files: { [entry.slice(2)]: code },
        }),
      );
      let itemId: string;
      if (mode === "scope") {
        const imported = await confirm(target.stagingId, {
          reviewHash: target.review.reviewHash,
          fullAccessAcknowledgement: {
            reviewHash: target.permission.hash,
            realms: target.permission.acknowledge,
          },
        });
        expect(imported.statusCode, imported.body).toBe(201);
        itemId = imported.json().item.id;
        await db
          .updateTable("extension_revision_grants")
          .set({ approval_scope: "optional" })
          .where("plugin", "=", name)
          .where("version", "=", "1.0.0")
          .execute();
        await db
          .updateTable("catalog_items")
          .set({ scope: "all" })
          .where("id", "=", itemId)
          .execute();
      } else itemId = (await confirmWithoutPerson(target)).item.id;
      const before = await grantRows(name);
      const store = k.app.get(InstallAttempts);
      // Model a configured writer without serving replicas. The dual test exercises membership.
      const profile = vi
        .spyOn(k.app.get(IsolationStatusReader), "reviewProfile")
        .mockResolvedValue("available");
      const members = vi
        .spyOn(store as unknown as { live(plugin: string): Promise<never[]> }, "live")
        .mockResolvedValue([]);
      const ops = k.app.get(ExtensionAdminOps);
      const install = ops.install.bind(ops);
      const freezing = vi.spyOn(store, "freeze");
      if (mode === "capacity")
        freezing.mockImplementationOnce(async (permit) => {
          await store.abort(name, permit.attemptId, {
            replicaId: "test-replica",
            missingWarmTargets: 2,
          });
          return false;
        });
      let warmAfterErasure: boolean | undefined;
      const different =
        mode === "other"
          ? (
              await accountsFor(db).createLocal({
                login: "other-reviewer",
                password: PW,
                displayName: "Other reviewer",
                superAdmin: true,
              })
            ).id
          : undefined;
      let deferred = false;
      let previous: typeof before | undefined;
      const stage = vi.spyOn(ops, "install").mockImplementationOnce(async (...args) => {
        const result = await install(...args);
        previous = await grantRows(name);
        const attempt = await db
          .selectFrom("extension_install_attempts")
          .selectAll()
          .where("plugin", "=", name)
          .executeTakeFirstOrThrow();
        deferred = attempt.phase === "freezing";
        if (mode === "abort") await store.abort(name, attempt.id);
        if (mode === "erased" || mode === "other") {
          // Model the attribution clear performed by the account erasure batch, or a
          // different reviewer. Keep the calling account active to isolate the attempt check.
          await db
            .updateTable("extension_install_attempts")
            .set({ reviewer: different ?? null })
            .where("id", "=", attempt.id)
            .execute();
          const permit = freezing.mock.calls.at(-1)?.[0];
          if (!permit) throw new Error("Missing frozen permit");
          warmAfterErasure = await mayPrewarmInstall(db, permit);
        }
        return result;
      });
      const platform = k.app.get(PlatformComponents);
      const apply = platform.applySyncIn.bind(platform);
      let during: string | undefined;
      let promoted: string | null | undefined;
      const applying = vi.spyOn(platform, "applySyncIn").mockImplementationOnce(async (...args) => {
        during = (
          await k.app
            .get(KernelDb)
            .db.selectFrom("extension_install_attempts")
            .select("phase")
            .where("plugin", "=", name)
            .executeTakeFirstOrThrow()
        ).phase;
        promoted = (
          await k.app
            .get(KernelDb)
            .db.selectFrom("extension_installs")
            .select("approved_version")
            .where("name", "=", name)
            .executeTakeFirstOrThrow()
        ).approved_version;
        const synced = await apply(...args);
        if (mode === "failure" || mode === "scope")
          throw new Error("Reject catalog apply after grant promotion");
        return synced;
      });
      try {
        const preview = await previewTo(itemId, "1.0.0");
        const review = preview.extension.review;
        expect(review.acknowledge).toEqual(["browser"]);
        const result = await updateTo(itemId, "1.0.0", preview.diffHash, {
          reviewHash: review.hash,
          realms: review.acknowledge,
        });
        if (mode === "capacity") {
          expect(result.statusCode, result.body).toBe(409);
          expect(result.json().error).toMatchObject({
            code: "extension.cutover_blocked",
            details: [{ reason: "warm_capacity", missingWarmTargets: 2 }],
          });
          expect(await grantRows(name)).toEqual(before);
          expect((await installRow(name)).approved_version).toBe("1.1.0");
          expect(applying).not.toHaveBeenCalled();
          return;
        }
        expect(deferred, result.body).toBe(true);
        expect.soft(previous).toEqual(before);
        const noApply = mode === "abort" || mode === "erased" || mode === "other";
        if (mode === "erased") expect(warmAfterErasure).toBe(false);
        if (mode === "other") expect(warmAfterErasure).toBe(true);
        expect(promoted, result.body).toBe(noApply ? undefined : "1.0.0");
        expect(during, result.body).toBe(noApply ? undefined : "freezing");
        const attempt = await db
          .selectFrom("extension_install_attempts")
          .selectAll()
          .where("plugin", "=", name)
          .executeTakeFirstOrThrow();
        const catalog = await db
          .selectFrom("catalog_items")
          .select("platform_synced_version")
          .where("id", "=", itemId)
          .executeTakeFirstOrThrow();
        expect(attempt.reviewer).toBe(mode === "erased" ? null : (different ?? adminId));
        expect(attempt.review_hash).toBe(review.hash);
        expect(attempt.review_intent).toMatchObject({
          replaceScope: true,
          realms: { browser: expect.any(Array) },
        });
        expect(catalog.platform_synced_version).toBe(mode === "success" ? "1.0.0" : "1.1.0");
        if (mode === "success") {
          expect(result.statusCode, result.body).toBe(200);
          expect(result.json()).toMatchObject({ grant: { status: "granted" } });
          expect(attempt.phase).toBe("published");
          expect((await installRow(name)).approved_version).toBe("1.0.0");
          expect(await grantRows(name)).toHaveLength(2);
        } else {
          expect(result.statusCode).toBeGreaterThanOrEqual(400);
          expect(attempt.phase).toBe("aborted");
          const records = await db
            .selectFrom("audit_events")
            .select("detail")
            .where("action", "=", "extension.cutover_blocked")
            .where("target", "=", attempt.id)
            .execute();
          expect(records).toEqual([
            {
              detail: expect.objectContaining({
                reason: mode === "abort" ? "cancelled" : "publication",
                phase: "freezing",
              }),
            },
          ]);
          expect(await grantRows(name)).toEqual(before);
          expect((await installRow(name)).approved_version).toBe("1.1.0");
          if (mode === "scope") {
            expect(before[0]?.approval_scope).toBe("optional");
            return;
          }
          await expect(
            asPlatform("retry without acknowledgement", () =>
              ops.install(name, attempt.target_sha, null, undefined, { catalogItemId: itemId }),
            ),
          ).rejects.toMatchObject({ code: "extension.permission_review_stale" });
          expect(await installRow(name)).toMatchObject({
            version: "1.1.0",
            candidate_version: "1.0.0",
          });
        }
      } finally {
        freezing.mockRestore();
        applying.mockRestore();
        stage.mockRestore();
        members.mockRestore();
        profile.mockRestore();
      }
    },
  );

  it("takes the acknowledgement on the catalog item update: refused when wrong, granted in the update (#1512)", async () => {
    // 1.1.0 deployed and granted; 1.0.0 imported afterwards stays catalog-only with no grant
    await prepareAndGrant("rr-item", "1.1.0");
    const itemId = await catalogOnly("rr-item", "1.0.0");
    const preview = await admin({
      method: "POST",
      url: `/api/v1/admin/catalog/items/${itemId}/update/preview`,
      payload: { version: "1.0.0" },
    });
    expect(preview.statusCode, preview.body).toBe(200);
    const p = preview.json() as {
      diffHash: string;
      extension: { to: string; review: { hash: string; acknowledge: string[]; consent: unknown } };
    };
    // a rollback needs its own grant: a review with server full access to acknowledge
    expect(p.extension).toMatchObject({
      to: "1.0.0",
      review: {
        acknowledge: ["server"],
        consent: { kind: "review" },
        // the target's private endpoint aliases (none declared, none configured; #1536)
        privateEndpoints: { declared: [], undeclared: [] },
      },
    });
    const update = (fullAccessAcknowledgement?: Record<string, unknown>) =>
      admin({
        method: "PUT",
        url: `/api/v1/admin/catalog/items/${itemId}/update`,
        payload: { version: "1.0.0", diffHash: p.diffHash, fullAccessAcknowledgement },
      });
    for (const ack of [
      undefined,
      { reviewHash: p.extension.review.hash, realms: [] },
      { reviewHash: p.extension.review.hash, realms: ["server", "device"] },
      { reviewHash: `review:v1:${"0".repeat(64)}`, realms: ["server"] },
    ]) {
      const refused = await update(ack);
      expect(refused.statusCode, refused.body).toBe(409);
      expect(refused.json()).toMatchObject({ error: { code: "plugin.full_access_ack_invalid" } });
    }
    // nothing written: still on 1.1.0, and 1.0.0 has no grant
    expect(await installRow("rr-item")).toMatchObject({
      version: "1.1.0",
      approved_version: "1.1.0",
    });
    expect((await grantRows("rr-item")).map((g) => g.version)).toEqual(["1.1.0"]);
    // This in-process install can reconcile before the catalog transaction. Exercise
    // human approval alone here. rr-pub below explicitly drives the competing auto grant.
    const suppress = suppressBackgroundAutoGrant("rr-item");
    const done = await update({ reviewHash: p.extension.review.hash, realms: ["server"] }).finally(
      () => suppress.mockRestore(),
    );
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json()).toMatchObject({ version: "1.0.0", grant: { status: "granted" } });
    expect((await grantRows("rr-item")).map((g) => [g.version, g.source])).toEqual([
      ["1.0.0", "review"],
      ["1.1.0", "review"],
    ]);
    // as an approval on the confirm page: the installed revision now serves under its own grant
    const installed = await installRow("rr-item");
    expect(installed).toMatchObject({ version: "1.0.0", approved_version: "1.0.0" });
    expect(done.json().grant.generation).toBe(installed.approved_generation);
    expect(
      await db
        .selectFrom("extension_install_attempts")
        .select("id")
        .where("plugin", "=", "rr-item")
        .execute(),
    ).toEqual([]);
    const decision = (await k.app.get(ExtensionRevisionApprovals).decisions()).find(
      (d) => d.revision.plugin === "rr-item",
    );
    expect(decision).toMatchObject({ status: "granted" });
    // the grant and the platform update committed together
    const events = await db
      .selectFrom("audit_events")
      .select(["action", "detail"])
      .where("target", "in", ["rr-item", itemId])
      .where("action", "in", ["extension.revision_granted", "plugin.platform_updated"])
      .execute();
    const actions = events.map((a) => a.action);
    expect(
      events.filter((e) => e.action === "extension.revision_granted").map((e) => e.detail),
    ).toContainEqual(
      expect.objectContaining({
        version: "1.0.0",
        generation: installed.approved_generation,
        acknowledged: ["server"],
        acknowledgedReviewHash: p.extension.review.hash,
        authority: "super_admin",
      }),
    );
    expect(actions.filter((a) => a === "plugin.platform_updated")).toHaveLength(1);
    expect(actions.filter((a) => a === "extension.revision_granted")).toHaveLength(2);
  });

  it.each(["extension", "components"] as const)(
    "refuses an unacknowledged update when its covering grant is revoked at the %s step",
    async (step) => {
      const name = `rr-noack-${step}`;
      await prepareAndGrant(name, "1.1.0");
      const older = await prepare(await tgz(name, "1.0.0"));
      const kept = await confirm(older.stagingId, {
        reviewHash: older.review.reviewHash,
        fullAccessAcknowledgement: {
          reviewHash: older.permission.hash,
          realms: older.permission.acknowledge,
        },
      });
      expect(kept.statusCode, kept.body).toBe(201);
      const itemId = kept.json().item.id as string;
      const p = await previewTo(itemId, "1.0.0");
      expect(p.extension.review.acknowledge).toEqual([]);

      const revoke = () =>
        k.app.get(ExtensionRevisionGrants).revoke(older.permission.revision, null);
      const components = k.app.get(PlatformComponents);
      const prepareSync = components.prepareSync.bind(components);
      const ops = k.app.get(ExtensionAdminOps);
      const install = ops.install.bind(ops);
      const spy =
        step === "extension"
          ? vi.spyOn(components, "prepareSync").mockImplementationOnce(async (...args) => {
              const prepared = await prepareSync(...args);
              await revoke();
              return prepared;
            })
          : vi.spyOn(ops, "install").mockImplementationOnce(async (...args) => {
              const installed = await install(...args);
              await revoke();
              return installed;
            });
      try {
        const res = await admin({
          method: "PUT",
          url: `/api/v1/admin/catalog/items/${itemId}/update`,
          payload: { version: "1.0.0", diffHash: p.diffHash },
        });
        expect(res.statusCode, res.body).toBe(409);
        expect(res.json()).toMatchObject({ error: { code: "plugin.full_access_ack_invalid" } });
        expect(await installRow(name)).toMatchObject({ version: "1.1.0" });
        const item = await db
          .selectFrom("catalog_items")
          .select("platform_synced_version")
          .where("id", "=", itemId)
          .executeTakeFirstOrThrow();
        expect(item.platform_synced_version).toBe("1.1.0");
        const failure = await asPlatform("read the refused update audit", () =>
          db
            .selectFrom("audit_events")
            .select("detail")
            .where("target", "=", itemId)
            .where("action", "=", "plugin.platform_update_failed")
            .executeTakeFirstOrThrow(),
        );
        expect(failure.detail).toMatchObject({
          step,
          code: "plugin.full_access_ack_invalid",
          rolledBack: true,
        });
      } finally {
        spy.mockRestore();
      }
    },
  );

  it("reviews the package a `+sha256` re-import installs, not the original of its version (#1512)", async () => {
    await prepareAndGrant("rr-plus", "1.1.0");
    const itemId = await catalogOnly("rr-plus", "1.0.0", ["a.example.com"]);
    // the same version with other content: recorded as 1.0.0+sha256.<12>
    const plusBytes = await tgz("rr-plus", "1.0.0", ["b.example.com"]);
    const plus = await prepare(plusBytes);
    await confirmWithoutPerson(plus);
    const target = (
      await db
        .selectFrom("catalog_item_versions")
        .select("version")
        .where("item_id", "=", itemId)
        .where("version", "like", "1.0.0+%")
        .executeTakeFirstOrThrow()
    ).version;
    const p = await previewTo(itemId, target);
    // the review is the re-import's (its network host), acknowledged as shown
    expect(p.extension.review.acknowledge).toEqual(["server"]);
    const done = await updateTo(itemId, target, p.diffHash, {
      reviewHash: p.extension.review.hash,
      realms: ["server"],
    });
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json()).toMatchObject({ grant: { status: "granted" } });
    // the grant names the re-imported package, which the install runs
    const grants = await grantRows("rr-plus");
    expect(grants.map((g) => g.sha512)).toContain(sha512(plusBytes));
    expect(grants.find((g) => g.sha512 === sha512(plusBytes))?.keys).toContain(
      "permissions.network:b.example.com",
    );
  });

  it("records the publisher the update verified in the grant (#1512)", async () => {
    const officialTgz = (version: string) =>
      pluginTgz({
        manifest: { name: "rr-pub", version },
        packageName: "@capybara-hq/plugin-rr-pub",
        extension: {
          entry: "export default {}",
          manifest: {
            permissions: { network: [{ value: "api.example.com", purpose }] },
          } as never,
        },
      });
    const v11 = await officialTgz("1.1.0");
    const v10 = await officialTgz("1.0.0");
    const prepared = await prepare(v11);
    const confirmed = await confirm(prepared.stagingId, {
      reviewHash: prepared.review.reviewHash,
      fullAccessAcknowledgement: {
        reviewHash: prepared.permission.hash,
        realms: prepared.permission.acknowledge,
      },
    });
    expect(confirmed.statusCode, confirmed.body).toBe(201);
    const itemId = confirmed.json().item.id as string;
    const p10 = await prepare(v10);
    const c10 = await confirm(p10.stagingId, {
      reviewHash: p10.review.reviewHash,
      fullAccessAcknowledgement: {
        reviewHash: p10.permission.hash,
        realms: p10.permission.acknowledge,
      },
    });
    expect(c10.statusCode, c10.body).toBe(201);
    await db
      .deleteFrom("extension_revision_grants")
      .where("plugin", "=", "rr-pub")
      .where("version", "=", "1.0.0")
      .execute();
    const pkg = "@capybara-hq/plugin-rr-pub";
    const integrity = `sha512-${Buffer.from(sha512(v10), "hex").toString("base64")}`;
    // an official marketplace revision: the update verifies its publisher and writes the proof
    await db
      .updateTable("catalog_item_versions")
      .set({ source: "marketplace", source_ref: `official:${pkg}@1.0.0`, integrity })
      .where("item_id", "=", itemId)
      .where("version", "=", "1.0.0")
      .execute();
    await db
      .updateTable("catalog_items")
      .set({ marketplace_id: "official" })
      .where("id", "=", itemId)
      .execute();
    const updater = k.app.get(PlatformPluginUpdater);
    const proof = fixturePublisherProof({ name: pkg, version: "1.0.0", integrity });
    const spy = vi
      .spyOn(
        updater as unknown as { verifyStoredPublisher(): Promise<unknown> },
        "verifyStoredPublisher",
      )
      .mockResolvedValue(proof);
    const ops = k.app.get(ExtensionAdminOps);
    const install = ops.install.bind(ops);
    const reconcile = vi.spyOn(ops, "install").mockImplementationOnce(async (...args) => {
      const result = await install(...args);
      // Give the replica its turn after installation and before the human approval is recorded.
      await autoPromoteInstalledUpdate("rr-pub", "1.0.0");
      return result;
    });
    try {
      const p = await previewTo(itemId, "1.0.0");
      const done = await updateTo(itemId, "1.0.0", p.diffHash, {
        reviewHash: p.extension.review.hash,
        realms: p.extension.review.acknowledge,
      });
      expect(done.statusCode, done.body).toBe(200);
      const { approved_generation: generation } = await installRow("rr-pub");
      expect(done.json()).toMatchObject({ grant: { status: "granted", generation } });
      expect((await grantRows("rr-pub")).filter((g) => g.version === "1.0.0")).toMatchObject([
        { state: "retired", source: "auto", publisher_evidence: "none" },
        { generation, state: "approved", source: "review", publisher_evidence: "verified" },
      ]);
      // And the verified publisher proof is recorded on catalog_item_versions in commit().
      const storedVersion = await db
        .selectFrom("catalog_item_versions")
        .select("source_detail")
        .where("item_id", "=", itemId)
        .where("version", "=", "1.0.0")
        .executeTakeFirstOrThrow();
      expect(storedVersion.source_detail).toMatchObject({ publisherProof: proof });
    } finally {
      reconcile.mockRestore();
      spy.mockRestore();
    }
  });

  it("refuses an acknowledgement for a blocked target review, writing nothing (#1512)", async () => {
    await prepareAndGrant("rr-blk", "1.1.0");
    const older = await prepare(await tgzBlocked("rr-blk", "1.0.0"));
    expect(older.permission.blocked).toContain("missing purposes");
    const refusedImport = await confirm(older.stagingId, { reviewHash: older.review.reviewHash });
    expect(refusedImport.statusCode, refusedImport.body).toBe(409);
    expect(refusedImport.json().error.code).toBe("extension.permission_review_blocked");
    const { id: itemId } = await db
      .selectFrom("catalog_items")
      .select("id")
      .where("name", "=", "rr-blk")
      .executeTakeFirstOrThrow();
    const current = await db
      .selectFrom("catalog_item_versions")
      .selectAll()
      .where("item_id", "=", itemId)
      .where("version", "=", "1.1.0")
      .executeTakeFirstOrThrow();
    const staged = await db
      .selectFrom("plugin_import_staging")
      .select("manifest")
      .where("id", "=", older.stagingId)
      .executeTakeFirstOrThrow();
    const pkg = await db
      .selectFrom("extension_packages")
      .select("sha256")
      .where("name", "=", "rr-blk")
      .where("version", "=", "1.0.0")
      .executeTakeFirstOrThrow();
    // Seed a stored version imported before blocked extension reviews were refused.
    await db
      .insertInto("catalog_item_versions")
      .values({
        ...current,
        version: "1.0.0",
        manifest: JSON.stringify((staged.manifest as { manifest: unknown }).manifest),
        source_detail: JSON.stringify(current.source_detail),
        files: JSON.stringify(current.files),
        icons: JSON.stringify(current.icons),
        translation: JSON.stringify(current.translation),
        automation_templates: JSON.stringify(current.automation_templates),
        extension_sha256: pkg.sha256,
      })
      .execute();
    const p = await previewTo(itemId, "1.0.0");
    const refused = await updateTo(itemId, "1.0.0", p.diffHash, {
      reviewHash: p.extension.review.hash,
      realms: p.extension.review.acknowledge,
    });
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json()).toMatchObject({
      error: { code: "extension.permission_review_blocked" },
    });
    expect(await installRow("rr-blk")).toMatchObject({ version: "1.1.0" });
  });

  it("a review that goes stale after the extension step rolls the whole update back (#1512)", async () => {
    await prepareAndGrant("rr-late", "1.1.0");
    const itemId = await catalogOnly("rr-late", "1.0.0");
    const p = await previewTo(itemId, "1.0.0");
    // the approved revision's grant changes between the prepared approval and its write
    const permissions = k.app.get(ExtensionPermissions);
    const prepareApproval = permissions.prepareApproval.bind(permissions);
    const spy = vi.spyOn(permissions, "prepareApproval").mockImplementation(async (...args) => {
      const prepared = await prepareApproval(...args);
      await autoPromoteInstalledUpdate("rr-late", "1.0.0");
      const old = prepared.prepared.display.previous?.revision;
      expect(old?.version).toBe("1.1.0");
      if (old === undefined) throw new Error("Expected the previously approved revision");
      await k.app
        .get(ExtensionRevisionGrants)
        .revokeKeys(old, ["permissions.network:api.example.com"], null);
      return prepared;
    });
    let res: Awaited<ReturnType<typeof updateTo>>;
    try {
      res = await updateTo(itemId, "1.0.0", p.diffHash, {
        reviewHash: p.extension.review.hash,
        realms: ["server"],
      });
    } finally {
      spy.mockRestore();
    }
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ error: { code: "extension.permission_review_stale" } });
    // the extension is back on 1.1.0, the review recorded no grant of 1.0.0 and the platform did
    // not move (the host's load while 1.0.0 was installed may have granted it automatically: this
    // test deployment runs with autoApprove)
    expect(await installRow("rr-late")).toMatchObject({ version: "1.1.0" });
    expect(
      (await grantRows("rr-late")).filter((g) => g.source !== "auto").map((g) => g.version),
    ).toEqual(["1.1.0"]);
    const updated = await db
      .selectFrom("audit_events")
      .select("action")
      .where("target", "=", itemId)
      .where("action", "=", "plugin.platform_updated")
      .execute();
    expect(updated).toEqual([]);
  });

  it("rejects an update as stale when a third revision becomes approved after automatic promotion", async () => {
    const plugin = "rr-third-approved";
    const grants = k.app.get(ExtensionRevisionGrants);
    await prepareAndGrant(plugin, "0.9.0");
    const { approved: third } = await grants.installRevisions(plugin);
    if (third === undefined) throw new Error("Expected a third revision with an approved grant");
    expect(third.version).toBe("0.9.0");
    await prepareAndGrant(plugin, "1.1.0");
    const itemId = await catalogOnly(plugin, "1.0.0");
    const preview = await previewTo(itemId, "1.0.0");

    const host = k.app.get(ExtensionHost);
    // Drain any converge from `prepareAndGrant` and suppress background `autoGrantInstall` for
    // this plugin while the test explicitly drives `autoPromoteInstalledUpdate` ->
    // `grants.promote(third)` -> `commit()`; otherwise the replica's async converge from
    // `ops.install` can re-promote 1.0.0 after `grants.promote(third)` and before `commit()`.
    await host.converge();
    const suppressAutoGrant = suppressBackgroundAutoGrant(plugin);
    const permissions = k.app.get(ExtensionPermissions);
    const prepareApproval = permissions.prepareApproval.bind(permissions);
    const spy = vi.spyOn(permissions, "prepareApproval").mockImplementationOnce(async (...args) => {
      const approval = await prepareApproval(...args);
      expect(approval.prepared.display.previous?.revision.version).toBe("1.1.0");
      await autoPromoteInstalledUpdate(plugin, "1.0.0");
      // Change the approved revision while the installed package stays the update target.
      await asPlatform("promote the third revision", () => grants.promote(third));
      expect(await installRow(plugin)).toMatchObject({
        version: "1.0.0",
        approved_version: "0.9.0",
      });
      return approval;
    });
    try {
      const response = await updateTo(itemId, "1.0.0", preview.diffHash, {
        reviewHash: preview.extension.review.hash,
        realms: preview.extension.review.acknowledge,
      });
      expect(response.statusCode, response.body).toBe(409);
      expect(response.json()).toMatchObject({
        error: { code: "extension.permission_review_stale" },
      });
    } finally {
      spy.mockRestore();
      suppressAutoGrant.mockRestore();
    }
    expect(await installRow(plugin)).toMatchObject({ version: "1.1.0" });
    expect((await grantRows(plugin)).filter((grant) => grant.version === "1.0.0")).toMatchObject([
      { source: "auto" },
    ]);
  });

  it("refuses a full-access acknowledgement from a personal access token on every route (#1512)", async () => {
    const created = await admin({
      method: "POST",
      url: "/api/v1/me/tokens",
      payload: { name: "pat" },
    });
    expect([200, 201]).toContain(created.statusCode);
    const token = (created.json() as { token: string }).token;
    const viaToken = (method: "POST" | "PUT", url: string, payload: Record<string, unknown>) =>
      k.http.inject({ method, url, payload, headers: { authorization: `Bearer ${token}` } });
    const ack = { reviewHash: `review:v1:${"0".repeat(64)}`, realms: ["server"] };
    const refused = (res: Awaited<ReturnType<typeof viaToken>>, code = "auth.session_required") => {
      expect(res.statusCode, res.body).toBe(403);
      expect(res.json()).toMatchObject({
        error: { code },
      });
    };
    // the import confirm and the import-and-update
    const staged = await prepare(await tgz("rr-tok", "1.0.0"));
    refused(
      await viaToken("POST", `/api/v1/admin/catalog/imports/${staged.stagingId}/confirm`, {
        reviewHash: staged.review.reviewHash,
        fullAccessAcknowledgement: ack,
      }),
    );
    refused(
      await viaToken("POST", `/api/v1/admin/catalog/imports/${staged.stagingId}/update`, {
        reviewHash: staged.review.reviewHash,
        diffHash: "d",
        fullAccessAcknowledgement: ack,
      }),
    );
    const missing = await viaToken(
      "POST",
      `/api/v1/admin/catalog/imports/${staged.stagingId}/confirm`,
      {
        reviewHash: staged.review.reviewHash,
      },
    );
    expect(missing.statusCode, missing.body).toBe(403);
    await prepareAndGrant("rr-tok-item", "1.1.0");
    const itemId = await catalogOnly("rr-tok-item", "1.0.0");
    // The item update also supports token writes without a consent. Its service rejects the acknowledgment.
    refused(
      await viaToken("PUT", `/api/v1/admin/catalog/items/${itemId}/update`, {
        version: "1.0.0",
        diffHash: "d",
        fullAccessAcknowledgement: ack,
      }),
      "extension.full_access_ack_token_refused",
    );
    refused(
      await viaToken("POST", "/api/v1/admin/extension-permissions/rr-tok/approve", {
        revision: { version: "1.0.0", sha512: "a".repeat(128) },
        reviewHash: ack.reviewHash,
        fullAccessAcknowledgement: ack,
      }),
    );
    expect((await grantRows("rr-tok")).length).toBe(0);
  });

  it("refuses a token that would issue a grant without full access, including after revocation", async () => {
    const name = "rr-pat-isolated";
    await prepareAndGrant(name, "1.0.0");
    const [initial] = await grantRows(name);
    if (!initial) throw new Error("Expected the fixture's original revision grant");
    const rev = { plugin: name, version: initial.version, sha512: initial.sha512 };
    await k.app.get(ExtensionRevisionGrants).revoke(rev, adminId);
    const tokenResponse = await admin({
      method: "POST",
      url: "/api/v1/me/tokens",
      payload: { name: "isolated review" },
    });
    expect([200, 201]).toContain(tokenResponse.statusCode);
    const headers = { authorization: `Bearer ${tokenResponse.json().token}` };
    const profile = vi
      .spyOn(k.app.get(IsolationStatusReader), "reviewProfile")
      .mockResolvedValue("available");
    try {
      const installed = await k.http.inject({
        method: "GET",
        url: `/api/v1/admin/extension-permissions/${name}/review`,
        headers,
      });
      expect(installed.statusCode, installed.body).toBe(200);
      expect(installed.json().review.acknowledge).toEqual([]);
      const approve = await k.http.inject({
        method: "POST",
        url: `/api/v1/admin/extension-permissions/${name}/approve`,
        payload: { revision: installed.json().revision, reviewHash: installed.json().review.hash },
        headers,
      });
      expect(approve.statusCode, approve.body).toBe(403);
      expect(await grantRows(name)).toEqual([
        expect.objectContaining({ generation: 1, state: "revoked" }),
      ]);

      const staged = await prepare(await tgz(name, "1.1.0"));
      expect(staged.permission.acknowledge).toEqual([]);
      const url = `/api/v1/admin/catalog/imports/${staged.stagingId}`;
      const preview = await k.http.inject({ method: "GET", url: `${url}/update-preview`, headers });
      expect(preview.statusCode, preview.body).toBe(200);
      for (const action of ["confirm", "update"]) {
        const refused = await k.http.inject({
          method: "POST",
          url: `${url}/${action}`,
          payload: {
            reviewHash: staged.review.reviewHash,
            ...(action === "update" && { diffHash: preview.json().diffHash }),
          },
          headers,
        });
        expect(refused.statusCode, refused.body).toBe(403);
      }
      expect((await grantRows(name)).map((row) => row.version)).toEqual(["1.0.0"]);
      expect(await installRow(name)).toMatchObject({ version: "1.0.0" });
    } finally {
      profile.mockRestore();
    }
  });

  it("hands off an update that needs full-access consent without applying it", async () => {
    await prepareAndGrant("rr-wait", "1.1.0");
    const itemId = await catalogOnly("rr-wait", "1.0.0");
    const p = await previewTo(itemId, "1.0.0");
    const op = k.app.get(PlatformOperations).get("plugins.update");
    const params = { itemId, version: "1.0.0", diffHash: p.diffHash };
    const ctx = { actorAccountId: adminId, orgId: await createOrg(admin, "Update handoff") };
    await expect(
      asPlatform("run the platform update", () => op?.run(params as never, ctx as never)),
    ).rejects.toMatchObject({ code: "plugin.full_access_ack_invalid" });
    expect(op?.errors).toContainEqual(
      expect.objectContaining({ code: "plugin.full_access_ack_invalid" }),
    );
    expect(await installRow("rr-wait")).toMatchObject({ version: "1.1.0" });
  });

  it("refuses an acknowledgement for a plugin with no extension review", async () => {
    const { stagingId, review } = await (async () => {
      const res = await admin({
        method: "POST",
        url: "/api/v1/admin/catalog/import/file",
        headers: { "content-type": "application/octet-stream" },
        payload: Buffer.from(
          await skillPlugin("rr-plain", { packageName: "@acme/plugin-rr-plain" }),
        ),
      });
      expect(res.statusCode, res.body).toBe(200);
      return res.json() as { stagingId: string; review: { reviewHash: string } };
    })();
    const res = await confirm(stagingId, {
      reviewHash: review.reviewHash,
      fullAccessAcknowledgement: { reviewHash: `review:v1:${"0".repeat(64)}`, realms: [] },
    });
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ error: { code: "plugin.full_access_ack_invalid" } });
  });

  it("makes a prepared review stale when the approved grant changes before confirm", async () => {
    await prepareAndGrant("rr-stale", "1.0.0");
    const { stagingId, review, permission } = await prepare(await tgz("rr-stale", "1.1.0"));
    const grants = k.app.get(ExtensionRevisionGrants);
    const [old] = await grantRows("rr-stale");
    await grants.revokeKeys(
      { plugin: "rr-stale", version: "1.0.0", sha512: old?.sha512 as string },
      ["permissions.network:api.example.com"],
      null,
    );
    const res = await confirm(stagingId, {
      reviewHash: review.reviewHash,
      fullAccessAcknowledgement: { reviewHash: permission.hash, realms: ["server"] },
    });
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ error: { code: "plugin.review_stale" } });
  });
});

describe("grants as recorded through the catalog", () => {
  it("binds the kernel's migration warnings row and a named scope with its orgs", async () => {
    const orgId = await createOrg(admin, "Revision Review Org");
    const bytes = await pluginTgz({
      manifest: { name: "rr-warn", version: "1.0.0" },
      packageName: "@acme/plugin-rr-warn",
      files: { "migrations/0001_init.sql": "DO $$ BEGIN PERFORM 1; END $$;\n" },
      extension: {
        entry: "export default {}",
        section: { migrations: "./migrations" },
        manifest: { permissions: { network: [{ value: "api.example.com", purpose }] } } as never,
      },
    });
    const { stagingId, review, permission } = await reopen((await prepare(bytes)).stagingId, orgId);
    const res = await confirm(stagingId, {
      reviewHash: review.reviewHash,
      scope: "named",
      orgs: [orgId],
      fullAccessAcknowledgement: { reviewHash: permission.hash, realms: permission.acknowledge },
    });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json()).toMatchObject({ grant: { status: "granted" } });
    const [grant] = await grantRows("rr-warn");
    const warnings = grant?.keys.find((key) => key.startsWith("migration.warnings:"));
    expect(warnings).toBeDefined();
    expect(grant?.purposes).toContainEqual(
      expect.objectContaining({ key: warnings, en: expect.stringContaining("need review") }),
    );
    expect(grant?.approval_scope).toBe("named");
    const orgs = await asPlatform("read the grant's named orgs", () =>
      db
        .selectFrom("extension_revision_grant_orgs")
        .select("org_id")
        .where("plugin", "=", "rr-warn")
        .execute(),
    );
    expect(orgs.map((r) => r.org_id)).toEqual([orgId]);
  });

  it("binds the orgs of the import requests a confirm answers", async () => {
    const [orgA, orgB] = [
      await createOrg(admin, "Requests A"),
      await createOrg(admin, "Requests B"),
    ];
    const v1 = await reopen((await prepare(await tgz("rr-req", "1.0.0"))).stagingId, orgA);
    const first = await confirm(v1.stagingId, {
      reviewHash: v1.review.reviewHash,
      scope: "named",
      orgs: [orgA],
      fullAccessAcknowledgement: {
        reviewHash: v1.permission.hash,
        realms: v1.permission.acknowledge,
      },
    });
    expect(first.json()).toMatchObject({ grant: { status: "granted" } });
    // org B's pending import request answered by the next version's staging
    const v2 = await prepare(await tgz("rr-req", "1.1.0"));
    await asPlatform("file org B's import request", () =>
      db
        .insertInto("catalog_requests")
        .values({
          id: crypto.randomUUID(),
          org_id: orgB,
          kind: "import",
          entry_name: "rr-req",
          entry_version: "1.1.0",
          stage: "deployment",
          staging_id: v2.stagingId,
          requested_by: adminId,
        })
        .execute(),
    );
    const scoped = await reopen(v2.stagingId);
    const second = await confirm(v2.stagingId, {
      reviewHash: scoped.review.reviewHash,
      fullAccessAcknowledgement: {
        reviewHash: scoped.permission.hash,
        realms: scoped.permission.acknowledge,
      },
    });
    expect(second.statusCode, second.body).toBe(201);
    expect(second.json()).toMatchObject({ grant: { status: "granted" } });
    const orgs = await asPlatform("read the grant's named orgs", () =>
      db
        .selectFrom("extension_revision_grant_orgs")
        .select("org_id")
        .where("plugin", "=", "rr-req")
        .where("version", "=", "1.1.0")
        .execute(),
    );
    expect(orgs.map((r) => r.org_id).sort()).toEqual([orgA, orgB].sort());
  });

  it("reports an item scope widened beyond its grant", async () => {
    await prepareAndGrant("rr-scope", "1.0.0");
    const approvals = k.app.get(ExtensionRevisionApprovals);
    const decisionOf = async () =>
      (await approvals.decisions()).find((d) => d.revision.plugin === "rr-scope");
    expect(await decisionOf()).toMatchObject({ status: "granted" });
    await db
      .updateTable("catalog_items")
      .set({ scope: "all" })
      .where("name", "=", "rr-scope")
      .execute();
    expect(await decisionOf()).toMatchObject({ status: "scope_exceeds_grant", wouldServe: true });
  });

  it("reopens a verified upgrade review for the orgs whose import requests it answers", async () => {
    const identity: PublisherIdentity = {
      issuer: "https://token.actions.githubusercontent.com",
      identity: "https://github.com/acme/plugins/.github/workflows/release.yml",
      repository: "https://github.com/acme/plugins",
      repositoryId: "1",
      ownerId: "2",
      workflow: ".github/workflows/release.yml",
      refClass: "refs/heads/main",
    };
    // the fake registry serves no real attestations: stand in for a verified publisher
    const evidence = vi.spyOn(k.app.get(ExtensionInstalls), "npmEvidence").mockResolvedValue({
      provenance: { checked: false, reason: "test" },
      publisher: { evidence: { evidence: "verified", identity }, digest: "d".repeat(64) },
    });
    try {
      const importNpm = async (version: string) => {
        const res = await admin({
          method: "POST",
          url: "/api/v1/admin/catalog/import/npm",
          payload: { package: "@acme/plugin-rr-http", version },
        });
        expect(res.statusCode, res.body).toBe(200);
        return res.json() as {
          stagingId: string;
          review: { reviewHash: string; extension: { revision: PermissionReview } };
        };
      };
      const orgA = await createOrg(admin, "Continuity A");
      const orgB = await createOrg(admin, "Continuity B");
      const v1 = await reopen((await importNpm("1.0.0")).stagingId, orgA);
      const first = await confirm(v1.stagingId, {
        reviewHash: v1.review.reviewHash,
        scope: "named",
        orgs: [orgA],
        fullAccessAcknowledgement: {
          reviewHash: v1.review.extension.revision.hash,
          realms: v1.review.extension.revision.acknowledge,
        },
      });
      expect(first.json()).toMatchObject({ grant: { status: "granted" } });
      const itemId = first.json().item.id as string;
      const v2 = await importNpm("1.1.0");
      expect(v2.review.extension.revision.consent).toEqual({ kind: "continuity" });
      const requestId = crypto.randomUUID();
      await asPlatform("file an import request for an extra organization", () =>
        db
          .insertInto("catalog_requests")
          .values({
            id: requestId,
            org_id: orgB,
            kind: "import",
            entry_name: "rr-http",
            entry_version: "1.1.0",
            stage: "deployment",
            staging_id: v2.stagingId,
            requested_by: adminId,
          })
          .execute(),
      );
      const refused = await confirm(v2.stagingId, { reviewHash: v2.review.reviewHash });
      expect(refused.statusCode, refused.body).toBe(409);
      expect(refused.json()).toMatchObject({ error: { code: "plugin.review_stale" } });
      expect(await installRow("rr-http")).toMatchObject({ approved_version: "1.0.0" });
      expect((await grantRows("rr-http")).map((grant) => grant.version)).toEqual(["1.0.0"]);
      expect(
        await db
          .selectFrom("catalog_item_versions")
          .select("version")
          .where("item_id", "=", itemId)
          .execute(),
      ).toEqual([{ version: "1.0.0" }]);
      await asPlatform("check the request and scope rolled back", async () => {
        expect(
          await db
            .selectFrom("catalog_item_scope_orgs")
            .select("org_id")
            .where("item_id", "=", itemId)
            .execute(),
        ).toEqual([{ org_id: orgA }]);
        expect(
          await db
            .selectFrom("catalog_requests")
            .select(["stage", "staging_id"])
            .where("id", "=", requestId)
            .executeTakeFirst(),
        ).toEqual({ stage: "deployment", staging_id: v2.stagingId });
      });

      const refreshed = await reopen(v2.stagingId);
      expect(refreshed.permission.display).toMatchObject({
        approvalScope: { mode: "named", orgs: [orgA, orgB].sort() },
      });
      expect(refreshed.permission.acknowledge).toEqual(["server"]);
      const second = await confirm(v2.stagingId, {
        reviewHash: refreshed.review.reviewHash,
        fullAccessAcknowledgement: {
          reviewHash: refreshed.permission.hash,
          realms: refreshed.permission.acknowledge,
        },
      });
      expect(second.statusCode, second.body).toBe(201);
      expect(second.json()).toMatchObject({ grant: { status: "granted" } });
      expect((await grantRows("rr-http")).map((g) => [g.version, g.source, g.authority])).toEqual([
        ["1.0.0", "review", "super_admin"],
        ["1.1.0", "review", "super_admin"],
      ]);
      expect(await installRow("rr-http")).toMatchObject({ approved_version: "1.1.0" });
    } finally {
      evidence.mockRestore();
    }
  });
});

describe("continuity and pin-only evidence", () => {
  const identity: PublisherIdentity = {
    issuer: "https://token.actions.githubusercontent.com",
    identity: "https://github.com/acme/plugins/.github/workflows/release.yml",
    repository: "https://github.com/acme/plugins",
    repositoryId: "1",
    ownerId: "2",
    workflow: ".github/workflows/release.yml",
    refClass: "refs/heads/main",
  };

  /** Stores a package and returns what the review needs, read the way the catalog reads it. */
  async function storedRevision(name: string, version: string, hosts?: string[]) {
    const bytes = await tgz(name, version, hosts);
    const review = await asPlatform("store a fixture package", () =>
      k.app
        .get(ExtensionInstalls)
        .ingest(null, bytes, { source: "file", ref: `${name}-${version}` }),
    );
    const pkg = await readExtensionPackage(bytes, {
      maxBytes: MAX_BYTES,
      hostSdkVersion: SDK_VERSION,
    });
    return {
      revision: { plugin: name, version, sha512: sha512(bytes) },
      sha256: review.sha256,
      pkg,
      set: permissionSetOfPackage(pkg),
    };
  }

  it("continues a verified, unchanged revision, carrying the operator's authority and auditing full access", async () => {
    const reviews = k.app.get(RevisionReviews);
    const grants = k.app.get(ExtensionRevisionGrants);
    const v3 = await storedRevision("rr-cont", "1.2.0");
    await asPlatform("install v3", () =>
      k.app.get(ExtensionAdminOps).install("rr-cont", v3.sha256, null),
    );
    const decision = executionDecision({
      keys: permissionKeys(v3.set),
      server: true,
      host: "not_configured",
    });
    await grants.record({
      revision: v3.revision,
      purposes: grantPurposeRows(v3.set, decision).rows,
      realms: decision.fullAccess,
      reviewHash: "review:v1:operator",
      approvalScope: { mode: "optional" },
      source: "operator_cli",
      publisher: { evidence: "verified", identity },
      approvedBy: null,
    });
    await asPlatform("approve v3", () => grants.promote(v3.revision));
    const v4 = await storedRevision("rr-cont", "1.3.0");
    const next = await reviews.prepare({
      revision: v4.revision,
      pkg: v4.pkg,
      set: v4.set,
      approvalScope: { mode: "optional" },
      publisher: { evidence: "verified", identity },
    });
    expect(next.consent).toEqual({ kind: "continuity" });
    expect(next.acknowledge).toEqual([]);
    const outcome = await asPlatform("confirm v4", () =>
      k.app.get(TransactionHost).run(() =>
        reviews.confirm({
          actor: adminId,
          prepared: next,
          pkg: v4.pkg,
          set: v4.set,
          approvalScope: { mode: "optional" },
          ack: undefined,
        }),
      ),
    );
    expect(outcome).toEqual({ status: "continued", generation: 1, fullAccess: ["server"] });
    const continued = await grants.live(v4.revision);
    expect(continued).toMatchObject({
      source: "continuity",
      authority: "operator",
      continuedFrom: { ...v3.revision, generation: 1 },
    });
    const audits = await db
      .selectFrom("audit_events")
      .select("detail")
      .where("action", "=", "extension.full_access_continued")
      .where("target", "=", "rr-cont")
      .execute();
    expect(audits).toHaveLength(1);

    // a continuation prepared at optional, confirmed for a wider scope, becomes a review whose
    // full access the acknowledgement did not cover: the transaction is refused
    const v5 = await storedRevision("rr-cont", "1.5.0");
    const v5Review = await reviews.prepare({
      revision: v5.revision,
      pkg: v5.pkg,
      set: v5.set,
      approvalScope: { mode: "optional" },
      publisher: { evidence: "verified", identity },
    });
    expect(v5Review.consent).toEqual({ kind: "continuity" });
    await expect(
      asPlatform("confirm v5 for a wider scope", () =>
        k.app.get(TransactionHost).run(() =>
          reviews.confirm({
            actor: adminId,
            prepared: v5Review,
            pkg: v5.pkg,
            set: v5.set,
            approvalScope: { mode: "all" },
            ack: { reviewHash: v5Review.hash, realms: [] },
          }),
        ),
      ),
    ).rejects.toMatchObject({ code: "plugin.full_access_ack_invalid" });
    expect(await grants.live(v5.revision)).toBeUndefined();

    // a wider scope is not a continuation: re-consent
    const wider = await reviews.prepare({
      revision: (await storedRevision("rr-cont", "1.4.0")).revision,
      pkg: v4.pkg,
      set: v4.set,
      approvalScope: { mode: "all" },
      publisher: { evidence: "verified", identity },
    });
    expect(wider.consent).toEqual({
      kind: "review",
      reason: "the all scope is wider than optional",
    });
  });

  it("gives a pin-only revision the same review and grant, with no continuity (#1368)", async () => {
    const reviews = k.app.get(RevisionReviews);
    const pin = await storedRevision("rr-pin", "1.0.0");
    const prepared = await reviews.prepare({
      revision: pin.revision,
      pkg: pin.pkg,
      set: pin.set,
      approvalScope: { mode: "optional" },
      publisher: { evidence: "pin_only" },
    });
    expect(prepared.consent.kind).toBe("review");
    await asPlatform("install 1.0.0", () =>
      k.app.get(ExtensionAdminOps).install("rr-pin", pin.sha256, null),
    );
    const outcome = await asPlatform("confirm the pin-only revision", () =>
      k.app.get(TransactionHost).run(() =>
        reviews.confirm({
          actor: adminId,
          prepared,
          pkg: pin.pkg,
          set: pin.set,
          approvalScope: { mode: "optional" },
          ack: { reviewHash: prepared.hash, realms: ["server"] },
        }),
      ),
    );
    expect(outcome).toEqual({ status: "granted", generation: 1 });
    const approvals = k.app.get(ExtensionRevisionApprovals);
    expect(await approvals.reviewedGrant(pin.revision)).toMatchObject({
      publisherEvidence: "pin_only",
      source: "review",
    });
    // a pin-only grant never continues: the next revision needs its own review
    const next = await storedRevision("rr-pin", "1.0.1");
    await asPlatform("promote 1.0.0", () =>
      k.app.get(ExtensionRevisionGrants).promote(pin.revision),
    );
    const after = await reviews.prepare({
      revision: next.revision,
      pkg: next.pkg,
      set: next.set,
      approvalScope: { mode: "optional" },
      publisher: { evidence: "pin_only" },
    });
    expect(after.consent).toEqual({
      kind: "review",
      reason: "continuity needs the same verified publisher",
    });
  });

  it("refuses a confirm whose generation would be born revoked, writing no grant or audit", async () => {
    const reviews = k.app.get(RevisionReviews);
    const store = k.app.get(ExtensionRevisionGrants);
    const rev = await storedRevision("rr-born", "1.0.0");
    const input = {
      revision: rev.revision,
      pkg: rev.pkg,
      set: rev.set,
      approvalScope: { mode: "optional" as const },
      publisher: { evidence: "pin_only" as const },
    };
    const prepared = await reviews.prepare(input);
    // a recording that comes back revoked (a stand-in for revocations carried over): the confirm
    // must refuse it and roll back, not grant and audit it
    const record = vi.spyOn(store, "record").mockImplementationOnce(async (grant) => {
      const recorded = await store.recordReporting(grant);
      return store.revokeKeys(grant.revision, recorded.grant.keys, null);
    });
    const rows = () =>
      db
        .selectFrom("extension_revision_grants")
        .select("generation")
        .where("plugin", "=", "rr-born")
        .execute();
    try {
      await expect(
        asPlatform("confirm a born-revoked generation", () =>
          k.app.get(TransactionHost).run(() =>
            reviews.confirm({
              ...input,
              actor: adminId,
              prepared,
              ack: { reviewHash: prepared.hash, realms: prepared.acknowledge },
            }),
          ),
        ),
      ).rejects.toMatchObject({ code: "extension.permission_review_blocked" });
    } finally {
      record.mockRestore();
    }
    expect(await rows()).toEqual([]);
    const audited = await db
      .selectFrom("audit_events")
      .select("id")
      .where("target", "=", "rr-born")
      .where("action", "=", "extension.revision_granted")
      .execute();
    expect(audited).toEqual([]);
  });

  it("binds the approval from before a replica's automatic promotion of the reviewed revision", async () => {
    const reviews = k.app.get(RevisionReviews);
    const store = k.app.get(ExtensionRevisionGrants);
    const one = await storedRevision("rr-auto-race", "1.0.0");
    const two = await storedRevision("rr-auto-race", "1.0.1");
    const inputOf = (r: typeof one) => ({
      revision: r.revision,
      pkg: r.pkg,
      set: r.set,
      approvalScope: { mode: "optional" as const },
      publisher: { evidence: "pin_only" as const },
    });
    const confirm = (r: typeof one, prepared: Awaited<ReturnType<typeof reviews.prepare>>) =>
      asPlatform("confirm the review", () =>
        k.app.get(TransactionHost).run(() =>
          reviews.confirm({
            ...inputOf(r),
            actor: adminId,
            prepared,
            ack: { reviewHash: prepared.hash, realms: prepared.acknowledge },
          }),
        ),
      );
    await asPlatform("install 1.0.0", () =>
      k.app.get(ExtensionAdminOps).install("rr-auto-race", one.sha256, null),
    );
    expect(await confirm(one, await reviews.prepare(inputOf(one)))).toMatchObject({
      status: "granted",
    });
    await asPlatform("promote 1.0.0", () => store.promote(one.revision));
    const prepared = await reviews.prepare(inputOf(two));
    expect(prepared.display.previous?.revision).toEqual(one.revision);
    // a replica loads 1.0.1 under autoApprove before the confirm: granted and promoted
    await asPlatform("a replica auto-grants and promotes 1.0.1", async () => {
      expect(
        await reviews.autoGrant({
          revision: two.revision,
          pkg: two.pkg,
          set: two.set,
          approvalScope: { mode: "optional" },
        }),
      ).toMatchObject({ status: "granted" });
      await store.promote(two.revision);
    });
    // the confirm binds the same previous approval as prepare: not stale, a review grant
    expect(await confirm(two, prepared)).toMatchObject({ status: "granted" });
    expect(await store.live(two.revision)).toMatchObject({ source: "review" });
  });

  it("preserves withdrawals when one concurrent confirmation replaces a live generation", async () => {
    const name = "rr-scope-race";
    const bytes = await tgz(name, "1.0.0");
    const initial = await prepare(bytes);
    const first = await confirm(initial.stagingId, {
      reviewHash: initial.review.reviewHash,
      fullAccessAcknowledgement: {
        reviewHash: initial.permission.hash,
        realms: initial.permission.acknowledge,
      },
    });
    expect(first.statusCode, first.body).toBe(201);
    const pkg = await readExtensionPackage(bytes, {
      maxBytes: MAX_BYTES,
      hostSdkVersion: SDK_VERSION,
    });
    const r = { revision: initial.permission.revision, pkg, set: permissionSetOfPackage(pkg) };
    const reviews = k.app.get(RevisionReviews);
    await k.app
      .get(ExtensionRevisionGrants)
      .revokeKeys(r.revision, ["execution.full-access:server"], adminId);
    const approvalScope = { mode: "all" } as const;
    const prepared = await reviews.prepare({
      revision: r.revision,
      pkg: r.pkg,
      set: r.set,
      approvalScope,
      publisher: { evidence: "none" },
    });
    expect(prepared.acknowledge).toEqual([]);
    expect(prepared.display.execution.realms).toEqual({});
    expect(prepared.display.execution.server).toBe("unavailable");
    expect(prepared.display.rows).toContainEqual(
      expect.objectContaining({
        key: "execution.full-access:server",
        change: "withdrawn",
      }),
    );
    const replace = () =>
      asPlatform("confirm the wider revision scope", () =>
        k.app.get(TransactionHost).run(async () => {
          await k.app.get(PluginInstallLock).lock(name);
          return reviews.confirm({
            actor: adminId,
            prepared,
            pkg: r.pkg,
            set: r.set,
            approvalScope,
            ack: undefined,
            requireConfirmable: true,
            replaceScope: true,
          });
        }),
      );
    const results = await Promise.all([replace(), replace()]);
    expect(results).toEqual(
      expect.arrayContaining(["stale", { status: "granted", generation: 2 }]),
    );
    expect(await grantRows(name)).toEqual([
      expect.objectContaining({ generation: 1, state: "retired", approval_scope: "optional" }),
      expect.objectContaining({
        generation: 2,
        state: "partially_revoked",
        approval_scope: "all",
        disabled_keys: ["execution.full-access:server"],
      }),
    ]);
    expect(await installRow(name)).toMatchObject({ approved_generation: 2 });
    const audits = await asPlatform("read the review-grant audit", () =>
      db
        .selectFrom("audit_events")
        .select("detail")
        .where("target", "=", name)
        .where("action", "=", "extension.revision_granted")
        .execute(),
    );
    expect(audits).toHaveLength(2);
    expect(audits).toContainEqual({
      detail: expect.objectContaining({
        supersedesGeneration: 1,
        generation: 2,
        realms: {},
        acknowledged: [],
      }),
    });
  });

  it("records no grant for a confirm without a person, and keeps an operator's grant", async () => {
    const reviews = k.app.get(RevisionReviews);
    const r = await storedRevision("rr-cli", "1.0.0");
    const prepared = await reviews.prepare({
      revision: r.revision,
      pkg: r.pkg,
      set: r.set,
      approvalScope: { mode: "optional" },
      publisher: { evidence: "none" },
    });
    const outcome = await asPlatform("confirm as the CLI", () =>
      k.app.get(TransactionHost).run(() =>
        reviews.confirm({
          actor: null,
          prepared,
          pkg: r.pkg,
          set: r.set,
          approvalScope: { mode: "optional" },
          ack: { reviewHash: prepared.hash, realms: ["server"] },
        }),
      ),
    );
    expect(outcome).toEqual({
      status: "skipped",
      reason: "only a person's review records a grant",
    });

    // an operator approved this exact revision before: a review keeps that live grant
    const decision = executionDecision({
      keys: permissionKeys(r.set),
      server: true,
      host: "not_configured",
    });
    await k.app.get(ExtensionRevisionGrants).record({
      revision: r.revision,
      purposes: grantPurposeRows(r.set, decision).rows,
      realms: decision.fullAccess,
      reviewHash: "review:v1:operator",
      approvalScope: { mode: "optional" },
      source: "operator_cli",
      publisher: { evidence: "none" },
      approvedBy: null,
    });
    const kept = await reviews.prepare({
      revision: r.revision,
      pkg: r.pkg,
      set: r.set,
      approvalScope: { mode: "optional" },
      publisher: { evidence: "none" },
    });
    expect(kept.consent).toEqual({ kind: "granted", generation: 1 });
    expect(kept.acknowledge).toEqual([]);
    expect(
      await asPlatform("confirm against the operator grant", () =>
        k.app.get(TransactionHost).run(() =>
          reviews.confirm({
            actor: adminId,
            prepared: kept,
            pkg: r.pkg,
            set: r.set,
            approvalScope: { mode: "optional" },
            ack: undefined,
          }),
        ),
      ),
    ).toEqual({ status: "kept", generation: 1 });

    // A wider scope needs newly acknowledged full access. The refusal leaves the live grant in place.
    await expect(
      asPlatform("confirm the kept grant for a wider scope", () =>
        k.app.get(TransactionHost).run(() =>
          reviews.confirm({
            actor: adminId,
            prepared: kept,
            pkg: r.pkg,
            set: r.set,
            approvalScope: { mode: "all" },
            ack: undefined,
          }),
        ),
      ),
    ).rejects.toMatchObject({ code: "plugin.full_access_ack_invalid" });
    expect(await k.app.get(ExtensionRevisionGrants).live(r.revision)).toMatchObject({
      generation: 1,
    });

    // the kept grant revoked before confirm: the review the person saw no longer holds
    await k.app.get(ExtensionRevisionGrants).revoke(r.revision, null);
    expect(
      await asPlatform("confirm after the revocation", () =>
        k.app.get(TransactionHost).run(() =>
          reviews.confirm({
            actor: adminId,
            prepared: kept,
            pkg: r.pkg,
            set: r.set,
            approvalScope: { mode: "optional" },
            ack: undefined,
          }),
        ),
      ),
    ).toBe("stale");
  });
});

describe("the install's approved and candidate revision", () => {
  it("rolls back only under the selected revision's own grant", async () => {
    await prepareAndGrant("rr-roll", "1.0.0");
    await prepareAndGrant("rr-roll", "1.1.0");
    expect(await installRow("rr-roll")).toMatchObject({
      version: "1.1.0",
      approved_version: "1.1.0",
    });
    const [v1] = await grantRows("rr-roll");
    const packages = await db
      .selectFrom("extension_packages")
      .select(["sha256", "version"])
      .where("name", "=", "rr-roll")
      .execute();
    const v1Sha256 = packages.find((p) => p.version === "1.0.0")?.sha256 as string;
    await asPlatform("roll back to 1.0.0", () =>
      k.app.get(ExtensionAdminOps).install("rr-roll", v1Sha256, adminId),
    );
    expect(await installRow("rr-roll")).toMatchObject({
      version: "1.0.0",
      approved_version: "1.0.0",
    });
    // revoking 1.0.0's grant, then rolling forward and back again leaves 1.0.0 a candidate
    await k.app
      .get(ExtensionRevisionGrants)
      .revoke({ plugin: "rr-roll", version: "1.0.0", sha512: v1?.sha512 as string }, null);
    const v11 = packages.find((p) => p.version === "1.1.0")?.sha256 as string;
    await asPlatform("forward to 1.1.0", () =>
      k.app.get(ExtensionAdminOps).install("rr-roll", v11, adminId),
    );
    await asPlatform("back to 1.0.0", () =>
      k.app.get(ExtensionAdminOps).install("rr-roll", v1Sha256, adminId),
    );
    expect(await installRow("rr-roll")).toMatchObject({
      version: "1.0.0",
      approved_version: "1.1.0",
      candidate_version: "1.0.0",
    });
  });
});

/** Stages an older catalog version, then removes its grant to seed an unreviewed update target. */
async function confirmWithoutPerson(
  staged: Awaited<ReturnType<typeof prepare>>,
): Promise<PluginConfirmResult> {
  const res = await confirm(staged.stagingId, {
    reviewHash: staged.review.reviewHash,
    ...(staged.permission.acknowledge.length && {
      fullAccessAcknowledgement: {
        reviewHash: staged.permission.hash,
        realms: staged.permission.acknowledge,
      },
    }),
  });
  expect(res.statusCode, res.body).toBe(201);
  const { plugin, sha512 } = staged.permission.revision;
  await db
    .deleteFrom("extension_revision_grants")
    .where("plugin", "=", plugin)
    .where("sha512", "=", sha512)
    .execute();
  await asPlatform("remove the fixture grant audit", () =>
    db
      .deleteFrom("audit_events")
      .where("target", "=", plugin)
      .where("action", "=", "extension.revision_granted")
      .where(sql<string>`detail->>'sha512'`, "=", sha512)
      .execute(),
  );
  return res.json() as PluginConfirmResult;
}

async function catalogOnly(name: string, version: string, hosts?: string[]): Promise<string> {
  const older = await prepare(await tgz(name, version, hosts));
  return (await confirmWithoutPerson(older)).item.id;
}

interface UpdatePreview {
  diffHash: string;
  extension: {
    to: string;
    review: { hash: string; acknowledge: string[]; consent: unknown; blocked?: string };
  };
}

async function previewTo(itemId: string, version: string): Promise<UpdatePreview> {
  const res = await admin({
    method: "POST",
    url: `/api/v1/admin/catalog/items/${itemId}/update/preview`,
    payload: { version },
  });
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as UpdatePreview;
}

const updateTo = (
  itemId: string,
  version: string,
  diffHash: string,
  fullAccessAcknowledgement: Record<string, unknown>,
) =>
  admin({
    method: "PUT",
    url: `/api/v1/admin/catalog/items/${itemId}/update`,
    payload: { version, diffHash, fullAccessAcknowledgement },
  });

/** Prepares, confirms with the acknowledgement and deploys a revision. */
async function prepareAndGrant(name: string, version: string): Promise<void> {
  const { stagingId, review, permission } = await prepare(await tgz(name, version));
  const res = await confirm(stagingId, {
    reviewHash: review.reviewHash,
    fullAccessAcknowledgement: { reviewHash: permission.hash, realms: permission.acknowledge },
  });
  expect(res.statusCode, res.body).toBe(201);
  expect(res.json()).toMatchObject({ grant: { status: "granted" } });
}
