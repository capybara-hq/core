import { describe, expect, it, vi } from "vitest";
import { readBootstrapManifest } from "../../src/extensions/bootstrap-manifest.js";
import { fullAccessKey } from "../../src/extensions/execution-realm.js";
import { ExtensionInstance } from "../../src/extensions/instance.js";
import type { DeviceCall } from "../../src/extensions/isolated/codecs/device-provider.js";
import {
  parseDeviceCall,
  parseDeviceDescriptor,
} from "../../src/extensions/isolated/codecs/device-provider.js";
import {
  type DockerRowDeps,
  deviceEngineRows,
  dockerRow,
  dockerWork,
  takeDockerRow,
  withDockerRow,
} from "../../src/extensions/isolated/device-docker-host.js";
import {
  type CloudEngine,
  type DeviceCredentialStore,
  resolveCloudCredentials,
} from "../../src/extensions/isolated/device-provider-credentials.js";
import { reviewedDockerConfig } from "../../src/extensions/isolated/docker-config.js";
import { deviceProviderRoles, isolatedRevision } from "../../src/extensions/isolated/revision.js";
import { ExtensionRegistry } from "../../src/extensions/registry.js";
import { leaseStateOf } from "../../src/extensions/revocation-leases.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { WORKER_AUTHORITY } from "../../src/sandbox/device-call-authority.js";
import { dockerProfile, validateAllocation } from "../../src/sandbox/docker-allocations.js";
import { DockerDispatch } from "../../src/sandbox/docker-dispatch.js";
import { dockerResources, retainDockerResources } from "../../src/sandbox/docker-resources.js";
import * as releasePolicy from "../../src/sandbox/docker-service-release.js";
import type { DeviceCallScope } from "../../src/sandbox/isolated-device-seam.js";
import type { BoundDeviceCall } from "../../src/sandbox/provider-dispatch.js";
import {
  DOCKER_TRANSPORT_DECLARATIONS,
  DOCKER_TRANSPORT_METHODS,
} from "../../src/sandbox/provider-transports/docker.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { SandboxService } from "../../src/sandbox/sandbox.service.js";

const image = `registry.invalid:5000/team/sandbox@sha256:${"a".repeat(64)}`;
describe("reviewed Docker deployment config", () => {
  it.each([
    { network: "capybara" },
    { network: "cap-device-abc" },
    { network: `cap-${"a".repeat(64)}` },
    { sandboxImage: "x".repeat(300) + image },
    { sandboxImage: image.replace("@", ":tag@") },
    { sandboxImage: "repo:latest" },
    { deniedCidrs: ["999.2.1.1/24"] },
    { deniedCidrs: ["::/129"] },
    { runtime: "runc" },
    { volumeDriver: "invalid driver" },
    { endpoint: "http://other" },
  ])("rejects %j under isolation", (config) => {
    expect(() => reviewedDockerConfig(config, "isolated")).toThrow("Docker config");
  });
  it.each(["device-only", "isolated"] as const)(
    "matches P2 driver and CIDR bounds in %s",
    (placement) => {
      const deniedCidrs = Array(64).fill("10.0.0.0/8");
      expect(reviewedDockerConfig({ deniedCidrs, volumeDriver: "local" }, placement)).toEqual(
        reviewedDockerConfig({ deniedCidrs }, placement),
      );
      expect(() =>
        reviewedDockerConfig({ deniedCidrs: [...deniedCidrs, "::/0"] }, placement),
      ).toThrow("Docker config");
      expect(reviewedDockerConfig({ volumeDriver: "vendor:1" }, placement).volumeDriver).toBe(
        "vendor:1",
      );
    },
  );
  it("defaults to runsc and permits explicit runc only for device-only", () => {
    expect(reviewedDockerConfig({}, "isolated")).toMatchObject({
      runtime: "runsc",
      network: "cap-sandbox",
      deniedCidrs: [],
    });
    expect(
      reviewedDockerConfig(
        { runtime: "runc", sandboxImage: image, deniedCidrs: ["10.0.0.0/8", "::/0"] },
        "device-only",
      ).runtime,
    ).toBe("runc");
  });
});
const deviceId = "0b7e9a52-3c41-4d8e-9f10-7a2b3c4d5e6f";
const fs = `cap-device-${deviceId}`;
const identity = {
  orgId: "org",
  provider: "device-docker",
  deviceId,
  allocationId: "instance",
  resourceId: "container",
  engineId: "e",
  deploymentId: "d",
  generation: "gen",
  fence: "9",
};
function credentialFixture(
  method: "destroyFileSystem" | "destroyFileSystemByName",
  changes: object = {},
) {
  const row = {
    org_id: "org",
    provider: identity.provider,
    device_id: deviceId,
    allocation_id: "workspace",
    resource_role: "workspace",
    engine_resource_id: fs,
    state: "bound",
    instance_generation: "gen",
    engine_id: "e",
    deployment_id: "d",
    fence: "9",
    cleanup_credential_ref: null,
    ...changes,
  };
  const q = { selectAll: () => q, where: () => q, executeTakeFirst: async () => row };
  const store = {
    db: { selectFrom: () => q },
    describe: vi.fn(async () => ({
      orgId: "org",
      deviceId,
      allocationId: "workspace",
      provider: identity.provider,
      engineId: "e",
      deploymentId: "d",
      version: null,
      namespace: "kernel",
      name: identity.provider,
      origin: "http://engine.invalid",
    })),
    open: vi.fn(),
  } as unknown as DeviceCredentialStore;
  const bound = {
    ...identity,
    method,
    generation: "workspace",
    instanceId: fs,
    check: async () => {},
  } as unknown as BoundDeviceCall;
  const engine = {
    kind: identity.provider,
    profile: { identity, fileSystem: { allocationId: "workspace" } },
    route: { origin: "http://engine.invalid", engineId: "e", deploymentId: "d" },
    work: { method, name: fs },
  } as unknown as CloudEngine;
  return {
    store,
    run: () => withOrgScope("org", () => resolveCloudCredentials(bound, engine, store)),
  };
}
describe.each(["destroyFileSystem", "destroyFileSystemByName"] as const)(
  "%s credentials",
  (method) => {
    it("uses the named workspace without opening a registry credential", async () => {
      const { store, run } = credentialFixture(method);
      await expect(run()).resolves.toMatchObject({ kind: "device-docker" });
      expect(store.open).not.toHaveBeenCalled();
    });
    it.each([
      { resource_role: "instance" },
      { allocation_id: "instance" },
      { engine_resource_id: "container" },
      { state: "reserved" },
      { device_id: "other" },
      { engine_id: "other" },
      { fence: "10" },
      { cleanup_credential_ref: "rotated" },
    ])("refuses %j before opening", async (change) => {
      const { store, run } = credentialFixture(method, change);
      await expect(run()).rejects.toThrow();
      expect(store.open).not.toHaveBeenCalled();
    });
  },
);

const handle = { id: "container", networkFence: { token: 11 } };
const rules = { writeRoots: "instance", privateHosts: [], publicNetwork: "open" };
const stat = { method: "stat", args: { h: handle, path: "/workspace/a", rules } } as DeviceCall;
const bound = {
  ...identity,
  instanceId: "container",
  generation: "instance",
  method: "stat",
  signal: new AbortController().signal,
  check: async () => {},
} as unknown as BoundDeviceCall;
function rowFixture() {
  const close = vi.fn();
  const open = vi.fn(async () => ({
    route: { engineId: "e", deploymentId: "d" },
    runtime: "runsc",
    close,
  }));
  const deps = {
    open,
    bind: vi.fn(),
    profile: {
      identity,
      fileSystem: { allocationId: "workspace" },
      image,
      egressImage: image,
      runtime: "runsc",
      egress: { network: "cap-private", deniedCidrs: [], refuseOpenNetwork: false },
    },
    config: { network: "cap-private" },
    live: [],
  } as unknown as DockerRowDeps;
  return { deps, open, close };
}
describe("Docker row", () => {
  it("allows worker and API dispatch only while the exact Docker binding is available", async () => {
    const { deps } = rowFixture();
    const roles = (call: BoundDeviceCall) => deviceProviderRoles(call, undefined, false);
    await withDockerRow(bound, deps, async () => {
      expect(roles({ ...bound })).toEqual(["gateway"]);
      expect(roles(bound)).toEqual(["worker", "api", "gateway"]);
      expect(takeDockerRow(bound)).toBe(deps);
      expect(roles(bound)).toEqual(["gateway"]);
    });
    expect(roles(bound)).toEqual(["gateway"]);
  });
  it("opens paired with the allocation UUID and profile network", async () => {
    const { deps, open } = rowFixture();
    const result = await dockerRow(deps, bound, stat);
    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({
        placement: { kind: "isolated" },
        deviceId,
        egressNetwork: "cap-private",
      }),
    );
    expect(result.engine.work).toEqual({
      method: "stat",
      path: "/workspace/a",
      publicNetwork: "open",
      networkFence: "11",
    });
  });
  it.each([
    { deviceId: "other" },
    { provider: "device-local" },
    { orgId: "other" },
    { generation: "other" },
    { instanceId: "other" },
    { method: "exec" },
  ])("refuses mismatched %j before dial", async (change) => {
    const { deps, open } = rowFixture();
    await expect(
      dockerRow(deps, { ...bound, ...change } as BoundDeviceCall, stat),
    ).rejects.toThrow();
    expect(open).not.toHaveBeenCalled();
  });
  it("rejects unreviewed profile changes before dial", async () => {
    const { deps, open } = rowFixture();
    await expect(
      dockerRow({ ...deps, config: { network: "cap-other" } }, bound, stat),
    ).rejects.toThrow();
    expect(open).not.toHaveBeenCalled();
  });
  it("checks live host grant before device-only dial and closes on mismatch", async () => {
    const { deps, open, close } = rowFixture();
    await expect(dockerRow(deps, bound, stat, async () => false)).rejects.toThrow();
    expect(open).not.toHaveBeenCalled();
    open.mockResolvedValueOnce({
      route: { engineId: "other", deploymentId: "d" },
      runtime: "runsc",
      close,
    });
    await expect(dockerRow(deps, bound, stat, async () => true)).rejects.toThrow();
    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({ placement: expect.objectContaining({ kind: "device-only" }) }),
    );
    expect(close).toHaveBeenCalledOnce();
  });
  it("requires explicit preparation for skills and denies a file-selected root verb", async () => {
    const write = {
      method: "writeFile",
      args: { h: handle, rules, bytes: new Uint8Array(), path: "/skills/demo/a", skillsSync: true },
    } as unknown as DeviceCall;
    const { deps } = rowFixture();
    const owner = { ...bound, method: "writeFile" as const };
    expect(dockerWork(write, [])).not.toHaveProperty("skillsSync");
    const ordinary = await dockerRow(deps, owner, write);
    expect(ordinary.engine).not.toHaveProperty("skillsSync");
    expect(ordinary.engine.work).not.toHaveProperty("skillsSync");
    ordinary.close();
    const prepared = await dockerRow({ ...deps, skillsSync: true }, owner, write);
    expect(prepared.engine.work).not.toHaveProperty("skillsSync");
    expect(prepared.engine).toHaveProperty("skillsSync", true);
    prepared.close();
  });
});

it("requires an actual live host.no-isolation reason on the current server grant", () => {
  const grant = {
    keys: [fullAccessKey("server")],
    disabledKeys: [],
    retiredKeys: [],
    realms: { server: ["host.no-isolation", "other"] },
    retiredForcing: {},
    state: "approved" as const,
    generation: 1,
  };
  expect(leaseStateOf(grant).hostNoIsolation).toBe(true);
  for (const delta of [
    { retiredForcing: { server: ["host.no-isolation"] } },
    { state: "retired" as const },
    { state: "revoked" as const },
    { disabledKeys: grant.keys },
    { realms: { server: ["other"] } },
  ])
    expect(leaseStateOf({ ...grant, ...delta }).hostNoIsolation).toBeFalsy();
});
it.each(["list", "scan"])("permits Docker %s under its branded non-owner descriptor", (method) => {
  const descriptor = parseDeviceDescriptor("device-docker", {
    declarations: DOCKER_TRANSPORT_DECLARATIONS,
    methods: [...DOCKER_TRANSPORT_METHODS],
  });
  const args =
    method === "list"
      ? { h: handle, path: "/workspace", limit: 10 }
      : { h: handle, base: "/workspace" };
  expect(parseDeviceCall({ method, args }, { descriptor })).toMatchObject({ method });
});
it("limits Kubernetes to brokered methods and rejects wider declarations", () => {
  const descriptor = parseDeviceDescriptor("device-kubernetes", {
    declarations: DOCKER_TRANSPORT_DECLARATIONS,
    methods: [...DOCKER_TRANSPORT_METHODS],
  });
  expect(descriptor.methods).not.toContain("openStream");
  expect(descriptor.methods).not.toContain("ensureService");
  expect(
    parseDeviceCall(
      { method: "list", args: { h: handle, path: "/workspace", limit: 10 } },
      { descriptor },
    ),
  ).toMatchObject({ method: "list" });
  expect(() =>
    parseDeviceDescriptor("device-kubernetes", {
      declarations: { ...DOCKER_TRANSPORT_DECLARATIONS, privateHosts: true },
      methods: [...DOCKER_TRANSPORT_METHODS],
    }),
  ).toThrow();
});
it("never falls through to the local gateway for a missing Docker row or a foreign provider", async () => {
  const local = vi.fn();
  for (const provider of ["device-docker", "device-kubernetes", "device-e2b", "other", "toString"])
    await expect(
      deviceEngineRows({ ...bound, provider }, stat, undefined, local),
    ).rejects.toThrow();
  expect(local).not.toHaveBeenCalled();
});

function facade(replace = false, version = "1") {
  const work = vi.fn(async () => ({ size: 0, isDir: false }));
  const impl = Object.fromEntries([...DOCKER_TRANSPORT_METHODS].map((m) => [m, work]));
  impl.declarations = DOCKER_TRANSPORT_DECLARATIONS as never;
  const grant = vi.fn(async () => true);
  const instance = {
    signal: new AbortController().signal,
    isolated: false,
    revisionKey: "rev",
    config: {},
    confirmDockerProvider: grant,
  };
  const registry = new ExtensionRegistry();
  const activate = () =>
    registry.activate({
      ...instance,
      name: "device-docker",
      version,
      provided: new Map([["device-provider@2", impl]]),
      inflight: {
        keyed: () => ({ run: (s: AbortSignal, fn: (s: AbortSignal) => unknown) => fn(s) }),
      },
    } as unknown as ExtensionInstance);
  activate();
  if (replace) {
    const list = registry.list.bind(registry);
    vi.spyOn(registry, "list").mockImplementation((name) => {
      const entries = list(name);
      activate();
      return entries;
    });
  }
  const prepare = vi.fn(async () => {
    throw new Error("captured host invocation");
  });
  const settings = { extensionHost: { isolation: undefined as unknown }, sandbox: {} };
  const dispatch = new DockerDispatch(
    registry,
    { get: () => settings } as never,
    { prepare } as never,
  );
  const providers = new DeviceProviders(registry, dispatch);
  const entry = providers.forDevice("device-docker");
  if (!entry) throw new Error("missing provider");
  const scope = {
    deviceId,
    authority: WORKER_AUTHORITY,
    lease: {
      deviceId,
      signal: new AbortController().signal,
      token: "held",
      kind: "shared",
      renew: async () => true,
    },
  } as unknown as DeviceCallScope;
  const invoke = (s?: DeviceCallScope) =>
    withOrgScope("org", () =>
      (s ? providers.bound(entry, s) : entry).impl.stat(
        handle,
        { path: "/workspace/a", rules: rules as never },
        new AbortController().signal,
      ),
    );
  const report = () => entry.impl.report({ deviceId } as never, new AbortController().signal);
  return { settings, prepare, work, scope, grant, invoke, report, activate, providers, entry };
}
it("never dispatches a Docker work method on an unbound plugin", async () => {
  const t = facade();
  await expect(t.invoke()).rejects.toThrow();
  expect(t.work).not.toHaveBeenCalled();
});
it("enters the host under the lease without calling the plugin", async () => {
  const t = facade();
  await expect(t.invoke(t.scope)).rejects.toThrow("captured host invocation");
  expect(t.grant).toHaveBeenCalled();
  expect(t.work).not.toHaveBeenCalled();
});
it.each(["grant", "lease", "supervisor", "authority"] as const)(
  "refuses lost %s before preparing a Docker route",
  async (reason) => {
    const t = facade();
    if (reason === "grant") t.grant.mockResolvedValue(false);
    if (reason === "lease") Object.assign(t.scope.lease, { renew: async () => false });
    if (reason === "supervisor") t.settings.extensionHost.isolation = {};
    if (reason === "authority") Object.assign(t.scope, { authority: undefined });
    await expect(t.invoke(t.scope)).rejects.toThrow(
      reason === "supervisor" ? "isolation_unavailable" : undefined,
    );
    expect(t.prepare).not.toHaveBeenCalled();
    expect(t.work).not.toHaveBeenCalled();
  },
);

const row = {
  org_id: "org",
  device_id: deviceId,
  provider: "device-docker",
  engine_id: "e",
  deployment_id: "d",
  allocation_id: "instance",
  instance_generation: "gen",
  fence: "9",
  resource_role: "instance",
  state: "bound",
  engine_resource_id: "container",
  parent_fs_allocation_id: "workspace",
  credential_origin: "keyless",
  cleanup_credential_ref: null,
};
it("builds a pinned profile with the instance allocation and its own filesystem", () => {
  const p = dockerProfile(
    row as never,
    { cpu: 2, memoryMb: 256, diskMb: 400 },
    reviewedDockerConfig({}, "isolated"),
  );
  expect(p).toMatchObject({
    identity: { deviceId, allocationId: "instance", generation: "gen", resourceId: "container" },
    fileSystem: { allocationId: "workspace" },
    nanoCpus: 2000000000,
    memory: 268435456,
    diskMb: 400,
  });
});
it.each([
  { device_id: "alien" },
  { org_id: "alien" },
  { provider: "other" },
  { resource_role: "workspace" },
  { state: "retired" },
  { credential_origin: "platform" },
  { cleanup_credential_ref: "foreign" },
  { engine_resource_id: "other" },
  { parent_fs_allocation_id: null },
])("refuses foreign or incomplete work allocation %j", (change) => {
  expect(() => validateAllocation({ ...row, ...change } as never, bound, stat)).toThrow(
    "Docker allocation",
  );
});
it("accepts the active keyless instance", () => {
  expect(() => validateAllocation(row as never, bound, stat)).not.toThrow();
});

it("allows an explicit keyless Docker create to pull public images anonymously", async () => {
  const fixture = credentialFixture("destroyFileSystem", {
    ...row,
    state: "reserved",
    engine_resource_id: null,
  });
  vi.mocked(fixture.store.describe).mockResolvedValue({
    orgId: "org",
    deviceId,
    allocationId: "instance",
    provider: identity.provider,
    engineId: "e",
    deploymentId: "d",
    version: null,
    namespace: "kernel",
    name: identity.provider,
    origin: "http://engine.invalid",
  });
  const engine = {
    kind: "device-docker",
    profile: {
      identity: { ...identity, resourceId: "" },
      fileSystem: { allocationId: "workspace" },
    },
    route: { origin: "http://engine.invalid", engineId: "e", deploymentId: "d" },
    work: { method: "create", publicNetwork: "open" },
  } as unknown as CloudEngine;
  const resolved = await withOrgScope("org", () =>
    resolveCloudCredentials({ ...bound, method: "create" }, engine, fixture.store),
  );
  expect(resolved.kind === "device-docker" && resolved.secret()).toBe("e30=");
  expect(fixture.store.open).not.toHaveBeenCalled();
});

const original = { cpu: 2, memoryMb: 512, diskMb: 2048 };
it.each([
  null,
  undefined,
  {},
  { ...original, cpu: 1.5 },
  { ...original, cpu: 65 },
  { ...original, memoryMb: 0 },
  { ...original, memoryMb: 262145 },
  { ...original, diskMb: 2 ** 31 },
  { ...original, diskMb: 0 },
  { ...original, cpu: "1" },
])("fails closed for persisted resources %j", (docker) => {
  expect(() => dockerResources({ docker }, { maxCpu: 64, maxMemoryMb: 262144 })).toThrow(
    "Docker resource",
  );
});
it("retains only the original Docker resources across policy publication", () => {
  const next = retainDockerResources(
    "device-docker",
    { docker: original },
    JSON.stringify({ networkGeneration: 19 }),
  );
  expect(JSON.parse(next ?? "null")).toEqual({ networkGeneration: 19, docker: original });
  expect(retainDockerResources("device-local", {}, null)).toBeNull();
});

it("clears the pending network publication on quarantine without losing Docker dimensions", async () => {
  const fenced = vi.fn(async (..._args: unknown[]) => {});
  const service = Object.assign(Object.create(SandboxService.prototype), {
    fenced,
    assertNetworkProvider: () => {},
  });
  await service.quarantine(
    {
      device_id: deviceId,
      provider: "device-docker",
      instance_limits: { pending: {}, docker: original },
    },
    {
      plugin: "device-docker",
      impl: { declarations: DOCKER_TRANSPORT_DECLARATIONS, suspend: async () => {} },
    },
    { signal: new AbortController().signal, renew: async () => true },
    { gen: 3 },
    handle,
  );
  expect(fenced.mock.lastCall?.[3]).toMatchObject({
    status: "suspended",
    instance_limits: JSON.stringify({ docker: original }),
  });
});

it("checks the live host grant before calling report", async () => {
  const t = facade();
  await t.report();
  expect(t.work).toHaveBeenCalledTimes(1);
  t.grant.mockResolvedValue(false);
  await expect(t.report()).rejects.toThrow();
  expect(t.work).toHaveBeenCalledTimes(1);
});
it("rejects a provider replaced between listing and binding even with the same revision key", async () => {
  const t = facade(true);
  await expect(t.invoke(t.scope)).rejects.toThrow("Docker device authority");
  expect(t.prepare).not.toHaveBeenCalled();
  await expect(t.report()).rejects.toThrow();
  expect(t.work).not.toHaveBeenCalled();
});
it("rechecks the instance after awaiting permission confirmation", async () => {
  const t = facade();
  t.grant.mockImplementation(async () => {
    t.activate();
    return true;
  });
  await expect(t.report()).rejects.toThrow();
  expect(t.work).not.toHaveBeenCalled();
});
it.each([
  [false, false, true, false],
  [false, true, true, true],
  [true, false, true, true],
  [true, false, false, false],
  [false, true, false, false],
])(
  "checks placement isolated=%s host=%s serving=%s",
  async (isolated, hostNoIsolation, serving, ok) => {
    const key = "provides:device-provider@2";
    const lease = {
      confirm: vi.fn(async () => true),
      current: () => ({
        status: "approved",
        serving: new Set(serving ? [key] : []),
        hostNoIsolation,
      }),
    };
    expect(
      await ExtensionInstance.prototype.confirmDockerProvider.call({
        name: "device-docker",
        signal: new AbortController().signal,
        permissionLease: lease,
        isolated,
      } as unknown as ExtensionInstance),
    ).toBe(ok);
    expect(lease.confirm).toHaveBeenCalledWith(key);
  },
);
it("keeps a third-party work implementation separate from both host rows", async () => {
  const registry = new ExtensionRegistry();
  const report = vi.fn(async () => ({ state: "third-party" }));
  const impl = {
    ...Object.fromEntries([...DOCKER_TRANSPORT_METHODS].map((m) => [m, vi.fn()])),
    declarations: DOCKER_TRANSPORT_DECLARATIONS,
    report,
  };
  registry.activate({
    name: "third-party",
    version: "1",
    isolated: false,
    inflight: {
      keyed: () => ({ run: (s: AbortSignal, fn: (s: AbortSignal) => unknown) => fn(s) }),
    },
    provided: new Map([["device-provider@2", impl]]),
  } as unknown as ExtensionInstance);
  const docker = { facade: vi.fn() },
    e2b = { facade: vi.fn() };
  const providers = new DeviceProviders(registry, docker as never, e2b as never);
  const entry = providers.forDevice("third-party");
  if (!entry) throw Error("Missing third-party provider");
  await (entry.impl.report as unknown as typeof report)();
  expect(report).toHaveBeenCalledOnce();
  expect(docker.facade).not.toHaveBeenCalled();
  expect(e2b.facade).not.toHaveBeenCalled();
});

it("does not open a child for a reserved name without matching archive evidence", async () => {
  const manifest = {
    name: "device-docker",
    version: "1.0.0",
    permissions: {},
    config: { deployment: [], org: [] },
    requires: [],
    optional: [],
    provides: ["device-provider@2"],
  };
  const spawn = vi.fn(() => {
    throw Error("entered child preparation");
  });
  for (const devicePublisher of [
    undefined,
    { plugin: "device-e2b", version: "1.0.0", revision: "rev" },
    { plugin: "device-docker", version: "1.0.0", revision: "previous" },
  ]) {
    await expect(
      isolatedRevision({
        manifest,
        section: { entry: "./index.mjs", manifest },
        roles: ["worker"],
        broker: { plugin: manifest.name },
        revision: "rev",
        devicePublisher,
        get sandbox() {
          return spawn();
        },
      } as never),
    ).rejects.toThrow();
    expect(spawn).not.toHaveBeenCalled();
  }
});

it("refuses a renamed Docker provider before child setup", async () => {
  const manifest = {
    name: "renamed-docker",
    version: "1.0.0",
    permissions: {},
    config: { deployment: [], org: [] },
    requires: [],
    optional: [],
    provides: ["device-provider@2"],
  };
  await expect(
    isolatedRevision({
      manifest,
      section: { entry: "./index.mjs", manifest },
      roles: ["worker"],
      broker: { plugin: manifest.name },
      grant: {},
    } as never),
  ).rejects.toThrow(/trusted/);
});

it("requires a viewer binding before a Docker stream can prepare a route", async () => {
  const t = facade(false, "0.1.0-rc.46");
  const open = t.providers.bound(t.entry, t.scope).impl.openStream;
  if (!open) throw Error("Missing Docker stream method");
  await expect(
    withOrgScope("org", () => open(handle, { service: "demo.echo" }, new AbortController().signal)),
  ).rejects.toThrow();
  expect(t.prepare).not.toHaveBeenCalled();
});

it("pins the reviewed Docker service release in bootstrap", async () => {
  const release = (await readBootstrapManifest()).plugins.find((p) => p.name === "device-docker");
  expect(release).toMatchObject({ version: "0.1.0-rc.46" });
});

it("only exposes the five Docker service methods for the reviewed plugin and agent pair", () => {
  const reviewed = facade(false, "0.1.0-rc.46");
  const previous = facade(false, "0.1.0-rc.45");
  for (const key of [
    "serviceStatus",
    "ensureService",
    "stopService",
    "serviceRequest",
    "openStream",
  ] as const) {
    expect(reviewed.entry.impl[key]).toBeTypeOf("function");
    expect(previous.entry.impl[key]).toBeUndefined();
  }
  expect(releasePolicy.dockerServicesReleased("0.1.0-rc.46", "0".repeat(64))).toBe(false);
});

it("accepts only the Kubernetes allocation's exact bound pod and keyless engine", async () => {
  const provider = "device-kubernetes";
  const pod = "511dd194-0b4e-4f4b-9cf2-3e3571953d48";
  const input = { ...row, provider, engine_resource_id: pod, kubernetes_incarnation: "verified" };
  const { validateKubernetesAllocation } = await import(
    "../../src/extensions/isolated/kubernetes-allocation.js"
  );
  const owner = { ...bound, provider, instanceId: pod };
  const call = { ...stat, args: { ...stat.args, h: { id: pod } } };
  expect(() => validateKubernetesAllocation(input as never, owner, call as never)).not.toThrow();
  for (const change of [
    { engine_resource_id: pod.toUpperCase() },
    { credential_origin: "org" },
    { provider: "device-docker" },
    { kubernetes_incarnation: null },
    { state: "reserved" },
    { parent_fs_allocation_id: null },
  ])
    expect(() =>
      validateKubernetesAllocation({ ...input, ...change } as never, owner, call as never),
    ).toThrow();
});

it("reads only reviewed Kubernetes image pins and preserves them through host wrappers", async () => {
  const { createHash } = await import("node:crypto");
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { reviewedKubernetesImages } = await import(
    "../../src/extensions/isolated/device-kubernetes-host.js"
  );
  const { markIsolatedPoint, inheritIsolatedPoint, kubernetesImagesOf } = await import(
    "../../src/extensions/isolated/cold-start.js"
  );
  const root = await mkdtemp(join(tmpdir(), "device-revision-"));
  const path = join(root, "images.json");
  const pins = { sandboxImage: image, egressImage: image, agentDigest: "f".repeat(64) };
  const files = new Map<string, string>();
  const review = async (value: unknown) => {
    const bytes = JSON.stringify(value);
    await writeFile(path, bytes);
    files.set("images.json", createHash("sha256").update(bytes).digest("hex"));
    return reviewedKubernetesImages({ root, files });
  };
  try {
    const point = markIsolatedPoint({}, "revision", await review(pins));
    const wrapper = {};
    inheritIsolatedPoint(point, wrapper);
    expect(kubernetesImagesOf(wrapper)).toEqual(pins);
    expect(kubernetesImagesOf({ ...wrapper })).toBeUndefined();
    await writeFile(path, JSON.stringify({ ...pins, agentDigest: "a".repeat(64) }));
    await expect(reviewedKubernetesImages({ root, files })).rejects.toThrow();
    for (const delta of [
      { sandboxImage: "registry.invalid/sandbox:latest" },
      { egressImage: "tag" },
      { agentDigest: "invalid" },
      { runtime: "runc" },
    ])
      await expect(review({ ...pins, ...delta })).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("redeems a Kubernetes row once on its own call and refuses effective config drift", async () => {
  const { takeKubernetesRow, withKubernetesRow } = await import(
    "../../src/extensions/isolated/device-kubernetes-host.js"
  );
  const { kubernetesDeployment } = await import("../../src/extensions/isolated/docker-config.js");
  const provider = "device-kubernetes";
  const owner = { ...bound, provider };
  const host = { deploymentId: "d" } as never;
  const deps = {
    config: kubernetesDeployment.parse({}),
    live: [],
    profile: {
      identity: { ...identity, provider, role: "instance" },
      runtime: "runsc",
      egress: { network: "cap-sandbox", deniedCidrs: [], refuseOpenNetwork: false },
    },
  } as never;
  const take = (config: unknown) => takeKubernetesRow(owner, stat, host, config);
  expect(() => take({})).toThrow();
  await withKubernetesRow(owner, deps, async () => {
    expect(deviceProviderRoles(owner, undefined, false)).toContain("worker");
    expect(() => takeKubernetesRow({ ...owner }, stat, host, {})).toThrow();
    expect(take({}).work).toMatchObject({ method: "stat", networkFence: "11" });
    expect(() => take({})).toThrow();
  });
  for (const config of [
    { runtime: "runsc" },
    { network: "cap-sandbox" },
    { endpoint: "cluster" },
    { refuseOpenNetwork: true },
  ])
    await withKubernetesRow(owner, deps, async () => {
      expect(() => take(config)).toThrow();
    });
});

it.each(["backgroundStatus", "backgroundTail"] as const)(
  "admits a scoped Kubernetes worker %s with the original pod and validated tag",
  async (method) => {
    const { KubernetesDispatch } = await import("../../src/sandbox/kubernetes-dispatch.js");
    const { markIsolatedPoint } = await import("../../src/extensions/isolated/cold-start.js");
    const impl = markIsolatedPoint(
      {
        ...Object.fromEntries([...DOCKER_TRANSPORT_METHODS].map((m) => [m, vi.fn()])),
        declarations: DOCKER_TRANSPORT_DECLARATIONS,
      },
      "rev",
      { sandboxImage: image, egressImage: image, agentDigest: "c".repeat(64) },
    );
    const { signal } = new AbortController();
    const current = {
      isolated: true,
      signal,
      config: {},
      confirmKubernetesProvider: async () => true,
    };
    const prepare = vi.fn(async () => {
      throw new Error("captured allocation");
    });
    const dispatch = new KubernetesDispatch(
      { servingDeviceInstance: () => current } as never,
      {} as never,
      { prepare } as never,
    );
    const bind = dispatch.facade({
      plugin: "device-kubernetes",
      impl,
      inflight: { run: (s: AbortSignal, run: (s: AbortSignal) => unknown) => run(s) },
    } as never);
    const scope = facade().scope;
    const h = { id: "01941f29-7c00-4000-8000-000000000008" };
    const tag = "01d1a949-e568-7000-8000-000000000007";
    const invoke = (s: DeviceCallScope, value = tag) =>
      withOrgScope("org", () =>
        bind(s)[method](h, { tag: value, fromByte: 0, maxBytes: 256 }, signal),
      );
    await expect(invoke({ ...scope, deviceId: "foreign" })).rejects.toThrow();
    await expect(invoke(scope, "invalid")).rejects.toThrow();
    await expect(invoke({ ...scope, authority: {} as never })).rejects.toThrow();
    expect(prepare).not.toHaveBeenCalled();
    await expect(invoke(scope)).rejects.toThrow("captured allocation");
    expect(prepare).toHaveBeenCalledWith(
      expect.objectContaining({ deviceId, principal: { kind: "worker" }, method }),
      expect.objectContaining({ method, args: expect.objectContaining({ h, tag }) }),
      {},
      expect.anything(),
      false,
    );
  },
);
