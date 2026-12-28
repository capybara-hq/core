import { createHmac, timingSafeEqual } from "node:crypto";
import type { Keyring } from "../ctx/secrets.js";
import type { DeviceStreamTicket } from "./device-access.service.js";

/** The header carrying the hop's MAC (hex HMAC-SHA256). */
export const HOP_HEADER = "x-capybara-hop";
/** The header carrying the hop's issue time (ms since the epoch), covered by the MAC. */
export const HOP_AT_HEADER = "x-capybara-hop-at";
/** How old (or how far ahead, clock skew) a hop's issue time may be. */
export const HOP_MAX_AGE_MS = 60_000;
/**
 * The keyring purpose the hop key is derived for (HKDF-SHA256, info
 * `capybara:device-stream-hop`).
 */
const HOP_KEY_INFO = "device-stream-hop";
/**
 * A hop accepted once per ticket: `capk:device-stream-hop:<ticketId>` (a captured hop replays
 * nothing).
 */
export const HOP_SEEN_PREFIX = "capk:device-stream-hop:";
/** How long the holder waits for the hop's first message (the ticket record). */
export const HOP_FIRST_MESSAGE_MS = 10_000;
/** How long a hop has to connect to the holder. */
export const HOP_CONNECT_MS = 10_000;
/** A ticket id as minted (`randomBytes(24)` in base64url) or any similar opaque id. */
export const TICKET_ID_RE = /^[A-Za-z0-9_-]{16,128}$/;

/**
 * The hop keys: the one derived from the current master key first (it signs), then those of the
 * previous master keys (they still verify, so replicas mid key rotation accept each other's hops).
 */
function hopKeys(keyring: Keyring): Buffer[] {
  const derived = keyring.deriveKey(HOP_KEY_INFO);
  const out = [derived.current];
  for (const id of keyring.toJSON().previousIds) {
    const k = id === derived.currentId ? undefined : derived.byId(id);
    if (k !== undefined) out.push(k);
  }
  return out;
}

const macWith = (key: Buffer, parts: string[]): Buffer =>
  createHmac("sha256", key).update(parts.join("\n")).digest();

/** The hex MAC over `parts` under the current hop key. */
export function signHop(keyring: Keyring, parts: string[]): string {
  return macWith(hopKeys(keyring)[0] as Buffer, parts).toString("hex");
}

/** Whether `mac` (64 hex) is the MAC over `parts` under any hop key (constant-time compare). */
export function verifyHopMac(keyring: Keyring, parts: string[], mac: unknown): boolean {
  if (typeof mac !== "string" || !/^[0-9a-f]{64}$/.test(mac)) return false;
  const got = Buffer.from(mac, "hex");
  let ok = false;
  for (const key of hopKeys(keyring)) if (timingSafeEqual(got, macWith(key, parts))) ok = true;
  return ok;
}

/** The headers of a hop for `ticketId` issued at `at` (signed with the current key). */
export function hopHeaders(keyring: Keyring, ticketId: string, at: number): Record<string, string> {
  return {
    [HOP_HEADER]: signHop(keyring, ["hop", ticketId, String(at)]),
    [HOP_AT_HEADER]: String(at),
  };
}

/**
 * Whether a hop's headers are valid for `ticketId`: the MAC over the ticket id and the issue time
 * under any hop key, issued at most {@link HOP_MAX_AGE_MS} away from `now`. Reads nothing else.
 */
export function verifyHopHeaders(
  keyring: Keyring,
  ticketId: string,
  mac: unknown,
  at: unknown,
  now: number,
): boolean {
  if (typeof at !== "string" || !/^[0-9]{1,16}$/.test(at)) return false;
  if (Math.abs(now - Number(at)) > HOP_MAX_AGE_MS) return false;
  return verifyHopMac(keyring, ["hop", ticketId, at], mac);
}

const isNonEmptyString = (v: unknown): v is string => typeof v === "string" && v !== "";

/** A ticket record taken from Redis, checked field by field; null for anything else. */
export function parseTicketRecord(raw: unknown): DeviceStreamTicket | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(r.sessionId) ||
    !isNonEmptyString(r.binding) ||
    !isNonEmptyString(r.proofHash) ||
    !isNonEmptyString(r.orgId) ||
    !isNonEmptyString(r.accountId) ||
    !isNonEmptyString(r.conversationId) ||
    !isNonEmptyString(r.rootConversationId) ||
    !isNonEmptyString(r.deviceId) ||
    !isNonEmptyString(r.providerName) ||
    !isNonEmptyString(r.service) ||
    !isNonEmptyString(r.extension)
  ) {
    return null;
  }
  if (
    typeof r.proofExp !== "number" ||
    !Number.isSafeInteger(r.proofExp) ||
    r.proofExp * 1000 <= Date.now()
  )
    return null;
  if (
    r.browserScopeId !== undefined &&
    (typeof r.browserScopeId !== "string" ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
        r.browserScopeId,
      ))
  )
    return null;
  const reach = r.projectReach;
  if (reach !== undefined && reach !== "workspace" && reach !== "paths" && reach !== "machine")
    return null;
  return {
    ...(typeof r.browserScopeId === "string" && { browserScopeId: r.browserScopeId }),
    sessionId: r.sessionId,
    binding: r.binding,
    proofHash: r.proofHash,
    proofExp: r.proofExp,
    orgId: r.orgId,
    accountId: r.accountId,
    conversationId: r.conversationId,
    rootConversationId: r.rootConversationId,
    deviceId: r.deviceId,
    providerName: r.providerName,
    ...(reach !== undefined && { projectReach: reach }),
    service: r.service,
    extension: r.extension,
  };
}

/** The hop's first message `{ record, mac }` as the record, when its MAC is valid. */
export function openHopRecord(
  keyring: Keyring,
  m: Uint8Array,
  ticketId: string,
  at: string,
): DeviceStreamTicket | null {
  let msg: unknown;
  try {
    msg = JSON.parse(Buffer.from(m).toString("utf8"));
  } catch {
    return null;
  }
  const { record, mac } = (msg ?? {}) as { record?: unknown; mac?: unknown };
  if (typeof record !== "string") return null;
  if (!verifyHopMac(keyring, ["record", ticketId, at, record], mac)) return null;
  try {
    return parseTicketRecord(JSON.parse(record));
  } catch {
    return null;
  }
}
