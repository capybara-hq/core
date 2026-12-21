import {
  type AvailableHook,
  type HookOptions,
  isSafePackagePath,
  type JsonSchema,
  type SetupGuidePlace,
  type StaticExtensionManifest,
  type ToolSpec,
  type TriggerEventDeclaration,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { childIngressSchema } from "./child-ingress.js";
import type { previewMetadata } from "./codecs/file-preview.js";
import {
  ISOLATED_REQUEST_SUBSCRIPTIONS_PER_CALL,
  ISOLATED_REQUEST_SUBSCRIPTIONS_PER_LANE,
  type RpcByteChunk,
} from "./rpc.js";

export const ISOLATED_PACKAGE_ROOT = "/app/extension";
export const ISOLATED_STREAM_CHUNK = 64 * 1024;
/** 24 MiB of request media as base64 plus 8 MiB for the serialized model request. */
export const ISOLATED_MODEL_UPLOAD_BYTES = 40 * 1024 * 1024;
export const ISOLATED_MODEL_RESULT_BYTES = 16 * 1024 * 1024;
export const ISOLATED_MAX_CALLBACKS = 256;

export { ISOLATED_REQUEST_SUBSCRIPTIONS_PER_CALL, ISOLATED_REQUEST_SUBSCRIPTIONS_PER_LANE };

const REQUEST_SUBSCRIPTION_ADVICE =
  "Call the returned unsubscribe as soon as a call no longer needs its subscription (each one also ends with its call), avoid subscribing to one topic twice in a call, or subscribe once in setup for events every call shares.";

/** What an extension sees when a request subscription is over the lane's limit. */
export const REQUEST_SUBSCRIPTION_LIMIT_MESSAGE = `ctx.bus.subscribe refused: this isolated lane already holds ${ISOLATED_REQUEST_SUBSCRIPTIONS_PER_LANE} live subscriptions made inside calls (its limit). ${REQUEST_SUBSCRIPTION_ADVICE}`;

/** What an extension sees when a request subscription is over its call's limit. */
export const REQUEST_SUBSCRIPTION_CALL_LIMIT_MESSAGE = `ctx.bus.subscribe refused: this call already holds ${ISOLATED_REQUEST_SUBSCRIPTIONS_PER_CALL} live subscriptions (the limit for one call). ${REQUEST_SUBSCRIPTION_ADVICE}`;

/** The kernel refused a request subscription as over a limit (the call's or the lane's). */
export const REQUEST_SUBSCRIPTION_REFUSED_MESSAGE = `ctx.bus.subscribe refused: over the limit of live subscriptions made inside calls (${ISOLATED_REQUEST_SUBSCRIPTIONS_PER_CALL} per call, ${ISOLATED_REQUEST_SUBSCRIPTIONS_PER_LANE} per isolated lane). ${REQUEST_SUBSCRIPTION_ADVICE}`;

/** Config preparation leaves room for the version, retired entries and RPC envelope. */
export const ISOLATED_CONFIG_BYTES = 240 * 1024;
export const ISOLATED_CONFIG_VERSIONS = 32;

const configVersion = z.string().min(1).max(64);
const boundedId = z.string().min(1).max(256);

/**
 * The child asks for a single-use lease token for one database connection of the invocation it
 * names, sent as its password to its lane's PostgreSQL multiplexer socket. It is not a database
 * credential: the child never holds one, and the connection serves only that invocation.
 */
export const ISOLATED_DB_LEASE = "db.lease";
export const ISOLATED_DB_LEASE_MAX = 128;
/**
 * How long after its request frame arrived the child uses a lease token the kernel sent with it
 * (`dbLease`, #1519): well inside the kernel's token lifetime (10 s from issue), so a late first
 * connection asks with {@link ISOLATED_DB_LEASE} instead of presenting an expired token.
 */
export const ISOLATED_DB_LEASE_PREISSUED_MS = 5_000;

export const childInitSchema = z.strictObject({
  /** The lane serves the revision's model registration (the kernel bound it to the reviewed archive). */
  modelProvider: z.literal(true).optional(),
  entry: z.string().refine(isSafePackagePath),
  nonce: boundedId,
  mode: z.enum(["registration", "org", "deployment", "setupCheck"]),
  orgId: boundedId.optional(),
  receiveBudget: childIngressSchema.optional(),
  db: z
    .strictObject({
      login: boundedId,
      // the gate's endpoint, never a password (the gate authenticates upstream for the child)
      url: z
        .string()
        .min(1)
        .max(8192)
        .refine((url) => !URL.canParse(url) || new URL(url).password === ""),
    })
    .optional(),
  rls: z.enum(["off", "scoped", "enforce"]).optional(),
  /**
   * Diagnostics only (#1519): the kernel traces calls, so the child stamps its frames from the
   * start (`RpcFrameCoding`), and a new lane's first traced call is stamped whole.
   */
  diagnostics: z.literal(true).optional(),
});

export type ChildInit = z.infer<typeof childInitSchema>;

export const childConfigRetireSchema = z.strictObject({
  orgId: boundedId.optional(),
  retire: z.array(configVersion).max(ISOLATED_CONFIG_VERSIONS),
});

export type ChildConfigRetire = z.infer<typeof childConfigRetireSchema>;

export const childConfigPrepareSchema = childConfigRetireSchema.extend({
  version: configVersion,
  config: z.unknown(),
});

export type ChildConfigPrepare = z.infer<typeof childConfigPrepareSchema>;

export const DEVICE_CONTROLS = Object.freeze([
  "cancel",
  "kill",
  "stopTree",
  "stopHostService",
  "stopService",
] as const);
export type DeviceControl = (typeof DEVICE_CONTROLS)[number];

export function deviceControlFor(callback: string): DeviceControl | undefined {
  if (!callback.startsWith("device-provider.")) return;
  return DEVICE_CONTROLS.find((method) => callback === `device-provider.${method}`);
}

/** Public-only methods carry their reviewed fields in args and never receive a config snapshot. */
export function invocationUsesConfig(callback: string, plugin?: string): boolean {
  return (
    !deviceControlFor(callback) &&
    // These providers relay tickets. Their deployment fields stay in the host.
    !(
      (plugin === "device-e2b" || plugin === "device-kubernetes") &&
      callback.startsWith("device-provider.")
    ) &&
    callback !== "trigger-source.subjectLink" &&
    callback !== "object-store" &&
    callback !== "push-provider.apps" &&
    callback !== "push-provider.send" &&
    !callback.startsWith("model-provider.") &&
    !callback.startsWith("channel.") &&
    callback !== "directory.configured" &&
    callback !== "directory.listMembers" &&
    callback !== "web-search.configured" &&
    callback !== "web-search.search" &&
    callback !== "web-fetch.configured" &&
    callback !== "web-fetch.fetch" &&
    callback !== "counter.configured" &&
    callback !== "identity-source.authorizeUrl" &&
    callback !== "identity-source.callback" &&
    // connector@1 calls carry no org config: the endpoint and the kernel's callbacks only
    !callback.startsWith("connector.")
  );
}

const invokeFrame = z.strictObject({
  callback: boundedId,
  invocation: boundedId,
  args: z.array(z.unknown()).max(8),
  configVersion: configVersion.optional(),
  /**
   * A traced invocation (diagnostics only, #1519): the child answers
   * `{ value, childPause }` ({@link childPausedReplySchema}) instead of the bare value (a
   * stream's terminal frame stays the stream's own), and its peer reports its frame coding on
   * the terminal frame (`RpcFrameCodingReport`).
   */
  diagnostics: z.literal(true).optional(),
  /**
   * The kernel takes the invocation's `ctx.db` connection checkout waits (#1519), failed ones
   * included, on the request's terminal frame (`pgAcquire`, see `RpcTerminal`): its answer, its
   * error, or the error that acknowledges a cancellation or deadline, never a callback of their
   * own. Only a lane that closes before the child answers sends no frame, and so no waits.
   * Sent only to an org lane of a revision that declares tables.
   */
  pgAcquire: z.literal(true).optional(),
  /**
   * A lease token for the invocation's first database connection (#1519), as
   * {@link ISOLATED_DB_LEASE} would answer: an org lane of a revision that declares tables.
   */
  dbLease: z.string().min(1).max(ISOLATED_DB_LEASE_MAX).optional(),
});
function invokeSchema(plugin?: string) {
  return invokeFrame.refine(
    (call) => invocationUsesConfig(call.callback, plugin) === (call.configVersion !== undefined),
  );
}
export const childInvokeSchema = invokeSchema();
export const e2bChildInvokeSchema = invokeSchema("device-e2b");
export const kubernetesChildInvokeSchema = invokeSchema("device-kubernetes");

export type ChildInvoke = z.infer<typeof childInvokeSchema>;

export type ChildCallback =
  | { kind: "tool"; id: string; spec: ToolSpec; watchId?: string }
  /** A declared route (`route` is its `METHOD path` key) bound with `ctx.http.registerRouter`. */
  | { kind: "http.route"; id: string; route: string }
  | { kind: "ui.view" | "ui.action" | "ui.query"; id: string; target: string }
  | { kind: "setup.check"; id: string; target: string; place: SetupGuidePlace }
  | { kind: "queue"; id: string; name: string; concurrency?: number }
  | { kind: "hook.policy"; id: string; mount: AvailableHook }
  | { kind: "hook.observe"; id: string; mount: AvailableHook; options: HookOptions }
  | {
      kind: "trigger-source";
      id: "trigger-source";
      events: TriggerEventDeclaration[];
      visibleId: "trigger-source.visible";
      subjectLinkId?: "trigger-source.subjectLink";
    }
  | { kind: "device-provider"; id: "device-provider"; descriptor: unknown }
  | { kind: "conversation-target"; id: "conversation-target" }
  | { kind: "context"; id: "context.provide" }
  | {
      kind: "counter";
      id: "counter";
      reportId?: "counter.report";
      readId?: "counter.readUsageCounters";
      configured: boolean;
    }
  | {
      kind: "push-provider";
      id: "push-provider";
      appsId: "push-provider.apps";
      sendId: "push-provider.send";
    }
  | { kind: "object-store"; id: "object-store"; transport: "s3"; uri: boolean }
  | {
      kind: "channel";
      id: "channel";
      features: import("@capybara-hq/plugin-sdk").Channel["features"];
      schema: JsonSchema;
      sendFile: boolean;
      webhook: boolean;
    }
  | { kind: "directory"; id: "directory"; configured: boolean }
  | { kind: "web-search"; id: "web-search"; configured: boolean }
  | { kind: "web-fetch"; id: "web-fetch"; configured: boolean }
  | { kind: "file-preview"; id: "file-preview"; previewers: z.infer<typeof previewMetadata>[] }
  | {
      kind: "identity-source";
      id: "identity-source.authorizeUrl";
      callbackId: "identity-source.callback";
    }
  | {
      kind: "connector";
      id: "connector.open";
      connectorKind: string;
      endpointSchema: JsonSchema;
      inspect: boolean;
    }
  | { kind: "bus"; id: string; topic: string }
  /** A host service's events (`ctx.deviceAccess.onServiceEvent`; 5.1e PR 4e), setup only. */
  | { kind: "service.event"; id: string; service: string };

export interface ChildRegistration {
  nonce: string;
  manifest: StaticExtensionManifest;
  configSchemas?: { deployment?: JsonSchema; channel?: JsonSchema };
  /** A model provider's descriptor comes first, followed only by its setup checks. */
  callbacks:
    | ChildCallback[]
    | [import("./child-model.js").RegisteredModel["descriptor"], ...ChildCallback[]];
}

export type ChildBrokerCall = (
  method: string,
  payload: { invocation: string; args: unknown[] } | RpcByteChunk,
  options: { signal: AbortSignal },
) => Promise<unknown>;

/** The reply to a traced invocation: its value and the child's pauses while it ran (#1519). */
export const childPausedReplySchema = z.strictObject({
  value: z.unknown(),
  childPause: z.strictObject({
    loopMaxMs: z.number().finite().min(0).max(600_000),
    gcMs: z.number().finite().min(0).max(600_000),
    gcCount: z.number().int().min(0).max(100_000),
  }),
});
