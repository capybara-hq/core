import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, chown, lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import {
  type DeviceEngineGuardOptions,
  type GuardReason,
  startDeviceEngineGuard,
} from "@capybara-hq/kernel";

/**
 * A harness around the real device-engine guard (core#2312 C2b): the kernel's own
 * `startDeviceEngineGuard`, started in this process with a fresh test caller secret, a fresh
 * deployment ID, K created by the guard in a temp directory, and pinned images. `connect` opens one
 * HTTP/1.1 connection (to the guard's socket, or to sandbox-proxy in front of it) that carries the
 * challenge, the attest and the business requests in order, as the kernel's route does.
 *
 * The caller proof is computed here from its definition, not with the kernel's helper, so a
 * change to the guard's proof fails these tests instead of passing on both sides.
 */

/** The caller proof's domain and request line (spec 2026-12-19 docker-production-transport §2.2). */
const CALLER_DOMAIN = "cap engine caller v1";
const ATTEST_LINE = "GET /_capybara/attest HTTP/1.1";

/** Placeholder pins: syntactically valid references no Engine has (attest reports them false). */
export const GUARD_TEST_IMAGES = {
  sandbox: `ghcr.io/capybara-hq/capybara-sandbox@sha256:${"a".repeat(64)}`,
  egress: `ghcr.io/capybara-hq/capybara-sandbox-egress@sha256:${"b".repeat(64)}`,
} as const;

export interface DeviceEngineGuardHarnessOptions {
  /** The Engine socket the guard holds: a real `/var/run/docker.sock` or a fake Engine's. */
  engineSocket: string;
  /** The group the Engine socket must have; default: the socket's current group. */
  engineGid?: number;
  /**
   * The owner the Engine socket must have. Default 0 (root), as in production; a fake Engine's
   * socket belongs to the test user, so pass `process.getuid()` for one.
   */
  engineOwnerUid?: number;
  /** Default {@link GUARD_TEST_IMAGES}. */
  images?: { sandbox: string; egress: string };
  /** Paired mode: the isolation guard's probe socket. */
  probeSocket?: string;
  /**
   * The group the listen directory and socket belong to (0710 and 0660), so a container user
   * that joins it (HAProxy's uid 99) reaches the socket; default: this process's group.
   */
  socketGid?: number;
  /**
   * A listen directory the caller prepared instead, as production's one-shot does: owned by this
   * process, setgid and in a group this process need not belong to (the guard socket's group,
   * 10005, which only HAProxy joins). The socket inherits that group, so the harness chowns
   * nothing; it removes the directory on close. Not with `socketGid`.
   */
  socketDir?: string;
  /** Test only: accept connections without `x-capybara-src` (direct connections, no HAProxy). */
  allowMissingSourceForTests?: boolean;
  /** Other guard options (limits, deadlines, volume driver). */
  guard?: Partial<
    Omit<
      DeviceEngineGuardOptions,
      "listen" | "engineSocket" | "keyPath" | "callerSecret" | "deploymentId" | "images"
    >
  >;
}

export interface GuardResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
  text: string;
  json<T = Record<string, unknown>>(): T;
}

export interface GuardUpgrade {
  status: number;
  headers: Record<string, string>;
  /** After a 101: the raw stream, with any bytes that came with the response head unshifted. */
  socket: Socket;
  /** Without a 101: the response body (the connection is closed). */
  body?: Buffer;
}

export type GuardTarget = { path: string } | { host: string; port: number };

/**
 * One keep-alive HTTP/1.1 connection, requests strictly in sequence. It never redials: once the
 * peer closes it, every later request fails, so a test sees when a refusal ended its connection.
 */
export interface GuardClient {
  request(
    method: string,
    target: string,
    options?: { headers?: Record<string, string>; body?: string | Buffer },
  ): Promise<GuardResponse>;
  /** `GET /_capybara/challenge` with extra `headers`; the nonce when it answered 200. */
  challenge(
    headers?: Record<string, string>,
  ): Promise<{ response: GuardResponse; nonce: Buffer | undefined }>;
  /**
   * The challenge, then the attest with a proof over its nonce made with `secret`, both with
   * extra `headers` (a forged `x-capybara-src`, say).
   */
  attest(secret?: string, headers?: Record<string, string>): Promise<GuardResponse>;
  /** An upgrade request (`POST /v1.44/exec/<id>/start`); terminal for this connection. */
  upgrade(target: string, body: string | Buffer): Promise<GuardUpgrade>;
  /** True once the peer closed the connection (or it was destroyed). */
  readonly closed: boolean;
  destroy(): void;
}

export interface DeviceEngineGuardHarness {
  /** The guard's Unix socket, `<dir>/guard.sock`. */
  socket: string;
  /** The listen directory, to bind-mount at `/run/capybara-device-engine-guard`. */
  dir: string;
  keyPath: string;
  callerSecret: string;
  deploymentId: string;
  images: { sandbox: string; egress: string };
  /** Every refusal reason the guard reported, in order. */
  refusals: GuardReason[];
  /** Opens a connection to `target` (default: the guard's own socket). */
  connect(target?: GuardTarget): Promise<GuardClient>;
  close(): Promise<void>;
}

/** HMAC-SHA256(secret, domain ‖ nonce ‖ request line), hex. */
export function guardCallerProof(secret: string, nonce: Buffer): string {
  return createHmac("sha256", secret)
    .update(CALLER_DOMAIN)
    .update(nonce)
    .update(ATTEST_LINE)
    .digest("hex");
}

export async function startDeviceEngineGuardHarness(
  options: DeviceEngineGuardHarnessOptions,
): Promise<DeviceEngineGuardHarness> {
  // Under /tmp: a Unix socket path must stay short (macOS allows 104 bytes).
  if (options.socketDir !== undefined && options.socketGid !== undefined)
    throw new Error("Pass socketDir or socketGid, not both");
  const dir = options.socketDir ?? (await mkdtemp("/tmp/cap-device-guard-"));
  const keyDir = await mkdtemp("/tmp/cap-device-guard-key-");
  const stop: (() => Promise<unknown>)[] = [
    () => rm(dir, { recursive: true, force: true }),
    () => rm(keyDir, { recursive: true, force: true }),
  ];
  try {
    const prepared = options.socketDir !== undefined;
    const gid = prepared ? (await lstat(dir)).gid : (options.socketGid ?? process.getgid?.() ?? 0);
    if (!prepared) {
      await chown(dir, -1, gid);
      await chmod(dir, 0o710);
    }
    await mkdir(join(keyDir, "k.d"), { mode: 0o700 });
    const socket = join(dir, "guard.sock");
    const keyPath = join(keyDir, "k.d", "k");
    const callerSecret = randomBytes(32).toString("base64");
    const deploymentId = randomUUID();
    const images = options.images ?? { ...GUARD_TEST_IMAGES };
    const refusals: GuardReason[] = [];
    const engineGid = options.engineGid ?? (await lstat(options.engineSocket)).gid;
    const guard = await startDeviceEngineGuard({
      ...options.guard,
      listen: socket,
      engineSocket: options.engineSocket,
      engineGid,
      ...(options.engineOwnerUid !== undefined && { engineOwnerUid: options.engineOwnerUid }),
      keyPath,
      callerSecret,
      deploymentId,
      images,
      ...(options.probeSocket !== undefined && { probeSocket: options.probeSocket }),
      ...(options.allowMissingSourceForTests && { allowMissingSourceForTests: true }),
      onRefusal: (reason) => {
        refusals.push(reason);
        options.guard?.onRefusal?.(reason);
      },
    });
    stop.unshift(() => guard.close());
    if (!prepared) await chown(socket, -1, gid);
    else if ((await lstat(socket)).gid !== gid)
      throw new Error(`The guard socket did not inherit group ${gid}: is ${dir} setgid?`);
    const clients = new Set<GuardClient>();
    return {
      socket,
      dir,
      keyPath,
      callerSecret,
      deploymentId,
      images,
      refusals,
      async connect(target = { path: socket }) {
        const client = await openGuardClient(target, callerSecret);
        clients.add(client);
        return client;
      },
      async close() {
        for (const client of clients) client.destroy();
        for (const fn of stop) await fn().catch(() => undefined);
      },
    };
  } catch (error) {
    for (const fn of stop) await fn().catch(() => undefined);
    throw error;
  }
}

/** Bytes read from a socket on demand, so a response is parsed exactly to its end. */
class Reader {
  private buffer = Buffer.alloc(0);
  private ended = false;
  private wake: (() => void) | undefined;
  private readonly onData = (chunk: Buffer) => {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    this.notify();
  };
  private readonly onEnd = () => {
    this.ended = true;
    this.notify();
  };

  constructor(private readonly socket: Socket) {
    socket.on("data", this.onData);
    socket.once("end", this.onEnd);
    socket.once("close", this.onEnd);
  }

  private notify() {
    const wake = this.wake;
    this.wake = undefined;
    wake?.();
  }

  private async more(): Promise<boolean> {
    if (this.ended) return false;
    await new Promise<void>((resolve) => {
      this.wake = resolve;
    });
    return true;
  }

  async until(delimiter: string): Promise<Buffer> {
    for (;;) {
      const at = this.buffer.indexOf(delimiter);
      if (at >= 0) {
        const out = this.buffer.subarray(0, at);
        this.buffer = this.buffer.subarray(at + delimiter.length);
        return out;
      }
      if (!(await this.more())) throw new Error("The connection closed mid-response");
    }
  }

  async exactly(size: number): Promise<Buffer> {
    while (this.buffer.length < size)
      if (!(await this.more())) throw new Error("The connection closed mid-response");
    const out = this.buffer.subarray(0, size);
    this.buffer = this.buffer.subarray(size);
    return out;
  }

  async rest(): Promise<Buffer> {
    while (await this.more());
    const out = this.buffer;
    this.buffer = Buffer.alloc(0);
    return out;
  }

  /** Stops reading and hands back what was buffered (the start of an upgraded stream). */
  detach(): Buffer {
    this.socket.off("data", this.onData);
    this.socket.off("end", this.onEnd);
    this.socket.off("close", this.onEnd);
    const out = this.buffer;
    this.buffer = Buffer.alloc(0);
    return out;
  }
}

async function readHead(reader: Reader) {
  const lines = (await reader.until("\r\n\r\n")).toString("latin1").split("\r\n");
  const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(lines[0] ?? "")?.[1]);
  if (!Number.isInteger(status)) throw new Error(`Not an HTTP response: ${lines[0]}`);
  const headers: Record<string, string> = {};
  for (const line of lines.slice(1)) {
    const at = line.indexOf(":");
    if (at > 0) headers[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim();
  }
  return { status, headers };
}

async function readBody(reader: Reader, method: string, status: number, h: Record<string, string>) {
  if (method === "HEAD" || status === 204 || status === 304 || status < 200) return Buffer.alloc(0);
  if (h["transfer-encoding"]?.toLowerCase() === "chunked") {
    const parts: Buffer[] = [];
    for (;;) {
      const size = Number.parseInt((await reader.until("\r\n")).toString("latin1"), 16);
      if (!Number.isInteger(size)) throw new Error("Bad chunk size");
      if (size === 0) {
        while ((await reader.until("\r\n")).length > 0);
        return Buffer.concat(parts);
      }
      parts.push(await reader.exactly(size));
      await reader.until("\r\n");
    }
  }
  if (h["content-length"] !== undefined) return reader.exactly(Number(h["content-length"]));
  return reader.rest();
}

function response(status: number, headers: Record<string, string>, body: Buffer): GuardResponse {
  const text = body.toString("utf8");
  return { status, headers, body, text, json: <T>() => JSON.parse(text) as T };
}

async function openGuardClient(target: GuardTarget, secret: string): Promise<GuardClient> {
  const socket = "path" in target ? createConnection(target.path) : createConnection(target);
  socket.on("error", () => socket.destroy());
  await once(socket, "connect");
  socket.setNoDelay(true);
  let closed = false;
  socket.once("close", () => {
    closed = true;
  });
  const reader = new Reader(socket);
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn, fn);
    queue = next.catch(() => undefined);
    return next;
  };
  const write = (method: string, path: string, headers: Record<string, string>, body?: Buffer) => {
    if (closed || socket.destroyed) throw new Error("The guard connection is closed");
    const all: Record<string, string> = {
      Host: "sandbox-proxy",
      ...headers,
      ...(body !== undefined && { "Content-Length": String(body.length) }),
    };
    const head = Object.entries(all)
      .map(([k, v]) => `${k}: ${v}\r\n`)
      .join("");
    socket.write(`${method} ${path} HTTP/1.1\r\n${head}\r\n`);
    if (body?.length) socket.write(body);
  };
  const client: GuardClient = {
    get closed() {
      return closed || socket.destroyed;
    },
    request(method, path, options = {}) {
      return serial(async () => {
        const body = options.body === undefined ? undefined : Buffer.from(options.body);
        write(method, path, options.headers ?? {}, body);
        const head = await readHead(reader);
        return response(
          head.status,
          head.headers,
          await readBody(reader, method, head.status, head.headers),
        );
      });
    },
    async challenge(headers = {}) {
      const answer = await client.request("GET", "/_capybara/challenge", { headers });
      if (answer.status !== 200) return { response: answer, nonce: undefined };
      return { response: answer, nonce: Buffer.from(String(answer.json().nonce), "hex") };
    },
    async attest(withSecret = secret, headers = {}) {
      const { response: answer, nonce } = await client.challenge(headers);
      if (!nonce) return answer;
      return client.request("GET", "/_capybara/attest", {
        headers: { ...headers, "x-capybara-caller": guardCallerProof(withSecret, nonce) },
      });
    },
    upgrade(path, raw) {
      return serial(async () => {
        const body = Buffer.from(raw);
        write(
          "POST",
          path,
          { "Content-Type": "application/json", Connection: "Upgrade", Upgrade: "tcp" },
          body,
        );
        const head = await readHead(reader);
        if (head.status !== 101) {
          const rest = await readBody(reader, "POST", head.status, head.headers);
          socket.destroy();
          return { ...head, socket, body: rest };
        }
        const early = reader.detach();
        if (early.length) socket.unshift(early);
        return { ...head, socket };
      });
    },
    destroy: () => socket.destroy(),
  };
  return client;
}
