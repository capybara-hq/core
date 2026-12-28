import type { HostIsolation } from "../execution-realm.js";
import type { ExtensionPackage } from "../package.js";
import type { PersonalStorageIdentity } from "../personal-storage.js";
import type { ReviewDisplay } from "../review-hash.js";
import {
  type ApprovalScope,
  type ExecutionRealm,
  fullAccessKey,
  type GrantAuthority,
  type NewRevisionGrant,
} from "../revision-grants.js";
import type { StorageCleanupReview } from "../storage-cleanup-review.js";

/** Bump when the batch's shape or the meaning of a field changes. */
export const BOOTSTRAP_REVIEW_CONTRACT = 1;

export type BootstrapProfile = HostIsolation | "personal_storage";
/** Where a reviewed revision comes from. */
export type BootstrapRevisionOrigin = "manifest" | "extra" | "config";

/** A revision's archive as the review read it. */
export type BootstrapArtifact =
  | { kind: "extension"; pkg: ExtensionPackage; personalStorage?: PersonalStorageIdentity }
  | { kind: "declarative" }
  | { kind: "unavailable"; problem: string };

/** One revision of the batch before the grants are consulted. */
export interface BootstrapRevisionInput {
  name: string;
  version: string;
  origin: BootstrapRevisionOrigin;
  required: boolean;
  builtin: boolean;
  /** The org scope its grant is bounded by: `all` for required, builtin and config-declared. */
  scope: "all" | "optional";
  /** Lowercase hex sha512 of the archive (the pin's integrity for a pin). */
  sha512: string;
  artifact: BootstrapArtifact;
}

export type BootstrapEntryStatus =
  /** A live grant of its own. */
  | "granted"
  /** Approving the batch grants it. */
  | "approvable"
  /** Its grant was revoked or retired: only a fresh operator review (the CLI) restores it. */
  | "revoked"
  /** Declared keys without bilingual purposes: Republish with purposes. */
  | "missing_purposes"
  /** A key no catalog row matches: the review cannot be confirmed. */
  | "unconfirmable"
  /** No extension: nothing to grant. */
  | "declarative"
  /** The archive could not be read here. */
  | "unavailable";

export interface BootstrapReviewEntry {
  name: string;
  version: string;
  sha512: string;
  origin: BootstrapRevisionOrigin;
  required: boolean;
  builtin: boolean;
  scope: "all" | "optional";
  status: BootstrapEntryStatus;
  display?: ReviewDisplay;
  reviewHash?: string;
  /** The live grant's generation, when granted. */
  generation?: number;
  /** The live grant's authority, when granted (an `auto` one is refused in production). */
  authority?: GrantAuthority;
  /**
   * The generation of a live grant this revision's approval replaces: its grant never reviewed a
   * full-access realm this host forces now (isolation lost, a host reason retired) or a key this
   * review shows, so it is approvable again. Only the operator's CLI review replaces it, never a
   * preseed or automatic approval; its revocations carry over.
   */
  replaces?: number;
  /** Why it is replaced: a key or realm the grant never reviewed, or a narrower scope. */
  replacesReason?: "review" | "scope";
  /** What the live grant withdrew (hashed with the batch). */
  revocations?: {
    disabledKeys: string[];
    retiredKeys: string[];
    retiredForcing: Partial<Record<ExecutionRealm, string[]>>;
  };
  /** A granted revision admission serves: its grant covers every realm it forces (none revoked). */
  serving?: boolean;
  /**
   * The newest grant when it is no longer live (revoked or retired): bound by the batch hash, so a
   * hash taken before a revocation cannot reopen the revision without a new review.
   */
  terminal?: { generation: number; state: string };
  problem?: string;
}

export interface BootstrapReview {
  cleanup?: StorageCleanupReview;
  cleanupEpoch?: string;
  /** `bootstrap:v<contract>:<sha256 hex>`. */
  hash: string;
  host: BootstrapProfile;
  entries: BootstrapReviewEntry[];
  /** Every archive was read: only a complete review can be approved. */
  complete: boolean;
}

/** The kernel's start gate: the kernel refuses to serve while `missingRequired` is not empty. */
export interface BootstrapStartGate {
  /** Required pins, config-declared extensions and required installs without a serving grant. */
  missingRequired: string[];
  /**
   * The granted entries among them that do not serve because keys of their grant were revoked
   * (a full-access realm): `--restore` on the approve command restores them.
   */
  revoked?: { name: string; version: string; keys: string[] }[];
  /** Pin names whose archives could not be read, when the review is incomplete. */
  unavailable?: string[];
  /** The batch hash to approve, when the review is complete. */
  hash?: string;
  /** The command that clears it. */
  command: string;
}

export type ApprovalVia = "cli" | "config" | "auto";

export interface BootstrapApproval {
  /** A new storage grant can unblock installation before cleanup can be approved. */
  cleanup?: "deferred" | "approved";
  hash: string;
  /** Revoked keys the operator restored (`--restore`), per entry. */
  restored?: { name: string; version: string; keys: string[] }[];
  /** Revisions granted now. */
  granted: { name: string; version: string; generation: number }[];
  /** Revisions left without a grant, with why. */
  skipped: { name: string; version: string; reason: string }[];
}

function formatStartGateAction(gate: BootstrapStartGate): string {
  if (gate.hash !== undefined) {
    return `Review the bootstrap batch ${gate.hash} with \`capybara bootstrap review\`, then run \`${gate.command}\``;
  }
  const unavailable = gate.unavailable?.length
    ? ` (unavailable: ${gate.unavailable.join(", ")})`
    : "";
  return `The review is incomplete${unavailable}; run \`${gate.command}\` and approve the batch it shows`;
}

/** The start gate refuses to serve (a required revision has no serving grant). */
export class BootstrapStartGateError extends Error {
  constructor(readonly gate: BootstrapStartGate) {
    super(
      `The kernel does not serve: required extension revisions have no serving grant (${gate.missingRequired.join(", ")}). ${formatStartGateAction(gate)}; a required install whose grant was revoked needs a new review in the admin console or \`capybara extensions approve <name> --review-hash <hash>\`.`,
    );
    this.name = "BootstrapStartGateError";
  }
}

export interface PreseedReviewReport {
  reason: "incomplete" | "stale";
  level: "warn" | "info";
  message: string;
  fields: {
    preseeded: readonly string[];
    hash?: string;
    unavailable?: string[];
    command: string;
  };
}

export class BootstrapReviewError extends Error {
  constructor(
    readonly code: "stale" | "incomplete" | "restore",
    message: string,
  ) {
    super(message);
    this.name = "BootstrapReviewError";
  }
}

export const APPROVAL_SOURCE: Record<ApprovalVia, NewRevisionGrant["source"]> = {
  cli: "operator_cli",
  config: "operator_config",
  auto: "auto",
};

/** `sha512-<base64>` (a pin's integrity) as lowercase hex. */
export function integrityHex(integrity: string): string {
  return Buffer.from(integrity.replace(/^sha512-/, ""), "base64").toString("hex");
}

/** The approval scope of a batch revision's grant. */
export function scopeOf(input: Pick<BootstrapRevisionInput, "scope">): ApprovalScope {
  return { mode: input.scope };
}

export function unavailablePinNames(review: Pick<BootstrapReview, "entries">): string[] {
  return review.entries.filter((e) => e.status === "unavailable").map((e) => e.name);
}

/** The status of a reviewed revision without a grant of its own (the live and fresh reviews share it). */
export function ungrantedStatus(display: ReviewDisplay): BootstrapEntryStatus {
  if (display.missingPurposes.length > 0) return "missing_purposes";
  if (!display.execution.confirmable) return "unconfirmable";
  return "approvable";
}

/**
 * A terminal entry whose key-by-key revocations cover every key it would grant: reopening it
 * opens a generation born revoked, so only an explicit `--restore` brings it back.
 */
export function reopensRevoked(e: BootstrapReviewEntry): boolean {
  const disabled = e.revocations?.disabledKeys ?? [];
  const rows = e.display?.rows ?? [];
  return (
    e.status === "revoked" && rows.length > 0 && rows.every((row) => disabled.includes(row.key))
  );
}

/** A terminal entry a plain reopen would not serve: every key, or a forced realm, stays revoked. */
export function reopensWithoutServing(e: BootstrapReviewEntry): boolean {
  const disabled = e.revocations?.disabledKeys ?? [];
  const realms = Object.keys(e.display?.execution.realms ?? {}) as ExecutionRealm[];
  return (
    reopensRevoked(e) ||
    (e.status === "revoked" && realms.some((realm) => disabled.includes(fullAccessKey(realm))))
  );
}

export function skipReason(e: BootstrapReviewEntry, via: ApprovalVia): string {
  switch (e.status) {
    case "missing_purposes":
      return `Republish with purposes: ${e.display?.missingPurposes.join(", ")}`;
    case "unconfirmable":
      return `unknown permission keys: ${e.display?.unknownKeys.join(", ")}`;
    case "revoked":
      return via === "cli"
        ? "its grant was revoked or retired"
        : "its grant was revoked or retired; only `capybara bootstrap approve --review-hash` restores it";
    case "unavailable":
      return e.problem ?? "the archive could not be read";
    default:
      return e.status;
  }
}
