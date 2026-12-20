import { createHash } from "node:crypto";
import { parseDeviceFrame } from "@capybara-hq/plugin-sdk/device-protocol";
import type { Redis } from "ioredis";
import { uuid } from "zod";

/**
 * The command an isolated exec or background start sends, and its one-time approval (5.3a G2a,
 * maintainer decision 2026-12-19).
 *
 * - **The approved command.** The kernel facade states the machine body its own request maps to
 *   ({@link expectedWork}). The relay sends a work body only when it is canonically equal to that
 *   statement, for a standing grant and a one-time approval alike. The body is therefore the
 *   command the kernel admitted (its command, cwd, env, rules, tag, actor, source and background
 *   fields), never one a child chose. Outside-sandbox rules are refused on both sides.
 * - **One-time approvals.** An approval ({@link OnceApproval}) names its op, command tag, owner
 *   and the digest of the canonical body. It is part of the item's admission MAC context
 *   (`admission-mac.ts`). Before enqueueing, the relay consumes it with an NX write of
 *   {@link onceMarkerKey}, whose value names the request, the body digest and the item's bytes.
 *   At take, the gateway requires the marker to name exactly this request and these bytes. An
 *   approval cannot be moved to another command, op or request, or replayed.
 * - The approval lives only within its capture: the item expires no later than the capture's
 *   deadline, and the marker outlives every capture (`ONCE_MARKER_TTL_MS` in `relay.ts`). A
 *   failure after consumption spends the approval; the caller is told to ask for a new one.
 *
 * Accepted residual (maintainer, 2026-12-19): a revocation between the approval's last check and
 * the machine's effect still lets the approved command run, as it does in process. That closes
 * when the device protocol enforces an authority generation at the effect boundary.
 */
export type WorkOp = "exec" | "backgroundStart";

/** What the facade states for an exec or background start: its op and canonical body. */
export interface ExpectedWork {
  op: WorkOp;
  canonical: string;
}

export interface OnceApproval {
  op: WorkOp;
  tag: string;
  accountId: string;
  /** sha256 of the canonical body: the approved command itself. */
  digest: string;
}

/** The message a caller gets when a one-time approval was spent without the command running. */
export const ONCE_SPENT_MESSAGE =
  "This command's one-time approval was already used. Ask the device's owner to approve the command again in the Capybara app.";

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** JSON with every object's keys sorted: equal values give equal strings. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) =>
    isRecord(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  );
}

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

/** Whether a body is an exec or background start. */
export function isWorkOp(body: unknown): body is { op: WorkOp; args: Record<string, unknown> } {
  return isRecord(body) && (body.op === "exec" || body.op === "backgroundStart");
}

/**
 * The canonical machine body of the kernel's own request (the same mapping as the local
 * transport, `parseDeviceFrame`). Throws for a request the protocol refuses.
 */
export function expectedWork(op: WorkOp, req: unknown): ExpectedWork {
  return { op, canonical: canonicalJson(parseDeviceFrame({ op, args: req }, "req")) };
}

/**
 * Whether a work body is the one the facade stated: canonically equal, and never outside the
 * sandbox. A body that is not an exec or background start matches only no statement.
 */
export function workMatches(body: unknown, expected: ExpectedWork | undefined): boolean {
  if (!isWorkOp(body)) return expected === undefined;
  const rules = body.args.rules;
  if (
    !expected ||
    body.op !== expected.op ||
    (isRecord(rules) && rules.outsideSandbox !== undefined)
  )
    return false;
  return canonicalJson(body) === expected.canonical;
}

/**
 * The one-time approval a work body carries: `undefined` when it carries none, `null` when it
 * names one malformed (refused by every caller).
 */
export function onceApprovalOf(body: unknown): OnceApproval | null | undefined {
  if (!isWorkOp(body)) return undefined;
  const args = body.args;
  if (args.authoritySource !== "once") return undefined;
  const actor = args.actor;
  if (typeof args.tag !== "string" || !isRecord(actor) || typeof actor.accountId !== "string")
    return null;
  return {
    op: body.op,
    tag: args.tag,
    accountId: actor.accountId,
    digest: sha256(canonicalJson(body)),
  };
}

/** The MAC context field of an approval: empty for none. */
export function onceContext(approval: OnceApproval | undefined): string {
  return approval
    ? ["once", approval.op, approval.tag, approval.accountId, approval.digest].join("\u0000")
    : "";
}

/** The marker that consumes an approval, one per device and command tag. */
export function onceMarkerKey(deviceId: string, tag: string): string {
  return `dial:isolated:v1:once:${uuid().parse(deviceId)}:${tag}`;
}

/** The marker's value: the consuming request, the approved command's digest and the item's bytes. */
export function onceMarkerValue(requestId: string, approval: OnceApproval, raw: string): string {
  return `${requestId}:${approval.digest}:${sha256(raw)}`;
}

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
  ttlMs: number,
): Promise<boolean> {
  const set = await redis.set(
    onceMarkerKey(deviceId, approval.tag),
    onceMarkerValue(requestId, approval, raw),
    "PX",
    ttlMs,
    "NX",
  );
  return set === "OK";
}
