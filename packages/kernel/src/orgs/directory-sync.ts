import { createHash, randomUUID } from "node:crypto";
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
import type { z } from "zod";
import { secretValues as secretConfigValues, secretScalars } from "../config/fields.js";
import { ApiError } from "../errors.js";
import { CapabilityAvailability } from "../extensions/capability-availability.js";
import { EffectiveConfigs } from "../extensions/effective-config.js";
import { enabledExtensionsByOrg } from "../extensions/enabled.js";
import { DIRECTORY_PAGE_TIMEOUT_MS } from "../extensions/isolated/codecs/directory.js";
import type { ProviderConfigured } from "../extensions/isolated/codecs/provider-config.js";
import { isolatedCallBudget } from "../extensions/isolated/cold-start.js";
import { IsolatedRpcError } from "../extensions/isolated/rpc-frame.js";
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
import {
  DIRECTORY_SYNC_LOCK_TTL_MS,
  type DirectorySyncCounts,
  type DirectorySyncErrorCode,
  type DirectorySyncOutcome,
  type DirectorySyncState,
  DirectorySyncStates,
  type DirectorySyncTrigger,
  directorySyncLockKey,
  redactSyncError,
} from "./directory-sync-state.js";
import { Offboarding, type OffboardResult } from "./offboarding.js";
import { OrgLock } from "./org-lock.js";

/** The hourly scan: cron job name (no `:`). */
export const DIRECTORY_SCAN_JOB = "directory-scan";
/** The job name of one (org, extension) sync on the maintenance queue. */
export const DIRECTORY_SYNC_JOB = "directory-sync";
// the lock constants and the trigger live with the state, which reads the lock too
export { DIRECTORY_SYNC_LOCK_TTL_MS, type DirectorySyncTrigger, directorySyncLockKey };
/** 脏标记的保留时长（秒）：锁被占时记下，持有者跑完后取走并补一轮。 */
export const DIRECTORY_SYNC_DIRTY_TTL_SECONDS = 3_600;
/** 脏标记（Redis 键）：同步进行中又有同步请求被锁挡掉。 */
export const directorySyncDirtyKey = (orgId: string, plugin: string) =>
  `capk:directory-sync-dirty:${orgId}:${plugin}`;
/**
 * Ruling A17 大批移除保护（非手动触发）：计划移除数超过 `max(下限, 比例 × 现有通讯录成员数)`，
 * 或列表里一个在职成员都没有而已有通讯录成员时，本轮当作不完整、不移除任何人。
 */
export const DIRECTORY_REMOVAL_GUARD_MIN = 5;
export const DIRECTORY_REMOVAL_GUARD_RATIO = 0.2;
export { DIRECTORY_PAGE_TIMEOUT_MS };
/** 一轮同步最多翻的页数：防止插件反复返回游标让任务无限长（超出按中途失败处理）。 */
export const DIRECTORY_MAX_PAGES = 10_000;

/** 完成的 job id 保留时长（秒）：保留期内同一 id 的重复投递被 BullMQ 去重。 */
const KEEP_COMPLETED_SECONDS: Record<DirectorySyncTrigger, number> = {
  schedule: 7_200,
  changed: 120,
  manual: 3_600,
};
const KEEP_FAILED = { age: 86_400 };

/**
 * Why a sync does not run: a stale job (the extension is unloaded or no longer enabled), the org was
 * deleted, another sync holds the lock. `state_unreadable`: whether the extension is enabled in the
 * org, or its effective config, could not be read (a transient failure such as a database error;
 * a manual sync answers 503 `directory.unavailable`). `not_configured`: the extension's
 * `Directory.configured` says the org's config does not set up the directory (Ruling A28, skipped
 * silently). `needs_config`: the extension's effective deployment config for the org is not valid
 * (layering spec A §6): skipped silently like `not_configured`; the org admin sees the extension as
 * needing configuration.
 */
export type DirectorySkipReason =
  | "plugin_unavailable"
  | "org_not_found"
  | "not_enabled"
  | "paused"
  | "state_unreadable"
  | "not_configured"
  | "needs_config"
  | "locked";

export type DirectorySyncResult =
  | { status: "skipped"; reason: DirectorySkipReason }
  | {
      status: "synced";
      /** 新加入的成员关系数。 */
      added: number;
      /** 离职处理（撤销成员关系）的人数。 */
      removed: number;
      /** 是该组织最后一个 owner、因而跳过的人数。 */
      skippedLastOwner: number;
      /** 处理失败的成员数（资料不合规、加入或离职事务失败）。 */
      failed: number;
      /** 通讯录返回的成员总数（含离职的）。 */
      total: number;
      /** 分页没有完整走完、有成员处理失败或被大批移除保护拦下：只加人，不移除任何人。 */
      partial: boolean;
      /** 被大批移除保护（Ruling A17）拦下。 */
      removalBlocked: boolean;
      /** 本轮持锁期间来过通讯录变更（Ruling A32）：不移除，由随后的补跑移除。 */
      partialReason?: "changed_during_sync";
    };

/** 一个 (组织, 插件) 投递目标。 */
export interface DirectorySyncTarget {
  orgId: string;
  plugin: string;
  jobId: string;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** UTC 小时桶，如 `2026102014`（不含 `:`）。 */
export function hourBucket(d: Date = new Date()): string {
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}`;
}

/** UTC 分钟桶，如 `202610201405`。 */
export function minuteBucket(d: Date = new Date()): string {
  return `${hourBucket(d)}${pad(d.getUTCMinutes())}`;
}

/**
 * 同步任务的 job id（不含 `:`）：扫描按小时桶（`directory-sync-<org>-<plugin>-<小时桶>`）、
 * `directory_changed` 按分钟桶去重；手动触发每次唯一，不会被同一小时的扫描任务吞掉。
 */
export function directorySyncJobId(
  orgId: string,
  plugin: string,
  trigger: DirectorySyncTrigger,
  now: Date = new Date(),
): string {
  const base = `directory-sync-${orgId}-${plugin}`;
  switch (trigger) {
    case "schedule":
      return `${base}-${hourBucket(now)}`;
    case "changed":
      return `${base}-changed-${minuteBucket(now)}`;
    case "manual":
      return `${base}-manual-${randomUUID()}`;
  }
}

/** The data of a `directory-sync` job. */
export interface SyncJobData {
  orgId: string;
  plugin: string;
  trigger: DirectorySyncTrigger;
  requestedBy?: string;
  requestedByToken?: string;
}

/** Skips that log nothing and enqueue nothing: Ruling A28 and an org needing configuration. */
const silentSkip = (reason: DirectorySkipReason): boolean =>
  reason === "not_configured" || reason === "needs_config";

/** 组织已删除（同步途中）：停止本轮。 */
class OrgGone extends Error {}

class DirectoryPaused extends Error {}

/** The listing stopped for a reason the kernel names itself (page limit, cursor loop). */
class ListingStopped extends Error {
  constructor(
    readonly code: "page_limit" | "cursor_loop",
    message: string,
  ) {
    super(message);
  }
}

/** Whether this org may initiate sync on the serving replica. */
export type DirectorySyncAvailability = "ready" | "paused" | "needs_config" | "unavailable";

export interface OrgDirectorySyncView {
  state: DirectorySyncState | null;
  availability: DirectorySyncAvailability;
}

type Eligible =
  | { ok: true; directory: Directory; config: unknown }
  | { ok: false; reason: Exclude<DirectorySkipReason, "locked"> };

/**
 * 通讯录同步（`directory@1`）：把企业通讯录同步为组织成员。框架无关。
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
 * - Ruling A17：非手动触发的一轮，计划移除数超过 `max(5, 20% × 现有通讯录成员数)`，或列表里没有在职成员而已有
 *   通讯录成员时，当作不完整、不移除任何人，审计 `org.directory.removal_blocked`；手动触发不受此限。
 * - 分页 `listMembers`：在职成员按 `<插件>:<租户>` + externalId 解析外部身份（不合并既有账号、不登录、不建会话），
 *   不是成员就加入（角色 member，`memberships.source = "directory:<插件>"`），每人一个短事务；新身份行记
 *   `linked_via = directory`。被管理员手动移出（或本人离开）而记下通讯录排除的人不加回（Ruling A20），
 *   直到有人手动重新加入。
 * - **整轮分页成功走完、且没有成员处理失败**、并且移除前再次复核插件仍可同步（仍启用、配置仍有效；中途被停用或
 *   配置变得无效则本轮按不完整处理）之后，才对「离职（active = false）或不再出现、且 source 为该通讯录」的
 *   成员逐个走离职处理（每人一个事务：组织行锁 → 成员关系行锁 → `Offboarding.offboard`）；中途失败只加人不删人。
 *   手动 / 邀请加入的成员（source 为空）永远不被同步移除；账号本身不停用。最后一个 owner 跳过并计数。
 * - Ruling A28：插件实现了 `Directory.configured` 且对该组织配置返回 false（通讯录未配置，组织只用插件的别的
 *   能力）时，扫描、`directory_changed` 与执行时的复核都静默跳过（不投递、不审计、不记警告），手动触发 409
 *   `directory.not_configured`。
 * - 审计 `org.directory.synced`（计数、是否不完整）。任务执行时再核对插件与配置：已停用的插件的陈旧任务什么都不做。
 *
 * The hourly scan is {@link DirectoryScanJob} (a `@LockedCron`); one-off syncs are jobs on the maintenance queue (same name and
 * job ids as before), consumed by `MaintenanceProcessor`.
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
    // 通讯录未配置（Ruling A28）and an org needing configuration (spec A §6) are skipped silently
    if (r.status === "skipped" && !silentSkip(r.reason)) {
      this.log.info("directory sync skipped", {
        orgId: data.orgId,
        plugin: data.plugin,
        reason: r.reason,
      });
    }
  }

  /** 插件提供的 `directory@1`；未加载或不提供时 undefined。 */
  private provider(plugin: string): Directory | undefined {
    return this.registry
      .list("directory")
      .find((e) => e.plugin === plugin && e.capability === DIRECTORY_EXTENSION_POINT)?.impl as
      | Directory
      | undefined;
  }

  /**
   * The org exists, the extension provides a directory and is enabled in the org, and its effective
   * deployment config for the org (the platform's, or this org's copy of the overridable fields;
   * never another org's) is valid (layering spec A §6).
   */
  private async eligible(orgId: string, plugin: string): Promise<Eligible> {
    const directory = this.provider(plugin);
    if (!directory) return { ok: false, reason: "plugin_unavailable" };
    const org = await this.db
      .selectFrom("orgs")
      .select("id")
      .where("id", "=", orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (!org) return { ok: false, reason: "org_not_found" };
    let cfg: { enabled: boolean } | undefined;
    try {
      cfg = await this.orgConfigs.get(orgId, plugin);
    } catch (err) {
      this.log.warn("directory sync: cannot read whether the extension is enabled", {
        orgId,
        plugin,
        err,
      });
      return { ok: false, reason: "state_unreadable" };
    }
    if (!cfg?.enabled) return { ok: false, reason: "not_enabled" };
    let effective: Awaited<ReturnType<EffectiveConfigs["get"]>>;
    try {
      if (!(await this.availability.platformAllows("directory", plugin))) {
        return { ok: false, reason: "paused" };
      }
      effective = await this.effective.get(orgId, plugin);
    } catch (err) {
      this.log.warn("directory sync: cannot read provider availability or config", {
        orgId,
        plugin,
        err,
      });
      return { ok: false, reason: "state_unreadable" };
    }
    if (!effective.ok) return { ok: false, reason: "needs_config" };
    // Ruling A28：插件说通讯录没配好（组织只用它的别的能力）→ 不同步；插件实现出错按未配置处理
    if (directory.configured !== undefined) {
      let configured = false;
      try {
        configured =
          (await (directory.configured as ProviderConfigured).call(
            directory,
            effective.config,
            undefined,
            orgId,
          )) === true;
      } catch {
        configured = false;
      }
      if (!configured) return { ok: false, reason: "not_configured" };
    }
    return { ok: true, directory, config: effective.config };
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
   * 投递一次 `directory_changed` 同步（按分钟桶去重）；返回 job id。入站 `directory_changed` 经
   * `ChannelInbound`（`directory_changed`）调用这里。通讯录未配置（`Directory.configured` 返回 false，Ruling A28）时
   * 静默不投递，返回 undefined；其他不可同步的情况照常投递，由任务执行时跳过。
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
      // the maintenance queue's jobs run once (no retry), as before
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
    if (!e.ok) {
      switch (e.reason) {
        case "plugin_unavailable":
          throw new ApiError(
            "extension.not_found",
            `Extension ${plugin} does not provide a directory`,
          );
        case "org_not_found":
          throw new ApiError("org.not_found", "Organization not found");
        case "not_enabled":
          throw new ApiError(
            "extension.not_enabled",
            `Extension ${plugin} is not enabled for this organization`,
          );
        case "paused":
          throw new ApiError(
            "directory.paused",
            `The platform has paused directory sync for ${plugin}`,
          );
        case "state_unreadable":
          throw new ApiError(
            "directory.unavailable",
            `Cannot read the state of extension ${plugin} for this organization right now; try again`,
          );
        case "not_configured":
          throw new ApiError(
            "directory.not_configured",
            `The directory of extension ${plugin} is not configured for this organization`,
          );
        case "needs_config":
          throw new ApiError(
            "extension.needs_config",
            `Extension ${plugin} needs configuration in this organization`,
          );
      }
    }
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
   * 每小时扫描：给每个可同步的 (组织, 插件) 投递一次同步（job id 按小时桶），返回投递的目标。
   * 已存配置不再满足 schema 的跳过（记 warn）；单个投递失败记 warn、继续其他目标。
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

  /** 执行一轮同步（维护任务的处理函数；测试可直接调用）。 */
  async sync(
    orgId: string,
    plugin: string,
    opts: {
      trigger?: DirectorySyncTrigger;
      requestedBy?: string | undefined;
      requestedByToken?: string | undefined;
    } = {},
  ): Promise<DirectorySyncResult> {
    const e = await this.eligible(orgId, plugin);
    if (!e.ok) return { status: "skipped", reason: e.reason };
    const dirtyKey = directorySyncDirtyKey(orgId, plugin);
    const lockKey = directorySyncLockKey(orgId, plugin);
    const lockOpts = { ttlMs: DIRECTORY_SYNC_LOCK_TTL_MS };
    let lease = await this.lockService.acquire(lockKey, lockOpts);
    if (!lease) {
      // 在跑的那一轮可能已经读过变化之前的页：记下脏标记，由持有者跑完后补一轮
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
    // 锁丢了（续租失败、过期后被他人取得）：停止本轮，不再移除任何人
    const signal = lease.lost;
    try {
      // intent first: the page shows the run from here; a crash leaves it to lapse with the lock
      const startedAt = await this.states.markStarted(orgId, plugin, opts.trigger ?? "manual");
      return await this.run(orgId, plugin, e.directory, e.config, signal, startedAt, opts);
    } finally {
      await lease.release().catch(() => {});
      await this.rerunIfDirty(orgId, plugin, dirtyKey);
    }
  }

  /**
   * 释放锁之后取走脏标记（GETDEL，只有一个副本取得到）；有标记就投递一次 changed 同步。
   * job id 每次唯一（`…-rerun-<uuid>`）：不能被刚刚被挡掉的同一分钟的 changed 任务 id 吞掉。失败只记 warn。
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
    opts: {
      trigger?: DirectorySyncTrigger;
      requestedBy?: string | undefined;
      requestedByToken?: string | undefined;
    },
  ): Promise<DirectorySyncResult> {
    const source = `directory:${plugin}`;
    const counts = { added: 0, removed: 0, skippedLastOwner: 0, failed: 0, total: 0 };
    /** 本轮仍在职的账号（只在本次任务内使用）。 */
    const seen = new Set<string>();
    /** 列表里在职（active = true）的成员数（含处理失败的）。 */
    let active = 0;
    let listed = false;
    let paused = false;
    /** Why the listing stopped, and the extension's message (redacted before it is stored). */
    let listFailure: { code: DirectorySyncErrorCode; message: string } | undefined;
    /** The run lost its lock while listing: partial (Ruling A17 removals skipped), not a failure. */
    let lockLost = false;
    let pageTimeout: AbortSignal | undefined;
    try {
      let cursor: string | undefined;
      // Store one fixed-size digest per page, bounded by DIRECTORY_MAX_PAGES.
      const seenCursors = new Set<string>();
      for (let page = 0; ; page++) {
        if (page >= DIRECTORY_MAX_PAGES) {
          throw new ListingStopped(
            "page_limit",
            `directory returned more than ${DIRECTORY_MAX_PAGES} pages`,
          );
        }
        signal.throwIfAborted();
        // an isolated directory's first page may wait for its lane to start
        pageTimeout = AbortSignal.timeout(isolatedCallBudget(directory, DIRECTORY_PAGE_TIMEOUT_MS));
        // abort-any(rare): once per directory page during a sync
        const r = await directory.listMembers({
          config,
          orgId,
          ...(cursor !== undefined && { cursor }),
          signal: AbortSignal.any([signal, pageTimeout]),
        });
        signal.throwIfAborted();
        if (!(await this.availability.platformAllows("directory", plugin))) {
          throw new DirectoryPaused();
        }
        if (!Array.isArray(r?.members)) throw new Error("directory returned no members array");
        for (const m of r.members) {
          counts.total++;
          if (typeof m?.active !== "boolean")
            throw new Error("directory returned an invalid member");
          // Process departures after a complete scan and only for this directory's memberships.
          if (!m.active) continue;
          active++;
          try {
            const { accountId, added } = await this.addMember(orgId, plugin, source, m);
            seen.add(accountId);
            if (added) counts.added++;
          } catch (err) {
            if (err instanceof OrgGone) throw err;
            counts.failed++;
            this.log.warn("directory sync: cannot add member", { orgId, plugin, err });
          }
        }
        const next = r.next;
        if (next === undefined || next === "") break;
        if (typeof next !== "string") throw new Error("directory returned an invalid cursor");
        const digest = createHash("sha256").update(next, "utf16le").digest("base64");
        if (seenCursors.has(digest)) {
          throw new ListingStopped("cursor_loop", "directory returned a repeated cursor");
        }
        seenCursors.add(digest);
        cursor = next;
      }
      listed = true;
    } catch (err) {
      if (err instanceof DirectoryPaused) paused = true;
      else if (signal.aborted) lockLost = true;
      else {
        this.log.warn("directory sync stopped before listing all members", { orgId, plugin, err });
        listFailure = {
          code:
            err instanceof ListingStopped
              ? err.code
              : (pageTimeout?.aborted === true ||
                    (err instanceof IsolatedRpcError && err.code === "deadline")) &&
                  !signal.aborted
                ? "timeout"
                : "list_failed",
          message: err instanceof Error ? err.message : String(err),
        };
      }
    }

    try {
      const trigger = opts.trigger ?? "manual";
      let partial = !listed || counts.failed > 0;
      /** Why a listed round is partial (the stored error code). */
      let partialCode: DirectorySyncErrorCode | undefined = lockLost
        ? "lock_lost"
        : paused
          ? "no_longer_eligible"
          : listed && counts.failed > 0
            ? "member_failures"
            : undefined;
      let removalBlocked = false;
      if (!partial) {
        // Re-check before removals: the plugin may have been switched off or the org's config may
        // have become invalid during the run; the list is no longer trusted, so nobody is removed
        const still = await this.eligible(orgId, plugin);
        if (!still.ok) {
          partial = true;
          partialCode = "no_longer_eligible";
          // The directory config was cleared during the run (Ruling A28): still no removals, no warning
          if (!silentSkip(still.reason)) {
            this.log.warn("directory sync: plugin no longer eligible before removals", {
              orgId,
              plugin,
              reason: still.reason,
            });
          }
        }
      }
      // Ruling A32: a change arrived while this run held the lock (another job found the lock taken
      // and set the dirty flag). Pages already read may predate it, so the list is not trusted and
      // this run removes nobody; at the end rerunIfDirty takes the flag and runs again, and that run
      // removes. Only GET here: taking the flag is rerunIfDirty's.
      let partialReason: "changed_during_sync" | undefined;
      if (!partial) {
        let dirty: string | null;
        try {
          dirty = await this.redis.get(directorySyncDirtyKey(orgId, plugin));
        } catch (err) {
          this.log.warn("directory sync: cannot read the dirty flag; skipping removals", {
            orgId,
            plugin,
            err,
          });
          dirty = "1";
        }
        if (dirty !== null) {
          partial = true;
          partialReason = "changed_during_sync";
          partialCode = "changed_during_sync";
        }
      }
      if (!partial) {
        const existing = await this.db
          .selectFrom("memberships")
          .select("account_id")
          .where("org_id", "=", orgId)
          .where("source", "=", source)
          .orderBy("account_id")
          .execute();
        const planned = existing.filter((c) => !seen.has(c.account_id));
        // Ruling A17: a run not started by hand that would remove too many people (or a directory
        // suddenly without any active person) most likely hit a plugin or platform error: remove none
        const threshold = Math.max(
          DIRECTORY_REMOVAL_GUARD_MIN,
          Math.floor(DIRECTORY_REMOVAL_GUARD_RATIO * existing.length),
        );
        if (
          trigger !== "manual" &&
          (planned.length > threshold || (active === 0 && existing.length > 0))
        ) {
          partial = true;
          removalBlocked = true;
          this.log.warn("directory sync: mass removal blocked", {
            orgId,
            plugin,
            planned: planned.length,
            existing: existing.length,
          });
          await audit(this.db.db, {
            orgId,
            action: "org.directory.removal_blocked",
            target: plugin,
            detail: {
              plugin,
              trigger,
              planned: planned.length,
              existing: existing.length,
              active,
              threshold,
            },
          });
        }
        for (const c of removalBlocked ? [] : planned) {
          if (signal.aborted) {
            // the lock lapsed: another run may hold it now, so this one stops removing
            partial = true;
            partialCode = "lock_lost";
            break;
          }
          const outcome = await this.offboardOne(orgId, plugin, source, c.account_id);
          if (outcome === "paused") {
            partial = true;
            partialCode = "no_longer_eligible";
            break;
          }
          if (outcome === "removed") counts.removed++;
          else if (outcome === "last_owner") counts.skippedLastOwner++;
          else if (outcome === "failed") counts.failed++;
        }
      }

      const outcome: DirectorySyncOutcome = !listed
        ? lockLost || paused
          ? "partial"
          : "failed"
        : removalBlocked
          ? "removal_blocked"
          : partial
            ? "partial"
            : "synced";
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
          ...(listFailure !== undefined
            ? {
                errorCode: listFailure.code,
                error: redactSyncError(listFailure.message, this.secretValues(plugin, config)),
              }
            : outcome === "partial" && partialCode !== undefined
              ? { errorCode: partialCode }
              : {}),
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
      // a throw after the listing (a database error, the outcome write itself): record what is
      // known in a separate transaction, since the failed one rolled back
      await this.recordInterrupted(orgId, plugin, startedAt, config, {
        outcome: listed || lockLost ? "partial" : "failed",
        counts: { ...counts },
        ...(listFailure !== undefined && !listed
          ? { errorCode: listFailure.code }
          : signal.aborted && { errorCode: "lock_lost" as const }),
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
        error: redactSyncError(r.message, this.secretValues(plugin, config)),
      });
    } catch (err) {
      this.log.warn("directory sync: cannot record the interrupted run", { orgId, plugin, err });
    }
  }

  /**
   * The secret values a stored error message masks, since an extension may echo a token in its
   * error: those of the config the run used (the org's effective config) and those of the
   * platform's running deployment config (an org with its own copy runs without the platform's
   * overridable secrets, which the extension still holds in `ctx.config`).
   */
  private secretValues(plugin: string, config: unknown): string[] {
    const inst = this.registry.current(plugin);
    const schema = inst?.manifest.config?.deployment as z.ZodTypeAny | undefined;
    const configs = [config, inst?.config];
    if (schema === undefined) return [];
    try {
      return configs.flatMap((c) => secretConfigValues(schema, c));
    } catch {
      // a schema the walk cannot read: mask every scalar of both configs instead
      return configs.flatMap((c) => secretScalars(c));
    }
  }

  /**
   * 一个在职成员：解析外部身份（不合并、不登录，新身份行 `linked_via = directory`），不是成员就以 member 加入
   * （source = 本通讯录）；此人在该组织有本通讯录的排除（被手动移出 / 本人离开过）时不加入。
   * 组织行锁内完成（与移出成员同一把锁、与移出时写排除串行），组织已删除 → {@link OrgGone}。
   */
  private async addMember(
    orgId: string,
    plugin: string,
    source: string,
    m: DirectoryMember,
  ): Promise<{ accountId: string; added: boolean }> {
    const tenantId = typeof m.tenantId === "string" ? m.tenantId : "";
    const identity: ExternalIdentity = {
      source: `${plugin}:${tenantId}`,
      externalId: m.externalId,
      tenantId,
      ...(typeof m.email === "string" && { email: m.email }),
      emailVerified: m.emailVerified === true,
      displayName: m.displayName,
    };
    return this.addMemberIn(orgId, plugin, source, identity);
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
   * 一个离职者：独立事务内先锁组织行、再锁其成员关系行（与 `switchCurrentOrg` / 移出成员同一顺序），
   * 确认仍是本通讯录加入的，再走 `Offboarding.offboard`（吊销会话与令牌、删个人凭据、转交 agent 都在这个事务里）。
   * 最后一个 owner → 回滚并返回 `last_owner`；期间已被移除或不再是本通讯录加入的 → `gone`。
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
    // offboarding: the org admission lock first (`Offboarding.offboard`)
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
    // the revocation markers and events follow the root commit (hints; none after a rollback)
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
