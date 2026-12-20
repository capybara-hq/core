import {
  DEVICE_PROVIDER_EXTENSION_POINT,
  FileSystemGoneError,
  isDeviceRequestNotSent,
  SandboxGoneError,
  SandboxScopeDeniedError,
  StaleFenceError,
} from "@capybara-hq/plugin-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import {
  checkCreateFields,
  checkExecCreate,
  checkVolumeCreate,
  DEFAULT_SANDBOX_MAXIMA,
  SANDBOX_PIDS_LIMIT,
} from "../../src/sandbox/device-engine-guard/create-body.js";
import { MAX_REQUEST_BODY } from "../../src/sandbox/device-engine-guard/guard.js";
import { matchRoute } from "../../src/sandbox/device-engine-guard/routes.js";
import { SANDBOX_SECCOMP_OPT } from "../../src/sandbox/device-engine-guard/seccomp-profile.js";
import { parseStrictJson } from "../../src/sandbox/device-engine-guard/strict-json.js";
import {
  isNetworkRepublishRequired,
  NetworkRepublishRequiredError,
} from "../../src/sandbox/network-republish.js";
import type { BoundDeviceCall } from "../../src/sandbox/provider-dispatch.js";
import type { StopTarget } from "../../src/sandbox/provider-transports/contracts.js";
import {
  DockerAgentRefusal,
  type DockerProfile,
  type DockerRoute,
  type DockerWork,
  dockerContainerBody,
  dockerSessionForTests,
  dockerStopTransport,
  dockerTransport,
  MAX_CREATE_BODY,
  PIDS_LIMIT,
  retireDockerInstance,
  stopDockerLaunches,
} from "../../src/sandbox/provider-transports/docker.js";
import { capture } from "../fixtures/plugins/isolated-device-provider/capture.js";
import fixtures from "../fixtures/plugins/isolated-device-provider/expected/docker.json" with {
  type: "json",
};

type StepName = keyof typeof fixtures;

const uid = (n: number) => `01941f29-7c00-4000-8000-00000000000${n}`;
const DEVICE = "0b7e9a52-3c41-4d8e-9f10-7a2b3c4d5e6f";
const FS = `cap-device-${DEVICE}`;
const CONTAINER = `${FS}-g${uid(1)}`;
const RESOURCE = "c7".repeat(32);
const NOW = 1766102400000;
const TAG = "01d1a949-e568-7000-8000-000000000007";
const image = `registry.invalid/sandbox@sha256:${"a".repeat(64)}`;
const identity = {
  orgId: "org",
  deviceId: DEVICE,
  generation: uid(1),
  provider: "device-docker",
  deploymentId: "deployment",
  engineId: "engine",
  resourceId: RESOURCE,
  allocationId: uid(4),
  role: "instance",
  fence: "9",
};
const profile: DockerProfile = {
  identity,
  fileSystem: { allocationId: uid(2) },
  image,
  egressImage: `registry.invalid/egress@sha256:${"b".repeat(64)}`,
  agentDigest: "d".repeat(64),
  runtime: "runc",
  memory: 536870912,
  nanoCpus: 1_000_000_000,
  diskMb: 1024,
  egress: { network: "cap-sandbox", deniedCidrs: [], refuseOpenNetwork: false },
};
const EGRESS = `${FS}-egress`;
/** The proxy's container Id in the fixture: a republication deletes it by this, never by name. */
const EGRESS_ID = "e9".repeat(32);
const NETWORK = `${FS}-net`;
/** The rules every rules-bearing test call carries unless it changes them, and their fence. */
const allowed = { allowlist: ["example.com"] };
const net = { publicNetwork: allowed, networkFence: "9" };
const secrets = {
  registryAuth: "synthetic-registry",
  seccompOpt: SANDBOX_SECCOMP_OPT,
  execToken: "synthetic-exec-token",
  encodedInput: "YcOpAA==",
};
const proof = {
  engineId: "engine",
  deploymentId: "deployment",
  origin: "http://engine.invalid",
  image,
  runtime: "runc" as const,
  imagesReady: true,
};
const scoped = <T>(fn: () => T) => withOrgScope("org", fn);
afterEach(() => vi.restoreAllMocks());

/** The agent's framing: a 4-byte big-endian length, then canonical JSON. */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sorted((value as Record<string, unknown>)[key])]),
    );
  return value;
}
function frame(value: unknown) {
  const body = Buffer.from(JSON.stringify(sorted(value)));
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length);
  return Buffer.concat([head, body]);
}
function unframe(bytes: Buffer) {
  expect(bytes.readUInt32BE(0)).toBe(bytes.length - 4);
  const text = bytes.subarray(4).toString("utf8");
  // The transport sends canonical JSON only.
  expect(text).toBe(JSON.stringify(sorted(JSON.parse(text))));
  return JSON.parse(text);
}

/** Every request the transport sends must pass the guard's own allowlist (spec §2.5, #2312). */
function admittedByGuard(wire: unknown) {
  const r = wire as { method: string; path: string; query: Record<string, string>; body?: unknown };
  const query = Object.entries(r.query)
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  const route = matchRoute(r.method, query ? `${r.path}?${query}` : r.path);
  if (route.kind === "container-create")
    checkCreateFields(r.body, {
      paired: false,
      images: [profile.image, profile.egressImage],
      egressImage: profile.egressImage,
      name: r.query.name ?? "",
      maxima: DEFAULT_SANDBOX_MAXIMA,
    });
  if (route.kind === "exec-create") checkExecCreate(r.body);
  if (route.kind === "volume-create") checkVolumeCreate(r.body, undefined);
}

/** As the production route answers: strictly parsed (null-prototype objects), 404 as a marker. */
function strict(value: unknown) {
  if (value === null || (value as { status?: number }).status === 404) return value;
  return parseStrictJson(Buffer.from(JSON.stringify(value)), 1 << 26);
}

type Hostile = (step: StepName, response: unknown) => unknown;
function harness(steps: StepName[] = [], hostile?: Hostile) {
  const endpoint = capture("docker", steps, secrets);
  const sent: StepName[] = [];
  const answer = (value: unknown) => {
    const step = steps[sent.length] as StepName;
    sent.push(step);
    return hostile ? hostile(step, value) : value;
  };
  const route: DockerRoute & {
    cleanupCredentialRef: string;
    verifyStop: () => Promise<boolean>;
    authorizeRetirement: () => Promise<boolean>;
  } = {
    cleanupCredentialRef: "local",
    origin: proof.origin,
    engineId: "engine",
    deploymentId: "deployment",
    attest: vi.fn(async () => proof),
    send: async (wire) => {
      admittedByGuard(JSON.parse(wire));
      return strict(answer(endpoint.receiveJson(wire)));
    },
    attach: async (wire, stdin) => {
      const reply = endpoint.receive({ attach: JSON.parse(wire), frame: unframe(stdin) }) as {
        frame: unknown;
      };
      const value = answer(reply.frame);
      return Buffer.isBuffer(value) ? value : frame(value);
    },
    bind: vi.fn(async () => true),
    verifyStop: async () => true,
    authorizeRetirement: async () => true,
    secret: (key) => secrets[key as "registryAuth"],
  };
  /** Create and resume run under the exclusive lease (as the kernel's lifecycle does). */
  function work(
    op: DockerWork,
    p: DockerProfile = profile,
    exclusive?: boolean,
    skillsSync?: true,
  ) {
    const fs = ["createFileSystem", "destroyFileSystem", "destroyFileSystemByName"].includes(
      op.method,
    );
    const call: BoundDeviceCall<DockerWork["method"]> = {
      ...p.identity,
      instanceId: fs
        ? FS
        : op.method === "create" || op.method === "destroyByName"
          ? CONTAINER
          : p.identity.resourceId,
      generation: fs ? p.fileSystem.allocationId : p.identity.allocationId,
      revision: "rev",
      holder: "holder",
      principal: { kind: "worker" },
      method: op.method,
      signal: new AbortController().signal,
      parentDeadline: performance.now() + 30000,
      point: DEVICE_PROVIDER_EXTENSION_POINT,
      check: vi.fn(async () => {}),
      dispose: () => {},
      ...((exclusive ?? (op.method === "create" || op.method === "resume")) && {
        exclusive: true as const,
      }),
    };
    const transport = dockerTransport(route, p, call, op, "opaque", skillsSync);
    const creation = op.method === "create" || op.method === "createFileSystem";
    const step = { step: op.method, localIds: creation ? [] : ["opaque"] };
    return {
      call,
      step,
      run: (proposal: unknown = step) =>
        scoped(() => transport.dispatch(call, proposal as typeof step)),
    };
  }
  return { endpoint, route, work, sent };
}

const agent = (name: string) =>
  [`${name}Exec`, `${name}ExecInspect`, `${name}Attach`] as StepName[];
const prepare = [...agent("settle"), ...agent("harden"), ...agent("version")];
const fresh = { ...profile, identity: { ...identity, resourceId: "" } };
const volumes: StepName[] = ["volumeWorkspace", "volumeSkills", "volumeState"];
const createSteps: StepName[] = [
  "image",
  ...volumes,
  "containerMissing",
  "egressServing",
  "netDevice",
  "create",
  "created",
  ...volumes,
  "start",
  "running",
  ...prepare,
];
const file = {
  readFile: { method: "readFile", path: "/workspace/a.txt", maxBytes: 3, ...net },
  writeFile: {
    method: "writeFile",
    path: "/workspace/a.txt",
    bytes: new Uint8Array(Buffer.from("ok\n")),
    writeRoots: ["/workspace"],
    ...net,
  },
  stat: { method: "stat", path: "/workspace/a.txt", ...net },
  list: { method: "list", path: "/workspace", limit: 10 },
  scan: { method: "scan", path: "/workspace" },
} as const;

describe("the file system", () => {
  it("creates the three labelled volumes, checks them and binds the file system name", async () => {
    const { endpoint, route, work } = harness([
      "volumeCreateWorkspace",
      "volumeCreateSkills",
      "volumeCreateState",
      ...volumes,
    ]);
    await expect(work({ method: "createFileSystem" }).run()).resolves.toEqual({
      value: { name: FS },
    });
    expect(route.bind).toHaveBeenCalledExactlyOnceWith(uid(2), FS, expect.any(AbortSignal));
    endpoint.done();
  });

  it.each([
    ["another device's labels", { device: "cap-device-other" }],
    ["another binding", { binding: uid(9) }],
    ["an extra label", { extra: "x" }],
  ])("refuses an existing volume with %s and binds nothing", async (_, labels) => {
    const { endpoint, route, work } = harness(["volumeCreateWorkspace"], (_step, value) => ({
      ...(value as object),
      Labels: { ...(value as { Labels: object }).Labels, ...labels },
    }));
    await expect(work({ method: "createFileSystem" }).run()).rejects.toThrow();
    expect(route.bind).not.toHaveBeenCalled();
    endpoint.done();
  });

  it("destroys each volume after checking it, skips a missing one and confirms removal", async () => {
    const { endpoint, work } = harness([
      "volumeWorkspace",
      "volumeDeleteWorkspace",
      "volumeMissingWorkspace",
      "volumeMissingSkills",
      "volumeState",
      "volumeDeleteState",
      "volumeMissingState",
    ]);
    await expect(work({ method: "destroyFileSystem" }).run()).resolves.toEqual({ value: null });
    endpoint.done();
  });

  it("refuses to delete a volume it did not label, and a name other than the device's", async () => {
    const foreign = harness(["volumeWorkspace"], (_s, v) => ({ ...(v as object), Driver: "nfs" }));
    await expect(foreign.work({ method: "destroyFileSystem" }).run()).rejects.toThrow();
    foreign.endpoint.done();
    const named = harness();
    await expect(
      named.work({ method: "destroyFileSystemByName", name: `${FS}-other` }).run(),
    ).rejects.toThrow();
    named.endpoint.done();
  });
});

describe("create", () => {
  it("pulls only while the images are missing, then creates, checks, starts and prepares the agent", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const steps: StepName[] = ["pullSandbox", "pullEgress", ...createSteps];
    const { endpoint, route, work, sent } = harness(steps);
    route.attest = vi.fn(async () => ({ ...proof, imagesReady: sent.length >= 2 }));
    await expect(work({ method: "create", publicNetwork: allowed }, fresh).run()).resolves.toEqual({
      value: { resourceId: RESOURCE },
    });
    expect(route.bind).toHaveBeenCalledExactlyOnceWith(uid(4), RESOURCE, expect.any(AbortSignal));
    endpoint.done();
    expect(JSON.stringify(endpoint.requests)).not.toContain(secrets.registryAuth);
  });

  it("mounts one skills volume read-only publicly and writable only under the private parent", () => {
    expect(
      dockerContainerBody(fresh).HostConfig.Mounts.filter((m) => m.Source === `${FS}-skills`),
    ).toEqual([
      { Type: "volume", Source: `${FS}-skills`, Target: "/skills", ReadOnly: true },
      { Type: "volume", Source: `${FS}-skills`, Target: "/opt/capybara/skills", ReadOnly: false },
    ]);
  });

  it("sends the process cap the guard pins", () => {
    expect(PIDS_LIMIT).toBe(SANDBOX_PIDS_LIMIT);
    expect(dockerContainerBody(fresh).HostConfig.PidsLimit).toBe(SANDBOX_PIDS_LIMIT);
  });

  it("keeps the create body with the inline seccomp profile under HAProxy's 32 KiB limit", () => {
    const body = Buffer.byteLength(JSON.stringify(dockerContainerBody(fresh)));
    expect(body).toBeGreaterThan(9_470);
    expect(body).toBeLessThan(32 * 1024);
  });

  it("throws FileSystemGoneError before creating anything when a volume is missing", async () => {
    const { endpoint, work } = harness(["image", "volumeWorkspace", "volumeMissingSkills"]);
    await expect(
      work({ method: "create", publicNetwork: allowed }, fresh).run(),
    ).rejects.toBeInstanceOf(FileSystemGoneError);
    endpoint.done();
  });

  it("refuses when an instance already exists under the name", async () => {
    const { endpoint, work } = harness(["image", ...volumes, "running"]);
    await expect(work({ method: "create", publicNetwork: allowed }, fresh).run()).rejects.toThrow(
      "already exists",
    );
    endpoint.done();
  });

  it.each([
    ["a substituted image", { RepoDigests: ["registry.invalid/other@sha256:00"] }],
    ["an entrypoint", { Config: { Entrypoint: ["/bin/sh"], Volumes: null } }],
    ["image volumes", { Config: { Entrypoint: null, Volumes: { "/data": {} } } }],
  ])("refuses %s before touching the volumes", async (_, change) => {
    const { endpoint, work } = harness(["image"], (_s, v) => ({ ...(v as object), ...change }));
    await expect(work({ method: "create", publicNetwork: allowed }, fresh).run()).rejects.toThrow();
    endpoint.done();
  });

  const privatePath = "/opt/capybara/skills";
  function privateConfig(info: Inspect) {
    const mount = info.HostConfig.Mounts.find((m) => m.Target === privatePath);
    if (!mount) throw new Error("Missing private skills target in fixture");
    return mount;
  }
  function activeMount(info: Inspect, path: string) {
    const mount = info.Mounts.find((m) => m.Destination === path);
    if (!mount) throw new Error(`Missing active mount at ${path} in fixture`);
    return mount;
  }

  // Each profile constant, changed on the created container: refused before it is started.
  const constants: [string, (info: Inspect) => void][] = [
    ["privileged", (i) => (i.HostConfig.Privileged = true)],
    ["an added capability", (i) => (i.HostConfig.CapAdd = ["SYS_ADMIN"])],
    ["kept capabilities", (i) => (i.HostConfig.CapDrop = [])],
    ["the builtin seccomp", (i) => (i.HostConfig.SecurityOpt = ["no-new-privileges"])],
    ["a host pid namespace", (i) => (i.HostConfig.PidMode = "host")],
    ["a host uts namespace", (i) => (i.HostConfig.UTSMode = "host")],
    ["a host cgroup namespace", (i) => (i.HostConfig.CgroupnsMode = "host")],
    ["a host user namespace", (i) => (i.HostConfig.UsernsMode = "host")],
    ["a shared ipc namespace", (i) => (i.HostConfig.IpcMode = "host")],
    ["a network", (i) => (i.HostConfig.NetworkMode = "bridge")],
    ["an attached network", (i) => (i.NetworkSettings.Networks = { bridge: {} })],
    ["a writable root", (i) => (i.HostConfig.ReadonlyRootfs = false)],
    ["a uid tmpfs", (i) => (i.HostConfig.Tmpfs["/tmp"] = "size=256m,uid=1000,mode=0700")],
    ["another runtime", (i) => (i.HostConfig.Runtime = "runsc")],
    ["no init", (i) => (i.HostConfig.Init = false)],
    ["no pids limit", (i) => (i.HostConfig.PidsLimit = 0)],
    ["more memory", (i) => (i.HostConfig.Memory = 2 * 536870912)],
    ["swap", (i) => (i.HostConfig.MemorySwap = -1)],
    ["a bind", (i) => (i.HostConfig.Binds = ["/:/host"])],
    ["a device", (i) => (i.HostConfig.Devices = [{ PathOnHost: "/dev/kmsg" }])],
    ["a published port", (i) => (i.HostConfig.PortBindings = { "80/tcp": [{ HostPort: "80" }] })],
    ["a writable skills mount", (i) => delete i.HostConfig.Mounts[1]?.ReadOnly],
    [
      "a missing private skills target in HostConfig",
      (i) => {
        i.HostConfig.Mounts = i.HostConfig.Mounts.filter((m) => m.Target !== privatePath);
      },
    ],
    [
      "a read-only private skills target in HostConfig",
      (i) => {
        privateConfig(i).ReadOnly = true;
      },
    ],
    [
      "a null private skills mode in HostConfig",
      (i) => {
        privateConfig(i).ReadOnly = null;
      },
    ],
    [
      "the wrong private skills source in HostConfig",
      (i) => {
        privateConfig(i).Source = `${FS}-ws`;
      },
    ],
    [
      "a missing active private skills mount",
      (i) => {
        i.Mounts = i.Mounts.filter((m) => m.Destination !== privatePath);
      },
    ],
    [
      "a read-only active private skills mount",
      (i) => {
        activeMount(i, privatePath).RW = false;
      },
    ],
    [
      "the wrong active private skills volume",
      (i) => {
        activeMount(i, privatePath).Name = `${FS}-ws`;
      },
    ],
    [
      "a writable active public skills mount",
      (i) => {
        activeMount(i, "/skills").RW = true;
      },
    ],
    ["an extra mount", (i) => i.Mounts.push({ ...i.Mounts[0], Destination: "/x" })],
    [
      "another workspace volume",
      (i) => Object.assign(i.Mounts[0] ?? {}, { Name: "cap-device-other-ws" }),
    ],
    ["another user", (i) => (i.Config.User = "1000")],
    ["another command", (i) => (i.Config.Cmd = ["/bin/sh"])],
    ["another image", (i) => (i.Config.Image = "registry.invalid/other@sha256:00")],
    ["another container ID", (i) => (i.Id = "e".repeat(64))],
    ["another name", (i) => (i.Name = "/cap-device-other")],
    ["another fence label", (i) => (i.Config.Labels.fence = "10")],
    ["a running state", (i) => (i.State = { Status: "running", Running: true, Paused: false })],
    // Fields the profile does not set: each must keep its default (#2312 C4a review).
    ["a sysctl", (i) => (i.HostConfig.Sysctls = { "net.ipv4.ip_forward": "1" })],
    ["no masked paths", (i) => (i.HostConfig.MaskedPaths = [])],
    ["fewer masked paths", (i) => (i.HostConfig.MaskedPaths = ["/proc/kcore"])],
    ["no read-only paths", (i) => (i.HostConfig.ReadonlyPaths = [])],
    ["a cgroup parent", (i) => (i.HostConfig.CgroupParent = "/system.slice")],
    ["a ulimit", (i) => (i.HostConfig.Ulimits = [{ Name: "nofile", Soft: 1, Hard: 1 }])],
    ["an added group", (i) => (i.HostConfig.GroupAdd = ["0"])],
    ["a device cgroup rule", (i) => (i.HostConfig.DeviceCgroupRules = ["c *:* rwm"])],
    ["the OOM killer off", (i) => (i.HostConfig.OomKillDisable = true)],
    ["a restart policy", (i) => (i.HostConfig.RestartPolicy = { Name: "always" })],
    ["an extra host", (i) => (i.HostConfig.ExtraHosts = ["metadata:169.254.169.254"])],
    ["an unknown HostConfig field", (i) => (i.HostConfig.FutureField = { on: true })],
    ["an unconfined AppArmor profile", (i) => (i.AppArmorProfile = "unconfined")],
    ["an unexpected label", (i) => (i.Config.Labels["com.docker.compose.project"] = "x")],
  ];
  it.each(constants)("refuses %s on the created container and never starts it", async (_, edit) => {
    const steps = createSteps.slice(0, createSteps.indexOf("created") + 1);
    const { endpoint, work } = harness(steps, (step, value) => {
      if (step !== "created") return value;
      const info = structuredClone(value) as Inspect;
      edit(info);
      return info;
    });
    await expect(work({ method: "create", publicNetwork: allowed }, fresh).run()).rejects.toThrow();
    endpoint.done();
  });

  it.each([
    ["another tree", { treeSha256: "e".repeat(64) }],
    ["another contract", { contract: 1 }],
    ["an unwalked workspace", { workspaceChecked: false }],
    ["ptrace open", { ptraceScope: 0 }],
  ])("refuses a version answer with %s", async (_, change) => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const { endpoint, work } = harness([...createSteps, "remove", "removed"], (step, value) =>
      step === "versionAttach"
        ? { ...(value as object), value: { ...(value as { value: object }).value, ...change } }
        : value,
    );
    await expect(work({ method: "create", publicNetwork: allowed }, fresh).run()).rejects.toThrow(
      "does not match the pinned version",
    );
    endpoint.done();
  });

  it("refuses a version answer with an extra field", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const { endpoint, work } = harness([...createSteps, "remove", "removed"], (step, value) =>
      step === "versionAttach"
        ? { ...(value as object), value: { ...(value as { value: object }).value, extra: true } }
        : value,
    );
    await expect(work({ method: "create", publicNetwork: allowed }, fresh).run()).rejects.toThrow();
    endpoint.done();
  });

  it("removes the started instance when settle or harden refuses, and later work finds it gone", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    for (const failing of ["settleAttach", "hardenAttach"]) {
      const at = createSteps.indexOf(failing as StepName) + 1;
      const { endpoint, work } = harness(
        [...createSteps.slice(0, at), "remove", "removed"],
        (step, value) =>
          step === failing ? { t: "result", ok: false, error: { code: "internal" } } : value,
      );
      await expect(
        work({ method: "create", publicNetwork: allowed }, fresh).run(),
      ).rejects.toThrow();
      endpoint.done();
    }
    const later = harness(["egressServing", "removed"]);
    await expect(later.work(file.stat).run()).rejects.toBeInstanceOf(SandboxGoneError);
    later.endpoint.done();
  });

  it("keeps the refusal when the removal after a failed prepare cannot be sent", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const { endpoint, work } = harness([...createSteps, "remove"], (step, value) => {
      if (step === "remove") throw new Error("connection lost");
      return step === "versionAttach"
        ? { ...(value as object), value: { ...(value as { value: object }).value, contract: 1 } }
        : value;
    });
    await expect(work({ method: "create", publicNetwork: allowed }, fresh).run()).rejects.toThrow(
      "does not match the pinned version",
    );
    endpoint.done();
  });
});

type Inspect = {
  Id: string;
  AppArmorProfile?: string;
  Name: string;
  State: Record<string, unknown>;
  Config: { User: string; Cmd: string[]; Image: string; Labels: Record<string, string> };
  HostConfig: Record<string, unknown> & {
    Tmpfs: Record<string, string>;
    Mounts: Record<string, unknown>[];
  };
  Mounts: Record<string, unknown>[];
  NetworkSettings: { Networks: Record<string, unknown> };
};

describe("the agent exchange", () => {
  const steps = ["egressServing", "running", ...agent("stat")] as StepName[];
  it.each([
    [
      "another exec target",
      "statExecInspect",
      (v: Record<string, unknown>) => ({ ...v, ContainerID: "f".repeat(64) }),
    ],
    [
      "a running exec",
      "statExecInspect",
      (v: Record<string, unknown>) => ({ ...v, Running: true }),
    ],
    [
      "another user",
      "statExecInspect",
      (v: Record<string, unknown>) => ({
        ...v,
        ProcessConfig: { ...(v.ProcessConfig as object), user: "1000" },
      }),
    ],
    [
      "other arguments",
      "statExecInspect",
      (v: Record<string, unknown>) => ({
        ...v,
        ProcessConfig: { ...(v.ProcessConfig as object), arguments: ["exec", "x"] },
      }),
    ],
    ["a short exec ID", "statExec", () => ({ Id: "abc" })],
  ] as const)("refuses %s before the start", async (_, at, edit) => {
    const { endpoint, work } = harness(
      steps.slice(0, steps.indexOf(at as StepName) + 1),
      (step, value) => (step === at ? edit(value as Record<string, unknown>) : value),
    );
    await expect(work(file.stat).run()).rejects.toThrow();
    endpoint.done();
  });

  it.each([
    ["a refusal", { t: "result", ok: false, error: { code: "not_hardened", message: "x\n" } }],
  ])("maps %s to DockerAgentRefusal with its code", async (_, reply) => {
    const { endpoint, work } = harness(steps, (step, value) =>
      step === "statAttach" ? reply : value,
    );
    const error = await work(file.stat)
      .run()
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DockerAgentRefusal);
    expect(error).toMatchObject({ code: "not_hardened" });
    endpoint.done();
  });

  it.each([
    ["two frames", () => Buffer.concat([frame({ t: "out" }), frame(okStat)])],
    ["trailing bytes", () => Buffer.concat([frame(okStat), Buffer.from("x")])],
    ["a truncated frame", () => frame(okStat).subarray(0, 10)],
    ["non-canonical JSON", () => raw('{"t":"result","value":{"size":3,"isDir":false},"ok":true}')],
    ["whitespace", () => raw('{"ok":true, "t":"result","value":null}')],
    ["no result", () => frame({ t: "out", ok: true, value: null })],
    ["an extra key", () => frame({ ...okStat, extra: 1 })],
    ["a bad code", () => frame({ t: "result", ok: false, error: { code: "Bad!", message: "" } })],
  ])("refuses a reply with %s", async (_, reply) => {
    const { endpoint, work } = harness(steps, (step, value) =>
      step === "statAttach" ? reply() : value,
    );
    const error = await work(file.stat)
      .run()
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(DockerAgentRefusal);
    endpoint.done();
  });
});
const okStat = { t: "result", ok: true, value: { size: 3, isDir: false } };
function raw(text: string) {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(Buffer.byteLength(text));
  return Buffer.concat([head, Buffer.from(text)]);
}

/** A destroy's network steps: the device's proxy, then its internal network. */
const dropNetwork: StepName[] = [
  "egressServing",
  "egressRemove",
  "egressMissing",
  "netDevice",
  "netDeviceDelete",
  "netDeviceMissing",
];
/** A rules-bearing file call checks the published network first. */
const networked = (name: string): StepName[] =>
  name === "list" || name === "scan" ? [] : ["egressServing"];

describe("lifecycle", () => {
  it("resumes a paused instance: unpause, then settle with the live tags, harden and version", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const { endpoint, work } = harness([
      "paused",
      "egressServing",
      "unpause",
      "running",
      ...agent("settleLive"),
      ...agent("hardenLive"),
      ...agent("version"),
    ]);
    await expect(work({ method: "resume", live: [TAG], ...net }).run()).resolves.toEqual({
      value: "resumed",
    });
    endpoint.done();
  });

  it("prepares a running instance on resume, and answers gone for a missing or stopped one", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const running = harness(["running", "egressServing", ...prepare]);
    await expect(running.work({ method: "resume", live: [], ...net }).run()).resolves.toEqual({
      value: "resumed",
    });
    running.endpoint.done();
    for (const step of ["removed", "exited", "created"] as const) {
      const { endpoint, work } = harness([step]);
      await expect(work({ method: "resume", live: [], ...net }).run()).resolves.toEqual({
        value: "gone",
      });
      endpoint.done();
    }
  });

  it("keeps the running instance when a kernel pin fails after prepare", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const h = harness(["running", "egressServing", ...prepare, "remove", "removed"]);
    h.route.verifiedIncarnation = async () => {
      throw Error("pin unavailable");
    };
    await expect(h.work({ method: "resume", live: [], ...net }).run()).rejects.toThrow(
      "pin unavailable",
    );
    expect(h.sent).toEqual(["running", "egressServing", ...prepare]);
  });
  it("removes the instance when its prepare refuses on resume", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const { endpoint, work } = harness(
      ["running", "egressServing", ...prepare, "remove", "removed"],
      (step, value) =>
        step === "versionAttach"
          ? { ...(value as object), value: { ...(value as { value: object }).value, contract: 1 } }
          : value,
    );
    await expect(work({ method: "resume", live: [], ...net }).run()).rejects.toThrow(
      "does not match the pinned version",
    );
    endpoint.done();
  });

  it("refuses resume tags that are not tags before sending", async () => {
    const { endpoint, work } = harness();
    for (const live of [["Bad Tag"], [""], ["a".repeat(65)]])
      await expect(work({ method: "resume", live, ...net }).run()).rejects.toThrow();
    endpoint.done();
  });

  it("pauses only a running instance and checks the pause", async () => {
    const { endpoint, work } = harness(["running", "pause", "paused"]);
    await expect(work({ method: "suspend" }).run()).resolves.toEqual({ value: null });
    endpoint.done();
    for (const step of ["removed", "paused", "exited"] as const) {
      const done = harness([step]);
      await expect(done.work({ method: "suspend" }).run()).resolves.toEqual({ value: null });
      done.endpoint.done();
    }
  });

  it.each(["suspend", "destroy", "destroyByName", "destroyFileSystem"] as const)(
    "permits %s after image and runtime rotation",
    async (method) => {
      const changed = {
        ...profile,
        image: `new@sha256:${"b".repeat(64)}`,
        runtime: "runsc" as const,
      };
      const { endpoint, work, route } = harness(
        method === "suspend"
          ? ["running", "pause", "paused"]
          : method === "destroyFileSystem"
            ? [
                "volumeWorkspace",
                "volumeDeleteWorkspace",
                "volumeMissingWorkspace",
                "volumeMissingSkills",
                "volumeState",
                "volumeDeleteState",
                "volumeMissingState",
              ]
            : ["egressServing", "running", "remove", "removed", ...dropNetwork],
      );
      route.attest = async () => ({ ...proof, image: changed.image, runtime: changed.runtime });
      const op: DockerWork =
        method === "suspend" || method === "destroyFileSystem"
          ? { method }
          : method === "destroy"
            ? { method, fence: "9" }
            : { method, name: FS, fence: "9" };
      await expect(work(op, changed).run()).resolves.toEqual({ value: null });
      endpoint.done();
    },
  );

  it("destroys by name with force, keeps the volumes and confirms the removal", async () => {
    for (const op of [
      { method: "destroy", fence: "9" },
      { method: "destroy", fence: null },
      { method: "destroyByName", name: FS, fence: "10" },
    ] as const) {
      const { endpoint, work } = harness([
        "egressServing",
        "running",
        "remove",
        "removed",
        ...dropNetwork,
      ]);
      await expect(work(op).run()).resolves.toEqual({ value: null });
      endpoint.done();
    }
    const missing = harness(["egressMissing", "removed", "egressMissing", "netDeviceMissing"]);
    await expect(missing.work({ method: "destroy", fence: "9" }).run()).resolves.toEqual({
      value: null,
    });
    missing.endpoint.done();
  });

  it("refuses a stale fence, a replacement and a foreign name without removing anything", async () => {
    const stale = harness(["egressMissing", "running"]);
    await expect(stale.work({ method: "destroy", fence: "8" }).run()).rejects.toBeInstanceOf(
      StaleFenceError,
    );
    stale.endpoint.done();
    // A proxy a newer holder published refuses before the instance is touched.
    const published = harness(["egressServingNewer"]);
    await expect(published.work({ method: "destroy", fence: "9" }).run()).rejects.toBeInstanceOf(
      StaleFenceError,
    );
    published.endpoint.done();
    const replaced = harness(["egressMissing", "running"], (step, v) =>
      step === "running" ? { ...(v as object), Id: "e".repeat(64) } : v,
    );
    await expect(replaced.work({ method: "destroy", fence: "9" }).run()).rejects.toThrow();
    replaced.endpoint.done();
    const foreign = harness(["egressMissing", "running"], (step, v) => {
      if (step !== "running") return v;
      const info = structuredClone(v) as Inspect;
      info.Config.Labels.owner = "someone";
      return info;
    });
    await expect(
      foreign.work({ method: "destroyByName", name: FS, fence: null }).run(),
    ).rejects.toThrow();
    foreign.endpoint.done();
    const named = harness();
    await expect(
      named.work({ method: "destroyByName", name: CONTAINER, fence: null }).run(),
    ).rejects.toThrow();
    named.endpoint.done();
  });
});

describe("files", () => {
  const values = {
    readFile: { data: Buffer.from("ok\n"), truncated: true },
    writeFile: null,
    stat: { size: 3, isDir: false },
    list: {
      entries: [
        { name: "a.txt", isDir: false },
        { name: "src", isDir: true },
      ],
      truncated: false,
    },
    scan: [{ path: "/workspace/app", suggestedName: "app" }],
  };
  it.each(Object.entries(file))("%s runs as one attached agent call", async (name, op) => {
    const { endpoint, work } = harness([...networked(name), "running", ...agent(name)]);
    await expect(work(op).run()).resolves.toEqual({
      value: values[name as keyof typeof values],
    });
    endpoint.done();
  });

  it.each([
    ["a slash", [{ path: "/workspace/app", suggestedName: "a/b" }]],
    ["a parent step", [{ path: "/workspace/app", suggestedName: ".." }]],
    ["a hidden parent step", [{ path: "/workspace/app", suggestedName: "x..y" }]],
    ["an overlong name", [{ path: "/workspace/app", suggestedName: "a".repeat(256) }]],
    ["only control characters", [{ path: "/workspace/app", suggestedName: "\u0007\u001b" }]],
  ])("refuses a scan suggestion with %s", async (_, value) => {
    const { endpoint, work } = harness(["running", ...agent("scan")], (step, answer) =>
      step === "scanAttach" ? { ...(answer as object), value } : answer,
    );
    await expect(work(file.scan).run()).rejects.toThrow();
    endpoint.done();
  });

  it("strips control characters from a scan suggestion", async () => {
    const { endpoint, work } = harness(["running", ...agent("scan")], (step, answer) =>
      step === "scanAttach"
        ? {
            ...(answer as object),
            value: [{ path: "/workspace/app", suggestedName: "a\u0000p\u001b[31mp\u0085\u007f" }],
          }
        : answer,
    );
    await expect(work(file.scan).run()).resolves.toEqual({
      value: [{ path: "/workspace/app", suggestedName: "ap[31mp" }],
    });
    endpoint.done();
  });

  it.each([
    ["an overlong name", "a".repeat(256)],
    ["a control character", "a\u001bb"],
    ["a C1 control character", "a\u0085b"],
  ])("refuses a list entry with %s", async (_, name) => {
    const { endpoint, work } = harness(["running", ...agent("list")], (step, answer) =>
      step === "listAttach"
        ? { ...(answer as object), value: { entries: [{ name, isDir: false }], truncated: false } }
        : answer,
    );
    await expect(work(file.list).run()).rejects.toThrow();
    endpoint.done();
  });

  it("starts a paused instance first, and throws SandboxGoneError for a missing or stopped one", async () => {
    const paused = harness(["egressServing", "paused", "unpause", "running", ...agent("stat")]);
    await expect(paused.work(file.stat).run()).resolves.toEqual({
      value: { size: 3, isDir: false },
    });
    paused.endpoint.done();
    for (const step of ["removed", "exited"] as const) {
      const { endpoint, work } = harness(["egressServing", step]);
      await expect(work(file.readFile).run()).rejects.toBeInstanceOf(SandboxGoneError);
      endpoint.done();
    }
  });

  it("uses skills.sync only for a trusted skills preparation write", async () => {
    const { endpoint, work } = harness();
    const sync = { ...file.writeFile, writeRoots: "instance" as const };
    await expect(work(sync, profile, false, true).run()).rejects.toThrow("skills");
    await expect(
      work({ ...sync, path: "/skills2/a.txt" }, profile, false, true).run(),
    ).rejects.toThrow("skills");
    await expect(
      work(
        { ...sync, path: "/skills/demo/a.txt", writeRoots: ["/workspace"] },
        profile,
        false,
        true,
      ).run(),
    ).rejects.toBeInstanceOf(SandboxScopeDeniedError);
    expect(endpoint.requests).toEqual([]);
  });

  it("writes a prepared skill through the root verb", async () => {
    const { endpoint, work } = harness(["egressServing", "running", ...agent("skillsSync")]);
    const sync = { ...file.writeFile, writeRoots: "instance" as const };
    await expect(
      work({ ...sync, path: "/skills/demo/a.txt" }, profile, false, true).run(),
    ).resolves.toEqual({
      value: null,
    });
    endpoint.done();
  });

  it("refuses a write outside the write roots and bad paths without sending", async () => {
    const { endpoint, work } = harness();
    await expect(
      work({ ...file.writeFile, writeRoots: ["/workspace/src"] }).run(),
    ).rejects.toBeInstanceOf(SandboxScopeDeniedError);
    await expect(work({ ...file.writeFile, writeRoots: [] }).run()).rejects.toBeInstanceOf(
      SandboxScopeDeniedError,
    );
    // A root is a path prefix by segments, never by characters.
    await expect(
      work({ ...file.writeFile, path: "/workspace2/a", writeRoots: ["/workspace"] }).run(),
    ).rejects.toBeInstanceOf(SandboxScopeDeniedError);
    for (const path of ["relative", "/workspace/../etc", "/workspace/./a", "/workspace/", "//a"])
      await expect(work({ ...file.stat, path }).run()).rejects.toThrow();
    await expect(work({ ...file.readFile, maxBytes: 8 * 1024 * 1024 + 1 }).run()).rejects.toThrow();
    await expect(work({ ...file.list, limit: 1001 }).run()).rejects.toThrow();
    expect(endpoint.requests).toEqual([]);
  });

  it("writes anywhere in the instance under instance rules", async () => {
    const { endpoint, work } = harness(["egressServing", "running", ...agent("writeFile")]);
    await expect(work({ ...file.writeFile, writeRoots: "instance" }).run()).resolves.toEqual({
      value: null,
    });
    endpoint.done();
  });

  it.each([
    ["readFile", { bytes: "b2sKb2sK", truncated: false }],
    ["readFile", { bytes: "b2s*", truncated: false }],
    ["readFile", { bytes: "b2sK" }],
    ["writeFile", { written: 2 }],
    ["stat", { size: -1, isDir: false }],
    ["stat", { size: 3 }],
    ["list", { entries: [{ name: "a/b", isDir: false }], truncated: false }],
    ["list", { entries: [{ name: "..", isDir: true }], truncated: false }],
    ["list", { entries: Array(11).fill({ name: "a", isDir: false }), truncated: true }],
    ["scan", [{ path: "/etc", suggestedName: "etc" }]],
    ["scan", [{ path: "/workspace/../x", suggestedName: "x" }]],
  ] as const)("refuses a %s answer %j", async (name, value) => {
    const { endpoint, work } = harness(
      [...networked(name), "running", ...agent(name)],
      (step, reply) => (step === `${name}Attach` ? { ...(reply as object), value } : reply),
    );
    await expect(work(file[name]).run()).rejects.toThrow();
    endpoint.done();
  });
});

const TAG2 = "01d1a949-e568-7000-8000-000000000008";
const rules = {
  writeRoots: "instance" as const,
  publicNetwork: allowed,
  privateHosts: [],
};
const command = {
  command: "echo ok",
  env: { A: "1" },
  timeoutMs: 5000,
  maxOutputBytes: 1000,
  tag: TAG,
  rules,
};
const secretEnv = { TOKEN: () => secrets.execToken };
const exec = (req: object = {}, extra: object = {}) =>
  ({
    method: "exec",
    req: { ...command, ...req },
    secretEnv,
    networkFence: "9",
    ...extra,
  }) as DockerWork;
const background = {
  outputPath: "/workspace/.out/task.log",
  retainUntilMs: NOW + 3_600_000,
  taskId: "bt_abcdef",
};

describe("commands", () => {
  it("requires a proxy before dispatching a command", async () => {
    const { endpoint, work } = harness(["egressMissing"]);
    await expect(work(exec()).run()).rejects.toBeInstanceOf(NetworkRepublishRequiredError);
    endpoint.done();
  });

  it.each([undefined, "", "::1", "proxy.invalid", "10.1.2.999"])(
    "refuses an invalid internal proxy IPv4 %s before dispatch",
    async (IPAddress) => {
      const { endpoint, work } = harness(["egressServing"], (_, v) => {
        (v as Inspect).NetworkSettings.Networks[NETWORK] = { IPAddress };
        return v;
      });
      await expect(work(exec()).run()).rejects.toThrow("IPv4");
      endpoint.done();
    },
  );

  it.each([
    ["172.21.0.3", "172.20.0.0/16"],
    ["127.0.0.2", "127.0.0.0/8"],
    ["0.0.0.0", "0.0.0.0/8"],
    ["169.254.1.2", "169.254.0.0/16"],
    ["172.20.0.3", "bad"],
    ["172.20.0.3", undefined],
  ])("refuses proxy %s with inspected subnet %s", async (IPAddress, Subnet) => {
    const { endpoint, work } = harness(["egressServing", "netDevice"], (step, v) => {
      if (step === "egressServing")
        (v as Inspect).NetworkSettings.Networks[NETWORK] = { IPAddress };
      if (step === "netDevice")
        Object.assign(v as object, {
          IPAM: { Driver: "default", Config: [Subnet ? { Subnet } : {}] },
        });
      return v;
    });
    await expect(work(exec()).run()).rejects.toThrow("IPv4");
    endpoint.done();
  });

  it.each(["exec", "startBackground"])(
    "refuses malformed UTF-16 stdin before %s publication",
    async (method) => {
      const { endpoint, work } = harness();
      const op = exec(method === "exec" ? {} : { background }, {
        method,
        secureInput: () => "private-\ud800",
      });
      const error = await work(op, profile, true)
        .run()
        .catch((e: unknown) => e);
      expect(String(error)).toMatch(/valid Unicode/i);
      expect(String(error)).not.toContain("private");
      expect(endpoint.requests).toEqual([]);
    },
  );

  it("refuses a whole frame over 8 MiB + 64 KiB before exec creation without echoing input", async () => {
    const { endpoint, work } = harness();
    const input = `private-${"x".repeat((8_454_144 * 3) / 4 - 12)}`;
    const error = await work(
      exec({}, { secureInput: () => input, networkFence: "10" }),
      profile,
      true,
    )
      .run()
      .catch((e: unknown) => e);
    expect(String(error)).toMatch(/reduce.*input/i);
    expect(String(error)).not.toContain("private-");
    expect(String(error)).not.toContain("cHJpdmF0");
    expect(endpoint.requests).toEqual([]);
    endpoint.done();
  });

  it("starts a foreground command detached, follows its status and reads its output", async () => {
    const { endpoint, work } = harness([
      "egressServing",
      "netDevice",
      "running",
      ...agent("exec"),
      ...agent("statusRunning"),
      ...agent("statusExited"),
      ...agent("tailFirst"),
      ...agent("tailEnd"),
    ]);
    await expect(work(exec()).run()).resolves.toEqual({
      value: { exitCode: 0, timedOut: false, stdout: "ok\n", stderr: "warn\n", truncated: false },
    });
    endpoint.done();
    // The secret reached the agent only inside its frame: the record keeps the marker.
    expect(JSON.stringify(endpoint.requests)).not.toContain(secrets.execToken);
    expect(JSON.stringify(endpoint.requests)).toContain('"$secret":"execToken"');
  });

  it("starts a paused instance first, and reports a command its time limit ended", async () => {
    const { endpoint, work } = harness([
      "egressServing",
      "netDevice",
      "paused",
      "unpause",
      "running",
      ...agent("exec"),
      ...agent("statusTimedOut"),
      ...agent("tailFirst"),
      ...agent("tailEnd"),
    ]);
    await expect(work(exec()).run()).resolves.toEqual({
      value: { exitCode: null, timedOut: true, stdout: "ok\n", stderr: "warn\n", truncated: false },
    });
    endpoint.done();
  });

  it("follows a repeated tag's first start (a retry after a lost reply)", async () => {
    const { endpoint, work } = harness([
      "egressServing",
      "netDevice",
      "running",
      ...agent("execAgain"),
      ...agent("statusExited"),
      ...agent("tailFirst"),
      ...agent("tailEnd"),
    ]);
    await expect(work(exec()).run()).resolves.toEqual({
      value: { exitCode: 0, timedOut: false, stdout: "ok\n", stderr: "warn\n", truncated: false },
    });
    endpoint.done();
  });

  it.each([
    [
      "write roots",
      exec({ rules: { ...rules, writeRoots: ["/workspace"] } }),
      SandboxScopeDeniedError,
    ],
    ["a private host", exec({ rules: { ...rules, privateHosts: [{ host: "db" }] } }), Error],
    ["outside the sandbox", exec({ rules: { ...rules, outsideSandbox: true } }), Error],
    ["a tag that is not a UUIDv7", exec({ tag: "01941f29-7c00-4000-8000-000000000001" }), Error],
    ["background fields", exec({ background }), Error],
    ["an invalid variable name", exec({ env: { "A=B": "1" } }), Error],
    ["a NUL in a value", exec({ env: { A: "x\0y" } }), Error],
    ["a secret named like a variable", exec({ env: { TOKEN: "plain" } }), Error],
    ["an empty command", exec({ command: "" }), Error],
    ["a relative directory", exec({ cwd: "workspace" }), Error],
    ["no time limit", exec({ timeoutMs: 0 }), Error],
  ])("refuses %s before any request", async (_, op, kind) => {
    const { endpoint, work } = harness();
    const error = await work(op)
      .run()
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(kind);
    expect(endpoint.requests).toEqual([]);
  });

  it("refuses a command whose record is gone while it is followed", async () => {
    const { endpoint, work } = harness([
      "egressServing",
      "netDevice",
      "running",
      ...agent("exec"),
      ...agent("statusTooOld"),
    ]);
    await expect(work(exec()).run()).rejects.toThrow("record is missing");
    endpoint.done();
  });

  it.each([
    ["an exit code that is text", { state: "exited", exitCode: "0" }],
    ["a timeout with an exit code", { state: "exited", exitCode: 0, timedOut: true }],
    ["no exit code", { state: "exited" }],
    ["an extra field", { state: "running", pid: 1 }],
    ["another state", { state: "lost" }],
  ])("refuses a status answer with %s", async (_, value) => {
    const { endpoint, work } = harness(
      ["egressServing", "netDevice", "running", ...agent("exec"), ...agent("statusExited")],
      (step, v) => (step === "statusExitedAttach" ? { t: "result", ok: true, value } : v),
    );
    await expect(work(exec()).run()).rejects.toThrow();
    endpoint.done();
  });

  it("starts a background command with its retention and answers when it started", async () => {
    const { endpoint, work } = harness([
      "egressServing",
      "netDevice",
      "running",
      ...agent("backgroundStart"),
    ]);
    await expect(
      work({
        method: "startBackground",
        secureInput: () => "aé\0",
        req: { ...command, background },
        secretEnv,
        networkFence: "9",
      } as DockerWork).run(),
    ).resolves.toEqual({ value: { startedAt: "2026-12-19T00:00:00.000Z" } });
    endpoint.done();
  });

  it("reads a status and a window on a running instance only, never starting one", async () => {
    const status = harness(["running", ...agent("statusRunning")]);
    await expect(status.work({ method: "backgroundStatus", tag: TAG }).run()).resolves.toEqual({
      value: { state: "running" },
    });
    status.endpoint.done();
    const tail = harness(["running", ...agent("backgroundTail")]);
    await expect(
      tail.work({ method: "backgroundTail", tag: TAG, fromByte: 3, maxBytes: 16 }).run(),
    ).resolves.toEqual({ value: { stdout: "", stderr: "warn\n", nextByte: 8, truncated: false } });
    tail.endpoint.done();
    for (const state of ["paused", "exited"] as const) {
      const quiet = harness([state, state]);
      await expect(quiet.work({ method: "backgroundStatus", tag: TAG }).run()).resolves.toEqual({
        value: { state: "exited", exitCode: null },
      });
      await expect(
        quiet.work({ method: "backgroundTail", tag: TAG, fromByte: 3, maxBytes: 16 }).run(),
      ).resolves.toEqual({ value: { stdout: "", stderr: "", nextByte: 3, truncated: false } });
      quiet.endpoint.done();
    }
    const gone = harness(["removed"]);
    await expect(gone.work({ method: "backgroundStatus", tag: TAG }).run()).rejects.toBeInstanceOf(
      SandboxGoneError,
    );
    gone.endpoint.done();
  });

  it.each([
    ["a window past maxBytes", { chunks: [], next: 30, done: true, truncated: false }],
    ["a window behind its start", { chunks: [], next: 2, done: true, truncated: false }],
    [
      "text without bytes",
      { chunks: [{ stream: "stdout", text: "x" }], next: 3, done: true, truncated: false },
    ],
    [
      "another stream",
      { chunks: [{ stream: "stdin", text: "x" }], next: 4, done: true, truncated: false },
    ],
  ])("refuses a tail answer with %s", async (_, value) => {
    const { endpoint, work } = harness(["running", ...agent("backgroundTail")], (step, v) =>
      step === "backgroundTailAttach" ? { t: "result", ok: true, value } : v,
    );
    await expect(
      work({ method: "backgroundTail", tag: TAG, fromByte: 3, maxBytes: 16 }).run(),
    ).rejects.toThrow();
    endpoint.done();
  });

  it("kills tags under their supervisors and answers only the requested tags", async () => {
    const { endpoint, work } = harness(["running", ...agent("kill")]);
    await expect(work({ method: "kill", tags: [TAG, TAG2] }).run()).resolves.toEqual({
      value: { killed: [TAG], stopped: [TAG, TAG2] },
    });
    endpoint.done();
    for (const value of [
      { killed: [TAG], stopped: [] },
      { killed: [], stopped: ["01d1a949-e568-7000-8000-000000000009"] },
      { killed: [], stopped: [TAG, TAG] },
    ]) {
      const hostile = harness(["running", ...agent("kill")], (step, v) =>
        step === "killAttach" ? { t: "result", ok: true, value } : v,
      );
      await expect(hostile.work({ method: "kill", tags: [TAG, TAG2] }).run()).rejects.toThrow();
      hostile.endpoint.done();
    }
  });

  it("kills with the pinned images missing and never pulls", async () => {
    const { endpoint, route, work } = harness(["running", ...agent("killOne")]);
    route.attest = vi.fn(async () => ({ ...proof, imagesReady: false }));
    await expect(work({ method: "kill", tags: [TAG] }).run()).resolves.toEqual({
      value: { killed: [TAG], stopped: [TAG] },
    });
    endpoint.done();
  });

  it("acknowledges no tag on a paused instance, and throws on a gone one", async () => {
    const paused = harness(["paused"]);
    await expect(paused.work({ method: "kill", tags: [TAG] }).run()).resolves.toEqual({
      value: { killed: [], stopped: [] },
    });
    paused.endpoint.done();
    const gone = harness(["removed"]);
    await expect(gone.work({ method: "kill", tags: [TAG] }).run()).rejects.toBeInstanceOf(
      SandboxGoneError,
    );
    gone.endpoint.done();
  });

  it.each([
    ["no tag", []],
    ["a repeated tag", [TAG, TAG]],
    ["a tag that is not a UUIDv7", ["bt_abcdef"]],
    ["too many tags", Array.from({ length: 1001 }, () => TAG)],
  ])("refuses a kill with %s before any request", async (_, tags) => {
    const { endpoint, work } = harness();
    await expect(work({ method: "kill", tags }).run()).rejects.toThrow();
    expect(endpoint.requests).toEqual([]);
  });
});

/** A publication's steps up to the proxy's start, after its inspect (`found` on a replacement). */
const republish = (key: "" | "Wide" | "Narrow", found: boolean): StepName[] => [
  "netEgress",
  "netDevice",
  ...(found ? (["egressRemoveId", "egressMissing"] as const) : []),
  `egressCreate${key}`,
  `egressCreated${key}`,
  "egressStart",
];
const statOp = (publicNetwork: object, networkFence = "9") =>
  ({ ...file.stat, publicNetwork, networkFence }) as DockerWork;
const sentPaths = (endpoint: { requests: unknown[] }) =>
  (endpoint.requests as { method?: string; path?: string }[]).map((r) => `${r.method} ${r.path}`);

describe("egress (C4b)", () => {
  it("publishes a missing network under the exclusive lease: networks, proxy checked, probe", async () => {
    const { endpoint, work } = harness([
      "egressMissing",
      "netEgressMissing",
      "netEgressCreate",
      "netEgress",
      "netDeviceMissing",
      "netDeviceCreate",
      "netDevice",
      "egressCreate",
      "egressCreated",
      "egressStart",
      "egressStarting",
      "egressServing",
      "running",
      ...agent("stat"),
    ]);
    const { call, run } = work(file.stat, profile, true);
    await expect(run()).resolves.toEqual({ value: { size: 3, isDir: false } });
    endpoint.done();
    expect(call.check).toHaveBeenCalled();
  });

  it.each([
    ["a missing proxy", "egressMissing", net],
    ["other rules", "egressServing", { publicNetwork: { allowlist: ["other.example"] } }],
    ["a lower published fence", "egressServingOld", net],
    ["a proxy still starting", "egressStarting", net],
  ] as const)(
    "refuses a shared call on %s, typed, after the proxy's inspect alone",
    async (_, at, change) => {
      const { endpoint, work } = harness([at]);
      const error = await work({ ...file.stat, ...change } as DockerWork)
        .run()
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(NetworkRepublishRequiredError);
      expect(isNetworkRepublishRequired(error)).toBe(true);
      // Nothing ran: a not-sent refusal the kernel answers with one upgrade.
      expect(isDeviceRequestNotSent(error)).toBe(true);
      expect(error).toMatchObject({ networkFence: "9" });
      expect(sentPaths(endpoint)).toEqual([`GET /v1.44/containers/${EGRESS}/json`]);
      endpoint.done();
    },
  );

  it("throws StaleFenceError for a proxy a newer holder published, shared or exclusive", async () => {
    for (const exclusive of [false, true]) {
      const { endpoint, work } = harness(["egressServingNewer"]);
      const error = await work(file.stat, profile, exclusive)
        .run()
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(StaleFenceError);
      expect(error).toMatchObject({ current: 10 });
      endpoint.done();
    }
  });

  it("refuses a healthy replacement with no internal IPv4 under the exclusive lease", async () => {
    const { endpoint, work } = harness(
      ["egressServing", ...republish("Narrow", true), "egressServingNarrow"],
      (step, v) => {
        if (step === "egressServingNarrow") (v as Inspect).NetworkSettings.Networks[NETWORK] = {};
        return v;
      },
    );
    await expect(
      work(
        exec({ rules: { ...rules, publicNetwork: { allowlist: [] } } }, { networkFence: "10" }),
        profile,
        true,
      ).run(),
    ).rejects.toThrow("IPv4");
    endpoint.done();
  });

  it("uses the replacement IPv4 on the command that republishes", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const { endpoint, work } = harness([
      "egressServing",
      ...republish("Narrow", true),
      "egressServingNarrow",
      "netDevice",
      "running",
      "execExec",
      "execExecInspect",
      "republishedAttach",
      ...agent("statusExited"),
      ...agent("tailFirst"),
      ...agent("tailEnd"),
    ]);
    await work(
      exec({ rules: { ...rules, publicNetwork: { allowlist: [] } } }, { networkFence: "10" }),
      profile,
      true,
    ).run();
    endpoint.done();
  });

  it("a widening republishes exactly once; the next ordinary exec runs on its first use", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const wide = { allowlist: ["widened.example", "example.com"] };
    const { endpoint, work } = harness([
      "egressServing",
      ...republish("Wide", true),
      "egressServingWide",
      "running",
      ...agent("stat"),
      "egressServingWide",
      "netDevice",
      "running",
      "execExec",
      "execExecInspect",
      "republishedAttach",
      ...agent("statusExited"),
      ...agent("tailFirst"),
      ...agent("tailEnd"),
    ]);
    await work(statOp(wide, "10"), profile, true).run();
    await expect(
      work(exec({ rules: { ...rules, publicNetwork: wide } }, { networkFence: "10" })).run(),
    ).resolves.toMatchObject({ value: { exitCode: 0 } });
    endpoint.done();
    const creates = sentPaths(endpoint).filter((p) => p === "POST /v1.44/containers/create");
    expect(creates).toHaveLength(1);
  });

  it("a narrowing deletes the proxy, cutting its connections; the exec then runs under the new list", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const none = { allowlist: [] };
    const { endpoint, work } = harness([
      "egressServing",
      ...republish("Narrow", true),
      "egressServingNarrow",
      "running",
      ...agent("stat"),
      "egressServingNarrow",
      "netDevice",
      "running",
      "execExec",
      "execExecInspect",
      "republishedAttach",
      ...agent("statusExited"),
      ...agent("tailFirst"),
      ...agent("tailEnd"),
    ]);
    await work(statOp(none, "10"), profile, true).run();
    await work(exec({ rules: { ...rules, publicNetwork: none } }, { networkFence: "10" })).run();
    endpoint.done();
    const paths = sentPaths(endpoint);
    const removed = paths.indexOf(`DELETE /v1.44/containers/${EGRESS_ID}`);
    expect(removed).toBeGreaterThan(0);
    expect(removed).toBeLessThan(paths.indexOf("POST /v1.44/containers/create"));
    const created = (endpoint.requests as { body?: { Env?: string[] } }[]).find((r) => r.body?.Env);
    expect(created?.body?.Env).toContain("ALLOW_HOSTS=[]");
  });

  it.each([
    ["a network with an exit", (v: Record<string, unknown>) => ({ ...v, Internal: false })],
    [
      "a host gateway",
      (v: Record<string, unknown>) => ({
        ...v,
        Options: { "com.docker.network.enable_ipv4": "true" },
      }),
    ],
    ["IPv6", (v: Record<string, unknown>) => ({ ...v, EnableIPv6: true })],
    ["another owner", (v: Record<string, unknown>) => ({ ...v, Labels: {} })],
  ])(
    "refuses to republish onto a device network with %s, before the proxy is deleted",
    async (_, edit) => {
      const { endpoint, work } = harness(["egressServing", "netEgress", "netDevice"], (step, v) =>
        step === "netDevice" ? edit(v as Record<string, unknown>) : v,
      );
      await expect(work(statOp({ allowlist: [] }, "10"), profile, true).run()).rejects.toThrow();
      endpoint.done();
      expect(sentPaths(endpoint).some((p) => p.startsWith("DELETE"))).toBe(false);
    },
  );

  type Egress = Inspect & { Config: { Env: string[]; Healthcheck: Record<string, unknown> } };
  const edits: [string, (info: Egress) => void][] = [
    ["privileged", (i) => (i.HostConfig.Privileged = true)],
    ["an added capability", (i) => (i.HostConfig.CapAdd = ["NET_ADMIN"])],
    ["the builtin seccomp", (i) => (i.HostConfig.SecurityOpt = ["no-new-privileges"])],
    ["a host network", (i) => (i.HostConfig.NetworkMode = "host")],
    ["a third network", (i) => (i.NetworkSettings.Networks.bridge = {})],
    ["no internal network", (i) => delete i.NetworkSettings.Networks[NETWORK]],
    ["a mount", (i) => (i.HostConfig.Mounts = [{ Type: "volume", Source: `${FS}-ws` }])],
    ["a bind", (i) => (i.HostConfig.Binds = ["/:/host"])],
    ["a writable root", (i) => (i.HostConfig.ReadonlyRootfs = false)],
    ["more memory", (i) => (i.HostConfig.Memory = 2 * 134217728)],
    ["an unknown HostConfig field", (i) => (i.HostConfig.FutureField = { on: true })],
    ["another user", (i) => (i.Config.User = "0")],
    ["another image", (i) => (i.Config.Image = image)],
    ["another probe", (i) => (i.Config.Healthcheck = { Test: ["NONE"] })],
    ["an extra label", (i) => (i.Config.Labels.extra = "x")],
    ["another fence label", (i) => (i.Config.Labels.fence = "8")],
    ["another list", (i) => (i.Config.Env[4] = 'ALLOW_HOSTS=["evil.example"]')],
    ["another device", (i) => (i.Config.Labels.device = "cap-device-other")],
    ["another name", (i) => (i.Name = "/cap-device-other-egress")],
  ];
  it.each(edits)("refuses %s on the created proxy and never starts it", async (_, edit) => {
    const { endpoint, work } = harness(
      [
        "egressMissing",
        "netEgress",
        "netDevice",
        "egressCreate",
        "egressCreated",
        "egressRemoveId",
      ],
      (step, value) => {
        if (step !== "egressCreated") return value;
        const info = structuredClone(value) as Egress;
        edit(info);
        return info;
      },
    );
    await expect(work(file.stat, profile, true).run()).rejects.toThrow();
    endpoint.done();
  });

  it("refuses a proxy whose probe fails, and one that stops", async () => {
    for (const health of ["unhealthy", "stopped"]) {
      const { endpoint, work } = harness(
        ["egressMissing", ...republish("", false), "egressStarting", "egressRemoveId"],
        (step, value) => {
          if (step !== "egressStarting") return value;
          const info = structuredClone(value) as Egress;
          if (health === "stopped")
            info.State = { Status: "exited", Running: false, Paused: false };
          else info.State.Health = { Status: "unhealthy", FailingStreak: 3, Log: [] };
          return info;
        },
      );
      await expect(work(file.stat, profile, true).run()).rejects.toThrow("egress proxy");
      endpoint.done();
    }
  });

  describe("a lease lost mid-publication (review M1)", () => {
    /** A republication whose lease is lost once the step `at` was answered (never if absent). */
    function losing(steps: StepName[], at?: StepName, edit?: Hostile) {
      let lost = false;
      const h = harness(steps, (step, value) => {
        const v = edit ? edit(step, value) : value;
        if (step === at) lost = true;
        return v;
      });
      const w = h.work(statOp({ allowlist: [] }, "10"), profile, true);
      vi.mocked(w.call.check).mockImplementation(async () => {
        if (lost) throw new Error("lease lost");
      });
      return { ...h, run: w.run };
    }
    const deletes = (endpoint: { requests: unknown[] }) =>
      sentPaths(endpoint).filter((p) => p.startsWith("DELETE"));

    it("before the delete: nothing is deleted or created", async () => {
      const { endpoint, run } = losing(["egressServing", "netEgress", "netDevice"], "netDevice");
      await expect(run()).rejects.toThrow("lease lost");
      endpoint.done();
      expect(deletes(endpoint)).toEqual([]);
    });

    it("the inspected proxy already removed by a newer holder: aborts, never deletes by name", async () => {
      const { endpoint, run } = losing([
        "egressServing",
        "netEgress",
        "netDevice",
        "egressRemoveIdGone",
      ]);
      await expect(run()).rejects.toBeInstanceOf(StaleFenceError);
      endpoint.done();
      expect(deletes(endpoint)).toEqual([`DELETE /v1.44/containers/${EGRESS_ID}`]);
      expect(sentPaths(endpoint)).not.toContain("POST /v1.44/containers/create");
    });

    it("a newer holder's proxy under the name after the delete survives: no create", async () => {
      const { endpoint, run } = losing([
        "egressServing",
        "netEgress",
        "netDevice",
        "egressRemoveId",
        "egressServingNewer",
      ]);
      await expect(run()).rejects.toBeInstanceOf(StaleFenceError);
      endpoint.done();
      expect(deletes(endpoint)).toEqual([`DELETE /v1.44/containers/${EGRESS_ID}`]);
      expect(sentPaths(endpoint)).not.toContain("POST /v1.44/containers/create");
    });

    it("between the delete and the create: nothing is created", async () => {
      const { endpoint, run } = losing(
        ["egressServing", "netEgress", "netDevice", "egressRemoveId", "egressMissing"],
        "egressMissing",
      );
      await expect(run()).rejects.toThrow("lease lost");
      endpoint.done();
      expect(sentPaths(endpoint)).not.toContain("POST /v1.44/containers/create");
    });

    it.each([
      ["after the create", "egressCreatedNarrow", ["egressRemoveId"]],
      ["after the healthy wait", "egressServingNarrow", ["egressRemoveId"]],
    ] as const)(
      "%s: the created proxy is removed by its Id, failing closed",
      async (_, at, tail) => {
        const steps: StepName[] = [
          "egressServing",
          ...republish("Narrow", true),
          "egressServingNarrow",
          ...tail,
        ];
        // lost at the create's inspect: no start is sent
        const { endpoint, run } = losing(
          at === "egressCreatedNarrow"
            ? steps.filter((s) => s !== "egressStart" && s !== "egressServingNarrow")
            : steps,
          at,
        );
        await expect(run()).rejects.toThrow("lease lost");
        endpoint.done();
        const paths = sentPaths(endpoint);
        expect(paths.at(-1)).toBe(`DELETE /v1.44/containers/${EGRESS_ID}`);
        if (at === "egressCreatedNarrow")
          expect(paths).not.toContain(`POST /v1.44/containers/${EGRESS}/start`);
      },
    );
  });

  it("creates the network before the instance on a fresh device", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const at = createSteps.indexOf("egressServing");
    const { endpoint, work } = harness([
      ...createSteps.slice(0, at),
      "egressMissing",
      ...republish("", false),
      ...createSteps.slice(at),
    ]);
    await expect(work({ method: "create", publicNetwork: allowed }, fresh).run()).resolves.toEqual({
      value: { resourceId: RESOURCE },
    });
    endpoint.done();
    const paths = sentPaths(endpoint);
    expect(paths.indexOf("POST /v1.44/containers/create")).toBeLessThan(
      paths.lastIndexOf("POST /v1.44/containers/create"),
    );
  });

  it("refuses open network on a device that refuses it, and an unsendable list, before any request", async () => {
    const { endpoint, work } = harness();
    const refusing = { ...profile, egress: { ...profile.egress, refuseOpenNetwork: true } };
    await expect(work(statOp("open" as never), refusing).run()).rejects.toBeInstanceOf(
      SandboxScopeDeniedError,
    );
    const label = (c: string) => c.repeat(60);
    const long = Array.from(
      { length: 100 },
      (_, n) => `h${n}.${label("a")}.${label("b")}.${label("c")}.${"d".repeat(50)}.example`,
    );
    await expect(work(statOp({ allowlist: long })).run()).rejects.toThrow("too long");
    await expect(work({ ...file.stat, networkFence: "-1" } as DockerWork).run()).rejects.toThrow();
    await expect(
      work({ ...file.stat, publicNetwork: { allowlist: ["not a host"] } } as DockerWork).run(),
    ).rejects.toThrow();
    expect(endpoint.requests).toEqual([]);
    expect(MAX_CREATE_BODY).toBe(MAX_REQUEST_BODY);
  });
});

describe("dispatch admission", () => {
  it("rejects step overrides, hidden keys and other ids before any request", async () => {
    const { endpoint, work } = harness();
    for (const op of [{ method: "create", publicNetwork: allowed }, file.readFile] as const) {
      const { step, run } = work(op, op.method === "create" ? fresh : profile);
      for (const extra of [
        { localIds: ["c7"] },
        { localIds: ["opaque", "opaque"] },
        { step: "other" },
        { localIds: [{ id: "opaque" }] },
        { unknown: undefined },
      ])
        await expect(run({ ...step, ...(extra as object) })).rejects.toThrow();
      await expect(
        run(Object.defineProperty({ ...step }, "extra", { value: 1 })),
      ).rejects.toThrow();
    }
    expect(endpoint.requests).toHaveLength(0);
  });

  it("requires the attested engine, deployment, origin, image and runtime before any request", async () => {
    for (const key of ["engineId", "deploymentId", "origin", "image", "runtime", "imagesReady"]) {
      const { route, work, endpoint } = harness();
      route.attest = async () => ({ ...proof, [key]: undefined });
      await expect(
        work({ method: "create", publicNetwork: allowed }, fresh).run(),
      ).rejects.toThrow();
      expect(endpoint.requests).toEqual([]);
    }
  });

  it.each([
    ["a device ID that is not a UUID", { identity: { ...identity, deviceId: "d7" } }],
    ["a container ID that is not Docker's", { identity: { ...identity, resourceId: "c7" } }],
    ["an unpinned image", { image: "registry.invalid/sandbox:latest" }],
    ["a short agent digest", { agentDigest: "d".repeat(63) }],
    ["a memory that is not whole MiB", { memory: 536870913 }],
    ["the local driver named", { volumeDriver: "local" }],
    ["a shared allocation", { fileSystem: { allocationId: uid(4) } }],
  ])("refuses a profile with %s before any request", async (_, change) => {
    const { endpoint, work } = harness();
    await expect(
      work(file.stat, { ...profile, ...change } as DockerProfile).run(),
    ).rejects.toThrow();
    expect(endpoint.requests).toEqual([]);
  });

  it("refuses a create for a bound instance and work for an unbound one", async () => {
    const { endpoint, work } = harness();
    await expect(work({ method: "create", publicNetwork: allowed }).run()).rejects.toThrow();
    await expect(work(file.stat, fresh).run()).rejects.toThrow();
    expect(endpoint.requests).toEqual([]);
  });

  it("rechecks authority after each Engine answer", async () => {
    const { endpoint, work } = harness(["egressServing"]);
    const { call, run } = work(file.stat);
    Object.assign(call, {
      check: async () => {
        if (endpoint.requests.length) throw new Error("withdrawn");
      },
    });
    await expect(run()).rejects.toThrow("withdrawn");
    endpoint.done();
  });
});

describe("stop and retirement", () => {
  const target = (obligation: StopTarget["obligation"] = { kind: "shutdown" }): StopTarget => ({
    ...identity,
    instanceId: RESOURCE,
    obligation,
    owedAtMs: 1,
    transport: { kind: "docker", ...identity, cleanupCredentialRef: "local" },
    check: async () => {},
  });
  const stop = (route: Parameters<typeof dockerStopTransport>[0], debt = target()) =>
    scoped(() => dockerStopTransport(route, profile).stop(debt, new AbortController().signal));

  it("asks for five seconds of grace, kills a stubborn instance and keeps it", async () => {
    const graceful = harness(["running", "stop", "exited"]);
    expect(await stop(graceful.route)).toMatchObject({ descendantsExited: true });
    graceful.endpoint.done();
    const stubborn = harness(["running", "stop", "running", "kill", "exited"]);
    expect(await stop(stubborn.route)).toMatchObject({ admissionFenced: true });
    stubborn.endpoint.done();
    const paused = harness(["paused", "unpause", "running", "stop", "exited"]);
    await stop(paused.route);
    paused.endpoint.done();
    const gone = harness(["removed"]);
    await stop(gone.route);
    gone.endpoint.done();
  });

  it("stops and retires with the pinned images missing, and never pulls", async () => {
    const missing = { ...proof, imagesReady: false };
    const stopped = harness(["paused", "unpause", "running", "stop", "running", "kill", "exited"]);
    stopped.route.attest = vi.fn(async () => missing);
    await stop(stopped.route);
    stopped.endpoint.done();
    const retired = harness([
      "running",
      "stop",
      "exited",
      "retire",
      "removed",
      "egressServing",
      "egressRemove",
      "egressMissing",
    ]);
    retired.route.attest = vi.fn(async () => missing);
    await scoped(() =>
      retireDockerInstance(retired.route, profile, target(), new AbortController().signal),
    );
    retired.endpoint.done();
  });

  const kill = { kind: "kill", operationId: "op", executionId: "e", tag: TAG } as const;
  it("settles an owed kill through the agent's kill of its tag, then the stop proof", async () => {
    const running = harness(["running", ...agent("killOne")]);
    const proved = vi.fn(async () => true);
    running.route.verifyStop = proved;
    expect(await stop(running.route, target(kill))).toMatchObject({ descendantsExited: true });
    expect(proved).toHaveBeenCalledOnce();
    running.endpoint.done();
    // paused: started again so the agent can stop the tag; stopped or gone: nothing runs
    const paused = harness(["paused", "unpause", "running", ...agent("killOne")]);
    await stop(paused.route, target(kill));
    paused.endpoint.done();
    for (const step of ["exited", "removed"] as const) {
      const quiet = harness([step]);
      await stop(quiet.route, target(kill));
      quiet.endpoint.done();
    }
  });

  it("settles an owed kill with the pinned images missing, and never pulls", async () => {
    const { route, endpoint } = harness(["running", ...agent("killOne")]);
    route.attest = vi.fn(async () => ({ ...proof, imagesReady: false }));
    await stop(route, target(kill));
    endpoint.done();
  });

  it("keeps a kill owed when the agent does not stop its tag or the proof is missing", async () => {
    const open = harness(["running", ...agent("killOne")], (step, v) =>
      step === "killOneAttach" ? { t: "result", ok: true, value: { killed: [], stopped: [] } } : v,
    );
    await expect(stop(open.route, target(kill))).rejects.toThrow();
    open.endpoint.done();
    const unproven = harness(["running", ...agent("killOne")]);
    unproven.route.verifyStop = async () => false;
    await expect(stop(unproven.route, target(kill))).rejects.toThrow();
    unproven.endpoint.done();
  });

  it("retires a stopped instance by name with the device's proxy, and keeps every volume", async () => {
    const { route, endpoint } = harness([
      "running",
      "stop",
      "exited",
      "retire",
      "removed",
      "egressServing",
      "egressRemove",
      "egressMissing",
    ]);
    await scoped(() =>
      retireDockerInstance(route, profile, target(), new AbortController().signal),
    );
    endpoint.done();
  });

  it("retires idempotently: a missing proxy or instance is done, a retried retirement too", async () => {
    // the proxy already gone (a retried retirement, or a destroy before it)
    const once = harness(["running", "stop", "exited", "retire", "removed", "egressMissing"]);
    await scoped(() =>
      retireDockerInstance(once.route, profile, target(), new AbortController().signal),
    );
    once.endpoint.done();
    // the instance gone and the proxy left over: the retry removes the proxy alone
    const retried = harness(["removed", "egressServing", "egressRemove", "egressMissing"]);
    await scoped(() =>
      retireDockerInstance(retried.route, profile, target(), new AbortController().signal),
    );
    retried.endpoint.done();
  });

  it("refuses to retire a proxy that is not the device's own", async () => {
    const { route, endpoint } = harness(
      ["running", "stop", "exited", "retire", "removed", "egressServing"],
      (step, v) =>
        step === "egressServing"
          ? {
              ...(v as object),
              Config: {
                ...((v as { Config: object }).Config as object),
                Labels: { owner: "someone", role: "egress" },
              },
            }
          : v,
    );
    await expect(
      scoped(() => retireDockerInstance(route, profile, target(), new AbortController().signal)),
    ).rejects.toThrow();
    endpoint.done();
  });

  it("refuses a replacement, an owed kill, a mismatched target and an unproven stop", async () => {
    const replaced = harness(["running"], (_s, v) => ({ ...(v as object), Id: "e".repeat(64) }));
    await expect(stop(replaced.route)).rejects.toThrow();
    replaced.endpoint.done();
    const { route, endpoint } = harness();
    for (const debt of [
      target({ kind: "kill", operationId: "op", executionId: "e", tag: "bt_abcdef" }),
      target({ kind: "kill", operationId: "", executionId: "e", tag: TAG }),
      target({ kind: "stopService", service: "demo.echo" }),
      { ...target(), generation: uid(9) },
      { ...target(), instanceId: CONTAINER },
    ])
      await expect(stop(route, debt)).rejects.toThrow();
    await expect(stop({ ...route, cleanupCredentialRef: "changed" })).rejects.toThrow();
    endpoint.done();
    const unproven = harness(["exited"]);
    unproven.route.verifyStop = async () => false;
    await expect(stop(unproven.route)).rejects.toThrow();
    unproven.endpoint.done();
    // A retirement removes the instance: an owed kill never reaches it.
    const killing = harness();
    await expect(
      scoped(() =>
        retireDockerInstance(killing.route, profile, target(kill), new AbortController().signal),
      ),
    ).rejects.toThrow();
    killing.endpoint.done();
    const unauthorized = harness();
    unauthorized.route.authorizeRetirement = async () => false;
    await expect(
      scoped(() =>
        retireDockerInstance(unauthorized.route, profile, target(), new AbortController().signal),
      ),
    ).rejects.toThrow();
    unauthorized.endpoint.done();
  });
});

describe("a removal without the lease (C4b, coordinator condition)", () => {
  const OTHER = "1c8f0b63-4d52-4e9f-8a21-8b3c4d5e6f70";
  const ids = { a: "a1".repeat(32), b: "b2".repeat(32), other: "c3".repeat(32) };
  /** One call's session on a fake route; the lease check always refuses (the lease is lost). */
  function call(deviceId: string, answers: Record<string, unknown>) {
    const sent: string[] = [];
    const p = { ...profile, identity: { ...profile.identity, deviceId } };
    const route = {
      origin: proof.origin,
      send: async (text: string) => {
        const w = JSON.parse(text) as { method: string; path: string; query: { name?: string } };
        const key = `${w.method} ${w.path}${w.query.name ? `?name=${w.query.name}` : ""}`;
        sent.push(key);
        return key in answers ? answers[key] : null;
      },
    };
    let leased = true;
    const s = dockerSessionForTests(
      route,
      p,
      async () => {
        if (!leased) throw new Error("lease lost");
      },
      new AbortController().signal,
      async () => {},
    );
    const egress = `cap-device-${deviceId}-egress`;
    const create = (name: string) => s.request("POST", "containers/create", { name }, () => ({}));
    return { s, sent, egress, create, lose: () => (leased = false) };
  }
  const createOf = (deviceId: string, name = `cap-device-${deviceId}-egress`) =>
    `POST /v1.44/containers/create?name=${name}`;

  it("removes the egress proxy this call created, with the lease lost", async () => {
    const c = call(DEVICE, { [createOf(DEVICE)]: { Id: ids.a, Warnings: [] } });
    await c.create(c.egress);
    c.lose();
    await c.s.removeOwn(ids.a);
    expect(c.sent.at(-1)).toBe(`DELETE /v1.44/containers/${ids.a}`);
  });

  it.each([
    ["an Id an earlier call created", "earlier"],
    ["an Id another call on the same device created", "sibling"],
    ["an Id another device's create returned", "device"],
    ["the Id of this call's own instance create", "instance"],
    ["an Id this call only inspected", "inspected"],
    ["an Id it already removed", "again"],
  ] as const)("refuses %s and sends nothing", async (_, kind) => {
    const answers = {
      [createOf(DEVICE)]: { Id: ids.a, Warnings: [] },
      [createOf(OTHER)]: { Id: ids.other, Warnings: [] },
      [createOf(DEVICE, `cap-device-${DEVICE}-g1`)]: { Id: ids.b, Warnings: [] },
      [`GET /v1.44/containers/cap-device-${DEVICE}-egress/json`]: { Id: ids.b },
    };
    const mine = call(DEVICE, answers);
    let target: string = ids.a;
    if (kind === "earlier" || kind === "sibling") {
      // the Id came from another session's create: this call never made it
      const other = call(DEVICE, answers);
      await other.create(other.egress);
      if (kind === "earlier") await other.s.removeOwn(ids.a);
    }
    if (kind === "device") {
      const other = call(OTHER, answers);
      await other.create(other.egress);
      // this call even sends a create under that device's name: it never counts as its own
      await mine.create(other.egress);
      target = ids.other;
    }
    if (kind === "instance") {
      await mine.create(`cap-device-${DEVICE}-g1`);
      target = ids.b;
    }
    if (kind === "inspected") {
      await mine.s.inspect(mine.egress);
      target = ids.b;
    }
    if (kind === "again") {
      await mine.create(mine.egress);
      await mine.s.removeOwn(ids.a);
    }
    mine.lose();
    const before = mine.sent.length;
    await expect(mine.s.removeOwn(target)).rejects.toThrow();
    expect(mine.sent.length).toBe(before);
  });
});

it("destroys a workspace without an instance allocation or instance limits", async () => {
  const { endpoint, work } = harness([
    "volumeMissingWorkspace",
    "volumeMissingSkills",
    "volumeMissingState",
  ]);
  const workspace = {
    ...profile,
    identity: { ...identity, role: "workspace", allocationId: uid(2), resourceId: "" },
    memory: 0,
    nanoCpus: 0,
  };
  await expect(work({ method: "destroyFileSystem" }, workspace).run()).resolves.toEqual({
    value: null,
  });
  endpoint.done();
  const other = harness();
  await expect(other.work({ method: "suspend" }, workspace).run()).rejects.toThrow();
  expect(other.endpoint.requests).toEqual([]);
});

describe("Docker ledger stop", () => {
  const deliver = async (route: DockerRoute) =>
    scoped(() =>
      stopDockerLaunches(route, profile, [TAG], async () => {}, AbortSignal.timeout(5000)),
    );
  it("acknowledges only a verified stop of the recorded tag", async () => {
    const h = harness(["running", ...agent("killOne")]);
    await deliver(h.route);
    h.endpoint.done();
  });
  it.each(["recreated", "absent id", "gone", "paused", "exec changed", "exec missing"] as const)(
    "keeps debt without starting the kill when %s",
    async (fault) => {
      const initial = fault === "gone" ? "removed" : fault === "paused" ? "paused" : "running";
      const h = harness([initial, ...agent("killOne")], (step, value) => {
        if (step === "running" && (fault === "recreated" || fault === "absent id"))
          return { ...(value as object), Id: fault === "recreated" ? "bc".repeat(32) : undefined };
        if (step === "killOneExecInspect" && fault.startsWith("exec"))
          return {
            ...(value as object),
            ContainerID: fault === "exec changed" ? "bc".repeat(32) : undefined,
          };
        return value;
      });
      await expect(deliver(h.route)).rejects.toThrow();
      expect(h.sent).toEqual(
        fault.startsWith("exec") ? ["running", "killOneExec", "killOneExecInspect"] : [initial],
      );
    },
  );
});
