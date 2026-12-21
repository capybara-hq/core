import { createConnection, type Socket } from "node:net";
import type { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import { CALLER_HEADER, CHALLENGE_PATH, callerProof } from "../device-engine-guard/caller.js";
import {
  ByteReader,
  bodyChunks,
  readResponseHead,
  readStrictResponse,
  requestHead,
} from "../device-engine-guard/engine-wire.js";
import { ATTEST_DEADLINE_MS, ATTEST_PATH } from "../device-engine-guard/guard.js";
import { GuardRefusal } from "../device-engine-guard/reasons.js";
import { isStrictObject, parseStrictJson } from "../device-engine-guard/strict-json.js";
import { type AttestAnswer, MAX_ATTEST_ANSWER, parseAttestAnswer } from "./attest-answer.js";
import { refuseRoute, routeNotSent } from "./refusal.js";

/** The request line the caller proof covers (the guard computes it the same way). */
export const ATTEST_REQUEST_LINE = `GET ${ATTEST_PATH} HTTP/1.1`;
/** Spec §6: an ordinary Engine call and its validated body read. */
export const ENGINE_CALL_DEADLINE_MS = 60_000;
/** Spec §6: an image pull. */
export const IMAGE_PULL_DEADLINE_MS = 15 * 60_000;
/** Spec §6: a JSON response. A streamed body (an image pull) is bounded per line instead. */
export const MAX_ENGINE_RESPONSE = 4 * 1024 * 1024;
const CONNECT_DEADLINE_MS = 10_000;

export interface EngineResponse {
  status: number;
  body: Buffer;
}

/**
 * One HTTP/1.1 connection from a kernel replica to the guard, through sandbox-proxy. It is opened
 * once and never redialled: the challenge, the attest and the business requests that follow all
 * travel on it, so the guard's per-connection state binds them (spec §2.2). Requests are strictly
 * sequential. Any framing doubt, a deadline or an abort destroys the connection for good.
 */
export class GuardConnection {
  private readonly reader: ByteReader;
  private busy = false;
  private ended = false;

  private constructor(private readonly socket: Socket) {
    this.reader = new ByteReader(socket);
    socket.once("close", () => {
      this.ended = true;
    });
  }

  /**
   * Dials `origin` (an http origin). A failure here happens before any byte left the kernel, so it
   * is `DeviceRequestNotSentError`.
   */
  static async open(origin: string, signal: AbortSignal): Promise<GuardConnection> {
    signal.throwIfAborted();
    const url = new URL(origin);
    if (url.protocol !== "http:") routeNotSent();
    const socket = createConnection({
      host: url.hostname.replace(/^\[|\]$/g, ""),
      port: Number(url.port || 80),
    });
    socket.setNoDelay(true);
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("connect timeout")), CONNECT_DEADLINE_MS);
        const fail = (error: unknown) => {
          clearTimeout(timer);
          reject(error);
        };
        signal.addEventListener("abort", () => fail(signal.reason), { once: true });
        socket.once("error", fail);
        socket.once("connect", () => {
          clearTimeout(timer);
          socket.off("error", fail);
          resolve();
        });
      });
    } catch (error) {
      socket.destroy();
      if (signal.aborted) throw signal.reason;
      void error;
      routeNotSent();
    }
    socket.on("error", () => socket.destroy());
    return new GuardConnection(socket);
  }

  /** True once the connection can carry nothing more. */
  get closed() {
    return this.ended || this.socket.destroyed;
  }

  close() {
    this.socket.destroy();
  }

  /**
   * One request and its whole response, bounded in size and time. `onWritten` runs once the bytes
   * were handed to the socket. With `onBody` the body is handed over chunk by chunk as it arrives
   * (bounded by the deadline and by what `onBody` accepts) and the returned body is empty. Throws
   * `connection_lost` (nothing written), `route_unreachable` (nothing came back) or
   * `response_invalid`.
   */
  async request(
    method: string,
    target: string,
    options: {
      headers?: readonly (readonly [string, string])[];
      body?: Buffer;
      deadlineMs: number;
      maxBytes?: number;
      signal: AbortSignal;
      onWritten?: () => void;
      onBody?: (chunk: Buffer) => void;
    },
  ): Promise<EngineResponse> {
    if (this.closed || this.busy || this.reader.buffered > 0) refuseRoute("connection_lost");
    options.signal.throwIfAborted();
    this.busy = true;
    const body = options.body;
    const headers = [
      ...(options.headers ?? []),
      ...(body ? ([["Content-Length", String(body.length)]] as const) : []),
    ];
    const abort = () => this.socket.destroy();
    options.signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, options.deadlineMs);
    let received = 0;
    const count = (chunk: Buffer) => {
      received += chunk.length;
    };
    this.socket.on("data", count);
    try {
      this.socket.write(requestHead(method, target, headers));
      if (body) this.socket.write(body);
      options.onWritten?.();
      const response = options.onBody
        ? await readStreamedResponse(this.reader, options.onBody)
        : await readStrictResponse(this.reader, options.maxBytes ?? MAX_ENGINE_RESPONSE);
      // The peer closes after this answer: nothing more may be sent on this connection, so a
      // later request is reported as not sent rather than written into a closing socket.
      if (response.headers.get("connection")?.toLowerCase() === "close") {
        this.ended = true;
        this.socket.end();
      }
      return { status: response.status, body: response.body };
    } catch (error) {
      this.socket.destroy();
      if (options.signal.aborted) throw options.signal.reason;
      // Not one byte came back: the proxy or the guard closed or never answered.
      if (error instanceof GuardRefusal)
        refuseRoute(received === 0 ? "route_unreachable" : "response_invalid");
      throw error;
    } finally {
      this.socket.off("data", count);
      clearTimeout(timer);
      options.signal.removeEventListener("abort", abort);
      this.busy = false;
    }
  }

  /**
   * One attached exec start (spec §2.7): the request with `Upgrade: tcp`, a 101 answer, then
   * `stdin` written into the tunnel and Docker's multiplexed stream (no TTY) read to its end. The
   * stdout payload is answered; stderr is diagnostics, bounded and dropped. A tunnel is terminal
   * in the guard, so the connection is closed afterwards whatever happened. `onWritten` runs once
   * the request left. Throws `connection_lost` (nothing written), `route_unreachable` (nothing came
   * back) or `response_invalid` (any other answer than a 101, or a stream that is not exactly
   * whole frames within the bounds).
   */
  async upgrade(
    target: string,
    options: {
      headers: readonly (readonly [string, string])[];
      body: Buffer;
      stdin: Buffer;
      deadlineMs: number;
      maxStdout: number;
      signal: AbortSignal;
      onWritten?: () => void;
    },
  ): Promise<Buffer> {
    if (this.closed || this.busy || this.reader.buffered > 0) refuseRoute("connection_lost");
    options.signal.throwIfAborted();
    this.busy = true;
    const abort = () => this.socket.destroy();
    options.signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, options.deadlineMs);
    let received = 0;
    const count = (chunk: Buffer) => {
      received += chunk.length;
    };
    this.socket.on("data", count);
    try {
      const headers = [
        ...options.headers,
        ["Content-Length", String(options.body.length)],
        ["Connection", "Upgrade"],
        ["Upgrade", "tcp"],
      ] as const;
      this.socket.write(requestHead("POST", target, headers));
      this.socket.write(options.body);
      options.onWritten?.();
      const head = await readResponseHead(this.reader);
      if (head.status !== 101 || head.framing.kind !== "upgrade")
        throw new GuardRefusal("engine_response_invalid");
      this.socket.write(options.stdin);
      return await demultiplex(this.reader, options.maxStdout);
    } catch (error) {
      if (options.signal.aborted) throw options.signal.reason;
      if (error instanceof GuardRefusal)
        refuseRoute(received === 0 ? "route_unreachable" : "response_invalid");
      throw error;
    } finally {
      this.ended = true;
      this.socket.destroy();
      this.socket.off("data", count);
      clearTimeout(timer);
      options.signal.removeEventListener("abort", abort);
      this.busy = false;
    }
  }

  /**
   * The challenge and then the attest with the caller proof over this connection's nonce
   * (#2304's `x-capybara-caller`). Anything but a 200 with a strictly parsed answer refuses.
   */
  async attest(secret: string, signal: AbortSignal): Promise<AttestAnswer> {
    const deadline = { deadlineMs: ATTEST_DEADLINE_MS, maxBytes: MAX_ATTEST_ANSWER, signal };
    const challenge = await this.request("GET", CHALLENGE_PATH, deadline);
    unreachable(challenge.status);
    if (challenge.status !== 200) refuseRoute("attest_refused");
    let nonce: unknown;
    try {
      const parsed = parseStrictJson(challenge.body, MAX_ATTEST_ANSWER);
      nonce = isStrictObject(parsed) && Object.keys(parsed).length === 1 ? parsed.nonce : undefined;
    } catch {
      refuseRoute("attest_refused");
    }
    if (typeof nonce !== "string" || !/^[0-9a-f]{64}$/.test(nonce)) refuseRoute("attest_refused");
    const proof = callerProof(secret, Buffer.from(nonce, "hex"), ATTEST_REQUEST_LINE);
    const answer = await this.request("GET", ATTEST_PATH, {
      ...deadline,
      headers: [[CALLER_HEADER, proof.toString("hex")]],
    });
    unreachable(answer.status);
    if (answer.status !== 200) refuseRoute("attest_refused");
    return parseAttestAnswer(answer.body);
  }
}

/**
 * A response whose body is streamed to `onBody`: the strict head and framing rules of
 * `readStrictResponse` (no upgrade, no close-delimited body, no bytes after the message), without
 * buffering the body.
 */
async function readStreamedResponse(reader: ByteReader, onBody: (chunk: Buffer) => void) {
  let head: Awaited<ReturnType<typeof readResponseHead>>;
  try {
    head = await readResponseHead(reader);
    if (head.framing.kind === "upgrade" || head.framing.kind === "close")
      throw new GuardRefusal("engine_response_invalid");
  } catch (error) {
    if (error instanceof GuardRefusal) throw new GuardRefusal("engine_response_invalid");
    throw error;
  }
  for await (const chunk of bodyChunks(reader, head.framing)) onBody(chunk);
  if (reader.buffered > 0) throw new GuardRefusal("engine_response_invalid");
  return { status: head.status, headers: head.headers, body: Buffer.alloc(0) };
}

/** The stderr an attached exec may write; the agent's stderr is diagnostics only. */
const MAX_EXEC_STDERR = 64 * 1024;

/**
 * Docker's multiplexed stream of an exec without a TTY, read to EOF: each frame is an 8-byte header
 * (stream 1 stdout or 2 stderr, three zero bytes, a big-endian length) and its payload. EOF inside
 * a frame, another stream type, a non-zero header byte or a payload past its bound refuses.
 */
async function demultiplex(reader: ByteReader, maxStdout: number): Promise<Buffer> {
  const stdout: Buffer[] = [];
  let out = 0;
  let err = 0;
  for (;;) {
    const first = await reader.readSome(8);
    if (!first) break;
    const header =
      first.length === 8 ? first : Buffer.concat([first, await reader.readExact(8 - first.length)]);
    const stream = header[0];
    if (header[1] !== 0 || header[2] !== 0 || header[3] !== 0)
      throw new GuardRefusal("engine_response_invalid");
    const size = header.readUInt32BE(4);
    if (stream === 1) {
      out += size;
      if (out > maxStdout) throw new GuardRefusal("engine_response_invalid");
      stdout.push(await reader.readExact(size));
    } else if (stream === 2) {
      err += size;
      if (err > MAX_EXEC_STDERR) throw new GuardRefusal("engine_response_invalid");
      await reader.readExact(size);
    } else throw new GuardRefusal("engine_response_invalid");
  }
  return Buffer.concat(stdout);
}

/** A gateway status: the proxy answered for a guard it could not reach. */
function unreachable(status: number) {
  if (status === 502 || status === 503 || status === 504) refuseRoute("route_unreachable");
}

export function configured(config: KernelConfigService) {
  const c = config.get();
  const secret = c.sandbox.engineGuard.callerSecret;
  const deploymentId = c.deployment.id;
  const url = c.sandbox.dockerEngine.url;
  if (!secret || !deploymentId || !url) return undefined;
  return { secret, deploymentId, origin: new URL(url).origin };
}

/** Never reuse the connection that supplied an enrollment candidate. */
export async function measureDeviceEngine(
  config: KernelConfigService,
  signal: AbortSignal,
): Promise<AttestAnswer> {
  const settings = configured(config);
  if (!settings) refuseRoute("route_unconfigured");
  const connection = await GuardConnection.open(settings.origin, signal);
  try {
    return await connection.attest(settings.secret, signal);
  } finally {
    connection.close();
  }
}
