import { Inject, Injectable, Optional } from "@nestjs/common";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { KERNEL_APP_OPTIONS, type KernelIsolationTestSeams } from "../lifecycle/tokens.js";
import type { ExtensionRevisionGrantsHost } from "./revision-grants/host.js";
import { owePendingProviderStops } from "./revision-grants/host-services.js";
import {
  hydrateGrant,
  queryGrantHistory,
  queryLiveManyGrants,
  queryLiveRow,
  queryNewestGrant,
  queryPluginGrants,
} from "./revision-grants/queries.js";
import { recordGrantReporting, replaceGrantApprovalScope } from "./revision-grants/recording.js";
import {
  promoteInstallRevision,
  readInstallRevisions,
  restoreGrantKeys,
  retireGrant,
  retireGrantForcing,
  retireGrantKeys,
  revokeGrant,
  revokeGrantKeys,
  setInstallCandidate,
} from "./revision-grants/transitions.js";
import type {
  ExecutionRealm,
  NewRevisionGrant,
  RevisionGrant,
  RevisionIdentity,
} from "./revision-grants/types.js";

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

export { EXECUTION_REALMS, type ExecutionRealm, fullAccessKey } from "./execution-realm.js";
export {
  canRestoreRevisionKeys,
  continuityProblem,
  effectiveKeys,
  effectiveRealms,
  grantHostServices,
  isLive,
  missingGrantRealms,
  purposesDigest,
} from "./revision-grants/model.js";
export {
  checkGrantRealms,
  grantCoversHostServiceLocked,
  instanceRevision,
  readLiveGrant,
} from "./revision-grants/queries.js";
export {
  type ApprovalScope,
  type ContinuationCandidate,
  type GrantAuthority,
  type GrantSource,
  type NewRevisionGrant,
  type PublisherEvidence,
  type PublisherIdentity,
  type PurposeRow,
  type RevisionGrant,
  RevisionGrantError,
  type RevisionGrantErrorCode,
  type RevisionGrantState,
  type RevisionIdentity,
} from "./revision-grants/types.js";

/**
 * The revision grants and the approved / candidate revision of each install (PG).
 *
 * A grant that stops covering a host service of its plugin owes that service's stop in the same
 * transaction (device model simplification design, planning notes: agreed with the permission
 * model line). Every state or key change of a stored generation goes through `updateGrantRow`, the
 * one writer of `extension_revision_grants` besides the insert of a new generation (which only
 * adds authority): it compares services the previous keys could have started with those the
 * new grant covers and owes the stop of those it lost, in every org. A generation
 * superseded by the next one (a scope replacement, a review replacing an automatic grant) is
 * compared once the successor is written instead, with the successor's narrowed approval scope
 * too, so a service the successor keeps is not stopped. Stops are keyed by plugin while grants are
 * per revision, so a grant change owes them only for a revision the plugin may be running
 * (the install's approved or candidate revision, one a replica serves, or any revision of a plugin
 * without an install record), and a promotion owes those the newly approved revision's grant no
 * longer covers ({@link promote}).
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

  /** Live adapter for submodules; reads dependencies lazily and routes calls through `this`. */
  private host(): ExtensionRevisionGrantsHost {
    const self = this;
    return {
      get db() {
        return self.db;
      },
      get outbox() {
        return self.outbox;
      },
      get appOptions() {
        return self.appOptions;
      },
      get: (revision) => self.get(revision),
      recordReporting: (input, internal) => self.recordReporting(input, internal),
    };
  }

  /**
   * Placement can become pending on upgrade without any grant write. Take the same install
   * row lock as promotion, then the live grant. Only one replica owes previously unmarked
   * placements. If a concurrent writer holds the install, periodic convergence checks again.
   */
  @Transactional()
  async owePendingProviderStops(revision: RevisionIdentity, generation: number): Promise<void> {
    return owePendingProviderStops(this.host(), revision, generation);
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
    return replaceGrantApprovalScope(this.host(), input, expected, actorTokenId, opts);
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
    return recordGrantReporting(this.host(), input, internal);
  }

  /** The newest generation of a revision's grant in any state, or undefined. */
  async get(revision: RevisionIdentity): Promise<RevisionGrant | undefined> {
    return queryNewestGrant(this.db, revision);
  }

  /** The live (approved or partially revoked) grant of a revision, or undefined. */
  async live(revision: RevisionIdentity): Promise<RevisionGrant | undefined> {
    const row = await queryLiveRow(this.db, revision);
    return row ? hydrateGrant(this.db, row) : undefined;
  }

  /** Live grants by exact revision, with named scopes read by generation in one batch. */
  async liveMany(revisions: readonly RevisionIdentity[]): Promise<Map<string, RevisionGrant>> {
    return queryLiveManyGrants(this.db, revisions);
  }

  /** Every generation of a revision's grant, oldest first. */
  async history(revision: RevisionIdentity): Promise<RevisionGrant[]> {
    return queryGrantHistory(this.db, revision);
  }

  /** Every grant of a plugin, newest approval first. */
  async forPlugin(plugin: string): Promise<RevisionGrant[]> {
    return queryPluginGrants(this.db, plugin);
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
    return revokeGrantKeys(this.host(), revision, keys, actor);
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
    return restoreGrantKeys(this.host(), revision, keys, actor, expected);
  }

  /** Revokes a live grant entirely. */
  @Transactional()
  async revoke(revision: RevisionIdentity, actor: string | null): Promise<RevisionGrant> {
    return revokeGrant(this.host(), revision, actor);
  }

  /**
   * Retires a live grant whose revision is superseded as a whole. Retirement is not revocation,
   * and nothing revives it automatically; a new review opens the next generation.
   */
  @Transactional()
  async retire(revision: RevisionIdentity, actor: string | null): Promise<RevisionGrant> {
    return retireGrant(this.host(), revision, actor);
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
    return retireGrantKeys(this.host(), revision, keys, actor);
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
    return retireGrantForcing(this.host(), revision, realm, forcingKey, actor);
  }

  /** The approved (with its grant generation) and candidate revision of an install. */
  async installRevisions(plugin: string): Promise<{
    approved: (RevisionIdentity & { generation: number }) | undefined;
    candidate: RevisionIdentity | undefined;
  }> {
    return readInstallRevisions(this.db, plugin);
  }

  /** Sets or clears the candidate revision of an install; a candidate needs no grant. */
  @Transactional()
  async setCandidate(plugin: string, candidate: RevisionIdentity | null): Promise<void> {
    return setInstallCandidate(this.db, plugin, candidate);
  }

  /**
   * Makes a revision the approved one of its install, under its live grant's generation (rechecked
   * under the grant's row lock). The candidate is cleared in the same statement only if it is
   * this revision, so a candidate another request set meanwhile survives.
   */
  @Transactional()
  async promote(revision: RevisionIdentity): Promise<void> {
    return promoteInstallRevision(this.host(), revision);
  }
}
