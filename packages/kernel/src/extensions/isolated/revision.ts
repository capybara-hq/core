import { randomUUID } from "node:crypto";
import type {
  Channel,
  DevicePersonHandle,
  DeviceProvider,
  DeviceRef,
  DeviceReport,
  LowerCeiling,
  MachineConsent,
} from "@capybara-hq/plugin-sdk";
import {
  type AvailableHook,
  type ContextProvider,
  type ConversationTarget,
  type ConversationTargetInfo,
  type Directory,
  type ExtensionManifest,
  type ExtensionPointRef,
  ExtensionPointUnavailableError,
  extensionPointRefs,
  type FilePreviewProvider,
  HOOKS_AVAILABLE,
  type HookHandler,
  type HttpPermission,
  type IdentitySource,
  identityExchangeKey,
  identityTenantExchangeKey,
  MODEL_PROVIDER_EXTENSION_POINT_V2,
  type PluginExtensionSection,
  POLICY_HOOKS,
  parseConversationTargetResult,
  type RouteCaller,
  type RouteHandler,
  type RouteInput,
  routeKey,
  type SetupCheckArgs,
  type SetupCheckResult,
  type ToolCallContext,
  type ToolHandler,
  type ToolWatcher,
  type UiActionArgs,
  type UiActionResult,
  type UiQueryArgs,
  type UiRenderArgs,
  type UiView,
  type UsageCounterProvider,
  type WebFetchPage,
  type WebFetchProvider,
  type WebSearchProvider,
} from "@capybara-hq/plugin-sdk";
import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";
import pg from "pg";
import { z } from "zod";
import { channelSchema } from "../../channels/broker.js";
import { secretValues, withoutSecrets } from "../../config/fields.js";
import type { KernelExtensionContext } from "../../ctx/create-ctx.js";
import { checkDeviceProvider } from "../../ctx/device-provider-check.js";
import {
  assertExtensionSchemaOwner,
  assertExtensionSession,
  type ExtensionDbConnection,
  pluginSchemaName,
} from "../../db/extension-db.js";
import type { ExtensionDbCredentials } from "../../db/extension-db-pool.js";
import { assertSameMigrationDatabase } from "../../db/migrator.js";
import { personOf } from "../../device-access/person-handles.js";
import { serviceEventAttemptSignal } from "../../device-access/service-event-attempt.js";
import { isolatedConnections } from "../../dial-in/isolated-connections.js";
import { ApiError } from "../../errors.js";
import { asPlatform, currentScope, withOrgScope } from "../../infra/database/org-scope.js";
import type { RlsMode } from "../../infra/database/scoped-dialect.js";
import { linkSignals } from "../../linked-signal.js";
import { createRedactor } from "../../log.js";
import { logContext } from "../../log-context.js";
import { platformHiddenPaths } from "../../net/platform-routes.js";
import { packagePath } from "../../packages/tgz.js";
import { withoutPaths } from "../../push/credential-mask.js";
import {
  BROKERED_PUSH_SEND,
  type KernelPushProvider,
  PushProxyUnsupportedError,
} from "../../push/isolated-delivery.js";
import { isNetworkRepublishRequired } from "../../sandbox/network-republish.js";
import type { BoundDeviceCall } from "../../sandbox/provider-dispatch.js";
import type { ExecCredentials } from "../../sandbox/provider-transports/credentials.js";
import {
  dockerServiceMethods,
  isDockerFrameRefusal,
} from "../../sandbox/provider-transports/docker.js";
import type { LocalGateway } from "../../sandbox/provider-transports/local.js";
import { servesDialIn } from "../../sandbox/providers.js";
import { BOUND_STREAM_MARKER_MARGIN_MS, isStreamBinding } from "../../sandbox/stream-binding.js";
import { toolCallDeadlines } from "../../tools/call-deadline.js";
import { callScopeOf } from "../../tools/call-scope.js";
import { canonicalJson } from "../../tools/canonical-json.js";
import { UI_CALL_TIMEOUT_MS, UI_QUERY_TIMEOUT_MS } from "../../ui/time-limits.js";
import { currentRouteDeadline, currentViewer } from "../../ui/viewer-binding.js";
import { untilAborted } from "../../until-aborted.js";
import type { RevisionIdentity } from "../revision-grants.js";
import { closeByKernel, ROUTE_SOCKET_CLOSE } from "../routes/socket.js";
import {
  assertIsolatedSection,
  assertIsolatedToolSchema,
  type IsolatedSectionGrant,
  isolatedDeploymentSchema,
  isolatedDeviceProvider,
  isolatedEndpointSchema,
} from "./admission.js";
import { IsolatedGrantUncertain, type IsolatedInvocationGrant } from "./authorization.js";
import { type BrokerOptions, createIsolatedBroker } from "./broker.js";
import { type ChildCallback, deviceControlFor, ISOLATED_MAX_CALLBACKS } from "./child-protocol.js";
import {
  CHANNEL_TERM_REQUESTS,
  ChannelExchange,
  type ChannelMethod,
  channelCodec,
  channelDescriptor,
  methods as channelMethods,
  channelReply,
} from "./codecs/channel.js";
import { CONNECTOR_CALLBACKS, connectorCodec } from "./codecs/connector.js";
import { contextCodec, contextReply, contextRequest } from "./codecs/context.js";
import type { TargetDispatch } from "./codecs/conversation-target.js";
import {
  type CounterReportAdapter,
  counterAck,
  counterCodec,
  counterReadReply,
  counterReadRequest,
  counterRequest,
} from "./codecs/counter.js";
import { DEVICE_ACCESS_ROUTE_BUDGET_MS } from "./codecs/device-access.js";
import {
  type DeviceHostMethod,
  deviceCallArgs,
  invokeDeviceMethod,
  isDeviceWorkMethod,
  sandboxNameOf,
} from "./codecs/device-arguments.js";
import {
  type DeviceCall,
  deviceProviderCodec,
  parseDeviceCall,
  parseDeviceDescriptor,
  parseDeviceOutcome,
} from "./codecs/device-provider.js";
import { decodeDeviceError, encodeDeviceBrokerError } from "./codecs/device-provider-errors.js";
import { directoryCodec, directoryReply, directoryRequest } from "./codecs/directory.js";
import {
  filePreviewCodec,
  previewInvocationRequest,
  previewMetadata,
  previewReply,
  previewSources,
} from "./codecs/file-preview.js";
import { policyDecision, policyRequest } from "./codecs/hooks.js";
import {
  decodeHttpResponse,
  encodeHttpRequest,
  type HttpRequestFrame,
  httpWrittenReply,
  IsolatedHttpBodyTooLarge,
} from "./codecs/http.js";
import {
  checkIdentityAuthorizeUrl,
  IdentityJwks,
  IdentityProbeLimiter,
  IsolatedIdentityRefused,
  identityConfig,
  identityExchange,
  identitySourceCodec,
  isolatedIdentityRevision,
  probeIdentityPolicy,
} from "./codecs/identity-source.js";
import {
  CODEC_RPC_CEILING_MS,
  CODEC_SINK_MAX_BYTES,
  CodecInvocation,
  type CodecMethod,
  CodecRegistry,
  type CodecSinkBudget,
} from "./codecs/index.js";
import { objectStoreCodec } from "./codecs/object-store.js";
import {
  configuredReply,
  type ProviderConfigured,
  projectProviderConfig,
} from "./codecs/provider-config.js";
import {
  pushApps,
  pushAppsRequest,
  pushDeliveryRequest,
  pushProviderCodec,
  pushReply,
} from "./codecs/push-provider.js";
import {
  parseBytes,
  SERVICE_EVENT_CODEC_MS,
  targetCodec,
  targetMethods,
} from "./codecs/target-wire.js";
import {
  type TriggerSourceWithDeadline,
  triggerDeclarations,
  triggerLink,
  triggerLinkRequest,
  triggerSourceCodec,
  triggerVisibilityBatches,
  triggerVisible,
} from "./codecs/trigger-source.js";
import {
  fetchReply,
  fetchRequest,
  netLimitError,
  sinkFullError,
  WEB_FETCH_DEFAULT_CHARS,
  WEB_FETCH_NET_LIMIT,
  webFetchChars,
  webFetchCodec,
  webFetchSinkBytes,
} from "./codecs/web-fetch.js";
import { searchReply, searchRequest, webSearchCodec } from "./codecs/web-search.js";
import { isIsolatedPoint, LANE_COLD_START_BUDGET_MS, markIsolatedPoint } from "./cold-start.js";
import { connectDevice } from "./connected-device.js";
import { type ConnectorPin, type ConnectorSend, isolatedConnector } from "./connector-adapter.js";
import { ConfigCredentialBroker, type CredentialConfig } from "./credential-broker.js";
import {
  type DockerRowDeps,
  deviceEngineRows,
  dockerServiceDispatch,
  hasDockerRow,
} from "./device-docker-host.js";
import type { E2bRowDeps } from "./device-e2b-host.js";
import {
  hasKubernetesRow,
  type KubernetesHost,
  type KubernetesImages,
  reviewedKubernetesImages,
  takeKubernetesRow,
} from "./device-kubernetes-host.js";
import {
  type DeviceEngine,
  dispatchDeviceStep,
  runDeviceBroker,
} from "./device-provider-broker.js";
import {
  DEVICE_STREAM_MAX_LIFETIME_MS,
  DeviceStreamHold,
  reserveLaneStream,
  reserveOrgStream,
} from "./device-provider-stream.js";
import {
  diagnosticCall,
  publishPreflight,
  stageEnd,
  stageStamp,
  stageStart,
  timeGrantCheck,
  timeStage,
  traceKernelQueries,
  tracePreflight,
} from "./diagnostics.js";
import { reviewedE2bConfig } from "./e2b-config.js";
import { e2bDispatch } from "./e2b-work.js";
import { type AdmissionIdentity, fairnessKey, type OrgAdmissionPolicy } from "./fair-queue.js";
import { HttpExchange } from "./http-exchange.js";
import {
  type BrokerCall,
  CANCELLATION_GRACE_MS,
  type Invocation,
  type IsolatedConnectorCallScope,
  type IsolatedExtensionQuota,
  type IsolatedLaneOptions,
  IsolatedLanes,
  IsolatedRejection,
  type ServingRole,
} from "./lanes.js";
import type { IsolationObserver } from "./metrics.js";
import { bindIsolatedModelProvider, isolatedModelLanes } from "./model-lane.js";
import { StorageBinding, storageAdapter } from "./object-store-broker.js";
import { IsolatedDbCredential, refusalWarnings } from "./pg-credential.js";
import {
  PgUpstreamAuthError,
  type PgUpstreamRefusal,
  type UpstreamTarget,
  upstreamStream,
} from "./pg-upstream.js";
import { resolveUpstreamTarget } from "./pg-upstream-target.js";
import { PushBroker, PushDeliveryBinding } from "./push-broker.js";
import { IsolatedRpcError, MAX_RPC_LEASE_MS } from "./rpc.js";
import { reviewedStorageConfig, StorageClients } from "./s3-transport.js";
import { SANDBOX_POSTGRES_DIR } from "./sandbox.js";
import type { StorageReadiness } from "./storage-readiness.js";
import { type ServiceEventDispatch, TargetExchange } from "./target-exchange.js";

const codecRegistry = new CodecRegistry();
for (const codec of [
  deviceProviderCodec,
  targetCodec,
  channelCodec,
  connectorCodec,
  contextCodec,
  counterCodec,
  directoryCodec,
  filePreviewCodec,
  identitySourceCodec,
  objectStoreCodec,
  pushProviderCodec,
  triggerSourceCodec,
  webSearchCodec,
  webFetchCodec,
]) {
  codecRegistry.register(codec);
}

const key = z.string().min(1).max(256);
const setupPlace = z.enum(["extension-deployment", "extension-org", "channel-connection"]);
const toolSpec = z.looseObject({
  name: key,
  annotations: z
    .strictObject({
      readOnlyHint: z.boolean().optional(),
      destructiveHint: z.boolean().optional(),
      idempotentHint: z.boolean().optional(),
      openWorldHint: z.boolean().optional(),
      requiresUserInteraction: z.boolean().optional(),
    })
    .optional(),
  defaultPolicy: z.enum(["ask", "allow"]).optional(),
});
const endpoints = z.discriminatedUnion("kind", [
  channelDescriptor,
  z.strictObject({
    kind: z.literal("http.route"),
    id: key,
    route: z.string().min(1).max(300),
  }),
  z.strictObject({
    kind: z.literal("tool"),
    id: key,
    spec: toolSpec,
    watchId: key.optional(),
  }),
  z.strictObject({
    kind: z.enum(["ui.view", "ui.action", "ui.query"]),
    id: key,
    target: key,
  }),
  z.strictObject({
    kind: z.literal("setup.check"),
    id: key,
    target: key,
    place: setupPlace,
  }),
  z.strictObject({ kind: z.literal("service.event"), id: key, service: key }),
  z.strictObject({
    kind: z.literal("queue"),
    id: key,
    name: key,
    concurrency: z.number().int().min(1).max(32).optional(),
  }),
  z.strictObject({ kind: z.literal("hook.policy"), id: key, mount: z.enum(POLICY_HOOKS) }),
  z.strictObject({
    kind: z.literal("hook.observe"),
    id: key,
    mount: z.enum(HOOKS_AVAILABLE),
    options: z.object({ mode: z.literal("observe") }).loose(),
  }),
  z.strictObject({
    kind: z.literal("trigger-source"),
    id: z.literal("trigger-source"),
    events: z.array(z.unknown()).max(64),
    visibleId: z.literal("trigger-source.visible"),
    subjectLinkId: z.literal("trigger-source.subjectLink").optional(),
  }),
  z.strictObject({
    kind: z.literal("object-store"),
    id: z.literal("object-store"),
    transport: z.literal("s3"),
    uri: z.boolean(),
  }),
  z.strictObject({ kind: z.literal("context"), id: z.literal("context.provide") }),
  z
    .strictObject({
      kind: z.literal("counter"),
      id: z.literal("counter"),
      reportId: z.literal("counter.report").optional(),
      readId: z.literal("counter.readUsageCounters").optional(),
      configured: z.boolean(),
    })
    .refine((counter) => counter.reportId !== undefined || counter.readId !== undefined),
  z.strictObject({
    kind: z.literal("device-provider"),
    id: z.literal("device-provider"),
    descriptor: z.unknown(),
  }),
  z.strictObject({ kind: z.literal("conversation-target"), id: z.literal("conversation-target") }),
  z.strictObject({
    kind: z.literal("push-provider"),
    id: z.literal("push-provider"),
    appsId: z.literal("push-provider.apps"),
    sendId: z.literal("push-provider.send"),
  }),
  z.strictObject({
    kind: z.literal("directory"),
    id: z.literal("directory"),
    configured: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal("web-search"),
    id: z.literal("web-search"),
    configured: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal("web-fetch"),
    id: z.literal("web-fetch"),
    configured: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal("file-preview"),
    id: z.literal("file-preview"),
    previewers: z.array(previewMetadata).min(1).max(ISOLATED_MAX_CALLBACKS),
  }),
  z.strictObject({
    kind: z.literal("identity-source"),
    id: z.literal("identity-source.authorizeUrl"),
    callbackId: z.literal("identity-source.callback"),
  }),
  z.strictObject({
    kind: z.literal("connector"),
    id: z.literal(CONNECTOR_CALLBACKS.open),
    connectorKind: z.string().min(1).max(64),
    endpointSchema: z.record(z.string(), z.unknown()),
    inspect: z.boolean(),
  }),
  z.strictObject({ kind: z.literal("bus"), id: key, topic: key }),
]);

/** What the kernel did with a child's callback list, for the host log (names and rules only). */
export interface RegistrationReport {
  /** The list was refused: the offending descriptor (`#index kind`) and the rule. */
  refused(descriptor: string, rule: string): void;
}

const KINDS = new Set([
  "http.route",
  "tool",
  "ui.view",
  "ui.action",
  "ui.query",
  "setup.check",
  "queue",
  "hook.observe",
  "hook.policy",
  "trigger-source",
  "context",
  "counter",
  "device-provider",
  "conversation-target",
  "push-provider",
  "object-store",
  "channel",
  "directory",
  "web-search",
  "web-fetch",
  "file-preview",
  "identity-source",
  "connector",
  "bus",
  "service.event",
]);

/**
 * A descriptor as the refusal log names it: its index and kind. Nothing the child chose (ids,
 * names, other strings) is logged; an unknown kind is logged as `unknown`.
 */
function descriptorLabel(value: unknown, index: number): string {
  const kind = typeof value === "object" && value !== null && (value as { kind?: unknown }).kind;
  return `#${index} ${typeof kind === "string" && KINDS.has(kind) ? kind : "unknown"}`;
}

/**
 * Every object key the descriptor schema itself defines (walked once from its definition): a
 * path segment outside this set is a key the child chose (a record key, a loose object's extra
 * property).
 */
function schemaKeys(schema: z.ZodType, keys = new Set<string>(), seen = new Set<unknown>()) {
  if (seen.has(schema)) return keys;
  seen.add(schema);
  const def = schema._zod.def as unknown as Record<string, unknown>;
  const walk = (inner: unknown) => {
    if (inner instanceof z.ZodType) schemaKeys(inner, keys, seen);
  };
  if (def.shape && typeof def.shape === "object") {
    for (const [name, inner] of Object.entries(def.shape)) {
      keys.add(name);
      walk(inner);
    }
  }
  if (Array.isArray(def.options)) def.options.forEach(walk);
  for (const field of ["element", "innerType", "valueType", "in", "out", "left", "right"]) {
    walk(def[field]);
  }
  return keys;
}

/** The longest a schema path segment is logged. */
const SCHEMA_SEGMENT_MAX = 64;

/**
 * A schema issue's path as a refusal log may hold it: indexes as they are, keys the schema
 * defines without control or format characters and at most {@link SCHEMA_SEGMENT_MAX}
 * characters, any other key (one the child chose) as `<key>`.
 */
export function schemaPathLabel(path: readonly PropertyKey[], known: ReadonlySet<string>): string {
  return path
    .map((segment) =>
      typeof segment === "number"
        ? String(segment)
        : typeof segment === "string" && known.has(segment)
          ? segment.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").slice(0, SCHEMA_SEGMENT_MAX)
          : "<key>",
    )
    .join(".");
}

/** The keys the callback descriptor schema defines. */
const DESCRIPTOR_KEYS: ReadonlySet<string> = schemaKeys(endpoints);

/** The SDK's bound on a route's `limits.streamSeconds`: a stream invocation's longest lease. */
const ROUTE_STREAM_SECONDS_MAX = 86_400;
/** How long a socket's invocation may run on after its socket closed. */
const SOCKET_SETTLE_MS = 5_000;
// Allow three immediate redeliveries for transient queue failures. Sustained faults
// must use the supervisor's exponential backoff to bound socket discovery traffic.
const MAX_FAILED_GATEWAY_RENEWALS = 3;
// A gateway term fenced because its grant could not be confirmed (not revoked) reopens after a
// fresh admission check, backing off 0.5 s doubling to 8 s (jittered down to half); after this
// many consecutive inconclusive fences the connection ends and the supervisor's backoff takes over.
export const MAX_GATEWAY_GRANT_REOPENS = 5;
const GATEWAY_REOPEN_BASE_MS = 500;
const GATEWAY_REOPEN_MAX_MS = 8_000;
class GatewaySettleTimeout extends IsolatedRpcError {}

/** The delay before the `attempt`th reopen: at most the doubling bound, at least half of it. */
export function gatewayReopenDelay(attempt: number, random: () => number = Math.random): number {
  const bound = Math.min(GATEWAY_REOPEN_BASE_MS * 2 ** (attempt - 1), GATEWAY_REOPEN_MAX_MS);
  return bound * (0.5 + random() / 2);
}

/** Waits `ms` unless `signal` aborts first; true when the wait completed. */
function gatewayBackoff(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    timer.unref();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function settleGateway(pending: Promise<void>) {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        // Give the lane another 100 ms to retire after the RPC cancellation grace.
        timer = setTimeout(
          () => reject(new GatewaySettleTimeout("deadline")),
          CANCELLATION_GRACE_MS + 100,
        );
        timer.unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Validates the callback list a registration lane returned, in the shape the bindings use.
 *
 * The registry decides the default policy using the revision's reviewed grant.
 */
/**
 * The host-only device access scope of a route invocation (5.1e PR 3b): for a unary route the
 * guard's own caller object, the viewer read now (the handler still runs in the request's
 * context) and the route budget from the request's receipt; a stream or socket route gets none.
 */
export function routeScopeOf(
  caller: RouteCaller,
  response: "unary" | "stream" | "websocket" | string,
): Invocation["route"] {
  if (response !== "unary") return undefined;
  return Object.freeze({
    caller,
    viewer: currentViewer() ?? null,
    // from the request's receipt (the dispatcher's), not from after its body was read (#2275 F3)
    deadline: currentRouteDeadline() ?? performance.now() + DEVICE_ACCESS_ROUTE_BUDGET_MS,
  });
}

export function registeredCallbacks(
  value: unknown,
  tools: readonly string[],
  report: RegistrationReport,
  /** The routes `permissions.http` declares (plan task 3.2a); `http.route` must bind one of them. */
  routes: readonly HttpPermission[] = [],
  policies: readonly string[] = [],
): ChildCallback[] {
  const refuse = (descriptor: string, rule: string, code: "refused" | "overloaded" = "refused") => {
    report.refused(descriptor, rule);
    return new IsolatedRpcError(code);
  };
  const checked = z.array(endpoints).max(ISOLATED_MAX_CALLBACKS).safeParse(value);
  if (!checked.success) {
    const issue = checked.error.issues[0];
    const [index, ...path] = issue?.path ?? [];
    const descriptor =
      typeof index === "number" && Array.isArray(value)
        ? descriptorLabel(value[index], index)
        : "list";
    throw refuse(
      descriptor,
      `schema ${schemaPathLabel(path, DESCRIPTOR_KEYS) || "descriptor"}: ${issue?.code ?? "invalid"}`,
    );
  }
  const registered = new Set<string>();
  for (const endpoint of checked.data) {
    if (endpoint.kind !== "hook.policy") continue;
    if (
      !policies.includes(endpoint.mount) ||
      !endpoint.id.startsWith(`hook.policy:${endpoint.mount}:`)
    )
      throw refuse("hook.policy", "undeclared or invalid policy mount");
    registered.add(endpoint.mount);
  }
  if (policies.some((mount) => !registered.has(mount)))
    throw refuse("hook.policy", "missing policy registration");
  const queues = checked.data.filter((endpoint) => endpoint.kind === "queue");
  if (queues.length > 8) throw refuse("list", "more than 8 queues", "overloaded");
  if (queues.reduce((total, endpoint) => total + (endpoint.concurrency ?? 1), 0) > 32)
    throw refuse("list", "queue concurrency above 32", "overloaded");
  if (checked.data.filter((endpoint) => endpoint.kind === "bus").length > 16)
    throw refuse("list", "more than 16 bus subscriptions", "overloaded");
  const ids = new Set<string>();
  const boundRoutes = new Set<string>();
  for (const [index, endpoint] of checked.data.entries()) {
    const label = descriptorLabel(endpoint, index);
    if (endpoint.kind === "http.route") {
      const declared = routes.find((r) => routeKey(r) === endpoint.route);
      if (!declared) throw refuse(label, "route not in permissions.http");
      if (boundRoutes.has(endpoint.route)) throw refuse(label, "route bound twice");
      boundRoutes.add(endpoint.route);
    }
    if (endpoint.kind === "service.event" && endpoint.id !== `service.event:${endpoint.service}`)
      throw refuse(label, "service event id does not name its service");
    if (endpoint.kind === "tool") {
      if (!tools.includes(endpoint.spec.name)) throw refuse(label, "tool not in permissions.tools");
      try {
        assertIsolatedToolSchema(endpoint.spec.inputSchema);
      } catch {
        throw refuse(label, "input schema outside the isolated subset");
      }
    }
    let additional: (string | undefined)[] = [];
    switch (endpoint.kind) {
      case "tool":
        additional = [endpoint.watchId];
        break;
      case "trigger-source":
        additional = [endpoint.visibleId, endpoint.subjectLinkId];
        break;
      case "conversation-target":
        additional = targetMethods.map((method) => `conversation-target.${method}`);
        break;
      case "push-provider":
        additional = [endpoint.appsId, endpoint.sendId];
        break;
      case "identity-source":
        additional = [endpoint.callbackId];
        break;
      case "connector":
        additional = [
          CONNECTOR_CALLBACKS.list,
          CONNECTOR_CALLBACKS.callTool,
          CONNECTOR_CALLBACKS.readResource,
          CONNECTOR_CALLBACKS.getPrompt,
          CONNECTOR_CALLBACKS.read,
          CONNECTOR_CALLBACKS.close,
          endpoint.inspect ? CONNECTOR_CALLBACKS.inspect : undefined,
        ];
        break;
      case "channel":
        additional = channelMethods(endpoint).map((method) => `channel.${method}`);
        break;
      case "directory":
        additional = [
          "directory.listMembers",
          endpoint.configured ? "directory.configured" : undefined,
        ];
        break;
      case "counter":
        additional = [
          endpoint.reportId,
          endpoint.readId,
          endpoint.configured ? "counter.configured" : undefined,
        ];
        break;
      case "web-search":
        additional = [
          "web-search.search",
          endpoint.configured ? "web-search.configured" : undefined,
        ];
        break;
      case "web-fetch":
        additional = ["web-fetch.fetch", endpoint.configured ? "web-fetch.configured" : undefined];
        break;
      case "file-preview":
        if (
          new Set(endpoint.previewers.map((previewer) => previewer.id)).size !==
          endpoint.previewers.length
        )
          throw refuse(label, "duplicate previewer id");
        additional = endpoint.previewers.map((previewer) => previewer.renderId);
        break;
    }
    for (const id of [endpoint.id, ...additional]) {
      if (id === undefined) continue;
      if (ids.has(id)) throw refuse(label, "duplicate callback id");
      ids.add(id);
    }
  }
  return checked.data as unknown as ChildCallback[];
}

/** The dedicated login's URL, which must carry a login and its password. */
function dedicatedUrl(url: string): URL {
  const parsed = new URL(url);
  if (
    !["postgres:", "postgresql:"].includes(parsed.protocol) ||
    !parsed.username ||
    !parsed.password
  ) {
    throw new Error("Isolated extensions require a password-authenticated dedicated login");
  }
  return parsed;
}

/**
 * The child's endpoint: its lane's socket in the sandbox (`.s.PGSQL.<port>`, the upstream's port),
 * with the login and database only, never the password or the upstream's TLS settings.
 */
function childSocketUrl(url: string, port: number): string {
  const parsed = dedicatedUrl(url);
  parsed.hostname = "localhost";
  parsed.port = String(port);
  parsed.search = "";
  parsed.searchParams.set("host", SANDBOX_POSTGRES_DIR);
  parsed.password = "";
  return parsed.href;
}

function reviewedSection(
  section: PluginExtensionSection,
): section is import("../package.js").ExtensionPackageSection {
  return (
    "name" in section &&
    section.name === section.manifest.name &&
    "version" in section &&
    section.version === section.manifest.version
  );
}

interface RevisionOptions {
  /** The host checked this exact archive against the official proof or built-in pin. */
  devicePublisher?: { plugin: string; version: string; revision: string } | undefined;
  /**
   * The revision as reviewed: plugin, version and the archive sha512 its grant is bound to (a
   * config-declared archive's own digest, an install's package row). Required for a section that
   * provides `model-provider@2`: its lanes and binding are keyed by that digest, never by a child
   * descriptor or a test pin. Undefined (no recorded digest) refuses the model provider.
   */
  reviewed?: RevisionIdentity | undefined;
  /**
   * TESTS ONLY: the isolation-load driver's member reader of a model provider's streams, from the
   * isolation test seam (`testModelLoadMemberFor`); the host never derives it from the revision.
   */
  testModelLoadMember?:
    | (() => Readonly<{ orgId: string; accountId: string }> | undefined)
    | undefined;
  manifest: ExtensionManifest;
  revision: string;
  section: PluginExtensionSection;
  /** What the revision's grant admits beside the isolated server (its browser full access). */
  grant?: IsolatedSectionGrant | undefined;
  /**
   * Whether the revision's kernel-derived permission set has tables (parsed from its migration
   * SQL): only then does an invocation's request carry a database lease (#1519).
   */
  declaresTables?: boolean | undefined;
  /** The host's sandbox backend, the extension host incarnation and the reviewed package tree. */
  backend: IsolatedLaneOptions["backend"];
  session: IsolatedLaneOptions["session"];
  package: IsolatedLaneOptions["package"];
  /** `extensionHost.isolation.postgresSocket`, absent for a TCP upstream. */
  postgresSocket?: string | undefined;
  /**
   * `net.allowInsecureLoopback` as loaded: a loopback PostgreSQL without TLS (dev and tests only;
   * `pg-upstream-target.ts`).
   */
  allowInsecureLoopback?: boolean | undefined;
  identity: ExtensionDbConnection;
  /**
   * Where the login's credentials are re-read. The revision's gate credential follows
   * the rotation hint and the `28P01` path through it.
   */
  credentials?: ExtensionDbCredentials | undefined;
  socketDir: string | undefined;
  /** The replica's node budget reading (3.1b); see `IsolatedLaneOptions.nodeBudget`. */
  nodeBudget?: IsolatedLaneOptions["nodeBudget"];
  runtimeUrl: string;
  signal: AbortSignal;
  quota: IsolatedExtensionQuota;
  cleanupFault: () => void;
  /**
   * A lane's gate refused an upstream login (the reason only, never the secret). Rate-limited per
   * revision and reason; `suppressed` counts the refusals not reported since the last call.
   */
  onPgUpstreamRefusal?: ((reason: PgUpstreamRefusal, suppressed: number) => void) | undefined;
  onCrash?: ((retryAfterMs: number, cause: "exited" | "start_failed") => void) | undefined;
  onLanes?: ((lanes: IsolatedLanes) => void) | undefined;
  staged?: boolean | undefined;
  beforeBind?: ((lanes: IsolatedLanes, policy: boolean) => Promise<void>) | undefined;
  demand?: IsolatedLaneOptions["demand"];
  onStartFailure?: IsolatedLaneOptions["onStartFailure"];
  /** Metrics and usage counters of this revision. */
  observer?: IsolationObserver | undefined;
  rls: RlsMode;
  /** The login's statement and idle-in-transaction timeouts (`db.extension*TimeoutMs`). */
  databaseTimeouts: { statementMs: number; idleInTransactionMs: number };
  roles: readonly ServingRole[];
  broker: Omit<BrokerOptions, "ctx" | "redactLog" | "revision">;
  storageGate?: StorageReadiness | undefined;
  authorize: (
    orgId?: string,
    storage?: { signal: AbortSignal | undefined },
  ) => Promise<IsolatedInvocationGrant | undefined>;
  readOrgAdmissionPolicy?: ((orgId: string) => Promise<OrgAdmissionPolicy | undefined>) | undefined;
  effective: (
    orgId: string,
  ) => Promise<{ ok: boolean; config?: unknown; source?: "platform" | "copy" }>;
  /** `web.fetch.maxPageChars`, read per fetch (hot); the codec caps it to its sink (3.2e). */
  webFetchMaxChars?: (() => number) | undefined;
  /** The replica's budget for codec result sinks, shared by every revision (#1862 review L1). */
  codecSinkBudget?: CodecSinkBudget | undefined;
  /** A separate replica budget for invocation-scoped policy input handles. */
  policyInputBudget?: CodecSinkBudget | undefined;
  /**
   * The kernel dependencies of the cloud rows of the device resolver table (#2312 F2), resolved
   * lazily from the Nest modules. A row belongs only to its named host broker.
   */
  deviceEngines?:
    | {
        kubernetes?: () => KubernetesHost | undefined;
        docker?: (bound: BoundDeviceCall) => DockerRowDeps | undefined;
        e2b?: () => E2bRowDeps | undefined;
      }
    | undefined;
}

/** The start's database check: each connect and each query. */
const VERIFY_DATABASE_MS = 5_000;

/**
 * Connects to `upstream` as the dedicated login, through the same transport as the multiplexer
 * (over TCP: TLS with full verification), and checks it reaches the runtime's database.
 */
async function verifyDatabase(options: RevisionOptions, upstream: UpstreamTarget): Promise<void> {
  const url = dedicatedUrl(options.identity.url);
  const connection = new pg.Client({
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: decodeURIComponent(url.pathname.slice(1)),
    // the stream is already TLS where the upstream is TCP: `pg` negotiates nothing itself
    stream: () => upstreamStream(upstream),
    ssl: false,
    // over TCP the connect includes a TLS handshake, possibly across zones
    connectionTimeoutMillis: VERIFY_DATABASE_MS,
    query_timeout: VERIFY_DATABASE_MS,
  });
  const runtime = new pg.Client({
    connectionString: options.runtimeUrl,
    connectionTimeoutMillis: VERIFY_DATABASE_MS,
    query_timeout: VERIFY_DATABASE_MS,
  });
  try {
    await runtime.connect();
    await runtime.query("begin");
    await connection.connect();
    const schema = pluginSchemaName(options.manifest.name);
    await assertExtensionSession(connection, options.identity.login, schema);
    await assertExtensionSchemaOwner(connection, schema, options.identity.login);
    await assertSameMigrationDatabase(runtime, connection);
  } catch (error) {
    if (error instanceof PgUpstreamAuthError && error.reason === "upstream_tls_refused") {
      throw new Error(
        "The isolated extension database endpoint could not be verified: PostgreSQL refused TLS, or its certificate or host name did not verify against sslrootcert on db.url",
      );
    }
    throw new Error("The isolated extension database endpoint could not be verified");
  } finally {
    await Promise.allSettled([connection.end(), runtime.end()]);
  }
}

/** A manifest whose setup only installs reviewed kernel adapters and whose dispose closes its lanes. */
export async function isolatedRevision(options: RevisionOptions): Promise<ExtensionManifest> {
  assertIsolatedSection(options.section, options.grant);
  // a model provider binds to the reviewed archive, never to a child descriptor or a test pin
  const model = isolatedModelLanes(
    options.section,
    options.manifest,
    options.reviewed,
    options.roles,
  );
  const { identity, section, manifest } = options;
  const deviceRegistration = extensionPointRefs(section.manifest.provides).includes(
    deviceProviderCodec.point,
  );
  if (deviceRegistration || manifest.provides.includes(deviceProviderCodec.point)) {
    if (
      !deviceRegistration ||
      (manifest.permissions?.net && "deviceEngine" in manifest.permissions.net) ||
      ((manifest.name === "device-e2b" ||
        manifest.name === "device-docker" ||
        manifest.name === "device-kubernetes") &&
        (options.devicePublisher?.plugin !== manifest.name ||
          options.devicePublisher.version !== manifest.version ||
          options.devicePublisher.revision !== options.revision)) ||
      !isolatedDeviceProvider(section) ||
      manifest.provides.length !== 1 ||
      manifest.provides[0] !== deviceProviderCodec.point ||
      section.manifest.name !== manifest.name ||
      section.manifest.version !== manifest.version ||
      options.broker.plugin !== manifest.name ||
      section.manifest.permissions?.dialIn?.protocol !== manifest.permissions?.dialIn?.protocol ||
      (manifest.permissions?.dialIn &&
        manifest.permissions.dialIn.protocol !== DEVICE_DIAL_IN_PROTOCOL)
    )
      throw new IsolatedRpcError("refused");
  }
  let kubernetesImages: KubernetesImages | undefined;
  if (manifest.name === "device-kubernetes") {
    if (
      !deviceRegistration ||
      options.backend.kind !== "kubernetes" ||
      !options.deviceEngines?.kubernetes
    )
      throw new Error("isolation_unavailable");
    kubernetesImages = await reviewedKubernetesImages(options.package);
  }
  // a configuration that would reach PostgreSQL without verified TLS refuses the start here
  const upstream = await resolveUpstreamTarget({
    url: identity.url,
    socket: options.postgresSocket,
    allowInsecureLoopback: options.allowInsecureLoopback ?? false,
  });
  await verifyDatabase(options, upstream);
  const database = new URL(identity.url);
  // The password stays in the host: the gate logs in upstream with it, the child gets tokens.
  const childUrl = childSocketUrl(identity.url, upstream.port);
  const databaseSecrets = [identity.url, database.password, decodeURIComponent(database.password)];
  const deployment = section.configSchemas?.deployment;
  const config =
    deployment === undefined
      ? undefined
      : {
          deployment: isolatedDeploymentSchema(deployment),
        };
  // one limiter per revision, shared by its lanes' gates
  const gateRefusal = options.onPgUpstreamRefusal && refusalWarnings(options.onPgUpstreamRefusal);
  let lanes: IsolatedLanes | undefined;
  let gateCredential: IsolatedDbCredential | undefined;
  return {
    ...manifest,
    ...(config && { config }),
    async setup(base) {
      const ctx = base as KernelExtensionContext;
      const credential = new IsolatedDbCredential(identity.login, identity, options.credentials);
      gateCredential = credential;
      // abort-any(cached): built once per revision setup; lives as long as the instance
      const retired = AbortSignal.any([options.signal, ctx.signal]);
      const pushEgress = ctx.pushEgress;
      const checkPushPermission = ctx.checkPushPermission;
      const pushBroker =
        config?.deployment &&
        manifest.permissions?.pushDelivery?.length &&
        pushEgress &&
        checkPushPermission
          ? new PushBroker({
              revision: options.revision,
              schema: config.deployment,
              endpoints: manifest.permissions.pushDelivery,
              config: () => ctx.config,
              retired,
              authorize: checkPushPermission,
              network: (url) => options.broker.network(url),
              fetch: pushEgress.fetch,
              resetConnections: pushEgress.reset,
              rewritten: () => {
                options.observer?.credentialResponseRewrite({
                  laneClass: "standard",
                  mode: "deployment",
                  role: "worker",
                  orgId: undefined,
                });
              },
              logRewrite: () => {
                ctx.log.warn("Removed reflected push credentials from an upstream response", {
                  revision: options.revision,
                });
              },
            })
          : undefined;
      if (pushBroker) pushEgress?.onConfigChange(() => pushBroker.configChanged());
      const identityPolicy = manifest.permissions?.identityPolicy;
      const identityProbes = new IdentityProbeLimiter();
      /**
       * Child text for a kernel log: the database and config secrets it may hold redacted. Since
       * #1880 a child never receives a config secret (its config versions are `withoutSecrets`),
       * so the config part finds nothing to redact and stays only as defence in depth.
       */
      const redactChildText = (message: string, effectiveConfig: unknown): string => {
        const secrets = [
          ...databaseSecrets,
          ...(config ? secretValues(config.deployment, effectiveConfig) : []),
        ];
        if (
          secrets.some((value) => value.length > 0 && value.length < 4 && message.includes(value))
        ) {
          return "[REDACTED]";
        }
        return createRedactor(secrets, 4)(message);
      };
      // abort-any(cached): built once per revision setup (its credential broker's retirement)
      const broker = createIsolatedBroker({
        ...options.broker,
        modelUploadBudget: options.codecSinkBudget,
        revision: options.revision,
        ...(pushBroker && { pushBroker }),
        ctx,
        ...(identityPolicy && {
          identityProbe: (signal: AbortSignal) =>
            probeIdentityPolicy(
              ctx,
              identityPolicy,
              // the platform deployment config the kernel holds; only the probe reads its secret
              identityConfig(config?.deployment, ctx.config, identityPolicy),
              { network: options.broker.network, limiter: identityProbes, signal },
            ),
        }),
        ...(config?.deployment &&
          manifest.permissions?.credentialPlacements?.length && {
            credentials: new ConfigCredentialBroker({
              revision: options.revision,
              schema: config.deployment,
              declarations: manifest.permissions.credentialPlacements,
              retired: AbortSignal.any([options.signal, ctx.signal]),
              authorize: (org, key) => {
                if (!ctx.scopedSecrets) throw new IsolatedRpcError("refused");
                return ctx.scopedSecrets.checkConfigReference(org, key);
              },
              authorizePlatformListing: (declaration) => {
                if (!ctx.scopedSecrets) throw new IsolatedRpcError("refused");
                return ctx.scopedSecrets.checkPlatformListing(declaration);
              },
              network: options.broker.network,
              fetch: ctx.net.fetch.bind(ctx.net),
            }),
          }),
        observer: options.observer,
        redactLog: redactChildText,
      });
      // abort-any(cached): built once per revision setup; lives as long as the instance
      const instance = new IsolatedLanes({
        ...(model && { modelProvider: model }),
        backend: options.backend,
        session: options.session,
        package: options.package,
        postgres: upstream,
        revision: options.revision,
        socketDir: options.socketDir,
        manifest: section.manifest,
        declaresTables: options.declaresTables === true,
        entry: packagePath(section.entry),
        configSchemas: section.configSchemas,
        credential: {
          login: identity.login,
          url: childUrl,
          database: decodeURIComponent(database.pathname.slice(1)),
          schema: pluginSchemaName(manifest.name),
          source: credential,
        },
        databaseTimeouts: options.databaseTimeouts,
        rls: options.rls,
        signal: AbortSignal.any([options.signal, ctx.signal]),
        quota: options.quota,
        staged: options.staged,
        demand: options.demand,
        cleanupFault: options.cleanupFault,
        onMaskedInvokeError: (code) =>
          ctx.log.warn("Isolated invocation failed after its deadline", {
            revision: options.revision,
            originalCode: code,
          }),
        // the child's own error message, sanitized: in this warn log only, never in the caller's
        // answer, an event or an audit record (an identity source's callbacks are never reported)
        // as an extension's own log line: the bound invocation's sensitive values redacted, in
        // the org's handler-failure window, apart from the extension's own lines
        // (broker.childLogText)
        onHandlerFailed: ({ callback, invocation, message }) => {
          const childMessage = broker.childLogText(invocation, message);
          if (childMessage === undefined) return;
          ctx.log.warn("Isolated RPC handler failed", {
            revision: options.revision,
            callback,
            mode: invocation.mode,
            ...(invocation.orgId !== undefined && { orgId: invocation.orgId }),
            childMessage,
          });
        },
        onRequestBusDrop: (orgId) =>
          ctx.log.warn("Isolated request bus subscription dropped events", {
            revision: options.revision,
            ...(orgId !== undefined && { orgId }),
          }),
        ...(options.onCrash && { onCrash: options.onCrash }),
        ...(options.onStartFailure && { onStartFailure: options.onStartFailure }),
        ...(gateRefusal && { onPgUpstreamRefusal: gateRefusal }),
        observer: options.observer,
        nodeBudget: options.nodeBudget,
        // Device setup and display calls have no ticket. They must not fall through
        // to the generic broker, even if the child invents a callback name.
        broker: deviceRegistration
          ? (((method, args, scope, signal, requester) =>
              dispatchDeviceStep(method, args, scope, signal, requester, {
                plugin: manifest.name,
                revision: options.revision,
                current: options.broker.current,
              })) satisfies BrokerCall)
          : broker,
      });
      lanes = instance;
      options.onLanes?.(instance);
      ctx.ledger.add({
        kind: "isolated.lanes",
        key: manifest.name,
        dispose: () => instance.close().finally(() => credential.close()),
      });
      credential.open();
      const callbacks = await instance.register();
      const bindDescriptor = (descriptor: ChildCallback) =>
        bind(
          ctx,
          instance,
          descriptor,
          options.effective,
          options.authorize,
          options.roles,
          options.quota,
          options.observer,
          {
            manifest,
            revision: options.revision,
            pushBroker,
            readOrgAdmissionPolicy: options.readOrgAdmissionPolicy,
            webFetchMaxChars: options.webFetchMaxChars,
            codecSinkBudget: options.codecSinkBudget,
            policyInputBudget: options.policyInputBudget,
            deviceEngines: options.deviceEngines,
            kubernetesImages,
            network: options.broker.network,
            storageGate: options.storageGate,
            deploymentSchema: config?.deployment,
          },
        );
      if (model) {
        if (!options.codecSinkBudget || !reviewedSection(section) || !Array.isArray(callbacks))
          throw new IsolatedRpcError("refused");
        // Beside its one provider descriptor, a model provider registers setup checks only: they
        // bind through the same path as every other isolated setup check (the child's ctx.net
        // probes under the revision's grant, the setup-check timeout, no other projection).
        // Anything else reaches the provider binding, whose strict one-descriptor tuple refuses
        // it: tools, hooks and every other registration.
        const isCheck = (entry: unknown) =>
          !!entry &&
          typeof entry === "object" &&
          (entry as { kind?: unknown }).kind === "setup.check";
        const checks = registeredCallbacks(callbacks.filter(isCheck), [], {
          refused: (descriptor, rule) =>
            ctx.log.warn("Isolated extension registration refused", {
              plugin: manifest.name,
              descriptor,
              rule,
            }),
        });
        const reviewedModel = { section, sha512: model.sha512, grant: options.grant };
        const point = bindIsolatedModelProvider(
          reviewedModel,
          callbacks.filter((entry) => !isCheck(entry)),
          instance,
          {
            revision: options.revision,
            roles: options.roles,
            quota: options.quota,
            budget: options.codecSinkBudget,
            draining: ctx.draining,
            modelGateway: ctx.modelGateway,
            log: ctx.log,
            authorize: options.authorize,
            config: async (orgId) =>
              orgId === undefined
                ? { ok: true, config: ctx.config, source: "platform" }
                : options.effective(orgId),
            policy: (orgId, signal, deadline) =>
              readBoundedAdmissionPolicy(
                () => options.readOrgAdmissionPolicy?.(orgId) ?? Promise.resolve(undefined),
                signal,
                deadline,
                manifest.name,
                ctx.log,
                options.observer,
              ),
          },
          options.testModelLoadMember,
        );
        await options.beforeBind?.(instance, false);
        ctx.provide(MODEL_PROVIDER_EXTENSION_POINT_V2, isolatedPoint({ ...point }));
        for (const descriptor of checks) await bindDescriptor(descriptor);
        return;
      }
      const descriptors = registeredCallbacks(
        callbacks,
        manifest.permissions?.tools ?? [],
        {
          refused: (descriptor, rule) =>
            ctx.log.warn("Isolated extension registration refused", {
              plugin: manifest.name,
              descriptor,
              rule,
            }),
        },
        manifest.permissions?.http ?? [],
        manifest.permissions?.policyHooks ?? [],
      );
      const devices = descriptors.filter((d) => d.kind === "device-provider");
      if (
        devices.length !== (deviceRegistration ? 1 : 0) ||
        (deviceRegistration && descriptors.length !== 1)
      )
        throw new IsolatedRpcError("refused");
      for (const entry of devices)
        parseDeviceDescriptor(manifest.name, entry.descriptor, manifest.permissions?.dialIn);
      const channels = descriptors.filter((d) => d.kind === "channel");
      if (channels.length !== (manifest.provides.includes("channel@1") ? 1 : 0))
        throw new IsolatedRpcError("refused");
      const channel = channels[0];
      if (channel) {
        if (
          !section.configSchemas?.channel ||
          canonicalJson(channel.schema) !== canonicalJson(section.configSchemas.channel)
        )
          throw new IsolatedRpcError("refused");
        channelSchema(channel.schema, manifest.permissions?.channelCredentials ?? []);
        if (
          channel.webhook &&
          !manifest.permissions?.channelCredentials?.some((d) =>
            ["slack-signature", "telegram-secret-header", "lark-event"].includes(d.scheme),
          )
        )
          throw new IsolatedRpcError("refused");
      }
      const mixed =
        manifest.provides.includes("channel@1") &&
        !!manifest.permissions?.channelCredentials?.length;
      if (
        manifest.provides.includes(identitySourceCodec.point) &&
        (descriptors.filter(({ kind }) => kind === "identity-source").length !== 1 ||
          descriptors.some(
            (descriptor) =>
              descriptor.kind !== "identity-source" &&
              !(mixed && descriptor.kind === "channel") &&
              !(
                mixed &&
                descriptor.kind === "directory" &&
                manifest.provides.includes("directory@1")
              ) &&
              !(
                mixed &&
                descriptor.kind === "setup.check" &&
                descriptor.place === "channel-connection" &&
                manifest.permissions?.channelCredentials?.some(
                  (item) => item.operation === `channel.setup.${descriptor.target}`,
                )
              ) &&
              !(descriptor.kind === "setup.check" && descriptor.place === "extension-deployment"),
          ))
      ) {
        throw new IsolatedRpcError("refused");
      }
      // Even queue definitions and bus subscriptions stay behind the publication decision.
      await options.beforeBind?.(
        instance,
        descriptors.some((d) => d.kind === "hook.policy"),
      );
      for (const descriptor of descriptors) await bindDescriptor(descriptor);
    },
    async dispose() {
      try {
        await lanes?.close();
      } finally {
        gateCredential?.close();
      }
    },
  };
}

type Effective = RevisionOptions["effective"];
type Authorize = RevisionOptions["authorize"];
/** Sign-in calls queue apart from the deployment's service principal (fair-queue.ts). */
const SIGN_IN_ADMISSION: AdmissionIdentity = Object.freeze({ signIn: true });

type FixtureIO = { gateway: LocalGateway; ceiling?: MachineConsent; timeoutMs: number };
export function deviceWriteLimit(provider: string, io?: FixtureIO) {
  if (provider === "device-docker" || provider === "device-kubernetes") return 6 * 1024 * 1024;
  if (provider === "device-e2b") return 8 * 1024 * 1024;
  return io ? Math.floor((io.gateway.maxFrameBytes * 3) / 4) : 0;
}

// A reviewed dial-in implementation and a kernel-captured relay connection authorize
// unary work away from the socket holder. The plugin name grants no role.
export function deviceProviderRoles(
  bound: BoundDeviceCall,
  io: FixtureIO | undefined,
  dialIn: boolean,
): readonly ServingRole[] {
  return bound.method === "report" ||
    hasDockerRow(bound) ||
    hasKubernetesRow(bound) ||
    (dialIn && bound.connection && io && bound.method !== "openStream")
    ? ["worker", "api", "gateway"]
    : ["gateway"];
}

type DeviceDispatch = {
  bound: BoundDeviceCall;
  descriptor: ReturnType<typeof parseDeviceDescriptor>;
  call: Extract<DeviceCall, { method: DeviceHostMethod }>;
  credentials?: ExecCredentials | undefined;
  io?: FixtureIO | undefined;
  hold?: DeviceStreamHold | undefined;
};
// Identity is a fresh host signal, never a device field or a value from the child.
// Enter through the ordinary provided method so the provides-key tracker owns the call.
const fixtureCalls = new WeakMap<
  AbortSignal,
  Pick<DeviceDispatch, "bound" | "io" | "hold" | "credentials">
>();

/** The one host entry for an isolated device provider call. The caller supplies the bound
 * kernel authority. Device-local also requires the captured gateway route for broker work. */
export async function invokeIsolatedDevice(
  point: DeviceProvider,
  bound: BoundDeviceCall,
  call: Extract<DeviceCall, { method: DeviceHostMethod }>,
  io?: FixtureIO,
  credentials?: ExecCredentials,
) {
  const link = linkSignals([bound.signal]);
  // a bound stream carries its own byte cap; an unbound one keeps the unary life below
  const boundStream = isStreamBinding(bound.stream) ? bound.stream : undefined;
  const hold =
    call.method === "openStream"
      ? new DeviceStreamHold(undefined, boundStream?.maxBytes)
      : undefined;
  try {
    const ambient = currentScope();
    const args = call.args as Record<string, unknown>;
    const device = args.device as DeviceRef | undefined;
    const handle = (args.h ?? device?.handle) as { id?: unknown } | null | undefined;
    const name = sandboxNameOf(call);
    if (
      !isIsolatedPoint(point) ||
      !Number.isFinite(bound.parentDeadline) ||
      bound.parentDeadline <= performance.now() ||
      bound.point !== deviceProviderCodec.point ||
      bound.method !== call.method ||
      !bound.holder ||
      !bound.generation ||
      (device && (bound.deviceId !== device.deviceId || bound.orgId !== device.orgId)) ||
      (handle && bound.instanceId !== handle.id) ||
      (name !== undefined && name !== `cap-device-${bound.deviceId}`) ||
      (call.method !== "report" && !io && bound.provider === "device-local") ||
      (call.method === "lowerCeiling" && !io?.ceiling) ||
      ambient?.kind !== "org" ||
      ambient.orgId !== bound.orgId ||
      bound.signal.aborted
    )
      throw new IsolatedRpcError("refused");
    fixtureCalls.set(link.signal, { bound, io, credentials, ...(hold && { hold }) });
    const value = await invokeDeviceMethod(point, call, link.signal);
    // A stream keeps the caller's link and binding: its close ends them.
    if (hold && value !== hold.stream) throw new IsolatedRpcError("refused");
    return value;
  } catch (error) {
    hold?.close("failed");
    throw error;
  } finally {
    fixtureCalls.delete(link.signal);
    const end = () => {
      link.abort();
      bound.dispose();
    };
    if (hold) hold.release(end);
    else end();
  }
}

export function invokeDeviceFixture(
  point: DeviceProvider,
  bound: BoundDeviceCall,
  device: DeviceRef,
): Promise<DeviceReport>;
export function invokeDeviceFixture(
  point: DeviceProvider,
  bound: BoundDeviceCall,
  device: DeviceRef,
  reduction: { lower: LowerCeiling; io: FixtureIO },
): Promise<MachineConsent>;
export function invokeDeviceFixture(
  point: DeviceProvider,
  bound: BoundDeviceCall,
  device: DeviceRef,
  reduction?: { lower: LowerCeiling; io: FixtureIO },
): Promise<DeviceReport | MachineConsent>;
export function invokeDeviceFixture(
  point: DeviceProvider,
  bound: BoundDeviceCall,
  device: DeviceRef,
  reduction?: { lower: LowerCeiling; io: FixtureIO },
): Promise<unknown> {
  if (bound.method === "report" && !reduction)
    return invokeIsolatedDevice(point, bound, { method: "report", args: { device } } as never);
  if (bound.method === "lowerCeiling" && reduction)
    return invokeIsolatedDevice(
      point,
      bound,
      { method: "lowerCeiling", args: { device, lower: reduction.lower } } as never,
      reduction.io,
    );
  bound.dispose();
  return Promise.reject(new IsolatedRpcError("refused"));
}

type CodecCall = {
  device?: DeviceDispatch;
  target?: TargetDispatch | ServiceEventDispatch;
  point: ExtensionPointRef;
  method: string;
  deadline?: number | undefined;
  roles: readonly ServingRole[];
  deployment?: boolean;
  providerProbe?: boolean;
  privateSearch?: boolean;
  credentialOperation?: CredentialConfig["operation"];
  confirmResult?: () => Promise<void>;
  storage?: StorageBinding;
  /** The kernel's scheduling identity of a call without tool dispatch metadata (a sign-in's). */
  admission?: AdmissionIdentity;
  /** The invocation's result sink in bytes (a result larger than an RPC frame; plan task 3.2e). */
  sinkBytes?: number;
  /** The extension's `net.fetch` requests allowed in the invocation (each redirect hop is one). */
  netFetchLimit?: number;
};

type Meta = {
  orgId?: string | null | undefined;
  config?: unknown;
  signal?: AbortSignal | undefined;
};

function serializable(value: Meta): Record<string, unknown> {
  const { signal: _, config: _config, ...publicArgs } = value;
  return publicArgs;
}

/** A UI action's or query's public args: the person handle crosses as a bare placeholder. */
function uiArgs(meta: UiActionArgs | UiQueryArgs): Record<string, unknown> {
  const { person, ...rest } = serializable(meta as Meta) as Record<string, unknown> & {
    person?: unknown;
  };
  return person === undefined ? rest : { ...rest, person: { kind: "device-person" } };
}

/**
 * The invocation's own person handle (org scope only), for its host service calls, bounded by the
 * kernel's limit for the UI call (`UI_CALL_TIMEOUT_MS`, `UI_QUERY_TIMEOUT_MS`).
 */
function uiPerson(
  meta: UiActionArgs | UiQueryArgs,
  limitMs: number,
): { exchange?: Pick<Invocation, "person"> } {
  const handle = (meta as { person?: unknown }).person;
  if (!personOf(handle)) return {};
  return {
    exchange: {
      person: { handle: handle as DevicePersonHandle, deadline: performance.now() + limitMs },
    },
  };
}

const ORG_ADMISSION_POLICY_TIMEOUT_MS = 200;

async function readBoundedAdmissionPolicy(
  read: () => Promise<OrgAdmissionPolicy | undefined>,
  signal: AbortSignal,
  deadline: number | undefined,
  plugin: string,
  log: KernelExtensionContext["log"],
  observer: IsolationObserver | undefined,
): Promise<OrgAdmissionPolicy | undefined> {
  const started = performance.now();
  const checkCaller = (now: number) => {
    if (signal.aborted) throw new IsolatedRpcError("cancelled");
    if (deadline !== undefined && now >= deadline) throw new IsolatedRpcError("deadline");
  };
  checkCaller(started);
  const limit = started + ORG_ADMISSION_POLICY_TIMEOUT_MS;
  const timeout = new AbortController();
  const timer = setTimeout(
    () => timeout.abort(),
    Math.ceil(Math.min(deadline ?? Infinity, limit) - started),
  );
  timer.unref();
  const bounded = linkSignals([signal, timeout.signal]);
  try {
    let result: OrgAdmissionPolicy | undefined;
    try {
      result = await untilAborted(read(), bounded.signal);
    } catch (error) {
      const now = performance.now();
      checkCaller(now);
      if (error instanceof ApiError && error.code === "extension.admission_refused")
        throw new IsolatedRpcError("refused");
      return unavailable(timeout.signal.aborted || now >= limit ? "timeout" : "error");
    }
    // A late completion may run before the timer when the event loop was busy.
    const now = performance.now();
    checkCaller(now);
    if (now >= limit) return unavailable("timeout");
    return result;
  } finally {
    clearTimeout(timer);
    bounded.dispose();
  }

  function unavailable(reason: "error" | "timeout"): never {
    observer?.capacityOverrideReadFailed(reason);
    log.error("Refusing admission because the organization capacity policy is unavailable", {
      plugin,
      reason,
    });
    throw new IsolatedRpcError("overloaded");
  }
}

/** Records a kernel-built point implementation as isolated, for `isolatedCallBudget`. */
function isolatedPoint<T extends object>(point: T): T {
  return markIsolatedPoint(point);
}

async function bind(
  ctx: KernelExtensionContext,
  lanes: IsolatedLanes,
  descriptor: ChildCallback,
  effective: Effective,
  authorize: Authorize,
  roles: readonly ServingRole[],
  quota: IsolatedExtensionQuota,
  observer: IsolationObserver | undefined,
  {
    manifest,
    revision,
    pushBroker,
    network,
    deploymentSchema,
    storageGate,
    readOrgAdmissionPolicy,
    webFetchMaxChars,
    codecSinkBudget,
    policyInputBudget,
    deviceEngines,
    kubernetesImages,
  }: Pick<
    RevisionOptions,
    | "manifest"
    | "revision"
    | "readOrgAdmissionPolicy"
    | "webFetchMaxChars"
    | "codecSinkBudget"
    | "deviceEngines"
    | "policyInputBudget"
    | "storageGate"
  > & {
    kubernetesImages: KubernetesImages | undefined;
    pushBroker: PushBroker | undefined;
    network: RevisionOptions["broker"]["network"];
    deploymentSchema: z.core.$ZodType | undefined;
  },
) {
  const requested =
    descriptor.kind === "queue" || descriptor.kind === "service.event"
      ? "worker"
      : descriptor.kind.startsWith("ui.") || descriptor.kind === "setup.check"
        ? "api"
        : undefined;
  const send = async <T>(
    id: string,
    args:
      | readonly unknown[]
      | ((
          codec: CodecInvocation<unknown, unknown>,
          effectiveConfig: unknown,
        ) => readonly unknown[]),
    meta: Meta = {},
    {
      setupCheck = false,
      toolCall,
      dispatchCall = toolCall,
      watchCall,
      orgIngress = false,
      codecCall,
      finish,
      failed,
      exchange,
      pin,
      connectorCall,
    }: {
      setupCheck?: boolean;
      toolCall?: ToolCallContext;
      dispatchCall?: ToolCallContext;
      /** A watched wait's watcher call, set only by the watcher registration (5.1e PR 2b). */
      watchCall?: ToolCallContext;
      orgIngress?: boolean;
      codecCall?: CodecCall;
      /** Maps the reply to the result, with the codec invocation (its sink and counts) at hand. */
      finish?: (value: unknown, codec: CodecInvocation<unknown, unknown>) => T | Promise<T>;
      /**
       * Maps a failed call to the error the caller sees, from the codec invocation's own state (its
       * counts and sink), whatever the child answered or threw.
       */
      failed?: (error: unknown, codec: CodecInvocation<unknown, unknown>) => unknown;
      /** An HTTP route invocation's exchange, and a lease for a stream or socket (3.2b). */
      exchange?: Pick<
        Invocation,
        | "connectionCheck"
        | "dialInPull"
        | "http"
        | "lease"
        | "work"
        | "channel"
        | "channelProbe"
        | "arkDiscovery"
        | "route"
        | "person"
      >;
      /** A connector session call: on its lease, or on a new one (plan task 3.2d). */
      pin?: ConnectorPin;
      connectorCall?: IsolatedConnectorCallScope;
    } = {},
  ): Promise<T> => {
    const ambient = currentScope();
    const orgId = codecCall?.deployment
      ? undefined
      : (meta.orgId ?? (ambient?.kind === "org" ? ambient.orgId : undefined));
    if (!codecCall?.deployment && ambient?.kind === "org" && orgId !== ambient.orgId) {
      throw new IsolatedRpcError("refused");
    }
    const allowedRoles = codecCall ? roles.filter((role) => codecCall.roles.includes(role)) : roles;
    const context = logContext();
    const role =
      requested ??
      (context?.queue && (!codecCall || allowedRoles.includes("worker"))
        ? "worker"
        : context?.reqId && allowedRoles.includes("api")
          ? "api"
          : allowedRoles.includes("worker")
            ? "worker"
            : allowedRoles[0]);
    if (!role || !allowedRoles.includes(role) || meta.signal?.aborted) {
      throw new IsolatedRpcError("refused");
    }
    const receivedAt = performance.now();
    const mode = orgId === undefined ? "deployment" : "org";
    const method: CodecMethod | undefined =
      descriptor.kind === "hook.policy"
        ? { maxTimeoutMs: CODEC_RPC_CEILING_MS }
        : codecCall &&
          codecRegistry.get(codecCall.point)?.methods[
            manifest.name === "device-kubernetes" &&
            codecCall.device &&
            codecCall.method === "create"
              ? "create.leased"
              : codecCall.method
          ];
    if (codecCall && (!method || (!codecCall.deployment && orgId === undefined))) {
      throw new IsolatedRpcError("refused");
    }
    const facts = dispatchCall && callScopeOf(dispatchCall)?.facts;
    // The method limit (maxTimeoutMs) starts at the ready lane (#1519). Everything before it (the
    // preflight slot, the config and grant checks, the admission queue, a lane start) shares one
    // budget, LANE_COLD_START_BUDGET_MS from here, capped by the parent deadline: the room
    // `isolatedCallBudget` gives a caller on top of the method limit, so the whole call fits the
    // caller's own limit (at most that budget plus maxTimeoutMs).
    // The preflight and admission queues wait at most that long (admission also at most
    // maxQueueWaitMs), the bound every other isolated call already queues under; their entry and
    // per-principal limits are unchanged, so a queued codec call holds no more than one entry for
    // no longer than any other call. The extension's own work still gets only maxTimeoutMs.
    const codec = method
      ? new CodecInvocation<unknown, unknown>(
          { invocation: randomUUID(), mode, orgId, role, revision },
          {
            maxTimeoutMs: method.maxTimeoutMs,
            // a unary method within the RPC ceiling; a leased one (3.2e) within its lane start
            // budget plus its method limit; either way within the caller's own deadline
            parentDeadline: Math.min(
              codecCall?.deadline ?? Infinity,
              facts?.deadlineAt ?? Infinity,
              receivedAt +
                (method.lease
                  ? LANE_COLD_START_BUDGET_MS + method.maxTimeoutMs
                  : CODEC_RPC_CEILING_MS),
            ),
            // A target delivery needs person and mirror references, plus one pull handle
            // when the escaped request exceeds the inline frame budget.
            // A device stream holds its read, send and close tickets and one pull handle.
            maxReferences: codecCall?.target
              ? 3
              : codecCall?.credentialOperation
                ? 16
                : codecCall?.device?.hold
                  ? 4
                  : 1,
            laneStartBudgetMs: LANE_COLD_START_BUDGET_MS,
            ...(codecCall?.sinkBytes !== undefined && { sinkBytes: codecCall.sinkBytes }),
            ...(codecSinkBudget && { sinkBudget: codecSinkBudget }),
            ...(codecCall?.netFetchLimit !== undefined && {
              netFetchLimit: codecCall.netFetchLimit,
            }),
            ...(meta.signal && { signal: meta.signal }),
          },
        )
      : undefined;
    // Scheduling identity comes only from trusted tool dispatch metadata, or from the kernel's own
    // codec call (an identity-source sign-in).
    const admission: AdmissionIdentity | undefined = dispatchCall
      ? {
          accountId: facts?.unattended ? dispatchCall.ownerAccountId : dispatchCall.accountId,
          conversationId: dispatchCall.rootConversationId,
        }
      : codecCall?.admission;
    let gatewaySettled: Promise<void> | undefined;
    // A gateway term's grant authority: a fence that is not a revocation names itself (#2195)
    // even when it lands before dispatch or races the term's own renewal.
    let gatewayAuthority: AbortSignal | undefined;
    const gatewayFence = (error: unknown) => {
      const reason = gatewayAuthority?.aborted ? gatewayAuthority.reason : undefined;
      return reason instanceof IsolatedGrantUncertain && !(error instanceof GatewaySettleTimeout)
        ? reason
        : error;
    };
    const invoke = async (): Promise<T> => {
      // Reserve against the same callback quota before decrypted config or grant queries can queue.
      let releaseAdmission: () => void;
      // Diagnostics only: the preflight's hold time or refusal, for the load harness.
      const preflightTrace = setupCheck ? undefined : tracePreflight(dispatchCall?.callId);
      // Diagnostics only (#1519): the preflight's path stages and the kernel's own PostgreSQL
      // round trips in it, for the load harness; nothing without a subscriber. A call without a
      // tool dispatch (a model stream) is traced under the harness's diagnostic call id.
      const stageId = setupCheck ? undefined : (dispatchCall?.callId ?? diagnosticCall());
      const preflightStage = stageStart(stageId, "preflight");
      // The host bound this device method to the invocation ticket before dispatch.
      // Neither a child descriptor nor an argument can promote ordinary work.
      const control = codecCall?.device && deviceControlFor(id);
      try {
        if (control && !orgId) throw new IsolatedRpcError("refused");
        const deadline = codec?.deadline ?? facts?.deadlineAt;
        const slot =
          control && orgId
            ? quota.admitDevicePreflight(id, control, revision, orgId, meta.signal, deadline)
            : quota.admitPreflight(
                orgId,
                role,
                setupCheck,
                fairnessKey(orgId, admission).principal,
                meta.signal,
                deadline,
                // a call on a session lease runs on the call budget its lease holds
                !(pin && "lease" in pin),
              );
        releaseAdmission =
          slot instanceof Promise ? await timeStage(stageId, "preflight-slot", () => slot) : slot;
      } catch (error) {
        stageEnd(preflightStage);
        if (error instanceof IsolatedRejection && error.reason === "preflight_limit") {
          if (preflightTrace) publishPreflight(preflightTrace, "preflight_limit");
        }
        if (error instanceof IsolatedRejection) {
          observer?.rejected(
            setupCheck
              ? { laneClass: "control", mode: "setupCheck", role: "none", orgId }
              : { laneClass: control ? "control" : "standard", mode, role, orgId },
            error.reason,
            error.limit,
          );
        }
        throw error;
      }
      let config = meta.config;
      let credentialConfig: CredentialConfig | undefined;
      let orgAdmissionPolicy: OrgAdmissionPolicy | undefined;
      let grant: IsolatedInvocationGrant | undefined;
      try {
        await traceKernelQueries(stageId, async () => {
          if (codecCall?.credentialOperation && orgId !== undefined) {
            const resolved = await timeStage(stageId, "config-resolution", () =>
              withOrgScope(orgId, () => effective(orgId)),
            );
            codec?.remainingMs();
            if (
              !resolved.ok ||
              meta.signal?.aborted ||
              (!resolved.source && manifest.permissions?.credentialPlacements?.length)
            )
              throw new IsolatedRpcError("refused");
            config = resolved.config;
            if (resolved.source)
              credentialConfig = {
                operation: codecCall.credentialOperation,
                config,
                source: resolved.source,
              };
          } else if (orgId !== undefined && !setupCheck && !Object.hasOwn(meta, "config")) {
            // A dispatcher with a resolved snapshot supplies it, even when it is undefined.
            if (!orgIngress) throw new IsolatedRpcError("refused");
            const resolved = await timeStage(stageId, "config-resolution", () =>
              withOrgScope(orgId, () => effective(orgId)),
            );
            codec?.remainingMs();
            if (!resolved.ok || meta.signal?.aborted) throw new IsolatedRpcError("refused");
            config = resolved.config;
          }
          if (lanes.frozen) {
            const deadline = codec?.deadline ?? facts?.deadlineAt;
            if (pin || setupCheck) await lanes.waitForDecision(meta.signal, deadline);
            else await lanes.beforeAdmission(meta.signal, deadline);
          }
          grant = await timeStage(stageId, "grant-check", () =>
            preflightTrace
              ? timeGrantCheck(preflightTrace, () =>
                  authorize(orgId, codecCall?.storage ? { signal: meta.signal } : undefined),
                )
              : authorize(orgId, codecCall?.storage ? { signal: meta.signal } : undefined),
          );
          // Record it before the admission policy read: a fence during that read names itself too.
          if (grant && exchange?.channel?.method === "connect")
            gatewayAuthority = grant.authoritySignal;
          if (grant && orgId !== undefined && !setupCheck && readOrgAdmissionPolicy) {
            // Capacity reads may call through to PostgreSQL when the cache is unavailable.
            const read = linkSignals([grant.signal, meta.signal, codec?.signal]);
            let policyStart: number | undefined;
            const policyStage = stageStart(stageId, "policy-read");
            try {
              orgAdmissionPolicy = await readBoundedAdmissionPolicy(
                () => {
                  if (preflightTrace) policyStart = performance.now();
                  return readOrgAdmissionPolicy(orgId);
                },
                read.signal,
                codec?.deadline ?? facts?.deadlineAt,
                manifest.name,
                ctx.log,
                observer,
              );
            } finally {
              read.dispose();
              stageEnd(policyStage);
              if (preflightTrace && policyStart !== undefined)
                preflightTrace.policyMs = performance.now() - policyStart;
            }
          }
        });
      } catch (error) {
        // Dispatch takes ownership only after preflight succeeds.
        grant?.release();
        throw error;
      } finally {
        releaseAdmission();
        stageEnd(preflightStage);
        if (preflightTrace) publishPreflight(preflightTrace, "admitted");
      }
      if (!grant) throw new IsolatedRpcError("refused");
      // diagnostics only (#2308): the start of `invoke-scope`, published by the lanes' invoke
      const scopeAt = stageStamp(stageId);
      // assigned inside the traced preflight closure, so narrowed here for the closures below
      const admitted: IsolatedInvocationGrant = grant;
      // The caller's signal may follow long-lived sources: a linked signal for this invocation,
      // detached when it ends. Handles it opened close with the invocation (lanes cleanup).
      // A leased codec call also ends when its revision starts to drain (replaced, upgraded or
      // unloaded): it could otherwise outlast the drain by up to its method limit (3.2e).
      const draining = method?.lease ? ctx.draining : undefined;
      const caller =
        meta.signal || draining
          ? linkSignals([
              grant.signal,
              meta.signal,
              draining,
              codecCall?.device ? grant.authoritySignal : undefined,
            ])
          : undefined;
      try {
        codec?.remainingMs();
        const signal = caller?.signal ?? grant.signal;
        // Scheduling identity comes only from trusted tool dispatch metadata. Callback
        // arguments and child frames cannot choose the account or root conversation bucket.
        const scope: Invocation = {
          admission,
          deadline: codec?.deadline ?? facts?.deadlineAt,
          diagnosticCallId: stageId ?? dispatchCall?.callId,
          ...(scopeAt !== undefined && { diagnosticScopeAt: scopeAt }),
          orgAdmissionPolicy,
          orgId,
          role,
          mode: setupCheck ? "setupCheck" : mode,
          // the isolated tier hands an extension no secret value (3.3a): a brokered secret reaches
          // a request only through its broker; the rest of the config travels as is
          config:
            codecCall?.device || codecCall?.credentialOperation
              ? {}
              : withoutPaths(
                  withoutSecrets(deploymentSchema, config),
                  platformHiddenPaths(manifest.name, manifest.permissions, true),
                ),
          ...(credentialConfig && { credentialConfig }),
          signal,
          authoritySignal: grant.authoritySignal,
          toolCall,
          ...(watchCall !== undefined && toolCall === undefined && { watchCall }),
          receivedAt,
          grantChecked: grant.checked === true,
          ...(codec && { codec }),
          ...(codec &&
            codecCall?.target && {
              target: new TargetExchange(
                codec,
                codecCall.target,
                manifest.name,
                signal,
                codecSinkBudget,
              ),
            }),
          ...(codecCall?.providerProbe && { providerProbe: true }),
          ...(codecCall?.privateSearch && { privateSearch: true }),
          ...exchange,
          ...(exchange?.channel && {
            channelConfirm: async () =>
              !signal.aborted && (await admitted.confirm?.()) === true && !signal.aborted,
          }),
          ...(connectorCall && { connector: connectorCall }),
          // a leased codec method holds a stream slot under an RPC lease bounded by the codec
          // deadline (the lane renews it; the codec ends it at its deadline)
          ...(method?.lease && {
            work: "stream" as const,
            lease: {
              hardMs: Math.min(LANE_COLD_START_BUDGET_MS + method.maxTimeoutMs, MAX_RPC_LEASE_MS),
            },
          }),
        };
        if (pin) {
          // a connector session lives in the child that opened it: every call runs on its lane
          const payload = typeof args === "function" ? () => args(codec as never, config) : args;
          if ("lease" in pin) return (await lanes.invokeOn(pin.lease, id, payload, scope)) as T;
          const { codec: _codec, ...admission } = scope;
          const lease = await lanes.leaseSession(admission);
          pin.open(lease);
          return (await lanes.invokeOn(lease, id, payload, scope)) as T;
        }
        // Authority and capacity reads can yield after the first barrier. No lane
        // reservation exists yet. Drop this grant on handoff and start over on B.
        if (!setupCheck && lanes.frozen)
          await lanes.beforeAdmission(signal, codec?.deadline ?? facts?.deadlineAt);
        const device = codecCall?.device;
        if (device) {
          if (!codec || !orgId || !codecSinkBudget) throw new IsolatedRpcError("refused");
          const { call, bound, io } = device;
          const live = grant;
          const check = async () => {
            signal.throwIfAborted();
            await bound.check();
            if (!(await live.confirm?.())) throw new IsolatedRpcError("refused");
            signal.throwIfAborted();
            live.authoritySignal?.throwIfAborted();
            codec.remainingMs();
          };
          await check();
          if (call.method === "report") {
            const result = await lanes.invoke(id, [call], scope);
            await check();
            return parseDeviceOutcome(call, result) as T;
          }
          // A local device needs its gateway; a cloud engine is reached only from the host.
          if (!io && bound.provider === "device-local") throw new IsolatedRpcError("refused");
          const e2b = bound.provider === "device-e2b" ? deviceEngines?.e2b?.() : undefined;
          const docker =
            bound.provider === "device-docker" ? deviceEngines?.docker?.(bound) : undefined;
          if (bound.provider === "device-docker" && !docker) throw new IsolatedRpcError("refused");
          let closeDocker: (() => void) | undefined;
          const hold = device.hold;
          // A held stream counts against the lane that opens it. The slot is reserved once the
          // lane is bound, before the child gets the open step, so an over-cap open never
          // reaches the machine; it stays with the stream or is released when the open fails.
          let releaseLane: (() => void) | undefined;
          try {
            const outcome = await runDeviceBroker(
              { ...bound, signal, check, dispose: () => {} },
              {
                codec,
                lanes: {
                  invoke: (callback, payload, invocation) =>
                    lanes.invoke(
                      callback,
                      () => {
                        if (hold && callback === "device-provider.openStream" && !releaseLane)
                          releaseLane = reserveLaneStream(
                            quota,
                            quota.limits(),
                            codec.laneScope().lane,
                          );
                        return [
                          ...(typeof payload === "function" ? payload() : payload),
                          // The child relays a prepared step: it gets the method alone, never
                          // the file bytes, command or environment. A reduction keeps its
                          // arguments because the provider computes its own acknowledgement.
                          call.method === "lowerCeiling" ? call : { method: call.method },
                        ];
                      },
                      { ...scope, ...invocation },
                    ),
                },
                ...(e2b?.create && { store: e2b.create.store }),
                execInputs: () => device.credentials ?? {},
                ...(docker && { store: docker.store }),
                effective: async (active) => {
                  if (docker && dockerServiceMethods.has(call.method))
                    return {
                      engine: {
                        kind: "device-docker",
                        call,
                        budget: codecSinkBudget,
                        dispatch: (owner: BoundDeviceCall, attempt: () => void) =>
                          dockerServiceDispatch(docker, owner, call, attempt),
                      } as DeviceEngine,
                    };
                  const resolved = await deviceEngineRows<{ engine: DeviceEngine }>(
                    active,
                    call,
                    docker,
                    async () => {
                      if (!io) throw new IsolatedRpcError("refused");
                      return {
                        engine: {
                          kind: "device-local" as const,
                          protocol: DEVICE_DIAL_IN_PROTOCOL,
                          budget: codecSinkBudget,
                          descriptor: device.descriptor,
                          args: call.args,
                          maxWriteBytes: Math.floor((io.gateway.maxFrameBytes * 3) / 4),
                          gateway: io.gateway,
                          ...(io.ceiling && { ceiling: io.ceiling }),
                          timeoutMs: io.timeoutMs,
                        },
                      };
                    },
                    async () => {
                      if (!e2b) throw new IsolatedRpcError("refused");
                      const reviewed = reviewedE2bConfig(deploymentSchema, config);
                      return {
                        engine: {
                          kind: "device-e2b",
                          call,
                          budget: codecSinkBudget,
                          dispatch: (active, attempt, credentials) =>
                            e2bDispatch(e2b, active, call, reviewed, attempt, credentials),
                        },
                      };
                    },
                    async () => ({
                      engine: takeKubernetesRow(bound, call, deviceEngines?.kubernetes?.(), config),
                    }),
                  );
                  if ("close" in resolved) closeDocker = resolved.close;
                  return resolved;
                },
                ...(hold && { hold }),
              },
            );
            return outcome as T;
          } finally {
            closeDocker?.();
            if (hold && releaseLane) hold.release(releaseLane);
          }
        }
        const storage = codecCall?.storage;
        if (storage) {
          if (!codec) throw new IsolatedRpcError("refused");
          const live = grant;
          if (codecCall.method === "list" && storageGate?.isProbe(meta.signal))
            scope.storageProbe = () => !signal.aborted && storageGate.isProbe(meta.signal);
          const confirm = async () => (await live.confirm?.()) === true && !signal.aborted;
          const reply = await lanes.invoke(id, () => [storage.request(codec, confirm)], scope);
          // Redeem before releasing the grant. No signed result is a lane reply.
          return (await storage.redeem(codec, reply)) as T;
        }
        if (typeof args === "function") {
          if (!codec) throw new IsolatedRpcError("refused");
          const pending = lanes.invoke(
            id,
            () => (scope.target ? [scope.target.request()] : args(codec, config)),
            scope,
          );
          // codec.run races cancellation, which can win before the lane releases
          // its invocation. A new gateway term must wait for that release.
          if (scope.channel?.method === "connect")
            gatewaySettled = pending.then(
              () => {},
              () => {},
            );
          const result = (await pending) as T;
          if ((scope.target || scope.channel) && (!(await admitted.confirm?.()) || signal.aborted))
            throw new IsolatedRpcError("refused");
          if (descriptor.kind === "hook.policy") {
            if (codec.referenceCount !== 0 || signal.aborted) throw new IsolatedRpcError("refused");
            if (!(await admitted.confirm?.()) || signal.aborted || admitted.signal.aborted)
              throw new IsolatedRpcError("refused");
            codec.remainingMs();
          }
          if (codecCall?.confirmResult) {
            await asPlatform("Confirm the classified push delivery", codecCall.confirmResult);
            codec.remainingMs();
          }
          return result;
        }
        if (scope.connectionCheck) {
          if (!(await scope.connectionCheck()) || !(await admitted.confirm?.()) || signal.aborted)
            throw new IsolatedRpcError("refused");
          const result = await lanes.invoke(id, args, scope);
          if (!(await scope.connectionCheck()) || !(await admitted.confirm?.()) || signal.aborted)
            throw new IsolatedRpcError("refused");
          return result as T;
        }
        return (await lanes.invoke(id, args, scope)) as T;
      } finally {
        const end = () => {
          caller?.dispose();
          admitted.release();
        };
        // A held device stream keeps the grant and its signals until it closes.
        if (codecCall?.device?.hold) codecCall.device.hold.release(end);
        else end();
      }
    };
    if (!codec) return invoke();
    try {
      try {
        // The device broker owns its codec until the last callback, including cancellation.
        if (codecCall?.device && codecCall.device.call.method !== "report") return await invoke();
        const value = await codec.run(async () => {
          let reply: T;
          try {
            reply = await invoke();
          } catch (error) {
            throw failed ? failed(error, codec) : error;
          }
          return finish ? finish(reply, codec) : reply;
        });
        codec.complete();
        return value;
      } finally {
        if (codecCall?.device?.hold) codecCall.device.hold.release(() => codec.close());
        else codec.close();
        if (gatewaySettled) await settleGateway(gatewaySettled);
      }
    } catch (error) {
      throw gatewayFence(error);
    }
  };
  const id = descriptor.id;
  switch (descriptor.kind) {
    case "device-provider": {
      const snapshot = parseDeviceDescriptor(
        manifest.name,
        descriptor.descriptor,
        manifest.permissions?.dialIn,
      );
      const refuse = async () => {
        throw new IsolatedRpcError("refused");
      };
      const impl: Record<string, unknown> = { declarations: snapshot.declarations };
      const callbacks: Record<string, unknown> = {};
      for (const method of snapshot.methods) {
        if (method.startsWith("dialIn.")) callbacks[method.slice(7)] = refuse;
        else impl[method] = refuse;
      }
      if (Object.keys(callbacks).length) impl.dialIn = callbacks;
      const dispatch = async (method: DeviceHostMethod, positional: unknown[]) => {
        const { args, signal } = deviceCallArgs(method, positional);
        const ticket = fixtureCalls.get(signal);
        fixtureCalls.delete(signal);
        if (!ticket) throw new IsolatedRpcError("refused");
        const { bound, io, hold } = ticket;
        if (
          bound.provider !== manifest.name ||
          bound.method !== method ||
          bound.revision !== revision
        )
          throw new IsolatedRpcError("refused");
        const parsed = parseDeviceCall(
          { method, args },
          {
            descriptor: snapshot,
            // Only local devices transfer the bytes in a machine socket frame.
            maxWriteBytes: deviceWriteLimit(bound.provider, io),
          },
        );
        if (parsed.method !== "report" && !isDeviceWorkMethod(parsed.method))
          throw new IsolatedRpcError("refused");
        const call = parsed as Extract<DeviceCall, { method: DeviceHostMethod }>;
        const principal = bound.principal;
        if ((method === "openStream") !== !!hold) throw new IsolatedRpcError("refused");
        // A held stream pins the grant, the caller's link and the codec for its whole life. An
        // unbound one lives at most one unary call; a bound one (a minted viewer binding) at most
        // its binding's lifetime and the marker margin.
        const streamBinding = isStreamBinding(bound.stream) ? bound.stream : undefined;
        if (
          hold &&
          (streamBinding
            ? bound.parentDeadline > streamBinding.expiresAt + BOUND_STREAM_MARKER_MARGIN_MS
            : bound.parentDeadline - performance.now() > DEVICE_STREAM_MAX_LIFETIME_MS)
        )
          throw new IsolatedRpcError("refused");
        // Streams that hold no child slot stay within the org's lane capacity (refused first).
        const releaseOrg = hold && reserveOrgStream(quota, quota.limits(), bound.orgId);
        try {
          const result = await send<ReturnType<typeof parseDeviceOutcome>>(
            `device-provider.${method}`,
            [],
            { signal, orgId: bound.orgId },
            {
              orgIngress: true,
              codecCall: {
                point: deviceProviderCodec.point,
                method,
                roles: deviceProviderRoles(bound, io, dialIn),
                deadline: bound.parentDeadline,
                device: {
                  bound,
                  descriptor: snapshot,
                  call,
                  io,
                  hold,
                  credentials: ticket.credentials,
                },
                ...(principal.kind === "account" && {
                  admission: {
                    accountId: principal.accountId,
                    conversationId: principal.conversationId ?? undefined,
                  },
                }),
              },
            },
          );
          if (result.ok) {
            if (!hold) return result.value;
            if (!hold.stream) throw new IsolatedRpcError("refused");
            return hold.stream;
          }
          throw decodeDeviceError(result.error, {
            deviceId: bound.deviceId,
            timeoutMs: io?.timeoutMs ?? 0,
          });
        } catch (error) {
          hold?.close("failed");
          if (isDockerFrameRefusal(error) || isNetworkRepublishRequired(error)) throw error;
          throw decodeDeviceError(encodeDeviceBrokerError(error), {
            deviceId: bound.deviceId,
            timeoutMs: io?.timeoutMs ?? 0,
          });
        } finally {
          if (releaseOrg) hold.release(releaseOrg);
        }
      };
      impl.report = (...args: unknown[]) => dispatch("report", args);
      // Direct callback invocation stays closed. The gateway binds a private adapter below.
      for (const method of snapshot.methods)
        if (isDeviceWorkMethod(method))
          impl[method] = (...args: unknown[]) => dispatch(method, args);
      // The manifest protocol was matched to the reviewed section before binding.
      const checked = checkDeviceProvider(manifest.name, impl, manifest.permissions?.dialIn);
      const dialIn = servesDialIn({ impl: checked });
      if (checked.dialIn && roles.includes("gateway")) {
        isolatedConnections.set(checked.dialIn, (socket) =>
          connectDevice(socket, {
            ctx,
            provider: manifest.name,
            revision,
            codecSinkBudget,
            authorize,
            snapshot,
            quota,
            invoke: (method, payload, signal, confirm, deadline, pull) =>
              send(
                `device-provider.${method}`,
                [payload],
                { orgId: socket.orgId, signal },
                {
                  orgIngress: true,
                  codecCall: {
                    point: deviceProviderCodec.point,
                    method,
                    roles: ["gateway"],
                    deadline,
                  },
                  exchange: { connectionCheck: confirm, ...(pull && { dialInPull: pull }) },
                },
              ),
          }),
        );
      }
      ctx.provide(
        deviceProviderCodec.point,
        markIsolatedPoint(checked, revision, kubernetesImages),
      );
      break;
    }
    case "http.route": {
      // The kernel already resolved the caller and validated the request (dispatch). The child
      // gets one frame; a body over the frame limit it pulls (`http.read`), a large or streamed
      // response it writes (`http.respond` / `write` / `end`), a socket it drives (`http.ws.*`),
      // all through this invocation's exchange, which its end fences. A stream or socket is a
      // leased invocation in a stream slot of the lane, bounded by the route's longest life (the
      // dispatch ends it sooner at the effective limit). The response policy runs on the kernel.
      const declared = (manifest.permissions?.http ?? []).find(
        (r) => routeKey(r) === descriptor.route,
      );
      const response = declared?.response ?? "unary";
      const leaseFor = () => ({
        work: "stream" as const,
        lease: {
          hardMs: Math.min(
            (declared?.limits?.streamSeconds ?? ROUTE_STREAM_SECONDS_MAX) * 1000,
            MAX_RPC_LEASE_MS,
          ),
        },
      });
      const invoke = (
        caller: RouteCaller,
        frame: HttpRequestFrame,
        http: HttpExchange,
        signal: AbortSignal,
        route?: Invocation["route"],
      ) => {
        const orgId = "orgId" in caller ? caller.orgId : undefined;
        // the caller without its config: the child gets the effective config only through the
        // invocation's config versions (never a second copy in the arguments)
        const { config: _config, ...publicCaller } = caller as RouteCaller & { config?: unknown };
        return send<unknown>(
          id,
          [frame, serializable(publicCaller as Meta)],
          {
            ...(orgId !== undefined && { orgId }),
            ...("config" in caller && { config: caller.config }),
            signal,
          },
          { exchange: { http, ...(response !== "unary" && leaseFor()), ...(route && { route }) } },
        );
      };
      const encode = async (req: Request, input: RouteInput, mode: HttpRequestFrame["mode"]) => {
        try {
          return await encodeHttpRequest(req, input, mode);
        } catch (error) {
          if (error instanceof IsolatedHttpBodyTooLarge) {
            throw new ApiError("payload_too_large", "The request body is too large");
          }
          throw error;
        }
      };
      if (response === "websocket") {
        ctx.http.registerRouter({
          [descriptor.route]: {
            websocket: async (socket, req, caller, input) => {
              const { frame } = await encode(req, input, "socket");
              const http = new HttpExchange(undefined, socket);
              // the child answers once the socket closed; a child that does not is ended
              // shortly after (its lease would hold the stream slot until its hard limit)
              const settle = new AbortController();
              let grace: NodeJS.Timeout | undefined;
              socket.signal.addEventListener("abort", () => {
                grace = setTimeout(() => settle.abort(), SOCKET_SETTLE_MS);
              });
              try {
                httpWrittenReply.parse(await invoke(caller, frame, http, settle.signal));
              } finally {
                clearTimeout(grace);
                http.finish();
                closeByKernel(socket, ROUTE_SOCKET_CLOSE.goingAway, "handler ended");
              }
            },
          },
        });
        break;
      }
      const handler: RouteHandler = async (req, caller, input) => {
        const { frame, pulled } = await encode(req, input, response);
        const http = new HttpExchange(pulled);
        // A unary route carries its scope for device access (5.1e PR 3b): the guard's own caller
        // object, the viewer read now, while the handler still runs in the request's context, and
        // the route budget. A stream or socket route carries none: its viewer methods refuse.
        const route = routeScopeOf(caller, response);
        const reply = invoke(caller, frame, http, req.signal, route);
        reply.then(
          () => http.finish(),
          (error: unknown) => http.finish(error),
        );
        const first = await Promise.race([
          reply.then((value) => ({ value })),
          http.head.then((head) => ({ head })),
        ]);
        if ("head" in first) {
          const nullBody = [204, 205, 304].includes(first.head.status);
          if (nullBody) await http.body.cancel().catch(() => {});
          return new Response(nullBody ? null : http.body, {
            status: first.head.status,
            headers: first.head.headers,
          });
        }
        if (!httpWrittenReply.safeParse(first.value).success)
          return decodeHttpResponse(first.value);
        // written (its head settled first, but the reply's handler ran before it)
        if (!http.responded) throw new IsolatedRpcError("refused");
        const head = await http.head;
        return new Response(http.body, { status: head.status, headers: head.headers });
      };
      ctx.http.registerRouter({ [descriptor.route]: handler });
      break;
    }
    case "tool": {
      const handler: ToolHandler = (input, meta) =>
        send(id, [input, serializable(meta)], meta, { toolCall: meta });
      const watchId = descriptor.watchId;
      const watch: ToolWatcher | undefined = watchId
        ? (meta) =>
            send(watchId, [serializable(meta)], meta, { dispatchCall: meta, watchCall: meta })
        : undefined;
      ctx.tools.register(descriptor.spec, handler, watch && { watch });
      break;
    }
    case "ui.view":
      ctx.ui.view(descriptor.target, (meta: UiRenderArgs) =>
        send<UiView>(id, [serializable(meta)], meta),
      );
      break;
    // An org action or query runs for its person: the kernel's handle stays on the host, bound to
    // this invocation; the child gets only a placeholder it maps to that invocation (5.1e PR 4p).
    case "ui.action":
      ctx.ui.action(descriptor.target, (meta: UiActionArgs) =>
        send<UiActionResult>(id, [uiArgs(meta)], meta, uiPerson(meta, UI_CALL_TIMEOUT_MS)),
      );
      break;
    case "ui.query":
      ctx.ui.query(descriptor.target, (meta: UiQueryArgs) =>
        send(id, [uiArgs(meta)], meta, uiPerson(meta, UI_QUERY_TIMEOUT_MS)),
      );
      break;
    case "setup.check":
      ctx.setup.check(descriptor.target, {
        place: descriptor.place,
        run: (meta: SetupCheckArgs) => {
          if (
            descriptor.place === "channel-connection" &&
            meta.target.kind === "channel-connection"
          ) {
            const { probe, ...target } = meta.target;
            if (
              !probe ||
              !target.credentialPresent ||
              !manifest.permissions?.channelCredentials?.some(
                (d) => d.operation === `channel.setup.${descriptor.target}`,
              )
            )
              throw new IsolatedRpcError("refused");
            return send<SetupCheckResult>(id, [{ ...serializable(meta), target }], meta, {
              setupCheck: true,
              exchange: { channelProbe: probe },
            });
          }
          // An identity source's client secret stays with the kernel (2.3a): its setup checks get
          // only the policy projection (client ID and reviewed public fields), never the raw config.
          const policy = manifest.permissions?.identityPolicy;
          const scoped =
            policy === undefined
              ? meta
              : {
                  ...meta,
                  config: identityConfig(deploymentSchema, meta.config, policy).projection,
                };
          const args = serializable(scoped);
          if (meta.target.kind === "extension-deployment" || policy !== undefined) {
            // The deployment target and the call use the same config snapshot. An identity source's
            // target never carries config, whatever its kind (defense in depth beside registration).
            const { config: _, ...target } = meta.target as SetupCheckArgs["target"] & {
              config?: unknown;
            };
            args.target = target;
          }
          if (meta.target.kind === "extension-deployment" && meta.arkDiscovery) {
            args.arkDiscovery = { present: meta.arkDiscovery.present };
            return send<SetupCheckResult>(id, [args], scoped, {
              setupCheck: true,
              exchange: { arkDiscovery: meta.arkDiscovery },
            });
          }
          return send<SetupCheckResult>(id, [args], scoped, { setupCheck: true });
        },
      });
      break;
    case "service.event": {
      // 5.1e PR 4e: the revision's own ctx.deviceAccess keeps host_not_declared, the host key's
      // gate and the revocation withdrawal; the delivery job (ServiceEvents) awaits this call.
      // Only a conversation target provider: its handler's mirror writes cross through the
      // event's service mirror, and nothing else reaches it from the child.
      const deviceAccess = ctx.deviceAccess;
      if (!deviceAccess || !manifest.provides.includes(targetCodec.point))
        throw new IsolatedRpcError("refused");
      deviceAccess.onServiceEvent(descriptor.service, (event) => {
        // the delivery attempt's end and deadline bound the child's call: a handler does not
        // keep writing after its attempt failed (#2281 review L1)
        const attempt = serviceEventAttemptSignal();
        return send<void>(
          id,
          () => [],
          { orgId: event.orgId, ...(attempt && { signal: attempt }) },
          {
            // the delivery job carries no config: the org's effective config is read here
            orgIngress: true,
            codecCall: {
              point: targetCodec.point,
              method: "service",
              target: {
                method: "service",
                args: {
                  orgId: event.orgId,
                  accountId: event.accountId,
                  deviceId: event.deviceId,
                  seq: event.seq,
                  body: event.body,
                },
              },
              roles: ["worker"],
              admission: { accountId: event.accountId },
              deadline: performance.now() + SERVICE_EVENT_CODEC_MS,
            },
            finish: (value) => {
              if (value !== null) throw new IsolatedRpcError("invalid");
            },
          },
        );
      });
      break;
    }
    case "queue":
      ctx.queue.define(
        descriptor.name,
        (data) => send<void>(id, [data], {}, { orgIngress: true }),
        descriptor.concurrency === undefined ? undefined : { concurrency: descriptor.concurrency },
      );
      break;
    case "bus":
      await ctx.bus.subscribe(descriptor.topic, async (data) => {
        const message = z.object({ orgId: key, payload: z.unknown() }).safeParse(data);
        if (message.success)
          await send<void>(
            id,
            [message.data.payload],
            { orgId: message.data.orgId },
            { orgIngress: true },
          );
      });
      break;
    case "hook.policy": {
      ctx.hooks.on(
        descriptor.mount,
        async (event, signal, config) => {
          const reply = await send(
            id,
            (codec) => [policyRequest(event, codec, policyInputBudget)],
            {
              orgId: event.orgId,
              signal,
              config: config?.config,
            },
          );
          return policyDecision(reply);
        },
        { mode: "policy" },
      );
      break;
    }
    case "hook.observe": {
      const observe: HookHandler<AvailableHook> = async (event, signal, config) => {
        const orgId = "orgId" in event && typeof event.orgId === "string" ? event.orgId : undefined;
        await send(id, [event], { orgId, signal, ...(config && { config: config.config }) });
      };
      ctx.hooks.on(descriptor.mount, observe, { mode: "observe" });
      break;
    }
    case "trigger-source": {
      const events = triggerDeclarations(
        descriptor.events,
        manifest.permissions?.triggers?.emit ?? [],
      );
      const subjectLinkId = descriptor.subjectLinkId;
      const point: TriggerSourceWithDeadline = {
        events: () => structuredClone(events),
        visible: async (meta, deadline = performance.now() + CODEC_RPC_CEILING_MS) => {
          const visible: string[] = [];
          for (const payload of triggerVisibilityBatches(meta)) {
            const answer = await send(descriptor.visibleId, [payload], meta, {
              codecCall: {
                point: triggerSourceCodec.point,
                method: "visible",
                deadline,
                roles: ["api", "worker"],
              },
            });
            visible.push(...triggerVisible(payload.accountIds, answer));
          }
          return visible;
        },
        ...(subjectLinkId && {
          subjectLink: async (meta) =>
            triggerLink(
              manifest.name,
              await send(
                subjectLinkId,
                [triggerLinkRequest(meta)],
                { orgId: meta.orgId, config: undefined },
                {
                  codecCall: {
                    point: triggerSourceCodec.point,
                    method: "subjectLink",
                    roles: ["api", "worker"],
                  },
                },
              ),
            ),
        }),
      };
      ctx.provide(triggerSourceCodec.point, isolatedPoint(point));
      break;
    }
    case "context": {
      const point: ContextProvider = {
        provide: async (meta) =>
          contextReply(
            await send(id, [contextRequest(meta)], meta, {
              codecCall: {
                point: contextCodec.point,
                method: "provide",
                roles: ["worker"],
              },
            }),
          ),
      };
      ctx.provide(contextCodec.point, isolatedPoint(point));
      break;
    }
    case "counter": {
      const report: CounterReportAdapter["report"] = async (
        event,
        signal,
        { config },
        deadline,
      ) => {
        if (!manifest.permissions?.hooks?.includes("usage.report"))
          throw new IsolatedRpcError("refused");
        counterAck(
          await send(
            "counter.report",
            [counterRequest(event)],
            { orgId: event.orgId, signal, config },
            {
              codecCall: {
                point: counterCodec.point,
                method: "report",
                deadline,
                roles: ["worker"],
              },
            },
          ),
        );
      };
      const readUsageCounters: UsageCounterProvider["readUsageCounters"] = async ({
        orgId,
        tz,
        days,
        config,
        signal,
      }) =>
        counterReadReply(
          await send(
            "counter.readUsageCounters",
            [counterReadRequest({ orgId, tz, days })],
            { orgId, config, signal },
            {
              codecCall: {
                point: counterCodec.point,
                method: "readUsageCounters",
                roles: ["api"],
              },
            },
          ),
        );
      const configured = async (config: unknown, _presence?: unknown, orgId?: string) =>
        configuredReply(
          await send(
            "counter.configured",
            [projectProviderConfig(deploymentSchema, config)],
            { orgId, config: {} },
            {
              codecCall: {
                point: counterCodec.point,
                method: "configured",
                roles: ["api", "worker"],
                providerProbe: true,
              },
            },
          ),
        );
      // only the methods the child registered: an absent one stays absent (no report, no read)
      const point: Partial<CounterReportAdapter & UsageCounterProvider> & {
        configured?: typeof configured;
      } = {
        ...(descriptor.configured && { configured }),
        ...(descriptor.reportId && { report }),
        ...(descriptor.readId && { readUsageCounters }),
      };
      ctx.provide(counterCodec.point, isolatedPoint(point));
      break;
    }
    case "channel": {
      const credentials = manifest.permissions?.channelCredentials ?? [];
      const invoke = <T>(
        method: ChannelMethod,
        args: ConstructorParameters<typeof ChannelExchange>[1],
        channel = new ChannelExchange(method, args),
      ) => {
        if (credentials.length && !args.broker) throw new IsolatedRpcError("refused");
        return send<T>(
          `channel.${method}`,
          (codec) => [channel.request(codec)],
          { signal: args.signal },
          {
            orgIngress: true,
            exchange: { channel },
            codecCall: {
              point: channelCodec.point,
              method,
              roles:
                method === "connect" || method === "webhook"
                  ? ["gateway"]
                  : ["worker", "api", "gateway"],
              netFetchLimit: method === "connect" ? CHANNEL_TERM_REQUESTS : 64,
              ...(method === "webhook" && { sinkBytes: 8 * 1024 * 1024 }),
            },
            finish: (value, codec) => channelReply(method, value, codec) as T,
          },
        );
      };
      const point: Channel = {
        connectionSchema: channelSchema(descriptor.schema, credentials),
        features: descriptor.features,
        verify: (args) => invoke("verify", args),
        async connect(args) {
          let failedRenewals = 0;
          // Consecutive grant fences that were not revocations, since the last served event or
          // scheduled rotation. An idle connection can carry a count across hours: harmless, as
          // the give-up hands the connection to the supervisor, which connects it again.
          let uncertain = 0;
          let reopenAfterMs = 0;
          // Stay under the same supervisor lease. Await lane cleanup before opening another term.
          while (!args.signal.aborted) {
            if (reopenAfterMs > 0 && !(await gatewayBackoff(reopenAfterMs, args.signal))) return;
            reopenAfterMs = 0;
            const term = linkSignals([args.signal]);
            term.deadline(MAX_RPC_LEASE_MS - 60000);
            const renew = new Error("Renew channel term");
            const call = { ...args, signal: term.signal };
            const channel = new ChannelExchange("connect", call, () => term.abort(renew));
            try {
              await invoke<void>("connect", call, channel);
              throw new IsolatedRpcError("closed");
            } catch (error) {
              if (args.signal.aborted) return;
              if (error instanceof IsolatedGrantUncertain) {
                // The grant could not be confirmed, which is not a revocation (#2195). The term
                // has stopped (no traffic on an unverified grant); the next term's admission
                // checks PostgreSQL again before it serves, and refuses a real revocation for
                // good. Repeated inconclusive checks back off, then end the connection.
                if (channel.eventProgress === "accepted") uncertain = 0;
                const fields = {
                  plugin: manifest.name,
                  connectionId: args.connectionId,
                  reason: error.reason,
                  phase: error.phase,
                  attempt: uncertain + 1,
                };
                if (++uncertain > MAX_GATEWAY_GRANT_REOPENS) {
                  ctx.log.warn(
                    "Isolated gateway connection closed: grant still unconfirmed",
                    fields,
                  );
                  observer?.gatewayGrantClosed();
                  throw error;
                }
                reopenAfterMs = gatewayReopenDelay(uncertain);
                ctx.log.warn("Isolated gateway connection fenced: reopening after a grant check", {
                  ...fields,
                  delayMs: Math.round(reopenAfterMs),
                });
                continue;
              }
              if (
                error instanceof GatewaySettleTimeout ||
                !term.signal.aborted ||
                (term.signal.reason !== renew && term.signal.reason?.name !== "TimeoutError")
              )
                throw error;
              // A scheduled rotation ran its whole term on a confirmed grant.
              if (term.signal.reason?.name === "TimeoutError") uncertain = 0;
              // Empty scheduled rotations neither consume nor reset the failure budget.
              if (channel.eventProgress === "accepted") failedRenewals = 0;
              if (
                channel.eventProgress === "failed" &&
                ++failedRenewals > MAX_FAILED_GATEWAY_RENEWALS
              )
                throw new IsolatedRpcError("closed");
            } finally {
              term.abort();
            }
          }
        },
        send: (args) => invoke("send", args),
        update: (args) => invoke("update", args),
        ...(descriptor.webhook && { webhook: { handle: (args) => invoke("webhook", args) } }),
        ...(descriptor.sendFile && { sendFile: (args) => invoke("sendFile", args) }),
      };
      ctx.provide(channelCodec.point, isolatedPoint(point));
      break;
    }
    case "directory": {
      const point: Directory = {
        ...(descriptor.configured && {
          configured: async (config: unknown, _presence?: unknown, orgId?: string) =>
            configuredReply(
              await send(
                "directory.configured",
                [projectProviderConfig(deploymentSchema, config)],
                { orgId, config: {} },
                {
                  codecCall: {
                    point: directoryCodec.point,
                    method: "configured",
                    roles: ["api", "gateway", "worker"],
                    providerProbe: true,
                  },
                },
              ),
            ),
        }),
        listMembers: async ({ orgId, cursor, signal }) =>
          directoryReply(
            await send(
              "directory.listMembers",
              (codec, config) => [
                directoryRequest({
                  orgId: codec.laneScope().orgId,
                  cursor,
                  ...projectProviderConfig(deploymentSchema, config),
                }),
              ],
              { orgId, config: {}, signal },
              {
                codecCall: {
                  point: directoryCodec.point,
                  method: "listMembers",
                  credentialOperation: "directory.listMembers",
                  roles: ["worker"],
                },
              },
            ),
          ),
      };
      ctx.provide(directoryCodec.point, isolatedPoint(point));
      break;
    }
    case "web-search": {
      const point: WebSearchProvider = {
        ...(descriptor.configured && {
          configured: async (config: unknown, _presence?: unknown, orgId?: string) =>
            configuredReply(
              await send(
                "web-search.configured",
                [projectProviderConfig(deploymentSchema, config)],
                { orgId, config: {} },
                {
                  codecCall: {
                    point: webSearchCodec.point,
                    method: "configured",
                    roles: ["api", "gateway", "worker"],
                    providerProbe: true,
                  },
                },
              ),
            ),
        }),
        search: async ({ orgId, config: _config, signal, ...args }) =>
          searchReply(
            await send(
              "web-search.search",
              (codec, config) => [
                searchRequest({
                  ...args,
                  orgId: codec.laneScope().orgId,
                  ...projectProviderConfig(deploymentSchema, config),
                }),
              ],
              { orgId, config: {}, signal },
              {
                codecCall: {
                  point: webSearchCodec.point,
                  method: "search",
                  deadline: toolCallDeadlines.get(signal),
                  roles: ["api", "worker"],
                  privateSearch: true,
                  credentialOperation: "web-search.search",
                },
              },
            ),
            args.maxResults,
          ),
      };
      ctx.provide(webSearchCodec.point, isolatedPoint(point));
      break;
    }
    case "conversation-target": {
      const invoke = (target: TargetDispatch) => {
        const { method, args } = target;
        const list = method === "targets";
        return send<unknown>(
          `conversation-target.${method}`,
          () => [],
          { orgId: args.orgId, config: args.config, signal: args.signal },
          {
            codecCall: {
              point: targetCodec.point,
              method,
              target,
              roles: list ? ["api"] : ["worker"],
              admission: {
                accountId: args.accountId,
                ...(target.method !== "targets" && { conversationId: target.args.conversationId }),
              },
              ...(list && { sinkBytes: CODEC_SINK_MAX_BYTES }),
            },
            finish: (value, codec) => {
              if (!list) {
                if (value !== null && (method === "send" || method === "answer"))
                  return parseConversationTargetResult(value);
                if (value !== null) throw new IsolatedRpcError("invalid");
                return;
              }
              const bytes = codec.sink?.take();
              if (!bytes || bytes.length !== value || codec.sink?.overloaded)
                throw new IsolatedRpcError("invalid");
              const result = parseBytes(bytes);
              if (!Array.isArray(result)) throw new IsolatedRpcError("invalid");
              return result;
            },
          },
        );
      };
      const point: ConversationTarget = {
        targets: (args) => invoke({ method: "targets", args }) as Promise<ConversationTargetInfo[]>,
        start: async (args) => {
          await invoke({ method: "start", args });
        },
        send: async (args) => {
          await invoke({ method: "send", args });
        },
        answer: async (args) => {
          await invoke({ method: "answer", args });
        },
        stop: async (args) => {
          await invoke({ method: "stop", args });
        },
        deleted: async (args) => {
          await invoke({ method: "deleted", args });
        },
      };
      ctx.provide(targetCodec.point, isolatedPoint(point));
      break;
    }
    case "web-fetch": {
      // plan task 3.2e: `fetch` is leased (past the unary ceiling, bounded by the WebFetch call's
      // deadline), its markdown arrives through the invocation's sink, and its `net.fetch`
      // requests are bounded; `configured` stays a short unary call. 3.3a prerequisite (a): the
      // child gets the public config and credential presence only; the key reaches the provider's
      // request through a `web-fetch.fetch` credential placement
      // `configured` answers through the lane, so asynchronously; the kernel awaits it either way
      const point: Omit<WebFetchProvider, "configured"> & { configured?: ProviderConfigured } = {
        ...(descriptor.configured && {
          configured: async (config: unknown, _presence?: unknown, orgId?: string) =>
            configuredReply(
              await send(
                "web-fetch.configured",
                [projectProviderConfig(deploymentSchema, config)],
                { orgId, config: {} },
                {
                  codecCall: {
                    point: webFetchCodec.point,
                    method: "configured",
                    roles: ["api", "gateway", "worker"],
                    providerProbe: true,
                  },
                },
              ),
            ),
        }),
        fetch: async ({ url, orgId, signal }) => {
          const maxChars = webFetchChars(webFetchMaxChars?.() ?? WEB_FETCH_DEFAULT_CHARS);
          return send<WebFetchPage>(
            "web-fetch.fetch",
            (codec, config) => [
              fetchRequest({
                url,
                orgId: codec.laneScope().orgId,
                maxChars,
                ...projectProviderConfig(deploymentSchema, config),
              }),
            ],
            { orgId, config: {}, signal },
            {
              codecCall: {
                point: webFetchCodec.point,
                method: "fetch",
                deadline: toolCallDeadlines.get(signal),
                roles: ["api", "worker"],
                sinkBytes: webFetchSinkBytes(maxChars),
                netFetchLimit: WEB_FETCH_NET_LIMIT,
                credentialOperation: "web-fetch.fetch",
              },
              finish: (value, codec) =>
                fetchReply(value, codec.sink, codec.netFetchCount, maxChars),
              // the child may fail outright once a request is refused (a provider that does not
              // catch it): the kernel's own count still decides the error
              failed: (error, codec) =>
                codec.netFetchCount.exceeded
                  ? netLimitError()
                  : codec.sink?.overloaded
                    ? sinkFullError()
                    : error,
            },
          );
        },
      };
      ctx.provide(webFetchCodec.point, isolatedPoint(point as WebFetchProvider));
      break;
    }
    case "file-preview": {
      const point: FilePreviewProvider = {
        previewers: descriptor.previewers.map(({ renderId, embed, accepts, ...previewer }) => ({
          ...previewer,
          accepts: {
            ...(accepts.mimeTypes !== undefined && { mimeTypes: accepts.mimeTypes }),
            ...(accepts.extensions !== undefined && { extensions: accepts.extensions }),
          },
          ...(embed !== undefined && { embed }),
          ...(renderId && {
            render: async (args) => {
              const source = previewSources.get(args);
              if (!source) throw new IsolatedRpcError("refused");
              return previewReply(
                await send(
                  renderId,
                  (codec) => [previewInvocationRequest(args, previewer.maxBytes, codec)],
                  args,
                  {
                    codecCall: {
                      point: filePreviewCodec.point,
                      method: "render",
                      roles: ["api"],
                      deadline: source.deadline,
                    },
                  },
                ),
              );
            },
          }),
        })),
      };
      ctx.provide(filePreviewCodec.point, isolatedPoint(point));
      break;
    }
    case "identity-source": {
      const policy = manifest.permissions?.identityPolicy;
      if (!policy || !manifest.provides.includes(identitySourceCodec.point)) {
        throw new IsolatedRpcError("refused");
      }
      const jwks = new IdentityJwks();
      const point: IdentitySource & { [isolatedIdentityRevision]: string } = {
        [isolatedIdentityRevision]: revision,
        label: policy.label,
        ...(policy.tenant && { tenant: policy.tenant }),
        async authorizeUrl(args) {
          const config = identityConfig(deploymentSchema, args.config, policy);
          const { redirectUri, state, nonce } = args;
          const reply = await send(
            id,
            [
              {
                config: config.projection,
                redirectUri,
                state,
                nonce,
                ...(policy.pkce && {
                  codeChallenge: args.codeChallenge,
                  codeChallengeMethod: args.codeChallengeMethod,
                }),
              },
            ],
            { config: undefined, signal: args.signal },
            {
              codecCall: {
                point: identitySourceCodec.point,
                method: "authorizeUrl",
                deployment: true,
                roles: ["api"],
                admission: SIGN_IN_ADMISSION,
              },
              finish: (value) => checkIdentityAuthorizeUrl(value, policy, config.clientId, args),
            },
          );
          return reply;
        },
        async callback(args) {
          const config = identityConfig(deploymentSchema, args.config, policy);
          const exchange = identityExchange(ctx, manifest.name, policy, config, args, {
            network,
            jwks,
          });
          try {
            return await send(
              descriptor.callbackId,
              (codec) => [
                {
                  config: config.projection,
                  exchange: codec.issueHandle(exchange),
                  redirectUri: args.redirectUri,
                  nonce: args.nonce,
                },
              ],
              { config: undefined, signal: args.signal },
              {
                codecCall: {
                  point: identitySourceCodec.point,
                  method: "callback",
                  deployment: true,
                  roles: ["api"],
                  admission: SIGN_IN_ADMISSION,
                },
                async finish(value) {
                  try {
                    const tenantKey = identityTenantExchangeKey(policy);
                    if (tenantKey) {
                      const aux = await ctx.identityExchangeGrant?.(tenantKey);
                      if (!aux || aux.aborted) throw new IsolatedRpcError("refused");
                      const now = identityConfig(deploymentSchema, ctx.config, policy);
                      if (
                        now.clientSecret !== config.clientSecret ||
                        now.clientId !== config.clientId
                      )
                        throw new IsolatedRpcError("refused");
                    }
                    const granted = await ctx.identityExchangeGrant?.(identityExchangeKey(policy));
                    if (!granted || granted.aborted || args.signal.aborted)
                      throw new IsolatedRpcError("refused");
                  } catch (error) {
                    exchange.reportRefusal("grant");
                    throw error;
                  }
                  try {
                    return exchange.redeem(value);
                  } catch (error) {
                    exchange.reportRefusal("evidence");
                    throw error;
                  }
                },
              },
            );
          } catch (error) {
            exchange.reportRefusal("callback");
            // the kernel's allowed-tenants check refused the account: so answered, whatever the
            // child made of the refused exchange
            if (exchange.accountRefused) throw new IsolatedIdentityRefused("allowed_tenants");
            throw error;
          }
        },
      };
      ctx.provide(identitySourceCodec.point, isolatedPoint(point));
      break;
    }
    case "connector": {
      if (!manifest.provides.includes(connectorCodec.point)) throw new IsolatedRpcError("refused");
      let endpointSchema: z.ZodType;
      try {
        endpointSchema = isolatedEndpointSchema(descriptor.endpointSchema);
      } catch {
        ctx.log.warn("Isolated extension registration refused", {
          plugin: manifest.name,
          descriptor: "connector",
          rule: "endpoint schema outside the isolated subset",
        });
        throw new IsolatedRpcError("refused");
      }
      const connectorSend: ConnectorSend = (method, request, options) =>
        send(
          CONNECTOR_CALLBACKS[method],
          [request],
          { orgId: options.orgId, config: {}, signal: options.signal },
          {
            codecCall: {
              point: connectorCodec.point,
              method,
              deadline: options.deadline,
              roles: ["api", "worker"],
            },
            pin: options.pin,
            ...(options.call && { connectorCall: options.call }),
          },
        );
      ctx.provide(
        connectorCodec.point,
        isolatedPoint(
          isolatedConnector({
            kind: descriptor.connectorKind,
            endpointSchema: endpointSchema as never,
            endpointJsonSchema: descriptor.endpointSchema,
            inspect: descriptor.inspect,
            send: connectorSend,
          }),
        ),
      );
      break;
    }
    case "object-store": {
      reviewedStorageConfig(deploymentSchema, ctx.config);
      const clients = new StorageClients(ctx.net, ctx.signal);
      const call: Parameters<typeof storageAdapter>[1] = async (op, signal, io) => {
        if (!storageGate || (!storageGate.isProbe(signal) && !storageGate.ready()))
          throw new IsolatedRpcError("refused");
        const generation = ctx.config;
        const config = reviewedStorageConfig(deploymentSchema, generation);
        const owner = clients.acquire(config, generation);
        const storage = new StorageBinding(
          op,
          config,
          owner.transport,
          () => ctx.config === generation && !owner.stop.signal.aborted,
          io,
          {
            log: ctx.log,
            observer,
            ...(!storageGate.isProbe(signal) && {
              unavailable: () => storageGate.lost(),
              transient: () => storageGate.transient(),
            }),
          },
          owner.stop.signal,
          codecSinkBudget,
        );
        try {
          return await send(
            id,
            [],
            { config: {}, signal },
            {
              codecCall: {
                point: objectStoreCodec.point,
                method: op.method,
                roles: ["api", "worker", "gateway"],
                deployment: true,
                storage,
              },
            },
          );
        } catch (error) {
          // Only host-observed backend failures can request a retry. The child
          // sees the same opaque RPC failure for every vendor error.
          if (storage.retryable)
            throw new ExtensionPointUnavailableError(
              "storage.unavailable: temporary object storage failure",
            );
          throw error;
        } finally {
          await storage.close();
        }
      };
      storageGate?.bind(
        (signal) => call({ method: "list", prefix: "deployment/.readiness/", limit: 1 }, signal),
        () => ctx.config,
      );
      const point = storageAdapter(descriptor.uri, call);
      ctx.provide(objectStoreCodec.point, isolatedPoint(point));
      break;
    }
    case "push-provider": {
      const point: KernelPushProvider = {
        apps: async () =>
          pushApps(
            await send(
              descriptor.appsId,
              [pushAppsRequest(deploymentSchema, ctx.config)],
              { config: {} },
              {
                codecCall: {
                  point: pushProviderCodec.point,
                  method: "apps",
                  deployment: true,
                  roles: ["api", "worker"],
                },
              },
            ),
          ),
        send: async () => {
          throw new IsolatedRpcError("refused");
        },
        [BROKERED_PUSH_SEND]: async ({ registration, openToken, message, signal }) => {
          if (!pushBroker) throw new IsolatedRpcError("refused");
          const binding = new PushDeliveryBinding(openToken);
          const reply = await send(
            descriptor.sendId,
            (codec) => [
              pushDeliveryRequest(
                codec,
                binding,
                registration,
                message,
                pushAppsRequest(deploymentSchema, ctx.config),
              ),
            ],
            { config: {}, signal },
            {
              codecCall: {
                point: pushProviderCodec.point,
                method: "send",
                deployment: true,
                roles: ["worker"],
                confirmResult: () => {
                  if (!binding.confirmResponse) throw new IsolatedRpcError("refused");
                  return binding.confirmResponse();
                },
              },
            },
          ).catch((error: unknown) => {
            if (binding.proxyUnsupported) throw new PushProxyUnsupportedError();
            throw error;
          });
          const results = pushReply(registration, reply);
          // the provider read the response as a refused credential: derive a new one next time
          if (results.some((r) => r.status === "failed" && r.kind === "auth")) {
            binding.credentialRejected?.();
          }
          return results;
        },
      };
      ctx.provide(pushProviderCodec.point, isolatedPoint(point));
      break;
    }
  }
}
