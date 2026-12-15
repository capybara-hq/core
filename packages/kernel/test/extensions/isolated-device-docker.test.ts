import { DEVICE_PROVIDER_EXTENSION_POINT } from "@capybara-hq/plugin-sdk";
import { expect, it, vi } from "vitest";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import type { BoundDeviceCall } from "../../src/sandbox/provider-dispatch.js";
import type { StopTarget } from "../../src/sandbox/provider-transports/contracts.js";
import {
  type DockerRoute,
  type DockerWork,
  dockerStopTransport,
  dockerTransport,
  retireDockerInstance,
} from "../../src/sandbox/provider-transports/docker.js";
import { capture } from "../fixtures/plugins/isolated-device-provider/capture.js";
import type expected from "../fixtures/plugins/isolated-device-provider/expected/docker.json";

const id = (n: number) => `01941f29-7c00-4000-8000-00000000000${n}`;
const tag = "01d1a949-e568-7000-8000-000000000007";
const identity = {
  orgId: "org",
  deviceId: "d7",
  generation: id(1),
  provider: "device-docker",
  deploymentId: "deployment",
  engineId: "engine",
  resourceId: "c7",
  allocationId: id(4),
  role: "instance",
  fence: "9",
};
const image = `registry.invalid/sandbox@sha256:${"a".repeat(64)}`;
const profile = {
  identity,
  image,
  memory: 536870912,
  nanoCpus: 1_000_000_000,
  diskMb: 1024,
  workspace: { name: "fs7", allocationId: id(2) },
  skills: { name: "skills7", allocationId: id(5) },
  services: { name: "services7", allocationId: id(6) },
  network: { name: "private7", allocationId: id(3), resourceId: "net7" },
};
const secrets = { registryAuth: "synthetic", secretEnv: "private value", secureInput: "private!" };
const proof = {
  engineId: "engine",
  deploymentId: "deployment",
  origin: "http://engine.invalid",
  pid: "private",
  uts: "private",
  cgroupns: "private",
  userns: "remapped",
  image,
  proxyRestricted: true,
  quota: true,
  supervisor: true,
} as const;
const exec = {
  method: "exec",
  tag,
  command: "printf ok",
  cwd: "/workspace",
  timeoutMs: 5000,
} as const;
const scoped = <T>(fn: () => T) => withOrgScope("org", fn);
const target = (obligation: StopTarget["obligation"] = { kind: "shutdown" }): StopTarget => ({
  ...identity,
  instanceId: "c7",
  obligation,
  owedAtMs: 1,
  transport: { kind: "docker", ...identity, cleanupCredentialRef: "local" },
  check: async () => {},
});
function harness(steps: (keyof typeof expected)[] = []) {
  const endpoint = capture("docker", steps, secrets);
  const route: DockerRoute & {
    cleanupCredentialRef: string;
    verifyStop: () => Promise<boolean>;
    authorizeRetirement: () => Promise<boolean>;
  } = {
    cleanupCredentialRef: "local",
    origin: proof.origin,
    engineId: "engine",
    deploymentId: "deployment",
    attest: async () => proof,
    send: async (wire) => endpoint.receiveJson(wire),
    bind: async () => true,
    verifyStop: async () => true,
    authorizeRetirement: async () => true,
    secret: (key) => secrets[key],
  };
  function work(op: DockerWork) {
    const fs = op.method === "createFileSystem";
    const call: BoundDeviceCall<DockerWork["method"]> = {
      ...identity,
      instanceId: fs ? "fs7" : "c7",
      generation: fs ? id(2) : id(4),
      revision: "rev",
      holder: "holder",
      principal: { kind: "worker" },
      method: op.method,
      signal: new AbortController().signal,
      parentDeadline: performance.now() + 30000,
      point: DEVICE_PROVIDER_EXTENSION_POINT,
      check: async () => {},
      dispose: () => {},
    };
    const transport = dockerTransport(route, profile, call, op, "opaque");
    const step = { step: op.method, localIds: op.method === "create" || fs ? [] : ["opaque"] };
    return {
      call,
      step,
      run: (proposal: unknown = step) =>
        scoped(() => transport.dispatch(call, proposal as typeof step)),
    };
  }
  return { endpoint, route, work };
}

// Hand-authored hostile projections. Successful inputs are independent of the frozen requests.
function overrides(method: "create" | "exec") {
  const fields = (names: string) => names.split(" ").map((key) => ({ [key]: "override" }));
  const shared = fields("User WorkingDir Env Cmd");
  const body =
    method === "exec"
      ? [
          ...shared,
          ...fields("AttachStdin AttachStdout AttachStderr Tty Privileged"),
          { Cmd: ["shell"] },
          { Env: ["PATH=/tmp"] },
        ]
      : [
          ...shared,
          ...fields("Image Labels HostConfig"),
          ...fields("owner device binding role generation fence unknown").map((Labels) => ({
            Labels,
          })),
          ...[
            ...fields(
              "Privileged CapAdd CapDrop Devices NetworkMode PidMode IpcMode CgroupnsMode UTSMode UsernsMode SecurityOpt Binds Mounts PortBindings ReadonlyRootfs Tmpfs Runtime Init NanoCpus Memory MemorySwap PidsLimit ShmSize unknown",
            ),
            ...fields("Type Source Target ReadOnly unknown").flatMap((mount) =>
              [0, 1, 2].map((index) => ({
                Mounts: Array.from({ length: index + 1 }, (_, i) => (i === index ? mount : {})),
              })),
            ),
            ...fields("/tmp /run/cap /new").map((Tmpfs) => ({ Tmpfs })),
            { PortBindings: { "80/tcp": [{ HostPort: "80" }] } },
            { SecurityOpt: ["seccomp=unconfined"] },
          ].map((HostConfig) => ({ HostConfig })),
        ];
  return [
    ...fields("method origin query path headers body"),
    { headers: { "Content-Type": "text/plain" } },
    { query: { name: "other" } },
    ...body,
    ...body.map((body) => ({ body })),
  ];
}
it("rejects every field override before serialization, including hidden keys and alternate ids", async () => {
  const { endpoint, work } = harness();
  for (const op of [{ method: "create" }, exec] as const) {
    const { step, run } = work(op);
    for (const extra of [
      ...overrides(op.method),
      { Image: "other" },
      { HostConfig: { Mounts: [{ Type: "bind", Source: "/" }] } },
      { unknown: undefined },
      { localIds: ["c7"] },
      { localIds: ["opaque", "opaque"] },
      { step: "other" },
      { localIds: [{ id: "opaque" }] },
    ]) {
      await expect(run({ ...step, ...(extra as object) })).rejects.toThrow();
    }
    await expect(run(Object.defineProperty({ ...step }, "extra", { value: 1 }))).rejects.toThrow();
  }
  expect(endpoint.requests).toHaveLength(0);
});
it("requires authenticated equivalent isolation on the selected daemon before any allocation", async () => {
  for (const key of [
    "pid",
    "uts",
    "cgroupns",
    "userns",
    "proxyRestricted",
    "supervisor",
    "quota",
    "engineId",
    "deploymentId",
    "origin",
    "image",
  ]) {
    for (const value of [undefined, "host", "unknown", "unsupported"]) {
      const { route, work, endpoint } = harness();
      route.attest = async () => ({ ...proof, [key]: value });
      await expect(work({ method: "create" }).run()).rejects.toThrow();
      expect(endpoint.requests).toEqual([]);
    }
  }
});

// Additional inspections outside the frozen script. Verify the request on receipt
// before supplying the fake engine's current state.
function supplemental(route: DockerRoute, ids: string[] = [], volumes: string[] = []) {
  const send = route.send;
  route.send = async (wire, signal) => {
    const r = JSON.parse(wire);
    const next = ids[0];
    if (next && r.path === `/v1.45/exec/${next}/json`) {
      expect(r).toStrictEqual({
        origin: "http://engine.invalid",
        method: "GET",
        path: `/v1.45/exec/${next}/json`,
        headers: {},
        query: {},
      });
      if (next === "stop7") ids.shift();
      return { ID: next, ContainerID: "c7", Running: false };
    }
    if (next && r.path === `/v1.45/exec/${next}/start`) {
      expect(r).toStrictEqual({
        origin: "http://engine.invalid",
        method: "POST",
        path: `/v1.45/exec/${next}/start`,
        headers: { "Content-Type": "application/json" },
        query: {},
        body: { Detach: false, Tty: false },
      });
      ids.shift();
      return null;
    }
    const name = volumes[0];
    if (name && r.path === `/v1.45/volumes/${name}`) {
      expect(r).toStrictEqual({
        origin: "http://engine.invalid",
        method: "GET",
        path: `/v1.45/volumes/${name}`,
        headers: {},
        query: {},
      });
      volumes.shift();
      return {
        Name: name,
        Driver: "local",
        Options: { size: "1024m" },
        Labels: {
          owner: "kernel",
          device: "cap-device-d7",
          binding: id(name === "skills7" ? 5 : 6),
          role: name.slice(0, -1),
          generation: id(1),
          fence: "9",
        },
      };
    }
    return send(wire, signal);
  };
  return () => {
    expect(ids).toEqual([]);
    expect(volumes).toEqual([]);
  };
}
function running(route: DockerRoute, ...states: boolean[]) {
  const send = route.send;
  route.send = async (wire, signal) => {
    const result = await send(wire, signal);
    if (JSON.parse(wire).path === "/v1.45/containers/c7/json" && states.length) {
      return { ...(result as object), State: { Running: states.shift() } };
    }
    return result;
  };
}

it("compares all serialized allocation and lifecycle fields at the engine and commits identities before use", async () => {
  const { route, endpoint, work } = harness([
    "volumeCreate",
    "volume",
    "pull",
    "image",
    "volume",
    "networkCreate",
    "network",
    "create",
    "inspect",
    "start",
    "inspect",
    "inspect",
    "pause",
    "inspect",
    "resume",
  ]);
  const done = supplemental(route, [], ["skills7", "services7"]);
  running(route, false, true, true, true);
  const bound: string[][] = [];
  route.bind = async (a, r) => {
    bound.push([a, r]);
    return true;
  };
  for (const method of ["createFileSystem", "create", "suspend", "resume"] as const)
    await work({ method }).run();
  expect(bound).toStrictEqual([
    [id(2), "fs7"],
    [id(3), "net7"],
    [id(4), "c7"],
  ]);
  done();
  endpoint.done();
});
it("sends only the host command, tightened timeout, env and secure input to the verified exec", async () => {
  const { endpoint, work } = harness([
    "inspect",
    "exec",
    "execInspect",
    "execStart",
    "inspect",
    "secretExec",
    "execInspect",
    "execStart",
    "stdin",
  ]);
  const { run } = work(exec);
  await run();
  await expect(run()).rejects.toThrow();
  await work({
    ...exec,
    secretEnv: { DEMO_KEY: () => secrets.secretEnv },
    secureInput: () => secrets.secureInput,
  }).run();
  endpoint.done();
  for (const secret of Object.values(secrets))
    expect(JSON.stringify(endpoint.requests)).not.toContain(secret);
});
it("locks file, metadata, service and network operations to their supervisor profiles", async () => {
  const { route, endpoint, work } = harness([
    "inspect",
    "fileHelper",
    "inspect",
    "metadataHelper",
    "inspect",
    "serviceHelper",
    "inspect",
    "egressHelper",
  ]);
  const done = supplemental(route, ["file7", "stat7", "service7", "network7"]);
  await work({ method: "readFile", path: "/workspace/a.txt", maxBytes: 3 }).run();
  await work({ method: "stat", path: "/workspace/a.txt" }).run();
  await work({ method: "serviceStatus", service: "demo.echo" }).run();
  await work({
    method: "syncServiceNetwork",
    service: "demo.echo",
    epoch: "e7",
    revision: 2,
    expiresAt: 2000000000000,
  }).run();
  done();
  endpoint.done();
});
it("refuses a substituted image, unexpected image defaults and missing volume quota before launch", async () => {
  for (const change of [
    { RepoDigests: ["substituted"] },
    { Config: { Entrypoint: ["shell"], Volumes: null } },
    { Config: { Entrypoint: null, Volumes: { "/tmp": {} } } },
    { Options: {} },
  ]) {
    const { route, endpoint, work } = harness(
      "Options" in change ? ["pull", "image", "volume"] : ["pull", "image"],
    );
    const send = route.send;
    route.send = async (wire, signal) => {
      const result = await send(wire, signal);
      return endpoint.requests.length === ("Options" in change ? 3 : 2)
        ? { ...(result as object), ...change }
        : result;
    };
    await expect(work({ method: "create" }).run()).rejects.toThrow();
    endpoint.done();
  }
});
it("rechecks authority after the engine reply and rejects a switched exec target", async () => {
  for (const stale of [true, false]) {
    const { route, endpoint, work } = harness(
      stale ? ["inspect"] : ["inspect", "exec", "execInspect"],
    );
    const send = route.send;
    route.send = async (wire, signal) => {
      const result = await send(wire, signal);
      return endpoint.requests.length === 3
        ? { ...(result as object), ContainerID: "other" }
        : result;
    };
    const { call, run } = work(exec);
    Object.assign(call, {
      check: async () => {
        if (stale && endpoint.requests.length) throw new Error("withdrawn");
      },
    });
    await expect(run()).rejects.toThrow();
    endpoint.done();
  }
});
const stop = (route: Parameters<typeof dockerStopTransport>[0], debt = target()) =>
  scoped(() => dockerStopTransport(route, profile).stop(debt, new AbortController().signal));
it("stops only the recorded tag and refuses unverified or partial receipts", async () => {
  for (const outcome of ["verified", "missing", "unproven"]) {
    const { route, endpoint } = harness(["lookup", "inspect", "tagStop", "stopStart"]);
    const done = supplemental(route, ["stop7"]);
    const send = route.send;
    route.send = async (wire, signal) => {
      const result = await send(wire, signal);
      return outcome === "missing" && endpoint.requests.length === 4
        ? { killed: [tag], stopped: [] }
        : result;
    };
    route.verifyStop = async () => outcome !== "unproven";
    const debt = target({ kind: "kill", operationId: "operation", executionId: "execution", tag });
    if (outcome === "verified") expect((await stop(route, debt)).target).toBe(debt);
    else await expect(stop(route, debt)).rejects.toThrow();
    done();
    endpoint.done();
  }
});
it("requests three seconds of grace then kills a stubborn container without removing it", async () => {
  const { route, endpoint } = harness(["lookup", "inspect", "stop", "inspect", "kill", "inspect"]);
  running(route, true, true, false);
  expect(await stop(route)).toMatchObject({ descendantsExited: true, admissionFenced: true });
  endpoint.done();
});
it("rechecks the stopped identity before authorized retirement and retains every volume", async () => {
  const { route, endpoint } = harness([
    "lookup",
    "inspect",
    "stop",
    "inspect",
    "inspect",
    "remove",
    "retired",
    "network",
    "removeNetwork",
    "volume",
  ]);
  const done = supplemental(route, [], ["skills7", "services7"]);
  running(route, true, false, false);
  await scoped(() => retireDockerInstance(route, profile, target(), new AbortController().signal));
  done();
  endpoint.done();
});
it("refuses stale labels and a replacement between grace and kill", async () => {
  for (const stale of [true, false]) {
    const { route, endpoint } = harness(
      stale ? ["lookup", "inspect"] : ["lookup", "inspect", "stop", "inspect"],
    );
    const send = route.send;
    route.send = async (wire, signal) => {
      const result = await send(wire, signal);
      if (endpoint.requests.length === (stale ? 2 : 4)) {
        const value = result as { Id: string; Config: { Labels: { generation: string } } };
        if (stale) value.Config.Labels.generation = id(8);
        else value.Id = "replacement";
      }
      return result;
    };
    await expect(stop(route)).rejects.toThrow();
    endpoint.done();
  }
});
it("uses one ten second attempt even when inspection or kill hangs", async () => {
  vi.useFakeTimers();
  try {
    const { route, endpoint } = harness(["lookup", "inspect", "stop", "inspect", "kill"]);
    let releaseLookup!: () => void;
    const lookup = new Promise<void>((resolve) => {
      releaseLookup = resolve;
    });
    const send = route.send;
    route.send = async (wire, signal) => {
      const result = await send(wire, signal);
      if (endpoint.requests.length === 1) await lookup;
      if (endpoint.requests.length === 5) return new Promise(() => {});
      return result;
    };
    const failure = expect(stop(route)).rejects.toThrow("interrupted");
    await vi.advanceTimersByTimeAsync(6000);
    expect(endpoint.requests).toHaveLength(1);
    releaseLookup();
    await vi.advanceTimersByTimeAsync(3999);
    expect(endpoint.requests).toHaveLength(5);
    await vi.advanceTimersByTimeAsync(1);
    await failure;
    endpoint.done();
  } finally {
    vi.useRealTimers();
  }
});
it("stops only the named service under its original container supervisor", async () => {
  const { route, endpoint } = harness(["lookup", "inspect"]);
  const send = route.send;
  const messages: unknown[] = [];
  route.send = async (wire, signal) => {
    if (endpoint.requests.length < 2) return send(wire, signal);
    messages.push(JSON.parse(wire));
    return messages.length === 1 ? { Id: "serviceStop7" } : { stopped: ["demo.echo"] };
  };
  route.send = ((next) => async (wire, signal) => {
    if (JSON.parse(wire).path === "/v1.45/exec/serviceStop7/json") {
      expect(JSON.parse(wire)).toStrictEqual({
        origin: "http://engine.invalid",
        method: "GET",
        path: "/v1.45/exec/serviceStop7/json",
        headers: {},
        query: {},
      });
      return { ID: "serviceStop7", ContainerID: "c7", Running: false };
    }
    return next(wire, signal);
  })(route.send);
  await stop(route, target({ kind: "stopService", service: "demo.echo" }));
  const base = {
    method: "POST",
    origin: "http://engine.invalid",
    headers: { "Content-Type": "application/json" },
    query: {},
  };
  expect(messages).toStrictEqual([
    {
      ...base,
      path: "/v1.45/containers/c7/exec",
      body: {
        Cmd: ["/opt/cap/supervisor", "service.stop", "demo.echo"],
        WorkingDir: "/workspace",
        User: "1000:1000",
        Env: ["LANG=C.UTF-8"],
        AttachStdin: false,
        AttachStdout: true,
        AttachStderr: true,
        Tty: false,
        Privileged: false,
      },
    },
    { ...base, path: "/v1.45/exec/serviceStop7/start", body: { Detach: false, Tty: false } },
  ]);
  endpoint.done();
});
it("refuses mismatched routes, unscoped stops and unauthorized retirement without sending", async () => {
  const { route, endpoint } = harness();
  for (const debt of [
    { ...target(), generation: id(9) },
    { ...target(), deviceId: "other" },
    target({ kind: "stopService", service: "*" }),
    target({ kind: "kill", tag: "wrong", operationId: "op", executionId: "e" }),
  ]) {
    await expect(stop(route, debt)).rejects.toThrow();
  }
  await expect(stop({ ...route, engineId: "other" })).rejects.toThrow();
  await expect(stop({ ...route, cleanupCredentialRef: "changed" })).rejects.toThrow();
  route.authorizeRetirement = async () => false;
  await expect(
    scoped(() => retireDockerInstance(route, profile, target(), new AbortController().signal)),
  ).rejects.toThrow();
  endpoint.done();
});
it("requires the original allocation and rechecks the daemon before container creation", async () => {
  const unbound = harness();
  const stale = unbound.work(exec);
  Object.assign(stale.call, { generation: id(8) });
  await expect(stale.run()).rejects.toThrow();
  unbound.endpoint.done();
  for (const rejected of ["bind", "profile", "cgroupns"]) {
    const { route, work, endpoint } = harness([
      "pull",
      "image",
      "volume",
      "networkCreate",
      ...(rejected === "bind" ? [] : ["network" as const]),
    ]);
    const done = supplemental(route, [], ["skills7", "services7"]);
    route.bind = async () => rejected !== "bind";
    route.attest = async () =>
      endpoint.requests.length === 5
        ? { ...proof, [rejected === "cgroupns" ? "cgroupns" : "userns"]: "host" }
        : proof;
    await expect(work({ method: "create" }).run()).rejects.toThrow();
    done();
    endpoint.done();
  }
});
it("does not remove a replacement even after independent exit evidence", async () => {
  const { route, endpoint } = harness(["lookup", "inspect", "inspect"]);
  running(route, false, false);
  const send = route.send;
  route.send = async (wire, signal) => {
    const result = await send(wire, signal);
    return endpoint.requests.length === 3 ? { ...(result as object), Id: "replacement" } : result;
  };
  await expect(
    scoped(() => retireDockerInstance(route, profile, target(), new AbortController().signal)),
  ).rejects.toThrow();
  endpoint.done();
});
