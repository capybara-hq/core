import { createHash } from "node:crypto";
import type { Redis } from "ioredis";
import { uuid } from "zod";

/**
 * A one-time approval under isolated placement (5.3a G2a (b), maintainer decision 2026-12-19).
 * An owner's command approved once runs on an isolated device bound to that one command.
 *
 * - The facade states the approval's command tag and owner when it captures the route; the relay
 *   admits only the exec or background start whose canonical body carries exactly that tag, that
 *   owner (the device owner on the pin) and `authoritySource: "once"`.
 * - The approval is part of the item's admission MAC context (`admission-mac.ts`), so a valid
 *   MAC does not verify for a body without it, or with another tag or owner.
 * - Before it enqueues, the relay consumes the approval with an NX write of the marker
 *   {@link onceMarkerKey}, whose value names the request and the digest of its canonical bytes. A
 *   second request under the same approval is refused there. At take, the gateway checks that the
 *   marker names exactly this request and these bytes, so neither can be moved or replayed.
 * - The approval lives only within its capture: the item expires no later than the capture's
 *   deadline, and the marker outlives every capture.
 *
 * Accepted residual (maintainer, 2026-12-19): a revocation between the approval's last check and
 * the machine's effect still lets the approved command run, as it does in process. That closes
 * when the device protocol enforces an authority generation at the effect boundary.
 */
export interface OnceApproval {
  tag: string;
  accountId: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The one-time approval a work body carries: `undefined` when it carries none, `null` when it
 * names one malformed (refused by every caller).
 */
export function onceApprovalOf(body: unknown): OnceApproval | null | undefined {
  if (!isRecord(body) || (body.op !== "exec" && body.op !== "backgroundStart")) return undefined;
  const args = body.args;
  if (!isRecord(args) || args.authoritySource !== "once") return undefined;
  const actor = args.actor;
  if (typeof args.tag !== "string" || !isRecord(actor) || typeof actor.accountId !== "string")
    return null;
  return { tag: args.tag, accountId: actor.accountId };
}

/** The MAC context field of an approval: empty for none. */
export function onceContext(approval: OnceApproval | undefined): string {
  return approval ? `once\u0000${approval.tag}\u0000${approval.accountId}` : "";
}

/** The marker that consumes an approval, one per device and command tag. */
export function onceMarkerKey(deviceId: string, tag: string): string {
  return `dial:isolated:v1:once:${uuid().parse(deviceId)}:${tag}`;
}

/** The marker's value: the request that consumed the approval and its canonical bytes. */
export function onceMarkerValue(requestId: string, raw: string): string {
  return `${requestId}:${createHash("sha256").update(raw, "utf8").digest("hex")}`;
}

/** How long a consumed approval's marker is kept: far past any capture of its command. */
export const ONCE_MARKER_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Consumes an approval for one request and its canonical bytes: a marker written only when none
 * is stored (SET NX), never released. False when the approval was already consumed.
 */
export async function consumeOnceApproval(
  redis: Pick<Redis, "set">,
  deviceId: string,
  approval: OnceApproval,
  requestId: string,
  raw: string,
): Promise<boolean> {
  const set = await redis.set(
    onceMarkerKey(deviceId, approval.tag),
    onceMarkerValue(requestId, raw),
    "PX",
    ONCE_MARKER_TTL_MS,
    "NX",
  );
  return set === "OK";
}
