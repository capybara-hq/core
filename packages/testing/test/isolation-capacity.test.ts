import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runCapacity, stepWindows } from "../src/isolation-load/capacity.js";
import { renderCapacityMarkdown } from "../src/isolation-load/capacity-report.js";
import {
  type CgroupPlacement,
  cgroupPlacementProblem,
  readCgroupCounters,
  readCgroupPlacement,
} from "../src/isolation-load/cgroup-placement.js";
import { parseCli } from "../src/isolation-load/cli.js";
import type { Sample } from "../src/isolation-load/driver.js";
import {
  containerdNamespaceProblem,
  daemonNamespaceProblem,
  namespacesFromProcesses,
  nonLoopbackBindings,
  PROD_ENGINE_SOCKET,
  type ProcessSource,
  parseEnvFile,
  productionProblem,
  referenceDaemonsProblem,
  referenceHostProblem,
} from "../src/isolation-load/environment.js";
import { referenceClass } from "../src/isolation-load/host.js";
import { memberRating, mixLoad } from "../src/isolation-load/load-model.js";
import { heavyInFlight } from "../src/isolation-load/observations.js";
import { capacityProfile } from "../src/isolation-load/profiles/index.js";
import { runRamp, type StepVerdict, stepMembers } from "../src/isolation-load/ramp.js";
import {
  type ArmReport,
  type BudgetResult,
  brokenReason,
  type IsolationLoadReport,
} from "../src/isolation-load/report.js";
import type { RevocationResult } from "../src/isolation-load/revocation.js";
import { judgeWindow, type RunOptions } from "../src/isolation-load/run.js";

const GIB = 1024 ** 3;

/** A step that passes up to `limit` members and misses above it. */
const passUpTo =
  (limit: number) =>
  async (members: number): Promise<StepVerdict<null>> => ({
    members,
    pass: members <= limit,
    misses: members <= limit ? [] : ["warm-p95 (burst)"],
    detail: null,
  });

describe("capacity ramp", () => {
  const config = { startMembers: 500, growth: 1.25, maxSteps: 12, bisect: false };

  it("grows geometrically and stops at the first miss, keeping the last pass", async () => {
    expect([0, 1, 2, 3].map((index) => stepMembers(config, index))).toEqual([500, 625, 781, 977]);
    const result = await runRamp(config, passUpTo(800));
    expect(result.steps.map((s) => [s.members, s.pass])).toEqual([
      [500, true],
      [625, true],
      [781, true],
      [977, false],
    ]);
    expect(result.sustainable?.members).toBe(781);
    expect(result.stop).toBe("miss");
  });

  it("bisects once between the last pass and the miss", async () => {
    const result = await runRamp({ ...config, bisect: true }, passUpTo(900));
    expect(result.steps.map((s) => s.members)).toEqual([500, 625, 781, 977, 879]);
    expect(result.sustainable?.members).toBe(879);
    const failed = await runRamp({ ...config, bisect: true }, passUpTo(800));
    expect(failed.steps.at(-1)?.members).toBe(879);
    expect(failed.sustainable?.members).toBe(781);
  });

  it("has no sustainable load when the first step misses, and stops at the step cap", async () => {
    expect((await runRamp({ ...config, bisect: true }, passUpTo(100))).sustainable).toBeUndefined();
    const capped = await runRamp({ ...config, maxSteps: 3 }, passUpTo(1_000_000));
    expect(capped.steps).toHaveLength(3);
    expect(capped.stop).toBe("max-steps");
    expect(capped.sustainable?.members).toBe(781);
  });

  it("refuses a ladder that cannot grow", async () => {
    await expect(runRamp({ ...config, growth: 1 }, passUpTo(10))).rejects.toThrow(/greater than 1/);
  });
});

describe("mixes, member rating and the host class", () => {
  it("scales one workload by 3 per skewed mix", () => {
    const reference = mixLoad(1_000, "reference");
    expect(reference.steady).toEqual({
      modelStreams: 20,
      toolInvocationsPerSecond: 4,
      inboundEventsPerSecond: 2,
    });
    expect(reference.burst.modelStreams).toBe(30);
    expect(mixLoad(1_000, "model-heavy").steady.modelStreams).toBe(60);
    expect(mixLoad(1_000, "connector-heavy").burst.toolInvocationsPerSecond).toBeCloseTo(18);
    expect(mixLoad(1_000, "channel-heavy").steady.inboundEventsPerSecond).toBeCloseTo(6);
  });

  it("rates members by the smaller of the 2% and 3% figures", () => {
    expect(memberRating({ steadyRuns: 20, burstRuns: 30 })).toEqual({
      steady: 1_000,
      burst: 1_000,
      rating: 1_000,
    });
    expect(memberRating({ steadyRuns: 20, burstRuns: 24 })).toMatchObject({ rating: 800 });
  });

  it("counts a host within 10% of 4 vCPU / 16 GiB as reference class", () => {
    expect(referenceClass({ cpus: 4, memoryBytes: 15.5 * GIB })).toBe(true);
    expect(referenceClass({ cpus: 4, memoryBytes: 7 * GIB })).toBe(false);
    expect(referenceClass({ cpus: 8, memoryBytes: 16 * GIB })).toBe(false);
  });
});

describe("the heavy principal's in-flight observations", () => {
  const call = (start: number, end: number): Sample => ({
    arm: "isolated",
    phase: "steady-b",
    workload: "connector",
    principal: "heavy",
    member: 0,
    replica: 0,
    kind: "warm",
    ok: true,
    issuedAt: start,
    endedAt: end,
    latencyMs: end - start,
    replicaAcceptedAt: start,
    replicaCompletedAt: end,
    dispatchMs: 0,
  });

  it("finds the largest count per 250 ms window, the capped share and the swings", () => {
    // Window 0: 3 calls at once (capped below 8); window 1: 8 at once; window 2: 2.
    const samples = [
      ...Array.from({ length: 3 }, () => call(0, 100)),
      ...Array.from({ length: 8 }, () => call(260, 400)),
      ...Array.from({ length: 2 }, () => call(510, 700)),
    ];
    const observed = heavyInFlight(samples, 8);
    expect(observed.windows).toBe(3);
    expect(observed.distribution).toEqual({ 3: 1, 8: 1, 2: 1 });
    expect(observed.cappedShare).toBeCloseTo(2 / 3);
    // capped → uncapped → capped: 2 swings in 0.75 s.
    expect(observed.swingsPerMinute).toBeCloseTo(2 / (750 / 60_000));
    expect(heavyInFlight([], 8)).toMatchObject({ windows: 0, cappedShare: null });
  });
});

describe("ramp command line", () => {
  it("reads the ramp options for a ramp profile only", () => {
    expect(
      parseCli([
        "--profile",
        "capacity",
        "--mixes",
        "reference,connector-heavy",
        "--start-members",
        "200",
        "--growth",
        "1.5",
        "--steady",
        "30s",
        "--burst",
        "10s",
        "--no-bisect",
        "--postgres-host",
        "same host",
      ]),
    ).toMatchObject({
      ramp: {
        mixes: ["reference", "connector-heavy"],
        ramp: { startMembers: 200, growth: 1.5, steadyMs: 30_000, burstMs: 10_000, bisect: false },
        hosts: { postgres: "same host" },
      },
    });
    expect(() => parseCli(["--profile", "capacity", "--mixes", "huge"])).toThrow(/unknown mix/);
    expect(() => parseCli(["--profile", "capacity", "--growth", "1"])).toThrow(/greater than 1/);
    expect(() => parseCli(["--profile", "ci", "--mixes", "reference"])).toThrow(/ramp profile/);
  });

  it("refuses zero-length ramp windows", () => {
    for (const flag of ["--steady", "--burst", "--fairness"]) {
      expect(() => parseCli(["--profile", "capacity", flag, "0s"])).toThrow(/longer than zero/);
    }
  });

  it("reads the reference-host options", () => {
    expect(
      parseCli(["--profile", "capacity", "--reference-host", "--prod-env", "/opt/x/.env"]),
    ).toMatchObject({ referenceHost: true, prodEnvFile: "/opt/x/.env" });
    expect(parseCli(["--profile", "ci"])?.referenceHost).toBeUndefined();
  });
});

describe("keeping off a deployment (2.7a review M1, L4)", () => {
  const profile = (engineSocket: string, stateDirectory: string) => ({
    engineSocket,
    stateDirectory,
    image: `sha256:${"a".repeat(64)}`,
  });

  it("reads an env file", () => {
    expect(
      parseEnvFile(
        "# comment\nCAPYBARA_EXTENSION_ENGINE_SOCKET_DIR=/run/e/socket\nexport A_B='x y'\n\nC=\"q\"\nlower=no\n",
      ),
    ).toEqual({ CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR: "/run/e/socket", A_B: "x y", C: "q" });
  });

  it("refuses prod's Engine socket and state directory, from setup.sh, the env or the env file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "prod-"));
    try {
      expect(await productionProblem(profile(PROD_ENGINE_SOCKET, dir), { env: {} })).toMatch(
        /deployment's own isolation Engine/,
      );
      expect(
        await productionProblem(profile("/run/harness/socket/engine.sock", dir), {
          env: { CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR: "/run/harness/socket" },
        }),
      ).toMatch(/deployment's own isolation Engine/);
      expect(
        await productionProblem(profile("/run/harness/engine.sock", dir), {
          env: { CAPYBARA_EXTENSION_ENGINE_SOCKET: "/run/harness/engine.sock" },
        }),
      ).toMatch(/deployment's own isolation Engine/);
      // The same directory by another path is still prod's.
      await mkdir(join(dir, "state"));
      expect(
        await productionProblem(profile("/run/harness/engine.sock", join(dir, "state")), {
          env: {},
          prodEnv: { CAPYBARA_EXTENSION_ENGINE_STATE_DIRECTORY: join(dir, ".", "state") },
        }),
      ).toMatch(/guard state directory: use a new one/);
      // Past those checks it asks the Engine, which is not there.
      expect(
        await productionProblem(profile(join(dir, "none.sock"), join(dir, "state")), { env: {} }),
      ).toMatch(/did not list its containers/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("needs a dedicated test dockerd and no shared test service on a reference host", async () => {
    expect(
      await referenceHostProblem({ CAPYBARA_TEST_DATABASE_URL: "postgres://x", DOCKER_HOST: "" }),
    ).toMatch(/unset CAPYBARA_TEST_DATABASE_URL/);
    expect(await referenceHostProblem({})).toMatch(/set DOCKER_HOST/);
    expect(await referenceHostProblem({ DOCKER_HOST: "tcp://10.0.0.1:2375" })).toMatch(
      /set DOCKER_HOST/,
    );
    expect(await referenceHostProblem({ DOCKER_HOST: "unix:///var/run/docker.sock" })).toMatch(
      /dedicated dockerd of their own/,
    );
    expect(await referenceHostProblem({ DOCKER_HOST: `unix://${PROD_ENGINE_SOCKET}` })).toMatch(
      /dedicated dockerd/,
    );
    expect(
      await referenceHostProblem(
        { DOCKER_HOST: "unix:///run/harness/engine.sock" },
        "/run/harness/engine.sock",
      ),
    ).toMatch(/dedicated dockerd/);
    expect(
      await referenceHostProblem({
        DOCKER_HOST: "unix:///run/custom-prod/socket/engine.sock",
        CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR: "/run/custom-prod/socket",
      }),
    ).toMatch(/dedicated dockerd/);
    expect(
      await referenceHostProblem(
        { DOCKER_HOST: "unix:///run/custom-prod/socket/engine.sock" },
        undefined,
        {
          CAPYBARA_EXTENSION_ENGINE_SOCKET_DIR: "/run/custom-prod/socket",
        },
      ),
    ).toMatch(/dedicated dockerd/);
    expect(
      await referenceHostProblem(
        { DOCKER_HOST: "unix:///run/custom-prod/engine.sock" },
        undefined,
        {
          CAPYBARA_EXTENSION_ENGINE_SOCKET: "/run/custom-prod/engine.sock",
        },
      ),
    ).toMatch(/dedicated dockerd/);
    expect(
      await referenceHostProblem({ DOCKER_HOST: "unix:///run/capybara-load-docker/docker.sock" }),
    ).toBeUndefined();
  });
});

describe("the harness cgroup on a reference host (#1519)", () => {
  const weights = {
    "capybara.slice": 1000,
    "capybara.slice/capybara-kernel.slice": 400,
    "capybara.slice/capybara-data.slice": 400,
    "capybara.slice/capybara-lanes.slice": 100,
    "system.slice": 100,
    aegis: 100,
  };
  const placement = (over: Partial<CgroupPlacement> = {}): CgroupPlacement => ({
    path: "/capybara.slice/capybara-kernel.slice/run-u7.service",
    weights,
    ...over,
  });

  it("accepts the kernel slice with the production weights", () => {
    expect(cgroupPlacementProblem(placement())).toBeUndefined();
    // A lanes or data slice nothing has joined yet has no cgroup.
    expect(
      cgroupPlacementProblem(
        placement({ weights: { ...weights, "capybara.slice/capybara-lanes.slice": null } }),
      ),
    ).toBeUndefined();
  });

  it("refuses another cgroup, a wrong or missing weight, and no cgroup v2", () => {
    expect(
      cgroupPlacementProblem(placement({ path: "/user.slice/user-1000.slice/session-3.scope" })),
    ).toMatch(
      /not below \/capybara\.slice\/capybara-kernel\.slice\/.*systemd-run --slice=capybara-kernel\.slice/,
    );
    expect(
      cgroupPlacementProblem(placement({ weights: { ...weights, "capybara.slice": 100 } })),
    ).toMatch(/capybara\.slice has cpu\.weight 100, expected 1000/);
    expect(
      cgroupPlacementProblem(
        placement({ weights: { ...weights, "capybara.slice/capybara-lanes.slice": 400 } }),
      ),
    ).toMatch(/capybara-lanes\.slice has cpu\.weight 400, expected 100/);
    expect(
      cgroupPlacementProblem(
        placement({ weights: { ...weights, "capybara.slice/capybara-kernel.slice": null } }),
      ),
    ).toMatch(/no readable cpu\.weight/);
    expect(cgroupPlacementProblem(undefined)).toMatch(/no cgroup v2 path/);
  });

  it("reads its cgroup and the weights of the top-level groups and the Capybara slices", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cgroup-"));
    try {
      const root = join(dir, "fs");
      const group = async (path: string, weight?: string) => {
        await mkdir(join(root, path), { recursive: true });
        if (weight !== undefined) await writeFile(join(root, path, "cpu.weight"), weight);
      };
      await group("system.slice", "100\n");
      await group("aegisRtap0", "100\n");
      await group("capybara.slice", "1000\n");
      await group("capybara.slice/capybara-kernel.slice", "400\n");
      await group("init.scope");
      const self = join(dir, "cgroup");
      await writeFile(self, "0::/capybara.slice/capybara-kernel.slice/run-u7.service\n");
      const read = await readCgroupPlacement({ root, self, platform: "linux" });
      expect(read).toEqual({
        path: "/capybara.slice/capybara-kernel.slice/run-u7.service",
        weights: {
          aegisRtap0: 100,
          "capybara.slice": 1000,
          "capybara.slice/capybara-data.slice": null,
          "capybara.slice/capybara-kernel.slice": 400,
          "capybara.slice/capybara-lanes.slice": null,
          "init.scope": null,
          "system.slice": 100,
        },
      });
      expect(cgroupPlacementProblem(read)).toBeUndefined();
      expect(await readCgroupPlacement({ root, self, platform: "darwin" })).toBeUndefined();
      await writeFile(self, "12:cpu,cpuacct:/user.slice\n");
      expect(await readCgroupPlacement({ root, self, platform: "linux" })).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("the cgroup counters of a formal run (#1519 review M2, L1)", () => {
  it("reads system.slice CPU pressure and the lanes slice's cpu.stat", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cgroup-counters-"));
    try {
      const lanes = join(dir, "capybara.slice", "capybara-lanes.slice");
      await mkdir(lanes, { recursive: true });
      await mkdir(join(dir, "system.slice"));
      await writeFile(
        join(dir, "system.slice", "cpu.pressure"),
        "some avg10=0.00 avg60=0.10 avg300=0.00 total=1500000\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=250000\n",
      );
      await writeFile(
        join(lanes, "cpu.stat"),
        "usage_usec 9000000\nuser_usec 1\nsystem_usec 1\nnr_periods 400\nnr_throttled 12\nthrottled_usec 30000\n",
      );
      expect(await readCgroupCounters({ root: dir, platform: "linux" })).toEqual({
        systemPressure: { someUsec: 1500000, fullUsec: 250000 },
        lanes: { usageUsec: 9000000, periods: 400, throttledPeriods: 12, throttledUsec: 30000 },
      });
      await rm(join(lanes, "cpu.stat"));
      expect(await readCgroupCounters({ root: dir, platform: "linux" })).toMatchObject({
        lanes: null,
      });
      expect(await readCgroupCounters({ root: dir, platform: "darwin" })).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("the daemons of a reference-host run (2.7a review N-M1, L2, L3)", () => {
  /** A fake dockerd answering /info on a Unix socket. */
  const fakeDaemon = async (path: string, info: object): Promise<Server> => {
    const server = createServer((_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(info));
    });
    await new Promise<void>((done) => server.listen(path, done));
    return server;
  };
  const own = (id: string, namespace: string) => ({
    ID: id,
    Containerd: { Namespaces: { Containers: namespace, Plugins: `${namespace}-plugins` } },
  });

  it("counts every published port off 127.0.0.1 and ::1", () => {
    expect(nonLoopbackBindings("pg 127.0.0.1:32768->5432/tcp, [::1]:32768->5432/tcp")).toEqual([]);
    expect(nonLoopbackBindings("pg 5432/tcp")).toEqual([]);
    expect(
      nonLoopbackBindings(
        "pg 0.0.0.0:1->5432/tcp, :::1->5432/tcp, 10.0.0.5:2->6379/tcp, 127.0.0.1:3->80/tcp",
      ),
    ).toEqual(["0.0.0.0:1->5432/tcp", ":::1->5432/tcp", "10.0.0.5:2->6379/tcp"]);
  });

  it("allows only the exact scale service bindings on the private address", () => {
    const allowed = ["172.16.0.97:29451", "172.16.0.97:29452"];
    expect(
      nonLoopbackBindings(
        "pg 127.0.0.1:29451->5432/tcp, 172.16.0.97:29451->5432/tcp, 172.16.0.97:29452->6379/tcp",
        allowed,
      ),
    ).toEqual([]);
    // another port on that address, another address, or a wildcard still counts
    expect(
      nonLoopbackBindings(
        "x 172.16.0.97:5432->5432/tcp, 172.16.0.98:29451->5432/tcp, 0.0.0.0:29452->6379/tcp",
        allowed,
      ),
    ).toEqual([
      "172.16.0.97:5432->5432/tcp",
      "172.16.0.98:29451->5432/tcp",
      "0.0.0.0:29452->6379/tcp",
    ]);
  });

  it("refuses the default containerd namespaces or none reported", () => {
    expect(containerdNamespaceProblem("d", own("x", "capyload"))).toBeUndefined();
    expect(containerdNamespaceProblem("d", own("x", "moby"))).toMatch(/default containerd/);
    expect(
      containerdNamespaceProblem("d", {
        Containerd: { Namespaces: { Containers: "capyload", Plugins: "plugins.moby" } },
      }),
    ).toMatch(/plugins\.moby/);
    expect(containerdNamespaceProblem("d", {})).toMatch(/does not report/);
  });

  it("checks both dockerds and that testcontainers uses the DOCKER_HOST one", async () => {
    const dir = await mkdtemp(join(tmpdir(), "daemons-"));
    const servers: Server[] = [];
    try {
      const test = join(dir, "test.sock");
      const engine = join(dir, "engine.sock");
      const moby = join(dir, "moby.sock");
      servers.push(await fakeDaemon(test, own("TEST", "capyload")));
      servers.push(await fakeDaemon(engine, own("ENGINE", "capyengine")));
      servers.push(await fakeDaemon(moby, own("MOBY", "moby")));
      const env = { DOCKER_HOST: `unix://${test}` };
      expect(await referenceDaemonsProblem(env, engine, async () => "TEST")).toBeUndefined();
      expect(await referenceDaemonsProblem(env, engine, async () => "MOBY")).toMatch(
        /testcontainers uses another dockerd/,
      );
      expect(await referenceDaemonsProblem(env, moby, async () => "TEST")).toMatch(
        /isolation Engine uses the default containerd namespace/,
      );
      expect(
        await referenceDaemonsProblem(
          { DOCKER_HOST: `unix://${moby}` },
          engine,
          async () => "MOBY",
        ),
      ).toMatch(/DOCKER_HOST dockerd uses the default containerd namespace/);
      expect(
        await referenceDaemonsProblem({ DOCKER_HOST: `unix://${join(dir, "none.sock")}` }),
      ).toMatch(/unreachable/);
    } finally {
      for (const server of servers) server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("containerd namespaces from the dockerd process (Docker before 27)", () => {
  const SOCKET = "/run/capybara-load-docker/docker.sock";
  const enoent = () => Object.assign(new Error("missing"), { code: "ENOENT" });
  /** Processes by argv, and config files by path (a missing path is ENOENT, `null` unreadable). */
  const source = (
    processes: string[][],
    files: Record<string, string | null> = {},
  ): ProcessSource => ({
    processes: async () => processes.map((argv, index) => ({ pid: 100 + index, argv })),
    readFile: async (path) => {
      const text = files[path];
      if (text === undefined) throw enoent();
      if (text === null) throw Object.assign(new Error("denied"), { code: "EACCES" });
      return text;
    },
  });
  // prod's own daemons: socket activation, and setup.sh's Engine with its config file.
  const prodDefault = [
    "/usr/bin/dockerd",
    "-H",
    "fd://",
    "--containerd=/run/containerd/containerd.sock",
  ];
  const prodEngine = ["/usr/bin/dockerd", "--config-file=/etc/capybara-isolation/daemon.json"];
  const prodFiles = {
    "/etc/docker/daemon.json": JSON.stringify({ "data-root": "/mnt/data/docker" }),
    "/etc/capybara-isolation/daemon.json": JSON.stringify({
      hosts: ["unix:///run/capybara-isolation-engine/engine.sock"],
      "containerd-namespace": "capyiso",
      "containerd-plugins-namespace": "capyiso-plugins",
    }),
  };
  const ours = JSON.stringify({
    hosts: [`unix://${SOCKET}`],
    "containerd-namespace": "capyload",
    "containerd-plugins-namespace": "capyload-plugins",
  });

  it("reads the namespaces of the one dockerd serving the socket, from its config file", async () => {
    const found = await namespacesFromProcesses(
      SOCKET,
      source(
        [
          prodDefault,
          prodEngine,
          ["/usr/bin/dockerd", "--config-file", "/etc/capybara-load/docker.json"],
        ],
        { ...prodFiles, "/etc/capybara-load/docker.json": ours },
      ),
    );
    expect(found).toEqual({ Containers: "capyload", Plugins: "capyload-plugins" });
  });

  it("lets command-line flags win over the config file", async () => {
    const found = await namespacesFromProcesses(
      SOCKET,
      source([["dockerd", "-H", `unix://${SOCKET}`, "--containerd-namespace=flagged"]], {
        "/etc/docker/daemon.json": JSON.stringify({ "containerd-plugins-namespace": "p" }),
      }),
    );
    expect(found).toEqual({ Containers: "flagged", Plugins: "p" });
  });

  it("fails closed: no dockerd, several, or an unreadable configuration", async () => {
    expect(
      await namespacesFromProcesses(SOCKET, source([prodDefault, prodEngine], prodFiles)),
    ).toMatch(/^no dockerd process\(es\) serve/);
    const twice = ["dockerd", `--host=unix://${SOCKET}`];
    expect(await namespacesFromProcesses(SOCKET, source([twice, twice]))).toMatch(
      /^2 dockerd process\(es\) serve .*\(pids 100, 101\)/,
    );
    // Which socket an unreadable explicit config serves is unknown: refuse.
    expect(
      await namespacesFromProcesses(
        SOCKET,
        source([["dockerd", "--config-file", "/etc/x.json"]], { "/etc/x.json": null }),
      ),
    ).toMatch(/cannot read the configuration of dockerd pid 100 \(\/etc\/x\.json\)/);
    // An unreadable default config, likewise.
    expect(
      await namespacesFromProcesses(
        SOCKET,
        source([["dockerd"]], { "/etc/docker/daemon.json": null }),
      ),
    ).toMatch(/cannot read the configuration/);
    // The serving dockerd's own namespaces must be readable.
    expect(
      await namespacesFromProcesses(
        SOCKET,
        source([["dockerd", "-H", `unix://${SOCKET}`, "--config-file", "/etc/x.json"]], {
          "/etc/x.json": "{ not json",
        }),
      ),
    ).toMatch(/cannot read the configuration/);
    const failing: ProcessSource = {
      processes: async () => {
        throw new Error("EPERM");
      },
      readFile: async () => "",
    };
    expect(await namespacesFromProcesses(SOCKET, failing)).toMatch(/cannot list the processes/);
  });

  it("refuses moby from the process and prefers /info when it reports namespaces", async () => {
    const mobyDaemon = source([["dockerd", "-H", `unix://${SOCKET}`]]);
    expect(await daemonNamespaceProblem("d", SOCKET, {}, mobyDaemon)).toMatch(
      /default containerd namespace moby/,
    );
    expect(await daemonNamespaceProblem("d", SOCKET, {}, source([]))).toMatch(
      /cannot be read from its process: no dockerd/,
    );
    const info = { Containerd: { Namespaces: { Containers: "capyload", Plugins: "capyload-p" } } };
    expect(await daemonNamespaceProblem("d", SOCKET, info, mobyDaemon)).toBeUndefined();
  });
});

describe("cold p99 sample floor (2.7a review L3)", () => {
  const cold = {
    id: "cold-p99",
    label: "cold",
    target: "<= 1",
    value: 10,
    unit: "ms",
    status: "PASS",
  } as const;

  it("judges a warm p99 under 1000 warm samples in either arm as no data, a miss (#1519)", () => {
    const warm = {
      id: "warm-p99",
      label: "Added warm p99",
      target: "<= 10 ms",
      value: 10.59,
      unit: "ms" as const,
      status: "MISS" as const,
    };
    const window = (isolated: number, control: number) => ({
      cold: 100,
      minimum: 100,
      warm: isolated,
      controlWarm: control,
      warmMinimum: 1000,
      laneStarts: 0,
      laneObservations: 0,
    });
    // The formal 4.3a burst window had 170: its p99 was its second largest sample.
    expect(judgeWindow([warm], window(170, 173))).toEqual([
      {
        ...warm,
        value: null,
        status: "MISS",
        nullPolicy: "warm-sample-floor",
        note: "no data: isolated N=170, control N=173, fewer than 1000 warm samples",
      },
    ]);
    // An added p99 needs the floor in the control arm too (#2217 review L1).
    expect(judgeWindow([warm], window(1200, 900))[0]).toMatchObject({
      value: null,
      nullPolicy: "warm-sample-floor",
    });
    // A judged row states both counts as well (#2217 review L2).
    expect(judgeWindow([warm], window(1000, 1010))).toEqual([
      { ...warm, note: "isolated N=1000, control N=1010" },
    ]);
  });

  it("lengthens a step's windows to reach the warm p99 sample floor, never shortens them (#1519)", () => {
    const ramp = { steadyMs: 300_000, burstMs: 60_000 };
    const at500 = mixLoad(500, "reference");
    // 2/s steady and 3/s burst at 500 members: 1100 planned samples each (10% margin).
    expect(stepWindows(at500, ramp, 1000)).toEqual({ steadyMs: 550_000, burstMs: 367_000 });
    // A floor the ramp's windows already reach keeps them.
    expect(stepWindows(at500, ramp, 1)).toEqual(ramp);
    // More members offer more calls: shorter added windows, never below the ramp's.
    const at2000 = mixLoad(2000, "reference");
    const larger = stepWindows(at2000, ramp, 1000);
    expect(larger.steadyMs).toBeLessThan(550_000);
    expect(larger.steadyMs).toBeGreaterThanOrEqual(ramp.steadyMs);
    expect(larger.burstMs).toBeGreaterThanOrEqual(ramp.burstMs);
  });

  it("judges a cold p99 with too few samples as no data, a miss", () => {
    const window = (count: number, laneStarts?: number) => ({
      cold: count,
      minimum: 100,
      laneStarts,
      laneObservations: laneStarts,
    });
    expect(judgeWindow([cold], window(40))).toEqual([
      {
        ...cold,
        value: null,
        status: "MISS",
        nullPolicy: "cold-sample-floor",
        note: "no data: 40 cold samples, fewer than 100",
      },
    ]);
    expect(judgeWindow([cold], window(100))).toEqual([cold]);
    const skipped = { ...cold, status: "SKIPPED" as const, value: null };
    expect(judgeWindow([skipped], window(0))).toEqual([skipped]);
  });

  it("passes the lane-start budgets in a window in which no lane started", () => {
    const laneStart = {
      id: "lane-start-p95",
      label: "lane start",
      target: "<= 1",
      value: null,
      unit: "ms",
      status: "MISS",
      note: "no data",
    } as const;
    const window = (laneStarts: number | undefined) => ({
      cold: 100,
      minimum: 100,
      laneStarts,
      laneObservations: laneStarts,
    });
    expect(judgeWindow([laneStart], window(0))).toEqual([
      {
        ...laneStart,
        status: "PASS",
        nullPolicy: "no-lane-start",
        note: "no lane started in this window",
      },
    ]);
    // Lane starts without a latency figure, or no host metrics at all, stay a miss.
    expect(judgeWindow([laneStart], window(3))).toEqual([laneStart]);
    expect(judgeWindow([laneStart], window(undefined))).toEqual([laneStart]);
  });
});

describe("capacity orchestration", () => {
  const budget = (id: string, status: BudgetResult["status"]): BudgetResult => ({
    id,
    label: id,
    target: "<= 1",
    value: 0,
    unit: "ms",
    status,
  });

  /** A runner that writes no samples and passes steps up to `limit` members. */
  const fakeRunner = (limit: number, calls: RunOptions[]) => async (options: RunOptions) => {
    calls.push(options);
    const members = options.step?.members ?? options.profile.deployments[0]?.orgs[0]?.members ?? 0;
    const status: BudgetResult["status"] = members <= limit ? "PASS" : "MISS";
    const window = (warm: BudgetResult["status"]) => [
      budget("warm-p95", warm),
      ...[
        "warm-p99",
        "cold-p95",
        "cold-p99",
        "cold-wait",
        "rejections",
        "lane-start-p95",
        "lane-start-p99",
        "model-first-delta",
        "model-throughput",
      ].map((id) => budget(id, "PASS")),
    ];
    const report = {
      harness: "isolation-load",
      version: 1,
      profile: options.profile.name,
      status: "completed",
      startedAt: "",
      finishedAt: "",
      host: { platform: "linux", arch: "x64", node: "v24", cpus: 4, memoryBytes: 16 * GIB },
      isolation: { available: true, image: "sha256:image" },
      arms: {},
      revocation: { status: "skipped", reason: "test" },
      budgets: [],
      windows: { steady: window("PASS"), burst: window(status) },
      services: { postgres: { version: "17", maxConnections: "200", sharedBuffers: "1GB" } },
      notes: [],
    } as unknown as IsolationLoadReport;
    await writeFile(join(options.outDir, "marker"), "").catch(() => {});
    return { report };
  };

  it.each(["reference", "channel-heavy", "model-heavy", "connector-heavy"] as const)(
    "keeps the fairness workload for %s in both cap settings",
    async (mix) => {
      const outDir = await mkdtemp(join(tmpdir(), "fairness-"));
      try {
        const calls: RunOptions[] = [];
        await runCapacity({
          profile: capacityProfile,
          outDir,
          skipRevocation: true,
          mixes: [mix],
          ramp: { startMembers: 500, growth: 2, maxSteps: 1, bisect: false },
          runner: fakeRunner(500, calls),
        });
        expect(calls.map((c) => c.fairnessMix)).toEqual([undefined, mix, mix]);
        expect(calls.slice(1).every((c) => !c.step)).toBe(true);
      } finally {
        await rm(outDir, { recursive: true, force: true });
      }
    },
  );

  it("drives the fairness phase's heavy principal at a fixed demand (ruling 2026-12-18, #1519)", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "fairness-"));
    try {
      const run = async (heavyRate?: number) => {
        const calls: RunOptions[] = [];
        const result = await runCapacity({
          profile: capacityProfile,
          outDir,
          skipRevocation: true,
          mixes: ["reference"],
          ramp: { startMembers: 500, growth: 2, maxSteps: 1, bisect: false },
          runner: fakeRunner(500, calls),
          ...(heavyRate !== undefined && { heavyRate }),
        });
        return { calls, fairness: result.mixes[0]?.fairness };
      };
      // The profile's real heavy user: 50 calls/s on both fairness runs, never on a ramp step.
      const profiled = await run();
      expect(capacityProfile.load.heavy.fairnessRate).toBe(50);
      expect(profiled.calls.map((c) => c.heavyRate)).toEqual([undefined, 50, 50]);
      expect(profiled.fairness?.heavyRate).toBe(50);
      // A business scenario sets its own demand.
      const scenario = await run(20);
      expect(scenario.calls.map((c) => c.heavyRate)).toEqual([undefined, 20, 20]);
      expect(scenario.fairness?.heavyRate).toBe(20);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  it("runs fairness at its fixed demand without a sustainable step (4.3a gate ruling)", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "fairness-"));
    try {
      const calls: RunOptions[] = [];
      // every step misses: no sustainable step, and fairness still runs at the first step
      const result = await runCapacity({
        profile: capacityProfile,
        outDir,
        skipRevocation: true,
        mixes: ["reference"],
        ramp: { startMembers: 500, growth: 2, maxSteps: 1, bisect: false },
        runner: fakeRunner(100, calls),
      });
      expect(result.mixes[0]?.sustainable).toBeUndefined();
      expect(calls.map((c) => c.fairnessMix)).toEqual([undefined, "reference", "reference"]);
      expect(calls.slice(1).map((c) => c.heavyRate)).toEqual([50, 50]);
      expect(calls[1]?.profile.deployments[0]?.orgs[0]?.members).toBe(500);
      expect(result.mixes[0]?.fairness).toMatchObject({ members: 500, atSustainable: false });
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  it("runs the revocation step and fails a formal round whose gate is skipped", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "revocation-"));
    try {
      const run = (revocation: RevocationResult, referenceHost: boolean) =>
        runCapacity({
          profile: capacityProfile,
          outDir,
          mixes: ["reference"],
          ramp: { startMembers: 500, growth: 2, maxSteps: 1, bisect: false },
          runner: fakeRunner(500, []),
          revocationRunner: async (options) => {
            expect(options.outDir).toBe(join(outDir, "revocation"));
            return revocation;
          },
          ...(referenceHost && { referenceHost: true }),
        });
      const measured: RevocationResult = {
        status: "measured",
        latencyMs: 1_200,
        reason: "refused",
        waitedMs: 1_200,
        epoch: { before: "1", after: "2" },
      };
      // the fake fairness reports carry no rise: that gate is no data in this seam
      const passed = await run(measured, true);
      expect(passed.revocation).toEqual(measured);
      expect(passed.gates?.failed.filter((f) => f.startsWith("revocation"))).toEqual([]);
      const skipped = await run({ status: "skipped", reason: "needs two replicas" }, true);
      expect(skipped.gates).toMatchObject({ formal: true });
      expect(skipped.gates?.failed).toContain("revocation: skipped (needs two replicas)");
      expect(renderCapacityMarkdown(skipped)).toContain("**The formal round failed**");
      const late = await run({ ...measured, latencyMs: 6_000 }, false);
      expect(late.gates?.failed).toContain("revocation: 6000 ms (budget 5000 ms)");
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  it.each([2, 3])("withholds a skipped fairness workload at call %i", async (stop) => {
    const outDir = await mkdtemp(join(tmpdir(), "fairness-"));
    try {
      const calls: RunOptions[] = [];
      const result = await runCapacity({
        profile: capacityProfile,
        outDir,
        skipRevocation: true,
        mixes: ["reference"],
        ramp: { startMembers: 500, growth: 2, maxSteps: 1, bisect: false },
        runner: async (opts) => {
          const r = await fakeRunner(500, calls)(opts);
          if (calls.length === stop) r.report.status = "skipped";
          return r;
        },
      });
      expect(result.status).toBe("skipped");
      expect(calls).toHaveLength(stop);
      expect(result.mixes[0]?.steps).toHaveLength(1);
      expect(result.mixes[0]?.fairness).toBeUndefined();
      expect(result.mixes[0]?.sustainable).toBeUndefined();
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  it("keeps the ramp windows' cold probe rate on a lengthened step (#2217 review M1)", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "capacity-cold-"));
    try {
      const run = async (minWarmSamples: number) => {
        const calls: RunOptions[] = [];
        await runCapacity({
          profile: capacityProfile,
          outDir,
          skipRevocation: true,
          mixes: ["reference"],
          ramp: { startMembers: 500, growth: 2, maxSteps: 1, bisect: false },
          skipFairness: true,
          minWarmSamples,
          runner: fakeRunner(500, calls),
        });
        const step = calls[0];
        if (!step) throw new Error("Expected a step");
        return { bursts: step.profile.load.cold.bursts, seconds: step.profile.durationMs / 1000 };
      };
      const ramp = await run(1);
      const lengthened = await run(1000);
      // About 2.5x longer at 500 members; the cold probes per second stay the same (rounded up).
      expect(lengthened.seconds).toBeGreaterThan(2 * ramp.seconds);
      expect(lengthened.bursts / lengthened.seconds).toBeGreaterThanOrEqual(
        ramp.bursts / ramp.seconds,
      );
      expect(lengthened.bursts / lengthened.seconds).toBeLessThan((ramp.bursts + 1) / ramp.seconds);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  it("ramps each requested mix, honours an injected miss and writes the capacity report", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "capacity-"));
    try {
      const calls: RunOptions[] = [];
      const report = await runCapacity({
        profile: capacityProfile,
        outDir,
        skipRevocation: true,
        mixes: ["reference", "connector-heavy"],
        ramp: { startMembers: 100, growth: 2, maxSteps: 5, bisect: false },
        skipFairness: true,
        // ramp mechanics only: keep the ramp's window lengths (no warm p99 sample floor)
        minWarmSamples: 1,
        runner: fakeRunner(1_000, calls),
        // The injected miss at step 2 of each mix: the ramp stops and step 1 is sustainable.
        adjustStep: (verdict) =>
          verdict.members === 200 ? { ...verdict, pass: false, misses: ["injected"] } : verdict,
      });
      expect(report.mixes.map((mix) => mix.mix)).toEqual(["reference", "connector-heavy"]);
      for (const mix of report.mixes) {
        expect(mix.steps.map((step) => [step.members, step.pass])).toEqual([
          [100, true],
          [200, false],
        ]);
        expect(mix.sustainable?.members).toBe(100);
        expect(mix.sustainable?.rating.rating).toBe(100);
        expect(mix.durationMs).toBeGreaterThanOrEqual(0);
      }
      // Every step runs both arms with no heavy principal and a steady window plus a burst.
      expect(calls[0]?.step).toMatchObject({
        members: 100,
        heavyPrincipals: 0,
        schedule: { steadyMs: 300_000, burst: { durationMs: 60_000 } },
      });
      expect(calls[0]?.profile.ramp).toBeUndefined();
      expect(report.host.services?.postgres?.version).toBe("17");
      const markdown = await readFile(join(outDir, "capacity-report.md"), "utf8");
      expect(markdown).toContain("## Mix: connector-heavy");
      expect(markdown).toContain("| 2 | 200 |");
      expect(markdown).toContain("injected");
      expect(
        JSON.parse(await readFile(join(outDir, "capacity-report.json"), "utf8")),
      ).toMatchObject({ kind: "capacity", status: "completed" });
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  it("stops when a budget misses in the burst window", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "capacity-"));
    try {
      const report = await runCapacity({
        profile: capacityProfile,
        outDir,
        skipRevocation: true,
        mixes: ["reference"],
        ramp: { startMembers: 100, growth: 2, maxSteps: 5, bisect: false },
        skipFairness: true,
        runner: fakeRunner(300, []),
      });
      const [mix] = report.mixes;
      expect(mix?.steps.map((step) => step.members)).toEqual([100, 200, 400]);
      expect(mix?.steps.at(-1)?.misses).toEqual(["warm-p95 (burst)"]);
      expect(mix?.sustainable?.members).toBe(200);
      expect(mix?.sustainable?.lowerBound).toBe(false);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  it("labels a sustainable load at the step cap a lower bound", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "capacity-"));
    try {
      const report = await runCapacity({
        profile: capacityProfile,
        outDir,
        skipRevocation: true,
        mixes: ["reference"],
        ramp: { startMembers: 100, growth: 2, maxSteps: 2, bisect: false },
        skipFairness: true,
        runner: fakeRunner(10_000, []),
      });
      expect(report.mixes[0]?.stop).toBe("max-steps");
      expect(report.mixes[0]?.sustainable).toMatchObject({ members: 200, lowerBound: true });
      // No samples were written: the measured rating has no data.
      expect(report.mixes[0]?.sustainable?.measuredRating).toBeNull();
      const markdown = await readFile(join(outDir, "capacity-report.md"), "utf8");
      expect(markdown).toContain("| reference | ≥ 200 |");
      expect(markdown).toContain("Sustainable load: ≥ 200 members (lower bound");
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  it.each(["isolated", "control", "missing", "driver", "fairness"] as const)(
    "bisects only an isolated channel backlog on a ramp step (%s)",
    async (scenario) => {
      const outDir = await mkdtemp(join(tmpdir(), "capacity-"));
      try {
        const passing = fakeRunner(10_000, []);
        const result = runCapacity({
          profile: capacityProfile,
          outDir,
          skipRevocation: true,
          mixes: ["channel-heavy"],
          ramp: { startMembers: 100, growth: 2, maxSteps: 5, bisect: true },
          skipFairness: scenario !== "fairness",
          runner: async (options) => {
            const { report } = await passing(options);
            if (scenario === "fairness" ? !!options.step : options.step?.members !== 200)
              return { report };
            const broken =
              scenario === "missing"
                ? "channel delivery evidence missing in the isolated arm (steady-b)"
                : scenario === "driver"
                  ? "channel driver-saturated in the isolated arm (steady-b)"
                  : `channel backlog persists in the ${scenario === "control" ? "control" : "isolated"} arm (steady-a)`;
            return { report, broken };
          },
        });
        if (scenario !== "isolated") {
          await expect(result).rejects.toThrow(/no usable data: channel/);
          return;
        }
        const [mix] = (await result).mixes;
        expect(mix?.steps.map((s) => [s.members, s.pass])).toEqual([
          [100, true],
          [200, false],
          [150, true],
        ]);
        expect(mix?.steps[1]?.misses[0]).toMatch(/^overloaded: channel backlog/);
        expect(mix?.sustainable?.members).toBe(150);
      } finally {
        await rm(outDir, { recursive: true, force: true });
      }
    },
  );
  it.each(["overload", "control", "missing"] as const)(
    "keeps the model ramp knee distinct from broken traffic (%s)",
    async (scenario) => {
      const outDir = await mkdtemp(join(tmpdir(), "capacity-"));
      try {
        const passing = fakeRunner(10_000, []);
        const result = runCapacity({
          profile: capacityProfile,
          outDir,
          skipRevocation: true,
          mixes: ["model-heavy"],
          ramp: { startMembers: 100, growth: 2, maxSteps: 5, bisect: true },
          skipFairness: true,
          runner: async (options) => {
            const { report } = await passing(options);
            if (options.step?.members !== 200) return { report };
            const arm = (kind: ArmReport["kind"]) => {
              const failedArm = scenario === "control" ? "control" : "isolated";
              const failures = kind === failedArm ? 1 : 0;
              const warm = { count: 10 - failures };
              return {
                kind,
                samples: { ok: 20 },
                workloads: { model: { calls: 10, failures, warm } },
                model: {
                  firstDelta: scenario === "missing" && kind === "isolated" ? { count: 0 } : warm,
                  deltasPerSecond: warm,
                },
              } as ArmReport;
            };
            report.arms = { control: arm("control"), isolated: arm("isolated") };
            const broken = brokenReason(report);
            return { report, ...(broken && { broken }) };
          },
        });
        if (scenario !== "overload") {
          await expect(result).rejects.toThrow(/no usable data: model samples/);
          return;
        }
        const [mix] = (await result).mixes;
        expect(mix?.steps.map(({ members, pass }) => [members, pass])).toEqual([
          [100, true],
          [200, false],
          [150, true],
        ]);
        expect(mix?.steps[1]?.misses[0]).toMatch(/^overloaded:/);
        expect(mix?.sustainable?.members).toBe(150);
      } finally {
        await rm(outDir, { recursive: true, force: true });
      }
    },
  );

  it("counts an isolated arm with no successful call as a miss, a broken control as a failure", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "capacity-"));
    try {
      const calls: RunOptions[] = [];
      const passing = fakeRunner(10_000, calls);
      const overloaded = async (options: RunOptions) => {
        const result = await passing(options);
        return (options.step?.members ?? 0) > 150
          ? { ...result, broken: "the isolated arm produced no successful calls (queue_full: 9)" }
          : result;
      };
      const report = await runCapacity({
        profile: capacityProfile,
        outDir,
        skipRevocation: true,
        mixes: ["reference"],
        ramp: { startMembers: 100, growth: 2, maxSteps: 5, bisect: false },
        skipFairness: true,
        runner: overloaded,
      });
      expect(report.mixes[0]?.steps.at(-1)?.misses[0]).toMatch(/^overloaded: the isolated arm/);
      expect(report.mixes[0]?.sustainable?.members).toBe(100);
      await expect(
        runCapacity({
          profile: capacityProfile,
          outDir,
          skipRevocation: true,
          mixes: ["reference"],
          ramp: { startMembers: 100, growth: 2, maxSteps: 5, bisect: false },
          skipFairness: true,
          runner: async (options) => ({
            ...(await passing(options)),
            broken: "the in-process control arm produced no successful calls",
          }),
        }),
      ).rejects.toThrow(/no usable data: the in-process control arm/);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });
});
