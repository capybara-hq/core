import { createHash } from "node:crypto";
import { SDK_VERSION } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { canonicalJson } from "../tools/canonical-json.js";
import { ExtensionApprovals } from "./approvals.js";
import { ExtensionBlobs } from "./blobs.js";
import { executionDecision } from "./execution-realm.js";
import { deploymentConfigIsolatable } from "./isolated/admission.js";
import { IsolationStatusReader } from "./isolated/status.js";
import { type ReviewedGrants, uncoveredForcing } from "./isolated/tier.js";
import { type ExtensionPackage, permissionSetOfPackage, readExtensionPackage } from "./package.js";
import {
  blockingKeys,
  diffPermissions,
  type PermissionSet,
  permissionKeys,
  WARNINGS_KEY_PREFIX,
} from "./permission-set.js";
import { reviewPermissionRows } from "./permission-view.js";
import {
  type ApprovalScope,
  continuityProblem,
  type ExecutionRealm,
  ExtensionRevisionGrants,
  effectiveKeys,
  type NewRevisionGrant,
  type PurposeRow,
  type RevisionGrant,
  RevisionGrantError,
  type RevisionIdentity,
} from "./revision-grants.js";

/**
 * Revision approvals in shadow mode (extension permission model plan task 1.2b; the rollout fence
 * "shadow mode until 1.5a"). Every installed revision is resolved against its own revision grant,
 * never against the grant of an older or newer version (no `isOlder`): a rollback rechecks the
 * selected revision's own grant. The result sits next to the legacy snapshot decision, which keeps
 * governing admission: nothing here refuses a start, load or call.
 *
 * No grant is minted from a legacy snapshot approval: that consent never showed purposes, realms or
 * the full-access warning. First grants come from the review (plan task 1.3a) and the bootstrap
 * approval (1.3c); until then every revision resolves to `missing_grant`.
 */

/** How the enforcing path (plan task 1.5a) would treat one installed revision. */
export type ShadowGrantStatus =
  /** Its own live grant covers every current key. */
  | "granted"
  /** Its own live grant does not serve some current keys; the rest would serve. */
  | "partially_revoked"
  /** No live grant of its own; it waits for review. */
  | "missing_grant"
  /**
   * No live grant of its own, and its review needs full access acknowledged per realm: a
   * confirmation without the acknowledgement (plan task 1.3d) records none. A prediction: a
   * revision that continues its approved grant at promotion (verified publisher evidence, which
   * this report does not have) needs no acknowledgement; `continuity` says why it would not.
   */
  | "awaiting_acknowledgement"
  /**
   * Its own live grant covers its keys, but its catalog item's org scope is wider than the grant's
   * approval scope: widening the scope needs a new review (enforced by plan task 1.5a).
   */
  | "scope_exceeds_grant"
  /**
   * Its own live grant does not cover full access in a realm its execution decision needs (a
   * forcing key not reviewed, or retired, or the realm's key revoked): it would not serve until a
   * new review (`uncoveredForcing` lists the keys).
   */
  | "realm_uncovered"
  /** No live grant, and the manifest lacks bilingual purposes: Republish with purposes. */
  | "missing_purposes"
  /** The package sha512 is not recorded yet (the backfill job fills it); no grant can match. */
  | "unknown_digest"
  /** The stored package could not be read (storage unavailable, too large, refused). */
  | "unreadable";

/** What the legacy snapshot path, which governs admission until 1.5a, decides. */
export type LegacyDecision = "approved" | "pending";

export interface ShadowRevisionDecision {
  revision: { plugin: string; version: string; sha512: string | null };
  status: ShadowGrantStatus;
  /** The generation of the live grant it resolved to. */
  generation?: number;
  /** Current keys its grant revoked or retired. */
  refusedKeys: string[];
  /** Current keys its grant never had (a key set that changed since the review). */
  ungrantedKeys: string[];
  /** Keys without a bilingual purpose. */
  missingPurposes: string[];
  /** Per realm, the forcing keys its own grant does not cover (`realm_uncovered`). */
  uncoveredForcing?: Partial<Record<ExecutionRealm, string[]>>;
  /** Why the approved revision's grant does not carry over as continuity, when there is one. */
  continuity?: string;
  /** A required bootstrap install (the start gate). */
  required: boolean;
  /** Whether the enforcing path would register and serve it ("register only after the grant"). */
  wouldServe: boolean;
  /** The legacy snapshot decision, which governs today. */
  legacy: LegacyDecision;
  /** The legacy and the enforcing decision differ: what the cutover would change. */
  diverges: boolean;
}

export interface ShadowStartGate {
  /** Required installs the enforcing start gate would refuse. */
  missingRequired: ShadowRevisionDecision[];
  /** Every other install that would not serve (they would wait as pending). */
  pending: ShadowRevisionDecision[];
  /** Installs whose legacy and enforcing decisions differ: what the cutover would change. */
  diverging: ShadowRevisionDecision[];
}

/**
 * The kernel-written purpose of a migration warnings digest key. The key carries the digest, so a
 * revision whose risky migration statements changed has a key its predecessor's grant lacks, and
 * continuity refuses it: the change goes to review.
 */
export function warningsPurpose(key: string): PurposeRow {
  const digest = key.slice(WARNINGS_KEY_PREFIX.length);
  return {
    key,
    zh: `迁移脚本含有需要审阅的语句（摘要 ${digest}）`,
    en: `The migration SQL contains statements that need review (digest ${digest})`,
  };
}

/**
 * The reviewed purpose rows of a permission set, and the keys that lack one. A migration warnings
 * digest key gets the kernel-written row of {@link warningsPurpose}: authors cannot write one, and
 * the grant must still bind the digest.
 */
export function purposeRowsOf(set: PermissionSet): { rows: PurposeRow[]; missing: string[] } {
  const { rows } = reviewPermissionRows(set);
  const purposes = new Map(rows.map((row) => [row.key, row.purpose]));
  const out: PurposeRow[] = [];
  const missing: string[] = [];
  for (const key of permissionKeys(set)) {
    const purpose = purposes.get(key);
    if (key.startsWith(WARNINGS_KEY_PREFIX)) out.push(warningsPurpose(key));
    else if (purpose) out.push({ key, zh: purpose.zh, en: purpose.en });
    else missing.push(key);
  }
  return { rows: out, missing };
}

/**
 * The legacy decision for a revision's set against its snapshot, by `planApprovals`' approval rule:
 * no snapshot or a new blocking key waits, unless `extensionPermissions.autoApprove` is on. Its
 * dependency rule (an install whose required providers are all pending waits too) is not mirrored:
 * the shadow report compares approval, not load order.
 */
export function legacyDecision(
  set: PermissionSet,
  snapshot: { permissions: PermissionSet } | undefined,
  autoApprove = false,
): LegacyDecision {
  if (autoApprove) return "approved";
  if (!snapshot) return "pending";
  const { added } = diffPermissions(snapshot.permissions, set);
  return blockingKeys(added).length > 0 ? "pending" : "approved";
}

/**
 * The shadow decision for one installed revision: resolved against its own live grant. `approved`
 * is the live grant of the install's approved revision when that is another revision; it only
 * explains whether continuity could carry over (the publisher evidence is not known here, so it
 * never grants by itself).
 */
export function resolveRevisionGrant(input: {
  revision: { plugin: string; version: string; sha512: string | null };
  set: PermissionSet;
  required: boolean;
  own: RevisionGrant | undefined;
  approved: RevisionGrant | undefined;
  legacy: LegacyDecision;
  /** Its review needs full access acknowledged (the realms of its execution decision). */
  fullAccess?: boolean;
  /** Its catalog item's current org scope, when it is installed from a catalog item. */
  itemScope?: ApprovalScope | undefined;
  /**
   * Per realm of its execution decision, the forcing keys its own grant does not cover
   * (`isolated/tier.ts` `uncoveredForcing`, plan task 1.3b); empty or absent: covered.
   */
  uncovered?: Partial<Record<ExecutionRealm, string[]>> | undefined;
}): ShadowRevisionDecision {
  const { revision, set, required, own, approved, legacy } = input;
  const { rows, missing } = purposeRowsOf(set);
  const decide = (
    status: ShadowGrantStatus,
    wouldServe: boolean,
    extra: Partial<ShadowRevisionDecision> = {},
  ): ShadowRevisionDecision => ({
    revision,
    status,
    refusedKeys: [],
    ungrantedKeys: [],
    missingPurposes: missing,
    required,
    wouldServe,
    legacy,
    diverges: (legacy === "approved") !== wouldServe,
    ...extra,
  });
  if (revision.sha512 === null) return decide("unknown_digest", false);
  if (own) {
    const serving = new Set(effectiveKeys(own));
    const granted = new Set(own.keys);
    const keys = permissionKeys(set).filter((key) => !serving.has(key));
    const refusedKeys = keys.filter((key) => granted.has(key));
    const ungrantedKeys = keys.filter((key) => !granted.has(key));
    const widened = input.itemScope !== undefined && scopeWider(input.itemScope, own.approvalScope);
    const uncovered = Object.fromEntries(
      Object.entries(input.uncovered ?? {}).filter(([, forcing]) => (forcing ?? []).length > 0),
    ) as Partial<Record<ExecutionRealm, string[]>>;
    if (Object.keys(uncovered).length > 0) {
      return decide("realm_uncovered", false, {
        generation: own.generation,
        refusedKeys,
        ungrantedKeys,
        uncoveredForcing: uncovered,
      });
    }
    return decide(
      keys.length > 0 ? "partially_revoked" : widened ? "scope_exceeds_grant" : "granted",
      true,
      {
        generation: own.generation,
        refusedKeys,
        ungrantedKeys,
      },
    );
  }
  const continuity = approved
    ? (continuityProblem(approved, {
        purposes: rows,
        realms: {},
        approvalScope: approved.approvalScope,
        publisher: { evidence: "none" },
      }) ?? "continuity is recorded when the revision is promoted")
    : undefined;
  const status: ShadowGrantStatus =
    missing.length > 0
      ? "missing_purposes"
      : input.fullAccess === true
        ? "awaiting_acknowledgement"
        : "missing_grant";
  return decide(status, false, {
    ...(continuity !== undefined && { continuity }),
  });
}

const SCOPE_BREADTH = { named: 0, optional: 1, all: 2 } as const;

/** Whether `scope` reaches orgs `granted` does not (`all` ⊇ `optional` ⊇ `named`, named subsets). */
export function scopeWider(scope: ApprovalScope, granted: ApprovalScope): boolean {
  if (SCOPE_BREADTH[scope.mode] !== SCOPE_BREADTH[granted.mode]) {
    return SCOPE_BREADTH[scope.mode] > SCOPE_BREADTH[granted.mode];
  }
  if (scope.mode !== "named" || granted.mode !== "named") return false;
  const allowed = new Set(granted.orgs);
  return scope.orgs.some((org) => !allowed.has(org));
}

/** Grant sources made by a person's review: they lift the official pin-only refusal (#1368). */
const REVIEWED_SOURCES: ReadonlySet<RevisionGrant["source"]> = new Set([
  "review",
  "operator_cli",
  "operator_config",
]);

const SET_CACHE_ENTRIES = 512;

/** What a reviewed promotion carries besides the revision: its verified publisher evidence. */
export interface PromotionEvidence {
  publisher: NewRevisionGrant["publisher"];
}

/**
 * An upgrade may continue the approved revision's grant; a rollback never does: it is served
 * only under the selected revision's own grant.
 */
export type PromotionKind = "upgrade" | "rollback";

/** The candidate's purpose rows, read before the promotion's transaction, or why they are missing. */
type PromotionPurposes =
  | { rows: PurposeRow[]; missing: string[] }
  | "unknown_digest"
  | "unreadable";

export type PromotionOutcome =
  | { status: "promoted"; grant: RevisionGrant; continued: boolean }
  | { status: "pending"; reason: string };

/** The installed revisions' shadow decisions, and promotion with continuity. */
@Injectable()
export class ExtensionRevisionApprovals implements ReviewedGrants {
  /** Permission sets by package sha256: content-addressed, so a cached set never goes stale. */
  private readonly sets = new Map<
    string,
    { set: PermissionSet; section: ExtensionPackage["section"] }
  >();

  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(ExtensionRevisionGrants) private readonly grants: ExtensionRevisionGrants,
    @Inject(ExtensionApprovals) private readonly approvals: Pick<ExtensionApprovals, "all">,
    @Inject(ExtensionBlobs) private readonly blobs: Pick<ExtensionBlobs, "get">,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    /** The deployment-wide isolation state the shadow decisions are computed for (1.4j). */
    @Optional()
    @Inject(IsolationStatusReader)
    private readonly isolation?: Pick<IsolationStatusReader, "hostIsolation">,
  ) {}

  /**
   * The shadow decision of every install record. A package that cannot be read is reported as
   * `unreadable` and never hides the others.
   */
  async decisions(): Promise<ShadowRevisionDecision[]> {
    const installs = await this.kdb.db
      .selectFrom("extension_installs as i")
      .innerJoin("extension_packages as p", "p.sha256", "i.sha256")
      .select([
        "i.name",
        "i.version",
        "i.sha256",
        "i.required",
        "i.approved_version",
        "i.approved_sha512",
        "i.catalog_item_id",
        "p.sha512",
      ])
      .orderBy("i.name")
      .execute();
    const snapshots = await this.approvals.all();
    const autoApprove = this.config.get().extensionPermissions.autoApprove === true;
    const out: ShadowRevisionDecision[] = [];
    const host =
      (await this.isolation?.hostIsolation()) ??
      (this.config.get().extensionHost.isolation ? "failing" : "not_configured");
    for (const row of installs) {
      const revision = { plugin: row.name, version: row.version, sha512: row.sha512 };
      let set: PermissionSet;
      let section: ExtensionPackage["section"];
      try {
        ({ set, section } = await this.packageOf(row.sha256));
      } catch {
        out.push({
          revision,
          status: "unreadable",
          refusedKeys: [],
          ungrantedKeys: [],
          missingPurposes: [],
          required: row.required,
          wouldServe: false,
          legacy: autoApprove || snapshots.has(row.name) ? "approved" : "pending",
          diverges: autoApprove || snapshots.has(row.name),
        });
        continue;
      }
      const own =
        row.sha512 === null
          ? undefined
          : await this.grants.live({ ...revision, sha512: row.sha512 });
      const approvedIsOther =
        row.approved_version !== null &&
        row.approved_sha512 !== null &&
        row.approved_sha512 !== row.sha512;
      const approved =
        !own && approvedIsOther
          ? await this.grants.live({
              plugin: row.name,
              version: row.approved_version as string,
              sha512: row.approved_sha512 as string,
            })
          : undefined;
      const decision = executionDecision({
        keys: permissionKeys(set),
        server: true,
        client: section.client !== undefined ? {} : undefined,
        host,
        configSchemaIsolatable: deploymentConfigIsolatable(section),
      });
      // awaiting_acknowledgement only where a person's catalog review grants it: a required
      // (bootstrap) install is granted by the bootstrap approval (1.3c), and unknown keys block
      // any review
      const fullAccess =
        Object.keys(decision.fullAccess).length > 0 && decision.confirmable && !row.required;
      out.push(
        resolveRevisionGrant({
          revision,
          set,
          required: row.required,
          own,
          approved,
          legacy: legacyDecision(set, snapshots.get(row.name), autoApprove),
          fullAccess,
          // 1.3b's one realm coverage rule: a realm whose forcing keys the grant does not cover
          // would not serve
          uncovered: own ? uncoveredForcing(decision, own) : undefined,
          itemScope: own ? await this.itemScope(row.catalog_item_id) : undefined,
        }),
      );
    }
    return out;
  }

  /**
   * The live grant (approved or partially_revoked) of exactly this revision when a person made it:
   * source review, operator_cli or operator_config, whatever its publisher evidence (pin_only and
   * none included). Undefined otherwise: no grant, a revoked or retired one, a continuity or auto
   * grant. Admission (plan task 1.3b, `isolated/tier.ts`) accepts an official revision without a
   * publisher proof when this returns a grant (#1368). A plain read; safe on every replica.
   */
  async reviewedGrant(revision: RevisionIdentity): Promise<RevisionGrant | undefined> {
    const grant = await this.grants.live(revision);
    return grant && REVIEWED_SOURCES.has(grant.source) ? grant : undefined;
  }

  /**
   * {@link promote} for an install that has just moved to `candidate` in the caller's transaction
   * (`ExtensionAdminOps.install`): the package was read before it, so its permission set is given
   * and no object storage call holds the transaction. A downgrade is a rollback.
   */
  @Transactional({ propagation: "mandatory" })
  async promoteInstalled(
    candidate: RevisionIdentity,
    set: PermissionSet,
    kind: PromotionKind,
  ): Promise<PromotionOutcome> {
    return this.promoteIn(candidate, { publisher: { evidence: "none" } }, kind, purposeRowsOf(set));
  }

  /** The facts the enforcing start gate would act on; computed and reported, never refused. */
  async startGate(): Promise<ShadowStartGate> {
    const all = await this.decisions();
    return {
      missingRequired: all.filter((d) => d.required && !d.wouldServe),
      pending: all.filter((d) => !d.required && !d.wouldServe),
      diverging: all.filter((d) => d.diverges),
    };
  }

  /**
   * Makes a revision the approved one of its install. A revision with its own live grant is
   * promoted under it (an upgrade or a rollback). An upgrade without one continues the install's
   * approved revision when that has a live grant and the candidate is a continuation of it (the
   * store's rules): the continuity grant is recorded in the same transaction before the promotion.
   * Anything else leaves the revision as the install's candidate, pending review, with the reason;
   * it never throws for a refusal. A continuation carries no full-access realm (narrower, so safe):
   * realms and the `extension.full_access_continued` audit come with plan tasks 1.2e and 1.3a.
   *
   * The package is read before the transaction: no object storage call holds a connection.
   */
  async promote(
    candidate: RevisionIdentity,
    evidence: PromotionEvidence,
    kind: PromotionKind = "upgrade",
  ): Promise<PromotionOutcome> {
    const sha256 = await this.sha256Of(candidate);
    let purposes: PromotionPurposes;
    if (sha256 === undefined) purposes = "unknown_digest";
    else {
      try {
        purposes = purposeRowsOf(await this.setOf(sha256));
      } catch {
        // storage unavailable, the package too large or refused: a revision with its own grant
        // still promotes, anything else waits
        purposes = "unreadable";
      }
    }
    return this.promoteIn(candidate, evidence, kind, purposes);
  }

  @Transactional()
  private async promoteIn(
    candidate: RevisionIdentity,
    evidence: PromotionEvidence,
    kind: PromotionKind,
    purposes: PromotionPurposes,
  ): Promise<PromotionOutcome> {
    const pending = async (reason: string): Promise<PromotionOutcome> => {
      await this.grants.setCandidate(candidate.plugin, candidate);
      return { status: "pending", reason };
    };
    const own = await this.grants.live(candidate);
    if (own) {
      try {
        // rechecked under the grant's row lock: a revocation committed since the read leaves the
        // revision a candidate, it never fails the install that called (shadow mode)
        await this.grants.promote(candidate);
      } catch (err) {
        if (
          err instanceof RevisionGrantError &&
          (err.code === "not_found" || err.code === "terminal")
        ) {
          return pending(err.message);
        }
        throw err;
      }
      return { status: "promoted", grant: own, continued: false };
    }
    const newest = await this.grants.get(candidate);
    if (newest) return pending(`its grant is ${newest.state}; it needs a new review`);
    if (kind === "rollback") return pending("a rollback is served only under its own grant");
    if (purposes === "unknown_digest") return pending("the package digest is not recorded");
    if (purposes === "unreadable") return pending("the stored package cannot be read");
    if (purposes.missing.length > 0) {
      return pending(`missing purposes: ${purposes.missing.join(", ")}`);
    }
    const { approved } = await this.grants.installRevisions(candidate.plugin);
    const source = approved ? await this.grants.live(approved) : undefined;
    if (!approved || !source) return pending("no live grant to continue");
    const problem = continuityProblem(source, {
      purposes: purposes.rows,
      realms: {},
      approvalScope: source.approvalScope,
      publisher: evidence.publisher,
    });
    if (problem) return pending(problem);
    let grant: RevisionGrant;
    try {
      // The store checks continuity again under the source's share lock.
      grant = await this.grants.record({
        revision: candidate,
        purposes: purposes.rows,
        reviewHash: continuityReviewHash(source, candidate, purposes.rows),
        approvalScope: source.approvalScope,
        source: "continuity",
        publisher: evidence.publisher,
        continuedFrom: source.revision,
        approvedBy: null,
      });
    } catch (err) {
      // The source was revoked meanwhile, or no longer continues: the candidate waits.
      if (
        err instanceof RevisionGrantError &&
        (err.code === "not_live" || err.code === "not_continuous" || err.code === "terminal")
      ) {
        return pending(err.message);
      }
      throw err;
    }
    await this.grants.promote(candidate);
    return { status: "promoted", grant, continued: true };
  }

  /** The stored package of a revision, or undefined while its sha512 is not recorded. */
  private async sha256Of(revision: RevisionIdentity): Promise<string | undefined> {
    const row = await this.kdb.db
      .selectFrom("extension_packages")
      .select("sha256")
      .where("name", "=", revision.plugin)
      .where("version", "=", revision.version)
      .where("sha512", "=", revision.sha512)
      .executeTakeFirst();
    return row?.sha256;
  }

  private async setOf(sha256: string): Promise<PermissionSet> {
    return (await this.packageOf(sha256)).set;
  }

  /**
   * The install record's current revision as a grant needs it: identity, permission set, package
   * section, the approval scope (its catalog item's current scope, else `all`) and whether it is a
   * required (bootstrap) install. Undefined when the plugin has no install record or its package
   * digest is not recorded yet.
   */
  async installedRevision(plugin: string): Promise<
    | {
        revision: RevisionIdentity;
        set: PermissionSet;
        section: ExtensionPackage["section"];
        approvalScope: ApprovalScope;
        required: boolean;
        /** Where the install's package came from (`bootstrap`: the bootstrap step's pin). */
        source: "npm" | "file" | "catalog" | "bootstrap";
      }
    | undefined
  > {
    const row = await this.kdb.db
      .selectFrom("extension_installs as i")
      .innerJoin("extension_packages as p", "p.sha256", "i.sha256")
      .select(["i.version", "i.sha256", "i.catalog_item_id", "i.required", "i.source", "p.sha512"])
      .where("i.name", "=", plugin)
      .executeTakeFirst();
    if (row === undefined || row.sha512 === null) return undefined;
    const { set, section } = await this.packageOf(row.sha256);
    return {
      revision: { plugin, version: row.version, sha512: row.sha512 },
      set,
      section,
      approvalScope: (await this.itemScope(row.catalog_item_id)) ?? { mode: "all" },
      required: row.required,
      source: row.source,
    };
  }

  /**
   * Promotes `revision` under its own live grant, but only while the install still runs exactly
   * that revision (checked under the install's row lock), so an automatic promotion never moves an
   * install that a person changed meanwhile. Returns whether it promoted.
   */
  @Transactional()
  async promoteIfCurrent(revision: RevisionIdentity): Promise<boolean> {
    const row = await this.kdb.db
      .selectFrom("extension_installs")
      .select(["version", "sha256"])
      .where("name", "=", revision.plugin)
      .forUpdate()
      .executeTakeFirst();
    if (row === undefined || row.version !== revision.version) return false;
    const pkg = await this.kdb.db
      .selectFrom("extension_packages")
      .select("sha512")
      .where("sha256", "=", row.sha256)
      .executeTakeFirst();
    if (pkg?.sha512 !== revision.sha512) return false;
    if ((await this.grants.live(revision)) === undefined) return false;
    await this.grants.promote(revision);
    return true;
  }

  /** A package's permission set and section, cached by sha256 (content-addressed, never stale). */
  private async packageOf(
    sha256: string,
  ): Promise<{ set: PermissionSet; section: ExtensionPackage["section"] }> {
    const cached = this.sets.get(sha256);
    if (cached) return cached;
    const pkg = await readExtensionPackage(await this.blobs.get(sha256), {
      maxBytes: this.config.get().packages.maxBytes,
      hostSdkVersion: SDK_VERSION,
    });
    const entry = { set: permissionSetOfPackage(pkg), section: pkg.section };
    // a bound on memory only: a dropped entry is read again from the package store
    if (this.sets.size >= SET_CACHE_ENTRIES) this.sets.clear();
    this.sets.set(sha256, entry);
    return entry;
  }

  /** The current org scope of the catalog item an install comes from, if any. */
  private async itemScope(itemId: string | null): Promise<ApprovalScope | undefined> {
    if (itemId === null) return undefined;
    const item = await this.kdb.db
      .selectFrom("catalog_items")
      .select("scope")
      .where("id", "=", itemId)
      .executeTakeFirst();
    if (item === undefined) return undefined;
    if (item.scope !== "named") return { mode: item.scope };
    // org-filter: deployment-wide: the item's whole named list (spans orgs), keyed by its item id
    const orgs = await asPlatform("read the named scope of the catalog item of an install", () =>
      this.kdb.db
        .selectFrom("catalog_item_scope_orgs")
        .select("org_id")
        .where("item_id", "=", itemId)
        .execute(),
    );
    return { mode: "named", orgs: orgs.map((r) => r.org_id) };
  }
}

/**
 * The review hash of a continuity grant: the kernel reviewed it against its source, so the hash
 * binds the candidate, its purpose rows and the exact source generation.
 */
export function continuityReviewHash(
  source: RevisionGrant,
  candidate: RevisionIdentity,
  rows: readonly PurposeRow[],
): string {
  const digest = createHash("sha256")
    .update(
      canonicalJson({
        candidate,
        purposes: rows,
        source: { ...source.revision, generation: source.generation },
      }),
    )
    .digest("hex");
  return `continuity:${digest}`;
}
