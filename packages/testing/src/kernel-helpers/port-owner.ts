import { execFile } from "node:child_process";
import { readdir, readFile, readlink } from "node:fs/promises";
import { promisify } from "node:util";

const run = promisify(execFile);

/**
 * Finds which of `pids` owns the client side of a connection from the local TCP port `port` to a
 * fake platform running in this test process. Dual replica tests use it to map a fake platform's
 * long-connection peer port (`socketPeerPorts()`) to a replica process: a real extension
 * connecting to a fake platform carries no pid marker.
 *
 * The match is the whole connection, not the port number alone: Linux reuses an ephemeral local
 * port for connections to different remote endpoints, so a replica's PostgreSQL or Redis socket
 * can share `port` with another replica's platform connection. The server side of the connection
 * is found among this process's own sockets (its remote port is `port`), and only a socket whose
 * local port is `port` and whose remote port is that server's port is accepted.
 *
 * Linux reads `/proc/net/tcp{,6}` for the socket inode and looks for it under `/proc/<pid>/fd`,
 * falling back to `ss -tnp`, then `lsof`; other platforms (macOS) use `lsof`. Undefined when not
 * found.
 */
export async function pidOwningLocalPort(
  port: number,
  pids: readonly number[],
): Promise<number | undefined> {
  if (process.platform === "linux") {
    return (await viaProc(port, pids)) ?? (await viaSs(port, pids)) ?? (await viaLsof(port, pids));
  }
  return viaLsof(port, pids);
}

/** One row of `/proc/net/tcp{,6}`: the local and remote ports and the socket inode. */
export interface ProcTcpRow {
  local: number;
  remote: number;
  inode: string;
}

/** Parses the rows of `/proc/net/tcp` or `/proc/net/tcp6` (addresses as hex `ADDR:PORT`). */
export function parseProcTcp(text: string): ProcTcpRow[] {
  const portOf = (address: string | undefined) =>
    address === undefined ? Number.NaN : Number.parseInt(address.split(":").at(-1) ?? "", 16);
  return text
    .split("\n")
    .slice(1)
    .flatMap((line) => {
      const cols = line.trim().split(/\s+/);
      const inode = cols[9];
      const local = portOf(cols[1]);
      const remote = portOf(cols[2]);
      return inode === undefined || inode === "0" || Number.isNaN(local) || Number.isNaN(remote)
        ? []
        : [{ local, remote, inode }];
    });
}

/**
 * The inodes of the client side of the connection from local `port` to a server in this process:
 * the server's socket is one of `ownInodes` with remote port `port`, and a client socket has local
 * port `port` and the server's port as its remote port. Empty when this process holds no such
 * server socket.
 */
export function clientSocketInodes(
  rows: readonly ProcTcpRow[],
  port: number,
  ownInodes: ReadonlySet<string>,
): Set<string> {
  const serverPorts = new Set(
    rows.filter((r) => r.remote === port && ownInodes.has(r.inode)).map((r) => r.local),
  );
  return new Set(
    rows
      .filter((r) => r.local === port && serverPorts.has(r.remote) && !ownInodes.has(r.inode))
      .map((r) => r.inode),
  );
}

async function socketInodesOf(pid: number | "self"): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const fds = await readdir(`/proc/${pid}/fd`).catch(() => [] as string[]);
  for (const fd of fds) {
    const target = await readlink(`/proc/${pid}/fd/${fd}`).catch(() => "");
    const m = /^socket:\[(\d+)\]$/.exec(target);
    if (m?.[1] !== undefined) out.set(m[1], fd);
  }
  return out;
}

async function viaProc(port: number, pids: readonly number[]): Promise<number | undefined> {
  const rows: ProcTcpRow[] = [];
  for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    rows.push(...parseProcTcp(await readFile(file, "utf8").catch(() => "")));
  }
  if (rows.length === 0) return undefined;
  const own = new Set((await socketInodesOf("self")).keys());
  const inodes = clientSocketInodes(rows, port, own);
  if (inodes.size === 0) return undefined;
  for (const pid of pids) {
    for (const inode of (await socketInodesOf(pid)).keys()) {
      if (inodes.has(inode)) return pid;
    }
  }
  return undefined;
}

/** The port of an `ss` or `lsof` endpoint (`127.0.0.1:54321`, `[::1]:54321`, `*:80`). */
function endpointPort(endpoint: string | undefined): number {
  return Number(endpoint?.split(":").at(-1));
}

/**
 * The owner among `pids` of the connection from local `port` to a server in `self`, from
 * established `ss -tnpH` lines.
 */
export function ownerFromSs(
  out: string,
  port: number,
  pids: readonly number[],
  self: number,
): number | undefined {
  // Lines like `0 0 127.0.0.1:54321 127.0.0.1:8080 users:(("node",pid=1234,fd=20))`
  const lines = out
    .split("\n")
    .map((line) => {
      const ends = line
        .trim()
        .split(/\s+/)
        .filter((c, i) => i < 5 && /:\d+$/.test(c));
      const owners = [...line.matchAll(/pid=(\d+)/g)].map((m) => Number(m[1]));
      return { local: endpointPort(ends[0]), remote: endpointPort(ends[1]), owners };
    })
    .filter((l) => !Number.isNaN(l.local) && !Number.isNaN(l.remote));
  const serverPorts = new Set(
    lines.filter((l) => l.remote === port && l.owners.includes(self)).map((l) => l.local),
  );
  for (const l of lines) {
    if (l.local !== port || !serverPorts.has(l.remote)) continue;
    const owner = l.owners.find((pid) => pids.includes(pid));
    if (owner !== undefined) return owner;
  }
  return undefined;
}

async function viaSs(port: number, pids: readonly number[]): Promise<number | undefined> {
  const out = await run("ss", ["-tnpH", "state", "established"]).then(
    (r) => r.stdout,
    () => "",
  );
  return ownerFromSs(out, port, pids, process.pid);
}

/**
 * The owner among `pids` of the connection from local `port` to a server whose port is one of
 * `serverPorts`, from `lsof -Fpn` output (`p<pid>` then `n<local>-><remote>` lines).
 */
export function ownerFromLsof(
  out: string,
  port: number,
  pids: readonly number[],
  serverPorts: ReadonlySet<number>,
): number | undefined {
  let pid: number | undefined;
  for (const line of out.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid !== undefined && pids.includes(pid)) {
      const [local, remote] = line.slice(1).split("->");
      if (endpointPort(local) === port && serverPorts.has(endpointPort(remote))) return pid;
    }
  }
  return undefined;
}

async function viaLsof(port: number, pids: readonly number[]): Promise<number | undefined> {
  // -a: AND the conditions; -iTCP:<port> matches the local or the peer port
  const lsof = (who: readonly number[]) =>
    run("lsof", [
      "-nP",
      "-a",
      "-p",
      who.join(","),
      `-iTCP:${port}`,
      "-sTCP:ESTABLISHED",
      "-Fpn",
    ]).then(
      (r) => r.stdout,
      // lsof exits with 1 when nothing matches
      (e: { stdout?: string }) => e.stdout ?? "",
    );
  // the server side, in this process: its remote endpoint is the client's local port
  const serverPorts = new Set<number>();
  for (const line of (await lsof([process.pid])).split("\n")) {
    if (!line.startsWith("n")) continue;
    const [local, remote] = line.slice(1).split("->");
    if (endpointPort(remote) === port) serverPorts.add(endpointPort(local));
  }
  if (serverPorts.size === 0) return undefined;
  return ownerFromLsof(await lsof(pids), port, pids, serverPorts);
}
