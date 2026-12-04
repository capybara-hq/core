import { createHash } from "node:crypto";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { ExtensionAdminOps } from "../../src/extensions/admin-ops.js";
import { ExtensionBlobs, packageSha512 } from "../../src/extensions/blobs.js";
import { ExtensionInstalls } from "../../src/extensions/installs.js";
import { PackageDigestBackfillJob } from "../../src/extensions/package-digest.job.js";
import { ExtensionRevisionApprovals } from "../../src/extensions/revision-approvals.js";
import {
  ExtensionRevisionGrants,
  type RevisionIdentity,
} from "../../src/extensions/revision-grants.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { asPlatform } from "../../src/infra/database/org-scope.js";
import { LockService } from "../../src/infra/lock/lock.service.js";
import { createLogger } from "../../src/log.js";
import { pluginTgz } from "../helpers/plugin-packages.js";
import { runConfig, startKernel, type TestKernel } from "../helpers/runs.js";

/**
 * Shadow revision approvals (plan task 1.2b): package sha512 at ingest and its backfill, the
 * per-revision decisions next to the legacy approval, the start gate facts, and promotion with
 * continuity. Nothing refuses: the legacy snapshots keep governing admission.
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
): Promise<{ revision: RevisionIdentity; sha256: string; bytes: Uint8Array }> {
  const bytes = await pluginTgz({
    manifest: { name, version },
    extension: {
      entry: "export default {}",
      manifest: {
        permissions: {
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

describe("shadow decisions", () => {
  it("resolves each install against its own grant and reports the start gate, refusing nothing", async () => {
    const { revision, sha256 } = await stored("shadow-p", "1.0.0");
    await asPlatform("install the fixture", () =>
      k.app.get(ExtensionAdminOps).install("shadow-p", sha256, null),
    );
    await sql`UPDATE capybara.extension_installs SET required = true WHERE name = 'shadow-p'`.execute(
      raw,
    );
    expect(await decisionOf("shadow-p")).toMatchObject({
      status: "missing_grant",
      required: true,
      wouldServe: false,
    });
    expect((await approvals.startGate()).missingRequired.map((d) => d.revision.plugin)).toContain(
      "shadow-p",
    );

    const rows = [{ key: "permissions.network:api.example.com", ...purpose }];
    await grants.record({
      revision,
      purposes: rows,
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
    // Revoking its only key revokes the grant: the revision waits for review again.
    await grants.revokeKeys(revision, ["permissions.network:api.example.com"], null);
    expect(await decisionOf("shadow-p")).toMatchObject({
      status: "missing_grant",
      wouldServe: false,
    });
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

  it("reports the start gate in the log after the installs converge, and keeps serving", async () => {
    // Each install above converged the host; the report runs in the background.
    await vi.waitFor(() =>
      expect(lines.some((line) => line.includes("shadow revision grants"))).toBe(true),
    );
  });
});

describe("promotion", () => {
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
