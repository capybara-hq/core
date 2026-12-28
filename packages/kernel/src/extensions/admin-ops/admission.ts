import { createHash } from "node:crypto";
import {
  OFFICIAL_MARKETPLACE_ID,
  officialPublisherProofMode,
} from "../../catalog/publisher-policy.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import { KERNEL_FIXTURE_TRUST } from "../../lifecycle/tokens.js";
import type { OfficialPublisherProof } from "../../packages/official-publisher.js";
import type { LoadedBootstrapManifest } from "../bootstrap-extra.js";
import { recordedBootstrapPins } from "../bootstrap-recorded-pins.js";
import type { DesiredExtension } from "../installs.js";
import {
  assertPlacementFits,
  BootstrapPinMovedError,
  type ExtensionTier,
  installedExtensionTier,
  type PinOnlyAdmission,
  publisherProofMissing,
  publisherProofRefusal,
} from "../isolated/tier.js";
import { testIsolatedPointsFor } from "../isolation-test-seam.js";
import { STORAGE_PLUGIN, verifyStorageArchive } from "../personal-storage.js";
import type { RevisionGrant } from "../revision-grants.js";
import { readGrantSurfaceBySha256 } from "../revocation-leases.js";
import type { ExtensionAdminOpsHost } from "./host.js";
import type {
  CatalogRevisionEvidenceRow,
  InstallVerifiedEvidence,
  LockedCatalogItemRow,
  RevisionAdmissionInput,
} from "./types.js";

function pinOnlyAdmission(
  host: ExtensionAdminOpsHost,
  pendingGrant?: RevisionGrant,
): PinOnlyAdmission | undefined {
  const grants = host.reviewedGrants;
  if (!grants && !pendingGrant) return undefined;
  return {
    mode: () => officialPublisherProofMode(host.db),
    reviewedGrant: async (revision) => {
      const stored = grants ? await grants.reviewedGrant(revision) : undefined;
      if (stored) return stored;
      if (
        pendingGrant &&
        pendingGrant.revision.plugin === revision.plugin &&
        pendingGrant.revision.version === revision.version &&
        pendingGrant.revision.sha512 === revision.sha512
      ) {
        return pendingGrant;
      }
      return undefined;
    },
  };
}

async function admissionRefused(
  host: ExtensionAdminOpsHost,
  candidate: DesiredExtension,
): Promise<ApiError> {
  if (publisherProofMissing(candidate)) {
    const mode = await officialPublisherProofMode(host.db);
    return new ApiError("extension.admission_refused", publisherProofRefusal(mode).detail);
  }
  const marketplace = candidate.marketplaceId ?? candidate.catalogEvidence?.marketplaceId;
  if (candidate.source === "catalog" && marketplace === OFFICIAL_MARKETPLACE_ID) {
    return new ApiError(
      "extension.admission_refused",
      `Extension ${candidate.name} ${candidate.version} did not pass trust admission for the official marketplace; import a verified release from the official marketplace instead`,
    );
  }
  return new ApiError(
    "extension.admission_refused",
    `Extension ${candidate.name} ${candidate.version} did not pass trust admission`,
  );
}

async function loadCatalogRevision(
  db: KernelSchemaDb,
  input: RevisionAdmissionInput,
): Promise<CatalogRevisionEvidenceRow | undefined> {
  if (input.catalogRevision !== undefined) return input.catalogRevision;
  if (!input.lookupCatalogRevision || input.catalogItemId === null) return undefined;
  return db
    .selectFrom("catalog_item_versions")
    .select(["version", "source", "integrity", "source_detail"])
    .where("item_id", "=", input.catalogItemId)
    .where("version", "=", input.version)
    .where("extension_sha256", "=", input.sha256)
    .executeTakeFirst();
}

async function loadCatalogItem(
  db: KernelSchemaDb,
  catalogItemId: string | null,
  lockedItem: LockedCatalogItemRow | undefined,
): Promise<LockedCatalogItemRow | undefined> {
  if (catalogItemId === null) return undefined;
  if (lockedItem !== undefined) return lockedItem;
  return db
    .selectFrom("catalog_items")
    .select(["marketplace_id", "package_name"])
    .where("id", "=", catalogItemId)
    .executeTakeFirst();
}

function matchVerifiedProof(
  evidence: InstallVerifiedEvidence | undefined,
  catalogRevision: CatalogRevisionEvidenceRow | undefined,
  catalogItem: LockedCatalogItemRow | undefined,
): OfficialPublisherProof | undefined {
  const suppliedProof = evidence?.proof;
  if (
    suppliedProof !== undefined &&
    catalogRevision !== undefined &&
    catalogItem?.package_name != null &&
    suppliedProof.revision.name === catalogItem.package_name &&
    suppliedProof.revision.version === catalogRevision.version &&
    suppliedProof.revision.integrity === catalogRevision.integrity
  ) {
    return suppliedProof;
  }
  return undefined;
}

function matchPendingGrant(
  evidence: InstallVerifiedEvidence | undefined,
  name: string,
  version: string,
  sha512: string | null,
): RevisionGrant | undefined {
  const suppliedGrant = evidence?.reviewedGrant?.();
  if (
    suppliedGrant !== undefined &&
    sha512 !== null &&
    suppliedGrant.revision.plugin === name &&
    suppliedGrant.revision.version === version &&
    suppliedGrant.revision.sha512 === sha512
  ) {
    return suppliedGrant;
  }
  return undefined;
}

function buildDesiredCandidate(
  input: RevisionAdmissionInput,
  catalogRevision: CatalogRevisionEvidenceRow | undefined,
  catalogItem: LockedCatalogItemRow | undefined,
  verifiedProof: OfficialPublisherProof | undefined,
): DesiredExtension {
  return {
    name: input.name,
    sha256: input.sha256,
    version: input.version,
    source: input.source,
    required: input.required,
    migratedSha: input.migratedSha,
    sha512: input.sha512,
    catalogItemId: input.catalogItemId,
    blobStore: input.blobStore,
    section: input.section,
    marketplaceId: catalogItem?.marketplace_id ?? null,
    ...(catalogRevision !== undefined && {
      catalogEvidence: {
        marketplaceId: catalogItem?.marketplace_id ?? null,
        npmName: catalogItem?.package_name ?? null,
        version: catalogRevision.version,
        source: catalogRevision.source,
        integrity: catalogRevision.integrity,
        proof: catalogRevision.source_detail?.publisherProof ?? verifiedProof,
      },
    }),
  };
}

function isPinnedStorageBootstrapEntry(
  manifest: LoadedBootstrapManifest,
  name: string,
  blobStore: "pg" | "object" | undefined,
  version: string,
  sha512: string | null,
): { required: boolean } | undefined {
  const pin = manifest.plugins.find((p) => p.name === name);
  if (
    blobStore !== "pg" ||
    manifest.extra?.plugins.includes(name) ||
    !pin?.required ||
    pin.source !== "npm" ||
    pin.npm !== "@capybara-hq/plugin-object-store-s3" ||
    pin.version !== version ||
    pin.integrity !== `sha512-${Buffer.from(sha512 ?? "", "hex").toString("base64")}`
  ) {
    return undefined;
  }
  return pin;
}

async function verifyPersonalStorageRevision(
  host: ExtensionAdminOpsHost,
  candidate: DesiredExtension,
  manifestForBootstrap: () => Promise<LoadedBootstrapManifest>,
  readBytes: () => Promise<Uint8Array>,
): Promise<void> {
  // Bootstrap writes the required flag after install and enable. Check its
  // manifest here and check the persisted flag again before any activation.
  const manifest = await manifestForBootstrap();
  const pin = isPinnedStorageBootstrapEntry(
    manifest,
    candidate.name,
    candidate.blobStore,
    candidate.version,
    candidate.sha512,
  );
  if (!pin) throw await admissionRefused(host, candidate);
  candidate.personalStorage = await verifyStorageArchive(
    { ...candidate, required: pin.required },
    await readBytes(),
    host.config.get().packages.maxBytes,
  );
}

function isVerifiedExtraBootstrapPin(
  manifest: LoadedBootstrapManifest,
  bytes: Uint8Array,
  name: string,
  version: string,
): boolean {
  if (manifest.extra?.plugins.includes(name) !== true) return false;
  const expectedIntegrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  return manifest.plugins.some(
    (entry) =>
      entry.name === name &&
      entry.source === "npm" &&
      entry.version === version &&
      expectedIntegrity === entry.integrity,
  );
}

async function assertIsolatedPlacementFits(
  host: ExtensionAdminOpsHost,
  candidate: DesiredExtension,
  pendingGrant: RevisionGrant | undefined,
): Promise<void> {
  const grant = pendingGrant ?? (await readGrantSurfaceBySha256(host.db, candidate.sha256));
  // Placement follows the execution decision (plan task 1.5a), on the host profile the review
  // binds: without a live grant the revision waits for its review (nothing to check yet), and
  // one the decision runs in the kernel process under a grant covering every forcing key needs
  // no isolated section
  const profile = await host.isolation.reviewProfile();
  try {
    // the host's own placement check, whatever the trust tier (one function: they never differ)
    assertPlacementFits(
      candidate,
      profile,
      grant,
      testIsolatedPointsFor(host.appOptions, candidate.name),
    );
  } catch (err) {
    throw new ApiError(
      "extension.admission_refused",
      `Extension ${candidate.name} ${candidate.version} cannot run in the isolated tier: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Trust-admission gate shared by `writeInstall` and `writeState` (`state === "enabled"`):
 * reuses `installedExtensionTier` and (when `enforceIsolatedSection` is true) `assertPlacementFits`
 * with the revision's live grant (or caller-verified pending grant). Throws
 * `409 extension.admission_refused` before any state change.
 */
export async function assertRevisionAdmittedIn(
  host: ExtensionAdminOpsHost,
  input: RevisionAdmissionInput,
): Promise<void> {
  const db = host.db;
  const { name, sha256, version, sha512, catalogItemId } = input;
  const catalogRevision = await loadCatalogRevision(db, input);
  const catalogItem = await loadCatalogItem(db, catalogItemId, input.lockedItem);
  const verifiedProof = matchVerifiedProof(input.verifiedEvidence, catalogRevision, catalogItem);
  const pendingGrant = matchPendingGrant(input.verifiedEvidence, name, version, sha512);
  const candidate = buildDesiredCandidate(input, catalogRevision, catalogItem, verifiedProof);
  const revisionChanged = () =>
    new ApiError(
      "conflict",
      `Extension ${name} changed while checking trust admission; retry the operation`,
    );
  const readBytes = async () => {
    if (input.preloadedBytes?.sha256 !== sha256) throw revisionChanged();
    return input.preloadedBytes.bytes;
  };
  const manifestForBootstrap = async () => {
    if (input.preloadedManifest === undefined) throw revisionChanged();
    return input.preloadedManifest;
  };
  let tier: ExtensionTier;
  try {
    if (host.config.get().extensionHost.personalStorage && name === STORAGE_PLUGIN) {
      await verifyPersonalStorageRevision(host, candidate, manifestForBootstrap, readBytes);
    }
    tier = await installedExtensionTier(
      candidate,
      manifestForBootstrap,
      { get: readBytes },
      true,
      pinOnlyAdmission(host, pendingGrant),
      host.reviewedGrants,
      recordedBootstrapPins(() => host.db),
    );
  } catch (err) {
    // a bootstrap version this deployment never pinned: nothing to trust it by, so refused
    if (!(err instanceof BootstrapPinMovedError)) throw err;
    tier = "refused";
  }
  if (tier === "refused") {
    throw await admissionRefused(host, candidate);
  }
  if (!input.enforceIsolatedSection) return;
  const fixtures = host.appOptions?.[KERNEL_FIXTURE_TRUST];
  const fixtureTrusted = fixtures === true || fixtures?.installDigests.includes(sha256) === true;
  if (fixtureTrusted) return;
  if (
    tier === "isolated" &&
    candidate.source === "bootstrap" &&
    isVerifiedExtraBootstrapPin(await manifestForBootstrap(), await readBytes(), name, version)
  ) {
    return;
  }
  await assertIsolatedPlacementFits(host, candidate, pendingGrant);
}
