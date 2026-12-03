import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { GenericContainer, TestContainers, Wait } from "testcontainers";
import { expect, it } from "vitest";
import {
  EXTENSION_ENGINE_OWNER_HEADER,
  extensionContainerOptions,
  sandboxBind,
} from "../../kernel/src/extensions/isolated/engine-policy.js";
import { createEngineProxy } from "../../kernel/src/extensions/isolated/engine-proxy.js";

it("validates requests at a real HTTP proxy and only attaches to the caller's sandbox", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "extension-engine-proxy-")));
  const packages = join(root, "packages");
  const lanes = join(root, "lanes");
  const pkg = join(packages, "reviewed");
  await Promise.all([mkdir(pkg, { recursive: true }), mkdir(lanes)]);
  const socket = join(root, "engine.sock");
  const image = `sha256:${"a".repeat(64)}`;
  const id = "a".repeat(64);
  const caller = "b".repeat(64);
  const other = "c".repeat(64);
  const name = "capybara-extension-11111111-1111-4111-8111-111111111111";
  let committed: Record<string, unknown> | undefined;
  let state = "created";
  const operations: string[] = [];
  const daemon = createServer(async (req, res) => {
    const route = req.url ?? "";
    if (route === "/v1.44/info") {
      res.end("{}");
    } else if (route === `/v1.44/containers/create?name=${name}`) {
      const body = [];
      for await (const chunk of req) body.push(chunk);
      committed = JSON.parse(Buffer.concat(body).toString());
      operations.push("create");
      res.writeHead(201).end(JSON.stringify({ Id: id }));
    } else if (route === `/v1.44/containers/${id}/json` && committed) {
      res.end(
        JSON.stringify({
          Id: id,
          Name: `/${name}`,
          Config: committed,
          Image: image,
          State: { Status: state },
        }),
      );
    } else if (route.startsWith("/v1.44/containers/json?") && committed) {
      res.end(
        JSON.stringify([
          { Id: id, Names: [`/${name}`], Labels: committed.Labels, ImageID: image, State: state },
          {
            Id: "f".repeat(64),
            Names: ["/arbitrary"],
            Labels: committed.Labels,
            ImageID: image,
            State: state,
          },
        ]),
      );
    } else if (route === `/v1.44/containers/${id}/start`) {
      operations.push("start");
      res.writeHead(204).end();
    } else if (route === `/v1.44/containers/${id}/wait?condition=not-running`) {
      operations.push("wait");
      res.end(JSON.stringify({ StatusCode: 0 }));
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
  const guard = createEngineProxy({
    socket,
    image,
    packageDirectory: packages,
    laneDirectory: lanes,
  });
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
    proxy = await new GenericContainer("haproxy:3.2-alpine")
      .withCopyFilesToContainer([{ source: cfg, target: "/usr/local/etc/haproxy/haproxy.cfg" }])
      .withEnvironment({ EXTENSION_ENGINE_GUARD: `host.testcontainers.internal:${address.port}` })
      .withExposedPorts(2375)
      .withWaitStrategy(Wait.forListeningPorts())
      .start();
    const base = `http://${proxy.getHost()}:${proxy.getMappedPort(2375)}/v1.44`;
    const send = (path: string, method = "GET", secret = caller, body?: object) =>
      fetch(`${base}${path}`, {
        method,
        headers: { [EXTENSION_ENGINE_OWNER_HEADER]: secret, "Content-Type": "application/json" },
        ...(body && { body: JSON.stringify(body) }),
      });
    const create = `/containers/create?name=${name}`;
    const requestBody = extensionContainerOptions(
      image,
      [sandboxBind(pkg, "/app/extension")],
      name.slice(-36),
    );
    expect((await send("/info")).status).toBe(200);
    expect((await send("/images/create", "POST")).status).toBe(403);
    expect((await send("/containers/json?all=true")).status).toBe(403);
    expect((await send("/info", "GET", "missing")).status).toBe(403);
    expect(
      (
        await send(create, "POST", caller, {
          ...requestBody,
          HostConfig: { ...requestBody.HostConfig, Privileged: true },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await send(create, "POST", caller, {
          ...requestBody,
          HostConfig: { ...requestBody.HostConfig, Mounts: [sandboxBind(root, "/app/extension")] },
        })
      ).status,
    ).toBe(403);
    expect(operations).toEqual([]);
    expect((await send(create, "POST", caller, requestBody)).status).toBe(201);
    expect((await send(`/containers/${id}/start`, "POST", other)).status).toBe(403);
    expect((await send(`/containers/${id}/start`, "POST")).status).toBe(204);
    const raw = await new Promise<string>((resolve, reject) => {
      const req = request(
        `${base}/containers/${id}/attach?stream=true&stdin=true&stdout=true&stderr=true`,
        {
          method: "POST",
          headers: {
            [EXTENSION_ENGINE_OWNER_HEADER]: caller,
            Connection: "Upgrade",
            Upgrade: "tcp",
          },
        },
      );
      req.on("error", reject);
      req.on("response", (res) => reject(new Error(`Upgrade failed: ${res.statusCode}`)));
      req.on("upgrade", (_res, stream, head) => {
        const chunks = [head];
        stream.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        stream.on("end", () => resolve(Buffer.concat(chunks).toString()));
      });
      req.end();
    });
    expect(raw).toBe("probe");
    const wait = `/containers/${id}/wait?condition=not-running`;
    const forced = `/containers/${id}?force=true&v=true`;
    const terminal = `/containers/${id}?v=true`;
    expect((await send(wait, "POST", other)).status).toBe(403);
    expect((await send(wait, "POST")).status).toBe(200);
    expect((await send(forced, "DELETE", other)).status).toBe(403);
    expect((await send(terminal, "DELETE", other)).status).toBe(403);
    state = "exited";
    const filters = new URLSearchParams({
      all: "true",
      filters: JSON.stringify({
        label: ["com.capybara.extension-sandbox=1"],
        status: ["exited", "dead"],
      }),
    });
    expect(await (await send(`/containers/json?${filters}`)).json()).toEqual([
      expect.objectContaining({ Id: id, State: "exited" }),
    ]);
    expect((await send(terminal, "DELETE", other)).status).toBe(204);
    expect(operations).toEqual(["create", "start", "attach", "wait", "cleanup"]);
  } finally {
    await proxy?.stop();
    guard.closeAllConnections();
    daemon.closeAllConnections();
    await Promise.all([
      new Promise<void>((resolve) => guard.close(() => resolve())),
      new Promise<void>((resolve) => daemon.close(() => resolve())),
    ]);
    await rm(root, { recursive: true, force: true });
  }
});
