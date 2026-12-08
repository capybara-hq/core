import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  truncate,
  utimes,
  writeFile,
} from "node:fs/promises";
import { createServer, request } from "node:http";
import { createConnection, createServer as createSocket } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { GenericContainer, TestContainers, Wait } from "testcontainers";
import { expect, it } from "vitest";
import { MAX_STAGED_ARCHIVE } from "../../kernel/src/extensions/isolated/engine-binds.js";
import {
  ATTACH_QUERY,
  EXTENSION_ENGINE_OWNER_HEADER,
  rpcStageName,
  SANDBOX_RPC_SOCKET,
} from "../../kernel/src/extensions/isolated/engine-policy.js";
import { createEngineProxy } from "../../kernel/src/extensions/isolated/engine-proxy.js";
import { packPackageTgz } from "../../kernel/src/packages/tgz.js";

const inventoryPath = `/v1.44/containers/json?${new URLSearchParams({
  all: "true",
  filters: JSON.stringify({ label: ["com.capybara.extension-sandbox=1"] }),
})}`;

async function stageRpc(stage: string, secret: string, name: string) {
  const owner = createHash("sha256").update(secret).digest("hex");
  const path = join(stage, rpcStageName(owner, name));
  const listener = createSocket().listen(path);
  await once(listener, "listening");
  await chmod(path, 0o666);
  return { listener, path };
}

it("launches only sealed extension binds and refuses unrelated requests through real HAProxy", async () => {
  const root = await realpath(await mkdtemp("/tmp/cap-engine-"));
  const staging = join(root, "stage");
  const binds = join(root, "binds");
  await Promise.all([mkdir(staging), mkdir(binds)]);
  const socket = join(root, "engine.sock");
  const image = `sha256:${"a".repeat(64)}`;
  const id = "a".repeat(64);
  const caller = "b".repeat(64);
  const other = "c".repeat(64);
  const nonce = "11111111-1111-4111-8111-111111111111";
  const name = `capybara-extension-${nonce}`;
  const archive = await packPackageTgz(new Map([["index.js", Buffer.from("reviewed")]]));
  const digest = createHash("sha256").update(archive).digest("hex");
  const stagedArchive = join(staging, `${name}.tgz`);
  const sentinel = join(root, "sentinel");
  await writeFile(sentinel, "different staged bytes");
  const stageLane = join(staging, `.pg-${nonce}.5432`);
  const gate = createSocket();
  gate.listen(stageLane);
  await once(gate, "listening");
  await chmod(stageLane, 0o666);
  const stagedInode = (await lstat(stageLane)).ino;
  const rpc = await stageRpc(staging, caller, name);
  const rpcInode = (await lstat(rpc.path)).ino;
  const rpcListeners = [rpc.listener];
  let committed:
    | {
        Labels: Record<string, string>;
        HostConfig: { Mounts: { Source: string }[]; Memory?: number; MemorySwap?: number };
      }
    | undefined;
  let state = "created";
  const operations: string[] = [];
  const foreign = new Map([
    ["d".repeat(64), "capybara-api"],
    ["e".repeat(64), "capybara-device-probe"],
  ]);
  let signalOccupied!: () => void;
  let releaseLaunches!: () => void;
  const bothOccupied = new Promise<void>((resolve) => {
    signalOccupied = resolve;
  });
  const holdLaunches = new Promise<void>((resolve) => {
    releaseLaunches = resolve;
  });
  let heldLaunches = 0;
  const daemon = createServer(async (req, res) => {
    const route = req.url ?? "";
    if (route === "/v1.44/info") {
      res.end(JSON.stringify({ OSType: "linux", Containers: 4, Name: "internal" }));
    } else if (route === `/v1.44/containers/create?name=${name}`) {
      const body = [];
      for await (const chunk of req) body.push(chunk);
      committed = JSON.parse(Buffer.concat(body).toString());
      operations.push("create");
      // An untrusted writer changes both staged names before Docker receives start.
      await rm(stagedArchive);
      await symlink(sentinel, stagedArchive);
      await symlink(sentinel, stageLane);
      res.writeHead(201).end(JSON.stringify({ Id: id }));
    } else if (route.startsWith("/v1.44/containers/create?name=capybara-extension-")) {
      if (++heldLaunches === 2) signalOccupied();
      await holdLaunches;
      res.writeHead(409).end();
    } else if (route.endsWith("/json") && route.includes("/containers/")) {
      const key = route.split("/")[3] ?? "";
      const matched = key === id || key === name;
      const container = matched ? name : foreign.get(key);
      if (!container || !committed) {
        res.writeHead(404).end();
        return;
      }
      res.end(
        JSON.stringify({
          Id: matched ? id : key,
          Name: `/${container}`,
          Config: committed,
          Image: image,
          State: { Status: state },
        }),
      );
    } else if (route === inventoryPath) {
      res.end("[]");
    } else if (route.startsWith("/v1.44/containers/json?") && committed) {
      res.end(
        JSON.stringify([
          { Id: id, Names: [`/${name}`], Labels: committed.Labels, ImageID: image, State: state },
          ...Array.from(foreign, ([Id, foreignName]) => ({
            Id,
            Names: [`/${foreignName}`],
            Labels: committed?.Labels,
            ImageID: image,
            State: state,
          })),
        ]),
      );
    } else if (route === `/v1.44/containers/${id}/start`) {
      operations.push("start");
      state = "running";
      res.writeHead(204).end();
    } else if (route === `/v1.44/containers/${id}?v=true` && req.method === "DELETE") {
      operations.push("cleanup");
      res.writeHead(204).end();
    } else {
      operations.push(route);
      res.writeHead(404).end();
    }
  });
  daemon.on("upgrade", (_req, transport) => {
    operations.push("attach");
    transport.end(
      "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\nprobe",
    );
  });
  daemon.listen(socket);
  await once(daemon, "listening");
  const guard = await createEngineProxy({ socket, image, stateDirectory: root }, 2);
  guard.listen(0);
  await once(guard, "listening");
  const address = guard.address();
  if (!address || typeof address === "string") throw new Error("Missing proxy listener");
  let proxy: Awaited<ReturnType<GenericContainer["start"]>> | undefined;
  try {
    await TestContainers.exposeHostPorts(address.port);
    const cfg = fileURLToPath(
      new URL("../../../docker/extension-engine-proxy/haproxy.cfg", import.meta.url),
    );
    proxy = await new GenericContainer(
      "haproxy:3.2-alpine@sha256:254e6370f01cd654e0744edf607c67f33777c1b6a9dc0d4b28bcba7171460122",
    )
      .withCopyFilesToContainer([{ source: cfg, target: "/usr/local/etc/haproxy/haproxy.cfg" }])
      .withEnvironment({ EXTENSION_ENGINE_GUARD: `host.testcontainers.internal:${address.port}` })
      .withUser("99:99")
      .withExposedPorts(2375)
      .withWaitStrategy(Wait.forListeningPorts())
      .start();
    const origin = `http://${proxy.getHost()}:${proxy.getMappedPort(2375)}`;
    const base = `${origin}/v1.44`;
    const send = (
      path: string,
      method = "GET",
      secret = caller,
      body?: string,
      contentType = "application/json",
    ) =>
      fetch(`${base}${path}`, {
        method,
        headers: { [EXTENSION_ENGINE_OWNER_HEADER]: secret, "Content-Type": contentType },
        ...(body !== undefined && { body }),
      });
    const raw = (payload: string) =>
      new Promise<string>((resolve, reject) => {
        const transport = createConnection({
          host: proxy?.getHost(),
          port: proxy?.getMappedPort(2375) ?? 0,
        });
        transport.setTimeout(4000, () =>
          transport.destroy(new Error("Raw proxy request timed out")),
        );
        const chunks: Buffer[] = [];
        transport.on("error", reject);
        transport.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        transport.on("end", () => resolve(Buffer.concat(chunks).toString()));
        transport.on("connect", () => transport.write(payload));
      });
    const upgrade = (path: string, secret = caller, protocol = "tcp") =>
      raw(
        `POST ${path} HTTP/1.1\r\nHost: proxy\r\n${EXTENSION_ENGINE_OWNER_HEADER}: ${secret}\r\nConnection: Upgrade\r\nUpgrade: ${protocol}\r\nContent-Length: 0\r\n\r\n`,
      );
    const create = `/containers/create?name=${name}`;
    const body = { digest, incarnation: nonce, postgresPort: "5432" };
    expect(await (await send("/info")).json()).toEqual({ OSType: "linux" });
    expect((await send("/images/create", "POST")).status).toBe(403);
    expect((await send("/containers/json?all=true")).status).toBe(403);
    expect((await send("/info", "GET", "missing")).status).toBe(403);
    for (const path of [
      "/v1.43/info",
      "/V1.44/info",
      "/v1.44/%69nfo",
      "/v1.44/containers/../info",
    ]) {
      expect(
        await raw(
          `GET ${path} HTTP/1.1\r\nHost: proxy\r\n${EXTENSION_ENGINE_OWNER_HEADER}: ${caller}\r\nConnection: close\r\n\r\n`,
        ),
      ).toMatch(/^HTTP\/1.1 (?:400|403) /);
    }
    for (const extra of [
      { CapAdd: ["NET_ADMIN"] },
      { NetworkMode: "host" },
      { Binds: ["placeholder"] },
      { packageRoot: "../outside" },
      { packageRoot: "/outside" },
      { lane: ".pg-other" },
    ]) {
      expect(
        (await send(create, "POST", caller, JSON.stringify({ ...body, ...extra }))).status,
      ).toBe(403);
    }
    expect((await send(`${create}&name=extra`, "POST", caller, JSON.stringify(body))).status).toBe(
      403,
    );
    expect((await send(create, "POST", caller, JSON.stringify(body), "text/plain")).status).toBe(
      403,
    );
    expect(
      (
        await send(
          create,
          "POST",
          caller,
          `${JSON.stringify(body).slice(0, -1)},"digest":"${digest}"}`,
        )
      ).status,
    ).toBe(403);
    expect((await send(create, "POST", caller, " ".repeat(17 * 1024))).status).toBe(403);
    expect(
      await raw(
        `POST /v1.44${create} HTTP/1.1\r\nHost: proxy\r\n${EXTENSION_ENGINE_OWNER_HEADER}: ${caller}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n2\r\n{}\r\n0\r\n\r\n`,
      ),
    ).toMatch(/^HTTP\/1.1 (?:400|403) /);
    const pipelined = await raw(
      `GET /v1.44/info HTTP/1.1\r\nHost: proxy\r\n${EXTENSION_ENGINE_OWNER_HEADER}: ${caller}\r\n\r\nGET /v1.44/info HTTP/1.1\r\nHost: proxy\r\n${EXTENSION_ENGINE_OWNER_HEADER}: ${caller}\r\nConnection: close\r\n\r\n`,
    );
    expect(pipelined.match(/HTTP\/1.1 200/g)).toHaveLength(1);
    await symlink(sentinel, stagedArchive);
    expect((await send(create, "POST", caller, JSON.stringify(body))).status).toBe(403);
    await rm(stagedArchive);
    const refusedLaunch = async (changes: Partial<typeof body> = {}) =>
      expect(
        (await send(create, "POST", caller, JSON.stringify({ ...body, ...changes }))).status,
      ).toBe(403);
    const unsafeArchive = await packPackageTgz(
      new Map([["../fixture-only", Buffer.from("probe")]]),
    );
    await writeFile(stagedArchive, unsafeArchive);
    await refusedLaunch({ digest: createHash("sha256").update(unsafeArchive).digest("hex") });
    await truncate(stagedArchive, MAX_STAGED_ARCHIVE + 1);
    await refusedLaunch();
    await writeFile(stagedArchive, archive);
    await refusedLaunch({ digest: "f".repeat(64) });
    const archiveAlias = join(staging, "archive-link");
    await link(stagedArchive, archiveAlias);
    await refusedLaunch();
    await rm(archiveAlias);
    const laneAlias = join(staging, "lane-link");
    await link(stageLane, laneAlias);
    await refusedLaunch();
    await rm(laneAlias);
    const wrongLane = join(staging, `.pg-${nonce}.5433`);
    await mkdir(wrongLane);
    await refusedLaunch({ postgresPort: "5433" });
    await rm(wrongLane, { recursive: true });
    await writeFile(wrongLane, "not a socket");
    await refusedLaunch({ postgresPort: "5433" });
    await rm(wrongLane);
    expect(
      (await send(create, "POST", caller, JSON.stringify({ ...body, postgresPort: "5433" })))
        .status,
    ).toBe(403);
    await chmod(binds, 0o775);
    expect((await send(create, "POST", caller, JSON.stringify(body))).status).toBe(403);
    await chmod(binds, 0o755);
    expect(operations).toEqual([]);
    expect((await send(create, "POST", other, JSON.stringify(body))).status).toBe(403);
    expect((await lstat(rpc.path)).ino).toBe(rpcInode);
    const rpcAlias = join(staging, "rpc-link");
    await link(rpc.path, rpcAlias);
    await refusedLaunch();
    await rm(rpcAlias);
    expect((await send(create, "POST", caller, JSON.stringify(body))).status).toBe(201);
    expect(operations).toEqual(["create", "start"]);
    expect(committed?.HostConfig).toMatchObject({
      Memory: 192 * 1024 * 1024,
      MemorySwap: 192 * 1024 * 1024 + 1,
    });
    const [pkg, lane, rpcBind] = committed?.HostConfig.Mounts ?? [];
    expect(pkg?.Source.startsWith(`${binds}/`)).toBe(true);
    expect(lane?.Source.startsWith(`${binds}/`)).toBe(true);
    expect(await readFile(join(pkg?.Source ?? "", "index.js"), "utf8")).toBe("reviewed");
    expect(await lstat(lane?.Source ?? "")).toMatchObject({ ino: stagedInode });
    expect(rpcBind).toMatchObject({
      Target: SANDBOX_RPC_SOCKET,
      ReadOnly: true,
      BindOptions: { NonRecursive: true, Propagation: "rprivate" },
    });
    if (!rpcBind) throw new Error("Missing RPC bind");
    expect(rpcBind.Source.startsWith(`${binds}/`)).toBe(true);
    expect(await lstat(rpcBind.Source)).toMatchObject({ ino: rpcInode });
    await expect(lstat(rpc.path)).rejects.toMatchObject({ code: "ENOENT" });
    const path = `/containers/${id}/attach`;
    expect((await send(`${path}?${ATTACH_QUERY}`, "POST")).status).toBe(403);
    expect(await upgrade(`/v1.44${path}?${ATTACH_QUERY}`, other)).toMatch(/^HTTP\/1.1 403 /);
    expect(await upgrade(`/v1.44${path}?${ATTACH_QUERY}`, caller, "other")).toMatch(
      /^HTTP\/1.1 403 /,
    );
    expect(await upgrade(`/v1.44${path}?stream=true`)).toMatch(/^HTTP\/1.1 403 /);
    expect(await upgrade("/v1.44/info")).toMatch(/^HTTP\/1.1 403 /);
    for (const foreignId of foreign.keys()) {
      expect(await upgrade(`/v1.44/containers/${foreignId}/attach?${ATTACH_QUERY}`)).toMatch(
        /^HTTP\/1.1 403 /,
      );
      expect((await send(`/containers/${foreignId}?force=true&v=true`, "DELETE")).status).toBe(403);
    }
    const attached = await new Promise<string>((resolve, reject) => {
      const req = request(`${base}${path}?${ATTACH_QUERY}`, {
        method: "POST",
        headers: { [EXTENSION_ENGINE_OWNER_HEADER]: caller, Connection: "Upgrade", Upgrade: "tcp" },
      });
      req.on("error", reject);
      req.on("response", (res) => reject(new Error(`Upgrade failed: ${res.statusCode}`)));
      req.on("upgrade", (_res, stream, head) => {
        const chunks = [head];
        stream.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        stream.on("end", () => resolve(Buffer.concat(chunks).toString()));
      });
      req.end();
    });
    expect(attached).toBe("probe");
    expect((await send(`/containers/${id}/start`, "POST")).status).toBe(403);
    expect((await send(`/containers/${id}/wait?condition=not-running`, "POST")).status).toBe(403);
    expect((await send(`/containers/${id}?force=true&v=true`, "DELETE", other)).status).toBe(403);
    expect((await send(`/containers/${id}?v=true`, "DELETE", other)).status).toBe(403);
    expect((await send(`/containers/${name}?force=true&v=true`, "DELETE", other)).status).toBe(403);
    expect(await readFile(join(pkg?.Source ?? "", "index.js"), "utf8")).toBe("reviewed");
    state = "exited";
    const filters = new URLSearchParams({
      all: "true",
      filters: JSON.stringify({
        label: ["com.capybara.extension-sandbox=1"],
        status: ["exited", "dead"],
      }),
    });
    expect(await (await send(`/containers/json?${filters}`)).json()).toEqual([
      {
        Id: id,
        State: "exited",
        Labels: {
          "com.capybara.extension-sandbox": "1",
          "com.capybara.extension-sandbox.owner": nonce,
        },
      },
    ]);
    expect((await send(`/containers/${id}?v=true`, "DELETE", other)).status).toBe(204);
    expect(operations).toEqual(["create", "start", "attach", "cleanup"]);
    await expect(readFile(join(pkg?.Source ?? "", "index.js"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    const names = [2, 3, 4].map((digit) => `capybara-extension-${nonce.slice(0, -1)}${digit}`);
    await Promise.all(names.map((pending) => writeFile(join(staging, `${pending}.tgz`), archive)));
    const stagedRpc = await Promise.all(names.map((pending) => stageRpc(staging, caller, pending)));
    rpcListeners.push(...stagedRpc.map(({ listener }) => listener));
    const sendLaunch = (pending: string) =>
      send(
        `/containers/create?name=${pending}`,
        "POST",
        caller,
        JSON.stringify({ digest, incarnation: nonce }),
      );
    const occupied = names.slice(0, 2).map(sendLaunch);
    try {
      await Promise.race([
        bothOccupied,
        Promise.race(occupied).then((response) => {
          throw new Error(`A launch returned ${response.status} before both slots were occupied`);
        }),
      ]);
      expect((await sendLaunch(names[2] ?? "")).status).toBe(503);
    } finally {
      releaseLaunches();
      await Promise.all(occupied);
    }
    expect((await sendLaunch(names[2] ?? "")).status).toBe(503);
    expect(await (await send("/info")).json()).toEqual({ OSType: "linux" });
  } finally {
    releaseLaunches();
    await proxy?.stop();
    await Promise.all(
      [daemon, guard, gate, ...rpcListeners].map(
        (server) => new Promise<void>((resolve) => server.close(() => resolve())),
      ),
    );
    await rm(root, { recursive: true, force: true });
  }
});

it("sweeps only unreferenced vaults and stale stage archives after a verified Engine inventory", async () => {
  const root = await realpath(await mkdtemp("/tmp/cap-vaults-"));
  const binds = join(root, "binds");
  const staging = join(root, "stage");
  const owner = "b".repeat(64);
  const abandonedOwner = "c".repeat(64);
  const first = "capybara-extension-11111111-1111-4111-8111-111111111111";
  const second = "capybara-extension-11111111-1111-4111-8111-111111111112";
  const third = "capybara-extension-11111111-1111-4111-8111-111111111113";
  const retained = join(binds, owner, first);
  const abandoned = join(binds, abandonedOwner, second);
  const fresh = join(binds, owner, third);
  const otherVault = join(binds, abandonedOwner, first);
  await Promise.all([
    mkdir(retained, { recursive: true }),
    mkdir(abandoned, { recursive: true }),
    mkdir(fresh, { recursive: true }),
    mkdir(otherVault, { recursive: true }),
    mkdir(staging),
  ]);
  await utimes(abandoned, new Date(0), new Date(0));
  await utimes(otherVault, new Date(0), new Date(0));
  const oldArchive = join(staging, `${second}.tgz`);
  await writeFile(oldArchive, "old");
  await utimes(oldArchive, new Date(0), new Date(0));
  const liveArchive = join(staging, `${first}.tgz`);
  await writeFile(liveArchive, "live");
  await utimes(liveArchive, new Date(0), new Date(0));
  const socket = join(root, "engine.sock");
  let online = false;
  let validInventory = false;
  const daemon = createServer(async (req, res) => {
    if (req.method !== "GET" || req.url !== inventoryPath || !online) {
      res.writeHead(503).end();
      return;
    }
    if (!validInventory) {
      res.end(JSON.stringify([{ Names: [17] }]));
      return;
    }
    await writeFile(join(staging, `${third}.tgz`), "fresh during inventory");
    res.end(
      JSON.stringify([
        {
          Id: "a".repeat(64),
          Names: ["/unrelated", `/${first}`],
          Labels: {
            "com.capybara.extension-sandbox": "1",
            "com.capybara.extension-sandbox.owner": first.slice(-36),
          },
        },
      ]),
    );
  });
  daemon.listen(socket);
  await once(daemon, "listening");
  const options = { socket, image: `sha256:${"a".repeat(64)}`, stateDirectory: root };
  let guard: Awaited<ReturnType<typeof createEngineProxy>> | undefined;
  try {
    await expect(createEngineProxy(options)).rejects.toThrow(/inventory/);
    online = true;
    await expect(createEngineProxy(options)).rejects.toThrow(/inventory/);
    expect((await lstat(abandoned)).isDirectory()).toBe(true);
    expect((await lstat(oldArchive)).isFile()).toBe(true);
    validInventory = true;
    guard = await createEngineProxy(options, 3);
    expect((await lstat(retained)).isDirectory()).toBe(true);
    expect((await lstat(liveArchive)).isFile()).toBe(true);
    expect((await lstat(otherVault)).isDirectory()).toBe(true);
    expect((await lstat(fresh)).isDirectory()).toBe(true);
    expect(await readFile(join(staging, `${third}.tgz`), "utf8")).toBe("fresh during inventory");
    await expect(lstat(abandoned)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(oldArchive)).rejects.toMatchObject({ code: "ENOENT" });
    guard.listen(0, "127.0.0.1");
    await once(guard, "listening");
    const address = guard.address();
    if (!address || typeof address === "string") throw new Error("Missing guard listener");
    const response = await fetch(
      `http://127.0.0.1:${address.port}/v1.44/containers/create?name=${third}`,
      {
        method: "POST",
        headers: {
          [EXTENSION_ENGINE_OWNER_HEADER]: "b".repeat(64),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ digest: "a".repeat(64), incarnation: first.slice(-36) }),
      },
    );
    expect(response.status).toBe(503);
  } finally {
    guard?.closeAllConnections();
    guard?.close();
    await new Promise<void>((resolve) => daemon.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

it("serializes a same-name DELETE with admission and keeps failed creates charged until deletion", async () => {
  const root = await realpath(await mkdtemp("/tmp/cap-vault-cap-"));
  const stage = join(root, "stage");
  await Promise.all([mkdir(stage), mkdir(join(root, "binds"))]);
  const socket = join(root, "engine.sock");
  const image = `sha256:${"a".repeat(64)}`;
  const id = "a".repeat(64);
  const owner = "b".repeat(64);
  const nonce = "11111111-1111-4111-8111-111111111111";
  const first = `capybara-extension-${nonce}`;
  const second = `${first.slice(0, -1)}2`;
  const unused = `${first.slice(0, -1)}3`;
  let createArrived!: () => void;
  let allowCreate!: () => void;
  let deleteArrived!: () => void;
  let allowDelete!: () => void;
  const creating = new Promise<void>((resolve) => {
    createArrived = resolve;
  });
  const createGate = new Promise<void>((resolve) => {
    allowCreate = resolve;
  });
  const deleting = new Promise<void>((resolve) => {
    deleteArrived = resolve;
  });
  const deleteGate = new Promise<void>((resolve) => {
    allowDelete = resolve;
  });

  let unusedDeleteArrived!: () => void;
  let allowUnusedDelete!: () => void;
  const deletingUnused = new Promise<void>((resolve) => {
    unusedDeleteArrived = resolve;
  });
  const unusedDeleteGate = new Promise<void>((resolve) => {
    allowUnusedDelete = resolve;
  });

  const daemon = createServer(async (req, res) => {
    const route = req.url ?? "";
    if (route === inventoryPath) res.end("[]");
    else if (route === `/v1.44/containers/create?name=${first}`) {
      createArrived();
      await createGate;
      res.writeHead(500).end();
    } else if (route === `/v1.44/containers/${first}/json`) {
      deleteArrived();
      await deleteGate;
      res.writeHead(404).end();
    } else if (route === `/v1.44/containers/${unused}/json`) {
      unusedDeleteArrived();
      await unusedDeleteGate;
      res.writeHead(404).end();
    } else if (route === `/v1.44/containers/create?name=${second}`) {
      res.writeHead(201).end(JSON.stringify({ Id: id }));
    } else if (route === `/v1.44/containers/${id}/start`) res.writeHead(204).end();
    else res.writeHead(404).end();
  });
  daemon.listen(socket);
  await once(daemon, "listening");
  const guard = await createEngineProxy({ socket, image, stateDirectory: root }, 1);
  guard.listen(0, "127.0.0.1");
  await once(guard, "listening");
  const address = guard.address();
  if (!address || typeof address === "string") throw new Error("Missing guard listener");
  const base = `http://127.0.0.1:${address.port}/v1.44`;
  const archive = await packPackageTgz(new Map([["index.js", Buffer.from("fixture")]]));
  const digest = createHash("sha256").update(archive).digest("hex");
  const create = (name: string, secret = owner) =>
    fetch(`${base}/containers/create?name=${name}`, {
      method: "POST",
      headers: { [EXTENSION_ENGINE_OWNER_HEADER]: secret, "Content-Type": "application/json" },
      body: JSON.stringify({ digest, incarnation: nonce }),
    });
  const rpcListeners: ReturnType<typeof createSocket>[] = [];
  const remove = (name: string) =>
    fetch(`${base}/containers/${name}?force=true&v=true`, {
      method: "DELETE",
      headers: { [EXTENSION_ENGINE_OWNER_HEADER]: owner },
    });
  try {
    expect((await create(first)).status).toBe(403);
    await Promise.all(
      [first, second].map((name) => writeFile(join(stage, `${name}.tgz`), archive)),
    );
    const stagedRpc = await Promise.all(
      [first, second].map((name) => stageRpc(stage, owner, name)),
    );
    rpcListeners.push(...stagedRpc.map(({ listener }) => listener));
    const initial = create(first);
    await Promise.race([
      creating,
      initial.then((res) => {
        throw new Error(`Create exited early: ${res.status}`);
      }),
    ]);
    const capacity = await create(second);
    expect(capacity.status).toBe(503);
    expect(await capacity.json()).toMatchObject({
      code: "extension_sandbox_capacity",
      limit: 1,
      message: "Extension sandbox capacity reached (1)",
    });
    expect((await remove(first)).status).toBe(409);
    allowCreate();
    expect((await initial).status).toBe(502);
    expect((await create(first)).status).toBe(409);
    expect((await create(second)).status).toBe(503);
    const cleanup = remove(first);
    await Promise.race([
      deleting,
      cleanup.then((res) => {
        throw new Error(`Delete exited early: ${res.status}`);
      }),
    ]);
    expect((await create(first, "c".repeat(64))).status).toBe(409);
    allowDelete();
    expect((await cleanup).status).toBe(404);
    expect((await create(second)).status).toBe(201);
    expect((await remove(second)).status).toBe(404);
    const missing = remove(unused);
    await Promise.race([
      deletingUnused,
      missing.then((res) => {
        throw new Error(`Delete of an unused name exited early: ${res.status}`);
      }),
    ]);
    expect((await create(unused)).status).toBe(409);
    allowUnusedDelete();
    expect((await missing).status).toBe(404);
  } finally {
    allowCreate();
    allowDelete();
    allowUnusedDelete();
    guard.closeAllConnections();
    await Promise.all(
      [guard, daemon, ...rpcListeners].map(
        (server) => new Promise<void>((resolve) => server.close(() => resolve())),
      ),
    );
    await rm(root, { recursive: true, force: true });
  }
});

it.each(["owner", "vault", "stage"])(
  "fails closed before sweeping when a %s entry is a symlink",
  async (entry) => {
    const root = await realpath(await mkdtemp("/tmp/cap-unsafe-vault-"));
    const binds = join(root, "binds");
    const stage = join(root, "stage");
    const owner = "a".repeat(64);
    const other = "b".repeat(64);
    const first = "capybara-extension-11111111-1111-4111-8111-111111111111";
    const second = `${first.slice(0, -1)}2`;
    const disposable = join(binds, owner, first);
    const outside = join(root, "sentinel");
    await Promise.all([mkdir(disposable, { recursive: true }), mkdir(stage), mkdir(outside)]);
    await utimes(disposable, new Date(0), new Date(0));
    if (entry === "owner") await symlink(outside, join(binds, other));
    else if (entry === "vault") await symlink(outside, join(binds, owner, second));
    else await symlink(outside, join(stage, `${second}.tgz`));
    const socket = join(root, "engine.sock");
    const daemon = createServer((_req, res) => res.end("[]"));
    daemon.listen(socket);
    await once(daemon, "listening");
    try {
      await expect(
        createEngineProxy({ socket, image: `sha256:${owner}`, stateDirectory: root }),
      ).rejects.toThrow(/Unsafe/);
      expect((await lstat(disposable)).isDirectory()).toBe(true);
      expect((await lstat(outside)).isDirectory()).toBe(true);
    } finally {
      await new Promise<void>((resolve) => daemon.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  },
);
