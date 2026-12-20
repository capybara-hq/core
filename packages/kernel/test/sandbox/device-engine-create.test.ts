import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EGRESS_HEALTHCHECK } from "../../src/sandbox/device-engine-guard/create-body.js";
import {
  type DeviceEngineGuardOptions,
  startDeviceEngineGuard,
} from "../../src/sandbox/device-engine-guard/guard.js";
import { SANDBOX_SECCOMP_OPT } from "../../src/sandbox/device-engine-guard/seccomp-profile.js";
import {
  CONTAINER_CREATE,
  connectRaw,
  DEVICE_ID,
  DEVICE_NETWORK,
  EGRESS_CREATE,
  EGRESS_IMAGE,
  profileCreate,
  SANDBOX_IMAGE,
  shortTmp,
  startFakeEngine,
  TEST_CALLER_SECRET,
} from "./device-engine-fakes.js";

/**
 * The guard is the authority for the create body rules (core#2312): HAProxy's body regexes deny
 * only on a match and fail open when PCRE hits its match or JIT limit, so they stay a second layer.
 * These run in device-only mode; the paired-mode runtime and image rules are in the peer tests.
 */
const ID_D = "0d0d0d0d-1111-4222-8333-444455556666";
const DEPLOYMENT = "7e57e57e-aaaa-4bbb-8ccc-dddddddddddd";
const INSTANCE_NETWORK = {
  Driver: "bridge",
  Internal: true,
  EnableIPv6: false,
  Options: { "com.docker.network.bridge.inhibit_ipv4": "true" },
  Labels: { "dev.capybara.owner": "kernel" },
};
const EGRESS_NETWORK = {
  Driver: "bridge",
  Internal: false,
  EnableIPv6: false,
  Options: { "com.docker.network.bridge.enable_icc": "false" },
  Labels: { "dev.capybara.owner": "kernel" },
};

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function attested(overrides: Partial<DeviceEngineGuardOptions> = {}) {
  const tmp = await shortTmp();
  cleanups.push(tmp.remove);
  const engine = await startFakeEngine(tmp.dir, "d", ID_D);
  cleanups.push(engine.close);
  engine.networks.set(DEVICE_NETWORK, INSTANCE_NETWORK);
  engine.networks.set("cap-sandbox", EGRESS_NETWORK);
  const listen = join(tmp.dir, "g");
  const guard = await startDeviceEngineGuard({
    listen,
    engineSocket: engine.path,
    engineGid: process.getgid?.() ?? 0,
    engineOwnerUid: process.getuid?.() ?? 0,
    keyPath: join(tmp.dir, "k"),
    deploymentId: DEPLOYMENT,
    callerSecret: TEST_CALLER_SECRET,
    images: { sandbox: SANDBOX_IMAGE, egress: EGRESS_IMAGE },
    allowMissingSourceForTests: true,
    ...overrides,
  });
  cleanups.push(guard.close);
  const client = await connectRaw(listen);
  cleanups.push(async () => client.destroy());
  expect((await client.attest()).status).toBe(200);
  return { client, engine };
}

/** Sends one request after the attest; `forwarded` is what reached the Engine. */
async function send(
  method: string,
  target: string,
  body?: string,
  overrides: Partial<DeviceEngineGuardOptions> = {},
) {
  const { client, engine } = await attested(overrides);
  const before = engine.requests.length;
  const answer = await client.send(method, target, body === undefined ? {} : { body });
  return { answer, forwarded: engine.requests.slice(before) };
}

/** A container create; `forwarded` keeps only creates (the guard also inspects networks). */
/** A container create under the name its image takes: the device's instance or egress proxy. */
async function create(body: unknown) {
  const egress = (body as { Image?: unknown } | null)?.Image === EGRESS_IMAGE;
  const sent = await send(
    "POST",
    egress ? EGRESS_CREATE : CONTAINER_CREATE,
    typeof body === "string" ? body : JSON.stringify(body),
  );
  const forwarded = sent.forwarded.filter((r) => r.path.startsWith("/v1.44/containers/create"));
  return { answer: sent.answer, forwarded };
}

async function expectRefused(body: unknown, reason: string) {
  const { answer, forwarded } = await create(body);
  expect(answer.status).toBe(403);
  expect(answer.json().reason).toBe(reason);
  expect(forwarded).toEqual([]);
}

describe("the container create profile", () => {
  it.each([
    ["the profile under runc", profileCreate()],
    ["the profile under runsc", profileCreate({ Runtime: "runsc" })],
    ["the profile on its instance network", profileCreate({ NetworkMode: DEVICE_NETWORK })],
    [
      "an empty endpoint on the instance network",
      profileCreate(
        { NetworkMode: DEVICE_NETWORK },
        { NetworkingConfig: { EndpointsConfig: { [DEVICE_NETWORK]: {} } } },
      ),
    ],
    ["the egress image", profileCreate({}, { Image: EGRESS_IMAGE })],
    [
      "no optional field",
      profileCreate({ PidMode: undefined, Tmpfs: undefined, Mounts: undefined }),
    ],
  ])("forwards %s", async (_name, body) => {
    const { answer, forwarded } = await create(body);
    expect(answer.status).toBe(201);
    expect(forwarded).toHaveLength(1);
  });

  it.each([
    ["Privileged true", { Privileged: true }],
    ["Privileged as a string", { Privileged: "true" }],
  ])("refuses %s", async (_name, hostConfig) => {
    await expectRefused(profileCreate(hostConfig), "create_refused");
  });

  it("refuses privileged true in another case: dockerd matches fields case-insensitively", async () => {
    await expectRefused(
      profileCreate({ Privileged: undefined, privileged: true }),
      "create_refused",
    );
  });

  // Each of these is refused even when empty: the profile never sends them (HAProxy refuses the
  // key itself as well).
  it.each([
    ["Binds", ["/:/host"]],
    ["Binds", []],
    ["Devices", [{ PathOnHost: "/dev/kmsg", PathInContainer: "/dev/kmsg" }]],
    ["Devices", []],
    ["DeviceRequests", [{ Count: -1, Capabilities: [["gpu"]] }]],
    ["DeviceCgroupRules", ["c *:* rmw"]],
    ["VolumesFrom", ["cap-other"]],
    ["CapAdd", ["SYS_ADMIN"]],
    ["CapAdd", []],
    ["PortBindings", { "22/tcp": [{ HostPort: "2222" }] }],
    ["PortBindings", {}],
    ["PublishAllPorts", true],
    ["Sysctls", { "net.ipv4.ip_forward": "1" }],
    ["CgroupParent", "/"],
    ["Links", ["postgres:db"]],
    ["ExtraHosts", ["host.docker.internal:host-gateway"]],
    ["Capabilities", ["CAP_SYS_ADMIN"]],
    ["MaskedPaths", []],
    ["ReadonlyPaths", []],
    ["Annotations", {}],
    ["Ulimits", [{ Name: "nofile", Soft: 1, Hard: 1 }]],
  ])("refuses HostConfig.%s %j", async (key, value) => {
    await expectRefused(profileCreate({ [key]: value }), "create_refused");
  });

  it.each([
    ["PidMode", "host"],
    ["PidMode", "container:cap-other"],
    ["IpcMode", "host"],
    ["IpcMode", "container:cap-other"],
    ["IpcMode", "shareable"],
    ["UTSMode", "host"],
    ["UsernsMode", "host"],
    ["CgroupnsMode", "host"],
  ])("refuses %s %s", async (key, value) => {
    await expectRefused(profileCreate({ [key]: value }), "create_refused");
  });

  it.each([
    ["host", "host"],
    ["container:", "container:cap-other"],
    ["bridge", "bridge"],
    ["missing", undefined],
  ])("refuses NetworkMode %s", async (_name, value) => {
    await expectRefused(profileCreate({ NetworkMode: value }), "network_refused");
  });

  // Exactly no-new-privileges and the kernel's own seccomp profile inline, pinned by its SHA-256
  // (core#2312 C4 ruling): never a host path, builtin or unconfined.
  it("forwards SecurityOpt with the pinned profile before no-new-privileges", async () => {
    const { answer, forwarded } = await create(
      profileCreate({ SecurityOpt: [SANDBOX_SECCOMP_OPT, "no-new-privileges"] }),
    );
    expect(answer.status).toBe(201);
    expect(forwarded).toHaveLength(1);
  });

  const widened = SANDBOX_SECCOMP_OPT.replace('"kcmp"', '"kcmp","ptrace"');
  it.each([
    ["missing", undefined],
    ["empty", []],
    ["no-new-privileges alone", ["no-new-privileges"]],
    ["the profile alone", [SANDBOX_SECCOMP_OPT]],
    ["with seccomp unconfined", ["no-new-privileges", "seccomp=unconfined"]],
    ["with seccomp builtin", ["no-new-privileges", "seccomp=builtin"]],
    ["with a seccomp path", ["no-new-privileges", "seccomp=/etc/docker/seccomp.json"]],
    ["with another inline profile", ["no-new-privileges", widened]],
    [
      "with the profile spelled seccomp:",
      ["no-new-privileges", SANDBOX_SECCOMP_OPT.replace("=", ":")],
    ],
    ["with AppArmor unconfined", ["no-new-privileges", "apparmor=unconfined"]],
    ["with a label option", ["no-new-privileges", "label=disable"]],
    ["with systempaths unconfined", ["no-new-privileges", "systempaths=unconfined"]],
    ["with a third entry", ["no-new-privileges", SANDBOX_SECCOMP_OPT, "label=disable"]],
    ["with the profile twice", [SANDBOX_SECCOMP_OPT, SANDBOX_SECCOMP_OPT]],
    ["no-new-privileges:false", ["no-new-privileges:false", SANDBOX_SECCOMP_OPT]],
    ["no-new-privileges twice", ["no-new-privileges", "no-new-privileges"]],
    ["a string", "no-new-privileges"],
  ])("refuses SecurityOpt %s", async (_name, value) => {
    await expectRefused(profileCreate({ SecurityOpt: value }), "create_refused");
  });

  it.each([
    ["missing", undefined],
    ["outside the policy", "nvidia"],
    ["empty", ""],
  ])("refuses Runtime %s in device-only mode", async (_name, value) => {
    await expectRefused(profileCreate({ Runtime: value }), "runtime_refused");
  });

  it.each([
    ["OomKillDisable true", { OomKillDisable: true }],
    ["Init false", { Init: false }],
    ["Init as a string", { Init: "true" }],
    ["ReadonlyRootfs as a string", { ReadonlyRootfs: "true" }],
    ["PidsLimit unlimited", { PidsLimit: -1 }],
    ["PidsLimit zero", { PidsLimit: 0 }],
    ["a fractional Memory", { Memory: 1.5 }],
    ["CapDrop as a string", { CapDrop: "ALL" }],
    ["a Tmpfs mount outside an absolute path", { Tmpfs: { tmp: "size=1m" } }],
    ["a Tmpfs option that is not a string", { Tmpfs: { "/tmp": 1 } }],
  ])("refuses %s", async (_name, hostConfig) => {
    await expectRefused(profileCreate(hostConfig), "create_refused");
  });

  const mount = {
    Type: "volume",
    Source: `cap-device-${DEVICE_ID}-ws`,
    Target: "/workspace",
    ReadOnly: false,
  };
  it.each([
    ["a bind mount", { ...mount, Type: "bind", Source: "/" }],
    ["a tmpfs mount", { Type: "tmpfs", Target: "/x" }],
    ["an npipe mount", { ...mount, Type: "npipe" }],
    ["a volume outside cap-", { ...mount, Source: "pgdata" }],
    ["a volume with no Source", { Type: "volume", Target: "/workspace" }],
    ["a relative Target", { ...mount, Target: "workspace" }],
    ["VolumeOptions", { ...mount, VolumeOptions: { DriverConfig: { Name: "local" } } }],
    ["BindOptions", { ...mount, BindOptions: { Propagation: "rshared" } }],
    ["Consistency", { ...mount, Consistency: "cached" }],
  ])("refuses %s", async (_name, entry) => {
    await expectRefused(profileCreate({ Mounts: [entry] }), "create_refused");
  });

  it.each([
    ["Volumes", { "/data": {} }],
    ["Entrypoint", ["/bin/sh"]],
    ["Hostname", "x"],
    ["ExposedPorts", { "22/tcp": {} }],
    ["Healthcheck", { Test: ["CMD", "true"] }],
    ["Env as a string", "A=1"],
    ["Labels with a number", { a: 1 }],
  ])("refuses the top-level %s", async (key, value) => {
    const name = key.split(" ")[0] ?? key;
    await expectRefused(profileCreate({}, { [name]: value }), "create_refused");
  });

  it("refuses a missing HostConfig", async () => {
    const body = profileCreate();
    delete body.HostConfig;
    await expectRefused(body, "create_refused");
  });

  it.each([
    ["IPAMConfig", { IPAMConfig: { IPv4Address: "172.17.0.9" } }],
    ["Aliases", { Aliases: ["postgres"] }],
    ["null", null],
  ])("refuses an endpoint with %s", async (_name, endpoint) => {
    await expectRefused(
      profileCreate(
        { NetworkMode: DEVICE_NETWORK },
        { NetworkingConfig: { EndpointsConfig: { [DEVICE_NETWORK]: endpoint } } },
      ),
      "create_refused",
    );
  });

  it("refuses a NetworkingConfig key other than EndpointsConfig", async () => {
    await expectRefused(
      profileCreate({}, { NetworkingConfig: { EndpointsConfig: {}, Other: {} } }),
      "create_refused",
    );
  });

  // The strict parse refuses both before any field rule runs (strict tests cover the parser).
  it.each([
    ["a duplicate HostConfig", "HostConfig"],
    ["a case-conflicting HostConfig", "hostconfig"],
  ])("refuses %s", async (_name, key) => {
    const body = JSON.stringify(profileCreate());
    const host = JSON.stringify({ NetworkMode: "none", Privileged: true });
    await expectRefused(`${body.slice(0, -1)},"${key}":${host}}`, "body_invalid");
  });
});

describe("pinned images in device-only mode", () => {
  it.each([
    ["a tag", "ghcr.io/capybara-hq/capybara-sandbox:latest"],
    ["an unpinned digest", `ghcr.io/capybara-hq/capybara-sandbox@sha256:${"f".repeat(64)}`],
    ["another repository", "alpine"],
    ["a number", 1],
  ])("refuses a container create with %s", async (_name, image) => {
    await expectRefused(profileCreate({}, { Image: image }), "image_refused");
  });

  it.each([
    ["the sandbox image", SANDBOX_IMAGE],
    ["the egress image", EGRESS_IMAGE],
  ])("pulls %s", async (_name, image) => {
    const target = `/v1.44/images/create?fromImage=${image}`;
    const { answer, forwarded } = await send("POST", target);
    expect(answer.status).toBe(200);
    expect(forwarded.map((r) => r.path)).toEqual([target]);
  });

  it.each([
    ["a tag", "ghcr.io/capybara-hq/capybara-sandbox:latest"],
    ["an unpinned digest", `ghcr.io/capybara-hq/capybara-sandbox@sha256:${"f".repeat(64)}`],
    ["another repository", "alpine"],
  ])("refuses a pull of %s", async (_name, image) => {
    const { answer, forwarded } = await send("POST", `/v1.44/images/create?fromImage=${image}`);
    expect(answer.status).toBe(403);
    expect(answer.json().reason).toBe("image_refused");
    expect(forwarded).toEqual([]);
  });
});

describe("exec creates", () => {
  it.each([
    ["Privileged true", { Cmd: ["/opt/cap/supervisor"], User: "0", Privileged: true }],
    [
      "privileged true in another case",
      { Cmd: ["/opt/cap/supervisor"], User: "0", privileged: true },
    ],
  ])("refuses %s", async (_name, body) => {
    const { answer, forwarded } = await send(
      "POST",
      "/v1.44/containers/cap-a/exec",
      JSON.stringify(body),
    );
    expect(answer.status).toBe(403);
    expect(answer.json().reason).toBe("create_refused");
    expect(forwarded).toEqual([]);
  });
});

describe("an adversarial body", () => {
  /**
   * 32 KiB built to make HAProxy's regexes backtrack: thousands of `"hostconfig":` candidates for
   * the duplicate-key backreference and long runs of spaces before each colon, with Privileged true
   * at the very end, where a regex that gave up at its match limit would never look.
   */
  function adversarial() {
    const filler: Record<string, string> = {};
    let i = 0;
    const shell = JSON.stringify(profileCreate({ Privileged: true }, { Labels: {} }));
    while (JSON.stringify(filler).length + shell.length < 32 * 1024 - 160) {
      filler[`l${i++}`] = `"hostconfig"${" ".repeat(40)}:"type"${" ".repeat(40)}:"bind`;
    }
    const body = JSON.stringify(profileCreate({ Privileged: true }, { Labels: filler }));
    // Privileged moves to the end of HostConfig, the last field of the body.
    return body.replace('"Privileged":true,', "").replace(/}}$/, ',"Privileged":true}}');
  }

  it("is refused by the guard's parse, whatever a regex would make of it", async () => {
    const body = adversarial();
    expect(Buffer.byteLength(body)).toBeGreaterThan(31 * 1024);
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(32 * 1024);
    expect(body.endsWith('"Privileged":true}}')).toBe(true);
    await expectRefused(body, "create_refused");
  });
});

describe("the required profile fields", () => {
  it.each([
    ["CapAdd", { CapAdd: undefined }],
    ["CapDrop", { CapDrop: undefined }],
    ["ReadonlyRootfs", { ReadonlyRootfs: undefined }],
    ["Init", { Init: undefined }],
  ])("refuses a create without %s", async (_name, hostConfig) => {
    await expectRefused(profileCreate(hostConfig), "create_refused");
  });

  it.each([
    ["CapAdd partial", { CapAdd: ["CHOWN", "KILL", "SETGID"] }],
    ["CapAdd extra", { CapAdd: ["CHOWN", "KILL", "SETGID", "SETUID", "FOWNER"] }],
    ["CapAdd duplicate", { CapAdd: ["CHOWN", "KILL", "SETGID", "KILL"] }],
    ["CapAdd substitute", { CapAdd: ["CHOWN", "KILL", "SETGID", "SETPCAP"] }],
    ["CapAdd wrong case", { CapAdd: ["CHOWN", "KILL", "SETGID", "setuid"] }],
    ["CapDrop of one capability", { CapDrop: ["NET_RAW"] }],
    ["CapDrop of ALL and more", { CapDrop: ["ALL", "NET_RAW"] }],
    ["an empty CapDrop", { CapDrop: [] }],
    ["CapDrop ALL twice", { CapDrop: ["ALL", "ALL"] }],
    ["ReadonlyRootfs false", { ReadonlyRootfs: false }],
    ["Init false", { Init: false }],
  ])("refuses %s", async (_name, hostConfig) => {
    await expectRefused(profileCreate(hostConfig), "create_refused");
  });

  it("forwards CapDrop all in lower case, which Docker reads as ALL", async () => {
    const { answer, forwarded } = await create(profileCreate({ CapDrop: ["all"] }));
    expect(answer.status).toBe(201);
    expect(forwarded).toHaveLength(1);
  });
});

describe("volume mounts belong to the creating device", () => {
  const OTHER = "0f0f0f0f-1111-4222-8333-444455556666";
  const volume = (Source: string) => ({ Type: "volume", Source, Target: "/workspace" });

  it("forwards a mount of the same device's volume", async () => {
    const { answer, forwarded } = await create(
      profileCreate({
        Mounts: [volume(`cap-device-${DEVICE_ID}-ws`)],
      }),
    );
    expect(answer.status).toBe(201);
    expect(forwarded).toHaveLength(1);
  });

  it.each([
    ["another device's volume", `cap-device-${OTHER}-ws`],
    ["a volume of no device", "cap-shared"],
    ["the device prefix without its separator", `cap-device-${DEVICE_ID}`],
  ])("refuses a mount of %s", async (_name, source) => {
    await expectRefused(profileCreate({ Mounts: [volume(source)] }), "create_refused");
  });

  it.each([
    ["no device id", "/v1.44/containers/create?name=cap-egress-1"],
    ["a device id that is not a UUID", "/v1.44/containers/create?name=cap-device-1-g1"],
    ["no generation", `/v1.44/containers/create?name=cap-device-${DEVICE_ID}`],
  ])("refuses mounts on a create whose name has %s", async (_name, target) => {
    const { answer, forwarded } = await send("POST", target, JSON.stringify(profileCreate()));
    expect(answer.status).toBe(403);
    expect(answer.json().reason).toBe("create_refused");
    expect(forwarded).toEqual([]);
  });

  it("forwards a create without mounts or networks whatever its cap- name", async () => {
    const { answer } = await send(
      "POST",
      "/v1.44/containers/create?name=cap-other-1",
      JSON.stringify(profileCreate({ Mounts: undefined })),
    );
    expect(answer.status).toBe(201);
  });
});

describe("tmpfs options", () => {
  it.each([
    ["the profile's options", "size=64m,mode=0700,nosuid,nodev,noexec"],
    ["a size in bytes", "size=1048576"],
    ["a size in kilobytes", "size=512k"],
    ["a size in gigabytes", "size=1g"],
    ["only flags", "noexec,nosuid,nodev"],
  ])("forwards %s", async (_name, options) => {
    const { answer } = await create(profileCreate({ Tmpfs: { "/tmp": options } }));
    expect(answer.status).toBe(201);
  });

  it.each([
    ["exec", "size=1m,exec"],
    ["suid", "suid"],
    ["dev", "dev"],
    ["uid=0", "uid=0"],
    ["gid=0", "gid=0"],
    ["a mode that is not octal", "mode=0999"],
    ["a mode of five digits", "mode=01777"],
    ["a mode of three digits", "mode=777"],
    ["a size in percent", "size=50%"],
    ["an empty size", "size="],
    ["an empty option", "size=1m,,nodev"],
    ["nr_inodes", "nr_inodes=0"],
    ["a space", "size=1m, nodev"],
  ])("refuses %s", async (_name, options) => {
    await expectRefused(profileCreate({ Tmpfs: { "/tmp": options } }), "create_refused");
  });
});

describe("volume creates", () => {
  const volumeCreate = (body: Record<string, unknown>, volumeDriver?: string) =>
    send(
      "POST",
      "/v1.44/volumes/create",
      JSON.stringify(body),
      volumeDriver === undefined ? {} : { volumeDriver },
    );
  const NAME = `cap-device-${DEVICE_ID}-ws`;

  it.each([
    ["no driver", { Name: NAME, Labels: { a: "b" } }, undefined],
    ["the local driver", { Name: NAME, Driver: "local" }, undefined],
    ["the local driver with an empty DriverOpts", { Name: NAME, DriverOpts: {} }, undefined],
    [
      "the configured driver with a size",
      { Name: NAME, Driver: "zfs-quota", DriverOpts: { size: "10G" } },
      "zfs-quota",
    ],
    ["the local driver when one is configured", { Name: NAME, Driver: "local" }, "zfs-quota"],
  ])("forwards %s", async (_name, body, driver) => {
    const { answer, forwarded } = await volumeCreate(body, driver);
    expect(answer.status).toBe(200);
    expect(forwarded).toHaveLength(1);
  });

  it.each([
    ["another driver", { Name: NAME, Driver: "nfs" }, undefined],
    ["a driver when none is configured", { Name: NAME, Driver: "zfs-quota" }, undefined],
    ["a driver other than the configured one", { Name: NAME, Driver: "nfs" }, "zfs-quota"],
    ["a size on the local driver", { Name: NAME, DriverOpts: { size: "10G" } }, undefined],
    [
      "a size on the local driver when one is configured",
      { Name: NAME, Driver: "local", DriverOpts: { size: "10G" } },
      "zfs-quota",
    ],
    [
      "a device option on the configured driver",
      { Name: NAME, Driver: "zfs-quota", DriverOpts: { device: "/dev/sda" } },
      "zfs-quota",
    ],
    [
      "o and type on the local driver",
      { Name: NAME, DriverOpts: { type: "none", o: "bind", device: "/" } },
      undefined,
    ],
    [
      "a size that is not a string",
      { Name: NAME, Driver: "zfs-quota", DriverOpts: { size: 10 } },
      "zfs-quota",
    ],
    ["an unknown key", { Name: NAME, ClusterVolumeSpec: {} }, undefined],
    ["a name outside cap-", { Name: "pgdata" }, undefined],
    ["Labels with a number", { Name: NAME, Labels: { a: 1 } }, undefined],
  ])("refuses %s", async (_name, body, driver) => {
    const { answer, forwarded } = await volumeCreate(body, driver);
    expect(answer.status).toBe(403);
    expect(answer.json().reason).toBe("body_invalid");
    expect(forwarded).toEqual([]);
  });
});

describe("the exec create allowlist", () => {
  const exec = (body: Record<string, unknown>) =>
    send("POST", "/v1.44/containers/cap-a/exec", JSON.stringify(body));

  it("forwards every allowed key", async () => {
    const { answer, forwarded } = await exec({
      Cmd: ["/opt/cap/supervisor", "version"],
      User: "0",
      WorkingDir: "/",
      Env: [],
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
      Privileged: false,
    });
    expect(answer.status).toBe(200);
    expect(forwarded).toHaveLength(1);
  });

  it.each([
    ["DetachKeys", { DetachKeys: "ctrl-p" }],
    ["ConsoleSize", { ConsoleSize: [24, 80] }],
    ["an unknown key", { Capabilities: ["SYS_ADMIN"] }],
    ["no Cmd", { Cmd: undefined }],
    ["Cmd as a string", { Cmd: "/bin/sh" }],
    ["User as a number", { User: 0 }],
    ["Env with a number", { Env: [1] }],
    ["Tty as a string", { Tty: "false" }],
    // Every exec is the agent's one entry point, started as root (spec §2.4): the command, its
    // environment and its user travel in the request frame, never in the exec.
    ["no User", { User: undefined }],
    ["the sandbox user", { User: "sandbox" }],
    ["a numeric non-root user", { User: "1000:1000" }],
    ["root by name", { User: "root" }],
    ["a shell", { Cmd: ["/bin/sh", "-c", "id"] }],
    ["the supervisor by a relative path", { Cmd: ["supervisor", "version"] }],
    ["the init program", { Cmd: ["/opt/cap/init"] }],
    ["an environment", { Env: ["PATH=/tmp"] }],
    ["WorkingDir relative", { WorkingDir: "workspace" }],
  ])("refuses %s", async (_name, extra) => {
    const body = Object.fromEntries(
      Object.entries({ Cmd: ["/opt/cap/supervisor", "version"], User: "0", ...extra }).filter(
        ([, v]) => v !== undefined,
      ),
    );
    const { answer, forwarded } = await exec(body);
    expect(answer.status).toBe(403);
    expect(answer.json().reason).toBe("create_refused");
    expect(forwarded).toEqual([]);
  });
});

/** The guard holds each image to its exact profile (#2312 C4a review). */
describe("the exact sandbox profile", () => {
  const ws = { Type: "volume", Source: `cap-device-${DEVICE_ID}-ws`, Target: "/workspace" };
  const skills = {
    Type: "volume",
    Source: `cap-device-${DEVICE_ID}-skills`,
    Target: "/skills",
    ReadOnly: true,
  };
  const writer = { ...skills, Target: "/opt/capybara/skills", ReadOnly: false };
  const state = {
    Type: "volume",
    Source: `cap-device-${DEVICE_ID}-state`,
    Target: "/var/lib/capybara",
  };
  const tmpfs = {
    "/tmp": "size=64m,mode=1777,nosuid,nodev",
    "/run/cap": "size=8m,mode=0755,nosuid,nodev,noexec",
  };

  it("forwards both skills views with the workspace, state and tmpfs mounts", async () => {
    const { answer, forwarded } = await create(
      profileCreate({ Mounts: [ws, skills, writer, state], Tmpfs: tmpfs }),
    );
    expect(answer.status).toBe(201);
    expect(forwarded).toHaveLength(1);
  });

  it.each([
    ["a workspace volume at /etc", [{ ...ws, Target: "/etc" }]],
    ["a workspace volume at /skills", [{ ...ws, Target: "/skills", ReadOnly: true }]],
    ["a missing private skills mount", [ws, skills, state]],
    ["a missing public skills mount", [ws, writer, state]],
    ["a read-only private skills mount", [skills, { ...writer, ReadOnly: true }]],
    [
      "another device's private skills volume",
      [skills, { ...writer, Source: "cap-device-0f0f0f0f-1111-4222-8333-444455556666-skills" }],
    ],
    ["the workspace as the private skills volume", [skills, { ...writer, Source: ws.Source }]],
    ["a relocated private skills mount", [skills, { ...writer, Target: "/opt/skills" }]],
    ["a duplicate private skills mount", [skills, writer, writer]],
    ["a writable skills mount", [{ ...skills, ReadOnly: false }, writer]],
    ["a skills mount without ReadOnly", [{ ...skills, ReadOnly: undefined }, writer]],
    ["a read-only workspace", [{ ...ws, ReadOnly: true }]],
    ["the state volume at /workspace", [{ ...state, Target: "/workspace" }]],
    ["a target twice", [ws, ws]],
  ])("refuses %s", async (_name, mounts) => {
    await expectRefused(
      profileCreate({ Mounts: JSON.parse(JSON.stringify(mounts)) }),
      "create_refused",
    );
  });

  it.each([
    ["at /var/tmp", { ...tmpfs, "/var/tmp": "size=1m" }],
    ["at /workspace", { "/workspace": "size=1m" }],
    ["at /run", { "/run": "size=1m" }],
  ])("refuses a tmpfs %s", async (_name, Tmpfs) => {
    await expectRefused(profileCreate({ Tmpfs }), "create_refused");
  });

  it.each([
    ["PidsLimit", { PidsLimit: undefined }],
    ["Memory", { Memory: undefined }],
    ["MemorySwap", { MemorySwap: undefined }],
    ["NanoCpus", { NanoCpus: undefined }],
  ])("refuses a create without %s", async (_name, hostConfig) => {
    await expectRefused(profileCreate(hostConfig), "create_refused");
  });

  it.each([
    ["another pids limit", { PidsLimit: 4096 }],
    ["unlimited swap", { MemorySwap: -1 }],
    ["swap beyond the memory", { MemorySwap: 2 * 536_870_912 }],
  ])("refuses %s", async (_name, hostConfig) => {
    await expectRefused(profileCreate(hostConfig), "create_refused");
  });

  it.each([
    ["another user", { User: "1000" }],
    ["a user by name", { User: "root" }],
    ["no user", { User: undefined }],
  ])("refuses %s", async (_name, top) => {
    await expectRefused(profileCreate({}, top), "create_refused");
  });
});

describe("the exact egress profile", () => {
  it("forwards the mount-free egress proxy as the image's user with its fixed limits", async () => {
    const { answer, forwarded } = await create(profileCreate({}, { Image: EGRESS_IMAGE }));
    expect(answer.status).toBe(201);
    expect(forwarded).toHaveLength(1);
  });

  it.each([
    [
      "a mount",
      {
        Mounts: [{ Type: "volume", Source: `cap-device-${DEVICE_ID}-ws`, Target: "/workspace" }],
      },
    ],
    ["a tmpfs", { Tmpfs: { "/tmp": "size=1m" } }],
    ["the sandbox capabilities", { CapAdd: ["CHOWN", "KILL", "SETGID", "SETUID"] }],
    ["the sandbox's pids limit", { PidsLimit: 1024 }],
    ["more memory", { Memory: 536_870_912, MemorySwap: 536_870_912 }],
    ["more CPU", { NanoCpus: 1_000_000_000 }],
  ])("refuses an egress proxy with %s", async (_name, hostConfig) => {
    await expectRefused(profileCreate(hostConfig, { Image: EGRESS_IMAGE }), "create_refused");
  });

  it("refuses an egress proxy running as root", async () => {
    await expectRefused(profileCreate({}, { Image: EGRESS_IMAGE, User: "0" }), "create_refused");
  });

  // C4b: the probe and the shared memory size are the egress profile's own keys.
  it.each([
    ["no readiness probe", { Healthcheck: undefined }],
    ["another probe", { Healthcheck: { ...EGRESS_HEALTHCHECK, Test: ["CMD-SHELL", "true"] } }],
    ["a probe with another interval", { Healthcheck: { ...EGRESS_HEALTHCHECK, Interval: 1 } }],
    ["a probe with its keys in another case", { Healthcheck: { test: EGRESS_HEALTHCHECK.Test } }],
  ])("refuses an egress proxy with %s", async (_name, top) => {
    await expectRefused(profileCreate({}, { Image: EGRESS_IMAGE, ...top }), "create_refused");
  });

  it("refuses an egress proxy without its fixed shared memory size", async () => {
    await expectRefused(
      profileCreate({ ShmSize: 1_073_741_824 }, { Image: EGRESS_IMAGE }),
      "create_refused",
    );
    await expectRefused(
      profileCreate({ ShmSize: undefined }, { Image: EGRESS_IMAGE }),
      "create_refused",
    );
  });

  it("refuses a readiness probe on the sandbox image", async () => {
    await expectRefused(profileCreate({}, { Healthcheck: EGRESS_HEALTHCHECK }), "create_refused");
  });

  it.each([
    ["the instance's name", CONTAINER_CREATE],
    ["no device's name", "/v1.44/containers/create?name=cap-egress-1"],
    ["a near miss of its name", `/v1.44/containers/create?name=cap-device-${DEVICE_ID}-egres`],
  ])("refuses the egress image under %s", async (_name, target) => {
    const body = JSON.stringify(profileCreate({}, { Image: EGRESS_IMAGE }));
    const { answer, forwarded } = await send("POST", target, body);
    expect(answer.status).toBe(403);
    expect(answer.json().reason).toBe("create_refused");
    expect(forwarded.filter((r) => r.path.startsWith("/v1.44/containers/create"))).toEqual([]);
  });
});

describe("the platform's sandbox size maxima", () => {
  const maxima = { memoryBytes: 1024 * 1024 * 1024, nanoCpus: 2_000_000_000 };
  async function createWith(hostConfig: Record<string, unknown>) {
    const sent = await send("POST", CONTAINER_CREATE, JSON.stringify(profileCreate(hostConfig)), {
      maxima,
    });
    return sent;
  }

  it("forwards a sandbox at both maxima", async () => {
    const { answer } = await createWith({
      Memory: maxima.memoryBytes,
      MemorySwap: maxima.memoryBytes,
      NanoCpus: maxima.nanoCpus,
    });
    expect(answer.status).toBe(201);
  });

  it.each([
    ["more memory", { Memory: 2 * 1024 ** 3, MemorySwap: 2 * 1024 ** 3 }],
    ["more CPU", { NanoCpus: 2_000_000_001 }],
  ])("refuses a sandbox with %s than the platform allows", async (_name, hostConfig) => {
    const { answer, forwarded } = await createWith(hostConfig);
    expect(answer.status).toBe(403);
    expect(answer.json().reason).toBe("create_refused");
    expect(forwarded.filter((r) => r.path.startsWith("/v1.44/containers/create"))).toEqual([]);
  });
});
