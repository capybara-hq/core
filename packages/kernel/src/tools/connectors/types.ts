import type {
  AuthHint,
  ConnectorOperation,
  GitSource,
  ToolAnnotations,
} from "@capybara-hq/plugin-sdk";
import type { Selectable } from "kysely";
import type { ConnectorsTable, KernelSchemaDb } from "../../db/kernel-schema.js";
import type { GuideAck, PluginGuides } from "../../extensions/plugin-guides.js";
import type { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import type { LockService } from "../../infra/lock/lock.service.js";
import type { OutboxService } from "../../infra/outbox/outbox.service.js";
import type { HintPublisher } from "../../invalidation/audiences.js";
import type { OrgLock } from "../../orgs/org-lock.js";
import type { OrgRole } from "../../orgs/roles.js";
import type { ConnectorEgress } from "../connector-egress.js";
import type { ConnectorSetup } from "../connector-setup.js";
import type { ConnectorToolsTrigger } from "../connector-tools-jobs.js";
import type {
  ConnectorAuth,
  CredentialOwner,
  Credentials,
  OAuthAuth,
  StaticSecret,
} from "../credentials.js";
import type { DriftChanges, SnapshotRow, ToolDrift, ToolIssue } from "../drift.js";
import type { OAuthClientRecord, OAuthTokenRecord } from "../oauth/tokens.js";
import type { ToolPolicy, ToolRegistry } from "../registry.js";

export type { ToolIssue } from "../drift.js";

export type ToolStatus = "enabled" | "disabled" | "pending_review";
export type ToolSource = "connector" | "resources";

/** Selected row shape of `connectors`. */
export type ConnectorRow = Selectable<ConnectorsTable>;

/** Connector tool view; a non-null `issue` explains why the tool cannot be enabled (e.g. key too long). */
export interface ConnectorToolView {
  name: string;
  key: string;
  /** The reviewed definition's display-only title (`ToolSpec.title`), or null. */
  title: string | null;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: ToolAnnotations | null;
  /**
   * Opaque connector routing data (Ruling A21, e.g. OpenAPI method / path / server URL) for
   * review diffs; null when absent. Shown only to `connectors.manage` (nulled for readers in
   * `connectors.controller.ts`).
   */
  connectorData: Record<string, unknown> | null;
  status: ToolStatus;
  defaultPolicy: ToolPolicy;
  specHash: string;
  issue: string | null;
  /** `resources`: tools synthesized by the kernel for connectors that support resources (see `resources.ts`). */
  source: ToolSource;
  /**
   * Provenance of the default policy: `derived` from annotations (re-derived after approving a
   * definition change), or `template` from a catalog template's `defaultToolPolicies` (preserved).
   */
  policySource: "derived" | "template";
  /** The remote server no longer provides this tool (disabled accordingly; pending review if it returns). */
  missing: boolean;
  reviewedAt: Date | null;
  /**
   * Pending definition awaiting review after a drift change (Task 17); the top-level
   * `description` / `inputSchema` / `annotations` / `specHash` / `source` hold the previously
   * approved definition for comparison. Null for newly discovered pending tools with no prior
   * definition.
   */
  pending: {
    description: string;
    inputSchema: Record<string, unknown>;
    annotations: ToolAnnotations | null;
    connectorData: Record<string, unknown> | null;
    specHash: string;
    source: ToolSource;
  } | null;
}

/** Connector list item: excludes tools and credentials (`auth` carries only type and non-secret fields). */
export interface ConnectorSummary {
  id: string;
  slug: string;
  name: string;
  connector: string;
  endpoint: unknown;
  auth: ConnectorAuth;
  status: "active" | "disabled";
  /**
   * Derived on every read, never stored (plugin pages spec §5.2.1): `needs_config` while the org
   * input its auth needs (an OAuth client or an org credential) is absent; such a connector is
   * never called. Independent of `status`.
   */
  setup: ConnectorSetup;
  /**
   * The platform connector template it was made from (`connectors.platform_template_id`), null for
   * a custom one: the web offers it for a pending connector of that template (ruling P4-7).
   */
  platformTemplateId: string | null;
  /** The plugin (catalog item) its template came from (`connectors.catalog_item_id`), else null. */
  catalogItemId: string | null;
  /**
   * The git hosts its credential serves in sandboxes (`connectors.git_hosts`; sandbox git
   * credentials spec §6.1), null when it declares none.
   */
  git: GitSource | null;
  /**
   * An org-ownership connector serves as a git source (`connectors.use_for_git`, set by an org
   * admin); personal connectors with `git` always do and keep this false.
   */
  useForGit: boolean;
  /**
   * The org's default for pushes through this connector's credential (`connectors.git_push_policy`,
   * the virtual tool `git_push`; sandbox git credentials spec §7); meaningful only with `git`.
   */
  gitPushPolicy: ToolPolicy;
  /**
   * Its own description, set by an org admin (`connectors.description`); null: none (the pages
   * then show its template's, `templateDescription` on the connector routes).
   */
  description: string | null;
  /** Null: the kernel created it as no person (a plugin scope sync, ruling R17). */
  createdBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ConnectorDetail extends ConnectorSummary {
  tools: ConnectorToolView[];
  /** Credential status from the current viewer's perspective; null `ownership` means no credential (auth none). */
  credential: { ownership: "org" | "personal" | null; status: "connected" | "missing" };
}

export interface CreateConnectorInput {
  name: string;
  slug?: string | undefined;
  connector: string;
  endpoint: unknown;
  auth: ConnectorAuth;
  credential?: unknown;
  /**
   * The git hosts the connector's credential serves in sandboxes (a template's `git`, or the
   * create body's; validated by the SDK's `GitSourceSchema`), stored in `connectors.git_hosts`.
   */
  git?: GitSource | undefined;
  /** The connector's own description (`connectors.description`; blank or absent: none). */
  description?: string | undefined;
  /**
   * Install from a platform catalog connector template (T26, filled in by the catalog service,
   * not accepted over HTTP): the connector records its source item and version, the item policy is
   * re-checked in the transaction (a template inside an app passes the app item); once the tool
   * snapshot exists, `defaultToolPolicies` set the default policies (`policy_source 'template'`).
   * Absent = custom; rejected when the deployment setting `customConnectors` is deny
   * (`catalog.custom_disabled`).
   */
  template?: ConnectorTemplateRef | undefined;
  /**
   * The name and slug are chosen under the org lock (one more connector from a template, ruling
   * P4-T6-10; not accepted over HTTP; `slug` must be absent): the first free of `name` (else
   * `display`) with its derived slug, then `<display> 2` with `_2`, `3` with `_3`, ... (a given
   * `name` is kept, only its slug suffixed), among the org's live connectors and the installed
   * plugins' names. Chosen after the outbound calls, so a race never repeats them.
   */
  slugDefault?: { display: string; name?: string | undefined } | undefined;
}

/** What the shared connector insert writes besides the request's input. */
export interface ConnectorWrite {
  id: string;
  slug: string;
  endpoint: unknown;
  owner: CredentialOwner | undefined;
  secret: StaticSecret | undefined;
  oauth: OAuthSetup | undefined;
  /** The tool listing (none for an authorization-code connector or a deferred create). */
  listed: { specs: unknown; resources: boolean } | undefined;
  /** The template's setup guide it is set up with (null: none, or a custom connector). */
  guideAck: GuideAck | null;
}

/** Identifies which catalog item and template a connector came from. */
export interface ConnectorTemplateRef {
  itemId: string;
  version: string;
  /** Template id inside an app plugin; absent for standalone connector template items. */
  templateId?: string | undefined;
  defaultToolPolicies?: Record<string, ToolPolicy> | undefined;
  /** The item whose policy approves this install (a dependency's template: the installed plugin). */
  approvedBy?: string | undefined;
  /**
   * One more connector from a platform connector template (ruling P4-T6-8): the template must be
   * on in the org, re-checked under the org lock (`component.off` / `component.not_found`).
   */
  mustBeOn?: boolean | undefined;
}

/**
 * A connector updated to another version of its catalog template (the platform plugin update fans
 * a changed template out to every connector with its `platform_template_id`, ruling E2): only
 * template-owned fields change (endpoint preset, auth preset, default tool policies still at the
 * template default); the name, slug, status, tools and credentials stay, unless `resetCredentials`.
 */
export interface TemplateUpdateInput {
  /** The new template's endpoint preset with the org's values at its editable paths. */
  endpoint: unknown;
  auth: ConnectorAuth;
  /** The template version (itemId, version, templateId, defaultToolPolicies). */
  template: ConnectorTemplateRef;
  /** The new template's git hosts (template-owned: replaces `git_hosts`; absent clears them). */
  git?: GitSource | undefined;
  /**
   * The auth method or the credentials it needs changed: the connector's credentials (org and
   * personal, OAuth client and tokens) are cleared and `credential` (an org or the actor's static
   * credential, or the OAuth client) is set.
   */
  resetCredentials: boolean;
  credential?: unknown;
}

/** A `TemplateUpdateInput` validated by `prepareTemplateUpdate`. */
export interface PreparedTemplateUpdate {
  input: TemplateUpdateInput;
  endpoint: unknown;
  owner?: CredentialOwner;
  secret?: StaticSecret;
  oauth?: OAuthSetup;
}

export interface PreviewConnectorInput {
  name?: string | undefined;
  slug?: string | undefined;
  connector: string;
  endpoint: unknown;
  auth?: ConnectorAuth | undefined;
  credential?: unknown;
}

/** Preview shape of a tool: a subset matching the post-install view (non-null `issue` = disabled on install). */
export interface ToolPreview {
  name: string;
  key: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: ToolAnnotations | null;
  defaultPolicy: ToolPolicy;
  issue: string | null;
  source: ToolSource;
}

/**
 * Connector preview (Ruling A20): `tools` is null when tools were not listed (auth omitted,
 * required credential omitted, or OAuth authorization code flow); `authHints` / `operations` come
 * from `connector.inspect` (empty / omitted if unimplemented).
 */
export interface ConnectorPreview {
  tools: ToolPreview[] | null;
  /** Disabled / skipped tools and reasons when listing (same as install issues; first duplicate wins). */
  issues: ToolIssue[];
  authHints: AuthHint[];
  operations?: ConnectorOperation[];
}

export interface UpdateConnectorInput {
  name?: string | undefined;
  status?: "active" | "disabled" | undefined;
  tools?: Record<string, { status?: "enabled" | "disabled" | undefined }> | undefined;
  /**
   * Use this connector's credential for git in sandboxes (sandbox git credentials spec §6.2): only
   * an org-ownership connector that declares git hosts; pushes are then the bot's.
   */
  useForGit?: boolean | undefined;
  /** The connector's own description; null or blank removes it. */
  description?: string | null | undefined;
  /**
   * Endpoint fields to change on a connector made from a connector template, only at the paths
   * its current template lists in `editableEndpoint` (merged onto the stored endpoint).
   */
  endpoint?: Record<string, unknown> | undefined;
}

/** Result of OAuth pre-install setup: the client to store and (for client credentials) the org token. */
export interface OAuthSetup {
  client: OAuthClientRecord;
  tokens?: OAuthTokenRecord;
}

/**
 * Live host adapter passed from `ConnectorsService` to its submodules.
 * Dependencies are read lazily via getters so minimal prototype test fixtures never dereference
 * unused fields; cross-boundary calls route back through `ConnectorsService` so `@Transactional`
 * decorators and `vi.spyOn` spies continue to intercept them.
 */
export interface ConnectorsHost {
  readonly db: KernelSchemaDb;
  readonly registry: ToolRegistry;
  readonly credentials: Credentials;
  readonly config: Pick<KernelConfigService, "get">;
  readonly drift: ToolDrift;
  readonly orgLock: Pick<OrgLock, "lock" | "tryLock" | "lockAndAuthorize">;
  readonly outbox: Pick<OutboxService, "add">;
  readonly locks: Pick<LockService, "run">;
  readonly guides: Pick<PluginGuides, "templateAck" | "connectorStates">;
  readonly hints: HintPublisher;
  readonly egress: ConnectorEgress;

  checkCreateInput(
    actorAccountId: string | null,
    input: CreateConnectorInput,
    opts?: { deferred?: boolean },
  ): { slug: string; endpoint: unknown; owner?: CredentialOwner; secret?: StaticSecret };
  kindAvailable(orgId: string, kind: string): Promise<boolean>;
  setupOf(orgId: string, r: Pick<ConnectorRow, "id" | "auth">): Promise<ConnectorSetup>;
  currentGuide(org: { orgId: string; role: OrgRole }, connectorId: string): Promise<GuideAck>;
  removeIn(
    orgId: string,
    connectorId: string,
    actorAccountId: string | null,
    actorTokenId?: string,
    reason?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<void>;

  prepareOAuth(
    auth: OAuthAuth,
    endpoint: unknown,
    credential: unknown,
    publicUrl: string,
    scope?: { orgId: string; connectorId?: string; accountId?: string | undefined },
  ): Promise<OAuthSetup>;
  createIn(
    orgId: string,
    actorAccountId: string,
    input: CreateConnectorInput,
    actorTokenId: string | undefined,
    auditDetail: Record<string, unknown> | undefined,
    c: ConnectorWrite,
  ): Promise<{ connector: ConnectorDetail; issues: ToolIssue[] }>;
  writeConnectorIn(
    orgId: string,
    actorAccountId: string | null,
    input: CreateConnectorInput,
    actorTokenId: string | undefined,
    auditDetail: Record<string, unknown> | undefined,
    c: ConnectorWrite,
  ): Promise<ToolIssue[]>;
  oweToolList(
    orgId: string,
    connectorId: string,
    trigger: ConnectorToolsTrigger,
    accountId?: string,
  ): Promise<void>;
  detail(
    db: KernelSchemaDb,
    orgId: string,
    connectorId: string,
    viewerAccountId: string,
  ): Promise<ConnectorDetail>;
  ackIn(
    orgId: string,
    connectorId: string,
    ack: GuideAck,
    actorAccountId: string,
    actorTokenId: string | undefined,
    auditDetail: Record<string, unknown> | undefined,
  ): Promise<ConnectorDetail>;
  refreshIn(
    orgId: string,
    connectorId: string,
    actorAccountId: string,
    actorTokenId: string | undefined,
    opts: { trigger?: "first_connect"; auditDetail?: Record<string, unknown> },
    listedEndpoint: unknown,
    rows: SnapshotRow[],
    issues: ToolIssue[],
  ): Promise<{ connector: ConnectorDetail; issues: ToolIssue[]; changes: DriftChanges }>;
  storeListedIn(
    orgId: string,
    connectorId: string,
    listedEndpoint: unknown,
    rows: SnapshotRow[],
    accountId: string | undefined,
  ): Promise<boolean>;
  setCredentialIn(
    orgId: string,
    connectorId: string,
    actorAccountId: string,
    ownership: "org" | "personal",
    value: unknown,
    actorTokenId: string | undefined,
    auditDetail: Record<string, unknown> | undefined,
  ): Promise<void>;
  rotateOAuthClient(
    orgId: string,
    connectorId: string,
    actorAccountId: string,
    auth: OAuthAuth,
    endpoint: unknown,
    value: unknown,
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<void>;
  storeOAuthClient(
    orgId: string,
    connectorId: string,
    actorAccountId: string,
    auth: OAuthAuth,
    client: OAuthClientRecord,
    tokens: OAuthTokenRecord | undefined,
    actorTokenId: string | undefined,
    auditDetail: Record<string, unknown> | undefined,
  ): Promise<void>;
  storeRegisteredClientIn(
    orgId: string,
    connectorId: string,
    accountId: string,
    client: OAuthClientRecord,
    discoveredAt: unknown,
  ): Promise<OAuthClientRecord | null>;
}
