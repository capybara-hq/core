import {
  type ExtensionManifest,
  extensionPointRefs,
  HOOKS_AVAILABLE,
  type HttpPermission,
  type PluginExtensionSection,
  POLICY_HOOKS,
  routeKey,
} from "@capybara-hq/plugin-sdk";
import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";
import { z } from "zod";
import { channelSchema } from "../../../channels/broker.js";
import { canonicalJson } from "../../../tools/canonical-json.js";
import { assertIsolatedToolSchema, isolatedDeviceProvider } from "../admission.js";
import { type ChildCallback, ISOLATED_MAX_CALLBACKS } from "../child-protocol.js";
import { channelCodec, channelDescriptor, methods as channelMethods } from "../codecs/channel.js";
import { CONNECTOR_CALLBACKS, connectorCodec } from "../codecs/connector.js";
import { contextCodec } from "../codecs/context.js";
import { counterCodec } from "../codecs/counter.js";
import { deviceProviderCodec, parseDeviceDescriptor } from "../codecs/device-provider.js";
import { directoryCodec } from "../codecs/directory.js";
import { filePreviewCodec, previewMetadata } from "../codecs/file-preview.js";
import { identitySourceCodec } from "../codecs/identity-source.js";
import { CodecRegistry } from "../codecs/index.js";
import { objectStoreCodec } from "../codecs/object-store.js";
import { pushProviderCodec } from "../codecs/push-provider.js";
import { targetCodec, targetMethods } from "../codecs/target-wire.js";
import { triggerSourceCodec } from "../codecs/trigger-source.js";
import { webFetchCodec } from "../codecs/web-fetch.js";
import { webSearchCodec } from "../codecs/web-search.js";
import { IsolatedRpcError } from "../rpc.js";
import type { RevisionOptions } from "./types.js";

export const codecRegistry = new CodecRegistry();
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

export const key = z.string().min(1).max(256);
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
  z.strictObject({
    kind: z.literal("conversation-target"),
    id: z.literal("conversation-target"),
    localReadInputV1: z
      .strictObject({
        readLocalCommands: z.literal(true).optional(),
        readLocalGoal: z.literal(true).optional(),
      })
      .optional(),
  }),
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

type ParsedEndpoint = z.infer<typeof endpoints>;
type RefuseFn = (
  descriptor: string,
  rule: string,
  code?: "refused" | "overloaded",
) => IsolatedRpcError;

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

function formatPathSegment(segment: PropertyKey, known: ReadonlySet<string>): string {
  if (typeof segment === "number") return String(segment);
  if (typeof segment === "string" && known.has(segment)) {
    return segment.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").slice(0, SCHEMA_SEGMENT_MAX);
  }
  return "<key>";
}

/**
 * A schema issue's path as a refusal log may hold it: indexes as they are, keys the schema
 * defines without control or format characters and at most {@link SCHEMA_SEGMENT_MAX}
 * characters, any other key (one the child chose) as `<key>`.
 */
export function schemaPathLabel(path: readonly PropertyKey[], known: ReadonlySet<string>): string {
  return path.map((segment) => formatPathSegment(segment, known)).join(".");
}

/** The keys the callback descriptor schema defines. */
const DESCRIPTOR_KEYS: ReadonlySet<string> = schemaKeys(endpoints);

function validatePolicyHooks(
  parsed: readonly ParsedEndpoint[],
  policies: readonly string[],
  refuse: RefuseFn,
): void {
  const registered = new Set<string>();
  for (const endpoint of parsed) {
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
}

function validateEndpointLimits(parsed: readonly ParsedEndpoint[], refuse: RefuseFn): void {
  const queues = parsed.filter((endpoint) => endpoint.kind === "queue");
  if (queues.length > 8) throw refuse("list", "more than 8 queues", "overloaded");
  if (queues.reduce((total, endpoint) => total + (endpoint.concurrency ?? 1), 0) > 32)
    throw refuse("list", "queue concurrency above 32", "overloaded");
  if (parsed.filter((endpoint) => endpoint.kind === "bus").length > 16)
    throw refuse("list", "more than 16 bus subscriptions", "overloaded");
}

function validateEndpointRules(
  endpoint: ParsedEndpoint,
  label: string,
  tools: readonly string[],
  routes: readonly HttpPermission[],
  boundRoutes: Set<string>,
  refuse: RefuseFn,
): void {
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
}

function additionalCallbackIds(
  endpoint: ParsedEndpoint,
  label: string,
  refuse: RefuseFn,
): (string | undefined)[] {
  switch (endpoint.kind) {
    case "tool":
      return [endpoint.watchId];
    case "trigger-source":
      return [endpoint.visibleId, endpoint.subjectLinkId];
    case "conversation-target":
      return [
        ...targetMethods.map((method) => `conversation-target.${method}`),
        endpoint.localReadInputV1?.readLocalCommands && "conversation-target.readLocalCommands",
        endpoint.localReadInputV1?.readLocalGoal && "conversation-target.readLocalGoal",
      ];
    case "push-provider":
      return [endpoint.appsId, endpoint.sendId];
    case "identity-source":
      return [endpoint.callbackId];
    case "connector":
      return [
        CONNECTOR_CALLBACKS.list,
        CONNECTOR_CALLBACKS.callTool,
        CONNECTOR_CALLBACKS.readResource,
        CONNECTOR_CALLBACKS.getPrompt,
        CONNECTOR_CALLBACKS.read,
        CONNECTOR_CALLBACKS.close,
        endpoint.inspect ? CONNECTOR_CALLBACKS.inspect : undefined,
      ];
    case "channel":
      return channelMethods(endpoint).map((method) => `channel.${method}`);
    case "directory":
      return ["directory.listMembers", endpoint.configured ? "directory.configured" : undefined];
    case "counter":
      return [
        endpoint.reportId,
        endpoint.readId,
        endpoint.configured ? "counter.configured" : undefined,
      ];
    case "web-search":
      return ["web-search.search", endpoint.configured ? "web-search.configured" : undefined];
    case "web-fetch":
      return ["web-fetch.fetch", endpoint.configured ? "web-fetch.configured" : undefined];
    case "file-preview":
      if (
        new Set(endpoint.previewers.map((previewer) => previewer.id)).size !==
        endpoint.previewers.length
      )
        throw refuse(label, "duplicate previewer id");
      return endpoint.previewers.map((previewer) => previewer.renderId);
    default:
      return [];
  }
}

/**
 * Validates the callback list a registration lane returned, in the shape the bindings use.
 *
 * The registry decides the default policy using the revision's reviewed grant.
 */
export function registeredCallbacks(
  value: unknown,
  tools: readonly string[],
  report: RegistrationReport,
  /** The routes `permissions.http` declares (plan task 3.2a); `http.route` must bind one of them. */
  routes: readonly HttpPermission[] = [],
  policies: readonly string[] = [],
): ChildCallback[] {
  const refuse: RefuseFn = (descriptor, rule, code = "refused") => {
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
  validatePolicyHooks(checked.data, policies, refuse);
  validateEndpointLimits(checked.data, refuse);
  const ids = new Set<string>();
  const boundRoutes = new Set<string>();
  for (const [index, endpoint] of checked.data.entries()) {
    const label = descriptorLabel(endpoint, index);
    validateEndpointRules(endpoint, label, tools, routes, boundRoutes, refuse);
    const additional = additionalCallbackIds(endpoint, label, refuse);
    for (const id of [endpoint.id, ...additional]) {
      if (id === undefined) continue;
      if (ids.has(id)) throw refuse(label, "duplicate callback id");
      ids.add(id);
    }
  }
  return checked.data as unknown as ChildCallback[];
}

export function validateDeviceRegistration(options: RevisionOptions): boolean {
  const { section, manifest } = options;
  const deviceRegistration = extensionPointRefs(section.manifest.provides).includes(
    deviceProviderCodec.point,
  );
  if (!deviceRegistration && !manifest.provides.includes(deviceProviderCodec.point)) {
    return false;
  }
  const cloudProvider = manifest.name === "device-e2b" || manifest.name === "device-docker";
  const publisherMismatch =
    cloudProvider &&
    (options.devicePublisher?.plugin !== manifest.name ||
      options.devicePublisher.version !== manifest.version ||
      options.devicePublisher.revision !== options.revision);
  const dialInMismatch =
    section.manifest.permissions?.dialIn?.protocol !== manifest.permissions?.dialIn?.protocol ||
    (manifest.permissions?.dialIn &&
      manifest.permissions.dialIn.protocol !== DEVICE_DIAL_IN_PROTOCOL);
  if (
    !deviceRegistration ||
    (manifest.permissions?.net && "deviceEngine" in manifest.permissions.net) ||
    publisherMismatch ||
    !isolatedDeviceProvider(section) ||
    manifest.provides.length !== 1 ||
    manifest.provides[0] !== deviceProviderCodec.point ||
    section.manifest.name !== manifest.name ||
    section.manifest.version !== manifest.version ||
    options.broker.plugin !== manifest.name ||
    dialInMismatch
  ) {
    throw new IsolatedRpcError("refused");
  }
  return true;
}

function isAllowedBesideIdentity(
  descriptor: ChildCallback,
  manifest: ExtensionManifest,
  mixed: boolean,
): boolean {
  if (descriptor.kind === "identity-source") return true;
  if (mixed && descriptor.kind === "channel") return true;
  if (mixed && descriptor.kind === "directory" && manifest.provides.includes("directory@1"))
    return true;
  if (
    mixed &&
    descriptor.kind === "setup.check" &&
    descriptor.place === "channel-connection" &&
    manifest.permissions?.channelCredentials?.some(
      (item) => item.operation === `channel.setup.${descriptor.target}`,
    )
  )
    return true;
  return descriptor.kind === "setup.check" && descriptor.place === "extension-deployment";
}

export function validateRegisteredDescriptors(
  descriptors: readonly ChildCallback[],
  manifest: ExtensionManifest,
  section: PluginExtensionSection,
  deviceRegistration: boolean,
): void {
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

  if (!manifest.provides.includes(identitySourceCodec.point)) return;
  const mixed =
    manifest.provides.includes("channel@1") && !!manifest.permissions?.channelCredentials?.length;
  const identityCount = descriptors.filter(({ kind }) => kind === "identity-source").length;
  if (
    identityCount !== 1 ||
    descriptors.some((descriptor) => !isAllowedBesideIdentity(descriptor, manifest, mixed))
  ) {
    throw new IsolatedRpcError("refused");
  }
}
