import { ApiClientError, apiFetch, CSRF_HEADER, ensureSession, toError } from "./api";
import type { Marketplace, MarketplaceEntry, MarketplaceForm } from "./catalog/marketplace";
import type {
  OrgCatalogDetail,
  OrgCatalogItem,
  OrgSwitchBody,
  PluginInstall,
  SwitchPreview,
  UninstallReport,
} from "./catalog/org";
import type { CatalogRequest, EnableTarget, RequestDecision } from "./catalog/requests";
import type {
  OrgUploadOutcome,
  OrgUploadReview,
  OwnedDeletePreview,
  PluginConfirmResult,
  PluginPrepared,
} from "./catalog/review";
import type {
  CatalogItem,
  CatalogItemDetail,
  CatalogPermissionReview,
  PluginScope,
} from "./catalog/types";
import type {
  ImportScopeTarget,
  PlatformImportUpdateResult,
  PlatformUpdatePreview,
  PlatformUpdateResult,
  ScopePreview,
  ScopeTarget,
} from "./catalog/updates";
import type { FullAccessAcknowledgement } from "./permission-review";

/**
 * The platform catalog (kernel `catalog/*.controller.ts`). Every catalog item is a plugin: an
 * optional extension, skills, connector templates and dependencies on other plugins.
 * - deployment level (super admins): `/api/v1/admin/catalog/*` items, the plugin import
 *   (prepare from a file or npm -> one review -> confirm, which also installs the extension), scope
 *   and disable (previewed, confirmed with `scopeHash`), permission confirmation, access / import
 *   requests; `/api/v1/admin/marketplaces/*` marketplaces, browsing
 *   their entries, preparing an import from one;
 * - org side: `/api/v1/orgs/:orgId/catalog*` browse, detail, switch on / off, `enable` / `access` /
 *   marketplace requests; `plugin-installs` the installed plugins and uninstall; the inbox's
 *   `catalog_request` is decided by org admins with `catalog-requests/:id/decide`.
 * Item icons come only from kernel routes (nosniff + CSP sandbox); the web shows them only in `<img>`,
 * never inline.
 *
 * Pure types, constants, and helpers live under `./catalog/*` and are re-exported here; kernel HTTP
 * client functions stay directly in this module so `check:web-ui` tracks every catalog reader.
 */

export {
  DETAILED_CODES,
  dependencyOfError,
  errorDetailOf,
  ownerOfError,
  type SkillConflict,
  skillConflictsOfError,
} from "./catalog/errors";
export {
  agentTemplateNameOf,
  clientFilesOf,
  declaredPermissions,
  descriptionOf,
  displayNameOf,
  endpointLeaves,
  getPath,
  gitLocation,
  hasHiddenCharacters,
  isHttpUrl,
  isOAuth,
  setPath,
  shortCommit,
  showValue,
  skillNameOf,
  sourceKeyOf,
  templateGuideIn,
  templateIdOf,
  templateNeed,
} from "./catalog/helpers";
export {
  compareSemver,
  entryDeprecated,
  entryHost,
  groupMarketplaceEntries,
  MARKETPLACE_ERROR_KINDS,
  MARKETPLACE_SKIP_REASONS,
  type Marketplace,
  type MarketplaceEntry,
  type MarketplaceErrorKind,
  type MarketplaceForm,
  type MarketplacePlugin,
  type MarketplaceSkipReason,
  type MarketplaceSource,
  marketplaceErrorKind,
  marketplaceSourceText,
} from "./catalog/marketplace";
export {
  type ComponentKind,
  chosenByDefault,
  type FullAccessDisclosure,
  KEPT_REASONS,
  type KeptReason,
  type OrgCatalogAgentConnectorNeed,
  type OrgCatalogDetail,
  type OrgCatalogItem,
  type OrgCatalogTemplate,
  type OrgSwitchBody,
  type OwnerSide,
  ownedBy,
  ownerOrgOf,
  ownerSide,
  type PluginEffectOperation,
  type PluginInstall,
  type SwitchPreview,
  shareGated,
  type UninstallPreview,
  type UninstallReport,
} from "./catalog/org";
export {
  type CatalogRequest,
  type CatalogRequestKind,
  type EnableRequestInfo,
  type EnableTarget,
  enableSubjectHref,
  isSetupRequest,
  modelSubject,
  type RequestDecision,
  requesterOf,
  requestSubject,
  requestVersion,
  type SetupRequestConnector,
} from "./catalog/requests";
export {
  type OrgUploadOutcome,
  type OrgUploadReview,
  type OwnedDeletePreview,
  type PermissionsMismatch,
  type PluginConfirmResult,
  type PluginDeployResult,
  type PluginImportSource,
  type PluginPrepared,
  type PluginReview,
  type PluginReviewAgentConnector,
  type PluginReviewAgentTemplate,
  type PluginReviewClient,
  type PluginReviewExtension,
  type PluginReviewTemplate,
  type Provenance,
  pluginReviewSensitive,
} from "./catalog/review";
export {
  TRANSLATION_CODE_PLACEHOLDERS,
  TRANSLATION_CODES,
  TRANSLATION_DETAIL_KEYS,
  TRANSLATION_GROUPS,
  type TranslationCode,
  type TranslationComponent,
  type TranslationGroup,
  type TranslationItem,
  type TranslationReport,
  translationExtras,
  translationValues,
} from "./catalog/translation";
export {
  type CatalogItem,
  type CatalogItemDetail,
  type CatalogItemVersion,
  type CatalogPermissionReview,
  type ClientBuildSummary,
  type ComponentCounts,
  type GitSourceDetail,
  type LocalizedName,
  type OrgPluginState,
  PLUGIN_SCOPES,
  type PluginClientFiles,
  type PluginManifest,
  type PluginScope,
  type PluginSourceFormat,
  type SourceDetail,
  type StaticConfigField,
  type StaticExtensionManifest,
  type ThemePreview,
} from "./catalog/types";
export type {
  ImportScopeTarget,
  PlatformImportUpdateResult,
  PlatformUpdateComponent,
  PlatformUpdateConnectorOrg,
  PlatformUpdatePreview,
  PlatformUpdateResult,
  ScopeConflict,
  ScopePreview,
  ScopeTarget,
  UpdateChange,
} from "./catalog/updates";

const enc = encodeURIComponent;
const post = (body?: unknown): RequestInit => ({
  method: "POST",
  ...(body !== undefined && { body: JSON.stringify(body) }),
});
const put = (body: unknown): RequestInit => ({ method: "PUT", body: JSON.stringify(body) });
const admin = "/api/v1/admin/catalog";
const marketplaces = "/api/v1/admin/marketplaces";
const org = (orgId: string) => `/api/v1/orgs/${enc(orgId)}`;

// ---- Deployment level: items ----

export const listCatalogItems = () =>
  apiFetch<{ items: CatalogItem[]; nextOffset: number | null }>(`${admin}/items?limit=1000`);

export const getCatalogItem = (id: string) =>
  apiFetch<CatalogItemDetail>(`${admin}/items/${enc(id)}`);

/** The items waiting for a permission confirmation (not paged). */
export const listPendingPlugins = () =>
  apiFetch<{ items: CatalogItem[]; nextOffset: number | null }>(`${admin}/items?pending=true`);

/** What a scope change or a disable would take away; `scopeHash` confirms it (409 `plugin.scope_stale`). */
export const previewScope = (id: string, body: ScopeTarget) =>
  apiFetch<ScopePreview>(`${admin}/items/${enc(id)}/scope/preview`, post(body));

export const setScope = (
  id: string,
  body: { scope: PluginScope; orgs?: string[]; scopeHash: string },
) => apiFetch<CatalogItem>(`${admin}/items/${enc(id)}/scope`, put(body));

/** Disables (with the `{ disabled: true }` preview's hash) or re-enables (no hash) on the deployment. */
export const setDisabled = (id: string, body: { disabled: boolean; scopeHash?: string }) =>
  apiFetch<CatalogItem>(`${admin}/items/${enc(id)}/disabled`, put(body));

/** Whether orgs outside a `named` item's list see it as requestable. */
export const setShownToOthers = (id: string, shownToOthers: boolean) =>
  apiFetch<CatalogItem>(`${admin}/items/${enc(id)}/shown`, put({ shownToOthers }));

/** What updating the platform plugin to `version` would do (nothing written). */
export const previewPlatformUpdate = (id: string, version: string) =>
  apiFetch<PlatformUpdatePreview>(`${admin}/items/${enc(id)}/update/preview`, post({ version }));

/** Updates the platform plugin with the preview's `diffHash` (409 `plugin.upgrade_stale` once it changed). */
export const updatePlatformPlugin = (
  id: string,
  body: {
    version: string;
    diffHash: string;
    fullAccessAcknowledgement?: FullAccessAcknowledgement;
  },
) => apiFetch<PlatformUpdateResult>(`${admin}/items/${enc(id)}/update`, put(body));

export const getCatalogPermissionReview = (id: string) =>
  apiFetch<CatalogPermissionReview>(`${admin}/items/${enc(id)}/permission-review`);

export const confirmPending = (
  id: string,
  body: {
    revision: CatalogPermissionReview["revision"];
    reviewHash: string;
    fullAccessAcknowledgement?: FullAccessAcknowledgement;
  },
) => apiFetch<CatalogItem>(`${admin}/items/${enc(id)}/confirm`, post(body));

/**
 * Rejects an org upload's pending version (ruling P3-10; 204): a first version is removed, a new
 * version's pending state cleared. `reason` (optional) is told to the owner org.
 */
export const removeCatalogItem = (id: string) =>
  apiFetch<void>(`${admin}/items/${enc(id)}`, { method: "DELETE" });

/** Admin icon URL (only used as an `<img>` source). */
export const adminIconUrl = (id: string) => `${admin}/items/${enc(id)}/icon`;

// ---- Deployment level: the plugin import ----

/** Prepares the import of a plugin from npm (`version` may be a version, dist-tag or range). */
export const preparePluginNpm = (pkg: string, version: string) =>
  apiFetch<PluginPrepared>(
    `${admin}/import/npm`,
    post({ package: pkg, ...(version !== "" && { version }) }),
  );

/**
 * Prepares the import of an uploaded plugin package (raw bytes, streamed by the kernel). Checks the
 * session first (the proxy streams the body through, and a stream cannot be replayed).
 */
export async function uploadPluginPackage(file: Blob): Promise<PluginPrepared> {
  await ensureSession();
  const res = await fetch(`${admin}/import/file`, {
    method: "POST",
    credentials: "same-origin",
    headers: { [CSRF_HEADER]: "1", "content-type": "application/octet-stream" },
    body: file,
  }).catch((e: unknown) => {
    throw new ApiClientError(0, "network", e instanceof Error ? e.message : String(e));
  });
  if (!res.ok) throw await toError(res);
  return (await res.json()) as PluginPrepared;
}

/**
 * Prepares a one-off import straight from git: `url` is an https git URL or `owner/repo`, `ref` a
 * branch / tag / commit (default the remote HEAD), `path` the plugin's directory (default the root).
 */
export const preparePluginGit = (url: string, ref: string, path: string) =>
  apiFetch<PluginPrepared>(
    `${admin}/import/git`,
    post({ url, ...(ref !== "" && { ref }), ...(path !== "" && { path }) }),
  );

/**
 * Confirms a staged import (it also installs and enables the plugin's extension): `scope` (default
 * `optional`) and `orgs` (only with `named`) say who the plugin is offered to.
 */
export const confirmPluginImport = (
  stagingId: string,
  body: {
    reviewHash: string;
    scope?: PluginScope;
    orgs?: string[];
    fullAccessAcknowledgement?: FullAccessAcknowledgement;
  },
) => apiFetch<PluginConfirmResult>(`${admin}/imports/${enc(stagingId)}/confirm`, post(body));

function importScopeQuery(target: ImportScopeTarget | undefined): string {
  if (!target) return "";
  const query = new URLSearchParams({ scope: target.scope });
  for (const orgId of target.orgs) query.append("orgs", orgId);
  return `?${query}`;
}

/**
 * A staged import's review, with a marketplace import's permission mismatch when there is one
 * (`plugin.staging_not_found` once expired or confirmed).
 */
export const getStagedImport = (stagingId: string, target?: ImportScopeTarget) =>
  apiFetch<PluginPrepared>(`${admin}/imports/${enc(stagingId)}${importScopeQuery(target)}`);

/**
 * The platform update a staged new version of an installed platform plugin applies (the Update
 * wizard's second step; nothing written). Not installed yet -> 409 `plugin.upgrade_target_invalid`.
 */
export const getStagedUpdatePreview = (stagingId: string) =>
  apiFetch<PlatformUpdatePreview>(`${admin}/imports/${enc(stagingId)}/update-preview`);

/**
 * Imports the staged version and updates the platform plugin to it, with the review's
 * `reviewHash` and the update preview's `diffHash`. 409 `plugin.imported_not_updated`: the version
 * was imported but the update failed (the platform stays on its version).
 */
export const confirmImportUpdate = (
  stagingId: string,
  body: {
    reviewHash: string;
    diffHash: string;
    fullAccessAcknowledgement?: FullAccessAcknowledgement;
  },
) => apiFetch<PlatformImportUpdateResult>(`${admin}/imports/${enc(stagingId)}/update`, post(body));

/** The import page of a staged import (it loads the review with {@link getStagedImport}). */
export const importPageHref = (stagingId: string) =>
  `/admin/plugins/import?staging=${enc(stagingId)}`;

// ---- Deployment level: requests ----

export const listDeploymentRequests = () =>
  apiFetch<{ requests: CatalogRequest[] }>(`${admin}/requests?status=pending`);

/** Approving an `import` request returns the prepared import (confirm it on the import page). */
export const decideDeploymentRequest = (id: string, decision: RequestDecision) =>
  apiFetch<{ request: CatalogRequest; import?: PluginPrepared }>(
    `${admin}/requests/${enc(id)}/decide`,
    post(decision),
  );

// ---- Deployment level: marketplaces ----

export const listMarketplaces = () =>
  apiFetch<{ items: Marketplace[]; offline: boolean }>(marketplaces);

/** Adds a custom marketplace; `form: "git"` with an optional `ref` for a git repository. */
export const addMarketplace = (body: {
  name: string;
  url: string;
  form?: MarketplaceForm;
  ref?: string;
  token?: string;
  username?: string;
}) => apiFetch<Marketplace>(marketplaces, post(body));

/** `ref: null` makes a git marketplace follow the remote HEAD again. */
export const updateMarketplace = (
  id: string,
  body: {
    name?: string;
    url?: string;
    form?: MarketplaceForm;
    ref?: string | null;
    enabled?: boolean;
    token?: string | null;
    /** `null`: back to the default username. */
    username?: string | null;
  },
) =>
  apiFetch<Marketplace>(`${marketplaces}/${enc(id)}`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });

export const removeMarketplace = (id: string) =>
  apiFetch<void>(`${marketplaces}/${enc(id)}`, { method: "DELETE" });

export const refreshMarketplace = (id: string) =>
  apiFetch<Marketplace>(`${marketplaces}/${enc(id)}/refresh`, post());

export const listMarketplaceEntries = (q: { sourceId?: string; q?: string } = {}) => {
  const params = new URLSearchParams();
  if (q.sourceId) params.set("sourceId", q.sourceId);
  if (q.q) params.set("q", q.q);
  const qs = params.toString();
  return apiFetch<{ items: MarketplaceEntry[]; truncated?: boolean }>(
    `${marketplaces}/entries${qs === "" ? "" : `?${qs}`}`,
  );
};

/** Prepares the import of a marketplace entry (null version: the newest compatible one). */
export const importMarketplaceEntry = (
  e: Pick<MarketplaceEntry, "sourceId" | "name">,
  version: string | null,
) =>
  apiFetch<PluginPrepared>(
    `${marketplaces}/${enc(e.sourceId)}/entries/${enc(e.name)}/import`,
    post(version === null ? {} : { version }),
  );

// ---- Org side ----

export const listOrgCatalog = (orgId: string) =>
  apiFetch<{ items: OrgCatalogItem[] }>(`${org(orgId)}/catalog`);

export const getOrgCatalogItem = (orgId: string, itemId: string) =>
  apiFetch<OrgCatalogDetail>(`${org(orgId)}/catalog/${enc(itemId)}`);

/**
 * Prepares an org admin's upload of a plugin package (raw bytes, streamed by the kernel; spec
 * §14, ruling P3-7). Checks the session first (a stream cannot be replayed).
 */
export async function uploadOrgPluginPackage(orgId: string, file: Blob): Promise<OrgUploadReview> {
  await ensureSession();
  const res = await fetch(`${org(orgId)}/catalog/uploads/file`, {
    method: "POST",
    credentials: "same-origin",
    headers: { [CSRF_HEADER]: "1", "content-type": "application/octet-stream" },
    body: file,
  }).catch((e: unknown) => {
    throw new ApiClientError(0, "network", e instanceof Error ? e.message : String(e));
  });
  if (!res.ok) throw await toError(res);
  return (await res.json()) as OrgUploadReview;
}

/** One of the org's staged uploads (`plugin.staging_not_found` once expired or confirmed). */
export const getOrgUpload = (orgId: string, stagingId: string) =>
  apiFetch<OrgUploadReview>(`${org(orgId)}/catalog/uploads/${enc(stagingId)}`);

/**
 * Confirms the org's staged upload: `shareable` only for a new plugin (default false).
 */
export const confirmOrgUpload = (
  orgId: string,
  stagingId: string,
  body: { reviewHash: string; shareable?: boolean },
) =>
  apiFetch<{
    /** The org's plugin, admin view (kernel `CatalogItemView`). */
    item: CatalogItem;
    outcome: OrgUploadOutcome;
  }>(`${org(orgId)}/catalog/uploads/${enc(stagingId)}/confirm`, post(body));

/** Sets shareable on the org's own plugin (P3-17). */
export const setOwnedShareable = (orgId: string, itemId: string, shareable: boolean) =>
  apiFetch<void>(`${org(orgId)}/owned-plugins/${enc(itemId)}/shareable`, put({ shareable }));

/** What deleting the org's own plugin does (nothing written). */
export const previewOwnedDelete = (orgId: string, itemId: string) =>
  apiFetch<OwnedDeletePreview>(`${org(orgId)}/owned-plugins/${enc(itemId)}/delete/preview`, post());

/** Deletes the org's own plugin after its preview (409 `catalog.preview_stale` once it changed). */
export const deleteOwned = (orgId: string, itemId: string, previewHash: string) =>
  apiFetch<void>(`${org(orgId)}/owned-plugins/${enc(itemId)}/delete`, post({ previewHash }));

export const orgIconUrl = (orgId: string, itemId: string) =>
  `${org(orgId)}/catalog/${enc(itemId)}/icon`;

/** `enable`: a member asks an org admin to switch an off plugin on; `access`: an org admin asks for a `named` one. */
export const requestCatalogItem = (
  orgId: string,
  itemId: string,
  kind: "access" | "enable",
  note: string,
) =>
  apiFetch<{ request: CatalogRequest }>(
    `${org(orgId)}/catalog/${enc(itemId)}/requests`,
    post({ kind, ...(note !== "" && { note }) }),
  );

/**
 * A member asks the org admins to turn on what a picker entry needs ("Ask to turn on", org-usable
 * spec "Members and guests"): the kernel resolves the owning switch from the subject. 201 with a new
 * request, 200 with the org's pending one for the same switch (another member's comes back
 * redacted): both mean the request is with the admins.
 */
export const requestEnable = (orgId: string, body: { subject: EnableTarget; note?: string }) =>
  apiFetch<{ request: CatalogRequest }>(`${org(orgId)}/catalog-requests/enable`, post(body));

/** An org admin asks for a marketplace entry to be imported (deployment setting `orgMarketplaceBrowse`). */
export const requestMarketplaceEntry = (
  orgId: string,
  e: { marketplaceId: string; name: string; version: string },
  note: string,
) =>
  apiFetch<{ request: CatalogRequest }>(
    `${org(orgId)}/marketplace-requests`,
    post({ ...e, ...(note !== "" && { note }) }),
  );

/** The marketplaces' entries, read-only, for org admins (404 when `orgMarketplaceBrowse` is off). */
export const listOrgMarketplaceEntries = (
  orgId: string,
  q: { sourceId?: string; q?: string } = {},
) => {
  const params = new URLSearchParams();
  if (q.sourceId) params.set("sourceId", q.sourceId);
  if (q.q) params.set("q", q.q);
  const qs = params.toString();
  return apiFetch<{ items: MarketplaceEntry[]; truncated?: boolean }>(
    `${org(orgId)}/marketplaces/entries${qs === "" ? "" : `?${qs}`}`,
  );
};

/**
 * Switches a plugin on, or off: the first off call answers
 * `{ preview, confirm }`, the second one carries `confirm` and answers `{ item }`.
 */
export const setOrgPluginSwitch = (orgId: string, itemId: string, body: OrgSwitchBody) =>
  apiFetch<{ item: OrgCatalogItem } | SwitchPreview>(
    `${org(orgId)}/catalog/${enc(itemId)}/switch`,
    put(body),
  );

/** The requester dismisses a decided request from the inbox (204). */
export const dismissOrgRequest = (orgId: string, id: string) =>
  apiFetch<void>(`${org(orgId)}/catalog-requests/${enc(id)}/dismiss`, post());

export const listPluginInstalls = (orgId: string) =>
  apiFetch<{ installs: PluginInstall[] }>(`${org(orgId)}/plugin-installs`);

/** Uninstalls a plugin install; a 409 `plugin.scope_locked` says an `all` / builtin plugin stays. */
export const uninstallPlugin = (orgId: string, installId: string) =>
  apiFetch<UninstallReport>(`${org(orgId)}/plugin-installs/${enc(installId)}`, {
    method: "DELETE",
  });

/**
 * An org admin decides a member's request. `notice: "needs_another_switch"`: approving turned the
 * requested switch on, but the member's item still needs another switch (the request was
 * cancelled so the member asks for it).
 */
export const decideOrgRequest = (orgId: string, id: string, decision: RequestDecision) =>
  apiFetch<{ request: CatalogRequest; notice: "needs_another_switch" | null }>(
    `${org(orgId)}/catalog-requests/${enc(id)}/decide`,
    post(decision),
  );
