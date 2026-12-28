import {
  type MarketplaceEntry,
  marketplaceEntryDeprecation,
  marketplaceEntryVersion,
} from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import type { ClaudeEntryOverlay } from "../../claude-code/manifest.js";
import type { KernelConfig } from "../../config/schema.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import { DEPLOYMENT_SECRETS_ORG } from "../../extensions/deployment-config-store.js";
import { marketplaceIconUrl } from "../marketplace-icons.js";
import { compareVersions, newestFirst } from "../versions.js";
import {
  bySemverDescOrNone,
  entryCompatible,
  entryContentChanged,
  entryDeprecated,
  marketplaceLabel,
  notFound,
  pickDefaultEntry,
  sourceEffective,
  unimportable,
} from "./helpers.js";
import type { MarketplacesHost } from "./host.js";
import {
  type ImportedAs,
  MARKETPLACE_ENTRIES_MAX,
  type MarketplaceEntryView,
  type MarketplaceForm,
  type MarketplaceOfEntry,
  type MarketplaceView,
  SECRETS_NAMESPACE,
  type SourceRow,
  tokenKey,
} from "./types.js";

/**
 * Reads a marketplace entry for import: `version` given -> the entry listing that version; omitted
 * -> {@link pickDefaultEntry} over the compatible, importable entries that are not deprecated
 * (a fallback is refused later as incompatible or deprecated). Marketplace missing ->
 * `marketplace.not_found`;
 * marketplace disabled (official offline included), entry or version missing ->
 * `marketplace.entry_not_found`.
 */
export async function loadMarketplaceEntry(
  db: KernelSchemaDb,
  config: KernelConfig,
  sourceId: string,
  name: string,
  version?: string,
): Promise<{
  entry: MarketplaceEntry;
  marketplace: MarketplaceOfEntry;
  /** The overlay of an entry of a Claude Code marketplace. */
  claude?: ClaudeEntryOverlay;
}> {
  const src = await db
    .selectFrom("marketplaces")
    .select(["name", "builtin", "enabled", "url", "form", "ref", "last_commit", "owner_name"])
    .where("id", "=", sourceId)
    .executeTakeFirst();
  if (!src) throw notFound();
  const rows = sourceEffective(src, config)
    ? await db
        .selectFrom("marketplace_entries")
        .select(["version", "entry", "claude"])
        .where("source_id", "=", sourceId)
        .where("name", "=", name)
        .execute()
    : [];
  const entries = rows.map((r) => ({
    version: r.version,
    entry: r.entry as MarketplaceEntry,
    claude: (r.claude as ClaudeEntryOverlay | null) ?? undefined,
  }));
  let pickedRow: (typeof entries)[number] | undefined;
  if (version !== undefined) {
    pickedRow = entries.find((e) => e.version === version);
  } else {
    pickedRow = pickDefaultEntry(entries, {
      // compatible, importable, not deprecated
      usable: (e) =>
        entryCompatible(e.entry) &&
        unimportable(e.entry, src.form, config) === undefined &&
        !entryDeprecated(e.entry),
      deprecated: (e) => entryDeprecated(e.entry),
    });
  }
  const picked = pickedRow?.entry;
  if (!picked) {
    throw new ApiError(
      "marketplace.entry_not_found",
      version !== undefined
        ? `Version ${version} of marketplace entry ${name} not found`
        : `Marketplace entry ${name} not found`,
    );
  }
  return {
    entry: picked,
    ...(pickedRow?.claude !== undefined && { claude: pickedRow.claude }),
    marketplace: {
      url: src.url,
      form: src.form,
      ref: src.ref,
      lastCommit: src.last_commit,
      ownerName: src.owner_name,
      builtin: src.builtin,
    },
  };
}

/** Lists all marketplaces (official first, then by creation time). */
export async function listMarketplaces(host: MarketplacesHost): Promise<MarketplaceView[]> {
  const rows = (await host.db
    .selectFrom("marketplaces")
    .selectAll()
    .orderBy("builtin", "desc")
    .orderBy("created_at")
    .orderBy("id")
    .execute()) as unknown as SourceRow[];
  return host.views(rows);
}

export async function getMarketplace(host: MarketplacesHost, id: string): Promise<MarketplaceView> {
  const row = (await host.db
    .selectFrom("marketplaces")
    .selectAll()
    .where("id", "=", id)
    .executeTakeFirst()) as unknown as SourceRow | undefined;
  if (!row) throw notFound();
  return (await host.views([row]))[0] as MarketplaceView;
}

export async function buildMarketplaceViews(
  host: MarketplacesHost,
  rows: SourceRow[],
): Promise<MarketplaceView[]> {
  if (rows.length === 0) return [];
  const config = host.config.get();
  const ids = rows.map((r) => r.id);
  const counts = await host.db
    .selectFrom("marketplace_entries")
    .select(["source_id", (eb) => eb.fn.countAll<string>().as("n")])
    .where("source_id", "in", ids)
    .groupBy("source_id")
    .execute();
  const tokens = await host.db
    .selectFrom("secrets")
    .select("key")
    .where("namespace", "=", SECRETS_NAMESPACE)
    .where("org_id", "=", DEPLOYMENT_SECRETS_ORG)
    .where(
      "key",
      "in",
      ids.map((id) => tokenKey(id)),
    )
    .execute();
  const hasToken = new Set(tokens.map((t) => t.key));
  const count = new Map(counts.map((c) => [c.source_id, Number(c.n)]));
  return rows.map((r) => ({
    id: r.id,
    name: marketplaceLabel(r),
    url: r.url,
    form: r.form,
    ref: r.ref,
    lastCommit: r.last_commit,
    mirrors: r.mirrors,
    builtin: r.builtin,
    enabled: sourceEffective(r, config),
    disabledByConfig: r.builtin && !config.marketplaces.official.enabled,
    managed: r.managed,
    username: r.username,
    hasToken:
      r.managed === "config" ? host.configToken(r.id) !== undefined : hasToken.has(tokenKey(r.id)),
    etag: r.etag,
    lastRefreshedAt: r.last_refreshed_at?.toISOString() ?? null,
    lastStatus: r.last_status,
    lastError: r.last_error,
    entryCount: count.get(r.id) ?? 0,
    skipped: r.skipped ?? [],
    createdAt: r.created_at.toISOString(),
  }));
}

interface EntryRow {
  source_id: string;
  name: string;
  version: string;
  entry: unknown;
  head_commit: string | null;
  tree_oid: string | null;
  claude: unknown;
  source_name: string;
  source_managed: string | null;
  source_owner_name: string | null;
  form: MarketplaceForm;
  url: string;
  last_commit: string | null;
}

interface AdoptedSummary {
  itemId: string;
  imported: (ImportedAs & { importedAt: Date })[];
  versions: string[];
}

async function loadAdoptedByName(
  db: KernelSchemaDb,
  names: string[],
): Promise<Map<string, AdoptedSummary>> {
  const items = await db
    .selectFrom("catalog_items as i")
    .leftJoin("catalog_item_versions as v", "v.item_id", "i.id")
    .select([
      "i.id",
      "i.name",
      "v.version",
      "v.source",
      "v.source_ref",
      "v.integrity",
      "v.source_detail",
      "v.imported_at",
    ])
    .where("i.deleted_at", "is", null)
    .where("i.name", "in", names)
    .execute();
  const adoptedBy = new Map<string, AdoptedSummary>();
  for (const i of items) {
    const a = adoptedBy.get(i.name) ?? { itemId: i.id, imported: [], versions: [] };
    if (i.version !== null) {
      a.imported.push({
        version: i.version,
        source: i.source as string,
        source_ref: i.source_ref as string,
        integrity: i.integrity,
        source_detail: i.source_detail,
        importedAt: i.imported_at as Date,
      });
    }
    adoptedBy.set(i.name, a);
  }
  for (const a of adoptedBy.values()) {
    a.imported.sort(newestFirst);
    a.versions = a.imported.map((v) => v.version);
  }
  return adoptedBy;
}

function toEntryView(
  r: EntryRow,
  config: KernelConfig,
  adoptedBy: Map<string, AdoptedSummary>,
  iconUrlOf: (sourceId: string, ref: string | undefined) => string | null,
): MarketplaceEntryView {
  const e = r.entry as MarketplaceEntry;
  const version = marketplaceEntryVersion(e);
  const compatible = entryCompatible(e);
  const reason = unimportable(e, r.form, config);
  const importable = reason === undefined;
  const adopted = adoptedBy.get(r.name) ?? null;
  const top = adopted?.versions[0];
  return {
    sourceId: r.source_id,
    sourceName: marketplaceLabel({
      name: r.source_name,
      managed: r.source_managed,
      owner_name: r.source_owner_name,
    }),
    name: r.name,
    version,
    summary: e.summary,
    displayName: e.displayName ?? null,
    minKernel: e.minKernel ?? null,
    homepage: e.homepage ?? null,
    permissions: e.permissions ?? null,
    source: e.source,
    deprecated: marketplaceEntryDeprecation(e),
    format: r.claude === null ? "capybara" : "claude-code",
    compatible,
    importable,
    ...(reason !== undefined && { reason }),
    adopted: adopted ? { itemId: adopted.itemId, versions: [...adopted.versions] } : null,
    icon: iconUrlOf(r.source_id, e.icon),
    newerAvailable:
      compatible &&
      !entryDeprecated(e) &&
      version !== null &&
      top !== undefined &&
      compareVersions(version, top) > 0,
    contentChanged:
      adopted !== null &&
      !entryDeprecated(e) &&
      entryContentChanged(
        e,
        {
          marketplaceId: r.source_id,
          headCommit: r.head_commit,
          treeOid: r.tree_oid,
          url: r.url,
          lastCommit: r.last_commit,
        },
        adopted.imported,
      ),
  };
}

/**
 * Browses entries (enabled marketplaces only): filtered by marketplace, `q` matches a substring of
 * the name / npm package name / summary (case-insensitive). Ordered by name, version (newest
 * first), marketplace, at most {@link MARKETPLACE_ENTRIES_MAX}; `truncated` means there are more
 * (the UI suggests narrowing the filter).
 */
export async function browseMarketplaceEntries(
  host: MarketplacesHost,
  q: { marketplaceId?: string; q?: string } = {},
  /** The URL of a stored marketplace icon (default: the admin route). */
  iconUrl: (sourceId: string, sha256: string) => string = marketplaceIconUrl,
): Promise<{ items: MarketplaceEntryView[]; truncated: boolean }> {
  const config = host.config.get();
  let query = host.db
    .selectFrom("marketplace_entries as e")
    .innerJoin("marketplaces as s", "s.id", "e.source_id")
    .select([
      "e.source_id",
      "e.name",
      "e.version",
      "e.entry",
      "e.head_commit",
      "e.tree_oid",
      "e.claude",
      "s.name as source_name",
      "s.managed as source_managed",
      "s.owner_name as source_owner_name",
      "s.form",
      "s.url",
      "s.last_commit",
    ])
    .where("s.enabled", "=", true)
    .orderBy("e.name")
    .orderBy("e.version", "desc")
    .orderBy("e.source_id")
    .limit(MARKETPLACE_ENTRIES_MAX + 1);
  if (!config.marketplaces.official.enabled) query = query.where("s.builtin", "=", false);
  if (q.marketplaceId !== undefined) query = query.where("e.source_id", "=", q.marketplaceId);
  if (q.q !== undefined && q.q !== "") {
    const like = `%${q.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    query = query.where((eb) =>
      eb.or([
        eb("e.name", "ilike", like),
        eb(sql<string>`coalesce(e.npm, '')`, "ilike", like),
        eb(sql<string>`e.entry->'summary'->>'en'`, "ilike", like),
        eb(sql<string>`coalesce(e.entry->'summary'->>'zh', '')`, "ilike", like),
        eb(sql<string>`coalesce(e.entry->'displayName'->>'en', '')`, "ilike", like),
        eb(sql<string>`coalesce(e.entry->'displayName'->>'zh', '')`, "ilike", like),
      ]),
    );
  }
  const fetched = await query.execute();
  const truncated = fetched.length > MARKETPLACE_ENTRIES_MAX;
  const rows = (truncated ? fetched.slice(0, MARKETPLACE_ENTRIES_MAX) : fetched).sort(
    (a, b) =>
      a.name.localeCompare(b.name) ||
      bySemverDescOrNone(a.version, b.version) ||
      a.source_id.localeCompare(b.source_id),
  );
  if (rows.length === 0) return { items: [], truncated: false };
  const adoptedBy = await loadAdoptedByName(host.db, [...new Set(rows.map((r) => r.name))]);
  const iconRows = await host.db
    .selectFrom("marketplace_icons")
    .select(["source_id", "ref", "sha256"])
    .where("source_id", "in", [...new Set(rows.map((r) => r.source_id))])
    .execute();
  const iconOf = new Map(iconRows.map((i) => [`${i.source_id}\0${i.ref}`, i.sha256]));
  const iconUrlOf = (sourceId: string, ref: string | undefined): string | null => {
    const sha = ref === undefined ? undefined : iconOf.get(`${sourceId}\0${ref}`);
    return sha === undefined ? null : iconUrl(sourceId, sha);
  };
  return {
    items: rows.map((r) => toEntryView(r, config, adoptedBy, iconUrlOf)),
    truncated,
  };
}
