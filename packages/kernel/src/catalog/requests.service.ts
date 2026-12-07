import { randomUUID } from "node:crypto";
import type { LocalizedName } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import type { AgentDefinition } from "../agents/definition.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { OrgExtensionConfigs } from "../extensions/org-config.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import { type AccountAvatar, avatarColumns, personAvatarUrl } from "../identity/account-avatar.js";
import { audit } from "../identity/audit.js";
import { readOrgMarketplaceBrowse } from "../identity/settings.js";
import { SuperAdminLock } from "../identity/super-admin.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { withOrgScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { LockService } from "../infra/lock/lock.service.js";
import { WithLock } from "../infra/lock/with-lock.decorator.js";
import type { HintPublisher } from "../invalidation/audiences.js";
import { acctTopic } from "../invalidation/hints.js";
import { InvalidationHints } from "../invalidation/invalidation-hints.js";
import { ModelEnablement } from "../models/enablement.js";
import { OrgLock } from "../orgs/org-lock.js";
import { roleAtLeast } from "../orgs/roles.js";
import {
  type DeviceNetworkSetting,
  ORG_SANDBOX_ALLOW_HOSTS_MAX,
  OrgSettingsService,
  readOrgSettings,
} from "../orgs/settings.service.js";
import { ProviderRegistry } from "../runtime/providers.js";
import { type NetworkLimits, orgEffectiveHosts, orgHostOutsideCeiling } from "../sandbox/modes.js";
import { orgAllows } from "../sandbox/network-grants.js";
import { ConnectorsService } from "../tools/connectors.service.js";
import { CatalogService, type MarketplaceImportResult } from "./catalog.service.js";
import { CatalogScopeService } from "./catalog-scope.service.js";
import { ComponentScopeService } from "./component-scope.service.js";
import { loadComponents } from "./component-state.js";
import { type EnableDecision, withEnableDecision } from "./enable-decision.js";
import {
  type EnableLive,
  modelListingOf,
  resolveSubject,
  resolveSubjects,
  settleRequestRows,
} from "./enable-requests.js";
import {
  decodeModelId,
  type EnableRequestDetail,
  type EnableTarget,
  readEnableDetail,
  sameTarget,
  targetKey,
} from "./enable-targets.js";
import { assertEntryNotDeprecated, loadMarketplaceEntry } from "./marketplaces.service.js";
import { OrgCatalogService } from "./org-catalog.service.js";
import { PluginImport } from "./plugin-import.js";
import { DEPLOYMENT_KINDS, publishRequestHints } from "./request-hints.js";
import type { RequestActorOpts } from "./request-rules.js";
import { itemsSeenBy } from "./scope-state.js";

export type CatalogRequestKind =
  | "access"
  | "import"
  | "enable"
  | "connector_setup"
  | "network_allowlist";
export type CatalogRequestStatus = "pending" | "approved" | "rejected" | "cancelled";

/**
 * What a `network_allowlist` request asks for (network ask-to-allow spec §5.3): the hosts (sorted,
 * lowercased, exact) and the conversation and agent of the blocked command, when the member gave
 * them. Stored in `catalog_requests.detail`; the member's note is the request's `note`.
 */
export interface NetworkRequestDetail {
  hosts: string[];
  conversationId: string | null;
  agentId: string | null;
}

/** A member's network request input (`POST /orgs/:orgId/catalog-requests/network`). */
export interface NetworkRequestInput {
  hosts: string[];
  note?: string | undefined;
  conversationId?: string | undefined;
  agentId?: string | undefined;
}

/** A pending connector a `connector_setup` request waits for (ruling P4-T6-5). */
export interface SetupRequestConnector {
  /** The agent's `pendingConnectors[].key` (the bind route's `:key`). */
  key: string;
  label: string;
  /** `template`: made from a platform connector template; `needs`: a hand-configured one. */
  kind: "template" | "needs";
  /**
   * What configures it, so an org admin acts from the request without opening the agent (fix
   * round 1): `template.id` is the platform connector template's id (pick an org connector made
   * from it, or `POST connector-templates/:id/connectors`), `displayName` its display name (null
   * once the template row is gone); `needs` the protocol (the connector kind to pick), the endpoint
   * and the tools of the hand-configured connector the template recorded.
   */
  source:
    | { template: { id: string; displayName: LocalizedName | null } }
    | { needs: { protocol: "mcp" | "openapi"; endpoint: string; tools: string[] } };
  /** The tool names the agent takes once bound; null = all of the connector's tools. */
  tools: string[] | null;
  /** The tool names the entry tightens a policy for (names only, sorted). */
  policies: string[];
}

/**
 * A catalog request (spec §5.1): the inbox's `catalog_request` (pending `enable` and
 * `connector_setup` requests, for the org admins) and `catalog_request_decided` (the requester's
 * decided requests), and the super admin's list (`access` and `import`). `item` is null for an
 * `import` request until its confirm writes the item, and always for `connector_setup`; `entry` is
 * the marketplace entry of an `import` request. A `connector_setup` request (ruling P4-7) names its
 * agent (`agent`) and what it still waits for (`connectors`); both are null for other kinds.
 */
export interface CatalogRequestView {
  id: string;
  orgId: string;
  orgName: string;
  kind: CatalogRequestKind;
  item: { id: string; name: string; displayName: LocalizedName | null } | null;
  entry: { marketplaceId: string | null; name: string; version: string | null } | null;
  /**
   * The agent of a `connector_setup` request: its current name, `deleted` once soft-deleted (the
   * request is then cancelled). Null for other kinds.
   */
  agent: { id: string; name: string; deleted: boolean } | null;
  /**
   * The pending connectors a `connector_setup` request waits for, with their labels from the
   * agent's current version (keys it no longer has are left out; empty once closed). Null for
   * other kinds.
   */
  connectors: SetupRequestConnector[] | null;
  /** The hosts, conversation and agent of a `network_allowlist` request; null for other kinds. */
  network: NetworkRequestDetail | null;
  /**
   * An `enable` request's switch (`target`), what the member pointed at (`subject`, the target
   * itself for a legacy request), the target's name and display name (a component's, a
   * connector's, an extension's or model's own name; null once gone) and why a switch change
   * cancelled it (`target_changed`, else null). Null for other kinds.
   */
  enable: EnableRequestView | null;
  status: CatalogRequestStatus;
  note: string;
  /** The optional reason of a rejection. */
  reason: string | null;
  requestedBy: string | null;
  /** 申请人的显示名（账号已删除为 null）。 */
  requestedByName: string | null;
  /** The requester's avatar URL (null: none, or the account is gone). */
  requestedByAvatarUrl: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  /** The prepared import of an approved `import` request that is not confirmed yet. */
  stagingId: string | null;
  createdAt: string;
}

/** The `enable` fields of a {@link CatalogRequestView}. */
export interface EnableRequestView {
  target: EnableTarget;
  subject: EnableTarget;
  name: string | null;
  displayName: LocalizedName | null;
  cancelReason: "target_changed" | null;
}

/** A member's point-of-use enable request (`POST /orgs/:orgId/catalog-requests/enable`). */
export interface EnableRequestInput {
  subject: EnableTarget;
  note?: string | undefined;
}

/**
 * An org admin's decision: the request, and `needs_another_switch` when approving turned the
 * requested switch on but the member's item still needs another switch (the request is then
 * cancelled so the member asks for it).
 */
export interface OrgDecisionResult {
  request: CatalogRequestView;
  notice: "needs_another_switch" | null;
}

/** A decision: approve, or reject with an optional reason the requester sees. */
export interface CatalogDecision {
  approve: boolean;
  reason?: string | undefined;
}

/** The most pending `network_allowlist` requests one member may have in an org. */
export const NETWORK_REQUESTS_PENDING_MAX = 10;

/** 申请列表一次最多返回的条数。 */
export const CATALOG_REQUESTS_LIST_MAX = 200;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Keeps an `in` list non-empty. */
const NIL_UUID = "00000000-0000-0000-0000-000000000000";

const requestNotFound = () =>
  new ApiError("catalog.request_not_found", "Catalog request not found");
const itemNotFound = () => new ApiError("catalog.item_not_found", "Catalog item not found");
const itemDisabled = () =>
  new ApiError(
    "catalog.item_disabled",
    "This catalog item is disabled by the super admin and cannot be requested",
  );
const alreadyDecided = () =>
  new ApiError("catalog.request_decided", "This request has already been decided");
const pendingExists = () =>
  new ApiError(
    "catalog.request_pending",
    "This organization already has a pending request of this kind for it",
  );

const enableStale = (why: string) =>
  new ApiError(
    "catalog.request_stale",
    `What this request asks for has changed (${why}); it was cancelled and the member can ask again for what is needed now`,
  );

const deploymentEgressNone = () =>
  new ApiError(
    "catalog.request_invalid",
    "The platform turned sandbox network off; only a super admin can turn it on",
  );

/**
 * The allowlist the organization's sandbox-mode devices reach (org egress ceiling spec §D3): the
 * org's effective hosts, whatever its cloud mode. An open cloud network does not make a host
 * "already allowed": a local device in sandbox mode always receives the allowlist, so a host its
 * network ask tells the person to ask an admin about must be addable (network ask spec §5.3).
 */
function sandboxAllowlist(
  limits: NetworkLimits,
  org: DeviceNetworkSetting | undefined,
): { kind: "allowlist"; hosts: string[] } {
  return { kind: "allowlist", hosts: orgEffectiveHosts(limits, org) };
}

/** Hosts beyond the platform's ceiling: only a super admin adds them (spec §D2). */
const outsideCeiling = (hosts: string[]) =>
  new ApiError(
    "catalog.request_invalid",
    `The platform limits sandbox hosts to its allowlist; only a super admin can add ${hosts.join(", ")} (sandbox.limits.allowHosts)`,
  );

/** A unique violation (the partial index of pending requests). */
const isUniqueViolation = (e: unknown) =>
  typeof e === "object" && e !== null && (e as { code?: unknown }).code === "23505";

/** The org-level kinds (decided by the org admins). */
const ORG_KINDS = ["enable", "connector_setup", "network_allowlist"] as const;

/**
 * Catalog requests under plugin scope (spec §5.1). Three kinds, one pending request per (org,
 * kind, item or entry) (partial unique indexes; org-side writes run inside the org row lock):
 * - `enable`: a member asks the org admins to switch on an item that is off in the org (an
 *   `optional` item); an org admin approving it switches the item on, as that admin;
 * - `access`: an org admin asks the super admin for a `named` item shown to orgs outside its
 *   list; approving adds the org to the list (`CatalogScopeService.addOrg`), the scope sync then
 *   installs it;
 * - `import`: an org admin asks for a marketplace entry not in the catalog (deployment setting
 *   `orgMarketplaceBrowse`); approving prepares the import and returns its staging, the request
 *   resolves when the super admin confirms it (scope default `named` = the requesting org);
 * - `connector_setup` (ruling P4-7): one per agent (`agent_id`, `pending_keys`), asking the org
 *   admins to set up an agent's pending connectors; written by the agents module
 *   (`PendingConnectorRequests`), closed by binding (`approved`) or the agent's deletion
 *   (`cancelled`); here it is listed and rejected;
 * - `network_allowlist` (network ask-to-allow spec §5.3): a member asks the org admins to add hosts
 *   to the org's cloud network allowlist; approving merges them into the org's `deviceNetwork`.
 * A rejection stores an optional reason. Decided requests show in the requester's inbox until
 * dismissed. No in-process state.
 */
@Injectable()
export class CatalogRequestsService {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    /** The org row and super admin locks: both join the caller's transaction. */
    @Inject(OrgLock) private readonly orgLock: OrgLock,
    @Inject(SuperAdminLock) private readonly adminLock: SuperAdminLock,
    @Inject(OrgCatalogService) private readonly orgCatalog: OrgCatalogService,
    @Inject(CatalogScopeService) private readonly scope: CatalogScopeService,
    @Inject(CatalogService) private readonly catalog: CatalogService,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(PluginImport) private readonly pluginImport: PluginImport,
    /** Approving a network request writes the org's `deviceNetwork` through the settings path. */
    @Inject(OrgSettingsService) private readonly orgSettings: OrgSettingsService,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    /** Serializes the approvals of one `import` request (`@WithLock`). */
    @Inject(LockService) readonly lockService: LockService,
    /**
     * The ordinary switch writers an approved point-of-use enable request calls for its target
     * (extension, component, model, connector; a plugin goes through `orgCatalog.setSwitch`), and
     * the deployment's live state a request is checked against (loaded extensions, listed models).
     */
    @Inject(OrgExtensionConfigs) private readonly orgExtensions: OrgExtensionConfigs,
    @Inject(ComponentScopeService) private readonly components: ComponentScopeService,
    @Inject(ModelEnablement) private readonly models: ModelEnablement,
    @Inject(ConnectorsService) private readonly connectors: ConnectorsService,
    @Inject(ExtensionRegistry) private readonly extensions: ExtensionRegistry,
    @Inject(ProviderRegistry) private readonly providers: ProviderRegistry,
    @Inject(InvalidationHints) private readonly hints: HintPublisher,
  ) {}

  /** The kernel-schema handle of the current context (the transaction, else the pool). */
  private get db(): KernelSchemaDb {
    return this.kdb.db;
  }

  /**
   * A request for a catalog item (`POST /orgs/:orgId/catalog/:itemId/requests`): `enable`
   * (`catalog.request`, members and up) or `access` (`catalog.decide`, org admins), checked first.
   * The item as the org sees it: absent (missing, deleted, hidden, disabled for a member) ->
   * `catalog.item_not_found`; disabled -> `catalog.item_disabled` for an org admin; its extension
   * unable to run on the platform -> `catalog.request_invalid`; `access` needs
   * `not_offered`, `enable` needs `off` (else `catalog.request_invalid`); a pending request of the
   * kind -> `catalog.request_pending`. Audits `catalog.requested`.
   */
  async requestItem(
    orgId: string,
    actor: string,
    itemId: string,
    input: { kind: "access" | "enable"; note?: string | undefined },
    opts: RequestActorOpts = {},
  ): Promise<CatalogRequestView> {
    const action = input.kind === "access" ? "catalog.decide" : "catalog.request";
    await this.authorize(orgId, actor, action);
    if (!UUID_RE.test(itemId)) throw itemNotFound();
    const [item] = await this.orgCatalog.list(orgId, actor, itemId);
    if (!item) throw itemNotFound();
    if (item.state === "unavailable" && item.reason === "plugin_disabled") throw itemDisabled();
    if (item.state === "unavailable") {
      throw new ApiError(
        "catalog.request_invalid",
        `This plugin's extension cannot run on the platform now (${item.reason ?? "unavailable"}); only the super admin can fix that`,
      );
    }
    const want = input.kind === "access" ? "not_offered" : "off";
    if (item.state !== want) {
      throw new ApiError(
        "catalog.request_invalid",
        input.kind === "access"
          ? "This plugin is already offered to this organization"
          : "This plugin is not off in this organization (or not one an org admin switches on)",
      );
    }
    const id = await this.writeItemRequest(orgId, actor, item.name, itemId, input, opts);
    return this.view(id);
  }

  /** The role check alone, before any item error (a member cannot probe items by error codes). */
  @Transactional()
  private async authorize(
    orgId: string,
    actor: string,
    action: "catalog.request" | "catalog.decide",
  ): Promise<void> {
    await this.orgLock.lockAndAuthorize(orgId, actor, action);
  }

  @Transactional()
  private async writeItemRequest(
    orgId: string,
    actor: string,
    name: string,
    itemId: string,
    input: { kind: "access" | "enable"; note?: string | undefined },
    opts: RequestActorOpts,
  ): Promise<string> {
    const t = this.db;
    await this.orgLock.lockAndAuthorize(
      orgId,
      actor,
      input.kind === "access" ? "catalog.decide" : "catalog.request",
    );
    const existing = await t
      .selectFrom("catalog_requests")
      .select("id")
      .where("org_id", "=", orgId)
      .where("item_id", "=", itemId)
      .where("kind", "=", input.kind)
      .where("status", "=", "pending")
      .executeTakeFirst();
    if (existing) throw pendingExists();
    const id = randomUUID();
    try {
      await t
        .insertInto("catalog_requests")
        .values({
          id,
          org_id: orgId,
          item_id: itemId,
          kind: input.kind,
          // still written for the old NOT NULL / CHECK, never read
          stage: input.kind === "enable" ? "org" : "deployment",
          // an enable request names its switch, the plugin itself (0233)
          ...(input.kind === "enable" && {
            detail: JSON.stringify({
              target: { kind: "plugin", id: itemId },
              subject: { kind: "plugin", id: itemId },
              bundle: null,
            } satisfies EnableRequestDetail),
          }),
          requested_by: actor,
          note: input.note ?? "",
        })
        .execute();
    } catch (e) {
      if (isUniqueViolation(e)) throw pendingExists();
      throw e;
    }
    publishRequestHints(this.hints, [{ org_id: orgId, requested_by: actor, kind: input.kind }]);
    await audit(t, {
      actorAccountId: actor,
      ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
      orgId,
      action: "catalog.requested",
      target: id,
      detail: { itemId, name, kind: input.kind, ...opts.auditDetail },
    });
    return id;
  }

  /**
   * A member asks the org admins to allow hosts in the org's sandbox allowlist (`POST /orgs/:orgId/
   * catalog-requests/network`, `catalog.request`; network ask spec §5.3). The hosts arrive validated
   * (exact, lowercased) and are deduped and sorted here. The platform kill switch
   * (`sandbox.limits.egress: none`) -> `catalog.request_invalid` (only a super admin turns the
   * sandbox network on); {@link NETWORK_REQUESTS_PENDING_MAX} pending requests of the member already
   * -> `catalog.request_invalid`; every host already in the allowlist the org's sandbox-mode devices
   * reach -> `catalog.request_invalid`; a conversation or agent not in the org ->
   * `catalog.request_invalid`. A pending request of the same requester for the same host set is
   * returned as is (no second request). Audits `catalog.requested`.
   */
  async requestNetwork(
    orgId: string,
    actor: string,
    input: NetworkRequestInput,
    opts: RequestActorOpts = {},
  ): Promise<CatalogRequestView> {
    const id = await this.writeNetworkRequest(orgId, actor, input, opts);
    return this.view(id);
  }

  @Transactional()
  private async writeNetworkRequest(
    orgId: string,
    actor: string,
    input: NetworkRequestInput,
    opts: RequestActorOpts,
  ): Promise<string> {
    const t = this.db;
    await this.orgLock.lockAndAuthorize(orgId, actor, "catalog.request");
    const hosts = [...new Set(input.hosts.map((h) => h.toLowerCase()))].sort();
    const limits = this.config.get().sandbox.limits;
    if (limits.egress === "none") throw deploymentEgressNone();
    const settings = await readOrgSettings(t, orgId);
    const network = sandboxAllowlist(limits, settings.deviceNetwork);
    if (hosts.every((h) => orgAllows(h, { network }))) {
      throw new ApiError(
        "catalog.request_invalid",
        "This organization's sandbox network already allows these hosts; nothing to request",
      );
    }
    const beyond = hosts.filter((h) => orgHostOutsideCeiling(limits, h));
    if (beyond.length > 0) throw outsideCeiling(beyond);
    if (input.conversationId !== undefined) {
      const c = await t
        .selectFrom("conversations")
        .select("id")
        .where("id", "=", input.conversationId)
        .where("org_id", "=", orgId)
        .executeTakeFirst();
      if (!c) {
        throw new ApiError(
          "catalog.request_invalid",
          "The conversation is not in this organization",
        );
      }
    }
    if (input.agentId !== undefined) {
      const a = await t
        .selectFrom("agents")
        .select("id")
        .where("id", "=", input.agentId)
        .where("org_id", "=", orgId)
        .executeTakeFirst();
      if (!a) {
        throw new ApiError("catalog.request_invalid", "The agent is not in this organization");
      }
    }
    // The same requester asking for the same hosts again gets the pending request back (the org
    // row lock above serializes concurrent asks)
    const existing = await t
      .selectFrom("catalog_requests")
      .select("id")
      .where("org_id", "=", orgId)
      .where("kind", "=", "network_allowlist")
      .where("requested_by", "=", actor)
      .where("status", "=", "pending")
      .where(sql<boolean>`detail -> 'hosts' = ${JSON.stringify(hosts)}::jsonb`)
      .executeTakeFirst();
    if (existing) return existing.id;
    const pending = await t
      .selectFrom("catalog_requests")
      .select(sql<string>`count(*)`.as("n"))
      .where("org_id", "=", orgId)
      .where("kind", "=", "network_allowlist")
      .where("requested_by", "=", actor)
      .where("status", "=", "pending")
      .executeTakeFirstOrThrow();
    if (Number(pending.n) >= NETWORK_REQUESTS_PENDING_MAX) {
      throw new ApiError(
        "catalog.request_invalid",
        "You have too many pending domain requests; wait for an admin to handle them.",
      );
    }
    const detail: NetworkRequestDetail = {
      hosts,
      conversationId: input.conversationId ?? null,
      agentId: input.agentId ?? null,
    };
    const id = randomUUID();
    await t
      .insertInto("catalog_requests")
      .values({
        id,
        org_id: orgId,
        item_id: null,
        kind: "network_allowlist",
        // still written for the old NOT NULL / CHECK, never read
        stage: "org",
        detail: JSON.stringify(detail),
        requested_by: actor,
        note: input.note ?? "",
      })
      .execute();
    publishRequestHints(this.hints, [
      { org_id: orgId, requested_by: actor, kind: "network_allowlist" },
    ]);
    await audit(t, {
      actorAccountId: actor,
      ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
      orgId,
      action: "catalog.requested",
      target: id,
      detail: { kind: "network_allowlist", hosts, ...opts.auditDetail },
    });
    return id;
  }

  /**
   * A member asks the org admins to turn on what a picker subject needs (`POST /orgs/:orgId/
   * catalog-requests/enable`, Platform `plugins.request-enable`; `catalog.request`, checked
   * first). The kernel resolves the subject's owning switch in the org ({@link resolveSubject}): an
   * off plugin, a stopped extension, a switched-off skill, agent template or connector template, a
   * model the org disabled, or a disabled connector. Hidden (scope, an unshared plugin of another
   * org, a model its provider does not list or the platform disabled) -> the kind's not-found code;
   * disabled by the super admin -> `catalog.item_disabled` (org admins; a member gets not-found);
   * not offered, built in, already on, a provider unavailable or needing configuration ->
   * `catalog.request_invalid`; a plugin or extension that cannot run on the platform now ->
   * `catalog.request_invalid`. A pending request for the same switch is returned (`created`
   * false): to another member redacted ({@link redactFor}), and that member becomes a follower
   * who gets the decision notice too. Audits `catalog.requested`.
   */
  async requestEnable(
    orgId: string,
    actor: string,
    input: EnableRequestInput,
    opts: RequestActorOpts = {},
  ): Promise<{ request: CatalogRequestView; created: boolean }> {
    await this.authorize(orgId, actor, "catalog.request");
    const isAdmin = await this.isOrgAdmin(orgId, actor);
    const live = await this.liveFor(orgId, [input.subject]);
    const resolved = await resolveSubject(this.db, orgId, input.subject, isAdmin, live);
    if (!resolved.ok) throw resolved.error;
    await this.assertTargetLive(orgId, actor, resolved.target);
    const { id, created } = await this.writeEnableRequest(orgId, actor, isAdmin, input, live, opts);
    return { request: await this.viewFor(id, actor), created };
  }

  /**
   * What the providers list, read once when a subject is a model: for the org (its enabled
   * providers), and the platform's view (a provider off in the org: its model names).
   */
  private async liveFor(orgId: string, subjects: readonly EnableTarget[]): Promise<EnableLive> {
    const loaded = this.loadedExtensions();
    if (!subjects.some((s) => s.kind === "model")) return { loaded };
    const [org, platform] = await Promise.all([
      this.providers.catalog(orgId),
      this.providers.listWithStatus(),
    ]);
    return {
      models: modelListingOf(org),
      platformModels: modelListingOf(platform.filter((p) => p.available !== false)),
      loaded,
    };
  }

  /** The extensions loaded on this replica (a config-declared one has no install row). */
  private loadedExtensions(): ReadonlySet<string> {
    return new Set(this.extensions.manifests().map((m) => m.name));
  }

  /** One request as `viewer` reads it ({@link personalize}). */
  private async viewFor(id: string, viewer: string): Promise<CatalogRequestView> {
    const row = await this.baseQuery().where("r.id", "=", id).executeTakeFirst();
    if (!row) throw requestNotFound();
    const [view] = await this.toViews([row]);
    return personalize(view as CatalogRequestView, viewer, row.detail);
  }

  /**
   * The checks of a target that need the deployment's live state: a plugin whose extension
   * cannot run on the platform now, an extension that is not loaded.
   */
  private async assertTargetLive(orgId: string, actor: string, target: EnableTarget) {
    if (target.kind === "plugin") {
      const [item] = await this.orgCatalog.list(orgId, actor, target.id);
      if (!item) throw itemNotFound();
      if (item.state === "unavailable") {
        throw new ApiError(
          "catalog.request_invalid",
          `This plugin's extension cannot run on the platform now (${item.reason ?? "unavailable"}); only the super admin can fix that`,
        );
      }
      return;
    }
    if (target.kind === "extension" && this.extensions.current(target.id) === undefined) {
      throw new ApiError(
        "catalog.request_invalid",
        `Extension ${target.id} cannot run on the platform now; only the super admin can fix that`,
      );
    }
  }

  @Transactional()
  private async writeEnableRequest(
    orgId: string,
    actor: string,
    isAdmin: boolean,
    input: EnableRequestInput,
    live: EnableLive,
    opts: RequestActorOpts,
  ): Promise<{ id: string; created: boolean }> {
    const t = this.db;
    await this.orgLock.lockAndAuthorize(orgId, actor, "catalog.request");
    // resolved again under the org row lock (the switch writers take it too)
    const resolved = await resolveSubject(t, orgId, input.subject, isAdmin, live);
    if (!resolved.ok) throw resolved.error;
    const { target, bundle } = resolved;
    // a model whose provider list cannot be read is recorded as the provider extension
    const subject = resolved.subject ?? input.subject;
    const existing = await t
      .selectFrom("catalog_requests")
      .select(["id", "requested_by", "detail"])
      .where("org_id", "=", orgId)
      .where("kind", "=", "enable")
      .where("status", "=", "pending")
      .where(sql<boolean>`detail -> 'target' ->> 'kind' = ${target.kind}`)
      .where(sql<boolean>`detail -> 'target' ->> 'id' = ${target.id}`)
      .forUpdate()
      .executeTakeFirst();
    // a pending request whose own subject went stale (removed, hidden, another switch first) is
    // settled first (row locked above), so it never absorbs new askers; a fresh request follows
    const stale =
      existing !== undefined &&
      (
        await settleRequestRows(t, this.hints, orgId, [existing], { kind: "reconcile" }, () => ({
          actor: null,
        }))
      ).has(existing.id);
    if (existing && !stale) {
      // another member asking for the same switch follows the request: the decision or a
      // cancellation reaches them in the inbox too; each follower keeps their own latest subject,
      // judged on its own at settlement (the row may have dropped stale followers just above)
      const current = await t
        .selectFrom("catalog_requests")
        .select("detail")
        .where("id", "=", existing.id)
        .where("org_id", "=", orgId)
        .executeTakeFirstOrThrow();
      const followers = readEnableDetail(current.detail)?.followers ?? [];
      const mine = followers.find((f) => f.accountId === actor);
      if (existing.requested_by !== actor && !(mine && sameTarget(mine.subject, subject))) {
        const raw = (current.detail ?? {}) as Record<string, unknown>;
        const next = {
          ...raw,
          followers: [
            ...followers.filter((f) => f.accountId !== actor),
            { accountId: actor, subject },
          ],
        };
        await t
          .updateTable("catalog_requests")
          .set({ detail: JSON.stringify(next) })
          .where("id", "=", existing.id)
          .where("org_id", "=", orgId)
          .execute();
        publishRequestHints(this.hints, [
          { org_id: orgId, requested_by: existing.requested_by, kind: "enable", detail: next },
        ]);
      }
      return { id: existing.id, created: false };
    }
    const detail: EnableRequestDetail = { target, subject, bundle };
    const id = randomUUID();
    try {
      await t
        .insertInto("catalog_requests")
        .values({
          id,
          org_id: orgId,
          item_id: target.kind === "plugin" ? target.id : null,
          kind: "enable",
          // still written for the old NOT NULL / CHECK, never read
          stage: "org",
          detail: JSON.stringify(detail),
          requested_by: actor,
          note: input.note ?? "",
        })
        .execute();
    } catch (e) {
      if (isUniqueViolation(e)) throw pendingExists();
      throw e;
    }
    publishRequestHints(this.hints, [{ org_id: orgId, requested_by: actor, kind: "enable" }]);
    await audit(t, {
      actorAccountId: actor,
      ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
      orgId,
      action: "catalog.requested",
      target: id,
      detail: { kind: "enable", target, subject, ...opts.auditDetail },
    });
    return { id, created: true };
  }

  /** The account is an admin (or owner) of the org (the role read live). */
  private async isOrgAdmin(orgId: string, accountId: string): Promise<boolean> {
    const m = await this.db
      .selectFrom("memberships")
      .select("role")
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .executeTakeFirst();
    return m !== undefined && roleAtLeast(m.role, "admin");
  }

  /**
   * An org admin asks for a marketplace entry to be imported (`POST /orgs/:orgId/
   * marketplace-requests`, `catalog.decide`). The deployment setting `orgMarketplaceBrowse` off ->
   * `catalog.marketplace_browse_disabled`; the marketplace or the entry / version missing ->
   * `marketplace.not_found` / `marketplace.entry_not_found`; a deprecated version ->
   * `marketplace.entry_deprecated`; a live item of that name ->
   * `catalog.request_invalid` (ask for access instead) when the org can see or request that item
   * (a hidden one is not revealed: the request is accepted); a pending request for the entry ->
   * `catalog.request_pending`. Audits `catalog.requested`.
   */
  async requestImport(
    orgId: string,
    actor: string,
    input: { marketplaceId: string; name: string; version: string; note?: string | undefined },
    opts: RequestActorOpts = {},
  ): Promise<CatalogRequestView> {
    const id = await this.writeImportRequest(orgId, actor, input, opts);
    return this.view(id);
  }

  @Transactional()
  private async writeImportRequest(
    orgId: string,
    actor: string,
    input: { marketplaceId: string; name: string; version: string; note?: string | undefined },
    opts: RequestActorOpts,
  ): Promise<string> {
    const t = this.db;
    await this.orgLock.lockAndAuthorize(orgId, actor, "catalog.decide");
    if (!(await readOrgMarketplaceBrowse(t))) {
      throw new ApiError(
        "catalog.marketplace_browse_disabled",
        "Organizations cannot browse the marketplaces or request imports in this deployment",
      );
    }
    const { entry } = await loadMarketplaceEntry(
      t,
      this.config.get(),
      input.marketplaceId,
      input.name,
      input.version,
    );
    assertEntryNotDeprecated(entry);
    const live = await t
      .selectFrom("catalog_items")
      .select("id")
      .where("name", "=", input.name)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    // Only an item the org can see or request is named back to it; a hidden `named` item stays
    // unknown and the request is accepted (approving it adds the org to that item's list)
    if (live && (await itemsSeenBy(t, orgId, [live.id])).has(live.id)) {
      throw new ApiError(
        "catalog.request_invalid",
        `Plugin ${input.name} is already in the catalog; request access to it instead`,
      );
    }
    const existing = await t
      .selectFrom("catalog_requests")
      .select("id")
      .where("org_id", "=", orgId)
      .where("kind", "=", "import")
      .where("marketplace_id", "=", input.marketplaceId)
      .where("entry_name", "=", input.name)
      .where("status", "=", "pending")
      .executeTakeFirst();
    if (existing) throw pendingExists();
    const id = randomUUID();
    try {
      await t
        .insertInto("catalog_requests")
        .values({
          id,
          org_id: orgId,
          item_id: null,
          kind: "import",
          stage: "deployment",
          marketplace_id: input.marketplaceId,
          entry_name: input.name,
          entry_version: input.version,
          requested_by: actor,
          note: input.note ?? "",
        })
        .execute();
    } catch (e) {
      if (isUniqueViolation(e)) throw pendingExists();
      throw e;
    }
    publishRequestHints(this.hints, [{ org_id: orgId, requested_by: actor, kind: "import" }]);
    await audit(t, {
      actorAccountId: actor,
      ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
      orgId,
      action: "catalog.requested",
      target: id,
      detail: {
        kind: "import",
        marketplaceId: input.marketplaceId,
        name: input.name,
        version: input.version,
        ...opts.auditDetail,
      },
    });
    return id;
  }

  /**
   * An org admin decides a member's `enable`, `network_allowlist` or `connector_setup` request
   * (`catalog.decide`). Not this org's request of those kinds -> `catalog.request_not_found`;
   * decided -> `catalog.request_decided`. Approving a `network_allowlist` request merges its hosts
   * into the org's `deviceNetwork` (`approveNetwork`). Approving an `enable` request switches the
   * item on in the org as the deciding admin ({@link OrgCatalogService.setSwitch}: its errors, e.g. inputs the install
   * needs, leave the request pending); the install itself resolves the request. A
   * `connector_setup` request is approved only by binding its connectors (ruling P4-T6-6):
   * approving it -> `catalog.request_invalid`. Rejecting stores the reason. Audits
   * `catalog.request_decided`.
   */
  async decideOrg(
    orgId: string,
    actor: string,
    requestId: string,
    decision: CatalogDecision,
    opts: RequestActorOpts = {},
  ): Promise<OrgDecisionResult> {
    if (!UUID_RE.test(requestId)) throw requestNotFound();
    if (decision.approve) {
      const detail = await this.pendingOrgRequest(orgId, actor, requestId);
      // a network request is approved inside the decision (writeDecision), under the row lock
      if (detail !== null) return this.approveEnable(orgId, actor, requestId, detail, opts);
    }
    await this.writeDecision(requestId, actor, decision, opts, { orgId });
    return { request: await this.view(requestId), notice: null };
  }

  /**
   * Approves an enable request (spec: checked again at decision). While the stored target is
   * still the subject's owning switch, its ordinary writer is called with the approval in scope
   * ({@link withEnableDecision}): the writer's own transaction re-checks the request is pending
   * (FOR UPDATE) and records the approval with the switch write, so a concurrent reject or second
   * approval either commits first (this one fails with `catalog.request_decided` and its write
   * rolls back) or after (it finds the request decided). When the writer has nothing to write, or
   * the target is no longer the owning switch, {@link finishEnable} decides under the row lock: a
   * subject usable now is approved; one that needs another switch is cancelled and the admin gets
   * `catalog.request_stale`.
   */
  private async approveEnable(
    orgId: string,
    actor: string,
    requestId: string,
    detail: EnableRequestDetail,
    opts: RequestActorOpts,
  ): Promise<OrgDecisionResult> {
    const subject = detail.subject ?? detail.target;
    const live = await this.liveFor(orgId, [subject]);
    const resolved = await resolveSubject(this.db, orgId, subject, true, live);
    if (resolved.ok && sameTarget(resolved.target, detail.target)) {
      const d: EnableDecision = {
        orgId,
        requestId,
        target: detail.target,
        actor,
        actorTokenId: opts.actorTokenId,
        auditDetail: { requestId, ...opts.auditDetail },
      };
      await withEnableDecision(d, () =>
        this.applyEnable(orgId, actor, requestId, detail.target, opts),
      );
      // the committed row says what the writer's transaction decided (a rolled-back write, e.g.
      // a failed install, left it pending and threw)
      const after = await this.db
        .selectFrom("catalog_requests")
        .select(["status", "detail"])
        .where("id", "=", requestId)
        .where("org_id", "=", orgId)
        .executeTakeFirstOrThrow();
      // decided by someone else meanwhile (this writer had nothing to write)
      if (after.status !== "pending" && d.settled !== true) throw alreadyDecided();
      if (after.status === "approved") {
        return { request: await this.view(requestId), notice: null };
      }
      if (after.status === "cancelled") {
        // the switch is on, but the member's item needs another switch now
        return { request: await this.view(requestId), notice: "needs_another_switch" };
      }
      if (after.status !== "pending") throw alreadyDecided();
    }
    const why = await this.finishEnable(orgId, actor, requestId, live, opts);
    if (why !== null) throw enableStale(why);
    return { request: await this.view(requestId), notice: null };
  }

  /**
   * Turns an approved enable request's target on through the ordinary switch writer of its kind,
   * as the deciding admin (each re-checks its own rules and role under the org row lock): the
   * plugin switch (an install), the extension switch, the component switch, the org's model
   * list, or the connector's status. The writer settles the org's pending requests for the target
   * in its transaction ({@link settleEnableRequests}).
   */
  private async applyEnable(
    orgId: string,
    actor: string,
    requestId: string,
    target: EnableTarget,
    opts: RequestActorOpts,
  ): Promise<void> {
    const auditDetail = { requestId, ...opts.auditDetail };
    switch (target.kind) {
      case "plugin":
        await this.orgCatalog.setSwitch(
          orgId,
          actor,
          target.id,
          { enabled: true },
          opts.actorTokenId,
          auditDetail,
        );
        return;
      case "extension":
        await this.orgExtensions.put(
          orgId,
          target.id,
          { enabled: true },
          actor,
          opts.actorTokenId,
          {
            auditDetail,
          },
        );
        return;
      case "skill":
      case "agent_template":
      case "connector_template":
        await this.components.setSwitch(
          orgId,
          actor,
          target.kind,
          target.id,
          { enabled: true },
          opts.actorTokenId,
          auditDetail,
        );
        return;
      case "model": {
        const ref = decodeModelId(target.id);
        if (ref === null) throw new ApiError("model.not_found", "Model not found");
        await this.models.setOrg(
          orgId,
          ref.provider,
          { disable: [], enable: [ref.model] },
          { accountId: actor, tokenId: opts.actorTokenId, auditDetail },
        );
        return;
      }
      case "connector":
        await this.connectors.update(
          orgId,
          target.id,
          actor,
          { status: "active" },
          opts.actorTokenId,
          auditDetail,
        );
        return;
    }
  }

  /**
   * Decides an enable request whose writer recorded nothing, under the org row lock and the
   * request row FOR UPDATE: decided meanwhile -> `catalog.request_decided`; the subject usable
   * now -> approved; otherwise cancelled (`target_changed`, the member asks again). Returns why it
   * was cancelled, else null.
   */
  @Transactional()
  private async finishEnable(
    orgId: string,
    actor: string,
    requestId: string,
    live: EnableLive,
    opts: RequestActorOpts,
  ): Promise<string | null> {
    await this.orgLock.lockAndAuthorize(orgId, actor, "catalog.decide");
    const row = await this.db
      .selectFrom("catalog_requests")
      .select(["id", "status", "detail", "item_id"])
      .where("id", "=", requestId)
      .where("org_id", "=", orgId)
      .where("kind", "=", "enable")
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw requestNotFound();
    if (row.status !== "pending") throw alreadyDecided();
    const detail = readEnableDetail(row.detail);
    if (detail === null) throw requestNotFound();
    const outcomes = await settleRequestRows(
      this.db,
      this.hints,
      orgId,
      [row],
      { kind: "final" },
      () => ({
        actor,
        actorTokenId: opts.actorTokenId,
        auditDetail: { requestId, ...opts.auditDetail },
      }),
    );
    if (outcomes.get(requestId) === "approved") return null;
    const now = await resolveSubject(this.db, orgId, detail.subject ?? detail.target, true, live);
    return now.ok ? "another switch has to be turned on first" : now.error.message;
  }

  /**
   * The detail (target, subject) of a pending `enable` request of the org, null for a
   * `network_allowlist` one (the decider re-checked).
   */
  @Transactional()
  private async pendingOrgRequest(
    orgId: string,
    actor: string,
    requestId: string,
  ): Promise<EnableRequestDetail | null> {
    await this.orgLock.lockAndAuthorize(orgId, actor, "catalog.decide");
    const row = await this.db
      .selectFrom("catalog_requests")
      .select(["item_id", "status", "kind", "detail"])
      .where("id", "=", requestId)
      .where("org_id", "=", orgId)
      .where("kind", "in", [...ORG_KINDS])
      .executeTakeFirst();
    if (!row) throw requestNotFound();
    if (row.status !== "pending") throw alreadyDecided();
    if (row.kind === "connector_setup") {
      throw new ApiError(
        "catalog.request_invalid",
        "A connector setup request is resolved by binding the agent's connectors; reject it to refuse",
      );
    }
    if (row.kind === "network_allowlist") return null;
    const detail = readEnableDetail(row.detail);
    if (detail === null) throw requestNotFound();
    return detail;
  }

  /**
   * A super admin decides an `access` or `import` request (re-checked inside the super
   * admin lock; the request row FOR UPDATE). Missing or an `enable` request ->
   * `catalog.request_not_found`; decided -> `catalog.request_decided`. Approving `access`: the item
   * deleted or disabled -> `catalog.item_disabled`, the org deleted -> not found; otherwise the org
   * joins the item's `named` list. Approving `import` prepares the import of the entry and returns
   * it; the request stays pending, linked to the staging, until that confirm commits (approving
   * again prepares a new one). Audits `catalog.request_decided` (`catalog.request_import_prepared`
   * for an import's approval).
   */
  async decideDeployment(
    actor: string,
    requestId: string,
    decision: CatalogDecision,
    opts: RequestActorOpts = {},
  ): Promise<{ request: CatalogRequestView; import?: MarketplaceImportResult }> {
    if (!UUID_RE.test(requestId)) throw requestNotFound();
    const row = await this.pendingDeploymentRequest(actor, requestId);
    if (decision.approve && row.kind === "import")
      return this.approveImport(actor, requestId, opts);
    await this.writeDecision(requestId, actor, decision, opts, { deployment: true });
    return { request: await this.view(requestId) };
  }

  /**
   * Approves an `import` request, one approval of a request at a time (across replicas): an item
   * of the entry's name that holds the requested version already (one hidden from the org, which
   * is why the request was accepted) -> the org joins its `named` list at once, nothing imported;
   * a staging linked by an earlier approval and not expired -> that staging again; otherwise the
   * import is prepared and linked. The confirm of a staging adds the org to an item that exists by
   * then (`PluginImport.commit`).
   */
  @WithLock({ key: "catalog-request-#{1}", ttl: 60_000, waitTimeout: 180_000 })
  private async approveImport(
    actor: string,
    requestId: string,
    opts: RequestActorOpts,
  ): Promise<{ request: CatalogRequestView; import?: MarketplaceImportResult }> {
    const row = await this.pendingDeploymentRequest(actor, requestId);
    if (row.marketplace_id === null || row.entry_name === null) {
      throw new ApiError(
        "catalog.request_invalid",
        "The marketplace of this request was deleted; reject it",
      );
    }
    const existing = await this.db
      .selectFrom("catalog_items as i")
      .innerJoin("catalog_item_versions as v", "v.item_id", "i.id")
      .select("i.id")
      .where("i.name", "=", row.entry_name)
      .where("i.deleted_at", "is", null)
      .where("v.version", "=", row.entry_version ?? "")
      .executeTakeFirst();
    if (existing) {
      await this.writeDecision(requestId, actor, { approve: true }, opts, {
        deployment: true,
        grantItem: existing.id,
      });
      return { request: await this.view(requestId) };
    }
    if (row.staging_id !== null) {
      const staged = await this.pluginImport.staged(row.staging_id).catch(() => undefined);
      if (staged) {
        return {
          request: await this.view(requestId),
          import: {
            stagingId: staged.stagingId,
            review: staged.review,
            permissionsMismatch: staged.permissionsMismatch ?? null,
          },
        };
      }
    }
    const prepared = await this.catalog.importFromMarketplace(
      actor,
      {
        marketplaceId: row.marketplace_id,
        name: row.entry_name,
        ...(row.entry_version !== null && { version: row.entry_version }),
      },
      opts,
    );
    await this.linkStaging(actor, requestId, prepared.stagingId, opts);
    return { request: await this.view(requestId), import: prepared };
  }

  /** A pending `access` / `import` request (the row locked; the super admin re-checked). */
  @Transactional()
  private async pendingDeploymentRequest(actor: string, requestId: string) {
    await this.adminLock.lockAndAuthorize(actor);
    // org-filter: super admin decides deployment requests of every org (adminLock just above)
    const row = await this.db
      .selectFrom("catalog_requests")
      .select(["kind", "status", "marketplace_id", "entry_name", "entry_version", "staging_id"])
      .where("id", "=", requestId)
      .where("kind", "in", [...DEPLOYMENT_KINDS])
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw requestNotFound();
    if (row.status !== "pending") throw alreadyDecided();
    return row;
  }

  /** Links a still pending `import` request to its prepared staging. */
  @Transactional()
  private async linkStaging(
    actor: string,
    requestId: string,
    stagingId: string,
    opts: RequestActorOpts,
  ): Promise<void> {
    await this.adminLock.lockAndAuthorize(actor);
    // org-filter: super admin links any org's import request (adminLock just above)
    const row = await this.db
      .selectFrom("catalog_requests")
      .select(["org_id", "status", "entry_name", "requested_by", "kind"])
      .where("id", "=", requestId)
      .forUpdate()
      .executeTakeFirstOrThrow();
    if (row.status !== "pending") throw alreadyDecided();
    await this.db
      .updateTable("catalog_requests")
      .set({ staging_id: stagingId })
      .where("id", "=", requestId)
      .where("org_id", "=", row.org_id)
      .execute();
    // the request views carry the pending staging (the platform inbox's and the requester's)
    publishRequestHints(this.hints, [row]);
    await audit(this.db, {
      actorAccountId: actor,
      ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
      orgId: row.org_id,
      action: "catalog.request_import_prepared",
      target: requestId,
      detail: { name: row.entry_name, stagingId },
    });
  }

  /**
   * Writes a decision (the request row FOR UPDATE): org side (`orgId`: the org admin re-checked,
   * `enable` only) or deployment side (the super admin re-checked, `access` / `import`). An
   * approval of an `enable` request may find it approved already by the install it triggered.
   */
  @Transactional()
  private async writeDecision(
    requestId: string,
    actor: string,
    decision: CatalogDecision,
    opts: RequestActorOpts,
    side: { orgId: string } | { deployment: true; grantItem?: string },
  ): Promise<void> {
    const t = this.db;
    if ("orgId" in side) await this.orgLock.lockAndAuthorize(side.orgId, actor, "catalog.decide");
    else await this.adminLock.lockAndAuthorize(actor);
    let q = t
      .selectFrom("catalog_requests")
      .select(["id", "org_id", "item_id", "kind", "status", "decided_by", "detail", "requested_by"])
      .where("id", "=", requestId);
    q =
      "orgId" in side
        ? q.where("org_id", "=", side.orgId).where("kind", "in", [...ORG_KINDS])
        : q.where("kind", "in", [...DEPLOYMENT_KINDS]);
    const row = await q.forUpdate().executeTakeFirst();
    if (!row) throw requestNotFound();
    if (row.status !== "pending") {
      // The switch-on of this approval already resolved it (the install approves pending requests)
      if (decision.approve && row.kind === "enable" && row.status === "approved") return;
      throw alreadyDecided();
    }
    if (decision.approve && row.kind === "access" && row.item_id !== null) {
      const item = await t
        .selectFrom("catalog_items")
        .select(["deleted_at", "disabled"])
        .where("id", "=", row.item_id)
        .executeTakeFirst();
      if (!item || item.deleted_at !== null || item.disabled) throw itemDisabled();
      const org = await t
        .selectFrom("orgs")
        .select("deleted_at")
        .where("id", "=", row.org_id)
        .executeTakeFirst();
      if (!org || org.deleted_at !== null) throw requestNotFound();
      await this.scope.addOrg(actor, row.item_id, row.org_id, { ...opts, requestId });
    }
    if (decision.approve && row.kind === "network_allowlist") {
      await this.approveNetwork(row.org_id, actor, requestId, row.detail, opts);
    }
    // An `import` request whose entry is in the catalog already: the org joins that item's list
    const grantItem = "grantItem" in side ? side.grantItem : undefined;
    if (decision.approve && row.kind === "import" && grantItem !== undefined) {
      await this.scope.addOrg(actor, grantItem, row.org_id, { ...opts, requestId });
    }
    await t
      .updateTable("catalog_requests")
      .set({
        status: decision.approve ? "approved" : "rejected",
        reason: decision.approve ? null : (decision.reason ?? null),
        ...(grantItem !== undefined && { item_id: grantItem }),
        decided_by: actor,
        decided_at: sql<Date>`now()`,
      })
      .where("id", "=", requestId)
      .where("org_id", "=", row.org_id)
      .execute();
    publishRequestHints(this.hints, [row]);
    await audit(t, {
      actorAccountId: actor,
      ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
      orgId: row.org_id,
      action: "catalog.request_decided",
      target: requestId,
      detail: {
        itemId: row.item_id,
        kind: row.kind,
        decision: decision.approve ? "approve" : "reject",
        ...(!decision.approve && decision.reason !== undefined && { reason: decision.reason }),
      },
    });
  }

  /**
   * Approves a `network_allowlist` request inside its decision's transaction: the hosts the org's
   * sandbox allowlist does not hold yet are added to the org's `deviceNetwork` delta (an extra
   * host, or out of the exclusions for a platform host the org had dropped), through
   * {@link OrgSettingsService.update} (audited `org.settings_updated` with `requestId`). The
   * platform's list is never copied, so the org keeps following it (org egress ceiling spec §D1).
   * The org's network mode is kept: the hosts cap local sandbox devices, and approving a host
   * never turns an open cloud network into an allowlist (auto mode hardening spec K1). A host
   * beyond the platform's ceiling (`orgHosts: within`) refuses the whole request. The platform
   * kill switch, more
   * than {@link ORG_SANDBOX_ALLOW_HOSTS_MAX} hosts -> `catalog.request_invalid`; decided with an API
   * token -> `org.sandbox_egress_not_allowed` (only a person widens the network). Hosts all allowed
   * already: nothing is written.
   */
  private async approveNetwork(
    orgId: string,
    actor: string,
    requestId: string,
    detail: unknown,
    opts: RequestActorOpts,
  ): Promise<void> {
    const hosts = (detail as Partial<NetworkRequestDetail> | null)?.hosts ?? [];
    const limits = this.config.get().sandbox.limits;
    if (limits.egress === "none") throw deploymentEgressNone();
    const current = (await readOrgSettings(this.db, orgId)).deviceNetwork;
    // the hosts the org's sandbox-mode devices reach now (an open cloud network still gives them
    // the allowlist: a host their network ask names must be addable)
    const network = sandboxAllowlist(limits, current);
    const missing = hosts.filter((h) => !orgAllows(h, { network }));
    if (missing.length === 0) return;
    // the whole request is refused when a host is beyond the platform's ceiling (never partly)
    const beyond = missing.filter((h) => orgHostOutsideCeiling(limits, h));
    if (beyond.length > 0) throw outsideCeiling(beyond);
    // a delta, never a copy of the platform's list: a host the org had dropped from the platform's
    // list comes back out of the exclusions (base platform), any other becomes an extra
    const excluded = current?.excludedHosts ?? [];
    const platformBase = (current?.base ?? "platform") === "platform";
    const readmit = platformBase
      ? missing.filter((h) => excluded.includes(h) && limits.allowHosts.includes(h))
      : [];
    const added = missing.filter((h) => !readmit.includes(h));
    const extraHosts = [...new Set([...(current?.extraHosts ?? []), ...added])];
    if (extraHosts.length > ORG_SANDBOX_ALLOW_HOSTS_MAX) {
      throw new ApiError(
        "catalog.request_invalid",
        `The organization's sandbox allowlist would exceed ${ORG_SANDBOX_ALLOW_HOSTS_MAX} extra hosts; remove some in the organization settings first`,
      );
    }
    const excludedHosts = excluded.filter((h) => !readmit.includes(h));
    // the stored value is sent back whole with the hosts changed; the mode is never written
    // (approving a host never turns an open cloud network into an allowlist, K1)
    const deviceNetwork: DeviceNetworkSetting = {
      ...current,
      ...(extraHosts.length > 0 ? { extraHosts } : {}),
      ...(excludedHosts.length > 0 ? { excludedHosts } : {}),
    };
    if (excludedHosts.length === 0) delete deviceNetwork.excludedHosts;
    // approving widens the org's network allowlist: only a person in a session does that, never an
    // API token (auto mode spec §4.3; the Platform tool has no decide operation at all)
    await this.orgSettings.update(
      orgId,
      { deviceNetwork },
      actor,
      opts.actorTokenId,
      { requestId },
      { onlyNarrows: opts.actorTokenId !== undefined },
    );
  }

  /**
   * The requester dismisses a decided request from the inbox (`POST /orgs/:orgId/
   * catalog-requests/:id/dismiss`). Not the requester's decided request in this org ->
   * `catalog.request_not_found`.
   */
  async dismiss(orgId: string, accountId: string, requestId: string): Promise<void> {
    if (!UUID_RE.test(requestId)) throw requestNotFound();
    const r = await this.db
      .updateTable("catalog_requests")
      .set({ dismissed_at: sql<Date>`now()` })
      .where("id", "=", requestId)
      .where("org_id", "=", orgId)
      .where("requested_by", "=", accountId)
      .where("status", "in", DECIDED_STATUSES)
      .where(decidedForRequester("status", "detail"))
      .where("dismissed_at", "is", null)
      .executeTakeFirst();
    // a dismissal changes only the dismissing person's inbox (no admin list shows it)
    const dismissed = () =>
      this.hints.publishAfterCommit([acctTopic(accountId)], { kind: "requests" });
    if (r.numUpdatedRows > 0n) return dismissed();
    // a follower of an enable request dismisses their own copy of the notice
    const f = await this.db
      .updateTable("catalog_requests")
      .set({
        detail: sql`jsonb_set(detail, '{dismissedBy}', coalesce(detail -> 'dismissedBy', '[]'::jsonb) || to_jsonb(${accountId}::text))`,
      })
      .where("id", "=", requestId)
      .where("org_id", "=", orgId)
      .where("kind", "=", "enable")
      .where("status", "in", DECIDED_STATUSES)
      .where(decidedForRequester("status", "detail"))
      .where(
        sql<boolean>`detail -> 'followers' @> jsonb_build_array(jsonb_build_object('accountId', ${accountId}::text))`,
      )
      .where(sql<boolean>`NOT coalesce(detail -> 'dismissedBy', '[]'::jsonb) ? ${accountId}`)
      .executeTakeFirst();
    if (f.numUpdatedRows === 0n) throw requestNotFound();
    dismissed();
  }

  /** 超级管理员的申请列表（`access` / `import`；`status` 缺省 pending），新的在前。 */
  async listDeployment(q: { status?: CatalogRequestStatus } = {}): Promise<CatalogRequestView[]> {
    const rows = await this.baseQuery()
      .where("r.kind", "in", [...DEPLOYMENT_KINDS])
      .where("r.status", "=", q.status ?? "pending")
      .where("o.deleted_at", "is", null)
      .orderBy("r.created_at", "desc")
      .orderBy("r.id")
      .limit(CATALOG_REQUESTS_LIST_MAX)
      .execute();
    return this.toViews(rows);
  }

  /** 待超级管理员处理的申请数（后台概览）。 */
  async countPendingDeployment(): Promise<number> {
    const r = await this.db
      .selectFrom("catalog_requests as r")
      .innerJoin("orgs as o", "o.id", "r.org_id")
      .select(sql<string>`count(*)`.as("n"))
      .where("r.kind", "in", [...DEPLOYMENT_KINDS])
      .where("r.status", "=", "pending")
      .where("o.deleted_at", "is", null)
      .executeTakeFirstOrThrow();
    return Number(r.n);
  }

  /**
   * The inbox: when the account is an org admin of the org (the role read live), the members'
   * pending `enable` and `network_allowlist` requests and the pending `connector_setup` requests,
   * newest first; otherwise none.
   */
  async listForOrgAdmin(orgId: string, accountId: string): Promise<CatalogRequestView[]> {
    const m = await this.db
      .selectFrom("memberships")
      .select("role")
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .executeTakeFirst();
    if (!m || !roleAtLeast(m.role, "admin")) return [];
    const rows = await this.baseQuery()
      .where("r.org_id", "=", orgId)
      .where("r.kind", "in", [...ORG_KINDS])
      .where("r.status", "=", "pending")
      .orderBy("r.created_at", "desc")
      .orderBy("r.id")
      .limit(CATALOG_REQUESTS_LIST_MAX)
      .execute();
    // A request on an item the org can no longer see (its scope hid it since) is left out, so
    // nothing reveals the item's name to the org; a setup request of a deleted agent too
    const ids = [...new Set(rows.flatMap((r) => (r.item_id !== null ? [r.item_id] : [])))];
    const seen = await itemsSeenBy(this.db, orgId, ids);
    // an enable request whose subject or target the org can no longer see is left out too
    const hidden = await this.hiddenEnable(rows);
    return this.toViews(
      rows.filter((r) =>
        r.kind === "connector_setup"
          ? r.agent_id !== null && r.agent_deleted_at === null
          : r.kind === "network_allowlist" ||
            (r.kind === "enable"
              ? !hidden.has(r.id) && (r.item_id === null || seen.has(r.item_id))
              : r.item_id !== null && seen.has(r.item_id)),
      ),
      hidden,
    );
  }

  /** The inbox: the account's decided requests in the org it has not dismissed, newest first. */
  async listDecidedForRequester(orgId: string, accountId: string): Promise<CatalogRequestView[]> {
    // the requester's own (the partial requester index: status among the decided ones), then the
    // enable requests the account follows, as that follower reads them ({@link personalize})
    const [own, followed] = await Promise.all([
      this.baseQuery()
        .where("r.org_id", "=", orgId)
        .where("r.requested_by", "=", accountId)
        .where("r.status", "in", DECIDED_STATUSES)
        .where(decidedForRequester("r.status", "r.detail"))
        .where("r.dismissed_at", "is", null)
        .orderBy("r.decided_at", "desc")
        .orderBy("r.id")
        .limit(CATALOG_REQUESTS_LIST_MAX)
        .execute(),
      this.baseQuery()
        .where("r.org_id", "=", orgId)
        .where("r.kind", "=", "enable")
        .where("r.status", "in", DECIDED_STATUSES)
        .where(decidedForRequester("r.status", "r.detail"))
        .where(
          sql<boolean>`r.detail -> 'followers' @> jsonb_build_array(jsonb_build_object('accountId', ${accountId}::text))`,
        )
        .where(sql<boolean>`NOT coalesce(r.detail -> 'dismissedBy', '[]'::jsonb) ? ${accountId}`)
        .orderBy("r.decided_at", "desc")
        .orderBy("r.id")
        .limit(CATALOG_REQUESTS_LIST_MAX)
        .execute(),
    ]);
    const rows = [...own, ...followed];
    const views = (await this.toViews(rows)).map((v, i) =>
      personalize(v, accountId, rows[i]?.detail),
    );
    return views
      .sort((a, b) =>
        (b.decidedAt ?? "") < (a.decidedAt ?? "")
          ? -1
          : (b.decidedAt ?? "") > (a.decidedAt ?? "")
            ? 1
            : a.id < b.id
              ? -1
              : 1,
      )
      .slice(0, CATALOG_REQUESTS_LIST_MAX);
  }

  /**
   * The account's own requests in the org, pending and decided (dismissed ones too), newest first;
   * cancelled ones are left out (the Platform tool's `requests.list-mine`).
   */
  async listForRequester(orgId: string, accountId: string): Promise<CatalogRequestView[]> {
    const rows = await this.baseQuery()
      .where("r.org_id", "=", orgId)
      .where("r.requested_by", "=", accountId)
      .where("r.status", "in", ["pending", "approved", "rejected"])
      .orderBy("r.created_at", "desc")
      .orderBy("r.id")
      .limit(CATALOG_REQUESTS_LIST_MAX)
      .execute();
    return this.toViews(rows);
  }

  async view(id: string): Promise<CatalogRequestView> {
    const row = await this.baseQuery().where("r.id", "=", id).executeTakeFirst();
    if (!row) throw requestNotFound();
    return (await this.toViews([row]))[0] as CatalogRequestView;
  }

  /** The views of `rows`, with the display names of the connector templates setup requests name. */
  private async toViews(
    rows: RequestRow[],
    /** The enable requests already known hidden (the admin inbox computed them): not read again. */
    hidden?: ReadonlySet<string>,
  ): Promise<CatalogRequestView[]> {
    const ids = new Set<string>();
    for (const r of rows) {
      if (r.kind !== "connector_setup") continue;
      const def = r.agent_definition as Pick<AgentDefinition, "pendingConnectors"> | null;
      for (const c of def?.pendingConnectors ?? []) {
        if ("template" in c.source && UUID_RE.test(c.source.template)) ids.add(c.source.template);
      }
    }
    const names = new Map<string, LocalizedName | null>();
    if (ids.size > 0) {
      const found = await this.db
        .selectFrom("platform_connector_templates")
        .select(["id", "file"])
        .where("id", "in", [...ids])
        .execute();
      for (const t of found) {
        const dn = (t.file as { displayName?: LocalizedName } | null)?.displayName;
        names.set(t.id, dn ?? null);
      }
    }
    const enableNames = await this.enableNames(rows, hidden);
    return rows.map((r) => toView(r, names, enableNames));
  }

  /**
   * The ids of `rows`' enable requests whose subject or target their org can no longer see (hidden
   * by scope, unshared, removed, or a model the platform disabled), resolved set-based per org.
   */
  private async hiddenEnable(
    rows: readonly { id: string; org_id: string; kind: CatalogRequestKind; detail: unknown }[],
  ): Promise<Set<string>> {
    const out = new Set<string>();
    const byOrg = new Map<string, { id: string; things: EnableTarget[] }[]>();
    for (const r of rows) {
      if (r.kind !== "enable") continue;
      const d = readEnableDetail(r.detail);
      if (d === null) continue;
      const list = byOrg.get(r.org_id) ?? [];
      list.push({ id: r.id, things: [d.target, d.subject ?? d.target] });
      byOrg.set(r.org_id, list);
    }
    for (const [orgId, list] of byOrg) {
      const resolved = await withOrgScope(orgId, () =>
        resolveSubjects(
          this.db,
          orgId,
          list.flatMap((l) => l.things),
          true,
          { loaded: this.loadedExtensions() },
        ),
      );
      for (const l of list) {
        if (
          l.things.some((t) => {
            const r = resolved.get(targetKey(t));
            return r !== undefined && !r.ok && NOT_FOUND_CODES.has(r.error.code);
          })
        ) {
          out.add(l.id);
        }
      }
    }
    return out;
  }

  /**
   * The names of the targets of `rows`' enable requests, by {@link targetKey}: a plugin's item
   * name and display name, a component's name (a connector template's display name), a
   * connector's name, an extension's name, a model's own name.
   */
  private async enableNames(
    rows: RequestRow[],
    known?: ReadonlySet<string>,
  ): Promise<Map<string, EnableName>> {
    const out = new Map<string, EnableName>();
    // never the name of a subject or target the request's org can no longer see
    const hidden = known ?? (await this.hiddenEnable(rows));
    rows = rows.filter((r) => !hidden.has(r.id));
    const byKind = new Map<EnableTarget["kind"], Set<string>>();
    for (const r of rows) {
      if (r.kind !== "enable") continue;
      const d = readEnableDetail(r.detail);
      if (d === null) continue;
      const t = d.target;
      if (t.kind === "plugin") {
        if (r.name !== null) out.set(targetKey(t), { name: r.name, displayName: r.display_name });
      } else if (t.kind === "extension") out.set(targetKey(t), { name: t.id, displayName: null });
      else if (t.kind === "model") {
        out.set(targetKey(t), { name: decodeModelId(t.id)?.model ?? null, displayName: null });
      } else {
        const ids = byKind.get(t.kind) ?? new Set<string>();
        ids.add(t.id);
        byKind.set(t.kind, ids);
      }
    }
    for (const [kind, ids] of byKind) {
      if (kind === "connector") {
        const orgIds = [...new Set(rows.map((r) => r.org_id))];
        const found = await this.db
          .selectFrom("connectors")
          .select(["id", "name"])
          .where("org_id", "in", orgIds)
          .where("id", "in", [...ids].filter((id) => UUID_RE.test(id)).concat([NIL_UUID]))
          .where("deleted_at", "is", null)
          .execute();
        for (const c of found)
          out.set(targetKey({ kind, id: c.id }), { name: c.name, displayName: null });
      } else if (kind === "skill" || kind === "agent_template" || kind === "connector_template") {
        for (const c of await loadComponents(this.db, kind, { ids: [...ids] })) {
          out.set(targetKey({ kind, id: c.id }), { name: c.name, displayName: c.displayName });
        }
      }
    }
    return out;
  }

  private baseQuery() {
    return (
      this.db
        .selectFrom("catalog_requests as r")
        .leftJoin("catalog_items as i", "i.id", "r.item_id")
        .innerJoin("orgs as o", "o.id", "r.org_id")
        .leftJoin("accounts as a", "a.id", "r.requested_by")
        // a connector_setup request's agent and its current version (name, pending connectors)
        .leftJoin("agents as ag", "ag.id", "r.agent_id")
        .leftJoin("agent_versions as av", (j) =>
          j.onRef("av.agent_id", "=", "ag.id").onRef("av.version", "=", "ag.current_version"),
        )
        .select((eb) => [
          "r.agent_id",
          "r.pending_keys",
          "ag.deleted_at as agent_deleted_at",
          "av.definition as agent_definition",
          "r.id",
          "r.org_id",
          "o.name as org_name",
          "r.kind",
          "r.item_id",
          "i.name",
          "i.display_name",
          "r.marketplace_id",
          "r.entry_name",
          "r.entry_version",
          "r.status",
          "r.note",
          "r.reason",
          "r.requested_by",
          "a.display_name as requested_by_name",
          ...avatarColumns(eb, "a", "requester"),
          "r.decided_by",
          "r.decided_at",
          "r.staging_id",
          "r.detail",
          "r.created_at",
        ])
    );
  }
}

/** The view fields of a `connector_setup` request (ruling P4-T6-5); null for other kinds. */
function setupFields(
  r: {
    kind: CatalogRequestKind;
    agent_id: string | null;
    pending_keys: string[] | null;
    agent_deleted_at: Date | null;
    agent_definition: unknown;
  },
  templateNames: ReadonlyMap<string, LocalizedName | null>,
): Pick<CatalogRequestView, "agent" | "connectors"> {
  if (r.kind !== "connector_setup" || r.agent_id === null) return { agent: null, connectors: null };
  const def = (r.agent_definition ?? null) as Pick<
    AgentDefinition,
    "name" | "pendingConnectors"
  > | null;
  const pending = new Map((def?.pendingConnectors ?? []).map((c) => [c.key, c]));
  const connectors: SetupRequestConnector[] = [];
  for (const key of r.pending_keys ?? []) {
    const c = pending.get(key);
    if (c === undefined) continue;
    const src = c.source;
    connectors.push({
      key,
      label: c.label,
      kind: "template" in src ? "template" : "needs",
      source:
        "template" in src
          ? { template: { id: src.template, displayName: templateNames.get(src.template) ?? null } }
          : {
              needs: {
                protocol: src.needs.protocol,
                endpoint: src.needs.endpoint,
                tools: [...src.needs.tools],
              },
            },
      tools: c.tools !== undefined && c.tools.length > 0 ? [...c.tools] : null,
      // jsonb keeps no key order: sorted
      policies: Object.keys(c.policies ?? {}).sort(),
    });
  }
  return {
    agent: { id: r.agent_id, name: def?.name ?? "", deleted: r.agent_deleted_at !== null },
    connectors,
  };
}

/** The detail of a `network_allowlist` request; null for other kinds. */
function networkFields(r: {
  kind: CatalogRequestKind;
  detail: unknown;
}): NetworkRequestDetail | null {
  if (r.kind !== "network_allowlist") return null;
  const d = (r.detail ?? {}) as Partial<NetworkRequestDetail>;
  return {
    hosts: Array.isArray(d.hosts) ? d.hosts.filter((h) => typeof h === "string") : [],
    conversationId: typeof d.conversationId === "string" ? d.conversationId : null,
    agentId: typeof d.agentId === "string" ? d.agentId : null,
  };
}

type RequestRow = {
  id: string;
  org_id: string;
  org_name: string;
  kind: CatalogRequestKind;
  agent_id: string | null;
  pending_keys: string[] | null;
  agent_deleted_at: Date | null;
  agent_definition: unknown;
  item_id: string | null;
  name: string | null;
  display_name: LocalizedName | null;
  marketplace_id: string | null;
  entry_name: string | null;
  entry_version: string | null;
  status: CatalogRequestStatus;
  note: string;
  reason: string | null;
  requested_by: string | null;
  requested_by_name: string | null;
  requester_avatar: AccountAvatar | null;
  requester_sso_avatar_url: string | null;
  decided_by: string | null;
  decided_at: Date | null;
  staging_id: string | null;
  detail: unknown;
  created_at: Date;
};

/** The name of an enable request's target ({@link CatalogRequestsService.enableNames}). */
interface EnableName {
  name: string | null;
  displayName: LocalizedName | null;
}

/** The `enable` field of an `enable` request; null for other kinds. */
function enableFields(
  r: { kind: CatalogRequestKind; detail: unknown },
  names: ReadonlyMap<string, EnableName>,
): EnableRequestView | null {
  if (r.kind !== "enable") return null;
  const d = readEnableDetail(r.detail);
  if (d === null) return null;
  const n = names.get(targetKey(d.target));
  return {
    target: d.target,
    subject: d.subject ?? d.target,
    name: n?.name ?? null,
    displayName: n?.displayName ?? null,
    cancelReason: d.cancelReason ?? null,
  };
}

/**
 * The requests a requester sees decided in the inbox: approved, rejected, and enable requests a
 * switch change cancelled (`cancelReason: "target_changed"`: they ask again for what is needed).
 */
/** The statuses a requester's inbox notice can have (the requester index's predicate). */
const DECIDED_STATUSES: CatalogRequestStatus[] = ["approved", "rejected", "cancelled"];

/** The codes a resolution answers when the org cannot see the subject (it is hidden). */
const NOT_FOUND_CODES: ReadonlySet<string> = new Set([
  "catalog.item_not_found",
  "extension.not_found",
  "component.not_found",
  "connector.not_found",
  "model.not_found",
]);

/**
 * A request as `viewer` reads it. The requester sees it whole. Another member (a follower of an
 * enable request, or the member a duplicate ask returns it to) never sees the requester, their
 * note, the reason or the decider; a follower sees their own subject and, once settled, their
 * own outcome (approved, or cancelled with `target_changed`), never the requester's.
 */
export function personalize(
  view: CatalogRequestView,
  viewer: string,
  detail: unknown,
): CatalogRequestView {
  if (view.requestedBy === viewer) return view;
  const redacted: CatalogRequestView = {
    ...view,
    requestedBy: null,
    requestedByName: null,
    requestedByAvatarUrl: null,
    note: "",
    reason: null,
    decidedBy: null,
  };
  const follower =
    view.kind === "enable"
      ? readEnableDetail(detail)?.followers?.find((f) => f.accountId === viewer)
      : undefined;
  if (follower === undefined || redacted.enable === null) return redacted;
  const settled = follower.outcome !== undefined && view.status !== "rejected";
  return {
    ...redacted,
    ...(settled && { status: follower.outcome === "approved" ? "approved" : "cancelled" }),
    enable: {
      ...redacted.enable,
      subject: follower.subject,
      cancelReason: settled
        ? follower.outcome === "target_changed"
          ? "target_changed"
          : null
        : redacted.enable.cancelReason,
    },
  };
}

function decidedForRequester(status: "status" | "r.status", detail: "detail" | "r.detail") {
  return sql<boolean>`(${sql.ref(status)} IN ('approved', 'rejected') OR (${sql.ref(status)} = 'cancelled' AND ${sql.ref(detail)} ->> 'cancelReason' = 'target_changed'))`;
}

function toView(
  r: RequestRow,
  templateNames: ReadonlyMap<string, LocalizedName | null>,
  enableNames: ReadonlyMap<string, EnableName> = new Map(),
): CatalogRequestView {
  return {
    id: r.id,
    orgId: r.org_id,
    orgName: r.org_name,
    kind: r.kind,
    item:
      r.item_id !== null && r.name !== null
        ? { id: r.item_id, name: r.name, displayName: r.display_name }
        : null,
    entry:
      r.entry_name !== null
        ? { marketplaceId: r.marketplace_id, name: r.entry_name, version: r.entry_version }
        : null,
    ...setupFields(r, templateNames),
    network: networkFields(r),
    enable: enableFields(r, enableNames),
    status: r.status,
    note: r.note,
    reason: r.reason,
    requestedBy: r.requested_by,
    requestedByName: r.requested_by_name,
    requestedByAvatarUrl:
      r.requested_by === null ? null : personAvatarUrl(r, "requester", r.requested_by),
    decidedBy: r.decided_by,
    decidedAt: r.decided_at?.toISOString() ?? null,
    stagingId: r.status === "pending" ? r.staging_id : null,
    createdAt: r.created_at.toISOString(),
  };
}
