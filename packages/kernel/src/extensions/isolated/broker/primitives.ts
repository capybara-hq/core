import {
  isCanonicalSecretOrigin,
  NET_IDLE_TIMEOUT_MAX_MS,
  SCOPED_SECRET_NAME_RE,
  type TriggerEvent,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { idleTimeoutRefusal } from "../../../net/idle-bound.js";
import { isConnectorReference } from "../../../tools/connector-references.js";
import type { WorkspaceRefusal } from "../credential-broker.js";
import type { Invocation } from "../lanes.js";
import type { CallLabels } from "../metrics.js";
import { IsolatedRpcError } from "../rpc.js";
import type { BrokerOptions } from "./types.js";

export const CHUNK_BYTES = 64 * 1024;
export const STREAMS_PER_CALL = 4;
export const LOG_INPUT_MAX = 8_192;
export const LOG_MESSAGE_MAX = 1_024;
export const LOG_WINDOW_MS = 1_000;
export const LOG_ORGS_PER_WINDOW = 64;
export const SECRET_REFS_PER_INVOCATION = 16;
export const SECRET_REFERENCE_TTL_MS = 30_000;
export const SECRET_SENSITIVE_VALUES_PER_INVOCATION = 32;
export const SECRET_VALUE_MAX = 4096;

export const LOG_METHODS = {
  "log.info": "info",
  "log.warn": "warn",
  "log.error": "error",
} as const;

/** Broker methods answered by one Redis command, traced under `redisCallContext`. */
export const REDIS_METHODS: ReadonlySet<string> = new Set([
  "kv.get",
  "kv.set",
  "kv.del",
  "kv.incr",
  "bus.publish",
]);

export const ACKNOWLEDGED_WRITES: ReadonlySet<string> = new Set([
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

export function refuse(): never {
  throw new IsolatedRpcError("refused");
}

export function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return refuse();
  return value as Record<string, unknown>;
}

export function string(value: unknown): string {
  if (typeof value !== "string" || !value) return refuse();
  return value;
}

export function own(org: string, supplied: unknown): void {
  if (org !== supplied) refuse();
}

export function call<Action extends (...args: never[]) => unknown>(
  method: Action,
  args: unknown[],
): ReturnType<Action> {
  return method(...(args as Parameters<Action>)) as ReturnType<Action>;
}

export function callLabels(scope: Invocation): CallLabels {
  return {
    laneClass: scope.mode === "setupCheck" ? "control" : "standard",
    mode: scope.mode,
    role: scope.role ?? "none",
    orgId: scope.orgId,
  };
}

export function wireCause(event: TriggerEvent, scope: Invocation): TriggerEvent {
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

export function workspaceRefusalLogger(
  options: Pick<BrokerOptions, "ctx" | "plugin">,
): (orgId: string | undefined) => WorkspaceRefusal {
  return (orgId) => (code) =>
    options.ctx.log.warn("Workspace request refused", { code, plugin: options.plugin, orgId });
}

export const handshake = z.strictObject({
  orgId: z.string().optional(),
  headers: z.array(z.tuple([z.string(), z.string()])).max(64),
  redirect: z.enum(["error", "follow"]).optional(),
});

export const websocketOptions = handshake.extend({
  protocols: z.union([z.string(), z.array(z.string()).max(32)]).optional(),
});

export const upgradeOptions = handshake.extend({
  protocol: z.string(),
  method: z.string().optional(),
  body: z.string().optional(),
});

export const referenceId = z.string().regex(/^[a-zA-Z0-9_-]{32}$/);
export const scopedSecretName = z.string().regex(SCOPED_SECRET_NAME_RE);
export const secretUse = z.strictObject({
  origin: z.string().refine(isCanonicalSecretOrigin),
  use: z.literal("bearer"),
});

export const netOptions = z.strictObject({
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

export type NetOptions = z.infer<typeof netOptions>;

/**
 * The options a child sent, with its idle bound accepted: 0 (no bound) only from a request with its
 * own signal. The RPC signal bounds every brokered request to its invocation either way.
 */
export function parseNetOptions(value: unknown): NetOptions {
  const opts = netOptions.parse(value ?? {});
  if (idleTimeoutRefusal(opts.idleTimeoutMs, opts.signalled === true) !== undefined) refuse();
  return opts;
}

export const requestInit = z.strictObject({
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
export const busTopic = z.string().min(1).max(256);

/** What an isolated publish puts on the kernel bus (`bus.publish`): its org and payload. */
export const busMessage = z.object({ orgId: z.string().min(1).max(256), payload: z.unknown() });

export const leaseInput = z.strictObject({ ttlMs: z.number().int().min(100).max(60_000) });

// Built once: a zod schema costs far more to build than to apply, and these run per callback
// (2.7c(a): building them per call was about a third of the broker's CPU).
export const kvWriteOptions = z.strictObject({ ttlSeconds: z.number().int().min(1).max(604800) });

export const queueAddOptions = z.strictObject({
  jobId: z.string().min(1).max(256).optional(),
  delayMs: z
    .number()
    .int()
    .min(0)
    .max(365 * 24 * 60 * 60 * 1_000)
    .optional(),
});

export const secretValue = z.string().max(SECRET_VALUE_MAX);

export const storagePutOptions = z.strictObject({
  contentType: z.string().min(1).max(256),
  size: z.number().int().nonnegative().optional(),
});

export function bytes(value: unknown): Uint8Array {
  const text = string(value);
  if (text.length > 4 * Math.ceil(CHUNK_BYTES / 3) || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) {
    return refuse();
  }
  const data = Buffer.from(text, "base64");
  if (data.length > CHUNK_BYTES) return refuse();
  return new Uint8Array(data);
}
