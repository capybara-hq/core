import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import {
  CHANNEL_EXTENSION_POINT,
  type Channel,
  type ChannelFile,
  type ChannelTarget,
  type ExtensionContext,
  missingInboundModeFields,
  type OutboundMessage,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, type OnApplicationShutdown } from "@nestjs/common";
import type { Redis } from "ioredis";
import { sql } from "kysely";
import type { z } from "zod";
import { visibleTo } from "../agents/agent-lookup.js";
import { configFields, getPath, secretScalars, secretValues } from "../config/fields.js";
import { queryEnabledPlugins } from "../ctx/create-ctx.js";
import { createSecrets, type Keyring } from "../ctx/secrets.js";
import type { ConsumedEvents } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { CapabilityAvailability } from "../extensions/capability-availability.js";
import { toIssues } from "../extensions/config-issues.js";
import {
  configMessages,
  describeConfigUiProblems,
  type JsonSchema,
  safeConfigFormSchema,
} from "../extensions/config-json-schema.js";
import { enabledExtensionsQuery } from "../extensions/enabled.js";
import type { KeyedInflight } from "../extensions/inflight.js";
import { type GuideAck, PluginGuides } from "../extensions/plugin-guides.js";
import { type ExtensionPointEntry, ExtensionRegistry } from "../extensions/registry.js";
import { audit } from "../identity/audit.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KernelEvents } from "../infra/events/kernel-events.js";
import { KERNEL_BUS, KERNEL_LOGGER, KEYRING, REDIS } from "../infra/tokens.js";
import { createRedactor, type KernelLogger } from "../log.js";
import { isForbiddenAddress, isLoopbackHost, normalizeHost } from "../net/public-address.js";
import { OrgLock } from "../orgs/org-lock.js";
import { can, type OrgRole } from "../orgs/roles.js";
import { membersConnectChannels, readOrgSettings } from "../orgs/settings.service.js";
import { bindChannelConfig } from "./broker.js";
import { adaptTarget, adaptToFeatures, type ProcessDisplay } from "./features.js";
import { ChannelJobs } from "./jobs.js";
import type { EventRefusal } from "./lark-codec.js";
import type { ChannelLocale } from "./phrases.js";
import { webhookBase, webhookUrlOf } from "./webhook-url.js";

/**
 * A public https address: https, and the host is not loopback, a private / link-local / reserved
 * IP, `localhost`, `*.localhost`, `*.local`, `*.internal` or a single label (no DNS lookup).
 */
export function isPublicHttpsUrl(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== "https:") return false;
  const host = normalizeHost(u.hostname);
  if (isLoopbackHost(host)) return false;
  if (isIP(host) !== 0) return !isForbiddenAddress(host);
  if (!host.includes(".")) return false;
  return ![".localhost", ".local", ".internal"].some((s) => host.endsWith(s));
}

/** 内核 secrets 命名空间（插件名不能取 `kernel`）。 */
const SECRETS_NAMESPACE = "kernel";
/** 连接配置里全部密钥字段存成一行：`{ 点路径: 值 }` 的 JSON。 */
export const connectionSecretKey = (connectionId: string) => `channels:${connectionId}:config`;

/**
 * 连接被改动的内核 bus 主题，payload `{ connectionId, reconnect }`：`reconnect` 为 true（启停、删除、轮换凭据）时
 * 持有长连接的副本断开、交还租约；改名 / agent / 未绑定策略不需要重连（入站每条消息都实时读连接行）。
 */
export const CHANNEL_CHANGED_TOPIC = "channel.changed";

/** Redis：连接失败后的退避标记与连续失败次数（任一副本都据此决定何时重试）。 */
export const channelBackoffKey = (id: string) => `capk:channel-backoff:${id}`;
export const channelFailsKey = (id: string) => `capk:channel-fails:${id}`;

/** The time limit of an extension's verify / send call. */
const PLUGIN_CALL_TIMEOUT_MS = 15_000;
/** The time limit of an extension's `sendFile` call, and of reading the file before it. */
export const FILE_CALL_TIMEOUT_MS = 120_000;

export type UnboundPolicy = "bind" | "anonymous";
export type ChannelStatus = "active" | "disabled" | "error";
/** How inbound events arrive: a long connection held by a gateway replica (default), or webhooks. */
export type InboundMode = "long_connection" | "webhook";

/** 对外的连接视图：`config` 只含非密钥字段，密钥只回显「是否已设置」。 */
export interface ChannelConnectionView {
  id: string;
  orgId: string;
  plugin: string;
  name: string;
  /** Null only in a member's view of another person's connection whose agent they cannot see. */
  agentId: string | null;
  unboundPolicy: UnboundPolicy;
  status: ChannelStatus;
  inboundMode: InboundMode;
  /** How the channel shows a run's process; null = the default by chat type (`processDisplayOf`). */
  processDisplay: ProcessDisplay | null;
  /** The plugin implements `Channel.webhook`, so the connection can switch to webhook mode. */
  webhookSupported: boolean;
  /**
   * The callback URL to register with the platform (`<channels.webhookBaseUrl>/channels/webhook/<id>`);
   * null when the plugin has no webhook support or `channels.webhookBaseUrl` is not configured.
   */
  webhookUrl: string | null;
  /** The last connection error; null in a member's view of another person's connection. */
  lastError: string | null;
  /** The connection's last attempt failed (`lastError` is set), in every view. */
  hasError: boolean;
  /** No message identifiers or payloads in the connection API. */
  consumedEvents?: Omit<ConsumedEvents, "history">;
  botUserId: string | null;
  tenantId: string | null;
  /**
   * The plugin's setup guide the connection was last set up with (recorded on create, on a mode
   * switch and by `guide-ack`); null when unknown.
   */
  guideAck: GuideAck | null;
  config: Record<string, unknown>;
  secrets: { path: string; set: boolean }[];
  createdBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** 运行时用到的连接行。 */
export interface ChannelConnectionRow {
  id: string;
  orgId: string;
  plugin: string;
  agentId: string;
  unboundPolicy: UnboundPolicy;
  status: ChannelStatus;
  inboundMode: InboundMode;
  tenantId: string | null;
  /** The extension is enabled in the org and the platform allows its channel capability. */
  pluginEnabled: boolean;
}

export interface CreateChannelInput {
  plugin: string;
  name: string;
  agentId: string;
  config: Record<string, unknown>;
  unboundPolicy?: UnboundPolicy | undefined;
  /** Default `long_connection`; `webhook` needs plugin support and `channels.webhookBaseUrl`. */
  inboundMode?: InboundMode | undefined;
  /** Absent or null: the default by chat type. */
  processDisplay?: ProcessDisplay | null | undefined;
}

/**
 * Whether a channel plugin's connections can use webhook inbound (channel inbound mode fields spec
 * §4): the plugin implements `Channel.webhook`; the kernel accepts webhook mode (a usable
 * `channels.webhookBaseUrl`); and that base URL is a public https address.
 */
export interface ChannelInboundInfo {
  webhookSupported: boolean;
  webhookAvailable: boolean;
  webhookPublic: boolean;
}

/** `config` 里的密钥字段：缺省 = 保留原值、`null` = 清除、其他值 = 新值（同组织插件配置）。 */
export interface UpdateChannelInput {
  name?: string | undefined;
  agentId?: string | undefined;
  unboundPolicy?: UnboundPolicy | undefined;
  status?: "active" | "disabled" | undefined;
  inboundMode?: InboundMode | undefined;
  /** Absent = unchanged; null = back to the default by chat type. */
  processDisplay?: ProcessDisplay | null | undefined;
  config?: Record<string, unknown> | undefined;
}

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

function setDeep(obj: Obj, path: string, value: unknown): void {
  const segs = path.split(".");
  let node: Obj = obj;
  for (const seg of segs.slice(0, -1)) {
    if (node[seg] === undefined) node[seg] = {};
    else if (!isObj(node[seg])) return;
    node = node[seg] as Obj;
  }
  node[segs[segs.length - 1] as string] = value;
}

function deleteDeep(obj: Obj, path: string): void {
  const segs = path.split(".");
  let node: unknown = obj;
  for (const seg of segs.slice(0, -1)) {
    if (!isObj(node)) return;
    node = node[seg];
  }
  if (isObj(node)) delete node[segs[segs.length - 1] as string];
}

const secretPaths = (schema: z.ZodTypeAny): string[] =>
  configFields(schema)
    .filter((f) => f.meta?.secret)
    .map((f) => f.path);

/** 已校验的完整配置拆成「非密钥部分」与「密钥 `{ 路径: 值 }`」。 */
function split(schema: z.ZodTypeAny, full: Obj): { plain: Obj; secrets: Obj } {
  const plain = structuredClone(full);
  const secrets: Obj = {};
  for (const p of secretPaths(schema)) {
    const v = getPath(full, p);
    if (v !== undefined) secrets[p] = v;
    deleteDeep(plain, p);
  }
  return { plain, secrets };
}

const notFound = () => new ApiError("channel.not_found", "Channel connection not found");

/**
 * Who acts on the org's connections: an org admin (`channels.manage`) manages every one; a member
 * (`channels.connect`) connects agents they own and changes only the connections they made
 * (workspace nav spec §4.1).
 */
export interface ChannelCaller {
  accountId: string;
  role: OrgRole;
}

/** Whether the caller manages every connection of the org (an org admin). */
export const managesChannels = (caller: ChannelCaller): boolean =>
  can(caller.role, "channels.manage");

/**
 * A connection as a member sees one they did not make: who answers (when they see that agent) and
 * whether it works, never its config, secrets, callback URL, bot identity, setup record or error
 * text (`hasError` stays).
 */
export function memberView(
  view: ChannelConnectionView,
  agentVisible: boolean,
): ChannelConnectionView {
  const { consumedEvents: _private, ...visible } = view;
  return {
    ...visible,
    agentId: agentVisible ? view.agentId : null,
    lastError: null,
    config: {},
    secrets: [],
    webhookUrl: null,
    botUserId: null,
    tenantId: null,
    guideAck: null,
  };
}

/** Only `status: "disabled"`: the change a member may always make to their own connection. */
function onlyDisables(patch: UpdateChannelInput): boolean {
  const set = Object.entries(patch).filter(([, v]) => v !== undefined);
  return set.length === 1 && patch.status === "disabled";
}

const notOwner = (message: string) => new ApiError("channel.not_owner", message);
const adminOnly = (field: string) =>
  new ApiError("channel.admin_only_field", `Only org admins set ${field}`, [{ path: field }]);

const COLUMNS = [
  "id",
  "org_id",
  "plugin",
  "name",
  "agent_id",
  "config",
  "unbound_policy",
  "status",
  "inbound_mode",
  "process_display",
  "last_error",
  "consumed_events",
  "bot_user_id",
  "tenant_id",
  "guide_ack",
  "created_by",
  "created_at",
  "updated_at",
] as const;

/**
 * The org's channel connections (a connection belongs to the org: bot credentials and the agent
 * it is bound to). Framework-free. Non-secret config is stored in `channel_connections.config`;
 * the secret fields are encrypted together in `capybara.secrets` (namespace `kernel`, key
 * `channels:<id>:config`). Writes re-check `channels.connect` and the member rules
 * (`assertCanCreate` / `assertCanChange`) under the org row lock and write an audit row; after
 * the commit the kernel bus broadcasts `channel.changed`, and the replica holding the connection
 * drops it (the next scan reconnects with the new config).
 */
@Injectable()
export class ChannelConnections implements OnApplicationShutdown {
  private readonly unsubscribe: (() => void)[];
  /** `<plugin>@<version>` whose invalid connection hints were warned about (a log dedupe only). */
  private readonly hintsWarned = new Set<string>();

  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    /** The org row lock (orgs/org-lock.ts): joins the transaction of the write. */
    @Inject(OrgLock) private readonly orgLock: Pick<OrgLock, "lockAndAuthorize">,
    @Inject(KEYRING) private readonly keyring: Keyring,
    @Inject(ExtensionRegistry) private readonly registry: Pick<ExtensionRegistry, "list">,
    @Inject(KERNEL_BUS) private readonly bus: ExtensionContext["bus"],
    @Inject(REDIS) private readonly redis: Pick<Redis, "del">,
    /** A connection that can deliver again owes its conversations' catch-up (`oweResume`). */
    @Inject(ChannelJobs) private readonly jobs: Pick<ChannelJobs, "oweResume">,
    /** `channels.webhookBaseUrl`: without it webhook mode is unavailable. */
    @Inject(KernelConfigService) private readonly config: Pick<KernelConfigService, "get">,
    @Inject(KernelEvents) events: Pick<KernelEvents, "on">,
    /** Secret values handled here (written or decrypted) are redacted from the logs (`addOrgSecrets`). */
    @Inject(KERNEL_LOGGER) private readonly log: Pick<KernelLogger, "warn" | "addOrgSecrets">,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    /** The setup guide acks (spec 2026-11-09-setup-guides-v2-design.md §11). */
    @Inject(PluginGuides) private readonly guides: Pick<PluginGuides, "currentAck" | "ackDrifted">,
    @Inject(CapabilityAvailability) private readonly availability: CapabilityAvailability,
  ) {
    this.unsubscribe = [
      // a deleted org's channel connections drop their long connections at once
      events.on("org.deleted", ({ orgId }) => this.notifyOrgChanged(orgId)),
      // an org disabling an extension drops that extension's channel connections at once (the
      // supervisor's periodic re-check is the fallback)
      events.on("extension.org-disabled", ({ orgId, plugin }) =>
        this.notifyOrgChanged(orgId, plugin),
      ),
    ];
  }

  /** Unsubscribes after the stop phases: events emitted while they drain are still handled. */
  onApplicationShutdown(): void {
    for (const off of this.unsubscribe) off();
  }

  /** The extension's `channel@1`; not loaded or not provided -> `extension.not_found`. */
  channel(plugin: string): Channel {
    return this.channelEntry(plugin).impl as Channel;
  }

  private channelEntry(plugin: string): ExtensionPointEntry {
    const e = this.registry
      .list("channel")
      .find((x) => x.plugin === plugin && x.capability === CHANNEL_EXTENSION_POINT);
    if (!e)
      throw new ApiError("extension.not_found", `Extension ${plugin} does not provide a channel`);
    return e;
  }

  /** The extension is not enabled in this organization -> `extension.not_enabled`. */
  private async assertEnabled(orgId: string, plugin: string): Promise<void> {
    if (!(await queryEnabledPlugins(this.db.db, orgId)).has(plugin)) {
      throw new ApiError(
        "extension.not_enabled",
        `Extension ${plugin} is not enabled for this organization`,
      );
    }
  }

  /** Refuse a new channel effect while the platform has paused this provider. */
  async assertProviderAvailable(plugin: string): Promise<void> {
    if (!(await this.availability.platformAllows("channel", plugin))) {
      throw new ApiError(
        "channel.provider_paused",
        `The platform has paused channels from ${plugin}; ask a super admin to resume the provider`,
      );
    }
  }

  /**
   * The connection schema's form JSON Schema (secret fields carry `x-secret`, no values), a copy.
   * Never throws: when even the plain conversion fails, an empty object schema (a save is still
   * validated here).
   */
  jsonSchema(plugin: string): JsonSchema {
    const entry = this.channelEntry(plugin);
    const r = this.formSchema(plugin, entry.version, (entry.impl as Channel).connectionSchema);
    return r ? structuredClone(r.schema) : { type: "object" };
  }

  /**
   * The connection schema's form JSON Schema; invalid hints are stripped and warned about once per
   * `<plugin>@<version>` on this replica (spec §4.1: the connection level is checked at its first
   * conversion, not at load). Never throws: a hint conversion that throws serves the plain schema,
   * else null, with one warning per schema.
   */
  private formSchema(plugin: string, version: string, schema: z.ZodTypeAny) {
    const r = safeConfigFormSchema(schema, "connection", (err, fallback) =>
      this.log.warn(
        "the channel connection form schema could not be built with its UI hints; hints dropped",
        { plugin, version, schema: fallback, err },
      ),
    );
    const key = `${plugin}@${version}`;
    if (r && r.problems.length > 0 && !this.hintsWarned.has(key)) {
      this.hintsWarned.add(key);
      this.log.warn("extension config UI hints are invalid and ignored", {
        plugin,
        version,
        detail: describeConfigUiProblems("connection", r.problems),
      });
    }
    return r;
  }

  /** The loaded version of a channel extension, for warnings ("unknown" when not provided). */
  private versionOf(plugin: string): string {
    return (
      this.registry
        .list("channel")
        .find((x) => x.plugin === plugin && x.capability === CHANNEL_EXTENSION_POINT)?.version ??
      "unknown"
    );
  }

  private parse(plugin: string, schema: z.ZodTypeAny, config: unknown): Obj {
    const r = schema.safeParse(config);
    if (!r.success) {
      throw new ApiError(
        "extension.config_invalid",
        `Invalid channel connection config for extension ${plugin}`,
        toIssues(
          r.error,
          configMessages(this.formSchema(plugin, this.versionOf(plugin), schema)?.schema),
        ),
      );
    }
    return r.data as Obj;
  }

  private async verify(
    channel: Channel,
    config: unknown,
  ): Promise<{ botUserId: string; tenantId: string }> {
    try {
      const r = await channel.verify({
        config,
        signal: AbortSignal.timeout(PLUGIN_CALL_TIMEOUT_MS),
      });
      return { botUserId: r.botUserId, tenantId: r.tenantId };
    } catch {
      // 插件异常信息可能带上凭据，不回显
      throw new ApiError(
        "channel.verify_failed",
        "The channel rejected the connection credentials",
      );
    }
  }

  private reportSecrets(schema: z.ZodTypeAny, config: unknown): void {
    const values = secretValues(schema, config);
    if (values.length > 0) this.log.addOrgSecrets(values);
  }

  private async assertAgent(orgId: string, agentId: string): Promise<void> {
    const a = await this.db
      .selectFrom("agents")
      .select("id")
      .where("id", "=", agentId)
      .where("org_id", "=", orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (!a) throw new ApiError("agent.not_found", "Agent not found");
  }

  /** Refuses an agent the account does not own in the org (`channel.not_owner`). */
  private async assertOwnAgent(
    orgId: string,
    agentId: string,
    accountId: string,
    current = false,
  ): Promise<void> {
    const a = await this.db
      .selectFrom("agents")
      .select("owner_account_id")
      .where("id", "=", agentId)
      .where("org_id", "=", orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    // the connection's current agent deleted: it is no longer theirs (disable and delete stay)
    if (!a && current) throw notOwner("The connection's agent is no longer one the member owns");
    if (!a) throw new ApiError("agent.not_found", "Agent not found");
    if (a.owner_account_id !== accountId) {
      throw notOwner("A member connects channels only to agents they own");
    }
  }

  /**
   * A member's create (no-op for an org admin): the org lets members connect channels, the agent
   * is theirs, and they set neither the unbound policy nor webhook inbound (the org default and
   * long connection apply).
   */
  async assertCanCreate(
    orgId: string,
    input: Pick<CreateChannelInput, "agentId" | "unboundPolicy" | "inboundMode">,
    caller: ChannelCaller,
  ): Promise<void> {
    if (managesChannels(caller)) return;
    if (!membersConnectChannels(await readOrgSettings(this.db.db, orgId))) {
      throw new ApiError(
        "channel.member_connect_off",
        "This organization does not let members connect channels",
      );
    }
    if (input.unboundPolicy !== undefined) throw adminOnly("unboundPolicy");
    if (input.inboundMode === "webhook") throw adminOnly("inboundMode");
    await this.assertOwnAgent(orgId, input.agentId, caller.accountId);
  }

  /**
   * A member's change, guide ack or removal (no-op for an org admin), workspace nav spec §4.1:
   * - only a connection they made (`channel.not_owner`);
   * - removing it, or only disabling it (`{ status: "disabled" }`), is always allowed, also with
   *   the org's switch off and after its agent stopped being theirs;
   * - any other change or a guide ack needs the org's switch on (`channel.member_connect_off`)
   *   and the connection's current agent to be theirs (`channel.not_owner`); a new agent must be
   *   theirs too; the unbound policy and webhook inbound (turning it on, or leaving it) stay the
   *   admins' (`channel.admin_only_field`).
   * Runs in the controller / Platform precheck and again under the org lock in the write.
   */
  async assertCanChange(
    orgId: string,
    id: string,
    caller: ChannelCaller,
    change: UpdateChannelInput | "ack" | "remove",
  ): Promise<void> {
    if (managesChannels(caller)) return;
    const row = await this.live(orgId).where("id", "=", id).executeTakeFirst();
    if (!row) throw notFound();
    if (row.created_by !== caller.accountId) {
      throw notOwner("A member changes only the channel connections they made");
    }
    if (change === "remove" || (change !== "ack" && onlyDisables(change))) return;
    if (!membersConnectChannels(await readOrgSettings(this.db.db, orgId))) {
      throw new ApiError(
        "channel.member_connect_off",
        "This organization does not let members connect channels; a member may only disable or delete their connection",
      );
    }
    await this.assertOwnAgent(orgId, row.agent_id, caller.accountId, true);
    if (change === "ack") return;
    if (change.unboundPolicy !== undefined) throw adminOnly("unboundPolicy");
    if (change.inboundMode === "webhook") throw adminOnly("inboundMode");
    if (change.inboundMode !== undefined && row.inbound_mode === "webhook") {
      throw adminOnly("inboundMode");
    }
    if (change.agentId !== undefined) {
      await this.assertOwnAgent(orgId, change.agentId, caller.accountId);
    }
  }

  /**
   * The connections as the caller may see them: the full view for an org admin or the
   * connection's maker, the member projection ({@link memberView}) for the others, the agent id
   * kept only when the caller sees that agent (`visibleTo`, the agent routes' rule).
   */
  async viewsFor(
    orgId: string,
    caller: ChannelCaller,
    views: ChannelConnectionView[],
  ): Promise<ChannelConnectionView[]> {
    if (managesChannels(caller)) return views;
    const others = views.filter((v) => v.createdBy !== caller.accountId);
    const agentIds = [
      ...new Set(others.map((v) => v.agentId).filter((a): a is string => a !== null)),
    ];
    const visible = new Set<string>();
    if (agentIds.length > 0) {
      const rows = await this.db
        .selectFrom("agents")
        .select("id")
        .where("org_id", "=", orgId)
        .where("id", "in", agentIds)
        .where("deleted_at", "is", null)
        .where(visibleTo(caller.accountId))
        .execute();
      for (const r of rows) visible.add(r.id);
    }
    return views.map((v) =>
      v.createdBy === caller.accountId
        ? v
        : memberView(v, v.agentId !== null && visible.has(v.agentId)),
    );
  }

  /** {@link viewsFor} for one connection. */
  async viewFor(
    orgId: string,
    caller: ChannelCaller,
    view: ChannelConnectionView,
  ): Promise<ChannelConnectionView> {
    const [shown] = await this.viewsFor(orgId, caller, [view]);
    return shown ?? memberView(view, false);
  }

  private async readSecrets(orgId: string, id: string): Promise<Obj> {
    const raw = await createSecrets(this.db.db, this.keyring, SECRETS_NAMESPACE).get(
      orgId,
      connectionSecretKey(id),
    );
    return raw === null ? {} : (JSON.parse(raw) as Obj);
  }

  private view(
    r: {
      id: string;
      org_id: string;
      plugin: string;
      name: string;
      agent_id: string;
      config: Obj;
      unbound_policy: UnboundPolicy;
      status: ChannelStatus;
      inbound_mode: InboundMode;
      process_display: ProcessDisplay | null;
      last_error: string | null;
      consumed_events: ConsumedEvents | null;
      bot_user_id: string | null;
      tenant_id: string | null;
      guide_ack: GuideAck | null;
      created_by: string | null;
      created_at: Date;
      updated_at: Date;
    },
    setPaths: Set<string>,
  ): ChannelConnectionView {
    let paths: string[] = [];
    let webhookSupported = false;
    try {
      const channel = this.channel(r.plugin);
      paths = secretPaths(channel.connectionSchema);
      webhookSupported = channel.webhook !== undefined;
    } catch {
      // 插件已卸载：只回显已存的密钥路径
      paths = [...setPaths];
    }
    const base = this.webhookBase();
    const state = r.consumed_events;
    const degraded = state?.degraded && r.inbound_mode === "long_connection";
    const warning = state && degraded ? state.reason : null;
    return {
      id: r.id,
      orgId: r.org_id,
      plugin: r.plugin,
      name: r.name,
      agentId: r.agent_id,
      unboundPolicy: r.unbound_policy,
      status: r.status,
      inboundMode: r.inbound_mode,
      processDisplay: r.process_display,
      webhookSupported,
      webhookUrl: webhookSupported && base !== undefined ? webhookUrlOf(base, r.id) : null,
      lastError: r.last_error ?? warning,
      hasError: r.last_error !== null || warning !== null,
      ...(state && {
        consumedEvents: {
          count: state.count,
          lastSeen: state.lastSeen,
          reason: state.reason,
          degraded: !!degraded,
        },
      }),
      botUserId: r.bot_user_id,
      tenantId: r.tenant_id,
      guideAck: r.guide_ack ?? null,
      config: r.config ?? {},
      secrets: paths.map((path) => ({ path, set: setPaths.has(path) })),
      createdBy: r.created_by,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  private webhookBase(): string | undefined {
    return webhookBase(this.config.get());
  }

  /**
   * Switching to webhook mode needs a plugin that implements `Channel.webhook` and a configured
   * `channels.webhookBaseUrl` (otherwise there is no URL to give the platform): 409 otherwise.
   */
  private assertWebhookAvailable(plugin: string): void {
    if (this.channel(plugin).webhook === undefined) {
      throw new ApiError(
        "channel.webhook_unavailable",
        `Extension ${plugin} does not support webhook inbound`,
      );
    }
    if (this.webhookBase() === undefined) {
      throw new ApiError(
        "channel.webhook_unavailable",
        "Webhook inbound needs channels.webhookBaseUrl to be configured",
      );
    }
  }

  /**
   * The fields the inbound mode requires (`x-ui.inboundModes`, channel inbound mode fields spec
   * §3) must have a value in `full` (the parsed config, stored secrets included): 400
   * `extension.config_invalid` with one issue per missing field otherwise. A plugin without the
   * hint passes.
   */
  private assertModeFields(plugin: string, schema: z.ZodTypeAny, mode: InboundMode, full: Obj) {
    const js = this.formSchema(plugin, this.versionOf(plugin), schema)?.schema;
    if (js === undefined) return;
    const missing = missingInboundModeFields(js, mode, (field) => {
      const v = getPath(full, field);
      return v !== undefined && v !== null && v !== "";
    });
    if (missing.length === 0) return;
    throw new ApiError(
      "extension.config_invalid",
      `Invalid channel connection config for extension ${plugin}`,
      missing.map((field) => ({
        path: field,
        segments: [field],
        message: `required in ${mode} mode`,
      })),
    );
  }

  /** Whether the plugin's connections can use webhook inbound (spec §4); `extension.not_found`. */
  inboundInfo(plugin: string): ChannelInboundInfo {
    const webhookSupported = this.channel(plugin).webhook !== undefined;
    const base = this.webhookBase();
    return {
      webhookSupported,
      webhookAvailable: webhookSupported && base !== undefined,
      webhookPublic: webhookSupported && base !== undefined && isPublicHttpsUrl(base),
    };
  }

  private async viewOf(row: Parameters<ChannelConnections["view"]>[0]) {
    return this.view(row, new Set(Object.keys(await this.readSecrets(row.org_id, row.id))));
  }

  private live(orgId: string) {
    return this.db
      .selectFrom("channel_connections")
      .select(COLUMNS)
      .where("org_id", "=", orgId)
      .where("deleted_at", "is", null);
  }

  async list(orgId: string): Promise<ChannelConnectionView[]> {
    const rows = await this.live(orgId).orderBy("created_at").orderBy("id").execute();
    return Promise.all(rows.map((r) => this.viewOf(r)));
  }

  async get(orgId: string, id: string): Promise<ChannelConnectionView> {
    const row = await this.live(orgId).where("id", "=", id).executeTakeFirst();
    if (!row) throw notFound();
    return this.viewOf(row);
  }

  /** 新建：插件须提供 channel@1 且在该组织启用；配置按 `connectionSchema` 校验；先 `verify`，失败不落库。 */
  async create(
    orgId: string,
    input: CreateChannelInput,
    actorAccountId: string,
    actorTokenId?: string,
    /** Merged into the audit detail (the Platform tool's `via: "agent"`). */
    auditDetail?: Record<string, unknown>,
  ): Promise<ChannelConnectionView> {
    const channel = this.channel(input.plugin);
    await this.assertEnabled(orgId, input.plugin);
    await this.assertProviderAvailable(input.plugin);
    const schema = channel.connectionSchema;
    const full = this.parse(input.plugin, schema, input.config);
    const mode = input.inboundMode ?? "long_connection";
    if (mode === "webhook") this.assertWebhookAvailable(input.plugin);
    this.assertModeFields(input.plugin, schema, mode, full);
    await this.assertAgent(orgId, input.agentId);
    const verified = await this.verify(channel, full);
    const id = randomUUID();
    const { plain, secrets } = split(schema, full);
    // the guide the 新建渠道 page showed: the plugin's current one, for the mode picked there
    const guideAck = await this.guides.currentAck(input.plugin, "channel-connection", { mode });
    const row = await this.insertIn({
      orgId,
      id,
      input,
      plain,
      secrets,
      verified,
      guideAck,
      actorAccountId,
      actorTokenId,
      auditDetail,
    });
    this.reportSecrets(schema, full);
    await this.changed(id, false);
    return this.view(row, new Set(Object.keys(secrets)));
  }

  /** The rows of {@link create}, in their own transaction (the caller publishes after the commit). */
  @Transactional({ propagation: "requires_new" })
  private async insertIn(a: {
    orgId: string;
    id: string;
    input: CreateChannelInput;
    plain: Obj;
    secrets: Obj;
    verified: { botUserId: string; tenantId: string };
    guideAck: GuideAck | null;
    actorAccountId: string;
    actorTokenId: string | undefined;
    auditDetail: Record<string, unknown> | undefined;
  }) {
    const { orgId, id, input, actorAccountId, actorTokenId } = a;
    const { role } = await this.orgLock.lockAndAuthorize(orgId, actorAccountId, "channels.connect");
    await this.assertAgent(orgId, input.agentId);
    // the member rules again under the org lock: a demotion or the switch turned off since the
    // request's first check wins
    await this.assertCanCreate(orgId, input, { accountId: actorAccountId, role });
    await this.assertEnabled(orgId, input.plugin);
    await this.assertProviderAvailable(input.plugin);
    if (Object.keys(a.secrets).length > 0) {
      await createSecrets(this.db.db, this.keyring, SECRETS_NAMESPACE).set(
        orgId,
        connectionSecretKey(id),
        JSON.stringify(a.secrets),
      );
    }
    const inserted = await this.db
      .insertInto("channel_connections")
      .values({
        id,
        org_id: orgId,
        plugin: input.plugin,
        name: input.name,
        agent_id: input.agentId,
        config: JSON.stringify(a.plain),
        unbound_policy: input.unboundPolicy ?? "bind",
        inbound_mode: input.inboundMode ?? "long_connection",
        process_display: input.processDisplay ?? null,
        bot_user_id: a.verified.botUserId,
        tenant_id: a.verified.tenantId,
        guide_ack: a.guideAck === null ? null : JSON.stringify(a.guideAck),
        created_by: actorAccountId,
      })
      .returning(COLUMNS)
      .executeTakeFirstOrThrow();
    await audit(this.db.db, {
      actorAccountId,
      ...(actorTokenId !== undefined && { actorTokenId }),
      orgId,
      action: "channel.created",
      target: id,
      detail: {
        plugin: input.plugin,
        agentId: input.agentId,
        inboundMode: input.inboundMode ?? "long_connection",
        ...a.auditDetail,
      },
    });
    return inserted;
  }

  /**
   * The read-only refusals of {@link create} that need no write (the Platform tool's precheck): the
   * plugin provides a channel and is on in the org, the agent exists, and webhook inbound is
   * available when asked for.
   */
  async checkCreate(
    orgId: string,
    input: Pick<CreateChannelInput, "plugin" | "agentId" | "inboundMode">,
  ): Promise<void> {
    this.channel(input.plugin);
    await this.assertEnabled(orgId, input.plugin);
    await this.assertProviderAvailable(input.plugin);
    if (input.inboundMode === "webhook") this.assertWebhookAvailable(input.plugin);
    await this.assertAgent(orgId, input.agentId);
  }

  /**
   * The secret fields (dot paths) the inbound mode requires of the plugin's connection form
   * (`x-ui.inboundModes`), for the Platform tool's person fields.
   */
  modeRequiredFields(plugin: string, mode: InboundMode): string[] {
    return missingInboundModeFields(this.jsonSchema(plugin), mode, () => false);
  }

  /** The read-only refusals of {@link update} that need no write (the Platform tool's precheck). */
  async checkUpdate(orgId: string, id: string, patch: UpdateChannelInput): Promise<void> {
    const current = await this.live(orgId).where("id", "=", id).executeTakeFirst();
    if (!current) throw notFound();
    if (patch.agentId !== undefined) await this.assertAgent(orgId, patch.agentId);
    if (patch.inboundMode === "webhook" && patch.inboundMode !== current.inbound_mode) {
      this.assertWebhookAvailable(current.plugin);
    }
  }

  /**
   * 修改名称、agent、未绑定策略、启停，或轮换凭据（新配置同样先 `verify`，失败什么都不改）。
   * 插件在该组织停用时仍可轮换凭据，此时不 verify，返回 `verifySkipped: true`。
   */
  async update(
    orgId: string,
    id: string,
    patch: UpdateChannelInput,
    actorAccountId: string,
    actorTokenId?: string,
    /** Merged into the audit detail (the Platform tool's `via: "agent"`). */
    auditDetail?: Record<string, unknown>,
  ): Promise<{ channel: ChannelConnectionView; verifySkipped: boolean }> {
    const current = await this.live(orgId).where("id", "=", id).executeTakeFirst();
    if (!current) throw notFound();
    let rotated: { schema: z.ZodTypeAny; full: Obj; plain: Obj; secrets: Obj } | undefined;
    let verified: { botUserId: string; tenantId: string } | undefined;
    let verifySkipped = false;
    if (patch.config !== undefined) {
      const channel = this.channel(current.plugin);
      // Credential rotation remains available during a pause. Verification calls the provider
      // only when both the org's extension and the platform's channel capability allow it.
      const enabled =
        (await queryEnabledPlugins(this.db.db, orgId)).has(current.plugin) &&
        (await this.availability.platformAllows("channel", current.plugin));
      const schema = channel.connectionSchema;
      const before = await this.readSecrets(orgId, id);
      const next = structuredClone(patch.config);
      for (const p of secretPaths(schema)) {
        const v = getPath(patch.config, p);
        if (v === null) deleteDeep(next, p);
        else if (v === undefined && before[p] !== undefined) setDeep(next, p, before[p]);
      }
      const full = this.parse(current.plugin, schema, next);
      if (enabled) verified = await this.verify(channel, full);
      else verifySkipped = true;
      rotated = { schema, full, ...split(schema, full) };
    }
    const modeChanged =
      patch.inboundMode !== undefined && patch.inboundMode !== current.inbound_mode;
    if (modeChanged && patch.inboundMode === "webhook") this.assertWebhookAvailable(current.plugin);
    if (rotated || modeChanged) {
      // the fields the effective mode requires (spec §3): the new config, else the stored one
      const schema = this.channel(current.plugin).connectionSchema;
      const full = rotated?.full ?? {
        ...(current.config ?? {}),
        ...(await this.readSecrets(orgId, id)),
      };
      this.assertModeFields(
        current.plugin,
        schema,
        patch.inboundMode ?? current.inbound_mode,
        full,
      );
    }
    if (patch.agentId !== undefined) await this.assertAgent(orgId, patch.agentId);
    // A mode switch sets the platform app up for the new mode: the guide of that mode is the one
    // on the page. Only an ack without drift moves on: a drifted one stays until the person
    // confirms through guide-ack, so switching modes never clears the update notice (spec
    // 2026-11-09-setup-guides-v2-design.md §11)
    const guideAck =
      modeChanged &&
      patch.inboundMode !== undefined &&
      !(await this.guides.ackDrifted(
        current.plugin,
        "channel-connection",
        current.guide_ack ?? null,
      ))
        ? await this.guides.currentAck(current.plugin, "channel-connection", {
            mode: patch.inboundMode,
          })
        : undefined;
    const row = await this.updateIn({
      orgId,
      id,
      patch,
      rotated,
      verified,
      guideAck,
      actorAccountId,
      actorTokenId,
      auditDetail,
    });
    if (rotated) this.reportSecrets(rotated.schema, rotated.full);
    // New config, re-enabled or back to long connection: clear the backoff so the next scan connects
    if (
      rotated ||
      patch.status === "active" ||
      (modeChanged && patch.inboundMode === "long_connection")
    ) {
      await this.redis
        .del(channelBackoffKey(id), channelFailsKey(id))
        .catch((err: unknown) => this.log.warn("cannot clear channel backoff", { err }));
    }
    // A mode switch also reconnects: the holder drops the long connection when going to webhook (F9)
    await this.changed(id, rotated !== undefined || patch.status !== undefined || modeChanged);
    return { channel: await this.viewOf(row), verifySkipped };
  }

  /** The rows of {@link update}, in their own transaction (the caller publishes after the commit). */
  @Transactional({ propagation: "requires_new" })
  private async updateIn(a: {
    orgId: string;
    id: string;
    patch: UpdateChannelInput;
    rotated: { plain: Obj; secrets: Obj } | undefined;
    verified: { botUserId: string; tenantId: string } | undefined;
    /** Undefined: unchanged. */
    guideAck: GuideAck | null | undefined;
    actorAccountId: string;
    actorTokenId: string | undefined;
    auditDetail: Record<string, unknown> | undefined;
  }) {
    const { orgId, id, patch, rotated, verified, actorAccountId, actorTokenId, auditDetail } = a;
    const { role } = await this.orgLock.lockAndAuthorize(orgId, actorAccountId, "channels.connect");
    await this.assertCanChange(orgId, id, { accountId: actorAccountId, role }, patch);
    if (patch.agentId !== undefined) await this.assertAgent(orgId, patch.agentId);
    if (rotated) {
      const secrets = createSecrets(this.db.db, this.keyring, SECRETS_NAMESPACE);
      if (Object.keys(rotated.secrets).length > 0) {
        await secrets.set(orgId, connectionSecretKey(id), JSON.stringify(rotated.secrets));
      } else {
        await secrets.delete(orgId, connectionSecretKey(id));
      }
    }
    const updated = await this.db
      .updateTable("channel_connections")
      .set({
        ...(patch.name !== undefined && { name: patch.name }),
        ...(patch.agentId !== undefined && { agent_id: patch.agentId }),
        ...(patch.unboundPolicy !== undefined && { unbound_policy: patch.unboundPolicy }),
        ...(patch.status !== undefined && { status: patch.status }),
        ...(patch.inboundMode !== undefined && { inbound_mode: patch.inboundMode }),
        ...(patch.processDisplay !== undefined && { process_display: patch.processDisplay }),
        ...(a.guideAck !== undefined && {
          guide_ack: a.guideAck === null ? null : JSON.stringify(a.guideAck),
        }),
        ...(rotated && { config: JSON.stringify(rotated.plain) }),
        // 跳过了 verify：机器人 id 与租户保留原值（重新启用后插件按新凭据连接，入站以连接行的租户判断外部人员）
        ...(verified && { bot_user_id: verified.botUserId, tenant_id: verified.tenantId }),
        ...((rotated || patch.status === "active") && { last_error: null }),
        updated_at: sql<Date>`now()`,
      })
      .where("id", "=", id)
      .where("org_id", "=", orgId)
      .where("deleted_at", "is", null)
      .returning(COLUMNS)
      .executeTakeFirst();
    if (!updated) throw notFound();
    // can deliver again (re-enabled, or new credentials while active): the conversations that fell
    // behind meanwhile are caught up by a job owed here (transactional outbox spec §3.1)
    if ((rotated || patch.status === "active") && updated.status === "active") {
      await this.jobs.oweResume(id, orgId, updated.updated_at);
    }
    await audit(this.db.db, {
      actorAccountId,
      ...(actorTokenId !== undefined && { actorTokenId }),
      orgId,
      action: "channel.updated",
      target: id,
      detail: {
        changed: [
          ...Object.keys(patch).filter(
            (k) => k !== "config" && patch[k as keyof UpdateChannelInput] !== undefined,
          ),
          ...(rotated ? ["config"] : []),
        ],
        ...auditDetail,
      },
    });
    return updated;
  }

  /**
   * 「我已更新应用」: records the plugin's current channel-connection guide for the connection's
   * mode as the one it is set up with. `hash` is the drift hash of the guide the person was
   * shown; when the plugin has moved on since, 409 `channel.guide_changed` (show the new guide
   * first). A plugin without a guide, or whose item the org's catalog does not show -> 404
   * `catalog.guide_not_found`.
   */
  async ackGuide(
    org: { orgId: string; role: OrgRole },
    id: string,
    hash: string,
    actorAccountId: string,
    actorTokenId?: string,
    /** Merged into the audit detail (the Platform tool's `via: "agent"`). */
    auditDetail?: Record<string, unknown>,
  ): Promise<ChannelConnectionView> {
    const { orgId } = org;
    const current = await this.live(orgId).where("id", "=", id).executeTakeFirst();
    if (!current) throw notFound();
    // the guide read's visibility: an item the org's catalog does not show has no guide to ack
    const ack = await this.guides.currentAck(current.plugin, "channel-connection", {
      mode: current.inbound_mode,
      org,
    });
    if (ack === null) {
      throw new ApiError("catalog.guide_not_found", "The plugin has no channel setup guide");
    }
    if (ack.hash !== hash) {
      throw new ApiError(
        "channel.guide_changed",
        "The plugin's setup guide changed since it was shown; review the new guide first",
      );
    }
    const row = await this.ackIn(orgId, id, ack, actorAccountId, actorTokenId, auditDetail);
    return this.viewOf(row);
  }

  /** The row of {@link ackGuide}, in its own transaction. */
  @Transactional({ propagation: "requires_new" })
  private async ackIn(
    orgId: string,
    id: string,
    ack: GuideAck,
    actorAccountId: string,
    actorTokenId: string | undefined,
    auditDetail: Record<string, unknown> | undefined,
  ) {
    const { role } = await this.orgLock.lockAndAuthorize(orgId, actorAccountId, "channels.connect");
    await this.assertCanChange(orgId, id, { accountId: actorAccountId, role }, "ack");
    const row = await this.db
      .updateTable("channel_connections")
      .set({ guide_ack: JSON.stringify(ack), updated_at: sql<Date>`now()` })
      .where("id", "=", id)
      .where("org_id", "=", orgId)
      .where("deleted_at", "is", null)
      .returning(COLUMNS)
      .executeTakeFirst();
    if (!row) throw notFound();
    await audit(this.db.db, {
      actorAccountId,
      ...(actorTokenId !== undefined && { actorTokenId }),
      orgId,
      action: "channel.guide_confirmed",
      target: id,
      detail: { guideId: ack.guideId, version: ack.version, ...auditDetail },
    });
    return row;
  }

  /** 删除（软删除，同一事务删掉密钥）；持有长连接的副本收到广播后断开。 */
  async remove(
    orgId: string,
    id: string,
    actorAccountId: string,
    actorTokenId?: string,
    /** Merged into the audit detail (the Platform tool's `via: "agent"`). */
    auditDetail?: Record<string, unknown>,
  ): Promise<void> {
    await this.removeIn(orgId, id, actorAccountId, actorTokenId, auditDetail);
    await this.changed(id, true);
  }

  /** The rows of {@link remove}, in their own transaction (the caller publishes after the commit). */
  @Transactional({ propagation: "requires_new" })
  private async removeIn(
    orgId: string,
    id: string,
    actorAccountId: string,
    actorTokenId: string | undefined,
    auditDetail: Record<string, unknown> | undefined,
  ): Promise<void> {
    const { role } = await this.orgLock.lockAndAuthorize(orgId, actorAccountId, "channels.connect");
    await this.assertCanChange(orgId, id, { accountId: actorAccountId, role }, "remove");
    const r = await this.db
      .updateTable("channel_connections")
      .set({ deleted_at: sql<Date>`now()`, updated_at: sql<Date>`now()` })
      .where("id", "=", id)
      .where("org_id", "=", orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (r.numUpdatedRows === 0n) throw notFound();
    await createSecrets(this.db.db, this.keyring, SECRETS_NAMESPACE).delete(
      orgId,
      connectionSecretKey(id),
    );
    await audit(this.db.db, {
      actorAccountId,
      ...(actorTokenId !== undefined && { actorTokenId }),
      orgId,
      action: "channel.deleted",
      target: id,
      ...(auditDetail !== undefined && { detail: auditDetail }),
    });
  }

  /** 提交后广播；失败只记日志（持有方每轮续租时也会复核连接状态）。 */
  private async changed(connectionId: string, reconnect: boolean): Promise<void> {
    try {
      await this.bus.publish(CHANNEL_CHANGED_TOPIC, { connectionId, reconnect });
    } catch (err) {
      this.log.warn("channel.changed publish failed", { connectionId, err });
    }
  }

  /**
   * Reads a live connection and its current extension and capability gates. Webhook, inbound
   * jobs and card actions recheck this result on every event, including with a cached runtime.
   */
  async row(id: string): Promise<ChannelConnectionRow | undefined> {
    const db = this.db.db;
    const r = await db
      .selectFrom("channel_connections as c")
      .innerJoin("orgs", "orgs.id", "c.org_id")
      .select(({ exists, ref }) => [
        "c.id",
        "c.org_id",
        "c.plugin",
        "c.agent_id",
        "c.unbound_policy",
        "c.status",
        "c.inbound_mode",
        "c.tenant_id",
        exists(enabledExtensionsQuery(db, ref("c.org_id"), ref("c.plugin"))).as("plugin_enabled"),
      ])
      .where("c.id", "=", id)
      .where("c.deleted_at", "is", null)
      .where("orgs.deleted_at", "is", null)
      .executeTakeFirst();
    return (
      r && {
        id: r.id,
        orgId: r.org_id,
        plugin: r.plugin,
        agentId: r.agent_id,
        unboundPolicy: r.unbound_policy,
        status: r.status,
        inboundMode: r.inbound_mode,
        tenantId: r.tenant_id,
        pluginEnabled:
          Boolean(r.plugin_enabled) &&
          (await this.availability.platformAllows("channel", r.plugin)),
      }
    );
  }

  /**
   * 组织被删除 / 停用了某插件之后：给该组织（该插件）的每个连接广播 `channel.changed { reconnect: true }`，
   * 持有长连接的副本立即断开（扫描复核只是兜底）。只广播，失败只记日志。
   */
  async notifyOrgChanged(orgId: string, plugin?: string): Promise<void> {
    let q = this.db.db
      .selectFrom("channel_connections")
      .select("id")
      .where("org_id", "=", orgId)
      .where("deleted_at", "is", null);
    if (plugin !== undefined) q = q.where("plugin", "=", plugin);
    let rows: { id: string }[];
    try {
      rows = await q.execute();
    } catch (err) {
      this.log.warn("cannot list channel connections to notify", { orgId, err });
      return;
    }
    for (const r of rows) await this.changed(r.id, true);
  }

  /**
   * For setup checks (setup guides v2 §10.4): the input revision of a live connection of the org
   * on `plugin`: the `updated_at` of its row and of its secrets row (ISO), never a value. Missing,
   * deleted, of another org or plugin -> `channel.not_found`.
   */
  async checkRevision(orgId: string, plugin: string, id: string): Promise<string> {
    const row = await this.live(orgId)
      .where("id", "=", id)
      .where("plugin", "=", plugin)
      .executeTakeFirst();
    if (!row) throw notFound();
    const secretRow = await this.db
      .selectFrom("secrets")
      .select("updated_at")
      .where("namespace", "=", SECRETS_NAMESPACE)
      .where("org_id", "=", orgId)
      .where("key", "=", connectionSecretKey(id))
      .executeTakeFirst();
    const iso = (d: Date | string) => new Date(d).toISOString();
    return `${iso(row.updated_at)}|${secretRow ? iso(secretRow.updated_at) : "-"}`;
  }

  /**
   * For setup checks (setup guides v2 §10.8): the stored secret values of a live connection of the
   * org on `plugin` (every secret field, decrypted), what a check's result is redacted by. Missing,
   * deleted, of another org or plugin -> `channel.not_found`. Never echo them.
   */
  async checkSecrets(orgId: string, plugin: string, id: string): Promise<string[]> {
    const row = await this.live(orgId)
      .where("id", "=", id)
      .where("plugin", "=", plugin)
      .executeTakeFirst();
    if (!row) throw notFound();
    return secretScalars(Object.values(await this.readSecrets(orgId, id)));
  }

  /**
   * The extension implementation and full config a connection needs to run (decrypted secrets
   * included, validated against `connectionSchema`). Connection missing / deleted ->
   * `channel.not_found`; extension not loaded -> `extension.not_found`; not enabled in the org ->
   * `extension.not_enabled`; a platform capability pause -> `channel.provider_paused`; an invalid
   * stored config -> `extension.config_invalid`. Config values stay out of responses and logs.
   */
  async runtime(id: string): Promise<{
    row: ChannelConnectionRow;
    channel: Channel;
    config: unknown;
    /**
     * The plugin instance's in-flight count under the channel's `provides:` key (webhook calls
     * enter it: an upgrade drains them, a withdrawn registration aborts them).
     */
    inflight?: KeyedInflight;
  }> {
    const row = await this.row(id);
    if (!row) throw notFound();
    if (!row.pluginEnabled) await this.assertProviderAvailable(row.plugin);
    const entry = this.channelEntry(row.plugin);
    const channel = entry.impl as Channel;
    if (!row.pluginEnabled) await this.assertEnabled(row.orgId, row.plugin);
    const stored = await this.db
      .selectFrom("channel_connections")
      .select("config")
      .where("id", "=", id)
      .where("org_id", "=", row.orgId)
      .executeTakeFirstOrThrow();
    const full = structuredClone(stored.config ?? {});
    for (const [p, v] of Object.entries(await this.readSecrets(row.orgId, id))) setDeep(full, p, v);
    const config = this.parse(row.plugin, channel.connectionSchema, full);
    this.reportSecrets(channel.connectionSchema, config);
    bindChannelConfig(config, id, (refusal) => this.recordInbound(row.orgId, id, refusal));
    return { row, channel, config, inflight: entry.inflight };
  }

  // One refusal since the last successful delivery degrades the connection.
  // Keep the count across recoveries, but only the latest 32 body-free receipts.
  @Transactional({ propagation: "requires_new" })
  private async recordInbound(orgId: string, id: string, refusal?: EventRefusal) {
    const update = this.db
      .updateTable("channel_connections")
      .where("id", "=", id)
      .where("org_id", "=", orgId)
      .where("deleted_at", "is", null);
    if (!refusal) {
      await update
        .set({
          consumed_events: sql<string>`jsonb_set(consumed_events, '{degraded}', 'false'::jsonb)`,
        })
        .where(sql<boolean>`consumed_events @> '{"degraded":true}'::jsonb`)
        .execute();
      return;
    }
    const { consumed_events: previous } = await this.db
      .selectFrom("channel_connections")
      .select("consumed_events")
      .where("id", "=", id)
      .where("org_id", "=", orgId)
      .where("deleted_at", "is", null)
      .forUpdate()
      .executeTakeFirstOrThrow();
    const time = new Date().toISOString();
    const state: ConsumedEvents = {
      count: (previous?.count ?? 0) + 1,
      lastSeen: time,
      reason: refusal.reason,
      degraded: true,
      history: [
        ...(previous?.history ?? []).slice(-31),
        { messageId: refusal.messageId, reason: refusal.reason, time },
      ],
    };
    await update.set({ consumed_events: JSON.stringify(state) }).executeTakeFirstOrThrow();
  }

  /**
   * The outbound session: decrypts the connection config once, then sends / edits messages through
   * the extension (15 s per call; `sendFile` 120 s). Targets and messages are first adapted to the
   * channel's `features` (cards become text without card support, `threadId` is dropped without
   * threads, Ruling A33, see features.ts). A delivery job reuses it for the whole job; `redact`
   * masks the connection's secrets (applied to extension errors before they go to `last_error`).
   * `sendFile` is present iff the extension implements it and declares `features.files`.
   */
  async outbound(connectionId: string): Promise<ChannelOutboundSession> {
    const { row, channel, config } = await this.runtime(connectionId);
    // the language handed to the extension with each send / update (Ruling A22): the recipient's
    // when the caller gives it (IM language is per person, run context spec §3.4), else the org's
    const { locale } = await readOrgSettings(this.db.db, row.orgId);
    const sendFile = channel.features.files !== undefined ? channel.sendFile : undefined;
    const effect = async <T>(run: () => Promise<T>): Promise<T> => {
      await this.assertProviderAvailable(row.plugin);
      return run();
    };
    return {
      ...(sendFile !== undefined && {
        sendFile: (target, file, idempotencyKey, to = locale) =>
          effect(() =>
            sendFile.call(channel, {
              config,
              target: adaptTarget(channel.features, target),
              file,
              signal: AbortSignal.timeout(FILE_CALL_TIMEOUT_MS),
              locale: to,
              ...(idempotencyKey !== undefined && { idempotencyKey }),
            }),
          ),
      }),
      row,
      features: channel.features,
      redact: createRedactor(secretValues(channel.connectionSchema, config), 4),
      send: (target, message, idempotencyKey, to = locale) =>
        effect(() =>
          channel.send({
            config,
            ...adaptToFeatures(channel.features, target, message, to),
            signal: AbortSignal.timeout(PLUGIN_CALL_TIMEOUT_MS),
            locale: to,
            ...(idempotencyKey !== undefined && { idempotencyKey }),
          }),
        ),
      update: (target, messageId, message, idempotencyKey, to = locale) =>
        effect(() =>
          channel.update({
            config,
            ...adaptToFeatures(channel.features, target, message, to),
            messageId,
            signal: AbortSignal.timeout(PLUGIN_CALL_TIMEOUT_MS),
            locale: to,
            ...(idempotencyKey !== undefined && { idempotencyKey }),
          }),
        ),
    };
  }

  /**
   * Sends one message through the connection's extension (inbound replies: bind cards, fixed
   * phrases, card-action notes); `idempotencyKey` is passed through as is, `locale` is the
   * recipient's language (else the org's).
   */
  async send(
    connectionId: string,
    target: ChannelTarget,
    message: OutboundMessage,
    idempotencyKey?: string,
    locale?: ChannelLocale,
  ): Promise<{ messageId: string }> {
    return (await this.outbound(connectionId)).send(target, message, idempotencyKey, locale);
  }
}

/** What {@link ChannelConnections.outbound} returns. */
export interface ChannelOutboundSession {
  row: ChannelConnectionRow;
  features: Channel["features"];
  redact: (s: string) => string;
  /**
   * `idempotencyKey` is passed through (see `ChannelSendArgs.idempotencyKey`); `locale` is the
   * recipient's language for the extension's own wording and the card text fallback (default: the
   * org's).
   */
  send(
    target: ChannelTarget,
    message: OutboundMessage,
    idempotencyKey?: string,
    locale?: ChannelLocale,
  ): Promise<{ messageId: string }>;
  /**
   * One file as one message (channel file delivery spec §4.1); present iff the extension implements
   * `sendFile` and declares `features.files`. The target loses `threadId` without threads; the key
   * and `locale` as for `send`.
   */
  sendFile?: (
    target: ChannelTarget,
    file: ChannelFile,
    idempotencyKey?: string,
    locale?: ChannelLocale,
  ) => Promise<{ messageId?: string }>;
  /** Called only when `features.edit` is true; `locale` as for `send`. */
  update(
    target: ChannelTarget,
    messageId: string,
    message: OutboundMessage,
    idempotencyKey?: string,
    locale?: ChannelLocale,
  ): Promise<void>;
}
