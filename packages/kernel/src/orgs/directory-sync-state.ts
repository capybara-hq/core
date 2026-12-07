import { Inject, Injectable } from "@nestjs/common";
import type { Redis } from "ioredis";
import { sql } from "kysely";
import type { DirectorySyncCountsJson } from "../db/kernel-schema.js";
import { CapabilityAvailability } from "../extensions/capability-availability.js";
import { enabledExtensionsByOrg } from "../extensions/enabled.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { prefixed } from "../infra/lock/lock.service.js";
import { REDIS } from "../infra/tokens.js";
import { decodeDirectoryOrgCursor, encodeDirectoryOrgCursor } from "./directory-sync.schemas.js";

/** The run lock's TTL (renewed while held); a crashed holder's lock expires within it. */
export const DIRECTORY_SYNC_LOCK_TTL_MS = 30_000;
/** The `LockService` key of one (org, extension) sync: one sync at a time. */
export const directorySyncLockKey = (orgId: string, plugin: string) =>
  `directory-sync:${orgId}:${plugin}`;

/** What started a sync: the hourly scan, an inbound `directory_changed` hint, an admin. */
export type DirectorySyncTrigger = "schedule" | "changed" | "manual";

/**
 * How a run ended: every member listed and processed (`synced`); listed but not complete enough to
 * remove anyone (`partial`: member failures, a change during the run, the extension no longer
 * eligible, the lock lost before the removals); stopped by the mass-removal guard
 * (`removal_blocked`, Ruling A17); the listing did not finish (`failed`).
 */
export type DirectorySyncOutcome = "synced" | "partial" | "removal_blocked" | "failed";

/** The kernel's word for why a run was `failed` or `partial`. */
export type DirectorySyncErrorCode =
  | "list_failed"
  | "page_limit"
  | "cursor_loop"
  | "timeout"
  | "member_failures"
  | "changed_during_sync"
  | "no_longer_eligible"
  | "lock_lost";

export type DirectorySyncCounts = DirectorySyncCountsJson;

/** The directory sync state of one (org, extension), as the org's page reads it. */
export interface DirectorySyncState {
  orgId: string;
  plugin: string;
  /** When the current run took its lock; null when no run is recorded as running. */
  runningSince: string | null;
  /** A run holds the lock now (a crashed run's stale `runningSince` reads as false). */
  running: boolean;
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
  lastTrigger: DirectorySyncTrigger | null;
  lastOutcome: DirectorySyncOutcome | null;
  lastCounts: DirectorySyncCounts | null;
  lastErrorCode: DirectorySyncErrorCode | null;
  /** The extension's message, truncated, with the org's secret config values masked. */
  lastError: string | null;
  /** The end of the last `synced` run. */
  lastSuccessAt: string | null;
  /** `failed` runs in a row (0 after any other outcome). */
  consecutiveFailures: number;
  /** The org's members this directory added (live count). */
  people: number;
}

/** One org of the platform's directory list of an extension. */
export interface DirectorySyncOrgRow {
  orgId: string;
  orgName: string;
  /** Whether the org follows the platform's config or keeps its own copy (since when). */
  config: { kind: "platform" } | { kind: "own"; since: string };
  people: number;
  lastFinishedAt: string | null;
  lastOutcome: DirectorySyncOutcome | null;
  lastErrorCode: DirectorySyncErrorCode | null;
  lastError: string | null;
}

/** The outcomes the platform list's `attention` filter keeps. */
export const ATTENTION_OUTCOMES: readonly DirectorySyncOutcome[] = [
  "failed",
  "partial",
  "removal_blocked",
];

/** Rows per page of the platform list. */
export const DIRECTORY_ORG_PAGE_SIZE = 50;

/** Characters of a stored error message. */
export const SYNC_ERROR_MAX_CHARS = 500;

/** Secret values shorter than this are not masked (they would mask ordinary words). */
const MIN_SECRET_CHARS = 4;

/**
 * An extension's error message as stored: every secret value replaced by `***` (longest first, so
 * a secret that contains another is masked whole), then truncated to {@link SYNC_ERROR_MAX_CHARS}
 * characters. Masking runs before truncation so a cut can never leave half a secret.
 */
export function redactSyncError(message: string, secrets: readonly string[]): string {
  let out = message;
  const values = [...new Set(secrets.filter((s) => s.length >= MIN_SECRET_CHARS))].sort(
    (a, b) => b.length - a.length,
  );
  for (const s of values) out = out.split(s).join("***");
  return out.length > SYNC_ERROR_MAX_CHARS ? `${out.slice(0, SYNC_ERROR_MAX_CHARS - 1)}…` : out;
}

const iso = (v: Date | string | null): string | null =>
  v === null ? null : new Date(v).toISOString();

/**
 * Directory sync state per (org, directory extension) (`capybara.directory_sync_state`, RLS):
 * `DirectorySync` marks a run started when it takes the lock and records the outcome in the
 * transaction of its `org.directory.synced` audit row; the org's page and the platform list read
 * it. No process state: a crashed run leaves `running_since`, which reads as not running once the
 * run lock is gone.
 */
@Injectable()
export class DirectorySyncStates {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(REDIS) private readonly redis: Pick<Redis, "exists">,
    @Inject(CapabilityAvailability)
    private readonly availability: Pick<CapabilityAvailability, "listPlatform">,
  ) {}

  /**
   * A run took the lock (intent first: visible as running until it ends or the lock lapses).
   * Returns the recorded start, which the run passes to {@link markFinished}.
   */
  @Transactional()
  async markStarted(
    orgId: string,
    plugin: string,
    trigger: DirectorySyncTrigger,
    now: Date = new Date(),
  ): Promise<Date> {
    await this.db
      .insertInto("directory_sync_state")
      .values({
        org_id: orgId,
        plugin,
        running_since: now,
        last_started_at: now,
        last_trigger: trigger,
      })
      .onConflict((oc) =>
        oc.columns(["org_id", "plugin"]).doUpdateSet({
          running_since: now,
          last_started_at: now,
          last_trigger: trigger,
        }),
      )
      .execute();
    return now;
  }

  /**
   * A run ended: its outcome, counts and (for `failed` / `partial`) the reason. Joins the caller's
   * transaction, the one that writes the run's `org.directory.synced` audit row. `error` must
   * already be redacted ({@link redactSyncError}); it is truncated again here as a guard.
   * Written only while the row's start is still `startedAt`: a run that lost its lock never
   * overwrites the state of a newer run that took it since. Returns whether it was written.
   */
  @Transactional()
  async markFinished(
    orgId: string,
    plugin: string,
    startedAt: Date,
    result: {
      outcome: DirectorySyncOutcome;
      counts: DirectorySyncCounts;
      errorCode?: DirectorySyncErrorCode | undefined;
      error?: string | undefined;
    },
    now: Date = new Date(),
  ): Promise<boolean> {
    const failed = result.outcome === "failed";
    const success = result.outcome === "synced";
    const error = result.error === undefined ? null : redactSyncError(result.error, []);
    const counts = JSON.stringify(result.counts);
    const r = await this.db
      .insertInto("directory_sync_state")
      .values({
        org_id: orgId,
        plugin,
        running_since: null,
        last_started_at: startedAt,
        last_finished_at: now,
        last_outcome: result.outcome,
        last_counts: counts,
        last_error_code: result.errorCode ?? null,
        last_error: error,
        last_success_at: success ? now : null,
        consecutive_failures: failed ? 1 : 0,
      })
      .onConflict((oc) =>
        oc
          .columns(["org_id", "plugin"])
          .doUpdateSet((eb) => ({
            running_since: null,
            last_finished_at: now,
            last_outcome: result.outcome,
            last_counts: counts,
            last_error_code: result.errorCode ?? null,
            last_error: error,
            ...(success && { last_success_at: now }),
            consecutive_failures: failed
              ? sql<number>`${eb.ref("directory_sync_state.consecutive_failures")} + 1`
              : 0,
          }))
          .where("directory_sync_state.last_started_at", "=", startedAt),
      )
      .executeTakeFirst();
    return Number(r.numInsertedOrUpdatedRows ?? 0) > 0;
  }

  /**
   * The org's state for `plugin`, or null when no run was ever recorded. Runs under the caller's
   * org scope. `running`: `runningSince` is set and either younger than the lock TTL or the run
   * lock is still held (a long run renews it); a crashed run's row reads as not running once its
   * lock lapsed.
   */
  async get(
    orgId: string,
    plugin: string,
    now: Date = new Date(),
  ): Promise<DirectorySyncState | null> {
    const row = await this.db
      .selectFrom("directory_sync_state")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("plugin", "=", plugin)
      .executeTakeFirst();
    if (!row) return null;
    const people = await this.db
      .selectFrom("memberships")
      .select((eb) => eb.fn.countAll<string>().as("n"))
      .where("org_id", "=", orgId)
      .where("source", "=", `directory:${plugin}`)
      .executeTakeFirstOrThrow();
    const runningSince = iso(row.running_since);
    return {
      orgId,
      plugin,
      runningSince,
      running: runningSince !== null && (await this.isRunning(orgId, plugin, runningSince, now)),
      lastStartedAt: iso(row.last_started_at),
      lastFinishedAt: iso(row.last_finished_at),
      lastTrigger: row.last_trigger,
      lastOutcome: row.last_outcome,
      lastCounts: row.last_counts,
      lastErrorCode: row.last_error_code,
      lastError: row.last_error,
      lastSuccessAt: iso(row.last_success_at),
      consecutiveFailures: row.consecutive_failures,
      people: Number(people.n),
    };
  }

  private async isRunning(
    orgId: string,
    plugin: string,
    runningSince: string,
    now: Date,
  ): Promise<boolean> {
    if (now.getTime() - Date.parse(runningSince) < DIRECTORY_SYNC_LOCK_TTL_MS) return true;
    try {
      return (await this.redis.exists(prefixed(directorySyncLockKey(orgId, plugin)))) === 1;
    } catch {
      // Redis unreadable: past the TTL the age rule alone decides
      return false;
    }
  }

  /**
   * The orgs where `plugin` is enabled, with their directory state, by org name: whether each
   * follows the platform's config or keeps its own copy, its directory members, the last run.
   * `attention` keeps the orgs whose last run was `failed`, `partial` or `removal_blocked`.
   * Deployment-wide (super admin).
   */
  async listForPlugin(
    plugin: string,
    opts: { cursor?: string | undefined; attention?: boolean; limit?: number } = {},
  ): Promise<{ items: DirectorySyncOrgRow[]; next: string | null }> {
    const providers = await this.availability.listPlatform("directory");
    if (!providers.some((provider) => provider.extension === plugin))
      return { items: [], next: null };
    const limit = opts.limit ?? DIRECTORY_ORG_PAGE_SIZE;
    const after = opts.cursor === undefined ? null : decodeDirectoryOrgCursor(opts.cursor);
    const source = `directory:${plugin}`;
    // org-filter: deployment-wide directory status of one extension across orgs (super admin list)
    const rows = await asPlatform("directory sync status across orgs", () => {
      const db = this.db.db;
      let q = db
        .selectFrom(enabledExtensionsByOrg(db, [plugin]).as("en"))
        .innerJoin("orgs as o", "o.id", "en.org_id")
        .leftJoin("directory_sync_state as s", (j) =>
          j.onRef("s.org_id", "=", "en.org_id").on("s.plugin", "=", plugin),
        )
        .leftJoin("extension_org_overrides as ov", (j) =>
          j.onRef("ov.org_id", "=", "en.org_id").on("ov.plugin", "=", plugin),
        )
        .select((eb) => [
          "o.id as orgId",
          "o.name as orgName",
          "ov.created_at as copySince",
          "s.last_finished_at as lastFinishedAt",
          "s.last_outcome as lastOutcome",
          "s.last_error_code as lastErrorCode",
          "s.last_error as lastError",
          eb
            .selectFrom("memberships as m")
            .select((m) => m.fn.countAll<string>().as("n"))
            .whereRef("m.org_id", "=", "en.org_id")
            .where("m.source", "=", source)
            .as("people"),
        ]);
      if (opts.attention) q = q.where("s.last_outcome", "in", [...ATTENTION_OUTCOMES]);
      if (after !== null) {
        q = q.where((eb) => eb(eb.refTuple("o.name", "o.id"), ">", eb.tuple(after[0], after[1])));
      }
      return q
        .orderBy("o.name")
        .orderBy("o.id")
        .limit(limit + 1)
        .execute();
    });
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page.map((r) => ({
        orgId: r.orgId,
        orgName: r.orgName,
        config:
          r.copySince === null
            ? { kind: "platform" as const }
            : { kind: "own" as const, since: new Date(r.copySince).toISOString() },
        people: Number(r.people ?? 0),
        lastFinishedAt: iso(r.lastFinishedAt),
        lastOutcome: r.lastOutcome,
        lastErrorCode: r.lastErrorCode,
        lastError: r.lastError,
      })),
      next:
        rows.length > limit && last !== undefined
          ? encodeDirectoryOrgCursor(last.orgName, last.orgId)
          : null,
    };
  }
}
