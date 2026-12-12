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
  DEVICE_SERVICE_EVENT_MAX_BODY,
  DEVICE_SERVICE_EVENT_SOCKET_ENV,
  encodeServiceVerifiedFrame,
  HOST_SERVICE_VERIFY_LIMITS,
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
 * Starts a fake event socket for `service` (`<extension>.<service>`), behaving as the machine does:
 * `answer` gives the verdict for each verified approval (default:
 * `{ valid: false, reason: "unknown_key" }`); past {@link HOST_SERVICE_VERIFY_LIMITS}
 * `verifiesPerSecond` in a second the answer is `rate_limited`; a verify request whose approval
 * cannot be read is answered `malformed` under its id; a frame past the size cap, or neither an
 * event nor a verify request, ends its connection. Five consecutive windows over the rate
 * close the offending connection.
 */
export async function fakeHostVerifySocket(
  o: {
    service?: string;
    /** The clock of the verify rate (default `Date.now`). */
    now?: () => number;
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
  let window: { since: number; count: number } | undefined;
  const server = createServer((conn) => {
    const send = verifiedWriter(conn);
    let lastOver: number | undefined;
    let streak = 0;
    // The service shares a budget across connections. Only the abusive connection closes.
    function allowed() {
      const now = (o.now ?? Date.now)();
      if (!window || now - window.since >= 1000) window = { since: now, count: 0 };
      if (++window.count <= HOST_SERVICE_VERIFY_LIMITS.verifiesPerSecond) return true;
      if (lastOver !== window.since) {
        streak = lastOver !== undefined && window.since - lastOver < 2000 ? streak + 1 : 1;
        lastOver = window.since;
        if (streak >= 5) conn.destroy();
      }
      return false;
    }
    function reply(id: string, result: ServiceVerifyResult | Promise<ServiceVerifyResult>) {
      void Promise.resolve(result)
        .then((r) => send(encodeServiceVerifiedFrame({ op: "verified", id, result: r })))
        .catch(() =>
          send(
            encodeServiceVerifiedFrame({
              op: "verified",
              id,
              result: { valid: false, reason: "malformed" },
            }),
          ),
        );
    }
    conns.add(conn);
    conn.on("close", () => conns.delete(conn));
    conn.on("error", () => {});
    let buf = Buffer.alloc(0);
    conn.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (!conn.destroyed && buf.byteLength >= 4) {
        const total = 4 + buf.readUInt32BE(0);
        if (total > MAX_FRAME_BYTES) {
          conn.destroy();
          return;
        }
        if (buf.byteLength < total) break;
        const raw = new Uint8Array(buf.subarray(0, total));
        const frame = parseServiceFrameFromService(raw);
        buf = buf.subarray(total);
        if (!frame) {
          const id = verifyRequestId(raw);
          if (id === undefined) {
            conn.destroy();
            return;
          }
          reply(id, {
            valid: false,
            reason: allowed() ? "malformed" : "rate_limited",
          });
          continue;
        }
        if (!("op" in frame)) {
          events.push(frame);
          continue;
        }
        verifies.push(frame);
        reply(
          frame.id,
          allowed()
            ? Promise.resolve().then(() => answer(frame.approval, service))
            : { valid: false, reason: "rate_limited" },
        );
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

/** The largest frame the machine reads on the event socket (an event body in base64 and JSON). */
const MAX_FRAME_BYTES = 4 + Math.ceil(DEVICE_SERVICE_EVENT_MAX_BODY / 3) * 4 + 1024;

/** The id of a verify request whose approval cannot be read, so it is answered `malformed`. */
function verifyRequestId(frame: Uint8Array): string | undefined {
  try {
    const msg = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(frame.subarray(4)));
    if (typeof msg !== "object" || msg === null || Array.isArray(msg)) return undefined;
    const { op, id } = msg as { op?: unknown; id?: unknown };
    return op === "verify" && typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id)
      ? id
      : undefined;
  } catch {
    return undefined;
  }
}

/** Already decoded requests may finish while reads are paused. Only drain restarts writes. */
function verifiedWriter(conn: Socket) {
  const pending: Uint8Array[] = [];
  let blocked = false;
  function flush() {
    while (!conn.destroyed && pending.length) {
      const frame = pending.shift();
      if (frame && !conn.write(frame)) {
        blocked = true;
        conn.pause();
        conn.once("drain", () => {
          blocked = false;
          flush();
          if (!blocked && !conn.destroyed) conn.resume();
        });
        return;
      }
    }
  }
  return (frame: Uint8Array) => {
    if (conn.destroyed) return;
    pending.push(frame);
    if (!blocked) flush();
  };
}
