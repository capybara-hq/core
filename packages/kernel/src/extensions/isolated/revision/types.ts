import type {
  DevicePersonHandle,
  ExtensionManifest,
  ExtensionPointRef,
  PluginExtensionSection,
  RouteCaller,
  ToolCallContext,
  UiActionArgs,
  UiQueryArgs,
} from "@capybara-hq/plugin-sdk";
import type { z } from "zod";
import type { KernelExtensionContext } from "../../../ctx/create-ctx.js";
import type { ExtensionDbConnection } from "../../../db/extension-db.js";
import type { ExtensionDbCredentials } from "../../../db/extension-db-pool.js";
import { personOf } from "../../../device-access/person-handles.js";
import { ApiError } from "../../../errors.js";
import type { RlsMode } from "../../../infra/database/scoped-dialect.js";
import { linkSignals } from "../../../linked-signal.js";
import type { BoundDeviceCall } from "../../../sandbox/provider-dispatch.js";
import type { ExecCredentials } from "../../../sandbox/provider-transports/credentials.js";
import type { LocalGateway } from "../../../sandbox/provider-transports/local.js";
import { currentRouteDeadline, currentViewer } from "../../../ui/viewer-binding.js";
import { untilAborted } from "../../../until-aborted.js";
import type { RevisionIdentity } from "../../revision-grants.js";
import type { IsolatedSectionGrant } from "../admission.js";
import type { IsolatedInvocationGrant } from "../authorization.js";
import type { BrokerOptions } from "../broker.js";
import type { TargetDispatch } from "../codecs/conversation-target.js";
import { DEVICE_ACCESS_ROUTE_BUDGET_MS } from "../codecs/device-access.js";
import type { DeviceHostMethod } from "../codecs/device-arguments.js";
import type { DeviceCall, parseDeviceDescriptor } from "../codecs/device-provider.js";
import type { CodecInvocation, CodecSinkBudget } from "../codecs/index.js";
import { markIsolatedPoint } from "../cold-start.js";
import type { ConnectorPin } from "../connector-adapter.js";
import type { CredentialConfig } from "../credential-broker.js";
import type { DockerRowDeps } from "../device-docker-host.js";
import type { E2bRowDeps } from "../device-e2b-host.js";
import type { DeviceStreamHold } from "../device-provider-stream.js";
import type { AdmissionIdentity, OrgAdmissionPolicy } from "../fair-queue.js";
import type {
  Invocation,
  IsolatedConnectorCallScope,
  IsolatedExtensionQuota,
  IsolatedLaneOptions,
  IsolatedLanes,
  ServingRole,
} from "../lanes.js";
import type { IsolationObserver } from "../metrics.js";
import type { StorageBinding } from "../object-store-broker.js";
import type { PgUpstreamRefusal } from "../pg-upstream.js";
import type { PushBroker } from "../push-broker.js";
import { IsolatedRpcError } from "../rpc.js";
import type { PersonalStorageAdmission } from "../storage-admission.js";
import type { StorageReadiness } from "../storage-readiness.js";
import type { ServiceEventDispatch } from "../target-exchange.js";

export interface RevisionOptions {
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
  profile?: IsolatedLaneOptions["profile"];
  /** Verify the dedicated login, but never construct a PostgreSQL lane for this provider. */
  deploymentOnly?: boolean;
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
  socketDir: string;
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
  storageAdmission?: PersonalStorageAdmission | undefined;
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
        docker?: (bound: BoundDeviceCall) => DockerRowDeps | undefined;
        e2b?: () => E2bRowDeps | undefined;
      }
    | undefined;
}

export type Effective = RevisionOptions["effective"];
export type Authorize = RevisionOptions["authorize"];

export type BindDeps = Pick<
  RevisionOptions,
  | "manifest"
  | "revision"
  | "readOrgAdmissionPolicy"
  | "webFetchMaxChars"
  | "codecSinkBudget"
  | "deviceEngines"
  | "policyInputBudget"
  | "storageGate"
  | "storageAdmission"
> & {
  pushBroker: PushBroker | undefined;
  network: RevisionOptions["broker"]["network"];
  deploymentSchema: z.core.$ZodType | undefined;
};

/** Sign-in calls queue apart from the deployment's service principal (fair-queue.ts). */
export const SIGN_IN_ADMISSION: AdmissionIdentity = Object.freeze({ signIn: true });

export type FixtureIO = {
  gateway: LocalGateway;
  ceiling?: import("@capybara-hq/plugin-sdk").MachineConsent;
  timeoutMs: number;
};

export type DeviceDispatch = {
  bound: BoundDeviceCall;
  descriptor: ReturnType<typeof parseDeviceDescriptor>;
  call: Extract<DeviceCall, { method: DeviceHostMethod }>;
  credentials?: ExecCredentials | undefined;
  io?: FixtureIO | undefined;
  hold?: DeviceStreamHold | undefined;
};

// Identity is a fresh host signal, never a device field or a value from the child.
// Enter through the ordinary provided method so the provides-key tracker owns the call.
export const fixtureCalls = new WeakMap<
  AbortSignal,
  Pick<DeviceDispatch, "bound" | "io" | "hold" | "credentials">
>();

export type CodecCall = {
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

export type Meta = {
  orgId?: string | null | undefined;
  config?: unknown;
  signal?: AbortSignal | undefined;
};

export type SendExchange = Pick<
  Invocation,
  | "connectionCheck"
  | "dialInPull"
  | "http"
  | "lease"
  | "work"
  | "channel"
  | "localRead"
  | "channelProbe"
  | "arkDiscovery"
  | "route"
  | "person"
>;

export type SendOptions<T> = {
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
  exchange?: SendExchange;
  /** A connector session call: on its lease, or on a new one (plan task 3.2d). */
  pin?: ConnectorPin;
  connectorCall?: IsolatedConnectorCallScope;
};

export type SendFn = <T>(
  id: string,
  args:
    | readonly unknown[]
    | ((codec: CodecInvocation<unknown, unknown>, effectiveConfig: unknown) => readonly unknown[]),
  meta?: Meta,
  options?: SendOptions<T>,
) => Promise<T>;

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

export function serializable(value: Meta): Record<string, unknown> {
  const { signal: _, config: _config, ...publicArgs } = value;
  return publicArgs;
}

/** A UI action's or query's public args: the person handle crosses as a bare placeholder. */
export function uiArgs(meta: UiActionArgs | UiQueryArgs): Record<string, unknown> {
  const { person, ...rest } = serializable(meta as Meta) as Record<string, unknown> & {
    person?: unknown;
  };
  return person === undefined ? rest : { ...rest, person: { kind: "device-person" } };
}

/**
 * The invocation's own person handle (org scope only), for its host service calls, bounded by the
 * kernel's limit for the UI call (`UI_CALL_TIMEOUT_MS`, `UI_QUERY_TIMEOUT_MS`).
 */
export function uiPerson(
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

export async function readBoundedAdmissionPolicy(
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
export function isolatedPoint<T extends object>(point: T): T {
  return markIsolatedPoint(point);
}
