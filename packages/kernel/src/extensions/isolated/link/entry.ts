// Runs only in the runtime image (fetch and PID 1). Keep the Engine entry lightweight.
import type { ChildProcess } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, open as openFile, readdir, readFile } from "node:fs/promises";
import { createConnection, createServer, isIP, type Server, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { connect, type TLSSocket } from "node:tls";
import { OWNER_ID, SANDBOX_PACKAGE_ROOT } from "../engine-policy.js";

const defaults = { root: SANDBOX_PACKAGE_ROOT, run: "/run", token: "/var/run/capybara/token" };
const maxBytes = 64 * 1024 * 1024;
const authMs = 5000;

function port(raw: string | undefined) {
  if (!raw || !/^\d{1,5}$/.test(raw) || Number(raw) > 65535) throw Error("Invalid link port");
  return Number(raw);
}
function endpoint(args: string[], paths: typeof defaults) {
  const [host, rawPort, fingerprint, lane, digest] = args;
  const number = port(rawPort);
  if (
    !host ||
    !isIP(host) ||
    !number ||
    !fingerprint ||
    !/^([A-F0-9]{2}:){31}[A-F0-9]{2}$/.test(fingerprint) ||
    !lane ||
    !OWNER_ID.test(lane) ||
    !digest ||
    !/^[a-f0-9]{64}$/.test(digest)
  )
    throw Error("Invalid sandbox link");
  return { host, port: number, fingerprint, lane, digest, token: paths.token };
}

async function pinned(link: Pick<ReturnType<typeof endpoint>, "host" | "port" | "fingerprint">) {
  const socket = connect({
    host: link.host,
    port: link.port,
    minVersion: "TLSv1.3",
    maxVersion: "TLSv1.3",
    rejectUnauthorized: false,
  });
  socket.setKeepAlive(true, 10000);
  socket.on("error", () => socket.destroy());
  socket.setTimeout(authMs, () => socket.destroy());
  try {
    await once(socket, "secureConnect", { signal: AbortSignal.timeout(authMs) });
    // The pod spec pins this replica's ephemeral certificate. Read no token before verifying it.
    if (socket.getPeerX509Certificate()?.fingerprint256 !== link.fingerprint)
      throw Error("Sandbox link pin mismatch");
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

// No lane hello or token. Only a timed-out connection establishes a deny.
async function requireDenied(host: string, port: number) {
  const socket = createConnection({ host, port });
  try {
    await once(socket, "connect", { signal: AbortSignal.timeout(2500) });
  } catch (error) {
    if (
      error instanceof Error &&
      (error.name === "AbortError" || ("code" in error && error.code === "ETIMEDOUT"))
    )
      return;
    throw error;
  } finally {
    socket.destroy();
  }
  throw Error("Reached forbidden sandbox destination");
}

export async function probeNetwork(args: string[]) {
  const [host, raw, fingerprint, control, api, apiRaw] = args;
  if (
    args.length !== 6 ||
    !host ||
    !api ||
    !isIP(host) ||
    !isIP(api) ||
    !fingerprint ||
    !port(raw) ||
    !port(control) ||
    !port(apiRaw)
  )
    throw Error("Invalid sandbox probe");
  const link = { host, port: port(raw), fingerprint };
  (await pinned(link)).destroy();
  await requireDenied(host, port(control));
  await Promise.all([
    requireDenied(api, port(apiRaw)),
    requireDenied("169.254.169.254", 80),
    requireDenied("100.100.100.200", 80),
  ]);
  (await pinned(link)).destroy();
}

async function open(
  link: ReturnType<typeof endpoint>,
  stream: "package" | "rpc" | "pg" | "diag",
  secret?: string,
) {
  const socket = await pinned(link);
  try {
    const credential =
      secret === undefined ? { token: (await readFile(link.token, "utf8")).trim() } : { secret };
    const line = JSON.stringify({ lane: link.lane, stream, ...credential });
    if (Buffer.byteLength(line) >= 16384 || socket.destroyed) throw Error("Invalid sandbox hello");
    socket.write(`${line}\n`);
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

async function response(socket: TLSSocket) {
  const timer = setTimeout(() => socket.destroy(), authMs);
  try {
    let line = "";
    for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
      const end = chunk.indexOf(10);
      line += chunk.subarray(0, end < 0 ? chunk.length : end).toString("latin1");
      if (line.length > 256) throw Error("Invalid sandbox response");
      if (end < 0) continue;
      if (end + 1 < chunk.length) socket.unshift(chunk.subarray(end + 1));
      socket.setTimeout(0);
      return line;
    }
    throw Error("Sandbox link refused");
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchPackage(args: string[], paths = defaults) {
  if (args.length !== 5) throw Error("Invalid fetch arguments");
  const link = endpoint(args, paths);
  const socket = await open(link, "package");
  socket.setTimeout(30000);
  const bytes = Buffer.alloc(maxBytes);
  let size = 0;
  for await (const chunk of socket) {
    if (size + chunk.length > maxBytes) throw Error("Sandbox archive too large");
    size += chunk.copy(bytes, size);
  }
  const archive = bytes.subarray(0, size);
  if (createHash("sha256").update(archive).digest("hex") !== link.digest)
    throw Error("Sandbox archive digest mismatch");
  const { streamPackageTgz } = await import("../../../packages/tgz.js");
  const { mkdirExact } = await import("../../exact-mode.js");
  if ((await readdir(paths.root)).length) throw Error("Nonempty package volume");
  // The volume root belongs to kubelet. Seal the tree created by fetch, then
  // Kubernetes mounts the entire volume read-only in the worker container.
  const directories = new Set<string>();
  await streamPackageTgz(
    archive,
    { maxBytes, maxUnpackedBytes: 96 * 1024 * 1024 },
    async (path, chunks) => {
      const name = join(paths.root, path);
      await mkdirExact(dirname(name), 0o755, { recursive: true });
      const file = await openFile(name, "wx", 0o444);
      try {
        await file.chmod(0o444);
        for await (const chunk of chunks) {
          if (!Buffer.isBuffer(chunk)) throw Error("Invalid archive chunk");
          await file.writeFile(chunk);
        }
      } finally {
        await file.close();
      }
      for (let dir = dirname(name); dir !== paths.root && !directories.has(dir); dir = dirname(dir))
        directories.add(dir);
    },
  );
  for (const dir of directories) await chmod(dir, 0o555);
}

function bridge(local: Socket, remote: TLSSocket) {
  local.once("close", () => remote.destroy());
  remote.once("close", () => local.destroy());
  local.pipe(remote).pipe(local);
}

export async function startLinked(
  args: string[],
  spawnWorker: () => ChildProcess,
  exit: (code: number) => void,
  paths = defaults,
  failure?: string,
) {
  if (args.length !== 6) throw Error("Invalid sandbox arguments");
  const link = endpoint(args, paths);
  const pgPort = port(args[5]);
  const { readRpcCredential, RPC_CREDENTIAL_BYTES } = await import("../rpc.js");
  const credential = randomBytes(RPC_CREDENTIAL_BYTES);
  const sockets = new Set<Socket>();
  const servers = new Set<Server>();
  let child: ChildProcess | undefined;
  let stopped = false;
  let workerDeadline: NodeJS.Timeout | undefined;
  function stop(code = 1) {
    if (stopped) return;
    stopped = true;
    clearTimeout(workerDeadline);
    credential.fill(0);
    child?.kill("SIGKILL");
    for (const server of servers) server.close();
    for (const socket of sockets) socket.destroy();
    exit(code);
  }
  const lost = () => stop(failure === undefined ? 1 : 78);
  function track<T extends Socket>(socket: T, essential = true) {
    if (stopped || socket.destroyed) {
      socket.destroy();
      throw Error("Sandbox link closed");
    }
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      sockets.delete(socket);
      if (essential) lost();
    });
    if (essential) socket.once("end", lost);
    return socket;
  }
  async function listen(path: string, limit: number, accept: (socket: Socket) => void) {
    const server = createServer({ pauseOnConnect: true }, accept);
    server.maxConnections = limit;
    server.listen(path);
    servers.add(server);
    await once(server, "listening");
    server.on("error", lost);
  }
  try {
    const rpc = track(await open(link, "rpc"));
    const { secret } = JSON.parse(await response(rpc));
    if (typeof secret !== "string" || !/^([0-9a-f]{64})$/.test(secret))
      throw Error("Invalid sandbox secret");
    const diag = track(await open(link, "diag", secret));
    if ((await response(diag)) !== "OK") throw Error("Diagnostics refused");
    function diagnostic(text: string) {
      const bytes = Buffer.from(text);
      if (!bytes.length || bytes.length > 65535) return lost();
      const header = Buffer.alloc(2);
      header.writeUInt16BE(bytes.length);
      if (!diag.write(Buffer.concat([header, bytes]))) lost();
    }
    // A failed check can only report one bounded line. Never open local sockets
    // or start a child on this path, even on a missing ACK or a broken link.
    if (failure !== undefined) {
      const closed = new Promise<void>((resolve) => diag.once("close", () => resolve()));
      const deadline = setTimeout(lost, authMs);
      try {
        diag.on("data", (bytes: Buffer) => {
          for (const byte of bytes) {
            if (byte === 1) return stop(78);
            if (byte !== 0 || !diag.write(Buffer.alloc(2))) return lost();
          }
        });
        if (Buffer.byteLength(failure) > 384) throw Error("Invalid startup diagnostic");
        diagnostic(failure);
        await closed;
        return null;
      } finally {
        clearTimeout(deadline);
      }
    }
    // Outgoing CPU samples must never extend the inbound heartbeat deadline.
    const heartbeat = setTimeout(lost, 15000);
    diag.once("close", () => clearTimeout(heartbeat));
    diag.on("data", (bytes: Buffer) => {
      heartbeat.refresh();
      for (const ping of bytes) if (ping !== 0 || !diag.write(Buffer.alloc(2))) return lost();
    });
    if (pgPort) {
      const directory = join(paths.run, "extension-postgres");
      await mkdir(directory, { mode: 0o700 });
      await listen(join(directory, `.s.PGSQL.${pgPort}`), 64, (local) => {
        if (stopped) return local.destroy();
        track(local, false);
        void (async () => {
          const remote = track(await open(link, "pg", secret), false);
          try {
            if (local.destroyed || (await response(remote)) !== "OK") throw Error("PG refused");
            bridge(local, remote);
          } catch {
            remote.destroy();
            local.destroy();
          }
        })().catch(() => local.destroy());
      });
    }
    await listen(join(paths.run, "extension-rpc.sock"), 1, (local) => {
      if (stopped) return local.destroy();
      track(local);
      void readRpcCredential(local, AbortSignal.timeout(authMs))
        .then((value) => {
          const valid = timingSafeEqual(value, credential);
          value.fill(0);
          credential.fill(0);
          if (!valid || stopped) return lost();
          clearTimeout(workerDeadline);
          bridge(local, rpc);
        })
        .catch(lost);
    });
    if (stopped) throw Error("Sandbox link closed");
    workerDeadline = setTimeout(lost, authMs);
    child = spawnWorker();
    child.once("error", lost);
    child.once("exit", (code) => stop(code ?? 1));
    if (!child.stdin) throw Error("Missing worker input");
    child.stdin.on("error", lost);
    child.stdin.end(credential);
    child.stdout?.resume();
    return { diagnostic, stop };
  } catch (error) {
    stop(78);
    throw error;
  }
}
