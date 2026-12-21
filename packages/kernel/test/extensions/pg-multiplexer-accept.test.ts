import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { type Duplex, duplexPair } from "node:stream";
import { afterEach, beforeEach, expect, it } from "vitest";
import { IsolatedDbCredential } from "../../src/extensions/isolated/pg-credential.js";
import {
  type PgLaneSocket,
  type PgMultiplexer,
  startPgMultiplexer,
} from "../../src/extensions/isolated/pg-multiplexer.js";
import { type FakePgUpstream, frame, startFakePgUpstream } from "../helpers/fake-pg-upstream.js";

// A lane served through `accept(stream)` instead of its Unix socket (Kubernetes isolation spec
// §3): a backend that cannot share a socket with the sandbox hands the multiplexer the child's
// streams, and the lane admits and authenticates them exactly as it does its socket's.
const LOGIN = "extension_alpha";
const DB = "capybara";
const PASSWORD = "dedicated-password";

let directory: string;
let fake: FakePgUpstream;
let mux: PgMultiplexer;
const leases: AbortController[] = [];

beforeEach(async () => {
  directory = await mkdtemp(join("/tmp", "cap-pg-accept-"));
  const upstream = join(directory, ".s.PGSQL.5432");
  fake = await startFakePgUpstream(upstream, LOGIN);
  fake.accepted.add(PASSWORD);
  mux = await startPgMultiplexer({
    directory: undefined,
    upstream: { kind: "socket", path: upstream, port: 5432 },
    login: LOGIN,
    database: DB,
    schema: "plugin_alpha",
    credential: new IsolatedDbCredential(LOGIN, {
      login: LOGIN,
      url: `postgresql://${LOGIN}:${PASSWORD}@localhost/${DB}`,
      revision: 1,
    }),
    rls: "off",
    limits: () => ({
      backendsPerLogin: 2,
      backendIdleMs: 60_000,
      statementTimeoutMs: 60_000,
      idleInTransactionMs: 60_000,
    }),
  });
});

afterEach(async () => {
  for (const controller of leases.splice(0)) controller.abort();
  await mux.close();
  await fake.close();
  await rm(directory, { recursive: true, force: true });
});

function leaseOn(lane: PgLaneSocket): string {
  expect(lane.socketPath).toBe("");
  const controller = new AbortController();
  leases.push(controller);
  return lane.lease({ orgId: "org-a", principal: "service", signal: controller.signal });
}

function startupPacket(): Buffer {
  const parameters = Buffer.from(`user\0${LOGIN}\0database\0${DB}\0client_encoding\0UTF8\0\0`);
  const packet = Buffer.alloc(8 + parameters.length);
  packet.writeUInt32BE(packet.length);
  packet.writeUInt32BE(196608, 4);
  parameters.copy(packet, 8);
  return packet;
}

interface Conversation {
  outcome: "answered" | "error" | "closed";
  error?: string;
  types: string[];
}

/**
 * A child on `stream`: startup, `token` as its password, then `select 1` once ready. The startup
 * is written before the lane accepts the stream: the connection reads nothing until it starts.
 */
function converse(stream: Duplex, token: string): Promise<Conversation> {
  const result: Conversation = { outcome: "closed", types: [] };
  let buffer = Buffer.alloc(0);
  let queried = false;
  return new Promise((resolve) => {
    const done = (outcome: Conversation["outcome"]) => {
      stream.off("data", receive);
      result.outcome = outcome;
      resolve(result);
    };
    const receive = (bytes: Buffer) => {
      buffer = Buffer.concat([buffer, bytes]);
      while (buffer.length >= 5 && buffer.length >= buffer.readUInt32BE(1) + 1) {
        const type = String.fromCharCode(buffer[0] as number);
        const body = buffer.subarray(5, buffer.readUInt32BE(1) + 1);
        buffer = buffer.subarray(body.length + 5);
        result.types.push(type);
        if (type === "R" && body.readUInt32BE(0) === 3) {
          stream.write(frame("p", `${token}\0`));
        } else if (type === "E") {
          const code = body
            .toString()
            .split("\0")
            .find((field) => field.startsWith("C"));
          result.error = code?.slice(1) ?? "";
          return done("error");
        } else if (type === "Z" && !queried) {
          queried = true;
          stream.write(frame("Q", "select 1\0"));
        } else if (type === "Z") return done("answered");
      }
    };
    stream.on("data", receive);
    stream.once("close", () => done("closed"));
    stream.write(startupPacket());
  });
}

it("serves a lane through accept: startup, lease-token auth and a simple query", async () => {
  const lane = await mux.openLane(randomUUID());
  const [child, kernel] = duplexPair();
  const answered = converse(child, leaseOn(lane));
  // At the first data listener the full startup packet must still be waiting, paused.
  let pending: number | undefined;
  kernel.on("newListener", (event) => {
    if (event === "data" && pending === undefined) {
      pending = kernel.isPaused() ? kernel.readableLength : 0;
    }
  });
  lane.accept(kernel);
  expect(pending).toBe(startupPacket().length);
  const conversation = await answered;
  expect(conversation.outcome).toBe("answered");
  // cleartext request, then AuthenticationOk, parameters, the fake key, ready; then the answer
  expect(conversation.types).toEqual(["R", "R", "S", "S", "K", "Z", "C", "Z"]);
  expect(fake.queries).toContain("select 1");
  expect(lane.port).toBe(5432);
  child.destroy();
});

it("refuses another lane's token over accept without an upstream login", async () => {
  const lane = await mux.openLane(randomUUID());
  const other = await mux.openLane(randomUUID());
  const foreign = leaseOn(other);
  const [child, kernel] = duplexPair();
  const refused = converse(child, foreign);
  lane.accept(kernel);
  expect(await refused).toMatchObject({ outcome: "error", error: "28000" });
  expect(fake.startups).toEqual([]);
  // the refused presentation did not spend the token on its own lane
  const [own, ownKernel] = duplexPair();
  const answered = converse(own, foreign);
  other.accept(ownKernel);
  expect((await answered).outcome).toBe("answered");
  own.destroy();
});

it("destroys a stream accepted after the lane closed", async () => {
  const lane = await mux.openLane(randomUUID());
  await lane.close();
  const [child, kernel] = duplexPair();
  child.on("error", () => {});
  lane.accept(kernel);
  // refused at admission, before any connection exists for it
  expect(kernel.destroyed).toBe(true);
});
