import { createHash } from "node:crypto";
import { ApiError } from "../../errors.js";
import { asPlatform } from "../../infra/database/org-scope.js";
import type { OfficialPublisherProof } from "../../packages/official-publisher.js";
import { sha512Hex } from "../../packages/provenance.js";
import { pickedByIn } from "../../themes/theme-usage.js";
import { requireMarketplacePublisher } from "../marketplace-fetch.js";
import { officialPublisherIdentity, type PublisherEvidence } from "../provenance.js";
import { OFFICIAL_MARKETPLACE_ID, officialPublisherProofMode } from "../publisher-policy.js";
import { itemNotFound, previewOf, reviewNeedsApproval, UUID_RE } from "./helpers.js";
import type { PlatformUpgradeHost } from "./host.js";
import type {
  PlatformUpdatePreview,
  TargetReview,
  UpdateDiff,
  UpdateTarget,
  VersionRow,
} from "./types.js";

/** The update preview; writes nothing. */
export async function previewUpdate(
  host: PlatformUpgradeHost,
  itemId: string,
  version: string,
): Promise<PlatformUpdatePreview> {
  const d = await host.diff(itemId, version);
  const preview = await host.withGuideChanges(d);
  if (preview.extension === null || !d.extension?.sha256) return preview;
  const review = await host.targetReview(itemId, d, await host.expectedPublisher(d.to));
  return {
    ...preview,
    extension: {
      ...preview.extension,
      needsApproval: reviewNeedsApproval(review),
      ...(review !== undefined && { review }),
    },
  };
}

/**
 * The publisher evidence an update to `to` records: verified when it is an official marketplace
 * revision the update must prove (the proof is written in its transaction, so the stored row
 * does not carry it yet); otherwise what the stored row says (undefined).
 */
export async function resolveExpectedPublisher(
  host: PlatformUpgradeHost,
  to: VersionRow,
): Promise<PublisherEvidence | undefined> {
  if (to.source !== "marketplace" || !to.source_ref?.startsWith(`${OFFICIAL_MARKETPLACE_ID}:`)) {
    return undefined;
  }
  if ((await officialPublisherProofMode(host.db)) === "pin-only") return undefined;
  return { evidence: "verified", identity: officialPublisherIdentity() };
}

/**
 * The permission review of the revision an update installs (none when the extension does not
 * move to a stored package). Display: an unreadable package leaves it out, and the update then
 * refuses an acknowledgement the same way.
 */
export async function resolveTargetReview(
  host: PlatformUpgradeHost,
  itemId: string,
  d: UpdateDiff,
  publisher: PublisherEvidence | undefined,
): Promise<TargetReview | undefined> {
  // the package the diff installs (never looked up by version: a `+git.<sha12>` re-import shares
  // its manifest version with the original)
  const ext = d.extension;
  if (!ext?.to || !ext.sha256) return undefined;
  try {
    const r = await host.permissions.reviewTarget(
      d.name,
      { version: ext.to, sha256: ext.sha256, catalogItemId: itemId },
      { publisher },
    );
    return {
      hash: r.hash,
      acknowledge: r.acknowledge,
      consent: r.consent,
      ...(r.blocked !== undefined && { blocked: r.blocked }),
      warnings: r.warnings,
      privateEndpoints: r.privateEndpoints,
      // what the person reads before acknowledging: the same display the confirm page shows
      display: r.display,
    };
  } catch (e) {
    if (e instanceof ApiError) return undefined;
    throw e;
  }
}

/**
 * The update preview of a version staged for import, not imported yet (`PlatformImportUpdate`):
 * the same diff as {@link previewUpdate}, with the target read from staging. Writes nothing.
 */
export async function previewStagedUpdate(
  host: PlatformUpgradeHost,
  itemId: string,
  version: string,
  target: UpdateTarget,
): Promise<PlatformUpdatePreview> {
  if (target.version !== version) {
    throw new Error(
      `internal: previewStaged got the staged target of version ${target.version} for version ${version}`,
    );
  }
  return host.withGuideChanges(await host.diff(itemId, version, { target }));
}

/** The preview of a diff with the template guides it changes. */
export async function buildWithGuideChanges(
  host: PlatformUpgradeHost,
  d: UpdateDiff,
): Promise<PlatformUpdatePreview> {
  return {
    ...previewOf(d),
    guideChanges: await host.guides.templateGuideChanges(d.itemId, d.from, d.to),
  };
}

/**
 * The update preview of a new version of an org's own plugin (ruling P3-12): the item must be
 * owned by `orgId`, the target carries no extension, and a target dropping the deployment's
 * extension is allowed (P3-12'). Writes nothing.
 */
export async function previewUpdateForOwner(
  host: PlatformUpgradeHost,
  orgId: string,
  itemId: string,
  version: string,
  staged?: UpdateTarget,
): Promise<PlatformUpdatePreview> {
  // An internal invariant, not reachable from input: the only caller (OrgPluginUploads) passes
  // the staged target together with its own version (PluginImport.stagedTarget)
  if (staged !== undefined && staged.version !== version) {
    throw new Error(
      `internal: previewForOwner got the staged target of version ${staged.version} for version ${version}`,
    );
  }
  if (!UUID_RE.test(itemId)) throw itemNotFound();
  await host.assertOwnedItem(orgId, itemId);
  // org-filter: deployment-wide impact preview for this owned plugin across its subscribers.
  const preview = await asPlatform(
    "preview the owned plugin update across affected organizations",
    async () =>
      host.withGuideChanges(
        await host.diff(itemId, version, {
          owner: { orgId },
          ...(staged !== undefined && { target: staged }),
        }),
      ),
  );
  // The owner sees the names of the orgs whose default a removed theme is (named like the other
  // orgs the preview mentions, P3-14 / P3-19), but people only of its own org: other orgs'
  // member counts were never disclosed to it. Display only: `diffHash` covers the full preview.
  const themes =
    preview.themes === undefined
      ? undefined
      : await Promise.all(
          preview.themes.map(async (t) => ({
            ...t,
            pickedBy: await pickedByIn(host.db, t.id, new Set([orgId])),
          })),
        );
  // Other orgs' scope sync failures are theirs: the owner sees only that the scope sync will try
  // to install there (their names, P3-19), not whether or why it failed. Display only as well
  const scopeInstalls = preview.scopeInstalls.map((o) =>
    o.orgId === orgId ? o : { orgId: o.orgId, orgName: o.orgName },
  );
  const owned = { ...preview, scopeInstalls, ...(themes !== undefined && { themes }) };
  return { ...owned, orgNames: await host.orgNamesOf(owned) };
}

/** Checks a marketplace revision chosen directly from the stored version list. */
export async function verifyStoredPublisherProof(
  host: PlatformUpgradeHost,
  to: VersionRow,
): Promise<OfficialPublisherProof | undefined> {
  const prefix = `${OFFICIAL_MARKETPLACE_ID}:`;
  if (to.source !== "marketplace" || !to.source_ref?.startsWith(prefix)) return undefined;
  const version = to.manifest.version;
  const suffix = `@${version}`;
  const name = to.source_ref.slice(prefix.length, -suffix.length);
  if (
    !name ||
    !to.source_ref.endsWith(suffix) ||
    !to.integrity ||
    sha512Hex(to.integrity) === undefined
  ) {
    throw new ApiError(
      "marketplace.publisher_unverified",
      "The official marketplace revision has no exact npm identity",
    );
  }
  if (to.extension_sha256 !== null) {
    const bytes = await host.blobs.get(to.extension_sha256);
    const actual = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
    if (to.integrity !== actual) {
      throw new ApiError(
        "marketplace.integrity_mismatch",
        "The stored revision does not match the marketplace SHA-512",
      );
    }
  }
  if ((await officialPublisherProofMode(host.db)) === "pin-only") return undefined;
  return requireMarketplacePublisher(host.config.get(), {
    name,
    version,
    integrity: to.integrity,
  });
}
