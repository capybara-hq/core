import { randomBytes } from "node:crypto";
import type { Socket } from "node:net";
import { MessageReader, message, sqlState, startupPacket } from "./protocol.js";
import { ScramClient } from "./scram.js";
import { connectUpstream } from "./transport.js";
import {
  AUTH_OK,
  AUTH_SASL,
  AUTH_SASL_CONTINUE,
  AUTH_SASL_FINAL,
  LOGIN_MS,
  MAX_UPSTREAM_MESSAGE,
  PgUpstreamAuthError,
  type PgUpstreamSecret,
  SCRAM,
  type UpstreamTarget,
} from "./types.js";

export type UpstreamLogin =
  | {
      kind: "ready";
      socket: Socket;
      /** Everything after AuthenticationOk through ReadyForQuery, the child's backend key replaced. */
      startup: Buffer;
      /** The real backend key (process id and secret), kept in the gate for its own cancel. */
      backendKey?: Buffer;
    }
  /** PostgreSQL refused the login with this ErrorResponse; `28P01` is a refused password. */
  | { kind: "refused"; error: Buffer; code: string | undefined };

type LoginState = "start" | "sasl" | "final" | "verified" | "ok";

async function advanceAuthState(
  upstream: Socket,
  scram: ScramClient,
  state: Exclude<LoginState, "ok">,
  type: number,
  body: Buffer,
): Promise<LoginState> {
  if (type === 78) return state; // NoticeResponse during the login
  if (type !== 82 || body.length < 4) throw new Error("Unexpected PostgreSQL login message");
  const code = body.readUInt32BE(0);
  if (code === AUTH_SASL && state === "start") {
    const mechanisms = body.toString("utf8", 4).split("\0");
    if (!mechanisms.includes(SCRAM)) throw new PgUpstreamAuthError("unsupported_method");
    upstream.write(scram.initial());
    return "sasl";
  }
  if (code === AUTH_SASL_CONTINUE && state === "sasl") {
    upstream.write(await scram.continue(body.toString("utf8", 4)));
    return "final";
  }
  if (code === AUTH_SASL_FINAL && state === "final") {
    scram.verify(body.toString("utf8", 4));
    return "verified";
  }
  if (code === AUTH_OK && state === "verified") {
    return "ok";
  }
  if (code === AUTH_SASL || code === AUTH_SASL_CONTINUE || code === AUTH_SASL_FINAL) {
    throw new Error("Unexpected PostgreSQL authentication step");
  }
  // Trust (AuthenticationOk without a verified SCRAM exchange), cleartext, MD5, GSS or
  // SSPI: refused, never answered.
  throw new PgUpstreamAuthError("unsupported_method");
}

/**
 * Opens an upstream connection to `target` ({@link connectUpstream}: over TCP, TLS first) and logs
 * in as `login` with `secret` by SCRAM-SHA-256, within {@link LOGIN_MS} from the connect through
 * the startup's ReadyForQuery. Over a Unix socket PostgreSQL negotiates no TLS (libpq ignores
 * `sslmode` there too). The gate's own refusals, a refused TLS session included, reject with a
 * {@link PgUpstreamAuthError}.
 */
export function loginUpstream(
  target: UpstreamTarget,
  login: string,
  database: string,
  secret: PgUpstreamSecret,
  signal: AbortSignal,
): Promise<UpstreamLogin> {
  return new Promise<UpstreamLogin>((resolve, reject) => {
    const reader = new MessageReader(MAX_UPSTREAM_MESSAGE);
    const scram = new ScramClient(secret);
    const startup: Buffer[] = [];
    // ends the connect (and the TLS handshake) once the login settled another way
    const connecting = new AbortController();
    let socket: Socket | undefined;
    let backendKey: Buffer | undefined;
    let state: LoginState = "start";
    let settled = false;
    let working = Promise.resolve();
    const finish = (result?: UpstreamLogin, error?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      signal.removeEventListener("abort", abort);
      connecting.abort();
      socket?.off("data", receive);
      socket?.off("close", closed);
      if (result?.kind === "ready" && socket) {
        // Hold the relay's bytes until the session pipes them; it adds its own error listener.
        socket.pause();
        socket.off("error", fail);
        socket.on("error", () => {});
        resolve(result);
        return;
      }
      socket?.off("error", fail);
      socket?.on("error", () => {});
      socket?.destroy();
      if (result) resolve(result);
      else reject(error instanceof Error ? error : new Error("PostgreSQL upstream login failed"));
    };
    const fail = (error: unknown) => finish(undefined, error);
    const closed = () => fail(new Error("PostgreSQL closed the upstream connection"));
    const abort = () => fail(new Error("PostgreSQL upstream login cancelled"));
    const deadline = setTimeout(
      () => fail(new Error("The PostgreSQL upstream login timed out")),
      LOGIN_MS,
    );
    deadline.unref();
    const step = async (upstream: Socket) => {
      for (let next = reader.next(); next && !settled; next = reader.next()) {
        const { type, body, raw } = next;
        if (type === 69) {
          finish({ kind: "refused", error: raw, code: sqlState(body) });
          return;
        }
        if (state !== "ok") {
          state = await advanceAuthState(upstream, scram, state, type, body);
          continue;
        }
        if (type === 75 && body.length === 8) {
          backendKey = Buffer.from(body);
          // The child gets the process id and a random secret: cancel goes through no one but the gate.
          startup.push(message("K", Buffer.concat([body.subarray(0, 4), randomBytes(4)])));
          continue;
        }
        if (type !== 83 && type !== 78 && type !== 90) {
          throw new Error("Unexpected PostgreSQL startup message");
        }
        startup.push(raw);
        if (type === 90) {
          const rest = reader.rest();
          finish({
            kind: "ready",
            socket: upstream,
            startup: Buffer.concat([...startup, rest]),
            ...(backendKey && { backendKey }),
          });
          return;
        }
      }
    };
    const receive = (bytes: Buffer) => {
      reader.push(bytes);
      const upstream = socket;
      if (upstream) working = working.then(() => step(upstream)).catch(fail);
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) {
      abort();
      return;
    }
    connectUpstream(target, connecting.signal).then((connected) => {
      if (settled) {
        connected.destroy();
        return;
      }
      socket = connected;
      connected.on("data", receive);
      connected.on("error", fail);
      connected.once("close", closed);
      connected.write(startupPacket(login, database));
    }, fail);
  });
}
