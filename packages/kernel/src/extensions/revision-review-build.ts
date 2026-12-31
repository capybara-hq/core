import type { PluginExtensionSection } from "@capybara-hq/plugin-sdk";
import semver from "semver";
import { reviewOriginsFor } from "../net/platform-routes.js";
import { type ExecutionInput, executionDecision } from "./execution-realm.js";
import { deploymentConfigIsolatable, unbrokeredSecretFields } from "./isolated/admission.js";
import { unreviewedForcing } from "./isolated/tier.js";
import type { ExtensionPackage } from "./package.js";
import { type PermissionSet, permissionKeys } from "./permission-set.js";
import { grantPurposeRows, reviewDisplay, revisionReviewHash } from "./review-hash.js";
import { scopeWider } from "./revision-approvals.js";
import {
  type ApprovalScope,
  continuityProblem,
  type ExecutionRealm,
  fullAccessKey,
  isLive,
  type RevisionGrant,
} from "./revision-grants.js";
import type { RevisionReview, RevisionReviewInput } from "./revision-review.js";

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

/**
 * Why a review cannot reopen a grant revoked key by key down to every key, or down to the full
 * access a realm this host forces needs (it would never serve that realm). Restoring is the
 * only way back: bootstrap plugins through `capybara bootstrap approve --restore`, or restore on
 * the installed extension's permission page.
 */
export const REVOKED_KEY_BY_KEY =
  "permissions of its grant were revoked one by one (every key, or the full access this host forces) and stay revoked through a new review; restore the revoked permissions instead (a bootstrap plugin: capybara bootstrap approve --review-hash <hash> --restore <plugin>)";

const sortedScope = (scope: ApprovalScope): ApprovalScope =>
  scope.mode === "named" ? { mode: "named", orgs: [...new Set(scope.orgs)].sort() } : scope;

function isRefusedAuto(grant: RevisionGrant | undefined, autoRefused: string | undefined): boolean {
  return grant !== undefined && grant.authority === "auto" && autoRefused !== undefined;
}

interface ReviewProblemContext {
  input: RevisionReviewInput;
  approvalScope: ApprovalScope;
  decision: ReturnType<typeof executionDecision>;
  rows: ReturnType<typeof grantPurposeRows>["rows"];
  previous: RevisionGrant | undefined;
  ownAutoRefused: boolean;
  ownLive: boolean;
  ownCarries: boolean;
  carried: string[];
  carriesEverything: boolean;
  profileChanged: boolean;
  ownUncovered: Partial<Record<ExecutionRealm, string[]>>;
  ownMissing: string[];
  realmsUncovered: boolean;
  scopeWidened: boolean;
}

function describeReviewProblem(ctx: ReviewProblemContext): string | undefined {
  const { input, approvalScope, decision, rows, previous } = ctx;
  const { own } = input;
  // A revoked or retired revision comes back only through a fresh human review, never continuity
  if (ctx.ownAutoRefused) {
    return input.autoRefused !== undefined
      ? `its grant was made by automatic approval, which does not count here (${input.autoRefused}); review it`
      : "its grant was made by automatic approval; a review replaces it";
  }
  if (ctx.carriesEverything) return REVOKED_KEY_BY_KEY;
  if (own !== undefined && !ctx.ownLive) {
    return ctx.ownCarries
      ? `its grant is revoked; a new review restores it, but ${ctx.carried.join(", ")} stay revoked until restored`
      : `its grant is ${own.state}; only a new review restores it`;
  }
  if (ctx.profileChanged) return "The storage placement changed. Review this revision again.";
  if (ctx.realmsUncovered) {
    if (Object.keys(ctx.ownUncovered).length > 0) {
      const detail = Object.entries(ctx.ownUncovered)
        .map(([realm, keys]) => `${realm} (${(keys ?? []).join(", ")})`)
        .join(", ");
      return `its grant does not cover full access for ${detail}; review it`;
    }
    return `its grant never reviewed ${ctx.ownMissing.join(", ")}; review it`;
  }
  if (ctx.scopeWidened && own) {
    return `the live grant of this revision covers the ${own.approvalScope.mode} scope only; review the ${approvalScope.mode} scope`;
  }
  const lower =
    previous !== undefined &&
    semver.valid(input.revision.version) !== null &&
    semver.valid(previous.revision.version) !== null &&
    semver.lt(input.revision.version, previous.revision.version);
  // a rollback is served only under the selected revision's own grant, never continuity
  if (lower) return "a version below the approved one is a rollback: it needs its own grant";
  if (previous) {
    return continuityProblem(previous, {
      purposes: rows,
      realms: decision.fullAccess,
      approvalScope,
      publisher: input.publisher,
    });
  }
  if (isRefusedAuto(input.previous, input.autoRefused)) {
    return `the approved revision's grant was made by automatic approval, which does not count here (${input.autoRefused})`;
  }
  return "there is no approved revision to continue";
}

function resolveConsent(
  own: RevisionGrant | undefined,
  ownLive: boolean,
  realmsUncovered: boolean,
  approvalScope: ApprovalScope,
  problem: string | undefined,
): RevisionReview["consent"] {
  if (own && ownLive && !realmsUncovered && !scopeWider(approvalScope, own.approvalScope)) {
    return { kind: "granted", generation: own.generation };
  }
  if (problem === undefined) return { kind: "continuity" };
  return { kind: "review", reason: problem };
}

function resolveAuthority(
  consent: RevisionReview["consent"],
  previous: RevisionGrant | undefined,
  own: RevisionGrant | undefined,
  requested: RevisionReviewInput["authority"],
): RevisionGrant["authority"] {
  if (consent.kind === "continuity" && previous) return previous.authority;
  if (consent.kind === "granted" && own) return own.authority;
  return requested ?? "super_admin";
}

function resolvePreserveWithdrawals(
  scopeWidened: boolean,
  realmsUncovered: boolean,
  autoCarries: boolean,
  ownCarries: boolean,
): boolean | "revocations" {
  if (scopeWidened) return true;
  if (realmsUncovered || autoCarries || ownCarries) return "revocations";
  return false;
}

function resolvePolicyBlock(display: ReturnType<typeof reviewDisplay>): string | undefined {
  if (display.missingPurposes.length > 0) {
    return `missing purposes: ${display.missingPurposes.join(", ")}; republish with purposes`;
  }
  if (!display.execution.confirmable) {
    return `unknown permission keys: ${display.unknownKeys.join(", ")}`;
  }
  return undefined;
}

/** The review of one revision. Pure. */
export function buildRevisionReview(input: RevisionReviewInput): RevisionReview {
  const approvalScope = sortedScope(input.approvalScope);
  const execution = revisionExecutionInput(input.pkg, input.set, input.testIsolatedPoints);
  const { server, client, configSchemaIsolatable, unbrokeredSecrets, testIsolatedPoints } =
    execution;
  const decision = executionDecision({ ...execution, host: input.host });
  const { rows } = grantPurposeRows(input.set, decision, input);
  const { own } = input;
  // an automatic grant that does not count here is no continuity source
  const previous = isRefusedAuto(input.previous, input.autoRefused) ? undefined : input.previous;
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
  const problem = describeReviewProblem({
    input,
    approvalScope,
    decision,
    rows,
    previous,
    ownAutoRefused,
    ownLive,
    ownCarries,
    carried,
    carriesEverything,
    profileChanged,
    ownUncovered,
    ownMissing,
    realmsUncovered,
    scopeWidened,
  });
  const consent = resolveConsent(own, ownLive, realmsUncovered, approvalScope, problem);
  // The display shows the authority the confirm exercises: a continuation carries its source's
  const authority = resolveAuthority(consent, previous, own, input.authority);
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
    preserveWithdrawals: resolvePreserveWithdrawals(
      scopeWidened,
      realmsUncovered,
      autoCarries,
      ownCarries,
    ),
  });
  const policyBlock = resolvePolicyBlock(display);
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
