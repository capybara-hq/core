/**
 * Standalone observation frames for a negotiated connection. Both directions require the
 * negotiated byte limit. Invalid input throws DialInProtocolError. IDs use canonical lowercase
 * UUIDv4 text in memory and 16 raw bytes on the wire. Every integer is big endian.
 *
 * After the common header, retire ends immediately and register carries placement ID and
 * 32 raw digest bytes. Challenge and report carry the challenge ID, then respectively
 * index/total (two bytes) or sequence (uint32), then a one-byte count. Entries preserve
 * caller order. Reports append a one-based state byte after each tree ID.
 */
import { DialInProtocolError } from "./dial-in-error.js";

export const LOCAL_OBSERVATION_TAG = 2;
export const LOCAL_OBSERVATION_VERSION = 1;

/** Machine observations carry no client clock or authority fields. */
export type LocalObservationMachineFrame = { generation: number; incarnation: string } & (
  | { type: "register"; placementId: string; digest: string }
  | { type: "retire" }
  | {
      type: "report";
      challenge: string;
      seq: number;
      rows: readonly { treeId: string; state: "running" | "idle" | "withdrawn" }[];
    }
);

/** A zero-based fragment of the kernel's selected tree IDs. */
export type LocalObservationKernelFrame = { generation: number; incarnation: string } & {
  type: "challenge";
  challenge: string;
  index: number;
  total: number;
  treeIds: readonly string[];
};

// Tag, version, kind, generation (uint32 BE), incarnation (16 raw UUID bytes).
const COMMON = 23;
const REGISTER = COMMON + 16 + 32;
const REPORT = COMMON + 16 + 4 + 1;
const CHALLENGE = COMMON + 16 + 3;
const kinds = { register: 1, retire: 2, report: 3, challenge: 4 } as const;
const states = ["running", "idle", "withdrawn"] as const;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function requireValid(valid: unknown): asserts valid {
  if (!valid) throw new DialInProtocolError("Invalid local observation frame");
}

function limit(maxBytes: number): number {
  requireValid(Number.isSafeInteger(maxBytes) && maxBytes > 0);
  return Math.min(maxBytes, 8192);
}

/** Reserve space for both the challenge and a reply covering every selected tree. */
export function localObservationMaxRows(maxBytes: number): number {
  const cap = limit(maxBytes);
  return Math.max(
    0,
    Math.min(64, Math.floor((cap - CHALLENGE) / 16), Math.floor((cap - REPORT) / 17)),
  );
}

function batchSize(count: number, maxBytes: number, header: number, width: number): number {
  requireValid(Number.isInteger(count) && count >= 1 && count <= localObservationMaxRows(maxBytes));
  return header + count * width;
}

function fragment(index: number, total: number) {
  requireValid(
    Number.isInteger(total) &&
      total >= 1 &&
      total <= 8 &&
      Number.isInteger(index) &&
      index >= 0 &&
      index < total,
  );
}

function positive(n: number) {
  requireValid(Number.isInteger(n) && n > 0 && n <= 0xffffffff);
  return n;
}

function exact(value: object, keys: string[]) {
  requireValid(
    value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      keys.every((k) => Object.hasOwn(value, k)),
  );
  for (const key in value) {
    if (Object.hasOwn(value, key)) requireValid(keys.includes(key));
  }
}

function putId(bytes: Buffer, offset: number, id: string) {
  requireValid(typeof id === "string" && id.length === 36 && uuid.test(id));
  bytes.write(id.replaceAll("-", ""), offset, 16, "hex");
}

function getId(bytes: Buffer, offset: number): string {
  const h = bytes.toString("hex", offset, offset + 16);
  const id = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  requireValid(uuid.test(id));
  return id;
}

function unique(seen: Set<string>, id: string) {
  requireValid(typeof id === "string" && id.length === 36 && !seen.has(id));
  seen.add(id);
  return id;
}

type Frame = LocalObservationMachineFrame | LocalObservationKernelFrame;

function start(frame: Frame, size: number, maxBytes: number, fields: string[]) {
  requireValid(size <= limit(maxBytes));
  exact(frame, ["type", "generation", "incarnation", ...fields]);
  const bytes = Buffer.alloc(size);
  bytes[0] = LOCAL_OBSERVATION_TAG;
  bytes[1] = LOCAL_OBSERVATION_VERSION;
  bytes[2] = kinds[frame.type];
  bytes.writeUInt32BE(positive(frame.generation), 3);
  putId(bytes, 7, frame.incarnation);
  return bytes;
}

export function encodeLocalObservationMachineFrame(
  frame: LocalObservationMachineFrame,
  maxBytes: number,
): Uint8Array {
  switch (frame?.type) {
    case "retire":
      return start(frame, COMMON, maxBytes, []);
    case "register": {
      const bytes = start(frame, REGISTER, maxBytes, ["placementId", "digest"]);
      putId(bytes, 23, frame.placementId);
      const digest = frame.digest;
      requireValid(
        typeof digest === "string" && digest.length === 71 && /^sha256:[0-9a-f]{64}$/.test(digest),
      );
      bytes.write(digest.slice(7), 39, 32, "hex");
      return bytes;
    }
    case "report": {
      const rows = frame.rows;
      requireValid(Array.isArray(rows));
      const count = rows.length;
      const bytes = start(frame, batchSize(count, maxBytes, REPORT, 17), maxBytes, [
        "challenge",
        "seq",
        "rows",
      ]);
      putId(bytes, 23, frame.challenge);
      bytes.writeUInt32BE(positive(frame.seq), 39);
      bytes[43] = count;
      const seen = new Set<string>();
      for (let i = 0; i < count; i++) {
        const row = rows[i];
        exact(row, ["treeId", "state"]);
        const offset = REPORT + i * 17;
        putId(bytes, offset, unique(seen, row.treeId));
        const state = states.indexOf(row.state);
        requireValid(state >= 0);
        bytes[offset + 16] = state + 1;
      }
      return bytes;
    }
    default:
      throw new DialInProtocolError("Invalid machine observation kind");
  }
}

export function encodeLocalObservationKernelFrame(
  frame: LocalObservationKernelFrame,
  maxBytes: number,
): Uint8Array {
  requireValid(frame?.type === "challenge" && Array.isArray(frame.treeIds));
  const count = frame.treeIds.length;
  const bytes = start(frame, batchSize(count, maxBytes, CHALLENGE, 16), maxBytes, [
    "challenge",
    "index",
    "total",
    "treeIds",
  ]);
  putId(bytes, 23, frame.challenge);
  fragment(frame.index, frame.total);
  bytes[39] = frame.index;
  bytes[40] = frame.total;
  bytes[41] = count;
  const seen = new Set<string>();
  for (let i = 0; i < count; i++)
    putId(bytes, CHALLENGE + i * 16, unique(seen, frame.treeIds[i] ?? ""));
  return bytes;
}

function header(message: Uint8Array, maxBytes: number) {
  requireValid(
    message instanceof Uint8Array &&
      message.byteLength >= COMMON &&
      message.byteLength <= limit(maxBytes),
  );
  const bytes = Buffer.from(message);
  requireValid(bytes[0] === LOCAL_OBSERVATION_TAG && bytes[1] === LOCAL_OBSERVATION_VERSION);
  const common = { generation: positive(bytes.readUInt32BE(3)), incarnation: getId(bytes, 7) };
  return { bytes, common };
}

export function decodeLocalObservationMachineFrame(
  message: Uint8Array,
  maxBytes: number,
): LocalObservationMachineFrame {
  const { bytes, common } = header(message, maxBytes);
  switch (bytes[2]) {
    case kinds.retire:
      requireValid(bytes.length === COMMON);
      return { ...common, type: "retire" };
    case kinds.register:
      requireValid(bytes.length === REGISTER);
      return {
        ...common,
        type: "register",
        placementId: getId(bytes, 23),
        digest: `sha256:${bytes.toString("hex", 39)}`,
      };
    case kinds.report: {
      requireValid(
        bytes.length >= REPORT &&
          bytes.length === batchSize(bytes.readUInt8(43), maxBytes, REPORT, 17),
      );
      const challenge = getId(bytes, 23);
      const seq = positive(bytes.readUInt32BE(39));
      const seen = new Set<string>();
      const rows: Extract<LocalObservationMachineFrame, { type: "report" }>["rows"][number][] = [];
      for (let offset = REPORT; offset < bytes.length; offset += 17) {
        const state = states[bytes.readUInt8(offset + 16) - 1];
        requireValid(state);
        rows.push({ treeId: unique(seen, getId(bytes, offset)), state });
      }
      return { ...common, type: "report", challenge, seq, rows };
    }
    default:
      throw new DialInProtocolError("Invalid machine observation kind");
  }
}

export function decodeLocalObservationKernelFrame(
  message: Uint8Array,
  maxBytes: number,
): LocalObservationKernelFrame {
  const { bytes, common } = header(message, maxBytes);
  requireValid(
    bytes[2] === kinds.challenge &&
      bytes.length >= CHALLENGE &&
      bytes.length === batchSize(bytes.readUInt8(41), maxBytes, CHALLENGE, 16),
  );
  const index = bytes.readUInt8(39);
  const total = bytes.readUInt8(40);
  fragment(index, total);
  const challenge = getId(bytes, 23);
  const seen = new Set<string>();
  for (let offset = CHALLENGE; offset < bytes.length; offset += 16)
    unique(seen, getId(bytes, offset));
  return { ...common, type: "challenge", challenge, index, total, treeIds: [...seen] };
}
