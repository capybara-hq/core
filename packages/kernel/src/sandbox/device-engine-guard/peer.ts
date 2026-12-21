import { randomBytes, timingSafeEqual } from "node:crypto";
import { createConnection } from "node:net";
import { type EngineKeys, keyConfirm } from "./engine-identity.js";
import { GuardRefusal, refuse } from "./reasons.js";

/** The probe's one verb: a fixed 32-byte nonce in, a fixed 64 bytes (`tagI ‖ kc`) out. */
export const PROBE_NONCE_BYTES = 32;
export const PROBE_ANSWER_BYTES = 64;

/**
 * One raw probe exchange: sends the nonce and reads the peer's whole answer until it closes.
 * No listener refuses `peer_missing`, the deadline `peer_timeout`, and any size but 64 bytes
 * `peer_invalid`.
 */
export function exchangePeerProbe(
  path: string,
  nonce: Buffer,
  deadlineMs: number,
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const socket = createConnection(path);
    const chunks: Buffer[] = [];
    let size = 0;
    let connected = false;
    let settled = false;
    const settle = (run: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      run();
    };
    const timer = setTimeout(
      () => settle(() => reject(connected ? timeoutError() : missingError())),
      deadlineMs,
    );
    socket.once("connect", () => {
      connected = true;
      socket.write(nonce);
    });
    socket.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > PROBE_ANSWER_BYTES) settle(() => reject(invalidError()));
      else chunks.push(chunk);
    });
    socket.once("end", () =>
      settle(() =>
        size === PROBE_ANSWER_BYTES ? resolve(Buffer.concat(chunks)) : reject(invalidError()),
      ),
    );
    socket.once("error", () => settle(() => reject(connected ? invalidError() : missingError())));
    socket.once("close", () => settle(() => reject(connected ? invalidError() : missingError())));
  });
}

const missingError = () => new GuardRefusal("peer_missing");
const timeoutError = () => new GuardRefusal("peer_timeout");
const invalidError = () => new GuardRefusal("peer_invalid");

/**
 * The peer comparison (spec §2.3): verifies `kc` for a fresh nonce, which proves the peer holds the
 * same K and binds the nonce and its tag, then requires fresh runsc evidence on both sides for equal tags.
 */
export async function verifyEnginePeer(
  path: string,
  keys: EngineKeys,
  ownTag: Buffer,
  sharedRunsc: boolean,
  deadlineMs: number,
): Promise<"distinct" | "shared-runsc"> {
  const nonce = randomBytes(PROBE_NONCE_BYTES);
  const answer = await exchangePeerProbe(path, nonce, deadlineMs);
  const peerTag = answer.subarray(0, 32);
  const kc = answer.subarray(32, 64);
  const runsc = timingSafeEqual(kc, keyConfirm(keys.kc, nonce, peerTag, "runsc"));
  if (!runsc && !timingSafeEqual(kc, keyConfirm(keys.kc, nonce, peerTag)))
    refuse("peer_key_mismatch");
  if (!timingSafeEqual(peerTag, ownTag)) return "distinct";
  if (!runsc || !sharedRunsc) refuse("peer_same_engine");
  return "shared-runsc";
}
