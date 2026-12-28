import { ApiError } from "../../errors.js";
import { type FrozenInstall, pendingGrantFromReview } from "../../extensions/admin-ops.js";
import type { LoadedBootstrapManifest } from "../../extensions/bootstrap-extra.js";
import type { PreparedApproval } from "../../extensions/permissions.service.js";
import {
  assertReviewConfirmable,
  checkAcknowledgement,
  type FullAccessAcknowledgement,
  type RevisionReview,
} from "../../extensions/revision-review.js";
import type { SingleProviderNote } from "../../extensions/single-provider.js";
import { asPlatform } from "../../infra/database/org-scope.js";
import type { OfficialPublisherProof } from "../../packages/official-publisher.js";
import { officialPublisherIdentity, type PublisherEvidence } from "../provenance.js";
import {
  ackInvalid,
  extensionView,
  itemNotFound,
  reviewNeedsApproval,
  stale,
  UPDATE_LOCK_TTL_MS,
  UUID_RE,
} from "./helpers.js";
import type { PlatformUpgradeHost } from "./host.js";
import type {
  ExtensionStep,
  OwnerMode,
  PlatformUpdateInput,
  PlatformUpdateResult,
  UpdateActorOpts,
  UpdateDiff,
  UpdateMode,
} from "./types.js";

/** Runs `f` holding the item's update lock (another update -> `plugin.install_in_progress`). */
export async function runWithItemLock<T>(
  host: PlatformUpgradeHost,
  itemId: string,
  f: () => Promise<T>,
): Promise<T> {
  const handle = await host.locks.acquire(`plugin-update-${itemId}`, {
    ttlMs: UPDATE_LOCK_TTL_MS,
  });
  if (!handle) {
    throw new ApiError(
      "plugin.install_in_progress",
      "This plugin is being updated; try again when that update finishes",
    );
  }
  try {
    return await f();
  } finally {
    await handle.release();
  }
}

/**
 * Applies a new version of an org's own plugin for its owner (ruling P3-12): the actor must be an
 * admin of the owner org (`catalog.upload`, re-checked under the org row lock in the transaction),
 * then runs the platform update and removes the extension when the target drops it.
 */
export async function updateAsOwnerFlow(
  host: PlatformUpgradeHost,
  orgId: string,
  actor: string,
  itemId: string,
  version: string,
  diffHash: string,
  opts: { actorTokenId?: string } = {},
): Promise<PlatformUpdateResult> {
  if (!UUID_RE.test(itemId)) throw itemNotFound();
  await host.authorizeOwner(orgId, actor);
  await host.assertOwnedItem(orgId, itemId);
  return host.locked(itemId, () => {
    // org-filter: deployment-wide update of this owned plugin and its subscribers in one transaction.
    return asPlatform("apply the owned plugin update across affected organizations", () =>
      host.updateLocked(actor, itemId, { version, diffHash }, opts, { orgId }),
    );
  });
}

interface ConsentTracker {
  checkTargetConsent: (() => Promise<void>) | undefined;
  getTargetReview: () => RevisionReview | undefined;
  getAcknowledgedReview: () => RevisionReview | undefined;
}

async function prepareConsentTracker(
  host: PlatformUpgradeHost,
  actor: string | null,
  itemId: string,
  checked: UpdateDiff,
  ack: FullAccessAcknowledgement | undefined,
  publisherProof: OfficialPublisherProof | undefined,
  owner: OwnerMode | undefined,
  mode: UpdateMode,
): Promise<ConsentTracker> {
  const ext = checked.extension;
  // the evidence the update records: the proof it just verified is written in its transaction
  const publisher: PublisherEvidence | undefined =
    publisherProof !== undefined
      ? { evidence: "verified", identity: officialPublisherIdentity() }
      : undefined;
  // Check the standalone review or recheck the combined import's live grant before installing.
  const reviewTarget =
    mode !== "bootstrap" && owner === undefined && ext?.sha256 && ext.to !== null
      ? { version: ext.to, sha256: ext.sha256, catalogItemId: itemId }
      : undefined;
  if (ack !== undefined && (actor === null || reviewTarget === undefined)) {
    throw ackInvalid("this update installs no extension revision to acknowledge");
  }
  const rebuildReview =
    reviewTarget === undefined
      ? undefined
      : await host.permissions.prepareTargetReview(checked.name, reviewTarget, { publisher });
  let targetReview: RevisionReview | undefined;
  let acknowledgedReview: RevisionReview | undefined;
  const checkTargetConsent =
    rebuildReview &&
    (async () => {
      const review = await rebuildReview();
      assertReviewConfirmable(review);
      targetReview = review;
      checkAcknowledgement(review, ack);
      if (mode === "reviewed-import" && review.consent.kind !== "granted") {
        throw new ApiError(
          "plugin.review_stale",
          `The confirmed revision of ${checked.name} no longer has a covering grant; review it again`,
        );
      }
      if (ack !== undefined) acknowledgedReview = review;
      if (ext !== null) ext.needsApproval = reviewNeedsApproval(review);
    });
  return {
    checkTargetConsent,
    getTargetReview: () => targetReview,
    getAcknowledgedReview: () => acknowledgedReview,
  };
}

function buildVerifiedEvidence(
  publisherProof: OfficialPublisherProof | undefined,
  ack: FullAccessAcknowledgement | undefined,
  getAcknowledgedReview: () => RevisionReview | undefined,
) {
  if (publisherProof === undefined && ack === undefined) return undefined;
  return {
    ...(publisherProof !== undefined && { proof: publisherProof }),
    ...(ack !== undefined && {
      reviewedGrant: () => {
        const review = getAcknowledgedReview();
        return review !== undefined ? pendingGrantFromReview(review) : undefined;
      },
    }),
  };
}

interface ExtensionRunState {
  frozen: FrozenInstall | undefined;
  extensionMoved: boolean;
  enabledHere: boolean;
  leftDisabled: SingleProviderNote | undefined;
  /** A removal: the extension was enabled before it (put back enabled on failure). */
  removedEnabled: boolean;
}

async function applyExtensionStep(
  host: PlatformUpgradeHost,
  actor: string | null,
  itemId: string,
  checked: UpdateDiff,
  ext: ExtensionStep | null,
  ack: FullAccessAcknowledgement | undefined,
  publisherProof: OfficialPublisherProof | undefined,
  consent: ConsentTracker,
  opts: UpdateActorOpts,
  opsOwner: { orgId: string } | undefined,
  bootstrapManifest: LoadedBootstrapManifest | undefined,
  state: ExtensionRunState,
): Promise<void> {
  if (ext?.sha256 === null) {
    // The target drops the extension (P3-12'): disabled (drained), then uninstalled
    const row = await host.db
      .selectFrom("extension_installs")
      .select("desired_state")
      .where("name", "=", checked.name)
      .executeTakeFirst();
    state.removedEnabled = row?.desired_state === "enabled";
    await host.ops.disable(checked.name, actor, opts.actorTokenId, opsOwner);
    state.extensionMoved = true;
    await host.ops.uninstall(checked.name, actor, opts.actorTokenId, opsOwner);
    return;
  }
  if (!ext) return;
  const verifiedEvidence = buildVerifiedEvidence(
    publisherProof,
    ack,
    consent.getAcknowledgedReview,
  );
  const installed = await host.ops.install(checked.name, ext.sha256, actor, opts.actorTokenId, {
    catalogItemId: itemId,
    ...(opsOwner && { owner: opsOwner }),
    ...(consent.checkTargetConsent && { checkTargetConsent: consent.checkTargetConsent }),
    review: consent.getTargetReview,
    ...(ack && { acknowledgement: ack }),
    deferPublication: (install) => {
      state.frozen = install;
    },
    ...(bootstrapManifest !== undefined && { bootstrapManifest }),
    ...(verifiedEvidence !== undefined && { verifiedEvidence }),
  });
  state.extensionMoved = !state.frozen;
  // A new version newly providing a held single-provider point: left disabled by the install
  state.leftDisabled = installed.leftDisabled;
  if (ext.previous === null) {
    // An occupied single-provider point leaves it installed disabled
    const r = await host.ops.enableUnlessOccupied(
      checked.name,
      actor,
      opts.actorTokenId,
      opsOwner,
      {
        ...(bootstrapManifest !== undefined && { bootstrapManifest }),
        ...(verifiedEvidence !== undefined && { verifiedEvidence }),
      },
    );
    state.enabledHere = r.enabled;
    if (!r.enabled) state.leftDisabled = r.note;
  }
}

async function rollbackExtensionStep(
  host: PlatformUpgradeHost,
  actor: string | null,
  itemId: string,
  checked: UpdateDiff,
  ext: ExtensionStep | null,
  opts: UpdateActorOpts,
  opsOwner: { orgId: string } | undefined,
  bootstrapManifest: LoadedBootstrapManifest | undefined,
  state: ExtensionRunState,
): Promise<boolean> {
  if (!state.extensionMoved || !ext) return true;
  // An owner update was authorized at its start: the put-back is not checked again
  const back = opsOwner && { ...opsOwner, rollback: true as const };
  try {
    if (ext.previous !== null) {
      const { source, sha256, catalog_item_id } = ext.previous;
      await host.ops.install(checked.name, sha256, actor, opts.actorTokenId, {
        ...(source === "catalog" && catalog_item_id && { catalogItemId: catalog_item_id }),
        ...(source === "bootstrap" && {
          bootstrap: true,
          ...(bootstrapManifest !== undefined && { bootstrapManifest }),
        }),
        ...(back && { owner: back }),
      });
      // Restore the serving state after a removal or a single-provider conflict.
      if (state.removedEnabled || state.leftDisabled !== undefined) {
        await host.ops.enable(
          checked.name,
          actor,
          opts.actorTokenId,
          back,
          undefined,
          source === "bootstrap" && bootstrapManifest !== undefined
            ? { bootstrapManifest }
            : undefined,
        );
      }
    } else {
      // Installed by this update: an uninstall needs it disabled first
      if (state.enabledHere) await host.ops.disable(checked.name, actor, opts.actorTokenId, back);
      await host.ops.uninstall(checked.name, actor, opts.actorTokenId, back);
    }
    return true;
  } catch (u) {
    host.log.error("putting a plugin's extension back after a failed update failed", {
      itemId,
      plugin: checked.name,
      err: u,
    });
    return false;
  }
}

function buildUpgradeFailureError(
  e: unknown,
  checked: UpdateDiff,
  step: "extension" | "components",
  code: string,
  rolledBack: boolean,
): Error {
  // A refusal found under the lock (stale, disabled meanwhile, a conflict, a downgrade the
  // extension's migrations refuse): returned as it is
  if (e instanceof ApiError && e.status < 500 && rolledBack) return e;
  return new ApiError(
    "plugin.upgrade_failed",
    rolledBack
      ? `Updating the plugin failed at step ${step} (${code}); the platform is back at version ${checked.from ?? "(none)"}`
      : `Updating the plugin failed at step ${step} (${code}) and putting its extension back failed; check the extension in the admin console`,
    [
      {
        step,
        code,
        ...(e instanceof ApiError && { message: e.message }),
        ...(e instanceof ApiError && e.details !== undefined && { causeDetails: e.details }),
        rolledBack,
      },
    ],
  );
}

async function notifyPostCommit(
  host: PlatformUpgradeHost,
  actor: string | null,
  itemId: string,
  checked: UpdateDiff,
  ext: ExtensionStep | null,
  owner: OwnerMode | undefined,
  granted: boolean,
  result: PlatformUpdateResult,
): Promise<PlatformUpdateResult> {
  // After the commit and outside the put-back's reach: hints and display reads only
  if (granted) {
    await host.permissions.notifyApproved(checked.name);
    return result;
  }
  if (actor !== null && owner === undefined && ext?.sha256 && ext.to !== null) {
    // the moved revision still waits for a person's review: the Platform handoff says so
    const pending = await host.permissions
      .reviewTarget(checked.name, { version: ext.to, sha256: ext.sha256, catalogItemId: itemId })
      .then((r) => r.consent.kind === "review")
      .catch(() => false);
    if (pending) return { ...result, permissionReviewPending: true };
  }
  return result;
}

export async function executeUpdateLocked(
  host: PlatformUpgradeHost,
  actor: string | null,
  itemId: string,
  input: PlatformUpdateInput,
  opts: UpdateActorOpts,
  owner?: OwnerMode,
  mode: UpdateMode = "standalone",
  bootstrapManifest?: LoadedBootstrapManifest,
): Promise<PlatformUpdateResult> {
  // Storage is read and written here, before any transaction
  const checked = await host.diff(itemId, input.version, {
    ...(owner && { owner }),
  });
  if (checked.diffHash !== input.diffHash) throw stale();
  // A combined import/update already rechecked the proof before approval. Bootstrap
  // authorizes its own revision through the reviewed pin, without an attestation lookup.
  const publisherProof =
    actor !== null && owner === undefined && mode === "standalone"
      ? await host.verifyStoredPublisher(checked.to)
      : undefined;
  const ext = checked.extension;
  if (owner !== undefined && ext?.sha256) {
    throw new ApiError(
      "catalog.org_upload_code",
      "Remove the extension before uploading to an organization, or ask a super admin to import the package on the platform.",
    );
  }
  const ack = input.fullAccessAcknowledgement;
  const consent = await prepareConsentTracker(
    host,
    actor,
    itemId,
    checked,
    ack,
    publisherProof,
    owner,
    mode,
  );
  await consent.checkTargetConsent?.();
  const prepared = await host.platform.prepareSync(itemId, input.version);
  // The extension admin re-checks the actor: a super admin, or for an owner update the owner
  // org's admin (and audits it with `ownerOrgId`)
  const opsOwner = owner && { orgId: owner.orgId };
  let step: "extension" | "components" = "extension";
  const state: ExtensionRunState = {
    frozen: undefined,
    extensionMoved: false,
    enabledHere: false,
    leftDisabled: undefined,
    removedEnabled: false,
  };
  let result: PlatformUpdateResult;
  let granted = false;
  try {
    await applyExtensionStep(
      host,
      actor,
      itemId,
      checked,
      ext,
      ack,
      publisherProof,
      consent,
      opts,
      opsOwner,
      bootstrapManifest,
      state,
    );
    // Carry the acknowledged review rebuilt under the install lock into the approval
    // transaction. Load the installed package outside that transaction without rebasing
    // the review's previous grant after a replica's automatic promotion.
    let approval: PreparedApproval | undefined;
    if (ack !== undefined && !state.frozen) {
      const acknowledgedReview = consent.getAcknowledgedReview();
      if (!ext?.sha256 || acknowledgedReview === undefined) {
        throw new Error("Catalog update lost its checked approval target");
      }
      approval = await host.permissions.prepareApproval(
        checked.name,
        ext.sha256,
        ack,
        acknowledgedReview,
      );
    }
    step = "components";
    const { diff, grant } = await host.commit(
      actor,
      itemId,
      input,
      opts,
      {
        contents: checked.contents,
        ...(state.frozen && { frozen: state.frozen }),
        extension: ext,
        createOrgs: [...new Set(checked.creates.map((c) => c.orgId))],
        ...(publisherProof !== undefined && { publisherProof }),
        ...(approval !== undefined && { approval }),
        ...(ack === undefined &&
          consent.checkTargetConsent && { recheckConsent: consent.checkTargetConsent }),
      },
      prepared,
      owner,
    );
    granted = grant !== undefined;
    result = {
      itemId,
      name: diff.name,
      version: diff.to.version,
      components: diff.components,
      extension: extensionView(diff.extension, grant === undefined),
      connectorOrgs: diff.connectorOrgs,
      ...(state.leftDisabled !== undefined && { extensionLeftDisabled: state.leftDisabled }),
      ...(grant !== undefined && { grant }),
    };
  } catch (e) {
    if (state.frozen) await state.frozen.abort();
    const rolledBack = await rollbackExtensionStep(
      host,
      actor,
      itemId,
      checked,
      ext,
      opts,
      opsOwner,
      bootstrapManifest,
      state,
    );
    const code = e instanceof ApiError ? e.code : "internal";
    await host.auditFailure(actor, checked, { step, code, rolledBack }, opts);
    throw buildUpgradeFailureError(e, checked, step, code, rolledBack);
  }
  return notifyPostCommit(host, actor, itemId, checked, ext, owner, granted, result);
}
