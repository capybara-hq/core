import type { MarketplaceEntry } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import type { KernelConfig } from "../../config/schema.js";
import { ApiError } from "../../errors.js";
import type { KernelFetch } from "../../net/kernel-fetch-owner.js";
import { marketplaceNetPolicy } from "../marketplace-fetch.js";
import {
  type CheckedIcon,
  checkMarketplaceIcon,
  fetchMarketplaceIcon,
  MARKETPLACE_ICON_CONCURRENCY,
  MARKETPLACE_ICON_FETCHES_MAX,
  MARKETPLACE_ICON_MAX_BYTES,
  MARKETPLACE_ICON_RETRY_MS,
  wantedIcons,
} from "../marketplace-icons.js";
import { hostAllowed, sourceEffective } from "./helpers.js";
import type { MarketplacesHost } from "./host.js";
import type { SourceRow, WriteIconsInput } from "./types.js";

// IPv6 hostnames come bracketed from URL; allowedHosts entries are written without brackets
const hostOf = (url: string) => new URL(url).hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1");

function collectPathIcons(
  paths: Iterable<string>,
  fresh: Map<string, Uint8Array> | undefined,
  have: Set<string>,
  put: { ref: string; icon: CheckedIcon }[],
  keep: Set<string>,
  problems: { icon: string; problem: string }[],
): void {
  for (const ref of paths) {
    if (fresh === undefined) {
      if (have.has(ref)) keep.add(ref);
      continue;
    }
    const data = fresh.get(ref.slice(2));
    const r =
      data === undefined
        ? `${ref} is not a file of at most ${MARKETPLACE_ICON_MAX_BYTES} bytes in the repository`
        : checkMarketplaceIcon(ref, data);
    if (typeof r === "string") problems.push({ icon: ref, problem: r });
    else put.push({ ref, icon: r });
  }
}

function selectIconUrlsToFetch(
  urls: Set<string>,
  have: Set<string>,
  failures: { ref: string; due: boolean }[],
  failedBefore: Map<string, boolean>,
  config: KernelConfig,
  keep: Set<string>,
  problems: { icon: string; problem: string }[],
): string[] {
  const neverTried: string[] = [];
  for (const url of urls) {
    if (have.has(url)) {
      keep.add(url);
      continue;
    }
    const host = hostOf(url);
    if (!hostAllowed(host, config)) {
      problems.push({ icon: url, problem: `${host} is not in marketplaces.allowedHosts` });
    } else if (!failedBefore.has(url)) {
      neverTried.push(url);
    }
  }
  // retries after the never-tried URLs, oldest failure first, within the cap
  const retries = failures
    .filter((f) => f.due && urls.has(f.ref) && !have.has(f.ref))
    .map((f) => f.ref)
    .filter((url) => hostAllowed(hostOf(url), config));
  return [...neverTried, ...retries].slice(0, MARKETPLACE_ICON_FETCHES_MAX);
}

async function fetchIconUrls(
  toFetch: string[],
  config: KernelConfig,
  signal: AbortSignal,
  fetch: KernelFetch,
  put: { ref: string; icon: CheckedIcon }[],
  problems: { icon: string; problem: string }[],
): Promise<string[]> {
  const net = marketplaceNetPolicy(config);
  const queue = [...toFetch];
  const failed: string[] = [];
  await Promise.all(
    Array.from({ length: Math.min(MARKETPLACE_ICON_CONCURRENCY, queue.length) }, async () => {
      for (let url = queue.shift(); url !== undefined; url = queue.shift()) {
        if (signal.aborted) return;
        const r = await fetchMarketplaceIcon(url, { net, signal, fetch });
        if (typeof r === "string") {
          problems.push({ icon: url, problem: r });
          // an aborted refresh says nothing about the URL
          if (!signal.aborted) failed.push(url);
        } else put.push({ ref: url, icon: r });
      }
    }),
  );
  return failed;
}

/**
 * Brings the marketplace's stored icons (`marketplace_icons`) in line with its stored entries
 * after a refresh (outside any transaction: downloads first, then one short write). A repository
 * path (git marketplaces) is taken from `fresh`, the files of the commit just read, and kept as
 * stored when the commit did not change (`fresh` undefined). A URL is downloaded only when it is
 * not stored yet (its content is treated as fixed), at most {@link MARKETPLACE_ICON_FETCHES_MAX}
 * per refresh, under the marketplace network rules and `marketplaces.allowedHosts`, never with
 * the token. A failed download is remembered (`marketplace_icon_failures`) and retried only after
 * {@link MARKETPLACE_ICON_RETRY_MS}, URLs never tried first, so broken URLs never starve the
 * cap. An icon that is missing, too large or not a real svg / png is skipped and logged; icons
 * (and failures) no entry names any more are deleted.
 */
export async function syncMarketplaceIcons(
  host: MarketplacesHost,
  row: SourceRow,
  fresh: Map<string, Uint8Array> | undefined,
  signal: AbortSignal,
  fetch: KernelFetch,
): Promise<void> {
  const config = host.config.get();
  const entries = await host.db
    .selectFrom("marketplace_entries")
    .select("entry")
    .where("source_id", "=", row.id)
    .execute();
  const { paths, urls } = wantedIcons(
    entries.map((r) => r.entry as MarketplaceEntry),
    row.form,
  );
  const have = new Set(
    (
      await host.db
        .selectFrom("marketplace_icons")
        .select("ref")
        .where("source_id", "=", row.id)
        .execute()
    ).map((r) => r.ref),
  );
  // the URLs that failed before, oldest failure first, and whether their backoff is over
  const failures = await host.db
    .selectFrom("marketplace_icon_failures")
    .select([
      "ref",
      sql<boolean>`failed_at <= now() - make_interval(secs => ${MARKETPLACE_ICON_RETRY_MS / 1000})`.as(
        "due",
      ),
    ])
    .where("source_id", "=", row.id)
    .orderBy("failed_at")
    .orderBy("ref")
    .execute();
  const failedBefore = new Map(failures.map((f) => [f.ref, f.due]));
  const put: { ref: string; icon: CheckedIcon }[] = [];
  const keep = new Set<string>();
  const problems: { icon: string; problem: string }[] = [];
  collectPathIcons(paths, fresh, have, put, keep, problems);
  const toFetch = selectIconUrlsToFetch(urls, have, failures, failedBefore, config, keep, problems);
  const failed = await fetchIconUrls(toFetch, config, signal, fetch, put, problems);
  if (problems.length > 0) {
    host.log.warn("marketplace icons skipped", {
      marketplace: row.id,
      count: problems.length,
      problems: problems.slice(0, 5),
    });
  }
  const gone = [...have].filter((ref) => !keep.has(ref) && !put.some((p) => p.ref === ref));
  // failures of URLs now stored or named by no entry
  const cleared = [...failedBefore.keys()].filter(
    (ref) => !urls.has(ref) || put.some((p) => p.ref === ref),
  );
  if (put.length > 0 || gone.length > 0 || failed.length > 0 || cleared.length > 0) {
    await host.writeIcons(row.id, { put, gone, failed, cleared });
  }
}

/**
 * Writes a refresh's icons: upserts `put`, deletes `gone`, records the `failed` downloads and
 * forgets the `cleared` failures (see {@link syncMarketplaceIcons}).
 */
export async function writeMarketplaceIcons(
  host: MarketplacesHost,
  id: string,
  w: WriteIconsInput,
): Promise<void> {
  const t = host.db;
  if (w.gone.length > 0) {
    await t
      .deleteFrom("marketplace_icons")
      .where("source_id", "=", id)
      .where("ref", "in", w.gone)
      .execute();
  }
  for (const { ref, icon } of w.put) {
    const values = {
      sha256: icon.sha256,
      content_type: icon.contentType,
      data: Buffer.from(icon.data),
      fetched_at: sql<Date>`now()` as unknown as Date,
    };
    await t
      .insertInto("marketplace_icons")
      .values({ source_id: id, ref, ...values })
      .onConflict((oc) => oc.columns(["source_id", "ref"]).doUpdateSet(values))
      .execute();
  }
  if (w.cleared.length > 0) {
    await t
      .deleteFrom("marketplace_icon_failures")
      .where("source_id", "=", id)
      .where("ref", "in", w.cleared)
      .execute();
  }
  // sorted: two replicas refreshing at once lock the rows in the same order
  for (const ref of [...w.failed].sort()) {
    await t
      .insertInto("marketplace_icon_failures")
      .values({ source_id: id, ref })
      .onConflict((oc) =>
        oc.columns(["source_id", "ref"]).doUpdateSet({
          failed_at: sql<Date>`now()` as unknown as Date,
          attempts: sql<number>`marketplace_icon_failures.attempts + 1`,
        }),
      )
      .execute();
  }
}

/**
 * A stored marketplace icon by its sha256 (the address the entries carry); not stored ->
 * `catalog.icon_not_found`. Read from PG, never from the network. `browsable` (the org route):
 * the marketplace must also be one the org browse lists (effective), else not found.
 */
export async function readMarketplaceIcon(
  host: MarketplacesHost,
  id: string,
  sha256: string,
  opts: { browsable?: boolean } = {},
): Promise<{ contentType: "image/svg+xml" | "image/png"; data: Uint8Array }> {
  if (opts.browsable) {
    // the org browse lists enabled marketplaces only (official also needs the config on)
    const m = await host.db
      .selectFrom("marketplaces")
      .select(["builtin", "enabled"])
      .where("id", "=", id)
      .executeTakeFirst();
    if (!m || !sourceEffective(m, host.config.get())) {
      throw new ApiError("catalog.icon_not_found", "This marketplace has no such icon");
    }
  }
  const row = /^[0-9a-f]{64}$/.test(sha256)
    ? await host.db
        .selectFrom("marketplace_icons")
        .select(["content_type", "data"])
        .where("source_id", "=", id)
        .where("sha256", "=", sha256)
        .limit(1)
        .executeTakeFirst()
    : undefined;
  if (!row) throw new ApiError("catalog.icon_not_found", "This marketplace has no such icon");
  // checked again on read, like a catalog icon (`readCatalogIcon`): PG may have been changed
  const data = new Uint8Array(row.data);
  const checked = checkMarketplaceIcon(
    row.content_type === "image/svg+xml" ? "icon.svg" : "icon.png",
    data,
  );
  if (typeof checked === "string") {
    throw new ApiError("internal", `Stored marketplace icon is invalid: ${checked}`);
  }
  if (checked.sha256 !== sha256) {
    throw new ApiError("internal", "Stored marketplace icon does not match its recorded hash");
  }
  return { contentType: checked.contentType, data };
}
