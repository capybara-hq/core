import { SDK_VERSION } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { officialPublisherIdentity, type PublisherEvidence } from "../catalog/provenance.js";
import {
  OFFICIAL_MARKETPLACE_ID,
  officialPublisherProofMode,
} from "../catalog/publisher-policy.js";
import { ApiError } from "../errors.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { readDeploymentPrivateEndpointGaps } from "../net/private-endpoint-preflight.js";
import { ExtensionAdmin } from "./admin-view.js";
import { ExtensionBlobs } from "./blobs.js";
import { ExtensionInstalls } from "./installs.js";
import { IsolationStatusReader } from "./isolated/status.js";
import { PluginInstallLock } from "./locks.js";
import { type ExtensionPackage, permissionSetOfPackage, readExtensionPackage } from "./package.js";
import type { PermissionSet } from "./permission-set.js";
import type {
  IsolationStatus,
  PermissionApproveResult,
  PermissionGrantSummary,
  PermissionInventory,
  PermissionInventoryEntry,
  PermissionReviewView,
  PermissionRevokeResult,
} from "./permissions.schemas.js";
import { ExtensionRevisionApprovals } from "./revision-approvals.js";
import {
  type ApprovalScope,
  ExtensionRevisionGrants,
  effectiveRealms,
  type RevisionGrant,
  RevisionGrantError,
  type RevisionIdentity,
} from "./revision-grants.js";
import {
  checkAcknowledgement,
  type FullAccessAcknowledgement,
  type RevisionReview,
  RevisionReviews,
} from "./revision-review.js";
import { ExtensionRevocations } from "./revocation.js";
import { revocationView } from "./revocation-leases.js";

/**
 * The extension permission routes (extension permission model plan task 1.4a; spec "Review,
 * updates and provenance", "Revocation, audit and people") and the isolation status (1.4j): the
 * inventory of every install record, the review of an install's current revision, a person's
 * approval of it (a revision grant, full access with one acknowledgement per realm), revocation
 * of keys or a whole grant, and the deployment-wide isolation status.
 *
 * Shadow mode until plan task 1.5a: an approval records the revision grant and also writes the
 * legacy snapshot, which keeps governing admission; a revocation changes the grant (its leases
 * enforce from 1.5a, 1.3e).
 */

/** The web page where a person confirms an install's permission review (plan task 1.4d). */
export const permissionConfirmUrl = (name: string) =>
  `/admin/plugins/extensions/${encodeURIComponent(name)}/permissions`;

const notFound = (name: string) =>
  new ApiError("extension.not_found", `Extension ${name} is not installed`);
const unavailable = (name: string, why: string) =>
  new ApiError(
    "extension.permission_review_unavailable",
    `The permission review of extension ${name} is not available: ${why}`,
  );
const stale = (name: string) =>
  new ApiError(
    "extension.permission_review_stale",
    `The permission review of extension ${name} is out of date (its revision, the approved grant, the host isolation or the scope changed); review it again`,
  );

/** The installed revision of one install record, read for a review. */
interface InstalledRevision {
  revision: RevisionIdentity;
  sha256: string;
  pkg: ExtensionPackage;
  set: PermissionSet;
  approvalScope: ApprovalScope;
  publisher: PublisherEvidence;
}

export function grantSummary(grant: RevisionGrant): PermissionGrantSummary {
  const view = revocationView(grant);
  return {
    generation: grant.generation,
    state: grant.state,
    source: grant.source,
    authority: grant.authority,
    publisherEvidence: grant.publisherEvidence,
    approvalScope: {
      mode: grant.approvalScope.mode,
      orgs: grant.approvalScope.mode === "named" ? [...grant.approvalScope.orgs] : [],
    },
    realms: grant.state === "revoked" || grant.state === "retired" ? {} : effectiveRealms(grant),
    serving: view.serving,
    withdrawn: view.withdrawn,
    reviewHash: grant.reviewHash,
    approvedBy: grant.approvedBy,
    approvedAt: grant.approvedAt.toISOString(),
  };
}

@Injectable()
export class ExtensionPermissions {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(ExtensionInstalls) private readonly installs: ExtensionInstalls,
    @Inject(ExtensionBlobs) private readonly blobs: Pick<ExtensionBlobs, "get">,
    @Inject(ExtensionRevisionGrants) private readonly grants: ExtensionRevisionGrants,
    @Inject(ExtensionRevisionApprovals)
    private readonly approvals: Pick<ExtensionRevisionApprovals, "decisions">,
    @Inject(RevisionReviews) private readonly reviews: RevisionReviews,
    @Inject(ExtensionRevocations) private readonly revocations: ExtensionRevocations,
    @Inject(IsolationStatusReader) private readonly isolation: IsolationStatusReader,
    @Inject(PluginInstallLock) private readonly installLock: PluginInstallLock,
    /** The legacy snapshot an approval still writes until 1.5a. */
    @Inject(ExtensionAdmin)
    private readonly admin: Pick<ExtensionAdmin, "approve" | "packageReviewHash">,
  ) {}

  /** Every install record with its shadow decision, grants and shadow placements. */
  async inventory(): Promise<PermissionInventory> {
    const db = this.kdb.db;
    const rows = await db
      .selectFrom("extension_installs as i")
      .innerJoin("extension_packages as p", "p.sha256", "i.sha256")
      .select([
        "i.name",
        "i.version",
        "i.source",
        "i.required",
        "i.catalog_item_id",
        "i.approved_version",
        "i.approved_sha512",
        "i.approved_generation",
        "i.candidate_version",
        "i.candidate_sha512",
        "p.sha512",
      ])
      .orderBy("i.name")
      .execute();
    const decisions = new Map(
      (await this.approvals.decisions()).map((d) => [d.revision.plugin, d]),
    );
    const executions = await this.isolation.shadowExecutions();
    const entries: PermissionInventoryEntry[] = [];
    for (const row of rows) {
      const decision = decisions.get(row.name);
      if (!decision) continue;
      const own =
        row.sha512 === null
          ? undefined
          : await this.grants.get({ plugin: row.name, version: row.version, sha512: row.sha512 });
      const approvedIsOther =
        row.approved_version !== null &&
        row.approved_sha512 !== null &&
        row.approved_generation !== null &&
        row.approved_sha512 !== row.sha512;
      entries.push({
        plugin: row.name,
        revision: { version: row.version, sha512: row.sha512 },
        source: row.source,
        catalogItemId: row.catalog_item_id,
        required: row.required,
        status: decision.status,
        decision,
        grant: own ? grantSummary(own) : null,
        approved: approvedIsOther
          ? {
              version: row.approved_version as string,
              sha512: row.approved_sha512 as string,
              generation: row.approved_generation as number,
            }
          : null,
        candidate:
          row.candidate_version !== null && row.candidate_sha512 !== null
            ? { version: row.candidate_version, sha512: row.candidate_sha512 }
            : null,
        executions: executions.get(row.name) ?? [],
      });
    }
    return {
      entries,
      missingRequired: entries
        .filter((e) => e.required && !e.decision.wouldServe)
        .map((e) => e.plugin),
    };
  }

  /**
   * The permission review of the install's current revision; `operator`: as the operator approves
   * it from the CLI (`capybara extensions approve`, authority `operator`).
   */
  async review(name: string, opts: { operator?: boolean } = {}): Promise<PermissionReviewView> {
    const installed = await this.installed(name);
    const review = await this.prepare(installed, opts.operator === true);
    return {
      plugin: name,
      revision: { version: installed.revision.version, sha512: installed.revision.sha512 },
      review: {
        hash: review.hash,
        consent: review.consent,
        acknowledge: review.acknowledge,
        ...(review.blocked !== undefined && { blocked: review.blocked }),
        display: review.display,
      },
      confirmUrl: permissionConfirmUrl(name),
    };
  }

  /**
   * A person approves the review of the install's current revision: the revision grant (full
   * access needs `ack`), then the legacy snapshot until 1.5a. The revision must still be the one
   * reviewed and the review must still hash the same, else 409 `extension.permission_review_stale`.
   */
  async approve(
    actor: string,
    name: string,
    body: {
      revision: { version: string; sha512: string };
      reviewHash: string;
      fullAccessAcknowledgement?: FullAccessAcknowledgement | undefined;
    },
    opts: { actorTokenId?: string } = {},
  ): Promise<PermissionApproveResult> {
    const installed = await this.installed(name);
    if (
      installed.revision.version !== body.revision.version ||
      installed.revision.sha512 !== body.revision.sha512
    ) {
      throw stale(name);
    }
    const prepared = await this.prepare(installed, false);
    if (prepared.hash !== body.reviewHash) throw stale(name);
    checkAcknowledgement(prepared, body.fullAccessAcknowledgement);
    const grant = await this.approveIn(
      actor,
      installed,
      prepared,
      body.fullAccessAcknowledgement,
      opts,
    );
    // the legacy snapshot, which governs admission until 1.5a (nothing to approve: already done)
    const legacyHash = await this.admin.packageReviewHash(installed.sha256);
    if (legacyHash === null) throw unavailable(name, "its stored package cannot be read");
    try {
      await this.admin.approve(
        actor,
        name,
        { sha256: installed.sha256, reviewHash: legacyHash },
        opts,
      );
    } catch (err) {
      if (!(err instanceof ApiError && err.code === "extension.not_pending")) throw err;
    }
    return {
      plugin: name,
      revision: { version: installed.revision.version, sha512: installed.revision.sha512 },
      grant,
    };
  }

  /**
   * The operator approves the review `review(name, { operator: true })` printed, from the CLI: an
   * `operator_cli` revision grant under the same checks (the revision, the review hash, one
   * acknowledgement per full-access realm). The CLI writes the legacy snapshot itself.
   */
  async approveAsOperator(
    name: string,
    body: {
      revision: { version: string; sha512: string };
      reviewHash: string;
      fullAccessAcknowledgement?: FullAccessAcknowledgement | undefined;
    },
  ): Promise<PermissionApproveResult["grant"]> {
    const installed = await this.installed(name);
    if (
      installed.revision.version !== body.revision.version ||
      installed.revision.sha512 !== body.revision.sha512
    ) {
      throw stale(name);
    }
    const prepared = await this.prepare(installed, true);
    if (prepared.hash !== body.reviewHash) throw stale(name);
    checkAcknowledgement(prepared, body.fullAccessAcknowledgement);
    return this.approveIn(null, installed, prepared, body.fullAccessAcknowledgement, {}, true);
  }

  @Transactional()
  private async approveIn(
    actor: string | null,
    installed: InstalledRevision,
    prepared: RevisionReview,
    ack: FullAccessAcknowledgement | undefined,
    opts: { actorTokenId?: string },
    operator = false,
  ): Promise<PermissionApproveResult["grant"]> {
    const name = installed.revision.plugin;
    // the same lock as an install: the revision cannot move while its grant is recorded
    await this.installLock.lock(name);
    const now = await this.kdb.db
      .selectFrom("extension_installs")
      .select("sha256")
      .where("name", "=", name)
      .executeTakeFirst();
    if (now?.sha256 !== installed.sha256) throw stale(name);
    const outcome = await this.reviews.confirm({
      actor,
      actorTokenId: opts.actorTokenId,
      prepared,
      pkg: installed.pkg,
      set: installed.set,
      approvalScope: installed.approvalScope,
      ack,
      operator,
    });
    if (outcome === "stale") throw stale(name);
    return outcome;
  }

  /** Revokes keys of a revision's live grant, or the whole grant. */
  async revoke(
    actor: string,
    name: string,
    body: {
      revision: { version: string; sha512: string };
      keys?: string[] | undefined;
      reason?: string | undefined;
    },
    opts: { actorTokenId?: string } = {},
  ): Promise<PermissionRevokeResult> {
    const revision = { plugin: name, ...body.revision };
    const by = {
      accountId: actor,
      ...(opts.actorTokenId !== undefined && { tokenId: opts.actorTokenId }),
      ...(body.reason !== undefined && { reason: body.reason }),
    };
    let outcome: Awaited<ReturnType<ExtensionRevocations["revoke"]>>;
    try {
      outcome = body.keys
        ? await this.revocations.revokeKeys(revision, body.keys, by)
        : await this.revocations.revoke(revision, by);
    } catch (err) {
      if (err instanceof RevisionGrantError) {
        if (err.code === "unknown_keys") {
          throw new ApiError("extension.permission_keys_unknown", err.message);
        }
        if (err.code === "not_found" || err.code === "terminal" || err.code === "not_live") {
          throw new ApiError(
            "extension.permission_grant_not_found",
            `Extension ${name} ${body.revision.version} has no live grant to revoke`,
          );
        }
      }
      throw err;
    }
    return {
      plugin: name,
      revision: body.revision,
      grant: grantSummary(outcome.grant),
      withdrawn: outcome.withdrawn,
      fullAccess: outcome.view.fullAccess,
    };
  }

  /** The deployment-wide isolation status. Not configured: only that, nothing probed or read. */
  async isolationStatus(): Promise<IsolationStatus> {
    const { state, replicas, paused } = await this.isolation.replicas();
    if (state === "not_configured") return { state };
    // org-filter: deployment-wide: the installed brokered pins and enabled extensions' config
    const privateEndpointGaps = await asPlatform("read the private endpoint gaps", () =>
      readDeploymentPrivateEndpointGaps(this.kdb.db, this.config.get()),
    );
    return { state, replicas, paused, privateEndpointGaps };
  }

  private prepare(installed: InstalledRevision, operator: boolean): Promise<RevisionReview> {
    return this.reviews.prepare({
      revision: installed.revision,
      pkg: installed.pkg,
      set: installed.set,
      approvalScope: installed.approvalScope,
      publisher: installed.publisher,
      authority: operator ? "operator" : "super_admin",
    });
  }

  /** The install's current revision, read for a review (outside any transaction). */
  private async installed(name: string): Promise<InstalledRevision> {
    const db = this.kdb.db;
    const row = await db
      .selectFrom("extension_installs as i")
      .innerJoin("extension_packages as p", "p.sha256", "i.sha256")
      .select(["i.version", "i.sha256", "i.catalog_item_id", "p.sha512"])
      .where("i.name", "=", name)
      .executeTakeFirst();
    if (!row) throw notFound(name);
    if (row.sha512 === null) {
      throw unavailable(name, "its package digest is not recorded yet; retry shortly");
    }
    let pkg: ExtensionPackage;
    try {
      pkg = await readExtensionPackage(await this.blobs.get(row.sha256), {
        maxBytes: this.config.get().packages.maxBytes,
        hostSdkVersion: SDK_VERSION,
      });
    } catch {
      throw unavailable(name, "its stored package cannot be read");
    }
    return {
      revision: { plugin: name, version: row.version, sha512: row.sha512 },
      sha256: row.sha256,
      pkg,
      set: permissionSetOfPackage(pkg),
      approvalScope: await this.itemScope(row.catalog_item_id),
      publisher: await this.publisherOf(name),
    };
  }

  /** The catalog item's scope; an install outside the catalog is deployment-wide (`all`). */
  private async itemScope(itemId: string | null): Promise<ApprovalScope> {
    if (itemId === null) return { mode: "all" };
    const item = await this.kdb.db
      .selectFrom("catalog_items")
      .select("scope")
      .where("id", "=", itemId)
      .executeTakeFirst();
    if (item === undefined) return { mode: "all" };
    if (item.scope !== "named") return { mode: item.scope };
    // org-filter: deployment-wide: the item's whole named list (spans orgs), keyed by its id
    const orgs = await asPlatform("read the named scope of an install's catalog item", () =>
      this.kdb.db
        .selectFrom("catalog_item_scope_orgs")
        .select("org_id")
        .where("item_id", "=", itemId)
        .orderBy("org_id")
        .execute(),
    );
    return { mode: "named", orgs: orgs.map((r) => r.org_id) };
  }

  /**
   * The installed revision's publisher evidence as the catalog recorded it: the official proof
   * (the official identity), an official revision under the pin-only policy (`pin_only`, #1368),
   * else `none` (the review shows it; continuity needs a verified publisher).
   */
  private async publisherOf(name: string): Promise<PublisherEvidence> {
    const install = (await this.installs.desired()).find((d) => d.name === name);
    const evidence = install?.catalogEvidence;
    const official =
      (install?.marketplaceId ?? evidence?.marketplaceId) === OFFICIAL_MARKETPLACE_ID &&
      evidence?.source === "marketplace";
    if (!official) return { evidence: "none" };
    if (evidence.proof != null) {
      return { evidence: "verified", identity: officialPublisherIdentity() };
    }
    return (await officialPublisherProofMode(this.kdb.db)) === "pin-only"
      ? { evidence: "pin_only" }
      : { evidence: "none" };
  }
}
