import { createHash, randomUUID } from "node:crypto";
import { SDK_VERSION } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { ExtensionAdminOps } from "../../src/extensions/admin-ops.js";
import { mayPrewarmInstall } from "../../src/extensions/approved-permissions.js";
import { ExtensionBlobs, packageSha512 } from "../../src/extensions/blobs.js";
import {
  BootstrapReviewService,
  type BootstrapRevisionInput,
} from "../../src/extensions/bootstrap-review.js";
import { ExtensionHost } from "../../src/extensions/host.js";
import { CUTOVER_PROTOCOL, InstallAttempts } from "../../src/extensions/install-attempts.js";
import { ExtensionInstalls } from "../../src/extensions/installs.js";
import { IsolationStatusReader } from "../../src/extensions/isolated/status.js";
import { ensureMigrated } from "../../src/extensions/migrate-lock.js";
import { permissionSetOfPackage, readExtensionPackage } from "../../src/extensions/package.js";
import { PackageDigestBackfillJob } from "../../src/extensions/package-digest.job.js";
import { reviewDisplay, revisionReviewHash } from "../../src/extensions/review-hash.js";
import {
  ExtensionRevisionApprovals,
  purposeRowsOf,
} from "../../src/extensions/revision-approvals.js";
import {
  ExtensionRevisionGrants,
  RevisionGrantError,
  type RevisionIdentity,
} from "../../src/extensions/revision-grants.js";
import { RevisionReviews } from "../../src/extensions/revision-review.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { asPlatform } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { LockService } from "../../src/infra/lock/lock.service.js";
import { createLogger } from "../../src/log.js";
import { pluginTgz } from "../helpers/plugin-packages.js";
import { runConfig, startKernel, type TestKernel } from "../helpers/runs.js";

/**
 * Revision approvals by exact package digest, including the start gate and continuity promotion.
 */

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let k: TestKernel;
let grants: ExtensionRevisionGrants;
let approvals: ExtensionRevisionApprovals;
const lines: string[] = [];

const publisher = {
  evidence: "verified",
  identity: { issuer: "https://token.actions.githubusercontent.com", identity: "repo:acme/x" },
} as const;
const purpose = { zh: "调用接口", en: "Calls the API" };

/** Stores a package of `name@version` (with or without purposes) and returns its identity. */
async function stored(
  name: string,
  version: string,
  withPurposes = true,
  device?: "service" | "host",
): Promise<{ revision: RevisionIdentity; sha256: string; bytes: Uint8Array }> {
  const bytes = await pluginTgz({
    manifest: { name, version },
    extension: {
      purposes: withPurposes,
      entry: "export default {}",
      manifest: {
        permissions: device
          ? {
              deviceAccess: {
                services: [{ value: "agents", purpose }],
                ...(device === "host" && { hostServices: [{ value: "agents", purpose }] }),
              },
            }
          : {
              network: [withPurposes ? { value: "api.example.com", purpose } : "api.example.com"],
            },
      } as never,
    },
  });
  const review = await asPlatform("store a fixture package", () =>
    k.app.get(ExtensionInstalls).ingest(null, bytes, { source: "file", ref: `${name}-${version}` }),
  );
  return {
    revision: { plugin: name, version, sha512: packageSha512(bytes) },
    sha256: review.sha256,
    bytes,
  };
}

const decisionOf = async (name: string) =>
  (await approvals.decisions()).find((d) => d.revision.plugin === name);

const epoch = async () =>
  BigInt(
    (
      await sql<{
        epoch: string;
      }>`SELECT epoch::text AS epoch FROM capybara.extension_grant_epoch`.execute(raw)
    ).rows[0]?.epoch ?? "0",
  );

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  k = await startKernel(runConfig({ pg: pgc.url, redis: rd.url }, { roles: ["api"] }), {
    logger: createLogger("debug", { write: (line) => lines.push(line) }),
  });
  grants = k.app.get(ExtensionRevisionGrants);
  approvals = k.app.get(ExtensionRevisionApprovals);
});
afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

describe("package sha512", () => {
  it("is recorded at ingest", async () => {
    const { sha256, bytes } = await stored("digest-ingest", "1.0.0");
    const row = await db
      .selectFrom("extension_packages")
      .select("sha512")
      .where("sha256", "=", sha256)
      .executeTakeFirstOrThrow();
    expect(row.sha512).toBe(createHash("sha512").update(bytes).digest("hex"));
  });

  it("is recorded when a package stored without it is stored again", async () => {
    const { sha256, bytes } = await stored("digest-repair", "1.0.0");
    await sql`UPDATE capybara.extension_packages SET sha512 = NULL WHERE sha256 = ${sha256}`.execute(
      raw,
    );
    await asPlatform("store the package again", () =>
      k.app.get(ExtensionInstalls).ingest(null, bytes, { source: "file", ref: "again" }),
    );
    const row = await db
      .selectFrom("extension_packages")
      .select("sha512")
      .where("sha256", "=", sha256)
      .executeTakeFirstOrThrow();
    expect(row.sha512).toBe(packageSha512(bytes));
  });

  it("is backfilled idempotently, passing over a package whose bytes cannot be read", async () => {
    const { sha256 } = await stored("digest-backfill", "1.0.0");
    const broken = "0".repeat(64);
    await sql`INSERT INTO capybara.extension_packages
        (sha256, name, package_name, version, size, section, blob_store, source, source_ref)
      VALUES (${broken}, 'digest-broken', '@acme/broken', '1.0.0', 1, '{}', 'pg', 'file', 'x')`.execute(
      raw,
    );
    await sql`UPDATE capybara.extension_packages SET sha512 = NULL WHERE sha256 = ${sha256}`.execute(
      raw,
    );
    const job = new PackageDigestBackfillJob(
      k.app.get(KernelDb),
      k.app.get(ExtensionBlobs),
      k.app.get(KernelConfigService),
      k.app.get(LockService),
      createLogger("error"),
    );
    expect(await job.fill()).toEqual({ filled: 1, failed: 1 });
    const filled = await db
      .selectFrom("extension_packages")
      .select(["sha256", "sha512"])
      .where("sha256", "in", [sha256, broken])
      .orderBy("sha256")
      .execute();
    expect(filled.find((r) => r.sha256 === sha256)?.sha512).toMatch(/^[0-9a-f]{128}$/);
    expect(filled.find((r) => r.sha256 === broken)?.sha512).toBeNull();
    expect(await job.fill()).toEqual({ filled: 0, failed: 1 });
    await sql`DELETE FROM capybara.extension_packages WHERE sha256 = ${broken}`.execute(raw);
  });
});

describe("package sha512 backfill cursor", () => {
  it("fills rows on both sides of the tick's start", async () => {
    const a = await stored("cursor-a", "1.0.0");
    const b = await stored("cursor-b", "1.0.0");
    const [low, high] = [a.sha256, b.sha256].sort();
    await sql`UPDATE capybara.extension_packages SET sha512 = NULL
      WHERE sha256 IN (${low as string}, ${high as string})`.execute(raw);
    const job = new PackageDigestBackfillJob(
      k.app.get(KernelDb),
      k.app.get(ExtensionBlobs),
      k.app.get(KernelConfigService),
      k.app.get(LockService),
      createLogger("error"),
    );
    // starting at the lower one: the higher row comes first, the lower one after the wrap
    expect(await job.fill(undefined, low)).toEqual({ filled: 2, failed: 0 });
  });
});

describe("revision decisions", () => {
  it("admits a catalog 13 network-only grant without replacing its review hash in catalog 14", async () => {
    const { revision, bytes } = await stored("prior-catalog", "1.0.0");
    const pkg = await readExtensionPackage(bytes, {
      maxBytes: 64 * 1024 * 1024,
      hostSdkVersion: SDK_VERSION,
    });
    const set = permissionSetOfPackage(pkg);
    const display = reviewDisplay({
      revision,
      set,
      server: true,
      host: "not_configured",
      approvalScope: { mode: "all" },
      authority: "super_admin",
      publisher,
    });
    const reviewHash = revisionReviewHash({ ...display, catalog: 13 });
    expect(revisionReviewHash(display)).not.toBe(reviewHash);
    await grants.record({
      revision,
      reviewHash,
      purposes: display.rows.map(({ key, zh, en }) => ({ key, zh, en })),
      realms: display.execution.realms,
      approvalScope: { mode: "all" },
      source: "review",
      publisher,
      approvedBy: null,
    });
    expect(
      await approvals.decideRevision({ revision, set, section: pkg.section, required: false }),
    ).toMatchObject({ status: "granted", wouldServe: true, generation: 1 });
    expect(await grants.live(revision)).toMatchObject({
      reviewHash,
      generation: 1,
      state: "approved",
    });
  });

  it("matches individual decisions for multiple subjects and exact named grants", async () => {
    const plugin = "batch-review";
    const first = await stored(plugin, "1.0.0");
    const second = { ...first.revision, sha512: "a".repeat(128) };
    const revoked = { ...first.revision, sha512: "b".repeat(128) };
    const itemId = randomUUID();
    const orgA = randomUUID();
    const orgB = randomUUID();
    await sql`INSERT INTO capybara.orgs (id, slug, name)
      VALUES (${orgA}, 'batch-grant-a', 'Batch A'), (${orgB}, 'batch-grant-b', 'Batch B')`.execute(
      raw,
    );
    await db
      .insertInto("catalog_items")
      .values({
        id: itemId,
        name: plugin,
        package_name: null,
        publisher: "fixture",
        description: "",
        latest_version: "1.0.0",
        created_by: null,
        scope: "named",
      })
      .execute();
    await asPlatform("seed a named catalog scope", () =>
      db.insertInto("catalog_item_scope_orgs").values({ item_id: itemId, org_id: orgA }).execute(),
    );
    for (const [revision, orgId] of [
      [first.revision, orgA],
      [second, orgB],
      [revoked, orgA],
    ] as const) {
      await grants.record({
        revision,
        purposes: [
          { key: "execution.full-access:server", zh: "完全访问", en: "Full access" },
          { key: "permissions.network:api.example.com", ...purpose },
        ],
        realms: { server: ["host.no-isolation"] },
        approvalScope: { mode: "named", orgs: [orgId] },
        reviewHash: `batch:${revision.sha512}`,
        source: "review",
        publisher,
        approvedBy: null,
      });
    }
    await grants.revokeKeys(first.revision, ["permissions.network:api.example.com"], null);
    await grants.revoke(revoked, null);
    const pkg = await readExtensionPackage(first.bytes, {
      maxBytes: 64 * 1024 * 1024,
      hostSdkVersion: SDK_VERSION,
    });
    const set = permissionSetOfPackage(pkg);
    const facts = (
      revision: RevisionIdentity | (Omit<RevisionIdentity, "sha512"> & { sha512: null }),
    ) => ({ revision, set, section: pkg.section, required: false });
    const subjects = [
      { facts: facts(first.revision), catalogItemId: itemId },
      { facts: facts(second), catalogItemId: itemId },
      { facts: facts(revoked), approved: first.revision, catalogItemId: itemId },
      { facts: { ...facts({ ...second, plugin: "batch-config", sha512: null }), required: true } },
    ];
    const individually = await Promise.all(
      subjects.map((subject) => approvals.decideRevision(subject.facts, subject)),
    );
    const batch = vi.spyOn(grants, "liveMany");
    try {
      const decisions = await approvals.decideRevisions(subjects);
      expect(decisions).toEqual(individually);
      expect(decisions.map((decision) => decision.status)).toEqual([
        "partially_revoked",
        "scope_exceeds_grant",
        expect.any(String),
        "unknown_digest",
      ]);
      expect(batch).toHaveBeenCalledTimes(1);
    } finally {
      batch.mockRestore();
    }
  });

  it("resolves each install against its own grant and reports the start gate", async () => {
    const { revision, sha256 } = await stored("shadow-p", "1.0.0");
    await asPlatform("install the fixture", () =>
      k.app.get(ExtensionAdminOps).install("shadow-p", sha256, null),
    );
    await sql`UPDATE capybara.extension_installs SET required = true WHERE name = 'shadow-p'`.execute(
      raw,
    );
    // a required (bootstrap) install is granted by the bootstrap approval (1.3c), never by an
    // acknowledged catalog review: it is missing its grant
    expect(await decisionOf("shadow-p")).toMatchObject({
      status: "missing_grant",
      required: true,
      wouldServe: false,
    });
    expect((await approvals.startGate()).missingRequired.map((d) => d.revision.plugin)).toContain(
      "shadow-p",
    );

    // the test host runs without isolation: the grant covers server full access (host.no-isolation)
    const rows = [
      { key: "execution.full-access:server", zh: "完全访问", en: "Full access" },
      { key: "permissions.network:api.example.com", ...purpose },
    ];
    await grants.record({
      revision,
      purposes: rows,
      realms: { server: ["host.no-isolation"] },
      reviewHash: "review-shadow",
      approvalScope: { mode: "all" },
      source: "review",
      publisher,
      approvedBy: null,
    });
    expect(await decisionOf("shadow-p")).toMatchObject({ status: "granted", wouldServe: true });
    expect(
      (await approvals.startGate()).missingRequired.map((d) => d.revision.plugin),
    ).not.toContain("shadow-p");
    // Revoking one key leaves the rest serving; revoking every key revokes the grant and the
    // revision waits for review again.
    await grants.revokeKeys(revision, ["permissions.network:api.example.com"], null);
    expect(await decisionOf("shadow-p")).toMatchObject({
      status: "partially_revoked",
      refusedKeys: ["permissions.network:api.example.com"],
      wouldServe: true,
    });
    await grants.revokeKeys(revision, ["execution.full-access:server"], null);
    expect(await decisionOf("shadow-p")).toMatchObject({
      status: "missing_grant",
      wouldServe: false,
    });
  });

  it("does not serve a realm its grant does not cover (1.3b's uncoveredForcing)", async () => {
    const { revision, sha256 } = await stored("uncovered-p", "1.0.0");
    await asPlatform("install the fixture", () =>
      k.app.get(ExtensionAdminOps).install("uncovered-p", sha256, null),
    );
    await grants.record({
      revision,
      purposes: [{ key: "permissions.network:api.example.com", ...purpose }],
      reviewHash: "review-uncovered",
      approvalScope: { mode: "all" },
      source: "review",
      publisher,
      approvedBy: null,
    });
    expect(await decisionOf("uncovered-p")).toMatchObject({
      status: "realm_uncovered",
      wouldServe: false,
      uncoveredForcing: { server: ["host.no-isolation"] },
    });
  });

  it("leaves the install running when the grant is revoked between its read and the promotion", async () => {
    const { revision, sha256, bytes } = await stored("race-p", "1.0.0");
    await asPlatform("install the fixture", () =>
      k.app.get(ExtensionAdminOps).install("race-p", sha256, null),
    );
    await grants.record({
      revision,
      purposes: [
        { key: "execution.full-access:server", zh: "完全访问", en: "Full access" },
        { key: "permissions.network:api.example.com", ...purpose },
      ],
      realms: { server: ["host.no-isolation"] },
      reviewHash: "review-race",
      approvalScope: { mode: "all" },
      source: "review",
      publisher,
      approvedBy: null,
    });
    const set = permissionSetOfPackage(
      await readExtensionPackage(bytes, {
        maxBytes: 64 * 1024 * 1024,
        hostSdkVersion: SDK_VERSION,
      }),
    );
    // the revocation commits after promoteIn's read: the store's promote then finds no live grant
    const promote = vi
      .spyOn(grants, "promote")
      .mockRejectedValueOnce(
        new RevisionGrantError("terminal", "The grant of race-p@1.0.0 is revoked"),
      );
    try {
      const outcome = await asPlatform("promote the installed revision", () =>
        k.app.get(TransactionHost).run(() => approvals.promoteInstalled(revision, set, "upgrade")),
      );
      expect(outcome).toEqual({
        status: "pending",
        reason: "The grant of race-p@1.0.0 is revoked",
      });
    } finally {
      promote.mockRestore();
    }
    const row = await db
      .selectFrom("extension_installs")
      .select(["approved_version", "candidate_version"])
      .where("name", "=", "race-p")
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ approved_version: null, candidate_version: "1.0.0" });
  });

  it("asks to republish a revision that lacks purposes", async () => {
    const { sha256 } = await stored("shadow-bare", "1.0.0", false);
    await asPlatform("install the fixture", () =>
      k.app.get(ExtensionAdminOps).install("shadow-bare", sha256, null),
    );
    expect(await decisionOf("shadow-bare")).toMatchObject({
      status: "missing_purposes",
      missingPurposes: ["permissions.network:api.example.com"],
    });
  });
});

describe("enforcing decisions", () => {
  it("refuses to admit a revision with no live grant of its own", async () => {
    const { sha256 } = await stored("legacy-gov", "1.0.0");
    await asPlatform("install the fixture", () =>
      k.app.get(ExtensionAdminOps).install("legacy-gov", sha256, null),
    );
    expect(await decisionOf("legacy-gov")).toMatchObject({
      status: "awaiting_acknowledgement",
      wouldServe: false,
    });
    expect((await approvals.startGate()).pending.map((d) => d.revision.plugin)).toContain(
      "legacy-gov",
    );
  });

  it("reports an unreadable package and keeps the other decisions; promoting it waits", async () => {
    const bad = await stored("unreadable-p", "1.0.0");
    await asPlatform("install the fixture", () =>
      k.app.get(ExtensionAdminOps).install("unreadable-p", bad.sha256, null),
    );
    const blobs = k.app.get(ExtensionBlobs);
    const real = blobs.get.bind(blobs);
    const get = vi.spyOn(blobs, "get").mockImplementation(async (sha256) => {
      if (sha256 === bad.sha256) throw new Error("storage is down");
      return real(sha256);
    });
    // the convergence report may have read it already, and one still running may cache it again:
    // drop the cached entry and keep it from coming back while the package is unreadable
    const sets = (approvals as unknown as { sets: Map<string, unknown> }).sets;
    const cache = vi
      .spyOn(sets, "set")
      .mockImplementation((key, value) =>
        key === bad.sha256 ? sets : Map.prototype.set.call(sets, key, value),
      );
    sets.delete(bad.sha256);
    try {
      const all = await approvals.decisions();
      expect(all.find((d) => d.revision.plugin === "unreadable-p")).toMatchObject({
        status: "unreadable",
        wouldServe: false,
      });
      expect(all.length).toBeGreaterThan(1);
      expect(await approvals.promote(bad.revision, { publisher })).toEqual({
        status: "pending",
        reason: "the stored package cannot be read",
      });
    } finally {
      get.mockRestore();
      cache.mockRestore();
    }
  });
});

describe("host service grant recording", () => {
  it.each([
    ["available", "operator_config"],
    ["available", "auto"],
    ["not_configured", "operator_config"],
    ["not_configured", "auto"],
    ["failing", "operator_config"],
    ["failing", "auto"],
  ] as const)("records a host grant with isolation %s via %s", async (host, source) => {
    const name = `host-${host}-${source}`.replaceAll("_", "-");
    const { revision, bytes } = await stored(name, "1.0.0", true, "host");
    const pkg = await readExtensionPackage(bytes, {
      maxBytes: 64 * 1024 * 1024,
      hostSdkVersion: SDK_VERSION,
    });
    const profile = vi
      .spyOn(k.app.get(IsolationStatusReader), "reviewProfile")
      .mockResolvedValue(host);
    try {
      await asPlatform("record a host service grant", async () => {
        if (source === "operator_config") {
          const service = k.app.get(BootstrapReviewService);
          const inputs: BootstrapRevisionInput[] = [
            {
              name,
              version: revision.version,
              sha512: revision.sha512,
              origin: "manifest",
              required: true,
              builtin: false,
              scope: "all",
              artifact: { kind: "extension", pkg },
            },
          ];
          const batch = await service.review(inputs);
          expect(batch.host).toBe(host);
          const result = await service.approve(inputs, batch.hash, "config");
          expect(result.granted).toEqual([{ name, version: revision.version, generation: 1 }]);
        } else {
          const result = await k.app.get(RevisionReviews).autoGrant({
            revision,
            pkg,
            set: permissionSetOfPackage(pkg),
            approvalScope: { mode: "all" },
          });
          expect(result).toEqual({ status: "granted", generation: 1 });
        }
      });
    } finally {
      profile.mockRestore();
    }
    const recorded = await grants.live(revision);
    expect(recorded).toMatchObject({ source, state: "approved" });
    expect(recorded?.keys).toContain("permissions.deviceaccess.host:agents");
    expect(recorded?.realms).toEqual({
      device: ["permissions.deviceaccess.host:agents"],
      ...(host === "not_configured" && { server: ["host.no-isolation"] }),
    });
  });
});

describe("promotion", () => {
  // These upgrades exercise continuity on an isolated host. A host without isolation
  // requires server full access even for the network-only fixture.
  beforeAll(() => {
    const host = vi
      .spyOn(k.app.get(IsolationStatusReader), "hostIsolation")
      .mockResolvedValue("available");
    return () => host.mockRestore();
  });

  it.each([false, true])(
    "continues only when no device acknowledgement is needed (host service: %s)",
    async (host) => {
      const name = host ? "local-agents-fixture" : "device-access-fixture";
      const device = host ? "host" : "service";
      const a = await stored(name, "1.0.0", true, device);
      const b = await stored(name, "2.0.0", true, device);
      await asPlatform("install the serving package", () =>
        k.app.get(ExtensionAdminOps).install(name, a.sha256, null),
      );
      const service = "permissions.deviceaccess:agents";
      const hostKey = "permissions.deviceaccess.host:agents";
      const set = permissionSetOfPackage(
        await readExtensionPackage(b.bytes, {
          maxBytes: 64 * 1024 * 1024,
          hostSdkVersion: SDK_VERSION,
        }),
      );
      const { rows, missing } = purposeRowsOf(set);
      expect(missing).toEqual([]);
      const realms = { server: [service], ...(host && { device: [hostKey] }) };
      await grants.record({
        revision: a.revision,
        purposes: [
          ...rows,
          ...Object.keys(realms).map((realm) => ({
            key: `execution.full-access:${realm}`,
            ...purpose,
          })),
        ],
        realms,
        reviewHash: "source",
        approvalScope: { mode: "all" },
        source: "review",
        publisher,
        approvedBy: null,
      });
      await approvals.promote(a.revision, { publisher });
      const before = await grants.installRevisions(name);
      const plan = await k.app
        .get(TransactionHost)
        .run(() => approvals.prepareForCutover(b.revision, set, { publisher }, "upgrade"));
      if (!host) {
        expect(plan).toMatchObject({ status: "prepared", continued: true });
        expect(await approvals.promote(b.revision, { publisher })).toMatchObject({
          status: "promoted",
        });
        expect((await grants.live(b.revision))?.realms).toEqual({});
        return;
      }
      expect(plan).toMatchObject({
        status: "pending",
        reason: expect.stringMatching(/full access/i),
      });
      expect(await grants.installRevisions(name)).toEqual(before);
      expect(await approvals.promote(b.revision, { publisher })).toMatchObject({
        status: "pending",
        reason: expect.stringMatching(/full access/i),
      });
      expect(await grants.installRevisions(name)).toMatchObject({
        approved: before.approved,
        candidate: b.revision,
      });
      expect(await grants.live(b.revision)).toBeUndefined();
    },
  );

  it("rechecks pending provider services during initial and periodic convergence", async () => {
    const name = "pending-provider";
    const { revision, sha256 } = await stored(name, "1.0.0");
    await asPlatform("install the fixture", () =>
      k.app.get(ExtensionAdminOps).install(name, sha256, null),
    );
    const grant = await grants.record({
      revision,
      purposes: [{ key: "execution.full-access:server", ...purpose }],
      realms: { server: ["host.no-isolation"] },
      reviewHash: "review-before-transport",
      approvalScope: { mode: "all" },
      source: "review",
      publisher,
      approvedBy: null,
    });
    await sql`UPDATE capybara.extension_revision_grants
      SET realms = '{"server":["execution.provider.unsupported:device-provider@2"]}'::jsonb
      WHERE plugin = ${name}`.execute(raw);
    await sql`UPDATE capybara.extension_installs SET desired_state = 'enabled',
      approved_version = ${revision.version}, approved_sha512 = ${revision.sha512},
      approved_generation = ${grant.generation}
      WHERE name = ${name}`.execute(raw);
    const stops = vi.spyOn(grants, "owePendingProviderStops");
    try {
      for (const periodic of [false, true]) {
        stops.mockClear();
        await k.app.get(ExtensionHost).converge(periodic);
        expect(stops).toHaveBeenCalledWith(revision, grant.generation);
      }
    } finally {
      stops.mockRestore();
    }
  });

  it("leaves an unqualified device provider grant pending on promotion", async () => {
    const name = "legacy-device-provider";
    const a = await stored(name, "1.0.0");
    const b = await stored(name, "2.0.0");
    await asPlatform("install the serving package", () =>
      k.app.get(ExtensionAdminOps).install(name, a.sha256, null),
    );
    await grants.record({
      revision: b.revision,
      purposes: [{ key: "execution.full-access:server", ...purpose }],
      realms: { server: ["host.no-isolation"] },
      reviewHash: "old",
      approvalScope: { mode: "all" },
      source: "review",
      publisher,
      approvedBy: null,
    });
    // Reproduce a pre-17 row without routing it through today's grant writer.
    await sql`UPDATE capybara.extension_revision_grants
      SET realms = '{"server":["execution.provider.unsupported:device-provider@2"]}'::jsonb,
          keys = '["execution.full-access:server","provides:device-provider@2","permissions.dialin:capybara-device/10"]'::jsonb
      WHERE plugin = ${name}`.execute(raw);
    const before = await grants.installRevisions(name);
    expect(await approvals.promote(b.revision, { publisher })).toMatchObject({
      status: "pending",
      reason: expect.stringMatching(/review.*server/),
    });
    expect((await grants.installRevisions(name)).approved).toEqual(before.approved);
  });

  it("keeps a candidate with an incomplete historical grant pending", async () => {
    const name = "old-continuity";
    const a = await stored(name, "1.0.0");
    const b = await stored(name, "2.0.0", true, "host");
    await asPlatform("install the serving package", () =>
      k.app.get(ExtensionAdminOps).install(name, a.sha256, null),
    );
    await grants.record({
      revision: b.revision,
      purposes: [],
      reviewHash: "old",
      approvalScope: { mode: "all" },
      source: "review",
      publisher,
      approvedBy: null,
    });
    await sql`UPDATE capybara.extension_revision_grants
      SET keys = '["permissions.deviceaccess.host:agents"]'::jsonb
      WHERE plugin = ${name}`.execute(raw);
    expect(await approvals.promote(b.revision, { publisher })).toMatchObject({
      status: "pending",
      reason: "review missing full access for device",
    });
  });

  it("prepares continuity without publishing either a serving or a review pointer", async () => {
    const name = "prepare-continuity";
    const a = await stored(name, "1.0.0");
    const b = await stored(name, "2.0.0");
    await asPlatform("install the serving package", () =>
      k.app.get(ExtensionAdminOps).install(name, a.sha256, null),
    );
    await grants.record({
      revision: a.revision,
      purposes: [{ key: "permissions.network:api.example.com", ...purpose }],
      reviewHash: "source",
      approvalScope: { mode: "optional" },
      source: "review",
      publisher,
      approvedBy: null,
    });
    await approvals.promote(a.revision, { publisher });
    const before = await grants.installRevisions(name);
    const set = permissionSetOfPackage(
      await readExtensionPackage(b.bytes, {
        maxBytes: 64 * 1024 * 1024,
        hostSdkVersion: SDK_VERSION,
      }),
    );
    const tx = k.app.get(TransactionHost);
    const prepare = () => approvals.prepareForCutover(b.revision, set, { publisher }, "upgrade");
    await expect(
      tx.run(async () => {
        expect(await prepare()).toMatchObject({ status: "prepared", continued: true });
        throw new Error("Catalog approval failed");
      }),
    ).rejects.toThrow("Catalog approval failed");
    expect(await grants.live(b.revision)).toBeUndefined();
    expect(await grants.installRevisions(name)).toEqual(before);
    expect(await tx.run(prepare)).toMatchObject({ status: "prepared", continued: true });
    expect(await grants.live(b.revision)).toBeUndefined();
    expect(await grants.installRevisions(name)).toEqual(before);
    const serving = await db
      .updateTable("extension_installs")
      .set({ desired_state: "enabled" })
      .where("name", "=", name)
      .returningAll()
      .executeTakeFirstOrThrow();
    const attempts = k.app.get(InstallAttempts);
    const stage = () =>
      attempts.prepare({
        plugin: name,
        previousSha: a.sha256,
        sha256: b.sha256,
        installGeneration: serving.install_generation,
        permissions: set,
        configHash: "fixture",
        drainSeconds: 30,
        continuity: { publisher },
      });
    // Model the grant part of a failed publication inside one rollback-only transaction.
    await expect(
      tx.run(async () => {
        const snapshot = k.app.get(KernelDb).db;
        const peers = await snapshot
          .updateTable("extension_replica_isolation")
          .set({
            state: "available",
            cutover_protocol: CUTOVER_PROTOCOL,
            cutover_incarnation: sql<string>`gen_random_uuid()`,
            cutover_reported_at: sql<Date>`now()`,
            heartbeat_at: sql<Date>`now()`,
          })
          .returningAll()
          .execute();
        const staged = await stage();
        await snapshot
          .updateTable("extension_install_attempts")
          .set({ migrated_at: sql<Date>`clock_timestamp()` })
          .where("id", "=", staged.attemptId)
          .execute();
        for (const phase of ["warming", "freezing"] as const) {
          for (const peer of peers) {
            if (!peer.cutover_incarnation) throw new Error("Missing incarnation");
            expect(
              await attempts.acknowledge(
                staged,
                {
                  replicaId: peer.replica_id,
                  incarnation: peer.cutover_incarnation,
                  targetsHash: "ready",
                },
                phase,
              ),
            ).toBe(true);
          }
          if (phase === "warming") expect(await attempts.freeze(staged)).toBe(true);
        }
        const grant = await attempts.publish(staged, { publisher }, async () => {});
        expect(grant.source).toBe("continuity");
        expect((await grants.live(b.revision))?.reviewHash).toBe(grant.reviewHash);
        expect((await grants.installRevisions(name)).approved).toMatchObject(b.revision);
        throw new Error("Catalog rejected publication");
      }),
    ).rejects.toThrow("Catalog rejected publication");
    expect(await grants.live(b.revision)).toBeUndefined();
    expect(await grants.installRevisions(name)).toEqual(before);
    const permit = await tx.run(stage);
    expect(
      await db
        .selectFrom("extension_install_attempts")
        .selectAll()
        .where("id", "=", permit.attemptId)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({
      previous_version: a.revision.version,
      previous_sha512: a.revision.sha512,
      previous_generation: serving.approved_generation,
      target_generation: null,
      review_hash: expect.stringMatching(/^continuity:/),
    });
    expect(
      await ensureMigrated(
        {
          db,
          dbUrl: pgc.url,
          // No migration directory: the extension's login is never resolved
          extensionDb: () => Promise.reject(new Error("No extension migration expected")),
          bus: { publish: async () => {} },
        },
        name,
        b.sha256,
        undefined,
        permit,
      ),
    ).toBe("migrated");
    expect(await mayPrewarmInstall(db, permit)).toBe(true);
    expect(await grants.live(b.revision)).toBeUndefined();
    await expect(
      tx.run(async () => {
        await grants.record({
          revision: b.revision,
          purposes: [{ key: "permissions.network:api.example.com", ...purpose }],
          reviewHash: "independent",
          approvalScope: { mode: "optional" },
          source: "review",
          publisher,
          approvedBy: null,
        });
        await grants.revoke(b.revision, null);
        expect(await mayPrewarmInstall(k.app.get(KernelDb).db, permit)).toBe(false);
        throw new Error("Undo independent review");
      }),
    ).rejects.toThrow("Undo independent review");
    await attempts.abort(name, permit.attemptId);
    expect(await mayPrewarmInstall(db, permit)).toBe(false);
    await db
      .updateTable("extension_installs")
      .set({ desired_state: "disabled" })
      .where("name", "=", name)
      .execute();
    await grants.revoke(a.revision, null);
    await asPlatform("install after abandoning preparation", () =>
      k.app.get(ExtensionAdminOps).install(name, b.sha256, null),
    );
    expect(await grants.installRevisions(name)).toMatchObject({ candidate: b.revision });
  });

  it("promotes under its own grant, continues to a later revision, and rolls back to its own grant", async () => {
    const v1 = await stored("promote-p", "1.0.0");
    const v2 = await stored("promote-p", "2.0.0");
    const v3 = await stored("promote-p", "3.0.0");
    await asPlatform("install the fixture", () =>
      k.app.get(ExtensionAdminOps).install("promote-p", v1.sha256, null),
    );
    await grants.record({
      revision: v1.revision,
      purposes: [{ key: "permissions.network:api.example.com", ...purpose }],
      reviewHash: "review-v1",
      approvalScope: { mode: "optional" },
      source: "review",
      publisher,
      approvedBy: null,
    });
    expect(await approvals.promote(v1.revision, { publisher })).toMatchObject({
      status: "promoted",
      continued: false,
    });

    vi.mocked(k.app.get(IsolationStatusReader).hostIsolation).mockResolvedValueOnce(
      "not_configured",
    );
    expect(await approvals.promote(v2.revision, { publisher })).toMatchObject({
      status: "pending",
      reason: expect.stringMatching(/full access.*server/),
    });
    expect(await grants.live(v2.revision)).toBeUndefined();

    const before = await epoch();
    const continued = await approvals.promote(v2.revision, { publisher });
    expect(await epoch()).toBe(before + 1n);
    expect(continued).toMatchObject({
      status: "promoted",
      continued: true,
      grant: {
        source: "continuity",
        authority: "super_admin",
        approvalScope: { mode: "optional" },
        continuedFrom: { ...v1.revision, generation: 1 },
      },
    });
    expect((await grants.installRevisions("promote-p")).approved).toEqual({
      ...v2.revision,
      generation: 1,
    });

    // Another publisher is not a continuation: the revision waits as the candidate.
    const refused = await approvals.promote(v3.revision, {
      publisher: { evidence: "verified", identity: { issuer: "x", identity: "someone-else" } },
    });
    expect(refused).toMatchObject({
      status: "pending",
      reason: "continuity needs the same verified publisher",
    });
    expect(await grants.installRevisions("promote-p")).toMatchObject({
      approved: { ...v2.revision },
      candidate: v3.revision,
    });
    expect(await grants.live(v3.revision)).toBeUndefined();

    // A rollback rechecks the selected revision's own grant.
    expect(await approvals.promote(v1.revision, { publisher })).toMatchObject({
      status: "promoted",
      continued: false,
    });
    expect((await grants.installRevisions("promote-p")).approved).toEqual({
      ...v1.revision,
      generation: 1,
    });
  });

  it("leaves a revision pending, without throwing, for every refusal", async () => {
    const v1 = await stored("refusals", "1.0.0");
    const v2 = await stored("refusals", "2.0.0");
    const v3 = await stored("refusals", "3.0.0");
    const v4 = await stored("refusals", "4.0.0");
    await asPlatform("install the fixture", () =>
      k.app.get(ExtensionAdminOps).install("refusals", v1.sha256, null),
    );
    const rows = [{ key: "permissions.network:api.example.com", ...purpose }];
    const review = (revision: RevisionIdentity, reviewHash: string) =>
      grants.record({
        revision,
        purposes: rows,
        reviewHash,
        approvalScope: { mode: "all" },
        source: "review",
        publisher,
        approvedBy: null,
      });
    await review(v1.revision, "r1");
    await approvals.promote(v1.revision, { publisher });

    // its own grant was revoked: a new review, never continuity
    await review(v2.revision, "r2");
    await grants.revoke(v2.revision, null);
    expect(await approvals.promote(v2.revision, { publisher })).toEqual({
      status: "pending",
      reason: "its grant is revoked; it needs a new review",
    });
    // a rollback to a revision without its own grant never continues a newer one
    expect(await approvals.promote(v3.revision, { publisher }, "rollback")).toEqual({
      status: "pending",
      reason: "a rollback is served only under its own grant",
    });
    // the digest is not recorded yet
    await sql`UPDATE capybara.extension_packages SET sha512 = NULL WHERE sha256 = ${v4.sha256}`.execute(
      raw,
    );
    expect(await approvals.promote(v4.revision, { publisher })).toEqual({
      status: "pending",
      reason: "the package digest is not recorded",
    });
    await sql`UPDATE capybara.extension_packages SET sha512 = ${v4.revision.sha512}
      WHERE sha256 = ${v4.sha256}`.execute(raw);
    // the source is revoked between the check and the record
    const source = await grants.live(v1.revision);
    const live = vi
      .spyOn(grants, "live")
      .mockImplementation(async (revision) => (revision.version === "1.0.0" ? source : undefined));
    await grants.revoke(v1.revision, null);
    try {
      expect(await approvals.promote(v4.revision, { publisher })).toMatchObject({
        status: "pending",
        reason: expect.stringContaining("Continuity needs a live grant"),
      });
    } finally {
      live.mockRestore();
    }
    expect(await grants.live(v4.revision)).toBeUndefined();
    expect((await grants.installRevisions("refusals")).candidate).toEqual(v4.revision);
  });

  it("leaves a revision pending when no approved revision has a live grant", async () => {
    const v1 = await stored("promote-none", "1.0.0");
    await asPlatform("install the fixture", () =>
      k.app.get(ExtensionAdminOps).install("promote-none", v1.sha256, null),
    );
    expect(await approvals.promote(v1.revision, { publisher })).toEqual({
      status: "pending",
      reason: "no live grant to continue",
    });
    expect((await grants.installRevisions("promote-none")).candidate).toEqual(v1.revision);
  });
});
