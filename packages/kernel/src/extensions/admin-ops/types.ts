import type { PluginExtensionSection } from "@capybara-hq/plugin-sdk";
import type { OfficialPublisherProof } from "../../packages/official-publisher.js";
import type { InstallWarmPermit } from "../approved-permissions.js";
import type { LoadedBootstrapManifest } from "../bootstrap-extra.js";
import type { AdminExtensionView } from "../permission-view.js";
import type { RevisionGrant } from "../revision-grants.js";
import type {
  FullAccessAcknowledgement,
  RevisionGrantOutcome,
  RevisionReview,
} from "../revision-review.js";
import type { SingleProviderNote } from "../single-provider.js";

/**
 * An operation an org admin runs as the owner of an org plugin (an owner update removing or putting
 * back its extension, ruling P3-12'): the actor is re-checked as an admin of `orgId`
 * (`catalog.upload`, under the org row lock) instead of as a super admin, and the audit records
 * the actor with `ownerOrgId`.
 */
export interface ExtensionOpsOwner {
  orgId: string;
  /**
   * Putting the extension back after a failed owner update: the actor was authorized when the
   * update started, so no role is checked again (a demotion meanwhile must not leave the
   * deployment without the extension it had); the audit keeps the actor, marked `rollback`.
   */
  rollback?: true;
}

/**
 * The admin view after an install; `leftDisabled`: this version change left the enabled extension
 * disabled because its new version provides a single-provider point another extension holds.
 */
export type InstallView = AdminExtensionView & { leftDisabled?: SingleProviderNote };

/**
 * Freshly verified publisher proof or human-reviewed grant that the caller will persist in its
 * commit step right after {@link ExtensionAdminOps.install}. Used only when its identity matches
 * the exact catalog revision / extension revision being installed.
 */
export interface InstallVerifiedEvidence {
  proof?: OfficialPublisherProof;
  reviewedGrant?: () => RevisionGrant | undefined;
}

export interface FrozenInstall {
  publish(finish: () => Promise<void>): Promise<RevisionGrantOutcome | undefined>;
  abort(): Promise<void>;
}

export type InstallOptions = {
  review?: () => RevisionReview | undefined;
  acknowledgement?: FullAccessAcknowledgement;
  deferPublication?: (install: FrozenInstall) => void;
  catalogItemId?: string;
  liveItem?: true;
  /** Checks catalog update consent under the item and install locks, before changing the install. */
  checkTargetConsent?: () => Promise<void>;
  owner?: ExtensionOpsOwner;
  /** Selects a verified bootstrap installation, including restoration during rollback. */
  bootstrap?: true;
  /**
   * The bootstrap manifest being applied (e.g. CLI `--manifest` or a custom test manifest).
   * Note: serving kernel replicas always validate bootstrap pins against their own built-in
   * `bootstrap.json` + `bootstrap.extraManifest`, not a one-off CLI `--manifest`.
   */
  bootstrapManifest?: LoadedBootstrapManifest;
  /** Freshly verified publisher proof or reviewed grant the caller commits right after install. */
  verifiedEvidence?: InstallVerifiedEvidence;
};

export type EnableOptions = {
  /** The bootstrap manifest being applied (see `InstallOptions.bootstrapManifest`). */
  bootstrapManifest?: LoadedBootstrapManifest;
  /** Freshly verified publisher proof or reviewed grant the caller commits right after enable. */
  verifiedEvidence?: InstallVerifiedEvidence;
};

export interface InstallPackageRow {
  sha512: string | null;
  package_name: string;
  version: string;
  source: "npm" | "file" | "catalog" | "bootstrap";
  blob_store: "pg" | "object";
  section: unknown;
}

export interface InstallTargetPackage {
  migrationSql: { file: string; sql: string }[];
  section: PluginExtensionSection & { name: string; version: string };
}

export interface LockedInstallRow {
  sha256: string;
  install_generation: string;
  candidate_version: string | null;
  candidate_sha512: string | null;
  version: string;
  source: "npm" | "file" | "catalog" | "bootstrap";
  desired_state: "enabled" | "disabled";
  catalog_item_id: string | null;
  required: boolean;
  migrated_sha: string | null;
  sha512: string | null;
  blob_store: "pg" | "object";
  package_name: string;
  section: unknown;
}

export interface PublishCutoverInput {
  permit: InstallWarmPermit;
  finish: () => Promise<void>;
}

export interface WriteInstallResult {
  permit?: InstallWarmPermit;
  reviewed?: RevisionGrantOutcome;
  pending?: boolean;
  changed: boolean;
  state: "enabled" | "disabled";
  leftDisabled?: SingleProviderNote;
}

export interface CatalogRevisionEvidenceRow {
  version: string;
  source: "npm" | "file" | "marketplace" | "bootstrap" | "git";
  integrity: string | null;
  source_detail: { publisherProof?: unknown } | null;
}

export interface LockedCatalogItemRow {
  marketplace_id: string | null;
  package_name: string | null;
}

export interface RevisionAdmissionInput {
  name: string;
  sha256: string;
  version: string;
  source: "npm" | "file" | "catalog" | "bootstrap";
  required: boolean;
  migratedSha: string | null;
  sha512: string | null;
  catalogItemId: string | null;
  blobStore: "pg" | "object";
  section: PluginExtensionSection;
  catalogRevision?: CatalogRevisionEvidenceRow | undefined;
  lookupCatalogRevision: boolean;
  lockedItem?: LockedCatalogItemRow | undefined;
  preloadedBytes?: { sha256: string; bytes: Uint8Array } | undefined;
  preloadedManifest?: LoadedBootstrapManifest | undefined;
  verifiedEvidence?: InstallVerifiedEvidence | undefined;
  enforceIsolatedSection: boolean;
}

export interface WriteInstallInput {
  name: string;
  sha256: string;
  pkg: InstallPackageRow;
  bytes: Uint8Array;
  target: InstallTargetPackage;
  preloadedManifest: LoadedBootstrapManifest | undefined;
  actor: string | null;
  actorTokenId: string | undefined;
  opts: InstallOptions;
  publish?: PublishCutoverInput | undefined;
}

export interface WriteStateInput {
  name: string;
  state: "enabled" | "disabled";
  actor: string | null;
  actorTokenId: string | undefined;
  owner?: ExtensionOpsOwner | undefined;
  auditDetail?: Record<string, unknown> | undefined;
  enableOpts?: EnableOptions | undefined;
  preloadedSha?: string | undefined;
  preloadedBytes?: { sha256: string; bytes: Uint8Array } | undefined;
  preloadedManifest?: LoadedBootstrapManifest | undefined;
}
