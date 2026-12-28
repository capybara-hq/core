import { createHash } from "node:crypto";
import type { PlatformReview } from "../../net/platform-routes.js";
import { canonicalJson } from "../../tools/canonical-json.js";
import { placementHost } from "../execution-realm.js";
import { deploymentConfigIsolatable, unbrokeredSecretFields } from "../isolated/admission.js";
import { permissionSetOfPackage } from "../package.js";
import { STORAGE_PLUGIN } from "../personal-storage.js";
import { type ReviewDisplay, reviewDisplay, revisionReviewHash } from "../review-hash.js";
import type { ApprovalScope, GrantAuthority, RevisionGrant } from "../revision-grants.js";
import {
  type StorageCleanupReview,
  type StorageCleanupScope,
  storageCleanupReview,
} from "../storage-cleanup-review.js";
import {
  BOOTSTRAP_REVIEW_CONTRACT,
  type BootstrapEntryStatus,
  type BootstrapProfile,
  type BootstrapReview,
  type BootstrapReviewEntry,
  type BootstrapRevisionInput,
  integrityHex,
  type PreseedReviewReport,
  scopeOf,
  unavailablePinNames,
  ungrantedStatus,
} from "./types.js";

/**
 * Diagnostic emitted by `BootstrapReviewService.atStart` when `bootstrap.approvedReviews`
 * is configured but cannot be applied: distinguishes an incomplete offline review (naming the
 * unavailable pins) from a genuine stale preseed whose complete batch hash does not match.
 */
export function preseedReviewReport(
  review: Pick<BootstrapReview, "complete" | "hash" | "entries">,
  preseeded: readonly string[],
  state: { pending: boolean; missingRequired: boolean },
): PreseedReviewReport | undefined {
  if (preseeded.length === 0) return undefined;
  const level = state.pending || state.missingRequired ? "warn" : "info";
  if (!review.complete) {
    const unavailable = unavailablePinNames(review);
    const listed = unavailable.length > 0 ? ` (unavailable: ${unavailable.join(", ")})` : "";
    return {
      reason: "incomplete",
      level,
      message: `bootstrap review: the start-time review is incomplete${listed}; bootstrap.approvedReviews could not be checked and nothing was approved from it`,
      fields: {
        preseeded,
        unavailable,
        command: "capybara bootstrap review",
      },
    };
  }
  if (!preseeded.includes(review.hash)) {
    return {
      reason: "stale",
      level,
      message:
        "bootstrap review: no hash in bootstrap.approvedReviews matches this deployment's review; the preseed is stale and nothing was approved from it",
      fields: {
        preseeded,
        hash: review.hash,
        command: `capybara bootstrap approve --review-hash ${review.hash}`,
      },
    };
  }
  return undefined;
}

/** The reviewed display of one revision with an extension, under the given authority. */
export function bootstrapRevisionDisplay(
  input: BootstrapRevisionInput & { artifact: { kind: "extension" } },
  o: {
    host: BootstrapProfile;
    origins?: PlatformReview;
    authority: GrantAuthority;
    previous: RevisionGrant | undefined;
    /** The scope the grant records, when narrower than the entry's (a `named` grant). */
    approvalScope?: ApprovalScope;
    /** TESTS ONLY: `ExecutionInput.testIsolatedPoints` (from `testIsolatedPointsFor`). */
    testIsolatedPoints?: readonly string[] | undefined;
  },
): ReviewDisplay {
  const { section } = input.artifact.pkg;
  const identity = input.artifact.personalStorage;
  const personalStorage =
    o.host === "personal_storage" &&
    input.origin === "manifest" &&
    input.required &&
    input.name === STORAGE_PLUGIN &&
    identity?.version === input.version &&
    identity.sha256 === input.artifact.pkg.sha256 &&
    identity.entry === section.entry &&
    integrityHex(identity.integrity) === input.sha512
      ? identity
      : undefined;
  return reviewDisplay({
    revision: { plugin: input.name, version: input.version, sha512: input.sha512 },
    set: permissionSetOfPackage(input.artifact.pkg),
    host: placementHost(o.host, personalStorage),
    personalStorage,
    ...o.origins,
    server: true,
    client: section.client !== undefined ? {} : undefined,
    configSchemaIsolatable: deploymentConfigIsolatable(section),
    unbrokeredSecrets: unbrokeredSecretFields(section),
    ...(o.testIsolatedPoints !== undefined && { testIsolatedPoints: o.testIsolatedPoints }),
    approvalScope: o.approvalScope ?? scopeOf(input),
    authority: o.authority,
    // A pin is checked against its sha512 offline; a config archive has no publisher at all
    publisher: { evidence: input.origin === "config" ? "none" : "pin_only" },
    previous: o.previous,
  });
}

/** Personal batches must have exactly one verified required store. */
export function validProfile(host: BootstrapProfile, entries: BootstrapReviewEntry[]): boolean {
  if (host !== "personal_storage") return true;
  const stores = entries.filter((e) => e.name === STORAGE_PLUGIN);
  const store = stores[0];
  return (
    stores.length === 1 &&
    !!store?.display?.personalStorage &&
    store.origin === "manifest" &&
    store.required &&
    store.display.execution.server === "isolated" &&
    store.display.execution.confirmable &&
    !Object.keys(store.display.execution.realms).length
  );
}

export function reviewedBatch(
  host: BootstrapProfile,
  entries: BootstrapReviewEntry[],
  scope?: StorageCleanupScope,
): BootstrapReview {
  const cleanup = scope && storageCleanupReview(scope);
  return {
    hash: bootstrapBatchHash(host, entries, cleanup),
    host,
    entries,
    ...(cleanup && { cleanup }),
    complete: validProfile(host, entries) && entries.every((e) => e.status !== "unavailable"),
  };
}

/**
 * The review of a fresh deployment (no grants, no previous approval), without a database: its
 * hash is the one `BootstrapReviewService.review` computes for the same inputs and host on
 * a deployment where no pinned plugin has a live grant on another revision. The
 * personal_storage profile requires the explicit cleanup scope of the deployment. The
 * release publishes it as the quickstart's `bootstrap.approvedReviews` preseed (plan task 1.3f).
 */
export function freshBootstrapReview(
  inputs: readonly BootstrapRevisionInput[],
  host: BootstrapProfile,
  scope?: StorageCleanupScope,
): BootstrapReview {
  const entries: BootstrapReviewEntry[] = inputs.map((input) => {
    const base = {
      name: input.name,
      version: input.version,
      sha512: input.sha512,
      origin: input.origin,
      required: input.required,
      builtin: input.builtin,
      scope: input.scope,
    };
    const { artifact } = input;
    if (artifact.kind === "declarative") return { ...base, status: "declarative" };
    if (artifact.kind === "unavailable") {
      return { ...base, status: "unavailable", problem: artifact.problem };
    }
    const display = bootstrapRevisionDisplay(
      { ...input, artifact },
      { host, authority: "operator", previous: undefined },
    );
    const status = ungrantedStatus(display);
    return { ...base, status, display, reviewHash: revisionReviewHash(display) };
  });
  return reviewedBatch(host, entries, scope);
}

function entryKind(status: BootstrapEntryStatus): "declarative" | "unavailable" | "extension" {
  if (status === "declarative") return "declarative";
  if (status === "unavailable") return "unavailable";
  return "extension";
}

/** The batch hash: the ordered batch, each revision's identity and display hash, the host. */
export function bootstrapBatchHash(
  host: BootstrapProfile,
  entries: readonly Pick<
    BootstrapReviewEntry,
    | "name"
    | "version"
    | "sha512"
    | "origin"
    | "required"
    | "builtin"
    | "scope"
    | "status"
    | "reviewHash"
    | "terminal"
    | "replaces"
    | "revocations"
  >[],
  cleanup?: StorageCleanupReview,
): string {
  if ((host === "personal_storage") !== !!cleanup)
    throw new Error("Only personal storage requires an explicit cleanup scope");
  const body = canonicalJson({
    contract: BOOTSTRAP_REVIEW_CONTRACT,
    host,
    entries: entries.map((e) => ({
      name: e.name,
      version: e.version,
      sha512: e.sha512,
      origin: e.origin,
      required: e.required,
      builtin: e.builtin,
      scope: e.scope,
      // what was read, never the grant state: approving does not change the batch
      kind: entryKind(e.status),
      reviewHash: e.reviewHash ?? null,
      // a revoked or retired grant is part of what the operator reviews again
      terminal: e.terminal ?? null,
      // the live generation this approval replaces, and what the live grant withdrew
      replaces: e.replaces ?? null,
      revocations: e.revocations ?? null,
    })),
  });
  const digest = (text: string) =>
    `bootstrap:v${BOOTSTRAP_REVIEW_CONTRACT}:${createHash("sha256").update(text).digest("hex")}`;
  const batch = digest(body);
  // Domain-separate personal consent while keeping the ordinary batch contract unchanged.
  return cleanup ? digest(canonicalJson({ batch, cleanup })) : batch;
}
