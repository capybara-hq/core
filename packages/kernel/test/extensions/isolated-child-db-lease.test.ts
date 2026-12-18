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
import { IsolatedRpcError } from "../../src/extensions/isolated/rpc.js";
import type { RpcTerminal } from "../../src/extensions/isolated/rpc-frame.js";

// Which lease token the isolated child's ctx.db presents (#1519), without a database: a fake lane
// socket asks for the password, records it and refuses the login with a chosen SQLSTATE, or
// accepts it (`refuseWith = null`) and fails every statement with `statementError`.
const NAME = "isolated-child-db-lease";
const signal = new AbortController().signal;
const gates = globalThis as { leaseTestGate?: Promise<void> };

let root: string;
let server: Server;
const sockets = new Set<Socket>();
/** The passwords presented to the fake lane socket, in order. */
const presented: string[] = [];
/** The SQLSTATE each login is refused with; null accepts it. */
let refuseWith: string | null = "28000";
/** The SQLSTATE an accepted connection fails each statement with. */
let statementError = "53300";

/** One PostgreSQL error message (`E`) with severity, code and text. */
function errorResponse(code: string, severity = "FATAL"): Buffer {
  const fields = Buffer.from(`S${severity}\0C${code}\0Mrefused by the fake lane\0\0`);
  const header = Buffer.alloc(5);
  header.write("E", 0);
  header.writeInt32BE(4 + fields.length, 1);
  return Buffer.concat([header, fields]);
}

/** A lane socket that asks for a cleartext password, records it and refuses or accepts the login. */
function fakeLane(path: string): Promise<Server> {
  const lane = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let buffered = Buffer.alloc(0);
    let started = false;
    let accepted = false;
    socket.on("data", (bytes: Buffer) => {
      buffered = Buffer.concat([buffered, bytes]);
      if (accepted) {
        // the extended protocol: answer each Sync with the statement's error and ReadyForQuery
        while (buffered.length >= 5 && buffered.length >= 1 + buffered.readInt32BE(1)) {
          const type = String.fromCharCode(buffered[0] ?? 0);
          buffered = buffered.subarray(1 + buffered.readInt32BE(1));
          if (type === "S" || type === "Q")
            socket.write(
              Buffer.concat([
                errorResponse(statementError, "ERROR"),
                Buffer.from([0x5a, 0, 0, 0, 5, 0x49]),
              ]),
            );
        }
        return;
      }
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
      if (refuseWith !== null) {
        socket.end(errorResponse(refuseWith));
        return;
      }
      accepted = true;
      buffered = Buffer.alloc(0);
      // AuthenticationOk, then ReadyForQuery (idle)
      socket.write(Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0, 0x5a, 0, 0, 0, 5, 0x49]));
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
  statementError = "53300";
  leaseWith = "token";
  delete gates.leaseTestGate;
});

afterAll(async () => {
  for (const socket of sockets) socket.destroy();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(root, { recursive: true, force: true });
});

/**
 * An org lane child whose `query` tool waits for the test's gate, then runs one statement; its
 * `checkout` tool takes a connection and runs nothing, `checkoutFails` then throws, and `idle`
 * takes none.
 */
/** How the fake kernel answers `db.lease`: a token, the lease limit's refusal, or never. */
let leaseWith: "token" | "overloaded" | "hang" = "token";

async function session() {
  const pkg = join(root, `package-${randomUUID()}`);
  await mkdir(pkg);
  await writeFile(
    join(pkg, "index.mjs"),
    `export default {
      name: ${JSON.stringify(NAME)}, version: "1.0.0", sdk: "*", provides: [],
      permissions: { tools: ["query", "idle", "checkout", "checkoutFails"] },
      setup(ctx) {
        ctx.tools.register({ name: "query", description: "Query", inputSchema: {} }, async () => {
          await globalThis.leaseTestGate;
          await ctx.db.selectNoFrom((eb) => eb.val(1).as("one")).execute();
          return "done";
        });
        ctx.tools.register({ name: "idle", description: "Idle", inputSchema: {} }, async () => "idle");
        ctx.tools.register({ name: "checkout", description: "Checkout", inputSchema: {} }, async () =>
          ctx.db.connection().execute(async () => "held"));
        ctx.tools.register(
          { name: "checkoutFails", description: "Checkout, then fail", inputSchema: {} },
          async () => {
            await ctx.db.connection().execute(async () => "held");
            throw new Error("the tool failed");
          },
        );
      },
    };`,
  );
  const asked: string[] = [];
  /** Every broker callback the child made, by method. */
  const calls: string[] = [];
  const broker = async (method: string, payload: unknown, options: { signal: AbortSignal }) => {
    calls.push(method);
    if (method !== ISOLATED_DB_LEASE) throw new Error(`Unexpected broker call ${method}`);
    // the kernel answers a PgLeaseLimitError as `overloaded`
    if (leaseWith === "overloaded") throw new IsolatedRpcError("overloaded");
    if (leaseWith === "hang") {
      await new Promise((resolve) =>
        options.signal.addEventListener("abort", resolve, { once: true }),
      );
      throw new IsolatedRpcError("cancelled");
    }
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
  const invoke = (
    invocation: string,
    dbLease?: string,
    flags: { pgAcquire?: true; diagnostics?: true } = {},
    tool = "query",
    terminal: RpcTerminal = {},
    remote = signal,
  ) =>
    child.handle(
      "invoke",
      {
        callback: `tool:${tool}`,
        invocation,
        args: [{}, {}],
        configVersion: "v1",
        ...(dbLease !== undefined && { dbLease }),
        ...flags,
      },
      remote,
      terminal,
    );
  return { child, asked, calls, invoke };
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

const FLAGS = [{}, { pgAcquire: true }, { pgAcquire: true, diagnostics: true }] as const;

it("puts the checkout waits on the terminal frame, with the callbacks of a plain call (#1519)", async () => {
  refuseWith = null;
  const s = await session();
  try {
    const terminals: RpcTerminal[] = [];
    const answers: unknown[] = [];
    for (const [i, flags] of FLAGS.entries()) {
      const terminal: RpcTerminal = {};
      terminals.push(terminal);
      answers.push(await s.invoke(`call-${i}`, undefined, flags, "checkout", terminal));
    }
    // the answer itself is unchanged: the waits ride on the frame, not in the value
    expect(answers).toEqual(["held", "held", { value: "held", childPause: expect.any(Object) }]);
    expect(terminals).toEqual([
      {},
      { pgAcquire: [expect.any(Number)] },
      { pgAcquire: [expect.any(Number)] },
    ]);
    // one db.lease callback each and nothing else: no metric callback of its own
    expect(s.calls).toEqual([ISOLATED_DB_LEASE, ISOLATED_DB_LEASE, ISOLATED_DB_LEASE]);
    // a call that took no connection attaches nothing
    const idle: RpcTerminal = {};
    expect(await s.invoke("idle", undefined, { pgAcquire: true }, "idle", idle)).toBe("idle");
    expect(idle).toEqual({});
  } finally {
    await s.child.close();
  }
});

/**
 * Runs the failing `tool` once per flag set and returns each terminal and the callbacks it made:
 * the error's terminal frame carries the waits, with the callbacks of an untraced call.
 */
async function failing(
  tool: string,
  expected: Record<string, unknown>,
  outcome: "pgAcquire" | "pgAcquireFailed",
  remote?: () => { signal: AbortSignal; abort: () => void },
) {
  const s = await session();
  try {
    const terminals: RpcTerminal[] = [];
    const callbacks: number[] = [];
    for (const [i, flags] of FLAGS.entries()) {
      const terminal: RpcTerminal = {};
      terminals.push(terminal);
      const before = s.calls.length;
      const controller = remote?.();
      const call = s.invoke(`fail-${i}`, undefined, flags, tool, terminal, controller?.signal);
      if (controller) {
        await expect.poll(() => s.calls.length).toBe(before + 1);
        controller.abort();
      }
      await expect(call).rejects.toMatchObject(expected);
      callbacks.push(s.calls.length - before);
    }
    expect(callbacks).toEqual([1, 1, 1]);
    expect(terminals[0]).toEqual({});
    // one wait each, under its outcome: a checkout that got its connection, or one that failed
    for (const terminal of terminals.slice(1)) {
      expect(Object.keys(terminal)).toEqual([outcome]);
      expect(terminal[outcome]).toHaveLength(1);
    }
    return terminals;
  } finally {
    await s.child.close();
  }
}

it("keeps the waits of a call failed by the lease limit (#1519)", async () => {
  leaseWith = "overloaded";
  await failing("checkout", { code: "overloaded" }, "pgAcquireFailed");
});

it("keeps the waits of a call whose statement found the backend pool exhausted (#1519)", async () => {
  refuseWith = null;
  statementError = "53300";
  await failing("query", { code: "53300" }, "pgAcquire");
});

it("keeps the waits of a call cancelled at its deadline while it waited for a lease (#1519)", async () => {
  leaseWith = "hang";
  const terminals = await failing(
    "checkout",
    { name: "IsolatedRpcError" },
    "pgAcquireFailed",
    () => {
      const controller = new AbortController();
      return {
        signal: controller.signal,
        abort: () => controller.abort(new IsolatedRpcError("deadline")),
      };
    },
  );
  // the wait lasted until the deadline: it is what the metric shows
  for (const terminal of terminals.slice(1))
    expect(terminal.pgAcquireFailed?.[0]).toBeGreaterThan(0);
});
