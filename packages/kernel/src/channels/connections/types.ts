import type {
  Channel,
  ChannelFile,
  ChannelTarget,
  ExtensionContext,
  OutboundMessage,
} from "@capybara-hq/plugin-sdk";
import type { Redis } from "ioredis";
import type { Keyring } from "../../ctx/secrets.js";
import type { ConsumedEvents, KernelSchemaDb } from "../../db/kernel-schema.js";
import type { CapabilityAvailability } from "../../extensions/capability-availability.js";
import type { JsonSchema } from "../../extensions/config-json-schema.js";
import type { KeyedInflight } from "../../extensions/inflight.js";
import type { GuideAck, PluginGuides } from "../../extensions/plugin-guides.js";
import type { ExtensionRegistry } from "../../extensions/registry.js";
import type { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import type { KernelLogger } from "../../log.js";
import type { OrgLock } from "../../orgs/org-lock.js";
import type { OrgRole } from "../../orgs/roles.js";
import type { ProcessDisplay } from "../features.js";
import type { ChannelJobs } from "../jobs.js";
import type { EventRefusal } from "../lark-codec.js";
import type { ChannelLocale } from "../phrases.js";

/** Kernel secrets namespace (plugins cannot take the name `kernel`). */
export const SECRETS_NAMESPACE = "kernel";

/** All secret fields of a connection config stored in one row as `{ dotPath: value }` JSON. */
export const connectionSecretKey = (connectionId: string) => `channels:${connectionId}:config`;

/**
 * Kernel bus topic emitted when a connection changes, with payload `{ connectionId, reconnect }`.
 * When `reconnect` is true (status toggle, deletion, credential rotation, mode switch), the
 * replica holding the long connection disconnects and yields its lease; renaming, changing the
 * agent, or updating the unbound policy does not require a reconnect because inbound reads the
 * connection row live per message.
 */
export const CHANNEL_CHANGED_TOPIC = "channel.changed";

/** Redis keys for post-failure backoff marker and consecutive failure count across replicas. */
export const channelBackoffKey = (id: string) => `capk:channel-backoff:${id}`;
export const channelFailsKey = (id: string) => `capk:channel-fails:${id}`;

/** The time limit of an extension's verify / send call. */
export const PLUGIN_CALL_TIMEOUT_MS = 15_000;
/** The time limit of an extension's `sendFile` call, and of reading the file before it. */
export const FILE_CALL_TIMEOUT_MS = 120_000;

export type UnboundPolicy = "bind" | "anonymous";
export type ChannelStatus = "active" | "disabled" | "error";
/** How inbound events arrive: a long connection held by a gateway replica (default), or webhooks. */
export type InboundMode = "long_connection" | "webhook";

export type Obj = Record<string, unknown>;

export const COLUMNS = [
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

/** Selected row shape returned by queries over `COLUMNS`. */
export interface ChannelConnectionDbRow {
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
}

/** Public connection view: `config` holds only non-secret fields, and secrets echo only whether set. */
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

/** Runtime connection row. */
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

/**
 * Secret fields in `config`: omitted = keep existing value, `null` = clear, any other value = new
 * value (same semantics as org extension config).
 */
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

/**
 * Who acts on the org's connections: an org admin (`channels.manage`) manages every one; a member
 * (`channels.connect`) connects agents they own and changes only the connections they made
 * (workspace nav spec §4.1).
 */
export interface ChannelCaller {
  accountId: string;
  role: OrgRole;
}

/** What `ChannelConnections.runtime` returns. */
export interface ChannelRuntime {
  row: ChannelConnectionRow;
  channel: Channel;
  config: unknown;
  /**
   * The plugin instance's in-flight count under the channel's `provides:` key (webhook calls
   * enter it: an upgrade drains them, a withdrawn registration aborts them).
   */
  inflight?: KeyedInflight;
}

/** What `ChannelConnections.outbound` returns. */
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

/** Transactional arguments for inserting a new channel connection. */
export interface InsertConnectionTxArgs {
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
}

/** Transactional arguments for updating a channel connection. */
export interface UpdateConnectionTxArgs {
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
}

/**
 * Live adapter handed by `ChannelConnections` to its submodules: reads `db` lazily (so active
 * transactions resolve through `TransactionHost`) and routes cross-method and transactional calls
 * through the service instance.
 */
export interface ChannelConnectionsHost {
  readonly db: KernelSchemaDb;
  readonly orgLock: Pick<OrgLock, "lockAndAuthorize">;
  readonly keyring: Keyring;
  readonly registry: Pick<ExtensionRegistry, "list">;
  readonly bus: ExtensionContext["bus"];
  readonly redis: Pick<Redis, "del">;
  readonly jobs: Pick<ChannelJobs, "oweResume">;
  readonly config: Pick<KernelConfigService, "get">;
  readonly log: Pick<KernelLogger, "warn" | "addOrgSecrets">;
  readonly guides: Pick<PluginGuides, "currentAck" | "ackDrifted">;
  readonly availability: CapabilityAvailability;
  readonly hintsWarned: Set<string>;
  insertIn(args: InsertConnectionTxArgs): Promise<ChannelConnectionDbRow>;
  updateIn(args: UpdateConnectionTxArgs): Promise<ChannelConnectionDbRow>;
  ackIn(
    orgId: string,
    id: string,
    ack: GuideAck,
    actorAccountId: string,
    actorTokenId: string | undefined,
    auditDetail: Record<string, unknown> | undefined,
  ): Promise<ChannelConnectionDbRow>;
  removeIn(
    orgId: string,
    id: string,
    actorAccountId: string,
    actorTokenId: string | undefined,
    auditDetail: Record<string, unknown> | undefined,
  ): Promise<void>;
  recordInbound(orgId: string, id: string, refusal?: EventRefusal): Promise<void>;
  channel(plugin: string): Channel;
  assertProviderAvailable(plugin: string): Promise<void>;
  assertCanCreate(
    orgId: string,
    input: Pick<CreateChannelInput, "agentId" | "unboundPolicy" | "inboundMode">,
    caller: ChannelCaller,
  ): Promise<void>;
  assertCanChange(
    orgId: string,
    id: string,
    caller: ChannelCaller,
    change: UpdateChannelInput | "ack" | "remove",
  ): Promise<void>;
  row(id: string): Promise<ChannelConnectionRow | undefined>;
  runtime(id: string): Promise<ChannelRuntime>;
  outbound(connectionId: string): Promise<ChannelOutboundSession>;
  jsonSchema(plugin: string): JsonSchema;
}
