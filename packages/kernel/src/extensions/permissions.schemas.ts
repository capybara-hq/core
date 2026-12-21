import { PRIVATE_ENDPOINT_ALIAS_RE } from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import type { PrivateEndpointGap } from "../net/private-endpoint-preflight.js";
import type { PrivateEndpointReview } from "../net/private-endpoints.js";
import type { RouteSchemas } from "../platform/route-schemas.js";
import type { ExecutionDecision, RealmPlacement } from "./execution-realm.js";
import type { PlacementMode } from "./isolated/tier.js";
import type { ReviewDisplay } from "./review-hash.js";
import type { RevisionDecision, RevisionGrantStatus } from "./revision-approvals.js";
import type {
  ApprovalScope,
  ExecutionRealm,
  GrantAuthority,
  GrantSource,
  PublisherEvidence,
  RevisionGrantState,
} from "./revision-grants.js";
import type { RevisionReview } from "./revision-review.js";

/**
 * The shared schemas of the extension permission routes (extension permission model spec,
 * "Review, updates and provenance", "Revocation, audit and people"; plan tasks 1.4a and 1.4j).
 * Requests are zod schemas, used by the controller and by the Platform operations (the parity
 * test compares them); responses are the exported view types. The web (1.4d / 1.4e / 1.4k) and
 * the CLI (1.4f) build against both.
 *
 * Routes (all super admin):
 * - `GET  /api/v1/admin/extension-permissions`: the inventory, one {@link PermissionInventoryEntry}
 *   per install record ({@link PermissionInventory}).
 * - `GET  /api/v1/admin/extension-permissions/:name/review`: the permission review of the
 *   install's current revision ({@link PermissionReviewView}). Its Platform operation returns a
 *   handoff link card to the web confirm page.
 * - `POST /api/v1/admin/extension-permissions/:name/approve`: a person confirms that review
 *   ({@link PermissionApproveBody}), full access included with one acknowledgement per realm. It
 *   is a `human security consent` exclusion of the Platform tool and is refused unattended. Returns
 *   {@link PermissionApproveResult}.
 * - `POST /api/v1/admin/extension-permissions/:name/revoke`: revokes keys of a revision's grant,
 *   or the whole grant ({@link PermissionRevokeBody}); revocation only narrows, so the Platform
 *   tool may do it. Returns {@link PermissionRevokeResult}.
 * - `POST /api/v1/admin/extension-permissions/:name/restore`: restores selected keys of the
 *   installed revision after a super admin's session confirms the reviewed grant state.
 * - `GET  /api/v1/admin/extension-isolation`: the isolation status ({@link IsolationStatus}).
 *
 * The catalog import and import-and-update confirms take the same
 * {@link FullAccessAcknowledgementBody} (`catalog/admin-catalog.schemas.ts`).
 */

/** An extension name as the routes take it (`@Param`). */
export const PermissionNamePathParams = z.object({ name: z.string().min(1).max(64) });
export const BrowserKillReportPathParams = PermissionNamePathParams.extend({ killId: z.uuid() });

const ScopeMode = z.enum(["all", "optional", "named"]);
const ScopeOrgIds = z.array(z.uuid()).min(1).max(2000);
export const PermissionApprovalScope = z.discriminatedUnion("mode", [
  z.object({ mode: z.enum(["all", "optional"]) }).strict(),
  z.object({ mode: z.literal("named"), orgs: ScopeOrgIds }).strict(),
]);

export const PermissionReviewQuery = z
  .object({
    scope: ScopeMode.optional(),
    orgs: z.preprocess(
      (value) => (typeof value === "string" ? [value] : value),
      ScopeOrgIds.optional(),
    ),
  })
  .strict()
  .refine(({ scope, orgs }) => (scope === "named") === (orgs !== undefined), {
    message: "orgs are required for named scope and only allowed with that scope",
    path: ["orgs"],
  });

const Realm = z.enum(["server", "browser", "device"]);
/** `review:v1:<sha256 hex>`, the hash of a revision's permission review (1.2e). */
const ReviewHash = z.string().regex(/^review:v1:[0-9a-f]{64}$/);
/** One exact revision of the named extension: its version and the archive's lowercase sha512. */
export const PermissionRevisionBody = z
  .object({
    version: z.string().min(1).max(256),
    sha512: z.string().regex(/^[0-9a-f]{128}$/),
  })
  .strict();

/**
 * One explicit acknowledgement per realm whose full access a permission review confers, bound to
 * that review's hash (plan task 1.3d): `reviewHash` is the review's `hash`, `realms` exactly its
 * `acknowledge`. A wrong one is refused (409 `plugin.full_access_ack_invalid`).
 */
export const FullAccessAcknowledgementBody = z
  .object({
    reviewHash: z.string().min(1).max(128),
    realms: z.array(Realm).max(3),
    platformCredentialKeys: z.array(z.string().min(1).max(512)).min(1).max(32).optional(),
  })
  .strict();

/**
 * `POST …/:name/approve`: confirms the review `GET …/:name/review` returned for `revision`. The
 * install must still run that revision and the review must still hash to `reviewHash` (else 409
 * `extension.permission_review_stale`). A review that confers full access records its revision
 * grant only with `fullAccessAcknowledgement` naming exactly its realms. A missing or invalid
 * acknowledgement is refused (409 `plugin.full_access_ack_invalid`).
 */
export const PermissionConfirmBody = z
  .object({
    revision: PermissionRevisionBody,
    reviewHash: ReviewHash,
    fullAccessAcknowledgement: FullAccessAcknowledgementBody.optional(),
  })
  .strict();

/** An installed revision can also be reviewed for an explicit target organization scope. */
export const PermissionApproveBody = PermissionConfirmBody.extend({
  approvalScope: PermissionApprovalScope.optional(),
});

// Keep PG bigint values as canonical decimal strings in JSON and in the CAS.
const Epoch = z
  .string()
  .max(19)
  .regex(/^[1-9][0-9]*$/)
  .refine((value) => value.length < 19 || value <= "9223372036854775807");
const CleanupExpectation = z
  .object({
    deployment: z.uuid(),
    profileGeneration: Epoch,
    epoch: Epoch,
    state: z.enum(["pending", "installing", "enabled", "whole", "disabled"]),
    alias: z.string().regex(PRIVATE_ENDPOINT_ALIAS_RE).nullable(),
  })
  .strict();
export interface CleanupInventory {
  revision: z.infer<typeof PermissionRevisionBody>;
  generation: number;
  cleanup: z.infer<typeof CleanupExpectation>;
}
export interface CleanupWithdrawal {
  fenced: true;
  epoch: string;
  drain: "pending" | "drained" | "unknown";
}

/**
 * `POST …/:name/revoke`: revokes `keys` of the revision's live grant (a realm's full access is its
 * `execution.full-access:<realm>` key), or the whole grant without `keys`. Unknown or unrevocable
 * keys -> 409 `extension.permission_keys_unknown`; no live grant -> 404
 * `extension.permission_grant_not_found`.
 */
export const PermissionRevokeBody = z
  .object({
    revision: PermissionRevisionBody,
    /** Inventory grant generation. Required for personal storage, including replacements. */
    generation: z.int().positive().optional(),
    // Missing fields reach the transaction as stale preconditions (409).
    // Supplied values and unknown fields still undergo strict validation (400).
    cleanup: CleanupExpectation.partial().optional(),
    cleanupOnly: z.literal(true).optional(),
    keys: z.array(z.string().min(1).max(512)).min(1).max(200).optional(),
    /** Shown in the audit. */
    reason: z.string().min(1).max(500).optional(),
    suspectedCompromise: z.boolean().optional(),
  })
  .strict();

export type PermissionRevokeInput = z.infer<typeof PermissionRevokeBody>;

const ContainmentIds = z.array(z.string().min(1).max(256));
export const BrowserKillContainmentBody = z
  .object({
    reportId: z.uuid(),
    accounts: ContainmentIds,
    tokens: ContainmentIds,
    shares: ContainmentIds,
    embedNotBefore: z.boolean(),
  })
  .strict();

export type BrowserKillContainmentInput = z.infer<typeof BrowserKillContainmentBody>;

const RestoreKeys = z.array(z.string().min(1).max(512)).min(1).max(10_000);

export const PermissionRestoreBody = z
  .object({
    revision: PermissionRevisionBody,
    reviewHash: z.string().regex(/^restore:v1:[0-9a-f]{64}$/),
    generation: z.int().positive(),
    disabledKeys: RestoreKeys,
    keys: RestoreKeys,
    fullAccessAcknowledgement: FullAccessAcknowledgementBody.optional(),
  })
  .strict();

export type PermissionRestoreInput = z.infer<typeof PermissionRestoreBody>;

export const PERMISSION_ROUTES: readonly RouteSchemas[] = [
  { route: "GET /api/v1/admin/extension-permissions" },
  {
    route: "GET /api/v1/admin/extension-permissions/:name/review",
    params: PermissionNamePathParams,
    query: PermissionReviewQuery,
  },
  {
    route: "POST /api/v1/admin/extension-permissions/:name/approve",
    params: PermissionNamePathParams,
    body: PermissionApproveBody,
  },
  {
    route: "POST /api/v1/admin/extension-permissions/:name/revoke",
    params: PermissionNamePathParams,
    body: PermissionRevokeBody,
  },
  {
    route: "POST /api/v1/admin/extension-permissions/:name/restore",
    params: PermissionNamePathParams,
    body: PermissionRestoreBody,
  },
  {
    route: "GET /api/v1/admin/extension-permissions/:name/kills",
    params: PermissionNamePathParams,
  },
  {
    route: "GET /api/v1/admin/extension-permissions/:name/kills/:killId",
    params: BrowserKillReportPathParams,
  },
  { route: "GET /api/v1/admin/extension-isolation" },
];

// ---- responses -------------------------------------------------------------------------------

/** One exact revision. */
export interface PermissionRevision {
  version: string;
  /** Lowercase hex sha512 of the archive; null while the package backfill has not recorded it. */
  sha512: string | null;
}

/** A revision grant as the inventory shows it (no purposes: the review shows those). */
export interface PermissionGrantSummary {
  generation: number;
  state: RevisionGrantState;
  source: GrantSource;
  authority: GrantAuthority;
  publisherEvidence: PublisherEvidence;
  approvalScope: { mode: ApprovalScope["mode"]; orgs: string[] };
  /** Full-access realms and their forcing keys, net of revocation and retirement. */
  realms: Partial<Record<ExecutionRealm, string[]>>;
  /** Keys still serving. */
  serving: string[];
  /** Keys revoked or retired (every key once the grant is revoked): the Partially revoked rows. */
  withdrawn: string[];
  reviewHash: string;
  approvedBy: string | null;
  approvedAt: string;
}

/** Where one replica placed the revision at its last convergence. */
export interface PermissionReplicaPlacement {
  replicaId: string;
  /** The revision that replica placed (it may still be converging to the installed one). */
  version: string;
  host: "available" | "not_configured" | "failing";
  decision: Pick<ExecutionDecision, "kind" | "fullAccess" | "unknownKeys" | "confirmable">;
  uncovered: Partial<Record<ExecutionRealm, string[]>>;
  placement: PlacementMode;
  hostReasonRetired: boolean;
}

/** One install record in the inventory. */
export interface PermissionInventoryEntry {
  plugin: string;
  /** The installed revision. */
  revision: PermissionRevision;
  /**
   * `catalog`, `npm`, `file` or `bootstrap` (install records only: a config-declared extension's
   * revision is reviewed by the bootstrap review, plan task 1.3c).
   */
  source: string;
  catalogItemId: string | null;
  required: boolean;
  /** The admission decision of the installed revision (status, keys, would serve). */
  status: RevisionGrantStatus;
  decision: RevisionDecision;
  /** The installed revision's own grant (any state), if it ever had one. */
  grant: PermissionGrantSummary | null;
  /** The install's approved revision when it is another one (an upgrade waiting for review). */
  approved: (PermissionRevision & { generation: number }) | null;
  /** The install's candidate revision, waiting for review. */
  candidate:
    | (PermissionRevision & { unavailable?: "unreadable"; reviewAfterInstall?: true })
    | null;
  /** Per live replica, the placement from its last convergence (empty until it ran). */
  placements: PermissionReplicaPlacement[];
}

export interface PermissionInventory {
  /** Independent of installed entries so pending and historical consent remain addressable. */
  storageCleanup?: CleanupInventory;
  entries: PermissionInventoryEntry[];
  /** Required installs without a serving grant: the start gate refuses to serve. */
  missingRequired: string[];
}

/** `GET …/:name/review`. */
export interface PermissionReviewView {
  plugin: string;
  revision: { version: string; sha512: string };
  /** The review of that revision: display, hash, consent, realms to acknowledge, block. */
  review: Pick<RevisionReview, "hash" | "consent" | "acknowledge" | "blocked"> & {
    display: ReviewDisplay;
  };
  restoration?: PermissionRestorationReview;
  /** The web confirm page for this review (what the Platform operation's handoff opens). */
  confirmUrl: string;
  /** Manifest paths and sizes of the client files in the exact revision being reviewed. */
  clientFiles?: { path: string; size: number }[];
  /**
   * The deployment's isolation state now (`GET /api/v1/admin/extension-isolation`'s `state`): the
   * review binds only whether the supervisor is configured, so show this beside it (a revision
   * that runs isolated is unavailable while the supervisor fails).
   */
  isolation: "not_configured" | "available" | "failing" | "unknown";
  personalStorage?: PersonalStorageStatus;
  /**
   * Where each realm of the revision runs on the host now: the execution decision's mode per realm
   * with the live isolation state (`unknown` counts as failing), so an isolated server realm on a
   * failing supervisor reads `unavailable`. Display beside the review, not in its hash: the
   * display's `execution` binds the host profile only.
   */
  placement: Record<ExecutionRealm, RealmPlacement["mode"]>;
  /**
   * Private endpoints beside the review (deployment config, not part of its hash): `declared`,
   * per alias the revision declares (`permissions.net.privateEndpoints`), the origin this
   * deployment's `net.privateEndpoints.<alias>` grants the plugin, or null when that alias is not
   * configured for it; `undeclared`, the aliases that list the plugin without a matching
   * declaration. The kernel refuses requests through those aliases.
   */
  privateEndpoints: PrivateEndpointReview;
  /** Display names of the organizations in a named target approval scope. */
  scopeOrgNames?: string[];
}

/** The installed grant state shown before the person chooses the keys to restore. */
export interface PermissionRestorationReview {
  hash: string;
  generation: number;
  disabledKeys: string[];
  choices: { key: string; realm?: ExecutionRealm }[];
}

export interface PermissionRestoreResult {
  plugin: string;
  revision: PermissionReviewView["revision"];
  grant: PermissionGrantSummary;
  restored: string[];
}

/** `POST …/:name/approve`. */
export interface PermissionApproveResult {
  plugin: string;
  revision: { version: string; sha512: string };
  /** What happened to the revision grant. */
  grant:
    | { status: "granted" | "kept"; generation: number }
    | { status: "continued"; generation: number; fullAccess: ExecutionRealm[] }
    | { status: "skipped"; reason: string };
}

/** `POST …/:name/revoke`. */
export interface PermissionRevokeResult {
  cleanup?: CleanupWithdrawal;
  plugin: string;
  revision: { version: string; sha512: string };
  grant: PermissionGrantSummary;
  /** Keys this revocation withdrew. */
  withdrawn: string[];
  /** Per full-access realm revoked, where the revision goes next. */
  fullAccess: { realm: ExecutionRealm; next: "isolated" | "pending_approval" }[];
}

/** A supervisor check that can fail, in the order the kernel runs them. */
export type IsolationCheck = "guard_reachability" | "engine_runtime" | "image" | "postgres_socket";

/** One live replica's supervisor readiness, as its last probe saw it. */
export interface ReplicaIsolation {
  replicaId: string;
  /** `not_configured`: this replica runs without the supervisor (a mixed configuration). */
  state: "available" | "failing" | "not_configured";
  /** The first check that failed (`failing` only). */
  failedCheck: IsolationCheck | null;
  /** When its last probe ran; null when not configured. */
  probedAt: string | null;
}

/** A plugin a failing supervisor keeps from running (it would run isolated). */
export interface IsolationPausedPlugin {
  serving: import("./sources.js").ReplicaServing;
  servingVersions: string[];
  plugin: string;
  version: string;
  /** The replicas where it is paused. */
  replicas: string[];
}

/**
 * `GET /api/v1/admin/extension-isolation`. Not configured: only the state, the kernel probes
 * nothing. Configured: `available` when every live replica's supervisor passed its checks,
 * `failing` when any did not (`replicas` says which check), `unknown` before any replica probed.
 */
export interface PersonalStorageStatus {
  state: "verified" | "unavailable";
  plugin: "object-store-s3";
  version?: string;
}

export type IsolationStatus =
  | { state: "not_configured"; personalStorage?: PersonalStorageStatus }
  | {
      state: "available" | "failing" | "unknown";
      replicas: ReplicaIsolation[];
      paused: IsolationPausedPlugin[];
      /** Platform endpoints `ctx.net` would not admit for isolated plugins (#1459). */
      privateEndpointGaps: PrivateEndpointGap[];
    };

/**
 * The org-facing disclosure of an optional full-access plugin (spec "Review, updates and
 * provenance" step 3; the 1.4f org page), on the org catalog item read: shown to the org's admins
 * when the plugin's approved revision runs with full access, null otherwise (and always null for
 * other members). No secrets, no other org's data, no deployment internals beyond the realms and
 * why they need full access.
 */
export interface FullAccessDisclosure {
  approvedRevision: { version: string };
  realms: ExecutionRealm[];
  /**
   * Why full access is needed, by class: `host_no_isolation` (the deployment runs without the
   * isolation supervisor), `provider_contract` (an extension point without an isolated form yet),
   * `client_code` (code in the app page), `device_host` (a service outside the device sandbox),
   * `declared` (a declared capability that only runs with the kernel's privileges).
   */
  reasons: FullAccessReason[];
  approverAuthority: GrantAuthority;
  approvedAt: string;
}

export type FullAccessReason =
  | "host_no_isolation"
  | "provider_contract"
  | "client_code"
  | "device_host"
  | "declared";
