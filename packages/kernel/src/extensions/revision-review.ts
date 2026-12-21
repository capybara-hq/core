import type { PluginExtensionSection } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Optional } from "@nestjs/common";
import semver from "semver";
import type { PublisherEvidence } from "../catalog/provenance.js";
import { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import {
  KERNEL_APP_OPTIONS,
  KERNEL_SOURCE_FIXTURE_GRANT,
  type KernelFixtureTrust,
  type KernelIsolationTestSeams,
} from "../lifecycle/tokens.js";
import { type PlatformReview, reviewOriginsFor } from "../net/platform-routes.js";
import { refuseTokenGrantConfirmation } from "./ack-token.js";
import { autoGrantRefusal } from "./auto-grant.js";
import { ExtensionDbLogins } from "./db-logins.js";
import {
  type ExecutionInput,
  executionDecision,
  type HostIsolation,
  placementHost,
  type RealmPlacement,
} from "./execution-realm.js";
import { deploymentConfigIsolatable, unbrokeredSecretFields } from "./isolated/admission.js";
import { IsolationStatusReader } from "./isolated/status.js";
import { unreviewedForcing } from "./isolated/tier.js";
import { testIsolatedPointsFor } from "./isolation-test-seam.js";
import type { ExtensionPackage } from "./package.js";
import { type PermissionSet, permissionKeys } from "./permission-set.js";
import { readPlatformReview } from "./platform-route-review.js";
import {
  grantPurposeRows,
  type ReviewDisplay,
  reviewDisplay,
  revisionReviewHash,
} from "./review-hash.js";
import { scopeWider } from "./revision-approvals.js";
import {
  type ApprovalScope,
  continuityProblem,
  type ExecutionRealm,
  ExtensionRevisionGrants,
  effectiveRealms,
  fullAccessKey,
  isLive,
  type NewRevisionGrant,
  type RevisionGrant,
  RevisionGrantError,
  type RevisionIdentity,
} from "./revision-grants.js";
import { matchesSourceGrant } from "./source-fixture-grant.js";

/**
 * The permission review of one extension revision at catalog prepare and confirm (extension
 * permission model spec, "Review, updates and provenance"; plan tasks 1.3a and 1.3d).
 *
 * Prepare binds the 1.2e display and its `review:v1:` hash: identity, every permission and purpose
 * row, the previous approval and the diff against it, the org scope, the approver authority, the
 * risk contract version, the publisher evidence and the execution realms. It also decides whether
 * a confirmation re-consents (a `review` grant, `super_admin`) or continues the install's approved
 * grant (a `continuity` grant carrying its authority): re-consent is exactly "not a continuation"
 * (the store's `continuityProblem`): a new or broadened key, informational rows included, a
 * changed purpose in either language, a widened org scope, full access not covered by the
 * approved grant, or a publisher that is not the same verified one (pin-only and unverified
 * evidence never continue, #1368: they get the same review and decision with no continuity).
 *
 * Confirm recomputes the display with the prepared scope: any drift (the approved grant revoked
 * or replaced, the host's isolation, the evidence) makes the review stale. The grant binds the
 * display with the scope actually chosen.
 *
 * A full-access review needs one explicit acknowledgement per affected realm bound to the review
 * hash. An invalid acknowledgement or a blocked person-reviewed revision refuses confirmation.
 * Widening the current revision's scope preserves its withdrawn keys and forcing reasons.
 */

export interface RevisionReview {
  revision: RevisionIdentity;
  publisher: PublisherEvidence;
  evidenceDigest: string | null;
  /** The org scope the display was prepared with; confirm rechecks against it. */
  preparedScope: ApprovalScope;
  display: ReviewDisplay;
  /** `review:v1:<sha256>` of {@link display}: what a full-access acknowledgement binds. */
  hash: string;
  /**
   * `granted`: this exact revision has a live grant already, which a confirmation keeps;
   * `continuity`: a confirmation continues the install's approved grant, with no re-consent;
   * `review`: it records a new review grant, `reason` says why it is not a continuation.
   */
  consent:
    | { kind: "granted"; generation: number }
    | { kind: "continuity" }
    | { kind: "review"; reason: string };
  /** The realms whose full access a review grant needs acknowledged, sorted ([] for continuity). */
  acknowledge: ExecutionRealm[];
  /** Why no grant can be minted from this review (missing purposes, unknown keys). */
  blocked?: string;
  /** A revocation that blocks a new grant but can be lifted by restoring the existing grant. */
  blockKind?: "carried_revocations";
}

/** The per-realm acknowledgement a confirm sends (1.3d). */
export interface FullAccessAcknowledgement {
  /** The {@link RevisionReview.hash} the approver confirmed. */
  reviewHash: string;
  realms: ExecutionRealm[];
  /** Independently selected platform credential keys, bound to the same review hash. */
  platformCredentialKeys?: string[] | undefined;
}

/** What a confirmation did with the grant. */
export type RevisionGrantOutcome =
  | { status: "granted"; generation: number }
  | { status: "kept"; generation: number }
  | { status: "continued"; generation: number; fullAccess: ExecutionRealm[] }
  | { status: "skipped"; reason: string };

export interface RevisionReviewInput extends PlatformReview {
  personalStorage?: import("./personal-storage.js").PersonalStorageIdentity | undefined;
  revision: RevisionIdentity;
  pkg: Pick<ExtensionPackage, "section">;
  set: PermissionSet;
  host: HostIsolation;
  approvalScope: ApprovalScope;
  publisher: PublisherEvidence;
  evidenceDigest?: string | undefined;
  /** The live grant of the install's approved revision, if any. */
  previous?: RevisionGrant | undefined;
  /** The newest grant of this exact revision in any state, if any. */
  own?: RevisionGrant | undefined;
  /**
   * Why an `auto` grant does not count here ({@link autoGrantRefusal}); absent: it counts. A
   * refused `auto` grant is neither kept nor continued: a person reviews the revision in full.
   */
  autoRefused?: string | undefined;
  /**
   * The authority a review grant would exercise: `super_admin` (a person on the web, default),
   * `operator` (`capybara extensions approve`) or `auto` (`extensionPermissions.autoApprove`,
   * outside production only, {@link RevisionReviews.autoGrant}). The display binds it.
   */
  authority?: "super_admin" | "operator" | "auto" | undefined;
  /**
   * TESTS ONLY: `ExecutionInput.testIsolatedPoints` of this revision's plugin, from the isolation
   * test seam (`testIsolatedPointsFor`); {@link RevisionReviews} sets it, never its callers.
   */
  testIsolatedPoints?: readonly string[] | undefined;
}

const sortedScope = (scope: ApprovalScope): ApprovalScope =>
  scope.mode === "named" ? { mode: "named", orgs: [...new Set(scope.orgs)].sort() } : scope;

/**
 * The execution decision inputs of a reviewed revision, the host aside: every reader of a
 * revision's placement (the review, its confirm, the review route's live `placement`) builds them
 * here, so they cannot disagree.
 */
export function revisionExecutionInput(
  pkg: Pick<ExtensionPackage, "section">,
  set: PermissionSet,
  /** TESTS ONLY: `ExecutionInput.testIsolatedPoints` (from `testIsolatedPointsFor`). */
  testIsolatedPoints?: readonly string[],
): Omit<ExecutionInput, "host"> & {
  server: true;
  configSchemaIsolatable: boolean;
  unbrokeredSecrets: string[];
} {
  return {
    plugin: pkg.section.manifest.name,
    keys: permissionKeys(set),
    server: true,
    client: pkg.section.client !== undefined ? {} : undefined,
    configSchemaIsolatable: deploymentConfigIsolatable(pkg.section as never),
    unbrokeredSecrets: unbrokeredSecretFields(pkg.section as PluginExtensionSection),
    ...(testIsolatedPoints !== undefined && { testIsolatedPoints }),
  };
}

/** Where each realm of a revision runs on a host: the decision's mode per realm. */
export function revisionPlacement(
  pkg: Pick<ExtensionPackage, "section">,
  set: PermissionSet,
  host: HostIsolation,
  /** TESTS ONLY: `ExecutionInput.testIsolatedPoints` (from `testIsolatedPointsFor`). */
  testIsolatedPoints?: readonly string[],
): Record<ExecutionRealm, RealmPlacement["mode"]> {
  const decision = executionDecision({
    ...revisionExecutionInput(pkg, set, testIsolatedPoints),
    host,
  });
  return {
    server: decision.server.mode,
    browser: decision.browser.mode,
    device: decision.device.mode,
  };
}

/**
 * Why a review cannot reopen a grant revoked key by key down to every key, or down to the full
 * access a realm this host forces needs (it would never serve that realm). Restoring is the
 * only way back: bootstrap plugins through `capybara bootstrap approve --restore`, or restore on
 * the installed extension's permission page.
 */
const REVOKED_KEY_BY_KEY =
  "permissions of its grant were revoked one by one (every key, or the full access this host forces) and stay revoked through a new review; restore the revoked permissions instead (a bootstrap plugin: capybara bootstrap approve --review-hash <hash> --restore <plugin>)";

/** The review of one revision. Pure. */
export function buildRevisionReview(input: RevisionReviewInput): RevisionReview {
  const approvalScope = sortedScope(input.approvalScope);
  const execution = revisionExecutionInput(input.pkg, input.set, input.testIsolatedPoints);
  const { server, client, configSchemaIsolatable, unbrokeredSecrets, testIsolatedPoints } =
    execution;
  const decision = executionDecision({ ...execution, host: input.host });
  const { rows } = grantPurposeRows(input.set, decision, input);
  const { own } = input;
  const refusedAuto = (grant: RevisionGrant | undefined): boolean =>
    grant !== undefined && grant.authority === "auto" && input.autoRefused !== undefined;
  // an automatic grant that does not count here is no continuity source
  const previous = refusedAuto(input.previous) ? undefined : input.previous;
  // A person's or the operator's review replaces a live automatic grant, which then counts as no
  // grant: it never counts in production, and elsewhere it only stands in until someone reviews
  const ownAutoRefused =
    own !== undefined &&
    isLive(own.state) &&
    own.authority === "auto" &&
    (input.autoRefused !== undefined || (input.authority ?? "super_admin") !== "auto");
  const ownLive = own !== undefined && isLive(own.state) && !ownAutoRefused;
  const autoCarries = ownAutoRefused && own.disabledKeys.length > 0;
  // The live grant no longer covers a full-access realm this host forces (isolation lost, a realm
  // revoked): a new review of the whole revision replaces it
  const ownUncovered = ownLive ? unreviewedForcing(decision, own) : {};
  // a key of this review its grant never reviewed (no revoked key counts: only a review restores)
  const ownMissing = ownLive ? rows.map((r) => r.key).filter((key) => !own.keys.includes(key)) : [];
  const profileChanged = ownLive && own.personalStorage !== input.personalStorage?.treeDigest;
  const realmsUncovered =
    profileChanged || Object.keys(ownUncovered).length > 0 || ownMissing.length > 0;
  const scopeWidened = ownLive && !realmsUncovered && scopeWider(approvalScope, own.approvalScope);
  // A generation revoked key by key (or partly, then whole): a review reopens it with those keys
  // still revoked, since only an explicit restore lifts them (the grant store carries them over).
  // When they are every key the review would grant, it would reopen a grant that is born revoked.
  const ownCarries = own !== undefined && own.state === "revoked" && own.disabledKeys.length > 0;
  const carried = ownCarries
    ? rows.map((r) => r.key).filter((k) => own.disabledKeys.includes(k))
    : [];
  // A carried revocation of a realm's full access the host forces: the reopened grant would
  // never serve that realm, so the review is refused like one that carries every key
  const carriesForcedRealm = (Object.keys(decision.fullAccess) as ExecutionRealm[]).some((realm) =>
    carried.includes(fullAccessKey(realm)),
  );
  const carriesEverything =
    ownCarries && rows.length > 0 && (carried.length === rows.length || carriesForcedRealm);
  const lower =
    previous !== undefined &&
    semver.valid(input.revision.version) !== null &&
    semver.valid(previous.revision.version) !== null &&
    semver.lt(input.revision.version, previous.revision.version);
  const problem =
    // A revoked or retired revision comes back only through a fresh human review, never continuity
    ownAutoRefused
      ? input.autoRefused !== undefined
        ? `its grant was made by automatic approval, which does not count here (${input.autoRefused}); review it`
        : "its grant was made by automatic approval; a review replaces it"
      : carriesEverything
        ? REVOKED_KEY_BY_KEY
        : own !== undefined && !ownLive
          ? ownCarries
            ? `its grant is revoked; a new review restores it, but ${carried.join(", ")} stay revoked until restored`
            : `its grant is ${own.state}; only a new review restores it`
          : profileChanged
            ? "The storage placement changed. Review this revision again."
            : realmsUncovered
              ? Object.keys(ownUncovered).length > 0
                ? `its grant does not cover full access for ${Object.entries(ownUncovered)
                    .map(([realm, keys]) => `${realm} (${(keys ?? []).join(", ")})`)
                    .join(", ")}; review it`
                : `its grant never reviewed ${ownMissing.join(", ")}; review it`
              : scopeWidened
                ? `the live grant of this revision covers the ${own.approvalScope.mode} scope only; review the ${approvalScope.mode} scope`
                : // a rollback is served only under the selected revision's own grant, never continuity
                  lower
                  ? "a version below the approved one is a rollback: it needs its own grant"
                  : previous
                    ? continuityProblem(previous, {
                        purposes: rows,
                        realms: decision.fullAccess,
                        approvalScope,
                        publisher: input.publisher,
                      })
                    : refusedAuto(input.previous)
                      ? `the approved revision's grant was made by automatic approval, which does not count here (${input.autoRefused})`
                      : "there is no approved revision to continue";
  const consent: RevisionReview["consent"] =
    ownLive && !realmsUncovered && !scopeWider(approvalScope, own.approvalScope)
      ? { kind: "granted", generation: own.generation }
      : problem === undefined
        ? { kind: "continuity" }
        : { kind: "review", reason: problem };
  // The display shows the authority the confirm exercises: a continuation carries its source's
  const authority =
    consent.kind === "continuity" && previous
      ? previous.authority
      : consent.kind === "granted" && own
        ? own.authority
        : (input.authority ?? "super_admin");
  const display = reviewDisplay({
    ...reviewOriginsFor(input.revision.plugin, input),
    revision: input.revision,
    set: input.set,
    host: input.host,
    personalStorage: input.personalStorage,
    server,
    client,
    configSchemaIsolatable,
    unbrokeredSecrets,
    ...(testIsolatedPoints !== undefined && { testIsolatedPoints }),
    approvalScope,
    authority,
    publisher: input.publisher,
    evidenceDigest: input.evidenceDigest,
    // replacing the revision's own live generation shows it as the previous approval, its
    // revocations unchanged; an automatic one only when it carries revocations (one that merely
    // appeared between a review and its confirm changes nothing the person reviews)
    // (a revoked generation's key-by-key revocations, which the reopened one keeps, likewise)
    previous: scopeWidened || realmsUncovered || autoCarries || ownCarries ? own : previous,
    preserveWithdrawals: scopeWidened
      ? true
      : realmsUncovered || autoCarries || ownCarries
        ? "revocations"
        : false,
  });
  const policyBlock =
    display.missingPurposes.length > 0
      ? `missing purposes: ${display.missingPurposes.join(", ")}; republish with purposes`
      : !display.execution.confirmable
        ? `unknown permission keys: ${display.unknownKeys.join(", ")}`
        : undefined;
  const approvalOnlyBlock = policyBlock === undefined && carriesEverything;
  const blocked = approvalOnlyBlock ? REVOKED_KEY_BY_KEY : policyBlock;
  return {
    revision: { ...input.revision },
    publisher: input.publisher,
    evidenceDigest: input.evidenceDigest ?? null,
    preparedScope: approvalScope,
    display,
    hash: revisionReviewHash(display),
    consent,
    acknowledge:
      consent.kind === "review"
        ? (Object.keys(display.execution.realms) as ExecutionRealm[]).sort()
        : [],
    ...(blocked !== undefined && { blocked }),
    ...(approvalOnlyBlock && { blockKind: "carried_revocations" }),
  };
}

function acknowledgementInvalid(why: string): ApiError {
  return new ApiError(
    "plugin.full_access_ack_invalid",
    `The full-access acknowledgement does not match this review: ${why}; review it again and acknowledge each realm`,
    [{ reason: why }],
  );
}

function requireAcknowledgedRealms(
  needed: readonly ExecutionRealm[],
  given: readonly ExecutionRealm[],
): void {
  const missing = needed.filter((realm) => !given.includes(realm));
  if (missing.length > 0) {
    throw acknowledgementInvalid(`full access for ${missing.join(", ")} is not acknowledged`);
  }
}

export function assertReviewConfirmable(review: RevisionReview): void {
  if (review.blocked !== undefined) {
    throw new ApiError(
      "extension.permission_review_blocked",
      `The permission review of extension ${review.revision.plugin} cannot be approved: ${review.blocked}`,
      [{ reason: review.blocked }],
    );
  }
}

/** Requires an acknowledgement bound to the prepared review and naming exactly its realms. */
export function checkAcknowledgement(
  review: Pick<RevisionReview, "hash" | "acknowledge"> & {
    consent?: RevisionReview["consent"];
    display: Pick<ReviewDisplay, "rows" | "authority">;
  },
  ack: FullAccessAcknowledgement | undefined,
): void {
  if (ack !== undefined && ack.reviewHash !== review.hash) {
    throw acknowledgementInvalid("it was given for another review");
  }
  const required =
    review.consent && review.consent.kind !== "review"
      ? []
      : review.display.rows
          .filter((row) => row.platformCredential && row.change !== "withdrawn")
          .map((row) => row.key)
          .sort();
  const selected = [...(ack?.platformCredentialKeys ?? [])].sort();
  if (
    (required.length && review.display.authority !== "super_admin") ||
    required.length !== selected.length ||
    required.some((key, i) => key !== selected[i])
  ) {
    throw new ApiError(
      "plugin.full_access_ack_invalid",
      "A super admin must separately confirm the platform credentials in the current review",
    );
  }
  const given = [...new Set(ack?.realms ?? [])].sort();
  requireAcknowledgedRealms(review.acknowledge, given);
  const extra = given.filter((realm) => !review.acknowledge.includes(realm));
  if (extra.length > 0) {
    throw acknowledgementInvalid(`${extra.join(", ")} needs no full-access acknowledgement`);
  }
}

/** Prepare and confirm of revision reviews, and the grant a confirmation records. */
@Injectable()
export class RevisionReviews {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(ExtensionRevisionGrants) private readonly grants: ExtensionRevisionGrants,
    /** The host profile a review binds (plan task 1.4j): configured or not. */
    @Inject(IsolationStatusReader)
    private readonly isolation: Pick<IsolationStatusReader, "reviewProfile">,
    /** Whether `extensionPermissions.autoApprove` is on ({@link autoGrant}). */
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    /** A minted grant wants the extension's login active (enabled installs). */
    @Optional()
    @Inject(ExtensionDbLogins)
    private readonly dbLogins?: Pick<ExtensionDbLogins, "desireOnGrant">,
    /** Only for the isolation test seam (`testIsolatedPointsFor`); a test passes it, never config. */
    @Optional()
    @Inject(KERNEL_APP_OPTIONS)
    private readonly appOptions?: KernelIsolationTestSeams & KernelFixtureTrust,
  ) {}

  /** TESTS ONLY: the plugin's isolatable fixture points from the isolation test seam, if named. */
  private testPoints(revision: RevisionIdentity): string[] | undefined {
    return testIsolatedPointsFor(this.appOptions, revision);
  }

  /**
   * The live grant of the install's approved revision, if any. For a person's or the operator's
   * review of `reviewed`, an automatic grant of that very revision is no previous approval: a
   * replica may have granted and promoted it automatically (`extensionPermissions.autoApprove`)
   * while the review was open, and the review replaces it. The previous approval is then the grant
   * the install pointed at before that promotion: at confirm, the one the prepared review bound
   * (`bound`, read live again); at prepare, unknown, so none (the person reviews in full).
   */
  async previousGrant(
    plugin: string,
    reviewed?: RevisionIdentity,
    bound?: RevisionIdentity,
  ): Promise<RevisionGrant | undefined> {
    let approved: RevisionIdentity | undefined;
    try {
      ({ approved } = await this.grants.installRevisions(plugin));
    } catch (err) {
      // not installed yet: nothing to continue
      if (err instanceof RevisionGrantError && err.code === "not_found") return undefined;
      throw err;
    }
    const live = approved ? await this.grants.live(approved) : undefined;
    const same = (r: RevisionIdentity) =>
      reviewed !== undefined && r.version === reviewed.version && r.sha512 === reviewed.sha512;
    if (!live || live.authority !== "auto" || !same(live.revision)) return live;
    return bound !== undefined && !same(bound) ? this.grants.live({ ...bound, plugin }) : undefined;
  }

  private reviewedOrigin(plugin: string) {
    return readPlatformReview(plugin, this.config.get(), () => this.kdb.db);
  }

  /** The review of a revision as prepare shows it. */
  async prepare(
    input: Omit<RevisionReviewInput, "host" | "previous" | "testIsolatedPoints">,
  ): Promise<RevisionReview> {
    return buildRevisionReview({
      ...input,
      ...(await this.reviewedOrigin(input.revision.plugin)),
      testIsolatedPoints: this.testPoints(input.revision),
      host: placementHost(await this.isolation.reviewProfile(), input.personalStorage),
      previous: await this.previousGrant(input.revision.plugin, input.revision),
      own: await this.grants.get(input.revision),
      autoRefused: autoGrantRefusal(),
    });
  }

  /**
   * At confirm, in the confirm's transaction (under the extension's install lock): rechecks the
   * prepared review against the current previous grant and host, then records the grant for the
   * chosen scope. Returns `stale` when the review no longer holds. Missing acknowledgement
   * rejects the entire confirmation.
   */
  @Transactional({ propagation: "mandatory" })
  async confirm(input: {
    actor: string | null;
    actorTokenId?: string | undefined;
    prepared: RevisionReview;
    personalStorage?: import("./personal-storage.js").PersonalStorageIdentity | undefined;
    pkg: Pick<ExtensionPackage, "section">;
    set: PermissionSet;
    approvalScope: ApprovalScope;
    ack: FullAccessAcknowledgement | undefined;
    /**
     * The operator approves from the CLI (`actor` null): an `operator_cli` grant, prepared with the
     * `operator` authority. Without it a confirm without a person records none.
     */
    operator?: boolean | undefined;
    /** Catalog and permission confirms refuse blocked reviews before writing. */
    requireConfirmable?: boolean;
    /** An explicit review approving a greater scope for the same revision. */
    replaceScope?: boolean;
  }): Promise<RevisionGrantOutcome | "stale"> {
    const { prepared } = input;
    const host = placementHost(await this.isolation.reviewProfile(), input.personalStorage);
    const previous = await this.previousGrant(
      prepared.revision.plugin,
      prepared.revision,
      prepared.display.previous?.revision,
    );
    const own = await this.grants.get(prepared.revision);
    const autoRefused = autoGrantRefusal();
    const testIsolatedPoints = this.testPoints(prepared.revision);
    const base = {
      ...(await this.reviewedOrigin(prepared.revision.plugin)),
      autoRefused,
      testIsolatedPoints,
      revision: prepared.revision,
      personalStorage: input.personalStorage,
      pkg: input.pkg,
      set: input.set,
      host,
      publisher: prepared.publisher,
      evidenceDigest: prepared.evidenceDigest ?? undefined,
      previous,
      own,
      authority: input.operator ? ("operator" as const) : ("super_admin" as const),
    };
    const again = buildRevisionReview({ ...base, approvalScope: prepared.preparedScope });
    if (again.hash !== prepared.hash) return "stale";
    const chosen = buildRevisionReview({ ...base, approvalScope: input.approvalScope });
    // A kept grant the person saw must still be there: revoked since prepare, the review is stale
    // (checked at the prepared scope, before checking acknowledgement for the final scope).
    if (prepared.consent.kind === "granted" && again.consent.kind !== "granted") return "stale";
    if (input.requireConfirmable) assertReviewConfirmable(chosen);
    checkAcknowledgement(chosen, input.ack);
    if (chosen.hash !== prepared.hash) return "stale";
    if (chosen.consent.kind === "granted") {
      return { status: "kept", generation: chosen.consent.generation };
    }
    if (input.actor === null) {
      if (!input.operator) {
        return { status: "skipped", reason: "only a person's review records a grant" };
      }
    }
    if (chosen.blocked !== undefined) return { status: "skipped", reason: chosen.blocked };
    refuseTokenGrantConfirmation(input.actorTokenId, input.ack);
    const decision = executionDecision({
      ...revisionExecutionInput(input.pkg, input.set, testIsolatedPoints),
      host,
    });
    const { rows } = grantPurposeRows(input.set, decision, base);
    const continuing = chosen.consent.kind === "continuity" && previous !== undefined;
    const record: NewRevisionGrant = {
      revision: prepared.revision,
      purposes: rows,
      realms: decision.fullAccess,
      reviewHash: chosen.hash,
      personalStorage: input.personalStorage?.treeDigest,
      approvalScope: input.approvalScope,
      source: continuing ? "continuity" : input.operator ? "operator_cli" : "review",
      publisher: prepared.publisher,
      ...(continuing && { continuedFrom: previous.revision }),
      approvedBy: input.actor,
    };
    const ownReplaceable =
      own !== undefined &&
      isLive(own.state) &&
      chosen.consent.kind === "review" &&
      // an automatic grant is replaced by the store (retired before the review is recorded)
      own.authority !== "auto";
    // a new review of a revision whose live grant never reviewed a forced realm or a key replaces
    // it, whatever scope it asks for; the old generation's revocations carry over (a key is restored
    // only explicitly: #1566), its retired host reasons do not (this review consents to them again)
    const reviewsRealms =
      ownReplaceable &&
      (own.personalStorage !== input.personalStorage?.treeDigest ||
        Object.keys(unreviewedForcing(decision, own)).length > 0 ||
        rows.some((r) => !own.keys.includes(r.key)));
    const replaced =
      ownReplaceable &&
      (reviewsRealms || (input.replaceScope && scopeWider(input.approvalScope, own.approvalScope)))
        ? own
        : undefined;
    let grant: RevisionGrant;
    try {
      grant = replaced
        ? await this.grants.replaceApprovalScope(record, replaced, input.actorTokenId, {
            fresh: reviewsRealms,
          })
        : await this.grants.record(record);
    } catch (err) {
      if (err instanceof RevisionGrantError) {
        if (input.requireConfirmable) return "stale";
        return { status: "skipped", reason: err.message };
      }
      throw err;
    }
    if (!isLive(grant.state)) {
      // Defense in depth behind the blocked review: a generation born revoked grants nothing, so
      // roll the confirmation back rather than record and audit it as granted
      throw new ApiError(
        "extension.permission_review_blocked",
        `The permission review of extension ${grant.revision.plugin} cannot be approved: ${REVOKED_KEY_BY_KEY}`,
        [{ reason: REVOKED_KEY_BY_KEY }],
      );
    }
    await this.dbLogins?.desireOnGrant(grant.revision.plugin);
    const fullAccess = Object.keys(grant.realms) as ExecutionRealm[];
    const detail = {
      plugin: grant.revision.plugin,
      version: grant.revision.version,
      sha512: grant.revision.sha512,
      generation: grant.generation,
      reviewHash: grant.reviewHash,
      realms: grant.realms,
      authority: grant.authority,
      publisherEvidence: grant.publisherEvidence,
    };
    if (continuing) {
      if (fullAccess.length > 0) {
        await audit(this.kdb.db, {
          actorAccountId: input.actor,
          ...(input.actorTokenId !== undefined && { actorTokenId: input.actorTokenId }),
          action: "extension.full_access_continued",
          target: grant.revision.plugin,
          detail: { ...detail, continuedFrom: grant.continuedFrom },
        });
      }
      return { status: "continued", generation: grant.generation, fullAccess };
    }
    await audit(this.kdb.db, {
      actorAccountId: input.actor,
      ...(input.actorTokenId !== undefined && { actorTokenId: input.actorTokenId }),
      action: "extension.revision_granted",
      target: grant.revision.plugin,
      // the acknowledgement binds the prepared display; the grant binds the display with the scope
      // chosen at confirm (org scope cannot confine full access), and the audit links the two
      detail: {
        ...detail,
        acknowledged: input.ack?.realms ?? [],
        ...(input.ack?.platformCredentialKeys?.length && {
          platformCredentialKeys: input.ack.platformCredentialKeys,
        }),
        // revocations of the generation it replaced, which stand in this one
        ...(grant.disabledKeys.length > 0 && { carriedRevocations: grant.disabledKeys }),
        acknowledgedReviewHash: input.ack?.reviewHash ?? null,
        preparedReviewHash: prepared.hash,
        ...(replaced && {
          supersedesGeneration: replaced.generation,
          approvalScope: grant.approvalScope,
          realms: effectiveRealms(grant),
        }),
      },
    });
    return { status: "granted", generation: grant.generation };
  }

  /**
   * `extensionPermissions.autoApprove` (development and tests only): records an `auto` grant
   * (source and authority `auto`) for a revision that has no live grant, full access included, so
   * a test deployment holds the grants a reviewed one would. Reachable only while the deployment
   * config has autoApprove on, which the config refuses in the official images and with
   * NODE_ENV=production; the grant store refuses an `auto` grant there too. No person's
   * acknowledgement is involved, so no other entry point may use it in place of a review. Skips
   * (with the reason) a revision whose review is blocked (missing purposes, unknown keys) or whose
   * grant was revoked or retired (only a new review restores it).
   */
  @Transactional()
  async autoGrant(input: {
    [KERNEL_SOURCE_FIXTURE_GRANT]?: KernelFixtureTrust[typeof KERNEL_SOURCE_FIXTURE_GRANT];
    revision: RevisionIdentity;
    pkg: Pick<ExtensionPackage, "section">;
    set: PermissionSet;
    approvalScope: ApprovalScope;
  }): Promise<RevisionGrantOutcome> {
    const cfg = this.config.get();
    const refused = cfg.extensionPermissions.autoApprove
      ? autoGrantRefusal()
      : "extensionPermissions.autoApprove is off";
    if (refused !== undefined) return { status: "skipped", reason: refused };
    const own = await this.grants.get(input.revision);
    if (own !== undefined && isLive(own.state)) {
      return { status: "kept", generation: own.generation };
    }
    const host = await this.isolation.reviewProfile();
    const testIsolatedPoints = this.testPoints(input.revision);
    const review = buildRevisionReview({
      ...input,
      ...(await this.reviewedOrigin(input.revision.plugin)),
      testIsolatedPoints,
      host,
      publisher: { evidence: "none" },
      previous: await this.previousGrant(input.revision.plugin),
      own,
      authority: "auto",
    });
    const sensitive = review.display.rows
      .filter((row) => row.platformCredential)
      .map((row) => row.key);
    if (
      sensitive.length &&
      !matchesSourceGrant(this.appOptions, input[KERNEL_SOURCE_FIXTURE_GRANT], sensitive)
    )
      return { status: "skipped", reason: "Platform credentials require super-admin review" };
    if (review.blocked !== undefined) return { status: "skipped", reason: review.blocked };
    const decision = executionDecision({
      ...revisionExecutionInput(input.pkg, input.set, testIsolatedPoints),
      host,
    });
    const { rows } = grantPurposeRows(input.set, decision);
    let grant: RevisionGrant;
    let created: boolean;
    // the install row first, then the grant: the lock order every grant writer keeps (a person's
    // approval locks the install before it writes the grant)
    await this.kdb.db
      .selectFrom("extension_installs")
      .select("name")
      .where("name", "=", input.revision.plugin)
      .forNoKeyUpdate()
      .execute();
    try {
      ({ grant, created } = await this.grants.recordReporting({
        revision: input.revision,
        purposes: rows,
        realms: decision.fullAccess,
        reviewHash: review.hash,
        approvalScope: input.approvalScope,
        source: "auto",
        publisher: { evidence: "none" },
        approvedBy: null,
      }));
    } catch (err) {
      if (err instanceof RevisionGrantError) return { status: "skipped", reason: err.message };
      throw err;
    }
    // another replica recorded the same automatic grant first: it audited it
    if (!created) return { status: "kept", generation: grant.generation };
    await this.dbLogins?.desireOnGrant(grant.revision.plugin);
    await audit(this.kdb.db, {
      action: "extension.revision_granted",
      target: grant.revision.plugin,
      detail: {
        plugin: grant.revision.plugin,
        version: grant.revision.version,
        sha512: grant.revision.sha512,
        generation: grant.generation,
        reviewHash: grant.reviewHash,
        realms: grant.realms,
        source: grant.source,
        authority: grant.authority,
        publisherEvidence: grant.publisherEvidence,
        ...(sensitive.length ? { fixtureGrant: true, expectedKeys: sensitive } : {}),
        // no person approved: extensionPermissions.autoApprove (development and tests only)
        actor: "auto",
      },
    });
    return { status: "granted", generation: grant.generation };
  }
}
