import type { TokenReviewStatus } from "./types.js";

/** The `extra` keys the API server sets for a token bound to a pod. */
export const POD_NAME_EXTRA = "authentication.kubernetes.io/pod-name";
export const POD_UID_EXTRA = "authentication.kubernetes.io/pod-uid";

export interface ExpectedBoundIdentity {
  namespace: string;
  serviceAccount: string;
  /** The audience the token must have been reviewed for (spec §5.4: `capybara-sandbox`). */
  audience: string;
}

export interface BoundPodIdentity {
  namespace: string;
  serviceAccount: string;
  podName: string;
  podUid: string;
}

/** The one non-empty value of `values`, else undefined (missing, empty or ambiguous). */
function single(values: readonly string[] | undefined): string | undefined {
  if (values === undefined || values.length !== 1) return undefined;
  const [value] = values;
  return value === undefined || value === "" ? undefined : value;
}

/**
 * The pod a reviewed token is bound to, or null. Every condition must hold: the review
 * authenticated the token, the user is exactly `system:serviceaccount:NS:SA` of `expected`, the
 * pod name and pod UID extras each hold exactly one non-empty value, and the reviewed audiences
 * include `expected.audience`. The caller still compares the pod with the one it created.
 */
export function boundPodIdentity(
  status: TokenReviewStatus,
  expected: ExpectedBoundIdentity,
): BoundPodIdentity | null {
  if (status.authenticated !== true || status.user === undefined) return null;
  const username = `system:serviceaccount:${expected.namespace}:${expected.serviceAccount}`;
  if (status.user.username !== username) return null;
  if (!status.audiences?.includes(expected.audience)) return null;
  const extra = status.user.extra;
  const podName = single(extra?.[POD_NAME_EXTRA]);
  const podUid = single(extra?.[POD_UID_EXTRA]);
  if (podName === undefined || podUid === undefined) return null;
  return {
    namespace: expected.namespace,
    serviceAccount: expected.serviceAccount,
    podName,
    podUid,
  };
}
