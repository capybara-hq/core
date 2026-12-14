/**
 * One network namespace per connection on Linux (device model simplification design, §6.1
 * "Listening", and the phase 1 plan's "Linux loopback spike", candidate B). bubblewrap would give
 * every sandboxed command its own loopback, so a dev server started by one command would be out of
 * reach of the next command and of the browser service. Instead every sandboxed command and
 * service of a connection joins this namespace (sandbox-runtime's `linuxNetworkNamespacePid`):
 *
 * - **Holder.** `unshare --user --net --map-current-user --keep-caps` running `cat` on a pipe this
 *   process keeps open: when this program ends, even by SIGKILL, the pipe closes and the holder
 *   exits. Unprivileged user namespaces only; no root, no setuid.
 * - **Host loopback.** `pasta -T auto -U auto` attached to the holder mirrors the host's loopback
 *   listeners (TCP and UDP) into the namespace, about once a second. It is started without
 *   `--config-net`, so its tap stays down: no address, no route; and with `-t none -u none`, so it
 *   opens nothing on the host.
 * - **Egress invariant.** After start the namespace must have no address but loopback and no route
 *   but loopback ({@link checkEgressInvariant}); otherwise nothing runs. The runtime's proxy stays
 *   the only way out.
 * - **Host → agent servers.** A reverse forwarder: for each listener a sandboxed process opens in
 *   the namespace (on 127.0.0.1, ::1 or a wildcard address), a server on the host's 127.0.0.1 at the
 *   same port, bridged through one helper inside the namespace over a unix socket in a private
 *   directory. Never pasta's `-t auto`, which binds `*:port` on every host interface. A port the
 *   host already uses is skipped and reported once.
 */

import { type ChildProcess, execFile, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, readdir, readFile, readlink, rm } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { linuxBinaries } from "./linux-binaries.js";
import { SandboxRuntimeError } from "./operation-types.js";

const run = promisify(execFile);

/** The holder's command inside its new namespaces: bring loopback up, report, hold. */
const HOLDER_SCRIPT = "ip link set lo up && echo ready && exec cat >/dev/null";

/**
 * The pasta flags: host loopback in (TCP and UDP), nothing out to the host (`-t none -u none`:
 * pasta's default is `auto`, which binds every namespace listener on all host interfaces), and
 * nothing configured on the namespace side.
 */
export const PASTA_FLAGS: readonly string[] = Object.freeze([
  "-q",
  "-T",
  "auto",
  "-U",
  "auto",
  "-t",
  "none",
  "-u",
  "none",
  "--no-map-gw",
  "--no-dhcp",
  "--no-ndp",
  "--no-dhcpv6",
  "--no-ra",
]);

/** How often the reverse forwarder looks for new listeners in the namespace. */
const FORWARD_POLL_MS = 500;
const START_TIMEOUT_MS = 10_000;

/**
 * The helper inside the namespace that the reverse forwarder bridges through: it listens on a
 * unix socket and, per connection, reads a 3-byte header (address family 4 or 6, port big-endian)
 * and splices the rest to that loopback port. It ends when its stdin closes (this program ended).
 */
const BRIDGE_SOURCE = `const net=require('node:net');const fs=require('node:fs');const path=process.argv[1];
try{fs.unlinkSync(path);}catch{}
const server=net.createServer(c=>{c.once('readable',function head(){const h=c.read(3);if(!h){c.once('readable',head);return;}
const host=h[0]===6?'::1':'127.0.0.1';const t=net.createConnection({host,port:h.readUInt16BE(1)});
t.on('error',()=>c.destroy());c.on('error',()=>t.destroy());c.pipe(t);t.pipe(c);});});
server.listen(path,()=>{fs.chmodSync(path,0o600);process.stdout.write('ready\\n');});
process.stdin.on('end',()=>process.exit(0));process.stdin.on('error',()=>process.exit(0));process.stdin.resume();`;

export interface ConnectionNetnsOptions {
  /**
   * A private directory of this connection (0700, outside every sandboxed command's reach, such
   * as the connection's state directory): it holds the reverse forwarder's unix socket.
   */
  runDir: string;
  /**
   * Where the bridge's unix socket goes, asked once per start of the namespace (default:
   * `forward-<pid>.sock` in {@link runDir}). Its directory must be private (0700) too. The device
   * passes a short path in `<machine dir>/run/` unique to this namespace instance: a socket path
   * is limited to 103 bytes, and a teardown removes only its own socket.
   */
  bridgeSocket?: (pid: number) => string;
  /** Binaries (default: found on PATH). A test seam and an override for unusual installs. */
  unshare?: string;
  pasta?: string;
  nsenter?: string;
  /** The Node binary the in-namespace bridge runs on (default: this process's). */
  node?: string;
  onDiagnostic?: (text: string) => void;
}

/** One listener in the namespace: its port, family, and the socket inode. */
interface Listener {
  port: number;
  family: 4 | 6;
  inode: string;
}

/**
 * The listening TCP sockets in a /proc/<pid>/net/tcp{,6} text that a host client could mean by
 * 127.0.0.1:port (loopback or wildcard local addresses). Relays on other 127.x addresses (the
 * runtime's per-command proxy relays) are left out.
 */
export function parseListeners(text: string, family: 4 | 6): Listener[] {
  const ok4 = new Set(["0100007F", "7F000001", "00000000"]);
  const ok6 = new Set([
    "00000000000000000000000001000000", // ::1 (little-endian words)
    "00000000000000000000000000000001", // ::1 (big-endian)
    "00000000000000000000000000000000", // ::
  ]);
  const out: Listener[] = [];
  for (const line of text.split("\n").slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 10 || f[3] !== "0A") continue;
    const [addr, port] = (f[1] ?? "").split(":");
    if (!addr || !port) continue;
    if (!(family === 4 ? ok4 : ok6).has(addr)) continue;
    out.push({ port: Number.parseInt(port, 16), family, inode: f[9] as string });
  }
  return out;
}

/**
 * Whether the namespace whose /proc/<pid>/net files are given has a way out besides loopback:
 * a non-loopback IPv4 local address, an IPv6 address on another interface, or any route on another
 * interface. Returns the first violation, or undefined.
 */
export function egressViolation(files: {
  route: string;
  ipv6Route: string;
  ifInet6: string;
  fibTrie: string;
}): string | undefined {
  for (const line of files.route.split("\n").slice(1)) {
    const iface = line.trim().split(/\s+/)[0];
    if (iface) return `an IPv4 route on ${iface}`;
  }
  for (const line of files.ipv6Route.split("\n")) {
    const f = line.trim().split(/\s+/);
    const iface = f[9];
    if (iface && iface !== "lo") return `an IPv6 route on ${iface}`;
  }
  for (const line of files.ifInet6.split("\n")) {
    const f = line.trim().split(/\s+/);
    const iface = f[5];
    if (iface && iface !== "lo") return `an IPv6 address on ${iface}`;
  }
  // fib_trie: a "/32 host LOCAL" entry follows its address line
  const lines = files.fibTrie.split("\n");
  for (let i = 1; i < lines.length; i++) {
    if (!/\/32 host LOCAL/.test(lines[i] as string)) continue;
    const address = /([\d.]+)\s*$/.exec(lines[i - 1] as string)?.[1];
    if (address && !address.startsWith("127.")) return `the IPv4 address ${address}`;
  }
  return undefined;
}

/** Whether process `pid` exists (a zombie counts as gone). */
function alive(pid: number): boolean {
  try {
    return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
}

const exited = (c: ChildProcess) => c.exitCode !== null || c.signalCode !== null;
const waitExit = (c: ChildProcess) =>
  exited(c) ? Promise.resolve() : new Promise<void>((r) => c.once("exit", () => r()));

/** The first line a child prints on stdout, or its failure (with what it said on stderr). */
function firstLine(child: ChildProcess, what: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let out = "";
    let err = "";
    const timer = setTimeout(() => fail(`${what} did not start within 10 s`), START_TIMEOUT_MS);
    const done = () => {
      clearTimeout(timer);
      child.stdout?.off("data", onOut);
      child.off("exit", onExit);
      child.off("error", onError);
    };
    const fail = (text: string) => {
      done();
      reject(new SandboxRuntimeError(text));
    };
    const onOut = (b: Buffer) => {
      out += b.toString();
      const nl = out.indexOf("\n");
      if (nl >= 0) {
        done();
        resolve(out.slice(0, nl));
      }
    };
    const onExit = () => fail(`${what} failed: ${err.trim() || "it exited"}`);
    const onError = (e: Error) => fail(`${what} failed: ${e.message}`);
    child.stderr?.on("data", (b: Buffer) => {
      if (err.length < 4096) err += b.toString();
    });
    child.stdout?.on("data", onOut);
    child.once("exit", onExit);
    child.once("error", onError);
  });
}

/**
 * A connection's shared network namespace (see the module comment). Owned by the staged device,
 * one per connection: {@link start} before the first sandboxed operation or service (it is
 * idempotent, and concurrent callers share one start), {@link stop} on every terminal end of the
 * connection. A namespace whose holder or pasta died refuses further use until it is stopped.
 */
export class ConnectionNetns {
  private holder: ChildProcess | undefined;
  private pastaPid: number | undefined;
  private bridge: ChildProcess | undefined;
  /** The bridge's socket file, removed on teardown. */
  private socket: string | undefined;
  private starting: Promise<void> | undefined;
  private failure: Error | undefined;
  private stopped = false;
  private poll: NodeJS.Timeout | undefined;
  private polling = false;
  private readonly forwards = new Map<number, { server: Server; inode: string }>();
  private readonly skipped = new Set<number>();

  constructor(private readonly o: ConnectionNetnsOptions) {}

  /** The holder's pid, the namespace sandboxed commands join (after {@link start}). */
  get pid(): number {
    const pid = this.holder?.pid;
    if (!pid || this.failure || this.stopped || !this.holder || exited(this.holder))
      throw new SandboxRuntimeError(
        this.failure?.message ?? "The connection's network namespace is not running",
      );
    return pid;
  }

  /** The ports the reverse forwarder serves on the host's 127.0.0.1 now. */
  forwardedPorts(): number[] {
    return [...this.forwards.keys()].sort((a, b) => a - b);
  }

  start(): Promise<void> {
    if (this.stopped)
      return Promise.reject(
        new SandboxRuntimeError("The connection's network namespace was stopped"),
      );
    if (this.failure) return Promise.reject(this.failure);
    this.starting ??= this.startOnce().catch(async (e: Error) => {
      this.failure = e;
      await this.teardown();
      throw e;
    });
    return this.starting;
  }

  /** `argv` run inside the namespace (its user and network namespaces). */
  wrap(argv: readonly string[]): string[] {
    return [
      this.o.nsenter ?? linuxBinaries().nsenter ?? "nsenter",
      "--preserve-credentials",
      "--user",
      "--net",
      "-t",
      String(this.pid),
      "--",
      ...argv,
    ];
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.starting?.catch(() => {});
    await this.teardown();
  }

  private async startOnce(): Promise<void> {
    if (process.platform !== "linux")
      throw new SandboxRuntimeError("A connection network namespace is Linux only");
    const holder = spawn(
      this.o.unshare ?? linuxBinaries().unshare ?? "unshare",
      ["--user", "--net", "--map-current-user", "--keep-caps", "sh", "-c", HOLDER_SCRIPT],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    this.holder = holder;
    holder.on("error", () => {});
    try {
      await firstLine(holder, "The connection's network namespace (unshare)");
    } catch (e) {
      throw new SandboxRuntimeError(
        `${(e as Error).message}. Unprivileged user namespaces must be allowed; on Ubuntu 24.04 ` +
          "run: sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0",
      );
    }
    holder.stdout?.resume();
    holder.stderr?.resume();
    holder.once("exit", () => {
      if (!this.stopped)
        this.fail("The connection's network namespace ended; reconnect the device");
    });
    const pid = holder.pid as number;
    // pasta forks into the background once its forwarding is set up; the pid file names it
    const pidFile = join(this.o.runDir, `pasta-${pid}.pid`);
    await mkdir(this.o.runDir, { recursive: true, mode: 0o700 });
    try {
      await run(
        this.o.pasta ?? linuxBinaries().pasta ?? "pasta",
        [...PASTA_FLAGS, "-P", pidFile, String(pid)],
        {
          timeout: START_TIMEOUT_MS,
        },
      );
      this.pastaPid = Number((await readFile(pidFile, "utf8")).trim());
    } catch (e) {
      const err = e as { stderr?: string; message: string };
      throw new SandboxRuntimeError(
        `pasta could not attach to the connection's network namespace: ${(err.stderr || err.message).trim()}`,
      );
    } finally {
      await rm(pidFile, { force: true });
    }
    await this.checkEgressInvariant();
    await this.startBridge();
    this.poll = setInterval(() => void this.refreshForwards(), FORWARD_POLL_MS);
    this.poll.unref();
    await this.refreshForwards();
  }

  /** Refuses to run unless the namespace has no address and no route but loopback. */
  async checkEgressInvariant(): Promise<void> {
    const net = `/proc/${this.pid}/net`;
    const read = (name: string) => readFile(join(net, name), "utf8").catch(() => "");
    const violation = egressViolation({
      route: await read("route"),
      ipv6Route: await read("ipv6_route"),
      ifInet6: await read("if_inet6"),
      fibTrie: await read("fib_trie"),
    });
    if (violation)
      throw new SandboxRuntimeError(
        `The connection's network namespace has ${violation}: sandboxed commands would bypass the proxy, so none run`,
      );
  }

  private async startBridge(): Promise<void> {
    const socket =
      this.o.bridgeSocket?.(this.pid) ?? join(this.o.runDir, `forward-${this.pid}.sock`);
    await mkdir(dirname(socket), { recursive: true, mode: 0o700 });
    this.socket = socket;
    const argv = this.wrap([this.o.node ?? process.execPath, "-e", BRIDGE_SOURCE, socket]);
    const bridge = spawn(argv[0] as string, argv.slice(1), { stdio: ["pipe", "pipe", "pipe"] });
    this.bridge = bridge;
    bridge.on("error", () => {});
    await firstLine(bridge, "The reverse forwarder of the connection's network namespace");
    bridge.stdout?.resume();
    bridge.stderr?.resume();
    bridge.once("exit", () => {
      if (!this.stopped)
        this.fail(
          "The reverse forwarder of the connection's network namespace stopped; reconnect the device",
        );
    });
  }

  private fail(text: string) {
    this.failure ??= new SandboxRuntimeError(text);
    this.o.onDiagnostic?.(text);
    void this.teardown();
  }

  /**
   * The agent's listeners in the namespace now: listening sockets held by a process in the
   * namespace whose descriptors this program can read (the sandboxed commands and services, all
   * this user's). pasta's mirrors of host ports are held by pasta, whose descriptors no one reads,
   * so they never count: forwarding one back would loop a connection to the host's own port.
   */
  private async listeners(): Promise<Map<number, Listener>> {
    const pid = this.pid;
    const read = (path: string) => readFile(path, "utf8").catch(() => "");
    const all: Listener[] = [];
    for (const family of [4, 6] as const)
      all.push(
        ...parseListeners(await read(`/proc/${pid}/net/tcp${family === 6 ? "6" : ""}`), family),
      );
    const known = new Set([...this.forwards.values()].map((f) => f.inode));
    const owned = all.some((l) => !known.has(l.inode)) ? await this.ownedInodes(pid) : new Set();
    const found = new Map<number, Listener>();
    for (const l of all)
      if ((known.has(l.inode) || owned.has(l.inode)) && !found.has(l.port)) found.set(l.port, l);
    return found;
  }

  /** The socket inodes held by the processes in the holder's network namespace. */
  private async ownedInodes(holder: number): Promise<Set<string>> {
    const inodes = new Set<string>();
    const net = await readlink(`/proc/${holder}/ns/net`).catch(() => undefined);
    if (!net) return inodes;
    for (const entry of await readdir("/proc").catch(() => [] as string[])) {
      if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
      if ((await readlink(`/proc/${entry}/ns/net`).catch(() => "")) !== net) continue;
      const fds = `/proc/${entry}/fd`;
      for (const fd of await readdir(fds).catch(() => [] as string[])) {
        const m = /^socket:\[(\d+)\]$/.exec(await readlink(join(fds, fd)).catch(() => ""));
        if (m) inodes.add(m[1] as string);
      }
    }
    return inodes;
  }

  private async refreshForwards(): Promise<void> {
    if (this.polling || this.stopped || this.failure) return;
    // pasta gone: the host's loopback no longer reaches the namespace (egress stays closed)
    if (this.pastaPid && !alive(this.pastaPid)) {
      this.fail(
        "pasta, which brings the host's loopback into the connection's network namespace, ended; reconnect the device",
      );
      return;
    }
    this.polling = true;
    try {
      const now = await this.listeners();
      for (const [port, forward] of this.forwards)
        if (now.get(port)?.inode !== forward.inode) {
          // gone, or another socket now (a new server, or pasta mirroring this forward)
          this.forwards.delete(port);
          forward.server.close();
        }
      for (const port of this.skipped) if (!now.has(port)) this.skipped.delete(port);
      for (const listener of now.values())
        if (!this.forwards.has(listener.port) && !this.skipped.has(listener.port))
          await this.forward(listener);
    } catch {
      // the namespace is going away; its exit handler reports it
    } finally {
      this.polling = false;
    }
  }

  private forward(listener: Listener): Promise<void> {
    const { port } = listener;
    const server = createServer((client) => void this.bridgeConnection(port, client));
    return new Promise((resolve) => {
      server.once("error", (e: NodeJS.ErrnoException) => {
        this.skipped.add(port);
        this.o.onDiagnostic?.(
          `Port ${port} of a sandboxed server is not opened on this computer's 127.0.0.1: ${e.code === "EADDRINUSE" ? "the port is in use here" : e.message}`,
        );
        resolve();
      });
      server.listen({ port, host: "127.0.0.1", exclusive: true }, () => {
        server.removeAllListeners("error");
        server.on("error", () => {});
        this.forwards.set(port, { server, inode: listener.inode });
        resolve();
      });
    });
  }

  /** A private bridge into the namespace, also used to probe a pasta mirror before use. */
  dialLoopback(port: number, family: 4 | 6 = 4): Socket {
    if (!this.socket || this.stopped || this.failure) throw new Error("no bridge");
    const upstream = createConnection(this.socket);
    const head = Buffer.alloc(3);
    head[0] = family;
    head.writeUInt16BE(port, 1);
    upstream.write(head);
    return upstream;
  }

  private async bridgeConnection(port: number, client: Socket): Promise<void> {
    client.on("error", () => {});
    try {
      // checked again per connection: the same socket still listens (not pasta's mirror of this
      // forward, which would loop the connection back to the host)
      const listener = (await this.listeners()).get(port);
      if (!listener || listener.inode !== this.forwards.get(port)?.inode) throw new Error("gone");
      const upstream = this.dialLoopback(port, listener.family);
      upstream.on("error", () => client.destroy());
      client.on("close", () => upstream.destroy());
      client.pipe(upstream);
      upstream.pipe(client);
    } catch {
      client.destroy();
    }
  }

  private async teardown(): Promise<void> {
    clearInterval(this.poll);
    this.poll = undefined;
    for (const { server } of this.forwards.values()) server.close();
    this.forwards.clear();
    const bridge = this.bridge;
    if (bridge && !exited(bridge)) {
      bridge.kill("SIGKILL");
      await waitExit(bridge);
    }
    if (this.socket) await rm(this.socket, { force: true });
    this.socket = undefined;
    const pasta = this.pastaPid;
    this.pastaPid = undefined;
    if (pasta) {
      // only the pasta this namespace started: its command line still names the holder's pid
      const cmd = await readFile(`/proc/${pasta}/cmdline`, "utf8").catch(() => "");
      if (cmd.split("\0").includes(String(this.holder?.pid)))
        try {
          process.kill(pasta, "SIGTERM");
        } catch {}
    }
    const holder = this.holder;
    if (holder && !exited(holder)) {
      holder.stdin?.end();
      holder.kill("SIGKILL");
      await waitExit(holder);
    }
  }
}
