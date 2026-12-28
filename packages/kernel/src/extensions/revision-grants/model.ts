import { createHash } from "node:crypto";
import { DEVICE_HOST_KEY_PREFIX, permissionCatalogMatches } from "@capybara-hq/plugin-sdk";
import { canonicalJson } from "../../tools/canonical-json.js";
import {
  EXECUTION_REALMS,
  type ExecutionRealm,
  executionDecision,
  fullAccessKey,
  UNQUALIFIED_DEVICE_PROVIDER,
} from "../execution-realm.js";
import {
  type ApprovalScope,
  type ContinuationCandidate,
  FULL_ACCESS_PREFIX,
  type GrantRow,
  type HostKeyGrant,
  type NewRevisionGrant,
  type PublisherIdentity,
  type PurposeRow,
  type RevisionGrant,
  RevisionGrantError,
  type RevisionGrantState,
  type RevisionIdentity,
  SCOPE_BREADTH,
  SHA512_HEX,
} from "./types.js";

/** The serving surface of a live grant: its keys minus the revoked and the retired ones. */
export function effectiveKeys(
  grant: Pick<RevisionGrant, "keys" | "disabledKeys" | "retiredKeys">,
): string[] {
  const gone = new Set([...grant.disabledKeys, ...grant.retiredKeys]);
  return grant.keys.filter((key) => !gone.has(key));
}

/**
 * The full-access realms a live grant still covers, each with its remaining forcing keys: a realm
 * whose key was revoked or retired, or whose forcing keys were all retired, is gone.
 */
export function effectiveRealms(
  grant: Pick<RevisionGrant, "keys" | "disabledKeys" | "retiredKeys" | "realms" | "retiredForcing">,
): Partial<Record<ExecutionRealm, string[]>> {
  const keys = new Set(effectiveKeys(grant));
  const realms: Partial<Record<ExecutionRealm, string[]>> = {};
  for (const realm of EXECUTION_REALMS) {
    const forcing = grant.realms[realm];
    if (!forcing || !keys.has(fullAccessKey(realm))) continue;
    const retired = new Set(grant.retiredForcing[realm] ?? []);
    const remaining = forcing.filter((key) => !retired.has(key));
    if (remaining.length > 0) realms[realm] = remaining;
  }
  return realms;
}

export function isLive(state: RevisionGrantState): boolean {
  return state === "approved" || state === "partially_revoked";
}

/** A live host key may have started a service even when a continuity grant recorded no realms. */
export function hostServicesByKey(grant: HostKeyGrant): string[] {
  if (!isLive(grant.state)) return [];
  return effectiveKeys(grant)
    .filter((key) => key.startsWith(DEVICE_HOST_KEY_PREFIX))
    .map((key) => key.slice(DEVICE_HOST_KEY_PREFIX.length));
}

/**
 * Every host service requires its device acknowledgement. An isolated server needs no
 * server acknowledgement, but losing a still-required one must stop existing services.
 * A retired server reason no longer counts. Unqualified provider grants still require review.
 */
export function grantHostServices(
  grant: HostKeyGrant & Pick<RevisionGrant, "realms" | "retiredForcing">,
): string[] {
  const realms = effectiveRealms(grant);
  if (!realms.device || grant.realms.server?.includes(UNQUALIFIED_DEVICE_PROVIDER)) return [];
  const retired = new Set(grant.retiredForcing.server ?? []);
  if (!realms.server && grant.realms.server?.some((key) => !retired.has(key))) return [];
  const device = new Set(realms.device);
  return hostServicesByKey(grant).filter((service) => device.has(DEVICE_HOST_KEY_PREFIX + service));
}

/** Whether `orgId` lies in an approval scope (an org opts in or out of `all` / `optional` itself). */
export const inScope = (scope: ApprovalScope, orgId: string): boolean =>
  scope.mode !== "named" || scope.orgs.includes(orgId);

/** A whole-grant revocation stops every remaining key and requires a new review. */
export function canRestoreRevisionKeys(
  grant: Pick<RevisionGrant, "state" | "revokedByKeys">,
): boolean {
  return isLive(grant.state) || (grant.state === "revoked" && grant.revokedByKeys);
}

export const sortedUnion = (a: readonly string[], b: readonly string[]) =>
  [...new Set([...a, ...b])].sort();

/** State after carrying over revoked and retired keys onto a replacement generation. */
export function carriedGrantState(
  disabledCount: number,
  remainingCount: number,
): RevisionGrantState {
  if (disabledCount === 0) return "approved";
  if (remainingCount === 0) return "revoked";
  return "partially_revoked";
}

function comparePurposeKeys(a: PurposeRow, b: PurposeRow): number {
  if (a.key < b.key) return -1;
  if (a.key > b.key) return 1;
  return 0;
}

function sortPurposes(purposes: readonly PurposeRow[]): PurposeRow[] {
  return [...purposes].map(({ key, zh, en }) => ({ key, zh, en })).sort(comparePurposeKeys);
}

/** sha256 hex of the canonical encoding of the purpose rows, sorted by key. */
export function purposesDigest(purposes: readonly PurposeRow[]): string {
  return createHash("sha256")
    .update(canonicalJson(sortPurposes(purposes)))
    .digest("hex");
}

export function checkRevision({ plugin, version, sha512 }: RevisionIdentity): void {
  if (!plugin || !version || !SHA512_HEX.test(sha512)) {
    throw new RevisionGrantError(
      "invalid",
      "A revision needs a plugin, a version and a hex sha512",
    );
  }
}

export function checkGrantKeys(row: GrantRow, keys: readonly string[]): void {
  const unknown = keys.filter((key) => !row.keys.includes(key));
  if (keys.length === 0 || unknown.length > 0) {
    throw new RevisionGrantError("unknown_keys", `Not keys of this grant: ${unknown.join(", ")}`);
  }
}

/**
 * Check the recorded surface, independent of today's supervisor and any later revocations.
 * Review metadata (full access acknowledgements, purpose text) is not a permission declaration.
 */
export function missingGrantRealms(
  keys: readonly string[],
  realms: RevisionGrant["realms"],
  testIsolatedPoints?: readonly string[],
  plugin?: string,
) {
  const required = executionDecision({
    plugin,
    keys: keys.filter((key) => permissionCatalogMatches(key).length > 0),
    server: true,
    host: "available",
    ...(testIsolatedPoints && { testIsolatedPoints }),
  }).fullAccess;
  return EXECUTION_REALMS.filter(
    (realm) =>
      (realm === "server" && realms.server?.includes(UNQUALIFIED_DEVICE_PROVIDER)) ||
      (required[realm] && (!realms[realm]?.length || !keys.includes(fullAccessKey(realm)))),
  );
}

function validatePurposes(raw: readonly PurposeRow[]): PurposeRow[] {
  const purposes = sortPurposes(raw);
  for (const [index, row] of purposes.entries()) {
    if (!row.key || !row.zh.trim() || !row.en.trim()) {
      throw new RevisionGrantError("invalid", `Purpose of ${row.key || "a key"} needs zh and en`);
    }
    if (index > 0 && purposes[index - 1]?.key === row.key) {
      throw new RevisionGrantError("invalid", `Duplicate purpose row for ${row.key}`);
    }
  }
  return purposes;
}

function normalizeRealms(
  rawRealms: NewRevisionGrant["realms"],
  keys: readonly string[],
  testIsolatedPoints: readonly string[] | undefined,
  plugin: string,
): Partial<Record<ExecutionRealm, string[]>> {
  const realms: Partial<Record<ExecutionRealm, string[]>> = {};
  for (const [realm, forcing] of Object.entries(rawRealms ?? {})) {
    if (!EXECUTION_REALMS.includes(realm as ExecutionRealm) || !forcing || forcing.length === 0) {
      throw new RevisionGrantError("invalid", `Full access for ${realm} needs its forcing keys`);
    }
    realms[realm as ExecutionRealm] = [...new Set(forcing)].sort();
  }
  for (const key of keys) {
    if (!key.startsWith(FULL_ACCESS_PREFIX)) continue;
    if (!(key.slice(FULL_ACCESS_PREFIX.length) in realms)) {
      throw new RevisionGrantError("invalid", `${key} needs the forcing keys of its realm`);
    }
  }
  for (const realm of Object.keys(realms) as ExecutionRealm[]) {
    if (!keys.includes(fullAccessKey(realm))) {
      throw new RevisionGrantError(
        "invalid",
        `Full access for ${realm} needs ${fullAccessKey(realm)}`,
      );
    }
  }
  const missing = missingGrantRealms(keys, realms, testIsolatedPoints, plugin);
  if (missing.length) {
    throw new RevisionGrantError(
      "invalid",
      `Review full access for the required realms: ${missing.join(", ")}`,
    );
  }
  return realms;
}

function validateGrantMetadata(input: NewRevisionGrant): void {
  if (!input.reviewHash) throw new RevisionGrantError("invalid", "A grant needs its review hash");
  if (input.approvalScope.mode === "named" && input.approvalScope.orgs.length === 0) {
    throw new RevisionGrantError("invalid", "A named approval scope needs at least one org");
  }
  if ((input.source === "continuity") !== (input.continuedFrom !== undefined)) {
    throw new RevisionGrantError("invalid", "Only a continuity grant names the grant it continues");
  }
  if (input.continuedFrom) {
    checkRevision(input.continuedFrom);
    if (input.continuedFrom.plugin !== input.revision.plugin) {
      throw new RevisionGrantError("invalid", "Continuity stays within one plugin");
    }
  }
}

export function normalizeGrantInput(
  input: NewRevisionGrant,
  testIsolatedPoints?: readonly string[],
) {
  checkRevision(input.revision);
  const purposes = validatePurposes(input.purposes);
  const keys = purposes.map((row) => row.key);
  const realms = normalizeRealms(input.realms, keys, testIsolatedPoints, input.revision.plugin);
  validateGrantMetadata(input);
  return { purposes, realms, keys };
}

export function toGrant(row: GrantRow, orgs: readonly string[]): RevisionGrant {
  return {
    revision: { plugin: row.plugin, version: row.version, sha512: row.sha512 },
    generation: row.generation,
    keys: row.keys,
    purposes: row.purposes,
    purposesDigest: row.purposes_digest,
    realms: row.realms as Partial<Record<ExecutionRealm, string[]>>,
    reviewHash: row.review_hash,
    ...(row.personal_storage && { personalStorage: row.personal_storage }),
    approvalScope:
      row.approval_scope === "named"
        ? { mode: "named", orgs: [...orgs].sort() }
        : { mode: row.approval_scope },
    source: row.source,
    authority: row.authority,
    publisher: row.publisher as PublisherIdentity | null,
    publisherEvidence: row.publisher_evidence,
    continuedFrom:
      row.continued_version !== null &&
      row.continued_sha512 !== null &&
      row.continued_generation !== null
        ? {
            plugin: row.plugin,
            version: row.continued_version,
            sha512: row.continued_sha512,
            generation: row.continued_generation,
          }
        : null,
    state: row.state,
    revokedByKeys: row.revoked_by_keys,
    disabledKeys: row.disabled_keys,
    retiredKeys: row.retired_keys,
    retiredForcing: row.retired_forcing as Partial<Record<ExecutionRealm, string[]>>,
    approvedBy: row.approved_by,
    approvedAt: row.approved_at,
    stateChangedBy: row.state_changed_by,
    stateChangedAt: row.state_changed_at,
  };
}

/**
 * The spec's continuity conditions against a live source grant; the reason the candidate is not a
 * continuation, or undefined when it is. The continued surface is a subset of what still serves,
 * with identical purposes, no wider org scope, full access only where the source still covers it,
 * and the same verified publisher. A partially revoked source never resurrects its revoked or
 * retired keys. The store checks it under the source's share lock. Admission uses the result to
 * report why a revision waits for review.
 */
export function continuityProblem(
  source: RevisionGrant,
  candidate: ContinuationCandidate,
): string | undefined {
  // A pre-17 grant cannot authorize a new transport or continue into isolated placement.
  if (source.realms.server?.includes(UNQUALIFIED_DEVICE_PROVIDER))
    return "Review the device provider transport before continuing this grant";
  const serving = new Set(effectiveKeys(source));
  const reviewed = new Map(source.purposes.map((row) => [row.key, row]));
  for (const row of candidate.purposes) {
    if (!serving.has(row.key)) return `${row.key} is not served by the grant it continues`;
    const before = reviewed.get(row.key);
    if (before?.zh !== row.zh || before?.en !== row.en) return `the purpose of ${row.key} changed`;
  }
  const scope = candidate.approvalScope;
  if (SCOPE_BREADTH[scope.mode] > SCOPE_BREADTH[source.approvalScope.mode]) {
    return `the ${scope.mode} scope is wider than ${source.approvalScope.mode}`;
  }
  if (scope.mode === "named" && source.approvalScope.mode === "named") {
    const allowed = new Set(source.approvalScope.orgs);
    if (scope.orgs.some((org) => !allowed.has(org))) return "the named scope adds orgs";
  }
  const covered = effectiveRealms(source);
  for (const realm of Object.keys(candidate.realms) as ExecutionRealm[]) {
    const still = new Set(covered[realm] ?? []);
    if ((candidate.realms[realm] ?? []).some((key) => !still.has(key))) {
      return `full access for ${realm} is not covered by the grant it continues`;
    }
  }
  if (
    candidate.publisher.evidence !== "verified" ||
    source.publisherEvidence !== "verified" ||
    canonicalJson(candidate.publisher.identity) !== canonicalJson(source.publisher)
  ) {
    return "continuity needs the same verified publisher";
  }
  return undefined;
}
