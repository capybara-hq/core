import {
  DEVICE_SERVICE_FILES_MAX_BYTES,
  type DeviceServiceUploadChunk,
  type DeviceServiceUploadRef,
  deviceServiceFilesDigest,
} from "@capybara-hq/plugin-sdk";
import { ServiceSpecError } from "./supervisor.js";

export type UploadRange = Omit<DeviceServiceUploadChunk, "data"> & { data: Uint8Array };

interface Pending {
  name: string;
  digest: string;
  bytes: Uint8Array;
  next: number;
  expiresAt: number;
  timer: NodeJS.Timeout;
}

const TTL_MS = 60_000;
const MAX_UPLOADS = 4;

function invalid(): never {
  throw new ServiceSpecError(
    "Incomplete or mismatched service upload. Start a fresh upload on this connection.",
  );
}

/** Owned by one ready socket. Staging has no access to the service code directory. */
export class ServiceUploads {
  private readonly pending = new Map<string, Pending>();
  private reserved = 0;

  constructor(private readonly lifetime: AbortSignal) {
    lifetime.addEventListener(
      "abort",
      () => {
        for (const id of this.pending.keys()) this.release(id);
      },
      { once: true },
    );
  }

  private release(id: string) {
    const transfer = this.pending.get(id);
    if (!transfer) return;
    this.pending.delete(id);
    clearTimeout(transfer.timer);
    this.reserved -= transfer.bytes.byteLength;
  }

  append({ id, name, filesDigest, total, offset, data }: UploadRange) {
    this.lifetime.throwIfAborted();
    let transfer = this.pending.get(id);
    if (!transfer) {
      if (offset !== 0) invalid();
      if (
        this.pending.size >= MAX_UPLOADS ||
        this.reserved + total > DEVICE_SERVICE_FILES_MAX_BYTES
      )
        throw new ServiceSpecError(
          "Service upload capacity is busy. Wait for outstanding uploads to finish or expire.",
        );
      transfer = {
        name,
        digest: filesDigest,
        bytes: new Uint8Array(total),
        next: 0,
        expiresAt: performance.now() + TTL_MS,
        timer: setTimeout(() => this.release(id), TTL_MS).unref(),
      };
      this.pending.set(id, transfer);
      this.reserved += total;
    }
    if (
      transfer.next !== offset ||
      transfer.name !== name ||
      transfer.digest !== filesDigest ||
      transfer.bytes.byteLength !== total ||
      performance.now() >= transfer.expiresAt
    )
      invalid();
    transfer.bytes.set(data, offset);
    transfer.next += data.byteLength;
    return { id, next: transfer.next };
  }

  take(
    { id, files }: DeviceServiceUploadRef,
    name: string,
    digest: string | undefined,
    entry: string,
  ) {
    this.lifetime.throwIfAborted();
    const transfer = this.pending.get(id);
    if (!transfer) invalid();
    this.release(id);
    if (
      transfer.name !== name ||
      transfer.digest !== digest ||
      transfer.next !== transfer.bytes.byteLength ||
      performance.now() >= transfer.expiresAt
    )
      invalid();
    // Use a fresh map for the digest check. Its slices never leave the device.
    const result: Record<string, Uint8Array> = Object.create(null);
    let offset = 0;
    for (const [path, size] of files) {
      if (size > transfer.next - offset) invalid();
      result[path] = transfer.bytes.subarray(offset, offset + size);
      offset += size;
    }
    if (
      offset !== transfer.next ||
      !Object.hasOwn(result, entry) ||
      deviceServiceFilesDigest(result) !== digest
    )
      invalid();
    return result;
  }
}
