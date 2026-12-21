import { createHash } from "node:crypto";
import { DEVICE_HOST_KEY_PREFIX, permissionCatalogMatches } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { type ExpressionBuilder, sql } from "kysely";
import type { KernelDatabase, KernelSchemaDb } from "../db/kernel-schema.js";
import {
  oweHostServicesStopOfExtension,
  oweHostServicesStopOfProvider,
} from "../device-access/host-service-stop.js";
import { providerOrgs } from "../device-access/provider-intent.js";
import { assertWithdrawalComplete } from "../devices/withdrawal-fence.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { KERNEL_APP_OPTIONS, type KernelIsolationTestSeams } from "../lifecycle/tokens.js";
import { canonicalJson } from "../tools/canonical-json.js";
import { revisionKey } from "./approved-permissions.js";
import { autoGrantRefusal } from "./auto-grant.js";
import {
  DEVICE_ACCESS_SEAM_ENTRY,
  EXECUTION_REALMS,
  type ExecutionRealm,
  executionDecision,
  fullAccessKey,
  UNQUALIFIED_DEVICE_PROVIDER,
} from "./execution-realm.js";
import { testIsolatedPointsFor } from "./isolation-test-seam.js";

/**
 * Revision grants (extension permission model spec 2026-12-04, "Revision grants and enforcement
 * cutover"; plan task 1.2a): the store of admin approvals, each bound to one exact package
 * revision, and of the approved and candidate revision of each install.
 *
 * A revision can be reviewed again after its grant was revoked or retired: each review is a new
 * generation, older generations stay as history, and at most one generation is live.
 *
 * Admission follows these grants (plan task 1.5a). Every write changes a table with the grant
 * epoch trigger (migration 0234), so replicas see the change within the revocation bound.
 */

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

export { EXECUTION_REALMS, type ExecutionRealm, fullAccessKey } from "./execution-realm.js";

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

type HostKeyGrant = Pick<RevisionGrant, "state" | "keys" | "disabledKeys" | "retiredKeys">;

/** A live host key may have started a service even when a continuity grant recorded no realms. */
function hostServicesByKey(grant: HostKeyGrant): string[] {
  if (!isLive(grant.state)) return [];
  return effectiveKeys(grant)
    .filter((key) => key.startsWith(DEVICE_HOST_KEY_PREFIX))
    .map((key) => key.slice(DEVICE_HOST_KEY_PREFIX.length));
}

/**
 * Starting or keeping a service requires the device realm and a server running ctx.deviceAccess:
 * the server realm (in process), or, tests only, an isolated server under the device access seam
 * entry (`isolatedDeviceAccess`, from `testIsolatedPointsFor`; 5.1e PR 4), whose grant records the
 * device realm alone. Until device access is marked: the hostServices placement rule makes
 * every grant with host keys carry the server realm.
 *
 * Under the seam, a grant that records a server realm still in force (forcing keys not retired)
 * whose acknowledgement is revoked keeps no host service: the server may then need full access it
 * no longer has, and the revision goes pending, so its services stop as without the seam (#2278
 * L2). Only a grant whose review never needed the server realm keeps them on the device realm.
 */
export function grantHostServices(
  grant: HostKeyGrant & Pick<RevisionGrant, "realms" | "retiredForcing">,
  opts: { isolatedDeviceAccess?: boolean } = {},
): string[] {
  const realms = effectiveRealms(grant);
  if (!realms.device || grant.realms.server?.includes(UNQUALIFIED_DEVICE_PROVIDER)) return [];
  if (realms.server) return hostServicesByKey(grant);
  if (opts.isolatedDeviceAccess !== true) return [];
  const retired = new Set(grant.retiredForcing.server ?? []);
  const serverForcing = (grant.realms.server ?? []).filter((key) => !retired.has(key));
  return serverForcing.length === 0 ? hostServicesByKey(grant) : [];
}

/** Tests only: the revision's server brokers ctx.deviceAccess isolated (the seam entry). */
export function isolatedDeviceAccessFor(
  options: KernelIsolationTestSeams | undefined,
  revision: string | RevisionIdentity,
): boolean {
  return (
    testIsolatedPointsFor(
      options,
      typeof revision === "string" ? revision : revision.plugin,
    )?.includes(DEVICE_ACCESS_SEAM_ENTRY) === true
  );
}

/**
 * The revision an instance runs: its config-declared revision, or the revision of its package
 * (`sha256`); undefined when it has neither (no revision record: no grant governs it), null when
 * its package is not recorded.
 */
export async function instanceRevision(
  db: KernelSchemaDb,
  plugin: string,
  instance: { sha256?: string | null; revision?: { version: string; sha512: string } },
): Promise<RevisionIdentity | null | undefined> {
  if (instance.revision !== undefined) return { plugin, ...instance.revision };
  if (instance.sha256 == null) return undefined;
  const pkg = await db
    .selectFrom("extension_packages")
    .select(["version", "sha512"])
    .where("sha256", "=", instance.sha256)
    .where("name", "=", plugin)
    .executeTakeFirst();
  return pkg === undefined || pkg.sha512 === null
    ? null
    : { plugin, version: pkg.version, sha512: pkg.sha512 };
}

/**
 * Whether the live grant of `revision` covers the host service, read with the grant row locked `FOR SHARE` in
 * the caller's transaction: it waits for a writer holding the row (a revocation, `lockLive` /
 * `requireLive`; a scope replacement) and then reads its outcome. A wait that ends on a generation
 * retired meanwhile reads once more with a fresh snapshot, as `requireLive` does, so a scope
 * replacement's live successor is seen. False without a live grant.
 */
export async function grantCoversHostServiceLocked(
  db: KernelSchemaDb,
  revision: RevisionIdentity,
  service: string,
  opts: { isolatedDeviceAccess?: boolean } = {},
): Promise<boolean> {
  const read = () =>
    db
      .selectFrom("extension_revision_grants")
      .select(["state", "keys", "disabled_keys", "retired_keys", "realms", "retired_forcing"])
      .where(revisionIs(revision))
      .where("state", "in", LIVE_STATES)
      .forShare()
      .executeTakeFirst();
  const row = (await read()) ?? (await read());
  if (row === undefined) return false;
  return grantHostServices(
    {
      state: row.state,
      realms: row.realms,
      retiredForcing: row.retired_forcing,
      keys: row.keys as string[],
      disabledKeys: row.disabled_keys,
      retiredKeys: row.retired_keys,
    },
    opts,
  ).includes(service);
}

/** Whether `orgId` lies in an approval scope (an org opts in or out of `all` / `optional` itself). */
const inScope = (scope: ApprovalScope, orgId: string): boolean =>
  scope.mode !== "named" || scope.orgs.includes(orgId);

/** A whole-grant revocation stops every remaining key and requires a new review. */
export function canRestoreRevisionKeys(
  grant: Pick<RevisionGrant, "state" | "revokedByKeys">,
): boolean {
  return isLive(grant.state) || (grant.state === "revoked" && grant.revokedByKeys);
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

const SHA512_HEX = /^[0-9a-f]{128}$/;
const FULL_ACCESS_PREFIX = "execution.full-access:";
const SOURCE_AUTHORITY: Record<Exclude<GrantSource, "continuity">, GrantAuthority> = {
  review: "super_admin",
  operator_config: "operator",
  operator_cli: "operator",
  auto: "auto",
};

/** sha256 hex of the canonical encoding of the purpose rows, sorted by key. */
export function purposesDigest(purposes: readonly PurposeRow[]): string {
  return createHash("sha256")
    .update(canonicalJson(sortPurposes(purposes)))
    .digest("hex");
}

function sortPurposes(purposes: readonly PurposeRow[]): PurposeRow[] {
  return [...purposes]
    .map(({ key, zh, en }) => ({ key, zh, en }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

function checkRevision({ plugin, version, sha512 }: RevisionIdentity): void {
  if (!plugin || !version || !SHA512_HEX.test(sha512)) {
    throw new RevisionGrantError(
      "invalid",
      "A revision needs a plugin, a version and a hex sha512",
    );
  }
}

/** Check the recorded surface, independent of today's supervisor and any later revocations.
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

/** Read-only upgrade check. Includes live generations that are not currently installed. */
export async function checkGrantRealms(db: KernelSchemaDb) {
  const rows = await db
    .selectFrom("extension_revision_grants")
    .select(["plugin", "version", "sha512", "generation", "keys", "realms"])
    .where("state", "in", LIVE_STATES)
    .orderBy("plugin")
    .orderBy("version")
    .orderBy("sha512")
    .execute();
  return rows.flatMap(({ keys, realms, ...identity }) => {
    const missing = missingGrantRealms(keys as string[], realms, undefined, identity.plugin);
    return missing.length ? [{ ...identity, missing }] : [];
  });
}

function normalize(input: NewRevisionGrant, testIsolatedPoints?: readonly string[]) {
  checkRevision(input.revision);
  const purposes = sortPurposes(input.purposes);
  for (const [index, row] of purposes.entries()) {
    if (!row.key || !row.zh.trim() || !row.en.trim()) {
      throw new RevisionGrantError("invalid", `Purpose of ${row.key || "a key"} needs zh and en`);
    }
    if (index > 0 && purposes[index - 1]?.key === row.key) {
      throw new RevisionGrantError("invalid", `Duplicate purpose row for ${row.key}`);
    }
  }
  const keys = purposes.map((row) => row.key);
  const realms: Partial<Record<ExecutionRealm, string[]>> = {};
  for (const [realm, forcing] of Object.entries(input.realms ?? {})) {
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
  const missing = missingGrantRealms(keys, realms, testIsolatedPoints, input.revision.plugin);
  if (missing.length) {
    throw new RevisionGrantError(
      "invalid",
      `Review full access for the required realms: ${missing.join(", ")}`,
    );
  }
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
  return { purposes, realms, keys };
}

type GrantRow = {
  plugin: string;
  version: string;
  sha512: string;
  generation: number;
  keys: string[];
  purposes: PurposeRow[];
  purposes_digest: string;
  realms: Record<string, string[]>;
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

function toGrant(row: GrantRow, orgs: readonly string[]): RevisionGrant {
  return {
    revision: { plugin: row.plugin, version: row.version, sha512: row.sha512 },
    generation: row.generation,
    keys: row.keys,
    purposes: row.purposes,
    purposesDigest: row.purposes_digest,
    realms: row.realms as Partial<Record<ExecutionRealm, string[]>>,
    reviewHash: row.review_hash,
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

const LIVE_STATES = ["approved", "partially_revoked"] as const;
/** The sources that may open a new generation after a revocation or retirement: human review. */
const REVIVING_SOURCES: ReadonlySet<GrantSource> = new Set(["review", "operator_cli"]);

/**
 * The sources that may replace a live automatic grant that does not count here: human review and
 * the operator (the CLI, or a preseed in the config).
 */
const SUPERSEDING_AUTO: ReadonlySet<GrantSource> = new Set([
  "review",
  "operator_cli",
  "operator_config",
]);
const SCOPE_BREADTH = { named: 0, optional: 1, all: 2 } as const;

/** What a continuation proposes: compared with the live source grant by {@link continuityProblem}. */
export interface ContinuationCandidate {
  purposes: readonly PurposeRow[];
  realms: Partial<Record<ExecutionRealm, readonly string[]>>;
  approvalScope: ApprovalScope;
  publisher: NewRevisionGrant["publisher"];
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

const sortedUnion = (a: readonly string[], b: readonly string[]) =>
  [...new Set([...a, ...b])].sort();

/**
 * The revision grants and the approved / candidate revision of each install (PG).
 *
 * A grant that stops covering a host service of its plugin owes that service's stop in the same
 * transaction (device model simplification design, planning notes: agreed with the permission
 * model line). Every state or key change of a stored generation goes through {@link update}, the
 * one writer of `extension_revision_grants` besides the insert of a new generation (which only
 * adds authority): it compares services the previous keys could have started with those the
 * new grant covers and owes the stop of those it lost, in every org. A generation
 * superseded by the next one (a scope replacement, a review replacing an automatic grant) is
 * compared once the successor is written instead, with the successor's narrowed approval scope
 * too, so a service the successor keeps is not stopped. Stops are keyed by plugin while grants are
 * per revision, so a grant change owes them only for a revision the plugin may be running
 * ({@link mayRun}: the install's approved or candidate revision, one a replica serves, or any
 * revision of a plugin without an install record), and a promotion owes those the newly approved
 * revision's grant no longer covers ({@link promote}).
 */
@Injectable()
export class ExtensionRevisionGrants {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    /** The host service stops a grant change owes, in its transaction. */
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add">,
    @Optional() @Inject(KERNEL_APP_OPTIONS) private readonly appOptions?: KernelIsolationTestSeams,
  ) {}

  private get db(): KernelSchemaDb {
    return this.kdb.db;
  }

  /**
   * Placement can become pending on upgrade without any grant write. Take the same install
   * row lock as promotion, then the live grant. Only one replica owes previously unmarked
   * placements. If a concurrent writer holds the install, periodic convergence checks again.
   */
  @Transactional()
  async owePendingProviderStops(revision: RevisionIdentity, generation: number): Promise<void> {
    const install = await this.db
      .selectFrom("extension_installs")
      .select("name")
      .where("name", "=", revision.plugin)
      .where("approved_version", "=", revision.version)
      .where("approved_sha512", "=", revision.sha512)
      .where("approved_generation", "=", generation)
      .forUpdate()
      .skipLocked()
      .executeTakeFirst();
    if (!install) return;
    const row = await this.liveRow(revision, "update");
    if (
      !row ||
      row.generation !== generation ||
      !row.realms.server?.includes(UNQUALIFIED_DEVICE_PROVIDER)
    )
      return;
    const live = await this.withOrgs(row);
    await this.oweLostHostServices(live, live, "pending device provider transport review", true);
  }

  /**
   * Records an approval for one exact revision as a new generation. Recording the same review
   * while that grant is approved returns it; any other review while a grant is live is a
   * conflict. After a revocation or retirement a new review opens the next generation. Two
   * replicas recording at once end in the same outcome: the loser re-reads the winner's row.
   */
  @Transactional()
  async record(input: NewRevisionGrant): Promise<RevisionGrant> {
    return (await this.recordReporting(input)).grant;
  }

  /**
   * Replaces the reviewed live generation under the caller's install lock and transaction. The old
   * generation's revocations always carry over (a key is restored only explicitly: `capybara bootstrap
   * approve --restore` for the bootstrap batch, #1566 for the rest); its retirements
   * too, unless `fresh` (a new review of what this host forces now, consenting to the host reasons
   * again). Revocations covering every key that is not retired leave the generation revoked.
   */
  @Transactional({ propagation: "mandatory" })
  async replaceApprovalScope(
    input: NewRevisionGrant,
    expected: RevisionGrant,
    actorTokenId?: string,
    opts: { fresh?: boolean } = {},
  ): Promise<RevisionGrant> {
    const human = input.source === "review" && input.approvedBy !== null;
    const operator =
      (input.source === "operator_cli" || input.source === "operator_config") &&
      input.approvedBy === null;
    if (actorTokenId !== undefined || (!human && !operator)) {
      throw new RevisionGrantError("invalid", "Replacing a live scope grant needs human consent");
    }
    const live = await this.requireLive(input.revision);
    const previous = await this.withOrgs(live);
    if (
      canonicalJson(previous.revision) !== canonicalJson(expected.revision) ||
      previous.generation !== expected.generation ||
      previous.reviewHash !== expected.reviewHash ||
      previous.state !== expected.state ||
      canonicalJson(previous.disabledKeys) !== canonicalJson(expected.disabledKeys) ||
      canonicalJson(previous.retiredKeys) !== canonicalJson(expected.retiredKeys) ||
      canonicalJson(previous.retiredForcing) !== canonicalJson(expected.retiredForcing)
    ) {
      throw new RevisionGrantError("conflict", "The live grant changed while reviewing its scope");
    }
    await this.update(live, input.approvedBy, { state: "retired" }, { superseded: true });
    let next = (await this.recordReporting(input, { superseding: true })).grant;
    const keys = new Set(next.keys);
    // Revocations always carry over: a review never restores a key a person revoked (a key is
    // restored only explicitly: `capybara bootstrap approve --restore`, #1566 for other plugins).
    // A fresh review (a realm this host forces again) consents to the host reasons anew, so
    // retirements do not carry over.
    const disabled = previous.disabledKeys.filter((key) => keys.has(key));
    const retired = opts.fresh ? [] : previous.retiredKeys.filter((key) => keys.has(key));
    const retiredForcing = opts.fresh ? {} : previous.retiredForcing;
    if (disabled.length || retired.length || Object.keys(retiredForcing).length) {
      const remaining = next.keys.filter(
        (key) => !disabled.includes(key) && !retired.includes(key),
      );
      next = await this.update(
        await this.requireLive(input.revision),
        input.approvedBy,
        {
          state:
            disabled.length === 0
              ? "approved"
              : remaining.length === 0
                ? "revoked"
                : "partially_revoked",
          revoked_by_keys: disabled.length > 0 && remaining.length === 0,
          disabled_keys: disabled,
          retired_keys: retired,
          retired_forcing: retiredForcing,
        },
        { superseded: true },
      );
    }
    await this.oweLostHostServices(previous, next, "a revision grant's scope replaced");
    // the install never points at a generation that does not serve
    if (isLive(next.state)) await this.advanceApprovedGeneration(next, previous.generation);
    return next;
  }

  /** Only advance a pointer that already approved this exact revision and generation. */
  private async advanceApprovedGeneration(next: RevisionGrant, from: number): Promise<void> {
    await this.db
      .updateTable("extension_installs")
      .set({ approved_generation: next.generation })
      .where("name", "=", next.revision.plugin)
      .where("approved_version", "=", next.revision.version)
      .where("approved_sha512", "=", next.revision.sha512)
      .where("approved_generation", "=", from)
      .execute();
  }

  /**
   * {@link record}, also saying whether this call created the grant (`created`) or found the
   * same review already recorded (by an earlier call or a concurrent one): a caller audits only a
   * grant it created.
   */
  @Transactional()
  async recordReporting(
    input: NewRevisionGrant,
    /** The caller retired the live generation it replaces (internal: replaceApprovalScope). */
    internal: { superseding?: boolean } = {},
  ): Promise<{ grant: RevisionGrant; created: boolean }> {
    if (input.source === "auto") {
      // Defense in depth behind the config refusal: automatic approval never writes a grant in
      // an official image or with NODE_ENV=production, whatever the configuration says.
      const refused = autoGrantRefusal();
      if (refused !== undefined) throw new RevisionGrantError("invalid", refused);
    }
    const { purposes, realms, keys } = normalize(
      input,
      testIsolatedPointsFor(this.appOptions, input.revision),
    );
    const { revision } = input;
    const live = await this.liveRow(revision, "update");
    let superseding = internal.superseding === true;
    /** The revocations of a replaced automatic generation: they carry over to the review's. */
    let carried: string[] = [];
    /** The automatic generation this review replaced (its host services compared below). */
    let replacedAuto: RevisionGrant | undefined;
    if (live && live.authority === "auto" && SUPERSEDING_AUTO.has(input.source)) {
      // A person's or the operator's review supersedes an automatic grant (which never counts in
      // production or an official image, and elsewhere only stands in until someone reviews): the
      // automatic one is retired and the review opens the next generation.
      if (live.review_hash === input.reviewHash) {
        return { grant: await this.sameReview(live, input.reviewHash), created: false };
      }
      await this.update(live, input.approvedBy, { state: "retired" }, { superseded: true });
      superseding = true;
      carried = live.disabled_keys;
      replacedAuto = await this.withOrgs(live);
    } else if (live) {
      return { grant: await this.sameReview(live, input.reviewHash), created: false };
    }
    const newest = await this.get(revision);
    // A generation revoked key by key keeps its revocations when a review reopens it: only an
    // explicit restore lifts them. A whole-grant revocation adds none, so a review restores what
    // it revoked but not keys revoked one by one before it; the review display lists those, and
    // a review that would carry every key is blocked (buildRevisionReview)
    if (
      newest &&
      newest.state === "revoked" &&
      newest.disabledKeys.length > 0 &&
      REVIVING_SOURCES.has(input.source)
    ) {
      carried = newest.disabledKeys;
    }
    if (newest && !superseding && !REVIVING_SOURCES.has(input.source)) {
      // A revoked or retired revision comes back only through a fresh human review, never
      // through a preseed, automatic approval or continuity re-running.
      throw new RevisionGrantError(
        "terminal",
        `The grant of ${revision.plugin}@${revision.version} is ${newest.state}; only a new review restores it`,
      );
    }
    let authority: GrantAuthority;
    let continued: GrantRow | undefined;
    if (input.continuedFrom) {
      // A shared lock: continuations from one source don't queue behind each other, and a
      // revocation of the source waits for this transaction.
      continued = await this.liveRow(input.continuedFrom, "share");
      if (!continued) {
        throw new RevisionGrantError("not_live", "Continuity needs a live grant to continue");
      }
      const problem = continuityProblem(await this.withOrgs(continued), {
        purposes,
        realms,
        approvalScope: input.approvalScope,
        publisher: input.publisher,
      });
      if (problem) throw new RevisionGrantError("not_continuous", `Not a continuation: ${problem}`);
      authority = continued.authority;
    } else {
      authority = SOURCE_AUTHORITY[input.source as Exclude<GrantSource, "continuity">];
    }
    if (input.approvalScope.mode === "named") {
      for (const orgId of input.approvalScope.orgs)
        await assertWithdrawalComplete(this.db, revision.plugin, orgId);
    } else await assertWithdrawalComplete(this.db, revision.plugin);
    const { next } = await this.db
      .selectFrom("extension_revision_grants")
      .select(sql<number>`coalesce(max(generation), 0) + 1`.as("next"))
      .where(revisionIs(revision))
      .executeTakeFirstOrThrow();
    const inserted = await this.db
      .insertInto("extension_revision_grants")
      .values({
        plugin: revision.plugin,
        version: revision.version,
        sha512: revision.sha512,
        generation: next,
        keys: JSON.stringify(keys),
        purposes: JSON.stringify(purposes),
        purposes_digest: purposesDigest(purposes),
        realms: JSON.stringify(realms),
        review_hash: input.reviewHash,
        approval_scope: input.approvalScope.mode,
        source: input.source,
        authority,
        publisher:
          input.publisher.evidence === "verified" ? JSON.stringify(input.publisher.identity) : null,
        publisher_evidence: input.publisher.evidence,
        continued_version: continued?.version ?? null,
        continued_sha512: continued?.sha512 ?? null,
        continued_generation: continued?.generation ?? null,
        approved_by: input.approvedBy,
      })
      .onConflict((conflict) => conflict.doNothing())
      .returning("generation")
      .executeTakeFirst();
    if (!inserted) {
      // Another transaction recorded this revision first (its commit released our insert).
      const winner = await this.liveRow(revision, "update");
      if (!winner) {
        throw new RevisionGrantError("conflict", "The revision changed while recording its grant");
      }
      return { grant: await this.sameReview(winner, input.reviewHash), created: false };
    }
    if (input.approvalScope.mode === "named") {
      const orgs = [...new Set(input.approvalScope.orgs)];
      // org-filter: deployment-wide: a platform approval lists the orgs of its named scope.
      await asPlatform("record the named approval scope of a revision grant", () =>
        this.db
          .insertInto("extension_revision_grant_orgs")
          .values(orgs.map((orgId) => ({ ...revision, generation: next, org_id: orgId })))
          .execute(),
      );
    }
    const stored = await this.liveRow(revision, "update");
    if (!stored) throw new RevisionGrantError("not_found", "The recorded grant is missing");
    const keep = carried.filter((key) => (stored as GrantRow).keys.includes(key));
    if (keep.length > 0) {
      // the replaced automatic generation's revocations stand (the new generation never served
      // without them: compared with what it replaced below, not with its own insert)
      await this.update(
        stored,
        input.approvedBy,
        {
          state: keep.length === (stored as GrantRow).keys.length ? "revoked" : "partially_revoked",
          revoked_by_keys: keep.length === (stored as GrantRow).keys.length,
          disabled_keys: keep,
        },
        { superseded: true },
      );
      const carriedGrant = await this.get(revision);
      if (!carriedGrant) throw new RevisionGrantError("not_found", "The recorded grant is missing");
      if (replacedAuto)
        await this.oweLostHostServices(replacedAuto, carriedGrant, "an automatic grant replaced");
      return { grant: carriedGrant, created: true };
    }
    const grant = await this.withOrgs(stored);
    if (replacedAuto)
      await this.oweLostHostServices(replacedAuto, grant, "an automatic grant replaced");
    return { grant, created: true };
  }

  /** The newest generation of a revision's grant in any state, or undefined. */
  async get(revision: RevisionIdentity): Promise<RevisionGrant | undefined> {
    const row = (await this.select()
      .where(revisionIs(revision))
      .orderBy("generation", "desc")
      .limit(1)
      .executeTakeFirst()) as GrantRow | undefined;
    return row ? this.withOrgs(row) : undefined;
  }

  /** The live (approved or partially revoked) grant of a revision, or undefined. */
  async live(revision: RevisionIdentity): Promise<RevisionGrant | undefined> {
    const row = await this.liveRow(revision);
    return row ? this.withOrgs(row) : undefined;
  }

  /** Live grants by exact revision, with named scopes read by generation in one batch. */
  async liveMany(revisions: readonly RevisionIdentity[]): Promise<Map<string, RevisionGrant>> {
    const unique = new Map(revisions.map((revision) => [revisionKey(revision), revision]));
    if (unique.size === 0) return new Map();
    const rows = await this.select()
      .where("state", "in", LIVE_STATES)
      .where((eb) => eb.or([...unique.values()].map((revision) => revisionIs(revision)(eb))))
      .execute();
    const named = rows.filter((row) => row.approval_scope === "named");
    const namedOrgs = new Map<string, string[]>();
    const generationKey = (row: RevisionIdentity & { generation: number }) =>
      `${revisionKey(row)}:${row.generation}`;
    if (named.length > 0) {
      // org-filter: deployment-wide: a platform approval's named scope spans organizations.
      const orgs = await asPlatform("read the named scopes of revision grants", () =>
        this.db
          .selectFrom("extension_revision_grant_orgs")
          .select(["plugin", "version", "sha512", "generation", "org_id"])
          .where((eb) =>
            eb.or(
              named.map((row) =>
                eb.and([
                  eb("plugin", "=", row.plugin),
                  eb("version", "=", row.version),
                  eb("sha512", "=", row.sha512),
                  eb("generation", "=", row.generation),
                ]),
              ),
            ),
          )
          .execute(),
      );
      for (const org of orgs) {
        const key = generationKey(org);
        const existing = namedOrgs.get(key);
        if (existing === undefined) namedOrgs.set(key, [org.org_id]);
        else existing.push(org.org_id);
      }
    }
    return new Map(
      rows.map((row) => [
        revisionKey(row),
        toGrant(row as GrantRow, namedOrgs.get(generationKey(row)) ?? []),
      ]),
    );
  }

  /** Every generation of a revision's grant, oldest first. */
  async history(revision: RevisionIdentity): Promise<RevisionGrant[]> {
    const rows = (await this.select()
      .where(revisionIs(revision))
      .orderBy("generation")
      .execute()) as GrantRow[];
    return Promise.all(rows.map((row) => this.withOrgs(row)));
  }

  /** Every grant of a plugin, newest approval first. */
  async forPlugin(plugin: string): Promise<RevisionGrant[]> {
    const rows = (await this.select()
      .where("plugin", "=", plugin)
      .orderBy("approved_at", "desc")
      .orderBy("generation", "desc")
      .execute()) as GrantRow[];
    return Promise.all(rows.map((row) => this.withOrgs(row)));
  }

  /**
   * Revokes keys of a live grant (partial revocation; `execution.full-access:<realm>` revokes one
   * realm). Revoking every key that is not retired revokes the grant. The reviewed rows stay;
   * only `disabled_keys` grows.
   */
  @Transactional()
  async revokeKeys(
    revision: RevisionIdentity,
    keys: readonly string[],
    actor: string | null,
  ): Promise<RevisionGrant> {
    const row = await this.requireLive(revision);
    this.checkKeys(row, keys);
    const disabled = sortedUnion(row.disabled_keys, keys);
    const remaining = row.keys.filter(
      (key) => !disabled.includes(key) && !row.retired_keys.includes(key),
    );
    return this.update(row, actor, {
      state: remaining.length === 0 ? "revoked" : "partially_revoked",
      revoked_by_keys: remaining.length === 0,
      disabled_keys: disabled,
    });
  }

  /**
   * Restores revoked keys of a revision's newest grant (the operator's explicit restore, `capybara
   * bootstrap approve --restore <plugin>`): they serve again; with none left revoked the grant is
   * approved. The grant is live, or revoked key by key (a whole-grant revocation needs a new
   * review). Bound to what the operator reviewed: another generation, or revocations changed
   * since, refuse the restore.
   */
  @Transactional()
  async restoreKeys(
    revision: RevisionIdentity,
    keys: readonly string[],
    actor: string | null,
    expected: { generation: number; disabledKeys: readonly string[] },
  ): Promise<RevisionGrant> {
    const row = await this.db
      .selectFrom("extension_revision_grants")
      .selectAll()
      .where(revisionIs(revision))
      .orderBy("generation", "desc")
      .limit(1)
      .forUpdate()
      .executeTakeFirst();
    const restorable =
      row !== undefined &&
      canRestoreRevisionKeys({
        state: row.state,
        revokedByKeys: row.revoked_by_keys,
      });
    if (
      !row ||
      !restorable ||
      row.generation !== expected.generation ||
      canonicalJson([...row.disabled_keys].sort()) !==
        canonicalJson([...expected.disabledKeys].sort())
    ) {
      throw new RevisionGrantError(
        "conflict",
        `The grant of ${revision.plugin}@${revision.version} changed since it was reviewed; review it again`,
      );
    }
    const disabled = row.disabled_keys.filter((key) => !keys.includes(key));
    const restored = await this.update(row, actor, {
      state: disabled.length === 0 ? "approved" : "partially_revoked",
      revoked_by_keys: false,
      disabled_keys: disabled,
    });
    // A replacement born revoked (its revocations carried over) left the install pointing at the
    // generation it retired: the restored one now serves, so the pointer follows it
    const pointer = await this.db
      .selectFrom("extension_installs")
      .select("approved_generation")
      .where("name", "=", revision.plugin)
      .where("approved_version", "=", revision.version)
      .where("approved_sha512", "=", revision.sha512)
      .executeTakeFirst();
    const from = pointer?.approved_generation;
    if (from !== null && from !== undefined && from < restored.generation) {
      const at = await this.db
        .selectFrom("extension_revision_grants")
        .select("state")
        .where(revisionIs(revision))
        .where("generation", "=", from)
        .executeTakeFirst();
      if (at && !isLive(at.state)) await this.advanceApprovedGeneration(restored, from);
    }
    return restored;
  }

  /** Revokes a live grant entirely. */
  @Transactional()
  async revoke(revision: RevisionIdentity, actor: string | null): Promise<RevisionGrant> {
    const row = await this.requireLive(revision);
    return this.update(row, actor, { state: "revoked", revoked_by_keys: false });
  }

  /**
   * Retires a live grant whose revision is superseded as a whole. Retirement is not revocation,
   * and nothing revives it automatically; a new review opens the next generation.
   */
  @Transactional()
  async retire(revision: RevisionIdentity, actor: string | null): Promise<RevisionGrant> {
    const row = await this.requireLive(revision);
    return this.update(row, actor, { state: "retired" });
  }

  /**
   * Retires keys of a live grant that are no longer needed; the grant stays live. Retiring every
   * key leaves an approved revision with an empty surface, which is valid: a package may declare
   * no permissions at all. Retire the whole grant with {@link retire} when the revision goes.
   */
  @Transactional()
  async retireKeys(
    revision: RevisionIdentity,
    keys: readonly string[],
    actor: string | null,
  ): Promise<RevisionGrant> {
    const row = await this.requireLive(revision);
    this.checkKeys(row, keys);
    return this.update(row, actor, { retired_keys: sortedUnion(row.retired_keys, keys) });
  }

  /**
   * Retires one forcing key of a full-access realm (the supervisor became available, so
   * `host.no-isolation` no longer applies). When no forcing key of the realm remains, its
   * `execution.full-access:<realm>` key is retired too; the rest of the grant stays live.
   */
  @Transactional()
  async retireForcing(
    revision: RevisionIdentity,
    realm: ExecutionRealm,
    forcingKey: string,
    actor: string | null,
  ): Promise<RevisionGrant> {
    const row = await this.requireLive(revision);
    const forcing = row.realms[realm];
    if (!forcing?.includes(forcingKey)) {
      throw new RevisionGrantError("unknown_keys", `${forcingKey} does not force ${realm} here`);
    }
    const retiredForcing = { ...row.retired_forcing };
    retiredForcing[realm] = sortedUnion(retiredForcing[realm] ?? [], [forcingKey]);
    const exhausted = forcing.every((key) => retiredForcing[realm]?.includes(key));
    return this.update(row, actor, {
      retired_forcing: retiredForcing,
      ...(exhausted && { retired_keys: sortedUnion(row.retired_keys, [fullAccessKey(realm)]) }),
    });
  }

  /** The approved (with its grant generation) and candidate revision of an install. */
  async installRevisions(plugin: string): Promise<{
    approved: (RevisionIdentity & { generation: number }) | undefined;
    candidate: RevisionIdentity | undefined;
  }> {
    const row = await this.db
      .selectFrom("extension_installs")
      .select([
        "approved_version",
        "approved_sha512",
        "approved_generation",
        "candidate_version",
        "candidate_sha512",
      ])
      .where("name", "=", plugin)
      .executeTakeFirst();
    if (!row) throw new RevisionGrantError("not_found", `No install record for ${plugin}`);
    return {
      approved:
        row.approved_version !== null &&
        row.approved_sha512 !== null &&
        row.approved_generation !== null
          ? {
              plugin,
              version: row.approved_version,
              sha512: row.approved_sha512,
              generation: row.approved_generation,
            }
          : undefined,
      candidate:
        row.candidate_version !== null && row.candidate_sha512 !== null
          ? { plugin, version: row.candidate_version, sha512: row.candidate_sha512 }
          : undefined,
    };
  }

  /** Sets or clears the candidate revision of an install; a candidate needs no grant. */
  @Transactional()
  async setCandidate(plugin: string, candidate: RevisionIdentity | null): Promise<void> {
    if (candidate) {
      checkRevision(candidate);
      if (candidate.plugin !== plugin) {
        throw new RevisionGrantError("invalid", "The candidate belongs to another plugin");
      }
    }
    const result = await this.db
      .updateTable("extension_installs")
      .set({
        candidate_version: candidate?.version ?? null,
        candidate_sha512: candidate?.sha512 ?? null,
      })
      .where("name", "=", plugin)
      .executeTakeFirst();
    if (result.numUpdatedRows === 0n) {
      throw new RevisionGrantError("not_found", `No install record for ${plugin}`);
    }
  }

  /**
   * Makes a revision the approved one of its install, under its live grant's generation (rechecked
   * under the grant's row lock). The candidate is cleared in the same statement only if it is
   * this revision, so a candidate another request set meanwhile survives.
   */
  @Transactional()
  async promote(revision: RevisionIdentity): Promise<void> {
    const row = await this.requireLive(revision);
    // the approved revision this promotion replaces, with the install row locked: a concurrent
    // promotion waits and compares against this one's outcome
    const previous = await this.db
      .selectFrom("extension_installs")
      .select(["approved_version", "approved_sha512"])
      .where("name", "=", revision.plugin)
      .forNoKeyUpdate()
      .executeTakeFirst();
    const isThis = sql<boolean>`candidate_version = ${revision.version}
      AND candidate_sha512 = ${revision.sha512}`;
    const result = await this.db
      .updateTable("extension_installs")
      .set({
        approved_version: revision.version,
        approved_sha512: revision.sha512,
        approved_generation: row.generation,
        candidate_version: sql<
          string | null
        >`CASE WHEN ${isThis} THEN NULL ELSE candidate_version END`,
        candidate_sha512: sql<
          string | null
        >`CASE WHEN ${isThis} THEN NULL ELSE candidate_sha512 END`,
      })
      .where("name", "=", revision.plugin)
      .executeTakeFirst();
    if (result.numUpdatedRows === 0n) {
      throw new RevisionGrantError("not_found", `No install record for ${revision.plugin}`);
    }
    // the plugin now runs this revision: the host services the previous approved revision's grant
    // covered and this one does not are owed a stop
    const old =
      previous?.approved_version != null && previous.approved_sha512 != null
        ? {
            plugin: revision.plugin,
            version: previous.approved_version,
            sha512: previous.approved_sha512,
          }
        : undefined;
    if (old !== undefined && (old.version !== revision.version || old.sha512 !== revision.sha512)) {
      const before = await this.get(old);
      if (before !== undefined)
        await this.oweLostHostServices(
          before,
          await this.withOrgs(row),
          "a revision promoted over another",
        );
    }
  }

  /**
   * Whether the plugin may be running `revision` now: it is the install's approved or candidate
   * revision, or a replica reports serving it; a plugin with no install record (config-declared)
   * may run any revision it has a grant for. Host service stops are keyed by plugin, so a grant
   * change owes them only for a revision that may run: revoking another revision's grant leaves
   * the running one's services alone.
   */
  private async mayRun(revision: RevisionIdentity): Promise<boolean> {
    const install = await this.db
      .selectFrom("extension_installs")
      .select(["approved_version", "approved_sha512", "candidate_version", "candidate_sha512"])
      .where("name", "=", revision.plugin)
      .executeTakeFirst();
    if (install === undefined) return true;
    if (
      (install.approved_version === revision.version &&
        install.approved_sha512 === revision.sha512) ||
      (install.candidate_version === revision.version &&
        install.candidate_sha512 === revision.sha512)
    )
      return true;
    const serving = await this.db
      .selectFrom("extension_replica_status")
      .select("replica_id")
      .where("plugin", "=", revision.plugin)
      .where("serving_sha512", "=", revision.sha512)
      .executeTakeFirst();
    return serving !== undefined;
  }

  private sameReview(live: GrantRow, reviewHash: string): Promise<RevisionGrant> {
    if (live.review_hash === reviewHash && live.state === "approved") return this.withOrgs(live);
    const reason =
      live.review_hash === reviewHash ? `is ${live.state}` : "was approved under another review";
    throw new RevisionGrantError(
      "conflict",
      `The live grant of ${live.plugin}@${live.version} ${reason}`,
    );
  }

  private checkKeys(row: GrantRow, keys: readonly string[]): void {
    const unknown = keys.filter((key) => !row.keys.includes(key));
    if (keys.length === 0 || unknown.length > 0) {
      throw new RevisionGrantError("unknown_keys", `Not keys of this grant: ${unknown.join(", ")}`);
    }
  }

  /**
   * The one update of a stored generation. Unless the generation is `superseded` (its caller
   * compares it with its successor), the host services it stopped covering are owed a stop here
   * ({@link oweLostHostServices}).
   */
  private async update(
    row: GrantRow,
    actor: string | null,
    set: {
      state?: RevisionGrantState;
      revoked_by_keys?: boolean;
      disabled_keys?: readonly string[];
      retired_keys?: readonly string[];
      retired_forcing?: Record<string, string[]>;
    },
    opts: { superseded?: boolean } = {},
  ): Promise<RevisionGrant> {
    await this.db
      .updateTable("extension_revision_grants")
      .set({
        ...(set.state !== undefined && { state: set.state }),
        ...(set.revoked_by_keys !== undefined && { revoked_by_keys: set.revoked_by_keys }),
        ...(set.disabled_keys !== undefined && {
          disabled_keys: JSON.stringify(set.disabled_keys),
        }),
        ...(set.retired_keys !== undefined && { retired_keys: JSON.stringify(set.retired_keys) }),
        ...(set.retired_forcing !== undefined && {
          retired_forcing: JSON.stringify(set.retired_forcing),
        }),
        state_changed_by: actor,
        state_changed_at: sql<Date>`now()`,
      })
      .where(revisionIs(row))
      .where("generation", "=", row.generation)
      .execute();
    const stored = (await this.select()
      .where(revisionIs(row))
      .where("generation", "=", row.generation)
      .executeTakeFirst()) as GrantRow | undefined;
    if (!stored) throw new RevisionGrantError("not_found", "The grant is missing");
    const after = await this.withOrgs(stored);
    if (opts.superseded !== true) {
      const before = {
        state: row.state,
        keys: row.keys,
        disabledKeys: row.disabled_keys,
        retiredKeys: row.retired_keys,
        approvalScope: after.approvalScope,
      };
      await this.oweLostHostServices(before, after, `a revision grant ${after.state}`);
    }
    return after;
  }

  /**
   * Owes stops for host keys effective before the change but no longer covered, in every org (only
   * when the plugin may be running `after`'s revision, {@link mayRun}), and,
   * when `after` narrowed its approval scope to named orgs, of those it still covers in the orgs
   * that left it (each org that runs one of the plugin's host services), and, for a device
   * provider, what its devices owe where it no longer serves them ({@link oweLostProvider}); in
   * the caller's transaction. Called with the plugin's grant row locked, so concurrent changes of one grant
   * owe in order.
   *
   * Browser delivery locks device → permission authority → machines → network ledger →
   * install → package → leaf grant → named grant org → catalog → ordered ancestors.
   * Revocation and retirement each lock one existing grant per transaction, then mark
   * host services and lock their work bindings. Keep device reads unlocked and machine
   * closure in the outbox. Taking delivery's device, machine or ledger locks here would
   * reverse its order (see ServiceNetworkAuthority.provenance).
   */
  private async oweLostHostServices(
    before: HostKeyGrant & Pick<RevisionGrant, "approvalScope">,
    after: RevisionGrant,
    reason: string,
    unowedOnly = false,
  ): Promise<void> {
    const plugin = after.revision.plugin;
    const had = hostServicesByKey(before);
    const lostLive = isLive(before.state) && !isLive(after.state);
    const narrowed =
      isLive(before.state) && isLive(after.state) && after.approvalScope.mode === "named";
    if ((had.length === 0 && !lostLive && !narrowed) || !(await this.mayRun(after.revision)))
      return;
    await this.oweLostProvider(before, after, lostLive, reason);
    if (had.length === 0) return;
    const kept = new Set(
      grantHostServices(after, {
        isolatedDeviceAccess: isolatedDeviceAccessFor(this.appOptions, after.revision.plugin),
      }),
    );
    const lost = had.filter((service) => !kept.has(service));
    if (lost.length > 0)
      await oweHostServicesStopOfExtension(
        this.db,
        this.outbox,
        null,
        plugin,
        reason,
        lost,
        unowedOnly,
      );
    if (kept.size === 0 || after.approvalScope.mode !== "named") return;
    // org-filter: deployment-wide: the orgs where the plugin runs host services, to stop them in
    // the orgs a grant's narrowed approval scope no longer names
    const placed = await asPlatform("find the orgs running a plugin's host services", () =>
      this.db
        .selectFrom("device_host_services")
        .select("org_id")
        .distinct()
        .where("extension", "=", plugin)
        .execute(),
    );
    for (const { org_id } of placed)
      if (!inScope(after.approvalScope, org_id) && inScope(before.approvalScope, org_id))
        await oweHostServicesStopOfExtension(this.db, this.outbox, org_id, plugin, reason, [
          ...kept,
        ]);
  }

  /**
   * When the plugin is a device provider (it serves devices): in each org where it serves live
   * devices and its extension intent is off after this change (read in the same transaction, so
   * another revision still serving keeps it on), owes their host services' stops and their
   * machines' close ({@link oweHostServicesStopOfProvider}): every such org when the grant stopped
   * being live (`lostLive`), else the orgs a narrowed named scope dropped. Nothing for a plugin
   * that serves no device. In the caller's transaction.
   */
  private async oweLostProvider(
    before: Pick<RevisionGrant, "approvalScope">,
    after: RevisionGrant,
    lostLive: boolean,
    reason: string,
  ): Promise<void> {
    const plugin = after.revision.plugin;
    if (!lostLive && after.approvalScope.mode !== "named") return;
    for (const p of await providerOrgs(this.db, [plugin])) {
      if (p.on) continue;
      const dropped =
        inScope(before.approvalScope, p.orgId) && !inScope(after.approvalScope, p.orgId);
      if (lostLive || dropped)
        await oweHostServicesStopOfProvider(
          this.db,
          this.outbox,
          p.orgId,
          plugin,
          reason,
          "platform-provider",
        );
    }
  }

  private async requireLive(revision: RevisionIdentity): Promise<GrantRow> {
    checkRevision(revision);
    const row = await this.liveRow(revision, "update");
    if (row) return row;
    const newest = await this.get(revision);
    // A row lock can wait out a scope replacement and reject the retired generation.
    // Read again with a fresh statement snapshot to lock the live successor.
    if (newest) {
      const successor = await this.liveRow(revision, "update");
      if (successor) return successor;
    }
    throw newest
      ? new RevisionGrantError(
          "terminal",
          `The grant of ${revision.plugin}@${revision.version} is ${newest.state}`,
        )
      : new RevisionGrantError("not_found", `${revision.plugin}@${revision.version} has no grant`);
  }

  /** The live generation, optionally locked for this transaction (callers run inside one). */
  private async liveRow(
    revision: RevisionIdentity,
    lock?: "update" | "share",
  ): Promise<GrantRow | undefined> {
    let query = this.select().where(revisionIs(revision)).where("state", "in", LIVE_STATES);
    // NO KEY UPDATE: the row's key never changes, so promotions taking the installs foreign key's
    // KEY SHARE lock on this row don't queue behind it.
    if (lock === "update") query = query.forNoKeyUpdate();
    if (lock === "share") query = query.forShare();
    return (await query.executeTakeFirst()) as GrantRow | undefined;
  }

  private select() {
    return this.db.selectFrom("extension_revision_grants").selectAll();
  }

  private async withOrgs(row: GrantRow): Promise<RevisionGrant> {
    if (row.approval_scope !== "named") return toGrant(row, []);
    // org-filter: deployment-wide: a platform approval's named scope spans orgs.
    const orgs = await asPlatform("read the named approval scope of a revision grant", () =>
      this.db
        .selectFrom("extension_revision_grant_orgs")
        .select("org_id")
        .where("plugin", "=", row.plugin)
        .where("version", "=", row.version)
        .where("sha512", "=", row.sha512)
        .where("generation", "=", row.generation)
        .execute(),
    );
    return toGrant(
      row,
      orgs.map((org) => org.org_id),
    );
  }
}

/**
 * The live grant of one revision on `db`, outside the Nest application (`capybara migrate`'s
 * admission of config-declared extensions); {@link ExtensionRevisionGrants.live} otherwise.
 */
export async function readLiveGrant(
  db: KernelSchemaDb,
  revision: RevisionIdentity,
): Promise<RevisionGrant | undefined> {
  const row = (await db
    .selectFrom("extension_revision_grants")
    .selectAll()
    .where(revisionIs(revision))
    .where("state", "in", LIVE_STATES)
    .executeTakeFirst()) as GrantRow | undefined;
  if (!row) return undefined;
  if (row.approval_scope !== "named") return toGrant(row, []);
  // org-filter: deployment-wide: a platform approval's named scope spans orgs.
  const orgs = await asPlatform("read the named approval scope of a revision grant", () =>
    db
      .selectFrom("extension_revision_grant_orgs")
      .select("org_id")
      .where("plugin", "=", row.plugin)
      .where("version", "=", row.version)
      .where("sha512", "=", row.sha512)
      .where("generation", "=", row.generation)
      .execute(),
  );
  return toGrant(
    row,
    orgs.map((org) => org.org_id),
  );
}

function revisionIs({ plugin, version, sha512 }: RevisionIdentity) {
  return (eb: ExpressionBuilder<KernelDatabase, "extension_revision_grants">) =>
    eb.and([eb("plugin", "=", plugin), eb("version", "=", version), eb("sha512", "=", sha512)]);
}
