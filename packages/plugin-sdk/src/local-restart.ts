import { controlId, countObjectMembers, memberCount } from "./device-control-fields.js";
import { DEVICE_DIAL_IN_PROTOCOL, parseDeviceFrame } from "./device-protocol.js";
import type { DialInMachineFrame } from "./dial-in.js";
import { DialInProtocolError } from "./dial-in-error.js";
import { record, requireValid } from "./local-command-fields.js";
import {
  digest,
  kernel,
  type LocalRestartChallenge,
  type LocalRestartEvidence,
  type LocalRestartIdentity,
  type LocalRestartKernelFrame,
  type LocalRestartMachineFrame,
  machine,
  response,
} from "./local-restart-fields.js";

export type {
  LocalRestartChallenge,
  LocalRestartEvidence,
  LocalRestartIdentity,
  LocalRestartKernelFrame,
  LocalRestartMachineFrame,
  LocalRestartScope,
  LocalRestartWork,
} from "./local-restart-fields.js";

/** Whole message, including its JSON envelope. The negotiated limit may be smaller. */
export const LOCAL_RESTART_MAX_FRAME_BYTES = 512 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const domain = `${DEVICE_DIAL_IN_PROTOCOL}/localRestartV1`;

/**
 * Only inspect the raw features on an already decoded hello. Never infer permission or a
 * live session from this indication. The gateway must check the authenticated machine,
 * original pin, scope and bidirectional ready negotiation separately.
 */
export function offersLocalRestartV1(provider: string, frame: DialInMachineFrame): boolean {
  try {
    if (
      provider !== "device-local" ||
      frame.type !== "hello" ||
      frame.protocol !== DEVICE_DIAL_IN_PROTOCOL ||
      frame.program.os !== "darwin"
    )
      return false;
    const body = frame.body;
    if (!body || typeof body !== "object" || !("features" in body)) return false;
    const list = body.features;
    if (
      !Array.isArray(list) ||
      list.length > 4096 ||
      !list.includes("localRestartV1Placement") ||
      list.includes("localRestartV1") ||
      new Set(list).size !== list.length
    )
      return false;
    if (!list.every((f) => typeof f === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,127}$/.test(f)))
      return false;
    const parsed = parseDeviceFrame(body, "hello");
    return parsed.consent.hostServices && parsed.features?.includes("hostServices") === true;
  } catch {
    return false;
  }
}

function checked<T>(fn: () => T): T {
  try {
    return fn();
  } catch {
    throw new DialInProtocolError("Invalid local restart message");
  }
}

function fits(size: number, maxBytes: number) {
  requireValid(
    Number.isSafeInteger(maxBytes) &&
      size > 0 &&
      size <= Math.min(maxBytes, LOCAL_RESTART_MAX_FRAME_BYTES),
  );
}

function encode(value: unknown, maxBytes: number) {
  const wire = new TextEncoder().encode(JSON.stringify(value));
  fits(wire.byteLength, maxBytes);
  return wire;
}

// Only positive decimal integers occur outside strings. JSON.parse can silently round a
// fraction or exponent to an existing integer sequence or generation before validation.
function checkNumberTokens(text: string) {
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted && ch === "\\") i++;
    else if (ch === '"') quoted = !quoted;
    else if (!quoted && (ch === "." || ch === "e" || ch === "E"))
      throw new TypeError("Invalid integer token");
  }
}

function decode(wire: Uint8Array, maxBytes: number): unknown {
  requireValid(wire instanceof Uint8Array);
  fits(wire.byteLength, maxBytes);
  const text = utf8.decode(wire);
  checkNumberTokens(text);
  const parsed: unknown = JSON.parse(text);
  requireValid(memberCount(text) === countObjectMembers(parsed));
  return parsed;
}

/** Routing only, never a proof or a source of authority. */
export interface LocalRestartHint {
  placementId: string;
  bootId: string;
}

export function decodeLocalRestartHint(wire: Uint8Array, maxBytes: number): LocalRestartHint {
  return checked(() => {
    fits(wire.byteLength, maxBytes);
    const r = record(decode(wire, 512), ["type", "placementId", "bootId"]);
    requireValid(
      r.type === "restart.hint" &&
        typeof r.bootId === "string" &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(r.bootId),
    );
    return { placementId: controlId(r.placementId, "placementId"), bootId: r.bootId };
  });
}

/** The future largest challenge and receipt must fit before allowing a preparation.
 * All dynamic identifiers have fixed widths. Reserve the maximum timestamp width.
 * These estimates do not constitute messages or evidence.
 */
function reserve(frame: LocalRestartKernelFrame, maxBytes: number) {
  if (frame.type !== "restart.challenge" || frame.phase !== "prepare") return;
  const fields = {
    scope: frame.scope,
    machineId: frame.machineId,
    bootId: frame.bootId,
    attempt: frame.attempt,
    connectionId: frame.connectionId,
    nonce: frame.nonce,
    observedBootId: frame.bootId,
    decisionId: frame.attempt,
    phase: "deliver",
  };
  encode(
    {
      ...fields,
      type: frame.type,
      work: frame.work,
      issuedAt: Number.MAX_SAFE_INTEGER,
      deadline: Number.MAX_SAFE_INTEGER,
    },
    maxBytes,
  );
  encode(
    {
      ...fields,
      type: "restart.receipt",
      treeIds: frame.work.treeIds,
      status: "complete",
      proof: "0".repeat(128),
    },
    maxBytes,
  );
}

function request(value: unknown, maxBytes: number) {
  const f = kernel(value);
  reserve(f, maxBytes);
  return f;
}

/** Encode one standalone gateway message, including the preparation capacity check. */
export function encodeLocalRestartKernelFrame(value: unknown, maxBytes: number): Uint8Array {
  return checked(() => encode(request(value, maxBytes), maxBytes));
}

/** Decode only on a previously negotiated private connection. No authority is inferred. */
export function decodeLocalRestartKernelFrame(
  wire: Uint8Array,
  maxBytes: number,
): LocalRestartKernelFrame {
  return checked(() => request(decode(wire, maxBytes), maxBytes));
}

/** Encode a signed response or a bounded refusal. */
export function encodeLocalRestartMachineFrame(value: unknown, maxBytes: number): Uint8Array {
  return checked(() => encode(machine(value), maxBytes));
}

/** Decode a machine response. Match and verify it against the live challenge separately. */
export function decodeLocalRestartMachineFrame(
  wire: Uint8Array,
  maxBytes: number,
): LocalRestartMachineFrame {
  return checked(() => machine(decode(wire, maxBytes)));
}

/** Recheck after waiting for locks. The committed phases have their own fresh deadline.
 * The caller also checks the human review, session, nonce and durable attempt state.
 */
export function isLocalRestartChallengeCurrent(
  challenge: LocalRestartChallenge,
  now: number,
): boolean {
  try {
    const c = kernel(challenge);
    return (
      c.type === "restart.challenge" &&
      Number.isSafeInteger(now) &&
      c.issuedAt <= now &&
      now < c.deadline
    );
  } catch {
    return false;
  }
}

function identityTuple(i: LocalRestartIdentity) {
  const s = i.scope;
  return [
    [
      `${domain}/scope`,
      s.snapshotId,
      s.sequence,
      s.orgId,
      s.deviceId,
      s.ownerId,
      s.epoch,
      s.scopeDigest,
      s.expiresAt,
    ],
    i.machineId,
    i.bootId,
    i.connectionId,
    i.attempt,
    i.nonce,
  ];
}

function match(c: LocalRestartChallenge, e: LocalRestartEvidence) {
  requireValid(
    c.phase === e.phase && JSON.stringify(identityTuple(c)) === JSON.stringify(identityTuple(e)),
  );
  if (c.phase !== "prepare")
    requireValid("observedBootId" in e && c.observedBootId === e.observedBootId);
  if (c.phase === "confirm") requireValid("reviewId" in e && c.reviewId === e.reviewId);
  if (c.phase === "deliver" || c.phase === "finish") {
    requireValid(e.type === "restart.receipt" && e.decisionId === c.decisionId);
    const ids = c.work.treeIds;
    let next = 0;
    for (const tree of e.treeIds) {
      while (next < ids.length && ids[next] !== tree) next++;
      requireValid(next++ < ids.length);
    }
    if (e.status !== "progress") requireValid(e.treeIds.length === ids.length);
  }
}

function workTuple(challenge: LocalRestartChallenge) {
  if (!("work" in challenge)) return null;
  const w = challenge.work;
  return [w.service, w.placementId, w.generation, w.digest, w.entry, w.treeIds];
}

/**
 * Canonical input for the original continuity key. Accept unsigned evidence before signing
 * or the same evidence with its proof during verification. Only the signature is excluded.
 * The caller establishes local truth, matches the complete persisted work, checks current
 * time, consumes the nonce once under lock and verifies against the original trusted pin.
 */
export function localRestartProofBytes(
  challenge: LocalRestartChallenge,
  evidence: LocalRestartEvidence,
  pin: string,
): Uint8Array {
  return checked(() => {
    const c = request(challenge, LOCAL_RESTART_MAX_FRAME_BYTES);
    requireValid(c.type === "restart.challenge");
    const e = response(evidence);
    encode(c, LOCAL_RESTART_MAX_FRAME_BYTES);
    encode({ ...e, proof: "0".repeat(128) }, LOCAL_RESTART_MAX_FRAME_BYTES);
    match(c, e);
    return new TextEncoder().encode(
      JSON.stringify([
        `${domain}/${c.phase}`,
        digest(pin),
        [
          "gateway-to-device",
          c.type,
          c.phase,
          ...identityTuple(c),
          c.issuedAt,
          c.deadline,
          "observedBootId" in c ? c.observedBootId : null,
          "reviewId" in c ? c.reviewId : null,
          "decisionId" in c ? c.decisionId : null,
          workTuple(c),
        ],
        [
          "device-to-gateway",
          e.type,
          e.phase,
          ...identityTuple(e),
          "observedBootId" in e ? e.observedBootId : null,
          "reviewId" in e ? e.reviewId : null,
          e.type === "restart.receipt" ? [e.decisionId, e.status, e.treeIds] : null,
        ],
      ]),
    );
  });
}
