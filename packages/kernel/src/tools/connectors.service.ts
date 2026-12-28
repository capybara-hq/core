import { Inject, Injectable } from "@nestjs/common";
import type { RequestableFields } from "../catalog/enable-requests.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import {
  type ConnectionGuideState,
  type GuideAck,
  PluginGuides,
} from "../extensions/plugin-guides.js";
import type { WriteActor } from "../identity/write-actor.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { LockService } from "../infra/lock/lock.service.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import type { HintPublisher } from "../invalidation/audiences.js";
import { InvalidationHints } from "../invalidation/invalidation-hints.js";
import { OrgLock } from "../orgs/org-lock.js";
import type { OrgRole } from "../orgs/roles.js";
import { ConnectorEgress } from "./connector-egress.js";
import { type ConnectorSetup, connectorSetup } from "./connector-setup.js";
import type { ConnectorToolsJobData } from "./connector-tools-jobs.js";
import * as createOps from "./connectors/create.js";
import { oweToolListCore } from "./connectors/helpers.js";
import * as lifecycleOps from "./connectors/lifecycle.js";
import * as oauthOps from "./connectors/oauth-setup.js";
import { previewConnectorFlow } from "./connectors/preview.js";
import * as refreshOps from "./connectors/refresh.js";
import * as templateOps from "./connectors/template-update.js";
import type {
  ConnectorDetail,
  ConnectorPreview,
  ConnectorRow,
  ConnectorSummary,
  ConnectorsHost,
  CreateConnectorInput,
  PreparedTemplateUpdate,
  PreviewConnectorInput,
  TemplateUpdateInput,
  ToolIssue,
  UpdateConnectorInput,
} from "./connectors/types.js";
import * as updateOps from "./connectors/update.js";
import * as viewOps from "./connectors/views.js";
import {
  type ConnectorAuth,
  type CredentialOwner,
  Credentials,
  type StaticSecret,
} from "./credentials.js";
import { type DriftChanges, ToolDrift } from "./drift.js";
import type { OAuthClientRecord } from "./oauth/tokens.js";
import { type ToolPolicy, ToolRegistry } from "./registry.js";

export { destinationWideningRefused } from "./connectors/helpers.js";
export type {
  ConnectorDetail,
  ConnectorPreview,
  ConnectorSummary,
  ConnectorTemplateRef,
  ConnectorToolView,
  CreateConnectorInput,
  OAuthSetup,
  PreparedTemplateUpdate,
  PreviewConnectorInput,
  TemplateUpdateInput,
  ToolIssue,
  ToolPreview,
  UpdateConnectorInput,
} from "./connectors/types.js";

type HostArgs<F extends (host: ConnectorsHost, ...args: never[]) => unknown> = F extends (
  host: ConnectorsHost,
  ...args: infer A
) => unknown
  ? A
  : never;

/**
 * Connectors (remote service instances), their tool snapshots, and credentials. Every write
 * re-checks the actor's permission under the org row lock and records an audit event (recording
 * only credential type and ownership, never secret values). Connector sessions are opened per
 * operation and closed immediately, never cached in process memory.
 */
@Injectable()
export class ConnectorsService {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(ToolRegistry) private readonly registry: ToolRegistry,
    @Inject(Credentials) private readonly credentials: Credentials,
    @Inject(KernelConfigService) private readonly config: Pick<KernelConfigService, "get">,
    @Inject(ToolDrift) private readonly drift: ToolDrift,
    /** The org row lock (orgs/org-lock.ts): joins the caller's transaction. */
    @Inject(OrgLock)
    private readonly orgLock: Pick<OrgLock, "lock" | "tryLock" | "lockAndAuthorize">,
    /** Owed work: the tool listings that follow a deferred create or a setup (§5.2.1). */
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add">,
    /** The cross-replica lock of a deferred connector's lazy client registration (R16). */
    @Inject(LockService) private readonly locks: Pick<LockService, "run">,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    /** Setup guides of connector templates (spec 2026-11-09-setup-guides-v2-design.md §11). */
    @Inject(PluginGuides)
    private readonly guides: Pick<PluginGuides, "templateAck" | "connectorStates">,
    @Inject(InvalidationHints) private readonly hints: HintPublisher,
    @Inject(ConnectorEgress) private readonly egress: ConnectorEgress,
  ) {}

  /** The kernel-schema handle of the current context (its transaction, else the pool). */
  private get db(): KernelSchemaDb {
    return this.kdb.db;
  }

  /** Live adapter for submodules; reads dependencies lazily and routes calls through `this`. */
  private host(): ConnectorsHost {
    const self = this;
    return {
      get db() {
        return self.db;
      },
      get registry() {
        return self.registry;
      },
      get credentials() {
        return self.credentials;
      },
      get config() {
        return self.config;
      },
      get drift() {
        return self.drift;
      },
      get orgLock() {
        return self.orgLock;
      },
      get outbox() {
        return self.outbox;
      },
      get locks() {
        return self.locks;
      },
      get guides() {
        return self.guides;
      },
      get hints() {
        return self.hints;
      },
      get egress() {
        return self.egress;
      },
      checkCreateInput: (...a) => self.checkCreateInput(...a),
      kindAvailable: (...a) => self.kindAvailable(...a),
      setupOf: (...a) => self.setupOf(...a),
      currentGuide: (...a) => self.currentGuide(...a),
      removeIn: (...a) => self.removeIn(...a),
      prepareOAuth: (...a) => self.prepareOAuth(...a),
      createIn: (...a) => self.createIn(...a),
      writeConnectorIn: (...a) => self.writeConnectorIn(...a),
      oweToolList: (...a) => self.oweToolList(...a),
      detail: (...a) => self.detail(...a),
      ackIn: (...a) => self.ackIn(...a),
      refreshIn: (...a) => self.refreshIn(...a),
      storeListedIn: (...a) => self.storeListedIn(...a),
      setCredentialIn: (...a) => self.setCredentialIn(...a),
      rotateOAuthClient: (...a) => self.rotateOAuthClient(...a),
      storeOAuthClient: (...a) => self.storeOAuthClient(...a),
      storeRegisteredClientIn: (...a) => self.storeRegisteredClientIn(...a),
    };
  }

  private async prepareOAuth(...args: HostArgs<typeof oauthOps.prepareOAuthFlow>) {
    return oauthOps.prepareOAuthFlow(this.host(), ...args);
  }

  /** Synchronous input validation for {@link create} (no network or database calls). */
  checkCreateInput(
    actorAccountId: string | null,
    input: CreateConnectorInput,
    opts: { deferred?: boolean } = {},
  ): { slug: string; endpoint: unknown; owner?: CredentialOwner; secret?: StaticSecret } {
    return createOps.checkCreateInputCore(this.host(), actorAccountId, input, opts);
  }

  /** Installs a connector (A4): validates, lists tools, then writes everything in one transaction. */
  async create(
    orgId: string,
    actorAccountId: string,
    input: CreateConnectorInput,
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
    onlyNarrows = false,
  ): Promise<{ connector: ConnectorDetail; issues: ToolIssue[] }> {
    return createOps.createConnectorFlow(
      this.host(),
      orgId,
      actorAccountId,
      input,
      actorTokenId,
      auditDetail,
      onlyNarrows,
    );
  }

  @Transactional()
  private async createIn(...args: HostArgs<typeof createOps.createInCore>) {
    return createOps.createInCore(this.host(), ...args);
  }

  /** Creates a connector without outbound calls and owes `connector-tools-list` when ready (§5.2.1). */
  @Transactional()
  async createDeferredIn(
    orgId: string,
    actorAccountId: string | null,
    input: CreateConnectorInput,
    opts: { actorTokenId?: string; auditDetail?: Record<string, unknown> } = {},
  ): Promise<string> {
    return createOps.createDeferredInCore(this.host(), orgId, actorAccountId, input, opts);
  }

  @Transactional({ propagation: "mandatory" })
  private async writeConnectorIn(...args: HostArgs<typeof createOps.writeConnectorInCore>) {
    return createOps.writeConnectorInCore(this.host(), ...args);
  }

  @Transactional({ propagation: "mandatory" })
  private async oweToolList(...args: HostArgs<typeof oweToolListCore>) {
    return oweToolListCore(this.host(), ...args);
  }

  /** Validates and prepares a template update without writing anything. */
  async prepareTemplateUpdate(
    actorAccountId: string | null,
    connector: string,
    input: TemplateUpdateInput,
  ): Promise<PreparedTemplateUpdate> {
    return templateOps.prepareTemplateUpdateFlow(this.host(), actorAccountId, connector, input);
  }

  /** Applies a prepared template update inside the caller's transaction under the org lock. */
  @Transactional({ propagation: "mandatory" })
  async applyTemplateIn(
    orgId: string,
    connectorId: string,
    actorAccountId: string | null,
    p: PreparedTemplateUpdate,
    actorTokenId?: string,
  ): Promise<void> {
    return templateOps.applyTemplateInCore(
      this.host(),
      orgId,
      connectorId,
      actorAccountId,
      p,
      actorTokenId,
    );
  }

  /** Whether a connector of `kind` can be created in the org now. */
  async kindAvailable(orgId: string, kind: string): Promise<boolean> {
    return this.registry.connectorKindAvailable(orgId, kind);
  }

  /** The connector kinds the org can create connectors of. */
  kinds(orgId: string): Promise<{ kind: string; plugin: string }[]> {
    return this.registry.connectorKindsFor(orgId);
  }

  /** Previews a connector (Ruling A20, install wizard) without writing anything. */
  async preview(
    orgId: string,
    input: PreviewConnectorInput,
    actorAccountId?: string,
  ): Promise<ConnectorPreview> {
    return previewConnectorFlow(this.host(), orgId, input, actorAccountId);
  }

  /** The connector's derived setup state (spec §5.2.1), from its org input's key presence. */
  setupOf(orgId: string, r: Pick<ConnectorRow, "id" | "auth">): Promise<ConnectorSetup> {
    return connectorSetup(this.credentials, orgId, r.id, r.auth as unknown as ConnectorAuth);
  }

  private async detail(...args: HostArgs<typeof viewOps.readConnectorDetail>) {
    return viewOps.readConnectorDetail(this.host(), ...args);
  }

  /** Setup guide states (`setupGuide`, `guideDrift`) of the org's connectors. */
  async guideStates(
    org: { orgId: string; role: OrgRole },
    connectorIds: string[],
  ): Promise<Map<string, ConnectionGuideState>> {
    return viewOps.readGuideStates(this.host(), org, connectorIds);
  }

  /** Acknowledges the template's current setup guide for a template connector. */
  async ackGuide(
    org: { orgId: string; role: OrgRole },
    connectorId: string,
    hash: string,
    actorAccountId: string,
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<ConnectorDetail> {
    return viewOps.ackGuideFlow(
      this.host(),
      org,
      connectorId,
      hash,
      actorAccountId,
      actorTokenId,
      auditDetail,
    );
  }

  /** Returns the setup guide a template connector would be acknowledged with now. */
  async currentGuide(
    org: { orgId: string; role: OrgRole },
    connectorId: string,
  ): Promise<GuideAck> {
    return viewOps.readCurrentGuide(this.host(), org, connectorId);
  }

  @Transactional()
  private async ackIn(...args: HostArgs<typeof viewOps.ackGuideInCore>) {
    return viewOps.ackGuideInCore(this.host(), ...args);
  }

  /** The org's connectors that are not deleted (by creation time). */
  async list(orgId: string): Promise<ConnectorSummary[]> {
    return viewOps.listConnectors(this.host(), orgId);
  }

  /** The picker projection of disabled connectors `ids` for a reader of `role`. */
  async requestable(
    orgId: string,
    role: OrgRole,
    ids: readonly string[],
  ): Promise<Map<string, RequestableFields>> {
    return viewOps.listRequestable(this.host(), orgId, role, ids);
  }

  /** Where a live connector of the org takes its icon from (platform template and plugin). */
  async iconRef(
    orgId: string,
    connectorId: string,
  ): Promise<{ templateId: string | null; itemId: string | null }> {
    return viewOps.readIconRef(this.host(), orgId, connectorId);
  }

  async get(orgId: string, connectorId: string, viewerAccountId: string): Promise<ConnectorDetail> {
    return this.detail(this.db, orgId, connectorId, viewerAccountId);
  }

  /** Renames, switches on/off, updates tool availability, and edits template endpoint fields. */
  @Transactional()
  async update(
    orgId: string,
    connectorId: string,
    actorAccountId: string,
    patch: UpdateConnectorInput,
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
    onlyNarrows = false,
  ): Promise<ConnectorDetail> {
    return updateOps.updateConnectorInCore(
      this.host(),
      orgId,
      connectorId,
      actorAccountId,
      patch,
      actorTokenId,
      auditDetail,
      onlyNarrows,
    );
  }

  /** Read-only precheck that an endpoint change is valid and does not widen its destination. */
  async checkEndpointNarrows(
    orgId: string,
    connectorId: string,
    endpoint: Record<string, unknown>,
  ): Promise<void> {
    return updateOps.checkEndpointNarrowsFlow(this.host(), orgId, connectorId, endpoint);
  }

  /** Read-only precheck for {@link setGitPushPolicy}. */
  async checkGitPushPolicy(
    orgId: string,
    connectorId: string,
    policy: ToolPolicy,
    onlyNarrows: boolean,
  ): Promise<void> {
    return updateOps.checkGitPushPolicyFlow(this.host(), orgId, connectorId, policy, onlyNarrows);
  }

  /** Sets the org's default git push policy for a connector (`connectors.manage`). */
  @Transactional()
  async setGitPushPolicy(
    orgId: string,
    connectorId: string,
    actorAccountId: string,
    policy: ToolPolicy,
    opts: {
      actorTokenId?: string | undefined;
      auditDetail?: Record<string, unknown> | undefined;
      onlyNarrows?: boolean;
    } = {},
  ): Promise<ConnectorDetail> {
    return updateOps.setGitPushPolicyInCore(
      this.host(),
      orgId,
      connectorId,
      actorAccountId,
      policy,
      opts,
    );
  }

  /** Disables a connector because its plugin was switched off in the org. */
  @Transactional({ propagation: "mandatory" })
  async disableWithPluginIn(orgId: string, connectorId: string, itemId: string): Promise<void> {
    return lifecycleOps.disableWithPluginInCore(this.host(), orgId, connectorId, itemId);
  }

  /** Re-enables a connector previously disabled by the given plugin's switch-off. */
  @Transactional()
  async enableIfPluginDisabledIn(
    orgId: string,
    connectorId: string,
    itemId: string,
  ): Promise<boolean> {
    return lifecycleOps.enableIfPluginDisabledInCore(this.host(), orgId, connectorId, itemId);
  }

  /** Disables or enables a connector on the platform's behalf (super admin). */
  @Transactional()
  async setStatusAsPlatform(
    connectorId: string,
    status: "active" | "disabled",
    actor: WriteActor,
    auditDetail?: Record<string, unknown>,
  ): Promise<void> {
    return lifecycleOps.setStatusAsPlatformInCore(
      this.host(),
      connectorId,
      status,
      actor,
      auditDetail,
    );
  }

  /** Deletes a connector on the platform's behalf (super admin). */
  @Transactional()
  async removeAsPlatform(
    connectorId: string,
    actor: WriteActor,
    auditDetail?: Record<string, unknown>,
  ): Promise<void> {
    return lifecycleOps.removeAsPlatformInCore(this.host(), connectorId, actor, auditDetail);
  }

  /** Soft-deletes a connector and removes all of its credentials (`connectors.manage`). */
  @Transactional()
  async remove(
    orgId: string,
    connectorId: string,
    actorAccountId: string,
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<void> {
    return lifecycleOps.removeConnectorInCore(
      this.host(),
      orgId,
      connectorId,
      actorAccountId,
      actorTokenId,
      auditDetail,
    );
  }

  /** Soft-deletes a connector inside the caller's transaction under the org row lock. */
  @Transactional({ propagation: "mandatory" })
  async removeIn(
    orgId: string,
    connectorId: string,
    actorAccountId: string | null,
    actorTokenId?: string,
    reason?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<void> {
    return lifecycleOps.removeInCore(
      this.host(),
      orgId,
      connectorId,
      actorAccountId,
      actorTokenId,
      reason,
      auditDetail,
    );
  }

  /** Re-lists tools and applies drift rules (`drift.ts`). */
  async refresh(
    orgId: string,
    connectorId: string,
    actorAccountId: string,
    actorTokenId?: string,
    opts: { trigger?: "first_connect"; auditDetail?: Record<string, unknown> } = {},
  ): Promise<{ connector: ConnectorDetail; issues: ToolIssue[]; changes: DriftChanges }> {
    return refreshOps.refreshConnectorFlow(
      this.host(),
      orgId,
      connectorId,
      actorAccountId,
      actorTokenId,
      opts,
    );
  }

  @Transactional()
  private async refreshIn(...args: HostArgs<typeof refreshOps.refreshInCore>) {
    return refreshOps.refreshInCore(this.host(), ...args);
  }

  /** Consumer of a `connector-tools-list` job (`ConnectorToolsProcessor`). */
  async listToolsForJob(data: ConnectorToolsJobData): Promise<"listed" | "skipped"> {
    return refreshOps.listToolsForJobFlow(this.host(), data);
  }

  @Transactional()
  private async storeListedIn(...args: HostArgs<typeof refreshOps.storeListedInCore>) {
    return refreshOps.storeListedInCore(this.host(), ...args);
  }

  /** Reviews a tool pending review (`connectors.manage`, spec 7.3). */
  @Transactional()
  async reviewTool(
    orgId: string,
    connectorId: string,
    name: string,
    action: "approve" | "reject",
    actorAccountId: string,
    actorTokenId?: string,
  ): Promise<ConnectorDetail> {
    return refreshOps.reviewToolInCore(
      this.host(),
      orgId,
      connectorId,
      name,
      action,
      actorAccountId,
      actorTokenId,
    );
  }

  /** Writes an org or personal credential (`connectors.manage` / `connectors.use`). */
  async setCredential(
    orgId: string,
    connectorId: string,
    actorAccountId: string,
    ownership: "org" | "personal",
    value: unknown,
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<void> {
    return oauthOps.setCredentialFlow(
      this.host(),
      orgId,
      connectorId,
      actorAccountId,
      ownership,
      value,
      actorTokenId,
      auditDetail,
    );
  }

  @Transactional()
  private async setCredentialIn(...args: HostArgs<typeof oauthOps.setCredentialInCore>) {
    return oauthOps.setCredentialInCore(this.host(), ...args);
  }

  private async rotateOAuthClient(...args: HostArgs<typeof oauthOps.rotateOAuthClientFlow>) {
    return oauthOps.rotateOAuthClientFlow(this.host(), ...args);
  }

  @Transactional()
  private async storeOAuthClient(...args: HostArgs<typeof oauthOps.storeOAuthClientInCore>) {
    return oauthOps.storeOAuthClientInCore(this.host(), ...args);
  }

  /** Returns the OAuth client a member's connect starts with, lazily registering DCR if needed. */
  async clientForConnect(
    orgId: string,
    connectorId: string,
    accountId: string,
  ): Promise<OAuthClientRecord | null> {
    return oauthOps.clientForConnectFlow(this.host(), orgId, connectorId, accountId);
  }

  @Transactional()
  private async storeRegisteredClientIn(
    ...args: HostArgs<typeof oauthOps.storeRegisteredClientInCore>
  ) {
    return oauthOps.storeRegisteredClientInCore(this.host(), ...args);
  }

  /** Deletes the caller's own personal credential (`connectors.use`). */
  @Transactional()
  async clearMyCredential(
    orgId: string,
    connectorId: string,
    actorAccountId: string,
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<void> {
    return oauthOps.clearMyCredentialInCore(
      this.host(),
      orgId,
      connectorId,
      actorAccountId,
      actorTokenId,
      auditDetail,
    );
  }
}
