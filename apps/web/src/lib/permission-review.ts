// The web projection of the draft permission review contract in core #1474.
export type ReviewRealm = "server" | "browser" | "device";
export const REVIEW_REALMS = ["server", "browser", "device"] as const;

export type ReviewRisk = "informational" | "standard" | "sensitive" | "custodian" | "fullAccess";
export const REVIEW_RISKS = [
  "fullAccess",
  "custodian",
  "sensitive",
  "standard",
  "informational",
  "unknown",
] as const;

type Scope = { mode: "named" | "optional" | "all"; orgs: string[] };
type PublisherIdentity = {
  issuer: string;
  identity: string;
  repository?: string;
  repositoryId?: string;
  ownerId?: string;
  workflow?: string;
  refClass?: string;
};
type Publisher = {
  evidence: "verified" | "pin_only" | "none";
  identity?: PublisherIdentity | null;
};

export interface PermissionReviewRow {
  key: string;
  zh: string;
  en: string;
  risk: ReviewRisk | null;
  reason: string | null;
  change: "added" | "retained" | "purpose_changed" | "regranted" | "broadened";
}

export interface RevisionPermissionReview {
  hash: string;
  acknowledge: ReviewRealm[];
  blocked?: string;
  display: {
    rows: PermissionReviewRow[];
    missingPurposes: string[];
    unknownKeys: string[];
    removed: string[];
    execution: { realms: Partial<Record<ReviewRealm, string[]>> };
    approvalScope: Scope;
    publisher: Publisher;
    previous: { approvalScope: Scope; publisher: Publisher } | null;
  };
}

export interface ExtensionPermissionReview {
  plugin: string;
  revision: { version: string; sha512: string };
  review: RevisionPermissionReview;
  confirmUrl: string;
  clientFiles?: { path: string; size: number }[];
  isolation: "not_configured" | "available" | "failing" | "unknown";
}

export interface ExtensionPermissionApproval {
  revision: ExtensionPermissionReview["revision"];
  reviewHash: string;
  fullAccessAcknowledgement?: FullAccessAcknowledgement;
}

export type ExtensionPermissionApprovalResult = Pick<
  ExtensionPermissionReview,
  "plugin" | "revision"
> & {
  grant:
    | { status: "granted" | "kept"; generation: number }
    | { status: "continued"; generation: number; fullAccess: ReviewRealm[] }
    | { status: "skipped"; reason: string };
};

export const extensionPermissionConfirmHref = (name: string) =>
  `/admin/plugins/extensions/${encodeURIComponent(name)}/permissions`;

export interface FullAccessAcknowledgement {
  reviewHash: string;
  realms: ReviewRealm[];
}

export function fullAccessAcknowledgement(
  review: RevisionPermissionReview | undefined,
  checked: FullAccessAcknowledgement | undefined,
): FullAccessAcknowledgement | undefined {
  if (
    review === undefined ||
    review.acknowledge.length === 0 ||
    checked?.reviewHash !== review.hash ||
    !review.acknowledge.every((realm) => checked.realms.includes(realm))
  ) {
    return undefined;
  }
  return { reviewHash: review.hash, realms: review.acknowledge };
}

const SCOPE_BREADTH = { named: 0, optional: 1, all: 2 } as const;
const IDENTITY_FIELDS = [
  "issuer",
  "identity",
  "repository",
  "repositoryId",
  "ownerId",
  "workflow",
  "refClass",
] as const;

export function permissionUpgradeDiff(display: RevisionPermissionReview["display"]) {
  const before = display.previous;
  if (before === null) return undefined;
  const { publisher, approvalScope } = display;
  const oldIdentity = before.publisher.identity;
  const newIdentity = publisher.identity;
  return {
    broadened: display.rows.filter(
      ({ change }) => change === "added" || change === "broadened" || change === "regranted",
    ),
    publisherChanged:
      before.publisher.evidence !== publisher.evidence ||
      IDENTITY_FIELDS.some((field) => oldIdentity?.[field] !== newIdentity?.[field]),
    scopeWidened:
      SCOPE_BREADTH[approvalScope.mode] > SCOPE_BREADTH[before.approvalScope.mode] ||
      (approvalScope.mode === "named" &&
        before.approvalScope.mode === "named" &&
        approvalScope.orgs.some((org) => !before.approvalScope.orgs.includes(org))),
    changed: display.rows.filter(({ change }) => change === "purpose_changed"),
    removed: display.removed,
  };
}

export const ISOLATION_GUIDANCE =
  "https://github.com/capybara-hq/core/blob/main/docs/deploy/README.md#host-preflight";
export const ISOLATION_HOST_CHECK = "capybara doctor isolation";
