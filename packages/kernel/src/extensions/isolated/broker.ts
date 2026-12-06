import { createHash, randomUUID } from "node:crypto";
import type { ExtensionContext, Lease, TriggerEvent } from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import type { KernelExtensionContext } from "../../ctx/create-ctx.js";
import {
  assertEffectKey,
  type ExtensionEffect,
  type ExtensionEffects,
} from "../../ctx/durable-effects.service.js";
import type { ExtensionEffectKeys } from "../../ctx/durable-keys.js";
import { asPlatform, withOrgScope } from "../../infra/database/org-scope.js";
import { matchPrivateEndpoint, type PrivateEndpoint } from "../../net/private-endpoints.js";
import { ISOLATED_MODEL_RESULT_BYTES } from "./child-protocol.js";
import type { BrokerCall, Invocation } from "./lanes.js";
import type { CallLabels, IsolationObserver, StreamKind } from "./metrics.js";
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

const LOG_METHODS = {
  "log.info": "info",
  "log.warn": "warn",
  "log.error": "error",
} as const;

const ACKNOWLEDGED_WRITES = new Set([
  "bus.publish",
  "inbox.post",
  "inbox.resolve",
  "kv.set",
  "kv.del",
  "kv.incr",
  "outbox.add",
  "outbox.stage",
  "queue.add",
  "storage.delete",
  "storage.deletePrefix",
  "storage.finishPut",
  "triggers.emit",
  "ui.invalidate",
]);

interface Reader {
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

type Dispatch = (args: unknown[], org: string, scope: Invocation, signal: AbortSignal) => unknown;
type Send = (args: unknown[]) => unknown;

function call<Action extends (...args: never[]) => unknown>(
  method: Action,
  args: unknown[],
): ReturnType<Action> {
  return method(...(args as Parameters<Action>)) as ReturnType<Action>;
}

const requestInit = z.strictObject({
  method: z.string().max(12),
  headers: z.array(z.tuple([z.string(), z.string()])).max(64),
  redirect: z.enum(["error", "manual", "follow"]).optional(),
  body: z
    .string()
    .max(4 * Math.ceil(CHUNK_BYTES / 3))
    .optional(),
});

const leaseInput = z.strictObject({ ttlMs: z.number().int().min(100).max(60_000) });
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
  return ctx.kv.incr(
    `${org}:${string(key)}`,
    z.strictObject({ ttlSeconds: z.number().int().min(1).max(604800) }).parse(opts),
  );
}

export interface BrokerOptions {
  ctx: KernelExtensionContext;
  plugin: string;
  effects: () => ExtensionEffects;
  keys: () => ExtensionEffectKeys;
  current: () => boolean;
  network: (url: URL, orgId?: string) => Promise<boolean>;
  privateEndpoints: () => Readonly<Record<string, PrivateEndpoint>>;
  redactLog?: (message: string, config: unknown) => string;
  /** Metrics (streams, frames) and usage counters (ctx.net bytes) of the revision. */
  observer?: IsolationObserver | undefined;
}

/** The only route from an isolated process to kernel services. Authority comes from the live call. */
export function createIsolatedBroker(options: BrokerOptions): BrokerCall {
  const { ctx } = options;
  const loggedAt = new Map<string | undefined, number>();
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
  ) => {
    const reader = body.getReader();
    return readers.add<Reader>(scope, { reader, reading: false }, () => reader.cancel(), kind);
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
  const fetch = async (
    urlValue: unknown,
    initValue: unknown,
    org: string | undefined,
    signal: AbortSignal,
  ) => {
    const url = new URL(string(urlValue));
    const init = requestInit.parse(initValue);
    // Only a platform setup probe can reach this branch without an org. The host ctx.net
    // checks the exact instance's alias grant before it allows any private address.
    const alias =
      org === undefined &&
      matchPrivateEndpoint(
        options.privateEndpoints(),
        options.plugin,
        url.href,
        init.method,
        init.headers,
        (name) => ctx.privateEndpointDeclared(name),
      );
    if ((!alias && !(await options.network(url, org))) || !isCurrent(signal)) return refuse();
    if (init.body !== undefined) observer?.netBytesOut(org, Buffer.byteLength(init.body, "base64"));
    return ctx.net.fetch(
      url.href,
      {
        method: init.method,
        headers: init.headers,
        redirect: init.redirect ?? "error",
        ...(init.body !== undefined && { body: bytes(init.body) }),
        signal,
      },
      org === undefined ? {} : { orgId: org },
    );
  };
  const dispatch: Record<string, Dispatch> = {
    "kv.get": ([key], org) => ctx.kv.get(`${org}:${string(key)}`),
    "kv.set": ([key, value, opts], org) =>
      ctx.kv.set(
        `${org}:${string(key)}`,
        string(value),
        z.strictObject({ ttlSeconds: z.number().int().min(1).max(604800) }).parse(opts),
      ),
    "kv.del": ([key], org) => ctx.kv.del(`${org}:${string(key)}`),
    "kv.incr": (args, org) => incrementIsolatedKv(ctx, args, org),
    "bus.publish": ([topic, payload], org) =>
      ctx.bus.publish(string(topic), { orgId: org, payload }),

    "queue.add": ([name, data, opts], org) => {
      const queue = string(name);
      if (!ctx.hasEffectQueue(queue)) return refuse();
      const { jobId, delayMs } = z
        .strictObject({
          jobId: z.string().min(1).max(256).optional(),
          delayMs: z
            .number()
            .int()
            .min(0)
            .max(365 * 24 * 60 * 60 * 1_000)
            .optional(),
        })
        .parse(opts ?? {});
      const idempotencyKey =
        jobId === undefined
          ? randomUUID()
          : createHash("sha256")
              .update(JSON.stringify([queue, jobId]))
              .digest("hex");
      return ctx.outbox.add(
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
    "outbox.stage": (args, org, scope) => {
      const effect = args[0] as ExtensionEffect;
      const key = args[1];
      assertEffectKey(key);
      switch (effect?.kind) {
        case "trigger":
          own(org, effect.data.orgId);
          return options
            .effects()
            .prepare(options.plugin, org, key, { ...effect, data: wireCause(effect.data, scope) });
        case "inbox.post":
          own(org, effect.data.orgId);
          break;
        case "inbox.resolve":
        case "queue":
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
    "net.fetch": ([url, init, requested], org, _scope, signal) => {
      if (requested !== undefined && requested !== null) own(org, record(requested).orgId ?? org);
      return fetch(url, init, org, signal);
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
      const { contentType, size } = z
        .strictObject({
          contentType: z.string().min(1).max(256),
          size: z.number().int().nonnegative().optional(),
        })
        .parse(opts);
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
    (kind: "net" | "storage" | "models"): Dispatch =>
    async ([id], org, scope) => {
      const stream = readers.get<Reader>(scope, id);
      if (stream.reading) return refuse();
      stream.reading = true;
      try {
        if (stream.remainder === undefined) {
          const next = await stream.reader.read();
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
        if (kind === "net") observer?.netBytesIn(org, chunk.length);
        return new RpcByteChunk({ done: false }, chunk);
      } finally {
        stream.reading = false;
      }
    };
  dispatch["net.read"] = read("net");
  dispatch["storage.read"] = read("storage");
  dispatch["models.read"] = read("models");
  dispatch["models.close"] = ([id], _org, scope) => readers.close(scope, id);
  dispatch["net.close"] = ([id], _org, scope) => readers.close(scope, id);
  dispatch["storage.close"] = ([id], _org, scope) => readers.close(scope, id);

  return async (method, args, scope, signal) => {
    if (signal.aborted || args.length > 4 || !method.startsWith("broker.")) return refuse();
    const org = scope.orgId;
    const name = method.slice("broker.".length);
    const run = async () => {
      if (!isCurrent(signal)) return refuse();
      if (Object.hasOwn(LOG_METHODS, name)) {
        const [message] = args;
        if (typeof message !== "string" || message.length > LOG_INPUT_MAX || args.length > 2)
          return refuse();
        const now = performance.now();
        if (now - (loggedAt.get(org) ?? -Infinity) < LOG_WINDOW_MS) return;
        for (const [loggedOrg, at] of loggedAt) {
          if (now - at < LOG_WINDOW_MS) break;
          loggedAt.delete(loggedOrg);
        }
        loggedAt.delete(org);
        if (loggedAt.size >= LOG_ORGS_PER_WINDOW) return;
        loggedAt.set(org, now);
        const level = LOG_METHODS[name as keyof typeof LOG_METHODS];
        const redacted = options.redactLog?.(message, scope.config) ?? message;
        // The logger redacts organization secrets in structured values. Keep child text under a
        // fixed field and discard arbitrary fields that could spoof kernel metadata.
        ctx.log[level]("Isolated extension log event", {
          extensionMessage: redacted
            .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
            .slice(0, LOG_MESSAGE_MAX),
        });
        return;
      }
      if (scope.mode === "setupCheck") {
        if (name !== "net.probe" || args.length !== 1) return refuse();
        const result = await fetch(args[0], { method: "HEAD", headers: [] }, org, signal);
        await result.body?.cancel();
        return { status: result.status };
      }
      if (scope.mode !== "org" || org === undefined || !Object.hasOwn(dispatch, name))
        return refuse();
      return dispatch[name]?.(args, org, scope, signal);
    };
    const result = await (org === undefined
      ? asPlatform("Dispatch an isolated deployment callback", run)
      : withOrgScope(org, run));
    if (name === "net.fetch") {
      const response = result as Response;
      if (!isCurrent(signal) || scope.signal?.aborted) {
        // The request was sent under a live grant. Acknowledge it without handing over its body
        // or potentially sensitive response headers after revocation.
        void response.body?.cancel().catch(() => {});
        return { status: response.status, statusText: "", headers: [] };
      }
      return {
        status: response.status,
        statusText: response.statusText,
        headers: [...response.headers],
        ...(response.body && { stream: openReader(scope, response.body, "net") }),
      };
    }
    // The scope was checked before dispatch. Reporting a completed write as refused can cause
    // the caller to repeat it. Reads and live handles still require current authority.
    if (!ACKNOWLEDGED_WRITES.has(name) && !isCurrent(signal)) return refuse();
    return result;
  };
}
