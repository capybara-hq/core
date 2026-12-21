import { createHmac } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  Channel,
  DurableEffectOptions,
  ExtensionOutbox,
  ExtensionOutboxEffect,
} from "@capybara-hq/plugin-sdk";
import {
  AGENTS_KEY,
  type AgentsCtx,
  ARK_DISCOVERY_KEY,
  type ArkDiscovery,
  type AvailableHook,
  CHANNEL_EXTENSION_POINT,
  CONNECTOR_EXTENSION_POINT,
  CONTEXT_EXTENSION_POINT,
  CONVERSATION_TARGET_EXTENSION_POINT,
  CONVERSATIONS_KEY,
  type ConversationsCtx,
  CtxReadError,
  DEVICE_ACCESS_KEY_PREFIX,
  DEVICE_ENGINE_KEY_PREFIX,
  DEVICE_HOST_KEY_PREFIX,
  DEVICE_LOOPBACK_PORTS_KEY,
  DEVICE_PROVIDER_EXTENSION_POINT,
  DEVICE_SITE_ACCESS_KEY,
  type DeviceAccessCtx,
  DeviceAccessError,
  type DevicesCtx,
  DIAL_IN_KEY_PREFIX,
  DIRECTORY_EXTENSION_POINT,
  type DialInChannel,
  type EmbedClaims,
  type ExtensionContext,
  type ExtensionManifest,
  type ExtensionModels,
  ExtensionPermissionError,
  type ExtensionPointRef,
  type ExtensionStorage,
  FILE_PREVIEW_EXTENSION_POINT,
  type FilePreviewer,
  type FilePreviewProvider,
  type HookHandler,
  type HttpAccess,
  type HttpPermission,
  IDENTITY_SOURCE_EXTENSION_POINT,
  INBOX_KEY,
  type InboxCtx,
  InboxError,
  type InboxPost,
  identityExchangeKey,
  identityTenantExchangeKey,
  type Logger,
  MODEL_PROVIDER_EXTENSION_POINT_V2,
  type ModelCallOptions,
  type ModelProvider,
  OBJECT_STORE_EXTENSION_POINT,
  type ObjectStore,
  PEOPLE_FIELD_KEY_PREFIX,
  type PeopleCtx,
  POLICY_HOOK_KEY_PREFIX,
  PRIVATE_ENDPOINT_KEY_PREFIX,
  PUSH_PROVIDER_EXTENSION_POINT,
  type PushProvider,
  permissionKeys,
  type RouteHandler,
  resolveUiSlots,
  routeKey,
  SETUP_CHECK_ID_RE,
  SETUP_CHECK_KEY_PREFIX,
  SETUP_GUIDE_PLACES,
  type SetupCheckArgs,
  type SetupCheckDefinition,
  type SetupGuidePlace,
  SILENT_TOOL_KEY_PREFIX,
  type SocketHandler,
  ToolError,
  type ToolHandler,
  type ToolSpec,
  type ToolWatcher,
  TRIGGER_SOURCE_EXTENSION_POINT,
  TRIGGERS_KEY_PREFIX,
  type TriggerCause,
  TriggerError,
  type TriggerEvent,
  type TriggersCtx,
  UI_COMPONENT_KEY_PREFIX,
  UI_VIEW_KEY_PREFIX,
  type UiSlotSpec,
  USAGE_COUNTER_EXTENSION_POINT,
  validateFilePreviewProvider,
  validateToolSpec,
  WEB_FETCH_EXTENSION_POINT,
  WEB_SEARCH_EXTENSION_POINT,
} from "@capybara-hq/plugin-sdk";
import type { Redis } from "ioredis";
import { type Kysely, sql } from "kysely";
import type { TriggerEventsService } from "../automations/events/trigger-events.service.js";
import { brokeredChannel, brokeredChannelCheck } from "../channels/broker.js";
import { conversationTopic } from "../conversations/event-log.js";
import { checkExternalText } from "../conversations/external/external-calls.js";
import type { ExternalConversationsBackend } from "../conversations/external/external-conversations.service.js";
import { mirrorScope } from "../conversations/external/mirror-scope.js";
import { OrderedDrafts } from "../conversations/external/ordered-drafts.js";
import { pluginSchemaName } from "../db/extension-db.js";
import { kernelDb } from "../db/kernel-schema.js";
import type {
  DeviceAccessCaller,
  DeviceAccessService,
  LoopbackListingKey,
} from "../device-access/device-access.service.js";
import type { ServiceEventHandler, ServiceEventsBackend } from "../device-access/service-events.js";
import { type DialInAccess, expectedConnection } from "../dial-in/access.js";
import { isolatedConnections } from "../dial-in/isolated-connections.js";
import { ApiError } from "../errors.js";
import { arkDiscovery } from "../extensions/ark-discovery.js";
import { enabledExtensionsQuery } from "../extensions/enabled.js";
import { checkHookRegistration, type RegisteredHook } from "../extensions/hooks.js";
import { InflightTracker } from "../extensions/inflight.js";
import { assertIsolatedToolSchema } from "../extensions/isolated/admission.js";
import { inheritIsolatedPoint } from "../extensions/isolated/cold-start.js";
import { createModelGateway, type ModelGateway } from "../extensions/isolated/model-gateway.js";
import { PushBroker } from "../extensions/isolated/push-broker.js";
import { RegistrationLedger } from "../extensions/ledger.js";
import { fieldLevels, platformField } from "../extensions/org-levels.js";
import { platformAllowsCapability } from "../extensions/platform-capability-policy.js";
import type {
  AdmissionLeaseState,
  LeaseOptions,
  LeaseRefusal,
  PermissionLease,
} from "../extensions/revocation-leases.js";
import { audit } from "../identity/audit.js";
import type { InboxItemsService } from "../inbox/inbox-items.service.js";
import { appendEffect } from "../infra/database/extension-handoff.js";
import { currentScope, withOrgScope } from "../infra/database/org-scope.js";
import type { LockService } from "../infra/lock/lock.service.js";
import { type LinkedSignal, linkSignals } from "../linked-signal.js";
import type { ModelEmbeddings } from "../models/embeddings.js";
import type { ModelImages } from "../models/images.js";
import {
  bindPlatformRoute,
  modelRoute,
  type PlatformBoundFetch,
  type PlatformTransport,
  platformHiddenPaths,
  platformOrigin,
  platformRoute,
} from "../net/platform-routes.js";
import { can, type OrgRole } from "../orgs/roles.js";
import type { PluginReadsService } from "../plugin-reads/plugin-reads.service.js";
import { hiddenConfigPaths, withoutPaths } from "../push/credential-mask.js";
import { inProcessBrokeredPush } from "../push/in-process-brokered.js";
import type { HookRunner } from "../runtime/hook-calls.js";
import type { DeviceReports } from "../sandbox/device-reports.js";
import type { ShareLiveness } from "../shares/liveness.js";
import { PrefixedStorage } from "../storage/storage.service.js";
import { EMBED_TICKET_TTL_SECONDS, type EmbedTickets } from "../ui/embed-tickets.js";
import {
  canUseSlot,
  orgUiTopic,
  PLATFORM_UI_TOPIC,
  PluginUiRegistration,
  type UiActionHandler,
  type UiBusMessage,
  type UiQueryHandler,
  type UiRender,
} from "../ui/registry.js";
import {
  currentRouteDeadline,
  currentRouteSignal,
  currentViewer,
  type ViewerSnapshot,
} from "../ui/viewer-binding.js";
import { type BusSubscriber, createBus } from "./bus.js";
import { checkDeviceProvider, LEGACY_DEVICE_PROVIDER_ERROR } from "./device-provider-check.js";
import {
  assertEffectKey,
  type ExtensionEffect,
  type ExtensionEffects,
} from "./durable-effects.service.js";
import { guardDb } from "./guard-db.js";
import { createKv } from "./kv.js";
import { createLock } from "./lock.js";
import {
  createExtensionNet,
  createPushEgress,
  type ExtensionNetServices,
  type KernelExtensionNet,
  unavailableUpgrades,
} from "./net.js";
import { checkObjectStoreProvider } from "./object-store-check.js";
import { createPeopleContext } from "./people.js";
import { createQueue } from "./queue.js";
import { createScopedSecrets, createSecrets, type Keyring, type ScopedSecrets } from "./secrets.js";

export { pluginSchemaName };

/** 内核提供给插件宿主的共享依赖。 */
export interface KernelDeps {
  // biome-ignore lint/suspicious/noExplicitAny: 内核不持有表结构类型
  db: Kysely<any>;
  dbUrl: string;
  /** PG 建立连接的超时（迁移器的独立连接使用）。 */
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
  ): Promise<import("../extensions/effective-config.js").EffectiveConfig>;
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
  /** 内核 logger（`debug` 可选：插件 Logger 没有它，测试可不给）。 */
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

/**
 * The revision's `ctx.deviceAccess` for one brokered route invocation (5.1e PR 3b), host-only
 * (#2275 F5): kept off the ctx object an extension receives, so an in-process extension cannot
 * pass a viewer of its own. Present with `permissions.deviceAccess`.
 */
const routeDeviceAccess = new WeakMap<object, (route: DeviceAccessRoute) => DeviceAccessCtx>();

/** Registers a ctx's route device access (the ctx builder; a broker unit test's fake ctx). */
export function setRouteDeviceAccess(
  ctx: object,
  access: (route: DeviceAccessRoute) => DeviceAccessCtx,
): void {
  routeDeviceAccess.set(ctx, access);
}

/** The host's route device access of a ctx built by {@link createExtensionContext}. */
export function routeDeviceAccessOf(
  ctx: object,
): ((route: DeviceAccessRoute) => DeviceAccessCtx) | undefined {
  return routeDeviceAccess.get(ctx);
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

/**
 * Whether a function is reachable in `v`: itself, or a value of a plain object or array in it
 * (cycles bounded; deeper than the scan goes counts as reachable). Class instances count only
 * when a contract names them. Not cached: an object may gain a function later.
 */
function reachesCallable(v: unknown, depth = 0, seen = new Set<unknown>()): boolean {
  if (typeof v === "function") return true;
  if (typeof v !== "object" || v === null || seen.has(v)) return false;
  // too deep to scan: wrapped rather than let through
  if (depth > 4) return true;
  const proto = Object.getPrototypeOf(v);
  if (!Array.isArray(v) && proto !== Object.prototype && proto !== null) return false;
  seen.add(v);
  for (const key of Reflect.ownKeys(v)) {
    const d = Object.getOwnPropertyDescriptor(v, key);
    if (d?.get !== undefined || d?.set !== undefined) return true;
    if (d && reachesCallable(d.value, depth + 1, seen)) return true;
  }
  return false;
}

/**
 * Members a provider contract defines as objects of methods: wrapped by the dispatch gate even
 * when they are class instances (plain nested objects are wrapped anyway).
 */
const PROVIDER_OBJECT_MEMBERS: Readonly<Record<string, readonly PropertyKey[]>> = {
  [DEVICE_PROVIDER_EXTENSION_POINT]: ["dialIn"],
  [CHANNEL_EXTENSION_POINT]: ["webhook"],
  // an array: each previewer (render gets the file's bytes)
  [FILE_PREVIEW_EXTENSION_POINT]: ["previewers"],
  // the brokered implementation the kernel calls for an in-process revision too
  [PUSH_PROVIDER_EXTENSION_POINT]: ["brokered"],
};

/** SDK provider methods whose callers consume the result synchronously. */
const SYNC_PROVIDER_METHODS: Readonly<Record<string, readonly PropertyKey[]>> = {
  [TRIGGER_SOURCE_EXTENSION_POINT]: ["events"],
  [PUSH_PROVIDER_EXTENSION_POINT]: ["apps"],
  [WEB_FETCH_EXTENSION_POINT]: ["configured"],
};

/** The provider contracts defined by the SDK. Other points have extension-defined contracts. */
const SDK_PROVIDER_POINTS = new Set<string>([
  CHANNEL_EXTENSION_POINT,
  CONNECTOR_EXTENSION_POINT,
  CONTEXT_EXTENSION_POINT,
  CONVERSATION_TARGET_EXTENSION_POINT,
  DEVICE_PROVIDER_EXTENSION_POINT,
  DIRECTORY_EXTENSION_POINT,
  FILE_PREVIEW_EXTENSION_POINT,
  IDENTITY_SOURCE_EXTENSION_POINT,
  MODEL_PROVIDER_EXTENSION_POINT_V2,
  OBJECT_STORE_EXTENSION_POINT,
  PUSH_PROVIDER_EXTENSION_POINT,
  TRIGGER_SOURCE_EXTENSION_POINT,
  WEB_FETCH_EXTENSION_POINT,
  WEB_SEARCH_EXTENSION_POINT,
]);

type DispatchMode = "promise" | "sync" | "stream" | "infer";

/** How the manifest declares a permission key, for an error the author can act on. */
function declarationOf(key: string): string {
  if (key.startsWith(PEOPLE_FIELD_KEY_PREFIX)) {
    return `people.fields "${key.slice(PEOPLE_FIELD_KEY_PREFIX.length)}"`;
  }
  if (key.startsWith(DEVICE_HOST_KEY_PREFIX)) {
    return `deviceAccess.hostServices "${key.slice(DEVICE_HOST_KEY_PREFIX.length)}"`;
  }
  if (key.startsWith(DEVICE_ACCESS_KEY_PREFIX)) {
    return `deviceAccess.services "${key.slice(DEVICE_ACCESS_KEY_PREFIX.length)}"`;
  }
  if (key === DEVICE_LOOPBACK_PORTS_KEY) return "deviceAccess.loopbackPorts";
  if (key === DEVICE_SITE_ACCESS_KEY) return "deviceAccess.siteAccess";
  if (key.startsWith(TRIGGERS_KEY_PREFIX)) {
    return `triggers.emit "${key.slice(TRIGGERS_KEY_PREFIX.length)}"`;
  }
  if (key.startsWith(POLICY_HOOK_KEY_PREFIX)) {
    return `policyHooks "${key.slice(POLICY_HOOK_KEY_PREFIX.length)}"`;
  }
  if (key.startsWith(DIAL_IN_KEY_PREFIX)) {
    return `dialIn.protocol "${key.slice(DIAL_IN_KEY_PREFIX.length)}"`;
  }
  // permissions.models:<purpose> (<kind>)
  const model = /^permissions\.models:(.+) \(([a-z_]+)\)$/.exec(key);
  if (model) return `models { purpose: "${model[1]}", kind: "${model[2]}" }`;
  // permissions.http[.<access>]:<METHOD> <path>
  const http = /^permissions\.http(?:\.([a-z]+))?:(\S+) (.+)$/.exec(key);
  if (http) {
    const [, access, method, path] = http;
    return `http { method: "${method}", path: "${path}"${access ? `, access: "${access}"` : ""} }`;
  }
  const bare = key.startsWith("permissions.") ? key.slice("permissions.".length) : key;
  const colon = bare.indexOf(":");
  return colon < 0 ? `"${bare}"` : `${bare.slice(0, colon)} "${bare.slice(colon + 1)}"`;
}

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
 * A plain-data copy of an emitted event, taken once at the ctx boundary (check-then-use): every
 * own enumerable field is read once (a getter cannot change a value after it was validated),
 * prototypes and accessors are dropped. `cause.call` keeps its original reference, since the
 * pipeline's call scope is a symbol-keyed field and the context holds an `AbortSignal`, neither of
 * which a clone keeps; only its scope is read. Data that cannot be cloned is `invalid_event`.
 */
export function snapshotTriggerEvent(event: TriggerEvent): TriggerEvent {
  if (typeof event !== "object" || event === null || Array.isArray(event))
    throw new TriggerError("invalid_event", "the event must be an object");
  try {
    const { cause, ...rest } = event;
    const snap = structuredClone(rest) as TriggerEvent;
    if (cause === undefined) return snap;
    if (typeof cause !== "object" || cause === null) {
      snap.cause = cause;
      return snap;
    }
    const plain: Record<string, unknown> = { ...cause };
    if ("call" in plain) {
      const { call, ...others } = plain;
      snap.cause = { ...structuredClone(others), call } as TriggerCause;
    } else {
      snap.cause = structuredClone(plain) as TriggerCause;
    }
    return snap;
  } catch (err) {
    throw new TriggerError("invalid_event", "the event must be plain data", { cause: err });
  }
}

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

/**
 * Queries the names of the extensions enabled in the organization (org config rows plus the
 * required bootstrap plugins, see `extensions/enabled.ts`), not cached.
 */
// biome-ignore lint/suspicious/noExplicitAny: 内核不持有表结构类型
export async function queryEnabledPlugins(db: Kysely<any>, orgId: string): Promise<Set<string>> {
  const rows = await enabledExtensionsQuery(kernelDb(db), orgId).execute();
  return new Set(rows.map((r) => r.plugin));
}

// The signed expiry identifies the issue second. A token and a cutoff in the same second
// compare equal because the token cannot distinguish which happened first.
const embedCutoffSecond = sql<Date>`date_trunc('second', accounts.credentials_not_before)`;

/**
 * One query for a person's live org role on behalf of an extension: the extension enabled in the
 * org, the org not deleted, the account active and still a member; returns the role now, or
 * undefined when any of that fails. An embed token's verification and the `member` / `admin`
 * route check (extensions/routes/auth.ts) both use it.
 */
export async function currentOrgRole(
  db: KernelDeps["db"],
  plugin: string,
  orgId: string,
  accountId: string,
  embedIssuedAt?: Date,
): Promise<OrgRole | undefined> {
  let query = kernelDb(db)
    .selectFrom("memberships")
    .innerJoin("orgs", "orgs.id", "memberships.org_id")
    .innerJoin("accounts", "accounts.id", "memberships.account_id")
    .innerJoin(enabledExtensionsQuery(kernelDb(db), orgId).as("en"), (j) =>
      j.on("en.plugin", "=", plugin),
    )
    .select("memberships.role")
    .where("memberships.org_id", "=", orgId)
    .where("memberships.account_id", "=", accountId)
    .where("orgs.deleted_at", "is", null)
    .where("accounts.status", "=", "active");
  if (embedIssuedAt !== undefined) {
    query = query.where((eb) =>
      eb.or([
        eb("accounts.credentials_not_before", "is", null),
        eb(embedCutoffSecond, "<=", embedIssuedAt),
      ]),
    );
  }
  const row = await query.executeTakeFirst();
  return row?.role;
}

/**
 * Whether the account is, right now, an active super admin (one query): what a platform embed
 * token and the platform refresh stream re-check.
 */
export async function currentPlatformAccount(
  db: KernelDeps["db"],
  accountId: string,
  embedIssuedAt?: Date,
): Promise<boolean> {
  let query = kernelDb(db)
    .selectFrom("accounts")
    .select("accounts.id")
    .where("accounts.id", "=", accountId)
    .where("accounts.status", "=", "active")
    .where("accounts.is_super_admin", "=", true);
  if (embedIssuedAt !== undefined) {
    query = query.where((eb) =>
      eb.or([
        eb("accounts.credentials_not_before", "is", null),
        eb(embedCutoffSecond, "<=", embedIssuedAt),
      ]),
    );
  }
  const row = await query.executeTakeFirst();
  return row !== undefined;
}

/**
 * An invalidation target must be in a live org where the extension is enabled. A supplied
 * conversation must be live and belong to that same org.
 */
async function invalidateTargetOk(
  db: KernelDeps["db"],
  plugin: string,
  orgId: string,
  conversationId: string | undefined,
): Promise<boolean> {
  const k = kernelDb(db);
  let target = k
    .selectFrom("orgs")
    .innerJoin(enabledExtensionsQuery(k, orgId).as("en"), (join) =>
      join.on("en.plugin", "=", plugin),
    )
    .select("orgs.id")
    .where("orgs.id", "=", orgId)
    .where("orgs.deleted_at", "is", null);
  if (conversationId !== undefined) {
    target = target.where((eb) =>
      eb.exists(
        eb
          .selectFrom("conversations")
          .select("conversations.id")
          .where("conversations.id", "=", conversationId)
          .where("conversations.org_id", "=", orgId)
          .where("conversations.deleted_at", "is", null),
      ),
    );
  }
  return (await target.executeTakeFirst()) !== undefined;
}

/** 越权审计去重键的 TTL：同一插件同一项在此期间只记一次。 */
const DENIAL_DEDUPE_TTL_SECONDS = 30 * 24 * 3600;

/**
 * Records one `extension.permission_denied` audit, deduplicated per (extension, item) through a
 * Redis marker set unless present (`LockService.lease`; once across replicas). When the audit write fails, the dedup key is removed (the next
 * violation tries again) and a warning is logged; nothing is thrown to the extension (it already got
 * an ExtensionPermissionError).
 */
async function recordDenial(deps: KernelDeps, plugin: string, item: string): Promise<void> {
  const key = `capk:plugin-permission-denied:${plugin}:${item}`;
  try {
    if (!(await deps.locks.lease(key, "1", DENIAL_DEDUPE_TTL_SECONDS * 1000))) return;
    try {
      await audit(kernelDb(deps.db), {
        action: "extension.permission_denied",
        target: plugin,
        detail: { plugin, item },
      });
    } catch (e) {
      await deps.redis.del(key).catch(() => {});
      throw e;
    }
  } catch (e) {
    deps.log.warn("plugin permission denial audit failed", { plugin, item, err: e });
  }
}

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
  /** 本实例的登记账（C17）：每次登记记一笔，撤销时逐项撤销。 */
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
    effect: Extract<ExtensionOutboxEffect, { kind: "queue" }>,
    options: DurableEffectOptions,
  ): Promise<void>;
  /**
   * Refuses a staged effect (the isolated tier's transaction-bound `ctx.outbox.add`,
   * `ctx.triggers.emit` or `ctx.inbox.post`) unless the checks of its direct form pass: declared,
   * then served by the revision's grant (no grant: refused).
   */
  admitStagedEffect(effect: ExtensionEffect): Promise<void>;
  /**
   * 撤销第一步：停止取新的队列任务；`deadline`（epoch 毫秒）之后撤销队列 worker 时不再等进行中的任务。
   */
  pauseWorkers(): Promise<void>;
  beginDispose(deadline: number): Promise<void>;
  /**
   * Aborted when this instance begins to be disposed (an upgrade, a replacement or an unload
   * drains it), before the drain. Leased isolated calls follow it (plan task 3.2e): unlike a unary
   * call they would otherwise outlast the drain by minutes.
   */
  readonly draining: AbortSignal;
  /** 等本实例队列 worker 进行中的任务结束，最多等到 `deadline`（epoch 毫秒）。 */
  drainQueues(deadline: number): Promise<"drained" | "timeout">;
  /** 中止 `ctx.signal`（幂等）。 */
  abort(): void;
  routes: Route[];
  provided: Map<ExtensionPointRef, unknown>;
  /** 已注册的工具（按注册顺序）。 */
  registeredTools: RegisteredTool[];
  /** Hooks registered through `ctx.hooks.on` (registration order). */
  registeredHooks: RegisteredHook[];
  /** The manifest's `ui` resolved against the slot catalog once per load (UI slots spec §3.2). */
  uiResolution: UiResolution;
  /** 经 `ctx.ui.view` 注册的视图（按贡献 id）。 */
  uiViews: ReadonlyMap<string, UiRender>;
  /** 经 `ctx.ui.action` 注册的动作处理函数（按贡献 id）。 */
  uiActions: ReadonlyMap<string, UiActionHandler>;
  /** Query handlers registered through `ctx.ui.query`, by component id. */
  uiQueries: ReadonlyMap<string, UiQueryHandler>;
  /** Setup checks registered through `ctx.setup.check`, by id. */
  setupChecks: ReadonlyMap<string, RegisteredSetupCheck>;
  /** Handlers registered through `ctx.deviceAccess.onServiceEvent`, by host service name. */
  serviceEventHandlers: ReadonlyMap<string, ServiceEventHandler>;
  /**
   * setup 结束后调用：此后 `tools.register`、`ui.view`、`ui.action`、`hooks.on`、`setup.check` 抛错。
   */
  sealTools(): void;
  refreshLeaseAfterSetup(): Promise<void>;
  /** 中止 signal、封账并逐项撤销仍在账上的登记、关闭队列连接（幂等）。 */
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

/** The ctx members that are a plain property when allowed and a denying getter otherwise. */
type GatedKey =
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

/**
 * Builds the namespaced ctx for one extension from its permission manifest, and returns its
 * registered routes, provided extension points and a close function.
 * `deploymentConfig` may be a {@link LiveConfig} (shared by the instance, replaceable in place);
 * otherwise a fixed value is wrapped.
 * - Nothing is granted implicitly (#1519). `kv`, `lock`, `bus`, `queue` (and `outbox`) serve only
 *   while the lease serves `permissions.<name>`, a key the grant holds only when the manifest
 *   declares it, and one a revocation can withdraw. `queue.define` and `oweQueueJob` also check
 *   the flag itself. An undeclared use throws the actionable `ExtensionPermissionError`.
 *   `provide` only for a point in `provides`, every way in gated on `provides:<ref>`. `db` is
 *   the extension's own `plugin_<name>` schema, its tables only from reviewed migrations.
 *   `config` is the validated deployment config, its fields recorded in the approval. `log` is
 *   always present, and so is `net` (through `deps.net`, see `ctx/net.ts`), whose private
 *   endpoint aliases need their declaration and grant;
 * - `secrets` with a declared write, reference or raw-read capability, `storage` with `permissions.storage`, `models`
 *   only with `permissions.models` (`embed` only its `embedding` purposes, `generateImage` only its
 *   `image_generation` ones, through `deps.models`); `dialIn` only with `permissions.dialIn`, each
 *   call only for a device whose provider is this extension and that it serves in the device's org
 *   (through `deps.dialIn`; another device throws `ExtensionPermissionError`); `devices` only for
 *   an extension that provides `device-provider@2`, `reportChanged` only for a live device bound to
 *   this extension (through `deps.devices`; another device throws `ExtensionPermissionError`);
 *   `triggers` only with `permissions.triggers`, each emit only of a declared event type, stored
 *   in the event's org scope, and `causeOf` handles bound to this extension (through
 *   `deps.triggers`); `inbox` only with `permissions.inbox`,
 *   posting and resolving only as this extension, in the item's org scope (through `deps.inbox`);
 *   `http.route`
 *   only the method + path declared in `permissions.http` (the record carries the declared access and
 *   its mount, see {@link Route}); `tools.register` only names declared in
 *   `permissions.tools`; `ui.view` / `ui.action` only ids declared in `permissions.ui.views` or
 *   `permissions.ui.components` (a component's server view; during setup only); `setup.check` only
 *   ids declared in `permissions.setupChecks` (during setup only, `place` and `run` read once and
 *   frozen); `ui.invalidate` sends a refresh over the kernel bus (namespace `kernel`), across
 *   replicas; `ui.verifyEmbedToken` checks an embed token the kernel signed: `claims.plugin` must be
 *   this extension, the extension still enabled in that org and the caller still an active member of
 *   the org (org not deleted); returns the current role;
 * - `hooks.on` only during setup, only mount points declared in `permissions.hooks` and available
 *   (`HOOKS_AVAILABLE`), `policy` only on `POLICY_HOOKS` declared in `permissions.policyHooks`; kept on the ctx (`registeredHooks`, read by
 *   the host's `HookRegistry` from active instances only) and recorded in the ledger.
 * An undeclared access throws `ExtensionPermissionError` and audits `extension.permission_denied`
 * (once per extension and item).
 */
export function createExtensionContext(
  deps: KernelDeps,
  manifest: ExtensionManifest,
  deploymentConfig: unknown,
  objectStore: () => ObjectStore | undefined = () => undefined,
  /** The package this instance was loaded from (null: not from an install record). */
  identity: {
    sha256: string | null;
    /** A config-declared extension's revision (no package): its lease is keyed by it. */
    revision?: { version: string; sha512: string } | undefined;
    channelFixture?: ReturnType<
      typeof import("../extensions/isolation-test-seam.js").channelFixtureFor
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
  } = { sha256: null },
): KernelExtensionContext {
  const name = manifest.name;
  const inflight = identity.inflight ?? new InflightTracker(name);
  const live =
    deploymentConfig instanceof LiveConfig ? deploymentConfig : new LiveConfig(deploymentConfig);
  // An in-process push provider with reviewed push endpoints never reads their credentials: the
  // kernel's push broker does (decided from the manifest, so from the first read in setup)
  const hiddenPaths = hiddenConfigPaths(manifest, identity.inProcess !== false);
  const route = platformRoute(name, manifest.permissions ?? {});
  hiddenPaths.push(...platformHiddenPaths(name, manifest.permissions));
  let shown: { source: unknown; view: unknown } | undefined;
  /** The deployment config as the extension sees it (a copy without hidden paths, per value). */
  const extensionConfig = (): unknown => {
    if (hiddenPaths.length === 0) return live.value;
    if (shown === undefined || shown.source !== live.value) {
      shown = { source: live.value, view: withoutPaths(live.value, hiddenPaths) };
    }
    return shown.view;
  };
  const routes: Route[] = [];
  const provided = new Map<ExtensionPointRef, unknown>();
  const registeredTools: RegisteredTool[] = [];
  let toolsSealed = false;
  /** Admits queue jobs once the lease exists (it is opened below). */
  let admitJob: (() => boolean | Promise<boolean>) | undefined;
  const queue = createQueue(deps.redisUrl, name, {
    runWorkers: deps.runWorkers,
    log: deps.log,
    ...(deps.startWorker !== undefined && { startWorker: deps.startWorker }),
    admit: () => admitJob?.() ?? true,
  });
  const bus = createBus(deps.redis, deps.busSubscriber, name, deps.log);
  // UI refreshes go to the kernel namespace (conversation topic conv.<id>, org topic
  // org-ui.<orgId>), not the plugin's own namespace
  const kernelBus = createBus(deps.redis, deps.busSubscriber, "kernel", deps.log);
  const ledger = new RegistrationLedger(name);
  const serviceEventHandlers = new Map<string, ServiceEventHandler>();
  const lifecycle = new AbortController();
  /** When queue workers stop draining on dispose (epoch ms); undefined: wait (shutdown). */
  let drainDeadline: number | undefined;
  /** Set once this instance begins to be disposed (an upgrade or unload drains it). */
  let disposing = false;
  const draining = new AbortController();
  const lock = createLock(deps.locks, name);
  const tag = (fields?: Record<string, unknown>) => ({ ...fields, plugin: name });
  let closing: Promise<void> | undefined;
  const perms = manifest.permissions ?? {};
  const netKeys = perms.net && new Set(permissionKeys({ permissions: { net: perms.net } }));
  const privateEndpointDeclared = (alias: string): boolean =>
    netKeys?.has(`${PRIVATE_ENDPOINT_KEY_PREFIX}${alias}`) === true;
  /** Denial audits being written (close waits for them, so none outlives the ctx). */
  const audits = new Set<Promise<void>>();
  const auditDenial = (item: string): void => {
    const p = recordDenial(deps, name, item).finally(() => audits.delete(p));
    audits.add(p);
  };
  const deny = (item: string): never => {
    auditDenial(item);
    throw new ExtensionPermissionError(name, item);
  };
  // Revocation (plan task 1.3e, enforced from 1.5a): the lease of this instance's revision grant.
  // A capability key the grant no longer serves is refused (ExtensionPermissionError, audited like
  // any denial) and the handles opened under it are aborted; unaffected keys keep serving.
  const lease = deps.leases?.open({
    plugin: name,
    sha256: identity.sha256,
    revision: identity.revision,
    admission: identity.admission,
    inProcess: identity.inProcess ?? true,
  });
  /**
   * Refuses `key` with what the extension's author can act on: declare it in the manifest (the
   * grant never had it), ask the super admin (the platform revoked it), or retry (the grant could
   * not be confirmed now). Audited like any denial.
   */
  const refuse = (
    key: string,
    what = key,
    why: LeaseRefusal = lease?.refusalOf(key) ?? "unconfirmed",
  ): never => {
    const message =
      why === "undeclared"
        ? `extension ${name}: not allowed; declare ${declarationOf(what)} in the permissions of the extension manifest, then republish and review it`
        : why === "revoked"
          ? `extension ${name}: the platform revoked ${what} for this revision; ask the super admin to restore it`
          : `extension ${name}: ${what} cannot be confirmed right now (the revision's grant could not be read); retry later`;
    const item = why === "undeclared" ? what : `${why} ${what}`;
    auditDenial(item);
    throw new ExtensionPermissionError(name, what, message);
  };
  const revoked = async (key: string): Promise<void> => {
    if (lease && !(await lease.check(key))) refuse(key);
  };
  /** Refused only when every one of `keys` is refused (a call that may use any of them). */
  const revokedAll = async (keys: readonly string[], item: string): Promise<void> => {
    if (!lease || keys.length === 0) return;
    for (const key of keys) if (await lease.check(key)) return;
    refuse(keys[0] as string, item);
  };
  /**
   * Whether a registration may be dispatched now: every one of its keys is confirmed served. The
   * withdrawal on a revocation is the fast path; this check fails closed while the grant cannot
   * be confirmed (a read failure or an epoch outage), which never withdraws anything.
   */
  const dispatchable = async (keys: readonly string[]): Promise<boolean> => {
    if (!lease) return true;
    for (const key of keys) if (!(await lease.check(key))) return false;
    return true;
  };
  // a queue job runs only while the lease serves permissions.queue (refused: retried later
  // without spending an attempt, ctx/queue.ts)
  admitJob = () => dispatchable(["permissions.queue"]);
  /**
   * A dispatch refused by the lease: the kernel's call into the extension, not an extension's
   * misuse, so nothing is audited.
   */
  const refuseDispatch = (key: string): never => {
    const why = lease?.refusalOf(key) ?? "unconfirmed";
    throw new ExtensionPermissionError(
      name,
      key,
      why === "unconfirmed"
        ? `extension ${name}: ${key} cannot be confirmed right now (the revision's grant could not be read); retry later`
        : `extension ${name}: ${key} is not served by this revision's grant`,
    );
  };
  /**
   * Dispatch according to the contract, independently of how a plugin implements its method.
   * Promise and stream calls await confirmation. Synchronous calls use a recent confirmation
   * while the grant read is pending.
   */
  // biome-ignore lint/suspicious/noExplicitAny: wraps any extension callback, keeping its type
  const gate = <F extends (...args: any[]) => any>(
    fn: F,
    key: string,
    mode: DispatchMode = "promise",
    refused: (key: string) => ReturnType<F> = refuseDispatch,
  ): F => {
    const l = lease;
    if (!l) return fn;
    const infer = mode === "infer";
    if (infer) {
      const kind = fn.constructor?.name;
      mode =
        kind === "AsyncFunction"
          ? "promise"
          : kind === "AsyncGeneratorFunction"
            ? "stream"
            : "sync";
    }
    if (mode === "stream") {
      return async function* (this: unknown, ...args: Parameters<F>) {
        if (!(await l.check(key)) || l.closed) return refused(key);
        yield* fn.apply(this, args);
      } as F;
    }
    if (mode === "sync") {
      let returnsPromise = false;
      return function (this: unknown, ...args: Parameters<F>): ReturnType<F> {
        const answer = l.check(key);
        const allowed =
          typeof answer === "boolean" ? answer : l.recentlyConfirmed() && l.wouldAllow(key);
        if (!allowed) {
          if (!returnsPromise) return refused(key);
          return Promise.resolve().then(() => refused(key)) as ReturnType<F>;
        }
        const result = fn.apply(this, args);
        if (infer && typeof (result as { then?: unknown } | null)?.then === "function") {
          returnsPromise = true;
        }
        return result;
      } as F;
    }
    return async function (this: unknown, ...args: Parameters<F>) {
      const answer = l.check(key);
      if (!(typeof answer === "boolean" ? answer : await answer) || l.closed) return refused(key);
      return fn.apply(this, args);
    } as F;
  };
  /**
   * A provided implementation whose every way in passes the gate of `provides:<ref>`: a new object
   * over the original with
   * - its methods (own and inherited) wrapped and called on the original;
   * - its accessors (own and inherited) bound to the original, so `#private` fields and setters
   *   work, a function a getter returns wrapped too;
   * - its data members read live from the original (a plain nested object, such as a device
   *   provider's `dialIn` or `background`, wrapped the same way) and written to it.
   * A frozen or class implementation keeps working; a member that is neither a function nor a
   * plain object is returned as is (it is data, not a way into the extension).
   */
  const gateProvider = <T>(
    impl: T,
    ref: string,
    made = new WeakMap<object, unknown>(),
    memberPath?: string,
  ): T => {
    if (!lease || typeof impl !== "object" || impl === null) return impl;
    const target = impl as Record<PropertyKey, unknown>;
    const done = made.get(target);
    if (done !== undefined) return done as T;
    const key = `provides:${ref}`;
    const shell = Object.create(target) as Record<PropertyKey, unknown>;
    made.set(target, shell);
    if (memberPath === `${DEVICE_PROVIDER_EXTENSION_POINT}.dialIn`) {
      const bind = isolatedConnections.get(impl);
      if (bind)
        isolatedConnections.set(shell, async (socket) => {
          const connection = await bind(socket);
          return {
            ...connection,
            handler: gateProvider(connection.handler, ref, new WeakMap(), memberPath),
          };
        });
    }
    const isPlain = (v: unknown): v is object => {
      if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
      const proto = Object.getPrototypeOf(v);
      return proto === Object.prototype || proto === null;
    };
    // the members a contract defines as objects of methods, wrapped whatever their class
    const members = memberPath === undefined ? (PROVIDER_OBJECT_MEMBERS[ref] ?? []) : [];
    const syncMethods = SYNC_PROVIDER_METHODS[memberPath ?? ref];
    const sdkPoint = SDK_PROVIDER_POINTS.has(ref);
    const bound = new Map<
      DispatchMode,
      WeakMap<object, WeakMap<object, (...args: unknown[]) => unknown>>
    >();
    const wrap = (v: unknown, self: object, prop?: PropertyKey): unknown => {
      if (typeof v === "function") {
        // Only the reporting method has a standard async contract on a counter provider.
        const counterRead =
          memberPath === undefined &&
          ref === USAGE_COUNTER_EXTENSION_POINT &&
          prop === "readUsageCounters";
        let mode: DispatchMode = sdkPoint || counterRead ? "promise" : "infer";
        if (
          memberPath === undefined &&
          prop === "stream" &&
          ref === MODEL_PROVIDER_EXTENSION_POINT_V2
        ) {
          mode = "stream";
        } else if (prop !== undefined && syncMethods?.includes(prop)) {
          mode = "sync";
        }
        let receivers = bound.get(mode);
        if (!receivers) {
          receivers = new WeakMap();
          bound.set(mode, receivers);
        }
        let byFn = receivers.get(self);
        if (!byFn) {
          byFn = new WeakMap();
          receivers.set(self, byFn);
        }
        const known = byFn.get(v);
        if (known) return known;
        const gated = gate(v as (...args: unknown[]) => unknown, key, mode);
        const wrapped = (...args: unknown[]) => gated.apply(self, args);
        byFn.set(v, wrapped);
        return wrapped;
      }
      const member = prop !== undefined && members.includes(prop);
      // pure data (no function reachable in it) is no way into the extension: returned as is, so
      // the kernel reads and changes the original
      if (!member && !reachesCallable(v)) return v;
      // an array: each element wrapped when read (a contract member's elements whatever their
      // class)
      if (Array.isArray(v)) {
        const element = (e: unknown): unknown =>
          typeof e === "function" ||
          isPlain(e) ||
          Array.isArray(e) ||
          (member && typeof e === "object" && e !== null)
            ? wrap(e, v, member && typeof e === "object" ? prop : undefined)
            : e;
        // a frozen array cannot change: a wrapped copy; any other one is read through a proxy
        // over the original, so a change the kernel makes to it reaches the provider
        if (Object.isFrozen(v)) return v.map(element);
        const known = made.get(v);
        if (known !== undefined) return known;
        const proxy = new Proxy(v, {
          get(array, p, receiver) {
            const value = Reflect.get(array, p, receiver);
            if (typeof p === "symbol" || !/^\d+$/.test(p)) return value;
            const d = Object.getOwnPropertyDescriptor(array, p);
            // an element the proxy must report as is (a non-configurable, read-only one)
            if (d && d.configurable === false && d.writable === false) return value;
            return element(value);
          },
        });
        made.set(v, proxy);
        return proxy;
      }
      const object = typeof v === "object" && v !== null;
      return isPlain(v) || (object && member)
        ? gateProvider(v, ref, made, `${memberPath ?? ref}.${String(prop)}`)
        : v;
    };
    const seen = new Set<PropertyKey>();
    for (let o: object | null = target; o !== null && o !== Object.prototype; ) {
      for (const prop of Reflect.ownKeys(o)) {
        if (prop === "constructor" || seen.has(prop)) continue;
        seen.add(prop);
        const d = Object.getOwnPropertyDescriptor(o, prop);
        if (!d) continue;
        const enumerable = d.enumerable === true;
        if (typeof d.value === "function") {
          // like an ordinary method: a proxy over the provider (the kernel wraps some) may
          // return its own value for it
          Object.defineProperty(shell, prop, {
            value: wrap(d.value, target, prop),
            enumerable,
            writable: true,
            configurable: true,
          });
          continue;
        }
        const { get, set } = d;
        Object.defineProperty(shell, prop, {
          get:
            get !== undefined || set !== undefined
              ? () => wrap(get?.call(target), target, prop)
              : () => wrap(target[prop], target, prop),
          set:
            get !== undefined || set !== undefined
              ? (v: unknown) => set?.call(target, v)
              : (v: unknown) => {
                  target[prop] = v;
                },
          enumerable,
          configurable: true,
        });
      }
      o = Object.getPrototypeOf(o);
    }
    return shell as T;
  };
  /** The key a UI view or action id is declared under (a component's server view, or a view). */
  const uiViewKey = (id: string): string =>
    (perms.ui?.views ?? []).includes(id)
      ? `${UI_VIEW_KEY_PREFIX}${id}`
      : `${UI_COMPONENT_KEY_PREFIX}${id}`;
  /** Keep the originating instance and operation keys with each registered UI callback. */
  const trackUi = <A extends { signal: AbortSignal }, R>(
    fn: (args: A) => Promise<R>,
    ownerKey: string,
    operationKey?: string,
  ): ((args: A) => Promise<R>) => {
    const keys = operationKey === undefined ? [ownerKey] : [ownerKey, operationKey];
    return gate(
      (args: A) =>
        inflight.run(
          args.signal,
          (signal) => {
            signal.throwIfAborted();
            return fn({ ...args, signal });
          },
          keys,
        ),
      ownerKey,
    );
  };
  /**
   * A call's signal: the instance's, also aborted when `key` is revoked or the lease is fenced,
   * and by `extra`. Linked (linked-signal.ts): the caller disposes it when the call ends. Without
   * a lease or `extra` the call uses `ctx.signal` itself (undefined here).
   */
  const leaseLink = (key: string | undefined, extra?: AbortSignal): LinkedSignal | undefined =>
    (key !== undefined && lease) || extra
      ? linkSignals([lifecycle.signal, key === undefined ? undefined : lease?.signal(key), extra])
      : undefined;
  // The instance and lease fences are stable until authority changes.
  const networkSignals = new WeakMap<AbortSignal, AbortSignal>();
  /**
   * The instance's signal, also aborted when `key` is revoked or the lease is fenced: one per
   * authority signal, reused by every call under it (a call that needs its own uses leaseLink).
   */
  const leaseSignal = (key: string) => {
    if (!lease) return lifecycle.signal;
    const authority = lease.signal(key);
    let signal = networkSignals.get(authority);
    if (!signal) {
      // abort-any(cached): built once per authority signal and kept in networkSignals (a WeakMap)
      signal = AbortSignal.any([lifecycle.signal, authority]);
      networkSignals.set(authority, signal);
    }
    return signal;
  };
  /** Every async method of `api` checks its key first. */
  const leased = <T extends object>(api: T, key: string): T =>
    lease
      ? new Proxy(api, {
          get(target, prop, receiver) {
            const value: unknown = Reflect.get(target, prop, receiver);
            if (typeof value !== "function") return value;
            return async (...args: unknown[]) => {
              await revoked(key);
              return (value as (...a: unknown[]) => unknown).apply(target, args);
            };
          },
        })
      : api;
  const hasScopedSecrets =
    (perms.secretReferences?.length ?? 0) > 0 ||
    (perms.secretsRawRead?.length ?? 0) > 0 ||
    (perms.credentialPlacements?.length ?? 0) > 0;
  const store =
    perms.secrets || hasScopedSecrets ? createSecrets(deps.db, deps.keyring, name) : undefined;
  const scopedSecrets =
    store !== undefined
      ? createScopedSecrets({
          namespace: name,
          store,
          keys: new Set(permissionKeys({ permissions: perms })),
          async authorize(key) {
            if (!lease) refuse(key);
            await revoked(key);
            return leaseSignal(key);
          },
          generation: () => lease?.current()?.generation,
          refuse: deny,
        })
      : undefined;
  const secretsApi: ExtensionContext["secrets"] | undefined = scopedSecrets && {
    get: scopedSecrets.readRaw,
    set: scopedSecrets.write,
    reference: async () => deny("secrets.reference requires an isolated org invocation"),
  };
  // ctx.storage：经已加载的 object-store@1 提供方（按调用时取；依赖排序保证提供方先于本插件 setup），
  // 键加前缀 plugins/<name>/<orgId>/。没有提供方时各方法 reject storage.unavailable
  // （宿主不会加载这样的插件，见 approvals.ts；单独构造 ctx 的测试会走到这里）
  const storageApi: ExtensionStorage | undefined = perms.storage
    ? leased(
        new PrefixedStorage({
          provider: objectStore,
          plugins: async () => [name],
        }).forPlugin(name),
        "permissions.storage",
      )
    : undefined;
  // ctx.models: only with permissions.models; each broker accepts only the purposes declared there
  // with its kind (embedding: spec B §5.4; image_generation: image generation spec §5.5), aborted
  // by this instance's signal
  // a frozen copy: the approved manifest, not an object the extension could change later
  const declaredModels = Object.freeze(
    structuredClone(perms.models ?? []).map((m) => Object.freeze(m)),
  );
  /** The permission key of a declared model purpose (undefined: not declared, the broker refuses). */
  const modelKey = (req: unknown): string | undefined => {
    const purpose = (req as { purpose?: unknown } | null)?.purpose;
    const declared = declaredModels.find((d) => d.purpose === purpose);
    return declared ? `permissions.models:${declared.purpose} (${declared.kind})` : undefined;
  };
  const modelsApi: ExtensionModels | undefined =
    declaredModels.length > 0
      ? {
          embed: async (req) => {
            if (!deps.models) throw new Error(`plugin ${name}: ctx.models is not available`);
            const key = modelKey(req);
            if (key !== undefined) await revoked(key);
            const call = leaseLink(key);
            try {
              return await deps.models.embeddings.embed(
                name,
                declaredModels,
                req,
                call?.signal ?? lifecycle.signal,
                deps.hooks,
              );
            } finally {
              call?.dispose();
            }
          },
          generateImage: async (req) => {
            if (!deps.models) throw new Error(`plugin ${name}: ctx.models is not available`);
            const key = modelKey(req);
            if (key !== undefined) await revoked(key);
            const call = leaseLink(key);
            try {
              return await deps.models.images.generateForExtension(
                name,
                declaredModels,
                req,
                call?.signal ?? lifecycle.signal,
                deps.hooks,
              );
            } finally {
              call?.dispose();
            }
          },
          // by the declared purpose's kind; an undeclared purpose has none, so its refusal
          // (model.purpose_unknown) names no kind
          describe: async (req) => {
            const models = deps.models;
            if (!models) throw new Error(`plugin ${name}: ctx.models is not available`);
            const orgId = req?.orgId;
            const purpose = req?.purpose;
            const kind = declaredModels.find((d) => d.purpose === purpose)?.kind;
            if (kind === undefined && typeof purpose === "string") {
              throw new ApiError(
                "model.purpose_unknown",
                `Extension ${name} declared no model purpose "${purpose}" in permissions.models`,
              );
            }
            if (typeof orgId !== "string" || orgId === "" || typeof purpose !== "string") {
              throw new ApiError("validation_failed", "describe needs orgId and purpose strings");
            }
            const key = modelKey(req);
            if (key !== undefined) await revoked(key);
            const target = { orgId, purpose };
            return withOrgScope(orgId, () =>
              kind === "image_generation"
                ? models.images.describeForExtension(name, declaredModels, target)
                : models.embeddings.describe(name, declaredModels, target),
            );
          },
        }
      : undefined;
  // ctx.dialIn: only with permissions.dialIn, and each call only for a device this extension serves:
  // `devices.provider` is this extension and the extension is enabled in the device's org (read
  // per call). The full availability check (valid org and effective config) runs at the machine's
  // hello (`DialInHandlers`), so a machine of a provider that is not available never connects.
  const dialInApi: DialInChannel | undefined = perms.dialIn
    ? (() => {
        const access = deps.dialIn;
        const dialInKey = `${DIAL_IN_KEY_PREFIX}${perms.dialIn?.protocol}`;
        const inServedOrg = async <T>(
          deviceId: string,
          run: (dialIn: NonNullable<typeof access>) => Promise<T>,
        ): Promise<T> => {
          if (!access) throw new Error(`plugin ${name}: ctx.dialIn is not available`);
          await revoked(dialInKey);
          const orgId =
            typeof deviceId === "string" ? await access.servedOrg(name, deviceId) : undefined;
          if (orgId === undefined) {
            const item = `dialIn:device ${String(deviceId)}`;
            const p: Promise<void> = recordDenial(deps, name, item).finally(() => audits.delete(p));
            audits.add(p);
            const e = new ExtensionPermissionError(name, "permissions.dialIn");
            e.message = `device ${String(deviceId)} is not served by ${name}`;
            throw e;
          }
          return withOrgScope(orgId, () => run(access));
        };
        return {
          request: (deviceId, frame, opts) =>
            inServedOrg(deviceId, async (dialIn) => {
              const call = leaseLink(dialInKey, opts?.signal);
              try {
                const expectedConnectionId = expectedConnection(opts?.expectedConnectionId);
                return await dialIn.request(deviceId, frame, {
                  ...(expectedConnectionId !== undefined && { expectedConnectionId }),
                  timeoutMs: Number(opts?.timeoutMs),
                  signal: call?.signal ?? lifecycle.signal,
                });
              } finally {
                call?.dispose();
              }
            }),
          online: (deviceId) => inServedOrg(deviceId, (dialIn) => dialIn.online(deviceId)),
          capacity: (deviceId) => inServedOrg(deviceId, (dialIn) => dialIn.capacity(deviceId)),
          stop: async (deviceId, reason) => {
            if (reason !== "drain" && reason !== "stop")
              throw new TypeError(`plugin ${name}: ctx.dialIn.stop reason must be drain or stop`);
            await inServedOrg(deviceId, (dialIn) => dialIn.stop(deviceId, reason));
          },
          // Only the gateway replica holding the machine's socket opens the stream.
          // The extension's end closes its streams.
          openStream: (deviceId, body, opts) =>
            inServedOrg(deviceId, async (dialIn) => {
              if (!(opts?.signal instanceof AbortSignal))
                throw new TypeError(`plugin ${name}: ctx.dialIn.openStream needs opts.signal`);
              // the stream closes when the instance stops or its dial-in permission is revoked
              const held = leaseSignal(dialInKey);
              // the stream's own signal follows the instance, the lease and the extension's
              // signal until the stream closes (linked-signal.ts)
              const link = linkSignals([held, opts.signal]);
              let stream: Awaited<ReturnType<typeof dialIn.openStream>>;
              try {
                stream = await dialIn.openStream(
                  deviceId,
                  body,
                  link.signal,
                  expectedConnection(opts.expectedConnectionId),
                );
              } catch (error) {
                link.dispose();
                throw error;
              }
              void stream.closed.then(
                () => link.dispose(),
                () => link.dispose(),
              );
              const onEnd = () =>
                stream.close(
                  lifecycle.signal.aborted ? "extension stopped" : "extension permission revoked",
                );
              if (held.aborted) onEnd();
              else {
                held.addEventListener("abort", onEnd, { once: true });
                void stream.closed.then(() => held.removeEventListener("abort", onEnd));
              }
              return stream;
            }),
        } satisfies DialInChannel;
      })()
    : undefined;
  // ctx.devices: only for a device provider, and each call only for a device bound to it
  // (`devices.provider`, read per call): the kernel reads the report again from this extension
  // and, when its revision changed, moves the device authority epoch (device-provider spec §6.7)
  const devicesApi: DevicesCtx | undefined = manifest.provides.includes(
    DEVICE_PROVIDER_EXTENSION_POINT,
  )
    ? {
        // stored with its owed delivery (ServiceEvents); resolves once committed, so the provider
        // acks the machine only then. An event of a service the kernel did not place there as a
        // host service resolves too (dropped, logged): the machine stops sending it
        serviceEvent: async (args) => {
          const events = deps.serviceEvents?.();
          if (!events) throw new Error(`plugin ${name}: ctx.devices.serviceEvent is not available`);
          // one snapshot, read once: what is checked is what is stored
          const e = {
            deviceId: args?.deviceId,
            service: args?.service,
            seq: args?.seq,
            body: args?.body,
          } as Parameters<ServiceEventsBackend["record"]>[1];
          const outcome = await events.record(name, e);
          if (outcome === "not-served") {
            const item = `devices:device ${String(e.deviceId)}`;
            const p: Promise<void> = recordDenial(deps, name, item).finally(() => audits.delete(p));
            audits.add(p);
            const err = new ExtensionPermissionError(
              name,
              `provides ${DEVICE_PROVIDER_EXTENSION_POINT}`,
            );
            err.message = `device ${String(e.deviceId)} is not served by ${name}`;
            throw err;
          }
        },
        reportChanged: async (deviceId) => {
          const reports = deps.devices;
          if (!reports) throw new Error(`plugin ${name}: ctx.devices is not available`);
          const outcome =
            typeof deviceId === "string"
              ? await reports.changed(name, deviceId, lifecycle.signal)
              : "not-served";
          if (outcome === "not-served") {
            const item = `devices:device ${String(deviceId)}`;
            const p: Promise<void> = recordDenial(deps, name, item).finally(() => audits.delete(p));
            audits.add(p);
            const e = new ExtensionPermissionError(
              name,
              `provides ${DEVICE_PROVIDER_EXTENSION_POINT}`,
            );
            e.message = `device ${String(deviceId)} is not served by ${name}`;
            throw e;
          }
        },
      }
    : undefined;
  // ctx.deviceAccess: only with permissions.deviceAccess, and each call only for a service the
  // approved manifest declares and only for the conversation's owner (DeviceAccessService checks)
  const deviceAccessFor: ((route?: DeviceAccessRoute) => DeviceAccessCtx) | undefined =
    perms.deviceAccess
      ? (() => {
          const caller = {
            extension: name,
            services: [...(perms.deviceAccess?.services ?? [])],
            sha256: identity.sha256,
            ...(identity.revision !== undefined && { revision: identity.revision }),
            // a draining instance (its successor is loaded) never rolls a service back to its files
            superseded: () => disposing || lifecycle.signal.aborted,
            // read from the approved manifest: an upgrade adding it waits for approval again
            loopbackPorts: perms.deviceAccess?.loopbackPorts === true,
            siteAccess: perms.deviceAccess?.siteAccess === true,
            // read from the approved manifest: only these may run outside the device sandbox
            hostServices: [...(perms.deviceAccess?.hostServices ?? [])],
          };
          const backend = (): DeviceAccessBackend => {
            const b = deps.deviceAccess?.();
            if (!b)
              throw new DeviceAccessError(
                "capability_missing",
                "Device services are not available in this process.",
              );
            return b;
          };
          // revocation: a call naming a service needs that service's key; the others need any of
          // the services still granted (plan task 1.3e)
          const serviceKeys = caller.services.map((svc) => `${DEVICE_ACCESS_KEY_PREFIX}${svc}`);
          const service = (svc: unknown) => revoked(`${DEVICE_ACCESS_KEY_PREFIX}${String(svc)}`);
          const host = (svc: unknown) => revoked(`${DEVICE_HOST_KEY_PREFIX}${String(svc)}`);
          const anyService = () => revokedAll(serviceKeys, "permissions.deviceaccess");
          const nameOf = (spec: unknown) => (spec as { name?: unknown } | null)?.name;
          const serviceOf = (req: unknown) => (req as { service?: unknown } | null)?.service;
          // The viewer travels explicitly (routes design, 5.1e PR 3b): a route invocation brokered for
          // an isolated child passes the snapshot its handler read and its deadline; in process
          // both are read from the current request at each call, never kept past it.
          return (route?: DeviceAccessRoute): DeviceAccessCtx => {
            const who = (): DeviceAccessCaller => {
              const routeDeadline = route ? route.deadline : currentRouteDeadline();
              const routeSignal = route ? route.signal : currentRouteSignal();
              return {
                ...caller,
                viewer: route ? route.viewer : (currentViewer() ?? null),
                ...(routeDeadline !== undefined && { routeDeadline }),
                ...(routeSignal !== undefined && { routeSignal }),
              };
            };
            return {
              ensureService: async (call, spec) => {
                await service(nameOf(spec));
                return backend().ensureService(who(), call, spec);
              },
              request: async (at, req) => {
                await service(serviceOf(req));
                return backend().request(who(), at, req);
              },
              reportBlockedHosts: async (call, hosts, opts) => {
                await anyService();
                return backend().reportBlockedHosts(who(), call, hosts, opts);
              },
              streamTicket: async (scope) => {
                await anyService();
                return backend().streamTicket(who(), scope);
              },
              addNetworkHosts: async (scope) => {
                await anyService();
                return backend().addNetworkHosts(who(), scope);
              },
              answerHandoff: async (scope) => {
                await anyService();
                return backend().answerHandoff(who(), scope);
              },
              grantLoopbackPort: async (scope) => {
                await revoked(DEVICE_LOOPBACK_PORTS_KEY);
                return backend().grantLoopbackPort(who(), scope);
              },
              // withdrawing a grant stays possible after the permission is revoked
              revokeLoopbackPort: async (scope) => backend().revokeLoopbackPort(who(), scope),
              loopbackPorts: async (scope) => {
                await revoked(DEVICE_LOOPBACK_PORTS_KEY);
                return backend().loopbackPorts(who(), scope);
              },
              requestSiteAccess: async (call, ask) => {
                await revoked(DEVICE_SITE_ACCESS_KEY);
                return backend().requestSiteAccess(who(), call, ask);
              },
              siteGrants: async (scope) => {
                await revoked(DEVICE_SITE_ACCESS_KEY);
                return backend().siteGrants(who(), scope);
              },
              revokeSiteGrant: async (scope) => backend().revokeSiteGrant(who(), scope),
              // host services: the approved manifest's hostServices, on the person's own machine
              ensureHostService: async (at, spec) => {
                await host(nameOf(spec));
                return backend().ensureHostService(who(), at, spec);
              },
              hostRequest: async (at, req) => {
                req = { ...req };
                await host(serviceOf(req));
                return backend().hostRequest(who(), at, req);
              },
              // stopping stays possible after the permission is revoked
              stopHostService: async (at, service) => backend().stopHostService(who(), at, service),
              personalDevices: async (args) => {
                await anyService();
                return backend().personalDevices(who(), args);
              },
              // during setup only, for a host service of the approved manifest: the deliveries
              // (ServiceEvents, worker role) call it on whichever replica takes the job
              onServiceEvent: (service, handler) => {
                if (toolsSealed)
                  throw new Error(
                    `plugin ${name}: deviceAccess.onServiceEvent is only allowed during setup; setup has completed`,
                  );
                if (typeof service !== "string" || !caller.hostServices.includes(service))
                  throw new DeviceAccessError(
                    "host_not_declared",
                    `The host service ${JSON.stringify(service)} is not declared in permissions.deviceAccess.hostServices.`,
                  );
                if (typeof handler !== "function")
                  throw new Error(
                    `plugin ${name}: onServiceEvent("${service}") needs a handler function`,
                  );
                if (serviceEventHandlers.has(service))
                  throw new Error(
                    `plugin ${name}: duplicate onServiceEvent handler for "${service}"`,
                  );
                const gatedHandler = gate(handler, `${DEVICE_HOST_KEY_PREFIX}${service}`);
                serviceEventHandlers.set(service, gatedHandler);
                ledger.add({
                  kind: "service.event",
                  key: service,
                  dispose: async () => {
                    if (serviceEventHandlers.get(service) === gatedHandler)
                      serviceEventHandlers.delete(service);
                  },
                });
              },
            } satisfies DeviceAccessCtx;
          };
        })()
      : undefined;
  const deviceAccessApi = deviceAccessFor?.();
  const loopbackListingSupport: LoopbackListingSupport | undefined =
    // The revision label is the content hash, else name@version as the host labels a path-loaded
    // revision elsewhere. A replaced ctx is never the live one: `active()` refuses it.
    perms.deviceAccess?.loopbackPorts === true
      ? ((revision: string) => {
          const caller = {
            extension: name,
            services: [...(perms.deviceAccess?.services ?? [])],
            sha256: identity.sha256,
            ...(identity.revision !== undefined && { revision: identity.revision }),
            superseded: () => disposing || lifecycle.signal.aborted,
            loopbackPorts: true,
            siteAccess: perms.deviceAccess?.siteAccess === true,
            hostServices: [...(perms.deviceAccess?.hostServices ?? [])],
          };
          const backend = (): DeviceAccessBackend => {
            const b = deps.deviceAccess?.();
            if (!b)
              throw new DeviceAccessError(
                "capability_missing",
                "Device services are not available in this process.",
              );
            return b;
          };
          return {
            extension: name,
            revision,
            services: Object.freeze([...caller.services]),
            lookup: async (expected, service) => {
              await revoked(DEVICE_LOOPBACK_PORTS_KEY);
              return backend().loopbackListing(caller, expected, service);
            },
            live: (binding) => backend().listingLive(binding),
            active: () => !caller.superseded(),
            permissions: async () =>
              !lease || (await lease.check(DEVICE_LOOPBACK_PORTS_KEY))
                ? [DEVICE_LOOPBACK_PORTS_KEY]
                : [],
            history: async (expected) => {
              const source = deps.listingHistory?.();
              if (!source)
                throw new DeviceAccessError(
                  "capability_missing",
                  "Device services are not available in this process.",
                );
              const { chain, provider } = await backend().listingHistoryScope(expected);
              // a device that is gone (or has no provider) has no history to compare: refused
              if (provider === null)
                throw new DeviceAccessError(
                  "invalid_request",
                  "The listing's binding no longer holds.",
                );
              const read = await source.read({
                orgId: expected.orgId,
                chain,
                deviceId: expected.deviceId,
                provider,
                rootConversationId: expected.rootConversationId,
                serviceId: expected.serviceId,
              });
              return { ...read, provider };
            },
            loadedProvider: (provider) => {
              const b = deps.deviceAccess?.();
              return b ? b.loadedProvider(provider) : undefined;
            },
          };
        })(identity.sha256 ?? `${name}@${manifest.version}`)
      : undefined;
  const effectTransactions = new WeakMap<object, Kysely<unknown>>();
  const warnedLegacyEffects = new Set<"trigger" | "inbox.post">();
  const durable = async (
    orgId: string,
    effect: ExtensionEffect,
    options: DurableEffectOptions | undefined,
  ) => {
    const backend = deps.durableEffects?.();
    if (!backend) throw new Error("Durable extension effects are not available in this process.");
    const scope = currentScope();
    if (scope?.kind === "org" && scope.orgId !== orgId) {
      throw new Error("Extension effect org does not match the invocation scope");
    }
    if (options === undefined && (effect.kind === "trigger" || effect.kind === "inbox.post")) {
      if (!warnedLegacyEffects.has(effect.kind)) {
        const method = effect.kind === "trigger" ? "ctx.triggers.emit" : "ctx.inbox.post";
        deps.log.warn(
          `${method} without idempotencyKey is deprecated and will be removed in the next release`,
          {
            plugin: name,
          },
        );
        warnedLegacyEffects.add(effect.kind);
      }
      return withOrgScope(orgId, () => backend.commit(name, orgId, undefined, effect));
    }
    const key = options?.idempotencyKey;
    assertEffectKey(key);
    const tx = options?.tx && effectTransactions.get(options.tx);
    if (options?.tx !== undefined && !tx) {
      throw new Error("The effect requires a live transaction from this extension's ctx.db");
    }
    if (tx === undefined) {
      return withOrgScope(orgId, () => backend.commit(name, orgId, key, effect));
    }
    const envelope = await withOrgScope(orgId, () => backend.prepare(name, orgId, key, effect, tx));
    await appendEffect(tx, name, envelope);
    return { status: "staged", idempotencyKey: key };
  };
  const addOutbox = (async (effect: ExtensionOutboxEffect, options: DurableEffectOptions) => {
    await revoked("permissions.outbox");
    const snapshot = structuredClone(effect);
    if (!snapshot?.orgId || typeof snapshot.orgId !== "string") {
      throw new Error("An extension outbox effect requires an org id");
    }
    if (snapshot.kind === "inbox.resolve" && !perms.inbox) {
      throw new Error("Resolving an inbox item requires inbox permission");
    }
    if (snapshot.kind !== "inbox.resolve" && snapshot.kind !== "queue") {
      throw new Error("Unknown extension outbox effect kind");
    }
    const result = await durable(snapshot.orgId, snapshot, options);
    return options.tx ? result : undefined;
  }) as ExtensionOutbox["add"];
  // The isolated tier's ctx.queue.add: a job on the extension's own queue, owed through the
  // outbox only because that is how the broker implements it, so it is governed by
  // permissions.queue like the in-process add, never by permissions.outbox.
  /** Refuses (audited, actionable) unless `permissions.queue` is declared and served. */
  const checkQueuePermission = async (): Promise<void> => {
    if (!perms.queue) refuse("permissions.queue", "permissions.queue", "undeclared");
    await revoked("permissions.queue");
  };
  const oweQueueJob = async (
    effect: Extract<ExtensionOutboxEffect, { kind: "queue" }>,
    options: DurableEffectOptions,
  ): Promise<void> => {
    await checkQueuePermission();
    const snapshot = structuredClone(effect);
    if (snapshot?.kind !== "queue" || !queue.hasDefined(snapshot.queue)) {
      throw new Error("The job's queue is not one this extension defined");
    }
    if (!snapshot.orgId || typeof snapshot.orgId !== "string") {
      throw new Error("An extension queue job requires an org id");
    }
    await durable(snapshot.orgId, snapshot, options);
  };
  // The isolated tier stages the transaction-bound forms of ctx.outbox.add, ctx.triggers.emit and
  // ctx.inbox.post in the broker, outside this ctx: it asks here first, per kind, with the checks
  // the direct form runs. The declaration first, then the grant; a revision without a lease is
  // refused (fail closed): the staged form is only brokered for a leased revision.
  const served = async (key: string, declared: boolean): Promise<void> => {
    if (!declared) refuse(key, key, "undeclared");
    if (!lease) refuse(key, key, "unconfirmed");
    await revoked(key);
  };
  const admitStagedEffect = async (effect: ExtensionEffect): Promise<void> => {
    switch (effect?.kind) {
      case "queue":
        await served("permissions.outbox", perms.outbox === true);
        return;
      case "inbox.resolve":
        await served("permissions.outbox", perms.outbox === true);
        await served(INBOX_KEY, perms.inbox === true);
        return;
      case "inbox.post":
        await served(INBOX_KEY, perms.inbox === true);
        return;
      case "trigger": {
        const type = String((effect.data as { type?: unknown } | null)?.type);
        // as ctx.triggers.emit: an undeclared type is the event's error, not a refused grant
        if (!(perms.triggers?.emit ?? []).includes(type))
          throw new TriggerError(
            "type_not_declared",
            `event type "${type}" is not declared in permissions.triggers.emit of ${name}`,
          );
        await served(`${TRIGGERS_KEY_PREFIX}${type}`, true);
        return;
      }
      default:
        throw new Error("Unknown extension effect kind");
    }
  };

  // ctx.triggers: only with permissions.triggers; the event types come from the approved manifest
  // (a frozen copy: the extension changing its manifest object later changes nothing), and the
  // event is stored in its own org's scope (TriggerEventsService checks the rest)
  const triggersApi: TriggersCtx | undefined = perms.triggers
    ? (() => {
        return {
          emit: (async (event: TriggerEvent, options?: DurableEffectOptions) => {
            // one snapshot, read once: what is checked is what is stored
            const snap = snapshotTriggerEvent(event);
            if (typeof snap.orgId !== "string" || snap.orgId === "")
              throw new TriggerError("invalid_event", "invalid event: missing_org_id");
            // an undeclared type has no key in the grant: say what is wrong with the event
            // rather than refusing a permission the manifest never asked for
            if (!(perms.triggers?.emit ?? []).includes(String(snap.type)))
              throw new TriggerError(
                "type_not_declared",
                `event type "${String(snap.type)}" is not declared in permissions.triggers.emit of ${name}`,
              );
            await revoked(`${TRIGGERS_KEY_PREFIX}${String(snap.type)}`);
            return durable(snap.orgId, { kind: "trigger", data: snap }, options);
          }) as TriggersCtx["emit"],
          // a handle bound to this extension and the call's run, in the call's org (the service
          // checks the context is the pipeline's and its run is of that org)
          causeOf: async (call) => {
            const b = deps.triggers?.();
            if (!b) throw new Error("Trigger events are not available in this process.");
            await revokedAll(
              (perms.triggers?.emit ?? []).map((type) => `${TRIGGERS_KEY_PREFIX}${type}`),
              "permissions.triggers",
            );
            const orgId: unknown =
              typeof call === "object" && call !== null ? (call as { orgId?: unknown }).orgId : "";
            if (typeof orgId !== "string" || orgId === "")
              throw new TriggerError(
                "invalid_event",
                "causeOf takes the tool call context the kernel passed to the handler",
              );
            // read once: the scope and the service get the same org
            return withOrgScope(orgId, () => b.causeOf(name, orgId, call));
          },
        } satisfies TriggersCtx;
      })()
    : undefined;
  // ctx.inbox: only with permissions.inbox; items are posted and resolved as this extension (the
  // kernel checks the link is one of its own pages), in the item's org scope, from a plain-data
  // copy read once (what is checked is what is stored)
  const inboxApi: InboxCtx | undefined = perms.inbox
    ? ({
        post: (async (p: InboxPost, options?: DurableEffectOptions) => {
          await revoked(INBOX_KEY);
          let snap: InboxPost;
          try {
            snap = structuredClone(p);
          } catch (err) {
            throw new InboxError("invalid_item", "the item must be plain data", { cause: err });
          }
          if (
            typeof snap !== "object" ||
            snap === null ||
            typeof snap.orgId !== "string" ||
            snap.orgId === ""
          )
            throw new InboxError("invalid_item", "invalid inbox item: missing_org_id");
          return durable(snap.orgId, { kind: "inbox.post", data: snap }, options);
        }) as InboxCtx["post"],
        resolve: async (args) => {
          const b = deps.inbox?.();
          if (!b) throw new Error("The inbox is not available in this process.");
          await revoked(INBOX_KEY);
          const orgId = (args as { orgId?: unknown } | null)?.orgId;
          const itemId = (args as { itemId?: unknown } | null)?.itemId;
          if (typeof orgId !== "string" || orgId === "" || typeof itemId !== "string")
            throw new InboxError("not_found", "inbox item not found");
          await withOrgScope(orgId, () => b.resolveForPlugin(name, orgId, itemId));
        },
      } satisfies InboxCtx)
    : undefined;
  // ctx.agents / ctx.conversations / ctx.people: read-only, each only with its permission; every
  // call runs in the named org's scope and the backend checks the extension is enabled there
  const readsBackend = (): PluginReadsBackend => {
    const b = deps.pluginReads?.();
    if (!b)
      throw new Error("Agent, conversation and people reads are not available in this process.");
    return b;
  };
  const readArgs = (args: unknown): Record<string, unknown> & { orgId: string } => {
    const a = args as Record<string, unknown> | null;
    if (typeof a !== "object" || a === null || typeof a.orgId !== "string" || a.orgId === "")
      throw new CtxReadError("invalid_args", "orgId is required");
    return a as Record<string, unknown> & { orgId: string };
  };
  const agentsApi: AgentsCtx | undefined = perms.agents
    ? ({
        usableBy: async (args) => {
          await revoked(AGENTS_KEY);
          const a = readArgs(args);
          if (typeof a.accountId !== "string" || a.accountId === "")
            throw new CtxReadError("invalid_args", "accountId is required");
          const accountId = a.accountId;
          return withOrgScope(a.orgId, () => readsBackend().usableBy(name, a.orgId, accountId));
        },
      } satisfies AgentsCtx)
    : undefined;
  // bySubject needs `permissions.conversations`; the external-conversation methods belong to a
  // `conversation-target@1` provider, on its own conversations only (the backend checks that and
  // that it serves the org); every call runs in the named org's scope
  const providesTarget = manifest.provides.includes(CONVERSATION_TARGET_EXTENSION_POINT);
  const externalBackend = (): ExternalConversationsBackend => {
    if (!providesTarget) deny(`provides ${CONVERSATION_TARGET_EXTENSION_POINT}`);
    const b = deps.externalConversations?.();
    if (!b) throw new Error("External conversations are not available in this process.");
    return b;
  };
  const drafts = providesTarget ? new OrderedDrafts(deps.redis) : undefined;
  const targetKey = `provides:${CONVERSATION_TARGET_EXTENSION_POINT}`;
  const targetAuthority = (orgId: string, conversationId: string) => {
    const scope = mirrorScope(name, orgId, conversationId);
    if (identity.inProcess === false && !scope)
      throw new CtxReadError("invalid_args", "A scoped external conversation is required");
    const signal = leaseSignal(targetKey);
    const needsLease = identity.sha256 !== null || identity.revision !== undefined;
    const fence = () => {
      if (needsLease && !lease?.confirmedAllows(targetKey)) refuse(targetKey);
      if (signal.aborted) refuse(targetKey);
      scope?.signal.throwIfAborted();
      scope?.check();
    };
    const confirm = async () => {
      if (needsLease && !(await lease?.confirm(targetKey))) refuse(targetKey);
      fence();
    };
    return { signal, scope, confirm, fence };
  };
  const conversationsApi: ConversationsCtx | undefined =
    perms.conversations || providesTarget
      ? ({
          bySubject: async (args) => {
            if (!perms.conversations) deny("permissions.conversations");
            await revoked(CONVERSATIONS_KEY);
            const a = readArgs(args);
            const s = a.subject as { kind?: unknown; id?: unknown } | null;
            if (
              typeof s !== "object" ||
              s === null ||
              typeof s.kind !== "string" ||
              s.kind === "" ||
              typeof s.id !== "string" ||
              s.id === ""
            )
              throw new CtxReadError("invalid_args", "subject needs a kind and an id");
            const subject = { kind: s.kind, id: s.id };
            return withOrgScope(a.orgId, () => readsBackend().bySubject(name, a.orgId, subject));
          },
          appendExternal: async (args) => {
            const b = externalBackend();
            const a = readArgs(args);
            const auth = targetAuthority(a.orgId, a.conversationId as string);
            await auth.confirm();
            return withOrgScope(a.orgId, () =>
              b.appendExternal(
                name,
                {
                  orgId: a.orgId,
                  conversationId: a.conversationId as string,
                  events: a.events,
                },
                auth.fence,
              ),
            );
          },
          setExternalState: async (args) => {
            const b = externalBackend();
            const a = readArgs(args);
            const auth = targetAuthority(a.orgId, a.conversationId as string);
            await auth.confirm();
            return withOrgScope(a.orgId, () =>
              b.setExternalState(
                name,
                {
                  orgId: a.orgId,
                  conversationId: a.conversationId as string,
                  state: a.state,
                },
                auth.fence,
              ),
            );
          },
          streamExternalText: async (args) => {
            const b = externalBackend();
            const a = checkExternalText(args);
            if (!drafts) throw new Error("Draft publisher unavailable");
            const auth = targetAuthority(a.orgId, a.conversationId);
            if (auth.signal.aborted) refuse(targetKey);
            const link = linkSignals([auth.signal, auth.scope?.signal]);
            try {
              await drafts.publish(
                a,
                link.signal,
                async () => {
                  await auth.confirm();
                  await withOrgScope(a.orgId, () => b.authorizeDraft(name, a));
                },
                auth.fence,
              );
            } catch (error) {
              if (auth.signal.aborted) refuse(targetKey);
              throw error;
            } finally {
              link.dispose();
            }
          },
        } satisfies ConversationsCtx)
      : undefined;
  const peopleApi: PeopleCtx | undefined = perms.people
    ? createPeopleContext(name, perms.people.fields ?? [], readsBackend, {
        require: async (key) => {
          await revoked(key);
          if (key.startsWith(PEOPLE_FIELD_KEY_PREFIX) && !lease?.confirmedAllows(key)) refuse(key);
        },
        allows: async (key) =>
          lease !== undefined && (await lease.check(key)) && lease.confirmedAllows(key),
        deny: (key) => refuse(key, key, "undeclared"),
      })
    : undefined;
  // "METHOD path" (the handler ID) -> the route the approved manifest declares
  const declaredRoutes = new Map<string, HttpPermission>(
    (perms.http ?? []).map((r) => [routeKey(r), r]),
  );
  const declaredTools = new Set(perms.tools ?? []);
  const declaredHooks = new Set<string>(perms.hooks ?? []);
  const declaredPolicyHooks = new Set<string>(perms.policyHooks ?? []);
  const registeredHooks: RegisteredHook[] = [];

  const uiReg = new PluginUiRegistration(manifest, deny);
  const declaredSetupChecks = new Set(perms.setupChecks ?? []);
  const setupChecks = new Map<string, RegisteredSetupCheck>();
  const embedTokens = deps.embedTokens;
  const uiResolution = resolveUiSlots(manifest.ui);
  const uiSlots = new Map<string, UiSlotSpec>(
    uiResolution.resolved.map((r) => [r.contribution.id, r.slot]),
  );
  // `ctx.ui.verifyEmbedToken`, also every route record's `verifyEmbed`. Accepts only a token signed
  // for this extension, unexpired and untampered (see ui/embed-token.ts); then one query checks the
  // present: the extension still enabled in that org, the org not deleted, the account active and
  // still a member (PG every time, never cached: tokens already issued stop working at once when the
  // extension is switched off, the member leaves or the account is disabled). The returned role is
  // the current one; a token whose current role is below the minRole of its contribution's slot is
  // refused (A38, UI slots spec §7), and a skill file's token also once the current role may no
  // longer read skills (`skills.read`; the skill's visibility itself is not re-checked). A platform
  // token: the contribution is a `platform.page` and the account is still an active super admin.
  // A file preview token also requires the platform provider to remain available.
  // A share token (file sharing spec §7): the contribution is a `file.preview` and the share is
  // live at the token's generation in its org with this extension enabled there
  // (`ShareLiveness.embedLive`); returned as is (no account, no role). A token of one scope never
  // verifies for another's slots. Anything else is null.
  const verifyEmbedToken = async (
    token: string,
    opts?: { surfaces?: readonly string[] },
  ): Promise<VerifiedEmbedClaims | null> => {
    const claims = embedTokens.verify(token, name);
    if (claims === null) return null;
    // `opts.surfaces`: minted for one of these embed contributions (plan task 3.2c)
    if (opts?.surfaces !== undefined && !opts.surfaces.includes(claims.contribution)) return null;
    const slot = uiSlots.get(claims.contribution);
    if (
      slot?.id === "file.preview" &&
      !(await platformAllowsCapability(kernelDb(deps.db), "file-preview", name))
    ) {
      return null;
    }
    const issuedAt = new Date((claims.exp - EMBED_TICKET_TTL_SECONDS) * 1000);
    if (claims.scope === "platform") {
      if (slot?.id !== "platform.page") return null;
      return (await currentPlatformAccount(deps.db, claims.accountId, issuedAt)) ? claims : null;
    }
    if (claims.scope === "share") {
      if (slot?.id !== "file.preview" || deps.shares === undefined) return null;
      return (await deps.shares.embedLive(name, claims)) ? claims : null;
    }
    if (claims.scope !== "org" || claims.orgId === undefined) return null;
    // the contribution's slot as loaded now: never `platform.page` through an org token, and the
    // current role still meets the slot's minRole (a demoted caller's token stops working)
    if (slot === undefined || slot.id === "platform.page") return null;
    const { orgId, accountId } = claims;
    const role = await withOrgScope(orgId, () =>
      currentOrgRole(deps.db, name, orgId, accountId, issuedAt),
    );
    if (role === undefined || !canUseSlot(slot, role)) return null;
    // a skill file's token: the current role must still read skills (the issuing route's check)
    if (claims.skillFile !== undefined && !can(role, "skills.read")) return null;
    return { ...claims, role };
  };
  /** Ids of the extension's `platform.page` contributions (their invalidate takes no orgId). */
  const platformUi: ReadonlySet<string> = new Set(
    [...uiSlots].filter(([, s]) => s.id === "platform.page").map(([id]) => id),
  );

  /**
   * Withdraws what revoked keys back (plan task 1.3e; called only once revocation is enforced,
   * plan task 1.5a). Registrations: new dispatch finds them gone, and the registry's change
   * listeners (the HTTP dispatcher, the gateway's channel supervisor and webhook cache) refresh.
   * Their ledger entries stay (their dispose is then a no-op). Only their in-flight work is
   * aborted (plan task 1.5c): tool, hook and provider calls entered under a withdrawn key through
   * the instance's {@link InflightTracker}, and, by the HTTP dispatcher's refresh, the requests of
   * a withdrawn route with their response streams; the instance's other calls keep running. A policy hook on a mount whose
   * policy or observe key is revoked stays registered and denies every call, so a required policy
   * mount fails closed and the hook sees no payload. Handles held under a revoked capability (bus
   * subscriptions, queue workers, `ctx.lock` leases) are disposed from the ledger.
   */
  const withdraw = (keys: readonly string[]): void => {
    let changed = false;
    const drop = <T>(list: T[], match: (item: T) => boolean) => {
      for (let i = list.length - 1; i >= 0; i--) {
        if (match(list[i] as T)) {
          list.splice(i, 1);
          changed = true;
        }
      }
    };
    const remove = <K, V>(map: Map<K, V>, key: K) => {
      if (map.delete(key)) changed = true;
    };
    // The mount stays expected until the admin disables the extension: the hook stays registered
    // and denies every call (a loaded plugin without the hook would be skipped, failing open).
    const denyPolicy = (mount: string) => {
      for (const hook of registeredHooks) {
        if (hook.mount !== mount || hook.mode !== "policy") continue;
        hook.handler = (async () => ({
          deny: `The ${name} hook permission on ${mount} was revoked`,
        })) as unknown as HookHandler<AvailableHook>;
        changed = true;
      }
    };
    const disposals: Promise<void>[] = [];
    // registration keys whose in-flight calls run through the tracker (routes: the dispatcher)
    const aborted: string[] = [];
    for (const key of keys) {
      if (
        key.startsWith("permissions.tools:") ||
        key.startsWith("permissions.hooks:") ||
        key.startsWith(POLICY_HOOK_KEY_PREFIX) ||
        key.startsWith("provides:") ||
        key.startsWith(SETUP_CHECK_KEY_PREFIX) ||
        key.startsWith(UI_VIEW_KEY_PREFIX) ||
        key.startsWith(UI_COMPONENT_KEY_PREFIX) ||
        key.startsWith("ui.action:") ||
        key.startsWith("ui.query:") ||
        key.startsWith(DEVICE_HOST_KEY_PREFIX)
      ) {
        aborted.push(key);
      }
      const http = /^permissions\.http(?:\.[a-z]+)?:(\S+) (.+)$/.exec(key);
      if (http) {
        const [, method, path] = http;
        const access = declaredRoutes.get(`${method} ${path}`)?.access;
        const full =
          access === "member" || access === "admin"
            ? `/plugins/${name}/orgs/:orgId${path}`
            : `/plugins/${name}${path}`;
        drop(routes, (r) => r.method === method && r.path === full);
      } else if (key.startsWith("permissions.tools:")) {
        const tool = key.slice("permissions.tools:".length);
        drop(registeredTools, (t) => t.spec.name === tool);
      } else if (key.startsWith(POLICY_HOOK_KEY_PREFIX)) {
        denyPolicy(key.slice(POLICY_HOOK_KEY_PREFIX.length));
      } else if (key.startsWith("permissions.hooks:")) {
        // a hook on the mount, of either mode, needs this key: observe hooks go, a policy hook
        // denies (the mount stays expected)
        const mount = key.slice("permissions.hooks:".length);
        drop(registeredHooks, (h) => h.mount === mount && h.mode !== "policy");
        denyPolicy(mount);
      } else if (
        key === "permissions.bus" ||
        key === "permissions.queue" ||
        key === "permissions.lock"
      ) {
        const kind =
          key === "permissions.bus" ? "bus" : key === "permissions.queue" ? "queue" : "lease";
        disposals.push(
          ledger.disposeKind(kind, (r, err) =>
            deps.log.warn("disposing a revoked extension handle failed", {
              plugin: name,
              kind: r.kind,
              key: r.key,
              err,
            }),
          ),
        );
      } else if (key.startsWith(UI_VIEW_KEY_PREFIX) || key.startsWith(UI_COMPONENT_KEY_PREFIX)) {
        const id = key.slice(key.indexOf(":") + 1);
        remove(uiReg.views, id);
        remove(uiReg.actions, id);
        remove(uiReg.queries, id);
      } else if (key.startsWith("ui.query:")) {
        remove(uiReg.queries, key.slice("ui.query:".length));
      } else if (key.startsWith("ui.action:")) {
        remove(uiReg.actions, key.slice("ui.action:".length));
      } else if (key.startsWith(SETUP_CHECK_KEY_PREFIX)) {
        remove(setupChecks, key.slice(SETUP_CHECK_KEY_PREFIX.length));
      } else if (key.startsWith("provides:")) {
        remove(provided, key.slice("provides:".length) as ExtensionPointRef);
      } else if (key.startsWith(DEVICE_HOST_KEY_PREFIX)) {
        remove(serviceEventHandlers, key.slice(DEVICE_HOST_KEY_PREFIX.length));
      }
    }
    inflight.withdraw(aborted);
    if (changed) {
      deps.log.warn("extension registrations withdrawn: their permission was revoked", {
        plugin: name,
        keys: [...keys],
      });
      deps.registrationsChanged?.(name);
    }
    void Promise.all(disposals);
  };
  // Registrations made during setup are withdrawn at seal time if already revoked; later
  // revocations withdraw as the lease sees them.
  lease?.onRefused((keys) => {
    if (toolsSealed) withdraw(keys);
  });

  /** A push delivery's grant: the lease signal of its reviewed key and the grant generation. */
  const pushPermission = async (key: string) => {
    if (!lease || currentScope()?.kind !== "platform") return deny(key);
    await revoked(key);
    const state = lease.current();
    if (state?.generation === undefined) return deny(key);
    return { signal: lease.signal(key), generation: state.generation };
  };
  /**
   * An in-process revision with a brokered push implementation and reviewed push endpoints
   * delivers through the kernel's push broker, as an isolated one does (`inProcessBrokeredPush`);
   * the broker, its egress and its grant check stay off this extension's ctx. Any other provider
   * is served as given.
   */
  const brokeredPush = (served: unknown): unknown => {
    const brokered = (served as PushProvider | null | undefined)?.brokered;
    const schema = manifest.config?.deployment;
    const endpoints = perms.pushDelivery;
    if (identity.inProcess === false || !brokered || !deps.net || !endpoints?.length || !schema) {
      return served;
    }
    const declared = perms.network ?? [];
    const egress = createPushEgress(deps.net, lifecycle.signal);
    const broker = new PushBroker({
      revision: identity.sha256 ?? `${name}@${manifest.version}`,
      schema,
      endpoints,
      config: () => live.value,
      retired: lifecycle.signal,
      authorize: pushPermission,
      // the isolated broker's deployment rule: only hosts the revision declares
      network: async (url) => declared.some((v) => v === url.hostname || v === url.origin),
      fetch: egress.fetch,
      resetConnections: egress.reset,
      rewritten: () => {},
      logRewrite: () => {
        deps.log.warn("Removed reflected push credentials from an upstream response", {
          plugin: name,
        });
      },
    });
    return inProcessBrokeredPush({
      revision: identity.sha256 ?? `${name}@${manifest.version}`,
      schema,
      config: () => live.value,
      broker,
      brokered,
    });
  };

  // One row per declared route (plan task 3.2a): the kernel table is built from the reviewed
  // declarations; `ctx.http.registerRouter` binds handlers to them. An unbound row answers 501.
  // A route schema must stay within the isolated schema subset (the kernel validates requests
  // with it): one outside refuses the extension's load.
  const routeRows = new Map<string, Route>();
  for (const [key, declaration] of declaredRoutes) {
    for (const part of ["params", "query", "body"] as const) {
      const schema = declaration.schema?.[part];
      if (schema === undefined) continue;
      try {
        assertIsolatedToolSchema(schema);
      } catch {
        throw new Error(
          `plugin ${name}: permissions.http route "${key}" schema.${part} is outside the supported JSON Schema subset`,
        );
      }
    }
    const { access } = declaration;
    const route: Route = {
      plugin: name,
      method: declaration.method,
      path:
        access === "member" || access === "admin"
          ? `/plugins/${name}/orgs/:orgId${declaration.path}`
          : `/plugins/${name}${declaration.path}`,
      access,
      declaration,
      ...(identity.inProcess === false && { isolated: true }),
      handler: undefined,
      verifyEmbed: verifyEmbedToken,
    };
    routeRows.set(key, route);
    routes.push(route);
    ledger.add({
      kind: "route",
      key,
      dispose: async () => {
        const i = routes.indexOf(route);
        if (i >= 0) routes.splice(i, 1);
      },
    });
  }

  const channelVersionKey = perms.channelCredentials?.length
    ? deps.keyring.deriveKey("channel-config-version").current
    : undefined;
  let platformFetch: PlatformBoundFetch | undefined;
  let channelFetch: KernelExtensionNet["fetch"] | undefined;
  let modelSend: PlatformTransport | undefined;
  const gateway = modelRoute(name, perms);
  const gatewayLevels = gateway && fieldLevels(manifest.config?.deployment);
  const modelGateway =
    identity.inProcess === false && gateway && privateEndpointDeclared(gateway.alias) && deps.net
      ? createModelGateway({
          route: gateway,
          read: () => live.value,
          origin: () => platformOrigin(gateway, deps.net?.config.get().net.privateEndpoints),
          declarations: perms.credentialPlacements ?? [],
          send: (request, current) => {
            if (!modelSend) throw new Error(gateway.error);
            return modelSend(request, current);
          },
          generation: () => lease?.current()?.generation,
          grant: async (key) => {
            if (
              gatewayLevels?.get(gateway.field) !== "override" ||
              gatewayLevels.get(gateway.model.key) !== "override" ||
              !lease ||
              !(await lease.confirm(key))
            )
              throw new Error(gateway.error);
            return lease.signal(key);
          },
          warn: (orgId, reason) => deps.log.warn(gateway.error, { plugin: name, orgId, reason }),
        })
      : undefined;
  function channelHost() {
    if (!perms.channelCredentials || !channelVersionKey) throw new Error("No channel policy");
    return {
      net: channelFetch ? { ...ctx.net, fetch: channelFetch } : ctx.net,
      platformFetch,
      network: perms.network ?? [],
      declarations: perms.channelCredentials,
      fixture: identity.channelFixture,
      org: () => {
        const scope = currentScope();
        if (scope?.kind !== "org") throw new Error("Channel requires an organization");
        return scope.orgId;
      },
      deployment: () => live.value,
      version: (value: unknown) =>
        createHmac("sha256", channelVersionKey)
          .update(
            JSON.stringify([
              name,
              identity.sha256 ?? identity.revision?.sha512 ?? manifest.version,
              value,
            ]),
          )
          .digest("hex"),
      grant: async (key: string) => {
        if (!lease || !(await lease.check(key))) return refuse(key);
        return leaseSignal(key);
      },
    };
  }
  // Capture the kernel transport before setup. A plugin replacing ctx.net.fetch never sees a signature.
  let signedFetch: KernelExtensionNet["fetch"] | undefined;
  async function withDiscovery<T>(args: ModelCallOptions, run: (op: ArkDiscovery) => Promise<T>) {
    const { orgId } = args;
    const read = async () =>
      orgId === undefined
        ? { ok: true as const, source: "platform" as const, config: live.value }
        : withOrgScope(orgId, () => deps.arkConfig?.(orgId, name));
    const snapshot = structuredClone(await read());
    const raw = snapshot?.ok ? snapshot.config : undefined;
    const controller = new AbortController();
    const link = linkSignals([controller.signal, args.signal, lifecycle.signal]);
    try {
      const same =
        snapshot?.ok === true && isDeepStrictEqual(withoutPaths(raw, hiddenPaths), args.config);
      const discovery = arkDiscovery(same ? raw : undefined, {
        signal: link.signal,
        grant: async () =>
          !!lease &&
          same &&
          isDeepStrictEqual(snapshot, await read()) &&
          (await lease.confirm(ARK_DISCOVERY_KEY)) &&
          (await lease.confirm(`provides:${MODEL_PROVIDER_EXTENSION_POINT_V2}`)) &&
          lease.confirmedAllows(ARK_DISCOVERY_KEY),
        send: async (url, init) => {
          if (!signedFetch) throw new Error("Ark transport unavailable");
          return signedFetch(
            url,
            init,
            { ...(orgId !== undefined && { orgId }), publicOnly: true },
            undefined,
            undefined,
            leaseSignal(ARK_DISCOVERY_KEY),
          );
        },
      });
      return await run(discovery);
    } finally {
      controller.abort();
      link.dispose();
    }
  }
  function withArkListing(provider: ModelProvider): ModelProvider {
    const shell = Object.create(provider) as ModelProvider;
    Object.defineProperty(shell, "listModels", {
      value: (opts: ModelCallOptions = {}) =>
        withDiscovery(opts, (arkDiscovery) => provider.listModels({ ...opts, arkDiscovery })),
    });
    return shell;
  }
  const ctx: Omit<KernelExtensionContext, GatedKey> = {
    ...(identity.inProcess === false &&
      name === "device-local" &&
      perms.dialIn &&
      deps.devices?.connected && {
        refreshConnectionReport: deps.devices.connected.bind(deps.devices),
      }),
    ...(identity.inProcess === false && scopedSecrets !== undefined && { scopedSecrets }),
    ...(modelGateway && { modelGateway }),
    ...(identity.inProcess === false &&
      deps.net !== undefined &&
      perms.pushDelivery?.length && {
        pushEgress: createPushEgress(deps.net, lifecycle.signal, { isolated: true }),
        checkPushPermission: pushPermission,
      }),
    ...(identity.inProcess === false &&
      perms.identityPolicy !== undefined && {
        async identityExchangeGrant(key: string) {
          if (
            !lease ||
            !perms.identityPolicy ||
            (identityExchangeKey(perms.identityPolicy) !== key &&
              identityTenantExchangeKey(perms.identityPolicy) !== key)
          ) {
            return refuse(key);
          }
          await revoked(key);
          return leaseSignal(key);
        },
      }),
    kv: leased(createKv(deps.redis, name, deps.beforeKvWrite), "permissions.kv"),
    lock: {
      // record the lease taken: the instance's disposal releases it if still held; the
      // extension's own release clears the record
      async acquire(key, opts) {
        await revoked("permissions.lock");
        const held = await lock.acquire(key, opts);
        if (!held) return null;
        const settle = ledger.add({ kind: "lease", key, dispose: () => held.release() });
        return {
          renew: () => held.renew(),
          async release() {
            settle();
            await held.release();
          },
        };
      },
    },
    // A private endpoint alias requires both its declaration and its revision grant.
    net: deps.net
      ? createExtensionNet({
          ...deps.net,
          log: deps.log,
          plugin: name,
          signal: lifecycle.signal,
          privateEndpointDeclared,
          bindChannelFetch(fetch) {
            channelFetch = fetch;
          },
          ...(modelGateway && {
            bindPlatform(send: PlatformTransport) {
              modelSend = send;
            },
          }),
          ...(!gateway &&
            route &&
            privateEndpointDeclared(route.alias) &&
            platformField(manifest.config?.deployment)(route.field) && {
              bindPlatform(send: PlatformTransport) {
                platformFetch = bindPlatformRoute(
                  route,
                  () => (live.value as Record<string, unknown>)?.[route.field],
                  send,
                );
              },
            }),
          deviceEngineGrant: async (engine) => {
            const key = DEVICE_ENGINE_KEY_PREFIX + engine;
            if (!netKeys?.has(key) || !lease || !(await lease.confirm(key))) {
              auditDenial(key);
              return;
            }
            return lease.signal(key);
          },
          reuseConnections: true,
          ...(identity.inProcess === false && { isolated: true }),
          privateEndpointDenied: (alias, reason) =>
            auditDenial(`${reason} ${PRIVATE_ENDPOINT_KEY_PREFIX}${alias}`),
          privateEndpointGranted: async (alias) => {
            if (!lease) return { allowed: false, reason: "unavailable" };
            const key = `${PRIVATE_ENDPOINT_KEY_PREFIX}${alias}`;
            if (await lease.check(key)) return { allowed: true, signal: lease.signal(key) };
            const refusal = lease.refusalOf(key);
            return { allowed: false, reason: refusal === "undeclared" ? "ungranted" : refusal };
          },
        })
      : {
          async fetch() {
            throw new Error(`plugin ${name}: ctx.net is not available`);
          },
          ...unavailableUpgrades(() => new Error(`plugin ${name}: ctx.net is not available`)),
        },
    bus: {
      async publish(topic, payload) {
        await revoked("permissions.bus");
        return bus.publish(topic, payload);
      },
      async subscribe(topic, handler) {
        await revoked("permissions.bus");
        const closedError = () =>
          new Error(`plugin ${name}: ctx is closed; bus.subscribe is not allowed after close`);
        if (closing || ledger.sealed) throw closedError();
        // a message is not delivered while the lease does not serve permissions.bus
        const un = await bus.subscribe(
          topic,
          gate(handler, "permissions.bus", "promise", () => undefined as never),
        );
        // 订阅期间 ctx 被关闭 / 实例开始撤销：账已封，这里自己退订，不留下无人管的订阅
        if (closing || ledger.sealed) {
          await un();
          throw closedError();
        }
        const settle = ledger.add({ kind: "bus", key: topic, dispose: un });
        return async () => {
          settle();
          await un();
        };
      },
    },
    queue: {
      define(qname, handler, o) {
        // a worker is a handle under permissions.queue: the manifest must declare it
        if (!perms.queue) refuse("permissions.queue", "permissions.queue", "undeclared");
        queue.define(qname, handler, o);
        ledger.add({
          kind: "queue",
          key: qname,
          dispose: () => queue.stopWorker(qname, drainDeadline),
        });
      },
      // ctx/queue.ts's own add (a free function), behind the revocation check
      add: ((enqueue: typeof queue.add) =>
        (async (...args: Parameters<typeof queue.add>) => {
          await revoked("permissions.queue");
          return enqueue(...args);
        }) as typeof queue.add)(queue.add),
    },
    db: guardDb(
      (identity.db ?? deps.db).withSchema(pluginSchemaName(name)),
      name,
      effectTransactions,
    ),
    hasEffectQueue: queue.hasDefined,
    checkQueuePermission,
    dispatchEffectQueue: queue.dispatchEffect,
    outbox: { add: addOutbox },
    oweQueueJob,
    admitStagedEffect,
    http: {
      registerRouter(handlers) {
        if (typeof handlers !== "object" || handlers === null) {
          throw new Error(`plugin ${name}: http.registerRouter takes an object of handlers`);
        }
        for (const [key, handler] of Object.entries(handlers)) {
          const route = routeRows.get(key);
          if (route === undefined) {
            deny(`permissions.http ${key}`);
            continue;
          }
          if (route.handler !== undefined || route.socket !== undefined) {
            throw new Error(`plugin ${name}: duplicate route ${key}`);
          }
          const permission = `permissions.http.${route.access}:${key}`;
          if (route.declaration.response === "websocket") {
            const socketHandler =
              typeof handler === "object" && handler !== null && "websocket" in handler
                ? handler.websocket
                : undefined;
            if (typeof socketHandler !== "function") {
              throw new Error(
                `plugin ${name}: websocket route "${key}" binds { websocket: handler }`,
              );
            }
            route.socket = !lease
              ? socketHandler
              : async (socket, req, caller, input) => {
                  if (!(await dispatchable([permission]))) {
                    throw new Error(`The ${name} route's permission is not confirmed`);
                  }
                  return socketHandler(socket, req, caller, input);
                };
            continue;
          }
          if (typeof handler !== "function") {
            throw new Error(`plugin ${name}: route "${key}" handler must be a function`);
          }
          route.handler = !lease
            ? handler
            : async (req, caller, input) => {
                if (!(await dispatchable([permission]))) {
                  return Response.json(
                    {
                      error: {
                        code: "extension.unavailable",
                        message: `The ${name} route cannot be served right now: its permission is not confirmed`,
                      },
                    },
                    { status: 503 },
                  );
                }
                return handler(req, caller, input);
              };
        }
      },
    },
    tools: {
      register(spec, handler, opts) {
        if (toolsSealed) {
          throw new Error(
            `plugin ${name}: tools.register is only allowed during setup; setup has completed`,
          );
        }
        const problems = validateToolSpec(spec);
        if (problems.length > 0) {
          throw new Error(`plugin ${name}: invalid tool spec: ${problems.join("; ")}`);
        }
        if (!declaredTools.has(spec.name)) deny(`permissions.tools ${spec.name}`);
        if (typeof handler !== "function") {
          throw new Error(`plugin ${name}: tool "${spec.name}" handler must be a function`);
        }
        const watch = opts?.watch;
        if (watch !== undefined && typeof watch !== "function") {
          throw new Error(`plugin ${name}: tool "${spec.name}" watch must be a function`);
        }
        if (registeredTools.some((t) => t.spec.name === spec.name)) {
          throw new Error(`plugin ${name}: duplicate tool "${spec.name}"`);
        }
        const toolKey = `permissions.tools:${spec.name}`;
        const silentKey = `${SILENT_TOOL_KEY_PREFIX}${spec.name}`;
        const gated: RegisteredTool["handler"] = async (input, call, silent) => {
          if (!(await dispatchable([toolKey]))) refuseDispatch(toolKey);
          if (
            silent !== undefined &&
            (silent.key !== silentKey ||
              !silent.isCurrent(silent.generation) ||
              !lease?.confirmedAllows(silent.key))
          ) {
            throw new ToolError(
              `Silent invocation for ${spec.name} is no longer authorized. Retry the tool call to apply the current policy.`,
              { kind: "unavailable" },
            );
          }
          return handler(input, call);
        };
        const tool: RegisteredTool = {
          spec,
          handler: lease ? gated : handler,
          ...(watch !== undefined && { watch: gate(watch, toolKey) }),
        };
        registeredTools.push(tool);
        ledger.add({
          kind: "tool",
          key: spec.name,
          dispose: async () => {
            const i = registeredTools.indexOf(tool);
            if (i >= 0) registeredTools.splice(i, 1);
          },
        });
      },
    },
    // Setup checks (setup guides v2 §10.2): only during setup, only ids declared in
    // permissions.setupChecks (an undeclared or malformed id is a denial, audited); the kernel's
    // SetupChecksService runs them (bounded, cached, redacted).
    setup: {
      check(id: string, def: SetupCheckDefinition) {
        if (toolsSealed) {
          throw new Error(
            `plugin ${name}: setup.check is only allowed during setup; setup has completed`,
          );
        }
        if (typeof id !== "string" || !SETUP_CHECK_ID_RE.test(id) || !declaredSetupChecks.has(id)) {
          // the item names the id only when it has the id shape (an audit row never carries
          // arbitrary extension text)
          deny(
            `permissions.setupChecks ${typeof id === "string" && SETUP_CHECK_ID_RE.test(id) ? id : "(invalid id)"}`,
          );
        }
        if (setupChecks.has(id)) {
          throw new Error(`plugin ${name}: duplicate setup check "${id}"`);
        }
        if (typeof def !== "object" || def === null) {
          throw new Error(`plugin ${name}: setup check "${id}" needs a definition object`);
        }
        // read once: what runs later is exactly what was checked here
        const place: unknown = def.place;
        const run: unknown = def.run;
        if (!(SETUP_GUIDE_PLACES as readonly unknown[]).includes(place)) {
          throw new Error(
            `plugin ${name}: setup check "${id}" place must be one of ${SETUP_GUIDE_PLACES.join(", ")}`,
          );
        }
        if (typeof run !== "function") {
          throw new Error(`plugin ${name}: setup check "${id}" run must be a function`);
        }
        const check: RegisteredSetupCheck = Object.freeze({
          place: place as SetupGuidePlace,
          run: gate(
            place === "channel-connection" && perms.channelCredentials?.length
              ? (args: SetupCheckArgs) =>
                  brokeredChannelCheck(channelHost(), id, args, run as RegisteredSetupCheck["run"])
              : place === "extension-deployment" && perms.arkDiscovery
                ? (args: SetupCheckArgs) =>
                    withDiscovery({ config: args.config, signal: args.signal }, (arkDiscovery) =>
                      (run as RegisteredSetupCheck["run"])({ ...args, arkDiscovery }),
                    )
                : (run as RegisteredSetupCheck["run"]),
            `${SETUP_CHECK_KEY_PREFIX}${id}`,
          ),
        });
        setupChecks.set(id, check);
        ledger.add({
          kind: "setup.check",
          key: id,
          dispose: async () => {
            if (setupChecks.get(id) === check) setupChecks.delete(id);
          },
        });
      },
    },
    hooks: {
      on(mount, handler, opts) {
        if (toolsSealed) {
          throw new Error(
            `plugin ${name}: hooks.on is only allowed during setup; setup has completed`,
          );
        }
        // not-available / malformed registrations are programming errors, not permission denials
        checkHookRegistration(name, mount, handler, opts);
        if (!declaredHooks.has(mount)) deny(`permissions.hooks ${mount}`);
        // M-1: deployment state learns policy mounts from the manifest, so they must be declared
        if (opts.mode === "policy" && !declaredPolicyHooks.has(mount)) {
          deny(`permissions.policyHooks ${mount}`);
        }
        const hookKeys =
          opts.mode === "policy"
            ? [`permissions.hooks:${mount}`, `${POLICY_HOOK_KEY_PREFIX}${mount}`]
            : [`permissions.hooks:${mount}`];
        const inner = handler as unknown as (...args: unknown[]) => Promise<unknown>;
        // an unconfirmed policy hook denies (its mount stays expected: fail closed); an observe
        // hook sees nothing
        const gatedHook = (async (...args: unknown[]) => {
          if (!(await dispatchable(hookKeys))) {
            return opts.mode === "policy"
              ? { deny: `The ${name} hook permission on ${mount} is not confirmed` }
              : undefined;
          }
          const result = await inner(...args);
          // A decision cannot outlive the mount's authority, even if the invalidation hint was lost.
          if (opts.mode === "policy" && lease) {
            for (const key of hookKeys) if (!(await lease.check(key))) refuseDispatch(key);
          }
          return result;
        }) as unknown as HookHandler<AvailableHook>;
        const hook: RegisteredHook = {
          mount: mount as AvailableHook,
          handler: lease ? gatedHook : (handler as HookHandler<AvailableHook>),
          mode: opts.mode,
        };
        registeredHooks.push(hook);
        ledger.add({
          kind: "hook",
          key: mount,
          dispose: async () => {
            const i = registeredHooks.indexOf(hook);
            if (i >= 0) registeredHooks.splice(i, 1);
          },
        });
      },
    },
    ui: {
      view(id, render) {
        const gated = typeof render === "function" ? trackUi(render, uiViewKey(id)) : render;
        uiReg.view(id, gated);
        ledger.add({
          kind: "ui.view",
          key: id,
          dispose: async () => {
            if (uiReg.views.get(id) === gated) uiReg.views.delete(id);
          },
        });
      },
      action(id, handler) {
        const gated =
          typeof handler === "function"
            ? trackUi(handler, uiViewKey(id), `ui.action:${id}`)
            : handler;
        uiReg.action(id, gated);
        ledger.add({
          kind: "ui.action",
          key: id,
          dispose: async () => {
            if (uiReg.actions.get(id) === gated) uiReg.actions.delete(id);
          },
        });
      },
      query(id, handler) {
        const gated =
          typeof handler === "function"
            ? trackUi(handler, `${UI_COMPONENT_KEY_PREFIX}${id}`, `ui.query:${id}`)
            : handler;
        uiReg.query(id, gated);
        ledger.add({
          kind: "ui.query",
          key: id,
          dispose: async () => {
            if (uiReg.queries.get(id) === gated) uiReg.queries.delete(id);
          },
        });
      },
      // Verify the target before publishing a refresh hint. Platform pages use their own stream.
      async invalidate(target) {
        const t = uiReg.target(target, platformUi);
        // `queries`: the contribution's component queries are refetched too (full pages spec §4.1)
        const msg: UiBusMessage = {
          kind: "ui",
          plugin: name,
          contribution: t.contribution,
          queries: true,
        };
        if (t.scope === "platform") {
          await kernelBus.publish(PLATFORM_UI_TOPIC, msg);
          return;
        }
        const scope = currentScope();
        const allowed =
          (scope?.kind !== "org" || scope.orgId === t.orgId) &&
          (await withOrgScope(t.orgId, () =>
            invalidateTargetOk(deps.db, name, t.orgId, t.conversationId),
          ));
        if (!allowed) {
          deps.log.debug?.(
            "plugin ui invalidate ignored: plugin not enabled or conversation not in org",
            {
              plugin: name,
              orgId: t.orgId,
              ...(t.conversationId !== undefined && { conversationId: t.conversationId }),
              contribution: t.contribution,
            },
          );
          return;
        }
        await kernelBus.publish(
          t.conversationId !== undefined
            ? conversationTopic(t.conversationId)
            : orgUiTopic(t.orgId),
          msg,
        );
      },
      verifyEmbedToken,
    },
    provide(extensionPoint, impl) {
      if (extensionPoint === "device-provider@1") throw new Error(LEGACY_DEVICE_PROVIDER_ERROR);
      if (!manifest.provides.includes(extensionPoint)) {
        throw new Error(
          `plugin ${name}: provided extension point ${extensionPoint} not declared in provides`,
        );
      }
      if (provided.has(extensionPoint)) {
        throw new Error(
          `plugin ${name}: extension point ${extensionPoint} provided more than once`,
        );
      }
      const checked =
        extensionPoint === FILE_PREVIEW_EXTENSION_POINT
          ? checkFilePreviewProvider(manifest, impl, uiResolution, deps.log)
          : extensionPoint === DEVICE_PROVIDER_EXTENSION_POINT
            ? checkDeviceProvider(name, impl, manifest.permissions?.dialIn)
            : extensionPoint === OBJECT_STORE_EXTENSION_POINT
              ? checkObjectStoreProvider(name, impl)
              : impl;
      // every call into the provider passes the gate of its provides key
      const gated = gateProvider(
        extensionPoint === CHANNEL_EXTENSION_POINT && perms.channelCredentials?.length
          ? brokeredChannel(checked as Channel, channelHost())
          : checked,
        extensionPoint,
      );
      const served =
        extensionPoint === PUSH_PROVIDER_EXTENSION_POINT
          ? brokeredPush(gated)
          : extensionPoint === MODEL_PROVIDER_EXTENSION_POINT_V2 && perms.arkDiscovery
            ? withArkListing(gated as ModelProvider)
            : gated;
      // the gate and the push broker serve other objects than `impl` (gateProvider's shell is an
      // Object.create of it): they keep its isolated mark, so callers get the lane start budget
      if (
        typeof impl === "object" &&
        impl !== null &&
        typeof served === "object" &&
        served !== null
      ) {
        inheritIsolatedPoint(impl, served);
      }
      provided.set(extensionPoint, served);
      ledger.add({
        kind: "provide",
        key: extensionPoint,
        dispose: async () => {
          if (provided.get(extensionPoint) === served) provided.delete(extensionPoint);
        },
      });
    },
    signal: lifecycle.signal,
    // a getter: a hot field change replaces the value in place (C10), read when the extension
    // uses it
    get config(): unknown {
      return extensionConfig();
    },
    log: {
      info: (msg, fields) => deps.log.info(msg, tag(fields)),
      warn: (msg, fields) => deps.log.warn(msg, tag(fields)),
      error: (msg, fields) => deps.log.error(msg, tag(fields)),
    },
    routes,
    provided,
    registeredTools,
    registeredHooks,
    uiResolution,
    uiViews: uiReg.views,
    uiActions: uiReg.actions,
    uiQueries: uiReg.queries,
    setupChecks,
    serviceEventHandlers,
    ledger,
    draining: draining.signal,
    pauseWorkers: () => queue.pauseWorkers(),
    async beginDispose(deadline) {
      drainDeadline = deadline;
      disposing = true;
      draining.abort();
      await queue.pauseWorkers();
    },
    drainQueues: (deadline) => queue.drainWorkers(deadline),
    abort() {
      if (!lifecycle.signal.aborted) lifecycle.abort();
    },
    sealTools() {
      toolsSealed = true;
      uiReg.seal();
      if (lease) withdraw(lease.refusedKeys());
    },
    async refreshLeaseAfterSetup() {
      await lease?.refreshAfterSetup();
    },
    /** 幂等：重复 / 并发调用共享同一次关闭。 */
    close() {
      closing ??= (async () => {
        if (!lifecycle.signal.aborted) lifecycle.abort();
        // no revocation callback reaches an instance that is closing; its checks stay right
        drafts?.close();
        lease?.detach();
        await ledger.disposeAll((r, err) =>
          deps.log.warn("plugin registration dispose failed", {
            plugin: name,
            kind: r.kind,
            key: r.key,
            err,
          }),
        );
        try {
          // the queue jobs still finishing keep their permissions: the lease closes after them
          await queue.close();
          await Promise.allSettled([...audits]);
        } finally {
          lease?.close();
          await identity.db?.destroy();
        }
      })();
      return closing;
    },
  };
  // secrets / storage / models / dialIn / devices / deviceAccess / triggers / inbox / agents /
  // conversations / people: a plain property when declared; otherwise a non-enumerable getter
  // that throws, so spreading or printing ctx triggers no denial and no audit
  const gated = (key: GatedKey, api: unknown, item = `permissions.${key}`): void => {
    if (api) {
      Object.assign(ctx, { [key]: api });
      return;
    }
    Object.defineProperty(ctx, key, {
      get: () => deny(item),
      enumerable: false,
      configurable: false,
    });
  };
  if (perms.arkDiscovery) signedFetch = ctx.net.fetch.bind(ctx.net);
  gated("secrets", secretsApi);
  gated("storage", storageApi);
  gated("models", modelsApi);
  gated("dialIn", dialInApi);
  gated("devices", devicesApi, `provides ${DEVICE_PROVIDER_EXTENSION_POINT}`);
  gated("deviceAccess", deviceAccessApi);
  if (loopbackListingSupport) Object.assign(ctx, { loopbackListing: loopbackListingSupport });
  if (deviceAccessFor) setRouteDeviceAccess(ctx, (route) => deviceAccessFor(route));
  gated("triggers", triggersApi);
  gated("inbox", inboxApi);
  gated("agents", agentsApi);
  gated("conversations", conversationsApi);
  gated("people", peopleApi);
  return ctx as KernelExtensionContext;
}

/**
 * A `file-preview@1` provider must be valid when it is provided (setup fails otherwise): the shape
 * ({@link validateFilePreviewProvider}), and every `embed` names a ui contribution of this extension
 * with `kind: "embed"` that resolved to the slot `file.preview`. A previewer whose embed names an embed contribution dropped at load (unknown slot or
 * slot version, UI slots spec §3.2) is left out instead, with one warn per load: the returned
 * provider is what the kernel serves.
 */
function checkFilePreviewProvider(
  manifest: ExtensionManifest,
  impl: unknown,
  ui: UiResolution,
  log: KernelDeps["log"],
): unknown {
  const problems = validateFilePreviewProvider(impl);
  if (problems.length > 0) {
    throw new Error(
      `plugin ${manifest.name}: invalid ${FILE_PREVIEW_EXTENSION_POINT} provider: ${problems.join("; ")}`,
    );
  }
  const embeds = new Set(
    ui.resolved
      .filter((r) => r.contribution.kind === "embed" && r.slot.id === "file.preview")
      .map((r) => r.contribution.id),
  );
  const droppedEmbeds = new Map(
    ui.dropped
      .filter((d) => manifest.ui?.some((c) => c.id === d.id && c.kind === "embed"))
      .map((d) => [d.id, d] as const),
  );
  const provider = impl as FilePreviewProvider;
  const kept: FilePreviewer[] = [];
  const dropped: { previewer: string; embed: string; ref: string; reason: string }[] = [];
  provider.previewers.forEach((p, i) => {
    if (p.embed === undefined || embeds.has(p.embed)) {
      kept.push(p);
      return;
    }
    const d = droppedEmbeds.get(p.embed);
    if (d !== undefined) {
      dropped.push({ previewer: p.id, embed: p.embed, ref: d.ref, reason: d.reason });
      return;
    }
    problems.push(
      `previewers[${i}].embed "${p.embed}" is not a ui contribution { kind: "embed", slot: "file.preview" }`,
    );
  });
  if (problems.length > 0) {
    throw new Error(
      `plugin ${manifest.name}: invalid ${FILE_PREVIEW_EXTENSION_POINT} provider: ${problems.join("; ")}`,
    );
  }
  if (dropped.length === 0) return impl;
  log.warn("plugin file previewers dropped", {
    plugin: manifest.name,
    version: manifest.version,
    previewers: dropped,
  });
  return { ...provider, previewers: kept } satisfies FilePreviewProvider;
}
