/**
 * The machine's side of a host service's event socket for plugin tests (device model
 * simplification §6.10): a unix socket at `path` (give the service
 * `CAPYBARA_SERVICE_EVENT_SOCKET`, {@link FakeHostVerifySocket.env}) that records the service's
 * events and answers each `verify` request with the verdict `answer` gives, as `capybara-device`
 * does after its signature checks. The default answer refuses (`unknown_key`): a test states which
 * statements are valid.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEVICE_SERVICE_EVENT_SOCKET_ENV,
  encodeServiceVerifiedFrame,
  parseServiceFrameFromService,
  type ServiceEventFrame,
  type ServiceVerifyFrame,
  type ServiceVerifyResult,
  type SignedApproval,
} from "@capybara-hq/plugin-sdk";

/** A running fake event socket. */
export interface FakeHostVerifySocket {
  /** The socket's path. */
  readonly path: string;
  /** The environment to start the service with (`CAPYBARA_SERVICE_EVENT_SOCKET`). */
  readonly env: Record<string, string>;
  /** The verification requests received, in order. */
  readonly verifies: ServiceVerifyFrame[];
  /** The events received, in order. */
  readonly events: ServiceEventFrame[];
  /** Stops listening, ends every connection and removes the socket's directory. */
  close(): Promise<void>;
}

/**
 * Starts a fake event socket for `service` (`<extension>.<service>`). `answer` gives the verdict
 * for each verified approval (default: `{ valid: false, reason: "unknown_key" }`); a frame that is
 * neither an event nor a verify request ends its connection, as the machine does.
 */
export async function fakeHostVerifySocket(
  o: {
    service?: string;
    answer?: (
      approval: SignedApproval,
      service: string,
    ) => ServiceVerifyResult | Promise<ServiceVerifyResult>;
  } = {},
): Promise<FakeHostVerifySocket> {
  const service = o.service ?? "ext.service";
  const dir = await mkdtemp(join(tmpdir(), "cap-fake-verify-"));
  const path = join(dir, "e");
  const verifies: ServiceVerifyFrame[] = [];
  const events: ServiceEventFrame[] = [];
  const conns = new Set<Socket>();
  const answer = o.answer ?? ((): ServiceVerifyResult => ({ valid: false, reason: "unknown_key" }));
  const server = createServer((conn) => {
    conns.add(conn);
    conn.on("close", () => conns.delete(conn));
    conn.on("error", () => {});
    let buf = Buffer.alloc(0);
    conn.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.byteLength >= 4) {
        const total = 4 + buf.readUInt32BE(0);
        if (buf.byteLength < total) break;
        const frame = parseServiceFrameFromService(new Uint8Array(buf.subarray(0, total)));
        buf = buf.subarray(total);
        if (!frame) {
          conn.destroy();
          return;
        }
        if (!("op" in frame)) {
          events.push(frame);
          continue;
        }
        verifies.push(frame);
        void Promise.resolve(answer(frame.approval, service)).then((result) => {
          if (!conn.destroyed)
            conn.write(encodeServiceVerifiedFrame({ op: "verified", id: frame.id, result }));
        });
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => resolve());
  });
  return {
    path,
    env: { [DEVICE_SERVICE_EVENT_SOCKET_ENV]: path },
    verifies,
    events,
    async close() {
      for (const c of conns) c.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    },
  };
}
