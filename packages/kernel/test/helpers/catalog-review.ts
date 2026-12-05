import type { PluginReview } from "../../src/catalog/plugin-import.js";
import type { PlatformUpdatePreview } from "../../src/catalog/plugin-upgrade.js";

/** Confirms the reviewed import as a super admin would, including its per-realm consent. */
export function importReviewConfirmation(review: Pick<PluginReview, "reviewHash">) {
  const { extension } = review as Pick<PluginReview, "reviewHash" | "extension">;
  const revision = extension?.revision;
  return {
    reviewHash: review.reviewHash,
    ...(revision?.acknowledge.length && {
      fullAccessAcknowledgement: { reviewHash: revision.hash, realms: revision.acknowledge },
    }),
  };
}

/** Confirms the reviewed platform update as a super admin would. */
export function updateReviewConfirmation(
  preview: Pick<PlatformUpdatePreview, "diffHash" | "extension">,
) {
  const review = preview.extension?.review;
  return {
    diffHash: preview.diffHash,
    ...(review?.acknowledge.length && {
      fullAccessAcknowledgement: { reviewHash: review.hash, realms: review.acknowledge },
    }),
  };
}
