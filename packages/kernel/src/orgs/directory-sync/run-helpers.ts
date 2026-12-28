import { createHash } from "node:crypto";
import type { Directory, DirectoryMember, ExternalIdentity } from "@capybara-hq/plugin-sdk";
import type { z } from "zod";
import { secretValues as secretConfigValues, secretScalars } from "../../config/fields.js";
import type { CapabilityAvailability } from "../../extensions/capability-availability.js";
import { isolatedCallBudget } from "../../extensions/isolated/cold-start.js";
import { IsolatedRpcError } from "../../extensions/isolated/rpc-frame.js";
import type { ExtensionRegistry } from "../../extensions/registry.js";
import type { KernelLogger } from "../../log.js";
import {
  type DirectorySyncCounts,
  type DirectorySyncErrorCode,
  type DirectorySyncOutcome,
  type DirectorySyncTrigger,
  redactSyncError,
} from "../directory-sync-state.js";
import {
  DIRECTORY_MAX_PAGES,
  DIRECTORY_PAGE_TIMEOUT_MS,
  DIRECTORY_REMOVAL_GUARD_MIN,
  DIRECTORY_REMOVAL_GUARD_RATIO,
  DirectoryPaused,
  ListingStopped,
  OrgGone,
} from "./types.js";

export interface ListFailure {
  code: DirectorySyncErrorCode;
  message: string;
}

export interface ListDirectoryResult {
  listed: boolean;
  paused: boolean;
  lockLost: boolean;
  active: number;
  listFailure: ListFailure | undefined;
}

/** Converts a directory member into the external identity resolved by `ExternalIdentities`. */
export function mapMemberToExternalIdentity(
  plugin: string,
  member: DirectoryMember,
): ExternalIdentity {
  const tenantId = typeof member.tenantId === "string" ? member.tenantId : "";
  return {
    source: `${plugin}:${tenantId}`,
    externalId: member.externalId,
    tenantId,
    ...(typeof member.email === "string" && { email: member.email }),
    emailVerified: member.emailVerified === true,
    displayName: member.displayName,
  };
}

/** Classifies a listing exception into the stored error code and raw message. */
export function classifyListError(
  err: unknown,
  pageTimeout: AbortSignal | undefined,
  signal: AbortSignal,
): ListFailure {
  let code: DirectorySyncErrorCode = "list_failed";
  if (err instanceof ListingStopped) {
    code = err.code;
  } else if (
    !signal.aborted &&
    (pageTimeout?.aborted === true || (err instanceof IsolatedRpcError && err.code === "deadline"))
  ) {
    code = "timeout";
  }
  return {
    code,
    message: err instanceof Error ? err.message : String(err),
  };
}

/** Initial error code for a partial round before the removal-phase checks. */
export function initialPartialCode(
  lockLost: boolean,
  paused: boolean,
  listed: boolean,
  failed: number,
): DirectorySyncErrorCode | undefined {
  if (lockLost) return "lock_lost";
  if (paused) return "no_longer_eligible";
  if (listed && failed > 0) return "member_failures";
  return undefined;
}

/** Final outcome stored in `directory_sync_states`. */
export function resolveSyncOutcome(
  listed: boolean,
  lockLost: boolean,
  paused: boolean,
  removalBlocked: boolean,
  partial: boolean,
): DirectorySyncOutcome {
  if (!listed) {
    return lockLost || paused ? "partial" : "failed";
  }
  if (removalBlocked) return "removal_blocked";
  if (partial) return "partial";
  return "synced";
}

/** Builds the optional `errorCode` / `error` fields for the persisted sync state. */
export function buildStateError(
  listFailure: ListFailure | undefined,
  outcome: DirectorySyncOutcome,
  partialCode: DirectorySyncErrorCode | undefined,
  secrets: string[],
): { errorCode?: DirectorySyncErrorCode; error?: string } {
  if (listFailure !== undefined) {
    return {
      errorCode: listFailure.code,
      error: redactSyncError(listFailure.message, secrets),
    };
  }
  if (outcome === "partial" && partialCode !== undefined) {
    return { errorCode: partialCode };
  }
  return {};
}

/** Builds the optional `errorCode` for an interrupted run recorded outside the failed transaction. */
export function buildInterruptedErrorCode(
  listFailure: ListFailure | undefined,
  listed: boolean,
  signalAborted: boolean,
): { errorCode?: DirectorySyncErrorCode } {
  if (listFailure !== undefined && !listed) {
    return { errorCode: listFailure.code };
  }
  if (signalAborted) {
    return { errorCode: "lock_lost" };
  }
  return {};
}

/**
 * The secret values a stored error message masks, since an extension may echo a token in its
 * error: those of the config the run used (the org's effective config) and those of the
 * platform's running deployment config (an org with its own copy runs without the platform's
 * overridable secrets, which the extension still holds in `ctx.config`).
 */
export function extractSecretValues(
  registry: Pick<ExtensionRegistry, "current">,
  plugin: string,
  config: unknown,
): string[] {
  const inst = registry.current(plugin);
  const schema = inst?.manifest.config?.deployment as z.ZodTypeAny | undefined;
  const configs = [config, inst?.config];
  if (schema === undefined) return [];
  try {
    return configs.flatMap((c) => secretConfigValues(schema, c));
  } catch {
    // A schema the walk cannot read: mask every scalar of both configs instead.
    return configs.flatMap((c) => secretScalars(c));
  }
}

/**
 * Evaluates the Ruling A17 mass-removal guard: a non-manual run that would remove too many
 * members, or sees zero active members while directory members exist, blocks all removals.
 */
export function evaluateRemovalGuard(
  trigger: DirectorySyncTrigger,
  plannedCount: number,
  existingCount: number,
  activeCount: number,
): { blocked: boolean; threshold: number } {
  const threshold = Math.max(
    DIRECTORY_REMOVAL_GUARD_MIN,
    Math.floor(DIRECTORY_REMOVAL_GUARD_RATIO * existingCount),
  );
  const blocked =
    trigger !== "manual" && (plannedCount > threshold || (activeCount === 0 && existingCount > 0));
  return { blocked, threshold };
}

async function processPageMembers(params: {
  orgId: string;
  plugin: string;
  members: DirectoryMember[];
  counts: DirectorySyncCounts;
  seen: Set<string>;
  addMember: (member: DirectoryMember) => Promise<{ accountId: string; added: boolean }>;
  log: KernelLogger;
}): Promise<number> {
  const { orgId, plugin, members, counts, seen, addMember, log } = params;
  let active = 0;
  for (const m of members) {
    counts.total++;
    if (typeof m?.active !== "boolean") {
      throw new Error("directory returned an invalid member");
    }
    // Process departures after a complete scan and only for this directory's memberships.
    if (!m.active) continue;
    active++;
    try {
      const { accountId, added } = await addMember(m);
      seen.add(accountId);
      if (added) counts.added++;
    } catch (err) {
      if (err instanceof OrgGone) throw err;
      counts.failed++;
      log.warn("directory sync: cannot add member", { orgId, plugin, err });
    }
  }
  return active;
}

function advanceCursor(next: unknown, seenCursors: Set<string>): string | undefined {
  if (next === undefined || next === "") return undefined;
  if (typeof next !== "string") throw new Error("directory returned an invalid cursor");
  const digest = createHash("sha256").update(next, "utf16le").digest("base64");
  if (seenCursors.has(digest)) {
    throw new ListingStopped("cursor_loop", "directory returned a repeated cursor");
  }
  seenCursors.add(digest);
  return next;
}

/** Paginates `directory.listMembers`, adding active members and tracking failures and guards. */
export async function listDirectoryMembers(params: {
  orgId: string;
  plugin: string;
  directory: Directory;
  config: unknown;
  signal: AbortSignal;
  counts: DirectorySyncCounts;
  seen: Set<string>;
  availability: CapabilityAvailability;
  addMember: (member: DirectoryMember) => Promise<{ accountId: string; added: boolean }>;
  log: KernelLogger;
}): Promise<ListDirectoryResult> {
  const { orgId, plugin, directory, config, signal, counts, seen, availability, addMember, log } =
    params;
  let active = 0;
  let listed = false;
  let paused = false;
  let lockLost = false;
  let listFailure: ListFailure | undefined;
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
      // An isolated directory's first page may wait for its lane to start.
      pageTimeout = AbortSignal.timeout(isolatedCallBudget(directory, DIRECTORY_PAGE_TIMEOUT_MS));
      // abort-any(rare): once per directory page during a sync
      const r = await directory.listMembers({
        config,
        orgId,
        ...(cursor !== undefined && { cursor }),
        signal: AbortSignal.any([signal, pageTimeout]),
      });
      signal.throwIfAborted();
      if (!(await availability.platformAllows("directory", plugin))) {
        throw new DirectoryPaused();
      }
      if (!Array.isArray(r?.members)) throw new Error("directory returned no members array");
      active += await processPageMembers({
        orgId,
        plugin,
        members: r.members,
        counts,
        seen,
        addMember,
        log,
      });
      const nextCursor = advanceCursor(r.next, seenCursors);
      if (nextCursor === undefined) break;
      cursor = nextCursor;
    }
    listed = true;
  } catch (err) {
    if (err instanceof DirectoryPaused) paused = true;
    else if (signal.aborted) lockLost = true;
    else {
      log.warn("directory sync stopped before listing all members", { orgId, plugin, err });
      listFailure = classifyListError(err, pageTimeout, signal);
    }
  }

  return { listed, paused, lockLost, active, listFailure };
}
