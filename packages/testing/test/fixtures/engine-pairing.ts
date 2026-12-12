import { EventEmitter, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Engine = "a" | "b";
type Endpoint = Engine | "relay";
type Script = { raw?: string; end?: boolean; delay?: number };
type Trace = {
  at: Endpoint;
  serial: number;
  time: number;
  kind: "accept" | "close" | "probe" | "business" | "forward" | "upgrade" | "reply";
  path?: string;
  target?: Engine;
};
type Route = (request: { connection: number; serial: number; path: string }) => Engine;

const switching = "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n";

// Only the fixture's sequential HTTP/1.1 requests with a fixed-length body.
// Never parse or normalize reply bytes: malformed replies are test inputs.
function requests(
  socket: Socket,
  dispatch: (path: string, frame: Buffer, upgrade: boolean) => void,
  tunnel: (chunk: Buffer) => void,
) {
  let pending: Buffer = Buffer.alloc(0);
  let upgraded = false;
  socket.on("data", (chunk: Buffer) => {
    if (upgraded) return tunnel(chunk);
    pending = Buffer.concat([pending, chunk]);
    while (pending.length) {
      const split = pending.indexOf("\r\n\r\n");
      if (split < 0) return;
      const header = pending.toString("latin1", 0, split);
      const path = header.split(" ")[1];
      if (!path || /^transfer-encoding:/im.test(header)) {
        socket.destroy();
        return;
      }
      const size = split + 4 + Number(/^content-length: *(\d+)$/im.exec(header)?.[1] ?? 0);
      if (pending.length < size) return;
      upgraded = /^upgrade: *tcp$/im.test(header);
      dispatch(path, pending.subarray(0, size), upgraded);
      pending = pending.subarray(size);
      if (upgraded) {
        if (pending.length) tunnel(pending);
        pending = Buffer.alloc(0);
        return;
      }
    }
  });
}

export async function pairingSockets() {
  const root = await mkdtemp(join(tmpdir(), "pair-"));
  const paths = Object.freeze({ a: join(root, "a"), b: join(root, "b"), relay: join(root, "r") });
  const servers: Server[] = [];
  const live = new Set<Socket>();
  const accepted = new Map<number, { at: Endpoint; socket: Socket }>();
  const paused = new Set<Endpoint>();
  const events: Trace[] = [];
  // Count ingress before parsing, including incomplete requests and tunnel bytes.
  const received = { relay: 0, a: 0, b: 0 };
  const probeBytes = { relay: 0, a: 0, b: 0 };
  const changes = new EventEmitter();
  const scripts: Record<Engine, Script[]> = { a: [], b: [] };
  let serial = 0;
  let connections = 0;
  let closing: Promise<void> | undefined;

  function track(socket: Socket) {
    live.add(socket);
    socket.once("close", () => live.delete(socket));
    socket.on("error", () => socket.destroy());
    return socket;
  }

  async function shutdown() {
    const stopped = servers
      .filter((s) => s.listening)
      .map((s) => new Promise<void>((resolve) => s.close(() => resolve())));
    const drained = Array.from(
      live,
      (s) =>
        new Promise<void>((resolve) => {
          s.once("close", () => resolve());
          s.destroy();
        }),
    );
    await Promise.all([...stopped, ...drained]);
    await rm(root, { recursive: true, force: true });
  }

  const lab = {
    paths,
    scripts,
    events,
    received,
    probeBytes,
    route: (() => "a") as Route,
    get openSockets() {
      return live.size;
    },
    close: () => (closing ??= shutdown()),
    pause(at: Endpoint) {
      paused.add(at);
      for (const entry of accepted.values()) if (entry.at === at) entry.socket.pause();
    },
    resume(at: Endpoint) {
      paused.delete(at);
      for (const entry of accepted.values()) if (entry.at === at) entry.socket.resume();
    },
    drop(id: number) {
      const entry = accepted.get(id);
      if (!entry) throw new Error("No live socket for serial");
      entry.socket.destroy();
    },
    async waitFor(match: (event: Trace) => boolean) {
      for (;;) {
        const found = events.find(match);
        if (found) return found;
        await once(changes, "event");
      }
    },
  };

  function accept(at: Endpoint, socket: Socket) {
    const id = ++serial;
    const connection = at === "relay" ? ++connections : 0;
    track(socket);
    accepted.set(id, { at, socket });
    if (paused.has(at)) socket.pause();
    function record(kind: Trace["kind"], path?: string, target?: Engine) {
      events.push({
        at,
        serial: id,
        kind,
        time: Date.now(),
        ...(path && { path }),
        ...(target && { target }),
      });
      changes.emit("event");
    }
    record("accept");
    let backend: Socket | undefined;
    let target: Engine | undefined;
    socket.once("close", () => {
      accepted.delete(id);
      backend?.destroy();
      record("close");
    });

    // The first tunnel bytes can share the HTTP request's final read.
    const early: Buffer[] = [];
    let streaming = false;
    socket.on("data", (chunk: Buffer) => {
      received[at] += chunk.length;
    });
    requests(
      socket,
      (path, frame, upgrade) => {
        const route = path.replace(/^\/v\d+\.\d+\//, "/");
        const probe =
          frame.subarray(0, 4).toString() === "GET " && (route === "/info" || route === "/_ping");
        if (probe) probeBytes[at] += frame.length;
        record(probe ? "probe" : "business", path);
        if (upgrade) record("upgrade", path);
        if (at === "relay") {
          const next = lab.route({ connection, serial: id, path });
          if (!backend || next !== target) {
            backend?.unpipe(socket);
            backend?.destroy();
            target = next;
            const upstream = track(createConnection(paths[next]));
            backend = upstream;
            upstream.pipe(socket);
            upstream.once("close", () => {
              if (backend === upstream && !socket.writableEnded) socket.destroy();
            });
          }
          backend.write(frame);
          record("forward", path, target);
          return;
        }

        const script = scripts[at].shift();
        const body =
          route === "/_ping"
            ? "OK"
            : route === "/info"
              ? JSON.stringify({ ID: `canary-${at}` })
              : route === "/version"
                ? JSON.stringify({ Version: "fixture" })
                : "{}";
        const type = route === "/_ping" ? "" : "Content-Type: application/json\r\n";
        const reply =
          script?.raw ??
          (upgrade
            ? switching
            : `HTTP/1.1 200 OK\r\n${type}Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
        function send() {
          if (socket.destroyed) return;
          record("reply", path);
          if (script?.end) socket.end(reply);
          else {
            socket.write(reply);
            if (upgrade && reply.startsWith(switching)) {
              streaming = true;
              for (const data of early) socket.write(data);
              early.length = 0;
              if (!paused.has(at)) socket.resume();
            }
          }
        }
        if (script?.delay) {
          if (upgrade) socket.pause();
          const timer = setTimeout(() => {
            socket.off("close", cancel);
            send();
          }, script.delay);
          const cancel = () => clearTimeout(timer);
          socket.once("close", cancel);
        } else send();
      },
      (chunk) => {
        if (at === "relay") backend?.write(chunk);
        else if (streaming) socket.write(chunk);
        else early.push(chunk);
      },
    );
  }

  try {
    for (const at of ["a", "b", "relay"] as const) {
      const server = createServer((socket) => accept(at, socket));
      servers.push(server);
      server.listen(paths[at]);
      await once(server, "listening");
    }
    return lab;
  } catch (error) {
    await lab.close();
    throw error;
  }
}
