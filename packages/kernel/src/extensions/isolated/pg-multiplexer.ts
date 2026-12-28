import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, lstat, realpath } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { basename, isAbsolute, join } from "node:path";
import { Duplex } from "node:stream";
import { Backend } from "./pg-multiplexer/backend.js";
import { BackendPool } from "./pg-multiplexer/backend-pool.js";
import { BufferBudget } from "./pg-multiplexer/buffer-budget.js";
import { ClientConnection } from "./pg-multiplexer/client-connection.js";
import { Lane, type LeaseRecord } from "./pg-multiplexer/lane.js";
import { PgLoginBudgets } from "./pg-multiplexer/login-budget.js";
import {
  type ClientStream,
  LANE_BUFFER_BYTES,
  MAX_LANE_CLIENTS,
  MULTIPLEXER_BUFFER_BYTES,
  type PgLaneSocket,
  type PgMultiplexer,
  type PgMultiplexerLimits,
  type PgMultiplexerOptions,
} from "./pg-multiplexer/types.js";
import { message, SOCKET_NAME } from "./pg-upstream.js";

/**
 * The isolated tier's PostgreSQL multiplexer (plan task 3.1a, C3; isolation capacity spec,
 * "PostgreSQL"). One per replica and extension login, in the kernel process, in place of the
 * per-lane gates that each held their own backend sessions.
 *
 * - **Upstream.** A Unix socket, or TCP with TLS and full verification for a server without one
 *   (plan task 3.1d; `pg-upstream-target.ts`). Logins, cancel requests and the credential's
 *   recovery probes all connect through `connectUpstream`.
 * - **Lane sockets.** Each org lane gets its own Unix socket (`.pg-<sandbox>.<port>` in the stage
 *   directory, `<port>` the upstream's, bound into its container as before), so the multiplexer
 *   knows the lane of every client connection. Children always connect there, whatever the upstream.
 * - **Leases.** A client connection authenticates with a single-use lease token, issued by the
 *   kernel for one live invocation on that lane and bound to its org and signal. The connection is
 *   bound to that invocation and closed when it ends; a token from another lane, a spent one, an
 *   expired one or one whose invocation ended is refused. There is no lane-lifetime lease. The
 *   kernel may issue an invocation's first token with its request frame (`preissue`, #1519),
 *   after admission and the grant: the same token, binding and lifetime, one round trip fewer.
 * - **Transaction pooling.** Each client transaction borrows a backend from the login's pool
 *   (`backendsPerLogin` per replica) and returns it when the backend is idle again
 *   (`ReadyForQuery` `I` with no Sync outstanding). Before the client's first message is forwarded,
 *   the kernel runs `DISCARD ALL` and sets the org scope (`capybara.org_id`, `capybara.scope`,
 *   `capybara.rls`) and the plugin's search path at session level, from the lease, in one round
 *   trip; if that fails, the backend is destroyed, never returned. So the scope of every
 *   transaction is the kernel's, and nothing a previous borrower left survives the borrow.
 * - **Refusals.** Named statements and portals, the function call protocol, COPY, and the session
 *   state `pg-sql-guard.ts` names are refused with an SQLSTATE and an actionable message.
 * - **Watchdogs.** A transaction held beyond the login's statement timeout, or idle in a
 *   transaction beyond its idle timeout, is cancelled from the kernel (the child's own signal plays
 *   no part); a backend that does not come back idle within the cancel time (1 s over a socket,
 *   3 s over TCP: `cancelTimeoutMs`) is destroyed.
 * - **Cancel.** The child gets a fake backend key; a cancel request on its lane socket cancels only
 *   the backend its connection holds. The real key never leaves the kernel. A cancelled backend
 *   goes to no one else until PostgreSQL took the cancel; an unconfirmed cancel destroys it.
 * - **Bounds.** A client's unhandled messages pause its socket past `PENDING_BYTES` or
 *   `PENDING_FRAMES`; an extended-protocol batch has a size cap and must reach its Sync or
 *   Flush within the idle-in-transaction timeout, and each message must arrive whole within
 *   `ASSEMBLY_MS`; the lanes' input is bounded together ({@link BufferBudget}); borrows
 *   queue per org in turn, capped.
 * - **One budget per login.** The multiplexers of one login in the process (a draining revision's
 *   and its successor's) share `backendsPerLogin`, the newest first ({@link PgLoginBudgets}).
 *
 * The org scope is the authoritative default of every transaction, not a security boundary within
 * one extension: its login owns its schema and can change its own policies (spec, "PostgreSQL").
 */

export { PgBorrowQueue, type PgWaiter } from "./pg-multiplexer/borrow-queue.js";
export { PgLoginBudgets } from "./pg-multiplexer/login-budget.js";
export {
  type PgLaneSocket,
  type PgLease,
  PgLeaseLimitError,
  type PgMultiplexer,
  type PgMultiplexerLimits,
  type PgMultiplexerOptions,
  type PgMultiplexerStats,
  PgPoolBusyError,
} from "./pg-multiplexer/types.js";

/** Starts the multiplexer of one login on this replica. */
export async function startPgMultiplexer(options: PgMultiplexerOptions): Promise<PgMultiplexer> {
  const { upstream } = options;
  const port = upstream.port;
  if (
    options.signal?.aborted ||
    !isAbsolute(options.directory) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    (upstream.kind === "socket"
      ? !isAbsolute(upstream.path) ||
        Number(SOCKET_NAME.exec(basename(upstream.path))?.[1]) !== port
      : !upstream.host) ||
    !options.login ||
    !options.database ||
    !options.schema ||
    /\0/.test(options.login + options.database + options.schema) ||
    Buffer.byteLength(options.login) > 63 ||
    Buffer.byteLength(options.database) > 63 ||
    (upstream.kind === "socket" && !(await lstat(upstream.path)).isSocket())
  ) {
    throw new Error("invalid PostgreSQL multiplexer configuration");
  }
  const directory = await realpath(options.directory);
  const pool = new BackendPool(options);
  const lanes = new Set<Lane>();
  const buffers = new BufferBudget(
    lanes,
    options.bufferLimits ?? { lane: LANE_BUFFER_BYTES, multiplexer: MULTIPLEXER_BUFFER_BYTES },
  );
  let stopping: Promise<void> | undefined;
  const close = () => {
    stopping ??= (async () => {
      options.signal?.removeEventListener("abort", abort);
      await Promise.all([...lanes].map((lane) => lane.close()));
      pool.close();
    })();
    return stopping;
  };
  const abort = () => {
    void close().catch(() => undefined);
  };
  options.signal?.addEventListener("abort", abort, { once: true });

  const openLane = async (sandboxId: string): Promise<PgLaneSocket> => {
    if (stopping) throw new Error("The isolated PostgreSQL multiplexer is closed");
    const socketPath = join(directory, `.pg-${sandboxId || randomUUID()}.${port}`);
    let lane: Lane | undefined;
    /** One child connection of this lane, from its socket or another transport. */
    const accept = (client: ClientStream) => {
      if (!lane || lane.closed || stopping || lane.clients.size >= MAX_LANE_CLIENTS) {
        client.destroy();
        return;
      }
      // as the lane socket's `pauseOnConnect`: nothing is read before the connection's start
      client.pause();
      const connection = new ClientConnection(client, lane, pool, options, buffers);
      lane.clients.add(connection);
      connection.start();
    };
    const server = createServer({ pauseOnConnect: true }, accept);
    server.maxConnections = MAX_LANE_CLIENTS;
    lane = new Lane(sandboxId, socketPath, server);
    try {
      server.listen(socketPath);
      await once(server, "listening");
      await chmod(socketPath, 0o666);
    } catch {
      await lane.close().catch(() => undefined);
      throw new Error("The isolated PostgreSQL lane socket could not be prepared");
    }
    server.on("error", () => void lane?.close().catch(() => undefined));
    lanes.add(lane);
    const owned = lane;
    const endLease = (record: LeaseRecord) => {
      for (const client of [...record.clients]) client.close();
    };
    return {
      port,
      socketPath,
      accept,
      lease: (lease) => {
        if (stopping) throw new Error("The isolated PostgreSQL multiplexer is closed");
        return owned.leases.issue(lease, endLease);
      },
      preissue: (lease) => {
        if (stopping || lease.signal.aborted) return undefined;
        try {
          return owned.leases.issue(lease, endLease, true);
        } catch {
          return undefined;
        }
      },
      close: async () => {
        lanes.delete(owned);
        await owned.close();
      },
    };
  };

  return {
    openLane,
    stats: () => {
      let clients = 0;
      let bufferedBytes = 0;
      for (const lane of lanes) {
        clients += lane.clients.size;
        for (const client of lane.clients) bufferedBytes += client.buffered();
      }
      return { ...pool.stats(), clients, bufferedBytes };
    },
    close,
  };
}

/**
 * Test seam, the `path` benchmarks only (#1519 hardware-derived expectations): one borrow's own
 * work in the real backend pool, without its I/O. A pool of one idle backend whose socket answers
 * the prelude's two simple queries at once in process (CommandComplete and ReadyForQuery each);
 * `borrow` takes it, prepares it for the org and releases it back to idle. Never used by the host.
 */
export function pgBorrowBenchmark(): { borrow(orgId: string): Promise<void>; close(): void } {
  const ready = Buffer.concat([message("Z", Buffer.from("I"))]);
  const answer = Buffer.concat([
    message("C", Buffer.from("DISCARD ALL\0")),
    ready,
    message("C", Buffer.from("SELECT 1\0")),
    ready,
  ]);
  const socket = new Duplex({
    read() {},
    write(_chunk, _encoding, done) {
      this.push(answer);
      done();
    },
  });
  const limits: PgMultiplexerLimits = {
    backendsPerLogin: 1,
    backendIdleMs: 60_000,
    statementTimeoutMs: 60_000,
    idleInTransactionMs: 60_000,
  };
  const pool = new BackendPool({
    directory: "/nonexistent",
    upstream: { kind: "socket", path: "/nonexistent/.s.PGSQL.5432", port: 5432 },
    login: "path_bench",
    database: "path_bench",
    schema: "plugin_path_bench",
    credential: {
      current: () => ({ revision: 0, password: "" }),
      recover: async () => undefined,
    },
    rls: "enforce",
    limits: () => limits,
    budgets: new PgLoginBudgets(),
  });
  const backend = new Backend(socket as unknown as Socket, undefined, pool);
  pool.backends.add(backend);
  pool.release(backend);
  const signal = new AbortController().signal;
  return {
    async borrow(orgId) {
      pool.release(await pool.borrow(orgId, signal, "service"));
    },
    close() {
      clearTimeout(backend.idleTimer);
      socket.destroy();
    },
  };
}
