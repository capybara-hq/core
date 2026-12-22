import { once } from "node:events";
import type { Socket } from "node:net";

export const knownKey = "revoke/partial.bin";
export const pendingKey = "revoke/pending.bin";
export const healthyKey = "controls/healthy.bin";
export const lostKey = "controls/lost.bin";

export function isTarget(url: URL) {
  return [knownKey, pendingKey].some((key) => url.pathname.endsWith(`/${key}`));
}

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((release) => {
    resolve = release;
  });
  return { promise, resolve };
}

type Reply = "known" | "pending" | "lost";
type AbortTrace = {
  deletes: number;
  matched?: boolean;
  sameSocket?: boolean;
  responses: number;
  status?: number;
  forwarded: number;
};
function trace(): AbortTrace {
  return { deletes: 0, responses: 0, forwarded: 0 };
}

// Only the gateway sees the opaque IDs and actual downstream socket objects.
export class MultipartGates {
  // Opt in only for the isolated held-reply control. Use one gateway
  // clock from before revoke, conservatively earlier than owner cancel.
  private window?: {
    socket: Socket;
    start: number;
    response?: number;
    close?: number;
    release?: number;
  };
  beginHeldWindow() {
    const socket = this.known && this.creates.get(this.known)?.socket;
    if (!socket || socket.destroyed || this.window) throw Error("Missing known connection");
    this.window = { socket, start: performance.now() };
    const w = this.window;
    socket.once("close", () => {
      if (w.response !== undefined && w.release === undefined && this.blocked.has("known"))
        w.close = performance.now() - w.start;
    });
  }
  heldOrder() {
    const w = this.window;
    if (
      !w ||
      w.response === undefined ||
      w.close === undefined ||
      w.release === undefined ||
      !(0 <= w.response && w.response < 5000 && w.response <= w.close && w.close <= w.release)
    )
      return;
    return { responseMs: w.response, closeMs: w.close, releaseMs: w.release };
  }
  private readonly creates = new Map<string, { socket: Socket; id: string }>();
  private readonly traces = { known: trace(), pending: trace(), lost: trace() };
  private label(url: URL): Reply | undefined {
    if (url.pathname === this.known) return "known";
    if (url.pathname === this.pending) return "pending";
    if (url.pathname.endsWith(`/${lostKey}`)) return "lost";
  }
  observed(label: Reply) {
    return this.traces[label];
  }
  forwarded(url: URL) {
    const label = this.label(url);
    if (label) this.traces[label].forwarded++;
  }
  private readonly delivery = gate();
  private readonly replies = { known: gate(), pending: gate() };
  private readonly blocked = new Set<"known" | "pending">();
  private known?: string;
  private pending?: string;
  private watching = false;
  // The loopback listener has one address and port. A live peer port identifies
  // the raw TCP connection until TLS wraps it. HTTP pairing uses socket identity.
  private readonly opening = new Map<number, Socket>();
  private readonly peers = new WeakSet<Socket>();
  private readonly classified = new WeakSet<Socket>();
  private accepted = 0;
  private unrelated = 0;
  pendingHeld = false;
  get heldReplies() {
    return this.blocked.size;
  }
  invalid = false;
  lostDeletes = 0;
  arm(known: string, pending: string) {
    this.known = known;
    this.pending = pending;
  }
  watchConnections() {
    this.watching = true;
  }
  accept(socket: Socket) {
    if (!this.watching) return;
    this.accepted++;
    const port = socket.remotePort;
    if (port === undefined) return;
    this.opening.set(port, socket);
    socket.once("close", () => {
      if (this.opening.get(port) === socket) this.opening.delete(port);
    });
  }
  secure(socket: Socket) {
    if (socket.remotePort !== undefined && this.opening.delete(socket.remotePort))
      this.peers.add(socket);
  }
  get newConnections() {
    return this.accepted - this.unrelated;
  }
  request(socket: Socket, method: string | undefined, url: URL) {
    if (!this.known) return;
    const label = this.label(url);
    if (method === "DELETE" && label) {
      const event = this.traces[label];
      event.deletes++;
      const create = this.creates.get(url.pathname);
      if (create && event.deletes === 1) {
        const ids = url.searchParams.getAll("uploadId");
        event.matched = ids.length === 1 && ids[0] === create.id;
        event.sameSocket = socket === create.socket;
      }
    }
    const abort = method === "DELETE" && url.searchParams.has("uploadId");
    if (abort && url.pathname === this.pending && this.pendingHeld) this.invalid = true;
    if (method === "DELETE" && url.pathname.endsWith(`/${lostKey}`)) this.lostDeletes++;
    if (this.peers.has(socket) && !this.classified.has(socket)) {
      this.classified.add(socket);
      // Failed connections without a request stay counted.
      if (!abort && !this.creates.has(url.pathname)) this.unrelated++;
    }
    if (this.watching && this.creates.has(url.pathname) && !abort) this.invalid = true;
  }
  controls(url: URL) {
    return (
      this.known !== undefined &&
      (isTarget(url) ||
        url.pathname.endsWith(`/${lostKey}`) ||
        url.pathname.endsWith(`/${healthyKey}`))
    );
  }
  async created(url: URL, socket: Socket, id: string | undefined) {
    if (!this.controls(url)) return;
    if (
      !id ||
      this.creates.has(url.pathname) ||
      [...this.creates.values()].some((c) => c.socket === socket)
    ) {
      this.invalid = true;
      return;
    }
    this.creates.set(url.pathname, { socket, id });
    if (url.pathname === this.pending) {
      this.pendingHeld = true;
      await this.delivery.promise;
      this.pendingHeld = false;
    }
  }
  matched(path: string, id: string | undefined) {
    return !!id && this.creates.get(path)?.id === id;
  }
  live(path: string) {
    const entry = this.creates.get(path);
    return !!entry && !entry.socket.destroyed;
  }
  async disconnect(path: string) {
    const socket = this.creates.get(path)?.socket;
    if (!socket || socket.destroyed) throw new Error("Expected a live Create connection");
    const closed = once(socket, "close");
    socket.destroy();
    await closed;
  }
  async holdReply(url: URL, status: number) {
    const label = this.label(url);
    if (!label) return;
    const event = this.traces[label];
    event.responses++;
    if (event.responses === 1) event.status = status;
    if (label === "lost") return;
    if (this.blocked.has(label)) this.invalid = true;
    this.blocked.add(label);
    const w = this.window;
    if (
      w &&
      label === "known" &&
      status === 204 &&
      event.responses === 1 &&
      event.deletes === 1 &&
      event.sameSocket &&
      event.matched &&
      w.release === undefined &&
      !w.socket.destroyed &&
      !w.socket.readableEnded &&
      w.socket.readable &&
      w.socket.writable
    )
      w.response = performance.now() - w.start;
    await this.replies[label].promise;
    this.blocked.delete(label);
  }
  waiting(label: "known" | "pending") {
    return this.blocked.has(label);
  }
  deliverId() {
    this.delivery.resolve();
  }
  acknowledge(label: "known" | "pending") {
    if (label === "known" && this.window)
      this.window.release ??= performance.now() - this.window.start;
    this.replies[label].resolve();
  }
  releaseAll() {
    this.deliverId();
    this.acknowledge("known");
    this.acknowledge("pending");
  }
}
