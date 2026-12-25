import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { isIP, connect as netConnect, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { type ExtensionDuplex, SLACK_SOCKET_PROFILE as slack } from "@capybara-hq/plugin-sdk";
import type { UpgradeCloseReason, UpgradeKind } from "../infra/metrics/kernel-metrics.js";
import { linkSignals } from "../linked-signal.js";
import { connectTunnel } from "./proxy.js";
import { type LookupFn, NetDeniedError } from "./public-address.js";
import { type CheckedEgress, type TestResolution, urlPort } from "./safe-fetch.js";
import type { ByteBucket } from "./upgrade-limits.js";

/**
 * The upgrade connector of `ctx.net.websocket` / `ctx.net.upgrade` (plan task 3.1c). The URL,
 * proxy, DNS and address checks are `safeFetch`'s ({@link CheckedEgress} from `checkEgress`); this
 * module connects to exactly the checked addresses (or through the CONNECT tunnel), speaks the
 * HTTP/1.1 handshake over that socket and then governs the upgraded connection: its byte, idle and
 * duration ceilings, the per-extension byte bucket, metering and bounded buffering. Authorization,
 * redirects and lifetime (revocation, `ctx.signal`) belong to `ctx/net.ts`.
 */

/** Tests only: where a checked connection really goes, and the TLS trust of a test server. */
export type UpgradeSeams = {
  lookup?: LookupFn;
  testResolution?: TestResolution;
  /**
   * Tests only: the address and port a pinned connection to `ips` on `port` dials instead (a fake
   * on 127.0.0.1 standing in for the checked address). The Host header and TLS SNI keep the name.
   */
  dial?: (ips: readonly string[], port: number) => { address: string; port: number };
  /** Tests only: trusted CA of the target's TLS. */
  ca?: string | string[];
  /** Tests only: trusted CA of an https egress proxy. */
  proxyCa?: string | string[];
};

/** The bytes of the read-ahead buffer, and the most a sender may queue unsent. */
export const UPGRADE_BUFFER_BYTES = 1024 * 1024;
/** The largest request body `ctx.net.upgrade` sends before the switch. */
export const UPGRADE_BODY_MAX = 64 * 1024;

/**
 * Connects to the checked route within `signal` (which carries the handshake deadline): TCP to
 * the checked addresses only (or the test seam's stand-in), or a CONNECT tunnel when the route is
 * proxied; then TLS for https with SNI and certificate checks for the URL's hostname (never an IP
 * literal's SNI). The checked addresses are tried in order ({@link firstReachable}); the name is
 * never resolved again. A TLS failure is final: the address answered, and it is not the host.
 */
export async function dialChecked(
  checked: CheckedEgress,
  seams: UpgradeSeams,
  signal: AbortSignal,
  timeoutMs: number,
  connectTarget: "hostname" | "pinned" = "hostname",
): Promise<Socket> {
  signal.throwIfAborted();
  const { target, host, route } = checked;
  const port = urlPort(target);
  const { proxyUrl } = route;
  // Pin only the CONNECT authority. Inner TLS and the application handshake
  // still authenticate the reviewed host on every hop.
  const destinations = proxyUrl !== undefined && connectTarget === "hostname" ? [host] : route.ips;
  if (
    destinations.length === 0 ||
    (destinations === route.ips && destinations.some((ip) => isIP(ip) === 0))
  )
    throw new Error("socket_address_unpinned");
  const raw = await firstReachable(destinations, signal, timeoutMs, (destination, attempt, ms) => {
    if (proxyUrl !== undefined)
      return connectTunnel(proxyUrl, destination, port, {
        signal: attempt,
        timeoutMs: ms,
        ...(seams.proxyCa !== undefined && { proxyCa: seams.proxyCa }),
      });
    const pinnedPort = route.port ?? port;
    const stand = seams.dial?.([destination], pinnedPort);
    return connected(
      netConnect(
        stand !== undefined
          ? { host: stand.address, port: stand.port }
          : { host: destination, port: pinnedPort },
      ),
      "connect",
      attempt,
    );
  });
  if (target.protocol !== "https:") return raw;
  const ca = checked.mapped ? (seams.testResolution?.ca ?? seams.ca) : seams.ca;
  return connected(
    tlsConnect({
      socket: raw,
      ...(isIP(host) === 0 && { servername: host }),
      host,
      ALPNProtocols: ["http/1.1"],
      ...(ca !== undefined && { ca }),
    }),
    "secureConnect",
    signal,
  );
}

/**
 * The first of `destinations` that `dial` reaches, one at a time and in order. All attempts share
 * `timeoutMs`: each gets an equal part of what is left, so an address that never answers cannot use
 * up the time of the next, and the last gets the rest. `signal` ends the whole search. A proxy that
 * does not support CONNECT refuses every address alike, so it ends the search too. When none is
 * reached the last failure is thrown.
 */
async function firstReachable(
  destinations: readonly string[],
  signal: AbortSignal,
  timeoutMs: number,
  dial: (destination: string, attempt: AbortSignal, ms: number) => Promise<Socket>,
): Promise<Socket> {
  const deadline = performance.now() + timeoutMs;
  let failure: unknown;
  for (const [i, destination] of destinations.entries()) {
    const left = Math.max(1, deadline - performance.now());
    const others = destinations.length - i - 1;
    if (others === 0) return dial(destination, signal, left);
    const ms = left / (others + 1);
    const attempt = linkSignals([signal]);
    attempt.deadline(ms);
    try {
      return await dial(destination, attempt.signal, ms);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof NetDeniedError && error.code === "egress.proxy_unsupported") throw error;
      failure = error;
    } finally {
      attempt.dispose();
    }
  }
  throw failure;
}

/** Resolves once `socket` emitted `event`; an error or `signal` destroys it and rejects. */
function connected(socket: Socket, event: string, signal: AbortSignal): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    const done = (error: unknown) => {
      signal.removeEventListener("abort", onAbort);
      socket.off("error", done);
      socket.off(event, onReady);
      if (error) {
        socket.destroy();
        reject(error);
      } else resolve(socket);
    };
    const onAbort = () => done(signal.reason ?? new Error("aborted"));
    const onReady = () => done(null);
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    socket.once("error", done);
    socket.once(event, onReady);
  });
}

/** A handshake answer: a redirect to follow (or refuse), or the outcome. */
export type HandshakeOutcome<T> =
  | { kind: "redirect"; status: number; location: string }
  | { kind: "done"; value: T };

/** Whether `status` with a Location header is a redirect of the handshake. */
export function isRedirect(status: number, location: string | undefined): location is string {
  return status >= 300 && status < 400 && status !== 304 && location !== undefined;
}

/** An answer to `ctx.net.upgrade`'s request: the switched socket on 101. */
export type UpgradeAnswer = {
  status: number;
  headers: [string, string][];
  socket?: Socket;
};

function headerPairs(headers: IncomingHttpHeaders): [string, string][] {
  const out: [string, string][] = [];
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    for (const v of Array.isArray(value) ? value : [value]) out.push([name, v]);
  }
  return out;
}

/**
 * Sends `ctx.net.upgrade`'s HTTP/1.1 request over the connected socket and reads the answer. A
 * 101 must name the requested token in `Upgrade` and carry `Connection: upgrade`; bytes already
 * read past the head are put back on the socket. Any other answer is returned without a socket
 * (its body discarded), or as a redirect.
 */
export function upgradeHandshake(
  socket: Socket,
  url: URL,
  init: {
    method: string;
    headers: Headers;
    body?: Uint8Array | undefined;
    token: string;
  },
  signal: AbortSignal,
): Promise<HandshakeOutcome<UpgradeAnswer>> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    for (const [name, value] of init.headers) headers[name] = value;
    headers.connection = "Upgrade";
    headers.upgrade = init.token;
    if (init.body !== undefined) headers["content-length"] = String(init.body.byteLength);
    const req = httpRequest({
      createConnection: () => socket,
      host: url.hostname,
      port: urlPort(url),
      path: `${url.pathname}${url.search}`,
      method: init.method,
      headers,
      setHost: true,
    });
    let settled = false;
    const finish = (error: unknown, outcome?: HandshakeOutcome<UpgradeAnswer>) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      if (error) {
        req.destroy();
        socket.destroy();
        reject(error);
      } else resolve(outcome as HandshakeOutcome<UpgradeAnswer>);
    };
    const onAbort = () => finish(signal.reason ?? new Error("aborted"));
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    req.on("error", (e) => finish(e));
    req.on("upgrade", (res, upgraded, head) => {
      const token = res.headers.upgrade?.toLowerCase();
      const connection = (res.headers.connection ?? "").toLowerCase();
      if (
        res.statusCode !== 101 ||
        token !== init.token.toLowerCase() ||
        !connection.split(",").some((part) => part.trim() === "upgrade")
      ) {
        upgraded.destroy();
        finish(new Error("The server answered the upgrade with an invalid Upgrade or Connection"));
        return;
      }
      if (head.byteLength > 0) upgraded.unshift(head);
      finish(null, {
        kind: "done",
        value: { status: 101, headers: headerPairs(res.headers), socket: upgraded },
      });
    });
    req.on("response", (res) => {
      const status = res.statusCode ?? 0;
      const location = res.headers.location;
      res.resume();
      res.on("error", () => {});
      socket.destroy();
      if (isRedirect(status, location)) {
        finish(null, { kind: "redirect", status, location });
        return;
      }
      finish(null, { kind: "done", value: { status, headers: headerPairs(res.headers) } });
    });
    req.end(init.body === undefined ? undefined : Buffer.from(init.body));
  });
}

/** A connection's ceilings and accounting, from `net.upgrades` and the alias's `limits`. */
export type ConnectionPolicy = {
  plugin: string;
  kind: UpgradeKind;
  maxMessageBytes: number;
  maxBytesIn?: number | undefined;
  maxBytesOut?: number | undefined;
  idleMs: number;
  /** WebSockets only: the kernel's ping interval. */
  slackHeartbeat?: boolean;
  pingMs?: number | undefined;
  maxDurationMs?: number | undefined;
  bucket: ByteBucket;
  /** Meters bytes (usage counters and metrics). */
  meter(direction: "in" | "out", bytes: number): void;
};

/** How a kernel-ended connection closes: the code the peer sees, and why (metrics). */
export type KernelClose = { code: number; reason: string; why: UpgradeCloseReason };

/**
 * The per-connection governor: byte ceilings, the idle and duration timers, the ping, and the
 * byte bucket. `close` ends the connection with a kernel code; the owner calls {@link stop} once
 * the connection is closed (the timers end with it).
 */
export class ConnectionGuard {
  private bytesIn = 0;
  private bytesOut = 0;
  private last = performance.now();
  private idleTimer: NodeJS.Timeout | undefined;
  private durationTimer: NodeJS.Timeout | undefined;
  private pingTimer: NodeJS.Timeout | undefined;
  private stopped = false;
  private watchdog?: NodeJS.Timeout;
  private lastPong?: number;
  /** When the oldest ping still waiting for its pong was sent. */
  private pingSentAt: number | undefined;
  private unanswered = 0;

  pong() {
    this.activity();
    this.lastPong = performance.now();
    this.pingSentAt = undefined;
  }

  serverPing() {
    this.activity();
    if (!this.policy.slackHeartbeat || this.stopped) return;
    clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => this.expire(), slack.serverPingTimeoutMs);
    this.watchdog.unref();
  }

  private expire() {
    if (this.stopped) return;
    this.stop();
    this.close({ code: 1008, reason: "heartbeat expired", why: "idle" });
  }

  constructor(
    readonly policy: ConnectionPolicy,
    private readonly close: (close: KernelClose) => void,
    private readonly ping?: () => void,
  ) {}

  start(): void {
    this.scheduleIdle(this.policy.idleMs);
    if (this.policy.maxDurationMs !== undefined) {
      this.durationTimer = setTimeout(
        () => this.close({ code: 1008, reason: "connection time limit", why: "limit" }),
        this.policy.maxDurationMs,
      );
      this.durationTimer.unref();
    }
    if (this.policy.slackHeartbeat && this.ping) {
      this.pingTimer = setInterval(() => {
        // The pong deadline runs from the oldest unanswered ping, not from the last pong: a tick
        // the event loop runs late must not expire a socket whose pong came back in time
        if (
          this.lastPong === undefined
            ? this.unanswered++ >= slack.initialMisses
            : this.pingSentAt !== undefined &&
              performance.now() - this.pingSentAt >= slack.pongTimeoutMs
        )
          return this.expire();
        this.pingSentAt ??= performance.now();
        this.ping?.();
      }, slack.pingIntervalMs);
      this.pingTimer.unref();
    } else if (this.policy.pingMs !== undefined && this.ping !== undefined) {
      const ping = this.ping;
      this.pingTimer = setInterval(() => ping(), this.policy.pingMs);
      this.pingTimer.unref();
    }
  }

  /** Traffic in either direction (a pong included) postpones the idle timeout. */
  activity(): void {
    this.last = performance.now();
  }

  /**
   * Counts received bytes; returns how long reads should pause for the byte bucket (0: none), or
   * -1 when the connection was closed for its ceiling.
   */
  received(bytes: number): number {
    this.activity();
    this.bytesIn += bytes;
    this.policy.meter("in", bytes);
    if (this.policy.maxBytesIn !== undefined && this.bytesIn > this.policy.maxBytesIn) {
      this.close({ code: 1008, reason: "received byte limit", why: "limit" });
      return -1;
    }
    return this.policy.bucket.take(bytes);
  }

  /** As {@link received}, for bytes the extension sends (checked before they are written). */
  sending(bytes: number): number {
    this.activity();
    if (this.policy.maxBytesOut !== undefined && this.bytesOut + bytes > this.policy.maxBytesOut) {
      this.close({ code: 1008, reason: "sent byte limit", why: "limit" });
      return -1;
    }
    this.bytesOut += bytes;
    this.policy.meter("out", bytes);
    return this.policy.bucket.take(bytes);
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.idleTimer);
    clearTimeout(this.durationTimer);
    clearInterval(this.pingTimer);
    clearTimeout(this.watchdog);
  }

  private scheduleIdle(ms: number): void {
    if (this.stopped) return;
    this.idleTimer = setTimeout(() => {
      const quiet = performance.now() - this.last;
      if (quiet >= this.policy.idleMs) {
        this.close({ code: 1001, reason: "idle", why: "idle" });
      } else this.scheduleIdle(this.policy.idleMs - quiet);
    }, ms);
    this.idleTimer.unref();
  }
}

/** Waits `ms` (the byte bucket's backpressure), cut short when `signal` aborts. */
export function bucketDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * The byte duplex of a switched `ctx.net.upgrade` connection: reads pause while more than
 * {@link UPGRADE_BUFFER_BYTES} wait for the extension or the byte bucket is empty; each write waits
 * for the bucket, then for the socket to accept it (drain). `close` and the kernel's closes end it.
 */
export function upgradeDuplex(
  socket: Socket,
  guard: (close: (close: KernelClose) => void) => ConnectionGuard,
  onClosed: (close: { code: number; reason: string; why: UpgradeCloseReason }) => void,
): { duplex: ExtensionDuplex; kernelClose: (close: KernelClose) => void } {
  const ended = new AbortController();
  let resolveClosed!: (value: { code: number; reason: string }) => void;
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    resolveClosed = resolve;
  });
  let done = false;
  let readable!: ReadableStreamDefaultController<Uint8Array>;
  let paused = false;
  let bucketWait = false;
  const finish = (code: number, reason: string, why: UpgradeCloseReason) => {
    if (done) return;
    done = true;
    governor.stop();
    ended.abort();
    socket.destroy();
    try {
      if (why === "peer" || why === "caller") readable.close();
      else readable.error(new Error(`The connection was closed by the kernel (${code} ${reason})`));
    } catch {
      // already closed or errored by the extension
    }
    resolveClosed({ code, reason });
    onClosed({ code, reason, why });
  };
  const kernelClose = (close: KernelClose) => finish(close.code, close.reason, close.why);
  const governor = guard(kernelClose);
  const resumeIfRoom = () => {
    if (done || bucketWait) return;
    if ((readable.desiredSize ?? 0) > 0 && paused) {
      paused = false;
      socket.resume();
    }
  };
  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        readable = controller;
      },
      pull() {
        resumeIfRoom();
      },
      cancel() {
        finish(1000, "", "caller");
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark: UPGRADE_BUFFER_BYTES }),
  );
  socket.on("data", (chunk: Buffer) => {
    if (done) return;
    const wait = governor.received(chunk.byteLength);
    if (wait < 0) return;
    readable.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    if (wait > 0) {
      bucketWait = true;
      paused = true;
      socket.pause();
      void bucketDelay(wait, ended.signal).then(() => {
        bucketWait = false;
        resumeIfRoom();
      });
    } else if ((readable.desiredSize ?? 0) <= 0) {
      paused = true;
      socket.pause();
    }
  });
  socket.on("end", () => finish(1000, "", "peer"));
  socket.on("close", () => finish(1000, "", "peer"));
  socket.on("error", () => finish(1011, "connection error", "error"));
  const writable = new WritableStream<Uint8Array>({
    async write(chunk) {
      if (done) throw new Error("The connection is closed");
      const wait = governor.sending(chunk.byteLength);
      if (wait < 0) throw new Error("The connection is closed");
      await bucketDelay(wait, ended.signal);
      if (done) throw new Error("The connection is closed");
      await new Promise<void>((resolve, reject) => {
        socket.write(chunk, (error) => (error ? reject(error) : resolve()));
      });
    },
    close() {
      socket.end();
    },
    abort() {
      finish(1000, "", "caller");
    },
  });
  governor.start();
  return {
    duplex: {
      readable: stream,
      writable,
      close: () => finish(1000, "", "caller"),
      closed,
    },
    kernelClose,
  };
}
