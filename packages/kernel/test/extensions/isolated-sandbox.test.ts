import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { createConnection, createServer as createSocket, type Socket } from "node:net";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { guardCapacity, SandboxAdmission } from "../../src/extensions/isolated/engine-admission.js";
import { EngineVaults } from "../../src/extensions/isolated/engine-vaults.js";
import { PLAINTEXT_REFUSAL } from "../../src/extensions/isolated/pg-upstream-target.js";
import { IsolatedRpcPeer, RpcByteChunk } from "../../src/extensions/isolated/rpc.js";
import {
  ExtensionSandboxCapacityError,
  ExtensionSandboxUnconfirmedCleanupError,
  probeExtensionSandboxChecks,
  startExtensionSandbox,
  sweepExtensionSandboxOrphans,
} from "../../src/extensions/isolated/sandbox.js";
import { selfSigned } from "../net/self-signed.js";

const IMAGE = `sha256:${"a".repeat(64)}`;
const ID = "b".repeat(64);
const SANDBOX_ID = "11111111-1111-4111-8111-111111111111";
const NAME = `capybara-extension-${SANDBOX_ID}`;

let root: string;
let daemon: Server;
let postgres: ReturnType<typeof createSocket>;
let engineUrl: string;
let packageRoot: string;
let postgresSocket: string;
let attached: Duplex | undefined;
let worker: Socket | undefined;
let workerReady: ReturnType<typeof deferred<Socket>>;
let bareConnection: Socket | undefined;
let connectBareFirst: boolean;
let manualAuth: boolean;
let leaveStaged: boolean;
let rpcPath: string;
let bootstrap: ReturnType<typeof deferred<Buffer>>;
let candidates: Socket[];
let requests: string[];
let options: Record<string, unknown>;
let runtimeFacts: object;
let securityOptions: string[];
let imageVolumes: Record<string, object> | null;
let createWarning: string[];
let atCapacity: boolean;
let unsuccessfulRemovals: number;
let loseStart: boolean;
let containers: object[];
let sweepConflict: boolean;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function connectCandidate(bytes?: Buffer): Promise<Socket> {
  const socket = createConnection(rpcPath);
  candidates.push(socket);
  socket.on("error", () => {});
  await once(socket, "connect");
  if (bytes) socket.write(bytes);
  return socket;
}

function wrongCredential(credential: Buffer): Buffer {
  const wrong = Buffer.from(credential);
  wrong.writeUInt8(credential.readUInt8() ^ 0xff);
  return wrong;
}

function dockerFrame(type: number, value: string): Buffer {
  const bytes = Buffer.from(value);
  const header = Buffer.alloc(8);
  header[0] = type;
  header.writeUInt32BE(bytes.length, 4);
  return Buffer.concat([header, bytes]);
}

beforeEach(async () => {
  root = await realpath(await mkdtemp("/tmp/cap-isolated-"));
  packageRoot = join(root, "package");
  await mkdir(packageRoot);
  postgresSocket = join(root, `.pg-${SANDBOX_ID}.5432`);
  runtimeFacts = {};
  requests = [];
  worker = undefined;
  workerReady = deferred<Socket>();
  bareConnection = undefined;
  connectBareFirst = false;
  manualAuth = false;
  leaveStaged = false;
  candidates = [];
  bootstrap = deferred<Buffer>();
  options = {};
  attached = undefined;
  securityOptions = ["name=userns", "name=seccomp,profile=builtin", "name=cgroupns"];
  imageVolumes = null;
  createWarning = [];
  atCapacity = false;
  unsuccessfulRemovals = 0;
  loseStart = false;
  containers = [];
  sweepConflict = false;
  postgres = createSocket();
  postgres.listen(postgresSocket);
  const lanePath = join(root, "lane.sock");
  const socketPath = (ownerHeader: unknown) => {
    const owner = createHash("sha256").update(String(ownerHeader)).digest("hex");
    const hash = createHash("sha256").update(owner).update(NAME).digest("hex").slice(0, 32);
    return join(root, `.rpc-${hash}`);
  };
  daemon = createServer(async (req, res) => {
    const path = req.url?.replace(/^\/v\d+\.\d+/, "") ?? "";
    requests.push(`${req.method} ${path}`);
    if (path === "/info") {
      res.end(
        JSON.stringify({
          OSType: "linux",
          CgroupDriver: "systemd",
          CgroupVersion: "2",
          MemoryLimit: true,
          SwapLimit: true,
          CpuCfsPeriod: true,
          CpuCfsQuota: true,
          PidsLimit: true,
          SecurityOptions: securityOptions,
          ...runtimeFacts,
        }),
      );
    } else if (path.startsWith("/images/")) {
      res.end(JSON.stringify({ Id: IMAGE, Os: "linux", Config: { Volumes: imageVolumes } }));
    } else if (path.startsWith("/containers/json?")) {
      res.end(JSON.stringify(containers));
    } else if (path.startsWith("/containers/create?")) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      options = JSON.parse(Buffer.concat(chunks).toString());
      if (loseStart) res.destroy();
      else if (atCapacity) {
        res.writeHead(503, { "Content-Type": "application/json" }).end(
          JSON.stringify({
            code: "extension_sandbox_capacity",
            limit: 256,
            kind: "sandboxes",
          }),
        );
      } else if (createWarning.length) res.writeHead(502).end();
      else {
        const staged = socketPath(req.headers["x-capybara-extension-owner"]);
        if (leaveStaged) rpcPath = staged;
        else {
          rpcPath = lanePath;
          await rename(staged, lanePath);
        }
        res.writeHead(201).end(JSON.stringify({ Id: ID }));
      }
    } else if (req.method === "DELETE") {
      if (unsuccessfulRemovals > 0) {
        unsuccessfulRemovals--;
        res.writeHead(500).end();
      } else if (!path.includes("force=true") && sweepConflict) {
        sweepConflict = false;
        res.writeHead(409).end();
      } else {
        attached?.end();
        res.writeHead(204).end();
      }
    } else {
      res.writeHead(404).end();
    }
  });
  daemon.on("upgrade", (req, socket) => {
    requests.push(`ATTACH ${req.url ?? ""}`);
    attached = socket;
    socket.once("data", async (credential: Buffer) => {
      if (manualAuth) {
        bootstrap.resolve(credential);
        return;
      }
      if (connectBareFirst) {
        bareConnection = createConnection(lanePath);
        bareConnection.on("error", () => {});
        await once(bareConnection, "connect");
      }
      const client = createConnection(lanePath);
      worker = client;
      client.on("error", () => {});
      client.once("connect", () => {
        client.write(credential);
        workerReady.resolve(client);
      });
    });
    const stdout = dockerFrame(1, "hello");
    socket.write("HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n");
    socket.write(stdout.subarray(0, 4));
    socket.write(Buffer.concat([stdout.subarray(4), dockerFrame(2, "diagnostic")]));
  });
  daemon.listen(0, "127.0.0.1");
  await Promise.all([once(postgres, "listening"), once(daemon, "listening")]);
  const address = daemon.address();
  if (!address || typeof address === "string") throw new Error("Missing test daemon listener");
  engineUrl = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  attached?.destroy();
  worker?.destroy();
  bareConnection?.destroy();
  for (const socket of candidates) socket.destroy();
  await Promise.all([
    new Promise<void>((resolve) => daemon.close(() => resolve())),
    new Promise<void>((resolve) => postgres.close(() => resolve())),
  ]);
  await rm(root, { recursive: true, force: true });
});

const testCapacity = () => guardCapacity({}, { memTotal: 4 * 1024 ** 3, ncpu: 2 });

const start = (db = true) =>
  startExtensionSandbox({
    engineUrl,
    image: IMAGE,
    packageRoot,
    // the package tree is empty: its reviewed file list is too
    packageFiles: new Map(),
    stagingDir: root,
    sandboxId: SANDBOX_ID,
    ...(db && { postgresSocket }),
    laneClass: "stream",
    priority: "demand",
  });

describe("supervisor readiness checks (plan task 1.4j)", () => {
  const probe = (over: Partial<Parameters<typeof probeExtensionSandboxChecks>[0]> = {}) =>
    probeExtensionSandboxChecks({
      engineUrl,
      image: IMAGE,
      socketDir: root,
      postgresSocket,
      databaseUrl: "postgresql://capybara@db.example.com/capybara",
      allowInsecureLoopback: false,
      ...over,
    });

  it("requires matching runsc guard evidence without relaxing cgroups or seccomp", async () => {
    const runsc = () => probe({ runtime: "runsc" });
    expect(await runsc()).toMatchObject({ check: "engine_runtime" });
    securityOptions = ["name=seccomp,profile=builtin"];
    runtimeFacts = {
      ExtensionRuntime: "runsc",
      Runtimes: { runsc: { path: "runsc", runtimeArgs: ["--oci-seccomp"] } },
    };
    expect(await runsc()).toEqual({ ok: true });
    expect(await probe()).toMatchObject({ check: "engine_runtime" });
    securityOptions.push("name=selinux");
    expect(await runsc()).toMatchObject({ check: "engine_runtime" });
    securityOptions = [];
    expect(await runsc()).toMatchObject({ check: "engine_runtime" });
    securityOptions = ["name=seccomp,profile=builtin"];
    runtimeFacts = { ...runtimeFacts, PidsLimit: false };
    expect(await runsc()).toMatchObject({ check: "engine_runtime" });
  });

  it("passes every check on a ready supervisor", async () => {
    expect(await probe()).toEqual({ ok: true });
  });

  it("names the first check that fails", async () => {
    expect(await probe({ engineUrl: "http://127.0.0.1:1" })).toMatchObject({
      ok: false,
      check: "guard_reachability",
    });
    securityOptions = ["name=seccomp,profile=builtin"];
    expect(await probe()).toMatchObject({
      ok: false,
      check: "engine_runtime",
      message: "The Docker daemon does not provide mandatory extension isolation",
    });
    securityOptions = ["name=userns", "name=seccomp,profile=builtin"];
    imageVolumes = { "/data": {} };
    expect(await probe()).toMatchObject({ ok: false, check: "image" });
    imageVolumes = null;
    expect(await probe({ postgresSocket: join(root, "missing.sock") })).toMatchObject({
      ok: false,
      check: "postgres_socket",
      message: "The isolated runtime requires a real local socket",
    });
  });

  it("checks a TCP upstream's TLS settings on db.url when no PostgreSQL socket is set (plan task 3.1d)", async () => {
    const tcp = (query: string, allowInsecureLoopback = false, host = "db.example.com") =>
      probe({
        postgresSocket: undefined,
        databaseUrl: `postgresql://capybara:db-password@${host}/capybara${query}`,
        allowInsecureLoopback,
      });
    const ca = join(root, "postgres-ca.pem");
    await writeFile(ca, selfSigned(["db.example.com"], []).cert);
    expect(await tcp(`?sslmode=verify-full&sslrootcert=${ca}`)).toEqual({ ok: true });
    expect(await tcp("?sslmode=verify-full")).toEqual({ ok: true });
    for (const query of ["", "?sslmode=require", "?sslmode=verify-ca"]) {
      const failed = await tcp(query);
      expect(failed).toEqual({ ok: false, check: "postgres_socket", message: PLAINTEXT_REFUSAL });
    }
    const unreadable = await tcp(
      `?sslmode=verify-full&sslrootcert=${join(root, "missing-ca.pem")}`,
    );
    expect(unreadable).toMatchObject({ ok: false, check: "postgres_socket" });
    expect(JSON.stringify(unreadable)).toContain("sslrootcert");
    expect(JSON.stringify(unreadable)).not.toContain("missing-ca.pem");
    expect(JSON.stringify(unreadable)).not.toContain("db-password");
    // the loopback exemption (dev and tests) passes; a socket host parameter is checked as a path
    expect(await tcp("", true, "localhost")).toEqual({ ok: true });
    expect(await tcp(`?host=${encodeURIComponent(root)}`)).toMatchObject({
      ok: false,
      check: "postgres_socket",
      message: "The isolated runtime requires a real local socket",
    });
  });
});

describe("isolated extension OCI runner", () => {
  it("reports when the extension sandbox vault capacity is reached", async () => {
    atCapacity = true;
    await expect(start()).rejects.toMatchObject({
      name: ExtensionSandboxCapacityError.name,
      message: "Extension sandbox capacity reached (256)",
    });
    expect(requests.some((entry) => entry.startsWith("ATTACH"))).toBe(false);
  });

  it("refuses a daemon without a user namespace before creating any container", async () => {
    securityOptions = ["name=seccomp,profile=builtin", "name=cgroupns"];
    await expect(start()).rejects.toThrow(/isolation/);
    expect(requests).toEqual(["GET /info"]);
  });

  it("reports unconfirmed removal after a lost start response", async () => {
    loseStart = true;
    unsuccessfulRemovals = 1;
    await expect(start()).rejects.toBeInstanceOf(ExtensionSandboxUnconfirmedCleanupError);
    expect(requests.some((request) => request.startsWith("DELETE "))).toBe(true);
  });

  it("refuses a runtime image that declares an unbounded writable volume", async () => {
    imageVolumes = { "/data": {} };
    await expect(start()).rejects.toThrow(/runtime image/);
    expect(requests).toHaveLength(2);
  });

  it("uses only private bounded mounts and attach streams, and removes the sandbox once", async () => {
    const running = await start();
    const [stderr] = await once(running.stderr, "data");
    const child = await workerReady.promise;
    expect(Buffer.from(stderr).toString()).toBe("diagnostic");
    const request = once(child, "data");
    running.input.write("request");
    expect(Buffer.from((await request)[0]).toString()).toBe("request");
    expect(options).toEqual({
      digest: expect.stringMatching(/^[a-f0-9]{64}$/),
      incarnation: expect.stringMatching(/^[a-f0-9-]{36}$/),
      class: "stream",
      priority: "demand",
      postgresPort: "5432",
    });
    expect(requests.findIndex((r) => r.includes("/create?"))).toBeLessThan(
      requests.findIndex((r) => r.startsWith("ATTACH")),
    );
    await Promise.all([running.close(), running.close(), running.exited]);
    expect(requests.filter((r) => r.startsWith("DELETE"))).toEqual([
      `DELETE /containers/${NAME}?force=true&v=true`,
    ]);
  });

  it("authenticates the worker while an earlier bare connection is idle", async () => {
    connectBareFirst = true;
    const running = await start();
    try {
      const child = await workerReady.promise;
      expect(bareConnection).toBeDefined();
      const reply = once(running.output, "data");
      child.write("reply");
      expect(Buffer.from((await reply)[0]).toString()).toBe("reply");
    } finally {
      await running.close();
    }
  });

  it("closes an incorrect credential and still authenticates the worker", async () => {
    manualAuth = true;
    const starting = start();
    const credential = await bootstrap.promise;
    const wrong = await connectCandidate(wrongCredential(credential));
    await once(wrong, "close");
    const child = await connectCandidate(credential);
    const running = await starting;
    try {
      const reply = once(running.output, "data");
      child.write("authenticated");
      expect(Buffer.from((await reply)[0]).toString()).toBe("authenticated");
    } finally {
      await running.close();
    }
  });

  it("closes a partial credential at the authentication deadline and frees its slot", async () => {
    manualAuth = true;
    const starting = start();
    const credential = await bootstrap.promise;
    const began = performance.now();
    const partial = await connectCandidate(credential.subarray(0, 31));
    await once(partial, "close");
    expect(performance.now() - began).toBeGreaterThanOrEqual(490);
    await connectCandidate();
    await connectCandidate(credential);
    const running = await starting;
    try {
      expect(running.output.destroyed).toBe(false);
    } finally {
      await running.close();
    }
  });

  it("closes other candidates and refuses new connections after authenticating the worker", async () => {
    manualAuth = true;
    const starting = start();
    const credential = await bootstrap.promise;
    const idle = await connectCandidate();
    const idleClosed = once(idle, "close");
    await connectCandidate(credential);
    const running = await starting;
    try {
      await idleClosed;
      await expect(connectCandidate()).rejects.toMatchObject({ code: "ECONNREFUSED" });
      expect(running.output.destroyed).toBe(false);
    } finally {
      await running.close();
    }
  });

  it("fails admission after eight invalid credentials and removes the published socket", async () => {
    manualAuth = true;
    leaveStaged = true;
    const starting = start();
    const result = starting.catch((error: unknown) => error);
    const credential = await bootstrap.promise;
    expect((await lstat(rpcPath)).isSocket()).toBe(true);
    for (let attempt = 1; attempt <= 8; attempt++) {
      const candidate = await connectCandidate(wrongCredential(credential));
      await once(candidate, "close");
    }
    await expect(connectCandidate(credential)).rejects.toMatchObject({
      code: expect.stringMatching(/^(ECONNREFUSED|ENOENT)$/),
    });
    expect(await result).toMatchObject({
      message: expect.stringContaining("too many authentication attempts"),
    });
    await expect(lstat(rpcPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reclaims its own stale private socket scratch on startup", async () => {
    const old = join(root, ".rpc-tmp-Ab0123");
    const fresh = join(root, ".rpc-tmp-Cd4567");
    await Promise.all([old, fresh].map((path) => mkdir(path, { mode: 0o700 })));
    const listeners = [old, fresh].map((path) => createSocket().listen(join(path, "s")));
    try {
      await Promise.all(listeners.map((server) => once(server, "listening")));
      const past = new Date(0);
      await Promise.all([old, join(old, "s")].map((path) => utimes(path, past, past)));
      const running = await start();
      await running.close();
      await expect(lstat(old)).rejects.toMatchObject({ code: "ENOENT" });
      expect((await lstat(join(fresh, "s"))).isSocket()).toBe(true);
    } finally {
      for (const server of listeners) server.close();
    }
  });

  it("removes only stale RPC stage sockets with valid names", async () => {
    const stage = join(root, "stage");
    await Promise.all([mkdir(stage), mkdir(join(root, "binds"))]);
    const old = join(stage, `.rpc-${"a".repeat(32)}`);
    const fresh = join(stage, `.rpc-${"b".repeat(32)}`);
    const regular = join(stage, `.rpc-${"c".repeat(32)}`);
    const alias = join(stage, `.rpc-${"d".repeat(32)}`);
    const malformed = join(stage, ".rpc-unrelated");
    const listeners = [old, fresh, malformed].map((path) => createSocket().listen(path));
    try {
      await Promise.all(listeners.map((server) => once(server, "listening")));
      const past = new Date(0);
      await writeFile(regular, "preserve");
      await symlink(malformed, alias);
      await Promise.all([old, regular, malformed].map((path) => utimes(path, past, past)));
      await new EngineVaults(root, new SandboxAdmission(testCapacity())).recover(new Map());
      await expect(lstat(old)).rejects.toMatchObject({ code: "ENOENT" });
      expect((await lstat(fresh)).isSocket()).toBe(true);
      expect((await lstat(malformed)).isSocket()).toBe(true);
      expect((await lstat(regular)).isFile()).toBe(true);
      expect((await lstat(alias)).isSymbolicLink()).toBe(true);
    } finally {
      for (const server of listeners) server.close();
    }
  });

  it("pipelines unary calls up to the lane limit and returns binary replies out of order", async () => {
    const running = await start();
    const child = await workerReady.promise;
    const inFlight = 8;
    const calls = Array.from({ length: inFlight }, () => deferred<RpcByteChunk>());
    const admitted = deferred<void>();
    let dispatched = 0;
    const remote = new IsolatedRpcPeer(child, child, {
      handle: (_method, payload) => {
        if (++dispatched === inFlight) admitted.resolve();
        return calls[Number(payload)]?.promise;
      },
    });
    const peer = new IsolatedRpcPeer(running.output, running.input, { limits: { inFlight } });
    try {
      const replies = calls.map((_call, index) => peer.call("test.lane", index));
      await admitted.promise;
      await expect(peer.call("test.lane", inFlight)).rejects.toMatchObject({ code: "overloaded" });
      for (let index = inFlight - 1; index >= 0; index--) {
        const reply = new RpcByteChunk({ index }, Uint8Array.of(index));
        calls[index]?.resolve(reply);
        await expect(replies[index]).resolves.toMatchObject({
          metadata: { index },
          bytes: Buffer.from([index]),
        });
      }
    } finally {
      peer.close();
      remote.close();
      await running.close();
    }
  });

  it.each(["socket", "attach"])(
    "fails pending RPC and cancels the handler when the %s closes",
    async (channel) => {
      const running = await start();
      const child = await workerReady.promise;
      const admitted = deferred<AbortSignal>();
      const remote = new IsolatedRpcPeer(child, child, {
        handle: (_method, _payload, signal) => {
          admitted.resolve(signal);
          return once(signal, "abort");
        },
      });
      const peer = new IsolatedRpcPeer(running.output, running.input);
      try {
        const reply = peer.call("test.pending", null);
        const rejected = expect(reply).rejects.toMatchObject({ code: "closed" });
        const signal = await admitted.promise;
        const cancellation = once(signal, "abort");
        (channel === "socket" ? child : attached)?.destroy();
        await Promise.all([rejected, cancellation, running.exited]);
        expect(peer.closed).toBe(true);
        expect(remote.closed).toBe(true);
      } finally {
        remote.close();
        peer.close();
        await running.close();
      }
    },
  );

  it("rejects package trees that contain an unreviewed service socket", async () => {
    const service = createSocket().listen(join(packageRoot, "service.sock"));
    try {
      await once(service, "listening");
      await expect(start()).rejects.toThrow(/package tree/);
      expect(requests).toHaveLength(0);
    } finally {
      await new Promise<void>((resolve) => service.close(() => resolve()));
    }
  });

  it("gives a disposable registration lane no database socket", async () => {
    const running = await start(false);
    expect(options).not.toHaveProperty("postgresPort");
    await running.close();
  });

  it("retries failed removal without reopening the private transport", async () => {
    const running = await start();
    unsuccessfulRemovals = 1;
    await expect(running.close()).rejects.toThrow();
    await running.exited;
    await Promise.all([running.close(), running.close()]);
    expect(requests.filter((r) => r.startsWith("DELETE"))).toHaveLength(2);
    expect(requests.filter((r) => r.startsWith("ATTACH"))).toHaveLength(1);
  });

  it("removes a stopped container when the daemon warns about resource limits", async () => {
    createWarning = ["The CPU quota is unavailable"];
    await expect(start()).rejects.toThrow(/refused/);
    expect(requests.some((r) => r.endsWith("/start"))).toBe(false);
    expect(requests.filter((r) => r.startsWith("DELETE"))).toHaveLength(1);
  });

  it("sweeps only labelled dead or exited sandboxes without force on a shared engine", async () => {
    const label = "com.capybara.extension-sandbox";
    const owner = "47d33b40-d10c-4ca5-96dd-add3b97ac8b8";
    const sandbox = (id: string, State: string) => ({
      Id: id.repeat(64),
      State,
      Labels: { [label]: "1", [`${label}.owner`]: owner },
    });
    containers = [
      sandbox("a", "running"),
      sandbox("b", "created"),
      sandbox("c", "paused"),
      sandbox("d", "exited"),
      sandbox("e", "dead"),
      { ...sandbox("f", "exited"), Labels: { [label]: "1" } },
      { ...sandbox("0", "dead"), Labels: { other: "workload" } },
      { ...sandbox("1", "exited"), Id: "../unrelated" },
    ];
    sweepConflict = true;
    await sweepExtensionSandboxOrphans(engineUrl);
    const list = new URL(requests[0]?.slice(4) ?? "", "http://docker");
    expect(list.pathname).toBe("/containers/json");
    expect(list.searchParams.get("all")).toBe("true");
    expect(JSON.parse(list.searchParams.get("filters") ?? "")).toEqual({
      label: [`${label}=1`],
      status: ["exited", "dead"],
    });
    expect(requests.slice(1)).toEqual([
      `DELETE /containers/${"d".repeat(64)}?v=true`,
      `DELETE /containers/${"e".repeat(64)}?v=true`,
    ]);
  });
});
