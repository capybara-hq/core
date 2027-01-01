import { EventEmitter, once } from "node:events";
import { chmod, lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { expect, it, vi } from "vitest";
import { createEngineProxy } from "../../kernel/src/extensions/isolated/engine-proxy.js";
import { EngineVaults } from "../../kernel/src/extensions/isolated/engine-vaults.js";
import { composeTopology, dockerFile } from "./fixtures/pairing-topology.js";

const roles = ["api", "worker", "gateway"];
const proxy = "extension-engine-proxy";
const guard = "extension-engine-guard";
const device = "sandbox-proxy";
/** The only holder of the Docker socket; sandbox-proxy reaches it through its Unix socket. */
const deviceGuard = "device-engine-guard";
const deviceVolumes = "device-engine-guard-volumes";
const guardSocket = "device-engine-guard-socket:/run/capybara-device-engine-guard";
const deviceKey = "device-engine-key:/var/lib/capybara-device-engine-key";
const probe = "device-engine-probe:/run/capybara-engine-probe";

const endpoint = "CAPYBARA_EXTENSION_CONFIG__DEVICE_DOCKER__ENDPOINT";
const engineUrl = "CAPYBARA_EXTENSION_HOST__ISOLATION__ENGINE_URL";
const env = {
  CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR: "/fake/isolation-socket",
  CAPYBARA_EXTENSION_ENGINE_STATE_DIRECTORY: "/fake/state",
};
const configured = Object.fromEntries(
  roles.map((role) => [
    role,
    { environment: { [engineUrl]: "http://extension-engine-proxy:2375" } },
  ]),
);
const layout = composeTopology(true, configured, env);
const base = composeTopology(false);

it.each(roles)("keeps %s on both private frontends only with the overlay", (role) => {
  const paired = composeTopology(true);
  expect(base.services[role]?.environment?.[endpoint]).toBe("tcp://sandbox-proxy:2375");
  expect(paired.services[role]?.environment?.[engineUrl]).toBeUndefined();
  expect(base.services[role]?.networks).toContain("sandbox");
  expect(base.services[role]?.networks).not.toContain("extension-engine");
  expect(paired.services[role]?.networks).toEqual([
    ...(base.services[role]?.networks ?? []),
    "extension-engine",
  ]);
});

it("limits each private network to its intended clients and listener", () => {
  for (const [network, members] of [
    ["sandbox", [...roles, device]],
    ["extension-engine", [...roles, proxy]],
    ["extension-engine-backend", [proxy, guard]],
  ] as const) {
    expect(layout.networks[network]).toEqual({ internal: true });
    expect(
      Object.keys(layout.services)
        .filter((name) => layout.services[name]?.networks?.includes(network))
        .sort(),
    ).toEqual([...members].sort());
  }
  expect(layout.services[proxy]?.networks).toEqual([
    "extension-engine",
    "extension-engine-backend",
  ]);
  const otherMounts = Object.entries(layout.services)
    .filter(
      ([name, service]) =>
        ![device, guard, deviceGuard, deviceVolumes, ...roles].includes(name) &&
        service.volumes?.length,
    )
    .map(([name, service]) => [name, service.volumes]);
  expect(Object.fromEntries(otherMounts)).toEqual({
    postgres: ["pgdata:/var/lib/postgresql/data"],
    "db-roles": ["./db-roles.sql:/db-roles.sql:ro"],
    valkey: ["valkeydata:/data"],
    seaweedfs: ["seaweedfsdata:/data"],
  });
  expect(base.services[proxy]).toBeUndefined();
  expect(base.services[guard]).toBeUndefined();
  for (const name of [device, deviceGuard, proxy, guard]) {
    expect(layout.services[name]?.ports).toBeUndefined();
    if (name === proxy || name === guard)
      expect(layout.services[name]?.profiles).toEqual(["extension-isolation"]);
  }
  // The device guard is on no network (network_mode: none in compose.yaml).
  expect(layout.services[deviceGuard]?.networks).toEqual([]);
});

it("traces both ACLs to their current exits without inferring socket affinity", () => {
  const sandbox = layout.services[device];
  expect(sandbox?.deploy?.replicas).toBe(1);
  expect(sandbox?.volumes).toEqual([guardSocket]);
  expect(sandbox?.networks).toEqual(["sandbox"]);
  // Paired mode: the device guard holds the Docker socket and serves the probe's peer check.
  expect(layout.services[deviceGuard]?.volumes).toEqual([
    "/var/run/docker.sock:/var/run/docker.sock",
    guardSocket,
    deviceKey,
    probe,
  ]);
  expect(layout.services[deviceVolumes]?.volumes).toEqual([guardSocket, deviceKey, probe]);
  expect(layout.services[proxy]?.environment?.EXTENSION_ENGINE_GUARD).toBe(
    "extension-engine-guard:2376",
  );
  expect(layout.services[proxy]?.volumes).toEqual([]);
  expect(layout.services[guard]?.networks).toEqual(["extension-engine-backend"]);
  expect(layout.services[guard]?.environment?.EXTENSION_ENGINE_SOCKET).toBe(
    "/run/extension-engine/engine.sock",
  );
  expect(layout.services[guard]?.volumes).toEqual([
    probe,
    {
      type: "volume",
      source: "device-engine-key",
      target: "/var/lib/capybara-device-engine-key",
      read_only: true,
    },
    {
      source: "/fake/isolation-socket",
      target: "/run/extension-engine",
      type: "bind",
      read_only: true,
      bind: { create_host_path: false },
    },
    {
      source: "/fake/state",
      target: "/fake/state",
      type: "bind",
      bind: { create_host_path: false },
    },
  ]);
  for (const role of roles) {
    expect(layout.services[role]?.environment?.[endpoint]).toBe("tcp://sandbox-proxy:2375");
    expect(layout.services[role]?.environment?.[engineUrl]).toBe(
      "http://extension-engine-proxy:2375",
    );
    expect(layout.services[role]?.volumes).toEqual([
      expect.objectContaining({ source: "/fake/state/stage", target: "/fake/state/stage" }),
    ]);
  }
});

it("adds a different mount target but replaces an existing one", () => {
  const { services } = composeTopology(
    true,
    {
      worker: { volumes: ["/fake/extra:/alternate"] },
      api: { volumes: ["/fake/replacement:/fake/state/stage"] },
      [deviceGuard]: { volumes: ["/fake/relay:/var/run/docker.sock"] },
    },
    env,
  );
  expect(services.api?.volumes).toEqual(["/fake/replacement:/fake/state/stage"]);
  expect(services.worker?.volumes).toEqual([
    ...(layout.services.worker?.volumes ?? []),
    "/fake/extra:/alternate",
  ]);
  expect(services[deviceGuard]?.volumes).toEqual([
    "/fake/relay:/var/run/docker.sock",
    guardSocket,
    deviceKey,
    probe,
  ]);
});

// Compare with the reviewed fixture, allowing only kernel replica count changes.
// This is a test oracle for drift, never installer evidence about an actual host.
const evidence = { complete: true, device: ["A"], isolation: ["B"] };
function closed(candidate: typeof layout, inventory?: typeof evidence) {
  if (
    !inventory?.complete ||
    inventory.device.length !== 1 ||
    inventory.isolation.length !== 1 ||
    !inventory.device[0] ||
    !inventory.isolation[0] ||
    inventory.device[0] === inventory.isolation[0]
  )
    return false;
  const copy = structuredClone(candidate);
  for (const role of roles) {
    const service = copy.services[role];
    if (!service) return false;
    if (service.scale !== undefined) {
      if (!Number.isSafeInteger(service.scale) || service.scale < 1) return false;
      delete service.scale;
    }
  }
  return isDeepStrictEqual(copy, layout);
}

const matchesFixture = (candidate: typeof layout) => closed(candidate, evidence);

it("allows multiple kernels but detects overrides on any one role", () => {
  const render = (patch: Parameters<typeof composeTopology>[1]) =>
    composeTopology(true, { ...configured, ...patch }, env);
  const scaled = Object.fromEntries(
    roles.map((role) => [role, { ...configured[role], scale: role === "worker" ? 3 : 2 }]),
  );
  expect(matchesFixture(render(scaled))).toBe(true);
  expect(matchesFixture(base)).toBe(false);
  expect(matchesFixture(composeTopology(true, {}, env))).toBe(false);
  for (const role of roles) {
    for (const environment of [{ [endpoint]: "tcp://other:2375" }, { [engineUrl]: "" }]) {
      expect(
        matchesFixture(
          render({ [role]: { environment: { ...configured[role]?.environment, ...environment } } }),
        ),
      ).toBe(false);
    }
  }
  for (const patch of [
    { web: { networks: ["extension-engine-backend"] } },
    { worker: { ...configured.worker, volumes: ["/fake/extra:/alternate"] } },
    { [deviceGuard]: { volumes: ["/fake/relay:/var/run/docker.sock"] } },
    { [device]: { volumes: ["/var/run/docker.sock:/var/run/docker.sock"] } },
    { [proxy]: { ports: ["2375:2375"] } },
    { [guard]: { scale: 2 } },
    { standby: { networks: ["sandbox"] } },
  ])
    expect(matchesFixture(render(patch))).toBe(false);
});

it("retains endpoint, scale and socket substitutions as distinct changes", () => {
  for (const override of [
    { CAPYBARA_DEVICE_DOCKER_ENDPOINT: "tcp://remote:2375" },
    { CAPYBARA_DEVICE_DOCKER_ENDPOINT: "" },
    { CAPYBARA_SANDBOX_PROXY_SCALE: "0" },
    { CAPYBARA_SANDBOX_PROXY_SCALE: "2" },
    { CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR: "/var/run" },
  ])
    expect(matchesFixture(composeTopology(true, configured, { ...env, ...override }))).toBe(false);
});

it("rejects an unproven or switching exit despite distinct first samples", () => {
  const hidden = { ...evidence, device: ["A", "B"] };
  const sample = (routes: typeof evidence) => [routes.device[0], routes.isolation[0]];
  expect(sample(hidden)).toEqual(["A", "B"]);
  expect(sample(hidden)).toEqual(sample(evidence));
  expect(closed(layout)).toBe(false);
  expect(closed(layout, { ...evidence, complete: false })).toBe(false);
  expect(closed(layout, evidence)).toBe(true);
  expect(closed(layout, hidden)).toBe(false);
  expect(closed(layout, { ...evidence, isolation: ["B", "A"] })).toBe(false);
  expect(closed(layout, { ...evidence, isolation: ["A"] })).toBe(false);
  expect(closed(layout, { ...evidence, device: ["A", "C"] })).toBe(false);
});

function acl(name: string) {
  const configs = layout.services[name]?.configs;
  expect(configs).toEqual([
    { source: `${name}-haproxy`, target: "/usr/local/etc/haproxy/haproxy.cfg" },
  ]);
  // Both proxies are read-only and mount their shipped config as a file.
  const file = name === proxy ? "extension-engine-proxy/haproxy.cfg" : "sandbox-proxy/haproxy.cfg";
  expect(layout.configs[`${name}-haproxy`]?.file).toBe(`./${file}`);
  const contents = dockerFile(file);
  if (!contents) throw new Error("Missing ACL");
  return contents
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
}

it("keeps info outside every sandbox allow path while the isolation ACL routes versioned info", () => {
  const sandbox = acl(device);
  const isolation = acl(proxy);
  expect(sandbox.filter((line) => line.startsWith("server "))).toEqual([
    "server guard /run/capybara-device-engine-guard/guard.sock maxconn 256",
  ]);
  expect(isolation.filter((line) => line.startsWith("server "))).toEqual([
    'server guard "$EXTENSION_ENGINE_GUARD"',
  ]);
  // Evaluate only the path part of each allow rule (the whole URL for the guard's own routes,
  // which take no query). Any unknown form needs review.
  function paths(lines: string[]) {
    const rules = lines.filter((line) => line.startsWith("http-request "));
    expect(rules.at(-1)).toBe("http-request deny deny_status 403");
    return rules
      .filter((line) => line.startsWith("http-request allow"))
      .map((rule) => {
        const name = /^http-request allow if \w+ (\w+)$/.exec(rule)?.[1];
        const definitions = lines.filter((line) => line.startsWith(`acl ${name} `));
        expect(definitions).toHaveLength(1);
        const pattern = / (?:path|url)_reg '?([^' ]+)'?$/.exec(definitions[0] ?? "")?.[1];
        if (!pattern) throw new Error(`Unsupported path rule ${rule}`);
        return new RegExp(pattern);
      });
  }
  const allowed = paths(sandbox);
  expect(allowed.some((re) => re.test("/v1.44/version"))).toBe(true);
  for (const path of ["/info", "/v1.44/info", "/v1.44/%69nfo", "/%69nfo", "/v1.44%2Finfo"]) {
    expect(
      allowed.some((re) => re.test(path)),
      path,
    ).toBe(false);
  }
  expect(isolation).toContain("http-request allow if read probe");
  expect(
    isolation.some(
      (line) =>
        line.startsWith("acl probe path_reg ") &&
        new RegExp(line.split(" ")[3] ?? "").test("/v1.44/info"),
    ),
  ).toBe(true);
});

const upstream = vi.hoisted(() => vi.fn());
vi.mock("node:http", () => ({
  request: upstream,
  createServer: (_options: unknown, handler: () => void) =>
    new EventEmitter().on("request", handler),
}));

it.each([200, 201, 206, 302, 403, 500])(
  "filters Engine info for upstream status %i",
  async (status) => {
    const visible = {
      OSType: "linux",
      CgroupDriver: "systemd",
      CgroupVersion: "2",
      SecurityOptions: ["seccomp"],
      CpuCfsQuota: true,
      CpuCfsPeriod: true,
      MemoryLimit: true,
      SwapLimit: true,
      PidsLimit: true,
    };
    const info = {
      ...visible,
      ID: "identity-canary",
      Name: "host-canary",
      MemTotal: 8 * 1024 ** 3,
      NCPU: 2,
    };
    using recovery = vi.spyOn(EngineVaults.prototype, "recover").mockResolvedValue(undefined);
    let infoStatus = 200;
    upstream.mockImplementation(({ path }, reply) => {
      const data = path === "/v1.44/info" ? info : [];
      return Object.assign(new EventEmitter(), {
        end: () =>
          reply(
            Object.assign([Buffer.from(JSON.stringify(data))], {
              statusCode: path === "/v1.44/info" ? infoStatus : 200,
            }),
          ),
      });
    });
    const dir = await mkdtemp("/tmp/cap-pairing-sock-");
    const socketDir = join(dir, "socket");
    await mkdir(socketDir, { mode: 0o750 });
    await chmod(socketDir, 0o750);
    const socket = join(socketDir, "engine.sock");
    const dummy = createNetServer().listen(socket);
    await once(dummy, "listening");
    await chmod(socket, 0o660);
    const socketStat = await lstat(socket);
    try {
      const server = await createEngineProxy({
        socket,
        socketGid: socketStat.gid,
        socketOwnerUid: socketStat.uid,
        stateDirectory: "/fake/state",
        image: `sha256:${"a".repeat(64)}`,
      });
      expect(recovery).toHaveBeenCalledOnce();
      infoStatus = status;
      let resolve!: (body?: Buffer) => void;
      const promise = new Promise<Buffer | undefined>((done) => {
        resolve = done;
      });
      const response = { writeHead: vi.fn().mockReturnThis(), end: resolve };
      server.emit(
        "request",
        {
          method: "GET",
          url: "/v1.44/info",
          headers: { "x-capybara-extension-owner": "b".repeat(64) },
        },
        response,
      );
      const body = await promise;
      expect(response.writeHead).toHaveBeenCalledWith(status, {
        "Content-Type": "application/json",
      });
      if (status === 200) expect(JSON.parse(body?.toString() ?? "")).toEqual(visible);
      else expect(body).toBeUndefined();
    } finally {
      await new Promise<void>((done) => dummy.close(() => done()));
      await rm(dir, { recursive: true, force: true });
    }
  },
);
