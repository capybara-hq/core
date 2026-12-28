import type {
  Channel,
  ChannelTarget,
  ExtensionContext,
  OutboundMessage,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, type OnApplicationShutdown } from "@nestjs/common";
import type { Redis } from "ioredis";
import type { Keyring } from "../ctx/secrets.js";
import { CapabilityAvailability } from "../extensions/capability-availability.js";
import type { JsonSchema } from "../extensions/config-json-schema.js";
import { type GuideAck, PluginGuides } from "../extensions/plugin-guides.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KernelEvents } from "../infra/events/kernel-events.js";
import { KERNEL_BUS, KERNEL_LOGGER, KEYRING, REDIS } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { OrgLock } from "../orgs/org-lock.js";
import type { OrgRole } from "../orgs/roles.js";
import * as accessOps from "./connections/access.js";
import { managesChannels, memberView } from "./connections/access.js";
import * as configOps from "./connections/config.js";
import { isPublicHttpsUrl } from "./connections/config.js";
import * as mutationOps from "./connections/mutations.js";
import * as runtimeOps from "./connections/runtime.js";
import {
  CHANNEL_CHANGED_TOPIC,
  type ChannelCaller,
  type ChannelConnectionDbRow,
  type ChannelConnectionRow,
  type ChannelConnectionsHost,
  type ChannelConnectionView,
  type ChannelInboundInfo,
  type ChannelOutboundSession,
  type ChannelRuntime,
  type ChannelStatus,
  type CreateChannelInput,
  channelBackoffKey,
  channelFailsKey,
  connectionSecretKey,
  FILE_CALL_TIMEOUT_MS,
  type InboundMode,
  type InsertConnectionTxArgs,
  type UnboundPolicy,
  type UpdateChannelInput,
  type UpdateConnectionTxArgs,
} from "./connections/types.js";
import { ChannelJobs } from "./jobs.js";
import type { EventRefusal } from "./lark-codec.js";
import type { ChannelLocale } from "./phrases.js";

export {
  CHANNEL_CHANGED_TOPIC,
  type ChannelCaller,
  type ChannelConnectionRow,
  type ChannelConnectionView,
  type ChannelInboundInfo,
  type ChannelOutboundSession,
  type ChannelStatus,
  type CreateChannelInput,
  channelBackoffKey,
  channelFailsKey,
  connectionSecretKey,
  FILE_CALL_TIMEOUT_MS,
  type InboundMode,
  isPublicHttpsUrl,
  managesChannels,
  memberView,
  type UnboundPolicy,
  type UpdateChannelInput,
};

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
      // A deleted org's channel connections drop their long connections at once.
      events.on("org.deleted", ({ orgId }) => this.notifyOrgChanged(orgId)),
      // An org disabling an extension drops that extension's channel connections at once (the
      // supervisor's periodic re-check is the fallback).
      events.on("extension.org-disabled", ({ orgId, plugin }) =>
        this.notifyOrgChanged(orgId, plugin),
      ),
    ];
  }

  /** Live adapter for submodules; resolves `db` lazily and routes calls through `this`. */
  private host(): ChannelConnectionsHost {
    const self = this;
    return {
      get db() {
        return self.db.db;
      },
      get orgLock() {
        return self.orgLock;
      },
      get keyring() {
        return self.keyring;
      },
      get registry() {
        return self.registry;
      },
      get bus() {
        return self.bus;
      },
      get redis() {
        return self.redis;
      },
      get jobs() {
        return self.jobs;
      },
      get config() {
        return self.config;
      },
      get log() {
        return self.log;
      },
      get guides() {
        return self.guides;
      },
      get availability() {
        return self.availability;
      },
      get hintsWarned() {
        return self.hintsWarned;
      },
      insertIn: (args) => self.insertIn(args),
      updateIn: (args) => self.updateIn(args),
      ackIn: (orgId, id, ack, actorAccountId, actorTokenId, auditDetail) =>
        self.ackIn(orgId, id, ack, actorAccountId, actorTokenId, auditDetail),
      removeIn: (orgId, id, actorAccountId, actorTokenId, auditDetail) =>
        self.removeIn(orgId, id, actorAccountId, actorTokenId, auditDetail),
      recordInbound: (orgId, id, refusal) => self.recordInbound(orgId, id, refusal),
      channel: (plugin) => self.channel(plugin),
      assertProviderAvailable: (plugin) => self.assertProviderAvailable(plugin),
      assertCanCreate: (orgId, input, caller) => self.assertCanCreate(orgId, input, caller),
      assertCanChange: (orgId, id, caller, change) =>
        self.assertCanChange(orgId, id, caller, change),
      row: (id) => self.row(id),
      runtime: (id) => self.runtime(id),
      outbound: (connectionId) => self.outbound(connectionId),
      jsonSchema: (plugin) => self.jsonSchema(plugin),
    };
  }

  /** Unsubscribes after the stop phases: events emitted while they drain are still handled. */
  onApplicationShutdown(): void {
    for (const off of this.unsubscribe) off();
  }

  /** The extension's `channel@1`; not loaded or not provided -> `extension.not_found`. */
  channel(plugin: string): Channel {
    return configOps.channelOf(this.host(), plugin);
  }

  /** Refuse a new channel effect while the platform has paused this provider. */
  assertProviderAvailable(plugin: string): Promise<void> {
    return configOps.assertProviderAvailable(this.host(), plugin);
  }

  /**
   * The connection schema's form JSON Schema (secret fields carry `x-secret`, no values), a copy.
   * Never throws: when even the plain conversion fails, an empty object schema (a save is still
   * validated here).
   */
  jsonSchema(plugin: string): JsonSchema {
    return configOps.jsonSchemaOf(this.host(), plugin);
  }

  /**
   * A member's create (no-op for an org admin): the org lets members connect channels, the agent
   * is theirs, and they set neither the unbound policy nor webhook inbound (the org default and
   * long connection apply).
   */
  assertCanCreate(
    orgId: string,
    input: Pick<CreateChannelInput, "agentId" | "unboundPolicy" | "inboundMode">,
    caller: ChannelCaller,
  ): Promise<void> {
    return accessOps.assertCanCreate(this.host(), orgId, input, caller);
  }

  /**
   * A member's change, guide ack or removal (no-op for an org admin), workspace nav spec §4.1.
   * Runs in the controller / Platform precheck and again under the org lock in the write.
   */
  assertCanChange(
    orgId: string,
    id: string,
    caller: ChannelCaller,
    change: UpdateChannelInput | "ack" | "remove",
  ): Promise<void> {
    return accessOps.assertCanChange(this.host(), orgId, id, caller, change);
  }

  /**
   * The connections as the caller may see them: the full view for an org admin or the
   * connection's maker, the member projection ({@link memberView}) for the others, the agent id
   * kept only when the caller sees that agent (`visibleTo`, the agent routes' rule).
   */
  viewsFor(
    orgId: string,
    caller: ChannelCaller,
    views: ChannelConnectionView[],
  ): Promise<ChannelConnectionView[]> {
    return accessOps.viewsFor(this.host(), orgId, caller, views);
  }

  /** {@link viewsFor} for one connection. */
  viewFor(
    orgId: string,
    caller: ChannelCaller,
    view: ChannelConnectionView,
  ): Promise<ChannelConnectionView> {
    return accessOps.viewFor(this.host(), orgId, caller, view);
  }

  /** Whether the plugin's connections can use webhook inbound (spec §4); `extension.not_found`. */
  inboundInfo(plugin: string): ChannelInboundInfo {
    return configOps.inboundInfoOf(this.host(), plugin);
  }

  list(orgId: string): Promise<ChannelConnectionView[]> {
    return accessOps.listConnections(this.host(), orgId);
  }

  get(orgId: string, id: string): Promise<ChannelConnectionView> {
    return accessOps.getConnection(this.host(), orgId, id);
  }

  /**
   * Creates a connection: the plugin must provide `channel@1` and be enabled in the org; config is
   * validated against `connectionSchema`; credentials are verified first so failures write nothing.
   */
  create(
    orgId: string,
    input: CreateChannelInput,
    actorAccountId: string,
    actorTokenId?: string,
    /** Merged into the audit detail (the Platform tool's `via: "agent"`). */
    auditDetail?: Record<string, unknown>,
  ): Promise<ChannelConnectionView> {
    return mutationOps.createConnection(
      this.host(),
      orgId,
      input,
      actorAccountId,
      actorTokenId,
      auditDetail,
    );
  }

  /** The rows of {@link create}, in their own transaction (the caller publishes after the commit). */
  @Transactional({ propagation: "requires_new" })
  private async insertIn(a: InsertConnectionTxArgs): Promise<ChannelConnectionDbRow> {
    return mutationOps.insertConnectionInTx(this.host(), a);
  }

  /**
   * The read-only refusals of {@link create} that need no write (the Platform tool's precheck): the
   * plugin provides a channel and is on in the org, the agent exists, and webhook inbound is
   * available when asked for.
   */
  checkCreate(
    orgId: string,
    input: Pick<CreateChannelInput, "plugin" | "agentId" | "inboundMode">,
  ): Promise<void> {
    return mutationOps.checkCreate(this.host(), orgId, input);
  }

  /**
   * The secret fields (dot paths) the inbound mode requires of the plugin's connection form
   * (`x-ui.inboundModes`), for the Platform tool's person fields.
   */
  modeRequiredFields(plugin: string, mode: InboundMode): string[] {
    return configOps.modeRequiredFieldsOf(this.host(), plugin, mode);
  }

  /** The read-only refusals of {@link update} that need no write (the Platform tool's precheck). */
  checkUpdate(orgId: string, id: string, patch: UpdateChannelInput): Promise<void> {
    return mutationOps.checkUpdate(this.host(), orgId, id, patch);
  }

  /**
   * Updates name, agent, unbound policy, status, inbound mode, or rotates credentials (new config
   * is verified first so failures change nothing). Credential rotation still works while the plugin
   * is disabled in the org, skipping verification and returning `verifySkipped: true`.
   */
  update(
    orgId: string,
    id: string,
    patch: UpdateChannelInput,
    actorAccountId: string,
    actorTokenId?: string,
    /** Merged into the audit detail (the Platform tool's `via: "agent"`). */
    auditDetail?: Record<string, unknown>,
  ): Promise<{ channel: ChannelConnectionView; verifySkipped: boolean }> {
    return mutationOps.updateConnection(
      this.host(),
      orgId,
      id,
      patch,
      actorAccountId,
      actorTokenId,
      auditDetail,
    );
  }

  /** The rows of {@link update}, in their own transaction (the caller publishes after the commit). */
  @Transactional({ propagation: "requires_new" })
  private async updateIn(a: UpdateConnectionTxArgs): Promise<ChannelConnectionDbRow> {
    return mutationOps.updateConnectionInTx(this.host(), a);
  }

  /**
   * Confirms the setup guide update: records the plugin's current channel-connection guide for the
   * connection's mode as the one it is set up with.
   */
  ackGuide(
    org: { orgId: string; role: OrgRole },
    id: string,
    hash: string,
    actorAccountId: string,
    actorTokenId?: string,
    /** Merged into the audit detail (the Platform tool's `via: "agent"`). */
    auditDetail?: Record<string, unknown>,
  ): Promise<ChannelConnectionView> {
    return mutationOps.ackConnectionGuide(
      this.host(),
      org,
      id,
      hash,
      actorAccountId,
      actorTokenId,
      auditDetail,
    );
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
  ): Promise<ChannelConnectionDbRow> {
    return mutationOps.ackConnectionGuideInTx(
      this.host(),
      orgId,
      id,
      ack,
      actorAccountId,
      actorTokenId,
      auditDetail,
    );
  }

  /** Soft-deletes a connection and its secrets in one transaction; notifies long-connection holders. */
  remove(
    orgId: string,
    id: string,
    actorAccountId: string,
    actorTokenId?: string,
    /** Merged into the audit detail (the Platform tool's `via: "agent"`). */
    auditDetail?: Record<string, unknown>,
  ): Promise<void> {
    return mutationOps.removeConnection(
      this.host(),
      orgId,
      id,
      actorAccountId,
      actorTokenId,
      auditDetail,
    );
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
    return mutationOps.removeConnectionInTx(
      this.host(),
      orgId,
      id,
      actorAccountId,
      actorTokenId,
      auditDetail,
    );
  }

  /**
   * Reads a live connection and its current extension and capability gates. Webhook, inbound jobs
   * and card actions recheck this result on every event, including with a cached runtime.
   */
  row(id: string): Promise<ChannelConnectionRow | undefined> {
    return runtimeOps.readConnectionRow(this.host(), id);
  }

  /**
   * Broadcasts `channel.changed { reconnect: true }` for each connection in an org (or for one
   * plugin in it) after org deletion or plugin disablement.
   */
  notifyOrgChanged(orgId: string, plugin?: string): Promise<void> {
    return mutationOps.notifyOrgChanged(this.host(), orgId, plugin);
  }

  /**
   * For setup checks (setup guides v2 §10.4): the input revision of a live connection of the org
   * on `plugin`: the `updated_at` of its row and of its secrets row (ISO), never a value.
   */
  checkRevision(orgId: string, plugin: string, id: string): Promise<string> {
    return accessOps.checkRevision(this.host(), orgId, plugin, id);
  }

  /**
   * For setup checks (setup guides v2 §10.8): the stored secret values of a live connection of the
   * org on `plugin` (every secret field, decrypted), what a check's result is redacted by.
   */
  checkSecrets(orgId: string, plugin: string, id: string): Promise<string[]> {
    return accessOps.checkSecrets(this.host(), orgId, plugin, id);
  }

  /**
   * The extension implementation and full config a connection needs to run (decrypted secrets
   * included, validated against `connectionSchema`).
   */
  runtime(id: string): Promise<ChannelRuntime> {
    return runtimeOps.loadRuntime(this.host(), id);
  }

  /** Records an inbound delivery refusal or recovery in its own transaction. */
  @Transactional({ propagation: "requires_new" })
  private async recordInbound(orgId: string, id: string, refusal?: EventRefusal): Promise<void> {
    return runtimeOps.recordInboundInTx(this.host(), orgId, id, refusal);
  }

  /**
   * The outbound session: decrypts the connection config once, then sends / edits messages through
   * the extension (15 s per call; `sendFile` 120 s).
   */
  outbound(connectionId: string): Promise<ChannelOutboundSession> {
    return runtimeOps.createOutboundSession(this.host(), connectionId);
  }

  /**
   * Sends one message through the connection's extension (inbound replies: bind cards, fixed
   * phrases, card-action notes); `idempotencyKey` is passed through as is, `locale` is the
   * recipient's language (else the org's).
   */
  send(
    connectionId: string,
    target: ChannelTarget,
    message: OutboundMessage,
    idempotencyKey?: string,
    locale?: ChannelLocale,
  ): Promise<{ messageId: string }> {
    return runtimeOps.sendMessage(
      this.host(),
      connectionId,
      target,
      message,
      idempotencyKey,
      locale,
    );
  }
}
