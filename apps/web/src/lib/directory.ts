import { apiFetch } from "./api";

/**
 * An extension's directory sync state (multi-capability extension pages spec §3, kernel
 * `orgs/directory-sync-state.ts`): the org's last run (`GET …/extensions/:extension/directory`,
 * org admins) and the platform's list of orgs (`GET /admin/extensions/:name/directory/orgs`,
 * super admins). The super admin never starts an org's sync (decision 2).
 */

/** What started a sync: the hourly scan, an inbound change hint, an admin. */
export type DirectorySyncTrigger = "schedule" | "changed" | "manual";

/** How a run ended (kernel `DirectorySyncOutcome`). */
export type DirectorySyncOutcome = "synced" | "partial" | "removal_blocked" | "failed";

/** The kernel's word for why a run failed or was partial (kernel `DirectorySyncErrorCode`). */
export type DirectorySyncErrorCode =
  | "list_failed"
  | "page_limit"
  | "cursor_loop"
  | "timeout"
  | "member_failures"
  | "changed_during_sync"
  | "no_longer_eligible"
  | "lock_lost";

/** The counts of a run. */
export interface DirectorySyncCounts {
  added: number;
  removed: number;
  failed: number;
  total: number;
  skippedLastOwner: number;
}

/** One org's directory sync state of one extension (kernel `DirectorySyncState`). */
export interface DirectorySyncState {
  orgId: string;
  plugin: string;
  runningSince: string | null;
  /** A run holds the lock now. */
  running: boolean;
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
  lastTrigger: DirectorySyncTrigger | null;
  lastOutcome: DirectorySyncOutcome | null;
  lastCounts: DirectorySyncCounts | null;
  lastErrorCode: DirectorySyncErrorCode | null;
  /** The extension's message, truncated, secret config values masked. */
  lastError: string | null;
  lastSuccessAt: string | null;
  consecutiveFailures: number;
  /** The org's members this directory added. */
  people: number;
}

export type DirectorySyncAvailability = "ready" | "paused" | "needs_config" | "unavailable";

export interface OrgDirectorySyncView {
  state: DirectorySyncState | null;
  availability: DirectorySyncAvailability;
}

/** One org of the platform's directory list (kernel `DirectorySyncOrgRow`). */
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

/** The outcomes the platform tab lists under 需要处理的组织. (english-comments-ok: zh UI label) */
export const ATTENTION_OUTCOMES: readonly DirectorySyncOutcome[] = [
  "failed",
  "partial",
  "removal_blocked",
];

/** The most pages the platform list reads (50 orgs each). */
export const DIRECTORY_ORG_PAGES_MAX = 20;

const orgPath = (orgId: string, plugin: string) =>
  `/api/v1/orgs/${encodeURIComponent(orgId)}/extensions/${encodeURIComponent(plugin)}/directory`;

/** The org's eligibility and historical state, null before the first recorded run. */
export const getDirectoryState = (orgId: string, plugin: string, signal?: AbortSignal) =>
  apiFetch<OrgDirectorySyncView>(orgPath(orgId, plugin), signal ? { signal } : {});

const adminPath = (plugin: string) =>
  `/api/v1/admin/extensions/${encodeURIComponent(plugin)}/directory/orgs`;

/** One page of the platform's list (`cursor`: the previous page's `next`). */
export const getDirectoryOrgsPage = (plugin: string, cursor: string | null, signal?: AbortSignal) =>
  apiFetch<{ items: DirectorySyncOrgRow[]; next: string | null }>(
    `${adminPath(plugin)}${cursor === null ? "" : `?cursor=${encodeURIComponent(cursor)}`}`,
    signal ? { signal } : {},
  );

/**
 * Every org of the platform's list, page by page (at most {@link DIRECTORY_ORG_PAGES_MAX}); the
 * tab's summary counts every org and the extension page's 各组织的同步 section joins the rows into its org table.
 * `truncated`: more pages were left unread.
 * english-comments-ok: quotes the zh UI labels the spec names.
 */
export async function listDirectoryOrgs(
  plugin: string,
  signal?: AbortSignal,
): Promise<{ items: DirectorySyncOrgRow[]; truncated: boolean }> {
  const items: DirectorySyncOrgRow[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < DIRECTORY_ORG_PAGES_MAX; page++) {
    const r = await getDirectoryOrgsPage(plugin, cursor, signal);
    items.push(...r.items);
    if (r.next === null) return { items, truncated: false };
    cursor = r.next;
  }
  return { items, truncated: true };
}

/** The next run of the hourly scan (cron `0 * * * *`): the next top of the hour after `now`. */
export function nextDirectoryRun(now: Date): Date {
  const next = new Date(now.getTime());
  next.setUTCMinutes(0, 0, 0);
  next.setUTCHours(next.getUTCHours() + 1);
  return next;
}
