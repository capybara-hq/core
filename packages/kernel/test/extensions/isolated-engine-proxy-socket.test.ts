import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmod, lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createConnection } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { guardCapacity } from "../../src/extensions/isolated/engine-admission.js";
import {
  ATTACH_QUERY,
  EXTENSION_ENGINE_OWNER_HEADER,
  OWNER_LABEL,
  PROXY_OWNER_LABEL,
  SANDBOX_LABEL,
} from "../../src/extensions/isolated/engine-policy.js";
import { createEngineProxy } from "../../src/extensions/isolated/engine-proxy.js";
import {
  assertEngineSocket,
  assertEngineSocketDirectory,
  EngineSocketError,
} from "../../src/extensions/isolated/engine-socket.js";

const IMAGE = `sha256:${"a".repeat(64)}`;
const OWNER_SECRET = "b".repeat(64);
const OWNER_HASH = createHash("sha256").update(OWNER_SECRET).digest("hex");
const CAPACITY = guardCapacity(
  { EXTENSION_ENGINE_MAX_SANDBOXES: "4", EXTENSION_ENGINE_MAX_CONCURRENT_LAUNCHES: "2" },
  { memTotal: 8 * 1024 ** 3, ncpu: 2 },
);

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function closeHttp(server: Server) {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function startFakeEngine(
  socketPath: string,
  tag: string,
  mode = 0o660,
): Promise<{ server: Server; requests: string[]; close: () => Promise<void> }> {
  const requests: string[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? "";
    requests.push(url);
    if (url === "/v1.44/info") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          OSType: "linux",
          CgroupDriver: "systemd",
          CgroupVersion: "2",
          SecurityOptions: ["name=seccomp,profile=builtin", "name=userns"],
          CpuCfsQuota: true,
          CpuCfsPeriod: true,
          MemoryLimit: true,
          SwapLimit: true,
          PidsLimit: true,
          Tag: tag,
        }),
      );
      return;
    }
    if (url.startsWith("/v1.44/containers/json")) {
      res.writeHead(200, { "Content-Type": "application/json" }).end("[]");
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(socketPath);
  await once(server, "listening");
  await chmod(socketPath, mode);
  const close = () => closeHttp(server);
  return { server, requests, close };
}

async function setupLab() {
  const root = await realpath(await mkdtemp("/tmp/cap-guard-sock-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const socketDir = join(root, "socket");
  const stateDir = join(root, "state");
  await Promise.all([
    mkdir(socketDir, { mode: 0o750 }),
    mkdir(join(stateDir, "stage"), { recursive: true }),
    mkdir(join(stateDir, "binds"), { recursive: true }),
  ]);
  return { root, socketDir, socketPath: join(socketDir, "engine.sock"), stateDir };
}

async function startGuard(
  socketPath: string,
  stateDirectory: string,
  opts: {
    socketGid?: number;
    socketOwnerUid?: number;
    log?: (entry: Record<string, unknown>) => void;
  } = {},
) {
  const info = await lstat(socketPath);
  const guard = await createEngineProxy({
    socket: socketPath,
    socketGid: opts.socketGid ?? info.gid,
    socketOwnerUid: opts.socketOwnerUid ?? info.uid,
    image: IMAGE,
    stateDirectory,
    capacity: CAPACITY,
    ...(opts.log && { log: opts.log }),
  });
  guard.listen(0, "127.0.0.1");
  await once(guard, "listening");
  cleanups.push(() => closeHttp(guard));
  const address = guard.address();
  if (!address || typeof address === "string") throw new Error("Missing guard listener");
  const origin = `http://127.0.0.1:${address.port}`;
  const getInfo = () =>
    fetch(`${origin}/v1.44/info`, {
      headers: { [EXTENSION_ENGINE_OWNER_HEADER]: OWNER_SECRET },
    });
  return { guard, port: address.port, origin, getInfo };
}

describe("extension-engine-guard socket validation and restart recovery", () => {
  it("refuses to start when the socket directory contains extra entries", async () => {
    const lab = await setupLab();
    const engine = await startFakeEngine(lab.socketPath, "v1");
    cleanups.push(engine.close);
    await writeFile(join(lab.socketDir, "dockerd.pid"), "1234\n");

    await expect(startGuard(lab.socketPath, lab.stateDir)).rejects.toThrow(/socket directory/i);
    expect(engine.requests).toEqual([]);
  });

  it("refuses to start when the socket has the wrong owner, wrong GID, or is world-writable", async () => {
    const lab = await setupLab();
    const engine = await startFakeEngine(lab.socketPath, "v1", 0o666);
    cleanups.push(engine.close);
    const info = await lstat(lab.socketPath);

    await expect(startGuard(lab.socketPath, lab.stateDir)).rejects.toThrow(/socket/i);
    await chmod(lab.socketPath, 0o660);
    await expect(
      startGuard(lab.socketPath, lab.stateDir, { socketGid: info.gid + 1 }),
    ).rejects.toThrow(/socket/i);
    await expect(
      startGuard(lab.socketPath, lab.stateDir, { socketOwnerUid: info.uid + 1 }),
    ).rejects.toThrow(/socket/i);
    expect(engine.requests).toEqual([]);
  });

  it("refuses shared runtime roots and symlink directories as socket directories", async () => {
    const lab = await setupLab();
    await expect(assertEngineSocketDirectory("/run/engine.sock")).rejects.toThrow(/dedicated/i);
    await expect(assertEngineSocketDirectory("/var/run/engine.sock")).rejects.toThrow(/dedicated/i);
    const dirLink = join(lab.root, "link-dir");
    await symlink(lab.socketDir, dirLink);
    await expect(assertEngineSocketDirectory(join(dirLink, "engine.sock"))).rejects.toThrow(
      /symlink/i,
    );
  });

  it("recovers without restarting when the Engine socket is recreated, logging disconnect and reconnect once", async () => {
    const lab = await setupLab();
    const engine1 = await startFakeEngine(lab.socketPath, "v1");
    const firstInode = (await lstat(lab.socketPath)).ino;
    const logs: Record<string, unknown>[] = [];
    const guard = await startGuard(lab.socketPath, lab.stateDir, {
      log: (entry) => logs.push(entry),
    });

    expect((await guard.getInfo()).status).toBe(200);
    expect(logs).toEqual([]);

    // Engine stops and removes its socket (downtime window).
    await engine1.close();
    await rm(lab.socketPath, { force: true });

    // Multiple requests during downtime fail closed (502) and emit only one disconnect log.
    for (let i = 0; i < 4; i++) {
      expect((await guard.getInfo()).status).toBe(502);
    }
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ event: "engine_disconnected" });
    expect(JSON.stringify(logs)).not.toContain(OWNER_SECRET);

    // Engine restarts and binds a new socket in the same directory; guard does NOT restart.
    const engine2 = await startFakeEngine(lab.socketPath, "v2");
    cleanups.push(engine2.close);
    const secondInode = (await lstat(lab.socketPath)).ino;
    expect(secondInode).not.toBe(firstInode);

    expect((await guard.getInfo()).status).toBe(200);
    expect((await guard.getInfo()).status).toBe(200);
    expect(engine2.requests).toContain("/v1.44/info");

    // Exactly one reconnect log after recovery, no per-request spam.
    expect(logs).toHaveLength(2);
    expect(logs[1]).toEqual({ event: "engine_reconnected" });
  });

  it("re-verifies the socket before every connection and refuses regular files, symlinks, and world-writable sockets", async () => {
    const lab = await setupLab();
    const engine1 = await startFakeEngine(lab.socketPath, "v1");
    const logs: Record<string, unknown>[] = [];
    const guard = await startGuard(lab.socketPath, lab.stateDir, {
      log: (entry) => logs.push(entry),
    });

    expect((await guard.getInfo()).status).toBe(200);

    // 1. Replace with a regular file -> refused, no connection.
    await engine1.close();
    await rm(lab.socketPath, { force: true });
    await writeFile(lab.socketPath, "not a socket");
    expect((await guard.getInfo()).status).toBe(502);

    // 2. Replace with a symlink to a real socket elsewhere -> refused, target gets 0 requests.
    const externalSock = join(lab.root, "external.sock");
    const externalEngine = await startFakeEngine(externalSock, "external");
    cleanups.push(externalEngine.close);
    await rm(lab.socketPath, { force: true });
    await symlink(externalSock, lab.socketPath);
    expect((await guard.getInfo()).status).toBe(502);
    expect(externalEngine.requests).toEqual([]);

    // 3. Replace with a world-writable socket -> refused, upstream gets 0 requests.
    await rm(lab.socketPath, { force: true });
    const unsafeEngine = await startFakeEngine(lab.socketPath, "unsafe", 0o666);
    cleanups.push(unsafeEngine.close);
    expect((await guard.getInfo()).status).toBe(502);
    expect(unsafeEngine.requests).toEqual([]);

    // 4. Tighten permissions back to 0660 -> recovers immediately.
    await chmod(lab.socketPath, 0o660);
    expect((await guard.getInfo()).status).toBe(200);
    expect(unsafeEngine.requests).toEqual(["/v1.44/info"]);
    expect(logs.map((l) => l.event)).toEqual(["engine_disconnected", "engine_reconnected"]);
  });

  it("refuses wrong owner UID, wrong GID, regular file, symlink, and world-writable in per-connection check", async () => {
    const lab = await setupLab();
    const engine = await startFakeEngine(lab.socketPath, "v1", 0o660);
    cleanups.push(engine.close);
    const info = await lstat(lab.socketPath);

    await expect(
      assertEngineSocket(lab.socketPath, { gid: info.gid, ownerUid: info.uid }),
    ).resolves.toBeUndefined();
    await expect(
      assertEngineSocket(lab.socketPath, { gid: info.gid + 1, ownerUid: info.uid }),
    ).rejects.toThrow(EngineSocketError);
    await expect(
      assertEngineSocket(lab.socketPath, { gid: info.gid, ownerUid: info.uid + 1 }),
    ).rejects.toThrow(EngineSocketError);
  });

  it("recovers from ECONNREFUSED on a stale socket file after unlink and rebind", async () => {
    const lab = await setupLab();
    const engine1 = await startFakeEngine(lab.socketPath, "v1");
    const logs: Record<string, unknown>[] = [];
    const guard = await startGuard(lab.socketPath, lab.stateDir, {
      log: (entry) => logs.push(entry),
    });
    expect((await guard.getInfo()).status).toBe(200);

    // Leave a dead Unix socket on disk (as after a SIGKILLed dockerd): lstat passes, connect gets ECONNREFUSED.
    await engine1.close();
    execFileSync(
      process.execPath,
      [
        "-e",
        'const net=require("node:net"),fs=require("node:fs");const s=net.createServer();s.listen(process.argv[1],()=>{fs.chmodSync(process.argv[1],0o660);process.exit(0);});',
        lab.socketPath,
      ],
      { stdio: "ignore" },
    );
    expect((await guard.getInfo()).status).toBe(502);
    expect((await guard.getInfo()).status).toBe(502);
    expect(logs).toEqual([
      { event: "engine_disconnected", reason: "engine_unreachable", code: "ECONNREFUSED" },
    ]);

    await rm(lab.socketPath, { force: true });
    const engine2 = await startFakeEngine(lab.socketPath, "v2");
    cleanups.push(engine2.close);
    expect((await guard.getInfo()).status).toBe(200);
    expect(logs).toEqual([
      { event: "engine_disconnected", reason: "engine_unreachable", code: "ECONNREFUSED" },
      { event: "engine_reconnected" },
    ]);
  });

  it("re-verifies the socket before opening an attach upgrade stream", async () => {
    const lab = await setupLab();
    const containerId = "c".repeat(64);
    const sandboxName = "capybara-extension-11111111-1111-4111-8111-111111111111";
    let upgrades = 0;
    const engine = createServer(async (req, res) => {
      const url = req.url ?? "";
      if (url.startsWith("/v1.44/containers/json")) {
        res.writeHead(200, { "Content-Type": "application/json" }).end("[]");
        return;
      }
      if (url === `/v1.44/containers/${containerId}/json`) {
        // Flip the socket world-writable right between inspect and the attach upgrade connection.
        await chmod(lab.socketPath, 0o666);
        res.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({
            Id: containerId,
            Name: `/${sandboxName}`,
            Image: IMAGE,
            Config: {
              Labels: {
                [SANDBOX_LABEL]: "1",
                [OWNER_LABEL]: "11111111-1111-4111-8111-111111111111",
                [PROXY_OWNER_LABEL]: OWNER_HASH,
              },
            },
            State: { Status: "running" },
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    engine.on("upgrade", (_req, stream) => {
      upgrades++;
      stream.end("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n");
    });
    engine.listen(lab.socketPath);
    await once(engine, "listening");
    await chmod(lab.socketPath, 0o660);
    cleanups.push(() => closeHttp(engine));

    const logs: Record<string, unknown>[] = [];
    const guard = await startGuard(lab.socketPath, lab.stateDir, {
      log: (entry) => logs.push(entry),
    });

    const client = createConnection({ host: "127.0.0.1", port: guard.port });
    await once(client, "connect");
    client.write(
      `POST /v1.44/containers/${containerId}/attach?${ATTACH_QUERY} HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${guard.port}\r\n` +
        `Connection: Upgrade\r\nUpgrade: tcp\r\n` +
        `${EXTENSION_ENGINE_OWNER_HEADER}: ${OWNER_SECRET}\r\n\r\n`,
    );
    const chunks: Buffer[] = [];
    for await (const chunk of client) chunks.push(chunk as Buffer);
    expect(Buffer.concat(chunks).toString("utf8")).toMatch(/^HTTP\/1\.1 502 Bad Gateway/);
    expect(upgrades).toBe(0);
    expect(logs).toEqual([{ event: "engine_disconnected", reason: "engine_socket_unsafe" }]);
  });
});
