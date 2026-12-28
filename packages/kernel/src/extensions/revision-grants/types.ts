import type { ExecutionRealm } from "../execution-realm.js";

export { EXECUTION_REALMS, type ExecutionRealm, fullAccessKey } from "../execution-realm.js";

/** An exact package revision. `sha512` is the lowercase hex digest of the package archive. */
export interface RevisionIdentity {
  plugin: string;
  version: string;
  sha512: string;
}

export type RevisionGrantState = "approved" | "partially_revoked" | "revoked" | "retired";
/** How a grant was made. */
export type GrantSource = "review" | "operator_config" | "operator_cli" | "auto" | "continuity";
/** The approving authority a grant exercises; continuity carries its source grant's. */
export type GrantAuthority = "super_admin" | "operator" | "auto";
export type PublisherEvidence = "verified" | "pin_only" | "none";
export type ApprovalScope =
  | { mode: "all" | "optional" }
  | { mode: "named"; orgs: readonly string[] };

/** One reviewed permission row with its bilingual purpose. */
export interface PurposeRow {
  key: string;
  zh: string;
  en: string;
}

/**
 * A verified publisher identity, normalized by `catalog/provenance.ts`. Continuity compares it
 * exactly: a changed repository, its ids, the workflow or the ref class needs a new review.
 */
export interface PublisherIdentity {
  issuer: string;
  /** `<repository>/<workflow>`: who builds, without the ref (that is `refClass`). */
  identity: string;
  repository?: string;
  /** The repository's and owner's numeric ids: a repository recreated under the same name differs. */
  repositoryId?: string;
  ownerId?: string;
  workflow?: string;
  /** A branch ref exactly (`refs/heads/main`), or `refs/tags/*` for any release tag. */
  refClass?: string;
}

export interface NewRevisionGrant {
  revision: RevisionIdentity;
  /** Exactly one row per canonical key, the key set of the reviewed surface. */
  purposes: readonly PurposeRow[];
  /**
   * Full-access realms granted, each with the forcing keys it covers. Each realm needs its
   * {@link fullAccessKey} among the purposes, and that key needs a realm here.
   */
  realms?: Partial<Record<ExecutionRealm, readonly string[]>>;
  personalStorage?: string | undefined;
  reviewHash: string;
  approvalScope: ApprovalScope;
  source: GrantSource;
  publisher:
    | { evidence: "verified"; identity: PublisherIdentity }
    | { evidence: "pin_only" | "none" };
  /** The revision whose live grant this one continues; required with source `continuity` only. */
  continuedFrom?: RevisionIdentity;
  approvedBy: string | null;
}

export interface RevisionGrant {
  revision: RevisionIdentity;
  generation: number;
  keys: string[];
  purposes: PurposeRow[];
  purposesDigest: string;
  realms: Partial<Record<ExecutionRealm, string[]>>;
  personalStorage?: string | undefined;
  reviewHash: string;
  approvalScope: ApprovalScope;
  source: GrantSource;
  authority: GrantAuthority;
  publisher: PublisherIdentity | null;
  publisherEvidence: PublisherEvidence;
  continuedFrom: (RevisionIdentity & { generation: number }) | null;
  state: RevisionGrantState;
  /** True when the newest generation stopped serving through key revocations. */
  revokedByKeys: boolean;
  disabledKeys: string[];
  retiredKeys: string[];
  retiredForcing: Partial<Record<ExecutionRealm, string[]>>;
  approvedBy: string | null;
  approvedAt: Date;
  stateChangedBy: string | null;
  stateChangedAt: Date | null;
}

/** What a continuation proposes: compared with the live source grant by `continuityProblem`. */
export interface ContinuationCandidate {
  purposes: readonly PurposeRow[];
  realms: Partial<Record<ExecutionRealm, readonly string[]>>;
  approvalScope: ApprovalScope;
  publisher: NewRevisionGrant["publisher"];
}

export type RevisionGrantErrorCode =
  | "invalid"
  | "conflict"
  | "not_found"
  | "terminal"
  | "unknown_keys"
  | "not_live"
  | "not_continuous";

export class RevisionGrantError extends Error {
  constructor(
    readonly code: RevisionGrantErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "RevisionGrantError";
  }
}

export type HostKeyGrant = Pick<RevisionGrant, "state" | "keys" | "disabledKeys" | "retiredKeys">;

export type GrantRow = {
  plugin: string;
  version: string;
  sha512: string;
  generation: number;
  keys: string[];
  purposes: PurposeRow[];
  purposes_digest: string;
  realms: Record<string, string[]>;
  personal_storage: string | null;
  review_hash: string;
  approval_scope: "all" | "optional" | "named";
  source: GrantSource;
  authority: GrantAuthority;
  publisher: Record<string, string> | null;
  publisher_evidence: PublisherEvidence;
  continued_version: string | null;
  continued_sha512: string | null;
  continued_generation: number | null;
  state: RevisionGrantState;
  revoked_by_keys: boolean;
  disabled_keys: string[];
  retired_keys: string[];
  retired_forcing: Record<string, string[]>;
  approved_by: string | null;
  approved_at: Date;
  state_changed_by: string | null;
  state_changed_at: Date | null;
};

export interface GrantUpdateSet {
  state?: RevisionGrantState;
  revoked_by_keys?: boolean;
  disabled_keys?: readonly string[];
  retired_keys?: readonly string[];
  retired_forcing?: Record<string, string[]>;
}

export const SHA512_HEX = /^[0-9a-f]{128}$/;
export const FULL_ACCESS_PREFIX = "execution.full-access:";
export const SOURCE_AUTHORITY: Record<Exclude<GrantSource, "continuity">, GrantAuthority> = {
  review: "super_admin",
  operator_config: "operator",
  operator_cli: "operator",
  auto: "auto",
};

export const LIVE_STATES = ["approved", "partially_revoked"] as const;
/** The sources that may open a new generation after a revocation or retirement: human review. */
export const REVIVING_SOURCES: ReadonlySet<GrantSource> = new Set(["review", "operator_cli"]);

/**
 * The sources that may replace a live automatic grant that does not count here: human review and
 * the operator (the CLI, or a preseed in the config).
 */
export const SUPERSEDING_AUTO: ReadonlySet<GrantSource> = new Set([
  "review",
  "operator_cli",
  "operator_config",
]);
export const SCOPE_BREADTH = { named: 0, optional: 1, all: 2 } as const;
