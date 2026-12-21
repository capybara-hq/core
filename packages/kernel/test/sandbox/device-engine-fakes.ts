import { createHmac } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EGRESS_HEALTHCHECK } from "../../src/sandbox/device-engine-guard/create-body.js";
import {
  ByteReader,
  readStrictResponse,
} from "../../src/sandbox/device-engine-guard/engine-wire.js";
import { SANDBOX_SECCOMP_OPT } from "../../src/sandbox/device-engine-guard/seccomp-profile.js";

/** A short temporary directory: macOS limits Unix socket paths to 104 bytes. */
export async function shortTmp() {
  const dir = await mkdtemp(join(tmpdir(), "deg-"));
  return { dir, remove: () => rm(dir, { recursive: true, force: true }) };
}

export interface FakeEngineRequest {
  connection: number;
  method: string;
  path: string;
  head: string;
  body: Buffer;
}

export const SANDBOX_IMAGE = `ghcr.io/capybara-hq/capybara-sandbox@sha256:${"a".repeat(64)}`;
export const EGRESS_IMAGE = `ghcr.io/capybara-hq/capybara-sandbox-egress@sha256:${"b".repeat(64)}`;

/** The device the profile bodies belong to, and its container create's path and query. */
export const DEVICE_ID = "0e0e0e0e-1111-4222-8333-444455556666";
export const CONTAINER_CREATE = `/v1.44/containers/create?name=cap-device-${DEVICE_ID}-g1`;
/** The device's egress proxy create, and the device's internal network (C4b). */
export const EGRESS_CREATE = `/v1.44/containers/create?name=cap-device-${DEVICE_ID}-egress`;
export const DEVICE_NETWORK = `cap-device-${DEVICE_ID}-net`;

/**
 * A container create body the guard admits: the transport's profile with the forbidden keys left
 * out (spec §2.6). `hostConfig` and `top` override or add fields; an `undefined` value drops one.
 */
/**
 * The transport's create body for the image `top.Image` names (the sandbox by default): the
 * sandbox profile, or the mount-free egress proxy profile. `undefined` drops a field.
 */
export function profileCreate(
  hostConfig: Record<string, unknown> = {},
  top: Record<string, unknown> = {},
): Record<string, unknown> {
  const drop = (value: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined));
  const egress = top.Image === EGRESS_IMAGE;
  const common = {
    Privileged: false,
    CapDrop: ["ALL"],
    NetworkMode: "none",
    PidMode: "",
    IpcMode: "private",
    CgroupnsMode: "private",
    UTSMode: "",
    UsernsMode: "",
    SecurityOpt: ["no-new-privileges", SANDBOX_SECCOMP_OPT],
    ReadonlyRootfs: true,
    Runtime: "runc",
    Init: true,
  };
  if (egress)
    return drop({
      Image: EGRESS_IMAGE,
      User: "1000",
      Env: ["MODE=allowlist", 'ALLOW_HOSTS=["example.com"]'],
      Labels: { "dev.capybara.owner": "kernel" },
      Healthcheck: EGRESS_HEALTHCHECK,
      ...top,
      HostConfig: drop({
        ...common,
        NetworkMode: "cap-sandbox",
        NanoCpus: 500_000_000,
        Memory: 134_217_728,
        MemorySwap: 134_217_728,
        PidsLimit: 128,
        ShmSize: 67_108_864,
        ...hostConfig,
      }),
    });
  return drop({
    Image: SANDBOX_IMAGE,
    WorkingDir: "/workspace",
    User: "0",
    Env: ["LANG=C.UTF-8"],
    Cmd: ["/opt/cap/init"],
    Labels: { "dev.capybara.owner": "kernel" },
    ...top,
    HostConfig: drop({
      ...common,
      CapAdd: ["CHOWN", "KILL", "SETGID", "SETUID"],
      Mounts: [
        {
          Type: "volume",
          Source: `cap-device-${DEVICE_ID}-ws`,
          Target: "/workspace",
          ReadOnly: false,
        },
      ],
      Tmpfs: { "/tmp": "size=64m,mode=0700,nosuid,nodev,noexec" },
      NanoCpus: 1_000_000_000,
      Memory: 536_870_912,
      MemorySwap: 536_870_912,
      PidsLimit: 1024,
      ShmSize: 67_108_864,
      ...hostConfig,
    }),
  });
}

export function defaultInfo(id: string): Record<string, unknown> {
  return {
    ID: id,
    ServerVersion: "29.1.2",
    Containers: 3,
    SecurityOptions: ["name=apparmor", "name=seccomp,profile=builtin", "name=cgroupns"],
    CgroupVersion: "2",
    Runtimes: {
      runc: { path: "runc" },
      runsc: { path: "/usr/local/bin/runsc", runtimeArgs: ["--oci-seccomp"] },
    },
    Labels: [],
  };
}

function chunked(body: string) {
  const bytes = Buffer.from(body);
  const half = Math.floor(bytes.length / 2);
  const parts = [bytes.subarray(0, half), bytes.subarray(half)].filter((p) => p.length);
  return `${parts.map((p) => `${p.length.toString(16)}\r\n${p.toString()}\r\n`).join("")}0\r\n\r\n`;
}

export function jsonReply(
  status: number,
  value: unknown,
  framing: "length" | "chunked" = "length",
) {
  const body = typeof value === "string" ? value : `${JSON.stringify(value)}\n`;
  const reason = status === 200 ? "OK" : status === 201 ? "Created" : "Status";
  return framing === "chunked"
    ? `HTTP/1.1 ${status} ${reason}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n${chunked(body)}`
    : `HTTP/1.1 ${status} ${reason}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
}

/**
 * A scripted device Engine on a Unix socket. It parses the guard's sequential HTTP/1.1 requests
 * (fixed Content-Length bodies only), records every one, and answers from its defaults unless
 * `reply` returns raw bytes. An `Upgrade: tcp` request gets 101 and then an echo tunnel.
 */
/** The IPAM a network inspect shows when its create chose none (dockerd 29). */
export const DEFAULT_IPAM = {
  Driver: "default",
  Options: {},
  Config: [{ Subnet: "192.168.32.0/20" }],
};

export async function startFakeEngine(dir: string, name: string, id: string) {
  const path = join(dir, name);
  const live = new Set<Socket>();
  const changes = new EventEmitter();
  const held: (() => void)[] = [];
  let connections = 0;
  const engine = {
    path,
    id,
    requests: [] as FakeEngineRequest[],
    get connections() {
      return connections;
    },
    info: defaultInfo(id) as Record<string, unknown> | string,
    infoFraming: "chunked" as "length" | "chunked",
    images: new Set<string>([SANDBOX_IMAGE, EGRESS_IMAGE]),
    /** Network name to its inspect body (without Name and Id). */
    networks: new Map<string, Record<string, unknown>>(),
    /** Raw reply override; undefined falls back to the defaults. */
    reply: undefined as ((request: FakeEngineRequest) => string | undefined) | undefined,
    /**
     * A scripted attached exec: after the 101, the stdin bytes are collected until `tunnel`
     * answers raw bytes for them (a Docker multiplexed stream), which are written before the
     * Engine ends the connection, as dockerd does when the exec's process exits. Undefined keeps
     * waiting for more stdin. Without it a tunnel echoes.
     */
    tunnel: undefined as
      | ((request: FakeEngineRequest, stdin: Buffer) => Buffer | undefined)
      | undefined,
    /** The stdin bytes of every scripted tunnel, in order. */
    stdins: [] as Buffer[],
    /** The business requests: everything but the guard's own measurements and inspections. */
    business() {
      return engine.requests.filter(
        (r) =>
          !(
            r.method === "GET" && /^\/v1\.44\/(info|images\/.+\/json|networks\/[^/]+)$/.test(r.path)
          ),
      );
    },
    /** Resolves once a request for `path` arrived. */
    async waitForRequest(path: string, count = 1) {
      while (engine.requests.filter((r) => r.path === path).length < count)
        await once(changes, "request");
    },
    /** While set, `/info` answers wait for `releaseInfo()`. */
    holdInfo: false,
    releaseInfo() {
      engine.holdInfo = false;
      for (const send of held.splice(0)) send();
    },
    /** Ends every Engine connection after its pending writes (a close-delimited body ends here). */
    dropConnections() {
      for (const socket of live) socket.end();
    },
    close: async () => {
      for (const socket of live) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };

  function answer(request: FakeEngineRequest): string {
    const custom = engine.reply?.(request);
    if (custom !== undefined) return custom;
    const { method, path: p } = request;
    if (method === "GET" && p === "/v1.44/info")
      return jsonReply(
        200,
        typeof engine.info === "string" ? engine.info : engine.info,
        engine.infoFraming,
      );
    const image = /^\/v1\.44\/images\/(.+)\/json$/.exec(p)?.[1];
    if (method === "GET" && image) {
      return engine.images.has(image)
        ? jsonReply(200, { Id: `sha256:${"c".repeat(64)}`, RepoDigests: [image] })
        : jsonReply(404, { message: "No such image" });
    }
    const network = /^\/v1\.44\/networks\/([^/]+)$/.exec(p)?.[1];
    if (method === "GET" && network) {
      const found = engine.networks.get(network);
      return found
        ? jsonReply(200, { Name: network, Id: "d".repeat(64), IPAM: DEFAULT_IPAM, ...found })
        : jsonReply(404, { message: "network not found" });
    }
    if (method === "POST" && p.startsWith("/v1.44/containers/create"))
      return jsonReply(201, { Id: "e".repeat(64), Warnings: [] });
    return jsonReply(200, {});
  }

  function accept(socket: Socket) {
    const connection = ++connections;
    live.add(socket);
    socket.once("close", () => live.delete(socket));
    socket.on("error", () => socket.destroy());
    let pending = Buffer.alloc(0);
    let tunnel = false;
    let scripted: { request: FakeEngineRequest; stdin: Buffer } | undefined;
    const feed = (chunk: Buffer) => {
      if (!scripted) return;
      scripted.stdin = Buffer.concat([scripted.stdin, chunk]);
      const answer = engine.tunnel?.(scripted.request, scripted.stdin);
      if (answer === undefined) return;
      engine.stdins.push(scripted.stdin);
      scripted = undefined;
      socket.end(answer);
    };
    socket.on("data", (chunk: Buffer) => {
      if (tunnel) {
        if (scripted) feed(chunk);
        else socket.write(chunk);
        return;
      }
      pending = Buffer.concat([pending, chunk]);
      while (pending.length) {
        const split = pending.indexOf("\r\n\r\n");
        if (split < 0) return;
        const head = pending.toString("latin1", 0, split);
        const [method = "", target = ""] = head.split(" ");
        const length = Number(/^content-length: *(\d+)$/im.exec(head)?.[1] ?? 0);
        const size = split + 4 + length;
        if (pending.length < size) return;
        const request = {
          connection,
          method,
          path: target,
          head,
          body: pending.subarray(split + 4, size),
        };
        pending = pending.subarray(size);
        engine.requests.push(request);
        changes.emit("request");
        if (/^upgrade: *tcp$/im.test(head) && engine.reply?.(request) === undefined) {
          socket.write(
            "HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.raw-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n",
          );
          tunnel = true;
          if (engine.tunnel) scripted = { request, stdin: Buffer.alloc(0) };
          const rest = pending;
          pending = Buffer.alloc(0);
          if (scripted) feed(rest);
          else if (rest.length) socket.write(rest);
          return;
        }
        if (engine.holdInfo && request.path === "/v1.44/info") {
          const reply = answer(request);
          held.push(() => socket.write(reply));
        } else socket.write(answer(request));
      }
    });
  }

  const server: Server = createServer(accept);
  server.listen(path);
  await once(server, "listening");
  return engine;
}

export type FakeEngine = Awaited<ReturnType<typeof startFakeEngine>>;

/** Docker's multiplexed stream framing of an attached exec without a TTY (1 stdout, 2 stderr). */
export function multiplexed(...parts: [1 | 2, Buffer | string][]) {
  return Buffer.concat(
    parts.map(([stream, data]) => {
      const bytes = Buffer.from(data);
      const head = Buffer.alloc(8);
      head[0] = stream;
      head.writeUInt32BE(bytes.length, 4);
      return Buffer.concat([head, bytes]);
    }),
  );
}

/** One agent output frame (image contract v2): a 4-byte big-endian length, then the JSON. */
export function agentFrame(value: unknown) {
  const body = Buffer.from(JSON.stringify(value));
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length);
  return Buffer.concat([head, body]);
}

/** The whole stdin request frame once it arrived, else undefined. */
export function completeFrame(stdin: Buffer): Buffer | undefined {
  if (stdin.length < 4) return undefined;
  const size = stdin.readUInt32BE(0);
  return stdin.length >= 4 + size ? stdin.subarray(4, 4 + size) : undefined;
}

/** The caller secret the tests give the guard (the kernel's `sandbox.engineGuard.callerSecret`). */
export const TEST_CALLER_SECRET = "test-caller-secret-0123456789abcdef";

/**
 * The caller proof, computed here independently of the guard: HMAC-SHA256(secret,
 * "cap engine caller v1" ‖ nonce ‖ request line), hex.
 */
export function callerProof(secret: string, nonce: Buffer, requestLine: string) {
  return createHmac("sha256", secret)
    .update("cap engine caller v1")
    .update(nonce)
    .update(requestLine)
    .digest("hex");
}

export const ATTEST_LINE = "GET /_capybara/attest HTTP/1.1";

/** A raw keep-alive client connection to the guard. */
export async function connectRaw(path: string, secret = TEST_CALLER_SECRET) {
  const socket = createConnection(path);
  socket.on("error", () => socket.destroy());
  await once(socket, "connect");
  const reader = new ByteReader(socket);
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  const client = {
    socket,
    closed,
    async send(
      method: string,
      target: string,
      options: { headers?: Record<string, string>; body?: string } = {},
    ) {
      const body = options.body === undefined ? undefined : Buffer.from(options.body);
      const headers = {
        Host: "guard",
        ...(body && { "Content-Type": "application/json", "Content-Length": String(body.length) }),
        ...options.headers,
      };
      const lines = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`);
      socket.write(`${method} ${target} HTTP/1.1\r\n${lines.join("")}\r\n`);
      if (body) socket.write(body);
      const response = await readStrictResponse(reader, 8 * 1024 * 1024, { allowLeftover: true });
      return {
        status: response.status,
        headers: response.headers,
        text: response.body.toString("utf8"),
        json: () => JSON.parse(response.body.toString("utf8")) as Record<string, unknown>,
      };
    },
    /** Asks the guard for this connection's nonce. */
    async challenge(headers: Record<string, string> = {}) {
      const answer = await client.send("GET", "/_capybara/challenge", { headers });
      if (answer.status !== 200) return { answer, nonce: undefined };
      return { answer, nonce: Buffer.from(String(answer.json().nonce), "hex") };
    },
    /** The challenge and then the attest with a proof over the nonce it got. */
    async attest(headers: Record<string, string> = {}) {
      const { answer, nonce } = await client.challenge(headers);
      if (!nonce) return answer;
      return client.send("GET", "/_capybara/attest", {
        headers: { ...headers, "x-capybara-caller": callerProof(secret, nonce, ATTEST_LINE) },
      });
    },
    /** Reads raw bytes from the connection (after a 101). */
    async readRaw(size: number) {
      return reader.readExact(size);
    },
    destroy: () => socket.destroy(),
  };
  return client;
}

/**
 * A stand-in for sandbox-proxy in the kernel route's tests: a TCP listener on 127.0.0.1 that pipes
 * each accepted connection to one new connection to the guard's Unix socket (HAProxy with
 * `http-reuse never`). It counts the kernel's dials and can cut every live connection.
 */
export async function startProxyRelay(guardSocket: string) {
  const live = new Set<Socket>();
  let dials = 0;
  let target = guardSocket;
  let measurementOnly = false;
  let intercept: ((line: string) => "drop" | string | undefined) | undefined;
  const server = createServer((client) => {
    dials++;
    const upstream = createConnection(target);
    for (const socket of [client, upstream]) {
      live.add(socket);
      socket.once("close", () => live.delete(socket));
      socket.on("error", () => socket.destroy());
    }
    let replaced = false;
    const addSource = measurementOnly;
    let pending = "";
    client.on("data", (chunk: Buffer) => {
      // Emulate HAProxy on dedicated measurement connections (two bodyless GETs only).
      if (addSource) {
        pending += chunk.toString("latin1");
        if (!pending.endsWith("\r\n\r\n")) return;
        if (!/^GET \/_capybara\/(challenge|attest) HTTP\/1\.1\r\n/.test(pending))
          return client.destroy();
        upstream.write(`${pending.slice(0, -2)}x-capybara-src: 127.0.0.1\r\n\r\n`, "latin1");
        pending = "";
        return;
      }
      const action = replaced
        ? undefined
        : intercept?.(chunk.toString("latin1").split("\r\n", 1)[0] ?? "");
      upstream.write(chunk);
      if (action === undefined) return;
      replaced = true;
      upstream.unpipe(client);
      if (action === "drop") client.destroy();
      else client.write(action);
    });
    client.on("end", () => upstream.end());
    upstream.pipe(client);
    client.once("close", () => upstream.destroy());
    upstream.once("close", () => client.destroy());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no relay port");
  return {
    url: `http://127.0.0.1:${address.port}`,
    /**
     * Sees the first line of each chunk the kernel writes. `"drop"` forwards the chunk and then
     * destroys the kernel's connection; a string forwards it and answers that string in place of
     * the guard (the proxy's own answer); undefined passes it through.
     */
    get intercept() {
      return intercept;
    },
    set intercept(fn) {
      intercept = fn;
    },
    get dials() {
      return dials;
    },
    /** Points later connections at another guard socket. */
    target(path: string, withMeasurementSource = false) {
      target = path;
      measurementOnly = withMeasurementSource;
    },
    /** Cuts every connection the relay holds (a proxy restart). */
    cut() {
      for (const socket of live) socket.destroy();
    },
    close: async () => {
      for (const socket of live) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
