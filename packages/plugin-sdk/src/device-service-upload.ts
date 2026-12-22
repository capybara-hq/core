import { strictRecord } from "./device-control-fields.js";
import { DEVICE_SERVICE_FILES_MAX_BYTES } from "./device-service.js";

/** One inert byte range on a single dial-in connection. Offsets and totals count raw bytes. */
export interface DeviceServiceUploadChunk {
  op: "service.upload";
  id: string;
  name: string;
  filesDigest: string;
  total: number;
  offset: number;
  /** Canonical base64 of the bytes at offset. */
  data: string;
}

/** The top-level upload field of a service.ensure request in place of spec.files. */
export interface DeviceServiceUploadRef {
  id: string;
  /** Paths in digest order and their raw byte lengths, including zero lengths. */
  files: [string, number][];
}

/** Send chunks in order on the same connection, then submit exactly one service.ensure. */
export type DeviceServiceUploadPlan = {
  chunks: Iterable<DeviceServiceUploadChunk>;
} & (
  | { inline: Record<string, string>; upload?: never }
  | { inline?: never; upload: DeviceServiceUploadRef }
);

function requestBytes(body: unknown, deadlineMs: number) {
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs <= 0)
    throw new RangeError("Expected a positive service request deadline in milliseconds");
  // Dial-in uses a 36-byte UUID for the envelope, independent of the transfer ID.
  return Buffer.byteLength(JSON.stringify({ type: "req", id: "0".repeat(36), deadlineMs, body }));
}

function tooLarge(maxFrameBytes: number): never {
  throw new RangeError(
    `The service request exceeds the machine's ${maxFrameBytes}-byte frame limit. Reduce file paths, arguments or environment values.`,
  );
}

/** Preflight a complete request body, including a status or digest-only probe, before sending. */
export function assertDeviceServiceFrame(
  body: unknown,
  maxFrameBytes: number,
  deadlineMs: number,
): void {
  if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes <= 0)
    throw new RangeError("Expected a positive service frame limit in bytes");
  if (requestBytes(body, deadlineMs) > maxFrameBytes) tooLarge(maxFrameBytes);
}

/**
 * Plan a cold start using the validated digest-only body and immutable files that produced
 * its digest. Supply a fresh transfer UUID and an upper bound on all request deadlines.
 * Put inline bytes in spec.files or put the upload reference on the body. Encode large
 * files lazily so only one chunk needs to be held while waiting for acknowledgement.
 */
export function planDeviceServiceUpload(
  body: { spec: { name: string }; filesDigest: string },
  files: Record<string, Uint8Array>,
  id: string,
  maxFrameBytes: number,
  deadlineMs: number,
): DeviceServiceUploadPlan {
  assertDeviceServiceFrame(body, maxFrameBytes, deadlineMs);
  const manifest: [string, number][] = [];
  const parts: Uint8Array[] = [];
  let total = 0;
  let encoded = 0;
  for (const path of Object.keys(files).sort()) {
    const part = files[path];
    if (!(part instanceof Uint8Array)) throw new TypeError("Expected service file bytes");
    parts.push(part);
    manifest.push([path, part.byteLength]);
    total += part.byteLength;
    encoded += 4 * Math.ceil(part.byteLength / 3);
  }
  if (total > DEVICE_SERVICE_FILES_MAX_BYTES)
    throw new RangeError(
      `Service files total ${total} bytes. Reduce the combined file size to ${DEVICE_SERVICE_FILES_MAX_BYTES} bytes or less.`,
    );
  // Base64 characters never need JSON escaping. Count escaped paths with empty values.
  if (encoded <= maxFrameBytes) {
    const empty = Object.fromEntries(manifest.map(([path]) => [path, ""]));
    const control = { ...body, spec: { ...body.spec, files: empty } };
    if (requestBytes(control, deadlineMs) + encoded <= maxFrameBytes) {
      const inline = Object.fromEntries(
        manifest.map(([path]) => [path, Buffer.from(files[path] as Uint8Array).toString("base64")]),
      );
      return { inline, chunks: [] };
    }
  }

  const upload = { id, files: manifest };
  assertDeviceServiceFrame({ ...body, upload }, maxFrameBytes, deadlineMs);
  const header = {
    op: "service.upload" as const,
    id,
    name: body.spec.name,
    filesDigest: body.filesDigest,
    total,
  };
  // The largest offset is one byte before the end. Reserve whole base64 quanta.
  const room = maxFrameBytes - requestBytes({ ...header, offset: total - 1, data: "" }, deadlineMs);
  const capacity = Math.min(2 * 1024 * 1024, 3 * Math.floor(room / 4));
  if (!total || capacity <= 0) tooLarge(maxFrameBytes);
  function* chunks(): Generator<DeviceServiceUploadChunk> {
    const buffer = Buffer.alloc(Math.min(total, capacity));
    let offset = 0;
    let used = 0;
    for (const part of parts) {
      let cursor = 0;
      while (cursor < part.byteLength) {
        const length = Math.min(buffer.length - used, part.byteLength - cursor);
        buffer.set(part.subarray(cursor, cursor + length), used);
        cursor += length;
        used += length;
        if (used === buffer.length || offset + used === total) {
          yield { ...header, offset, data: buffer.toString("base64", 0, used) };
          offset += used;
          used = 0;
        }
      }
    }
  }
  return { upload, chunks: chunks() };
}

/** Check the device's result before sending the next chunk or the final service.ensure. */
export function assertDeviceServiceUploadAck(chunk: DeviceServiceUploadChunk, ack: unknown): void {
  const { id, next } = strictRecord(ack, ["id", "next"], "service upload acknowledgement");
  if (id !== chunk.id || next !== chunk.offset + Buffer.byteLength(chunk.data, "base64"))
    throw new TypeError("The device did not acknowledge the expected service upload range");
}
