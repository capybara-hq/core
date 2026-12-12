import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { type AddressInfo, connect, type Socket } from "node:net";
import { defineExtension } from "@capybara-hq/plugin-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { resolveConfig } from "../../src/config/load.js";
import { createExtensionContext, type KernelDeps } from "../../src/ctx/create-ctx.js";
import { createExtensionNet, fenceExtensionNet } from "../../src/ctx/net.js";
import { createDb } from "../../src/db/pool.js";
import {
  type GrantSurface,
  leaseStateOf,
  RevisionLeases,
} from "../../src/extensions/revocation-leases.js";
import { ENGINE_DEADLINES_MS } from "../../src/net/device-engine.js";
import {
  checkEngineRequest,
  type DeviceEngine,
  ENGINE_OPERATIONS,
} from "../../src/net/device-engine-policy.js";

const base = {
  db: { url: "postgres://u:p@localhost/db" },
  redis: { url: "redis://localhost:6379" },
  masterKey: Buffer.alloc(32, 1).toString("base64"),
};
const engine: DeviceEngine = {
  plugins: ["device-docker"],
  endpoint: "tcp://sandbox-proxy:2375",
  identity: {},
  apiPrefix: "/v1.44",
};
const isolation = {
  engineUrl: "http://isolation:2375",
  image: `sha256:${"a".repeat(64)}`,
  socketDir: "/tmp/test",
};
const id = "a".repeat(64);
const version = "/v1.44/version";
const start = `/v1.44/exec/${id}/start`;
const body = JSON.stringify({ Detach: false, Tty: false });
const config = (over: Record<string, unknown> = {}, isolated = true) =>
  resolveConfig(
    {
      ...base,
      ...(isolated && { extensionHost: { isolation } }),
      net: {
        upgrades: { perInstancePerOrg: 1 },
        deviceEngines: { docker: { ...engine, ...over } },
      },
    },
    {},
  );

it("validates operator endpoints and allows method templates only", () => {
  expect(config().net.deviceEngines.docker).toEqual(engine);
  expect(config({ endpoint: "unix:///run/test.sock" }).net.deviceEngines.docker?.endpoint).toBe(
    "unix:///run/test.sock",
  );
  for (const endpoint of [
    "tcp://ISOLATION.:2375",
    "tcp://u@host:2375",
    "tcp://169.254.169.254:80",
    "tcp://host:0",
    "tcp://host:80/",
    "unix:///run/../x",
    "unix://host/path",
    "https://host:80",
  ])
    expect(() => config({ endpoint })).toThrow();
  for (const allowedPaths of [
    [],
    ["GET /exec/*"],
    ["POST /containers/{container}/attach"],
    ["GET /info"],
  ])
    expect(() => config({ allowedPaths })).toThrow();
  const limited = config({ allowedPaths: ["GET /exec/{id}/json"] }).net.deviceEngines.docker;
  if (!limited) throw new Error("missing fixture");
  for (const value of [id, "b".repeat(64)])
    expect(checkEngineRequest(limited, `/v1.44/exec/${value}/json`, "GET", undefined, false)).toBe(
      "GET /exec/{id}/json",
    );
  expect(checkEngineRequest(limited, version, "GET", undefined, false)).toBeUndefined();
});

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0)) await stop();
});
async function fake(over: Record<string, unknown> = {}, configured = true) {
  const cfg = config(over, configured);
  const requests: string[] = [];
  const sockets = new Set<Socket>();
  const state = {
    id: "device-id",
    isolationId: "supervisor-id" as string | undefined,
    onInfo: undefined as (() => void) | undefined,
    ping: "OK",
    close: false,
    infoStatus: 200,
    info: undefined as string | undefined,
    upgrade: "tcp",
    onUpgrade: undefined as (() => void) | undefined,
    serving: true,
    business: ((_req: IncomingMessage, res: ServerResponse) => {
      res.end(JSON.stringify({ Version: "26.0" }));
    }) as (req: IncomingMessage, res: ServerResponse) => void,
  };
  const server = createServer((req, res) => {
    requests.push(req.url ?? "");
    if (req.url === "/_ping") return res.end(state.ping);
    res.setHeader("content-type", "application/json");
    if (req.url === "/info") {
      if (state.onInfo) {
        state.onInfo();
        return;
      }
      if (state.close) res.setHeader("connection", "close");
      res.statusCode = state.infoStatus;
      return res.end(state.info ?? JSON.stringify({ ID: state.id }));
    }
    state.business(req, res);
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("error", () => {});
    s.on("close", () => sockets.delete(s));
  });
  server.on("upgrade", (req, s) => {
    requests.push(req.url ?? "");
    if (state.onUpgrade) {
      state.onUpgrade();
      return;
    }
    s.write(
      `HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ${state.upgrade}\r\n\r\n`,
    );
    s.pipe(s);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  const grant = new AbortController();
  const lifecycle = new AbortController();
  cleanup.push(async () => {
    lifecycle.abort();
    for (const s of sockets) s.destroy();
    await new Promise<void>((done) => server.close(() => done()));
  });
  const direct = vi.fn(async (endpoint: string) => {
    expect(endpoint).toBe(engine.endpoint);
    const socket = connect(port, "127.0.0.1");
    await once(socket, "connect");
    return socket;
  });
  const isolationId = vi.fn(async () => state.isolationId);
  const warn = vi.fn();
  const make = (options: { production?: boolean; isolated?: boolean; declared?: boolean } = {}) =>
    createExtensionNet({
      config: { get: () => cfg },
      allowances: { policyFor: async () => ({ allowPrivateHosts: [], trustedOrigins: [] }) },
      plugin: "device-docker",
      log: { warn },
      signal: lifecycle.signal,
      privateEndpointDeclared: () => true,
      privateEndpointGranted: () => ({ allowed: true }),
      isolated: options.isolated ?? false,
      ...(options.declared !== false && {
        deviceEngineGrant: async () => (state.serving ? grant.signal : undefined),
      }),
      ...(!options.production && { seams: { fakeEngine: { direct, isolationId } } }),
    });
  const net = make();
  return {
    net,
    client: net.deviceEngine("docker"),
    cfg,
    grant,
    state,
    requests,
    direct,
    make,
    warn,
    isolationId,
    lifecycle,
  };
}

it("refuses absent authority, unbound production, isolated calls and invalid operations before dialing", async () => {
  const { make, client, net, direct, state } = await fake();
  for (const n of [make({ production: true }), make({ isolated: true }), make({ declared: false })])
    await expect(n.deviceEngine("docker").fetch(version)).rejects.toMatchObject({
      name: "NetDeniedError",
    });
  await expect(net.deviceEngine("other").fetch(version)).rejects.toThrow();
  await expect(
    make({ isolated: true }).deviceEngine("docker").upgrade(start, { body }),
  ).rejects.toMatchObject({ code: "egress.upgrade_isolated_unsupported" });
  for (const path of [
    "/info",
    "/v1.44/info",
    "/v1.45/version",
    "//evil/version",
    "http://evil/",
    "/v1.44/../version",
    "/v1.44/version?x",
    "/v1.44/%2eversion",
    start,
  ])
    await expect(client.fetch(path)).rejects.toThrow();
  for (const init of [
    { headers: { host: "other" } },
    { secretRef: "id" },
    { orgId: "x" },
    { redirect: "follow" },
    { method: "POST" },
  ])
    await expect(client.fetch(version, init as never)).rejects.toThrow();
  for (const bad of [
    body.replace("false", "true"),
    '{"Tty":true,"Tty":false,"Detach":false}',
    `${body} `,
    body.repeat(2000),
  ])
    await expect(client.upgrade(start, { body: bad })).rejects.toThrow();
  await expect(client.upgrade("/v1.44/containers/cap-a/attach", { body })).rejects.toThrow();
  state.serving = false;
  await expect(client.fetch(version)).rejects.toThrow();
  expect(direct).not.toHaveBeenCalled();
  const other = await fake({ plugins: ["other"] });
  await expect(other.client.fetch(version)).rejects.toThrow();
  expect(other.direct).not.toHaveBeenCalled();
});

it("never sends a business request after probe failures, backend loss or a matching isolation ID", async () => {
  for (const options of [
    { ping: "bad" },
    { infoStatus: 403 },
    { infoStatus: 302 },
    { info: "{}" },
    { info: '{"ID":"supervisor-id","ID":"device-id"}' },
    { info: '{"ID":"device-id","Name":"unexpected"}' },
    { info: "not JSON" },
    { info: "x".repeat(4194305) },
    { close: true },
    { id: "supervisor-id" },
    { id: "different" },
    { isolationId: undefined },
  ]) {
    const f = await fake({ identity: { engineId: "device-id" } });
    Object.assign(f.state, options);
    const failure = await f.client.fetch(version).catch((e) => e);
    expect(failure).toMatchObject({ name: "NetDeniedError" });
    expect(JSON.stringify([failure, f.warn.mock.calls])).not.toMatch(/device-id|supervisor-id/);
    expect(f.requests.filter((p) => p.startsWith("/v"))).toEqual([]);
  }
});

it("reprobes each connection, compares even without a pin and skips isolation only when unconfigured", async () => {
  const f = await fake();
  expect(await (await f.client.fetch(version)).json()).toEqual({ Version: "26.0" });
  f.state.id = "supervisor-id";
  await expect(f.client.fetch(version)).rejects.toThrow();
  expect(f.requests).toEqual(["/_ping", "/info", version, "/_ping", "/info"]);
  expect(f.direct).toHaveBeenCalledTimes(2);
  const standalone = await fake({}, false);
  expect(await (await standalone.client.fetch(version)).json()).toEqual({ Version: "26.0" });
  expect(standalone.isolationId).not.toHaveBeenCalled();
});

it("fences unread responses and revokes an upgraded duplex with cap release", async () => {
  const f = await fake();
  const response = await f.client.fetch(version);
  fenceExtensionNet(f.net);
  await expect(response.text()).rejects.toThrow();
  const answer = await f.client.upgrade(start, { body });
  if (!answer.socket) throw new Error("expected upgrade");
  const writer = answer.socket.writable.getWriter();
  await writer.write(new Uint8Array([1, 2, 3]));
  expect((await answer.socket.readable.getReader().read()).value).toEqual(
    new Uint8Array([1, 2, 3]),
  );
  await expect(f.client.upgrade(start, { body })).rejects.toMatchObject({
    code: "egress.upgrade_limit",
  });
  fenceExtensionNet(f.net);
  expect((await answer.socket.closed).code).toBe(1008);
  f.state.upgrade = "websocket";
  await expect(f.client.upgrade(start, { body })).rejects.toThrow();
  f.state.upgrade = "tcp";
  const next = await f.client.upgrade(start, { body });
  f.grant.abort();
  expect((await next.socket?.closed)?.code).toBe(1008);
  await expect(f.client.upgrade(start, { body })).rejects.toThrow();
});

it("accepts the complete provider operation set and only its approved query and body shapes", async () => {
  const f = await fake();
  const container = {
    Image: "registry.test/team/image:v1",
    User: "0:0",
    WorkingDir: "/workspace",
    Cmd: ["sleep", "infinity"],
    Labels: {},
    Env: [],
    HostConfig: {
      Init: true,
      ReadonlyRootfs: true,
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges:true"],
      Memory: 1048576,
      MemorySwap: 1048576,
      NanoCpus: 100000000,
      PidsLimit: 32,
      NetworkMode: "none",
      Runtime: "runsc",
      IpcMode: "private",
      ShmSize: 1048576,
      Tmpfs: {
        "/tmp": "rw,nosuid,nodev,size=16m,mode=1777",
        "/run/capybara-svc": "rw,nosuid,nodev,size=16m,uid=1100,gid=1100,mode=0700",
      },
      Mounts: [
        { Type: "volume", Source: "cap-data", Target: "/workspace" },
        { Type: "volume", Source: "cap-skills", Target: "/skills", ReadOnly: true },
        { Type: "volume", Source: "cap-skills", Target: "/opt/capybara/skills" },
        { Type: "volume", Source: "cap-svc", Target: "/var/lib/capybara/svc" },
      ],
    },
  };
  const cases: [string, string, unknown, unknown][] = [
    ["GET", "/version", undefined, { Version: "26" }],
    ["POST", "/containers/create?name=cap-a", container, { Id: id }],
    [
      "POST",
      "/containers/create?name=cap-egress",
      {
        Image: "registry.test/proxy:v1",
        Env: ["MODE=allowlist"],
        Labels: {},
        HostConfig: {
          NetworkMode: "cap-shared",
          Init: true,
          ReadonlyRootfs: true,
          CapDrop: ["ALL"],
          SecurityOpt: ["no-new-privileges:true"],
          Memory: 134217728,
          MemorySwap: 134217728,
          NanoCpus: 500000000,
          PidsLimit: 128,
          Tmpfs: { "/run/egress": "rw,noexec,nosuid,nodev,size=64k,uid=1000,gid=1000,mode=0700" },
          Mounts: [{ Type: "volume", Source: "cap-conf", Target: "/config" }],
        },
        NetworkingConfig: { EndpointsConfig: { "cap-shared": {}, "cap-net": {} } },
      },
      { Id: id },
    ],
    [
      "GET",
      "/containers/cap-a/json",
      undefined,
      { State: { Running: true }, Config: { Labels: {} } },
    ],
    ["POST", "/containers/cap-a/start", undefined, null],
    ["POST", "/containers/cap-a/stop?t=5", undefined, null],
    ["POST", "/containers/cap-a/restart?t=0", undefined, null],
    ["POST", "/containers/cap-a/unpause", undefined, null],
    [
      "POST",
      "/containers/cap-a/exec",
      {
        AttachStdin: true,
        AttachStdout: true,
        AttachStderr: true,
        Tty: false,
        Cmd: ["echo", "ok"],
      },
      { Id: id },
    ],
    [
      "POST",
      "/containers/cap-a/exec",
      {
        AttachStdin: true,
        AttachStdout: true,
        AttachStderr: true,
        Tty: false,
        Cmd: ["relay"],
        User: "capybara-svc",
        Env: ["PATH=/bin"],
        WorkingDir: "/",
      },
      { Id: id },
    ],
    ["DELETE", "/containers/cap-a?force=true", undefined, null],
    ["GET", `/exec/${id}/json`, undefined, { Running: false, ExitCode: 0 }],
    ["POST", "/volumes/create", { Name: "cap-data", Labels: {} }, { Name: "cap-data" }],
    [
      "POST",
      "/volumes/create",
      { Name: "cap-svc", Labels: {}, Driver: "quota", DriverOpts: { size: "128M" } },
      { Name: "cap-svc" },
    ],
    ["GET", "/volumes/cap-data", undefined, { Name: "cap-data" }],
    ["DELETE", "/volumes/cap-data", undefined, null],
    [
      "POST",
      "/networks/create",
      {
        Name: "cap-net",
        Labels: {},
        Driver: "bridge",
        Options: { "com.docker.network.bridge.enable_icc": "false" },
      },
      { Id: id },
    ],
    ["GET", "/networks/cap-net", undefined, { Name: "cap-net" }],
    ["DELETE", "/networks/cap-net", undefined, null],
    ["GET", "/images/registry.test/team/image:v1/json", undefined, { Id: id }],
    [
      "POST",
      "/images/create?fromImage=registry.test%2Fteam%2Fimage%3Av1",
      undefined,
      { status: "done" },
    ],
  ];
  const covered = new Set([checkEngineRequest(engine, start, "POST", body, true)]);
  for (const [method, path, input, output] of cases) {
    const target = `/v1.44${path}`;
    const serialized = JSON.stringify(input);
    covered.add(checkEngineRequest(engine, target, method, serialized, false));
    f.state.business = (req, res) => {
      expect(req.method).toBe(method);
      expect(req.url).toBe(target);
      if (output === null) res.statusCode = 204;
      else if (method === "POST" && !path.startsWith("/images/")) res.statusCode = 201;
      res.end(output === null ? undefined : JSON.stringify(output));
    };
    const response = await f.client.fetch(target, {
      method: method as "POST" | "GET" | "DELETE",
      ...(serialized !== undefined && { body: serialized }),
    });
    if (output === null) expect(response.status).toBe(204);
    else expect(await response.json()).toEqual(output);
  }
  expect(covered).toEqual(new Set(ENGINE_OPERATIONS));
  const before = f.direct.mock.calls.length;
  for (const path of [
    "/containers/create?name=cap-a&name=cap-b",
    "/containers/create?name=other",
    "/containers/cap-a/kill",
    "/containers/cap-a/stop?t=0",
    "/images/create?fromSrc=x",
    "/images/create?fromImage=x&tag=tag",
    "/images/create?fromImage=..%2Fx",
  ]) {
    await expect(
      f.client.fetch(`/v1.44${path}`, {
        method: "POST",
        ...(path.includes("containers/create") && { body: JSON.stringify(container) }),
      }),
    ).rejects.toThrow();
  }
  for (const patch of [
    { Privileged: true },
    { Binds: ["x"] },
    { NetworkMode: "host" },
    { CapAdd: ["ALL"] },
    { Runtime: "custom" },
    { Mounts: [{ Type: "bind", Source: "cap-data", Target: "/workspace" }] },
  ]) {
    await expect(
      f.client.fetch("/v1.44/containers/create?name=cap-a", {
        method: "POST",
        body: JSON.stringify({ ...container, HostConfig: { ...container.HostConfig, ...patch } }),
      }),
    ).rejects.toThrow();
  }
  expect(f.direct).toHaveBeenCalledTimes(before);
});

it("rejects redirects, malformed responses, reflected identity and unexpected upgrade framing", async () => {
  const f = await fake();
  for (const [status, content] of [
    [302, "{}"],
    [200, "not-json"],
    [200, '{"Version":"device-id"}'],
    [200, '{"Version":"supervisor-id"}'],
    [204, ""],
    [200, '{"Version":false}'],
  ] as const) {
    f.state.business = (_req, res) => {
      res.statusCode = status;
      res.end(content);
    };
    await expect(f.client.fetch(version)).rejects.toMatchObject({ name: "NetDeniedError" });
  }
  f.state.upgrade = "tcp\r\nContent-Length: 1";
  await expect(f.client.upgrade(start, { body })).rejects.toThrow();
});

it("cancels a pending probe before sending any business content", async () => {
  const f = await fake();
  const probing = new Promise<void>((resolve) => {
    f.state.onInfo = resolve;
  });
  const opening = f.client.upgrade(start, { body });
  await probing;
  f.grant.abort();
  await expect(opening).rejects.toThrow();
  expect(f.requests).toEqual(["/_ping", "/info"]);
});

it.each(["stable", "expired", "moving"])(
  "requires a live manifest and lease when the epoch is %s",
  async (mode) => {
    const f = await fake();
    const key = "permissions.net.deviceengine:docker";
    const alias = "permissions.net.privateendpoints:docker";
    let surface: GrantSurface = {
      generation: 1,
      keys: [alias, key],
      disabledKeys: [],
      retiredKeys: [],
      realms: {},
      retiredForcing: {},
      state: "approved",
    };
    let epoch: string | undefined = "1";
    let reads = 0;
    let changeDuringRead = false;
    const leases = new RevisionLeases({
      epochs: { start() {}, fresh: () => epoch, ensureFresh: async () => epoch },
      read: async (shas) => {
        if (changeDuringRead) {
          reads++;
          if (mode === "expired") epoch = undefined;
          if (mode === "moving") epoch = String(Number(epoch) + 1);
        }
        return new Map(shas.map((sha) => [sha, leaseStateOf(surface)]));
      },
      onUnload() {},
      onRestored() {},
    });
    const db = createDb("postgres://unused@127.0.0.1:1/unused", 1);
    const deps = {
      db,
      leases,
      net: {
        config: { get: () => f.cfg },
        seams: { fakeEngine: { direct: f.direct, isolationId: f.isolationId } },
      },
      locks: { lease: async () => false },
      log: { warn: f.warn },
      runWorkers: false,
    } as unknown as KernelDeps;
    const purpose = { zh: "运行命令", en: "Run commands" };
    const open = (declared: boolean) =>
      createExtensionContext(
        deps,
        defineExtension({
          name: "device-docker",
          version: "1.0.0",
          sdk: "^0.1.0-rc.0",
          provides: [],
          setup() {},
          permissions: {
            net: {
              privateEndpoints: [{ alias: "docker", purpose }],
              ...(declared && { deviceEngine: [{ name: "docker", purpose }] }),
            },
          },
        }),
        {},
        undefined,
        { db, sha256: (declared ? "b" : "a").repeat(64), inProcess: true },
      );
    const undeclared = open(false);
    const declared = open(true);
    try {
      await expect(undeclared.net.deviceEngine?.("docker").fetch(version)).rejects.toThrow();
      expect(f.direct).not.toHaveBeenCalled();
      const client = declared.net.deviceEngine?.("docker");
      if (!client) throw new Error("missing client");
      if (mode !== "stable") {
        // Complete both startup reads before invalidating only the operation's epoch.
        await leases.fence("device-docker");
        changeDuringRead = true;
        epoch = "2";
        await expect(client.fetch(version)).rejects.toThrow();
        expect(reads).toBe(mode === "moving" ? 3 : 1);
        expect(f.direct).not.toHaveBeenCalled();
        return;
      }
      const answer = await client.upgrade(start, { body });
      surface = { ...surface, state: "partially_revoked", disabledKeys: [key] };
      await leases.fence("device-docker");
      expect((await answer.socket?.closed)?.code).toBe(1008);
      await expect(client.fetch(version)).rejects.toThrow();
      expect(f.direct).toHaveBeenCalledTimes(1);
    } finally {
      await undeclared.close();
      await declared.close();
      await db.destroy();
    }
  },
);

it("projects inspect results and never returns daemon headers or unrelated config", async () => {
  const f = await fake();
  f.state.business = (_req, res) => {
    res.setHeader("x-internal", "device-id");
    res.end(
      JSON.stringify({
        State: { Running: true },
        Config: { Labels: {}, Env: ["SECRET=value"] },
        Mounts: [{ Source: "/private" }],
      }),
    );
  };
  const response = await f.client.fetch("/v1.44/containers/cap-a/json");
  expect(response.headers.get("x-internal")).toBeNull();
  expect(await response.json()).toEqual({ State: { Running: true }, Config: { Labels: {} } });
});

it("ends an idle probe at its own deadline without issuing the operation", async () => {
  const f = await fake();
  const probing = new Promise<void>((resolve) => {
    f.state.onInfo = resolve;
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const call = f.client.fetch(version);
    await probing;
    vi.advanceTimersByTime(ENGINE_DEADLINES_MS.identity);
    await expect(call).rejects.toThrow();
    expect(f.requests).toEqual(["/_ping", "/info"]);
  } finally {
    vi.useRealTimers();
  }
});

it("admits exactly the two rc.41 bridge profiles before any network I/O", async () => {
  const f = await fake();
  const base = { Name: "cap-net", Driver: "bridge", Labels: {} };
  const shared = { ...base, Options: { "com.docker.network.bridge.enable_icc": "false" } };
  const internal = {
    ...base,
    Internal: true,
    EnableIPv6: false,
    Options: { "com.docker.network.bridge.inhibit_ipv4": "true" },
  };
  const create = (value: unknown) =>
    f.client.fetch("/v1.44/networks/create", { method: "POST", body: JSON.stringify(value) });
  f.state.business = (_req, res) => res.end(JSON.stringify({ Id: id }));
  for (const allowed of [shared, internal])
    expect(await (await create(allowed)).json()).toEqual({ Id: id });
  for (const bad of [
    { ...shared, Internal: true },
    { ...shared, EnableIPv6: false },
    { ...shared, Options: internal.Options },
    { ...internal, Internal: false },
    { ...internal, EnableIPv6: true },
    { ...internal, EnableIPv6: undefined },
    { ...internal, Options: shared.Options },
    { ...internal, Options: { ...internal.Options, ...shared.Options } },
  ])
    await expect(create(bad)).rejects.toThrow();
  expect(f.direct).toHaveBeenCalledTimes(2);
});

it("only projects the volume size or network gateway setting from driver options", async () => {
  const f = await fake();
  const inhibit = "com.docker.network.bridge.inhibit_ipv4";
  f.state.business = (_req, res) =>
    res.end(
      JSON.stringify({
        Name: "cap-one",
        Options: {
          size: "32M",
          [inhibit]: "true",
          device: "/host/path",
          o: "sensitive",
          password: "secret",
        },
      }),
    );
  for (const [path, options] of [
    ["volumes", { size: "32M" }],
    ["networks", { [inhibit]: "true" }],
  ] as const) {
    const res = await f.client.fetch(`/v1.44/${path}/cap-one`);
    expect(await res.json()).toEqual({ Name: "cap-one", Options: options });
  }
});

it("returns a bodyless 304 only for already started or stopped containers", async () => {
  const f = await fake();
  f.state.business = (_req, res) => {
    res.statusCode = 304;
    res.end();
  };
  for (const action of ["start", "stop?t=5"]) {
    const res = await f.client.fetch(`/v1.44/containers/cap-one/${action}`, { method: "POST" });
    expect(res.status).toBe(304);
    expect(res.body).toBeNull();
  }
  await expect(
    f.client.fetch("/v1.44/containers/cap-one/restart?t=0", { method: "POST" }),
  ).rejects.toThrow();
});

it("gives slow pulls and delayed readers independent budgets while keeping both revocable", async () => {
  const f = await fake();
  const pull = () =>
    f.client.fetch("/v1.44/images/create?fromImage=registry.test%2Fteam%2Fimage%3Av1", {
      method: "POST",
    });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const pending = () =>
      new Promise<ServerResponse>((resolve) => {
        f.state.business = (_req, res) => {
          res.write('{"status":"pulling"}\n');
          resolve(res);
        };
      });
    const first = pending();
    const call = pull();
    const upstream = await first;
    vi.advanceTimersByTime(120_000);
    upstream.end('{"status":"done"}\n');
    const res = await call;
    vi.advanceTimersByTime(20_000);
    expect(await res.text()).toContain("done");
    const second = pending();
    const revoked = pull();
    await second;
    f.grant.abort();
    await expect(revoked).rejects.toThrow();
  } finally {
    vi.useRealTimers();
  }
});

it("bounds a stalled upgrade separately from the identity probes", async () => {
  const f = await fake();
  const handshake = new Promise<void>((resolve) => {
    f.state.onUpgrade = resolve;
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    f.cfg.net.upgrades.handshakeTimeoutMs = 1500;
    const opening = f.client.upgrade(start, { body });
    await handshake;
    vi.advanceTimersByTime(f.cfg.net.upgrades.handshakeTimeoutMs);
    await expect(opening).rejects.toThrow();
  } finally {
    vi.useRealTimers();
  }
});

it("bounds normal requests, pull completion and unconsumed bodies independently", async () => {
  const f = await fake();
  f.cfg.net.upgrades.handshakeTimeoutMs = 1000;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const ready = await f.client.fetch(version);
    vi.advanceTimersByTime(ENGINE_DEADLINES_MS.unread);
    await expect(ready.text()).rejects.toThrow();
    for (const pull of [false, true]) {
      const requested = new Promise<void>((resolve) => {
        f.state.business = () => resolve();
      });
      const call = pull
        ? f.client.fetch("/v1.44/images/create?fromImage=example", { method: "POST" })
        : f.client.fetch(version);
      await requested;
      vi.advanceTimersByTime(pull ? ENGINE_DEADLINES_MS.imagePull : ENGINE_DEADLINES_MS.operation);
      await expect(call).rejects.toThrow();
    }
  } finally {
    vi.useRealTimers();
  }
});
