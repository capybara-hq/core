import type { AsyncLocalStorage } from "node:async_hooks";
import type {
  DurableEffectOptions,
  ExtensionManifest,
  StagedExtensionEffect,
} from "@capybara-hq/plugin-sdk";
import { Kysely } from "kysely";
import pg from "pg";
import type {
  ExtensionEffect,
  ExtensionEffectEnvelope,
} from "../../../ctx/durable-effects.service.js";
import type { guardDb } from "../../../ctx/guard-db.js";
import { pinSigningKey } from "../../../infra/database/extension-effect-key-lock.js";
import { appendEffect } from "../../../infra/database/extension-handoff.js";
import { childDb, type DbInvocation } from "../child-db.js";
import {
  type ChildBrokerCall,
  type ChildInit,
  ISOLATED_DB_LEASE,
  ISOLATED_DB_LEASE_MAX,
  ISOLATED_MODEL_RESULT_BYTES,
  ISOLATED_STREAM_CHUNK,
} from "../child-protocol.js";
import type { InvokeBroker } from "../child-streams.js";
import { IsolatedRpcError, RpcByteChunk } from "../rpc.js";
import { currentInvocation, type Invocation, unsupported } from "./types.js";

/**
 * The org lane's `ctx.db` on its PostgreSQL multiplexer socket: connections per invocation, each
 * opened with a lease token for that invocation; the endpoint carries no database password.
 */
export function dbFor(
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

/** A lease token for one new connection of `state`, a live invocation of this org lane. */
export async function databaseLease(send: ChildBrokerCall, state: DbInvocation): Promise<string> {
  if (!(state as Invocation).active || state.signal.aborted) throw new IsolatedRpcError("refused");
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
export function preissuedLease(state: DbInvocation): string | undefined {
  const live = state as Invocation;
  const lease = live.dbLease;
  if (!lease) return undefined;
  live.dbLease = undefined;
  return live.active && !state.signal.aborted && performance.now() < lease.until
    ? lease.token
    : undefined;
}

/**
 * A checkout wait of a live invocation, failed checkouts included (an exhausted lease limit or a
 * cancelled wait is what makes calls time out).
 */
export function recordDbAcquire(invocation: DbInvocation, seconds: number, ok: boolean): void {
  const state = invocation as Invocation;
  if (state.active) state.pgAcquire?.add(seconds, ok);
}

export async function stageEffect(
  scope: AsyncLocalStorage<Invocation>,
  mode: ChildInit["mode"] | undefined,
  manifest: ExtensionManifest | undefined,
  transactions: WeakMap<object, Kysely<unknown>>,
  broker: InvokeBroker,
  effect: ExtensionEffect,
  options: DurableEffectOptions,
): Promise<StagedExtensionEffect> {
  const state = currentInvocation(scope);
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

export async function fetchModelResult<T>(
  broker: InvokeBroker,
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

/**
 * `ctx.db` handed out in setup. Every member access resolves the live database, so a handle
 * kept by setup works in later calls and fails clearly outside one. It is never a thenable, and
 * outside a call its symbol members are absent instead of throwing (inspection and logging).
 */
export function createDeferredDb(
  scope: AsyncLocalStorage<Invocation>,
  getMode: () => ChildInit["mode"] | undefined,
  getDatabase: () => ReturnType<typeof guardDb> | undefined,
): Kysely<unknown> {
  const liveDb = (): Kysely<unknown> => {
    const state = scope.getStore();
    if (!state?.active)
      throw new Error(
        "ctx.db is usable only while the extension handles a call; keep the handle from setup and query it in the handler",
      );
    state.signal.throwIfAborted();
    if (state.providerProbe) return unsupported();
    const database = getDatabase();
    if (!database)
      throw new Error(
        getMode() === "setupCheck"
          ? "ctx.db is unavailable during a setup check"
          : "ctx.db is unavailable in this isolated call: it runs without an organization, and the database is org-scoped",
      );
    return database;
  };
  const inCall = () => scope.getStore()?.active === true;
  return new Proxy(Object.create(null) as Kysely<unknown>, {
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
}
