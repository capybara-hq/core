import type {
  EmbedClaims,
  ExtensionContext,
  HttpAccess,
  HttpPermission,
  Logger,
  RouteHandler,
  resolveUiSlots,
  SetupCheckArgs,
  SetupGuidePlace,
  SocketHandler,
  ToolHandler,
  ToolSpec,
  ToolWatcher,
} from "@capybara-hq/plugin-sdk";
import type { Redis } from "ioredis";
import type { Kysely } from "kysely";
import type { TriggerEventsService } from "../../automations/events/trigger-events.service.js";
import type { ExternalConversationsBackend } from "../../conversations/external/external-conversations.service.js";
import type {
  DeviceAccessService,
  LoopbackListingKey,
} from "../../device-access/device-access.service.js";
import type {
  ServiceEventHandler,
  ServiceEventsBackend,
} from "../../device-access/service-events.js";
import type { DialInAccess } from "../../dial-in/access.js";
import type { RegisteredHook } from "../../extensions/hooks.js";
import type { InflightTracker } from "../../extensions/inflight.js";
import type { ModelGateway } from "../../extensions/isolated/model-gateway.js";
import type { RegistrationLedger } from "../../extensions/ledger.js";
import type {
  AdmissionLeaseState,
  LeaseOptions,
  PermissionLease,
} from "../../extensions/revocation-leases.js";
import type { InboxItemsService } from "../../inbox/inbox-items.service.js";
import type { LockService } from "../../infra/lock/lock.service.js";
import type { ModelEmbeddings } from "../../models/embeddings.js";
import type { ModelImages } from "../../models/images.js";
import type { PluginReadsService } from "../../plugin-reads/plugin-reads.service.js";
import type { HookRunner } from "../../runtime/hook-calls.js";
import type { DeviceReports } from "../../sandbox/device-reports.js";
import type { ShareLiveness } from "../../shares/liveness.js";
import type { EmbedTickets } from "../../ui/embed-tickets.js";
import type { UiActionHandler, UiQueryHandler, UiRender } from "../../ui/registry.js";
import type { ViewerSnapshot } from "../../ui/viewer-binding.js";
import type { BusSubscriber } from "../bus.js";
import type { ExtensionEffect, ExtensionEffects } from "../durable-effects.service.js";
import type { createPushEgress, ExtensionNetServices, KernelExtensionNet } from "../net.js";
import type { Keyring, ScopedSecrets } from "../secrets.js";

/** Shared kernel dependencies provided to the extension host. */
export interface KernelDeps {
  // biome-ignore lint/suspicious/noExplicitAny: kernel does not hold table schema types
  db: Kysely<any>;
  /** PostgreSQL connection timeout (used by the migrator's dedicated connection). */
  dbUrl: string;
  connectTimeoutMs?: number;
  redis: Redis;
  beforeKvWrite?: (plugin: string, key: string) => Promise<void> | undefined;
  /** The kernel's lock primitives (`ctx.lock`, the dedupe markers). */
  locks: Pick<LockService, "lease" | "renew" | "releaseIf">;
  busSubscriber: BusSubscriber;
  redisUrl: string;
  keyring: Keyring;
  /** Verifies embed tokens (`ctx.ui` embed requests; the one `EmbedTickets` provider). */
  embedTokens: Pick<EmbedTickets, "verify">;
  /**
   * The `ctx.models` brokers: embeddings (the one `ModelEmbeddings` provider) and image generation
   * (the one `ModelImages` provider). Absent (a ctx built alone in a test): `ctx.models` calls
   * reject.
   */
  models?: {
    embeddings: Pick<ModelEmbeddings, "embed" | "describe">;
    images: Pick<ModelImages, "generateForExtension" | "describeForExtension">;
  };
  /**
   * What `ctx.net` reads per call: the kernel config (`net.*`) and the org network allowances.
   * Absent (a ctx built alone in a test): `ctx.net.fetch` rejects every request.
   */
  net?: ExtensionNetServices;
  arkConfig?(
    orgId: string,
    plugin: string,
  ): Promise<import("../../extensions/effective-config.js").EffectiveConfig>;
  /**
   * The host's hook registry: `ctx.models.embed` and `generateImage` fire `model.request` through
   * it (spec B §5.4, image generation spec §5.6).
   * A required key, so no builder leaves policy hooks out by omission (fail closed by
   * construction); only a ctx built alone in a test passes `undefined` (no hooks fire).
   */
  hooks: HookRunner | undefined;
  /**
   * The live check of a share-scoped embed token (the one `ShareLiveness`, file sharing spec §7).
   * A required key like `hooks`, so no builder drops it by omission; `undefined` (a ctx built alone
   * in a test) verifies no share token (fail closed).
   */
  shares: Pick<ShareLiveness, "embedLive"> | undefined;
  /**
   * What `ctx.dialIn` is built from (`DialInAccess`): the relay and the check that a device is
   * served by the calling extension. Absent (a ctx built alone in a test): `ctx.dialIn` calls
   * reject.
   */
  dialIn?: Pick<
    DialInAccess,
    "servedOrg" | "request" | "online" | "capacity" | "stop" | "openStream"
  >;
  /**
   * What `ctx.devices` is built from (`DeviceReports`): `changed` reads a device's report again
   * from the calling provider and refuses (`not-served`) a device bound to another one. Absent
   * (a ctx built alone in a test): `ctx.devices` calls reject.
   */
  devices?: Pick<DeviceReports, "changed"> & Partial<Pick<DeviceReports, "connected">>;
  /**
   * What `ctx.deviceAccess` calls through (`DeviceAccessService`), found at the time of use (the
   * service's module sits above the host). Absent, or resolving to undefined (a ctx built alone in
   * a test, the CLI): `ctx.deviceAccess` calls are refused.
   */
  deviceAccess?: () => DeviceAccessBackend | undefined;
  /**
   * What a loopback listing reads its change history through (`ListingHistoryReader`, 5.1e PR 3a),
   * found at the time of use like `deviceAccess`. Absent, or resolving to undefined: every listing
   * history read refuses, so no listing delivers.
   */
  listingHistory?: () => ListingHistorySource | undefined;
  /**
   * What `ctx.devices.serviceEvent` calls through (`ServiceEvents`), found at the time of use like
   * `deviceAccess`. Absent, or resolving to undefined (a ctx built alone in a test, the CLI):
   * `ctx.devices.serviceEvent` rejects.
   */
  serviceEvents?: () => ServiceEventsBackend | undefined;
  /**
   * What `ctx.triggers` calls through (`TriggerEventsService`), found at the time of use like
   * `deviceAccess`. Absent, or resolving to undefined (a ctx built alone in a test, the CLI):
   * `ctx.triggers.emit` rejects.
   */
  triggers?: () => TriggersBackend | undefined;
  /**
   * What `ctx.inbox` calls through (`InboxItemsService`), found at the time of use like
   * `deviceAccess`. Absent, or resolving to undefined (a ctx built alone in a test, the CLI):
   * `ctx.inbox` calls reject.
   */
  inbox?: () => InboxBackend | undefined;
  durableEffects?: () => Pick<ExtensionEffects, "commit" | "prepare"> | undefined;
  /**
   * What `ctx.agents`, `ctx.conversations` and `ctx.people` call through (`PluginReadsService`),
   * found at the time of use like `inbox`. Absent, or resolving to undefined: those calls reject.
   */
  pluginReads?: () => PluginReadsBackend | undefined;
  /**
   * What `ctx.conversations`' external methods call through (`ExternalConversationsService`),
   * found at the time of use like `inbox`. Absent, or resolving to undefined: those calls reject.
   */
  externalConversations?: () => ExternalConversationsBackend | undefined;
  /**
   * The replica's permission leases (`RevisionLeases`, plan task 1.3e): an instance loaded from a
   * package holds one, and `ctx` refuses the keys its revision grant no longer serves. Absent (a
   * ctx built alone in a test, the CLI): nothing is refused for a revocation.
   */
  leases?: { open(opts: LeaseOptions): PermissionLease | undefined };
  /**
   * Called after revoked registrations were withdrawn: derived tables (routes) rebuild and the
   * registry's change listeners refresh.
   */
  registrationsChanged?: (plugin: string) => void;
  runWorkers: boolean;
  /** Starts an extension queue worker once the replica's start gate opened (see `createQueue`). */
  startWorker?: (run: () => void) => void;
  /** Kernel logger (`debug` is optional: plugin Logger omits it, and tests may omit it). */
  log: Logger & { debug?(msg: string, fields?: Record<string, unknown>): void };
}

/**
 * What a route invocation brokered for an isolated child carries into `ctx.deviceAccess`
 * (5.1e PR 3b): the viewer its handler read once from the request, or null, and its deadline on
 * the `performance.now()` clock.
 */
export interface DeviceAccessRoute {
  readonly viewer: ViewerSnapshot | null;
  readonly deadline: number;
  /** The brokered call's abort signal: the invocation ended or the client left (#2275 D1). */
  readonly signal?: AbortSignal;
}

/** The PG change history a loopback listing compares (routes design "Change history in PG"). */
export interface ListingHistorySource {
  read(scope: {
    orgId: string;
    /** The conversation chain from the scope up to the root, nearest first. */
    chain: readonly string[];
    deviceId: string;
    provider: string;
    rootConversationId: string;
    serviceId: string;
  }): Promise<{ binding: string; rows: string; permission: string }>;
}

/** See {@link KernelExtensionContext.loopbackListing}. */
export interface LoopbackListingSupport {
  readonly extension: string;
  /** The revision's content hash: the listing binds to exactly this revision. */
  readonly revision: string;
  /** The approved manifest's declared services. */
  readonly services: readonly string[];
  lookup(
    expected: LoopbackListingKey,
    service: string,
  ): ReturnType<DeviceAccessService["loopbackListing"]>;
  live(binding: {
    orgId: string;
    conversationId: string;
  }): ReturnType<DeviceAccessService["listingLive"]>;
  /** Whether this revision is still the live one: not superseded or disposing. */
  active(): boolean;
  /** `DEVICE_LOOPBACK_PORTS_KEY` while the revision's grant still holds it, else nothing. */
  permissions(): Promise<string[]>;
  /**
   * The binding, rows and permission digests from PG, with the bound device's provider name;
   * refuses without a history source or a provider.
   */
  history(
    expected: LoopbackListingKey,
  ): Promise<{ binding: string; rows: string; permission: string; provider: string }>;
  /** `plugin@version` of the provider as this replica has it loaded now; synchronous. */
  loadedProvider(name: string): string | undefined;
}

/** What `ctx.deviceAccess` calls through (`DeviceAccessService`). */
export type DeviceAccessBackend = Pick<
  DeviceAccessService,
  | "ensureService"
  | "request"
  | "reportBlockedHosts"
  | "requestSiteAccess"
  | "siteGrants"
  | "revokeSiteGrant"
  | "streamTicket"
  | "addNetworkHosts"
  | "answerHandoff"
  | "grantLoopbackPort"
  | "revokeLoopbackPort"
  | "loopbackPorts"
  | "loopbackListing"
  | "listingLive"
  | "listingHistoryScope"
  | "loadedProvider"
  | "ensureHostService"
  | "hostRequest"
  | "stopHostService"
  | "personalDevices"
>;

/** What `ctx.triggers` calls through (`TriggerEventsService`). */
export type TriggersBackend = Pick<TriggerEventsService, "emit" | "causeOf">;

/** What `ctx.inbox` calls through (`InboxItemsService`). */
export type InboxBackend = Pick<InboxItemsService, "post" | "resolveForPlugin">;

/** What `ctx.agents`, `ctx.conversations` and `ctx.people` call through. */
export type PluginReadsBackend = Pick<
  PluginReadsService,
  "usableBy" | "bySubject" | "peopleGet" | "peopleSearch"
>;

/**
 * What `ctx.ui.verifyEmbedToken` returns for a valid token: the signed claims, with an org
 * token's `role` replaced by the caller's role at verification time.
 */
export type VerifiedEmbedClaims = EmbedClaims;

/**
 * An extension HTTP route row, one per `permissions.http` declaration (plan task 3.2a). `path` is
 * the full mounted path: `/plugins/<name>/orgs/:orgId<path>` for `member` / `admin`,
 * `/plugins/<name><path>` for `public` / `embed`. `declaration` is the reviewed entry (its own
 * `path` relative to the mount). `handler` is what `ctx.http.registerRouter` bound, undefined
 * while the route is unbound (the dispatch answers 501). `verifyEmbed` is the extension's own
 * `ctx.ui.verifyEmbedToken` (the dispatch checks an `embed` route's token with it).
 */
export type Route = {
  plugin: string;
  method: HttpPermission["method"];
  path: string;
  access: HttpAccess;
  declaration: HttpPermission;
  /** Served by an isolated instance: a caller without an account is rate limited fail-closed. */
  isolated?: boolean;
  handler: RouteHandler | undefined;
  /** A `websocket` route's handler (`{ websocket }` bound by `registerRouter`). */
  socket?: SocketHandler;
  verifyEmbed: (token: string) => Promise<VerifiedEmbedClaims | null>;
};

/** Authorization carried from the kernel's tool decision to the registration gate. */
export interface SilentToolInvocation {
  key: string;
  generation: number;
  isCurrent(generation: number): boolean;
}

/** A tool registered through `ctx.tools.register`. Only the kernel supplies invocation authority. */
export type RegisteredTool = {
  spec: ToolSpec;
  handler: (
    ...args: [...Parameters<ToolHandler>, silent?: SilentToolInvocation]
  ) => ReturnType<ToolHandler>;
  watch?: ToolWatcher;
};

/**
 * A setup check registered through `ctx.setup.check`: `place` and `run` read once from the
 * definition at registration and frozen, so the extension cannot swap them afterwards (a getter
 * on the definition runs once, at registration, never when a check runs).
 */
export type RegisteredSetupCheck = Readonly<{
  place: SetupGuidePlace;
  run: (args: SetupCheckArgs) => Promise<unknown>;
}>;

/** What {@link resolveUiSlots} returns for a manifest. */
export type UiResolution = ReturnType<typeof resolveUiSlots>;

/**
 * The kernel view of a plugin ctx: beyond the plugin contract, the registrations the host uses
 * and the close method.
 */
export type KernelExtensionContext = Omit<ExtensionContext, "net"> & {
  net: KernelExtensionNet;
  /**
   * The kernel side of an isolated listing host (5.1e PR 3a), never part of the SDK ctx: the
   * backend lookup compared inside the backend, the live reads, and the revision's held listing
   * permission. Present with `permissions.deviceAccess.loopbackPorts`.
   */
  loopbackListing?: LoopbackListingSupport;
  scopedSecrets?: ScopedSecrets;
  modelGateway?: ModelGateway;
  pushEgress?: ReturnType<typeof createPushEgress>;
  checkPushPermission?(key: string): Promise<{ signal: AbortSignal; generation: number }>;
  refreshConnectionReport?: (ticket: object) => Promise<void>;
  identityExchangeGrant?(key: string): Promise<AbortSignal>;
  /** Registration ledger for this instance (C17): records each registration and disposes them on teardown. */
  ledger: RegistrationLedger;
  hasEffectQueue(name: string): boolean;
  /**
   * Refuses (`ExtensionPermissionError`, audited) unless `permissions.queue` is declared and
   * served: the isolated tier's `ctx.queue.add` checks it before refusing an unknown queue, as the
   * in-process add does.
   */
  checkQueuePermission(): Promise<void>;
  dispatchEffectQueue(name: string, data: unknown, jobId: string, delayMs?: number): Promise<void>;
  /**
   * Owes a job on one of this extension's own queues through the outbox (the isolated tier's
   * `ctx.queue.add`), under `permissions.queue` alone: the outbox is only how it is implemented.
   */
  oweQueueJob(
    effect: Extract<import("@capybara-hq/plugin-sdk").ExtensionOutboxEffect, { kind: "queue" }>,
    options: import("@capybara-hq/plugin-sdk").DurableEffectOptions,
  ): Promise<void>;
  /**
   * Refuses a staged effect (the isolated tier's transaction-bound `ctx.outbox.add`,
   * `ctx.triggers.emit` or `ctx.inbox.post`) unless the checks of its direct form pass: declared,
   * then served by the revision's grant (no grant: refused).
   */
  admitStagedEffect(effect: ExtensionEffect): Promise<void>;
  /**
   * First step of disposal: stop taking new queue jobs; after `deadline` (epoch ms), stopping
   * queue workers no longer waits for in-flight jobs.
   */
  pauseWorkers(): Promise<void>;
  beginDispose(deadline: number): Promise<void>;
  /**
   * Aborted when this instance begins to be disposed (an upgrade, a replacement or an unload
   * drains it), before the drain. Leased isolated calls follow it (plan task 3.2e): unlike a unary
   * call they would otherwise outlast the drain by minutes.
   */
  readonly draining: AbortSignal;
  /** Wait for in-flight jobs in this instance's queue workers to finish, up to `deadline` (epoch ms). */
  drainQueues(deadline: number): Promise<"drained" | "timeout">;
  /** Abort `ctx.signal` (idempotent). */
  abort(): void;
  routes: Route[];
  provided: Map<import("@capybara-hq/plugin-sdk").ExtensionPointRef, unknown>;
  /** Registered tools in registration order. */
  registeredTools: RegisteredTool[];
  /** Hooks registered through `ctx.hooks.on` (registration order). */
  registeredHooks: RegisteredHook[];
  /** The manifest's `ui` resolved against the slot catalog once per load (UI slots spec §3.2). */
  uiResolution: UiResolution;
  /** Views registered through `ctx.ui.view` by contribution id. */
  uiViews: ReadonlyMap<string, UiRender>;
  /** Action handlers registered through `ctx.ui.action` by contribution id. */
  uiActions: ReadonlyMap<string, UiActionHandler>;
  /** Query handlers registered through `ctx.ui.query`, by component id. */
  uiQueries: ReadonlyMap<string, UiQueryHandler>;
  /** Setup checks registered through `ctx.setup.check`, by id. */
  setupChecks: ReadonlyMap<string, RegisteredSetupCheck>;
  /** Handlers registered through `ctx.deviceAccess.onServiceEvent`, by host service name. */
  serviceEventHandlers: ReadonlyMap<string, ServiceEventHandler>;
  /**
   * Called after setup finishes: afterwards `tools.register`, `ui.view`, `ui.action`, `hooks.on`,
   * and `setup.check` throw.
   */
  sealTools(): void;
  refreshLeaseAfterSetup(): Promise<void>;
  /** Abort signal, seal the ledger and dispose remaining registrations, and close queue connections (idempotent). */
  close(): Promise<void>;
};

/**
 * An extension instance's deployment config (validated): `ctx.config` is a getter that reads it.
 * When a hot field changes the host replaces `value` (C10) and the extension's next read of
 * `ctx.config` sees the new value; a change to a non-hot field reloads the instance (a new ctx).
 */
export class LiveConfig {
  constructor(public value: unknown) {}
}

/** The package identity passed to {@link createExtensionContext}. */
export interface ExtensionIdentity {
  sha256: string | null;
  /** A config-declared extension's revision (no package): its lease is keyed by it. */
  revision?: { version: string; sha512: string } | undefined;
  channelFixture?: ReturnType<
    typeof import("../../extensions/isolation-test-seam.js").channelFixtureFor
  >;
  admission?: AdmissionLeaseState | undefined;
  // biome-ignore lint/suspicious/noExplicitAny: The extension supplies its own schema types.
  db?: Kysely<any>;
  /** The instance runs in the kernel process (default); false for an isolated instance. */
  inProcess?: boolean;
  /**
   * The instance's in-flight tracker (`loadInstance` passes the instance's own): `withdraw`
   * aborts the in-flight calls of the withdrawn registrations through it (plan task 1.5c).
   */
  inflight?: InflightTracker;
}

/** The ctx members that are a plain property when allowed and a denying getter otherwise. */
export type GatedKey =
  | "secrets"
  | "storage"
  | "models"
  | "dialIn"
  | "devices"
  | "deviceAccess"
  | "triggers"
  | "inbox"
  | "agents"
  | "conversations"
  | "people";

export type DispatchMode = "promise" | "sync" | "stream" | "infer";
