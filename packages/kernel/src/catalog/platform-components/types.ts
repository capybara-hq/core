import { randomUUID } from "node:crypto";
import type {
  AgentTemplate,
  ConnectorTemplateFile,
  ParsedTheme,
  PluginManifest,
} from "@capybara-hq/plugin-sdk";
import type { SkillManifest, SourceFormat } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import type { SkillPackageFile } from "../../skills/package.js";
import { skillFilesDigest } from "../catalog-content.js";

/** A skill, agent template or theme version a sync wrote (`from` null: the component was created). */
export interface ChangedRef {
  kind: "skill" | "agent_template" | "theme";
  id: string;
  name: string;
  from: number | null;
  to: number;
}

/**
 * A connector template a sync wrote. Connector templates carry the catalog version that last
 * changed them (`platform_connector_templates.current_version` is text), so `from` / `to` are
 * catalog versions; `name` is the template id (the file's base name).
 */
export interface ChangedConnectorTemplateRef {
  kind: "connector_template";
  id: string;
  name: string;
  from: string | null;
  to: string;
}

/** What `PlatformComponents.applySyncIn` changed (unchanged components are not listed). */
export interface PlatformSyncResult {
  skills: ChangedRef[];
  agentTemplates: ChangedRef[];
  connectorTemplates: ChangedConnectorTemplateRef[];
  themes: ChangedRef[];
}

/** The prefix (in `deployment/`) of a platform skill version's files. */
export const platformSkillPrefix = (id: string, version: number): string =>
  `platform/skills/${id}/${version}/`;

/** The prefix (in `deployment/`) of a platform agent template version's file. */
export const platformAgentTemplatePrefix = (id: string, version: number): string =>
  `platform/agent-templates/${id}/${version}/`;

/**
 * A fresh prefix (in `deployment/`) for a version written before its transaction (ruling P3-45):
 * `<id>/<version>-<uuid>/`, so two writers racing for one version number never overwrite each
 * other's objects, and the loser's are deleted after its transaction failed.
 */
export const uniqueVersionPrefix = (base: string): string =>
  `${base.slice(0, -1)}-${randomUUID()}/`;

/**
 * The prefix (in `deployment/`) of the files a plugin sync writes for a component version:
 * `platform/<kind>/sha256-<digest>/`, the digest of the files' paths and contents
 * ({@link skillFilesDigest}). The files are copied before the transaction that writes the rows (no
 * storage call holds a row lock), so the same content always lands on the same keys: a sync or an
 * import that is retried after its transaction rolled back writes nothing new, and versions with
 * the same content share their objects. Objects are immutable and nothing deletes them (versions
 * are kept), so an import that rolled back leaves at most objects a later import of that content
 * reuses. Stored on the version row; readers use the stored prefix, so rows written before keep
 * theirs.
 */
export const contentPrefix = (
  kind: "skills" | "agent-templates" | "themes",
  files: { path: string; sha256: string }[],
): string => `platform/${kind}/sha256-${skillFilesDigest(files)}/`;

/** The live component a plan was made against (absent: the plan creates it). */
export interface Base<V> {
  id: string;
  version: V;
}

export interface SkillStep {
  name: string;
  base: Base<number> | undefined;
  id: string;
  to: number;
  prefix: string;
  files: SkillPackageFile[];
  manifest: SkillManifest;
}

export interface TemplateStep {
  name: string;
  base: Base<number> | undefined;
  id: string;
  to: number;
  prefix: string;
  file: SkillPackageFile;
  template: AgentTemplate;
}

export interface ThemeStep {
  /** The theme id. */
  name: string;
  base: Base<number> | undefined;
  /** The platform row id. */
  id: string;
  to: number;
  /** null: the theme has no assets. */
  prefix: string | null;
  /** Fonts and logo, sanitized (paths relative to the plugin root). */
  files: SkillPackageFile[];
  theme: ParsedTheme;
}

export interface ConnectorTemplateStep {
  name: string;
  base: Base<string> | undefined;
  id: string;
  file: ConnectorTemplateFile;
}

/** A planned sync (see {@link PreparedSync}). */
export interface SyncPlan {
  itemId: string;
  plugin: string;
  version: string;
  sourceFormat: SourceFormat;
  skills: SkillStep[];
  agentTemplates: TemplateStep[];
  connectorTemplates: ConnectorTemplateStep[];
  themes: ThemeStep[];
}

/** A component changed between the plan and its write (a concurrent sync): plan again. */
export class PlanStale extends Error {}

/**
 * A sync planned and its files copied (`PlatformComponents.prepareSync`,
 * `PlatformComponents.prepareImport`), waiting for its rows
 * (`PlatformComponents.applySyncIn`). Opaque outside this module but for the item and the
 * catalog version it was planned for.
 */
export interface PreparedSync {
  readonly plan: SyncPlan;
}

/**
 * The catalog version a sync plans from: its row, or a staged import whose row its transaction
 * is about to write (the files are in object storage under `objectPrefix` already).
 */
export interface SyncSource {
  itemId: string;
  /** The plugin (the catalog item's name). */
  plugin: string;
  version: string;
  manifest: PluginManifest;
  objectPrefix: string | null;
  files: { path: string; size: number; sha256: string }[];
  sourceFormat: SourceFormat;
}

/** A component version written by an upload (`PlatformComponents.uploadSkillVersion`). */
export interface UploadedComponentVersion {
  kind: "skill" | "agent_template";
  id: string;
  name: string;
  /** The version written (`current_version` after the upload). */
  version: number;
}

/**
 * The owner's next version of a skill it promoted (ruling P3-4), its files written
 * (`PlatformComponents.prepareOwnerVersion`), waiting for its row
 * (`PlatformComponents.addOwnerVersionIn`).
 */
export interface OwnerVersion {
  readonly platformId: string;
  /** The version it becomes (the platform row's current version + 1 when prepared). */
  readonly to: number;
  readonly prefix: string;
}

/** Who uploads (the super admin; `actorTokenId` when through a personal access token). */
export interface UploadActor {
  accountId: string;
  actorTokenId?: string;
  /** Added to the audit detail (the Platform tool's `via`). */
  auditDetail?: Record<string, unknown>;
}

/** 409 `catalog.not_owned`: an org's own promoted item is versioned by its owner only (P3-48). */
export const ownedByOrg = (what: string, name: string): ApiError =>
  new ApiError(
    "catalog.not_owned",
    `The ${what} ${name} belongs to an organization that shared it: only that organization uploads its versions`,
  );

/** An org's own item it promoted (ruling P3-3): owned by an org, from no plugin. */
export const isPromoted = (r: {
  owner_org_id: string | null;
  catalog_item_id: string | null;
}): boolean => r.owner_org_id !== null && r.catalog_item_id === null;

/** The live row must still be the one the plan was made against. */
export function assertBase<V>(live: Base<V> | undefined, base: Base<V> | undefined): void {
  if (live?.id !== base?.id || live?.version !== base?.version) throw new PlanStale();
}

export const nameChanged = (what: string, was: string, now: string): ApiError =>
  new ApiError(
    "validation_failed",
    `An uploaded ${what} keeps the component's name: it is "${was}", the upload names "${now}"`,
    [{ path: "name", message: `must stay "${was}"` }],
  );

export const versionStale = (): ApiError =>
  new ApiError("component.version_stale", "The component changed meanwhile; upload it again");
