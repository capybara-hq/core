import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server, type Socket } from "node:net";

/**
 * A PostgreSQL server just large enough for the isolated tier's upstream half: SCRAM-SHA-256 for
 * the `accepted` passwords (or a scripted misbehaviour), then simple queries answered by `answer`
 * (each SQL string is logged in `queries`). For the failure paths a real PostgreSQL cannot be made
 * to take: a failing borrow preparation, a server that forges its signature.
 */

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

export async function startFakePgUpstream(path: string, login: string): Promise<FakePgUpstream> {
  const heldCancels: Socket[] = [];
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
  const serve = (socket: Socket) => {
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
            if (fake.holdCancels) heldCancels.push(socket);
            else socket.end();
            return;
          }
          fake.startups.push(packet.subarray(8).toString());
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
  // half-open allowed: a held cancel connection stays open after the kernel's end, unconfirmed
  fake.server = createServer({ allowHalfOpen: true }, serve);
  fake.server.listen(path);
  await once(fake.server, "listening");
  return fake;
}
