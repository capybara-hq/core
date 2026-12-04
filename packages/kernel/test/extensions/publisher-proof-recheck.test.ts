import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  type FakeNpmRegistry,
  startFakeNpmRegistry,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { OFFICIAL_MARKETPLACE_ID } from "../../src/catalog/publisher-policy.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { ExtensionBlobs } from "../../src/extensions/blobs.js";
import { type DesiredExtension, ExtensionInstalls } from "../../src/extensions/installs.js";
import {
  installedExtensionTier,
  publisherProofMissing,
} from "../../src/extensions/isolated/tier.js";
import {
  PUBLISHER_PROOF_RETRY_MS,
  PublisherProofRecheckJob,
} from "../../src/extensions/publisher-proof.job.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { asPlatform } from "../../src/infra/database/org-scope.js";
import { LockService } from "../../src/infra/lock/lock.service.js";
import { createLogger } from "../../src/log.js";
import { pluginTgz } from "../helpers/plugin-packages.js";
import { runConfig, startKernel, type TestKernel } from "../helpers/runs.js";

/**
 * Official-marketplace installs imported before the kernel recorded publisher proofs: the recheck
 * job records a verified proof (the revision is then trusted), leaves a revision without
 * attestations or with a different digest refused with the "proof missing" reason, and never
 * trusts package bytes that do not match the recorded integrity.
 */

// Real npm attestations of an official release (also used by catalog/provenance.test.ts).
const attestations = JSON.parse(
  readFileSync(
    new URL("../catalog/fixtures/unenrolled-but-provenanced-object-store-s3.json", import.meta.url),
    "utf8",
  ),
);
const SIGNED = {
  name: "@capybara-hq/plugin-object-store-s3",
  version: "0.1.0-rc.13",
  integrity:
    "sha512-J0bhmRafIoifcZsI6ESTTKClZMSN/cPLVFKfVBIjGTzhGcZobAuTY5+m+j3zMeZCQcEzirBhtF3t76KpslWTZg==",
};
const OTHER_INTEGRITY = `sha512-${Buffer.alloc(64, 1).toString("base64")}`;

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let reg: FakeNpmRegistry;
let k: TestKernel;
let job: PublisherProofRecheckJob;
const publish = vi.fn(async () => {});

/** An enabled install of an official marketplace revision recorded without a publisher proof. */
async function preProofInstall(
  name: string,
  npm: { name: string; version: string; integrity: string },
): Promise<void> {
  const bytes = await pluginTgz({
    manifest: { name, version: npm.version },
    extension: { entry: "export default {}" },
  });
  const { sha256 } = await asPlatform("store a fixture package", () =>
    k.app.get(ExtensionInstalls).ingest(null, bytes, { source: "file", ref: name }),
  );
  const itemId = randomUUID();
  await db
    .insertInto("catalog_items")
    .values({
      id: itemId,
      name,
      package_name: npm.name,
      publisher: "capybara",
      description: name,
      latest_version: npm.version,
      updated_at: new Date(),
      marketplace_id: OFFICIAL_MARKETPLACE_ID,
    })
    .execute();
  await db
    .insertInto("catalog_item_versions")
    .values({
      item_id: itemId,
      version: npm.version,
      manifest: JSON.stringify({ name, version: npm.version }),
      source: "marketplace",
      source_ref: `${OFFICIAL_MARKETPLACE_ID}:${npm.name}@${npm.version}`,
      integrity: npm.integrity,
      source_detail: JSON.stringify({ registry: reg.url }),
      object_prefix: null,
      extension_sha256: sha256,
      files: JSON.stringify([]),
      size: 1,
      imported_by: null,
    })
    .execute();
  await db
    .insertInto("extension_installs")
    .values({
      name,
      sha256,
      version: npm.version,
      source: "catalog",
      desired_state: "enabled",
      migrated_sha: null,
      installed_by: null,
      installed_at: new Date(),
      updated_by: null,
      updated_at: new Date(),
      catalog_item_id: itemId,
      enabled_at: new Date(),
    })
    .execute();
}

const desired = async (name: string): Promise<DesiredExtension> => {
  const all = await k.app.get(ExtensionInstalls).desired();
  const found = all.find((d) => d.name === name);
  if (!found) throw new Error(`no install ${name}`);
  return found;
};
const noBootstrap = async (): Promise<never> => {
  throw new Error("not a bootstrap plugin");
};
const tier = async (name: string, verifyBytes = false) =>
  installedExtensionTier(await desired(name), noBootstrap, k.app.get(ExtensionBlobs), verifyBytes);

beforeAll(async () => {
  [pgc, rd, reg] = await Promise.all([
    startTestPostgres(),
    startTestRedis(),
    startFakeNpmRegistry({
      packages: [
        {
          name: SIGNED.name,
          version: SIGNED.version,
          tgz: new Uint8Array([1]),
          integrity: SIGNED.integrity,
          attestations,
        },
        // Published with a token: no attestations (404).
        { name: "@capybara-hq/plugin-proof-none", version: "1.0.0", tgz: new Uint8Array([2]) },
      ],
    }),
  ]);
  raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        roles: ["api"],
        packages: { npmRegistry: reg.url },
        marketplaces: { allowInsecureLoopback: true },
      },
    ),
    { env: {}, logger: createLogger("debug", { write: () => {} }) },
  );
  job = new PublisherProofRecheckJob(
    k.app.get(KernelDb),
    { publish },
    k.app.get(KernelConfigService),
    k.app.get(LockService),
    createLogger("debug", { write: () => {} }),
  );
  await preProofInstall("proof-signed", SIGNED);
  await preProofInstall("proof-none", {
    name: "@capybara-hq/plugin-proof-none",
    version: "1.0.0",
    integrity: OTHER_INTEGRITY,
  });
  // The registry's attestations are for another digest than the one this install recorded.
  await preProofInstall("proof-mismatch", { ...SIGNED, integrity: OTHER_INTEGRITY });
});
afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop(), reg?.stop()]);
});

describe("publisher proof recheck", () => {
  it("records a verified proof once and leaves unverifiable revisions refused", async () => {
    for (const name of ["proof-signed", "proof-none", "proof-mismatch"]) {
      expect(await tier(name)).toBe("refused");
      expect(publisherProofMissing(await desired(name))).toBe(true);
    }

    expect(await job.run()).toEqual({ recorded: 1, failed: 2 });
    expect(publish).toHaveBeenCalledTimes(1);

    // The verified revision is trusted on the next convergence.
    expect(await tier("proof-signed")).toBe("trusted");
    expect(publisherProofMissing(await desired("proof-signed"))).toBe(false);
    expect((await desired("proof-signed")).catalogEvidence?.proof).toMatchObject({
      checked: true,
      revision: SIGNED,
    });
    // Its stored bytes are not the attested tarball: the load-time integrity check still refuses.
    expect(await tier("proof-signed", true)).toBe("refused");

    // No attestations, or attestations for another digest: still refused, with the named reason.
    for (const name of ["proof-none", "proof-mismatch"]) {
      expect(await tier(name)).toBe("refused");
      expect(publisherProofMissing(await desired(name))).toBe(true);
    }
    const failure = await db
      .selectFrom("catalog_item_versions")
      .innerJoin("catalog_items", "catalog_items.id", "catalog_item_versions.item_id")
      .select("catalog_item_versions.source_detail")
      .where("catalog_items.name", "=", "proof-none")
      .executeTakeFirstOrThrow();
    expect(failure.source_detail).toMatchObject({
      registry: reg.url,
      publisherProofCheck: { reason: expect.stringContaining("no provenance") },
    });

    // A second pass fetches nothing: the proof is recorded, the failures wait for their retry.
    const fetched = reg.requests.length;
    expect(await job.run()).toEqual({ recorded: 0, failed: 0 });
    expect(reg.requests.length).toBe(fetched);
    expect(publish).toHaveBeenCalledTimes(1);

    // After the retry window the failures are checked again (and fail again).
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + PUBLISHER_PROOF_RETRY_MS + 1000);
    try {
      expect(await job.run()).toEqual({ recorded: 0, failed: 2 });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("fetches nothing under the super admin's pin-only choice", async () => {
    await db
      .insertInto("deployment_settings")
      .values({
        key: "officialPublisherProof",
        value: JSON.stringify("pin-only"),
        updated_by: null,
        updated_at: new Date(),
      })
      .onConflict((oc) => oc.column("key").doUpdateSet({ value: JSON.stringify("pin-only") }))
      .execute();
    const fetched = reg.requests.length;
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2 * PUBLISHER_PROOF_RETRY_MS);
    try {
      expect(await job.run()).toEqual({ recorded: 0, failed: 0 });
    } finally {
      vi.restoreAllMocks();
    }
    expect(reg.requests.length).toBe(fetched);
  });
});
