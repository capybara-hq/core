import type { PermissionReviewView } from "../../src/extensions/permissions.schemas.js";

/**
 * The body that approves exactly the permission review `GET
 * /api/v1/admin/extension-permissions/:name/review` returned (plan task 1.4a): its revision and
 * hash, and each full-access realm acknowledged, as a super admin confirming it on the web would.
 * A blocked review (a fixture without purposes) is approved without an acknowledgement, which is
 * refused for it: the legacy snapshot is written and the grant skipped (shadow mode).
 */
export function approveBody(review: PermissionReviewView): Record<string, unknown> {
  const { hash, acknowledge } = review.review;
  return {
    revision: review.revision,
    reviewHash: hash,
    ...(acknowledge.length > 0 &&
      review.review.blocked === undefined && {
        fullAccessAcknowledgement: { reviewHash: hash, realms: acknowledge },
      }),
  };
}

export const reviewUrl = (name: string) =>
  `/api/v1/admin/extension-permissions/${encodeURIComponent(name)}/review`;
export const approveUrl = (name: string) =>
  `/api/v1/admin/extension-permissions/${encodeURIComponent(name)}/approve`;
