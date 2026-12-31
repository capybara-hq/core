import { isDeepStrictEqual } from "node:util";
import {
  encodeLocalSessionReadRequestFrame,
  type LocalSessionReadReady,
  type LocalSessionReadReply,
  type LocalSessionReadRequest,
  matchesLocalSessionReadReply,
  parseLocalSessionReadReady,
  parseLocalSessionReadRequest,
} from "@capybara-hq/plugin-sdk";

type Reply = Exclude<LocalSessionReadReply, LocalSessionReadReady>;
type Answer = Reply | undefined;
type Options = {
  ready: LocalSessionReadReady;
  maxBytes: number;
  /** A trusted upper bound for forwarding, including serialization. */
  transitMs: number;
  /** Synchronous live authority check for this exact supervised launch and socket. */
  current(): boolean;
  /** Accept a single frame immediately or return false. Never queue a write. */
  write(bytes: Uint8Array): boolean;
  /** Disconnect only the private read channel. */
  retire(): void;
};
type Slot = {
  request: LocalSessionReadRequest;
  owner: AbortSignal;
  deadline: number;
  wall: number;
  started: number;
  revision?: string;
  settle?: ((reply: Answer) => void) | undefined;
  timer?: ReturnType<typeof setTimeout>;
  listeners: (() => void)[];
};

const lifetime = 5000;
function owns(ready: LocalSessionReadReady, value: LocalSessionReadRequest) {
  return (
    ready.launchId === value.launchId &&
    ready.placementId === value.placementId &&
    ready.readConnectionId === value.readConnectionId &&
    ready.digest === value.digest
  );
}

function remaining(slot: Slot) {
  const wall = Date.now();
  if (wall < slot.started) return 0;
  return Math.floor(Math.min(slot.deadline - performance.now(), slot.wall - wall));
}

/**
 * One private channel per connection. Upstream must supply fresh UUIDs, charge
 * time already spent and verify authority again before forwarding a result.
 * Keep the original scope but no observation between a read and its final check.
 */
export class SessionReadExchange {
  private readonly binding: LocalSessionReadReady | undefined;
  private readonly waiting = new Set<string>();
  private readonly slots = new Map<string, Slot>();
  // Bound both read admission and stale traffic. Keep a retired ID for a
  // full request lifetime after release, even when the read itself timed out.
  private readonly recent = new Map<string, { until: number; discarded: boolean }>();
  private phase: "new" | "opening" | "ready" | "closed" = "new";
  private handshake?: ReturnType<typeof setTimeout>;
  private until = 0;
  private writing = false;

  constructor(private readonly options: Options) {
    this.binding = parseLocalSessionReadReady(options.ready);
  }

  get ready() {
    return this.phase === "ready" && this.live();
  }

  start() {
    if (this.phase !== "new") return false;
    const { transitMs } = this.options;
    if (
      !this.binding ||
      !Number.isSafeInteger(transitMs) ||
      transitMs <= 0 ||
      transitMs >= lifetime
    )
      return this.close();
    this.phase = "opening";
    this.until = performance.now() + lifetime;
    this.handshake = setTimeout(() => this.close(), lifetime);
    const bytes = encodeLocalSessionReadRequestFrame(this.binding, this.options.maxBytes);
    if (!bytes || !this.live() || performance.now() >= this.until) return this.close();
    return this.write(bytes);
  }

  private live(): boolean {
    if (this.phase === "closed") return false;
    try {
      if (this.options.current() === true) return !this.closed();
    } catch {
      // Loss of the authority source invalidates this channel.
    }
    return this.close();
  }

  private closed() {
    return this.phase === "closed";
  }

  private dispatch(slot: Slot, signal: AbortSignal) {
    if (!this.ready || signal.aborted || slot.owner.aborted) return this.release(slot);
    const remainingMs = remaining(slot) - this.options.transitMs;
    if (!(remainingMs > 0)) return this.release(slot);
    const bytes = encodeLocalSessionReadRequestFrame(
      { ...slot.request, remainingMs },
      this.options.maxBytes,
    );
    if (!bytes || remaining(slot) <= remainingMs) return this.release(slot);
    this.waiting.add(slot.request.requestId);
    this.write(bytes);
  }

  private write(bytes: Uint8Array) {
    if (this.writing) return this.close();
    this.writing = true;
    try {
      if (this.options.write(bytes) === true && this.live()) return true;
    } catch {
      // Never relay transport diagnostics.
    } finally {
      this.writing = false;
    }
    return this.close();
  }

  /** Framing belongs to the child socket, which can outlive this connection. */
  get accepting() {
    return this.phase !== "new" && this.phase !== "closed" && !this.writing;
  }

  /** Only called synchronously with a strict SessionReadStream frame. */
  accept(reply: LocalSessionReadReply) {
    if (!this.accepting || !this.receive(reply)) return this.close();
    return true;
  }

  private receive(reply: LocalSessionReadReply) {
    if (!this.live()) return false;
    if (reply.kind === "ready") {
      if (
        this.phase !== "opening" ||
        performance.now() >= this.until ||
        !isDeepStrictEqual(this.binding, reply)
      )
        return false;
      clearTimeout(this.handshake);
      this.phase = "ready";
      return true;
    }
    if (this.phase !== "ready") return false;
    this.waiting.delete(reply.requestId);
    const slot = this.slots.get(reply.requestId);
    if (!slot) return this.discard(reply.requestId);
    if (!slot.settle || !matchesLocalSessionReadReply(slot.request, reply)) return false;
    if (remaining(slot) <= 0) {
      this.release(slot);
      return true;
    }
    if (reply.kind === "result" && reply.revision !== null) {
      slot.revision = reply.revision;
      slot.settle(reply);
      slot.settle = undefined;
    } else this.release(slot, reply);
    return true;
  }

  private discard(id: string) {
    const entry = this.recent.get(id);
    if (!entry || entry.discarded) return false;
    entry.discarded = true;
    return true;
  }

  private release(slot: Slot, reply?: Reply) {
    const id = slot.request.requestId;
    if (this.slots.get(id) !== slot) return;
    this.slots.delete(id);
    this.recent.set(id, { until: performance.now() + lifetime, discarded: false });
    clearTimeout(slot.timer);
    for (const remove of slot.listeners) remove();
    slot.settle?.(reply);
  }

  private reserve(
    r: LocalSessionReadRequest,
    now: number,
    wall: number,
    owner: AbortSignal,
  ): Slot | undefined {
    if (r.kind === "check") {
      const slot = this.slots.get(r.requestId);
      if (!slot || slot.settle || slot.revision !== r.revision) return;
      const expected = {
        ...slot.request,
        kind: "check",
        revision: slot.revision,
        remainingMs: r.remainingMs,
      };
      if (!isDeepStrictEqual(r, expected)) return;
      slot.request = r;
      slot.deadline = Math.min(slot.deadline, now + r.remainingMs);
      slot.wall = Math.min(slot.wall, wall + r.remainingMs);
      return slot;
    }
    if (owner.aborted || this.slots.size >= 4 || this.slots.has(r.requestId)) return;
    for (const slot of this.slots.values()) if (slot.request.treeId === r.treeId) return;
    for (const [id, entry] of this.recent) {
      if (entry.until > now) continue;
      this.recent.delete(id);
      this.waiting.delete(id);
    }
    if (this.recent.size >= 64 || this.recent.has(r.requestId)) return;
    this.recent.set(r.requestId, { until: Infinity, discarded: false });
    const slot = {
      request: r,
      owner,
      started: wall,
      deadline: now + Math.min(r.remainingMs, r.expiresAt - wall),
      wall: Math.min(r.expiresAt, wall + r.remainingMs),
      listeners: [],
    };
    this.slots.set(r.requestId, slot);
    return slot;
  }

  async request(raw: unknown, signal: AbortSignal) {
    const now = performance.now();
    const wall = Date.now();
    const r = parseLocalSessionReadRequest(raw);
    if (!r || !this.binding || !owns(this.binding, r) || !this.ready) return;
    const slot = this.reserve(r, now, wall, signal);
    if (!slot) return;
    const left = remaining(slot);
    if (signal.aborted || !(left > this.options.transitMs)) {
      this.release(slot);
      return;
    }
    const reply = await new Promise<Answer>((resolve) => {
      slot.settle = resolve;
      clearTimeout(slot.timer);
      const cancel = () => this.release(slot);
      slot.timer = setTimeout(cancel, left);
      signal.addEventListener("abort", cancel, { once: true });
      slot.listeners.push(() => signal.removeEventListener("abort", cancel));
      this.dispatch(slot, signal);
    });
    // Publication happens in another microtask. Keep the original slot deadline
    // (including for checks) and launch authority live through that final send.
    const current = () =>
      this.ready && !signal.aborted && !slot.owner.aborted && remaining(slot) > 0;
    if (reply && current()) return { reply, current };
    this.release(slot);
    return;
  }

  /** Releasing a local slot cannot cancel a reply already in flight on fd 5. */
  pendingReplies(): Set<string | null> {
    return this.phase === "opening" ? new Set([null]) : new Set(this.waiting);
  }

  close(): false {
    if (this.phase === "closed") return false;
    this.phase = "closed";
    clearTimeout(this.handshake);

    for (const slot of this.slots.values()) this.release(slot);
    this.recent.clear();
    this.waiting.clear();
    try {
      this.options.retire();
    } catch {
      // The lane is already closed. Never expose a child transport error.
    }
    return false;
  }
}
