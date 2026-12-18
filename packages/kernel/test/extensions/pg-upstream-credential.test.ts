import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ExtensionDbConnection } from "../../src/db/extension-db.js";
import {
  IsolatedDbCredential,
  RECOVERY_WINDOW_MS,
  refusalWarnings,
  TRANSIENT_BACKOFF_MS,
} from "../../src/extensions/isolated/pg-credential.js";
import {
  type PgLaneSocket,
  PgLeaseLimitError,
  type PgMultiplexer,
  startPgMultiplexer,
} from "../../src/extensions/isolated/pg-multiplexer.js";
import {
  MAX_SCRAM_ITERATIONS,
  type PgUpstreamSecret,
  scramDerivation,
} from "../../src/extensions/isolated/pg-upstream.js";
import {
  FAKE_BACKEND_KEY,
  type FakePgUpstream,
  frame,
  startFakePgUpstream,
} from "../helpers/fake-pg-upstream.js";

// The isolated tier's upstream login and its credential (plan task 3.1a; ported from the per-lane
// gate): the client handshake on a lane socket, the kernel's own SCRAM-SHA-256 login with its
// iteration cap and verifier pinning, and the revision credential's bounded rotation recovery.
// Each `attempt` starts a fresh multiplexer of the shared credential, so it is exactly one
// upstream login, as the gate's per-connection login was.
const LOGIN = "extension_alpha";
const DB = "capybara";
const FIRST = "first-dedicated-password";
const SECOND = "second-dedicated-password";
const THIRD = "third-dedicated-password";

let directory: string;
let upstreamSocket: string;
let fake: FakePgUpstream;
let credential: IsolatedDbCredential;
let candidates: ExtensionDbConnection[];
let candidateReads: number;
let refusals: string[];
const multiplexers: PgMultiplexer[] = [];
const leases: AbortController[] = [];

const connection = (password: string, revision: number): ExtensionDbConnection => ({
  login: LOGIN,
  url: `postgresql://${LOGIN}:${password}@localhost/${DB}`,
  separate: true,
  dedicated: true,
  revision,
});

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

beforeEach(async () => {
  directory = await mkdtemp(join("/tmp", "cap-pg-cred-"));
  upstreamSocket = join(directory, ".s.PGSQL.5432");
  fake = await startFakePgUpstream(upstreamSocket, LOGIN);
  fake.accepted.add(FIRST);
  refusals = [];
  candidates = [connection(FIRST, 1)];
  candidateReads = 0;
  credential = new IsolatedDbCredential(LOGIN, connection(FIRST, 1), {
    candidates: async () => {
      candidateReads++;
      return candidates;
    },
  });
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const controller of leases.splice(0)) controller.abort();
  await Promise.all(multiplexers.splice(0).map((mux) => mux.close()));
  await fake.close();
  await rm(directory, { recursive: true, force: true });
});

async function laneOf(source: IsolatedDbCredential = credential): Promise<PgLaneSocket> {
  const mux = await startPgMultiplexer({
    directory,
    upstream: { kind: "socket", path: upstreamSocket, port: 5432 },
    login: LOGIN,
    database: DB,
    schema: "plugin_alpha",
    credential: source,
    rls: "enforce",
    limits: () => ({
      backendsPerLogin: 4,
      backendIdleMs: 60_000,
      statementTimeoutMs: 60_000,
      idleInTransactionMs: 60_000,
    }),
    onRefusal: (reason) => refusals.push(reason),
  });
  multiplexers.push(mux);
  return mux.openLane(randomUUID());
}

function leaseOn(lane: PgLaneSocket): string {
  const controller = new AbortController();
  leases.push(controller);
  return lane.lease({ orgId: "org-a", principal: "service", signal: controller.signal });
}

interface Child {
  socket: Socket;
  outcome: "ready" | "error" | "closed";
  error?: { code: string; message: string };
  messages: { type: string; body: Buffer }[];
  received: Buffer;
}

/** A child connection on `lane`: startup, `token` as its password, then the answer. */
async function child(
  lane: PgLaneSocket,
  token: string | undefined,
  packet = allowed(),
): Promise<Child> {
  const socket = createConnection(lane.socket);
  socket.on("error", () => {});
  await once(socket, "connect");
  const result: Child = { socket, outcome: "closed", messages: [], received: Buffer.alloc(0) };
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

/** One fresh upstream login: a new multiplexer of `source`, a child on its lane. */
async function attempt(source: IsolatedDbCredential = credential): Promise<Child> {
  const lane = await laneOf(source);
  return child(lane, leaseOn(lane));
}

function expectNoPassword(...children: Child[]) {
  for (const { received } of children) {
    for (const password of [FIRST, SECOND, THIRD]) {
      expect(received.includes(password)).toBe(false);
      expect(received.includes(Buffer.from(password).toString("base64"))).toBe(false);
    }
  }
}

it("admits a lease token, logs in upstream by SCRAM with a normalized startup, keeps the real key", async () => {
  const connected = await attempt();
  expect(connected.outcome).toBe("ready");
  expect(connected.messages.map(({ type }) => type)).toEqual(["R", "R", "S", "S", "K", "Z"]);
  expect(fake.startups).toEqual([
    "user\0extension_alpha\0database\0capybara\0application_name\0capybara-extension\0client_encoding\0UTF8\0\0",
  ]);
  // the child gets a fake backend key: cancel goes through the kernel only
  const key = connected.messages.find(({ type }) => type === "K")?.body;
  expect(key?.equals(FAKE_BACKEND_KEY)).toBe(false);
  expectNoPassword(connected);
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
  ["a cancel request for no connection", special(80877102)],
])("refuses %s before asking for a token or opening any upstream connection", async (_, packet) => {
  const lane = await laneOf();
  const refused = await child(lane, leaseOn(lane), packet);
  expect(refused.outcome).toBe("closed");
  expect(refused.messages).toEqual([]);
  expect(fake.startups).toEqual([]);
  expect(fake.cancelled).toEqual([]);
});

it("refuses a forged, a replayed and another lane's token without an upstream connection", async () => {
  const lane = await laneOf();
  const forged = await child(lane, randomBytes(32).toString("base64url"));
  expect(forged.error).toEqual({
    code: "28000",
    message: "The isolated PostgreSQL lane refused the lease token",
  });
  expect(fake.startups).toHaveLength(0);
  const token = leaseOn(lane);
  expect((await child(lane, token)).outcome).toBe("ready");
  expect((await child(lane, token)).error?.code).toBe("28000");
  expect(fake.startups).toHaveLength(1);
  const other = await laneOf();
  const foreign = leaseOn(other);
  expect((await child(lane, foreign)).error?.code).toBe("28000");
  // a refused presentation on another lane does not spend it on its own lane
  expect((await child(other, foreign)).outcome).toBe("ready");
  expect((await child(lane, "")).error?.code).toBe("28000");
});

it("bounds a lane's unused tokens and expires them", async () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  const lane = await laneOf();
  const tokens = Array.from({ length: 32 }, () => leaseOn(lane));
  expect(new Set(tokens).size).toBe(32);
  expect(() => leaseOn(lane)).toThrow(PgLeaseLimitError);
  vi.advanceTimersByTime(10_001);
  expect((await child(lane, tokens[0])).error?.code).toBe("28000");
  expect((await child(lane, leaseOn(lane))).outcome).toBe("ready");
});

it.each(["trust", "md5", "cleartext", "plus-only"] as const)(
  "refuses upstream authentication other than SCRAM-SHA-256 (%s)",
  async (method) => {
    fake.mode = method;
    const refused = await attempt();
    expect(refused.error).toEqual({
      code: "08006",
      message: "The isolated PostgreSQL pool is unavailable",
    });
    expect(refusals).toEqual(["unsupported_method"]);
  },
);

it.each([
  ["bad-signature", "server_signature"],
  ["extension", "scram_extension"],
] as const)("refuses when the SCRAM exchange fails (%s)", async (server, reason) => {
  fake.mode = server;
  const refused = await attempt();
  expect(refused.error?.code).toBe("08006");
  expect(refusals).toEqual([reason]);
  // the server, not the credential: nothing to recover
  expect(candidateReads).toBe(0);
});

it("refuses a verifier above the iteration cap without deriving a key", async () => {
  const derive = vi.spyOn(scramDerivation, "derive");
  fake.iterations = 1_000_000;
  const refused = await attempt();
  expect(refused.error?.code).toBe("08006");
  expect(derive).not.toHaveBeenCalled();
  expect(candidateReads).toBe(1);
  expect(refusals).toEqual(["iterations", "iterations"]);
  expect(fake.logins).toEqual({ ok: 0, refused: 0 });
  expect(MAX_SCRAM_ITERATIONS).toBe(16_384);
});

it("derives a stable verifier once and refuses a replaced one without deriving", async () => {
  const derive = vi.spyOn(scramDerivation, "derive");
  for (let i = 0; i < 3; i++) expect((await attempt()).outcome).toBe("ready");
  expect(derive).toHaveBeenCalledTimes(1);
  fake.salt = randomBytes(16);
  expect((await attempt()).outcome).toBe("ready");
  expect(refusals).toEqual(["verifier_changed"]);
  expect(candidateReads).toBe(1);
  expect(derive).toHaveBeenCalledTimes(2);
  // a second change inside the recovery window gets the cached failure
  fake.salt = randomBytes(16);
  expect((await attempt()).error?.code).toBe("08006");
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
  fake.accepted = new Set();
  candidates = [connection(SECOND, 2)];
  for (let i = 0; i < 4; i++) expect((await attempt(bounded)).error?.code).toBe("08006");
  expect(candidateReads).toBe(1);
  expect(fake.logins.refused).toBe(4 + 1);
  now += RECOVERY_WINDOW_MS + 999;
  await attempt(bounded);
  expect(candidateReads).toBe(1);
  now += 2;
  await attempt(bounded);
  expect(candidateReads).toBe(2);
});

it("logs in with a pushed rotation while an open connection stays", async () => {
  const open = await attempt();
  expect(open.outcome).toBe("ready");
  fake.accepted = new Set([SECOND]);
  candidates = [connection(SECOND, 2)];
  await credential.refresh(2);
  expect(credential.revision).toBe(2);
  expect((await attempt()).outcome).toBe("ready");
  expect(open.socket.destroyed).toBe(false);
  expect(fake.logins).toEqual({ ok: 2, refused: 0 });
  await credential.refresh(2);
  expect(candidateReads).toBe(1);
});

it("re-reads the candidates once on a refused password, the current then the pending one", async () => {
  fake.accepted = new Set([THIRD]);
  candidates = [connection(SECOND, 2), connection(THIRD, 3)];
  const [one, two] = await Promise.all([attempt(), attempt()]);
  expect(one.outcome).toBe("ready");
  expect(two.outcome).toBe("ready");
  expect(credential.revision).toBe(3);
  expect(candidateReads).toBe(1);
  expect((await attempt()).outcome).toBe("ready");
  expect(candidateReads).toBe(1);
  expectNoPassword(one, two);
});

it("refuses the client when no candidate authenticates, without naming a password", async () => {
  fake.accepted = new Set();
  candidates = [connection(SECOND, 2)];
  const refused = await attempt();
  expect(refused.error?.code).toBe("08006");
  expect(candidateReads).toBe(1);
  expect(credential.revision).toBe(1);
  expectNoPassword(refused);
});

it("owes the verifier reassert through the host's recovery when no candidate authenticates", async () => {
  const exhausted = vi.fn(async () => {});
  const owed = new IsolatedDbCredential(LOGIN, connection(FIRST, 1), {
    candidates: async () => [connection(SECOND, 2)],
    recovery: { admit: () => true, exhausted },
  });
  fake.accepted = new Set();
  expect((await attempt(owed)).error?.code).toBe("08006");
  expect(exhausted).toHaveBeenCalledOnce();
});

it("warns when an upstream login fails without a refusal, never silently", async () => {
  fake.mode = "hangup";
  expect((await attempt()).error?.code).toBe("08006");
  expect(refusals).toEqual(["upstream_failed"]);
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
  await expect(recovery).resolves.toBeUndefined();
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
  const erring = async (secret: PgUpstreamSecret) => {
    tried.push(secret.revision);
    throw new Error("too many connections");
  };
  await expect(timed.recover(timed.current(), erring)).resolves.toBeUndefined();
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
