import {
  isSafePackagePath,
  type LocalizedName,
  marketplaceEntryVersion,
  type PluginManifest,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, type OnModuleDestroy } from "@nestjs/common";
import { sql } from "kysely";
import { syncPluginAutomations } from "../automations/plugin-lifecycle.js";
import type { TranslationReport } from "../claude-code/report.js";
import type { KernelSchemaDb, SourceFormat } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { ExtensionAdmin } from "../extensions/admin-view.js";
import { ExtensionInstalls } from "../extensions/installs.js";
import { PluginInstallLock } from "../extensions/locks.js";
import { extensionSourcesQuery } from "../extensions/plugin-items.js";
import { captureSourceIntent, restoreSourceIntent } from "../extensions/source-intent.js";
import { audit } from "../identity/audit.js";
import { SuperAdminLock } from "../identity/super-admin.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { afterCommit } from "../infra/database/after-commit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { XactLock } from "../infra/database/xact-lock.js";
import { KernelEvents } from "../infra/events/kernel-events.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import type { HintPublisher } from "../invalidation/audiences.js";
import { InvalidationHints } from "../invalidation/invalidation-hints.js";
import { FetchOwners } from "../net/kernel-fetch-owner.js";
import { OrgLock } from "../orgs/org-lock.js";
import type { OfficialPublisherProof } from "../packages/official-publisher.js";
import { sameRepository } from "../packages/provenance.js";
import { assertNotPlatformDefault } from "../themes/theme-usage.js";
import { ConnectorEgress } from "../tools/connector-egress.js";
import {
  countInstalls,
  inAuthorOrder,
  itemConfirmations,
  itemScopeFacts,
  itemView,
  marketplaceLatest,
  versionUsable,
} from "./catalog-items.js";
import { retireCatalogDependencyEdges } from "./dependency-edges.js";
import { EFFECT_CANDIDATES_LOCK, oweEffectWork } from "./effect-work.js";
import {
  expandGitUrl,
  type GitLocation,
  type GitOptions,
  GitSourceError,
  gitErrorDetails,
  normalGitPath,
  readGitTreeAndOids,
  resolveGitCommit,
} from "./git-source.js";
import {
  fetchMarketplaceArchive,
  marketplaceNetPolicy,
  marketplaceUrlProblem,
  requireMarketplacePublisher,
} from "./marketplace-fetch.js";
import {
  assertEntryNotDeprecated,
  entryCompatible,
  entrySourceHost,
  HOST_VERSIONS,
  hostAllowed,
  loadMarketplaceEntry,
  MarketplacesService,
  pluginNameFrom,
} from "./marketplaces.service.js";
import type { Owner } from "./ownership.js";
import { switchOffItemConnectors } from "./plugin-connectors.js";
import {
  PluginImport,
  type PluginReview,
  type ReviewProvenance,
  type ReviewPublisher,
} from "./plugin-import.js";
import { officialPublisherIdentity } from "./provenance.js";
import { OFFICIAL_MARKETPLACE_ID, officialPublisherProofMode } from "./publisher-policy.js";
import { cancelPendingRequests } from "./request-rules.js";
import type { PluginScope } from "./scope.js";
import { newestFirst } from "./versions.js";

/** Item policy (C22): allow (default for new imports) / needs_approval / disabled (no new installs; existing ones stay). */
export type CatalogPolicy = "allow" | "needs_approval" | "disabled";

/** A catalog item (list entry). Every item is a plugin. */
export interface CatalogItemView {
  id: string;
  name: string;
  publisher: string;
  displayName: LocalizedName | null;
  /** The English description (the plugin.json description's `en`, or the plain string). */
  description: string;
  /**
   * The Chinese description of the latest version (its plugin.json `description.zh`, read from the
   * stored manifest); null without one. The UI shows it in Chinese, else `description`.
   */
  descriptionZh: string | null;
  /** The old item policy, kept for reading only (scope and `disabled` replaced it). */
  policy: CatalogPolicy;
  /** Who the plugin is offered to (`all` for a builtin plugin). */
  scope: PluginScope;
  /** The orgs of a `named` scope (empty otherwise). */
  scopeOrgs: string[];
  /** Shipped with the deployment (a required bootstrap plugin): scope `all`, never changed. */
  builtin: boolean;
  /** Stopped on the whole deployment by the super admin (its scope is kept). */
  disabled: boolean;
  /**
   * Orgs outside a `named` item's list see it as requestable (`not_offered`); false hides it from
   * them (spec §5.1 rule 1). Irrelevant for other scopes.
   */
  shownToOthers: boolean;
  /** The platform, or the org that owns it (ruling P3-1; deleted orgs by their name). */
  owner: Owner;
  /**
   * An org-owned item's owner shares it with other orgs (the share gate `owner = platform OR
   * shareable`, P3-1); false for platform items, which pass the gate anyway.
   */
  shareable: boolean;
  /** Organizations where the plugin is usable. */
  enabledOrgs: number;
  /**
   * Orgs whose admin switched it off while its scope is `all` (layering spec §4: on in every org
   * unless an org turned it off); 0 for other scopes and for builtin items.
   */
  offCount: number;
  /**
   * Its extension waits for a person's confirmation: not installed on the deployment, its
   * revision lacks a covering grant. Confirm with `POST items/:id/confirm`.
   */
  pending: boolean;
  latestVersion: string;
  /** Every version, newest first (semver; equal but for build metadata: the later import first). */
  versions: string[];
  /**
   * Orgs that installed it: orgs with an installed plugin install of the item, plus, when its latest
   * version has an extension, orgs that enabled that extension.
   */
  installs: number;
  /** The latest version's source (file / npm / marketplace). */
  source: string;
  /**
   * The marketplace an item was imported from (`official` or a custom marketplace id); null
   * when imported by hand or when that marketplace was deleted.
   */
  marketplaceId: string | null;
  /**
   * The item's highest compatible version in its marketplace (when enabled); null when the item was
   * not imported from a marketplace, the marketplace is disabled or the entry is gone.
   */
  latestMarketplaceVersion: string | null;
  /**
   * `latestMarketplaceVersion` is newer than the newest imported version (the UI shows "newer
   * version"; never imported automatically).
   */
  newerInMarketplace: boolean;
  /**
   * An entry of its marketplace has a version already imported, but its source now differs from
   * what was recorded (another commit or integrity): "content changed at the same version" (spec
   * §5.3). Importing it again records `<version>+git.<sha12>` / `+sha256.<12>`.
   */
  contentChanged: boolean;
  /** What the latest version's plugin.json brings (read-only; dependencies are not components). */
  componentCounts: ComponentCounts;
  /** The format the latest version was read from (`claude-code`: translated from Claude Code). */
  sourceFormat: SourceFormat;
  updatedAt: string;
}

/** The components of a plugin version, by kind (spec §3). */
export interface ComponentCounts {
  extension: 0 | 1;
  skills: number;
  connectorTemplates: number;
  agentTemplates: number;
  themes: number;
}

/**
 * A git source as recorded (spec §5.1: the actual host, repo and commit, and whether it follows a
 * branch, i.e. no commit was pinned). `path` is `.` for the repo root.
 */
export interface GitSourceDetail {
  host: string;
  repo: string;
  path: string;
  ref?: string;
  commit: string;
  followsBranch: boolean;
  /**
   * The git tree oid of the plugin's directory at `commit` (equal oids, equal files: a monorepo
   * commit that leaves the directory alone keeps it). Absent before phase A1 task 4's fix round.
   */
  tree?: string;
}

/** Where a catalog version came from: a git location, an archive URL (origin + path), an npm registry. */
export type SourceDetail =
  | GitSourceDetail
  | { url: string }
  | { registry: string; publisherProof?: OfficialPublisherProof };

/** The source kinds of a catalog version. */
export type CatalogVersionSource = "file" | "npm" | "marketplace" | "git" | "bootstrap";

/** One version of an item. */
export interface CatalogItemVersionView {
  version: string;
  source: CatalogVersionSource;
  sourceRef: string;
  integrity: string | null;
  /** The content digest of the imported files (null for a version imported before phase A1). */
  contentDigest: string | null;
  /** Where it came from (null for an upload, or a version imported before phase A1). */
  sourceDetail: SourceDetail | null;
  /** The normalized plugin.json (skills and connector templates listed). */
  manifest: PluginManifest;
  /** Files stored under the version's object prefix (skills, connector templates, icons). */
  files: { path: string; size: number; sha256: string }[];
  size: number;
  /** The extension's package in the package store (null without an extension). */
  extensionSha256: string | null;
  /** `claude-code`: translated from a Claude Code plugin. */
  sourceFormat: SourceFormat;
  /** The translation report of a Claude Code plugin (null for a native plugin). */
  translation: TranslationReport | null;
  /** The root LICENSE text (null without one, or before phase B). */
  licenseText: string | null;
  /** The root LICENSE was longer than 64 KiB (or not UTF-8), so `licenseText` is null. */
  licenseTruncated: boolean;
  importedBy: string | null;
  importedAt: string;
}

/** Item detail (deleted items included: `deletedAt` set). */
export interface CatalogItemDetail {
  /** `packageName` is null for a git plugin without package.json. */
  item: CatalogItemView & {
    packageName: string | null;
    deletedAt: string | null;
    /**
     * The version the platform's components come from (spec §7.1): set by the import that created
     * the item and by each platform update; importing a newer version does not move it.
     */
    platformVersion: string;
  };
  versions: CatalogItemVersionView[];
}

/** Audits carry the PAT when a personal token made the call. */
export interface ActorOpts {
  actorTokenId?: string;
  /** Merged into the audit detail (a write made through the Platform tool: `via`, …). */
  auditDetail?: Record<string, unknown>;
}

/**
 * The marketplace's permission summary differs from the keys computed from the package (a warning,
 * never a refusal; C26): `missing` = asked by the package, not listed; `extra` = listed, not asked.
 * null when they agree, the marketplace gave no summary or the plugin has no extension.
 */
export type PermissionsMismatch = { missing: string[]; extra: string[] } | null;

/**
 * The result of {@link CatalogService.importFromMarketplace}: a staging id and the review (HTTP
 * 200), confirmed with `POST /api/v1/admin/catalog/imports/:stagingId/confirm`.
 */
export interface MarketplaceImportResult {
  stagingId: string;
  review: PluginReview;
  permissionsMismatch: PermissionsMismatch;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const notFound = () => new ApiError("catalog.item_not_found", "Catalog item not found");
/** An archive URL as recorded (origin + path): a query string or fragment may carry a token. */
export const archiveRef = (url: string): string => {
  const u = new URL(url);
  return `${u.origin}${u.pathname}`;
};

/**
 * A git read failure as an API error (the network rule's code when net/ refused), with details
 * naming the host, repo, ref or commit and refused entry ({@link gitErrorDetails}).
 */
function gitApiError(e: unknown, loc: GitLocation): unknown {
  if (!(e instanceof GitSourceError)) return e;
  return new ApiError(e.netCode ?? e.code, e.message, [gitErrorDetails(e, loc)]);
}

/** `<host>/<owner>` of a repo URL (the publisher of a skills-only plugin without a marketplace owner). */
export function repoOwner(url: string): string {
  const u = new URL(url);
  const segs = u.pathname.split("/").filter((s) => s !== "");
  return segs.length > 1 ? `${u.host}/${segs[0]}` : u.host;
}

/**
 * The version of a git plugin that has none (spec §5.3): `0.0.0-git.g<sha12>`. The `g` keeps the
 * prerelease identifier alphanumeric: twelve hex characters that happen to be all digits with a
 * leading zero are not valid semver.
 */
export const gitFallbackVersion = (commit: string): string => `0.0.0-git.g${commit.slice(0, 12)}`;

/**
 * The recorded git location and the `source_ref` text of a git import. A marketplace `path` entry
 * passes the marketplace's URL, ref and the entry's path with `pinned` false; the bootstrap step
 * records an extra-manifest git entry with the same arguments, so both are one source.
 */
export function marketplaceGitSource(
  loc: GitLocation,
  read: { commit: string; tree: string | undefined },
  pinned: boolean,
): { detail: GitSourceDetail; ref: string } {
  const commit = read.commit;
  const u = new URL(loc.url);
  const path = normalGitPath(loc.path);
  return {
    detail: {
      host: u.host,
      repo: u.pathname.replace(/^\/+/, ""),
      path,
      ...(loc.ref !== undefined && !pinned && { ref: loc.ref }),
      commit,
      followsBranch: !pinned,
      ...(read.tree !== undefined && { tree: read.tree }),
    },
    ref: `${u.origin}${u.pathname}@${commit}${path === "." ? "" : `:${path}`}`,
  };
}

/** Default / largest page size of the list. */
export const CATALOG_LIST_DEFAULT_LIMIT = 200;
export const CATALOG_LIST_MAX_LIMIT = 1000;

/**
 * Platform catalog items (D9 / C21 / C22, `/api/v1/admin/catalog/*`, super admins only). One
 * kind: every item is a plugin (spec §4), imported through {@link PluginImport} (prepare -> confirm,
 * one review, whose confirm installs the plugin's extension); this service lists and shows items,
 * deletes, and prepares marketplace imports (scope and disable: `CatalogScopeService`). Stateless,
 * shared by every replica.
 */
@Injectable()
export class CatalogService implements OnModuleDestroy {
  /**
   * Archive downloads and publisher proofs (no credential, or the deployment's npm token); each
   * Git read gets its own operation owner for its marketplace or import credential.
   * Sharing one pool is safe: nothing authenticates a connection. A credential rides only in its
   * own request's header, added by the call site's same-origin rule (packages/npm.ts), and the
   * pool keys clients by origin. So requests without a credential and requests with the npm
   * token may share it, and it stays in use after the token rotates (the next request carries
   * the new one; no client retains the old).
   */
  private readonly transport = new FetchOwners();

  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    /** The super admin lock (identity/super-admin.ts): joins the caller's transaction. */
    @Inject(SuperAdminLock) private readonly adminLock: SuperAdminLock,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(ExtensionInstalls) private readonly installs: ExtensionInstalls,
    /** The deployment's extensions with their approvals (what is pending confirmation). */
    @Inject(ExtensionAdmin) private readonly admin: ExtensionAdmin,
    /** Plugin import (a marketplace entry goes through its prepare). */
    @Inject(PluginImport) private readonly pluginImport: PluginImport,
    /** The token of a custom marketplace (sent only to its URL's origin). */
    @Inject(MarketplacesService) private readonly marketplaces: MarketplacesService,
    /** Serializes a claim release with an install of that name still committing (F10). */
    @Inject(PluginInstallLock) private readonly installLock: PluginInstallLock,
    /** The orgs whose connectors a delete switches off, locked before the item (ruling P3-50). */
    @Inject(OrgLock) private readonly orgLock: OrgLock,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(XactLock) private readonly xactLock: XactLock,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(KernelEvents) private readonly events: KernelEvents,
    @Inject(InvalidationHints) private readonly hints: HintPublisher,
    @Inject(ConnectorEgress) private readonly egress: ConnectorEgress,
  ) {}

  onModuleDestroy(): void {
    this.transport.close();
  }

  /** The kernel-schema handle of the current context (the transaction, else the pool). */
  private get db(): KernelSchemaDb {
    return this.kdb.db;
  }

  /** Downloads a marketplace archive source, verified against its integrity. */
  private fetchArchive(
    archive: { url: string; integrity: string },
    signal?: AbortSignal,
  ): Promise<{ bytes: Uint8Array; integrity: string }> {
    const config = this.config.get();
    return fetchMarketplaceArchive(archive, {
      maxBytes: config.packages.maxBytes,
      timeoutMs: 120_000,
      net: marketplaceNetPolicy(config),
      ...(signal !== undefined && { signal }),
      fetch: this.transport.fetch,
    });
  }

  /**
   * Prepares the import of one marketplace entry (C25 / C26, spec §5.2): `version` defaults to the
   * newest compatible version the marketplace lists for `name`; the entry must be compatible with
   * the host (`marketplace.incompatible`) and not deprecated (`marketplace.entry_deprecated`, 409; the
   * confirm does not read the marketplace again); an npm source is downloaded from the configured registry
   * and an archive source from its URL, both always verified against the marketplace's integrity
   * (`marketplace.integrity_mismatch`, nothing written). A `path` source is read from the git
   * marketplace's repository at its last refreshed commit (an http marketplace has none:
   * `marketplace.path_unsupported`); a `git` source at its pinned `commit`, else at its `ref`'s head
   * now, recorded; both through {@link PluginImport.prepareGit} with source `git` and
   * `source_detail` (host, repo, path, ref, commit, followsBranch). A git / archive host outside
   * `marketplaces.allowedHosts` -> `marketplace.host_not_allowed`. The marketplace token goes only
   * to the marketplace URL's origin. The package must match the entry (name, version, npm package:
   * `marketplace.package_mismatch`), then the same review as any plugin import
   * ({@link PluginImport.prepare}) with source `marketplace` (ref `<marketplaceId>:<npm>@<version>`
   * or `<marketplaceId>:<archive URL>`; git: `<marketplaceId>:<repo>@<commit>[:<path>]`), confirmed with
   * `POST /api/v1/admin/catalog/imports/:stagingId/confirm`. Marketplace missing ->
   * `marketplace.not_found`; disabled, or the entry / version missing -> `marketplace.entry_not_found`.
   */
  async importFromMarketplace(
    actor: string,
    input: { marketplaceId: string; name: string; version?: string },
    opts: ActorOpts & { signal?: AbortSignal } = {},
  ): Promise<MarketplaceImportResult> {
    const config = this.config.get();
    const { entry, marketplace, claude } = await loadMarketplaceEntry(
      this.db,
      config,
      input.marketplaceId,
      input.name,
      input.version,
    );
    const version = marketplaceEntryVersion(entry);
    if (!entryCompatible(entry)) {
      throw new ApiError(
        "marketplace.incompatible",
        `${entry.name}${version !== null ? `@${version}` : ""} needs kernel >= ${entry.minKernel}; this deployment runs kernel ${HOST_VERSIONS.kernel}`,
      );
    }
    assertEntryNotDeprecated(entry);
    const src = entry.source;
    const official = marketplace.builtin && input.marketplaceId === OFFICIAL_MARKETPLACE_ID;
    if (official && !("npm" in src)) {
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
    let staged: Awaited<ReturnType<PluginImport["prepare"]>>;
    if ("npm" in src || "archive" in src) {
      let got: { bytes: Uint8Array; integrity: string };
      let ref: string;
      let detail: SourceDetail;
      let provenance: ReviewProvenance | undefined;
      // The revision's publisher evidence for its permission review (plan task 1.3a): the
      // official proof under require, pin-only under the official pin-only policy (#1368), the
      // attestations verified as any publisher elsewhere; none for an archive
      let publisher: ReviewPublisher | undefined;
      if ("npm" in src) {
        got = await this.installs.fetchMarketplacePackage(
          { package: src.npm.package, version: src.npm.version, integrity: src.npm.integrity },
          opts.signal,
        );
        ref = `${input.marketplaceId}:${src.npm.package}@${src.npm.version}`;
        detail = { registry: new URL(config.packages.npmRegistry).origin };
        if (official && (await officialPublisherProofMode(this.db)) === "require") {
          const publisherProof = await requireMarketplacePublisher(
            config,
            { name: src.npm.package, version: src.npm.version, integrity: got.integrity },
            opts.signal,
            this.transport.fetch,
          );
          detail.publisherProof = publisherProof;
          provenance = { provenance: publisherProof };
          publisher = {
            evidence: { evidence: "verified", identity: officialPublisherIdentity() },
            digest: publisherProof.evidenceDigest,
          };
        } else if (official) {
          publisher = { evidence: { evidence: "pin_only" } };
          provenance = {
            provenance: {
              checked: false,
              reason: "The platform uses SHA-512 pins for the official marketplace",
              reasonCode: "official_pin_only",
            },
          };
        } else {
          const revision = {
            package: src.npm.package,
            version: src.npm.version,
            integrity: got.integrity,
          };
          const { provenance: p, publisher: evidence } = await this.installs.npmEvidence(
            revision,
            opts.signal,
          );
          publisher = evidence;
          // A git marketplace may point to packages built in a different repository.
          const mismatch =
            p.checked &&
            marketplace.form === "git" &&
            !sameRepository(p.repository, marketplace.url);
          provenance = { provenance: p, ...(mismatch && { warning: "repository_mismatch" }) };
        }
      } else {
        got = await this.fetchArchive(src.archive, opts.signal);
        ref = `${input.marketplaceId}:${archiveRef(src.archive.url)}`;
        detail = { url: archiveRef(src.archive.url) };
      }
      staged = await this.pluginImport.prepare(
        actor,
        got.bytes,
        {
          kind: "marketplace",
          ref,
          integrity: got.integrity,
          marketplaceId: input.marketplaceId,
          detail,
        },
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
    } else {
      // path: the marketplace's own repo at its last refresh; git: the entry's repo
      let loc: GitLocation;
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
        loc = { url: marketplace.url, commit: marketplace.lastCommit, path: src.path };
      } else {
        loc = {
          url: src.git.url,
          ...(src.git.ref !== undefined && { ref: src.git.ref }),
          ...(src.git.commit !== undefined && { commit: src.git.commit }),
          ...(src.git.path !== undefined && { path: src.git.path }),
        };
      }
      const { token, username } = marketplace.builtin
        ? {}
        : await this.marketplaces.credentials(input.marketplaceId);
      const read = await this.readGit(loc, {
        ...(token !== undefined && {
          token,
          tokenOrigin: new URL(marketplace.url).origin,
          ...(username !== undefined && { username }),
        }),
        ...(opts.signal !== undefined && { signal: opts.signal }),
      });
      // path entries follow the marketplace's ref; git entries follow theirs unless a commit is pinned
      const pinned = "git" in src && src.git.commit !== undefined;
      const where = marketplaceGitSource(
        "path" in src && marketplace.ref !== null ? { ...loc, ref: marketplace.ref } : loc,
        read,
        pinned,
      );
      staged = await this.pluginImport.prepareGit(
        actor,
        read.files,
        {
          kind: "git",
          ref: `${input.marketplaceId}:${where.ref}`,
          marketplaceId: input.marketplaceId,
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
    return {
      stagingId: staged.stagingId,
      review: staged.review,
      permissionsMismatch: staged.permissionsMismatch,
    };
  }

  /**
   * Prepares the import of one plugin straight from git (spec §5.1, a one-off like an upload: no
   * marketplace is created and no updates are tracked): `url` is an https git URL or `owner/repo`
   * (GitHub), `ref` a branch / tag / commit (default the remote HEAD), `path` the plugin's directory
   * (default the root). The commit is resolved and recorded (`source_detail`), then the same review
   * as any plugin import. A skills-only directory without plugin.json is named after the last
   * segment of `path` (else of the repo URL) and published by the repo owner.
   */
  async importFromGit(
    actor: string | null,
    input: { url: string; ref?: string; path?: string },
    opts: ActorOpts & { signal?: AbortSignal; operator?: true } = {},
  ): Promise<{ stagingId: string; review: PluginReview }> {
    const url = expandGitUrl(input.url);
    const problem = marketplaceUrlProblem(
      url,
      this.config.get().marketplaces.allowInsecureLoopback,
    );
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
    const read = await this.readGit(loc, opts.signal !== undefined ? { signal: opts.signal } : {});
    const pinned = input.ref !== undefined && /^[0-9a-f]{40}$/i.test(input.ref);
    const where = marketplaceGitSource(loc, read, pinned);
    const segment =
      where.detail.path === "."
        ? (new URL(url).pathname
            .split("/")
            .filter((s) => s !== "")
            .pop() ?? "plugin")
        : (where.detail.path.split("/").pop() as string);
    const r = await this.pluginImport.prepareGit(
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

  /** Resolves the commit and reads the plugin's files; git failures become API errors. */
  private async readGit(
    loc: GitLocation,
    o: Pick<GitOptions, "token" | "tokenOrigin" | "username"> & { signal?: AbortSignal },
  ): Promise<{ commit: string; files: Map<string, Uint8Array>; tree: string | undefined }> {
    const config = this.config.get();
    const options: GitOptions = {
      net: marketplaceNetPolicy(config),
      maxBytes: config.packages.maxBytes,
      signal: o.signal ?? new AbortController().signal,
      ...(o.token !== undefined && { token: o.token }),
      ...(o.tokenOrigin !== undefined && { tokenOrigin: o.tokenOrigin }),
      ...(o.username !== undefined && { username: o.username }),
    };
    try {
      // one owner per read: the resolve and the read share it under this read's credential
      return await this.transport.run(async (fetch) => {
        const commit = await resolveGitCommit(loc, { ...options, fetch });
        const dir = normalGitPath(loc.path);
        const read = await readGitTreeAndOids(
          { ...loc, commit },
          { ...options, fetch, trees: () => [dir] },
        );
        return { commit, files: read.files, tree: read.trees.get(dir) };
      });
    } catch (e) {
      throw gitApiError(e, loc);
    }
  }

  /**
   * Item list (deleted items excluded by default), ordered by name, id. Paging: `limit`
   * defaults to {@link CATALOG_LIST_DEFAULT_LIMIT}, at most {@link CATALOG_LIST_MAX_LIMIT}, `offset`
   * defaults to 0; use the returned array directly when only the first page is needed.
   */
  async list(
    q: { includeDeleted?: boolean; limit?: number; offset?: number; pending?: boolean } = {},
  ): Promise<CatalogItemView[]> {
    return (await this.page(q)).items;
  }

  /** Same as {@link list}, plus the offset of the next page (null when there is none). */
  async page(
    q: { includeDeleted?: boolean; limit?: number; offset?: number; pending?: boolean } = {},
  ): Promise<{ items: CatalogItemView[]; nextOffset: number | null }> {
    // `pending`: every item waiting for a confirmation (one list, not paged: the pending set is small)
    if (q.pending === true) {
      const all = await this.page({
        ...(q.includeDeleted && { includeDeleted: true }),
        limit: CATALOG_LIST_MAX_LIMIT,
      });
      const items = [...all.items];
      let next = all.nextOffset;
      while (next !== null) {
        const more = await this.page({
          ...(q.includeDeleted && { includeDeleted: true }),
          limit: CATALOG_LIST_MAX_LIMIT,
          offset: next,
        });
        items.push(...more.items);
        next = more.nextOffset;
      }
      return { items: items.filter((i) => i.pending), nextOffset: null };
    }
    const limit = Math.min(
      Math.max(1, q.limit ?? CATALOG_LIST_DEFAULT_LIMIT),
      CATALOG_LIST_MAX_LIMIT,
    );
    const offset = Math.max(0, q.offset ?? 0);
    let query = this.db
      .selectFrom("catalog_items")
      .selectAll()
      .orderBy("name")
      .orderBy("id")
      .limit(limit + 1)
      .offset(offset);
    if (!q.includeDeleted) query = query.where("deleted_at", "is", null);
    const rows = await query.execute();
    const nextOffset = rows.length > limit ? offset + limit : null;
    const items = rows.slice(0, limit);
    if (items.length === 0) return { items: [], nextOffset: null };
    const versions = await this.db
      .selectFrom("catalog_item_versions")
      .select([
        "item_id",
        "version",
        "source",
        "source_ref",
        "extension_sha256",
        "integrity",
        "source_detail",
        "imported_at",
        "manifest",
        "source_format",
        "applied_at",
      ])
      .where(
        "item_id",
        "in",
        items.map((i) => i.id),
      )
      .execute();
    const platformOwned = new Set(items.filter((i) => i.owner_org_id === null).map((i) => i.id));
    const byItem = new Map<string, (typeof versions)[number][]>();
    for (const v of versions) {
      // a platform item offers only versions it may use (a transferred org item's rejected or
      // never-applied uploads stay out, ruling P3-52)
      if (platformOwned.has(v.item_id) && !versionUsable(v)) continue;
      const list = byItem.get(v.item_id) ?? [];
      list.push(v);
      byItem.set(v.item_id, list);
    }
    const installs = await countInstalls(
      this.db,
      items.map((item) => item.id),
    );
    const latest = await marketplaceLatest(this.db, this.config.get(), items, byItem);
    const facts = await itemScopeFacts(
      this.db,
      items,
      await itemConfirmations(this.admin, items, byItem),
    );
    return {
      items: items.map((i) =>
        itemView(
          i,
          byItem.get(i.id) ?? [],
          installs.get(i.id) ?? 0,
          latest.get(i.id),
          facts.get(i.id),
        ),
      ),
      nextOffset,
    };
  }

  /** Item detail (with every version; deleted items too). Missing -> `catalog.item_not_found`. */
  async get(itemId: string): Promise<CatalogItemDetail> {
    if (!UUID_RE.test(itemId)) throw notFound();
    const item = await this.db
      .selectFrom("catalog_items")
      .selectAll()
      .where("id", "=", itemId)
      .executeTakeFirst();
    if (!item) throw notFound();
    const rows = (
      await this.db
        .selectFrom("catalog_item_versions")
        .selectAll()
        .where("item_id", "=", itemId)
        .execute()
    ).filter((v) => item.owner_org_id !== null || versionUsable(v));
    rows.sort((a, b) =>
      newestFirst(
        { version: a.version, importedAt: a.imported_at },
        { version: b.version, importedAt: b.imported_at },
      ),
    );
    const byItem = new Map([[item.id, rows]]);
    const installs = await countInstalls(this.db, [item.id]);
    const latest = await marketplaceLatest(this.db, this.config.get(), [item], byItem);
    const facts = await itemScopeFacts(
      this.db,
      [item],
      await itemConfirmations(this.admin, [item], byItem),
    );
    return {
      item: {
        ...itemView(
          item,
          rows,
          installs.get(item.id) ?? 0,
          latest.get(item.id),
          facts.get(item.id),
        ),
        packageName: item.package_name,
        deletedAt: item.deleted_at?.toISOString() ?? null,
        platformVersion: item.platform_synced_version ?? item.latest_version,
      },
      versions: rows.map((v) => ({
        version: v.version,
        source: v.source,
        sourceRef: v.source_ref,
        integrity: v.integrity,
        contentDigest: v.content_digest,
        sourceDetail: (v.source_detail as SourceDetail | null) ?? null,
        manifest: inAuthorOrder(v.manifest, v.appearance_order) as PluginManifest,
        files: v.files,
        size: Number(v.size),
        extensionSha256: v.extension_sha256,
        sourceFormat: v.source_format,
        translation: (v.translation as TranslationReport | null) ?? null,
        licenseText: v.license_text,
        licenseTruncated: v.license_truncated,
        importedBy: v.imported_by,
        importedAt: v.imported_at.toISOString(),
      })),
    };
  }

  /**
   * Deletes the item (soft delete, audit `catalog.removed`; requests still pending are cancelled in
   * the same transaction): versions and stored files are kept (installed components still refer to
   * them), its themes are soft-deleted (nothing refers to their rows), organizations no longer see
   * it; the same name can later be imported again as a new item. Deleted / missing -> `catalog.item_not_found`. A platform plugin whose extension is
   * still enabled on the deployment -> 409 `catalog.extension_enabled` (details
   * `[{ extension, displayName }]`): turn it off on the extension's page first, as an uninstall
   * requires. A disabled extension keeps its install record (the super admin uninstalls it on the
   * extension's page); an org-owned item's extension is taken out by `OwnedPluginCleanup`, the job
   * the removal owes ({@link removeIn}).
   */
  async remove(actor: string, itemId: string, opts: ActorOpts = {}): Promise<void> {
    if (!UUID_RE.test(itemId)) throw notFound();
    await this.writeRemove(actor, itemId, opts);
  }

  /**
   * The precheck of {@link remove} (the Platform tool's `plugins.delete`): throws what the delete
   * would throw for an enabled extension; read-only, no locks.
   */
  async assertRemovable(itemId: string): Promise<void> {
    if (!UUID_RE.test(itemId)) throw notFound();
    await this.assertExtensionDisabled(this.kdb.db, itemId);
  }

  @Transactional()
  private async writeRemove(actor: string, itemId: string, opts: ActorOpts): Promise<void> {
    await this.xactLock.lock(EFFECT_CANDIDATES_LOCK);
    await this.adminLock.lockAndAuthorize(actor);
    // The orgs whose connectors the delete switches off, sorted, before the item (the global lock
    // order, ruling P3-50, as the platform plugin update takes them)
    await this.lockConnectorOrgs(itemId);
    // The item row before the install lock the check below takes (the global lock order: the
    // item, then the install lock, ruling P3-50; also the item before its theme rows in removeIn)
    await this.db
      .selectFrom("catalog_items")
      .select("id")
      .where("id", "=", itemId)
      .forUpdate()
      .execute();
    const names = await this.db
      .selectFrom(extensionSourcesQuery(this.db).as("source"))
      .select("source.plugin")
      .where("source.item_id", "=", itemId)
      .union(this.db.selectFrom("catalog_items").select("name as plugin").where("id", "=", itemId))
      .orderBy("plugin")
      .execute();
    for (const { plugin } of names) await this.installLock.lock(plugin);
    await this.assertExtensionDisabled(this.db, itemId);
    if ((await this.removeIn(actor, itemId, opts)) === null) throw notFound();
  }

  /**
   * Locks, in sorted order, the live orgs with live connectors made from the item's connector
   * templates (a deleted org is skipped).
   */
  // org-filter: the super admin's delete of a catalog item reaches its template connectors in
  // every org by design; this only collects their orgs to lock them
  private async lockConnectorOrgs(itemId: string): Promise<void> {
    const rows = await this.db
      .selectFrom("connectors as c")
      .innerJoin("platform_connector_templates as t", "t.id", "c.platform_template_id")
      .select("c.org_id")
      .distinct()
      .where("t.catalog_item_id", "=", itemId)
      .where("c.deleted_at", "is", null)
      .execute();
    for (const orgId of rows.map((r) => r.org_id).sort()) await this.orgLock.tryLock(orgId);
  }

  /**
   * A live platform item whose extension (the install of the item's name from its package) is
   * enabled -> 409 `catalog.extension_enabled`. The removal holds the extension install locks
   * while checking and retiring the item.
   */
  private async assertExtensionDisabled(db: KernelSchemaDb, itemId: string): Promise<void> {
    const item = await db
      .selectFrom("catalog_items")
      .select(["name", "package_name", "owner_org_id", "display_name"])
      .where("id", "=", itemId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (!item || item.owner_org_id !== null) return;
    const install = await db
      .selectFrom("extension_installs as x")
      .innerJoin("extension_packages as p", "p.sha256", "x.sha256")
      .select(["x.desired_state", "p.package_name"])
      .where("x.name", "=", item.name)
      .executeTakeFirst();
    if (install === undefined || install.desired_state !== "enabled") return;
    if (item.package_name !== null && install.package_name !== item.package_name) return;
    throw new ApiError(
      "catalog.extension_enabled",
      `The extension "${item.name}" of this plugin is enabled on the deployment; turn it off on the extension's page first, then delete the plugin`,
      [{ extension: item.name, displayName: item.display_name ?? null }],
    );
  }

  /**
   * The soft delete of {@link remove} in the caller's transaction, without its super admin check
   * (pre-flight F14: the super admin's remove and an owner's delete or an org deletion,
   * `OwnedItems.transferOrRemove`, share it): sets `deleted_at` and soft-deletes its themes.
   * The platform default theme prevents removal with 409 `theme.platform_default`.
   * pending requests cancelled, and `catalog.removed` audited (`actor` null: the kernel). Returns
   * the removed item's name, or null when it is gone already.
   */
  @Transactional({ propagation: "mandatory" })
  async removeIn(
    actor: string | null,
    itemId: string,
    opts: ActorOpts & { reason?: string } = {},
  ): Promise<{ name: string } | null> {
    const t = this.db;
    const now = sql<Date>`now()` as unknown as Date;
    // Its themes go with it: refused while one is the platform default (themes spec §7), before
    // anything is written
    // (the theme rows FOR UPDATE first: the theme lock order is item, theme row, `uiTheme`)
    const themes = await t
      .selectFrom("platform_themes")
      .select("id")
      .where("catalog_item_id", "=", itemId)
      .where("deleted_at", "is", null)
      .forUpdate()
      .execute();
    await assertNotPlatformDefault(
      t,
      themes.map((r) => r.id),
      () => "gone",
    );
    const sources = await t
      .selectFrom(extensionSourcesQuery(t).as("source"))
      .select("plugin")
      .where("item_id", "=", itemId)
      .orderBy("plugin")
      .execute();
    const sourceIntent = new Map<string, Awaited<ReturnType<typeof captureSourceIntent>>>();
    for (const { plugin } of sources) {
      await this.installLock.lock(plugin);
      sourceIntent.set(plugin, await captureSourceIntent(t, plugin, "retire"));
    }
    const row = await t
      .updateTable("catalog_items")
      .set({
        deleted_at: now,
        updated_at: now,
      })
      .where("id", "=", itemId)
      .where("deleted_at", "is", null)
      .returning(["name", "owner_org_id"])
      .executeTakeFirst();
    if (!row) return null;
    // Its themes go with it (themes spec §6): nothing refers to a theme row (a theme picked by an
    // org or a person is an id that falls back once no live theme has it)
    await t
      .updateTable("platform_themes")
      .set({ deleted_at: now, updated_at: now })
      .where("catalog_item_id", "=", itemId)
      .where("deleted_at", "is", null)
      .execute();
    // Its connectors are switched off with it, as an uninstall switches them off (spec §5 rule 8):
    // endpoint and credentials stay, and an import of the same plugin again relinks them to the
    // new item, whose install switches them back on (`relinkDeletedItemConnectors`). The super
    // admin's delete locked their orgs first; an owner's delete or an org deletion removes an
    // item no other org uses (P3-19), so its connectors are the owner org's, already locked
    await switchOffItemConnectors(t, this.hints, itemId, this.egress);
    // its members' automations pause (`plugin_off`), kept like the rest of an uninstall
    await syncPluginAutomations(t, this.outbox);
    // Pending requests for a deleted item are pointless: cancel them in the same transaction
    await cancelPendingRequests(t, this.hints, { itemId }, actor, "item_removed", opts);
    await audit(t, {
      actorAccountId: actor,
      ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
      // an org-owned item's removal shows in its owner org's audit log too
      ...(row.owner_org_id !== null && { orgId: row.owner_org_id }),
      action: "catalog.removed",
      target: itemId,
      detail: {
        name: row.name,
        ...(row.owner_org_id !== null && { ownerOrgId: row.owner_org_id }),
        ...(opts.reason !== undefined && { reason: opts.reason }),
        ...opts.auditDetail,
      },
    });
    for (const [plugin, before] of sourceIntent) {
      await restoreSourceIntent(t, plugin, before, actor);
    }
    await oweEffectWork(this.outbox, t, { itemIds: [itemId] });
    await retireCatalogDependencyEdges(t, itemId);
    afterCommit(() => this.events.emit("catalog.org-intent-changed", {}));
    return { name: row.name };
  }
}
