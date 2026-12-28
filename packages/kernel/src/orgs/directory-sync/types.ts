import { randomUUID } from "node:crypto";
import type { Directory } from "@capybara-hq/plugin-sdk";
import { ApiError } from "../../errors.js";
import { DIRECTORY_PAGE_TIMEOUT_MS } from "../../extensions/isolated/codecs/directory.js";
import {
  DIRECTORY_SYNC_LOCK_TTL_MS,
  type DirectorySyncState,
  type DirectorySyncTrigger,
  directorySyncLockKey,
} from "../directory-sync-state.js";

/** The hourly scan: cron job name (no `:`). */
export const DIRECTORY_SCAN_JOB = "directory-scan";
/** The job name of one (org, extension) sync on the maintenance queue. */
export const DIRECTORY_SYNC_JOB = "directory-sync";
// The lock constants and trigger live with the state, which reads the lock too.
export { DIRECTORY_SYNC_LOCK_TTL_MS, type DirectorySyncTrigger, directorySyncLockKey };
/** Dirty flag TTL in seconds: recorded when the lock is held so the holder enqueues a follow-up run. */
export const DIRECTORY_SYNC_DIRTY_TTL_SECONDS = 3_600;
/** Dirty flag Redis key: another sync request arrived while a sync held the lock. */
export const directorySyncDirtyKey = (orgId: string, plugin: string) =>
  `capk:directory-sync-dirty:${orgId}:${plugin}`;
/**
 * Ruling A17 mass-removal guard (non-manual triggers): if planned removals exceed
 * `max(min, ratio * existing directory members)`, or no active members are listed while
 * directory members exist, treat the round as incomplete and remove nobody.
 */
export const DIRECTORY_REMOVAL_GUARD_MIN = 5;
export const DIRECTORY_REMOVAL_GUARD_RATIO = 0.2;
export { DIRECTORY_PAGE_TIMEOUT_MS };
/** Max pages per sync round: prevents a plugin from returning cursors indefinitely. */
export const DIRECTORY_MAX_PAGES = 10_000;

/** Completed job id retention in seconds: duplicate deliveries within this window are deduplicated by BullMQ. */
export const KEEP_COMPLETED_SECONDS: Record<DirectorySyncTrigger, number> = {
  schedule: 7_200,
  changed: 120,
  manual: 3_600,
};
export const KEEP_FAILED = { age: 86_400 };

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
      /** Newly added memberships. */
      added: number;
      /** Members offboarded (membership revoked). */
      removed: number;
      /** Members skipped because they are the organization's last owner. */
      skippedLastOwner: number;
      /** Members that failed processing (invalid profile, or add/offboard transaction failed). */
      failed: number;
      /** Total members returned by the directory (including inactive). */
      total: number;
      /** Incomplete pagination, member failures, or mass-removal guard triggered: add only, no removals. */
      partial: boolean;
      /** Blocked by the mass-removal guard (Ruling A17). */
      removalBlocked: boolean;
      /** A directory change arrived while this round held the lock (Ruling A32): removals deferred to follow-up run. */
      partialReason?: "changed_during_sync";
    };

/** One (org, plugin) sync enqueue target. */
export interface DirectorySyncTarget {
  orgId: string;
  plugin: string;
  jobId: string;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** UTC hour bucket, e.g. `2026102014` (no `:`). */
export function hourBucket(d: Date = new Date()): string {
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}`;
}

/** UTC minute bucket, e.g. `202610201405`. */
export function minuteBucket(d: Date = new Date()): string {
  return `${hourBucket(d)}${pad(d.getUTCMinutes())}`;
}

/**
 * Sync job id (no `:`): scheduled scans deduplicate by hour bucket (`directory-sync-<org>-<plugin>-<hour>`),
 * `directory_changed` deduplicates by minute bucket; manual triggers are unique so they are never
 * coalesced with an hourly scan.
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

/** Options accepted by `DirectorySync.sync`. */
export interface DirectorySyncOpts {
  trigger?: DirectorySyncTrigger;
  requestedBy?: string | undefined;
  requestedByToken?: string | undefined;
}

/** Skips that log nothing and enqueue nothing: Ruling A28 and an org needing configuration. */
export const silentSkip = (reason: DirectorySkipReason): boolean =>
  reason === "not_configured" || reason === "needs_config";

/** Organization was deleted mid-sync: stop this round. */
export class OrgGone extends Error {}

export class DirectoryPaused extends Error {}

/** The listing stopped for a reason the kernel names itself (page limit, cursor loop). */
export class ListingStopped extends Error {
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

export type Eligible =
  | { ok: true; directory: Directory; config: unknown }
  | { ok: false; reason: Exclude<DirectorySkipReason, "locked"> };

/** Maps an eligibility failure to the API error returned by manual sync requests. */
export function eligibilityToApiError(
  plugin: string,
  reason: Exclude<DirectorySkipReason, "locked">,
): ApiError {
  switch (reason) {
    case "plugin_unavailable":
      return new ApiError(
        "extension.not_found",
        `Extension ${plugin} does not provide a directory`,
      );
    case "org_not_found":
      return new ApiError("org.not_found", "Organization not found");
    case "not_enabled":
      return new ApiError(
        "extension.not_enabled",
        `Extension ${plugin} is not enabled for this organization`,
      );
    case "paused":
      return new ApiError(
        "directory.paused",
        `The platform has paused directory sync for ${plugin}`,
      );
    case "state_unreadable":
      return new ApiError(
        "directory.unavailable",
        `Cannot read the state of extension ${plugin} for this organization right now; try again`,
      );
    case "not_configured":
      return new ApiError(
        "directory.not_configured",
        `The directory of extension ${plugin} is not configured for this organization`,
      );
    case "needs_config":
      return new ApiError(
        "extension.needs_config",
        `Extension ${plugin} needs configuration in this organization`,
      );
  }
}
