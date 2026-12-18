import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import {
  ISOLATED_DB_LEASE,
  ISOLATED_DB_LEASE_PREISSUED_MS,
} from "../../src/extensions/isolated/child-protocol.js";
import { createChildSession } from "../../src/extensions/isolated/child-session.js";
import { PG_ACQUIRE_METRIC } from "../../src/extensions/isolated/pg-acquire-metrics.js";

// Which lease token the isolated child's ctx.db presents (#1519), without a database: a fake lane
// socket asks for the password, records it and refuses the login with a chosen SQLSTATE.
const NAME = "isolated-child-db-lease";
const signal = new AbortController().signal;
const gates = globalThis as { leaseTestGate?: Promise<void> };

let root: string;
let server: Server;
const sockets = new Set<Socket>();
/** The passwords presented to the fake lane socket, in order. */
const presented: string[] = [];
/** The SQLSTATE each login is refused with. */
let refuseWith = "28000";

/** One PostgreSQL error message (`E`) with severity, code and text. */
function errorResponse(code: string): Buffer {
  const fields = Buffer.from(`SFATAL\0C${code}\0Mrefused by the fake lane\0\0`);
  const header = Buffer.alloc(5);
  header.write("E", 0);
  header.writeInt32BE(4 + fields.length, 1);
  return Buffer.concat([header, fields]);
}

/** A lane socket that asks for a cleartext password, records it and refuses the login. */
function fakeLane(path: string): Promise<Server> {
  const lane = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let buffered = Buffer.alloc(0);
    let started = false;
    socket.on("data", (bytes: Buffer) => {
      buffered = Buffer.concat([buffered, bytes]);
      if (!started) {
        if (buffered.length < 4 || buffered.length < buffered.readInt32BE(0)) return;
        buffered = buffered.subarray(buffered.readInt32BE(0));
        started = true;
        // AuthenticationCleartextPassword
        socket.write(Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 3]));
      }
      if (buffered.length < 5 || buffered.length < 1 + buffered.readInt32BE(1)) return;
      const body = buffered.subarray(5, 1 + buffered.readInt32BE(1));
      presented.push(body.subarray(0, body.indexOf(0)).toString());
      socket.end(errorResponse(refuseWith));
    });
  });
  lane.listen(path);
  return once(lane, "listening").then(() => lane);
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "cap-child-lease-"));
  server = await fakeLane(join(root, ".s.PGSQL.5432"));
});

afterEach(() => {
  vi.useRealTimers();
  presented.length = 0;
  refuseWith = "28000";
  delete gates.leaseTestGate;
});

afterAll(async () => {
  for (const socket of sockets) socket.destroy();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(root, { recursive: true, force: true });
});

/** An org lane child whose `query` tool waits for the test's gate, then runs one statement. */
async function session() {
  const pkg = join(root, `package-${randomUUID()}`);
  await mkdir(pkg);
  await writeFile(
    join(pkg, "index.mjs"),
    `export default {
      name: ${JSON.stringify(NAME)}, version: "1.0.0", sdk: "*", provides: [],
      permissions: { tools: ["query"] },
      setup(ctx) {
        ctx.tools.register({ name: "query", description: "Query", inputSchema: {} }, async () => {
          await globalThis.leaseTestGate;
          await ctx.db.selectNoFrom((eb) => eb.val(1).as("one")).execute();
          return "done";
        });
      },
    };`,
  );
  const asked: string[] = [];
  const broker = async (method: string, payload: unknown) => {
    if (method === PG_ACQUIRE_METRIC) return null;
    if (method !== ISOLATED_DB_LEASE) throw new Error(`Unexpected broker call ${method}`);
    asked.push((payload as { invocation: string }).invocation);
    return `asked-${asked.length}`;
  };
  const child = createChildSession(pkg, broker, { postgresDir: root });
  const orgId = randomUUID();
  await child.handle(
    "initialize",
    {
      entry: "index.mjs",
      nonce: "lane-nonce",
      mode: "org",
      orgId,
      db: {
        login: "plugin_login",
        url: `postgresql://plugin_login@localhost:5432/db?host=${encodeURIComponent(root)}`,
      },
      rls: "enforce",
    },
    signal,
  );
  await child.handle("config.prepare", { orgId, version: "v1", config: {}, retire: [] }, signal);
  const invoke = (invocation: string, dbLease?: string) =>
    child.handle(
      "invoke",
      {
        callback: "tool:query",
        invocation,
        args: [{}, {}],
        configVersion: "v1",
        ...(dbLease !== undefined && { dbLease }),
      },
      signal,
    );
  return { child, asked, invoke };
}

it("presents the token sent with the request within its window, then asks after a refusal", async () => {
  const s = await session();
  try {
    await expect(s.invoke("fresh", "sent-token")).rejects.toMatchObject({ code: "28000" });
    // the pre-issued token first; refused with 28000, the child asks once and presents that
    expect(presented).toEqual(["sent-token", "asked-1"]);
    expect(s.asked).toEqual(["fresh"]);
  } finally {
    await s.child.close();
  }
});

it("asks instead of presenting a token sent with a request more than 5 s before", async () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  const s = await session();
  let open!: () => void;
  gates.leaseTestGate = new Promise<void>((resolve) => {
    open = resolve;
  });
  try {
    const late = s.invoke("late", "stale-token");
    vi.advanceTimersByTime(ISOLATED_DB_LEASE_PREISSUED_MS);
    open();
    await expect(late).rejects.toMatchObject({ code: "28000" });
    // never presented: the child asked for a fresh one at once
    expect(presented).toEqual(["asked-1"]);
    expect(s.asked).toEqual(["late"]);
    // just inside the window it is still used
    gates.leaseTestGate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const inTime = s.invoke("in-time", "fresh-token");
    vi.advanceTimersByTime(ISOLATED_DB_LEASE_PREISSUED_MS - 1);
    open();
    await expect(inTime).rejects.toMatchObject({ code: "28000" });
    expect(presented).toEqual(["asked-1", "fresh-token", "asked-2"]);
  } finally {
    await s.child.close();
  }
});

it("does not retry a connect error other than a refused token", async () => {
  refuseWith = "53300";
  const s = await session();
  try {
    await expect(s.invoke("full", "sent-token")).rejects.toMatchObject({ code: "53300" });
    expect(presented).toEqual(["sent-token"]);
    expect(s.asked).toEqual([]);
  } finally {
    await s.child.close();
  }
});
