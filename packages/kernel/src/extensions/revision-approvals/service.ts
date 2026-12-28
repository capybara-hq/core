import { type PluginExtensionSection, SDK_VERSION } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import { KernelDb } from "../../infra/database/kernel-db.js";
import { asPlatform } from "../../infra/database/org-scope.js";
import { TransactionHost } from "../../infra/database/transaction-host.js";
import { Transactional } from "../../infra/database/transactional.decorator.js";
import { KERNEL_APP_OPTIONS, type KernelIsolationTestSeams } from "../../lifecycle/tokens.js";
import { revisionKey } from "../approved-permissions.js";
import { autoGrantRefusal } from "../auto-grant.js";
import { ExtensionBlobs } from "../blobs.js";
import { type HostIsolation, placementHost } from "../execution-realm.js";
import { IsolationStatusReader } from "../isolated/status.js";
import type { ReviewedGrants } from "../isolated/tier.js";
import { testIsolatedPointsFor } from "../isolation-test-seam.js";
import { type ExtensionPackage, permissionSetOfPackage, readExtensionPackage } from "../package.js";
import { type PermissionSet, permissionKeys } from "../permission-set.js";
import { installedStorage, STORAGE_PLUGIN } from "../personal-storage.js";
import {
  type ApprovalScope,
  continuityProblem,
  ExtensionRevisionGrants,
  missingGrantRealms,
  type NewRevisionGrant,
  type PurposeRow,
  type RevisionGrant,
  RevisionGrantError,
  type RevisionIdentity,
} from "../revision-grants.js";
import {
  continuityReviewHash,
  purposeRowsOf,
  type RevisionDecision,
  type RevisionFacts,
  type RevisionStartGate,
  revisionDecision,
  revisionExecution,
} from "./decision.js";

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
  | { rows: PurposeRow[]; missing: string[]; keys: string[] }
  | "unknown_digest"
  | "unreadable";

function promotionPurposes(set: PermissionSet) {
  return { ...purposeRowsOf(set), keys: permissionKeys(set) };
}

export type PromotionOutcome =
  | { status: "promoted"; grant: RevisionGrant; continued: boolean }
  | { status: "pending"; reason: string };

/** The installed revisions' decisions, and promotion with continuity. */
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
    @Inject(ExtensionBlobs) private readonly blobs: Pick<ExtensionBlobs, "get">,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    /** The deployment-wide isolation state the decisions are computed for (1.4j). */
    @Optional()
    @Inject(IsolationStatusReader)
    private readonly isolation?: Pick<IsolationStatusReader, "hostIsolation">,
    /** Only for the isolation test seam (`testIsolatedPointsFor`); a test passes it, never config. */
    @Optional()
    @Inject(KERNEL_APP_OPTIONS)
    private readonly appOptions?: KernelIsolationTestSeams,
  ) {}

  /** TESTS ONLY: the plugin's isolatable fixture points from the isolation test seam, if named. */
  private testPoints(revision: RevisionFacts["revision"]): string[] | undefined {
    return testIsolatedPointsFor(this.appOptions, revision);
  }

  /** The host isolation the decisions are computed for: the deployment's, else the config's. */
  private async host(): Promise<HostIsolation> {
    if (this.config.get().extensionHost?.personalStorage) return "not_configured";
    return (
      (await this.isolation?.hostIsolation()) ??
      (this.config.get().extensionHost.isolation ? "failing" : "not_configured")
    );
  }

  /**
   * The decision of one revision (an install's or a config-declared one) against its own live
   * grant: the one rule admission, the start gate and the inventory share. `catalogItemId` gives
   * the scope its grant is compared with; `approved` is the install's approved revision (it only
   * explains continuity). A plain read; safe on every replica.
   */
  async decideRevision(
    facts: RevisionFacts,
    install?: {
      catalogItemId?: string | null;
      approved?: { version: string; sha512: string } | null;
    },
  ): Promise<RevisionDecision> {
    return (await this.decideRevisionWithGrant(facts, install)).decision;
  }

  /** The admission decision and the exact revision grant it read, for seeding an instance lease. */
  async decideRevisionWithGrant(
    facts: RevisionFacts,
    install: {
      catalogItemId?: string | null;
      approved?: { version: string; sha512: string } | null;
    } = {},
  ): Promise<{ decision: RevisionDecision; grant: RevisionGrant | undefined }> {
    const { revision } = facts;
    const own =
      revision.sha512 === null
        ? undefined
        : await this.grants.live({ ...revision, sha512: revision.sha512 });
    const approvedIsOther = install.approved != null && install.approved.sha512 !== revision.sha512;
    const approved =
      !own && approvedIsOther && install.approved
        ? await this.grants.live({ plugin: revision.plugin, ...install.approved })
        : undefined;
    const itemScope = own ? await this.itemScope(install.catalogItemId ?? null) : undefined;
    // Initial installation may still lack the required flag. During a cold upgrade
    // the installed bytes may still belong to the old release. Neither can serve,
    // but both must leave the incoming batch and the other installs reviewable.
    const config = this.config.get();
    const personal = revision.plugin === STORAGE_PLUGIN && config.extensionHost.personalStorage;
    const storage =
      personal && facts.required
        ? await installedStorage(this.kdb, this.blobs, config, revision).catch(() => undefined)
        : undefined;
    if (personal && !storage) {
      return {
        decision: {
          revision,
          status: "unreadable",
          required: true,
          wouldServe: false,
          refusedKeys: [],
          ungrantedKeys: [],
          missingPurposes: [],
        },
        grant: undefined,
      };
    }
    const covered =
      own?.personalStorage === storage?.treeDigest &&
      (!storage || (own?.state === "approved" && !Object.keys(own.realms).length));
    const decision = revisionDecision(
      facts,
      { own: covered ? own : undefined, approved, itemScope },
      placementHost(await this.host(), storage),
      autoGrantRefusal(),
      this.testPoints(revision),
    );
    return { decision, grant: covered ? own : undefined };
  }

  /** Decisions in subject order, with a bounded set of grant, scope, and host-profile reads. */
  async decideRevisions(
    subjects: readonly {
      facts: RevisionFacts;
      catalogItemId?: string | null;
      approved?: { version: string; sha512: string } | null;
    }[],
  ): Promise<RevisionDecision[]> {
    if (subjects.length === 0) return [];
    // Verify the pinned archive only for the storage install. Keep all other reads batched.
    const storage = new Map<number, RevisionDecision>();
    if (this.config.get().extensionHost?.personalStorage) {
      for (const [index, { facts, ...install }] of subjects.entries()) {
        if (facts.revision.plugin === STORAGE_PLUGIN)
          storage.set(index, await this.decideRevision(facts, install));
      }
    }
    const inputs = subjects.map(({ facts, catalogItemId, approved }) => ({
      facts,
      catalogItemId,
      own:
        facts.revision.sha512 === null
          ? undefined
          : {
              ...facts.revision,
              sha512: facts.revision.sha512,
            },
      approved:
        approved != null && approved.sha512 !== facts.revision.sha512
          ? { ...approved, plugin: facts.revision.plugin }
          : undefined,
    }));
    const revisions = inputs.flatMap(({ own, approved }) =>
      [own, approved].filter((revision): revision is RevisionIdentity => revision !== undefined),
    );
    const itemIds = [
      ...new Set(
        inputs.flatMap(({ catalogItemId }) => (catalogItemId == null ? [] : [catalogItemId])),
      ),
    ];
    const [live, scopes, host] = await Promise.all([
      this.grants.liveMany(revisions),
      this.itemScopes(itemIds),
      this.host(),
    ]);
    const autoRefused = autoGrantRefusal();
    return inputs.map((input, index) => {
      const verified = storage.get(index);
      if (verified) return verified;
      const grant = input.own && live.get(revisionKey(input.own));
      const own = grant?.personalStorage ? undefined : grant;
      const approved = !own && input.approved ? live.get(revisionKey(input.approved)) : undefined;
      const itemScope =
        own && input.catalogItemId != null ? scopes.get(input.catalogItemId) : undefined;
      return revisionDecision(
        input.facts,
        { own, approved, itemScope },
        host,
        autoRefused,
        this.testPoints(input.facts.revision),
      );
    });
  }

  /**
   * The decision of every install record. A package that cannot be read is reported as
   * `unreadable` and never hides the others.
   */
  async decisions(plugin?: string): Promise<RevisionDecision[]> {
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
      .$if(plugin !== undefined, (q) => q.where("i.name", "=", plugin as string))
      .orderBy("i.name")
      .execute();
    const out: RevisionDecision[] = [];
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
        });
        continue;
      }
      out.push(
        await this.decideRevision(
          { revision, set, section, required: row.required },
          {
            catalogItemId: row.catalog_item_id,
            approved:
              row.approved_version !== null && row.approved_sha512 !== null
                ? { version: row.approved_version, sha512: row.approved_sha512 }
                : null,
          },
        ),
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
    recordPending = true,
  ): Promise<PromotionOutcome> {
    return this.promoteIn(
      candidate,
      { publisher: { evidence: "none" } },
      kind,
      promotionPurposes(set),
      recordPending,
    );
  }

  /** The installs the start gate refuses (required) or holds back (the others). */
  async startGate(): Promise<RevisionStartGate> {
    const all = await this.decisions();
    return {
      missingRequired: all.filter((d) => d.required && !d.wouldServe),
      pending: all.filter((d) => !d.required && !d.wouldServe),
    };
  }

  /**
   * Makes a revision the approved one of its install. A revision with its own live grant is
   * promoted under it (an upgrade or a rollback). An upgrade without one continues the install's
   * approved revision when that has a live grant and the candidate is a continuation of it (the
   * store's rules): the continuity grant is recorded in the same transaction before the promotion.
   * Anything else leaves the revision as the install's candidate, pending review, with the reason;
   * it never throws for a refusal. A candidate requiring full access waits for review until promotion can carry
   * the covered realms and audit the continuation.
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
        purposes = promotionPurposes(await this.setOf(sha256));
      } catch {
        // storage unavailable, the package too large or refused: a revision with its own grant
        // still promotes, anything else waits
        purposes = "unreadable";
      }
    }
    return this.promoteIn(candidate, evidence, kind, purposes);
  }

  /** The caller has verified the package and evidence. Keep the serving pointer on A.
   * Continuity is evidence for this attempt only. Only promotion can create a grant. */
  @Transactional({ propagation: "mandatory" })
  async prepareForCutover(
    candidate: RevisionIdentity,
    set: PermissionSet,
    evidence: PromotionEvidence,
    kind: PromotionKind,
  ) {
    return this.planPromotion(candidate, evidence, kind, promotionPurposes(set));
  }

  @Transactional()
  private async promoteIn(
    candidate: RevisionIdentity,
    evidence: PromotionEvidence,
    kind: PromotionKind,
    purposes: PromotionPurposes,
    recordPending = true,
  ): Promise<PromotionOutcome> {
    const result = await this.resolvePromotion(candidate, evidence, kind, purposes);
    if (result.status === "pending") {
      if (recordPending) await this.grants.setCandidate(candidate.plugin, candidate);
      return result;
    }
    try {
      await this.grants.promote(candidate);
    } catch (err) {
      if (
        !result.continued &&
        err instanceof RevisionGrantError &&
        (err.code === "not_found" || err.code === "terminal")
      ) {
        if (recordPending) await this.grants.setCandidate(candidate.plugin, candidate);
        return { status: "pending", reason: err.message };
      }
      throw err;
    }
    return { ...result, status: "promoted" };
  }

  private async planPromotion(
    candidate: RevisionIdentity,
    evidence: PromotionEvidence,
    kind: PromotionKind,
    purposes: PromotionPurposes,
  ) {
    const pending = (reason: string) => ({ status: "pending" as const, reason });
    // the install row first, then the grant: the lock order every grant writer keeps
    await this.kdb.db
      .selectFrom("extension_installs")
      .select("name")
      .where("name", "=", candidate.plugin)
      .forNoKeyUpdate()
      .execute();
    const points = testIsolatedPointsFor(this.appOptions, candidate.plugin);
    const own = await this.grants.live(candidate);
    if (own) {
      const missing = missingGrantRealms(own.keys, own.realms, points, candidate.plugin);
      if (missing.length) return pending(`review missing full access for ${missing.join(", ")}`);
      return { status: "prepared" as const, grant: own, continued: false as const };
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
    // A required or builtin plugin serves every org: a narrower grant never continues to it
    if (source.approvalScope.mode !== "all" && (await this.servesEveryOrg(candidate.plugin))) {
      return pending(
        `the grant covers the ${source.approvalScope.mode} scope only; a required or builtin plugin is reviewed for every org`,
      );
    }
    // A continuity proposal records only permission rows. Never publish it without the
    // realms required by the candidate's code, config or the deployment's isolation state.
    const pkg = await this.kdb.db
      .selectFrom("extension_packages")
      .select("section")
      .where("name", "=", candidate.plugin)
      .where("version", "=", candidate.version)
      .where("sha512", "=", candidate.sha512)
      .executeTakeFirst();
    const section = pkg?.section as PluginExtensionSection | undefined;
    if (!section?.manifest?.config) return pending("the package section is unavailable for review");
    const decision = revisionExecution(
      candidate.plugin,
      purposes.keys,
      section,
      await this.host(),
      points,
    );
    const required = Object.keys(decision.fullAccess);
    if (required.length) return pending(`full access requires review for ${required.join(", ")}`);
    const problem = continuityProblem(source, {
      purposes: purposes.rows,
      realms: {},
      approvalScope: source.approvalScope,
      publisher: evidence.publisher,
    });
    if (problem) return pending(problem);
    return {
      status: "prepared" as const,
      continued: true as const,
      source,
      proposal: {
        revision: candidate,
        purposes: purposes.rows,
        reviewHash: continuityReviewHash(source, candidate, purposes.rows),
        approvalScope: source.approvalScope,
        source: "continuity",
        publisher: evidence.publisher,
        continuedFrom: source.revision,
        approvedBy: null,
      } satisfies NewRevisionGrant,
    };
  }

  private async resolvePromotion(
    candidate: RevisionIdentity,
    evidence: PromotionEvidence,
    kind: PromotionKind,
    purposes: PromotionPurposes,
  ) {
    const plan = await this.planPromotion(candidate, evidence, kind, purposes);
    if (plan.status === "pending" || !plan.continued) return plan;
    let grant: RevisionGrant;
    try {
      // Recheck continuity under the source share lock in the promotion transaction.
      grant = await this.grants.record(plan.proposal);
    } catch (err) {
      // The source was revoked meanwhile, or no longer continues: the candidate waits.
      if (
        err instanceof RevisionGrantError &&
        (err.code === "not_live" || err.code === "not_continuous" || err.code === "terminal")
      ) {
        return { status: "pending" as const, reason: err.message };
      }
      throw err;
    }
    return { status: "prepared" as const, grant, continued: true };
  }

  /** Whether the plugin serves every org: a required install, or a live builtin catalog item. */
  private async servesEveryOrg(plugin: string): Promise<boolean> {
    const row = await this.kdb.db
      .selectFrom("extension_installs as i")
      .leftJoin("catalog_items as c", (join) =>
        join.onRef("c.id", "=", "i.catalog_item_id").on("c.deleted_at", "is", null),
      )
      .select(["i.required", "c.builtin"])
      .where("i.name", "=", plugin)
      .executeTakeFirst();
    return row !== undefined && (row.required || row.builtin === true);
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
    return itemId === null ? undefined : (await this.itemScopes([itemId])).get(itemId);
  }

  private async itemScopes(itemIds: readonly string[]): Promise<Map<string, ApprovalScope>> {
    const scopes = new Map<string, ApprovalScope>();
    if (itemIds.length === 0) return scopes;
    const items = await this.kdb.db
      .selectFrom("catalog_items")
      .select(["id", "scope"])
      .where("id", "in", itemIds)
      .execute();
    const named = new Map<string, string[]>();
    for (const item of items) {
      if (item.scope === "named") {
        const orgs: string[] = [];
        named.set(item.id, orgs);
        scopes.set(item.id, { mode: "named", orgs });
      } else scopes.set(item.id, { mode: item.scope });
    }
    if (named.size > 0) {
      // org-filter: deployment-wide: each item's named scope spans organizations.
      const orgs = await asPlatform("read the named scopes of catalog items", () =>
        this.kdb.db
          .selectFrom("catalog_item_scope_orgs")
          .select(["item_id", "org_id"])
          .where("item_id", "in", [...named.keys()])
          .execute(),
      );
      for (const org of orgs) named.get(org.item_id)?.push(org.org_id);
    }
    return scopes;
  }
}
