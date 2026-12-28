import { Inject, Injectable, Optional } from "@nestjs/common";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { XactLock } from "../infra/database/xact-lock.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import { KERNEL_APP_OPTIONS, type KernelIsolationTestSeams } from "../lifecycle/tokens.js";
import type { KernelLogger } from "../log.js";
import { ExtensionBlobs } from "./blobs.js";
import {
  approveBootstrapBatch,
  autoApproveBootstrapBatch,
  grantBootstrapBatch,
} from "./bootstrap-review/approve.js";
import { collectBootstrapInputs } from "./bootstrap-review/archives.js";
import type {
  ApproveBootstrapOptions,
  AtStartBootstrapOptions,
  BootstrapReviewContext,
  CollectBootstrapOptions,
} from "./bootstrap-review/context.js";
import {
  evaluateBootstrapReview,
  evaluateStartGate,
  findPreviousGrant,
} from "./bootstrap-review/evaluate.js";
import { runBootstrapReviewAtStart } from "./bootstrap-review/startup.js";
import type {
  ApprovalVia,
  BootstrapApproval,
  BootstrapProfile,
  BootstrapReview,
  BootstrapRevisionInput,
  BootstrapStartGate,
} from "./bootstrap-review/types.js";
import { ExtensionDbLogins } from "./db-logins.js";
import { ProfileStore } from "./deployment-profile.js";
import { IsolationStatusReader } from "./isolated/status.js";
import { ExtensionRevisionApprovals } from "./revision-approvals.js";
import {
  ExtensionRevisionGrants,
  type RevisionGrant,
  type RevisionIdentity,
} from "./revision-grants.js";
import { StorageCleanupConsent } from "./storage-cleanup-consent.js";

/**
 * The bootstrap review (extension permission model spec, "Bootstrap and offline installs"; plan
 * task 1.3c). One batch covers every bootstrap pin of the merged manifest (built-in and extra
 * entries, required, builtin and optional) and every config-declared extension (the archive the
 * `extensions` config list captures). Each revision with an extension gets the same reviewed
 * display as a catalog review (`review-hash.ts`: rows, purposes, realms and forcing keys, scope,
 * operator authority, pin-only publisher evidence, the previous approval), and the batch hash binds
 * the exact ordered batch, each revision's identity and display hash, and the host profile.
 *
 * - `capybara bootstrap review` shows it; `--print-review` prints the hash and the
 *   `bootstrap.approvedReviews` entry an operator can preseed.
 * - `capybara bootstrap approve --review-hash <hash>` exchanges the hash for the revision grants in
 *   one transaction (source `operator_cli`, a fresh human review: it may reopen a revoked or retired
 *   revision). A hash that no longer matches the recomputed review is refused as stale.
 * - A matching `bootstrap.approvedReviews` preseed does the same with source `operator_config`
 *   (never reviving a revoked or retired revision), from `capybara bootstrap approve` without a hash
 *   and from the kernel start; audited as operator (config).
 * - `extensionPermissions.autoApprove` (outside production only, `config/auto-approve.ts`) grants
 *   the batch at start with source `auto`, logging a banner that names the revisions and realms.
 * - The start gate computes "missing required approval" (a required pin, a config-declared
 *   extension or a required install without a serving grant of its own; a live `auto` grant does
 *   not count in an official image or with NODE_ENV=production) and refuses to serve, naming the
 *   revisions, the batch hash and the approve command (plan task 1.5a).
 *
 * The batch hash is deployment-specific where approvals exist: each display binds its previous
 * approval (the live grant of the install's approved revision, else of another revision of the
 * plugin). A preseed hash published
 * for a release (plan task 1.3f) therefore matches deployments without such a grant (fresh
 * installs); an existing deployment recomputes it (`--print-review`, the P1.4 runbook).
 *
 * The review reads static archives only: the package store in PostgreSQL, the offline directory,
 * then (the CLI only) npm or git, so it works without an object store and offline.
 */

export { bootstrapPinInputs, classifyBootstrapArchive } from "./bootstrap-review/archives.js";
export {
  bootstrapBatchHash,
  bootstrapRevisionDisplay,
  freshBootstrapReview,
  preseedReviewReport,
} from "./bootstrap-review/hash.js";
export {
  type ApprovalVia,
  BOOTSTRAP_REVIEW_CONTRACT,
  type BootstrapApproval,
  type BootstrapArtifact,
  type BootstrapEntryStatus,
  type BootstrapProfile,
  type BootstrapReview,
  type BootstrapReviewEntry,
  BootstrapReviewError,
  type BootstrapRevisionInput,
  type BootstrapRevisionOrigin,
  type BootstrapStartGate,
  BootstrapStartGateError,
  integrityHex,
  type PreseedReviewReport,
} from "./bootstrap-review/types.js";

@Injectable()
export class BootstrapReviewService {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(XactLock) private readonly xactLock: XactLock,
    @Inject(ExtensionRevisionGrants) private readonly grants: ExtensionRevisionGrants,
    @Inject(ExtensionRevisionApprovals)
    private readonly approvals: Pick<ExtensionRevisionApprovals, "startGate">,
    @Inject(ExtensionBlobs) private readonly blobs: Pick<ExtensionBlobs, "get">,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
    /** A minted grant wants the extension's login active (enabled installs). */
    @Optional()
    @Inject(ExtensionDbLogins)
    private readonly dbLogins?: Pick<ExtensionDbLogins, "desireOnGrant">,
    /** The deployment's host profile (any live replica configured), as every permission review. */
    @Optional()
    @Inject(IsolationStatusReader)
    private readonly isolation?: Pick<IsolationStatusReader, "reviewProfile">,
    /** Only for the isolation test seam (`testIsolatedPointsFor`); a test passes it, never config. */
    @Optional()
    @Inject(KERNEL_APP_OPTIONS)
    private readonly appOptions?: KernelIsolationTestSeams,
    @Optional() @Inject(ProfileStore) private readonly profiles?: ProfileStore,
    @Inject(StorageCleanupConsent) private readonly consent?: StorageCleanupConsent,
  ) {}

  private context(): BootstrapReviewContext {
    return {
      kdb: this.kdb,
      xactLock: this.xactLock,
      grants: this.grants,
      approvals: this.approvals,
      blobs: this.blobs,
      config: this.config,
      log: this.log,
      dbLogins: this.dbLogins,
      appOptions: this.appOptions,
      profiles: this.profiles,
      consent: this.consent,
      host: () => this.host(),
      collect: (o) => this.collect(o),
      review: (inputs) => this.review(inputs),
      approve: (inputs, hash, via, opts) => this.approve(inputs, hash, via, opts),
      autoApprove: (inputs) => this.autoApprove(inputs),
      grantAll: (review, inputs, via, restore) => this.grantAll(review, inputs, via, restore),
      gate: (review) => this.gate(review),
      previous: (revision) => this.previous(revision),
      promoteIfRunning: (revision) => this.promoteIfRunning(revision),
    };
  }

  /**
   * The host profile the review is computed for: the deployment's ({@link
   * IsolationStatusReader.reviewProfile}: the isolation supervisor configured on any live replica),
   * as the permission reviews and the start gate read it; without the reader, this process's config.
   */
  async host(): Promise<BootstrapProfile> {
    if (this.config.get().extensionHost?.personalStorage) return "personal_storage";
    if (this.isolation) return this.isolation.reviewProfile();
    return this.config.get().extensionHost.isolation ? "available" : "not_configured";
  }

  /**
   * Reads the batch's archives: the bootstrap pins (the package store, then the offline `dir`,
   * then npm or git when `network`) and the config-declared archives (`declared`; resolved against
   * `resolveFrom`). Nothing is written; an archive that cannot be read is `unavailable`.
   */
  async collect(o: CollectBootstrapOptions): Promise<BootstrapRevisionInput[]> {
    return collectBootstrapInputs(
      { kdb: this.kdb, blobs: this.blobs, config: this.config.get(), log: this.log },
      o,
    );
  }

  /** The review of the collected batch against the grants as they are now (reads only). */
  async review(inputs: readonly BootstrapRevisionInput[]): Promise<BootstrapReview> {
    return evaluateBootstrapReview(this.context(), inputs);
  }

  /**
   * A granted revision the install already runs becomes its approved one and stops being its
   * candidate, as an approval in the admin console does (#1728). A pin not installed yet is
   * promoted when the start installs it (`promoteInstalled`). The caller holds the install row
   * lock, then the grant's: the lock order every grant writer keeps.
   */
  private async promoteIfRunning(revision: RevisionIdentity): Promise<void> {
    const running = await this.kdb.db
      .selectFrom("extension_installs as i")
      .innerJoin("extension_packages as p", "p.sha256", "i.sha256")
      .select("i.name")
      .where("i.name", "=", revision.plugin)
      .where("i.version", "=", revision.version)
      .where("p.sha512", "=", revision.sha512)
      .executeTakeFirst();
    if (running) await this.grants.promote(revision);
  }

  private async previous(revision: RevisionIdentity): Promise<RevisionGrant | undefined> {
    return findPreviousGrant(this.kdb, this.grants, revision);
  }

  /**
   * Exchanges the batch hash for the revision grants, in one transaction: the review is computed
   * again inside it (the grants and previous approvals as they are now), a hash that differs is
   * refused as stale, and every approvable revision is granted and audited
   * (`extension.permissions_approved`, actor operator). `cli` may reopen a revoked or retired
   * revision (a fresh human review); `config` (a preseed) never does.
   */
  @Transactional()
  async approve(
    inputs: readonly BootstrapRevisionInput[],
    hash: string,
    via: "cli" | "config",
    /**
     * The operator's explicit restore (`--restore <plugin>[,…]`, the CLI only): the revoked keys of
     * the named entries' grants serve again. Each name must be an entry the review shows with
     * revoked keys; the batch hash binds what is revoked.
     */
    opts: ApproveBootstrapOptions = {},
  ): Promise<BootstrapApproval> {
    return approveBootstrapBatch(this.context(), inputs, hash, via, opts);
  }

  /**
   * `extensionPermissions.autoApprove` (outside production only): grants every grantable revision
   * of the batch with source `auto`, each with its own display under the `auto` authority, in one
   * transaction.
   */
  @Transactional()
  async autoApprove(inputs: readonly BootstrapRevisionInput[]): Promise<BootstrapApproval> {
    return autoApproveBootstrapBatch(this.context(), inputs);
  }

  @Transactional({ propagation: "mandatory" })
  private async grantAll(
    review: BootstrapReview,
    inputs: readonly BootstrapRevisionInput[],
    via: ApprovalVia,
    /** The entries the operator restores in this approval (`--restore`). */
    restore: readonly string[] = [],
  ): Promise<BootstrapApproval & { reopened: Map<string, number> }> {
    return grantBootstrapBatch(this.context(), review, inputs, via, restore);
  }

  /**
   * The kernel start's step. Reads the batch without network, applies a matching
   * `bootstrap.approvedReviews` preseed (operator config), grants the batch when `autoApprove` is
   * on (with the banner), then computes the start gate. With `enforce` (the start's last pass,
   * before it serves) a missing required approval refuses the start
   * ({@link BootstrapStartGateError}: the revisions, the batch hash and the command), and so does a
   * gate that cannot be computed (fail closed); without it (the pass before the host loads, so a
   * preseed or `autoApprove` grant admits the config-declared extensions in this start) the gate
   * is only returned, and a failure only warns.
   */
  async atStart(
    o: AtStartBootstrapOptions,
  ): Promise<(BootstrapStartGate & { granted: number }) | undefined> {
    return runBootstrapReviewAtStart(this.context(), o);
  }

  /**
   * The start gate's facts: the required revisions without a serving grant (a live `auto` grant
   * does not serve in an official image or with NODE_ENV=production).
   */
  async gate(review: BootstrapReview): Promise<BootstrapStartGate> {
    return evaluateStartGate(this.approvals, review);
  }
}
