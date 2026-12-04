import { createHash } from "node:crypto";
import { Inject, Injectable } from "@nestjs/common";
import { type ExpressionBuilder, sql } from "kysely";
import type { KernelDatabase, KernelSchemaDb } from "../db/kernel-schema.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { canonicalJson } from "../tools/canonical-json.js";

/**
 * Revision grants (extension permission model spec 2026-12-04, "Revision grants and enforcement
 * cutover"; plan task 1.2a): the store of admin approvals, each bound to one exact package
 * revision, and of the approved and candidate revision of each install.
 *
 * Shadow mode until plan task 1.5a: grants are written and read here, but admission still follows
 * the legacy permission snapshots and nothing refuses on account of a grant. Every write changes a
 * table with the grant epoch trigger (migration 0234), so replicas see the change within the
 * revocation bound once the grant check reads these tables.
 */

/** An exact package revision. `sha512` is the lowercase hex digest of the package archive. */
export interface RevisionIdentity {
  plugin: string;
  version: string;
  sha512: string;
}

export type RevisionGrantState = "approved" | "partially_revoked" | "revoked" | "retired";
export type GrantAuthority = "super_admin" | "operator_config" | "auto" | "continuity";
export type PublisherEvidence = "verified" | "pin_only" | "none";
export type ExecutionRealm = "server" | "browser" | "device";
export type OrgScope = { mode: "all" | "optional" } | { mode: "named"; orgs: readonly string[] };

/** One reviewed permission row with its bilingual purpose. */
export interface PurposeRow {
  key: string;
  zh: string;
  en: string;
}

export interface PublisherIdentity {
  issuer: string;
  identity: string;
  repository?: string;
  workflow?: string;
}

export interface NewRevisionGrant {
  revision: RevisionIdentity;
  /** Exactly one row per canonical key, the key set of the reviewed surface. */
  purposes: readonly PurposeRow[];
  /** Full-access realms granted, each with the forcing keys it covers. */
  realms?: Partial<Record<ExecutionRealm, readonly string[]>>;
  reviewHash: string;
  orgScope: OrgScope;
  authority: GrantAuthority;
  publisher:
    | { evidence: "verified"; identity: PublisherIdentity }
    | { evidence: "pin_only" | "none" };
  /** The grant this one continues; required with authority `continuity`, refused otherwise. */
  continuedFrom?: RevisionIdentity;
  approvedBy: string | null;
}

export interface RevisionGrant {
  revision: RevisionIdentity;
  keys: string[];
  purposes: PurposeRow[];
  purposesDigest: string;
  realms: Partial<Record<ExecutionRealm, string[]>>;
  reviewHash: string;
  orgScope: OrgScope;
  authority: GrantAuthority;
  publisher: PublisherIdentity | null;
  publisherEvidence: PublisherEvidence;
  continuedFrom: RevisionIdentity | null;
  state: RevisionGrantState;
  disabledKeys: string[];
  approvedBy: string | null;
  approvedAt: Date;
  stateChangedBy: string | null;
  stateChangedAt: Date | null;
}

/** The serving surface of a live grant: its keys minus the partially revoked ones. */
export function effectiveKeys(grant: Pick<RevisionGrant, "keys" | "disabledKeys">): string[] {
  const disabled = new Set(grant.disabledKeys);
  return grant.keys.filter((key) => !disabled.has(key));
}

export function isLive(state: RevisionGrantState): boolean {
  return state === "approved" || state === "partially_revoked";
}

export type RevisionGrantErrorCode =
  | "invalid"
  | "conflict"
  | "not_found"
  | "terminal"
  | "unknown_keys"
  | "not_live";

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
const REALMS: readonly ExecutionRealm[] = ["server", "browser", "device"];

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

function normalize(input: NewRevisionGrant) {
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
  const realms: Partial<Record<ExecutionRealm, string[]>> = {};
  for (const [realm, keys] of Object.entries(input.realms ?? {})) {
    if (!REALMS.includes(realm as ExecutionRealm) || !keys || keys.length === 0) {
      throw new RevisionGrantError("invalid", `Full access for ${realm} needs its forcing keys`);
    }
    realms[realm as ExecutionRealm] = [...new Set(keys)].sort();
  }
  if (!input.reviewHash) throw new RevisionGrantError("invalid", "A grant needs its review hash");
  if (input.orgScope.mode === "named" && input.orgScope.orgs.length === 0) {
    throw new RevisionGrantError("invalid", "A named org scope needs at least one org");
  }
  if ((input.authority === "continuity") !== (input.continuedFrom !== undefined)) {
    throw new RevisionGrantError("invalid", "Only a continuity grant names the grant it continues");
  }
  if (input.continuedFrom) {
    checkRevision(input.continuedFrom);
    if (input.continuedFrom.plugin !== input.revision.plugin) {
      throw new RevisionGrantError("invalid", "Continuity stays within one plugin");
    }
  }
  return { purposes, realms, keys: purposes.map((row) => row.key) };
}

type GrantRow = {
  plugin: string;
  version: string;
  sha512: string;
  keys: string[];
  purposes: PurposeRow[];
  purposes_digest: string;
  realms: Record<string, string[]>;
  review_hash: string;
  org_scope: "all" | "optional" | "named";
  authority: GrantAuthority;
  publisher: Record<string, string> | null;
  publisher_evidence: PublisherEvidence;
  continued_version: string | null;
  continued_sha512: string | null;
  state: RevisionGrantState;
  disabled_keys: string[];
  approved_by: string | null;
  approved_at: Date;
  state_changed_by: string | null;
  state_changed_at: Date | null;
};

function toGrant(row: GrantRow, orgs: readonly string[]): RevisionGrant {
  return {
    revision: { plugin: row.plugin, version: row.version, sha512: row.sha512 },
    keys: row.keys,
    purposes: row.purposes,
    purposesDigest: row.purposes_digest,
    realms: row.realms as Partial<Record<ExecutionRealm, string[]>>,
    reviewHash: row.review_hash,
    orgScope:
      row.org_scope === "named"
        ? { mode: "named", orgs: [...orgs].sort() }
        : { mode: row.org_scope },
    authority: row.authority,
    publisher: row.publisher as PublisherIdentity | null,
    publisherEvidence: row.publisher_evidence,
    continuedFrom:
      row.continued_version !== null && row.continued_sha512 !== null
        ? { plugin: row.plugin, version: row.continued_version, sha512: row.continued_sha512 }
        : null,
    state: row.state,
    disabledKeys: row.disabled_keys,
    approvedBy: row.approved_by,
    approvedAt: row.approved_at,
    stateChangedBy: row.state_changed_by,
    stateChangedAt: row.state_changed_at,
  };
}

const sameRevision = (a: RevisionIdentity, b: RevisionIdentity) =>
  a.plugin === b.plugin && a.version === b.version && a.sha512 === b.sha512;

/** The revision grants and the approved / candidate revision of each install (PG). */
@Injectable()
export class ExtensionRevisionGrants {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
  ) {}

  private get db(): KernelSchemaDb {
    return this.kdb.db;
  }

  /**
   * Records an approval for one exact revision. Recording the same review again returns the
   * stored grant; a different review of a revision that already has a grant is a conflict (a
   * revoked or retired grant is never replaced: approve the revision again under a new review
   * only after it is deliberately cleared by a later task).
   */
  @Transactional()
  async record(input: NewRevisionGrant): Promise<RevisionGrant> {
    const { purposes, realms, keys } = normalize(input);
    const { revision } = input;
    const existing = await this.lockedRow(revision);
    if (existing) {
      if (existing.review_hash === input.reviewHash && existing.state === "approved") {
        return this.withOrgs(existing);
      }
      throw new RevisionGrantError(
        "conflict",
        `${revision.plugin}@${revision.version} already has a ${existing.state} grant for another review`,
      );
    }
    if (input.continuedFrom) {
      const source = await this.lockedRow(input.continuedFrom);
      if (!source || !isLive(source.state)) {
        throw new RevisionGrantError("not_live", "Continuity needs a live grant to continue");
      }
    }
    await this.db
      .insertInto("extension_revision_grants")
      .values({
        plugin: revision.plugin,
        version: revision.version,
        sha512: revision.sha512,
        keys: JSON.stringify(keys),
        purposes: JSON.stringify(purposes),
        purposes_digest: purposesDigest(purposes),
        realms: JSON.stringify(realms),
        review_hash: input.reviewHash,
        org_scope: input.orgScope.mode,
        authority: input.authority,
        publisher:
          input.publisher.evidence === "verified" ? JSON.stringify(input.publisher.identity) : null,
        publisher_evidence: input.publisher.evidence,
        continued_version: input.continuedFrom?.version ?? null,
        continued_sha512: input.continuedFrom?.sha512 ?? null,
        approved_by: input.approvedBy,
      })
      .execute();
    if (input.orgScope.mode === "named") {
      const orgs = [...new Set(input.orgScope.orgs)];
      // org-filter: deployment-wide: a platform approval lists the orgs of its named scope.
      await asPlatform("record the named org scope of a revision grant", () =>
        this.db
          .insertInto("extension_revision_grant_orgs")
          .values(orgs.map((orgId) => ({ ...revision, org_id: orgId })))
          .execute(),
      );
    }
    const stored = await this.lockedRow(revision);
    if (!stored) throw new RevisionGrantError("not_found", "The recorded grant is missing");
    return this.withOrgs(stored);
  }

  /** The grant of one revision in any state, or undefined. */
  async get(revision: RevisionIdentity): Promise<RevisionGrant | undefined> {
    const row = await this.select().where(revisionIs(revision)).executeTakeFirst();
    return row ? this.withOrgs(row as GrantRow) : undefined;
  }

  /** The grant of one revision when it is approved or partially revoked, otherwise undefined. */
  async live(revision: RevisionIdentity): Promise<RevisionGrant | undefined> {
    const grant = await this.get(revision);
    return grant && isLive(grant.state) ? grant : undefined;
  }

  /** Every grant of a plugin, newest approval first. */
  async forPlugin(plugin: string): Promise<RevisionGrant[]> {
    const rows = (await this.select()
      .where("plugin", "=", plugin)
      .orderBy("approved_at", "desc")
      .orderBy("version", "desc")
      .execute()) as GrantRow[];
    return Promise.all(rows.map((row) => this.withOrgs(row)));
  }

  /**
   * Withdraws keys from a live grant (partial revocation). Withdrawing every key revokes it. The
   * reviewed rows stay as they were; only `disabled_keys` grows.
   */
  @Transactional()
  async revokeKeys(
    revision: RevisionIdentity,
    keys: readonly string[],
    actor: string | null,
  ): Promise<RevisionGrant> {
    const row = await this.liveRow(revision);
    const unknown = keys.filter((key) => !row.keys.includes(key));
    if (keys.length === 0 || unknown.length > 0) {
      throw new RevisionGrantError("unknown_keys", `Not keys of this grant: ${unknown.join(", ")}`);
    }
    const disabled = [...new Set([...row.disabled_keys, ...keys])].sort();
    const state: RevisionGrantState =
      disabled.length === row.keys.length ? "revoked" : "partially_revoked";
    return this.transition(revision, state, actor, disabled);
  }

  /** Revokes a live grant entirely. */
  @Transactional()
  async revoke(revision: RevisionIdentity, actor: string | null): Promise<RevisionGrant> {
    const row = await this.liveRow(revision);
    return this.transition(revision, "revoked", actor, row.disabled_keys);
  }

  /**
   * Retires a live grant that is no longer needed (a successor took over, or the host reason it
   * covered went away). A retired grant is never revived; a later loss of isolation does not
   * restore it.
   */
  @Transactional()
  async retire(revision: RevisionIdentity, actor: string | null): Promise<RevisionGrant> {
    const row = await this.liveRow(revision);
    return this.transition(revision, "retired", actor, row.disabled_keys);
  }

  /** The approved and candidate revision of an install (both undefined when not recorded). */
  async installRevisions(plugin: string): Promise<{
    approved: RevisionIdentity | undefined;
    candidate: RevisionIdentity | undefined;
  }> {
    const row = await this.db
      .selectFrom("extension_installs")
      .select(["approved_version", "approved_sha512", "candidate_version", "candidate_sha512"])
      .where("name", "=", plugin)
      .executeTakeFirst();
    if (!row) throw new RevisionGrantError("not_found", `No install record for ${plugin}`);
    return {
      approved:
        row.approved_version !== null && row.approved_sha512 !== null
          ? { plugin, version: row.approved_version, sha512: row.approved_sha512 }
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
    await this.updateInstall(plugin, {
      candidate_version: candidate?.version ?? null,
      candidate_sha512: candidate?.sha512 ?? null,
    });
  }

  /**
   * Makes a revision the approved one of its install. The revision needs a live grant, rechecked
   * under its row lock; a matching candidate is cleared.
   */
  @Transactional()
  async promote(revision: RevisionIdentity): Promise<void> {
    await this.liveRow(revision);
    const { candidate } = await this.installRevisions(revision.plugin);
    await this.updateInstall(revision.plugin, {
      approved_version: revision.version,
      approved_sha512: revision.sha512,
      ...(candidate && sameRevision(candidate, revision)
        ? { candidate_version: null, candidate_sha512: null }
        : {}),
    });
  }

  private async updateInstall(
    plugin: string,
    set: {
      approved_version?: string;
      approved_sha512?: string;
      candidate_version?: string | null;
      candidate_sha512?: string | null;
    },
  ): Promise<void> {
    const result = await this.db
      .updateTable("extension_installs")
      .set(set)
      .where("name", "=", plugin)
      .executeTakeFirst();
    if (result.numUpdatedRows === 0n) {
      throw new RevisionGrantError("not_found", `No install record for ${plugin}`);
    }
  }

  private async transition(
    revision: RevisionIdentity,
    state: RevisionGrantState,
    actor: string | null,
    disabled: readonly string[],
  ): Promise<RevisionGrant> {
    await this.db
      .updateTable("extension_revision_grants")
      .set({
        state,
        disabled_keys: JSON.stringify(state === "approved" ? [] : disabled),
        state_changed_by: actor,
        state_changed_at: sql<Date>`now()`,
      })
      .where(revisionIs(revision))
      .execute();
    const row = await this.lockedRow(revision);
    if (!row) throw new RevisionGrantError("not_found", "The grant is missing");
    return this.withOrgs(row);
  }

  private async liveRow(revision: RevisionIdentity): Promise<GrantRow> {
    checkRevision(revision);
    const row = await this.lockedRow(revision);
    if (!row) {
      throw new RevisionGrantError(
        "not_found",
        `${revision.plugin}@${revision.version} has no grant`,
      );
    }
    if (!isLive(row.state)) {
      throw new RevisionGrantError(
        "terminal",
        `The grant of ${revision.plugin}@${revision.version} is ${row.state}`,
      );
    }
    return row;
  }

  /** The grant row, locked for this transaction (callers run inside one). */
  private async lockedRow(revision: RevisionIdentity): Promise<GrantRow | undefined> {
    return (await this.select().where(revisionIs(revision)).forUpdate().executeTakeFirst()) as
      | GrantRow
      | undefined;
  }

  private select() {
    return this.db.selectFrom("extension_revision_grants").selectAll();
  }

  private async withOrgs(row: GrantRow): Promise<RevisionGrant> {
    if (row.org_scope !== "named") return toGrant(row, []);
    // org-filter: deployment-wide: a platform approval's named scope spans orgs.
    const orgs = await asPlatform("read the named org scope of a revision grant", () =>
      this.db
        .selectFrom("extension_revision_grant_orgs")
        .select("org_id")
        .where("plugin", "=", row.plugin)
        .where("version", "=", row.version)
        .where("sha512", "=", row.sha512)
        .execute(),
    );
    return toGrant(
      row,
      orgs.map((org) => org.org_id),
    );
  }
}

function revisionIs({ plugin, version, sha512 }: RevisionIdentity) {
  return (eb: ExpressionBuilder<KernelDatabase, "extension_revision_grants">) =>
    eb.and([eb("plugin", "=", plugin), eb("version", "=", version), eb("sha512", "=", sha512)]);
}
