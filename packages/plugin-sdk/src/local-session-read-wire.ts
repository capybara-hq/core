import { countObjectMembers, memberCount } from "./device-control-fields.js";
import {
  LOCAL_SESSION_READ_MAX_FRAME_BYTES,
  type LocalSessionReadReady,
  type LocalSessionReadReply,
  type LocalSessionReadRequest,
  parseLocalSessionReadReady,
  parseLocalSessionReadReply,
  parseLocalSessionReadRequest,
} from "./local-session-read.js";

const HEADER_BYTES = 4;
// Keep a leading BOM visible so JSON.parse rejects it.
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function fits(length: number, maxBytes: number): boolean {
  return (
    Number.isSafeInteger(maxBytes) &&
    length > 0 &&
    length + HEADER_BYTES <= Math.min(maxBytes, LOCAL_SESSION_READ_MAX_FRAME_BYTES)
  );
}

/** Validate exactly four header bytes before allocating a body. Only maxBytes includes framing. */
export function readLocalSessionReadBodyLength(
  header: Uint8Array,
  maxBytes: number,
): number | undefined {
  try {
    if (!(header instanceof Uint8Array) || header.byteLength !== HEADER_BYTES) return undefined;
    const length = new DataView(header.buffer, header.byteOffset, HEADER_BYTES).getUint32(0);
    return fits(length, maxBytes) ? length : undefined;
  } catch {
    return undefined;
  }
}

function decode(bytes: Uint8Array, maxBytes: number): unknown {
  try {
    if (!(bytes instanceof Uint8Array)) return undefined;
    const length = readLocalSessionReadBodyLength(bytes.subarray(0, HEADER_BYTES), maxBytes);
    if (length === undefined || bytes.byteLength !== HEADER_BYTES + length) return undefined;
    const text = utf8.decode(bytes.subarray(HEADER_BYTES));
    const body: unknown = JSON.parse(text);
    return memberCount(text) === countObjectMembers(body) ? body : undefined;
  } catch {
    return undefined;
  }
}

function encode(
  body: LocalSessionReadRequest | LocalSessionReadReply | undefined,
  maxBytes: number,
): Uint8Array | undefined {
  if (!body) return undefined;
  const text = JSON.stringify(body);
  const length = Buffer.byteLength(text);
  if (!fits(length, maxBytes)) return undefined;
  const bytes = Buffer.alloc(HEADER_BYTES + length);
  bytes.writeUInt32BE(length);
  bytes.write(text, HEADER_BYTES);
  return bytes;
}

function request(value: unknown): LocalSessionReadRequest | LocalSessionReadReady | undefined {
  return parseLocalSessionReadRequest(value) ?? parseLocalSessionReadReady(value);
}

/** Encode one private supervisor request or initial ready handshake without a dial-in envelope. */
export function encodeLocalSessionReadRequestFrame(
  value: unknown,
  maxBytes: number,
): Uint8Array | undefined {
  return encode(request(value), maxBytes);
}

/** Decode one complete frame. Accept ready only while establishing the private lane. */
export function decodeLocalSessionReadRequestFrame(
  bytes: Uint8Array,
  maxBytes: number,
): LocalSessionReadRequest | LocalSessionReadReady | undefined {
  return request(decode(bytes, maxBytes));
}

/** Encode one private daemon reply, including the ready echo. */
export function encodeLocalSessionReadReplyFrame(
  value: unknown,
  maxBytes: number,
): Uint8Array | undefined {
  return encode(parseLocalSessionReadReply(value), maxBytes);
}

/** Decode one complete daemon frame. Match the echo to the pending exchange separately. */
export function decodeLocalSessionReadReplyFrame(
  bytes: Uint8Array,
  maxBytes: number,
): LocalSessionReadReply | undefined {
  return parseLocalSessionReadReply(decode(bytes, maxBytes));
}
