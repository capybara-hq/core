import { Duplex } from "node:stream";
import type { MessagePort } from "node:worker_threads";

// Keep RPC framing, binary chunks, cancellation and limits on both hops. Acknowledge
// consumption before completing a write so the RPC writableLength bound also covers
// a stalled worker. The port is private to this membership.
export function workerTransport(port: MessagePort) {
  let pending: (() => void) | undefined;
  const stream = new Duplex({
    read() {},
    write(chunk, _encoding, done) {
      pending = done;
      // Never clone unrelated bytes from the dispatcher's pooled Buffer slab.
      const bytes = new Uint8Array(chunk);
      port.postMessage(bytes, [bytes.buffer]);
    },
    destroy(error, done) {
      port.close();
      done(error);
    },
  });
  port.on("message", (frame: unknown) => {
    if (stream.destroyed) return;
    if (frame === null && pending) {
      const done = pending;
      pending = undefined;
      done();
    } else if (frame instanceof Uint8Array && frame.length) {
      stream.push(Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength));
      port.postMessage(null);
    } else stream.destroy();
  });
  port.on("messageerror", () => stream.destroy());
  port.on("close", () => stream.destroy());
  return stream;
}
