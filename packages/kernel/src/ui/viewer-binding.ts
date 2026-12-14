import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, createHmac, randomBytes } from "node:crypto";
import type { DeviceAccessScope } from "@capybara-hq/plugin-sdk";
import type { Redis } from "ioredis";
import type { Keyring } from "../ctx/secrets.js";

const audience = "capybara.viewer.v2";
const prefix = "capk:viewer-binding:";
export const viewerProtocol = audience;
export const proofDigest = (proof: string) => createHash("sha256").update(proof).digest("hex");

type ViewerScope = DeviceAccessScope & { extension: string; contribution: string };
type Invocation = ViewerScope & { binding: string };
const invocation = new AsyncLocalStorage<{ value?: Invocation }>();
const verified = new WeakMap<object, Invocation>();

/** Only the route authenticator associates a verified caller with an invocation. */
export function bindViewerCaller(caller: object, value: Invocation): void {
  verified.set(caller, value);
}

export async function withViewerCaller<T>(caller: object, run: () => Promise<T>): Promise<T> {
  const value = verified.get(caller);
  verified.delete(caller);
  const slot: { value?: Invocation } = value ? { value } : {};
  try {
    return await invocation.run(slot, run);
  } finally {
    // Detached callbacks must not retain the authority of a completed request.
    delete slot.value;
  }
}

export async function issueViewerBinding(
  redis: Redis,
  keys: Keyring,
  scope: ViewerScope,
  sessionId: string,
  exp: number,
) {
  const binding = randomBytes(32).toString("base64url");
  const signed = JSON.stringify({ audience, binding, ...scope, exp });
  const viewerProof = createHmac("sha256", keys.deriveKey(audience).current)
    .update(signed)
    .digest("base64url");
  // Pin the exact signature at issuance. No bearer value is stored or returned by the plugin route.
  const record = { ...scope, sessionId, exp, proofHash: proofDigest(viewerProof) };
  await redis.set(prefix + binding, JSON.stringify(record), "EXAT", exp);
  return { binding, viewerProof };
}

export async function viewerBinding(redis: Redis, scope: DeviceAccessScope, extension: string) {
  const ctx = invocation.getStore()?.value;
  if (
    !ctx ||
    ctx.extension !== extension ||
    ctx.orgId !== scope.orgId ||
    ctx.accountId !== scope.accountId ||
    ctx.conversationId !== scope.conversationId
  )
    return null;
  const raw = await redis.get(prefix + ctx.binding);
  if (!raw) return null;
  const record = JSON.parse(raw);
  if (
    record?.extension !== extension ||
    record.contribution !== ctx.contribution ||
    record.orgId !== ctx.orgId ||
    record.accountId !== ctx.accountId ||
    record.conversationId !== ctx.conversationId ||
    !Number.isSafeInteger(record.exp) ||
    record.exp * 1000 <= Date.now() ||
    typeof record.sessionId !== "string" ||
    typeof record.proofHash !== "string" ||
    !/^[a-f0-9]{64}$/.test(record.proofHash)
  )
    return null;
  return {
    binding: ctx.binding,
    sessionId: record.sessionId as string,
    proofHash: record.proofHash as string,
    proofExp: record.exp as number,
  };
}
