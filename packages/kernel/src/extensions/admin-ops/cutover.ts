import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { PluginExtensionSection } from "@capybara-hq/plugin-sdk";
import semver from "semver";
import { ApiError } from "../../errors.js";
import { packagePath } from "../../packages/tgz.js";
import { refuseTokenGrantConfirmation } from "../ack-token.js";
import type { InstallWarmPermit } from "../approved-permissions.js";
import { supersedesCandidate } from "../install-candidate.js";
import { revisionPlacementOf } from "../isolated/tier.js";
import { testIsolatedPointsFor } from "../isolation-test-seam.js";
import { ensureMigrated, migrationHostServices } from "../migrate-lock.js";
import { permissionSetOfSection } from "../package.js";
import { reviewedPackageFiles } from "../package-files.js";
import type { RevisionGrantOutcome, RevisionReview } from "../revision-review.js";
import { readGrantSurfaceBySha256 } from "../revocation-leases.js";
import { replicaReportId } from "../sources.js";
import { packageRootOf, syncPackage } from "../sync.js";
import { isDowngrade } from "./helpers.js";
import type { ExtensionAdminOpsHost } from "./host.js";
import type {
  InstallOptions,
  InstallPackageRow,
  InstallTargetPackage,
  LockedInstallRow,
  PublishCutoverInput,
  WriteInstallResult,
} from "./types.js";

async function buildStagedMigrations(
  host: ExtensionAdminOpsHost,
  name: string,
  sha256: string,
  url: string,
  section: PluginExtensionSection,
  maxBytes: number,
) {
  if (!section.migrations) return undefined;
  return {
    hostServices: migrationHostServices(section),
    dir: resolve(packageRootOf(url, packagePath(section.entry)), packagePath(section.migrations)),
    reviewed: {
      path: packagePath(section.migrations),
      files: await reviewedPackageFiles(
        name,
        await host.blobs.get(sha256),
        { sha256 },
        { maxBytes },
      ),
    },
  };
}

/** Never wait for another replica under the install lock or inside a transaction. */
export async function prepareReplicasForCutover(
  host: ExtensionAdminOpsHost,
  permit: InstallWarmPermit,
  section: PluginExtensionSection,
): Promise<void> {
  const name = permit.plugin;
  const config = host.config.get();
  const url = await syncPackage(config.extensionHost.dir, name, permit.sha256, host.blobs, {
    maxBytes: config.packages.maxBytes,
  });
  // the SQL run is checked against digests from the verified package bytes, not the cache
  const migrations = await buildStagedMigrations(
    host,
    name,
    permit.sha256,
    url,
    section,
    config.packages.maxBytes,
  );
  const migrated = await ensureMigrated(
    {
      db: host.db,
      dbUrl: config.db.url,
      extensionDb: () => host.extensionDbIdentity.resolve(name),
      connectTimeoutMs: config.db.connectTimeoutMs,
      timeoutMs: Math.min(120000, config.extensionHost.migrationTimeoutSeconds * 1000),
      bus: host.bus,
    },
    name,
    permit.sha256,
    migrations,
    permit,
  );
  if (migrated !== "migrated") {
    throw new ApiError("conflict", "The staged migration did not complete");
  }
  await host.lifecycle.cutoverHint(name);
  const blockers = await host.attempts.blockers(name);
  if (blockers.length) {
    host.log.warn("Restore isolation or upgrade the blocking replicas before retrying", {
      plugin: name,
      attemptId: permit.attemptId,
      blockers: blockers.map(({ replicaId, reason }) => ({
        replicaId: replicaReportId(replicaId, config.masterKey),
        reason,
      })),
    });
  }
  let freezing = false;
  for (;;) {
    const phase = await host.attempts.phase(permit.attemptId);
    if (phase === "aborted") {
      const error = await host.attempts.abortError(permit);
      host.log.warn("Isolated upgrade aborted", {
        plugin: name,
        attemptId: permit.attemptId,
        details: error.details,
      });
      throw error;
    }
    if (phase === "published") {
      throw new ApiError("conflict", "The isolated update has already been published.");
    }
    if (!freezing && (await host.attempts.freeze(permit))) {
      freezing = true;
      await host.signalCutover(name);
    }
    if (freezing && (await host.txHost.run(() => host.attempts.barrier(permit, "freezing")))) {
      return;
    }
    await sleep(freezing ? 25 : 150);
  }
}

function shouldReplaceCandidate(input: {
  staged: { version: string; sha512: string } | undefined;
  superseded: boolean | undefined;
  row: LockedInstallRow;
  pkgVersion: string;
  actor: string | null;
  actorTokenId: string | undefined;
  opts: InstallOptions;
}): boolean {
  const { staged, superseded, row, pkgVersion, actor, actorTokenId, opts } = input;
  if (!staged || superseded || supersedesCandidate(row, staged)) return true;
  // A super admin may explicitly select a different build at the same precedence.
  return (
    actor !== null &&
    !actorTokenId &&
    !opts.owner &&
    !opts.bootstrap &&
    semver.valid(pkgVersion) !== null &&
    semver.valid(staged.version) !== null &&
    semver.eq(pkgVersion, staged.version)
  );
}

/**
 * Stages an isolated warm cutover when an enabled isolated revision transitions to another
 * isolated (or pending isolated review) revision on an isolation-capable deployment.
 * Returns `undefined` when the install should proceed with the ordinary persistence path.
 */
export async function stageIsolatedCutover(
  host: ExtensionAdminOpsHost,
  input: {
    name: string;
    sha256: string;
    pkg: InstallPackageRow;
    target: InstallTargetPackage;
    row: LockedInstallRow;
    staged: { version: string; sha512: string } | undefined;
    superseded: boolean | undefined;
    actor: string | null;
    actorTokenId: string | undefined;
    opts: InstallOptions;
    review: RevisionReview | undefined;
    evidence: { publisher: NonNullable<RevisionReview["publisher"]> | { evidence: "none" } };
  },
): Promise<WriteInstallResult | undefined> {
  if ((await host.isolation.reviewProfile()) !== "available") return undefined;
  const { name, sha256, pkg, target, row, staged, superseded, actor, actorTokenId, opts } = input;
  const { review, evidence } = input;
  const db = host.db;
  const points = testIsolatedPointsFor(host.appOptions, name);
  const previous = await readGrantSurfaceBySha256(db, row.sha256);
  const targetGrant = await readGrantSurfaceBySha256(db, sha256);
  const before = revisionPlacementOf(
    { name, version: row.version, section: row.section as PluginExtensionSection },
    "available",
    previous,
    points,
  );
  const after = revisionPlacementOf(
    { name, version: pkg.version, section: target.section },
    "available",
    opts.verifiedEvidence?.reviewedGrant?.() ?? targetGrant,
    points,
  );
  const targetFitsIsolated =
    after.placement === "isolated" ||
    (after.placement === "pending_review" && after.decision.server.mode === "isolated");
  const previousLive =
    previous !== undefined &&
    (previous.state === "approved" || previous.state === "partially_revoked");
  if (before.placement !== "isolated" || !targetFitsIsolated || !previousLive) return undefined;

  if (!pkg.sha512) throw new ApiError("conflict", "The target digest is unavailable");
  const permissions = permissionSetOfSection(target.section, target.migrationSql);
  const revision = { plugin: name, version: pkg.version, sha512: pkg.sha512 };
  const base = {
    plugin: name,
    previousSha: row.sha256,
    installGeneration: row.install_generation,
    sha256,
    permissions,
    configHash: await host.attempts.configHash(name),
    drainSeconds: host.config.get().extensionHost.drainSeconds,
  };
  if (review?.consent.kind === "review" && actor && opts.acknowledgement) {
    refuseTokenGrantConfirmation(actorTokenId, opts.acknowledgement);
    if (opts.owner || !opts.checkTargetConsent || !opts.deferPublication) {
      throw new ApiError("forbidden", "An acknowledged upgrade requires a platform catalog update");
    }
    const permit = await host.attempts.prepare({
      ...base,
      reviewer: actor,
      review,
      ack: opts.acknowledgement,
    });
    return { changed: true, state: "enabled", permit };
  }
  const plan = await host.revisions.prepareForCutover(
    revision,
    permissions,
    evidence,
    isDowngrade(pkg.version, row.version) ? "rollback" : "upgrade",
  );
  if (
    plan.status === "pending" ||
    review?.consent.kind === "review" ||
    after.placement === "pending_review"
  ) {
    if (
      shouldReplaceCandidate({
        staged,
        superseded,
        row,
        pkgVersion: pkg.version,
        actor,
        actorTokenId,
        opts,
      })
    ) {
      await host.grants.setCandidate(name, revision);
    }
    return { changed: false, state: "enabled", pending: true };
  }
  const permit = await host.attempts.prepare({
    ...base,
    ...(plan.continued
      ? { continuity: evidence }
      : { targetGeneration: plan.grant.generation, reviewHash: plan.grant.reviewHash }),
  });
  return { changed: true, state: "enabled", permit };
}

/**
 * Publishes a frozen isolated cutover under the deployment config lock, confirming any reviewed
 * permission grant atomically with persistence.
 */
export async function publishIsolatedCutover(
  host: ExtensionAdminOpsHost,
  input: {
    name: string;
    actor: string | null;
    actorTokenId: string | undefined;
    target: InstallTargetPackage;
    opts: InstallOptions;
    review: RevisionReview | undefined;
    evidence: { publisher: NonNullable<RevisionReview["publisher"]> | { evidence: "none" } };
    publish: PublishCutoverInput;
    persist: () => Promise<WriteInstallResult>;
  },
): Promise<WriteInstallResult> {
  const { name, actor, actorTokenId, target, opts, review, evidence, publish, persist } = input;
  await host.deploymentLock.lock(name);
  if ((await host.attempts.configHash(name)) !== publish.permit.configHash) {
    throw new ApiError("conflict", "Deployment config changed during cutover");
  }
  let reviewed: RevisionGrantOutcome | undefined;
  const confirmation =
    review?.consent.kind === "review" && actor && opts.acknowledgement
      ? {
          actor,
          hash: review.hash,
          confirm: async () => {
            const outcome = await host.reviews.confirm({
              actor,
              actorTokenId,
              prepared: review,
              pkg: target,
              set: publish.permit.permissions,
              approvalScope: review.display.approvalScope,
              ack: opts.acknowledgement,
              requireConfirmable: true,
              replaceScope: true,
            });
            if (outcome === "stale" || outcome.status !== "granted") {
              throw new ApiError(
                "extension.permission_review_stale",
                "Review the target revision again",
              );
            }
            reviewed = outcome;
            return outcome.generation;
          },
        }
      : undefined;
  await host.attempts.publish(
    publish.permit,
    evidence,
    async () => {
      await persist();
      await publish.finish();
    },
    confirmation,
  );
  return { changed: true, state: "enabled", ...(reviewed && { reviewed }) };
}
