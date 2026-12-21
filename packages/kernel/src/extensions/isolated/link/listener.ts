import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { createSecureContext, TLSSocket } from "node:tls";
import { helloSchema, type LinkAuthority } from "./auth.js";
import { linkCertificate } from "./certificate.js";
import { createLane, type LaneLink, type LinkRegistration } from "./streams.js";

interface ListenOptions extends LinkAuthority {
  host: string;
  port: number;
  authMs?: number;
}
const MAX_PENDING = 128;
const MAX_HELLO = 16 * 1024;

export async function listenLink({ host, port, authMs = 5000, ...authority }: ListenOptions) {
  const certificate = linkCertificate();
  const fingerprint = new X509Certificate(certificate.cert).fingerprint256;
  const secureContext = createSecureContext({
    ...certificate,
    minVersion: "TLSv1.3",
    maxVersion: "TLSv1.3",
  });
  const lanes = new Map<string, ReturnType<typeof createLane>>();
  const pending = new Set<TLSSocket>();
  let stopped = false;
  const server = createServer((raw) => {
    if (stopped || pending.size >= MAX_PENDING) return raw.destroy();
    raw.setKeepAlive(true, 10000);
    const socket = new TLSSocket(raw, { isServer: true, secureContext });
    pending.add(socket);
    const controller = new AbortController();
    const deadline = setTimeout(() => {
      controller.abort();
      socket.destroy();
    }, authMs);
    function done() {
      pending.delete(socket);
      clearTimeout(deadline);
    }
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      done();
      controller.abort();
    });
    socket.once("secure", () => {
      const buffer = Buffer.allocUnsafe(MAX_HELLO);
      let used = 0;
      socket.on("readable", function readHello() {
        const chunk: Buffer | null = socket.read();
        if (!chunk) return;
        const end = chunk.indexOf(10);
        if (used + chunk.length > MAX_HELLO || (end >= 0 && end !== chunk.length - 1))
          return socket.destroy();
        used += chunk.copy(buffer, used);
        if (end < 0) return;
        socket.off("readable", readHello);
        void dispatch(buffer.subarray(0, used)).catch(() => socket.destroy());
      });
    });
    async function dispatch(line: Buffer) {
      const hello = helloSchema.parse(JSON.parse(line.toString("utf8")));
      const lane = lanes.get(hello.lane);
      if (!lane || !(await lane.accept(socket, hello, controller.signal))) socket.destroy();
      done();
    }
  });
  server.listen({ host, port });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Missing sandbox link address");
  function register(options: LinkRegistration): LaneLink {
    const id = options.lane;
    if (stopped || lanes.has(id)) throw Error("Sandbox link unavailable");
    const lane = createLane(authority, options, () => lanes.delete(id));
    lanes.set(id, lane);
    return { ready: lane.ready, exited: lane.exited, destroy: lane.destroy };
  }
  let closing: Promise<void> | undefined;
  function close() {
    if (!closing) {
      stopped = true;
      for (const lane of lanes.values()) lane.destroy();
      for (const socket of pending) socket.destroy();
      closing = new Promise<void>((resolve) => server.close(() => resolve()));
    }
    return closing;
  }
  return { port: address.port, fingerprint, register, close };
}
