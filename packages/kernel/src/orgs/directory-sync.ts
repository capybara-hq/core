import { randomUUID } from "node:crypto";
import {
  DIRECTORY_EXTENSION_POINT,
  type Directory,
  type DirectoryMember,
  type ExternalIdentity,
} from "@capybara-hq/plugin-sdk";
import { getQueueToken } from "@nestjs/bullmq";
import { Inject, Injectable } from "@nestjs/common";
import type { Queue } from "bullmq";
import type { Redis } from "ioredis";
import { ApiError } from "../errors.js";
import { CapabilityAvailability } from "../extensions/capability-availability.js";
import { EffectiveConfigs } from "../extensions/effective-config.js";
import { enabledExtensionsByOrg } from "../extensions/enabled.js";
import { OrgExtensionConfigs } from "../extensions/org-config.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import { audit } from "../identity/audit.js";
import { ExternalIdentities } from "../identity/external.js";
import { afterCommit } from "../infra/database/after-commit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { LockService } from "../infra/lock/lock.service.js";
import { LockedCron } from "../infra/schedule/locked-cron.decorator.js";
import { KERNEL_LOGGER, REDIS } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { MAINTENANCE_QUEUE_NAME } from "../runtime/maintenance-queue.js";
import { checkDirectoryEligibility } from "./directory-sync/eligibility.js";
import { checkRemovalPreconditions, runDirectoryRemovalPhase } from "./directory-sync/removal.js";
import {
  buildInterruptedErrorCode,
  buildStateError,
  extractSecretValues,
  initialPartialCode,
  listDirectoryMembers,
  mapMemberToExternalIdentity,
  resolveSyncOutcome,
} from "./directory-sync/run-helpers.js";
import {
  DIRECTORY_SCAN_JOB,
  DIRECTORY_SYNC_DIRTY_TTL_SECONDS,
  DIRECTORY_SYNC_JOB,
  DIRECTORY_SYNC_LOCK_TTL_MS,
  DirectoryPaused,
  type DirectorySyncOpts,
  type DirectorySyncResult,
  type DirectorySyncTarget,
  type DirectorySyncTrigger,
  directorySyncDirtyKey,
  directorySyncJobId,
  directorySyncLockKey,
  type Eligible,
  eligibilityToApiError,
  KEEP_COMPLETED_SECONDS,
  KEEP_FAILED,
  type OrgDirectorySyncView,
  OrgGone,
  type SyncJobData,
  silentSkip,
} from "./directory-sync/types.js";
import {
  type DirectorySyncCounts,
  type DirectorySyncErrorCode,
  type DirectorySyncOutcome,
  DirectorySyncStates,
  redactSyncError,
} from "./directory-sync-state.js";
import { Offboarding, type OffboardResult } from "./offboarding.js";
import { OrgLock } from "./org-lock.js";

export {
  DIRECTORY_MAX_PAGES,
  DIRECTORY_PAGE_TIMEOUT_MS,
  DIRECTORY_REMOVAL_GUARD_MIN,
  DIRECTORY_REMOVAL_GUARD_RATIO,
  DIRECTORY_SCAN_JOB,
  DIRECTORY_SYNC_DIRTY_TTL_SECONDS,
  DIRECTORY_SYNC_JOB,
  DIRECTORY_SYNC_LOCK_TTL_MS,
  type DirectorySkipReason,
  type DirectorySyncAvailability,
  type DirectorySyncResult,
  type DirectorySyncTarget,
  type DirectorySyncTrigger,
  directorySyncDirtyKey,
  directorySyncJobId,
  directorySyncLockKey,
  hourBucket,
  minuteBucket,
  type OrgDirectorySyncView,
  type SyncJobData,
} from "./directory-sync/types.js";

/**
 * Directory sync (`directory@1`): synchronizes an enterprise directory into organization members.
 *
 * - The maintenance queue's hourly `directory-scan` enqueues one sync per (org, extension) whose
 *   extension provides `directory@1`, is enabled in the org and has a valid effective config there
 *   (job ids deduplicated by hour bucket, so repeated scans on several replicas run once); manual
 *   triggers and `directory_changed` enqueue syncs too. Each call gets the org's own effective
 *   config (its copy of the overridable fields, or the platform's), never another org's.
 * - One sync at a time per (org, extension): the `LockService` lock
 *   `lock:directory-sync:<org>:<plugin>`, renewed while held. A sync that finds the lock taken sets
 *   the dirty flag `capk:directory-sync-dirty:<org>:<plugin>` (1 hour) and ends; after releasing
 *   the lock the holder takes the flag with GETDEL and, if it was set, enqueues one `changed` sync
 *   (the running round may have read pages from before the change). Ruling A32: before the removal
 *   phase the holder GETs the flag (without taking it); if it is set, the round counts as
 *   incomplete and removes nobody (audit `partialReason = changed_during_sync`), leaving removals
 *   to the follow-up sync.
 *   After writing the flag, a blocked sync tries the lock once more: when the holder finished in
 *   between (and its GETDEL found no flag), this sync clears the flag and runs itself.
 * - Ruling A17: for non-manual runs, if planned removals exceed `max(5, 20% * existing directory members)`
 *   or no active members appear while directory members exist, treat the round as incomplete,
 *   remove nobody, and audit `org.directory.removal_blocked`; manual triggers are exempt.
 * - Paginated `listMembers`: active members resolve their external identity by `<plugin>:<tenant>`
 *   + externalId (no merging into existing accounts, no login, no session) and are added as
 *   `member` with `memberships.source = "directory:<plugin>"` in one short transaction per member;
 *   new identity rows record `linked_via = directory`. Members with a directory exclusion
 *   (manually removed or left, Ruling A20) are not re-added until manually re-added.
 * - Only after a full pagination with zero member failures and a pre-removal eligibility re-check
 *   (still enabled and validly configured) are inactive or missing directory-sourced members
 *   offboarded one by one (per-member transaction: org row lock -> membership row lock ->
 *   `Offboarding.offboard`). Manual/invited members (`source` null) are never removed; accounts
 *   themselves are not disabled; the last owner is skipped and counted.
 * - Ruling A28: if `Directory.configured` returns false for the org config, scan, `directory_changed`,
 *   and pre-removal re-checks skip silently; manual triggers throw 409 `directory.not_configured`.
 * - Audits `org.directory.synced` (counts and partial flag). Stale jobs for disabled plugins do nothing.
 *
 * The hourly scan is {@link DirectoryScanJob} (a `@LockedCron`); one-off syncs are jobs on the
 * maintenance queue, consumed by `MaintenanceProcessor`.
 */
@Injectable()
export class DirectorySync {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(ExtensionRegistry)
    private readonly registry: Pick<ExtensionRegistry, "list" | "current">,
    @Inject(OrgExtensionConfigs) private readonly orgConfigs: Pick<OrgExtensionConfigs, "get">,
    @Inject(EffectiveConfigs) private readonly effective: Pick<EffectiveConfigs, "get">,
    @Inject(ExternalIdentities) private readonly external: Pick<ExternalIdentities, "resolve">,
    @Inject(Offboarding)
    private readonly offboarding: Pick<Offboarding, "offboard" | "afterOffboard">,
    @Inject(OrgLock) private readonly orgLock: OrgLock,
    @Inject(getQueueToken(MAINTENANCE_QUEUE_NAME)) private readonly queue: Pick<Queue, "add">,
    @Inject(LockService) readonly lockService: LockService,
    @Inject(KERNEL_LOGGER) readonly log: KernelLogger,
    @Inject(DirectorySyncStates)
    private readonly states: Pick<DirectorySyncStates, "get" | "markStarted" | "markFinished">,
    @Inject(CapabilityAvailability) private readonly availability: CapabilityAvailability,
  ) {}

  /** A `directory-sync` job (dispatched by `MaintenanceProcessor`). */
  async runSyncJob(data: SyncJobData): Promise<void> {
    const r = await withOrgScope(data.orgId, () => this.sync(data.orgId, data.plugin, data));
    // Unconfigured directories (Ruling A28) and orgs needing configuration (spec A §6) skip silently.
    if (r.status === "skipped" && !silentSkip(r.reason)) {
      this.log.info("directory sync skipped", {
        orgId: data.orgId,
        plugin: data.plugin,
        reason: r.reason,
      });
    }
  }

  /**
   * The org exists, the extension provides a directory and is enabled in the org, and its effective
   * deployment config for the org (the platform's, or this org's copy of the overridable fields;
   * never another org's) is valid (layering spec A §6).
   */
  private eligible(orgId: string, plugin: string): Promise<Eligible> {
    return checkDirectoryEligibility(
      {
        db: this.db,
        registry: this.registry,
        orgConfigs: this.orgConfigs,
        effective: this.effective,
        availability: this.availability,
        log: this.log,
      },
      orgId,
      plugin,
    );
  }

  /** Historical runs survive the current eligibility outcome. Do not expose config or internals. */
  async read(orgId: string, plugin: string): Promise<OrgDirectorySyncView> {
    const [state, eligibility] = await Promise.all([
      this.states.get(orgId, plugin),
      this.eligible(orgId, plugin),
    ]);
    if (eligibility.ok) return { state, availability: "ready" };
    if (eligibility.reason === "paused") return { state, availability: "paused" };
    if (eligibility.reason === "needs_config" || eligibility.reason === "not_configured") {
      return { state, availability: "needs_config" };
    }
    return { state, availability: "unavailable" };
  }

  /**
   * Enqueues a `directory_changed` sync (deduplicated by minute bucket) and returns its job id.
   * Called by `ChannelInbound` on inbound `directory_changed` events. Skips silently (returns
   * undefined) when paused or unconfigured (Ruling A28); other ineligible states still enqueue
   * and are skipped at execution time.
   */
  async enqueue(
    orgId: string,
    plugin: string,
    now: Date = new Date(),
  ): Promise<string | undefined> {
    const e = await this.eligible(orgId, plugin);
    if (!e.ok && (e.reason === "paused" || silentSkip(e.reason))) return undefined;
    return this.addJob(orgId, plugin, "changed", directorySyncJobId(orgId, plugin, "changed", now));
  }

  private async addJob(
    orgId: string,
    plugin: string,
    trigger: DirectorySyncTrigger,
    jobId: string,
    requestedBy?: { accountId: string; tokenId?: string | undefined },
  ): Promise<string> {
    if (jobId.includes(":")) throw new Error("directory sync: job id must not contain ':'");
    const data: SyncJobData = {
      orgId,
      plugin,
      trigger,
      ...(requestedBy !== undefined && { requestedBy: requestedBy.accountId }),
      ...(requestedBy?.tokenId !== undefined && { requestedByToken: requestedBy.tokenId }),
    };
    await this.queue.add(DIRECTORY_SYNC_JOB, data, {
      jobId,
      // Maintenance queue jobs run once (no retry).
      attempts: 1,
      removeOnComplete: { age: KEEP_COMPLETED_SECONDS[trigger] },
      removeOnFail: KEEP_FAILED,
    });
    return jobId;
  }

  /**
   * Manual trigger by an admin: re-checks `org.members.manage` live under the org row lock, then that
   * the extension can sync (does not provide a directory -> `extension.not_found`, not enabled ->
   * `extension.not_enabled`, its state cannot be read (transient) -> 503 `directory.unavailable`, the extension says
   * the directory is not configured -> `directory.not_configured`, Ruling A28; the effective config
   * is not valid in the org -> `extension.needs_config`, layering spec A §6), and enqueues a sync
   * job with a unique id.
   */
  async request(
    orgId: string,
    plugin: string,
    actorAccountId: string,
    actorTokenId?: string,
  ): Promise<{ jobId: string }> {
    await this.authorize(orgId, actorAccountId);
    const e = await this.eligible(orgId, plugin);
    if (!e.ok) throw eligibilityToApiError(plugin, e.reason);
    const jobId = await this.addJob(
      orgId,
      plugin,
      "manual",
      directorySyncJobId(orgId, plugin, "manual"),
      { accountId: actorAccountId, tokenId: actorTokenId },
    );
    return { jobId };
  }

  @Transactional()
  private async authorize(orgId: string, actorAccountId: string): Promise<void> {
    await this.orgLock.lockAndAuthorize(orgId, actorAccountId, "org.members.manage");
  }

  /**
   * Hourly scan: enqueues one sync per eligible (org, plugin) pair (hour-bucket job id) and
   * returns the enqueued targets. Ineligible orgs are skipped; individual enqueue failures are
   * logged as warnings without stopping the scan.
   */
  async scan(now: Date = new Date()): Promise<DirectorySyncTarget[]> {
    const plugins = this.registry
      .list("directory")
      .filter((e) => e.capability === DIRECTORY_EXTENSION_POINT)
      .map((e) => e.plugin);
    if (plugins.length === 0) return [];
    // org-filter: deployment-wide discovery of enabled directories, with each target checked in its org
    const rows = await asPlatform("find the orgs with an enabled directory", () =>
      this.db
        .selectFrom(enabledExtensionsByOrg(this.db.db, plugins).as("en"))
        .select(["en.org_id", "en.plugin"])
        .orderBy("en.org_id")
        .orderBy("en.plugin")
        .execute(),
    );
    const out: DirectorySyncTarget[] = [];
    for (const r of rows) {
      const e = await withOrgScope(r.org_id, () => this.eligible(r.org_id, r.plugin));
      if (!e.ok) continue;
      try {
        const jobId = await this.addJob(
          r.org_id,
          r.plugin,
          "schedule",
          directorySyncJobId(r.org_id, r.plugin, "schedule", now),
        );
        out.push({ orgId: r.org_id, plugin: r.plugin, jobId });
      } catch (err) {
        this.log.warn("cannot enqueue directory sync", {
          orgId: r.org_id,
          plugin: r.plugin,
          err,
        });
      }
    }
    return out;
  }

  /** Runs one sync round (maintenance job handler; tests may invoke directly). */
  async sync(
    orgId: string,
    plugin: string,
    opts: DirectorySyncOpts = {},
  ): Promise<DirectorySyncResult> {
    const e = await this.eligible(orgId, plugin);
    if (!e.ok) return { status: "skipped", reason: e.reason };
    const dirtyKey = directorySyncDirtyKey(orgId, plugin);
    const lockKey = directorySyncLockKey(orgId, plugin);
    const lockOpts = { ttlMs: DIRECTORY_SYNC_LOCK_TTL_MS };
    let lease = await this.lockService.acquire(lockKey, lockOpts);
    if (!lease) {
      // The active round may have already read pages predating the change: set the dirty flag so
      // the holder enqueues a follow-up round after releasing the lock.
      await this.redis.set(dirtyKey, "1", "EX", DIRECTORY_SYNC_DIRTY_TTL_SECONDS);
      // The holder may have released the lock and taken the flag (GETDEL) between the failed
      // attempt and the write above: the flag would then wait an hour with nobody to rerun, and
      // the next sync would skip its removals. Try the lock once more after the write: if it is
      // still held, its holder takes the flag after releasing; if not, run this sync now.
      lease = await this.lockService.acquire(lockKey, lockOpts);
      if (!lease) return { status: "skipped", reason: "locked" };
      // No page has been read yet, so this run covers every change flagged so far.
      await this.redis.del(dirtyKey);
    }
    // If the lock is lost (renewal failed or expired), abort this round and stop removing members.
    const signal = lease.lost;
    try {
      // Intent first: the page shows the run from here; a crash leaves it to lapse with the lock.
      const startedAt = await this.states.markStarted(orgId, plugin, opts.trigger ?? "manual");
      return await this.run(orgId, plugin, e.directory, e.config, signal, startedAt, opts);
    } finally {
      await lease.release().catch(() => {});
      await this.rerunIfDirty(orgId, plugin, dirtyKey);
    }
  }

  /**
   * After releasing the lock, consumes the dirty flag with GETDEL (at most one replica wins) and
   * enqueues a follow-up `changed` sync with a unique id (`...-rerun-<uuid>`) so it is not
   * coalesced with a blocked `changed` job in the same minute. Failures are logged as warnings.
   */
  private async rerunIfDirty(orgId: string, plugin: string, dirtyKey: string): Promise<void> {
    try {
      if ((await this.redis.getdel(dirtyKey)) === null) return;
      const jobId = `directory-sync-${orgId}-${plugin}-rerun-${randomUUID()}`;
      await this.addJob(orgId, plugin, "changed", jobId);
    } catch (err) {
      this.log.warn("directory sync: cannot enqueue follow-up sync", { orgId, plugin, err });
    }
  }

  private async run(
    orgId: string,
    plugin: string,
    directory: Directory,
    config: unknown,
    signal: AbortSignal,
    /** This run's start as recorded: the outcome is written only while no newer run started. */
    startedAt: Date,
    opts: DirectorySyncOpts,
  ): Promise<DirectorySyncResult> {
    const source = `directory:${plugin}`;
    const counts: DirectorySyncCounts = {
      added: 0,
      removed: 0,
      skippedLastOwner: 0,
      failed: 0,
      total: 0,
    };
    const seen = new Set<string>();
    const listResult = await listDirectoryMembers({
      orgId,
      plugin,
      directory,
      config,
      signal,
      counts,
      seen,
      availability: this.availability,
      addMember: (member) => this.addMember(orgId, plugin, source, member),
      log: this.log,
    });
    const { listed, paused, lockLost, active, listFailure } = listResult;

    try {
      const trigger = opts.trigger ?? "manual";
      let partial = !listed || counts.failed > 0;
      let partialCode = initialPartialCode(lockLost, paused, listed, counts.failed);
      let removalBlocked = false;
      let partialReason: "changed_during_sync" | undefined;

      if (!partial) {
        const preCheck = await checkRemovalPreconditions({
          orgId,
          plugin,
          checkEligible: () => this.eligible(orgId, plugin),
          redis: this.redis,
          log: this.log,
        });
        if (!preCheck.ok) {
          partial = true;
          partialCode = preCheck.code;
          partialReason = preCheck.partialReason;
        }
      }

      if (!partial) {
        const removal = await runDirectoryRemovalPhase({
          db: this.db,
          orgId,
          plugin,
          source,
          trigger,
          active,
          seen,
          signal,
          counts,
          offboardOne: (accountId) => this.offboardOne(orgId, plugin, source, accountId),
          log: this.log,
        });
        if (removal.partial) partial = true;
        if (removal.partialCode !== undefined) partialCode = removal.partialCode;
        if (removal.removalBlocked) removalBlocked = true;
      }

      const outcome = resolveSyncOutcome(listed, lockLost, paused, removalBlocked, partial);
      const secrets =
        listFailure !== undefined ? extractSecretValues(this.registry, plugin, config) : [];
      await this.finish(orgId, plugin, startedAt, {
        audit: {
          ...(opts.requestedBy !== undefined && { actorAccountId: opts.requestedBy }),
          ...(opts.requestedByToken !== undefined && { actorTokenId: opts.requestedByToken }),
          detail: {
            plugin,
            trigger,
            ...counts,
            partial,
            removalBlocked,
            ...(partialReason !== undefined && { partialReason }),
          },
        },
        state: {
          outcome,
          counts: { ...counts },
          ...buildStateError(listFailure, outcome, partialCode, secrets),
        },
      });
      return {
        status: "synced",
        ...counts,
        partial,
        removalBlocked,
        ...(partialReason !== undefined && { partialReason }),
      };
    } catch (err) {
      // A throw after listing (a database error or the outcome write itself): record what is
      // known in a separate transaction, since the failed one rolled back.
      await this.recordInterrupted(orgId, plugin, startedAt, config, {
        outcome: listed || lockLost ? "partial" : "failed",
        counts: { ...counts },
        ...buildInterruptedErrorCode(listFailure, listed, signal.aborted),
        message: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  /** The run's `org.directory.synced` audit row and its recorded state, in one transaction. */
  @Transactional()
  private async finish(
    orgId: string,
    plugin: string,
    startedAt: Date,
    r: {
      audit: {
        actorAccountId?: string;
        actorTokenId?: string;
        detail: Record<string, unknown>;
      };
      state: {
        outcome: DirectorySyncOutcome;
        counts: DirectorySyncCounts;
        errorCode?: DirectorySyncErrorCode;
        error?: string;
      };
    },
  ): Promise<void> {
    await audit(this.db.db, {
      ...r.audit,
      orgId,
      action: "org.directory.synced",
      target: plugin,
    });
    await this.states.markFinished(orgId, plugin, startedAt, r.state);
  }

  /**
   * The outcome of a run that threw after its lock was taken, written on its own (never inside
   * the transaction that failed); a failure to write it is only logged.
   */
  private async recordInterrupted(
    orgId: string,
    plugin: string,
    startedAt: Date,
    config: unknown,
    r: {
      outcome: DirectorySyncOutcome;
      counts: DirectorySyncCounts;
      errorCode?: DirectorySyncErrorCode;
      message: string;
    },
  ): Promise<void> {
    try {
      await this.states.markFinished(orgId, plugin, startedAt, {
        outcome: r.outcome,
        counts: r.counts,
        ...(r.errorCode !== undefined && { errorCode: r.errorCode }),
        error: redactSyncError(r.message, extractSecretValues(this.registry, plugin, config)),
      });
    } catch (err) {
      this.log.warn("directory sync: cannot record the interrupted run", { orgId, plugin, err });
    }
  }

  /**
   * Processes one active member: resolves the external identity (no merge, no login, new identity
   * rows have `linked_via = directory`) and inserts a `member` membership with `source = directory:<plugin>`
   * unless excluded for this org/plugin (Ruling A20). Runs under the org row lock; throws {@link OrgGone}
   * if the organization was deleted mid-sync.
   */
  private async addMember(
    orgId: string,
    plugin: string,
    source: string,
    m: DirectoryMember,
  ): Promise<{ accountId: string; added: boolean }> {
    return this.addMemberIn(orgId, plugin, source, mapMemberToExternalIdentity(plugin, m));
  }

  /** One short transaction per member, under the org row lock. */
  @Transactional()
  private async addMemberIn(
    orgId: string,
    plugin: string,
    source: string,
    identity: ExternalIdentity,
  ): Promise<{ accountId: string; added: boolean }> {
    if (!(await this.orgLock.tryLock(orgId))) throw new OrgGone("organization deleted during sync");
    const { accountId } = await this.external.resolve(identity, { linkedVia: "directory" });
    const excluded = await this.db
      .selectFrom("directory_exclusions")
      .select("account_id")
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("plugin", "=", plugin)
      .executeTakeFirst();
    if (excluded) return { accountId, added: false };
    const inserted = await this.db
      .insertInto("memberships")
      .values({ org_id: orgId, account_id: accountId, role: "member", source })
      .onConflict((oc) => oc.columns(["org_id", "account_id"]).doNothing())
      .returning("account_id")
      .executeTakeFirst();
    if (inserted) {
      await audit(this.db.db, {
        orgId,
        action: "org.member.added",
        target: accountId,
        detail: { role: "member", source },
      });
    }
    return { accountId, added: inserted !== undefined };
  }

  /**
   * Offboards one departed member in an isolated transaction: acquires the org row lock then the
   * membership row lock (same lock order as `switchCurrentOrg` / member removal), verifies the
   * membership is still sourced from this directory, and delegates to `Offboarding.offboard`.
   * Returns `last_owner` on last-owner rollback, `gone` if already removed or source changed.
   */
  private async offboardOne(
    orgId: string,
    plugin: string,
    source: string,
    accountId: string,
  ): Promise<"removed" | "last_owner" | "gone" | "failed" | "paused"> {
    try {
      const result = await this.offboardIn(orgId, plugin, source, accountId);
      return result ? "removed" : "gone";
    } catch (err) {
      if (err instanceof DirectoryPaused) return "paused";
      if (err instanceof ApiError && err.code === "org.last_owner") return "last_owner";
      this.log.warn("directory sync: cannot offboard member", { orgId, plugin, accountId, err });
      return "failed";
    }
  }

  @Transactional()
  private async offboardIn(
    orgId: string,
    plugin: string,
    source: string,
    accountId: string,
  ): Promise<OffboardResult | undefined> {
    // Offboarding: the org admission lock first (`Offboarding.offboard`).
    await this.orgLock.lockForRemoval(orgId);
    if (!(await this.orgLock.tryLock(orgId))) return undefined;
    const row = await this.db
      .selectFrom("memberships")
      .select("source")
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .forUpdate()
      .executeTakeFirst();
    if (row?.source !== source) return undefined;
    if (!(await this.availability.platformAllows("directory", plugin))) throw new DirectoryPaused();
    const result = await this.offboarding.offboard(orgId, accountId, "directory");
    // Revocation markers and events follow the root commit (hints; none after a rollback).
    afterCommit(() => this.offboarding.afterOffboard(result));
    return result;
  }
}

/** The hourly directory scan ({@link DirectorySync.scan}), once per tick across replicas; a worker-role job (`WorkerModule`). */
@Injectable()
export class DirectoryScanJob {
  constructor(
    @Inject(DirectorySync) private readonly directory: Pick<DirectorySync, "scan">,
    @Inject(LockService) readonly lockService: LockService,
    @Inject(KERNEL_LOGGER) readonly log: KernelLogger,
  ) {}

  @LockedCron("0 * * * *", { name: DIRECTORY_SCAN_JOB })
  async run(): Promise<void> {
    const targets = await this.directory.scan();
    if (targets.length > 0) this.log.info("directory syncs enqueued", { count: targets.length });
  }
}
