import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { type AddressInfo, createServer, type Server, type Socket } from "node:net";
import { createSecureContext, TLSSocket } from "node:tls";
import { selfSigned } from "../net/self-signed.js";

/**
 * A PostgreSQL server just large enough for the isolated tier's upstream half: SCRAM-SHA-256 for
 * the `accepted` passwords (or a scripted misbehaviour), then simple queries answered by `answer`
 * (each SQL string is logged in `queries`). For the failure paths a real PostgreSQL cannot be made
 * to take: a failing borrow preparation, a server that forges its signature.
 *
 * On loopback TCP (`{ tcp: true }`) it answers an SSLRequest as `ssl` says and runs the same
 * protocol over TLS with a certificate for `localhost` and `127.0.0.1` (trusted through `ca`), or
 * plain TCP when the first packet is a StartupMessage or CancelRequest.
 */

/**
 * The answer to an SSLRequest: `S` and the trusted certificate (`tls`), `N` (`refuse`), `S` with a
 * byte after it in the same write (`injected`), `S` alone and plaintext bytes once the client's
 * next bytes (its TLS ClientHello) arrived (`injected-later`), `S` and a certificate from an
 * untrusted issuer (`other-ca`) or for another host name, trusted otherwise (`other-host`), `S` and
 * TLS 1.1 at most (`tls1.1`), or `S` and a certificate from another CA whose PEM is `rotatedCa`
 * (`rotated`: the server after a CA rotation).
 */
export type FakeSsl =
  | "tls"
  | "refuse"
  | "injected"
  | "injected-later"
  | "other-ca"
  | "other-host"
  | "tls1.1"
  | "rotated";
/** How a session or cancel request reached the fake. */
export type FakeTransport = "socket" | "plain" | "tls";

export type FakeMode =
  | "scram"
  | "bad-signature"
  | "extension"
  | "md5"
  | "trust"
  | "cleartext"
  | "plus-only"
  | "hangup";

export interface FakePgUpstream {
  server: Server;
  mode: FakeMode;
  accepted: Set<string>;
  salt: Buffer;
  iterations: number;
  queries: string[];
  /** Each startup packet's parameters, as received. */
  startups: string[];
  /** The backend keys of cancel requests received. */
  cancelled: Buffer[];
  /** How each cancel request arrived, in order. */
  cancelTransports: FakeTransport[];
  /** How each startup packet arrived, in order. */
  startupTransports: FakeTransport[];
  /** TCP only: the port on 127.0.0.1. */
  port: number;
  /** TCP only: the PEM bundle a client trusts (the `tls` and `other-host` certificates). */
  ca: string;
  /** TCP only: the CA of the `rotated` certificate, in no other bundle. */
  rotatedCa: string;
  ssl: FakeSsl;
  /** TCP only: SSLRequests received. */
  sslRequests: number;
  logins: { ok: number; refused: number };
  /** The most sessions logged in at once (a session counts until its socket closed). */
  peakSessions: number;
  /** Keeps a session that sent Terminate open until {@link releaseTerminated} (a slow exit). */
  holdTerminated: boolean;
  /** Sessions held after their Terminate. */
  terminated: Socket[];
  releaseTerminated(): void;
  /**
   * The answer to one simple query: by default an empty result and ReadyForQuery idle; undefined
   * holds it in `held` until the test replies.
   */
  answer: (sql: string) => Buffer | undefined;
  held: { sql: string; reply: (bytes: Buffer) => void }[];
  /** Keeps cancel connections open (the cancel unconfirmed) until {@link releaseCancels}. */
  holdCancels: boolean;
  releaseCancels(): void;
  sockets: Set<Socket>;
  close(): Promise<void>;
}

export function frame(type: string, body: Buffer | string): Buffer {
  const bytes = typeof body === "string" ? Buffer.from(body) : body;
  const out = Buffer.alloc(5 + bytes.length);
  out.write(type, 0, "latin1");
  out.writeUInt32BE(4 + bytes.length, 1);
  bytes.copy(out, 5);
  return out;
}

function auth(code: number, rest: Buffer | string = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(code);
  return frame("R", Buffer.concat([head, typeof rest === "string" ? Buffer.from(rest) : rest]));
}

export const ok = (tag = "SELECT 0") => Buffer.concat([frame("C", `${tag}\0`), frame("Z", "I")]);
export const failure = (code = "XX000", text = "scripted failure") =>
  Buffer.concat([frame("E", `SERROR\0VERROR\0C${code}\0M${text}\0\0`), frame("Z", "I")]);

/** The backend key the fake gives: the multiplexer keeps it, the child never sees it. */
export const FAKE_BACKEND_KEY = Buffer.from([0, 0, 0, 42, 1, 2, 3, 4]);

const hmac = (key: Buffer, text: string) => createHmac("sha256", key).update(text).digest();
const ready = () =>
  Buffer.concat([
    auth(0),
    frame("S", "server_version\u000017\u0000"),
    frame("S", "client_encoding\u0000UTF8\u0000"),
    frame("K", FAKE_BACKEND_KEY),
    frame("Z", "I"),
  ]);

export async function startFakePgUpstream(
  listen: string | { tcp: true },
  login: string,
): Promise<FakePgUpstream> {
  const heldCancels: Socket[] = [];
  const tcp = typeof listen !== "string";
  const certificates = tcp
    ? {
        trusted: selfSigned(["localhost"], ["127.0.0.1"]),
        otherHost: selfSigned(["other-host.test"], ["192.0.2.1"]),
        otherCa: selfSigned(["localhost"], ["127.0.0.1"]),
        // a subject of its own (the first name), as a real successor CA has: OpenSSL looks the
        // issuer up by subject in a bundle
        rotated: selfSigned(["rotated-ca.test", "localhost"], ["127.0.0.1"]),
      }
    : undefined;
  let live = 0;
  const loggedIn = (socket: Socket) => {
    live++;
    fake.peakSessions = Math.max(fake.peakSessions, live);
    socket.once("close", () => live--);
  };
  const fake: FakePgUpstream = {
    server: undefined as unknown as Server,
    mode: "scram",
    accepted: new Set(),
    salt: randomBytes(16),
    iterations: 4096,
    queries: [],
    startups: [],
    cancelled: [],
    cancelTransports: [],
    startupTransports: [],
    port: 0,
    ca: certificates ? certificates.trusted.cert + certificates.otherHost.cert : "",
    rotatedCa: certificates ? certificates.rotated.cert : "",
    ssl: "tls",
    sslRequests: 0,
    logins: { ok: 0, refused: 0 },
    peakSessions: 0,
    holdTerminated: false,
    terminated: [],
    releaseTerminated: () => {
      for (const socket of fake.terminated.splice(0)) socket.end();
    },
    answer: () => ok(),
    held: [],
    holdCancels: false,
    releaseCancels: () => {
      for (const socket of heldCancels.splice(0)) socket.end();
    },
    sockets: new Set(),
    close: async () => {
      for (const socket of fake.sockets) socket.destroy();
      await new Promise<void>((resolve) => fake.server.close(() => resolve()));
    },
  };
  const serve = (socket: Socket, transport: FakeTransport) => {
    fake.sockets.add(socket);
    socket.once("close", () => fake.sockets.delete(socket));
    socket.on("error", () => {});
    let buffer = Buffer.alloc(0);
    // chunks of an incomplete message wait here until it can be whole: a multi-MiB message costs
    // one copy, not one per chunk (a loaded test machine would spend seconds on quadratic copying)
    let waiting: Buffer[] = [];
    let waitingBytes = 0;
    let missing = 0;
    let phase: "startup" | "sasl" | "final" | "ready" = "startup";
    let firstBare = "";
    let serverFirst = "";
    /** Stops reading until `total` bytes are buffered (the rest of an incomplete message). */
    const incomplete = (total: number) => {
      missing = total - buffer.length;
    };
    socket.on("data", (bytes: Buffer) => {
      waiting.push(bytes);
      waitingBytes += bytes.length;
      if (waitingBytes < missing) return;
      buffer = Buffer.concat([buffer, ...waiting]);
      waiting = [];
      waitingBytes = 0;
      missing = 0;
      for (;;) {
        if (phase === "startup") {
          if (buffer.length < 4) return incomplete(4);
          if (buffer.length < buffer.readUInt32BE(0)) return incomplete(buffer.readUInt32BE(0));
          const packet = buffer.subarray(0, buffer.readUInt32BE(0));
          buffer = buffer.subarray(packet.length);
          if (packet.readUInt32BE(4) === 80877102) {
            fake.cancelled.push(Buffer.from(packet.subarray(8)));
            fake.cancelTransports.push(transport);
            if (fake.holdCancels) heldCancels.push(socket);
            else socket.end();
            return;
          }
          fake.startups.push(packet.subarray(8).toString());
          fake.startupTransports.push(transport);
          if (fake.mode === "hangup") {
            socket.destroy();
            return;
          }
          if (fake.mode === "cleartext") {
            socket.write(auth(3));
            return;
          }
          if (fake.mode === "plus-only") {
            socket.write(auth(10, "SCRAM-SHA-256-PLUS\0\0"));
            return;
          }
          if (fake.mode === "trust") {
            loggedIn(socket);
            socket.write(ready());
            phase = "ready";
          } else if (fake.mode === "md5") {
            socket.write(auth(5, Buffer.from([1, 2, 3, 4])));
            return;
          } else {
            socket.write(auth(10, "SCRAM-SHA-256\0\0"));
            phase = "sasl";
          }
          continue;
        }
        if (buffer.length < 5) return incomplete(5);
        if (buffer.length < buffer.readUInt32BE(1) + 1)
          return incomplete(buffer.readUInt32BE(1) + 1);
        const type = String.fromCharCode(buffer[0] as number);
        const body = buffer.subarray(5, buffer.readUInt32BE(1) + 1);
        buffer = buffer.subarray(body.length + 5);
        if (phase === "ready") {
          if (type === "X") {
            if (fake.holdTerminated) fake.terminated.push(socket);
            else socket.end();
            return;
          }
          if (type === "Q") {
            const sql = body.subarray(0, body.length - 1).toString();
            fake.queries.push(sql);
            const answer = fake.answer(sql);
            if (answer) socket.write(answer);
            else fake.held.push({ sql, reply: (bytes) => socket.write(bytes) });
          } else if (type === "S") {
            socket.write(frame("Z", "I"));
          }
          continue;
        }
        if (phase === "sasl") {
          const first = body.subarray(body.indexOf(0) + 5).toString();
          firstBare = first.slice(3);
          const nonce = /r=([^,]+)/.exec(firstBare)?.[1] ?? "";
          serverFirst = `${fake.mode === "extension" ? "m=required," : ""}r=${nonce}${randomBytes(12).toString("base64")},s=${fake.salt.toString("base64")},i=${fake.iterations}`;
          socket.write(auth(11, serverFirst));
          phase = "final";
          continue;
        }
        const final = body.toString();
        const withoutProof = final.slice(0, final.indexOf(",p="));
        const proof = Buffer.from(final.slice(final.indexOf(",p=") + 3), "base64");
        const message = `${firstBare},${serverFirst},${withoutProof}`;
        const password = [...fake.accepted].find((candidate) => {
          const salted = pbkdf2Sync(candidate, fake.salt, fake.iterations, 32, "sha256");
          const stored = createHash("sha256").update(hmac(salted, "Client Key")).digest();
          const signature = hmac(stored, message);
          const key = Buffer.from(proof.map((byte, i) => byte ^ (signature[i] as number)));
          return createHash("sha256").update(key).digest().equals(stored);
        });
        if (password === undefined) {
          fake.logins.refused++;
          socket.end(
            frame(
              "E",
              `SFATAL\0VFATAL\0C28P01\0Mpassword authentication failed for user "${login}"\0\0`,
            ),
          );
          return;
        }
        fake.logins.ok++;
        loggedIn(socket);
        const salted = pbkdf2Sync(password, fake.salt, fake.iterations, 32, "sha256");
        const verifier =
          fake.mode === "bad-signature"
            ? randomBytes(32)
            : hmac(hmac(salted, "Server Key"), message);
        socket.write(Buffer.concat([auth(12, `v=${verifier.toString("base64")}`), ready()]));
        phase = "ready";
      }
    });
  };
  /** TCP: an SSLRequest first (answered as `fake.ssl` says), or the protocol in clear. */
  const negotiate = (socket: Socket) => {
    fake.sockets.add(socket);
    socket.once("close", () => fake.sockets.delete(socket));
    socket.on("error", () => {});
    socket.once("data", (first: Buffer) => {
      socket.pause();
      if (first.length < 8 || first.readUInt32BE(4) !== 80877103 || !certificates) {
        socket.unshift(first);
        serve(socket, "plain");
        socket.resume();
        return;
      }
      fake.sslRequests++;
      if (fake.ssl === "refuse") {
        // as PostgreSQL without TLS: `N`, then the protocol in clear on the same connection
        socket.write("N");
        if (first.length > 8) socket.unshift(first.subarray(8));
        serve(socket, "plain");
        socket.resume();
        return;
      }
      if (fake.ssl === "injected") {
        socket.write("SX");
        return;
      }
      if (fake.ssl === "injected-later") {
        socket.write("S");
        // the client read the `S` alone (it answered with its ClientHello): now plaintext, as a
        // man in the middle would inject it ahead of the server's TLS
        socket.once("data", () => {
          socket.write(Buffer.concat([frame("R", Buffer.alloc(4)), frame("Z", "I")]));
        });
        socket.resume();
        return;
      }
      const pair =
        fake.ssl === "other-ca"
          ? certificates.otherCa
          : fake.ssl === "other-host"
            ? certificates.otherHost
            : fake.ssl === "rotated"
              ? certificates.rotated
              : certificates.trusted;
      socket.write("S");
      const secure = new TLSSocket(socket, {
        isServer: true,
        secureContext: createSecureContext({
          cert: pair.cert,
          key: pair.key,
          ...(fake.ssl === "tls1.1" && {
            minVersion: "TLSv1",
            maxVersion: "TLSv1.1",
            // OpenSSL 3 refuses TLS 1.1 at its default security level: offer it anyway
            ciphers: "DEFAULT:@SECLEVEL=0",
          }),
        }),
      });
      serve(secure, "tls");
    });
  };
  // half-open allowed: a held cancel connection stays open after the kernel's end, unconfirmed
  fake.server = createServer({ allowHalfOpen: true }, (socket) =>
    tcp ? negotiate(socket) : serve(socket, "socket"),
  );
  if (typeof listen === "string") fake.server.listen(listen);
  else fake.server.listen(0, "127.0.0.1");
  await once(fake.server, "listening");
  if (tcp) fake.port = (fake.server.address() as AddressInfo).port;
  return fake;
}
