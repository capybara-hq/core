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

// Only the gateway sees the opaque IDs and actual downstream socket objects.
export class MultipartGates {
  private readonly creates = new Map<string, { socket: Socket; id: string }>();
  private readonly delivery = gate();
  private readonly replies = gate();
  private known?: string;
  private pending?: string;
  private watching = false;
  private readonly peers = new WeakSet<Socket>();
  private readonly classified = new WeakSet<Socket>();
  private accepted = 0;
  private unrelated = 0;
  pendingHeld = false;
  heldReplies = 0;
  invalid = false;
  lostDeletes = 0;
  arm(known: string, pending: string) {
    this.known = known;
    this.pending = pending;
  }
  watchConnections() {
    this.watching = true;
  }
  accept() {
    if (this.watching) this.accepted++;
  }
  secure(socket: Socket) {
    if (this.watching) this.peers.add(socket);
  }
  get newConnections() {
    return this.accepted - this.unrelated;
  }
  request(socket: Socket, method: string | undefined, url: URL) {
    if (!this.known) return;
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
  async holdReply(url: URL) {
    if (url.pathname !== this.known && url.pathname !== this.pending) return;
    this.heldReplies++;
    await this.replies.promise;
    this.heldReplies--;
  }
  deliverId() {
    this.delivery.resolve();
  }
  acknowledge() {
    this.replies.resolve();
  }
}
