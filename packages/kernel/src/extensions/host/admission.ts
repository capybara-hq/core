import type { ExtensionManifest } from "@capybara-hq/plugin-sdk";
import { OFFICIAL_MARKETPLACE_ID } from "../../catalog/publisher-policy.js";
import { kernelDb } from "../../db/kernel-schema.js";
import {
  KERNEL_FIXTURE_TRUST,
  KERNEL_ISOLATION_TEST_SEAMS,
  KERNEL_SOURCE_FIXTURE_GRANT,
} from "../../lifecycle/tokens.js";
import { admissionGrantOf } from "../admission.js";
import { deviceBrokerName } from "../execution-realm.js";
import type { DesiredExtension } from "../installs.js";
import { assertIsolatedSection, type IsolatedSectionGrant } from "../isolated/admission.js";
import {
  type ExtensionTier,
  GrantReadError,
  isolatedSectionGrant,
  revisionPlacementOf,
  withTestAdmission,
} from "../isolated/tier.js";
import { testAdmissionFor, testIsolatedPointsFor } from "../isolation-test-seam.js";
import type { PackageFileDigests } from "../package-files.js";
import type { PermissionSet } from "../permission-set.js";
import type { ExtensionRevisionApprovals, RevisionFacts } from "../revision-approvals.js";
import {
  type AdmissionLeaseState,
  type GrantSurface,
  leaseStateOf,
  RevocationPendingError,
  readGrantSurfaceBySha256,
  readGrantSurfacesByLeaseKey,
  realmAfterRevocation,
  revisionLeaseKey,
} from "../revocation-leases.js";
import { sourceGrantPin } from "../source-fixture-grant.js";
import type { ExtensionSource } from "../sources.js";
import { declaredRevisionFacts } from "./manifests.js";
import type { HostRuntime } from "./runtime-contract.js";
import {
  type Activation,
  archiveKey,
  type HostAdmission,
  hasHostServices,
  type InstalledExtensionLoader,
  type InstanceSpec,
  type IsolatedSource,
  resolvePlacedTier,
} from "./types.js";

/** A kernel started with the repository's test fixtures (`KERNEL_FIXTURE_TRUST`, tests only). */
export function fixtureTrust(host: HostRuntime): boolean {
  return host.options[KERNEL_FIXTURE_TRUST] !== undefined;
}

/**
 * Whether this activation is a repository test fixture: `KERNEL_FIXTURE_TRUST` is set (it has no
 * config, environment or CLI representation) and, unless it is `true` (kernel tests), the revision
 * is a config-declared source fixture or an install whose digest the test pinned.
 */
export function fixtureRevision(
  host: HostRuntime,
  a: Pick<Activation, "source" | "sha256">,
): boolean {
  const fixtures = host.options[KERNEL_FIXTURE_TRUST];
  if (fixtures === undefined) return false;
  if (fixtures === true) return true;
  return a.source === "config"
    ? fixtures.config
    : a.sha256 !== null && fixtures.installDigests.includes(a.sha256);
}

/** The isolation test seam's admission flags of a plugin (tests only; none without the seam). */
export function testAdmission(host: HostRuntime, name: string): IsolatedSectionGrant | undefined {
  return testAdmissionFor(host.options, name);
}

/**
 * The isolated test harness's isolatable fixture points of a plugin for its execution decision
 * (tests only: `testIsolatedPointsFor`); undefined without the seam naming it.
 */
export function testPoints(host: HostRuntime, name: string): string[] | undefined {
  return testIsolatedPointsFor(host.options, name);
}

/**
 * `extensionPermissions.autoApprove` (development and tests only): an `auto` revision grant for
 * the install's current revision when it has none, then its promotion, before admission decides
 * by it.
 */
export async function autoGrantInstall(host: HostRuntime, name: string): Promise<void> {
  if (!host.revisionApprovals || !host.revisionReviews) return;
  try {
    const installed = await host.revisionApprovals.installedRevision(name);
    // A required install of the bootstrap step's pin is granted with its batch by the bootstrap
    // review's start step (`BootstrapReviewService.atStart`, autoApprove included); one a super
    // admin moved to another version (source npm, file or catalog) is not in the batch.
    if (installed === undefined || (installed.required && installed.source === "bootstrap")) {
      return;
    }
    const outcome = await host.revisionReviews.autoGrant({
      revision: installed.revision,
      pkg: { section: installed.section },
      set: installed.set,
      approvalScope: installed.approvalScope,
    });
    if (outcome.status === "granted" || outcome.status === "kept") {
      // Only while the install still runs this revision: a person may have moved it meanwhile.
      await host.revisionApprovals.promoteIfCurrent(installed.revision);
    }
    if (outcome.status === "granted") {
      host.log.warn("revision granted automatically (extensionPermissions.autoApprove)", {
        plugin: name,
        version: installed.revision.version,
        generation: outcome.generation,
      });
    } else if (outcome.status === "skipped") {
      const key = `${name}@${installed.revision.version}:${installed.revision.sha512}`;
      if (!host.autoGrantSkipsLogged.has(key)) {
        host.autoGrantSkipsLogged.add(key);
        host.log.warn("automatic revision grant skipped (extensionPermissions.autoApprove)", {
          plugin: name,
          version: installed.revision.version,
          reason: outcome.reason,
        });
      }
    }
  } catch (err) {
    if (!host.closed) host.log.warn("automatic revision grant failed", { plugin: name, err });
  }
}

/**
 * `extensionPermissions.autoApprove` for a repository test fixture declared in the startup config
 * (`KERNEL_FIXTURE_TRUST` only): an `auto` grant for its fixture revision through the one
 * automatic path (`RevisionReviews.autoGrant`, refused in production).
 */
export async function autoGrantFixture(
  host: HostRuntime,
  facts: RevisionFacts,
  manifest: ExtensionManifest,
): Promise<void> {
  if (
    !host.autoApprove ||
    !host.revisionReviews ||
    host.options[KERNEL_FIXTURE_TRUST] === undefined
  )
    return;
  const { revision } = facts;
  try {
    const outcome = await host.revisionReviews.autoGrant({
      revision: { ...revision, sha512: revision.sha512 as string },
      [KERNEL_SOURCE_FIXTURE_GRANT]: sourceGrantPin(manifest),
      // A fixture's section carries only what the execution decision reads.
      pkg: { section: facts.section as never },
      set: facts.set,
      approvalScope: { mode: "all" },
    });
    if (outcome.status === "skipped") {
      const key = `${revision.plugin}@${revision.version}:${revision.sha512}`;
      if (!host.autoGrantSkipsLogged.has(key)) {
        host.autoGrantSkipsLogged.add(key);
        host.log.warn("automatic revision grant skipped (extensionPermissions.autoApprove)", {
          plugin: revision.plugin,
          version: revision.version,
          reason: outcome.reason,
        });
      }
    }
  } catch (err) {
    if (!host.closed) {
      host.log.warn("automatic revision grant failed", { plugin: revision.plugin, err });
    }
  }
}

/**
 * Whether a revision is admitted by its own grant (`ExtensionRevisionApprovals.decideRevision`,
 * the one rule). A host without revision approvals admits nothing; a grant that cannot be read
 * is not admitted either (fail closed), with the read error as its detail.
 */
export async function admissionOf(
  host: HostRuntime,
  facts: RevisionFacts,
  install?: Parameters<ExtensionRevisionApprovals["decideRevisionWithGrant"]>[1],
  packageSha256?: string,
): Promise<HostAdmission> {
  if (!host.revisionApprovals) {
    return {
      status: "missing_grant",
      wouldServe: false,
      detail: "this extension host has no revision approvals, so it admits no revision",
    };
  }
  try {
    // Start the confirmation window at the read. Imports or migrations must not extend it.
    const checkedAt = host.revisionLeases.now();
    const { decision, grant } = await host.revisionApprovals.decideRevisionWithGrant(
      facts,
      install,
    );
    const admission = admissionGrantOf(decision);
    if (!decision.wouldServe || !grant) return admission;
    return {
      ...admission,
      lease: {
        key: packageSha256 ?? revisionLeaseKey(grant.revision.plugin, grant.revision),
        state: leaseStateOf(grant),
        checkedAt,
      },
    };
  } catch (err) {
    if (host.closed) throw err;
    host.log.warn("reading the revision grant for admission failed", {
      plugin: facts.revision.plugin,
      err,
    });
    return {
      status: "missing_grant",
      wouldServe: false,
      unavailable: true,
      detail: "The revision's grant could not be read; retried at the next convergence",
    };
  }
}

/**
 * The admission of the config-declared extensions `manifests` (their grants; fixtures granted
 * first under `autoApprove`), by name.
 */
export async function declaredAdmission(
  host: HostRuntime,
  manifests: readonly ExtensionManifest[],
  sets: ReadonlyMap<string, PermissionSet>,
): Promise<Map<string, HostAdmission>> {
  const out = new Map<string, HostAdmission>();
  for (const manifest of manifests) {
    const facts = declaredRevisionFacts(
      manifest,
      sets.get(manifest.name) as PermissionSet,
      host.declaredIsolation.get(manifest.name),
    );
    await autoGrantFixture(host, facts, manifest);
    out.set(manifest.name, await admissionOf(host, facts));
  }
  return out;
}

/** The tier this replica serves the exact revision in, or undefined when it does not serve it. */
export function servingTier(
  host: HostRuntime,
  revision: DesiredExtension,
): ExtensionTier | undefined {
  return host.registry.current(revision.name)?.sha256 === revision.sha256
    ? host.executionTier.get(revision.name)
    : undefined;
}

/**
 * The tier after a revocation (plan task 1.3e). A revision whose whole grant is revoked waits for
 * a new review. A trusted (in-process) revision whose grant no longer serves server full access
 * runs isolated when the remaining grant fits the sandbox and the package has an isolated form,
 * and otherwise waits for a new review (`RevocationPendingError`: reported pending, not failed).
 */
export async function afterRevocation(
  host: HostRuntime,
  revision: DesiredExtension,
  tier: ExtensionTier,
): Promise<ExtensionTier> {
  let grant: GrantSurface | undefined;
  try {
    grant = await readGrantSurfaceBySha256(kernelDb(host.deps.db), revision.sha256);
  } catch (err) {
    // A read error is no refusal: a serving revision keeps its tier (`keepsServingAdmission`).
    throw new GrantReadError(err);
  }
  if (!grant) return tier;
  if (grant.state === "revoked") {
    throw new RevocationPendingError("The revision's grant was revoked; it waits for a new review");
  }
  if (tier !== "trusted" || !leaseStateOf(grant).realmsRevoked.includes("server")) return tier;
  if (realmAfterRevocation(grant, "server") === "isolated") {
    try {
      assertIsolatedSection(
        revision.section,
        withTestAdmission(
          isolatedSectionGrant(revision, grant),
          testAdmission(host, revision.name),
        ),
      );
      return "isolated";
    } catch {
      throw new RevocationPendingError(
        "Full access for the server realm was revoked and the package has no isolated form; it waits for a new review",
      );
    }
  }
  throw new RevocationPendingError(
    "Full access for the server realm was revoked and the remaining grant still needs it; it waits for a new review",
  );
}

export function tierOf(
  host: HostRuntime,
  loader: InstalledExtensionLoader,
  revision: DesiredExtension,
  verifyBytes: boolean,
): Promise<ExtensionTier> {
  const fixtures = host.options[KERNEL_FIXTURE_TRUST];
  // A pin-only or extra-manifest pin revision is placed by its grant on every convergence: a
  // grant change (a retired host reason, a revoked realm or grant) moves or refuses it.
  const tier =
    fixtures === true || fixtures?.installDigests.includes(revision.sha256)
      ? Promise.resolve<ExtensionTier>("trusted")
      : (loader.tier?.(revision, verifyBytes) ?? Promise.resolve<ExtensionTier>("isolated"));
  return tier.then((t) => (t === "refused" ? t : afterRevocation(host, revision, t)));
}

/**
 * What the isolated admission of an instance start takes from its grant, read again at each
 * start. A reload follows revocation of either the browser or the device realm.
 */
export async function isolatedGrantFor(
  host: HostRuntime,
  spec: {
    manifest: { name: string; version: string };
    source: ExtensionSource;
    sha256: string | null;
    isolated?: IsolatedSource | undefined;
  },
): Promise<IsolatedSectionGrant | undefined> {
  const isolated = spec.isolated;
  if (!isolated) return undefined;
  // A config-declared archive's grant is keyed by its revision, an install's by its package.
  let grant: GrantSurface | undefined;
  // A config archive also has a package digest. Never use it as an install identity.
  if (isolated.sha512 !== undefined || (spec.source === "config" && hasHostServices(isolated))) {
    const key = archiveKey(spec.manifest, isolated);
    grant = (await readGrantSurfacesByLeaseKey(kernelDb(host.deps.db), [key])).get(key);
  } else if (spec.sha256) {
    grant = await readGrantSurfaceBySha256(kernelDb(host.deps.db), spec.sha256);
  } else {
    if (hasHostServices(isolated)) throw new Error("Missing host service installation digest");
    return isolated.grant;
  }
  const granted = isolatedSectionGrant(
    { name: spec.manifest.name, version: spec.manifest.version, section: isolated.section },
    grant,
  );
  return withTestAdmission(granted, testAdmissionFor(host.options, spec.manifest.name));
}

/**
 * The reviewed file digests an isolated start checks its package tree against: a configured
 * archive's from its snapshot, an install's from its package bytes verified by sha256 (read
 * again at each start, never from the unpacked cache). Throws when there are none.
 */
export async function reviewedPackageFilesOf(
  host: HostRuntime,
  spec: InstanceSpec,
): Promise<PackageFileDigests> {
  const name = spec.manifest.name;
  if (spec.isolated?.files) return spec.isolated.files;
  if (spec.source === "install" && spec.sha256 && host.installLoader)
    return host.installLoader.packageFiles({ name, sha256: spec.sha256 });
  throw new Error(`plugin ${name}: the reviewed package files of its isolated start are unknown`);
}

/**
 * Rechecks the exact bytes of a device broker at every start, including reloads and staged
 * upgrades. A full-access grant, pin-only exception or ordinary npm source is insufficient.
 */
export async function devicePublisherFor(host: HostRuntime, spec: InstanceSpec, staging: boolean) {
  const { name, version } = spec.manifest;
  if (!deviceBrokerName(name)) return;
  if (
    spec.source === "config" &&
    spec.isolated &&
    host.options[KERNEL_ISOLATION_TEST_SEAMS]?.admission?.[name]?.deviceProviderFixture === true
  )
    return { plugin: name, version, revision: spec.sha256 ?? spec.entryUrl };
  const loader = host.installLoader;
  const sha256 = spec.sha256;
  if (spec.source !== "install" || !loader?.tier || !sha256)
    throw new Error("A device broker requires a verified official archive.");
  let target = (await loader.desired()).find(
    (d) => d.name === name && d.version === version && d.sha256 === sha256,
  );
  if (!target && staging && spec.isolated) {
    // A staged successor is not yet the desired installation. Verify the
    // catalog revision by its immutable archive identity before warming it.
    const row = await kernelDb(host.deps.db)
      .selectFrom("catalog_item_versions as v")
      .innerJoin("catalog_items as i", "i.id", "v.item_id")
      .innerJoin("extension_packages as p", "p.sha256", "v.extension_sha256")
      .select([
        "i.id",
        "i.marketplace_id",
        "i.package_name",
        "v.source",
        "v.integrity",
        "v.source_detail",
        "p.sha512",
      ])
      .where("v.extension_sha256", "=", sha256)
      .where("i.marketplace_id", "=", OFFICIAL_MARKETPLACE_ID)
      .where("v.version", "=", version)
      .where("i.package_name", "=", `@capybara-hq/plugin-${name}`)
      .where("v.source", "=", "marketplace")
      .executeTakeFirst();
    if (row)
      target = {
        name,
        version,
        source: "catalog",
        sha256,
        sha512: row.sha512,
        required: false,
        migratedSha: null,
        catalogItemId: row.id,
        section: spec.isolated.section,
        catalogEvidence: {
          marketplaceId: row.marketplace_id,
          npmName: row.package_name,
          version,
          source: row.source,
          integrity: row.integrity,
          proof: row.source_detail?.publisherProof,
        },
      };
  }
  if (!target || (await loader.tier(target, true)) !== "trusted")
    throw new Error("The device broker archive did not pass publisher verification.");
  return { plugin: name, version, revision: sha256 };
}

export async function assertCurrentInstall(
  host: HostRuntime,
  spec: InstanceSpec,
): Promise<AdmissionLeaseState | undefined> {
  host.assertProfile();
  const name = spec.manifest.name;
  const loader = host.installLoader;
  const revision = loader && (await loader.desired()).find((d) => d.name === name);
  if (!loader || !revision || revision.sha256 !== spec.sha256) {
    throw new Error("The cached extension revision is no longer desired");
  }
  const tier = await tierOf(host, loader, revision, true);
  if (tier === "refused") {
    throw new Error("The cached extension revision no longer passes trust admission");
  }
  // The execution decision still places it where the cached instance ran (plan task 1.5a): a
  // change of placement goes through convergence, never a reload.
  const surface = await readGrantSurfaceBySha256(kernelDb(host.deps.db), revision.sha256).catch(
    (err: unknown) => {
      throw new GrantReadError(err);
    },
  );
  const placement = revisionPlacementOf(
    revision,
    host.hostIsolation(),
    surface,
    testPoints(host, revision.name),
  );
  host.assertProfile();
  if (placement.personalStorage?.treeDigest !== spec.isolated?.personalStorage?.treeDigest)
    throw new Error("Personal storage placement changed");
  const placed = resolvePlacedTier(placement.decision.server.mode, tier);
  if (
    placement.placement === "unavailable" ||
    placement.placement === "pending_review" ||
    placed !== (spec.isolated ? "isolated" : "trusted")
  ) {
    throw new Error("The cached extension revision is no longer placed where it ran");
  }
  const grant = await admissionOf(
    host,
    {
      revision: { plugin: name, version: revision.version, sha512: revision.sha512 },
      set: spec.permissions,
      section: revision.section,
      required: revision.required,
    },
    { catalogItemId: revision.catalogItemId },
    revision.sha256,
  );
  if (!grant.wouldServe) {
    throw new Error(
      `The cached extension revision is no longer admitted by its grant: ${grant.detail ?? grant.status}`,
    );
  }
  return grant.lease;
}

/**
 * A config-declared extension's reload is admitted by its grant like its first load: a cascade or
 * a config change never reloads a revision whose grant no longer serves it.
 */
export async function assertDeclaredAdmitted(
  host: HostRuntime,
  spec: InstanceSpec,
): Promise<AdmissionLeaseState | undefined> {
  const name = spec.manifest.name;
  const facts =
    host.declaredInfo.get(name)?.facts ??
    declaredRevisionFacts(spec.manifest, spec.permissions, spec.isolated);
  const grant = await admissionOf(host, facts);
  if (!grant.wouldServe) {
    throw new Error(
      `The config-declared extension is no longer admitted by its grant: ${grant.detail ?? grant.status}`,
    );
  }
  return grant.lease;
}
