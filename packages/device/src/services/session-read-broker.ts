import { randomUUID } from "node:crypto";
import {
  LOCAL_SESSION_READ_MAX_FRAME_BYTES as cap,
  type LocalSessionReadReady,
  type LocalSessionReadReply,
} from "@capybara-hq/plugin-sdk";
import { SessionReadExchange } from "./session-read-exchange.js";
import { SessionReadStream } from "./session-read-stream.js";
import type { LocalSessionReadSink } from "./supervised-read.js";

type Service = Parameters<LocalSessionReadSink["attachService"]>[0];
type Transport = {
  signal: AbortSignal;
  maxBytes: number;
  transitMs: number;
  /** Must verify this authenticated connection, enrollment and dispatch readiness. */
  current(): boolean;
  register(ready: LocalSessionReadReady): boolean;
};
type Binding = {
  transport: Transport;
  ready: LocalSessionReadReady;
  exchange: SessionReadExchange;
  registered: boolean;
};

/** Keep a single decoder across reconnects, even halfway through a stale frame. */
class Child {
  private binding: Binding | undefined;
  private readonly stream: SessionReadStream;
  private readonly retired = new Map<
    string,
    { pending: Set<string | null>; limit: number; until: number }
  >();
  private ended = false;

  constructor(readonly service: Service) {
    this.stream = new SessionReadStream(
      () => this.frameLimit(),
      (reply, size) => this.receive(reply, size),
    );
    const { socket } = service;
    socket.once("end", this.close);
    socket.once("error", this.close);
    socket.once("close", this.close);
    socket.on("data", this.data);
  }

  // The connection ID is inside the frame. Account for outstanding old
  // replies before allocation, then enforce each connection's own cap.
  private frameLimit() {
    let limit = this.binding?.transport.maxBytes ?? 0;
    for (const old of this.retired.values()) {
      if (old.until > performance.now()) limit = Math.max(limit, old.limit);
    }
    return Math.min(limit, cap);
  }

  private data = (bytes: Uint8Array) => {
    if ((this.binding && !this.binding.exchange.accepting) || !this.stream.push(bytes))
      this.close();
  };

  private receive(reply: LocalSessionReadReply, size: number) {
    const b = this.binding;
    if (reply.launchId !== this.service.launchId || reply.placementId !== this.service.placementId)
      return false;
    if (this.retired.has(reply.readConnectionId)) return this.consumeRetired(reply, size);
    if (!b || size > b.transport.maxBytes) return false;
    // A live authority check may synchronously abort just this transport.
    // Consume only a reply actually owed by the detached binding.
    if (!b.exchange.accept(reply)) return this.binding !== b && this.consumeRetired(reply, size);
    return reply.kind !== "ready" || this.register(b);
  }

  private register(b: Binding) {
    if (!b.exchange.ready) return this.binding !== b;
    let sent = false;
    try {
      sent = b.transport.register({ ...b.ready });
    } catch {
      sent = false;
    }
    if (this.binding !== b) return true;
    if (!sent) return false;
    if (!b.exchange.ready) return this.binding !== b;
    b.registered = true;
    return true;
  }

  private consumeRetired(reply: LocalSessionReadReply, size: number) {
    const old = this.retired.get(reply.readConnectionId);
    const id = reply.kind === "ready" ? null : reply.requestId;
    if (!old || size > old.limit || !old.pending.delete(id)) return false;
    if (!old.pending.size) this.retired.delete(reply.readConnectionId);
    return "stale" as const;
  }

  bind(transport: Transport) {
    if (this.ended || this.binding) return;
    const { socket, digest, placementId, launchId } = this.service;
    const ready: LocalSessionReadReady = {
      kind: "ready",
      placementId,
      launchId,
      digest,
      readConnectionId: randomUUID(),
    };
    const exchange = new SessionReadExchange({
      ready,
      maxBytes: transport.maxBytes,
      transitMs: transport.transitMs,
      current: () =>
        this.binding?.transport === transport &&
        !this.ended &&
        !socket.destroyed &&
        this.service.isCurrent() &&
        !transport.signal.aborted &&
        transport.current(),
      write: (bytes) =>
        !socket.writableNeedDrain &&
        socket.writable &&
        socket.writableLength === 0 &&
        socket.write(bytes),
      retire: () => {
        if (this.binding?.exchange === exchange) this.close();
      },
    });
    this.binding = { transport, ready, exchange, registered: false };
    exchange.start();
  }

  request(transport: Transport, raw: unknown, signal: AbortSignal) {
    const b = this.binding;
    if (!b?.registered || b.transport !== transport) return;
    // No additional await or authority I/O after the exchange checks its deadline.
    return b.exchange.request(raw, signal);
  }

  disconnect(transport: Transport) {
    const b = this.binding;
    if (!b || b.transport !== transport) return;
    this.binding = undefined;
    const pending = b.exchange.pendingReplies();
    if (pending.size) {
      const oldest = this.retired.keys().next().value;
      if (this.retired.size >= 8 && oldest) this.retired.delete(oldest);
      this.retired.set(b.ready.readConnectionId, {
        pending,
        limit: transport.maxBytes,
        until: performance.now() + 5000,
      });
    }
    b.exchange.close();
  }

  close = () => {
    if (this.ended) return;
    this.ended = true;
    const { socket } = this.service;
    socket.off("data", this.data);
    socket.off("end", this.close);
    socket.off("error", this.close);
    socket.off("close", this.close);
    this.stream.end();
    this.binding?.exchange.close();
    this.binding = undefined;
    socket.destroy();
  };
}

/** One supervisor per device. No launch, dispatch marker or service RPC access. */
export class LocalSessionReadBroker implements LocalSessionReadSink {
  private child: Child | undefined;
  private transport: Transport | undefined;
  private disconnect: (() => void) | undefined;
  constructor(readonly daemonDigest: string) {}

  attachService(service: Service) {
    if (service.socket === this.child?.service.socket) return () => {};
    if (service.digest !== this.daemonDigest || service.socket.destroyed) {
      service.socket.destroy();
      return () => {};
    }
    this.child?.close();
    const child = new Child(service);
    this.child = child;
    if (this.transport) child.bind(this.transport);
    return () => {
      if (this.child === child) this.child = undefined;
      child.close();
    };
  }

  connect(options: Transport) {
    const transport: Transport = {
      signal: options.signal,
      transitMs: options.transitMs,
      maxBytes: options.maxBytes,
      current: () => options.current(),
      register: (ready) => options.register(ready),
    };
    const close = () => {
      transport.signal.removeEventListener("abort", close);
      if (this.transport !== transport) return;
      this.disconnect = undefined;
      this.transport = undefined;
      this.child?.disconnect(transport);
    };
    const request = (raw: unknown, signal: AbortSignal) =>
      this.child?.request(transport, raw, signal) ?? Promise.resolve(undefined);
    if (!transport.signal.aborted) {
      this.disconnect?.();
      this.disconnect = close;
      this.transport = transport;
      transport.signal.addEventListener("abort", close, { once: true });
      this.child?.bind(transport);
    }
    return { close, request };
  }
}
