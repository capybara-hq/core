import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { ChannelApiRequest, ChannelUploadReference } from "@capybara-hq/plugin-sdk";
import {
  type ExtensionContext,
  type IdentityPolicyProbe,
  isCanonicalSecretOrigin,
  isNetDeniedError,
  type Lease,
  NET_IDLE_TIMEOUT_MAX_MS,
  SCOPED_SECRET_NAME_RE,
  type SecretReferenceUse,
  type TriggerEvent,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { sanitized } from "../../channels/broker.js";
import type { KernelExtensionContext } from "../../ctx/create-ctx.js";
import {
  assertEffectKey,
  type ExtensionEffect,
  type ExtensionEffects,
} from "../../ctx/durable-effects.service.js";
import type { ExtensionEffectKeys } from "../../ctx/durable-keys.js";
import {
  credentialResponseSignals,
  injectedValues,
  type KernelNetCredential,
  type KernelNetInjection,
  releaseCredentialResponse,
} from "../../ctx/net.js";
import { loggedHost } from "../../devices/public-suffix.js";
import { asPlatform, withOrgScope } from "../../infra/database/org-scope.js";
import { linkSignals } from "../../linked-signal.js";
import { idleTimeoutRefusal, modelStreamTransportIdle } from "../../net/idle-bound.js";
import { childSetsAuthority, dashScopeHeadersAllowed } from "../../net/model-routes.js";
import {
  type ConnectorReferences,
  isConnectorReference,
} from "../../tools/connector-references.js";
import { ISOLATED_MODEL_RESULT_BYTES } from "./child-protocol.js";
import { CHANNEL_TERM_REQUESTS, channelBody } from "./codecs/channel.js";
import { CONNECTOR_CALLBACK_METHOD } from "./codecs/connector.js";
import { pullPreview } from "./codecs/file-preview.js";
import { pullPolicy } from "./codecs/hooks.js";
import { consumeIdentityExchange } from "./codecs/identity-source.js";
import type { CodecScope, CodecSinkBudget } from "./codecs/index.js";
import {
  type ConfigCredentialBroker,
  inheritedOrgModel,
  type WorkspaceRefusal,
} from "./credential-broker.js";
import { deviceAccessDispatch } from "./device-access-broker.js";
import { deviceCallback, dispatchDeviceStep } from "./device-provider-broker.js";
import {
  isolationNetFetchDiagnostics,
  isolationRedisDiagnostics,
  redisCallContext,
  tracedNetFetch,
} from "./diagnostics.js";
import type { BrokerCall, Invocation } from "./lanes.js";
import type { CallLabels, IsolationObserver, StreamKind } from "./metrics.js";
import { ModelUpload } from "./model-upload.js";
import { NetHandle } from "./net-handle.js";
import { dispatchStorageStep } from "./object-store-broker.js";
import type { PushBroker } from "./push-broker.js";
import { IsolatedRpcError, RpcByteChunk } from "./rpc.js";

function refuse(): never {
  throw new IsolatedRpcError("refused");
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return refuse();
  return value as Record<string, unknown>;
}

function string(value: unknown): string {
  if (typeof value !== "string" || !value) return refuse();
  return value;
}

const CHUNK_BYTES = 64 * 1024;
const STREAMS_PER_CALL = 4;
const LOG_INPUT_MAX = 8_192;
const LOG_MESSAGE_MAX = 1_024;
const LOG_WINDOW_MS = 1_000;
const LOG_ORGS_PER_WINDOW = 64;
const SECRET_REFS_PER_INVOCATION = 16;
const SECRET_REFERENCE_TTL_MS = 30_000;
const SECRET_SENSITIVE_VALUES_PER_INVOCATION = 32;
const SECRET_VALUE_MAX = 4096;

const LOG_METHODS = {
  "log.info": "info",
  "log.warn": "warn",
  "log.error": "error",
} as const;

const handshake = z.strictObject({
  orgId: z.string().optional(),
  headers: z.array(z.tuple([z.string(), z.string()])).max(64),
  redirect: z.enum(["error", "follow"]).optional(),
});
const websocketOptions = handshake.extend({
  protocols: z.union([z.string(), z.array(z.string()).max(32)]).optional(),
});
const upgradeOptions = handshake.extend({
  protocol: z.string(),
  method: z.string().optional(),
  body: z.string().optional(),
});
/** Broker methods answered by one Redis command, traced under {@link redisCallContext}. */
const REDIS_METHODS: ReadonlySet<string> = new Set([
  "kv.get",
  "kv.set",
  "kv.del",
  "kv.incr",
  "bus.publish",
]);
const ACKNOWLEDGED_WRITES = new Set([
  "target.write",
  "target.chunk",
  "bus.publish",
  "bus.unsubscribe",
  "inbox.post",
  "inbox.resolve",
  "kv.set",
  "kv.del",
  "kv.incr",
  "outbox.add",
  "outbox.stage",
  "queue.add",
  "secrets.set",
  "storage.delete",
  "storage.deletePrefix",
  "storage.finishPut",
  "triggers.emit",
  "ui.invalidate",
]);

interface Reader {
  lifetime?: AbortSignal | undefined;
  reader: ReadableStreamDefaultReader<Uint8Array>;
  remainder?: Uint8Array | undefined;
  reading: boolean;
}

function callLabels(scope: Invocation): CallLabels {
  return {
    laneClass: scope.mode === "setupCheck" ? "control" : "standard",
    mode: scope.mode,
    role: scope.role ?? "none",
    orgId: scope.orgId,
  };
}

class Handles {
  private readonly owners = new WeakMap<Invocation, Map<string, unknown>>();

  constructor(private readonly observer?: IsolationObserver | undefined) {}

  /** `stream`: the kind of byte stream the handle is, for the open streams gauge. */
  add<T>(
    scope: Invocation,
    value: T,
    release: () => Promise<unknown> | undefined,
    stream?: StreamKind,
  ): string {
    let close = release;
    if (stream && this.observer) {
      const observer = this.observer;
      const labels = callLabels(scope);
      let open = true;
      observer.streamOpened(labels, stream);
      close = () => {
        if (open) {
          open = false;
          observer.streamClosed(labels, stream);
        }
        return release();
      };
    }
    let entries = this.owners.get(scope);
    if (!entries) {
      entries = new Map();
      this.owners.set(scope, entries);
    }
    if (scope.signal?.aborted || entries.size >= STREAMS_PER_CALL) {
      void Promise.resolve()
        .then(close)
        .catch(() => {});
      return refuse();
    }
    const id = randomUUID();
    entries.set(id, { value, close });
    scope.cleanup?.add(close);
    return id;
  }

  get<T>(scope: Invocation, id: unknown): T {
    const entry = this.owners.get(scope)?.get(string(id)) as { value: T } | undefined;
    if (!entry) return refuse();
    return entry.value;
  }

  async close(scope: Invocation, id: unknown) {
    const key = string(id);
    const entries = this.owners.get(scope);
    const entry = entries?.get(key) as { close: () => Promise<unknown> | undefined } | undefined;
    if (!entry) return;
    entries?.delete(key);
    scope.cleanup?.delete(entry.close);
    await entry.close();
  }
}

function wireCause(event: TriggerEvent, scope: Invocation): TriggerEvent {
  if (!event.cause || !("call" in event.cause)) return event;
  if (!scope.toolCall) return refuse();
  return {
    ...event,
    cause: {
      call: scope.toolCall as Extract<
        NonNullable<TriggerEvent["cause"]>,
        { call: unknown }
      >["call"],
    },
  };
}

type Dispatch = (
  args: unknown[],
  org: string,
  scope: Invocation,
  signal: AbortSignal,
  requester?: CodecScope,
) => unknown;
type Send = (args: unknown[]) => unknown;

function call<Action extends (...args: never[]) => unknown>(
  method: Action,
  args: unknown[],
): ReturnType<Action> {
  return method(...(args as Parameters<Action>)) as ReturnType<Action>;
}

const referenceId = z.string().regex(/^[a-zA-Z0-9_-]{32}$/);
const scopedSecretName = z.string().regex(SCOPED_SECRET_NAME_RE);
const secretUse = z.strictObject({
  origin: z.string().refine(isCanonicalSecretOrigin),
  use: z.literal("bearer"),
});
const netOptions = z.strictObject({
  orgId: z.string().optional(),
  // a 2.3g named secret or config reference, or a connector credential reference (`ccr_…`)
  secretRef: z
    .string()
    .refine((ref) => referenceId.safeParse(ref).success || isConnectorReference(ref))
    .optional(),
  // the response body's idle bound (#2295); 0 (none) only from a request with its own signal
  idleTimeoutMs: z.number().int().min(0).max(NET_IDLE_TIMEOUT_MAX_MS).optional(),
  // set by the child's shim when the request carries an `init.signal`
  signalled: z.literal(true).optional(),
});
type NetOptions = z.infer<typeof netOptions>;
/**
 * The options a child sent, with its idle bound accepted: 0 (no bound) only from a request with its
 * own signal. The RPC signal bounds every brokered request to its invocation either way.
 */
function parseNetOptions(value: unknown): NetOptions {
  const opts = netOptions.parse(value ?? {});
  if (idleTimeoutRefusal(opts.idleTimeoutMs, opts.signalled === true) !== undefined) refuse();
  return opts;
}
type IssuedSecret = SecretReferenceUse & {
  revision: string;
  namespace: string;
  org: string;
  name: string;
  expiresAt: number;
};

const requestInit = z.strictObject({
  method: z.string().max(12),
  headers: z.array(z.tuple([z.string(), z.string()])).max(64),
  redirect: z.enum(["error", "manual", "follow"]).optional(),
  upload: z.strictObject({ id: referenceId, size: z.number().int().positive() }).optional(),
  body: z
    .string()
    .max(4 * Math.ceil(CHUNK_BYTES / 3))
    .optional(),
});

/** A topic, as a setup subscription's descriptor carries it (`revision.ts`). */
const busTopic = z.string().min(1).max(256);
/** What an isolated publish puts on the kernel bus (`bus.publish`): its org and payload. */
const busMessage = z.object({ orgId: z.string().min(1).max(256), payload: z.unknown() });

const leaseInput = z.strictObject({ ttlMs: z.number().int().min(100).max(60_000) });
// Built once: a zod schema costs far more to build than to apply, and these run per callback
// (2.7c(a): building them per call was about a third of the broker's CPU).
const kvWriteOptions = z.strictObject({ ttlSeconds: z.number().int().min(1).max(604800) });
const queueAddOptions = z.strictObject({
  jobId: z.string().min(1).max(256).optional(),
  delayMs: z
    .number()
    .int()
    .min(0)
    .max(365 * 24 * 60 * 60 * 1_000)
    .optional(),
});
const secretValue = z.string().max(SECRET_VALUE_MAX);
const storagePutOptions = z.strictObject({
  contentType: z.string().min(1).max(256),
  size: z.number().int().nonnegative().optional(),
});
const bytes = (value: unknown) => {
  const text = string(value);
  if (text.length > 4 * Math.ceil(CHUNK_BYTES / 3) || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) {
    return refuse();
  }
  const data = Buffer.from(text, "base64");
  if (data.length > CHUNK_BYTES) return refuse();
  return new Uint8Array(data);
};

function incrementIsolatedKv(ctx: KernelExtensionContext, [key, opts]: unknown[], org: string) {
  return ctx.kv.incr(`${org}:${string(key)}`, kvWriteOptions.parse(opts));
}

export interface BrokerOptions {
  ctx: KernelExtensionContext;
  /** Exact package revision of this host broker. No reference operation without it. */
  revision?: string;
  credentials?: ConfigCredentialBroker;
  modelUploadBudget?: CodecSinkBudget | undefined;
  /**
   * The connector credential references (`ccr_…`) the kernel issued for this revision's connector
   * sessions (`ConnectorOpenArgs.auth()`); absent: every such reference is refused.
   */
  connectorReferences?: Pick<ConnectorReferences, "claim">;
  pushBroker?: PushBroker;
  /** A monotonic clock for testing expiry without sleeping. */
  secretClock?: () => number;
  plugin: string;
  effects: () => ExtensionEffects;
  keys: () => ExtensionEffectKeys;
  current: () => boolean;
  /**
   * Whether the revision may send a request to `url` (its declared hosts, the org's trusted
   * origins). A connector session call may also reach its endpoint's origins
   * (`Invocation.connector`); every other destination is refused, with one warning per invocation.
   */
  network: (url: URL, orgId?: string) => Promise<boolean>;
  /**
   * An identity source revision's `ctx.net.probeIdentityPolicy()` (setup checks only): the kernel
   * probes its reviewed policy with the credentials it holds and answers closed codes.
   */
  identityProbe?: (signal: AbortSignal) => Promise<IdentityPolicyProbe>;
  redactLog?: (message: string, config: unknown) => string;
  /** Metrics (streams, frames) and usage counters (ctx.net bytes) of the revision. */
  observer?: IsolationObserver | undefined;
}

/** The only route from an isolated process to kernel services. Authority comes from the live call. */
/** The broker, and the one path child text takes into a kernel log line. */
export type IsolatedBroker = BrokerCall & {
  /**
   * Child text (a failed call's error message) for a kernel warn log: `undefined` when the
   * revision's handler-failure window refuses it (its own per-org window, apart from the
   * extension's own log lines); else redacted as an extension's own log line is.
   */
  childLogText(scope: Invocation, message: string): string | undefined;
};

export function createIsolatedBroker(options: BrokerOptions): IsolatedBroker {
  const { ctx } = options;
  const workspaceRefused =
    (orgId: string | undefined): WorkspaceRefusal =>
    (code) =>
      ctx.log.warn("Workspace request refused", { code, plugin: options.plugin, orgId });
  const now = options.secretClock ?? (() => performance.now());
  // Setup checks have no codec. Bound signed calls in both lanes to the Ark listing
  // loop's 50 pages, independently of any broader codec network budget.
  const arkPages = new WeakMap<Invocation, { count: number; busy: boolean }>();
  // A model invocation may stage one large request. Polls keep their normal inline budget.
  const modelUploads = new WeakMap<Invocation, ModelUpload>();
  const references = new WeakMap<Invocation, Map<string, IssuedSecret>>();
  const sensitive = new WeakMap<Invocation, Set<string> | true>();
  const custody = () => {
    if (
      options.revision === undefined ||
      ctx.scopedSecrets === undefined ||
      ctx.scopedSecrets.namespace !== options.plugin
    )
      return refuse();
    return { store: ctx.scopedSecrets, revision: options.revision };
  };
  const protect = (scope: Invocation, value: string) => {
    if (value === "") return;
    const known = sensitive.get(scope);
    if (known === true) return;
    if (
      value.length > SECRET_VALUE_MAX ||
      (known && known.size >= SECRET_SENSITIVE_VALUES_PER_INVOCATION)
    ) {
      sensitive.set(scope, true);
    } else if (known !== undefined) {
      known.add(value);
    } else {
      sensitive.set(scope, new Set([value]));
      scope.cleanup?.add(() => {
        sensitive.delete(scope);
        return undefined;
      });
    }
  };
  const redact = (scope: Invocation, message: string) => {
    const known = sensitive.get(scope);
    if (known === true || (known && [...known].some((value) => message.includes(value)))) {
      return "[REDACTED]";
    }
    return message;
  };
  /**
   * The per-org log windows (epoch of each org's last line): one for the extension's own `log.*`
   * lines, one for the kernel's handler-failure warns, so an extension flooding its own log
   * cannot suppress the kernel's report of its failed calls.
   */
  const logWindows = {
    extension: new Map<string | undefined, number>(),
    failure: new Map<string | undefined, number>(),
  };
  let modelRequests = 0;
  const { observer } = options;
  const readers = new Handles(observer);
  const leases = new Handles();
  const uploads = new Handles(observer);
  type Upload = {
    writer: WritableStreamDefaultWriter<Uint8Array>;
    result: ReturnType<ExtensionContext["storage"]["put"]>;
    writing: boolean;
  };
  const own = (org: string, supplied: unknown) => {
    if (org !== supplied) return refuse();
  };
  const unary =
    (domain: keyof ExtensionContext, name: string, orgAt?: "first" | "object"): Dispatch =>
    (args, org) => {
      if (orgAt === "first") own(org, args[0]);
      if (orgAt === "object") own(org, record(args[0]).orgId);
      const api = ctx[domain] as unknown as Record<string, Send>;
      const method = api[name];
      if (typeof method !== "function") return refuse();
      return Reflect.apply(method, api, args);
    };
  const openReader = (
    scope: Invocation,
    body: ReadableStream<Uint8Array>,
    kind: "net" | "storage",
    lifetime?: AbortSignal,
    released?: () => void,
  ) => {
    const reader = body.getReader();
    return readers.add<Reader>(
      scope,
      { reader, reading: false, lifetime },
      () => {
        released?.();
        return reader.cancel();
      },
      kind,
    );
  };
  const modelResult = async (run: () => Promise<unknown>, scope: Invocation) => {
    if (modelRequests >= 2) throw new IsolatedRpcError("overloaded");
    modelRequests++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      modelRequests--;
    };
    try {
      const text = JSON.stringify(await run());
      const size = Buffer.byteLength(text);
      if (size > ISOLATED_MODEL_RESULT_BYTES) throw new IsolatedRpcError("overloaded");
      const data = Buffer.from(text);
      let offset = 0;
      const reader = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (offset === data.length) controller.close();
          else {
            const next = Math.min(data.length, offset + CHUNK_BYTES);
            controller.enqueue(data.subarray(offset, next));
            offset = next;
          }
        },
      }).getReader();
      return {
        bytes: size,
        stream: readers.add<Reader>(
          scope,
          { reader, reading: false },
          async () => {
            try {
              await reader.cancel();
            } finally {
              release();
            }
          },
          "models",
        ),
      };
    } catch (error) {
      release();
      throw error;
    }
  };
  const isCurrent = (signal: AbortSignal) => !signal.aborted && options.current();
  /** Invocations whose refused destination was logged: one warning each, never a flood. */
  const warnedDestinations = new WeakSet<Invocation>();
  /**
   * A request to a destination the revision may not reach: refused, logged once per invocation
   * with closed fields only (plugin, org, host; never the path, query or any endpoint value), and
   * reported to a connector call, which then fails with an actionable error. The child chose the
   * host: the log keeps its registrable domain and one subdomain label, at most 253 characters
   * (`loggedHost`), so subdomain labels carry no data into the log.
   */
  const refuseDestination = (url: URL, org: string | undefined, scope: Invocation): never => {
    scope.connector?.refused(url.hostname);
    if (!warnedDestinations.has(scope)) {
      warnedDestinations.add(scope);
      ctx.log.warn("Isolated extension request to an unapproved destination refused", {
        plugin: options.plugin,
        orgId: org,
        host: loggedHost(url.hostname),
      });
    }
    return refuse();
  };
  const issueSecret = async (
    args: unknown[],
    org: string,
    scope: Invocation,
    signal: AbortSignal,
  ) => {
    if (args.length !== 2) return refuse();
    const name = scopedSecretName.parse(args[0]);
    const use = secretUse.parse(args[1]);
    const { store, revision } = custody();
    const authorized = await store.checkReference(org, name, use).catch(() => refuse());
    if (!isCurrent(signal) || scope.signal?.aborted || authorized.aborted) return refuse();
    let issued = references.get(scope);
    if (issued === undefined) {
      issued = new Map();
      references.set(scope, issued);
      scope.cleanup?.add(() => {
        references.delete(scope);
        return undefined;
      });
    }
    const time = now();
    for (const [id, record] of issued) {
      if (record.expiresAt <= time) issued.delete(id);
    }
    if (issued.size >= SECRET_REFS_PER_INVOCATION) return refuse();
    const id = randomBytes(24).toString("base64url");
    issued.set(id, {
      ...use,
      revision,
      namespace: store.namespace,
      org,
      name,
      expiresAt: time + SECRET_REFERENCE_TTL_MS,
    });
    protect(scope, id);
    return id;
  };

  const claimSecret = (
    id: string,
    origin: string,
    org: string | undefined,
    scope: Invocation,
    signal: AbortSignal,
  ): KernelNetCredential => {
    const issued = references.get(scope);
    const ref = issued?.get(id);
    if (!ref || org === undefined) return refuse();
    // Claim synchronously. Parallel RPCs cannot both get as far as a custody read.
    issued?.delete(id);
    const { store, revision } = custody();
    const ensureCurrent = () => {
      if (
        ref.revision !== revision ||
        ref.namespace !== store.namespace ||
        ref.org !== org ||
        scope.orgId !== org ||
        ref.origin !== origin ||
        ref.expiresAt <= now() ||
        !isCurrent(signal) ||
        scope.signal?.aborted
      )
        return refuse();
    };
    ensureCurrent();
    return {
      origin,
      authorityKey: ref.name,
      async resolve() {
        ensureCurrent();
        const value = await store.readReference(org, ref.name, ref).catch(() => refuse());
        if (value === null) return refuse();
        const authorized = await store.checkReference(org, ref.name, ref).catch(() => refuse());
        ensureCurrent();
        if (authorized.aborted) return refuse();
        protect(scope, value);
        return {
          value,
          authoritySignal: authorized,
          // the request follows these until it ends and stops at the reference's expiry
          sources: [authorized, signal, ...(scope.signal === undefined ? [] : [scope.signal])],
          timeoutMs: Math.max(0, Math.floor(ref.expiresAt - now())),
        };
      },
    };
  };

  /**
   * A connector credential reference, claimed for this revision's extension and the invocation's
   * org; `ctx.net` checks the origin, protocol and headers again and attaches the credential.
   */
  const claimConnector = (
    ref: string,
    url: URL,
    org: string | undefined,
    scope: Invocation,
    signal: AbortSignal,
  ): KernelNetInjection => {
    const references = options.connectorReferences;
    if (
      references === undefined ||
      org === undefined ||
      scope.orgId !== org ||
      !isCurrent(signal) ||
      scope.signal?.aborted ||
      // defense in depth: a reference is claimed only by a call of the session that was issued it
      // (the boundary between sessions is still the org's lane: one child serves them all)
      !scope.connector?.owns(ref)
    ) {
      return refuse();
    }
    let claimed: ReturnType<typeof references.claim>;
    try {
      claimed = references.claim({ plugin: options.plugin, orgId: org, ref, url: url.href });
    } catch {
      return refuse();
    }
    // the child never sees these; a log line it sends that contains one is redacted all the same
    for (const value of injectedValues(claimed.injection)) protect(scope, value);
    let logged = false;
    return {
      kind: "injection",
      injection: claimed.injection,
      origins: claimed.origins,
      ...(claimed.observe && { observe: claimed.observe }),
      sources: [claimed.signal, signal, ...(scope.signal === undefined ? [] : [scope.signal])],
      rewritten: () => {
        observer?.credentialResponseRewrite(callLabels(scope));
        if (!logged) {
          logged = true;
          ctx.log.warn("Broker removed a reflected credential from an outbound response");
        }
      },
    };
  };

  const fetch = async (
    urlValue: unknown,
    initValue: unknown,
    org: string | undefined,
    signal: AbortSignal,
    scope: Invocation,
    secretRef?: string,
    requester?: CodecScope,
    stated?: number,
  ) => {
    const requested = new URL(string(urlValue));
    // A model stream's fetch inherits the model's idle bound, behind its watchdog.
    const idleTimeoutMs =
      stated ??
      (scope.model?.idleMs === undefined
        ? undefined
        : modelStreamTransportIdle(scope.model.idleMs));
    const init = requestInit.parse(initValue);
    const config = scope.credentialConfig;
    const modelCall = config && "scope" in config;
    if (modelCall && childSetsAuthority(init.headers)) return refuse();
    const gateway = modelCall
      ? ctx.modelGateway?.select(config, requested, init.method)
      : undefined;
    // URL parsing removes dot segments before the route matcher can see them.
    if (modelCall && (gateway || secretRef !== undefined) && requested.href !== urlValue)
      return refuse();
    const url = gateway?.url ?? requested;
    if (
      gateway &&
      (!scope.model || !org || (secretRef !== undefined && isConnectorReference(secretRef)))
    )
      return refuse();
    let loggedRewrite = false;
    const connectorCredential =
      secretRef !== undefined && isConnectorReference(secretRef)
        ? claimConnector(secretRef, url, org, scope, signal)
        : undefined;
    const placement =
      secretRef !== undefined && connectorCredential === undefined && requester && scope.codec
        ? options.credentials?.claim(
            secretRef,
            url,
            init.method,
            scope.codec,
            requester,
            signal,
            (value) => protect(scope, value),
            () => {
              observer?.credentialResponseRewrite(callLabels(scope));
              if (!loggedRewrite) {
                loggedRewrite = true;
                ctx.log.warn("Broker removed a reflected credential from an outbound response");
              }
            },
            init.redirect,
            scope.model?.confirm,
            init.headers,
            workspaceRefused(org),
          )
        : undefined;
    // Placements already checked their row. No other credential kind passes DashScope headers.
    if (modelCall && !placement && !dashScopeHeadersAllowed(new Headers(init.headers)))
      return refuse();
    const credential =
      secretRef === undefined
        ? undefined
        : (connectorCredential ??
          placement ??
          claimSecret(secretRef, url.origin, org, scope, signal));
    const authorize = async () => {
      // a connector session call reaches its endpoint's origins (decided by the kernel from the
      // endpoint it opened the session with); only the destination: ctx.net's rules still apply
      const endpointOrigin = org !== undefined && scope.connector?.reaches(url) === true;
      if (!endpointOrigin && !placement?.workspaceOrigin && !(await options.network(url, org))) {
        if (!isCurrent(signal)) return refuse();
        return refuseDestination(url, org, scope);
      }
      if (!isCurrent(signal)) return refuse();
    };
    const staged = modelUploads.get(scope);
    if (
      init.upload &&
      (!requester || !staged || init.method !== "POST" || init.body !== undefined)
    ) {
      if (requester) staged?.discard(init.upload.id, requester);
      return refuse();
    }
    const upload =
      init.upload && requester
        ? staged?.take(init.upload.id, requester, init.upload.size)
        : undefined;
    try {
      if (org !== undefined && !gateway) await authorize();
      const inherited = inheritedOrgModel(scope.credentialConfig);
      // Placed credentials recheck the same snapshot during resolution, after network authorization.
      if (inherited && !placement) {
        if (!scope.model) return refuse();
        await scope.model.confirm();
      }
      if (!isCurrent(signal)) return refuse();
      if (upload) scope.codec?.remainingMs();
      const body = upload?.body ?? (init.body !== undefined ? bytes(init.body) : undefined);
      if (body) observer?.netBytesOut(org, body.byteLength);
      const request: RequestInit = {
        method: init.method,
        headers: init.headers,
        redirect: init.redirect ?? "error",
        ...(body && { body }),
        signal,
      };
      if (gateway) {
        if (!scope.model || (secretRef !== undefined && !placement)) return refuse();
        return await gateway.send(
          request,
          placement,
          scope.model.confirm,
          scope.authoritySignal,
          idleTimeoutMs,
          scope.model.routeEvidence,
        );
      }
      const imageResult =
        config?.operation === "model-provider.generateImage" && credential === undefined;
      return await ctx.net.fetch(
        url.href,
        request,
        {
          ...(org !== undefined && { orgId: org }),
          ...(org !== undefined && (inherited || imageResult) && { publicOnly: true as const }),
          ...(idleTimeoutMs !== undefined && { idleTimeoutMs }),
        },
        // A platform setup probe must satisfy broker policy unless the host uses a live alias.
        org === undefined ? authorize : undefined,
        credential,
        scope.authoritySignal,
      );
    } catch (error) {
      // ctx.net refused it (a private address, plain http, a redirect): the child gets a refusal
      // it can tell apart from a kernel failure (a web fetch then fails as `unavailable`), a
      // connector call fails with the kernel's reason (#1884), and ctx.net has logged the reason
      // with closed fields (plugin, org, host, code). Any other error stays a failure.
      if (isNetDeniedError(error)) {
        scope.connector?.refused(error.host, error.message);
        throw new IsolatedRpcError("refused");
      }
      throw error;
    } finally {
      upload?.release();
    }
  };
  const handle = (scope: Invocation, id: unknown) => {
    const value = readers.get<unknown>(scope, id);
    return value instanceof NetHandle ? value : refuse();
  };
  const dial =
    (ws: boolean): Dispatch =>
    async ([raw, opts], org, scope, signal) => {
      if (
        !scope.cleanup ||
        !scope.signal ||
        scope.providerProbe ||
        scope.privateSearch ||
        scope.authoritySignal?.aborted
      )
        return refuse();
      const url = new URL(string(raw));
      if (ws) {
        if (url.protocol !== "wss:" && url.protocol !== "ws:") return refuse();
        url.protocol = url.protocol === "wss:" ? "https:" : "http:";
      } else if (!["http:", "https:"].includes(url.protocol)) return refuse();
      const parsed = (ws ? websocketOptions : upgradeOptions).safeParse(opts);
      if (!parsed.success) return refuse();
      own(org, parsed.data.orgId ?? org);
      const socket = new NetHandle();
      const link = linkSignals([signal, scope.signal, scope.authoritySignal, socket.end.signal]);
      const id = readers.add(scope, socket, () => socket.release(), "net");
      try {
        if (!(await options.network(url, org)) || !isCurrent(signal) || link.signal.aborted)
          return refuse();
        const common = {
          orgId: org,
          signal: link.signal,
          headers: parsed.data.headers,
          redirect: parsed.data.redirect ?? "error",
        } as const;
        if (ws) {
          if (!ctx.net.websocket) return refuse();
          const { protocols } = websocketOptions.parse(opts);
          const opened = await ctx.net.websocket(
            string(raw),
            { ...(protocols !== undefined && { protocols }), ...common },
            undefined,
            scope.authoritySignal,
          );
          socket.attach(opened);
          if (link.signal.aborted || !isCurrent(signal)) return refuse();
          return { id, url: opened.url, protocol: opened.protocol };
        }
        if (!ctx.net.upgrade) return refuse();
        const { body, ...init } = upgradeOptions.parse(opts);
        const result = await ctx.net.upgrade(
          string(raw),
          {
            protocol: init.protocol,
            method: init.method ?? "GET",
            ...common,
            ...(body !== undefined && { body: bytes(body) }),
          },
          undefined,
          scope.authoritySignal,
        );
        if (result.socket) socket.attach(result.socket);
        if (link.signal.aborted || !isCurrent(signal)) return refuse();
        if (!result.socket) await readers.close(scope, id);
        return {
          status: result.status,
          // Only return the negotiated protocol. Never project arbitrary peer metadata.
          headers:
            result.socket &&
            result.headers.get("upgrade")?.toLowerCase() === init.protocol.toLowerCase()
              ? [["upgrade", init.protocol]]
              : [],
          ...(result.socket && { id }),
        };
      } catch {
        await readers.close(scope, id);
        return refuse();
      }
    };
  const dispatch: Record<string, Dispatch> = {
    "net.websocket": dial(true),
    "net.upgrade": dial(false),
    "net.receive": async ([id, seq], _org, scope) => {
      const result = await handle(scope, id).read(seq);
      if ("done" in result) await readers.close(scope, id);
      if (result instanceof RpcByteChunk) observer?.streamFrame(callLabels(scope), "net");
      return result;
    },
    "net.send": async ([id, seq, flags, data], _org, scope) => {
      const result = await handle(scope, id).write(seq, flags, data);
      observer?.streamFrame(callLabels(scope), "net");
      return result;
    },
    "net.disconnect": async ([id, code, reason], _org, scope) => {
      handle(scope, id).close(code, reason);
      return null;
    },
    "kv.get": ([key], org) => ctx.kv.get(`${org}:${string(key)}`),
    "kv.set": ([key, value, opts], org) =>
      ctx.kv.set(`${org}:${string(key)}`, string(value), kvWriteOptions.parse(opts)),
    "kv.del": ([key], org) => ctx.kv.del(`${org}:${string(key)}`),
    "kv.incr": (args, org) => incrementIsolatedKv(ctx, args, org),
    "bus.publish": ([topic, payload], org) =>
      ctx.bus.publish(string(topic), { orgId: org, payload }),
    // A request subscription (#1519 P3.2): ctx.bus.subscribe inside a call. The same kernel bus
    // subscription as a setup one (the revision's namespace, the permissions.bus gate and its
    // revocation), filtered to the call's org; its events go only to this call on its lane
    // (bus.next), and it ends with the call, the lane, or the child's unsubscribe.
    "bus.subscribe": async (args, org, scope, signal) => {
      const bus = scope.requestBus;
      if (args.length !== 1 || !bus) return refuse();
      const topic = busTopic.parse(args[0]);
      const id = await bus.subscribe(scope, (deliver) =>
        ctx.bus.subscribe(topic, (data) => {
          const message = busMessage.safeParse(data);
          if (message.success && message.data.orgId === org) deliver(message.data.payload);
        }),
      );
      if (!isCurrent(signal)) {
        // refused below: the child never learns the id, so the subscription ends here
        await bus.unsubscribe(scope, id);
        return refuse();
      }
      return id;
    },
    "bus.unsubscribe": async (args, _org, scope) => {
      if (args.length !== 1 || !scope.requestBus) return refuse();
      await scope.requestBus.unsubscribe(scope, string(args[0]));
      return null;
    },
    "bus.next": (args, _org, scope, signal) => {
      if (args.length !== 0 || !scope.requestBus) return refuse();
      return scope.requestBus.next(scope, signal);
    },

    "queue.add": async ([name, data, opts], org) => {
      const queue = string(name);
      if (!ctx.hasEffectQueue(queue)) {
        // the permission first, as in process: an extension without permissions.queue (which
        // can define no queue) is refused by it, actionable and audited; else an unknown queue
        await ctx.checkQueuePermission();
        return refuse();
      }
      const { jobId, delayMs } = queueAddOptions.parse(opts ?? {});
      const idempotencyKey =
        jobId === undefined
          ? randomUUID()
          : createHash("sha256")
              .update(JSON.stringify([queue, jobId]))
              .digest("hex");
      // owed under permissions.queue, as in process: the outbox only implements the add here
      return ctx.oweQueueJob(
        {
          kind: "queue",
          orgId: org,
          queue,
          data,
          ...(delayMs !== undefined && { runAt: new Date(Date.now() + delayMs).toISOString() }),
        },
        { idempotencyKey },
      );
    },
    "ui.invalidate": unary("ui", "invalidate", "object"),
    "agents.usableBy": unary("agents", "usableBy", "object"),
    "conversations.bySubject": unary("conversations", "bySubject", "object"),
    "people.get": unary("people", "get", "object"),
    "people.search": unary("people", "search", "object"),
    "storage.head": unary("storage", "head", "first"),
    "storage.delete": unary("storage", "delete", "first"),
    "storage.deletePrefix": unary("storage", "deletePrefix", "first"),
    "storage.list": unary("storage", "list", "first"),
    "inbox.resolve": unary("inbox", "resolve", "object"),
    "inbox.post": (args, org) => {
      own(org, record(args[0]).orgId);
      assertEffectKey(record(args[1]).idempotencyKey);
      return call(ctx.inbox.post.bind(ctx.inbox), args.slice(0, 2));
    },
    "triggers.emit": (args, org, scope) => {
      own(org, record(args[0]).orgId);
      assertEffectKey(record(args[1]).idempotencyKey);
      return call(ctx.triggers.emit.bind(ctx.triggers), [
        wireCause(args[0] as TriggerEvent, scope),
        args[1],
      ]);
    },
    "triggers.causeOf": (args, _org, scope) => {
      if (!scope.toolCall || args.length !== 0) return refuse();
      return call(ctx.triggers.causeOf.bind(ctx.triggers), [scope.toolCall]);
    },
    "outbox.add": (args, org) => {
      own(org, record(args[0]).orgId);
      assertEffectKey(record(args[1]).idempotencyKey);
      return call(ctx.outbox.add.bind(ctx.outbox), args.slice(0, 2));
    },
    "outbox.stage": async (args, org, scope) => {
      const effect = args[0] as ExtensionEffect;
      const key = args[1];
      assertEffectKey(key);
      // Every staged kind first passes the checks of its direct form (declaration and grant),
      // as ctx.outbox.add, ctx.triggers.emit and ctx.inbox.post run them in process.
      switch (effect?.kind) {
        case "trigger":
          await ctx.admitStagedEffect(effect);
          own(org, effect.data.orgId);
          return options
            .effects()
            .prepare(options.plugin, org, key, { ...effect, data: wireCause(effect.data, scope) });
        case "inbox.post":
          await ctx.admitStagedEffect(effect);
          own(org, effect.data.orgId);
          break;
        case "inbox.resolve":
        case "queue":
          await ctx.admitStagedEffect(effect);
          own(org, effect.orgId);
          break;
        default:
          return refuse();
      }
      return options.effects().prepare(options.plugin, org, key, effect);
    },
    "outbox.confirmKey": async ([id]) =>
      (await options.keys().forVerification()).active === string(id),
    "models.describe": unary("models", "describe", "object"),
    "models.embed": ([input], org, scope, signal) => {
      own(org, record(input).orgId);
      return modelResult(
        () => call(ctx.models.embed.bind(ctx.models), [{ ...record(input), signal }]),
        scope,
      );
    },
    "models.generateImage": ([input], org, scope, signal) => {
      own(org, record(input).orgId);
      return modelResult(
        () => call(ctx.models.generateImage.bind(ctx.models), [{ ...record(input), signal }]),
        scope,
      );
    },
    "secrets.reference": issueSecret,
    "secrets.get": async (args, org, scope, signal) => {
      if (args.length !== 2) return refuse();
      own(org, args[0]);
      const name = scopedSecretName.parse(args[1]);
      const { store } = custody();
      const value = await store.readRaw(org, name).catch(() => refuse());
      if (scope.signal?.aborted || !isCurrent(signal)) return refuse();
      if (value !== null) protect(scope, value);
      return value;
    },
    "secrets.set": async (args, org, scope) => {
      if (args.length !== 3) return refuse();
      own(org, args[0]);
      const name = scopedSecretName.parse(args[1]);
      const value = secretValue.parse(args[2]);
      protect(scope, value);
      const { store } = custody();
      return store.write(org, name, value).catch(() => refuse());
    },
    "net.fetch": ([url, init, requested], org, scope, signal, requester) => {
      const opts = parseNetOptions(requested);
      own(org, opts.orgId ?? org);
      return fetch(url, init, org, signal, scope, opts.secretRef, requester, opts.idleTimeoutMs);
    },
    "storage.get": async ([supplied, key, opts], org, scope, signal) => {
      own(org, supplied);
      const found = await ctx.storage.get(org, string(key), {
        ...record(opts ?? {}),
        signal,
      });
      return found && { head: found.head, stream: openReader(scope, found.body, "storage") };
    },
    "storage.openPut": ([supplied, key, opts], org, scope, signal) => {
      own(org, supplied);
      const { contentType, size } = storagePutOptions.parse(opts);
      const stream = new TransformStream<Uint8Array, Uint8Array>();
      const writer = stream.writable.getWriter();
      const result = ctx.storage.put(org, string(key), stream.readable, {
        contentType,
        ...(size !== undefined && { size }),
        signal,
      });
      void result.catch(() => {});
      return uploads.add<Upload>(
        scope,
        { writer, result, writing: false },
        () => writer.abort(),
        "upload",
      );
    },
    "storage.write": async ([id, chunk], _org, scope) => {
      const upload = uploads.get<Upload>(scope, id);
      if (upload.writing || !(chunk instanceof Uint8Array) || chunk.length > CHUNK_BYTES) {
        return refuse();
      }
      upload.writing = true;
      try {
        await upload.writer.write(chunk);
        observer?.streamFrame(callLabels(scope), "upload");
      } finally {
        upload.writing = false;
      }
    },
    "storage.finishPut": async ([id], _org, scope) => {
      const upload = uploads.get<Upload>(scope, id);
      if (upload.writing) return refuse();
      upload.writing = true;
      await upload.writer.close();
      try {
        return await upload.result;
      } finally {
        await uploads.close(scope, id).catch(() => {});
      }
    },
    "storage.abortPut": ([id], _org, scope) => uploads.close(scope, id),
    "lock.acquire": async ([key, input], org, scope) => {
      const lease = await ctx.lock.acquire(`${org}:${string(key)}`, leaseInput.parse(input));
      return lease && leases.add<Lease>(scope, lease, () => lease.release());
    },
    "lock.renew": ([id], _org, scope) => leases.get<Lease>(scope, id).renew(),
    "lock.release": ([id], _org, scope) => leases.close(scope, id),
  };
  const read =
    (kind: "net" | "storage" | "models") =>
    async ([id]: unknown[], _org: string | undefined, scope: Invocation) => {
      const stream = readers.get<Reader>(scope, id);
      if (stream instanceof NetHandle || stream.reading || stream.lifetime?.aborted)
        return refuse();
      stream.reading = true;
      try {
        if (stream.remainder === undefined) {
          const next = await stream.reader.read();
          if (stream.lifetime?.aborted) return refuse();
          if (next.done) {
            await readers.close(scope, id);
            return { done: true };
          }
          stream.remainder = next.value;
        }
        const chunk = stream.remainder.subarray(0, CHUNK_BYTES);
        stream.remainder =
          stream.remainder.length > CHUNK_BYTES
            ? stream.remainder.subarray(CHUNK_BYTES)
            : undefined;
        observer?.streamFrame(callLabels(scope), kind);
        // HTTP ingress was counted before decompression. RPC copies only consume stream frames.
        return new RpcByteChunk({ done: false }, chunk);
      } finally {
        stream.reading = false;
      }
    };
  const readNet = read("net");
  dispatch["net.read"] = readNet;
  dispatch["storage.read"] = read("storage");
  dispatch["models.read"] = read("models");
  dispatch["models.close"] = ([id], _org, scope) => readers.close(scope, id);
  dispatch["net.close"] = ([id], _org, scope) => readers.close(scope, id);
  dispatch["storage.close"] = ([id], _org, scope) => readers.close(scope, id);
  Object.assign(dispatch, deviceAccessDispatch(ctx, options.modelUploadBudget));

  /**
   * Child text as a kernel log line may hold it, or `undefined` when it must not be logged now:
   * the org's window of that kind is spent (one line per org a second, at most
   * {@link LOG_ORGS_PER_WINDOW} orgs a window; the extension's own lines and the handler-failure
   * warns each have their own windows), or the invocation is a private search. Then the
   * invocation's own sensitive values are redacted (what `protect` recorded: raw secrets read or
   * written, injected credentials, reference ids; past its bound the whole line), then the
   * revision's database and config secrets (`redactLog`), and control characters are removed.
   * `scope` is the BOUND invocation (`IsolatedLanes` binds it): the sensitive values are kept per
   * bound invocation, until its cleanup.
   */
  const logText = (
    loggedAt: Map<string | undefined, number>,
    scope: Invocation,
    message: string,
  ): string | undefined => {
    if (scope.privateSearch) {
      observer?.searchLogSuppressed(callLabels(scope));
      return undefined;
    }
    const org = scope.orgId;
    const now = performance.now();
    if (now - (loggedAt.get(org) ?? -Infinity) < LOG_WINDOW_MS) return undefined;
    for (const [loggedOrg, at] of loggedAt) {
      if (now - at < LOG_WINDOW_MS) break;
      loggedAt.delete(loggedOrg);
    }
    loggedAt.delete(org);
    if (loggedAt.size >= LOG_ORGS_PER_WINDOW) return undefined;
    loggedAt.set(org, now);
    const scopedText = redact(scope, message);
    const redacted = options.redactLog?.(scopedText, scope.config) ?? scopedText;
    return redacted.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").slice(0, LOG_MESSAGE_MAX);
  };
  /** A failed call's child message, in the handler-failure window. */
  const childLogText = (scope: Invocation, message: string): string | undefined =>
    logText(logWindows.failure, scope, message);

  const brokerCall: BrokerCall = async (method, args, scope, signal, requester) => {
    if (scope.model?.routeEvidence && !method.startsWith("broker.log."))
      scope.model.routeEvidence.request();
    if (deviceCallback(method, scope))
      return dispatchDeviceStep(method, args, scope, signal, requester, options);
    if (
      signal.aborted ||
      scope.signal?.aborted ||
      scope.authoritySignal?.aborted ||
      args.length > 4 ||
      !method.startsWith("broker.")
    )
      return refuse();
    const org = scope.orgId;
    const name = method.slice("broker.".length);
    // The registry cannot publish this generation before its first ListObjects succeeds.
    // Only the host-bound probe may cross that barrier. The ordinary handle, operation,
    // lane and grant checks still run in dispatchStorageStep before and after the read.
    const admitted = () =>
      isCurrent(signal) ||
      (!signal.aborted &&
        name === "objectStore.step" &&
        args[1] === "list" &&
        scope.mode === "deployment" &&
        org === undefined &&
        scope.storageProbe?.() === true);
    const run = async () => {
      if (!admitted()) return refuse();
      if (name === "channel.probe") {
        if (scope.mode !== "setupCheck" || !scope.channelProbe || args.length) return refuse();
        return scope.channelProbe(signal);
      }
      if (scope.channelProbe && !Object.hasOwn(LOG_METHODS, name)) return refuse();
      if (scope.channel?.broker && ["net.websocket", "net.upgrade", "net.fetch"].includes(name))
        return refuse();
      if (name.startsWith("channel.")) {
        const { channel, codec, channelConfirm } = scope;
        if (
          !channel ||
          !codec ||
          !channelConfirm ||
          !requester ||
          scope.mode !== "org" ||
          !org ||
          requester.orgId !== org ||
          requester.role !== scope.role ||
          scope.signal?.aborted ||
          codec.signal.aborted
        )
          return refuse();
        codec.remainingMs();
        if (name === "channel.event" && args.length === 2)
          return channel.accept(codec, requester, args[0], args[1], signal, channelConfirm);
        if (name === "channel.pull" && args.length === 1) return channel.pull(args[0]);
        const api = channel.broker;
        if (!api || !codec.takeNetFetch() || !(await channelConfirm())) return refuse();
        if (channel.method === "connect" && codec.netFetchCount.count >= CHANNEL_TERM_REQUESTS) {
          channel.renew?.();
          return refuse();
        }
        if (name === "channel.request" && args.length === 2)
          return api.request(args[0] as ChannelApiRequest, channelBody(channel, args[1]), signal);
        if (name === "channel.upload" && args.length === 2 && typeof args[0] === "string")
          return api.upload(args[0] as ChannelUploadReference, channel.file(args[1]), signal);
        if (
          name === "channel.socket" &&
          !args.length &&
          channel.method === "connect" &&
          scope.role === "gateway" &&
          scope.cleanup
        ) {
          const port = new NetHandle((data) => {
            if (typeof data !== "string") return refuse();
            return sanitized(JSON.parse(data));
          });
          const id = readers.add(scope, port, () => port.release(), "net");
          const abort = () => void readers.close(scope, id).catch(() => {});
          signal.addEventListener("abort", abort, { once: true });
          try {
            signal.throwIfAborted();
            const opened = await api.openSocket(port.end.signal);
            if (opened.platform !== "slack") {
              opened.socket.close();
              return refuse();
            }
            port.attach(opened.socket);
            if (!(await channelConfirm()) || signal.aborted) return refuse();
            return { id, url: new URL(opened.socket.url).origin, protocol: opened.socket.protocol };
          } catch {
            await readers.close(scope, id);
            return refuse();
          } finally {
            signal.removeEventListener("abort", abort);
          }
        }
        return refuse();
      }
      // an HTTP route invocation's body, written response and socket (plan task 3.2b): only on
      // the invocation the kernel opened for that request
      if (name.startsWith("target.")) {
        if (!scope.target || !requester || scope.mode !== "org" || !org || requester.orgId !== org)
          return refuse();
        return scope.target.callback(name, args, requester, ctx.conversations, signal);
      }
      if (name.startsWith("http.")) {
        if (!scope.http) return refuse();
        return scope.http.dispatch(name, args, signal);
      }
      // a codec invocation's result larger than a frame (plan task 3.2e): one chunk at a time
      // into its bounded sink; only while the invocation lives
      if (name === "codec.write") {
        const sink = scope.codec?.sink;
        if (!sink || args.length !== 1 || scope.codec?.signal.aborted) return refuse();
        const overloaded = sink.overloaded;
        try {
          sink.write(args[0]);
        } catch (error) {
          // once per sink: the replica's budget for codec results is spent (#1862 review L1)
          if (!overloaded && sink.overloaded) {
            ctx.log.warn("isolated codec result sink budget exhausted", {
              plugin: options.plugin,
              orgId: org,
            });
          }
          throw error;
        }
        return null;
      }
      // a codec invocation's bound on the extension's requests (each redirect hop is one): past
      // it, refused; logged with closed fields only, never the URL
      if (
        ["net.fetch", "net.websocket", "net.upgrade"].includes(name) &&
        scope.codec &&
        !scope.codec.takeNetFetch()
      ) {
        ctx.log.warn("isolated codec call exceeded its network request bound", {
          plugin: options.plugin,
          orgId: org,
          hops: scope.codec.netFetchCount.count,
        });
        return refuse();
      }
      const config = scope.credentialConfig;
      const platformListing = config && "scope" in config && config.scope === "platform";
      if (config && "scope" in config) {
        if (
          !requester ||
          !scope.codec?.accepts(requester) ||
          scope.providerProbe ||
          requester.mode !== scope.mode ||
          requester.orgId !== org ||
          (config.scope === "org"
            ? scope.mode !== "org" || org !== config.orgId
            : scope.mode !== "deployment" ||
              org !== undefined ||
              config.operation !== "model-provider.listModels" ||
              config.source !== "platform")
        )
          return refuse();
      }
      if (name === "ark.listEndpoints") {
        const budget = arkPages.get(scope) ?? { count: 0, busy: false };
        if (
          !scope.arkDiscovery ||
          args.length !== 1 ||
          budget.busy ||
          budget.count >= 50 ||
          (scope.mode !== "setupCheck" &&
            (scope.model?.method !== "model.listModels" || !scope.codec)) ||
          (scope.codec && !scope.codec.takeNetFetch())
        )
          return refuse();
        budget.count++;
        budget.busy = true;
        arkPages.set(scope, budget);
        try {
          return await scope.arkDiscovery.listEndpoints(
            args[0] as import("@capybara-hq/plugin-sdk").ArkEndpointPage,
          );
        } finally {
          budget.busy = false;
        }
      }
      if (name === "net.upload" || name === "net.chunk" || name === "net.discard") {
        if (
          !config ||
          !("uploadBytes" in config) ||
          ![
            "model-provider.stream",
            "model-provider.embed",
            "model-provider.generateImage",
          ].includes(config.operation) ||
          config.scope !== "org" ||
          !requester ||
          !scope.codec ||
          !options.modelUploadBudget
        )
          return refuse();
        const upload = modelUploads.get(scope);
        if (name === "net.upload") {
          if (upload || args.length !== 0) return refuse();
          const opened = new ModelUpload(
            scope.codec,
            options.modelUploadBudget,
            config.uploadBytes,
          );
          modelUploads.set(scope, opened);
          return opened.handle;
        }
        if (!upload) return refuse();
        if (name === "net.chunk" && args.length === 3)
          upload.write(args[0], requester, args[1], args[2]);
        else if (name === "net.discard" && args.length === 1) upload.discard(args[0], requester);
        else return refuse();
        return null;
      }
      if (platformListing) {
        if (name === "net.fetch") {
          const opts = parseNetOptions(args[2]);
          if (
            args.length !== 3 ||
            opts.orgId !== undefined ||
            !opts.secretRef ||
            isConnectorReference(opts.secretRef)
          )
            return refuse();
          return fetch(
            args[0],
            args[1],
            undefined,
            signal,
            scope,
            opts.secretRef,
            requester,
            opts.idleTimeoutMs,
          );
        }
        if (name === "net.read") return readNet(args, undefined, scope);
        if (name === "net.close") return readers.close(scope, args[0]);
      }
      if (name === "secrets.configReference") {
        if (
          args.length !== 1 ||
          (!platformListing && (org === undefined || scope.mode !== "org")) ||
          scope.providerProbe ||
          !requester ||
          !scope.codec ||
          !scope.credentialConfig ||
          !options.credentials
        )
          return refuse();
        if (ctx.modelGateway && "scope" in scope.credentialConfig) {
          if (!scope.model) return refuse();
          await ctx.modelGateway.beforeIssue(scope.credentialConfig, args[0], scope.model.confirm);
        }
        return options.credentials.issue(
          args[0],
          scope.credentialConfig,
          scope.codec,
          org,
          signal,
          workspaceRefused(org),
        );
      }
      if (name === "objectStore.step") {
        if (!scope.codec || !requester || scope.mode !== "deployment" || org !== undefined)
          return refuse();
        return dispatchStorageStep(scope.codec, requester, args, signal);
      }
      if (name === "push.deliver") {
        if (
          !options.pushBroker ||
          args.length !== 2 ||
          !scope.codec ||
          !requester ||
          scope.mode !== "deployment" ||
          scope.role !== "worker" ||
          org !== undefined
        )
          return refuse();
        return options.pushBroker.deliver(scope.codec, requester, args[0], args[1], signal);
      }
      if (name === CONNECTOR_CALLBACK_METHOD) {
        // a kernel-issued session callback, accepted only as a broker call of the session call
        // the invocation is (its scope carries the call); anything else is refused
        if (
          scope.mode !== "org" ||
          org === undefined ||
          !scope.connector ||
          scope.providerProbe ||
          args.length < 1 ||
          args.length > 2
        )
          return refuse();
        return scope.connector.callback(args[0], args[1], signal);
      }
      if (name === "policy.read") {
        if (args.length !== 1) return refuse();
        return pullPolicy(args[0], scope.codec, requester);
      }
      if (name === "preview.read") {
        if (args.length !== 1 || scope.mode !== "org") return refuse();
        return pullPreview(args[0], scope.codec, requester, signal);
      }
      if (scope.providerProbe && !Object.hasOwn(LOG_METHODS, name)) return refuse();
      if (Object.hasOwn(LOG_METHODS, name)) {
        if (scope.privateSearch) {
          observer?.searchLogSuppressed(callLabels(scope));
          return;
        }
        const [message] = args;
        if (typeof message !== "string" || message.length > LOG_INPUT_MAX || args.length > 2)
          return refuse();
        const extensionMessage = logText(logWindows.extension, scope, message);
        if (extensionMessage === undefined) return;
        const level = LOG_METHODS[name as keyof typeof LOG_METHODS];
        // The logger redacts organization secrets in structured values. Keep child text under a
        // fixed field and discard arbitrary fields that could spoof kernel metadata.
        ctx.log[level]("Isolated extension log event", { extensionMessage });
        return;
      }
      if (name === "net.exchangeIdentity") {
        if (args.length !== 1 || org !== undefined || scope.mode !== "deployment" || !scope.codec) {
          return refuse();
        }
        const operation = consumeIdentityExchange(scope.codec, args[0]);
        // abort-any(rare): once per identity exchange (an SSO login)
        const result = await operation.run(AbortSignal.any([signal, scope.codec.signal]));
        if (!isCurrent(signal)) return refuse();
        return result;
      }
      if (scope.mode === "setupCheck" && name === "net.probeIdentityPolicy") {
        if (args.length !== 0 || org !== undefined || !options.identityProbe) return refuse();
        const result = await options.identityProbe(signal);
        if (!isCurrent(signal)) return refuse();
        return result;
      }
      if (scope.mode === "setupCheck") {
        if (name !== "net.probe" || args.length !== 1) return refuse();
        const result = await fetch(args[0], { method: "HEAD", headers: [] }, org, signal, scope);
        await result.body?.cancel();
        return { status: result.status };
      }
      if (scope.mode !== "org" || org === undefined || !Object.hasOwn(dispatch, name))
        return refuse();
      const callId = scope.diagnosticCallId;
      // Diagnostics only (#1519): Redis commands of a traced callback carry its call id.
      if (
        callId !== undefined &&
        REDIS_METHODS.has(name) &&
        isolationRedisDiagnostics.hasSubscribers
      )
        return redisCallContext.run(callId, () =>
          dispatch[name]?.(args, org, scope, signal, requester),
        );
      // Diagnostics only (#1519): the stages of a traced call's upstream fetch.
      // An untraced fetch takes the plain path below: no closure, no extra await.
      if (
        callId !== undefined &&
        name === "net.fetch" &&
        isolationNetFetchDiagnostics.hasSubscribers
      )
        return tracedNetFetch(callId, async () =>
          dispatch[name]?.(args, org, scope, signal, requester),
        );
      return dispatch[name]?.(args, org, scope, signal, requester);
    };
    const dispatchCall = async () => {
      const config = scope.credentialConfig;
      if (
        !ctx.modelGateway ||
        !config ||
        !("scope" in config) ||
        (name !== "net.fetch" && name !== "secrets.configReference")
      )
        return run();
      return ctx.modelGateway.guard(config, name === "net.fetch" ? args[0] : undefined, run);
    };
    const result = await (org === undefined
      ? asPlatform("Dispatch an isolated deployment callback", dispatchCall)
      : withOrgScope(org, dispatchCall));
    if (name === "net.fetch" || name === "channel.request") {
      const response = result as Response;
      const credentialLifetime = credentialResponseSignals.get(response);
      if (!isCurrent(signal) || scope.signal?.aborted || credentialLifetime?.aborted) {
        // The request was sent under a live grant. Acknowledge it without handing over its body
        // or potentially sensitive response headers after revocation.
        void response.body?.cancel().catch(() => {});
        releaseCredentialResponse(response);
        return { status: response.status, statusText: "", headers: [] };
      }
      if (!response.body) releaseCredentialResponse(response);
      return {
        status: response.status,
        statusText: response.statusText,
        headers: [...response.headers],
        ...(response.body && {
          stream: openReader(scope, response.body, "net", credentialLifetime, () =>
            releaseCredentialResponse(response),
          ),
        }),
      };
    }
    // The scope was checked before dispatch. Reporting a completed write as refused can cause
    // the caller to repeat it. Reads and live handles still require current authority.
    if (!ACKNOWLEDGED_WRITES.has(name) && !admitted()) return refuse();
    return result;
  };
  return Object.assign(brokerCall, { childLogText });
}
