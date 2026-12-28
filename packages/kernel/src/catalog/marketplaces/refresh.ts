import { type MarketplaceEntry, marketplaceEntryVersion } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import type { ClaudeEntryOverlay } from "../../claude-code/manifest.js";
import type { KernelConfig } from "../../config/schema.js";
import { ApiError } from "../../errors.js";
import { audit } from "../../identity/audit.js";
import type { KernelFetch } from "../../net/kernel-fetch-owner.js";
import {
  type GitOptions,
  GitSourceError,
  gitErrorDetails,
  normalGitPath,
  readGitTreeAndOids,
  resolveGitCommit,
} from "../git-source.js";
import {
  fetchMarketplaceManifest,
  MarketplaceFetchError,
  MarketplaceInvalidError,
  type MarketplaceNetCode,
  marketplaceNetPolicy,
} from "../marketplace-fetch.js";
import { gitCommitOf, headsToResolve, notFound, sourceEffective } from "./helpers.js";
import type { MarketplacesHost } from "./host.js";
import {
  type ActorOpts,
  HEADS_CONCURRENCY,
  INSERT_BATCH,
  MARKETPLACE_FETCH_TIMEOUT_MS,
  MARKETPLACE_HEADS_MAX,
  MAX_ERROR_CHARS,
  type MarketplaceCredentials,
  type MarketplaceView,
  type RecordRefreshInput,
  type RefreshOutcome,
  type ResolvedHead,
  type SourceRow,
} from "./types.js";

interface FetchAttemptState {
  outcome: RefreshOutcome;
  errors: string[];
  netCodes: Set<MarketplaceNetCode | GitSourceError["code"] | undefined>;
  sawInvalid: boolean;
  lastDetail: Record<string, string> | undefined;
}

async function fetchGitForRefresh(
  host: MarketplacesHost,
  row: SourceRow,
  creds: MarketplaceCredentials,
  signal: AbortSignal,
  fetch: KernelFetch,
  state: FetchAttemptState,
): Promise<void> {
  try {
    state.outcome = await host.fetchGit(row, creds, signal, fetch);
  } catch (e) {
    if (!(e instanceof GitSourceError || e instanceof MarketplaceInvalidError)) throw e;
    if (e instanceof MarketplaceInvalidError) state.sawInvalid = true;
    else {
      state.netCodes.add(e.netCode ?? e.code);
      state.lastDetail = gitErrorDetails(e, {
        url: row.url,
        ...(row.ref !== null && { ref: row.ref }),
      });
    }
    state.errors.push(`${row.url}: ${e.message}`);
  }
}

async function fetchHttpForRefresh(
  row: SourceRow,
  token: string | undefined,
  config: KernelConfig,
  signal: AbortSignal,
  fetch: KernelFetch,
  state: FetchAttemptState,
): Promise<void> {
  const tokenOrigin = new URL(row.url).origin;
  for (const url of [row.url, ...row.mirrors]) {
    if (signal.aborted) break;
    try {
      const r = await fetchMarketplaceManifest(url, {
        etag: row.etag,
        ...(token !== undefined && { token, tokenOrigin }),
        maxBytes: config.marketplaces.maxIndexBytes,
        timeoutMs: MARKETPLACE_FETCH_TIMEOUT_MS,
        net: marketplaceNetPolicy(config),
        signal,
        fetch,
      });
      state.outcome = r.status === "not_modified" ? "not_modified" : r;
      break;
    } catch (e) {
      if (!(e instanceof MarketplaceFetchError || e instanceof MarketplaceInvalidError)) throw e;
      if (e instanceof MarketplaceInvalidError) state.sawInvalid = true;
      else {
        state.netCodes.add(e.code);
        if (e.host !== undefined) state.lastDetail = { host: e.host };
      }
      state.errors.push(`${url}: ${e.message}`);
    }
  }
}

async function syncIconsAfterRefresh(
  host: MarketplacesHost,
  row: SourceRow,
  outcome: Exclude<RefreshOutcome, undefined>,
  signal: AbortSignal,
  fetch: KernelFetch,
): Promise<void> {
  // a failed icon never fails the refresh: the entry shows its initial
  try {
    await host.syncIcons(
      row,
      outcome === "not_modified" ? undefined : outcome.icons,
      signal,
      fetch,
    );
    // only now is the commit fully synced: a refresh at it may be not_modified from here on
    if (outcome !== "not_modified" && outcome.commit !== undefined) {
      await host.db
        .updateTable("marketplaces")
        .set({ icons_commit: outcome.commit })
        .where("id", "=", row.id)
        .where("last_commit", "=", outcome.commit)
        .execute();
    }
  } catch (err) {
    host.log.warn("marketplace icons not updated", { marketplace: row.id, err });
  }
}

function throwRefreshError(state: FetchAttemptState, lastError: string | null): never {
  // every URL refused by the same network rule (or the git reader's own code) -> that code,
  // else 502
  const [only] = state.netCodes;
  const netCode = !state.sawInvalid && state.netCodes.size === 1 ? only : undefined;
  throw new ApiError(
    state.sawInvalid ? "marketplace.invalid" : (netCode ?? "marketplace.fetch_failed"),
    `Marketplace refresh failed; the previous entries are kept. ${lastError ?? ""}`.trim(),
    netCode !== undefined && state.lastDetail !== undefined ? [state.lastDetail] : undefined,
  );
}

export async function refreshMarketplaceWith(
  host: MarketplacesHost,
  fetch: KernelFetch,
  id: string,
  signal: AbortSignal,
  actor: string | undefined,
  opts: ActorOpts & { throwOnError?: boolean },
): Promise<MarketplaceView> {
  const config = host.config.get();
  const row = (await host.db
    .selectFrom("marketplaces")
    .selectAll()
    .where("id", "=", id)
    .executeTakeFirst()) as unknown as SourceRow | undefined;
  if (!row) throw notFound();
  if (!sourceEffective(row, config)) {
    throw new ApiError(
      "conflict",
      row.builtin && !config.marketplaces.official.enabled
        ? "The official marketplace is disabled by marketplaces.official.enabled (offline mode)"
        : "This marketplace is disabled; enable it before refreshing",
    );
  }
  const creds = await host.credentialsOf(row);
  const state: FetchAttemptState = {
    outcome: undefined,
    errors: [],
    // the API code of each failed URL (undefined: an ordinary fetch failure)
    netCodes: new Set(),
    sawInvalid: false,
    // what the last refused URL names (host, repo, ref), for the error's details
    lastDetail: undefined,
  };
  if (row.form === "git") {
    await fetchGitForRefresh(host, row, creds, signal, fetch, state);
  } else {
    await fetchHttpForRefresh(row, creds.token, config, signal, fetch, state);
  }
  const { outcome } = state;
  if (outcome === undefined && state.errors.length === 0) state.errors.push("refresh aborted");
  const status: "ok" | "error" = outcome === undefined ? "error" : "ok";
  // the branch heads of imported branch-following git entries (outside the transaction)
  const heads =
    outcome === undefined
      ? new Map<string, ResolvedHead>()
      : await host.resolveHeads(
          id,
          outcome === "not_modified" ? undefined : outcome.manifest.plugins,
          { url: row.url, ...creds },
          signal,
          fetch,
        );
  const lastError = status === "error" ? state.errors.join("\n").slice(0, MAX_ERROR_CHARS) : null;

  const from = await host.recordRefresh(row, { outcome, heads, status, lastError }, actor, opts);
  if (from === "stale") {
    host.log.info("marketplace changed during refresh; result discarded", { marketplace: id });
    return host.get(id);
  }
  if (outcome !== undefined) {
    await syncIconsAfterRefresh(host, row, outcome, signal, fetch);
  }
  if (from !== status) {
    if (status === "error") {
      host.log.warn("marketplace refresh failed", { marketplace: id, error: lastError });
    } else {
      host.log.info("marketplace refreshed", { marketplace: id });
    }
  }
  if (status === "error" && opts.throwOnError) {
    throwRefreshError(state, lastError);
  }
  return host.get(id);
}

/**
 * Resolves the branch heads of the entries {@link headsToResolve} picks (at most
 * {@link MARKETPLACE_HEADS_MAX} per refresh), each through the network rules with the fetch
 * timeout; the token goes only to the marketplace URL's origin. For an entry with a path whose
 * head is not a commit already imported from it, the head is fetched too, for the tree oid of
 * that directory (equal oids: unchanged although the repo moved). A failed lookup leaves the
 * entry unknown (never fails the refresh). Returns `name\0version` -> head.
 */
export async function resolveMarketplaceHeads(
  host: MarketplacesHost,
  id: string,
  fresh: MarketplaceEntry[] | undefined,
  m: { url: string } & MarketplaceCredentials,
  signal: AbortSignal,
  fetch: KernelFetch,
): Promise<Map<string, ResolvedHead>> {
  const config = host.config.get();
  const listed =
    fresh ??
    (
      await host.db
        .selectFrom("marketplace_entries")
        .select("entry")
        .where("source_id", "=", id)
        .execute()
    ).map((r) => r.entry as MarketplaceEntry);
  const out = new Map<string, ResolvedHead>();
  const names = [...new Set(listed.filter((e) => "git" in e.source).map((e) => e.name))];
  if (names.length === 0) return out;
  const imported = await host.db
    .selectFrom("catalog_items as i")
    .innerJoin("catalog_item_versions as v", "v.item_id", "i.id")
    .select(["i.name", "v.version", "v.source", "v.source_ref", "v.integrity", "v.source_detail"])
    .where("i.deleted_at", "is", null)
    .where("i.name", "in", names)
    .execute();
  const todo = headsToResolve(listed, imported, config, MARKETPLACE_HEADS_MAX);
  const timeoutMs = MARKETPLACE_FETCH_TIMEOUT_MS;
  const queue = [...todo];
  await Promise.all(
    Array.from({ length: Math.min(HEADS_CONCURRENCY, queue.length) }, async () => {
      for (let e = queue.shift(); e !== undefined; e = queue.shift()) {
        if (signal.aborted) return;
        const git = e.source.git;
        // abort-any(rare): once per git head resolve on a marketplace refresh
        const options: GitOptions = {
          net: marketplaceNetPolicy(config),
          maxBytes: config.packages.maxBytes,
          signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
          fetch,
          ...(m.token !== undefined && {
            token: m.token,
            tokenOrigin: new URL(m.url).origin,
            ...(m.username !== undefined && { username: m.username }),
          }),
        };
        try {
          const commit = await resolveGitCommit(
            { url: git.url, ...(git.ref !== undefined && { ref: git.ref }) },
            options,
          );
          const dir = normalGitPath(git.path);
          const known = imported.some(
            (v) => v.name === e.name && gitCommitOf(v.source_detail) === commit,
          );
          let tree: string | null = null;
          if (dir !== "." && !known) {
            const read = await readGitTreeAndOids(
              { url: git.url, commit },
              { ...options, include: () => false, trees: () => [dir] },
            );
            tree = read.trees.get(dir) ?? null;
          }
          out.set(`${e.name}\0${marketplaceEntryVersion(e) ?? ""}`, { commit, tree });
        } catch (err) {
          // a head lookup never fails the refresh: that entry stays unknown
          host.log.warn("cannot resolve the branch head of a marketplace entry", {
            marketplace: id,
            entry: e.name,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }),
  );
  return out;
}

/**
 * Writes a refresh's result under the marketplace's lock (entries, heads, status, the status
 * change audit); `stale` when the marketplace changed during the fetch (nothing is written).
 */
export async function recordMarketplaceRefresh(
  host: MarketplacesHost,
  row: SourceRow,
  r: RecordRefreshInput,
  actor: string | undefined,
  opts: ActorOpts,
): Promise<"stale" | SourceRow["last_status"]> {
  const { id } = row;
  const { outcome, heads, status, lastError } = r;
  await host.sourceLock.lock(id);
  const t = host.db;
  const cur = await t
    .selectFrom("marketplaces")
    .select(["last_status", "url", "mirrors", "form", "ref", "last_commit"])
    .where("id", "=", id)
    .forUpdate()
    .executeTakeFirst();
  if (!cur) throw notFound();
  // The admin changed the URL / mirrors during the fetch: what we fetched is the old address's
  // content, so write no entries, ETag or status (the next refresh uses the new address)
  if (
    cur.url !== row.url ||
    cur.form !== row.form ||
    cur.ref !== row.ref ||
    // another refresh wrote a commit meanwhile: ours may be older, never move it back
    cur.last_commit !== row.last_commit ||
    JSON.stringify(cur.mirrors) !== JSON.stringify(row.mirrors)
  ) {
    return "stale" as const;
  }
  if (outcome !== undefined && outcome !== "not_modified") {
    await host.replaceEntries(id, outcome.manifest.plugins, outcome.trees, outcome.overlays);
  }
  if (outcome !== undefined) {
    // heads not resolved this time are unknown again (never a stale head)
    await t
      .updateTable("marketplace_entries")
      .set({ head_commit: null, tree_oid: null })
      .where("source_id", "=", id)
      .where("head_commit", "is not", null)
      .execute();
  }
  for (const [key, head] of heads) {
    const [name, version] = key.split("\0") as [string, string];
    await t
      .updateTable("marketplace_entries")
      .set({ head_commit: head.commit, tree_oid: head.tree })
      .where("source_id", "=", id)
      .where("name", "=", name)
      .where("version", "=", version)
      .execute();
  }
  await t
    .updateTable("marketplaces")
    .set({
      last_status: status,
      last_error: lastError,
      last_refreshed_at: sql<Date>`now()` as unknown as Date,
      ...(outcome !== undefined &&
        outcome !== "not_modified" && {
          etag: outcome.etag,
          last_commit: outcome.commit ?? null,
          owner_name: outcome.manifest.owner?.name ?? null,
          skipped: JSON.stringify(outcome.skipped ?? []),
        }),
    })
    .where("id", "=", id)
    .execute();
  if (cur.last_status !== status) {
    await audit(t, {
      ...(actor !== undefined && { actorAccountId: actor }),
      ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
      action: "marketplace.refreshed",
      target: id,
      detail: {
        from: cur.last_status,
        to: status,
        ...(lastError !== null && { error: lastError }),
        ...opts.auditDetail,
      },
    });
  }
  return cur.last_status;
}

/**
 * Replaces the entries of a marketplace; `trees` (a git marketplace) gives each path entry the
 * tree oid of its directory.
 */
export async function replaceMarketplaceEntries(
  host: MarketplacesHost,
  id: string,
  entries: MarketplaceEntry[],
  trees?: Map<string, string>,
  overlays?: Map<string, ClaudeEntryOverlay>,
): Promise<void> {
  const t = host.db;
  await t.deleteFrom("marketplace_entries").where("source_id", "=", id).execute();
  for (let i = 0; i < entries.length; i += INSERT_BATCH) {
    await t
      .insertInto("marketplace_entries")
      .values(
        entries.slice(i, i + INSERT_BATCH).map((e) => ({
          source_id: id,
          name: e.name,
          version: marketplaceEntryVersion(e) ?? "",
          npm: "npm" in e.source ? e.source.npm.package : null,
          entry: JSON.stringify(e),
          tree_oid: "path" in e.source ? (trees?.get(normalGitPath(e.source.path)) ?? null) : null,
          claude: overlays?.has(e.name) ? JSON.stringify(overlays.get(e.name)) : null,
        })),
      )
      .execute();
  }
}

/** Refreshes every effective marketplace (maintenance job `catalogs-refresh`), one failing not stopping the rest. */
export async function refreshAllMarketplaces(
  host: MarketplacesHost,
  signal: AbortSignal,
): Promise<void> {
  const config = host.config.get();
  const rows = await host.db
    .selectFrom("marketplaces")
    .select(["id", "builtin", "enabled"])
    .orderBy("id")
    .execute();
  for (const r of rows) {
    if (signal.aborted) return;
    if (!sourceEffective(r, config)) continue;
    try {
      await host.refresh(r.id, signal);
    } catch (err) {
      host.log.error("marketplace refresh crashed", { marketplace: r.id, err });
    }
  }
}
