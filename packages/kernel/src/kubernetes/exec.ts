import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import WebSocket from "ws";
import {
  errorFromResponse,
  errorFromStatus,
  KubernetesError,
  type KubernetesStatus,
  parseStatus,
} from "./errors.js";
import type { KubernetesConnection } from "./in-cluster.js";

/**
 * `pods/exec` over the API server's WebSocket protocol, `v5.channel.k8s.io` only. Every message
 * is binary, its first byte the channel: 0 stdin, 1 stdout, 2 stderr, 3 error (the final Status),
 * 4 resize (JSON `{Width, Height}`), and 255 close, which v5 adds so the client can half-close
 * stdin (`[255, 0]`). v4 lacks that close channel, so a command reading stdin to EOF could never
 * finish: it is refused, as is any other subprotocol.
 *
 * The socket is our own TLS connection (`ws` with `createConnection`, never an agent, so no
 * environment proxy applies) to the pinned CA with the server name `kubernetes.default.svc`, and
 * the bearer token is re-read once after a 401. Frames are bounded both ways: stdin is split into
 * messages of at most `maxOutgoingFrameBytes` (channel byte included), an incoming message over
 * `maxIncomingFrameBytes` closes the socket with a `too_large` error (`ws`'s `maxPayload`, checked
 * before the message is buffered), and the error channel's Status is at most 64 KiB. Per-message
 * compression is off. stdout and stderr are streams; {@link runExec} buffers them up to
 * `maxOutputBytes`.
 */

export const EXEC_PROTOCOL = "v5.channel.k8s.io";
export const DEFAULT_MAX_OUTGOING_FRAME_BYTES = 32 * 1024;
export const DEFAULT_MAX_INCOMING_FRAME_BYTES = 1024 * 1024;
export const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const MAX_STATUS_BYTES = 64 * 1024;

const STDIN = 0;
const STDOUT = 1;
const STDERR = 2;
const ERROR = 3;
const RESIZE = 4;
const CLOSE = 255;

export interface ExecOptions {
  namespace: string;
  pod: string;
  container?: string | undefined;
  command: readonly string[];
  /** Open stdin (default false). */
  stdin?: boolean | undefined;
  signal?: AbortSignal | undefined;
  handshakeTimeoutMs?: number | undefined;
  /**
   * After the handshake, end the session with a `timeout` error when nothing arrives from the
   * server for this long (one timer, re-armed by each incoming frame, cleared on close). Unset,
   * the session has no deadline of its own: pass a `signal` with one.
   */
  idleTimeoutMs?: number | undefined;
  maxOutgoingFrameBytes?: number | undefined;
  maxIncomingFrameBytes?: number | undefined;
}

export interface ExecResult {
  exitCode: number;
}

export interface ExecSession {
  readonly stdout: Readable;
  readonly stderr: Readable;
  /** Sends stdin, split into frames within the limit; resolves when written to the socket. */
  write(data: Uint8Array): Promise<void>;
  /** Half-closes stdin (the v5 close channel). */
  endStdin(): void;
  resize(width: number, height: number): void;
  /** The exit code from the error channel's Status; rejects on any other end. */
  readonly result: Promise<ExecResult>;
  /** Ends the session now; `result` rejects as aborted unless it already settled. */
  close(): void;
}

const NAME = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;

function execUrl(connection: KubernetesConnection, options: ExecOptions): string {
  if (!NAME.test(options.namespace) || !NAME.test(options.pod)) {
    throw new KubernetesError("invalid", "exec: the namespace or pod is not a valid name");
  }
  if (options.container !== undefined && !NAME.test(options.container)) {
    throw new KubernetesError("invalid", "exec: the container is not a valid name");
  }
  if (options.command.length === 0) throw new KubernetesError("invalid", "exec: no command");
  const query = new URLSearchParams();
  for (const part of options.command) query.append("command", part);
  if (options.container !== undefined) query.set("container", options.container);
  query.set("stdin", options.stdin ? "true" : "false");
  query.set("stdout", "true");
  query.set("stderr", "true");
  query.set("tty", "false");
  const base = connection.origin.replace(/^https:/, "wss:");
  return `${base}/api/v1/namespaces/${options.namespace}/pods/${options.pod}/exec?${query}`;
}

const wsTooLarge = (error: unknown) =>
  (error as { code?: unknown }).code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH";

/**
 * Connects once; resolves with what `attach` built or rejects with the typed handshake error.
 * `attach` runs inside the `open` event: frames the server sends right behind its handshake answer
 * are delivered on the next tick, before a promise continuation, so the session's listeners must
 * already be in place by then.
 */
function connect<T>(
  connection: KubernetesConnection,
  url: string,
  token: string,
  options: ExecOptions,
  what: string,
  attach: (ws: WebSocket) => T,
): Promise<T> {
  return new Promise((resolve, reject) => {
    // `servername` is not in @types/ws, but ws hands every option to tls.connect.
    const tlsOptions: WebSocket.ClientOptions & { servername: string } = {
      ca: connection.caPem,
      servername: connection.servername,
      rejectUnauthorized: true,
      headers: { authorization: `Bearer ${token}` },
      handshakeTimeout: options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS,
      maxPayload: options.maxIncomingFrameBytes ?? DEFAULT_MAX_INCOMING_FRAME_BYTES,
      perMessageDeflate: false,
      followRedirects: false,
    };
    const ws = new WebSocket(url, [EXEC_PROTOCOL], tlsOptions);
    let settled = false;
    const signal = options.signal;
    const finish = (error: KubernetesError | undefined) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      ws.off("open", onOpen);
      if (error) {
        ws.terminate();
        reject(error);
      } else {
        resolve(attach(ws));
      }
    };
    const onAbort = () => finish(new KubernetesError("aborted", `${what}: aborted`));
    const onOpen = () => {
      if (ws.protocol !== EXEC_PROTOCOL) {
        finish(new KubernetesError("protocol", `${what}: the server chose another protocol`));
        return;
      }
      finish(undefined);
    };
    ws.on("open", onOpen);
    ws.on("unexpected-response", (_req, res: IncomingMessage) => {
      const status = res.statusCode ?? 0;
      res.destroy();
      // The body is never read: only the status says anything.
      finish(errorFromResponse(what, status, Buffer.alloc(0)));
    });
    ws.on("error", (error: Error) => {
      if (settled) return;
      const message = error.message;
      if (/^Server sent (an invalid|no) subprotocol/.test(message)) {
        finish(new KubernetesError("protocol", `${what}: the server chose another protocol`));
      } else if (/Opening handshake has timed out/.test(message)) {
        finish(new KubernetesError("timeout", `${what}: the handshake timed out`));
      } else {
        finish(
          new KubernetesError("transport", `${what}: the API server cannot be reached`, {
            cause: error,
          }),
        );
      }
    });
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function openExec(
  connection: KubernetesConnection,
  options: ExecOptions,
): Promise<ExecSession> {
  const what = `exec ${options.namespace}/${options.pod}`;
  const url = execUrl(connection, options);
  const frameLimit = options.maxOutgoingFrameBytes ?? DEFAULT_MAX_OUTGOING_FRAME_BYTES;
  if (!Number.isInteger(frameLimit) || frameLimit < 2) {
    throw new KubernetesError("invalid", `${what}: the frame limit must be at least 2 bytes`);
  }
  for (let attempt = 0; ; attempt += 1) {
    const token = await connection.token.token();
    try {
      return await connect(connection, url, token, options, what, (ws) =>
        session(ws, options, what, frameLimit),
      );
    } catch (error) {
      if (attempt === 0 && error instanceof KubernetesError && error.kind === "unauthorized") {
        connection.token.invalidate();
        continue;
      }
      throw error;
    }
  }
}

function session(
  ws: WebSocket,
  options: ExecOptions,
  what: string,
  frameLimit: number,
): ExecSession {
  const resume = () => {
    if (ws.isPaused) ws.resume();
  };
  const stdout = new Readable({ read: resume });
  const stderr = new Readable({ read: resume });
  const statusChunks: Buffer[] = [];
  let statusSize = 0;
  let failure: KubernetesError | undefined;
  let settled = false;
  let resolveResult!: (result: ExecResult) => void;
  let rejectResult!: (error: KubernetesError) => void;
  const result = new Promise<ExecResult>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });
  // The caller may attach late (runExec does, after stdin): never an unhandled rejection.
  result.catch(() => {});

  const fail = (error: KubernetesError) => {
    failure ??= error;
    ws.terminate();
  };
  const signal = options.signal;
  const onAbort = () => fail(new KubernetesError("aborted", `${what}: aborted`));
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  const idleMs = options.idleTimeoutMs;
  const idle =
    idleMs === undefined
      ? undefined
      : setTimeout(
          () => fail(new KubernetesError("timeout", `${what}: no data for ${idleMs} ms`)),
          idleMs,
        );

  ws.on("message", (data: Buffer, isBinary: boolean) => {
    idle?.refresh();
    if (!isBinary || data.length === 0) {
      fail(new KubernetesError("protocol", `${what}: a message that is not a channel frame`));
      return;
    }
    const payload = data.subarray(1);
    switch (data[0]) {
      case STDOUT:
        if (payload.length > 0 && !stdout.push(payload)) ws.pause();
        return;
      case STDERR:
        if (payload.length > 0 && !stderr.push(payload)) ws.pause();
        return;
      case ERROR:
        statusSize += payload.length;
        if (statusSize > MAX_STATUS_BYTES) {
          fail(new KubernetesError("too_large", `${what}: the status is too large`));
          return;
        }
        statusChunks.push(payload);
        return;
      default:
        fail(new KubernetesError("protocol", `${what}: a frame on an unknown channel`));
    }
  });
  ws.on("error", (error: Error) => {
    if (wsTooLarge(error)) {
      fail(new KubernetesError("too_large", `${what}: a frame is larger than the limit`));
    } else {
      fail(new KubernetesError("transport", `${what}: the stream failed`, { cause: error }));
    }
  });
  ws.on("close", () => {
    clearTimeout(idle);
    signal?.removeEventListener("abort", onAbort);
    stdout.push(null);
    stderr.push(null);
    if (settled) return;
    settled = true;
    if (failure) {
      rejectResult(failure);
      return;
    }
    if (statusChunks.length === 0) {
      rejectResult(new KubernetesError("protocol", `${what}: the stream ended without a status`));
      return;
    }
    let status: KubernetesStatus | undefined;
    try {
      status = parseStatus(JSON.parse(Buffer.concat(statusChunks).toString("utf8")));
    } catch {
      status = undefined;
    }
    const outcome = status ? exitOf(status, what) : undefined;
    if (outcome === undefined) {
      rejectResult(new KubernetesError("malformed", `${what}: the status is not a valid Status`));
    } else if (outcome instanceof KubernetesError) {
      rejectResult(outcome);
    } else {
      resolveResult(outcome);
    }
  });

  const sendFrame = (frame: Buffer) =>
    new Promise<void>((resolve, reject) => {
      if (ws.readyState !== WebSocket.OPEN) {
        reject(failure ?? new KubernetesError("protocol", `${what}: the stream is closed`));
        return;
      }
      ws.send(frame, { binary: true }, (error) => {
        if (error)
          reject(new KubernetesError("transport", `${what}: write failed`, { cause: error }));
        else resolve();
      });
    });

  return {
    stdout,
    stderr,
    result,
    async write(data) {
      const step = frameLimit - 1;
      for (let offset = 0; offset < data.length; offset += step) {
        const chunk = data.subarray(offset, Math.min(offset + step, data.length));
        const frame = Buffer.allocUnsafe(chunk.length + 1);
        frame[0] = STDIN;
        frame.set(chunk, 1);
        await sendFrame(frame);
      }
    },
    endStdin() {
      void sendFrame(Buffer.from([CLOSE, STDIN])).catch(() => {});
    },
    resize(width, height) {
      const body = Buffer.from(JSON.stringify({ Width: width, Height: height }));
      void sendFrame(Buffer.concat([Buffer.from([RESIZE]), body])).catch(() => {});
    },
    close() {
      fail(new KubernetesError("aborted", `${what}: closed`));
    },
  };
}

/** The exit code a Status reports, an error for a failure that is not one, else undefined. */
function exitOf(status: KubernetesStatus, what: string): ExecResult | KubernetesError | undefined {
  if (status.status === "Success") return { exitCode: 0 };
  if (status.status !== "Failure") return undefined;
  if (status.reason === "NonZeroExitCode") {
    const cause = status.details?.causes?.find((c) => c.reason === "ExitCode");
    const code = cause?.message !== undefined ? Number(cause.message) : Number.NaN;
    if (!Number.isInteger(code) || code < 0 || code > 255) return undefined;
    return { exitCode: code };
  }
  return errorFromStatus(what, status);
}

export interface RunExecOptions extends ExecOptions {
  /** Written to stdin, then stdin is closed. Without it stdin stays closed. */
  input?: Uint8Array | undefined;
  /** Bound on stdout plus stderr kept in memory (default 4 MiB); over it the exec is aborted. */
  maxOutputBytes?: number | undefined;
}

export interface RunExecResult extends ExecResult {
  stdout: Buffer;
  stderr: Buffer;
}

/**
 * One exec to completion, output buffered within `maxOutputBytes`. The session itself has no
 * deadline: callers must bound it, with a `signal` that carries one (`linkSignals().deadline`)
 * and / or `idleTimeoutMs`.
 */
export async function runExec(
  connection: KubernetesConnection,
  options: RunExecOptions,
): Promise<RunExecResult> {
  const exec = await openExec(connection, { ...options, stdin: options.input !== undefined });
  const max = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  let size = 0;
  let overflow: KubernetesError | undefined;
  const collect = (into: Buffer[]) => (chunk: Buffer) => {
    if (overflow) return;
    size += chunk.length;
    if (size > max) {
      overflow = new KubernetesError("too_large", `exec: the output is larger than ${max} bytes`);
      exec.close();
      return;
    }
    into.push(chunk);
  };
  exec.stdout.on("data", collect(out));
  exec.stderr.on("data", collect(err));
  const ended = Promise.all([
    new Promise((resolve) => exec.stdout.once("end", resolve)),
    new Promise((resolve) => exec.stderr.once("end", resolve)),
  ]);
  if (options.input !== undefined) {
    try {
      await exec.write(options.input);
      exec.endStdin();
    } catch {
      // The result says why the stream ended.
    }
  }
  try {
    const { exitCode } = await exec.result;
    await ended;
    if (overflow) throw overflow;
    return { exitCode, stdout: Buffer.concat(out), stderr: Buffer.concat(err) };
  } catch (error) {
    throw overflow ?? error;
  }
}
