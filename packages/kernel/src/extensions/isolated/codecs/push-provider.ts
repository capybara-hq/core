import {
  checkPushResults,
  PUSH_LIMITS,
  type PushAppsRequest,
  type PushCodecRequest,
  type PushMessage,
  type PushResult,
  type PushTarget,
  validatePushMessage,
} from "@capybara-hq/plugin-sdk";
import { type core, z } from "zod";
import { configFields, getPath } from "../../../config/fields.js";
import { IsolatedRpcError } from "../rpc-frame.js";
import { type CodecInvocation, type CodecScope, codecValue, type ExtensionCodec } from "./index.js";

export const pushProviderCodec = {
  point: "push-provider@1",
  methods: { apps: { maxTimeoutMs: 2_000 }, send: { maxTimeoutMs: PUSH_LIMITS.sendTimeoutMs } },
} as const satisfies ExtensionCodec;

/** Trusted extension-host boundary. The isolated provider receives only the broker's reference. */
export interface PushCodecBroker {
  bind(target: PushTarget, scope: CodecScope): unknown;
}

const publicRegistration = z.object({
  id: z.string().min(1),
  platform: z.enum(["ios", "android"]),
  appId: z.string().min(1).max(PUSH_LIMITS.appIdChars),
});
const rawRegistration = publicRegistration.extend({
  token: z.string().min(1).max(PUSH_LIMITS.tokenChars),
});
const messageSchema = z
  .object({
    title: z.string().max(PUSH_LIMITS.titleChars),
    body: z.string().max(PUSH_LIMITS.bodyChars),
    path: z.string().max(PUSH_LIMITS.pathChars),
    threadId: z.string().min(1),
    collapseId: z.string().max(PUSH_LIMITS.collapseIdChars),
    origin: z.string(),
    badge: z.number().int().nonnegative().optional(),
  })
  .refine((value) => validatePushMessage(value as PushMessage) === null);
const appsRequest = z.strictObject({
  publicConfig: z.record(z.string(), z.unknown()),
  credentialPresent: z.record(z.string(), z.boolean()),
});
const brokerRequest = z.strictObject({
  registration: publicRegistration.extend({ handle: z.string().regex(/^[a-f0-9]{32}$/) }),
  message: messageSchema,
  config: appsRequest,
});
const outcome = z.discriminatedUnion("status", [
  z.object({ registrationId: z.string(), status: z.literal("delivered") }),
  z.object({ registrationId: z.string(), status: z.literal("unregistered") }),
  z.object({
    registrationId: z.string(),
    status: z.literal("failed"),
    kind: z.enum(["auth", "rate_limited", "transient"]),
    retryAfterMs: z.number().int().nonnegative().optional(),
  }),
]);

export function pushAppsRequest(
  schema: core.$ZodType | undefined,
  config: unknown,
): PushAppsRequest {
  const publicConfig: Record<string, unknown> = Object.create(null);
  const credentialPresent: Record<string, boolean> = Object.create(null);
  for (const field of schema === undefined ? [] : configFields(schema)) {
    const value = getPath(config, field.path);
    if (field.meta?.secret) {
      credentialPresent[field.path] = value !== undefined && value !== null && value !== "";
    } else if (value !== undefined) {
      publicConfig[field.path] = value;
    }
  }
  return { publicConfig, credentialPresent };
}

export const pushChildAppsRequest = (value: unknown): PushAppsRequest =>
  codecValue(appsRequest, value);

export const pushApps = (value: unknown): string[] =>
  codecValue(z.array(z.string().min(1).max(PUSH_LIMITS.appIdChars)), value);

export function pushRequest(
  invocation: CodecInvocation<unknown, unknown>,
  broker: PushCodecBroker | undefined,
  registration: PushTarget,
  message: PushMessage,
  config: PushAppsRequest,
): PushCodecRequest {
  if (broker === undefined) throw new IsolatedRpcError("refused");
  const target = codecValue(rawRegistration, registration);
  const cleanMessage = codecValue(messageSchema, message) as PushMessage;
  const { id, platform, appId } = target;
  const reference = broker.bind(target, invocation.laneScope());
  if (reference === undefined) throw new IsolatedRpcError("refused");
  return {
    registration: { id, platform, appId, handle: invocation.issueHandle(reference) },
    message: cleanMessage,
    config,
  };
}

export const pushChildRequest = (value: unknown): PushCodecRequest =>
  codecValue(brokerRequest, value) as PushCodecRequest;

export function pushReply(registration: PushTarget, value: unknown): PushResult[] {
  const results = codecValue(z.array(outcome).length(1), value);
  if (checkPushResults([registration], results) !== null) throw new IsolatedRpcError("refused");
  return results.map((result) =>
    result.status === "failed"
      ? {
          registrationId: result.registrationId,
          status: result.status,
          kind: result.kind,
          message: "Push provider delivery failed",
          ...(result.retryAfterMs !== undefined && { retryAfterMs: result.retryAfterMs }),
        }
      : result,
  );
}
