import type { Readable } from "node:stream";
import { IsolatedRpcError, isId } from "../rpc-frame.js";
import { RPC_CREDENTIAL_BYTES, type RpcBudget } from "./types.js";

/** Consume the one startup credential and leave any following bytes on the stream. */
export function readRpcCredential(input: Readable, signal: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const finish = (credential?: Buffer) => {
      input.off("readable", read);
      input.off("end", fail);
      input.off("close", fail);
      input.off("error", fail);
      signal.removeEventListener("abort", fail);
      if (credential) resolve(credential);
      else reject(new IsolatedRpcError("closed"));
    };
    const fail = () => finish();
    const read = () => {
      const chunk: Buffer | null = input.read(RPC_CREDENTIAL_BYTES);
      if (chunk?.length === RPC_CREDENTIAL_BYTES) {
        const credential = Buffer.from(chunk);
        chunk.fill(0);
        finish(credential);
      } else if (chunk) {
        chunk.fill(0);
        fail();
      }
    };
    if (signal.aborted || input.destroyed || input.readableEnded) {
      fail();
      return;
    }
    input.on("readable", read);
    input.once("end", fail);
    input.once("close", fail);
    input.once("error", fail);
    signal.addEventListener("abort", fail, { once: true });
  });
}

/** Bound the number and size of frames admitted over time. */
export function createRpcBudget({
  framesPerSecond = 512,
  bytesPerSecond = 4 * 1024 * 1024,
  now = () => performance.now(),
}: {
  framesPerSecond?: number;
  bytesPerSecond?: number;
  now?: () => number;
} = {}): RpcBudget {
  if (!isId(framesPerSecond) || !isId(bytesPerSecond)) throw new IsolatedRpcError("invalid");
  let frames = framesPerSecond;
  let bytes = bytesPerSecond;
  let updated = now();
  return {
    retryAfter(size) {
      if (size > bytesPerSecond) return Infinity;
      return Math.max(
        1,
        Math.ceil(
          Math.max((1 - frames) / framesPerSecond, (size - bytes) / bytesPerSecond) * 1_000,
        ),
      );
    },
    take(size) {
      const current = now();
      const elapsed = Math.max(0, current - updated) / 1_000;
      frames = Math.min(framesPerSecond, frames + elapsed * framesPerSecond);
      bytes = Math.min(bytesPerSecond, bytes + elapsed * bytesPerSecond);
      updated = current;
      if (frames < 1 || bytes < size) return false;
      frames--;
      bytes -= size;
      return true;
    },
  };
}
