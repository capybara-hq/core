import { createHash, randomUUID } from "node:crypto";
import type { ExtensionContext, Lease, TriggerEvent } from "@capybara-hq/plugin-sdk";
import { assertEffectKey, type ExtensionEffect } from "../../../ctx/durable-effects.service.js";
import { ISOLATED_MODEL_RESULT_BYTES } from "../child-protocol.js";
import { deviceAccessDispatch } from "../device-access-broker.js";
import type { Invocation } from "../lanes.js";
import { IsolatedRpcError } from "../rpc.js";
import { createStreamReader, type Handles, openReader } from "./handles.js";
import type { NetBroker } from "./net.js";
import {
  busMessage,
  busTopic,
  CHUNK_BYTES,
  call,
  callLabels,
  kvWriteOptions,
  leaseInput,
  own,
  queueAddOptions,
  record,
  refuse,
  storagePutOptions,
  string,
  wireCause,
} from "./primitives.js";
import type { SecretBroker } from "./secrets.js";
import type { BrokerOptions, Dispatch, Reader, Send, Upload } from "./types.js";

export interface OrgDispatchDeps {
  options: BrokerOptions;
  readers: Handles;
  leases: Handles;
  uploads: Handles;
  secrets: SecretBroker;
  netBroker: NetBroker;
  isCurrent: (signal: AbortSignal) => boolean;
  incrementKv: Dispatch;
}

export function createOrgDispatch({
  options,
  readers,
  leases,
  uploads,
  secrets,
  netBroker,
  isCurrent,
  incrementKv,
}: OrgDispatchDeps): Record<string, Dispatch> {
  const { ctx, observer } = options;
  let modelRequests = 0;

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

  const stageOutboxEffect: Dispatch = async (args, org, scope) => {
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
  };

  const dispatch: Record<string, Dispatch> = {
    ...netBroker.dispatchEntries,
    "kv.get": ([key], org) => ctx.kv.get(`${org}:${string(key)}`),
    "kv.set": ([key, value, opts], org) =>
      ctx.kv.set(`${org}:${string(key)}`, string(value), kvWriteOptions.parse(opts)),
    "kv.del": ([key], org) => ctx.kv.del(`${org}:${string(key)}`),
    "kv.incr": incrementKv,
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
    "outbox.stage": stageOutboxEffect,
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
    "models.read": createStreamReader(readers, observer, "models"),
    "models.close": ([id], _org, scope) => readers.close(scope, id),
    "secrets.reference": secrets.issueSecret,
    "secrets.get": secrets.getSecret,
    "secrets.set": secrets.setSecret,
    "storage.get": async ([supplied, key, opts], org, scope, signal) => {
      own(org, supplied);
      const found = await ctx.storage.get(org, string(key), {
        ...record(opts ?? {}),
        signal,
      });
      return (
        found && { head: found.head, stream: openReader(readers, scope, found.body, "storage") }
      );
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
    "storage.read": createStreamReader(readers, observer, "storage"),
    "storage.close": ([id], _org, scope) => readers.close(scope, id),
    "lock.acquire": async ([key, input], org, scope) => {
      const lease = await ctx.lock.acquire(`${org}:${string(key)}`, leaseInput.parse(input));
      return lease && leases.add<Lease>(scope, lease, () => lease.release());
    },
    "lock.renew": ([id], _org, scope) => leases.get<Lease>(scope, id).renew(),
    "lock.release": ([id], _org, scope) => leases.close(scope, id),
  };

  Object.assign(dispatch, deviceAccessDispatch(ctx, options.modelUploadBudget));
  return dispatch;
}
