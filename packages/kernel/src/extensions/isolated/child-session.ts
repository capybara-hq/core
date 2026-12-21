import { AsyncLocalStorage } from "node:async_hooks";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  configJsonSchema,
  type DurableEffectOptions,
  defineExtension,
  type ExtensionContext,
  type ExtensionManifest,
  type ExtensionOutbox,
  extensionPointRefs,
  type InboxCtx,
  isIdentitySourceRefused,
  MODEL_PROVIDER_EXTENSION_POINT_V2,
  type StagedExtensionEffect,
  staticManifestOf,
  type TriggerEvent,
  type TriggersCtx,
} from "@capybara-hq/plugin-sdk";
import { Kysely } from "kysely";
import pg from "pg";
import type {
  ExtensionEffect,
  ExtensionEffectEnvelope,
} from "../../ctx/durable-effects.service.js";
import { guardDb } from "../../ctx/guard-db.js";
import { pluginSchemaName } from "../../db/plugin-schema-name.js";
import { pinSigningKey } from "../../infra/database/extension-effect-key-lock.js";
import { appendEffect } from "../../infra/database/extension-handoff.js";
import { withOrgScope } from "../../infra/database/org-scope.js";
import { linkSignals } from "../../linked-signal.js";
import { ChildConnectorSessions } from "./child-connector.js";
import { childDb, type DbInvocation } from "./child-db.js";
import {
  childDeviceAccess,
  type DeviceAccessInvocation,
  invocationToolCall,
} from "./child-device-access.js";
import {
  CHILD_INGRESS_UPDATE,
  type ChildIngressLimits,
  childIngressSchema,
} from "./child-ingress.js";
import {
  invokeChildModel,
  modelProviderRegistration,
  type RegisteredModel,
} from "./child-model.js";
import { ChildPauseMonitor } from "./child-pauses.js";
import {
  type ChildBrokerCall,
  type ChildInit,
  type ChildRegistration,
  childConfigPrepareSchema,
  childConfigRetireSchema,
  childInitSchema,
  childInvokeSchema,
  e2bChildInvokeSchema,
  ISOLATED_CONFIG_BYTES,
  ISOLATED_CONFIG_VERSIONS,
  ISOLATED_DB_LEASE,
  ISOLATED_DB_LEASE_MAX,
  ISOLATED_DB_LEASE_PREISSUED_MS,
  ISOLATED_MODEL_RESULT_BYTES,
  ISOLATED_STREAM_CHUNK,
  kubernetesChildInvokeSchema,
} from "./child-protocol.js";
import { ChildRegistrationLedger, IsolatedContractRefusal } from "./child-registration.js";
import { createChildRequestBus } from "./child-request-bus.js";
import { childNet, childStorage, type InvokeBroker } from "./child-streams.js";
import { INVOCATION_PERSON } from "./codecs/device-access.js";
import { readPreview } from "./codecs/file-preview.js";
import { MODEL_TRANSFERS } from "./codecs/model-transfer.js";
import { storageNamingConfig } from "./codecs/object-store.js";
import { ChildTarget, targetCodec } from "./codecs/target-wire.js";
import { PgAcquireReservoir } from "./pg-acquire-metrics.js";
import {
  IsolatedRpcError,
  RpcByteChunk,
  type RpcFrameCoding,
  sanitizeChildErrorDetail,
} from "./rpc.js";
import { type RpcTerminal, setupGroupReason } from "./rpc-frame.js";
import type { StreamHandler, StreamWriter } from "./rpc-stream.js";

type Invocation = DeviceAccessInvocation & {
  id: string;
  active: boolean;
  /** The person placeholder an org UI action or query was handed (5.1e PR 4p). */
  uiPerson?: object;
  providerProbe?: boolean;
  modelUpload?: boolean;
  config: unknown;
  signal: AbortSignal;
  /**
   * The lease token the kernel sent with the request (#1519), until its first connection takes
   * it or {@link ISOLATED_DB_LEASE_PREISSUED_MS} after the frame arrived; never reused.
   */
  dbLease?: { token: string; until: number } | undefined;
  /** Its connection checkout waits, when the kernel takes them on its terminal frame (#1519). */
  pgAcquire?: PgAcquireReservoir | undefined;
};

/** Disabled capability groups fail at access instead of exposing a partial service. */
const unsupported = () => {
  throw new Error("The capability is unavailable to isolated extensions");
};

// Extension code can catch, edit and rethrow an error. Only the private group selects a code.
class UnavailableContextGroup extends Error {
  readonly #group: "dialIn" | "devices";

  constructor(group: "dialIn" | "devices") {
    super("The capability is unavailable to isolated extensions");
    this.#group = group;
  }

  static setupCode(error: unknown) {
    if (typeof error !== "object" || error === null || !(#group in error)) return;
    return error.#group === "dialIn" ? "setup_dial_in_unavailable" : "setup_devices_unavailable";
  }
}

const allowedDuringCheck = new Set([
  "log.info",
  "log.warn",
  "log.error",
  "net.probe",
  "net.probeIdentityPolicy",
  "channel.probe",
  "ark.listEndpoints",
]);

function cleanCause(event: TriggerEvent): TriggerEvent {
  if (!event.cause || !("call" in event.cause)) return event;
  // The kernel replaces this marker using its own original tool call.
  return { ...event, cause: { call: true as unknown as typeof event.cause.call } };
}

/** The sandbox path of the gate socket's directory (engine-policy's `SANDBOX_POSTGRES_DIR`). */
const POSTGRES_DIR = "/run/extension-postgres";

/**
 * The org lane's `ctx.db` on its PostgreSQL multiplexer socket: connections per invocation, each
 * opened with a lease token for that invocation; the endpoint carries no database password.
 */
function dbFor(
  init: ChildInit,
  postgresDir: string,
  current: () => DbInvocation,
  lease: (invocation: DbInvocation) => Promise<string>,
  preissued: (invocation: DbInvocation) => string | undefined,
  acquired: (invocation: DbInvocation, seconds: number, ok: boolean) => void,
) {
  if (init.mode !== "org") return undefined;
  if (!init.orgId || !init.db)
    throw new Error("An extension org lane requires its own database endpoint");
  const client = new pg.Client({ connectionString: init.db.url });
  if (client.user !== init.db.login || client.host !== postgresDir || client.password) {
    throw new Error("The isolated database endpoint is invalid");
  }
  return childDb({
    host: client.host,
    port: client.port,
    user: init.db.login,
    database: client.database ?? "",
    current,
    lease,
    preissued,
    acquired,
  });
}

/**
 * What the child tells the kernel about a call that failed in the extension's own code: its
 * error's message, sanitized (first line, no control characters, about 300 characters), for the
 * kernel's warn log only. Never an identity source's refusal, whose text stays in the child
 * (#1815, #1821), and nothing for a value that is not an Error.
 */
/** Why `initialize` failed, kept beside the closed `initialization_failed` error it threw. */
const initializationCauses = new WeakMap<IsolatedRpcError, unknown>();

export function childFailureDetail(error: unknown): string | undefined {
  try {
    if (error instanceof IsolatedRpcError) {
      const cause = initializationCauses.get(error);
      return cause instanceof Error && !isIdentitySourceRefused(cause)
        ? sanitizeChildErrorDetail(cause.message)
        : undefined;
    }
    if (!(error instanceof Error) || isIdentitySourceRefused(error)) return undefined;
    return sanitizeChildErrorDetail(error.message);
  } catch {
    // a hostile getter: no detail
    return undefined;
  }
}

/** The invocation a frame's payload names, if any (diagnostics only, #1519). */
function invocationOf(payload: unknown): string | undefined {
  return payload !== null &&
    typeof payload === "object" &&
    "invocation" in payload &&
    typeof payload.invocation === "string"
    ? payload.invocation
    : undefined;
}

/** An invoke request the kernel traced (`diagnostics`, #1519). */
function tracedInvocation(payload: unknown): boolean {
  return (
    invocationOf(payload) !== undefined &&
    (payload as { diagnostics?: unknown }).diagnostics === true
  );
}

/** Dispatches only parent-issued calls and retains no live broker authority once a call settles. */
export function createChildSession(
  root: string,
  send: ChildBrokerCall,
  options: {
    // tests only: where the gate socket is (the sandbox mounts it at POSTGRES_DIR)
    postgresDir?: string;
    acceptTransfers?: (
      limits: ReadonlyMap<string, number>,
      handlers: ReadonlyMap<string, StreamHandler>,
    ) => void;
    raiseReceiveBudget?: (budget: ChildIngressLimits) => void;
  } = {},
) {
  const scope = new AsyncLocalStorage<Invocation>();
  const lifecycle = new AbortController();
  // a traced invocation's event-loop stalls and GC pauses (diagnostics only, #1519)
  const pauses = new ChildPauseMonitor();
  // ... and its frame coding (#1519): the peer stamps frames only while the pause monitor runs,
  // which only the kernel's tracing starts, and keeps a request's stamps only when the kernel
  // traced it; a callback belongs to its invocation
  const frameCoding: RpcFrameCoding = {
    active: () => pauses.running,
    request: (payload) =>
      tracedInvocation(payload) ? (payload as { invocation: string }).invocation : undefined,
    outgoing: invocationOf,
    report: true,
  };
  // The connector sessions of this lane (plan task 3.2d): bound to the lane nonce and org the
  // kernel initialized it with; their callbacks are broker calls of the current invocation.
  const connectors = new ChildConnectorSessions(
    () => ({ lane: laneNonce, orgId, mode }),
    (id, payload) => broker("connector", "callback", payload === undefined ? [id] : [id, payload]),
  );
  const target = new ChildTarget((domain, method, args, signal, bytes) =>
    broker(domain, method, args, signal, bytes),
  );
  let registration: ReturnType<typeof modelProviderRegistration> | undefined;
  let model: RegisteredModel | undefined;
  const ledger = new ChildRegistrationLedger(
    (handle, size) => readPreview(size, () => broker("preview", "read", [handle])),
    (handle, template) => broker("push", "deliver", [handle, template]),
    (domain, method, args, signal, bytes) => broker(domain, method, args, signal, bytes),
    connectors,
    target,
  );
  const transactions = new WeakMap<object, Kysely<unknown>>();
  // This session never changes its org or mode after initialization.
  const configs = new Map<string, unknown>();
  let preparingConfig = false;
  let initialized = false;
  let ready = false;
  let mode: ChildInit["mode"];
  let orgId: string | undefined;
  let laneNonce: string | undefined;
  let manifest: ExtensionManifest | undefined;
  let context: ExtensionContext | undefined;
  let pool: ReturnType<typeof dbFor>;
  let database: ReturnType<typeof guardDb> | undefined;

  /**
   * A checkout wait of a live invocation, failed checkouts included (an exhausted lease limit or a
   * cancelled wait is what makes calls time out).
   */
  function acquired(invocation: DbInvocation, seconds: number, ok: boolean): void {
    const state = invocation as Invocation;
    if (state.active) state.pgAcquire?.add(seconds, ok);
  }

  /**
   * An org UI action's or query's args with a fresh person handle in place of the kernel's
   * placeholder (5.1e PR 4p): bound to this invocation only, so a handle kept from an earlier one
   * maps to nothing. The host holds the person itself.
   */
  function withUiPerson(arg: unknown): unknown {
    if (arg === null || typeof arg !== "object" || !("person" in arg)) return arg;
    const state = scope.getStore();
    if (!state?.active) return arg;
    const person = Object.freeze({ kind: "device-person" as const });
    state.uiPerson = person;
    return { ...arg, person };
  }

  function invocation() {
    const state = scope.getStore();
    if (!state?.active) throw new Error("The capability is unavailable outside an invocation");
    state.signal.throwIfAborted();
    return state;
  }

  const broker: InvokeBroker = async <T>(
    domain: string,
    method: string,
    args: unknown[],
    signal?: AbortSignal | null,
    bytes?: Uint8Array,
  ): Promise<T> => {
    const state = invocation();
    const qualified = `${domain}.${method}`;
    if (mode === "setupCheck" && !allowedDuringCheck.has(qualified)) return unsupported();
    while (args.length > 0 && args.at(-1) === undefined) args.pop();
    const payload = { invocation: state.id, args };
    // The extension's signal may be its ctx.signal, which lives as long as the lane: a linked
    // signal for this callback, detached when the reply arrives (linked-signal.ts).
    const link = signal ? linkSignals([state.signal, signal]) : undefined;
    try {
      return (await send(
        `broker.${qualified}`,
        bytes === undefined ? payload : new RpcByteChunk(payload, bytes),
        { signal: link?.signal ?? state.signal },
      )) as T;
    } finally {
      link?.dispose();
    }
  };

  // ctx.bus.subscribe inside a call (#1519 P3.2): bus.* broker calls made as that call, whatever
  // async context the extension later unsubscribes from (a stream's cancel, for one)
  const requestBus = createChildRequestBus((state, method, args) =>
    scope.run(state as Invocation, () => broker("bus", method, args)),
  );

  /** A lease token for one new connection of `state`, a live invocation of this org lane. */
  async function databaseLease(state: DbInvocation): Promise<string> {
    if (!(state as Invocation).active || state.signal.aborted)
      throw new IsolatedRpcError("refused");
    const token = await send(
      ISOLATED_DB_LEASE,
      { invocation: state.id, args: [] },
      { signal: state.signal },
    );
    if (typeof token !== "string" || token.length === 0 || token.length > ISOLATED_DB_LEASE_MAX)
      throw new Error("Invalid isolated database lease token");
    return token;
  }

  /** The token the kernel sent with `state`'s request, taken once while it is fresh. */
  function preissuedLease(state: DbInvocation): string | undefined {
    const live = state as Invocation;
    const lease = live.dbLease;
    if (!lease) return undefined;
    live.dbLease = undefined;
    return live.active && !state.signal.aborted && performance.now() < lease.until
      ? lease.token
      : undefined;
  }

  async function stage(
    effect: ExtensionEffect,
    options: DurableEffectOptions,
  ): Promise<StagedExtensionEffect> {
    const state = invocation();
    const transaction = options.tx && transactions.get(options.tx);
    if (mode !== "org" || !transaction || !manifest)
      throw new Error("A staged effect needs a live local extension transaction");
    const key = options.idempotencyKey;
    for (let attempt = 0; attempt < 2; attempt++) {
      const envelope = await broker<ExtensionEffectEnvelope>("outbox", "stage", [effect, key]);
      if (!(await pinSigningKey(transaction, envelope.keyId))) continue;
      if (!(await broker<boolean>("outbox", "confirmKey", [envelope.keyId]))) continue;
      state.signal.throwIfAborted();
      await appendEffect(transaction, manifest.name, envelope);
      return { status: "staged", idempotencyKey: key };
    }
    throw new Error("The extension effect signing key changed while staging");
  }

  async function modelResult<T>(
    method: string,
    request: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const { stream, bytes } = await broker<{ stream: string; bytes: number }>(
      "models",
      method,
      [request],
      signal,
    );
    if (
      typeof stream !== "string" ||
      !Number.isSafeInteger(bytes) ||
      bytes < 1 ||
      bytes > ISOLATED_MODEL_RESULT_BYTES
    )
      throw new Error("Invalid isolated model result size");
    const result = new Uint8Array(bytes);
    let offset = 0;
    try {
      while (offset < bytes) {
        const chunk = await broker<unknown>("models", "read", [stream], signal);
        if (
          !(chunk instanceof RpcByteChunk) ||
          chunk.bytes.length === 0 ||
          chunk.bytes.length > ISOLATED_STREAM_CHUNK ||
          offset + chunk.bytes.length > bytes
        ) {
          throw new Error("Invalid isolated model result frame");
        }
        result.set(chunk.bytes, offset);
        offset += chunk.bytes.length;
      }
      const terminal = await broker<{ done: boolean }>("models", "read", [stream], signal);
      if (terminal?.done !== true) throw new Error("Missing isolated model result completion");
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(result)) as T;
    } finally {
      await broker("models", "close", [stream]).catch(() => {});
    }
  }

  /** The database a call may use now: only inside an invocation, only in an org lane. */
  function liveDb(): Kysely<unknown> {
    const state = scope.getStore();
    if (!state?.active)
      throw new Error(
        "ctx.db is usable only while the extension handles a call; keep the handle from setup and query it in the handler",
      );
    state.signal.throwIfAborted();
    if (state.providerProbe) return unsupported();
    if (!database)
      throw new Error(
        mode === "setupCheck"
          ? "ctx.db is unavailable during a setup check"
          : "ctx.db is unavailable in this isolated call: it runs without an organization, and the database is org-scoped",
      );
    return database;
  }

  /**
   * `ctx.db` handed out in setup. Every member access resolves the live database, so a handle
   * kept by setup works in later calls and fails clearly outside one. It is never a thenable, and
   * outside a call its symbol members are absent instead of throwing (inspection and logging).
   */
  const inCall = () => scope.getStore()?.active === true;
  const deferredDb = new Proxy(Object.create(null) as Kysely<unknown>, {
    get(_target, prop) {
      if (prop === "then" || (typeof prop === "symbol" && !inCall())) return undefined;
      return Reflect.get(liveDb(), prop);
    },
    has(_target, prop) {
      if (prop === "then" || (typeof prop === "symbol" && !inCall())) return false;
      return Reflect.has(liveDb(), prop);
    },
    getPrototypeOf: () => Kysely.prototype,
  });

  function buildContext(): ExtensionContext {
    const capability = ledger.runners();
    const noGroup = (group: "dialIn" | "devices") => {
      throw new UnavailableContextGroup(group);
    };
    const logFor =
      (level: "info" | "warn" | "error") => (message: string, fields?: Record<string, unknown>) => {
        if (!scope.getStore()?.active) return;
        void broker("log", level, [message, fields]).catch(() => {});
      };
    const ctx: ExtensionContext = {
      ...capability,
      ...(registration && { provide: registration.provide }),
      get config() {
        const state = scope.getStore();
        return state ? state.config : {};
      },
      get signal() {
        return scope.getStore()?.signal ?? lifecycle.signal;
      },
      // Captured in setup like the in-process handle; resolved on each use inside a call.
      db: deferredDb,
      get dialIn() {
        return noGroup("dialIn");
      },
      get devices() {
        return noGroup("devices");
      },
      deviceAccess: childDeviceAccess(
        broker,
        () => {
          const state = scope.getStore();
          return state?.active ? state : undefined;
        },
        (service, handler) => {
          // only a conversation target provider's events cross (the host refuses the others)
          if (!manifest?.provides?.includes(targetCodec.point)) return false;
          ledger.serviceEvent(service, handler);
          return true;
        },
      ),
      secrets: {
        configReference: (id) => broker("secrets", "configReference", [id]),
        reference: (name, use) => broker("secrets", "reference", [name, use]),
        get: (orgId, name) => broker("secrets", "get", [orgId, name]),
        set: (orgId, name, value) => broker("secrets", "set", [orgId, name, value]),
      },
      log: { info: logFor("info"), warn: logFor("warn"), error: logFor("error") },
      kv: {
        get: (key) => broker("kv", "get", [key]),
        set: (key, value, opts) => broker("kv", "set", [key, value, opts]),
        del: (key) => broker("kv", "del", [key]),
        incr: (key, opts) => broker("kv", "incr", [key, opts]),
      },
      lock: {
        async acquire(key, opts) {
          const handle = await broker<string | null>("lock", "acquire", [key, opts]);
          return handle === null
            ? null
            : {
                renew: () => broker("lock", "renew", [handle]),
                release: () => broker("lock", "release", [handle]),
              };
        },
      },
      bus: {
        publish: (topic, data) => broker("bus", "publish", [topic, data]),
        async subscribe(topic, handler) {
          const state = scope.getStore();
          // Inside a call: a request subscription, bound to that call (it ends with it) and
          // delivered to this lane only. In setup: a setup subscription the kernel binds.
          if (state?.active) {
            state.signal.throwIfAborted();
            if (mode !== "org")
              throw new Error(
                "ctx.bus.subscribe inside a call needs an organization: isolated bus events are per organization, and this call has none",
              );
            return requestBus.subscribe(state, topic, handler as (data: unknown) => unknown);
          }
          const id = ledger.bus(topic, handler);
          return async () => ledger.unsubscribe(id);
        },
      },
      queue: {
        define: (name, handler, opts) =>
          ledger.queue(
            name,
            (data) => handler(data as Parameters<typeof handler>[0]),
            opts?.concurrency,
          ),
        add: (name, data, opts) => broker("queue", "add", [name, data, opts]),
      },
      models: {
        embed: ({ signal, ...req }) => modelResult("embed", req, signal),
        generateImage: ({ signal, ...req }) => modelResult("generateImage", req, signal),
        describe: (req) => broker("models", "describe", [req]),
      },
      net: childNet(
        broker,
        () => invocation().signal,
        () => mode === "setupCheck",
        () => invocation().modelUpload === true,
      ),
      storage: childStorage(broker, () => invocation().signal, unsupported),
      outbox: {
        add: (async (effect, opts) =>
          opts?.tx
            ? stage(effect, opts)
            : broker("outbox", "add", [effect, opts])) as ExtensionOutbox["add"],
      },
      triggers: {
        causeOf: () => broker("triggers", "causeOf", []),
        emit: (async (event, opts) => {
          const data = cleanCause(event);
          return opts?.tx
            ? stage({ kind: "trigger", data }, opts)
            : broker("triggers", "emit", [data, opts]);
        }) as TriggersCtx["emit"],
      },
      inbox: {
        post: (async (data, opts) =>
          opts?.tx
            ? stage({ kind: "inbox.post", data }, opts)
            : broker("inbox", "post", [data, opts])) as InboxCtx["post"],
        resolve: (args) => broker("inbox", "resolve", [args]),
      },
      ui: {
        view: (target, render) =>
          ledger.ui("view", target, (arg) => render(arg as Parameters<typeof render>[0])),
        action: (target, action) =>
          ledger.ui("action", target, (arg) =>
            action(withUiPerson(arg) as Parameters<typeof action>[0]),
          ),
        query: (target, query) =>
          ledger.ui("query", target, (arg) =>
            query(withUiPerson(arg) as Parameters<typeof query>[0]),
          ),
        invalidate: (target) => broker("ui", "invalidate", [target]),
        verifyEmbedToken: unsupported,
      },
      agents: { usableBy: (args) => broker("agents", "usableBy", [args]) },
      conversations: {
        bySubject: (args) => broker("conversations", "bySubject", [args]),
        appendExternal: (args) => target.write(invocation().signal, "appendExternal", args),
        setExternalState: (args) => target.write(invocation().signal, "setExternalState", args),
        streamExternalText: (args) => target.write(invocation().signal, "streamExternalText", args),
      },
      people: {
        get: (args) => broker("people", "get", [args]),
        search: (args) => broker("people", "search", [args]),
      },
    };
    return ctx;
  }

  async function destroyPool(): Promise<void> {
    const owned = pool;
    pool = undefined;
    database = undefined;
    await owned?.destroy();
  }

  async function initialize(value: unknown, remoteSignal: AbortSignal): Promise<ChildRegistration> {
    if (initialized) throw new Error("The isolated process was already initialized");
    initialized = true;
    try {
      return await start(value, remoteSignal);
    } catch (error) {
      if (
        error instanceof IsolatedRpcError &&
        (error.code === "setup_failed" ||
          error.code === "contract_refused" ||
          setupGroupReason(error.code) !== undefined)
      ) {
        throw new IsolatedRpcError(error.code);
      }
      // the kernel gets the closed code, and the cause's sanitized message as its detail
      const failed = new IsolatedRpcError("initialization_failed");
      initializationCauses.set(failed, error);
      throw failed;
    }
  }

  async function start(value: unknown, remoteSignal: AbortSignal): Promise<ChildRegistration> {
    // abort-any(rare): once per child initialization (in the sandbox child)
    const signal = AbortSignal.any([lifecycle.signal, remoteSignal]);
    signal.throwIfAborted();
    const init = childInitSchema.parse(value);
    if (init.diagnostics) pauses.wake();
    if (init.receiveBudget) options.raiseReceiveBudget?.(init.receiveBudget);
    mode = init.mode;
    orgId = init.orgId;
    laneNonce = init.nonce;
    if ((mode === "registration" || mode === "deployment") && orgId !== undefined)
      throw new IsolatedRpcError("invalid");
    if (mode !== "org" && init.db)
      throw new Error("A database endpoint requires an organization lane");
    if (mode === "org" && (!orgId || !init.db))
      throw new Error("The isolated organization lane is not configured");
    const entry = pathToFileURL(join(root, init.entry));
    const loaded = (await import(entry.href)) as { default?: ExtensionManifest };
    signal.throwIfAborted();
    if (!loaded.default) throw new Error("The isolated extension has no manifest");
    manifest = defineExtension(loaded.default);
    pool = dbFor(
      init,
      options.postgresDir ?? POSTGRES_DIR,
      invocation,
      databaseLease,
      preissuedLease,
      acquired,
    );
    database =
      pool &&
      guardDb(pool.withSchema(pluginSchemaName(manifest.name)), manifest.name, transactions);
    const staticManifest = staticManifestOf(manifest);
    const schema = manifest.config?.deployment;
    if (init.modelProvider) {
      const provides = extensionPointRefs(staticManifest.provides);
      if (provides.length !== 1 || provides[0] !== MODEL_PROVIDER_EXTENSION_POINT_V2)
        throw new IsolatedRpcError("refused");
      registration = modelProviderRegistration();
    }
    context = buildContext();
    try {
      await manifest.setup(context);
      signal.throwIfAborted();
    } catch (error) {
      await destroyPool();
      const groupCode = UnavailableContextGroup.setupCode(error);
      if (groupCode) throw new IsolatedRpcError(groupCode);
      throw new IsolatedRpcError(
        error instanceof IsolatedContractRefusal ? "contract_refused" : "setup_failed",
      );
    } finally {
      ledger.seal();
    }
    if (registration) {
      // beside the provider, a model provider registers setup checks only
      if (ledger.declarations.some((entry) => entry.kind !== "setup.check"))
        throw new IsolatedRpcError("refused");
      model = registration.finish();
      if (mode !== "registration" && mode !== "setupCheck") {
        if (!options.acceptTransfers) throw new IsolatedRpcError("refused");
        options.acceptTransfers(
          MODEL_TRANSFERS,
          new Map(
            [...MODEL_TRANSFERS.keys()].map((method) => [
              method,
              async (payload, signal, writer) => {
                await invoke(payload, signal, undefined, { method, writer });
              },
            ]),
          ),
        );
      }
    }
    ready = true;
    return {
      nonce: init.nonce,
      manifest: staticManifest,
      ...((schema || manifest.channelConnectionSchema) && {
        configSchemas: {
          ...(schema && { deployment: configJsonSchema(schema) }),
          ...(manifest.channelConnectionSchema && {
            channel: configJsonSchema(manifest.channelConnectionSchema),
          }),
        },
      }),
      callbacks: model ? [model.descriptor, ...ledger.declarations] : ledger.declarations,
    };
  }

  async function prepareConfig(value: unknown, remoteSignal: AbortSignal): Promise<null> {
    if (!ready || mode === "registration" || preparingConfig) throw new IsolatedRpcError("refused");
    const frame = childConfigPrepareSchema.safeParse(value);
    if (!frame.success) throw new IsolatedRpcError("invalid");
    const { orgId: targetOrg, version, config, retire } = frame.data;
    if (targetOrg !== orgId || configs.has(version)) throw new IsolatedRpcError("refused");
    const retired = new Set(retire);
    const kept = [...configs.keys()].filter((key) => !retired.has(key));
    if (kept.length >= ISOLATED_CONFIG_VERSIONS) throw new IsolatedRpcError("overloaded");

    // abort-any(rare): once per config prepare (in the sandbox child)
    const signal = AbortSignal.any([lifecycle.signal, remoteSignal]);
    signal.throwIfAborted();
    preparingConfig = true;
    try {
      let json: string | undefined;
      try {
        json = JSON.stringify(config);
      } catch {
        throw new IsolatedRpcError("invalid");
      }
      if (json === undefined || Buffer.byteLength(json) > ISOLATED_CONFIG_BYTES)
        throw new IsolatedRpcError("invalid");
      const schema = manifest?.config?.deployment;
      let prepared: unknown;
      try {
        prepared = structuredClone(schema === undefined ? config : await schema.parseAsync(config));
      } catch {
        // Schema failures can contain inputs in issues or thrown exceptions.
        throw new IsolatedRpcError("refused");
      }
      signal.throwIfAborted();
      for (const key of retired) configs.delete(key);
      configs.set(version, prepared);
      return null;
    } finally {
      preparingConfig = false;
    }
  }

  function retireConfig(value: unknown, signal: AbortSignal): null {
    if (!ready || mode === "registration" || preparingConfig) throw new IsolatedRpcError("refused");
    const frame = childConfigRetireSchema.safeParse(value);
    if (!frame.success) throw new IsolatedRpcError("invalid");
    if (frame.data.orgId !== orgId) throw new IsolatedRpcError("refused");
    // abort-any(rare): once per config retire (in the sandbox child)
    AbortSignal.any([lifecycle.signal, signal]).throwIfAborted();
    for (const version of frame.data.retire) configs.delete(version);
    return null;
  }

  async function invoke(
    value: unknown,
    remoteSignal: AbortSignal,
    terminal?: RpcTerminal,
    transfer?: { method: string; writer: StreamWriter },
  ): Promise<unknown> {
    if (!ready || mode === "registration")
      throw new Error("The isolated callback lane is unavailable");
    const schema =
      manifest?.name === "device-kubernetes"
        ? kubernetesChildInvokeSchema
        : manifest?.name === "device-e2b"
          ? e2bChildInvokeSchema
          : childInvokeSchema;
    const frame = schema.safeParse(value);
    if (!frame.success) throw new IsolatedRpcError("invalid");
    const call = frame.data;
    if (call.configVersion !== undefined && !configs.has(call.configVersion)) {
      throw new IsolatedRpcError("refused");
    }
    if ((mode === "setupCheck") !== call.callback.startsWith("setup.check:"))
      throw new Error("This callback is unavailable in the isolated lane");
    const publicConfig = call.callback === "object-store" ? storageNamingConfig(call.args[0]) : {};
    // a model provider's setup checks run as registered, like any other isolated setup check
    const fixture = mode === "setupCheck" ? undefined : model;
    const run = fixture
      ? (args: unknown[], signal: AbortSignal) =>
          invokeChildModel(
            fixture,
            call.callback,
            args,
            { signal, ...(orgId && { orgId }) },
            (payload) => broker("model", "input", [payload], signal),
            transfer,
            (page) => broker("ark", "listEndpoints", [page], signal),
          )
      : ledger.handler(call.callback);
    // The lane's lifecycle outlives the invocation: a linked signal, detached when it ends. Its
    // callbacks and streams compose over this per-invocation signal, not over the lifecycle.
    const link = linkSignals([lifecycle.signal, remoteSignal]);
    const signal = link.signal;
    if (signal.aborted) {
      link.dispose();
      signal.throwIfAborted();
    }
    const state: Invocation = {
      id: call.invocation,
      config:
        call.configVersion === undefined
          ? publicConfig
          : structuredClone(configs.get(call.configVersion)),
      active: true,
      modelUpload:
        call.callback === "model-provider.stream" ||
        call.callback === "model-provider.embed" ||
        call.callback === "model-provider.generateImage",
      providerProbe:
        call.callback === "directory.configured" ||
        call.callback === "web-search.configured" ||
        call.callback === "counter.configured",
      signal,
      reports: [],
      toolCall: invocationToolCall(call.callback, call.args),
      // an HTTP route invocation: its viewer methods cross, the host admits only a unary org embed
      route: call.callback.startsWith("http:"),
      // a person invocation: the handle it passed maps to the reference the host resolves
      ...(call.callback.startsWith("conversation-target.") && {
        person: (candidate: unknown) => target.personReference(signal, candidate),
      }),
      ...((call.callback.startsWith("ui.action:") || call.callback.startsWith("ui.query:")) && {
        person: (candidate: unknown) =>
          candidate !== undefined && candidate === state.uiPerson ? INVOCATION_PERSON : undefined,
      }),
      ...(call.dbLease !== undefined &&
        mode === "org" && {
          dbLease: {
            token: call.dbLease,
            until: performance.now() + ISOLATED_DB_LEASE_PREISSUED_MS,
          },
        }),
      ...(call.pgAcquire === true && terminal && { pgAcquire: new PgAcquireReservoir() }),
    };
    const traced = call.diagnostics === true ? pauses.begin() : undefined;
    try {
      const execute = () => scope.run(state, () => run(call.args, signal, state.config));
      const value = await Promise.resolve(orgId ? withOrgScope(orgId, execute) : execute()).finally(
        // the invocation's reportBlockedHosts frames reach the host before its result
        () => Promise.allSettled(state.reports),
      );
      if (traced === undefined) return value;
      return { value, childPause: pauses.end(traced) };
    } catch (error) {
      if (traced !== undefined) pauses.end(traced);
      throw error;
    } finally {
      // The checkout waits ride on the terminal frame, an answer or an error alike (the peer's
      // cancellation and deadline errors included), never on a broker callback of their own,
      // which would add a hop (#1519).
      const report = state.pgAcquire?.take();
      if (report && terminal) {
        if (report.samples.length > 0) terminal.pgAcquire = report.samples;
        if (report.failed.length > 0) terminal.pgAcquireFailed = report.failed;
        if (report.dropped > 0) terminal.pgAcquireDropped = report.dropped;
      }
      state.active = false;
      state.dbLease = undefined;
      state.pgAcquire = undefined;
      // its request bus subscriptions end with it (the kernel ends its side as the call ends)
      requestBus.end(state);
      if (call.callback.startsWith("channel.")) link.abort();
      else link.dispose();
    }
  }

  async function close(): Promise<void> {
    if (lifecycle.signal.aborted) return;
    lifecycle.abort();
    pauses.stop();
    configs.clear();
    try {
      // every connector session ends with its lane
      await connectors.closeAll();
      if (ready && context) await manifest?.dispose?.(context);
    } finally {
      await destroyPool();
    }
  }

  async function handle(
    method: string,
    payload: unknown,
    signal: AbortSignal,
    terminal?: RpcTerminal,
  ): Promise<unknown> {
    switch (method) {
      case "initialize":
        return initialize(payload, signal);
      case "config.prepare":
        return prepareConfig(payload, signal);
      case "config.retire":
        return retireConfig(payload, signal);
      case CHILD_INGRESS_UPDATE:
        if (!ready) throw new IsolatedRpcError("refused");
        options.raiseReceiveBudget?.(childIngressSchema.parse(payload));
        return null;
      case "invoke":
        return invoke(payload, signal, terminal);
      case "dispose":
        await close();
        return null;
      default:
        throw new Error("Unknown isolated runtime method");
    }
  }

  return { handle, close, frameCoding };
}
