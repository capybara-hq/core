import type {
  DeviceAccessCtx,
  DeviceAccessScope,
  DevicePersonScope,
  DeviceServiceSpec,
  DeviceServiceStatus,
  DeviceToolScope,
  Logger,
  LoopbackGrantView,
  PersonalDeviceView,
  ServiceBlockedHost,
  SiteAccessAction,
  SiteAccessAsk,
  SiteGrantView,
  ToolCallContext,
} from "@capybara-hq/plugin-sdk";
import { DeviceAccessError, deviceServiceId } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import type { Redis } from "ioredis";
import { writeAuditEvent } from "../audit/full-access.js";
import { unattendedRunOf } from "../automations/unattended.js";
import { DeviceAccess } from "../devices/access.js";
import { ConversationDevices } from "../devices/conversation-devices.js";
import { ApiError } from "../errors.js";
import { isExtensionEnabled } from "../extensions/enabled.js";
import { DEVICE_ACCESS_NOT_OWNER_TEXT } from "../extensions/isolated/codecs/device-access.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KERNEL_LOGGER, REDIS } from "../infra/tokens.js";
import { rootConversationOf } from "../runtime/subagents/child.js";
import { accountAuthority } from "../sandbox/device-call-authority.js";
import { DeviceServices } from "../sandbox/device-services.js";
import {
  type LoopbackGrantKey,
  type LoopbackGrantRow,
  LoopbackGrants,
} from "../sandbox/loopback-grants.js";
import { DeviceProviders } from "../sandbox/providers.js";
import { CommandReviewService } from "../sandbox/review/review.service.js";
import { serviceRequestTimeout } from "../sandbox/service-request-budget.js";
import type { SandboxUseContext } from "../sandbox/use-context.js";
import { ApprovalsService } from "../tools/approvals.service.js";
import type { CallScope } from "../tools/call-scope.js";
import { QuestionsService } from "../tools/questions.service.js";
import { HostServiceAccess } from "./host-services.js";
import * as ensureOps from "./service/ensure.js";
import * as handoffOps from "./service/handoff.js";
import {
  assertDeclared,
  hostSpecRefused,
  liveViewer as queryLiveViewer,
  refusal,
  viewOf,
} from "./service/helpers.js";
import * as loopbackOps from "./service/loopback.js";
import * as requestOps from "./service/requests.js";
import * as siteAccessOps from "./service/site-access.js";
import * as ticketOps from "./service/tickets.js";
import {
  DEVICE_STREAM_TICKET_PREFIX,
  DEVICE_STREAM_TICKET_TTL_SECONDS,
  type DeviceAccessCaller,
  type DeviceAccessHost,
  type DeviceStreamTicket,
  type LoopbackListingKey,
  REFRESH_TIMEOUT_MS,
  ROUTE_ANSWER_MARGIN_MS,
  ROUTE_REFRESH_TIMEOUT_MS,
  type ScopedDevice,
} from "./service/types.js";
import { DeviceSiteGrants } from "./site-grants.js";

export {
  DEVICE_ACCESS_NOT_OWNER_TEXT,
  DEVICE_STREAM_TICKET_PREFIX,
  DEVICE_STREAM_TICKET_TTL_SECONDS,
  type DeviceAccessCaller,
  type DeviceStreamTicket,
  hostSpecRefused,
  type LoopbackListingKey,
};

/**
 * `ctx.deviceAccess` (browser use spec §7): an extension's device services in the conversation's
 * device, limited to the conversation's owner on their own personal device and to the service
 * names the extension's approved manifest declares. The provider sees each service by its id
 * (`<extension>.<name>`, `deviceServiceId`), so two extensions declaring the same name never
 * reach each other's process; the extension sees only its own names. A service launch passes the
 * command review (fail closed: only `allow` starts it), once per start; requests ride the
 * provider's request path. Refused hosts land in the call scope for the pipeline. Viewer tickets
 * are single-use Redis records. Handoff answers follow the questions service's checks and audits.
 */
@Injectable()
export class DeviceAccessService {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(KernelConfigService) private readonly config: Pick<KernelConfigService, "get">,
    @Inject(DeviceServices) private readonly services: DeviceServices,
    @Inject(CommandReviewService) private readonly review: Pick<CommandReviewService, "review">,
    @Inject(ConversationDevices)
    private readonly devices: Pick<ConversationDevices, "forTool" | "reviewFacts">,
    @Inject(DeviceAccess) private readonly access: Pick<DeviceAccess, "usable">,
    @Inject(QuestionsService) private readonly questions: Pick<QuestionsService, "answer">,
    @Inject(DeviceProviders) private readonly providers: Pick<DeviceProviders, "forDevice">,
    @Inject(KERNEL_LOGGER) private readonly log: Logger,
    @Inject(ExtensionRegistry) private readonly registry: Pick<ExtensionRegistry, "current">,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(LoopbackGrants)
    private readonly loopback: Pick<
      LoopbackGrants,
      "grantIn" | "revoke" | "liveForRoot" | "refusalNow"
    >,
    /** A panel grant settles the agent's pending ask for the same port. */
    @Inject(ApprovalsService)
    private readonly approvals: Pick<ApprovalsService, "settleLoopbackAsks">,
    @Inject(DeviceSiteGrants) private readonly site: DeviceSiteGrants,
    /** Host services (`ensureHostService` and the rest): their own admission. */
    @Inject(HostServiceAccess) private readonly host: HostServiceAccess,
  ) {}

  /** Live adapter for submodules; reads dependencies lazily and routes calls through `this`. */
  private adapter(): DeviceAccessHost {
    const self = this;
    return {
      get db() {
        return self.db;
      },
      get redis() {
        return self.redis;
      },
      get config() {
        return self.config;
      },
      get services() {
        return self.services;
      },
      get review() {
        return self.review;
      },
      get devices() {
        return self.devices;
      },
      get access() {
        return self.access;
      },
      get questions() {
        return self.questions;
      },
      get providers() {
        return self.providers;
      },
      get log() {
        return self.log;
      },
      get registry() {
        return self.registry;
      },
      get loopback() {
        return self.loopback;
      },
      get approvals() {
        return self.approvals;
      },
      get site() {
        return self.site;
      },
      recordAuthorizedServiceLaunch: (call, deviceId, detail) =>
        self.recordAuthorizedServiceLaunch(call, deviceId, detail),
      grantInTx: (key, accountId) => self.grantInTx(key, accountId),
      callUse: (call, rootConversationId, scope, ifRunning) =>
        self.callUse(call, rootConversationId, scope, ifRunning),
      scopedDevice: (caller, scope) => self.scopedDevice(caller, scope),
      unattendedTree: (d) => self.unattendedTree(d),
      loopbackKey: (caller, scope, port) => self.loopbackKey(caller, scope, port),
      refreshLoopback: (d, serviceId, caller, scope) =>
        self.refreshLoopback(d, serviceId, caller, scope),
      rootOf: (conversationId) => self.rootOf(conversationId),
      mintTicket: (scope, service, caller) => self.mintTicket(scope, service, caller),
      ticketCheck: (t, activity) => self.ticketCheck(t, activity),
      liveViewer: (sessionId, accountId) => self.liveViewer(sessionId, accountId),
    };
  }

  /** `ctx.deviceAccess.ensureHostService` ({@link HostServiceAccess.ensure}). */
  ensureHostService(
    caller: DeviceAccessCaller,
    at: DeviceToolScope | DevicePersonScope,
    spec: DeviceServiceSpec,
  ): Promise<DeviceServiceStatus> {
    return this.host.ensure(caller, at, spec);
  }

  /** `ctx.deviceAccess.hostRequest` ({@link HostServiceAccess.request}). */
  async hostRequest(
    caller: DeviceAccessCaller,
    at: DeviceToolScope | DevicePersonScope,
    req: Parameters<DeviceAccessCtx["hostRequest"]>[1],
  ): Promise<Uint8Array> {
    serviceRequestTimeout(req.timeoutMs);
    return this.host.request(caller, at, req);
  }

  /** `ctx.deviceAccess.stopHostService` ({@link HostServiceAccess.stop}). */
  stopHostService(
    caller: DeviceAccessCaller,
    at: DeviceToolScope | DevicePersonScope,
    service: string,
  ): Promise<void> {
    return this.host.stop(caller, at, service);
  }

  /** `ctx.deviceAccess.personalDevices` ({@link HostServiceAccess.personalDevices}). */
  personalDevices(
    caller: DeviceAccessCaller,
    args: { orgId: string; accountId: string },
  ): Promise<PersonalDeviceView[]> {
    return this.host.personalDevices(caller, args);
  }

  private get db() {
    return this.kdb.db;
  }

  @Transactional({ propagation: "requires_new" })
  private async recordAuthorizedServiceLaunch(
    call: Pick<ToolCallContext, "orgId" | "accountId">,
    deviceId: string,
    detail: Record<string, unknown> & { serviceId: string },
  ): Promise<string> {
    return writeAuditEvent(this.db, {
      actorAccountId: call.accountId,
      orgId: call.orgId,
      action: "device.service_launch_authorized",
      target: deviceId,
      detail,
    });
  }

  /** Starts the service in the call's device, or finds it running after review. */
  async ensureService(
    caller: DeviceAccessCaller,
    call: ToolCallContext,
    spec: DeviceServiceSpec,
  ): Promise<DeviceServiceStatus> {
    return ensureOps.ensureService(this.adapter(), caller, call, spec);
  }

  /** One request to the service's socket in the call's device (tool call or viewer scope). */
  async request(
    caller: DeviceAccessCaller,
    at: ToolCallContext | DeviceAccessScope,
    req: { service: string; body: Uint8Array; timeoutMs: number; ifRunning?: boolean },
  ): Promise<Uint8Array> {
    return requestOps.requestService(this.adapter(), caller, at, req);
  }

  /** Records refused hosts with their layers in the call scope (synchronous). */
  reportBlockedHosts(
    caller: DeviceAccessCaller,
    call: ToolCallContext,
    hosts: ServiceBlockedHost[],
    opts?: { url?: string; service?: string },
  ): void {
    requestOps.reportBlockedHosts(caller, call, hosts, opts);
  }

  /** Report the daemon's refusal in the currently executing, owner-bound tool scope. */
  requestSiteAccess(caller: DeviceAccessCaller, call: ToolCallContext, ask: SiteAccessAsk): void {
    siteAccessOps.requestSiteAccess(caller, call, ask);
  }

  async siteGrants(
    caller: DeviceAccessCaller,
    scope: DeviceAccessScope & { service: string },
  ): Promise<SiteGrantView[]> {
    return siteAccessOps.siteGrants(this.adapter(), caller, scope);
  }

  async revokeSiteGrant(
    caller: DeviceAccessCaller,
    scope: DeviceAccessScope & { service: string; origin: string; action: SiteAccessAction },
  ): Promise<void> {
    return siteAccessOps.revokeSiteGrant(this.adapter(), caller, scope);
  }

  /** Grants the scope conversation's root a local port of its device for one service. */
  async grantLoopbackPort(
    caller: DeviceAccessCaller,
    scope: DeviceAccessScope & { service: string; port: number },
  ): Promise<LoopbackGrantView> {
    return loopbackOps.grantLoopbackPort(this.adapter(), caller, scope);
  }

  /** Revokes the scope conversation root's grant of the port to the service. */
  async revokeLoopbackPort(
    caller: DeviceAccessCaller,
    scope: DeviceAccessScope & { service: string; port: number },
  ): Promise<void> {
    return loopbackOps.revokeLoopbackPort(this.adapter(), caller, scope);
  }

  /** The live grants of the service held by the scope conversation's root (owner only), by port. */
  async loopbackPorts(
    caller: DeviceAccessCaller,
    scope: DeviceAccessScope & { service: string },
  ): Promise<LoopbackGrantView[]> {
    return loopbackOps.loopbackPorts(this.adapter(), caller, scope);
  }

  /**
   * A listing lookup compared inside the backend (5.1e PR 3a, routes design "The backend compares
   * inside the lookup"). It resolves the actual key for the expectation's conversation as
   * {@link loopbackPorts} does: the owner is verified by `scopedDevice`, which refuses another
   * account. It compares org, exact conversation, root, device and qualified service with
   * `expected` before it reads rows or answers an unattended tree's empty list. A mismatch refuses:
   * the lookup never follows a replacement.
   */
  async loopbackListing(
    caller: DeviceAccessCaller,
    expected: LoopbackListingKey,
    service: string,
  ): Promise<{ key: LoopbackListingKey; unattended: boolean; views: LoopbackGrantView[] }> {
    const { d, key } = await this.loopbackKey(
      caller,
      {
        orgId: expected.orgId,
        accountId: expected.ownerAccountId,
        conversationId: expected.conversationId,
        service,
      },
      null,
    );
    const actual: LoopbackListingKey = {
      orgId: d.orgId,
      // copied from the expectation only because scopedDevice (via loopbackKey, with
      // `accountId: expected.ownerAccountId`) has already refused `not_owner` for any other owner
      ownerAccountId: expected.ownerAccountId,
      conversationId: d.conversationId,
      rootConversationId: d.rootConversationId,
      deviceId: d.deviceId,
      serviceId: key.serviceId,
    };
    if (
      actual.orgId !== expected.orgId ||
      actual.conversationId !== expected.conversationId ||
      actual.rootConversationId !== expected.rootConversationId ||
      actual.deviceId !== expected.deviceId ||
      actual.serviceId !== expected.serviceId
    )
      throw new DeviceAccessError("invalid_request", "The listing's binding no longer holds.");
    const unattended = await this.unattendedTree(d);
    const views = unattended
      ? []
      : (
          await this.loopback.liveForRoot(d.orgId, d.deviceId, key.serviceId, d.rootConversationId)
        ).map(viewOf);
    return { key: actual, unattended, views };
  }

  /**
   * The provider `name` as this replica has it loaded now, `plugin@version`, or undefined when it
   * is neither registered in process nor a loaded extension (5.1e PR 3a, #2271 F1). Synchronous:
   * a listing checks it in the same job as its publish.
   */
  loadedProvider(name: string): string | undefined {
    const entry = this.providers.forDevice(name);
    return entry && `${entry.plugin}@${entry.version}`;
  }

  /**
   * The keys a listing's change history reads (5.1e PR 3a): the conversation chain from the scope
   * up to the root, and the bound device's provider (null when the device is gone or has none).
   */
  async listingHistoryScope(binding: {
    orgId: string;
    conversationId: string;
    deviceId: string;
  }): Promise<{ chain: string[]; provider: string | null }> {
    return loopbackOps.listingHistoryScope(this.adapter(), binding);
  }

  /**
   * What a listing host reads at every use (5.1e PR 3a): the conversation's org, owner and root, the
   * root's owner and bound device, and whether the tree runs unattended. Missing rows read as
   * undefined; another org's conversation reads as missing.
   */
  async listingLive(binding: { orgId: string; conversationId: string }): Promise<{
    conversation: { orgId: string; accountId: string; rootConversationId: string } | undefined;
    root: { accountId: string; deviceId: string | null } | undefined;
    unattended: boolean;
  }> {
    const conv = await this.db
      .selectFrom("conversations")
      .select(["org_id", "account_id"])
      .where("id", "=", binding.conversationId)
      .where("org_id", "=", binding.orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (conv === undefined) return { conversation: undefined, root: undefined, unattended: false };
    const rootConversationId = await this.rootOf(binding.conversationId);
    const root = await this.db
      .selectFrom("conversations")
      .select(["account_id", "device_id"])
      .where("id", "=", rootConversationId)
      .where("org_id", "=", binding.orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    const unattended = await this.unattendedTree({
      orgId: binding.orgId,
      conversationId: binding.conversationId,
      rootConversationId,
      deviceId: root?.device_id ?? "",
      provider: "",
    });
    return {
      conversation: { orgId: conv.org_id, accountId: conv.account_id, rootConversationId },
      root: root && { accountId: root.account_id, deviceId: root.device_id },
      unattended,
    };
  }

  /**
   * The checks every loopback call makes (the extension declares loopback ports and the service,
   * the port is one, the account owns the conversation and its personal device) and the grant key
   * under the conversation's root (`port` 0 for a listing).
   */
  private async loopbackKey(
    caller: DeviceAccessCaller,
    scope: DeviceAccessScope & { service: string },
    port: number | null,
  ): Promise<{ d: ScopedDevice; key: LoopbackGrantKey }> {
    if (!caller.loopbackPorts)
      throw new DeviceAccessError(
        "loopback_not_declared",
        "This extension does not declare permissions.deviceAccess.loopbackPorts.",
      );
    assertDeclared(caller, scope.service);
    if (port !== null && !(Number.isInteger(port) && port >= 1 && port <= 65535))
      throw new DeviceAccessError(
        "invalid_request",
        `${String(port)} is not a port: a loopback port is an integer from 1 to 65535.`,
      );
    const d = await this.scopedDevice(caller, scope);
    return {
      d,
      key: {
        orgId: d.orgId,
        deviceId: d.deviceId,
        serviceId: deviceServiceId(caller.extension, scope.service),
        rootConversationId: d.rootConversationId,
        port: port ?? 0,
      },
    };
  }

  /**
   * Whether the scope's tree is unattended now, by the kernel's own records: its root is an
   * automation's conversation (`automation_id`), or a run of the scope conversation or its root
   * that has not ended serves an automation run with no person joined (`unattendedRunOf`; a trial
   * run is attended).
   */
  private async unattendedTree(d: ScopedDevice): Promise<boolean> {
    const root = await this.db
      .selectFrom("conversations")
      .select("automation_id")
      .where("id", "=", d.rootConversationId)
      .where("org_id", "=", d.orgId)
      .executeTakeFirst();
    if (root?.automation_id != null) return true;
    const runs = await this.db
      .selectFrom("runs as r")
      .innerJoin("conversations as c", "c.id", "r.conversation_id")
      .select("r.id")
      .where("c.org_id", "=", d.orgId)
      .where("r.conversation_id", "in", [d.conversationId, d.rootConversationId])
      .where("r.status", "in", ["queued", "running", "waiting"])
      .where("r.automation_run_id", "is not", null)
      .execute();
    for (const r of runs) {
      const run = await unattendedRunOf(this.db, this.config, d.orgId, r.id);
      if (run !== null && !run.trial) return true;
    }
    return false;
  }

  /**
   * The grant in a transaction of its own. `grantIn` locks the root conversation first, so nothing
   * here locks rows the conversation deletion path locks after the conversation.
   */
  @Transactional()
  private grantInTx(key: LoopbackGrantKey, accountId: string): Promise<LoopbackGrantRow> {
    return this.loopback.grantIn(key, { source: "owner-panel", actorAccountId: accountId });
  }

  /**
   * Sends the service's live set now when it runs (best effort, logged on failure).
   * The refresh acts for the person only as the route's verified viewer (`caller.viewer`, from the
   * route, passed explicitly) when it is exactly the panel scope (org, account, conversation, field
   * by field). It reaches nothing but this `ifRunning` reapply (`DeviceServices.refreshLoopback`
   * forces it). Without that viewer it carries no authority: an isolated point refuses it, and the
   * owed refresh job (the `loopbackRefresh` entry) is the backstop.
   */
  private async refreshLoopback(
    d: ScopedDevice,
    serviceId: string,
    caller: Pick<DeviceAccessCaller, "viewer" | "routeDeadline">,
    scope: DeviceAccessScope,
  ): Promise<void> {
    const routeDeadline = caller.routeDeadline;
    // under a route deadline the refresh never outlasts its share of the route budget, and ends
    // early enough for the committed change to answer
    const ms =
      routeDeadline === undefined
        ? REFRESH_TIMEOUT_MS
        : Math.max(
            1,
            Math.min(
              ROUTE_REFRESH_TIMEOUT_MS,
              Math.floor(routeDeadline - performance.now()) - ROUTE_ANSWER_MARGIN_MS,
            ),
          );
    const viewer = caller.viewer;
    const panel =
      viewer != null &&
      viewer.orgId === scope.orgId &&
      viewer.accountId === scope.accountId &&
      viewer.conversationId === scope.conversationId
        ? panelRefreshAuthority({
            accountId: viewer.accountId,
            conversationId: viewer.conversationId,
          })
        : undefined;
    try {
      await this.services.refreshLoopback(
        d.orgId,
        d.deviceId,
        serviceId,
        AbortSignal.timeout(ms),
        panel,
      );
    } catch (err) {
      this.log.warn("device service not refreshed after a loopback grant change", {
        deviceId: d.deviceId,
        serviceId,
        err,
      });
    }
  }

  /** A single-use viewer ticket for the service (the person's panel opens `url`). */
  async streamTicket(
    caller: DeviceAccessCaller,
    scope: DeviceAccessScope & { service: string },
  ): Promise<{ url: string; expiresAt: string }> {
    return ticketOps.streamTicket(this.adapter(), caller, scope);
  }

  /** Mints a viewer ticket (`capk:device-stream-ticket:<id>`), taken once ({@link takeTicket}). */
  async mintTicket(
    scope: DeviceAccessScope,
    service: string,
    caller: DeviceAccessCaller,
  ): Promise<{ id: string; url: string; expiresAt: string }> {
    return ticketOps.mintTicket(this.adapter(), scope, service, caller);
  }

  /** Compare the signature pinned by the issuing kernel before consuming. A bad proof burns no ticket. */
  async takeTicket(id: string, proof: string): Promise<DeviceStreamTicket | null> {
    return ticketOps.takeTicket(this.adapter(), id, proof);
  }

  /** Whether a taken viewer ticket's record still stands when its viewer opens. */
  async ticketStands(t: DeviceStreamTicket): Promise<boolean> {
    return ticketOps.ticketStands(this.adapter(), t);
  }

  /** {@link ticketStands} with the reason when it does not (`stands`, `revoked`, `provider_off`). */
  async ticketCheck(
    t: DeviceStreamTicket,
    activity = false,
  ): Promise<"stands" | "revoked" | "provider_off"> {
    return ticketOps.ticketCheck(this.adapter(), t, activity);
  }

  /** A panel can report a blocked host, but cannot change the public network policy. */
  async addNetworkHosts(
    caller: DeviceAccessCaller,
    scope: DeviceAccessScope & { hosts: string[] },
  ): Promise<void> {
    return handoffOps.addNetworkHosts(this.adapter(), caller, scope);
  }

  /** Answers the pending question of tool call `callId` in `handoffConversationId` with `{ done }`. */
  async answerHandoff(
    caller: DeviceAccessCaller,
    scope: DeviceAccessScope & { callId: string; handoffConversationId: string; done: boolean },
  ): Promise<void> {
    return handoffOps.answerHandoff(this.adapter(), caller, scope);
  }

  /** The use of the call's device (bound now when the conversation has none yet, as tools do). */
  private async callUse(
    call: DeviceAccessScope,
    rootConversationId: string,
    scope: CallScope,
    ifRunning = false,
  ): Promise<SandboxUseContext> {
    const conv = await this.db
      .selectFrom("conversations")
      .select(["account_id", "device_id"])
      .where("id", "=", rootConversationId)
      .where("org_id", "=", call.orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (conv === undefined)
      throw new DeviceAccessError("no_device", "The conversation has no device to run in.");
    // the trigger account must own the conversation itself, not only by the call's word
    if (conv.account_id !== call.accountId)
      throw new DeviceAccessError("not_owner", DEVICE_ACCESS_NOT_OWNER_TEXT);
    // a watcher binds nothing: an unbound conversation has nothing running (browser long waits
    // spec §5.3)
    // nor does an ifRunning request (a panel's above all): a click never picks the tree's device
    // (#2275 F2)
    if ((scope.watch === true || ifRunning) && conv.device_id === null)
      throw new DeviceAccessError(
        "not_running",
        "The conversation has no device; nothing was bound, resumed or started.",
      );
    let deviceId: string;
    try {
      deviceId = await this.devices.forTool(call.orgId, rootConversationId);
    } catch (e) {
      throw refusal(e, this.log);
    }
    scope.device = deviceId;
    return {
      orgId: call.orgId,
      deviceId,
      holderConversationId: call.conversationId,
      actor: { accountId: call.accountId, conversationId: call.conversationId },
      // the kernel-verified tool call of the conversation's own account (checked above)
      authority: toolCallAuthority(call),
    };
  }

  /**
   * The device of a scope-based call: the conversation live, the account its owner, the
   * extension enabled in its org, its (root) conversation bound to a personal device the account
   * may use now. Binds nothing.
   */
  private async scopedDevice(
    caller: DeviceAccessCaller,
    scope: DeviceAccessScope,
  ): Promise<ScopedDevice> {
    const conv = await this.db
      .selectFrom("conversations")
      .select(["org_id", "account_id"])
      .where("id", "=", scope.conversationId)
      .where("org_id", "=", scope.orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    // another org's conversation reads as missing (no probing across orgs)
    if (conv === undefined)
      throw new DeviceAccessError("no_device", "The conversation does not exist.");
    if (conv.account_id !== scope.accountId)
      throw new DeviceAccessError("not_owner", DEVICE_ACCESS_NOT_OWNER_TEXT);
    if (!(await isExtensionEnabled(this.db, conv.org_id, caller.extension)))
      throw new DeviceAccessError(
        "capability_missing",
        `The extension ${caller.extension} is not enabled in the conversation's organization.`,
      );
    const rootConversationId = await this.rootOf(scope.conversationId);
    const root = await this.db
      .selectFrom("conversations")
      .select(["account_id", "device_id"])
      .where("id", "=", rootConversationId)
      .where("org_id", "=", conv.org_id)
      .executeTakeFirst();
    if (root === undefined || root.account_id !== scope.accountId)
      throw new DeviceAccessError("not_owner", DEVICE_ACCESS_NOT_OWNER_TEXT);
    if (root.device_id === null)
      throw new DeviceAccessError("no_device", "The conversation has no device yet.");
    let usable: { id: string; provider: string };
    try {
      usable = await this.access.usable(conv.org_id, scope.accountId, root.device_id);
    } catch (e) {
      // the device bound to the owner's conversation is not theirs to use: someone else's
      if (e instanceof ApiError && e.code === "device.not_found")
        throw new DeviceAccessError("not_owner", DEVICE_ACCESS_NOT_OWNER_TEXT, { cause: e });
      throw refusal(e, this.log);
    }
    return {
      orgId: conv.org_id,
      conversationId: scope.conversationId,
      rootConversationId,
      deviceId: usable.id,
      provider: usable.provider,
    };
  }

  private rootOf(conversationId: string): Promise<string> {
    return rootConversationOf(this.db, conversationId);
  }

  private liveViewer(sessionId: string, accountId: string): Promise<boolean> {
    return queryLiveViewer(this.db, sessionId, accountId);
  }
}

/**
 * This module's request-borne owner authority: the owner's panel refresh, as the route's verified
 * viewer (forced `ifRunning`). Its calls are pinned by `device-call-authority-callers.test.ts`; a
 * job never calls it (jobs pass `WORKER_AUTHORITY`).
 */
function panelRefreshAuthority(who: Parameters<typeof accountAuthority>[0]) {
  return accountAuthority(who);
}

/**
 * This module's request-borne owner authority: an extension's live, kernel-verified tool call. Its
 * calls are pinned by `device-call-authority-callers.test.ts`; a job never calls it (jobs pass
 * `WORKER_AUTHORITY`).
 */
function toolCallAuthority(who: Parameters<typeof accountAuthority>[0]) {
  return accountAuthority(who);
}
