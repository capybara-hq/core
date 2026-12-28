import {
  isSafePackagePath,
  type MarketplaceEntry,
  marketplaceEntryVersion,
} from "@capybara-hq/plugin-sdk";
import type { KernelConfig } from "../../config/schema.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import type { ExtensionInstalls } from "../../extensions/installs.js";
import type { FetchOwners } from "../../net/kernel-fetch-owner.js";
import { sameRepository } from "../../packages/provenance.js";
import { expandGitUrl, type GitLocation, normalGitPath } from "../git-source.js";
import {
  fetchMarketplaceArchive,
  marketplaceNetPolicy,
  marketplaceUrlProblem,
  requireMarketplacePublisher,
} from "../marketplace-fetch.js";
import {
  assertEntryNotDeprecated,
  entryCompatible,
  entrySourceHost,
  HOST_VERSIONS,
  hostAllowed,
  loadMarketplaceEntry,
  type MarketplacesService,
  pluginNameFrom,
} from "../marketplaces.service.js";
import type {
  PluginImport,
  PluginReview,
  ReviewProvenance,
  ReviewPublisher,
} from "../plugin-import.js";
import { officialPublisherIdentity } from "../provenance.js";
import { OFFICIAL_MARKETPLACE_ID, officialPublisherProofMode } from "../publisher-policy.js";
import {
  archiveRef,
  gitFallbackVersion,
  marketplaceGitSource,
  readGitSource,
  repoOwner,
} from "./git-helpers.js";
import type { ActorOpts, MarketplaceImportResult, SourceDetail } from "./types.js";

export interface CatalogImportDeps {
  db: KernelSchemaDb;
  config: KernelConfig;
  transport: FetchOwners;
  installs: ExtensionInstalls;
  pluginImport: PluginImport;
  marketplaces: MarketplacesService;
  fetchArchive: (
    archive: ArchiveSource,
    signal?: AbortSignal,
  ) => Promise<{ bytes: Uint8Array; integrity: string }>;
}

type LoadedMarketplace = Awaited<ReturnType<typeof loadMarketplaceEntry>>;
type NpmSource = Extract<MarketplaceEntry["source"], { npm: unknown }>["npm"];
type ArchiveSource = Extract<MarketplaceEntry["source"], { archive: unknown }>["archive"];
type GitOrPathSource = Exclude<MarketplaceEntry["source"], { npm: unknown } | { archive: unknown }>;

function validateMarketplaceEntry(
  entry: MarketplaceEntry,
  marketplace: LoadedMarketplace["marketplace"],
  marketplaceId: string,
  config: KernelConfig,
): { version: string | null; official: boolean } {
  const version = marketplaceEntryVersion(entry);
  if (!entryCompatible(entry)) {
    throw new ApiError(
      "marketplace.incompatible",
      `${entry.name}${version !== null ? `@${version}` : ""} needs kernel >= ${entry.minKernel}; this deployment runs kernel ${HOST_VERSIONS.kernel}`,
    );
  }
  assertEntryNotDeprecated(entry);
  const official = marketplace.builtin && marketplaceId === OFFICIAL_MARKETPLACE_ID;
  if (official && !("npm" in entry.source)) {
    throw new ApiError(
      "marketplace.publisher_unverified",
      "Official marketplace entries must name a published npm revision with publisher proof",
    );
  }
  const host = entrySourceHost(entry);
  if (host !== undefined && !hostAllowed(host, config)) {
    throw new ApiError(
      "marketplace.host_not_allowed",
      `Marketplace entry ${entry.name} downloads from ${host}, which is not in marketplaces.allowedHosts`,
      [{ host, entry: entry.name }],
    );
  }
  return { version, official };
}

async function resolveNpmEvidence(
  deps: CatalogImportDeps,
  official: boolean,
  marketplace: LoadedMarketplace["marketplace"],
  npmSrc: NpmSource,
  integrity: string,
  signal?: AbortSignal,
): Promise<{
  detail: SourceDetail;
  provenance: ReviewProvenance;
  publisher: ReviewPublisher;
}> {
  const detail: SourceDetail = { registry: new URL(deps.config.packages.npmRegistry).origin };
  if (official && (await officialPublisherProofMode(deps.db)) === "require") {
    const publisherProof = await requireMarketplacePublisher(
      deps.config,
      { name: npmSrc.package, version: npmSrc.version, integrity },
      signal,
      deps.transport.fetch,
    );
    detail.publisherProof = publisherProof;
    return {
      detail,
      provenance: { provenance: publisherProof },
      publisher: {
        evidence: { evidence: "verified", identity: officialPublisherIdentity() },
        digest: publisherProof.evidenceDigest,
      },
    };
  }
  if (official) {
    return {
      detail,
      publisher: { evidence: { evidence: "pin_only" } },
      provenance: {
        provenance: {
          checked: false,
          reason: "The platform uses SHA-512 pins for the official marketplace",
          reasonCode: "official_pin_only",
        },
      },
    };
  }
  const revision = { package: npmSrc.package, version: npmSrc.version, integrity };
  const { provenance: p, publisher } = await deps.installs.npmEvidence(revision, signal);
  // A git marketplace may point to packages built in a different repository.
  const mismatch =
    p.checked && marketplace.form === "git" && !sameRepository(p.repository, marketplace.url);
  return {
    detail,
    publisher,
    provenance: { provenance: p, ...(mismatch && { warning: "repository_mismatch" }) },
  };
}

export function fetchArchive(
  deps: Pick<CatalogImportDeps, "config" | "transport">,
  archive: ArchiveSource,
  signal?: AbortSignal,
): Promise<{ bytes: Uint8Array; integrity: string }> {
  return fetchMarketplaceArchive(archive, {
    maxBytes: deps.config.packages.maxBytes,
    timeoutMs: 120_000,
    net: marketplaceNetPolicy(deps.config),
    ...(signal !== undefined && { signal }),
    fetch: deps.transport.fetch,
  });
}

async function prepareNpmOrArchiveImport(
  deps: CatalogImportDeps,
  actor: string,
  marketplaceId: string,
  entry: MarketplaceEntry,
  marketplace: LoadedMarketplace["marketplace"],
  official: boolean,
  prepareOpts: NonNullable<Parameters<PluginImport["prepare"]>[3]>,
  signal?: AbortSignal,
) {
  const src = entry.source;
  let got: { bytes: Uint8Array; integrity: string };
  let ref: string;
  let detail: SourceDetail;
  let provenance: ReviewProvenance | undefined;
  // The revision's publisher evidence for its permission review (plan task 1.3a): the
  // official proof under require, pin-only under the official pin-only policy (#1368), the
  // attestations verified as any publisher elsewhere; none for an archive
  let publisher: ReviewPublisher | undefined;
  if ("npm" in src) {
    got = await deps.installs.fetchMarketplacePackage(
      { package: src.npm.package, version: src.npm.version, integrity: src.npm.integrity },
      signal,
    );
    ref = `${marketplaceId}:${src.npm.package}@${src.npm.version}`;
    const evidence = await resolveNpmEvidence(
      deps,
      official,
      marketplace,
      src.npm,
      got.integrity,
      signal,
    );
    detail = evidence.detail;
    provenance = evidence.provenance;
    publisher = evidence.publisher;
  } else if ("archive" in src) {
    got = await deps.fetchArchive(src.archive, signal);
    ref = `${marketplaceId}:${archiveRef(src.archive.url)}`;
    detail = { url: archiveRef(src.archive.url) };
  } else {
    throw new Error("Expected npm or archive source");
  }
  return deps.pluginImport.prepare(
    actor,
    got.bytes,
    { kind: "marketplace", ref, integrity: got.integrity, marketplaceId, detail },
    {
      ...prepareOpts,
      ...(provenance !== undefined && { provenance }),
      ...(publisher !== undefined && { publisher }),
      // an archive without plugin.json may be skills only (named by the entry, spec §5.3)
      ...("archive" in src && {
        fallback: {
          name: entry.name,
          ...(entry.version !== undefined && { version: entry.version }),
          publisher: marketplace.ownerName ?? new URL(src.archive.url).host,
        },
      }),
    },
  );
}

function resolveMarketplaceGitLocation(
  entry: MarketplaceEntry,
  src: GitOrPathSource,
  marketplace: LoadedMarketplace["marketplace"],
): GitLocation {
  if ("path" in src) {
    if (marketplace.form !== "git") {
      throw new ApiError(
        "marketplace.path_unsupported",
        `Marketplace entry ${entry.name} is a path in the marketplace's repository, but this marketplace is fetched over http; add the repository as a git marketplace`,
        [{ entry: entry.name, path: src.path }],
      );
    }
    if (marketplace.lastCommit === null) {
      // the URL or ref changed after the entries were read: their commit is unknown
      throw new ApiError(
        "conflict",
        "The marketplace's repository or ref changed since its last refresh; refresh it before importing",
      );
    }
    return { url: marketplace.url, commit: marketplace.lastCommit, path: src.path };
  }
  return {
    url: src.git.url,
    ...(src.git.ref !== undefined && { ref: src.git.ref }),
    ...(src.git.commit !== undefined && { commit: src.git.commit }),
    ...(src.git.path !== undefined && { path: src.git.path }),
  };
}

async function prepareGitOrPathImport(
  deps: CatalogImportDeps,
  actor: string,
  marketplaceId: string,
  entry: MarketplaceEntry,
  src: GitOrPathSource,
  marketplace: LoadedMarketplace["marketplace"],
  claude: LoadedMarketplace["claude"],
  prepareOpts: Omit<NonNullable<Parameters<PluginImport["prepareGit"]>[3]>, "fallback">,
  signal?: AbortSignal,
) {
  const loc = resolveMarketplaceGitLocation(entry, src, marketplace);
  const { token, username } = marketplace.builtin
    ? {}
    : await deps.marketplaces.credentials(marketplaceId);
  const read = await readGitSource(deps.config, deps.transport, loc, {
    ...(token !== undefined && {
      token,
      tokenOrigin: new URL(marketplace.url).origin,
      ...(username !== undefined && { username }),
    }),
    ...(signal !== undefined && { signal }),
  });
  // path entries follow the marketplace's ref; git entries follow theirs unless a commit is pinned
  const pinned = "git" in src && src.git.commit !== undefined;
  const where = marketplaceGitSource(
    "path" in src && marketplace.ref !== null ? { ...loc, ref: marketplace.ref } : loc,
    read,
    pinned,
  );
  return deps.pluginImport.prepareGit(
    actor,
    read.files,
    {
      kind: "git",
      ref: `${marketplaceId}:${where.ref}`,
      marketplaceId,
      detail: where.detail,
    },
    {
      ...prepareOpts,
      fallback: {
        name: entry.name,
        version: entry.version ?? gitFallbackVersion(read.commit),
        publisher: marketplace.ownerName ?? repoOwner(loc.url),
        ...(entry.version !== undefined && { entryVersion: entry.version }),
      },
      ...(claude !== undefined && { claude }),
    },
  );
}

/** Prepares the import of one marketplace entry (see {@link CatalogService.importFromMarketplace}). */
export async function prepareMarketplaceImport(
  deps: CatalogImportDeps,
  actor: string,
  input: { marketplaceId: string; name: string; version?: string },
  opts: ActorOpts & { signal?: AbortSignal } = {},
): Promise<MarketplaceImportResult> {
  const { entry, marketplace, claude } = await loadMarketplaceEntry(
    deps.db,
    deps.config,
    input.marketplaceId,
    input.name,
    input.version,
  );
  const { version, official } = validateMarketplaceEntry(
    entry,
    marketplace,
    input.marketplaceId,
    deps.config,
  );
  const src = entry.source;
  const prepareOpts = {
    ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
    ...(opts.auditDetail !== undefined && { auditDetail: opts.auditDetail }),
    expect: {
      marketplace: {
        name: entry.name,
        version,
        ...("npm" in src && { packageName: src.npm.package }),
        ...(entry.permissions !== undefined && { permissions: entry.permissions.keys }),
      },
    },
  };
  const staged =
    "npm" in src || "archive" in src
      ? await prepareNpmOrArchiveImport(
          deps,
          actor,
          input.marketplaceId,
          entry,
          marketplace,
          official,
          prepareOpts,
          opts.signal,
        )
      : await prepareGitOrPathImport(
          deps,
          actor,
          input.marketplaceId,
          entry,
          src,
          marketplace,
          claude,
          prepareOpts,
          opts.signal,
        );
  return {
    stagingId: staged.stagingId,
    review: staged.review,
    permissionsMismatch: staged.permissionsMismatch,
  };
}

/** Prepares the import of one plugin straight from git (see {@link CatalogService.importFromGit}). */
export async function prepareDirectGitImport(
  deps: Pick<CatalogImportDeps, "config" | "transport" | "pluginImport">,
  actor: string | null,
  input: { url: string; ref?: string; path?: string },
  opts: ActorOpts & { signal?: AbortSignal; operator?: true } = {},
): Promise<{ stagingId: string; review: PluginReview }> {
  const url = expandGitUrl(input.url);
  const problem = marketplaceUrlProblem(url, deps.config.marketplaces.allowInsecureLoopback);
  if (problem !== null) throw new ApiError("validation_failed", `url: ${problem}`);
  if (input.path !== undefined) {
    const p = normalGitPath(input.path);
    if (input.path.startsWith("/") || (p !== "." && !isSafePackagePath(p))) {
      throw new ApiError(
        "validation_failed",
        `path: "${input.path}" must be . or a relative path inside the repository`,
      );
    }
  }
  const loc: GitLocation = {
    url,
    ...(input.ref !== undefined && { ref: input.ref }),
    ...(input.path !== undefined && { path: input.path }),
  };
  const read = await readGitSource(
    deps.config,
    deps.transport,
    loc,
    opts.signal !== undefined ? { signal: opts.signal } : {},
  );
  const pinned = input.ref !== undefined && /^[0-9a-f]{40}$/i.test(input.ref);
  const where = marketplaceGitSource(loc, read, pinned);
  const segment =
    where.detail.path === "."
      ? (new URL(url).pathname
          .split("/")
          .filter((s) => s !== "")
          .pop() ?? "plugin")
      : (where.detail.path.split("/").pop() as string);
  const r = await deps.pluginImport.prepareGit(
    actor,
    read.files,
    { kind: "git", ref: where.ref, detail: where.detail },
    {
      ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
      ...(opts.auditDetail !== undefined && { auditDetail: opts.auditDetail }),
      ...(opts.operator && { operator: true }),
      fallback: {
        name: pluginNameFrom(segment),
        version: gitFallbackVersion(read.commit),
        publisher: repoOwner(url),
      },
    },
  );
  return { stagingId: r.stagingId, review: r.review };
}
