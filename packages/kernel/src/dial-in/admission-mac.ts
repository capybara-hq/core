import { createHmac, timingSafeEqual } from "node:crypto";
import type { Keyring } from "../ctx/secrets.js";

/**
 * The admission MAC of an isolated dial-in request (#2254 L1, the 5.3a gate's G1). The relay that
 * admitted a request signs it; the gateway that writes it to the machine verifies it at take and
 * again when it correlates the answer. The trust root is the kernel keyring: the key is derived
 * from the master key (HKDF, info `capybara:dial-in-isolated-admission`), so write access to
 * Redis alone, where the item and its MAC wait, cannot forge or redirect work.
 *
 * The MAC binds the whole context, each part length-prefixed: a domain tag and version, the org,
 * the device, the request id, the target connection and its dispatch generation, the expiry, the
 * one-time approval it carries (`once-approval.ts`), and the item's canonical bytes. A valid pair moved to another request, device, connection or org,
 * or kept past its expiry, does not verify. Rotation: the current key signs, previous keys only
 * verify; a key no longer in the keyring verifies nothing.
 */
const KEY_INFO = "dial-in-isolated-admission";
const DOMAIN = "capybara:dial-in-isolated-admission";
const VERSION = "v1";

/** The context a MAC binds besides the item's bytes; each side states it from what it knows. */
export interface AdmissionContext {
  orgId: string;
  deviceId: string;
  requestId: string;
  connectionId: string;
  dispatchGeneration: string;
  /** The item's absolute expiry (ms since the epoch, Redis time). */
  expiresAt: number;
  /** The one-time approval the item carries (`onceContext`), empty for none. */
  once: string;
}

function keys(keyring: Keyring): Buffer[] {
  const derived = keyring.deriveKey(KEY_INFO);
  const out = [derived.current];
  for (const id of keyring.toJSON().previousIds) {
    const k = id === derived.currentId ? undefined : derived.byId(id);
    if (k !== undefined) out.push(k);
  }
  return out;
}

function macWith(key: Buffer, c: AdmissionContext, raw: string): Buffer {
  const h = createHmac("sha256", key);
  for (const part of [
    DOMAIN,
    VERSION,
    c.orgId,
    c.deviceId,
    c.requestId,
    c.connectionId,
    c.dispatchGeneration,
    String(c.expiresAt),
    c.once,
    raw,
  ]) {
    const bytes = Buffer.from(part, "utf8");
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(bytes.length));
    h.update(length).update(bytes);
  }
  return h.digest();
}

/** The hex MAC of an admitted item under the current key. */
export function signAdmission(keyring: Keyring, c: AdmissionContext, raw: string): string {
  return macWith(keys(keyring)[0] as Buffer, c, raw).toString("hex");
}

/**
 * Whether `mac` is the MAC of `raw` in context `c` under any key of the keyring (constant-time
 * compare). False for a malformed MAC, an expired context (`now` at or past `expiresAt`) and
 * whenever the keys cannot be read: fail closed.
 */
export function verifyAdmission(
  keyring: Keyring,
  c: AdmissionContext,
  raw: string,
  mac: unknown,
  now: number,
): boolean {
  if (typeof mac !== "string" || !/^[0-9a-f]{64}$/.test(mac)) return false;
  if (!Number.isSafeInteger(c.expiresAt) || !Number.isSafeInteger(now) || c.expiresAt <= now)
    return false;
  try {
    const got = Buffer.from(mac, "hex");
    let ok = false;
    for (const key of keys(keyring)) if (timingSafeEqual(got, macWith(key, c, raw))) ok = true;
    return ok;
  } catch {
    return false;
  }
}
