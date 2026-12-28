import { sql } from "kysely";
import { ApiError } from "../../errors.js";
import { refuseTokenGrantConfirmation } from "../../extensions/ack-token.js";
import type { InstallView } from "../../extensions/admin-ops.js";
import type { LoadedBootstrapManifest } from "../../extensions/bootstrap-extra.js";
import {
  assertReviewConfirmable,
  checkAcknowledgement,
  type FullAccessAcknowledgement,
  type RevisionReview,
} from "../../extensions/revision-review.js";
import { sha512Hex } from "../../packages/provenance.js";
import { canonicalJson } from "../../tools/canonical-json.js";
import type { ActorOpts } from "../catalog.service.js";
import { requireMarketplacePublisher } from "../marketplace-fetch.js";
import { assertDeclarativeUpload } from "../plugin-package.js";
import { OFFICIAL_MARKETPLACE_ID, officialPublisherProofMode } from "../publisher-policy.js";
import { notFound, ownStaging, pluginReviewHash, reviewStale } from "./helpers.js";
import type {
  ImportActorOpts,
  PluginConfirmInput,
  PluginImportHost,
  StagedPlugin,
} from "./host.js";
import {
  type ExtensionDeployResult,
  type ImportOwner,
  type PluginConfirmResult,
  type PluginImportSource,
  type PluginReview,
  type PluginReviewExtension,
  UUID_RE,
} from "./types.js";

function validateConfirmPermissionReview(
  permissionReview: RevisionReview | undefined,
  actor: string | null,
  opts: ImportActorOpts,
  staged: StagedPlugin,
  ack: FullAccessAcknowledgement | undefined,
): void {
  if (permissionReview !== undefined) {
    if (
      (opts.operator === true) !== (staged.operator === true) ||
      (actor === null) !== (opts.operator === true)
    ) {
      throw new ApiError(
        "forbidden",
        "Confirm the import in the same authorization flow that prepared it",
      );
    }
    assertReviewConfirmable(permissionReview);
    checkAcknowledgement(permissionReview, ack);
  } else if (ack !== undefined) {
    throw new ApiError(
      "plugin.full_access_ack_invalid",
      "The full-access acknowledgement does not match this review: it has no extension permission review; review it again",
      [{ reason: "no permission review" }],
    );
  }
}

async function verifyOfficialMarketplaceConfirm(
  host: PluginImportHost,
  src: PluginImportSource,
  staged: StagedPlugin,
  review: PluginReview,
): Promise<boolean> {
  const official = src.kind === "marketplace" && src.marketplaceId === OFFICIAL_MARKETPLACE_ID;
  const requireProof = official && (await officialPublisherProofMode(host.db)) === "require";
  if (!official) return false;
  const publisherProof =
    src.detail && "registry" in src.detail ? src.detail.publisherProof : undefined;
  if (
    !staged.packageName ||
    src.ref !== `${OFFICIAL_MARKETPLACE_ID}:${staged.packageName}@${staged.manifest.version}` ||
    !src.integrity ||
    sha512Hex(src.integrity) === undefined ||
    canonicalJson(src) !== canonicalJson(review.source) ||
    pluginReviewHash(review, staged.files) !== review.reviewHash
  ) {
    throw reviewStale(review);
  }
  if (requireProof) {
    if (
      !publisherProof ||
      publisherProof.revision.name !== staged.packageName ||
      publisherProof.revision.version !== staged.manifest.version ||
      publisherProof.revision.integrity !== src.integrity
    ) {
      throw reviewStale(review);
    }
    const verified = await requireMarketplacePublisher(host.config.get(), publisherProof.revision);
    if (canonicalJson(verified) !== canonicalJson(publisherProof)) throw reviewStale(review);
  }
  return requireProof;
}

export async function confirmStagingFlow(
  host: PluginImportHost,
  actor: string | null,
  stagingId: string,
  input: PluginConfirmInput,
  opts: ImportActorOpts & { owner?: ImportOwner },
  bootstrap: boolean,
  bootstrapManifest?: LoadedBootstrapManifest,
): Promise<PluginConfirmResult> {
  if (!UUID_RE.test(stagingId)) throw notFound();
  const owner = opts.owner;
  if (owner === undefined) {
    refuseTokenGrantConfirmation(opts.actorTokenId, input.fullAccessAcknowledgement);
  }
  if (owner !== undefined && (input.scope !== undefined || input.orgs !== undefined)) {
    throw new Error("an org upload's scope is its owner's");
  }
  // org-filter: ownStaging(owner) pins the row to the caller's org (org_id NULL for the platform)
  const row = await host.db
    .selectFrom("plugin_import_staging")
    .selectAll()
    .where("id", "=", stagingId)
    .where("expires_at", ">", sql<Date>`now()`)
    .where(ownStaging(owner))
    .executeTakeFirst();
  if (!row) throw notFound();
  const raw = row.review as PluginReview;
  const staged = row.manifest as StagedPlugin;
  const src = row.source as PluginImportSource;
  if (bootstrap !== (src.kind === "bootstrap")) throw notFound();
  const manifest = staged.manifest;
  if (owner !== undefined) assertDeclarativeUpload(manifest);
  const { scope, orgs, approval } = await host.importScope(stagingId, raw.name, input, owner);
  const reviewed = raw.extension;
  const stored =
    reviewed && (reviewed.action !== "keep" || reviewed.revision !== undefined)
      ? await host.readStored(reviewed.sha256)
      : undefined;
  const review = await host.reviewAtScope(raw, staged, approval, staged.operator === true, stored);
  if (input.reviewHash !== review.reviewHash) throw reviewStale(review);
  validateConfirmPermissionReview(
    review.extension?.revision,
    actor,
    opts,
    staged,
    input.fullAccessAcknowledgement,
  );
  const requireProof = await verifyOfficialMarketplaceConfirm(host, src, staged, review);
  // The platform components of the item's first usable version: planned and their files copied
  // (keyed by content) before the transaction, their rows written in it
  const prepared =
    staged.retry === true ? undefined : await host.prepareFirstVersion(staged, row.object_prefix);

  const committed = await host.commit(
    actor,
    {
      stagingId,
      review,
      staged,
      src,
      manifest,
      objectPrefix: row.object_prefix,
      publisherRechecked: requireProof,
    },
    {
      scope,
      orgs: [...new Set(orgs ?? [])].sort(),
      ...(owner !== undefined && { owner, shareable: input.shareable ?? false }),
    },
    stored,
    opts,
    prepared,
    input.updateFollows === true,
    input.fullAccessAcknowledgement,
  );

  const { now } = committed;
  const grant = committed.grant !== undefined ? { grant: committed.grant } : {};
  if (input.deploy === false) {
    return {
      item: await host.itemView(committed.itemId),
      created: committed.created,
      deploy: null,
      ...grant,
    };
  }
  const deploy =
    now && now.action !== "keep"
      ? await host.deploy(
          actor,
          review,
          committed.itemId,
          now,
          opts,
          input.enable ?? true,
          bootstrapManifest,
        )
      : null;
  return {
    item: await host.itemView(committed.itemId),
    created: committed.created,
    deploy,
    ...grant,
  };
}

export async function deployExtension(
  host: PluginImportHost,
  actor: string | null,
  review: PluginReview,
  itemId: string,
  p: PluginReviewExtension,
  opts: ActorOpts,
  enable: boolean,
  bootstrapManifest?: LoadedBootstrapManifest,
): Promise<ExtensionDeployResult> {
  const base = {
    name: p.name,
    action: p.action as "install" | "upgrade",
    version: p.version,
    sha256: p.sha256,
  };
  const failure = (e: unknown) =>
    e instanceof ApiError
      ? { code: e.code as string, message: e.message }
      : { code: "internal", message: "Internal error" };
  let installed: InstallView;
  try {
    installed = await host.ops.install(p.name, p.sha256, actor, opts.actorTokenId, {
      catalogItemId: itemId,
      ...(bootstrapManifest !== undefined && { bootstrapManifest }),
    });
  } catch (e) {
    host.log.warn("installing a plugin's extension on the deployment failed", {
      plugin: review.name,
      err: e,
    });
    return { ...base, result: "failed", ...failure(e) };
  }
  // An upgrade of an enabled extension that newly provides a held single-provider point: left
  // disabled by the install, and why
  if (installed.leftDisabled !== undefined) {
    return { ...base, result: "installed", ...installed.leftDisabled };
  }
  if (!enable) return { ...base, result: "installed" };
  try {
    const r = await host.ops.enableUnlessOccupied(
      p.name,
      actor,
      opts.actorTokenId,
      undefined,
      bootstrapManifest !== undefined ? { bootstrapManifest } : undefined,
    );
    if (r.enabled) return { ...base, result: "enabled" };
    // A single-provider point another enabled extension provides: installed disabled, and why
    return { ...base, result: "installed", ...r.note };
  } catch (e) {
    host.log.warn("enabling a plugin's extension failed", { plugin: p.name, err: e });
    return { ...base, result: "failed", ...failure(e) };
  }
}
