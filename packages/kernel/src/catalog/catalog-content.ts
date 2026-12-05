// Reading a catalog version's stored content (templates, skills, agent templates, icons) and the
// org install helpers (no providers), shared by PluginInstaller, PlatformPluginUpdater and
// OrgCatalogService: kept out of org-catalog.service.ts so the installer's module never imports a
// module whose provider injects PluginInstaller (an ESM import cycle would run decorators early).
import { createHash } from "node:crypto";
import {
  type AgentTemplate,
  type Connector,
  type ConnectorTemplateFile,
  type ConnectorTemplateSpec,
  type LocalizedName,
  type ParsedTheme,
  type PluginManifest,
  parseAgentTemplate,
  parseConnectorTemplateFile,
  parseThemeFile,
  themeAssetRefs,
  themeIdOf,
  validateThemeAssets,
} from "@capybara-hq/plugin-sdk";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import type { FullAccessDisclosure } from "../extensions/permissions.schemas.js";
import type { ExtensionRegistry } from "../extensions/registry.js";
import type { ExtensionUnavailableReason } from "../extensions/unavailable.js";
import type { OrgLock } from "../orgs/org-lock.js";
import { can, type OrgAction } from "../orgs/roles.js";
import { packagePath } from "../packages/tgz.js";
import { checkSkillFiles, SkillArchiveError, type SkillPackageFile } from "../skills/package.js";
import type { StorageService } from "../storage/storage.service.js";
import type { ConnectorTemplateRef, CreateConnectorInput } from "../tools/connectors.service.js";
import type { ConnectorAuth } from "../tools/credentials.js";
import { mergeEditableEndpoint } from "../tools/editable-endpoint.js";
import type { CatalogItemView } from "./catalog.service.js";
import { readDisplayFiles } from "./catalog-files.js";
import { orgSees } from "./org-intent.js";
import type {
  ConnectorInstallInput,
  PluginInstallInput,
  PluginInstallView,
} from "./plugin-install.js";
import { iconProblem, pluginThemeError, themeApiError } from "./plugin-package.js";
import type { OrgPluginState, PluginScope } from "./scope.js";
import { templateDescriptionText } from "./template-description.js";
import { satisfiesRange } from "./versions.js";

/** A catalog item from an organization's view (`GET /orgs/:orgId/catalog`). */
/** Why an org's plugin is `unavailable` ({@link OrgCatalogItem.reason}). */
export type PluginUnavailableReason = "plugin_disabled" | ExtensionUnavailableReason;

export interface OrgCatalogItem
  extends Omit<
    CatalogItemView,
    | "installs"
    | "marketplaceId"
    | "latestMarketplaceVersion"
    | "newerInMarketplace"
    | "scopeOrgs"
    | "enabledOrgs"
    | "offCount"
    | "pending"
    | "shownToOthers"
  > {
  scope: PluginScope;
  /** Shipped with the deployment (a required bootstrap plugin): on in every org, never switchable. */
  builtin: boolean;
  /**
   * The effective state in this org: `on`, `off`, `needs_config` (the plugin's extension has no
   * valid effective config for the org, installed or wanted; connector setup shows on the
   * connectors, plugin pages spec §5.2.3), `unavailable` (disabled by the super admin, members don't see it; or
   * not installed here and its extension cannot run on the deployment, see `reason`) or
   * `not_offered` (a `named` item shown to orgs outside its list: requestable, not usable).
   */
  state: OrgPluginState;
  /**
   * Only when `unavailable`: why (Platform tool spec §14.2 problem 1). `plugin_disabled`: the super
   * admin disabled the item; otherwise its extension's {@link ExtensionUnavailableReason}, the same
   * one the org's 扩展 page shows.
   */
  reason?: PluginUnavailableReason;
  /** The org admin may switch it (never for `all` and builtin items). */
  switchable: boolean;
  /** The plugin's extension (or a template's connector extension) is not on the deployment. */
  notDeployed: boolean;
  /** Pending work or the latest failed effect, independent of whether the plugin can be used. */
  setup?: "pending" | "install_failed";
  /** The version of this plugin's applied org resources, when it owns any. */
  installed: { pluginInstallId: string; version: string; upgradeAvailable: string | null } | null;
  /** This org's pending request for the item (spec §5.1), null when none. */
  request: { id: string; kind: "access" | "enable"; createdAt: string } | null;
}

/**
 * One connector template in an item's detail (for the install wizard): the endpoint preset, the
 * paths an org may edit and the auth preset (no credentials). `id` is the template file's base name,
 * sent as `connectors[id]` in the install body.
 */
export interface OrgCatalogTemplate {
  id: string;
  displayName: LocalizedName | null;
  /** The English text, or the one text of a plain-string description ("" without one). */
  description: string;
  /** The Chinese text of a `{ zh, en }` description; null: `description` serves both languages. */
  descriptionZh: string | null;
  plugin: string;
  connector: string;
  endpoint: Record<string, unknown>;
  editableEndpoint: string[];
  editableEndpointTitles?: Record<string, string>;
  auth: Record<string, unknown>;
  ownership: "org" | "personal" | null;
  /**
   * The template file says `defaultEnabled: false`: it starts switched off in every org, so the
   * install wizard does not ask for it (an org admin sets it up when switching it on).
   */
  defaultOff: boolean;
  /**
   * On for this org if the plugin is installed (or wanted on by its scope): the template's own
   * switch, its scope and `defaultEnabled` evaluated with the plugin installed, so a default-on
   * template of a plugin this org has not installed reads true too (the install creates its
   * connector).
   */
  on: boolean;
  /**
   * The org already has a live connector made from this template (a switch-off kept it because an
   * agent uses it): the install takes that connector back instead of creating one.
   */
  connected: boolean;
  /**
   * The template's setup guide in the item's latest version (`GET …/catalog/:itemId/guides/
   * :guideId`), null without one (spec 2026-11-09-setup-guides-v2-design.md §9.3).
   */
  guide: { itemId: string; guideId: string } | null;
  /**
   * The template's icon on the org's routes: its own icon, else its plugin's, else null
   * (`PluginIcons.ofItemTemplates`).
   */
  icon: string | null;
}

/** A connector reference or described need for the org's plugin review. */
export type OrgCatalogAgentConnectorNeed = { template: string } | { label: string; host?: string };

/** `GET /orgs/:orgId/catalog/:itemId`: the item and what the install wizard needs (latest version). */
export interface OrgCatalogDetail {
  item: OrgCatalogItem;
  /** The latest version has an icon (`GET .../icon`). */
  hasIcon: boolean;
  /** The plugin's extension (its name), null without one. */
  extension: string | null;
  templates: OrgCatalogTemplate[];
  /**
   * The plugin's dependencies (name and range); `implied` ones are the connector extensions its
   * templates use that the org has off: the install switches them on first.
   */
  dependencies: { name: string; range: string; implied?: true }[];
  /** The skill directories. */
  skills: string[];
  /** The agent template files (`agents/<name>.md`, sub-agents spec §16). */
  agents: string[];
  /** Display details for agent templates with connector references, keyed by their paths in `agents`. */
  agentConnectorNeeds?: Record<string, OrgCatalogAgentConnectorNeed[]>;
  /**
   * The plugin's full-access disclosure (`permissions.schemas.ts`): shown to the org's admins when
   * its extension's approved revision runs with full access; null otherwise and for members.
   */
  fullAccessDisclosure: FullAccessDisclosure | null;
}

/**
 * A connector template as an org sees it (the install wizard and the upgrade preview's inputs):
 * presets and editable paths, no credentials.
 */
export function orgTemplateView(
  id: string,
  file: ConnectorTemplateFile,
  o: {
    guide?: OrgCatalogTemplate["guide"];
    on?: boolean;
    connected?: boolean;
    icon?: string | null;
    editableEndpointTitles?: Record<string, string> | undefined;
  } = {},
): OrgCatalogTemplate {
  const t = file.template;
  return {
    id,
    displayName: file.displayName,
    ...templateDescriptionText(file.description),
    plugin: t.plugin,
    connector: t.connector,
    endpoint: t.endpoint,
    editableEndpoint: t.editableEndpoint ?? [],
    ...(o.editableEndpointTitles && { editableEndpointTitles: o.editableEndpointTitles }),
    auth: t.auth as unknown as Record<string, unknown>,
    ownership:
      t.ownership ??
      (typeof t.auth.ownership === "string" ? (t.auth.ownership as "org" | "personal") : null),
    defaultOff: file.defaultEnabled === false,
    on: o.on ?? true,
    connected: o.connected ?? false,
    guide: o.guide ?? null,
    icon: o.icon ?? null,
  };
}

/** An item's icon (the latest version's plugin icon). */
export interface CatalogIcon {
  data: Uint8Array;
  contentType: "image/svg+xml" | "image/png";
}

const iconNotFound = () => new ApiError("catalog.icon_not_found", "This catalog item has no icon");

/** The parts of a catalog version row an org install reads. */
export interface CatalogVersionFiles {
  manifest: unknown;
  object_prefix: string | null;
  files: { path: string; size: number; sha256: string }[];
}

/**
 * The digest of a skill's files (paths relative to the skill directory): equal digests = the same
 * content. Shared by the org upgrade diff and the platform components.
 */
export function skillFilesDigest(files: { path: string; sha256: string }[]): string {
  return createHash("sha256")
    .update(
      files
        .map((f) => `${f.path}\0${f.sha256}\n`)
        .sort()
        .join(""),
    )
    .digest("hex");
}

/** The digest of the files under `dir/` of a catalog version (paths relative to it). */
export function dirDigest(row: CatalogVersionFiles, dir: string): string {
  const prefix = `${dir}/`;
  return skillFilesDigest(
    row.files
      .filter((f) => f.path.startsWith(prefix))
      .map((f) => ({ path: f.path.slice(prefix.length), sha256: f.sha256 })),
  );
}

/**
 * The item's latest version row; item missing, deleted or (when `includeDisabled` is false)
 * disabled -> `catalog.item_not_found`.
 */
async function latestVersionRow(
  db: KernelSchemaDb,
  itemId: string,
  includeDisabled: boolean,
  orgId?: string,
) {
  if (!UUID_RE.test(itemId)) throw itemNotFound();
  const query = db
    .selectFrom("catalog_items as item")
    .innerJoin("catalog_item_versions as v", (join) =>
      join.onRef("v.item_id", "=", "item.id").onRef("v.version", "=", "item.latest_version"),
    )
    .select(["v.manifest", "v.object_prefix", "v.files"])
    .where("item.id", "=", itemId)
    .where("item.deleted_at", "is", null)
    .$if(!includeDisabled, (q) => q.where("item.disabled", "=", false));
  const version = await (orgId === undefined
    ? query
    : query.where("item.id", "in", orgSees(db, orgId, includeDisabled).select("item.id"))
  ).executeTakeFirst();
  if (version === undefined) throw itemNotFound();
  return version;
}

/** The icon's path in the version's files (undefined without an icon). */
const iconPath = (v: CatalogVersionFiles): string | undefined => {
  const icon = (v.manifest as PluginManifest).icon;
  return icon === undefined ? undefined : packagePath(icon);
};

/** Whether the item's latest version has an icon; unreadable counts as none. */
export async function catalogHasIcon(db: KernelSchemaDb, itemId: string): Promise<boolean> {
  try {
    const v = await latestVersionRow(db, itemId, true);
    const path = iconPath(v);
    return path !== undefined && v.files.some((f) => f.path === path);
  } catch {
    return false;
  }
}

/**
 * Reads the icon of the item's latest version (served only through kernel routes, with nosniff and
 * a CSP sandbox in the response headers; the web only shows it with `<img>`). Item missing, deleted
 * or (when `includeDisabled` is false) disabled -> `catalog.item_not_found` (decided before reading
 * storage); no icon -> `catalog.icon_not_found`; stored content that is not a valid svg / png
 * (checked at import, this guards against tampered storage) -> `internal`.
 */
export async function readCatalogIcon(
  db: KernelSchemaDb,
  itemId: string,
  includeDisabled: boolean,
  orgId?: string,
): Promise<CatalogIcon> {
  const v = await latestVersionRow(db, itemId, includeDisabled, orgId);
  const path = iconPath(v);
  const f = path === undefined ? undefined : v.files.find((x) => x.path === path);
  if (path === undefined || !f) throw iconNotFound();
  const [file] = await readCatalogDisplayFiles(db, [f]);
  if (!file) throw iconNotFound();
  const problem = iconProblem(path, file.data);
  if (problem !== undefined) throw new ApiError("internal", `Stored icon is invalid: ${problem}`);
  return {
    data: file.data,
    contentType: /\.svg$/i.test(path) ? "image/svg+xml" : "image/png",
  };
}

export type { ConnectorInstallInput };

/**
 * The input of `POST /orgs/:orgId/catalog/:itemId/install`: the platform version is installed
 * (ruling P2-17), so there is no version.
 */
export type OrgInstallInput = PluginInstallInput;

/** Install result: 201 installed. */
export interface OrgInstallResult {
  status: 201;
  installed: { itemId: string; version: string; pluginInstallId: string | null };
  /** The install view (its components, dependency installs included). */
  install: PluginInstallView | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const itemNotFound = () => new ApiError("catalog.item_not_found", "Catalog item not found");
const fail = (path: string, message: string) =>
  new ApiError("validation_failed", "Request validation failed", [{ path, message }]);

/**
 * The org actions installing / uninstalling a plugin needs: the union over its components (an
 * extension -> `org.extensions.manage`, skills -> `skills.manage`, connector templates ->
 * `connectors.manage`, agent templates -> `agents.manage`), re-checked inside the org row lock.
 */
export function requiredActions(m: PluginManifest): OrgAction[] {
  const out: OrgAction[] = [];
  if (m.extension) out.push("org.extensions.manage");
  if ((m.connectorTemplates ?? []).length > 0) out.push("connectors.manage");
  if ((m.skills ?? []).length > 0) out.push("skills.manage");
  if ((m.agents ?? []).length > 0) out.push("agents.manage");
  return out.length > 0 ? out : ["org.extensions.manage"];
}

/**
 * Locks the org row in the caller's transaction (`orgLock` joins it) and re-checks the actor can do
 * every action (else `forbidden`). `actor` null is the kernel itself (the plugin scope sync): the
 * lock only.
 */
export async function lockOrgForActions(
  orgLock: Pick<OrgLock, "lock" | "lockAndAuthorize">,
  orgId: string,
  actor: string | null,
  actions: OrgAction[],
): Promise<void> {
  if (actor === null) {
    await orgLock.lock(orgId);
    return;
  }
  const [first, ...rest] = actions as [OrgAction, ...OrgAction[]];
  const { role } = await orgLock.lockAndAuthorize(orgId, actor, first);
  for (const a of rest) {
    if (!can(role, a)) throw new ApiError("forbidden", "Insufficient organization role");
  }
}

export { getPath, setPath } from "../tools/editable-endpoint.js";

/** The connector `kind` provided by extension `plugin` loaded on this replica (from the registry). */
export function findConnectorIn(
  registry: Pick<ExtensionRegistry, "list">,
  plugin: string,
  kind: string,
): Connector | undefined {
  return registry
    .list("connector")
    .find((e) => e.plugin === plugin && (e.impl as Connector | undefined)?.kind === kind)?.impl as
    | Connector
    | undefined;
}

/** What checking a template's connector extension needs. */
export interface TemplateDeps {
  /** The connector `kind` provided by extension `plugin` loaded on this replica. */
  findConnector: (plugin: string, kind: string) => Connector | undefined;
  /** The version of an extension loaded on this replica (undefined when not loaded). */
  pluginVersion: (plugin: string) => string | undefined;
}

/**
 * 模板的连接器插件此刻是否可用：插件加载且提供该 kind，并满足 `pluginVersion`（若写了）；不可用返回原因
 * （模型不可见，给管理员看的英文）。
 */
export function templatePluginProblem(
  d: TemplateDeps,
  template: ConnectorTemplateSpec,
): string | undefined {
  if (!d.findConnector(template.plugin, template.connector)) {
    return `Connector extension ${template.plugin} providing "${template.connector}" is not deployed; ask the super admin to install and enable it`;
  }
  const range = template.pluginVersion;
  const version = d.pluginVersion(template.plugin);
  if (range !== undefined && version !== undefined && !satisfiesRange(version, range)) {
    return `Connector extension ${template.plugin} is deployed at version ${version}, but the template needs ${range}; ask the super admin to upgrade it`;
  }
  return undefined;
}

/**
 * Builds the connector install input from a connector template plus what the org filled in (C30):
 * the endpoint comes from the template, only paths listed in `editableEndpoint` (or fields under
 * them) may be changed by the org, changing another path -> `validation_failed`; the auth method
 * comes from the template, the org only gives credentials (static credentials via `credential`,
 * OAuth via `client`). Re-checks the template's plugin, kind and `pluginVersion` against the
 * connectors loaded on this replica right now (unmet -> `catalog.not_deployed`); the endpoint
 * (merged as a whole) schema check, credential pattern check and OAuth URL policy are re-checked by
 * `ConnectorsService.create`.
 */
export function templateConnectorInput(
  deps: TemplateDeps,
  template: ConnectorTemplateSpec,
  ref: ConnectorTemplateRef,
  input: ConnectorInstallInput | undefined,
  defaultName: string,
  at = "connector",
): CreateConnectorInput {
  const problem = templatePluginProblem(deps, template);
  if (problem !== undefined) throw new ApiError("catalog.not_deployed", problem);
  const given = input ?? {};
  const endpoint =
    given.endpoint === undefined
      ? structuredClone(template.endpoint)
      : mergeEditableEndpoint(
          template.endpoint,
          template.editableEndpoint ?? [],
          given.endpoint,
          at,
        ).endpoint;
  const auth = template.auth as unknown as ConnectorAuth;
  const oauth = auth.type === "oauth_code" || auth.type === "oauth_client";
  if (oauth && given.credential !== undefined) {
    throw fail(`${at}.credential`, "This connector uses OAuth; provide client instead");
  }
  if (!oauth && given.client !== undefined) {
    throw fail(`${at}.client`, "This connector does not use OAuth; provide credential instead");
  }
  const credential = oauth ? given.client : given.credential;
  return {
    name: given.name ?? defaultName,
    ...(given.slug !== undefined && { slug: given.slug }),
    connector: template.connector,
    endpoint,
    auth,
    ...(credential !== undefined && { credential }),
    ...(template.git !== undefined && { git: template.git }),
    template: {
      ...ref,
      ...(template.defaultToolPolicies !== undefined && {
        defaultToolPolicies: template.defaultToolPolicies,
      }),
    },
  };
}

/** 从部署存储读目录版本里的文件（按版本行的 sha256 校验）；`under` 给出时只读该目录下的文件，路径去掉该前缀。 */
export async function readCatalogFiles(
  storage: StorageService,
  objectPrefix: string | null,
  files: { path: string; size: number; sha256: string }[],
  under?: string,
): Promise<SkillPackageFile[]> {
  storage.assertAvailable();
  if (objectPrefix === null) return [];
  const store = storage.deployment();
  const dir = under === undefined ? "" : `${under}/`;
  const out: SkillPackageFile[] = [];
  for (const f of files) {
    if (!f.path.startsWith(dir)) continue;
    const got = await store.get(`${objectPrefix}${f.path}`);
    if (!got) {
      throw new ApiError(
        "storage.unavailable",
        `Catalog file ${f.path} is missing from object storage`,
      );
    }
    const data = new Uint8Array(await new Response(got.body).arrayBuffer());
    if (createHash("sha256").update(data).digest("hex") !== f.sha256) {
      throw new ApiError("internal", `Catalog file ${f.path} does not match its recorded hash`);
    }
    out.push({ path: f.path.slice(dir.length), size: data.byteLength, sha256: f.sha256, data });
  }
  return out;
}

/**
 * Reads a version's display files (icons, setup guide files; `catalog-files.ts`) from PG, sha256
 * checked, in the order given; no object storage is involved. A listed file missing from PG is lost
 * or tampered data (`internal`).
 */
export async function readCatalogDisplayFiles(
  db: Parameters<typeof readDisplayFiles>[0],
  files: { path: string; size: number; sha256: string }[],
): Promise<SkillPackageFile[]> {
  const stored = await readDisplayFiles(db, files);
  return files.map((f) => {
    const got = stored.get(f.path);
    if (!got) throw new ApiError("internal", `Catalog file ${f.path} is not stored`);
    return got;
  });
}

/** 校验技能文件并取名字与描述（导入时已校验过；这里防存储被改）。 */
export function skillOf(files: SkillPackageFile[]): ReturnType<typeof checkSkillFiles> {
  try {
    // Stored files: a version imported before phase D keeps installing (its invocation keys are
    // read leniently; `skillInvocation` ignores values of the wrong type)
    return checkSkillFiles(files, { invocationKeys: false });
  } catch (e) {
    if (e instanceof SkillArchiveError) {
      throw new ApiError("internal", `Stored skill is invalid: ${e.problems.join("; ")}`);
    }
    throw e;
  }
}

/** The connector templates of a catalog version, read from storage (id = the file's base name). */
export async function readCatalogTemplates(
  storage: StorageService,
  v: CatalogVersionFiles,
): Promise<{ id: string; file: ConnectorTemplateFile }[]> {
  const refs = (v.manifest as PluginManifest).connectorTemplates ?? [];
  if (refs.length === 0) return [];
  const paths = refs.map((r) => packagePath(r.path));
  const files = await readCatalogFiles(
    storage,
    v.object_prefix,
    v.files.filter((f) => paths.includes(f.path)),
  );
  return paths.map((path) => {
    const f = files.find((x) => x.path === path);
    let parsed: ReturnType<typeof parseConnectorTemplateFile> | undefined;
    try {
      parsed = f && parseConnectorTemplateFile(JSON.parse(new TextDecoder().decode(f.data)));
    } catch {
      parsed = undefined;
    }
    if (!parsed || "errors" in parsed) {
      throw new ApiError("internal", `Stored connector template ${path} is missing or invalid`);
    }
    return { id: (path.split("/").pop() as string).replace(/\.json$/, ""), file: parsed };
  });
}

/**
 * The agent templates of a catalog version (`manifest.agents`, listed explicitly since import),
 * parsed from storage (checked at import; parsed again in case storage was changed).
 */
export async function readCatalogAgentTemplates(
  storage: StorageService,
  v: CatalogVersionFiles,
): Promise<{ path: string; template: AgentTemplate }[]> {
  const refs = (v.manifest as PluginManifest).agents ?? [];
  if (refs.length === 0) return [];
  const paths = refs.map((r) => packagePath(r.path));
  const files = await readCatalogFiles(
    storage,
    v.object_prefix,
    v.files.filter((f) => paths.includes(f.path)),
  );
  return paths.map((path) => {
    const f = files.find((x) => x.path === path);
    const parsed = f && parseAgentTemplate(new TextDecoder().decode(f.data));
    if (!parsed || "errors" in parsed) {
      throw new ApiError("internal", `Stored agent template ${path} is missing or invalid`);
    }
    return { path, template: parsed.template };
  });
}

/** A theme of a catalog version ({@link readCatalogThemes}). */
export interface CatalogTheme {
  /** The theme id (the file's base name). */
  id: string;
  /** Relative to the plugin root. */
  path: string;
  theme: ParsedTheme;
  /** The theme's fonts, logo and avatar files (paths relative to the plugin root), sanitized. */
  assets: SkillPackageFile[];
  /** {@link themeAssetsDigest} of the version's records of those files. */
  assetsDigest: string;
}

/**
 * The asset paths a parsed theme references ({@link themeAssetRefs}: fonts, logo files, avatar
 * files), without `./`.
 */
export function themeAssetPaths(theme: ParsedTheme): string[] {
  return [...new Set(themeAssetRefs(theme).map((r) => packagePath(r.ref)))];
}

/**
 * The digest of a theme's assets as recorded on a catalog version (`files`): equal digests = the
 * same fonts, logo and avatar files. With the canonical definition it decides whether a theme changed.
 */
export function themeAssetsDigest(
  files: { path: string; sha256: string }[],
  theme: ParsedTheme,
): string {
  const paths = new Set(themeAssetPaths(theme));
  return skillFilesDigest(files.filter((f) => paths.has(f.path)));
}

/**
 * The themes of a catalog version (`manifest.themes`, listed explicitly since import), parsed from
 * storage and their assets checked again (checked at import; again in case storage was changed).
 * Grammar and token names are checked again (a token renamed in core stays loud, themes spec
 * §4.1), but not readability: the version passed it at import, and a later change of the built-in
 * tokens must not block an update or a rollback to it. A theme that fails -> 400 `theme.invalid`
 * as at import (themes spec §6: a failing new version blocks the plugin update with the same
 * refusal).
 */
export async function readCatalogThemes(
  storage: StorageService,
  v: CatalogVersionFiles,
): Promise<CatalogTheme[]> {
  const refs = (v.manifest as PluginManifest).themes ?? [];
  if (refs.length === 0) return [];
  const read = async (paths: string[]) =>
    (
      await readCatalogFiles(
        storage,
        v.object_prefix,
        v.files.filter((f) => paths.includes(f.path)),
      )
    ).map((f) => [f.path, f.data] as const);
  const paths = refs.map((r) => packagePath(r.path));
  const texts = new Map(await read(paths));
  const parsed = paths.map((path) => {
    const id = themeIdOf(path);
    const data = texts.get(path);
    if (data === undefined) throw new ApiError("internal", `Stored theme ${path} is missing`);
    const r = parseThemeFile(id, new TextDecoder().decode(data), { readability: false });
    if ("errors" in r) throw themeApiError(pluginThemeError([{ theme: id, problems: r.errors }]));
    return { id, path, theme: r };
  });
  const files = new Map(await read([...new Set(parsed.flatMap((t) => themeAssetPaths(t.theme)))]));
  const out: CatalogTheme[] = [];
  for (const { id, path, theme } of parsed) {
    const { assets, errors } = validateThemeAssets(theme, files);
    if (errors.length > 0) throw themeApiError(pluginThemeError([{ theme: id, problems: errors }]));
    out.push({
      id,
      path,
      theme,
      assets: [...assets].map(([p, bytes]) => ({
        path: p,
        size: bytes.byteLength,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        data: bytes,
      })),
      assetsDigest: themeAssetsDigest(v.files, theme),
    });
  }
  return out;
}
