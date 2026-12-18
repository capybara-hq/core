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
/**
 * The verified viewer of one route request, read once while its handler runs (5.1e PR 3b). It is
 * carried explicitly (`DeviceAccessCaller.viewer`) and checked again at use: its record in Redis,
 * its expiry and its session.
 */
export type ViewerSnapshot = Readonly<Invocation>;
type Slot = { value?: Invocation; deadline?: number; signal?: AbortSignal };
const invocation = new AsyncLocalStorage<Slot>();
const verified = new WeakMap<object, Invocation>();

/** Only the route authenticator associates a verified caller with an invocation. */
export function bindViewerCaller(caller: object, value: Invocation): void {
  verified.set(caller, value);
}

/**
 * Runs a route handler with its verified viewer, if any, a unary route's device access
 * `deadline` ({@link currentRouteDeadline}; a stream or socket route has none) and the request's
 * abort `signal` ({@link currentRouteSignal}).
 */
export async function withViewerCaller<T>(
  caller: object,
  run: () => Promise<T>,
  opts: { deadline?: number; signal?: AbortSignal } = {},
): Promise<T> {
  const value = verified.get(caller);
  verified.delete(caller);
  const slot: Slot = value ? { value } : {};
  if (opts.deadline !== undefined) slot.deadline = opts.deadline;
  if (opts.signal !== undefined) slot.signal = opts.signal;
  try {
    return await invocation.run(slot, run);
  } finally {
    // Detached callbacks must not retain the authority of a completed request.
    delete slot.value;
    delete slot.deadline;
    delete slot.signal;
  }
}

/** The abort signal of the route request running now (the client went away). */
export function currentRouteSignal(): AbortSignal | undefined {
  return invocation.getStore()?.signal;
}

/** The device access deadline (`performance.now()` clock) of the unary route running now. */
export function currentRouteDeadline(): number | undefined {
  return invocation.getStore()?.deadline;
}

/** The viewer of the route request running now, if its authenticator verified one. */
export function currentViewer(): ViewerSnapshot | undefined {
  const value = invocation.getStore()?.value;
  return value && Object.freeze({ ...value });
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

export async function viewerBinding(
  redis: Redis,
  scope: DeviceAccessScope,
  extension: string,
  viewer: ViewerSnapshot | null | undefined,
) {
  const ctx = viewer;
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
