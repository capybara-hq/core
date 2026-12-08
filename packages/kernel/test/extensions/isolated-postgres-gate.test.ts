import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ExtensionDbConnection } from "../../src/db/extension-db.js";
import {
  IsolatedDbCredential,
  RECOVERY_WINDOW_MS,
  refusalWarnings,
  TRANSIENT_BACKOFF_MS,
} from "../../src/extensions/isolated/gate-credential.js";
import {
  type GateSecret,
  GateTokenLimitError,
  MAX_SCRAM_ITERATIONS,
  type PostgresGate,
  scramDerivation,
  startPostgresGate,
} from "../../src/extensions/isolated/postgres-gate.js";

type Mode =
  | "scram"
  | "bad-signature"
  | "extension"
  | "hangup"
  | "trust"
  | "md5"
  | "cleartext"
  | "plus-only";

const LOGIN = "extension_alpha";
const DB = "capybara";
const FIRST = "first-dedicated-password";
const SECOND = "second-dedicated-password";
const THIRD = "third-dedicated-password";
const BACKEND_KEY = Buffer.from([0, 0, 0, 42, 1, 2, 3, 4]);

let directory: string;
let upstreamSocket: string;
let upstream: ReturnType<typeof createServer>;
let gate: PostgresGate;
let credential: IsolatedDbCredential;
let candidates: ExtensionDbConnection[];
let candidateReads: number;
let mode: Mode;
let salt: Buffer;
let iterations: number;
let refusals: string[];
let accepted: Set<string>;
let startupMessages: string[];
let activeUpstream: Set<Socket>;
let logins: { ok: number; refused: number };
let cancelled: Buffer[];
const extraGates: PostgresGate[] = [];

const connection = (password: string, revision: number): ExtensionDbConnection => ({
  login: LOGIN,
  url: `postgresql://${LOGIN}:${password}@localhost/${DB}`,
  separate: true,
  dedicated: true,
  revision,
});

function frame(type: string, body: Buffer | string): Buffer {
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

const startup = (pairs: readonly string[]) => {
  const parameters = Buffer.from(`${pairs.join("\0")}\0\0`);
  const packet = Buffer.alloc(8 + parameters.length);
  packet.writeUInt32BE(packet.length);
  packet.writeUInt32BE(196608, 4);
  parameters.copy(packet, 8);
  return packet;
};
const allowed = () => startup(["user", LOGIN, "database", DB, "client_encoding", "UTF8"]);
const special = (code: number) => {
  const packet = Buffer.alloc(16);
  packet.writeUInt32BE(code === 80877102 ? 16 : 8);
  packet.writeUInt32BE(code, 4);
  return code === 80877102 ? packet : packet.subarray(0, 8);
};

const hmac = (key: Buffer, text: string) => createHmac("sha256", key).update(text).digest();
const ready = () =>
  Buffer.concat([
    auth(0),
    frame("S", "server_version\u000017\u0000"),
    frame("K", BACKEND_KEY),
    frame("Z", "I"),
  ]);

/** A PostgreSQL server enough for the gate: SCRAM-SHA-256 for `accepted` passwords, then echo. */
function serve(socket: Socket) {
  activeUpstream.add(socket);
  socket.once("close", () => activeUpstream.delete(socket));
  socket.on("error", () => {});
  let buffer = Buffer.alloc(0);
  let phase: "startup" | "sasl" | "final" | "ready" = "startup";
  let firstBare = "";
  let serverFirst = "";
  socket.on("data", (bytes: Buffer) => {
    if (phase === "ready") {
      socket.write(bytes);
      return;
    }
    buffer = Buffer.concat([buffer, bytes]);
    for (;;) {
      if (phase === "startup") {
        if (buffer.length < 4 || buffer.length < buffer.readUInt32BE(0)) return;
        const packet = buffer.subarray(0, buffer.readUInt32BE(0));
        buffer = buffer.subarray(packet.length);
        if (packet.readUInt32BE(4) === 80877102) {
          cancelled.push(Buffer.from(packet.subarray(8)));
          socket.end();
          return;
        }
        startupMessages.push(packet.subarray(8).toString());
        if (mode === "hangup") {
          socket.destroy();
          return;
        }
        if (mode === "trust") {
          socket.write(ready());
          phase = "ready";
        } else if (mode === "md5") socket.write(auth(5, Buffer.from([1, 2, 3, 4])));
        else if (mode === "cleartext") socket.write(auth(3));
        else if (mode === "plus-only") socket.write(auth(10, "SCRAM-SHA-256-PLUS\0\0"));
        else {
          socket.write(auth(10, "SCRAM-SHA-256\0\0"));
          phase = "sasl";
        }
        continue;
      }
      if (buffer.length < 5 || buffer.length < buffer.readUInt32BE(1) + 1) return;
      const body = buffer.subarray(5, buffer.readUInt32BE(1) + 1);
      buffer = buffer.subarray(body.length + 5);
      if (phase === "sasl") {
        const mechanism = body.subarray(0, body.indexOf(0)).toString();
        const first = body.subarray(body.indexOf(0) + 5).toString();
        if (mechanism !== "SCRAM-SHA-256" || !first.startsWith("n,,")) throw new Error(first);
        firstBare = first.slice(3);
        const nonce = /r=([^,]+)/.exec(firstBare)?.[1] ?? "";
        serverFirst = `${mode === "extension" ? "m=required," : ""}r=${nonce}${randomBytes(12).toString("base64")},s=${salt.toString("base64")},i=${iterations}`;
        socket.write(auth(11, serverFirst));
        phase = "final";
        continue;
      }
      const final = body.toString();
      const withoutProof = final.slice(0, final.indexOf(",p="));
      const proof = Buffer.from(final.slice(final.indexOf(",p=") + 3), "base64");
      const message = `${firstBare},${serverFirst},${withoutProof}`;
      const password = [...accepted].find((candidate) => {
        const salted = pbkdf2Sync(candidate, salt, iterations, 32, "sha256");
        const stored = createHash("sha256").update(hmac(salted, "Client Key")).digest();
        const signature = hmac(stored, message);
        const key = Buffer.from(proof.map((byte, i) => byte ^ (signature[i] as number)));
        return createHash("sha256").update(key).digest().equals(stored);
      });
      if (password === undefined) {
        logins.refused++;
        socket.end(
          frame(
            "E",
            `SFATAL\0VFATAL\0C28P01\0Mpassword authentication failed for user "${LOGIN}"\0\0`,
          ),
        );
        return;
      }
      logins.ok++;
      const salted = pbkdf2Sync(password, salt, iterations, 32, "sha256");
      const verifier =
        mode === "bad-signature" ? randomBytes(32) : hmac(hmac(salted, "Server Key"), message);
      socket.write(Buffer.concat([auth(12, `v=${verifier.toString("base64")}`), ready()]));
      phase = "ready";
      return;
    }
  });
}

beforeEach(async () => {
  directory = await mkdtemp(join("/tmp", "cap-pg-gate-"));
  upstreamSocket = join(directory, ".s.PGSQL.5432");
  mode = "scram";
  salt = randomBytes(16);
  iterations = 4096;
  refusals = [];
  accepted = new Set([FIRST]);
  startupMessages = [];
  cancelled = [];
  activeUpstream = new Set();
  logins = { ok: 0, refused: 0 };
  candidates = [connection(FIRST, 1)];
  candidateReads = 0;
  upstream = createServer(serve);
  upstream.listen(upstreamSocket);
  await once(upstream, "listening");
  credential = new IsolatedDbCredential(LOGIN, connection(FIRST, 1), {
    candidates: async () => {
      candidateReads++;
      return candidates;
    },
  });
  gate = await startPostgresGate({
    directory,
    upstreamSocket,
    login: LOGIN,
    database: DB,
    credential,
    onRefusal: (reason) => refusals.push(reason),
  });
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all([gate?.close(), ...extraGates.splice(0).map((other) => other.close())]);
  for (const socket of activeUpstream) socket.destroy();
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
  await rm(directory, { recursive: true, force: true });
});

interface Child {
  socket: Socket;
  outcome: "ready" | "error" | "closed";
  /** The SQLSTATE and message of an ErrorResponse. */
  error?: { code: string; message: string };
  messages: { type: string; body: Buffer }[];
  received: Buffer;
}

/** A child connection: startup, the token as its password, then the gate's answer. */
async function child(
  token: string | undefined,
  on: PostgresGate = gate,
  packet = allowed(),
): Promise<Child> {
  const socket = createConnection(on.socket);
  socket.on("error", () => {});
  await once(socket, "connect");
  const result: Child = {
    socket,
    outcome: "closed",
    messages: [],
    received: Buffer.alloc(0),
  };
  return new Promise<Child>((resolve) => {
    let buffer = Buffer.alloc(0);
    const done = (outcome: Child["outcome"]) => {
      socket.off("data", receive);
      result.outcome = outcome;
      resolve(result);
    };
    const receive = (bytes: Buffer) => {
      result.received = Buffer.concat([result.received, bytes]);
      buffer = Buffer.concat([buffer, bytes]);
      while (buffer.length >= 5 && buffer.length >= buffer.readUInt32BE(1) + 1) {
        const type = String.fromCharCode(buffer[0] as number);
        const body = buffer.subarray(5, buffer.readUInt32BE(1) + 1);
        buffer = buffer.subarray(body.length + 5);
        result.messages.push({ type, body });
        if (type === "R" && body.readUInt32BE(0) === 3) {
          socket.write(frame("p", `${token ?? ""}\0`));
        } else if (type === "E") {
          const fields = new Map(
            body
              .toString()
              .split("\0")
              .filter(Boolean)
              .map((field) => [field[0], field.slice(1)]),
          );
          result.error = { code: fields.get("C") ?? "", message: fields.get("M") ?? "" };
          return done("error");
        } else if (type === "Z") return done("ready");
      }
    };
    socket.on("data", receive);
    socket.once("close", () => done("closed"));
    socket.write(packet);
  });
}

async function echo(socket: Socket, text: string): Promise<string> {
  const reply = once(socket, "data");
  socket.write(text);
  return Buffer.from((await reply)[0]).toString();
}

function expectNoPassword(...children: Child[]) {
  for (const { received } of children) {
    for (const password of [FIRST, SECOND, THIRD]) {
      expect(received.includes(password)).toBe(false);
      expect(received.includes(Buffer.from(password).toString("base64"))).toBe(false);
    }
  }
}

it("admits a lane token, logs in upstream by SCRAM and relays with a normalized startup", async () => {
  const connected = await child(gate.issueToken());
  expect(connected.outcome).toBe("ready");
  expect(connected.messages.map(({ type }) => type)).toEqual(["R", "R", "S", "K", "Z"]);
  expect(startupMessages).toEqual([
    "user\0extension_alpha\0database\0capybara\0application_name\0capybara-extension\0client_encoding\0UTF8\0\0",
  ]);
  // the child sees the process id, not the backend's cancel secret
  const key = connected.messages.find(({ type }) => type === "K")?.body;
  expect(key?.subarray(0, 4)).toEqual(BACKEND_KEY.subarray(0, 4));
  expect(key?.subarray(4)).not.toEqual(BACKEND_KEY.subarray(4));
  expect(await echo(connected.socket, "relayed")).toBe("relayed");
  expectNoPassword(connected);
  const closed = once(connected.socket, "close");
  await Promise.all([gate.close(), gate.close()]);
  await closed;
  // closing the gate cancels the backend with the real key it kept
  expect(cancelled).toEqual([BACKEND_KEY]);
  await expect(lstat(gate.socket)).rejects.toMatchObject({ code: "ENOENT" });
  expect(() => gate.issueToken()).toThrow();
});

it.each([
  ["a different login", startup(["user", "extension_beta", "database", DB])],
  ["a different database", startup(["user", LOGIN, "database", "postgres"])],
  ["a repeated identity parameter", startup(["user", LOGIN, "database", DB, "user", LOGIN])],
  ["startup connection options", startup(["user", LOGIN, "database", DB, "options", "extra"])],
  ["replication", startup(["user", LOGIN, "database", DB, "replication", "true"])],
  ["an oversized startup header", Buffer.from([0, 0, 8, 1, 0, 3, 0, 0])],
  ["an SSL request", special(80877103)],
  ["a GSSAPI encryption request", special(80877104)],
  ["a cancel request", special(80877102)],
])("refuses %s before asking for a token or opening any upstream connection", async (_, packet) => {
  const refused = await child(gate.issueToken(), gate, packet);
  expect(refused.outcome).toBe("closed");
  expect(refused.messages).toEqual([]);
  expect(startupMessages).toEqual([]);
  expect(cancelled).toEqual([]);
  expect(activeUpstream.size).toBe(0);
});

it("refuses a forged, a replayed and another lane's token without an upstream connection", async () => {
  const forged = await child(randomBytes(32).toString("base64url"));
  expect(forged.outcome).toBe("error");
  expect(forged.error).toEqual({
    code: "28000",
    message: "The isolated PostgreSQL gate refused the token",
  });
  expect(startupMessages).toHaveLength(0);

  const token = gate.issueToken();
  const first = await child(token);
  expect(first.outcome).toBe("ready");
  const replayed = await child(token);
  expect(replayed.outcome).toBe("error");
  expect(replayed.error?.code).toBe("28000");
  expect(startupMessages).toHaveLength(1);

  const other = await startPostgresGate({
    directory,
    upstreamSocket,
    login: LOGIN,
    database: DB,
    credential,
  });
  extraGates.push(other);
  const foreign = other.issueToken();
  const crossed = await child(foreign);
  expect(crossed.outcome).toBe("error");
  expect(startupMessages).toHaveLength(1);
  // a refused presentation on another gate does not spend it on its own gate
  expect((await child(foreign, other)).outcome).toBe("ready");
  expect(await child("")).toMatchObject({ outcome: "error", error: { code: "28000" } });
  expect(startupMessages).toHaveLength(2);
});

it("bounds a lane's unused tokens and expires them", async () => {
  // the monotonic clock: a wall clock change neither expires nor revives a token
  vi.useFakeTimers({ toFake: ["performance"] });
  const tokens = Array.from({ length: 4 }, () => gate.issueToken());
  expect(new Set(tokens).size).toBe(4);
  expect(() => gate.issueToken()).toThrow(GateTokenLimitError);
  vi.advanceTimersByTime(10_001);
  expect((await child(tokens[0])).error?.code).toBe("28000");
  // expired tokens no longer count against the bound
  const fresh = gate.issueToken();
  expect((await child(fresh)).outcome).toBe("ready");
});

it.each(["trust", "md5", "cleartext", "plus-only"] as const)(
  "refuses upstream authentication other than SCRAM-SHA-256 (%s)",
  async (method) => {
    mode = method;
    const refused = await child(gate.issueToken());
    expect(refused.outcome).toBe("error");
    expect(refused.error).toEqual({
      code: "28000",
      message: "The isolated PostgreSQL gate supports only SCRAM-SHA-256 authentication upstream",
    });
    expect(
      refused.messages.some(({ type, body }) => type === "R" && body.readUInt32BE(0) === 0),
    ).toBe(false);
    expect(refusals).toEqual(["unsupported_method"]);
  },
);

it.each([
  ["bad-signature", "server_signature"],
  ["extension", "scram_extension"],
] as const)(
  "refuses before relaying when the SCRAM exchange fails (%s)",
  async (server, reason) => {
    mode = server;
    const refused = await child(gate.issueToken());
    expect(refused.outcome).toBe("error");
    expect(refused.error).toEqual({
      code: "28000",
      message: "The isolated PostgreSQL gate refused the upstream login",
    });
    expect(refused.messages.map(({ type }) => type)).toEqual(["R", "E"]);
    expect(refusals).toEqual([reason]);
    // the server, not the credential: nothing to recover
    expect(candidateReads).toBe(0);
  },
);

it("refuses a verifier above the iteration cap without deriving a key", async () => {
  const derive = vi.spyOn(scramDerivation, "derive");
  // ALTER ROLE CURRENT_USER PASSWORD 'SCRAM-SHA-256$1000000:…' by the extension itself
  iterations = 1_000_000;
  const refused = await child(gate.issueToken());
  expect(refused.error).toEqual({
    code: "28000",
    message: "The isolated PostgreSQL gate refused the upstream login",
  });
  expect(derive).not.toHaveBeenCalled();
  // one bounded recovery read the row; its probe was refused the same way
  expect(candidateReads).toBe(1);
  expect(refusals).toEqual(["iterations", "iterations"]);
  expect(logins).toEqual({ ok: 0, refused: 0 });
  expect(MAX_SCRAM_ITERATIONS).toBe(16_384);
});

it("derives a stable verifier once and refuses a replaced one without deriving", async () => {
  const derive = vi.spyOn(scramDerivation, "derive");
  for (let i = 0; i < 3; i++) {
    const session = await child(gate.issueToken());
    expect(session.outcome).toBe("ready");
    session.socket.destroy();
    await once(session.socket, "close");
  }
  expect(derive).toHaveBeenCalledTimes(1);
  // the verifier changed without a rotation (the extension or a reconcile reset it): refused
  // without deriving, then one recovery re-reads the row and derives the re-verified secret
  salt = randomBytes(16);
  const healed = await child(gate.issueToken());
  expect(healed.outcome).toBe("ready");
  expect(refusals).toEqual(["verifier_changed"]);
  expect(candidateReads).toBe(1);
  expect(derive).toHaveBeenCalledTimes(2);
  healed.socket.destroy();
  await once(healed.socket, "close");
  // a second change inside the recovery window gets the cached failure: no row read, no derivation
  salt = randomBytes(16);
  const refused = await child(gate.issueToken());
  expect(refused.error?.code).toBe("28000");
  expect(candidateReads).toBe(1);
  expect(derive).toHaveBeenCalledTimes(2);
});

it("bounds recoveries to one per window for each revision credential", async () => {
  let now = 0;
  const bounded = new IsolatedDbCredential(
    LOGIN,
    connection(FIRST, 1),
    {
      candidates: async () => {
        candidateReads++;
        return candidates;
      },
    },
    { now: () => now, jitter: () => 1_000 },
  );
  const other = await startPostgresGate({
    directory,
    upstreamSocket,
    login: LOGIN,
    database: DB,
    credential: bounded,
  });
  extraGates.push(other);
  accepted = new Set();
  candidates = [connection(SECOND, 2)];
  const attempt = async () => {
    const session = await child(other.issueToken(), other);
    session.socket.destroy();
    await once(session.socket, "close");
    return session;
  };
  for (let i = 0; i < 4; i++) expect((await attempt()).error?.code).toBe("28P01");
  // four failed logins, one row read and one probe
  expect(candidateReads).toBe(1);
  expect(logins.refused).toBe(4 + 1);
  now += RECOVERY_WINDOW_MS + 999;
  await attempt();
  expect(candidateReads).toBe(1);
  now += 2;
  await attempt();
  expect(candidateReads).toBe(2);
});

it("opens new connections with a pushed rotation while an open one finishes", async () => {
  const open = await child(gate.issueToken());
  expect(open.outcome).toBe("ready");
  // ALTER ROLE … PASSWORD: the open session stays, new logins need the promoted password
  accepted = new Set([SECOND]);
  candidates = [connection(SECOND, 2)];
  await credential.refresh(2);
  expect(credential.revision).toBe(2);
  const fresh = await child(gate.issueToken());
  expect(fresh.outcome).toBe("ready");
  expect(await echo(open.socket, "still open")).toBe("still open");
  expect(logins).toEqual({ ok: 2, refused: 0 });
  // an older or equal revision is not a rotation
  await credential.refresh(2);
  expect(candidateReads).toBe(1);
  expectNoPassword(open, fresh);
});

it("re-reads the candidates once on a refused password, the current then the pending one", async () => {
  // a rotation this replica missed: the row's current is 2 and its pending is 3
  accepted = new Set([THIRD]);
  candidates = [connection(SECOND, 2), connection(THIRD, 3)];
  const [one, two] = await Promise.all([child(gate.issueToken()), child(gate.issueToken())]);
  expect(one.outcome).toBe("ready");
  expect(two.outcome).toBe("ready");
  expect(credential.revision).toBe(3);
  // both sessions shared one recovery
  expect(candidateReads).toBe(1);
  expect(logins.refused).toBe(3);
  // another lane of the revision shares the credential and logs in with the recovered password
  const other = await startPostgresGate({
    directory,
    upstreamSocket,
    login: LOGIN,
    database: DB,
    credential,
  });
  extraGates.push(other);
  const later = await child(other.issueToken(), other);
  expect(later.outcome).toBe("ready");
  expect(candidateReads).toBe(1);
  expect(logins.refused).toBe(3);
  expectNoPassword(one, two, later);
});

it("forwards PostgreSQL's refusal when no candidate authenticates", async () => {
  accepted = new Set();
  candidates = [connection(SECOND, 2)];
  const refused = await child(gate.issueToken());
  expect(refused.outcome).toBe("error");
  expect(refused.error).toEqual({
    code: "28P01",
    message: `password authentication failed for user "${LOGIN}"`,
  });
  expect(candidateReads).toBe(1);
  expect(credential.revision).toBe(1);
  expectNoPassword(refused);
});

it("owes the verifier reassert through the host's recovery when no candidate authenticates", async () => {
  const exhausted = vi.fn(async () => {});
  const owed = new IsolatedDbCredential(LOGIN, connection(FIRST, 1), {
    candidates: async () => [connection(SECOND, 2)],
    // the host's split-mode recovery (`ExtensionHost.credentialRecovery`): its bound and the
    // owed reconcile that re-asserts the verifier
    recovery: { admit: () => true, exhausted },
  });
  const other = await startPostgresGate({
    directory,
    upstreamSocket,
    login: LOGIN,
    database: DB,
    credential: owed,
  });
  extraGates.push(other);
  accepted = new Set();
  const refused = await child(other.issueToken(), other);
  expect(refused.error?.code).toBe("28P01");
  expect(exhausted).toHaveBeenCalledOnce();
});

it("never recovers without a credential source (single mode)", async () => {
  const fixed = new IsolatedDbCredential(LOGIN, connection(FIRST, 1));
  await fixed.refresh(5);
  expect(fixed.revision).toBe(1);
  await expect(fixed.recover(fixed.current(), async () => true)).resolves.toBeUndefined();
  fixed.close();
  expect(() => fixed.current()).toThrow("closed");
  expect(fixed.revision).toBeUndefined();
  expect(() => new IsolatedDbCredential("another_login", connection(FIRST, 1))).toThrow();
  expect(
    () =>
      new IsolatedDbCredential(LOGIN, {
        ...connection(FIRST, 1),
        url: `postgresql://${LOGIN}@localhost/${DB}`,
      }),
  ).toThrow();
});

it("bounds the child lane to two upstream sessions and two waiting sockets", async () => {
  const sessions = await Promise.all([child(gate.issueToken()), child(gate.issueToken())]);
  expect(sessions.map(({ outcome }) => outcome)).toEqual(["ready", "ready"]);
  const waiting = [createConnection(gate.socket), createConnection(gate.socket)];
  try {
    await Promise.all(waiting.map((socket) => once(socket, "connect")));
    const excess = createConnection(gate.socket);
    excess.on("error", () => {});
    await new Promise<void>((resolve) => excess.once("close", () => resolve()));
    expect(activeUpstream.size).toBe(2);
    expect(waiting.every((socket) => !socket.destroyed)).toBe(true);
  } finally {
    for (const socket of waiting) socket.destroy();
  }
});

it("warns once per reason per window and reports the suppressed count with the next line", () => {
  let now = 0;
  const lines: [string, number][] = [];
  const warn = refusalWarnings(
    (reason, suppressed) => lines.push([reason, suppressed]),
    () => now,
  );
  for (let i = 0; i < 5; i++) warn("verifier_changed");
  warn("iterations");
  expect(lines).toEqual([
    ["verifier_changed", 0],
    ["iterations", 0],
  ]);
  now += RECOVERY_WINDOW_MS;
  warn("verifier_changed");
  expect(lines.at(-1)).toEqual(["verifier_changed", 4]);
});

it("aborts a running recovery's probes when the revision's credential closes", async () => {
  let probeSignal: AbortSignal | undefined;
  let started!: () => void;
  const probing = new Promise<void>((resolve) => {
    started = resolve;
  });
  const recovery = credential.recover(credential.current(), (_secret, signal) => {
    probeSignal = signal;
    started();
    return new Promise<boolean>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
  });
  await probing;
  expect(probeSignal?.aborted).toBe(false);
  credential.close();
  expect(probeSignal?.aborted).toBe(true);
  // an aborted probe is no verdict; a closed credential recovers nothing
  await expect(recovery).resolves.toBeUndefined();
});

it("warns when an upstream login fails without a refusal, never silently", async () => {
  mode = "hangup";
  const failed = await child(gate.issueToken());
  expect(failed.outcome).toBe("closed");
  expect(refusals).toEqual(["upstream_failed"]);
});

it("tries the pending password after a transient error on the current one", async () => {
  candidates = [connection(SECOND, 2), connection(THIRD, 3)];
  const tried: (number | undefined)[] = [];
  const found = await credential.recover(credential.current(), async (secret) => {
    tried.push(secret.revision);
    if (secret.revision === 2) throw new Error("connect ECONNRESET");
    return true;
  });
  expect(tried).toEqual([2, 3]);
  expect(found?.revision).toBe(3);
  expect(credential.revision).toBe(3);
});

it("backs off briefly, not for the full window, when the probes only erred", async () => {
  let now = 0;
  const timed = new IsolatedDbCredential(
    LOGIN,
    connection(FIRST, 1),
    {
      candidates: async () => {
        candidateReads++;
        return candidates;
      },
    },
    { now: () => now, jitter: () => 1_000 },
  );
  candidates = [connection(SECOND, 2), connection(THIRD, 3)];
  const tried: (number | undefined)[] = [];
  // e.g. 53300: the child exhausted its own connection limit
  const erring = async (secret: GateSecret) => {
    tried.push(secret.revision);
    throw new Error("too many connections");
  };
  await expect(timed.recover(timed.current(), erring)).resolves.toBeUndefined();
  // both candidates were tried, then a short backoff (5 s plus a fifth of the jitter)
  expect(tried).toEqual([2, 3]);
  expect(candidateReads).toBe(1);
  for (let i = 0; i < 5; i++) {
    await expect(timed.recover(timed.current(), erring)).resolves.toBeUndefined();
  }
  expect(candidateReads).toBe(1);
  now += TRANSIENT_BACKOFF_MS + 199;
  await timed.recover(timed.current(), erring);
  expect(candidateReads).toBe(1);
  now += 2;
  // after the backoff a verdict (authenticated) arms the full window
  await expect(timed.recover(timed.current(), async () => true)).resolves.toMatchObject({
    revision: 2,
  });
  expect(candidateReads).toBe(2);
  now += TRANSIENT_BACKOFF_MS + 1_000;
  await expect(timed.recover(timed.current(), async () => true)).resolves.toBeUndefined();
  expect(candidateReads).toBe(2);
  now += RECOVERY_WINDOW_MS;
  await timed.recover(timed.current(), async () => false);
  expect(candidateReads).toBe(3);
  // a failed row read backs off briefly too
  const unreadable = new IsolatedDbCredential(
    LOGIN,
    connection(FIRST, 1),
    {
      candidates: async () => {
        candidateReads++;
        throw new Error("connection terminated");
      },
    },
    { now: () => now, jitter: () => 0 },
  );
  await expect(unreadable.recover(unreadable.current(), async () => true)).rejects.toThrow();
  await expect(unreadable.recover(unreadable.current(), async () => true)).resolves.toBeUndefined();
  expect(candidateReads).toBe(4);
  now += TRANSIENT_BACKOFF_MS;
  await expect(unreadable.recover(unreadable.current(), async () => true)).rejects.toThrow();
  expect(candidateReads).toBe(5);
});
