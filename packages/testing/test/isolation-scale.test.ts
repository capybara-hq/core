import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { resolveCapacity } from "@capybara-hq/kernel";
import { ModelError } from "@capybara-hq/plugin-sdk";
import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import * as capacity from "../src/isolation-load/capacity.js";
import { parseCli } from "../src/isolation-load/cli.js";
import * as host from "../src/isolation-load/host.js";
import { mixLoad } from "../src/isolation-load/load-model.js";
import { remoteError } from "../src/isolation-load/process-protocol.js";
import { capacityProfile } from "../src/isolation-load/profiles/capacity.js";
import { profileNamed } from "../src/isolation-load/profiles/index.js";
import { DEFAULT_RAMP, stepMembers } from "../src/isolation-load/ramp.js";
import { type BudgetResult, evaluateBudgets, stepMisses } from "../src/isolation-load/report.js";
import * as load from "../src/isolation-load/run.js";
import {
  type Command,
  checkout,
  measureTogether,
  runScale,
  scaleRamp,
} from "../src/isolation-load/scale.js";
import * as agent from "../src/isolation-load/scale-agent.js";
import {
  agentTarget,
  agentToken,
  aliases,
  connectAgent,
  listenAgent,
} from "../src/isolation-load/scale-agent.js";
import * as resources from "../src/isolation-load/scale-resources.js";
import { sampleStep } from "../src/isolation-load/scale-resources.js";
import { ScaleRound } from "../src/isolation-load/scale-round.js";
import * as services from "../src/isolation-load/scale-services.js";
import {
  attachServices,
  type Cleanup,
  cleanup,
  rejectExternalServices,
} from "../src/isolation-load/scale-services.js";
import {
  type Measurement,
  scaleWorker,
  transitionEvidence,
} from "../src/isolation-load/scale-worker.js";
import { prepareScale400 } from "../src/isolation-load/scale400.js";

// The worker normally reads a Linux host identity. Keep its serialization test portable.
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    readFile: (...args: Parameters<typeof fs.readFile>) =>
      args[0] === "/etc/machine-id"
        ? Promise.resolve(Buffer.from("fixture"))
        : fs.readFile(...args),
  };
});

describe("scale", () => {
  it.each([
    [29451, true],
    [29452, true],
    [29453, true],
    [29453, false],
  ] as const)(
    "refuses occupied 127.0.0.1:%i at bootstrap (service host %s)",
    async (port, owner) => {
      const occupied = createServer();
      occupied.listen(port, "127.0.0.1");
      await once(occupied, "listening");
      try {
        const token = agentToken();
        await expect(
          (async () => {
            const unexpected = await listenAgent(token, async () => {}, 29453, owner);
            const peer = await connectAgent(unexpected.port, token);
            await unexpected.done;
            peer.close();
          })(),
        ).rejects.toThrow(`Scale requires free 127.0.0.1:${port}`);
      } finally {
        await new Promise<void>((resolve) => occupied.close(() => resolve()));
      }
    },
  );

  it.each(["open", "wrong", "missing", "valid"])(
    "checks cache identity on attach (%s)",
    async (mode) => {
      const stack: Cleanup = [];
      const ticket = {
        pgPort: 29451,
        redisPort: 29452,
        password: agentToken(),
        redisPassword: agentToken(),
        ca: "test",
        nonce: agentToken(),
      };
      vi.spyOn(pg, "Client").mockImplementation(
        class {
          async connect() {}
          async query() {}
          async end() {}
        } as unknown as typeof pg.Client,
      );
      // Check actual wire order, including any implicit commands sent by the client.
      const script = [
        {
          request: "*1\r\n$4\r\nping\r\n",
          reply: mode === "open" ? "+PONG" : "-NOAUTH Authentication required.",
        },
      ];
      if (mode !== "open")
        script.push(
          { request: `*2\r\n$4\r\nauth\r\n$64\r\n${ticket.redisPassword}\r\n`, reply: "+OK" },
          {
            request: "*2\r\n$3\r\nget\r\n$9\r\nscale:run\r\n",
            reply:
              mode === "missing"
                ? "$-1"
                : `$64\r\n${mode === "valid" ? ticket.nonce : agentToken()}`,
          },
        );
      let connections = 0;
      const cache = createServer((socket) => {
        connections++;
        let buffer = "";
        socket.setEncoding("utf8").on("data", (chunk) => {
          buffer += chunk;
          const next = script[0];
          if (!next?.request.startsWith(buffer)) {
            socket.destroy();
            return;
          }
          if (buffer === next.request) {
            script.shift();
            buffer = "";
            socket.write(`${next.reply}\r\n`);
          }
        });
      });
      cache.listen(29452, "127.0.0.1");
      try {
        await once(cache, "listening");
        const result = attachServices(stack, ticket);
        if (mode === "valid") {
          const url = new URL((await result).pgAdminUrl);
          expect(url.searchParams.get("sslmode")).toBe("verify-full");
          expect(url.searchParams.get("sslrootcert")).toMatch(/\/ca\.crt$/);
        } else
          await expect(result).rejects.toThrow(
            mode === "open" ? "requires NOAUTH" : "nonce mismatch",
          );
        expect(connections).toBe(1);
        expect(script.length).toBe(0);
      } finally {
        vi.restoreAllMocks();
        await new Promise<void>((resolve) => cache.close(() => resolve()));
        await cleanup(stack);
      }
    },
  );

  it("records step-local host and service usage without disclosing IDs", async () => {
    vi.useFakeTimers();
    try {
      const read = vi.fn(async (id: string) => ({
        cpuNs: performance.now() * 1000,
        memoryBytes: id === "pg-id" ? 100 : 200,
      }));
      const result = await sampleStep(
        { postgres: "pg-id", valkey: "cache-id" },
        async () => {
          await vi.advanceTimersByTimeAsync(11000);
          return 1;
        },
        read,
      );
      expect(result.samples).toHaveLength(3);
      expect(result.samples[1]).toMatchObject({
        elapsedMs: 10000,
        nonFreeBytes: expect.any(Number),
        postgres: { memoryBytes: 100, cpuNs: expect.any(Number) },
        valkey: { memoryBytes: 200 },
      });
      expect(result.samples[1]).toHaveProperty("busyPercent");
      expect(JSON.stringify(result)).not.toContain("-id");
      const secondary = await sampleStep(undefined, async () => 1, read);
      expect(secondary.samples[0]).not.toHaveProperty("postgres");
      await expect(
        sampleStep(
          undefined,
          async () => {
            throw new Error("stop");
          },
          read,
        ),
      ).rejects.toThrow("stop");
      expect(read).toHaveBeenCalledTimes(6);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
  it("limits controller forwarding to the reserved agent listener", () => {
    expect(agentTarget(29453)).toBe("127.0.0.1:29453");
    for (const port of [29451, 29452, 22, 65535])
      expect(() => agentTarget(port)).toThrow("Invalid agent port");
  });
  it.each([
    [5432, 29452],
    [29451, 6379],
    [29452, 29451],
    [29451, 29451],
  ])("refuses service targets %i and %i before setup", async (pgPort, redisPort) => {
    const stack: Cleanup = [];
    try {
      await expect(
        attachServices(
          stack,
          { pgPort, redisPort, password: "", redisPassword: "", nonce: "", ca: "" },
          "--invalid",
        ),
      ).rejects.toThrow("Invalid service port");
      expect(stack).toHaveLength(0);
    } finally {
      await cleanup(stack);
    }
  });

  it("runs one synchronized ladder across two loopback agents and bisects a single replica miss", async () => {
    const servers = await Promise.all(
      [0, 1].map(async (index) => {
        const token = agentToken();
        const seen: number[] = [];
        const server = await listenAgent(token, async (peer) => {
          for (;;) {
            const request = await peer.read<{ members: number }>();
            if (!request.members) return;
            seen.push(request.members);
            await peer.write({
              members: request.members,
              misses: index === 1 && request.members >= 2000 ? ["warm-p95"] : [],
            });
          }
        });
        expect(server.host).toBe("127.0.0.1");
        const peer = await connectAgent(server.port, token);
        return { server, peer, seen };
      }),
    );
    try {
      const result = await scaleRamp(
        2,
        1800,
        { startMembers: 1000, growth: 2, maxSteps: 4, bisect: true },
        async (members) =>
          Promise.all(
            servers.map(async ({ peer }) => {
              await peer.write({ members });
              return peer.read<{ members: number; misses: string[] }>();
            }),
          ),
      );
      expect(result.members).toBe(3000);
      expect(result.ratio).toBeCloseTo(3000 / 3600);
      expect(result.steadyRuns).toBe(60);
      expect(result.burstRuns).toBe(90);
      expect(servers.map((s) => s.seen)).toEqual([
        [1000, 2000, 1500],
        [1000, 2000, 1500],
      ]);
      expect(profileNamed("scale").replicas).toEqual([2, 3]);
    } finally {
      await Promise.all(
        servers.map(async ({ peer, server }) => {
          await peer.write({ members: 0 });
          await server.done;
          peer.close();
        }),
      );
    }
  });
  it("does not reuse a token, accept a bad one or echo input", async () => {
    const token = agentToken();
    const server = await listenAgent(token, async (peer) => {
      await peer.read();
    });
    const bad = agentToken();
    await expect(connectAgent(server.port, bad)).rejects.toThrow(/^Scale connection closed$/);
    const client = await connectAgent(server.port, token);
    await expect(connectAgent(server.port, token)).rejects.toThrow();
    await client.write("done");
    await server.done;
    client.close();
  });
  it("refuses an existing deployment before doing any work", () => {
    for (const name of [
      "CAPYBARA_DB__URL",
      "CAPYBARA_REDIS__URL",
      "CAPYBARA_TEST_PG_ADMIN_URL",
      "PGHOST",
      "DATABASE_URL",
      "REDIS_URL",
    ])
      expect(() => rejectExternalServices({ [name]: "existing" })).toThrow(/external/);
    expect(() => rejectExternalServices({})).not.toThrow();
  });
  it("rejects SSH options, duplicate hosts and non-reference counts", () => {
    for (const arg of ["-oProxyCommand=x,a", "a,a", "a", "a,b,c,d", "a,b x"])
      expect(() => aliases(arg)).toThrow();
  });
  it("fails closed on missing or mismatched replica data", async () => {
    const config = { startMembers: 500, growth: 2, maxSteps: 2, bisect: true };
    await expect(
      scaleRamp(2, 500, config, async () => [{ members: 500, misses: [] }]),
    ).rejects.toThrow();
    await expect(scaleRamp(2, 0, config, async () => [])).rejects.toThrow();
  });
});

it("synchronizes real round barriers over two independent agent sessions", async () => {
  const seen: string[][] = [[], []];
  const agents = await Promise.all(
    seen.map(async (events, index) => {
      const token = agentToken();
      const server = await listenAgent(token, async (peer) => {
        const { members } = await peer.read<{ members: number }>();
        const round = new ScaleRound(
          peer,
          index,
          2,
          { pgAdminUrl: "", redisUrl: "", pgRttMs: 1 },
          "",
          false,
          false,
        );
        const orgs = await round.sync("orgs", index === 0 ? ["one"] : []);
        events.push(...orgs);
        await round.sync("ready");
        await peer.write({ stage: "measured", value: { members, misses: [] } });
      });
      return { server, peer: await connectAgent(server.port, token) };
    }),
  );
  try {
    const result = await measureTogether(
      agents.map((a) => a.peer),
      { task: "ramp", members: 500 },
    );
    expect(result.map((m) => m.members)).toEqual([500, 500]);
    expect(seen).toEqual([["one"], ["one"]]);
    await Promise.all(agents.map((a) => a.server.done));
  } finally {
    for (const a of agents) a.peer.close();
  }
});
it("invalidates a rolling interval with a throughput dip even when calls complete", () => {
  const interval = { event: "cutover", start: 5000, end: 7000 };
  const good = {
    workload: "model" as const,
    issuedAt: 4800,
    endedAt: 6800,
    ok: true,
    deltas: 40,
    latencyMs: 2000,
  };
  expect(transitionEvidence([good], interval, 1, 20).pass).toBe(true);
  expect(transitionEvidence([{ ...good, latencyMs: 3000 }], interval, 1, 20).pass).toBe(false);
  expect(transitionEvidence([good], interval, 2, 20).pass).toBe(false);
  expect(transitionEvidence([good, { ...good, ok: false }], interval, 1, 20).pass).toBe(false);
});
it("unwinds every resource in reverse order, even if a stop fails", async () => {
  const seen: number[] = [];
  const stack = [1, 2, 3].map((id) => async () => {
    seen.push(id);
    if (id === 2) throw new Error("sensitive");
  });
  await expect(cleanup(stack)).rejects.toThrow(/^Scale cleanup failed$/);
  await cleanup(stack);
  expect(seen).toEqual([3, 2, 1]);
});
it("requires the matching baseline path and keeps shortened ramps out of scale", () => {
  expect(() => parseCli(["--profile", "scale"])).toThrow();
  expect(() => parseCli(["--profile", "scale", "--baseline", "one", "--steady", "1s"])).toThrow();
  expect(parseCli(["--profile", "scale", "--baseline", "one"])?.baseline).toBe("one");
  expect(remoteError(new ModelError("aborted", "lost")).code).toBe("aborted");
});

it("refuses deployment database settings at scale entry before any SSH or file access", async () => {
  const prior = process.env.CAPYBARA_DB__URL;
  process.env.CAPYBARA_DB__URL = "existing-deployment";
  try {
    await expect(runScale("unused", "unused")).rejects.toThrow(
      /^Scale refuses external database or cache configuration$/,
    );
  } finally {
    if (prior === undefined) delete process.env.CAPYBARA_DB__URL;
    else process.env.CAPYBARA_DB__URL = prior;
  }
});

function present<T>(item: T | undefined): T {
  if (item === undefined) throw new Error("Missing fixture value");
  return item;
}

const revision = "a".repeat(40);
const machine = { cpus: 4, memoryBytes: 16 * 1024 ** 3, node: "v24" };
const standard = { laneClass: "standard" } as const;
const ramp = { ...DEFAULT_RAMP, steadyMs: 300000, burstMs: 60000 };
function referenceReport(members: number, mode: "step" | "on" | "off", miss = false) {
  const fair = mode !== "step";
  const { steady, burst } = mixLoad(members, "reference");
  const config =
    mode === "off" ? { ...standard, adaptiveCapLoopTargetPercent: 100 } : { ...standard };
  const cold = fair ? 320 : 688;
  const warm = fair ? 1200 : 720;
  const total = warm + cold + 4 + (fair ? 2 : 0);
  const arm = (kind: string) => ({
    kind,
    replicas: 1,
    window: {
      start: new Date(0).toISOString(),
      end: new Date(fair ? 600003 : 360002).toISOString(),
    },
    samples: { ok: total, failed: 0, total, cold, fenced: 0 },
    rejections: { total: 0, byReason: {} },
    resources: { kernel: { cpuCores: 1 } },
    heavy: { calls: fair ? 2 : 0, failures: 0 },
    fairness: {
      withoutHeavyP95: 100,
      withHeavyP95: mode === "off" && kind === "isolated" ? 145 : 120,
      rise: mode === "off" && kind === "isolated" ? 0.45 : 0.2,
    },
    workloads: {
      channel: { calls: 2, failures: 0, warm: { count: 2 }, dispatch: {} },
      model: { calls: 2, failures: 0, warm: { count: 2 }, dispatch: {} },
      connector: {
        calls: warm + cold,
        failures: 0,
        warm: { count: warm, p95: 5, p99: 8 },
        cold: { count: cold, p95: 20, p99: 30 },
        dispatch: {},
      },
    },
    model: { firstDelta: { count: 2, p95: 200 }, deltasPerSecond: { count: 2, mean: 20 } },
    channel: {
      callbacks: 2,
      sends: 2,
      updates: 4,
      windows: ["steady-a", "steady-b"].map((phase, i) => ({
        phase,
        start: 300000 * i,
        end: i ? (fair ? 600000 : 360000) : 300000,
        rate: steady.inboundEventsPerSecond,
        scheduled: 1,
        issued: 1,
        accepted: 1,
        eventual: 1,
        completed: 1,
        failed: 0,
        updates: 2,
        editCounts: [2],
        digest: "same",
        pressure: { persistent: false },
        driverSaturated: false,
      })),
    },
  });
  const budgets = (): BudgetResult[] =>
    evaluateBudgets({
      budgets: capacityProfile.budgets,
      tokensPerSecond: 20,
      revocation: { status: "skipped", reason: "fixture" },
    }).map((row) => ({
      ...row,
      status: "PASS" as const,
      value: row.id === "heavy-principal" ? 0.2 : 0,
    }));
  const windows = { steady: budgets(), burst: budgets() };
  if (miss) Object.assign(present(windows.steady[0]), { value: 9, status: "MISS" });
  return {
    harness: "isolation-load",
    version: 1,
    status: "completed",
    profile: "capacity",
    host: { ...machine },
    source: { checkout: revision },
    isolation: { available: true, image: "image" },
    capacity: { config, resolved: resolveCapacity(config) },
    diagnosticsEnabled: fair,
    load: {
      org: "capacity",
      members,
      replicas: 1,
      heavyPrincipals: fair ? 1 : 0,
      durationMs: fair ? 600000 : 360000,
      warmupMs: 30000,
      offered: { ...steady, modelStreams: fair ? 7 : steady.modelStreams, heavyConcurrency: 12 },
      ...(!fair && { burstOffered: burst }),
      model: { tokensPerSecond: 20, streamLength: 40 },
      channel: { updatesPerInbound: 2 },
      cold: { bursts: fair ? 40 : 86, burstSize: 8 },
      seed: 1,
    },
    arms: { isolated: arm("isolated"), control: arm("control") },
    windows: fair ? undefined : windows,
    budgets: budgets().map((row) =>
      row.id === "heavy-principal" && mode === "off"
        ? { ...row, value: 0.45, status: "MISS" }
        : row,
    ),
  };
}
function series(mode: "baseline" | "control" | "midpoint" | "capped" = "baseline") {
  const control = mode === "control";
  const counts = control
    ? [400]
    : mode === "capped"
      ? Array.from({ length: 12 }, (_, i) => stepMembers(ramp, i))
      : [500, 625, 563];
  const members = mode === "midpoint" ? 563 : present(counts[mode === "capped" ? 11 : 0]);
  const reports = counts.map((n) =>
    referenceReport(
      n,
      "step",
      (n === 625 && mode !== "capped") || (n === 563 && mode === "baseline"),
    ),
  );
  const steps = reports.map(({ load, windows }, i) => {
    const misses = stepMisses(present(windows), load);
    return {
      dir: `reference/step-${String(i + 1).padStart(2, "0")}-${load.members}`,
      members: load.members,
      offered: mixLoad(load.members, "reference"),
      budgets: present(windows),
      misses,
      pass: !misses.length,
      durationMs: 790000,
    };
  });
  const lowerBound = control || mode === "capped";
  const mix = {
    mix: "reference",
    steps,
    stop: lowerBound ? "max-steps" : "miss",
    sustainable: { members, lowerBound },
    fairness: { members, memberRise: 0.2, controlRise: 0.2, overBudget: false },
  };
  const summary = {
    kind: "capacity",
    profile: "capacity",
    harness: "isolation-load",
    status: "completed",
    capacity: { ...standard },
    replicas: 1,
    host: { ...machine, referenceClass: true, source: { checkout: revision }, image: "image" },
    mixes: [mix],
    ramp: control ? { ...ramp, startMembers: 400, maxSteps: 1 } : { ...ramp },
  };
  return {
    summary,
    firstWindows: present(present(reports[0]).windows),
    mix,
    reports,
    on: referenceReport(members, "on"),
    off: referenceReport(members, "off"),
  };
}
function fixture(mode: Parameters<typeof series>[0] = "baseline", size = 2) {
  const baseline = series(mode),
    control = series("control");
  const files = new Map<string, Buffer>();
  const put = (name: string, value: unknown) => {
    const bytes = Buffer.from(JSON.stringify(value));
    files.set(name, bytes);
    return createHash("sha256").update(bytes).digest("hex");
  };
  function bind(role: string, s: ReturnType<typeof series>) {
    const reports: Record<string, string> = {};
    function support(dir: string, value: unknown) {
      reports[dir] = put(`${role}/${dir}/report.json`, value);
    }
    s.reports.forEach((report, i) => {
      support(present(s.mix.steps[i]).dir, report);
    });
    support("reference/fairness-cap-on", s.on);
    support("reference/fairness-cap-off", s.off);
    return { sha256: put(`${role}/capacity-report.json`, s.summary), reports };
  }
  const hosts = ["A", "B", "C"]
    .slice(0, size)
    .map((alias) => ({ alias, identity: alias.toLowerCase().repeat(64) }));
  const env: NodeJS.ProcessEnv = { CAPYBARA_SCALE_AGENTS: hosts.map((h) => h.alias).join(",") };
  const argv = [
    "--size",
    String(size),
    "--baseline",
    "base/capacity-report.json",
    "--control",
    "ctrl/capacity-report.json",
    "--out",
    "fresh",
  ];
  const read = vi.fn(async (path: string) => {
    const bytes = files.get(path);
    if (!bytes) throw new Error("Missing");
    return bytes;
  });
  const create = vi.fn(async (_path: string) => {});
  const canonical = vi.fn(async (dir: string) => dir);
  async function run(
    change?: (manifest: {
      clean: boolean;
      revision: string;
      baseline: ReturnType<typeof bind>;
      control: ReturnType<typeof bind>;
      hosts: typeof hosts;
      a: string;
    }) => void,
    tamper?: (files: Map<string, Buffer>) => void,
  ) {
    const manifest = {
      revision,
      clean: true,
      image: "image",
      a: "a".repeat(64),
      hosts,
      baseline: bind("base", baseline),
      control: bind("ctrl", control),
    };
    change?.(manifest);
    const manifestSha256 = put("base/scale400-manifest.json", manifest);
    tamper?.(files);
    return prepareScale400(
      argv,
      { manifestSha256, revision, clean: true },
      { env, read, create, canonical, localBuild: () => ({ revision, clean: true }) },
    );
  }
  return { baseline, control, argv, env, run, read, create, canonical };
}

describe("scale400 admission", () => {
  it.each(["baseline", "midpoint", "capped"] as const)(
    "replays %s and preserves elapsed time",
    async (mode) => {
      const f = fixture(mode, mode === "midpoint" ? 3 : 2);
      expect(await f.run()).toMatchObject({
        baseline: {
          ...f.baseline.mix.sustainable,
          elapsedMs: expect.arrayContaining([{ control: 360002, isolated: 360002 }]),
          capOffRise: 0.45,
        },
        control: { members: 400, lowerBound: true },
      });
      expect(f.create).toHaveBeenCalledWith("fresh");
    },
  );
  it("keeps the formal CLI and default ladder fixed", () => {
    for (const option of ["--start-members", "--max-steps", "--steady", "--burst", "--growth"]) {
      expect(() => parseCli(["--profile", "scale", "--baseline", "one", option, "400"])).toThrow();
    }
    expect(profileNamed("scale").ramp).toEqual({
      startMembers: 500,
      growth: 1.25,
      maxSteps: 12,
      bisect: true,
      steadyMs: 300000,
      burstMs: 60000,
      mixes: ["reference"],
    });
  });
  it.each([400, 625, 626])(
    "keeps formal command order and ratio at S=%i with fake peers",
    async (members) => {
      const dir = await mkdtemp(join(tmpdir(), "scale400-test-"));
      const file = join(dir, "baseline.json");
      const commands: Command[] = [];
      const bootstrap = vi.spyOn(agent, "remoteAgent").mockImplementation(async (identity) => {
        let last: Command | { task: "stop" } | undefined;
        return {
          async write(command: Command | { task: "stop" }) {
            if ("task" in command) {
              last = command;
              if (identity === "A" && command.task !== "stop") commands.push(command);
            }
          },
          async read() {
            if (!last) return { identity, pgRttMs: 0, ticket: {}, host: { referenceClass: true } };
            if (last.task === "stop") return "closed";
            return {
              stage: "measured",
              value: { members: last.members, misses: last.members > 500 ? ["miss"] : [] },
            };
          },
          close() {},
        } as unknown as agent.Peer;
      });
      try {
        vi.stubEnv("CAPYBARA_SCALE_AGENTS", "A,B");
        const { summary, mix } = series(members === 400 ? "control" : "baseline");
        summary.host.source.checkout = checkout();
        mix.sustainable.members = members;
        await writeFile(file, JSON.stringify(summary));
        expect(await runScale(dir, file)).toBe(members <= 625);
        expect(commands).toEqual([
          { task: "ramp", members: 500 },
          { task: "ramp", members: 625 },
          { task: "ramp", members: 563 },
          { task: "soak", members: 500 },
          { task: "fairness", members: 500 },
        ]);
      } finally {
        bootstrap.mockRestore();
        vi.unstubAllEnvs();
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
  it.each(["ramp", "fairness"] as const)(
    "serializes ordinary %s frames through a fake worker session",
    async (task) => {
      const requests = new PassThrough();
      const replies = new PassThrough();
      const controller = new agent.Peer(replies, requests, () => requests.destroy());
      const worker = new agent.Peer(requests, replies, () => replies.destroy());
      const report = {
        ...referenceReport(500, "step"),
        services: { postgres: {}, redis: {} },
        overhead: { modelThroughputLoss: 0 },
      };
      const { summary } = series();
      const mocks = [
        vi.spyOn(services, "preflight").mockResolvedValue(undefined),
        vi
          .spyOn(services, "startServices")
          .mockRejectedValue(new Error("Unexpected service owner")),
        vi
          .spyOn(services, "attachServices")
          .mockResolvedValue({ pgRttMs: 1, redisUrl: "fake", pgAdminUrl: "fake" }),
        vi
          .spyOn(host, "describeHost")
          .mockReturnValue({ ...machine, referenceClass: true, os: "fixture" }),
        vi.spyOn(resources, "sampleStep").mockImplementation(async (_containers, measure) => ({
          value: await measure(),
          samples: [],
          unavailable: 0,
        })),
        vi
          .spyOn(load, "runIsolationLoad")
          .mockResolvedValue({ report } as unknown as load.RunResult),
        vi.spyOn(capacity, "runCapacity").mockImplementation(async (options) => {
          const runner = present(options.runner);
          await runner({ step: { schedule: { burst: {} } } } as load.RunOptions);
          return summary as unknown as capacity.CapacityReport;
        }),
      ];
      try {
        const command: Command = { task, members: 500 };
        await controller.write({ index: 1, count: 2, revision: checkout(), ticket: {} });
        await controller.write(command);
        await controller.write({ task: "stop" });
        requests.end();
        const frames = vi.spyOn(worker, "read");
        await scaleWorker(worker, false);
        replies.end();
        await expect(frames.mock.results[1]?.value).resolves.toEqual({ task, members: 500 });
        const ready = await controller.read<object>();
        expect(Object.keys(ready).sort()).toEqual(["host", "identity", "pgRttMs"]);
        const measured = await controller.read<{ stage: string; value: Measurement }>();
        expect(Object.keys(measured)).toEqual(["stage", "value"]);
        expect(measured.stage).toBe("measured");
        expect(Object.keys(measured.value)).toEqual([
          "members",
          "misses",
          "windows",
          "services",
          "image",
          "sustainable",
          "usage",
          "control",
          "isolated",
          "overhead",
          ...(task === "fairness" ? ["fairness"] : []),
          "transitions",
          "authority",
          "hostResources",
        ]);
        expect(Object.keys(measured.value.usage.control)).toEqual(["kernel"]);
        expect(await controller.read()).toBe("closed");
      } finally {
        for (const mock of mocks) mock.mockRestore();
        controller.close();
        worker.close();
      }
    },
  );
  type Fixture = ReturnType<typeof fixture>;
  async function rejected(f: Fixture, ...args: Parameters<Fixture["run"]>) {
    const bootstrap = vi
      .spyOn(agent, "remoteAgent")
      .mockRejectedValue(new Error("Unexpected bootstrap"));
    f.create.mockClear();
    try {
      await expect(f.run(...args)).rejects.toThrow();
      expect(bootstrap).not.toHaveBeenCalled();
      expect(f.create).not.toHaveBeenCalled();
    } finally {
      bootstrap.mockRestore();
    }
  }
  const badInputs: Record<string, (f: Fixture) => unknown> = {
    count: (f) => (f.argv[1] = "3"),
    size: (f) => (f.argv[1] = "02"),
    duplicate: (f) => (f.env.CAPYBARA_SCALE_AGENTS = "A,A"),
    malformed: (f) => (f.env.CAPYBARA_SCALE_AGENTS = "A,b:22"),
    external: (f) => (f.env.PGHOST = "host"),
    extra: (f) => f.argv.push("--steady", "2"),
    repeat: (f) => f.argv.push("--size", "2"),
  };
  it.each(Object.keys(badInputs))("rejects %s before reading", async (name) => {
    const f = fixture();
    present(badInputs[name])(f);
    await rejected(f);
    expect(f.read).not.toHaveBeenCalled();
  });
  it("requires exclusive output creation", async () => {
    const f = fixture();
    f.create.mockRejectedValueOnce(new Error("EEXIST"));
    await expect(f.run()).rejects.toThrow("EEXIST");
    expect(f.create).toHaveBeenCalledExactlyOnceWith("fresh");
  });
  it.each([
    "base/scale400-manifest.json",
    "base/capacity-report.json",
    "ctrl/capacity-report.json",
    "base/reference/step-03-563/report.json",
    "ctrl/reference/fairness-cap-on/report.json",
    "base/reference/fairness-cap-off/report.json",
  ])("pins raw bytes of %s", async (path) => {
    await rejected(fixture(), undefined, (files) =>
      files.set(path, Buffer.concat([present(files.get(path)), Buffer.from(" ")])),
    );
  });
  it("requires separate approved roles, ordered inventory and all support", async () => {
    await rejected(fixture(), (m) => {
      m.baseline.sha256 = m.control.sha256;
    });
    await rejected(fixture(), (m) => {
      [m.baseline, m.control] = [m.control, m.baseline];
    });
    await rejected(fixture(), (m) => {
      m.hosts.reverse();
    });
    await rejected(fixture(), (m) => {
      m.a = "b".repeat(64);
    });
    await rejected(fixture(), (m) => {
      delete m.control.reports["reference/fairness-cap-off"];
    });
    await rejected(fixture(), undefined, (files) => files.clear());
    await rejected(fixture(), (m) => {
      m.clean = false;
    });
    await rejected(fixture(), (m) => {
      m.revision = "b".repeat(40);
    });
    await rejected(fixture(), (m) => {
      present(m.hosts[1]).identity = m.a;
    });
    const f = fixture();
    f.argv[3] = "ctrl/capacity-report.json";
    f.argv[5] = "base/capacity-report.json";
    await rejected(f);
  });
  it("rejects a correctly pinned 400 as S even with rebound role paths", async () => {
    const f = fixture();
    Object.assign(f.baseline, series("control"));
    Object.assign(f.control, series());
    await rejected(f);
  });
  it("keeps the diagnostic output outside both artifact trees", async () => {
    for (const path of ["base/fresh", "ctrl/reference/fresh", "other/../base/fresh"]) {
      const f = fixture();
      f.argv[7] = path;
      await rejected(f);
    }
    const f = fixture();
    f.argv[7] = "link/fresh";
    f.canonical.mockImplementation(async (path) => path.replace(/link$/, "base"));
    await rejected(f);
  });
  it("checks stable A fields across the two complete series", async () => {
    for (const node of ["v25", ""]) {
      const f = fixture();
      for (const report of [f.control.summary, ...f.control.reports, f.control.on, f.control.off])
        report.host.node = node;
      await rejected(f);
    }
  });
  function counts(
    arm: ReturnType<typeof referenceReport>["arms"]["isolated"],
    cold: number,
    warm = 720,
  ) {
    const connector = arm.workloads.connector;
    const change = cold + warm - connector.calls;
    arm.samples.total += change;
    arm.samples.ok += change;
    arm.samples.cold = cold;
    connector.calls = cold + warm;
    connector.warm.count = warm;
    connector.cold.count = cold;
  }
  it.each(["baseline", "control"] as const)(
    "bounds aggregate cold successes for %s",
    async (role) => {
      const f = fixture();
      const arm = present(f[role].reports[0]).arms.isolated;
      counts(arm, 199);
      await rejected(f);
      counts(arm, 200);
      await f.run();
      arm.samples.cold = 199;
      await rejected(f);
      counts(arm, 200, 0);
      await rejected(f);
      counts(arm, 0, 0);
      await rejected(f);
    },
  );
  it("checks one and two floor tags without assuming a window split", async () => {
    const f = fixture();
    const report = present(f.baseline.reports[1]);
    const misses = present(f.baseline.mix.steps[1]).misses;
    for (const phase of ["steady", "burst"] as const) {
      Object.assign(present(present(report.windows)[phase].find((b) => b.id === "cold-p99")), {
        value: null,
        status: "MISS",
        nullPolicy: "cold-sample-floor",
      });
      misses.push(`cold-p99 (${phase})`);
      counts(report.arms.isolated, phase === "steady" ? 100 : 199);
      await rejected(f);
      counts(report.arms.isolated, phase === "steady" ? 101 : 198);
      await f.run();
    }
  });
  it("keeps signed model overhead and applies saturation only to the fairness model basis", async () => {
    const f = fixture();
    present(f.baseline.reports[0]).arms.control.model.firstDelta.p95 = 201;
    const report = f.control.off;
    report.arms.isolated.model.firstDelta.p95 = 190;
    report.arms.isolated.model.deltasPerSecond.mean = 21;
    present(report.budgets.find((r) => r.id === "model-first-delta")).value = -10;
    present(report.budgets.find((r) => r.id === "model-throughput")).value = -0.05;
    await f.run();
  });
  it.each(["on", "off"] as const)(
    "derives %s model saturation and genuine isolated misses",
    async (cap) => {
      for (const role of ["baseline", "control"] as const) {
        const f = fixture();
        const report = f[role][cap];
        const { control, isolated } = report.arms;
        control.model.firstDelta.p95 = 201;
        isolated.model.firstDelta.p95 = 201;
        await rejected(f);
        control.model.firstDelta.p95 = 200;
        isolated.model.firstDelta.p95 = 211;
        await rejected(f);
        Object.assign(present(report.budgets.find((r) => r.id === "model-first-delta")), {
          value: 11,
          status: "MISS",
        });
        await f.run();
        isolated.model.deltasPerSecond.mean = 18;
        await rejected(f);
        Object.assign(present(report.budgets.find((r) => r.id === "model-throughput")), {
          value: 0.1,
          status: "MISS",
        });
        await f.run();
      }
    },
  );
  const invalid: Record<string, (s: ReturnType<typeof series>) => unknown> = {
    "missing cold percentile": (s) =>
      Object.assign(present(s.reports[0]).arms.control.workloads.connector.cold, { p95: null }),
    "missing warm percentile": (s) =>
      Object.assign(present(s.reports[0]).arms.isolated.workloads.connector.warm, { p99: null }),
    "control cold": (s) => counts(present(s.reports[0]).arms.control, 1),
    "control warm": (s) => counts(present(s.reports[0]).arms.control, 688, 1),
    "fractional cold": (s) =>
      (present(s.reports[0]).arms.isolated.workloads.connector.cold.count -= 0.5),
    "missing warm": (s) =>
      Reflect.deleteProperty(present(s.reports[0]).arms.control.workloads.connector, "warm"),
    "cold failures": (s) => {
      const arm = present(s.reports[0]).arms.isolated;
      arm.workloads.connector.failures++;
      arm.samples.failed++;
      arm.samples.ok--;
    },
    "missing model p95": (s) => Reflect.deleteProperty(s.on.arms.control.model.firstDelta, "p95"),
    "missing rate": (s) =>
      Reflect.deleteProperty(s.off.arms.isolated.model.deltasPerSecond, "mean"),
    "zero rate": (s) => (s.off.arms.control.model.deltasPerSecond.mean = 0),
    "wrong basis": (s) =>
      Object.assign(s.off.arms.control, { modelWindows: { preHeavy: s.off.arms.control.model } }),
    kind: (s) => (s.summary.kind = "scale400"),
    skipped: (s) => (s.summary.status = "skipped"),
    class: (s) => (s.summary.host.referenceClass = false),
    replicas: (s) => s.summary.replicas++,
    lane: (s) => Object.assign(s.summary.capacity, { preset: "standard" }),
    "duplicate mix": (s) => s.summary.mixes.push(s.mix),
    growth: (s) => s.summary.ramp.growth++,
    stop: (s) => (s.mix.stop = "wrong"),
    bound: (s) => (s.mix.sustainable.lowerBound = !s.mix.sustainable.lowerBound),
    "last pass": (s) => s.mix.sustainable.members++,
    "wrong count": (s) => present(s.mix.steps[0]).members++,
    "summary offer": (s) => present(s.mix.steps[0]).offered.steady.modelStreams++,
    "extra step": (s) => s.mix.steps.push(present(s.mix.steps[0])),
    "false pass": (s) =>
      Object.assign(present(s.firstWindows.steady[0]), { value: 9, status: "MISS" }),
    "wrong verdict": (s) => (present(s.firstWindows.steady[0]).value = 9),
    "wrong limit": (s) => (present(s.firstWindows.steady[0]).target = "<= 9 ms"),
    "wrong unit": (s) => (present(s.firstWindows.steady[0]).unit = "count"),
    "missing budget": (s) => s.firstWindows.burst.pop(),
    "duplicate budget": (s) => s.firstWindows.burst.push(present(s.firstWindows.burst[0])),
    "lane mismatch": (s) =>
      (present(s.firstWindows.steady[8]).status = "invalid: lane start count mismatch"),
    "invalid control": (s) =>
      (present(s.firstWindows.steady[10]).status = "invalid: host/harness saturated"),
    null: (s) => (present(s.firstWindows.steady[0]).value = null),
    divergence: (s) => (present(s.mix.steps[0]).budgets = { steady: [], burst: [] }),
    instrumentation: (s) => (present(s.reports[0]).diagnosticsEnabled = true),
    probe: (s) => present(s.reports[0]).load.cold.bursts--,
    warmup: (s) => present(s.reports[0]).load.warmupMs--,
    "phase split": (s) => {
      const [a, b] = present(s.reports[0]).arms.control.channel.windows;
      present(a).end--;
      present(b).start--;
    },
    offer: (s) => present(present(s.reports[0]).load.burstOffered).modelStreams++,
    arm: (s) => Reflect.deleteProperty(present(s.reports[0]).arms, "control"),
    "support status": (s) => (present(s.reports[0]).status = "skipped"),
    "support config": (s) =>
      Object.assign(present(s.reports[0]).capacity.config, { preset: "standard" }),
    "on control": (s) =>
      Object.assign(s.on.arms.control.fairness, { rise: 0.201, withHeavyP95: 120.1 }),
    "off control": (s) =>
      Object.assign(s.off.arms.control.fairness, { rise: 0.201, withHeavyP95: 120.1 }),
    "on isolated": (s) => {
      Object.assign(s.on.arms.isolated.fairness, { rise: 0.201, withHeavyP95: 120.1 });
      Object.assign(present(s.on.budgets.find((b) => b.id === "heavy-principal")), {
        value: 0.201,
        status: "MISS",
      });
      Object.assign(s.mix.fairness, { memberRise: 0.201, overBudget: true });
    },
    "incomplete arm": (s) => present(s.reports[0]).arms.isolated.samples.total++,
    "inconsistent failure": (s) => present(s.reports[0]).arms.isolated.workloads.model.failures++,
    "missing fairness model budget": (s) => s.off.budgets.pop(),
    "null rise": (s) => Object.assign(s.off.arms.isolated.fairness, { rise: null }),
    nonfinite: (s) => (s.off.arms.control.fairness.rise = Number.POSITIVE_INFINITY),
    "summary rise": (s) => (s.mix.fairness.controlRise = 0.19),
    "summary flag": (s) => (s.mix.fairness.overBudget = true),
    heavy: (s) => (s.off.arms.isolated.heavy.calls = 0),
    "missing fairness": (s) => Reflect.deleteProperty(s.on.arms, "control"),
    diagnostics: (s) => (s.off.diagnosticsEnabled = false),
    override: (s) => (s.off.capacity.config = standard),
    "fairness image": (s) => (s.off.isolation.image = "old"),
    "fairness invalid": (s) =>
      (present(s.on.budgets[10]).status = "invalid: host/harness saturated"),
  };
  it.each(Object.keys(invalid))("rejects inconsistent %s in either role", async (name) => {
    for (const role of ["baseline", "control"] as const) {
      const f = fixture();
      present(invalid[name])(f[role]);
      await rejected(f);
    }
  });
  it("requires complete provenance, a positive pass and exact ladder exhaustion", async () => {
    for (const mutate of [
      (f: Fixture) => (present(f.baseline.reports[2]).source.checkout = "old"),
      (f: Fixture) => (present(f.baseline.reports[1]).isolation.image = "old"),
      (f: Fixture) => f.baseline.mix.steps.pop(),
      (f: Fixture) => f.control.summary.ramp.maxSteps++,
      (f: Fixture) => f.control.summary.ramp.startMembers++,
      (f: Fixture) => {
        const s = f.baseline;
        s.mix.steps.length = s.reports.length = 1;
        Object.assign(present(s.firstWindows.steady[0]), { value: 9, status: "MISS" });
        Object.assign(present(s.mix.steps[0]), { pass: false, misses: ["warm-p95 (steady)"] });
      },
    ]) {
      const f = fixture();
      mutate(f);
      await rejected(f);
    }
  });
  it("retains stock zero-start and cold floor policy", async () => {
    const f = fixture();
    for (const row of present(present(f.control.reports[0]).windows).burst.filter((r) =>
      r.id.startsWith("lane-start-"),
    ))
      Object.assign(row, { value: null, nullPolicy: "no-lane-start" });
    Object.assign(present(present(present(f.baseline.reports[1]).windows).steady[3]), {
      value: null,
      status: "MISS",
      nullPolicy: "cold-sample-floor",
    });
    present(f.baseline.mix.steps[1]).misses.push("cold-p99 (steady)");
    await f.run();
  });
  it("replays model loss as the sole miss even alongside a warm miss", async () => {
    const f = fixture();
    const arm = present(f.baseline.reports[1]).arms.isolated;
    arm.workloads.model.failures++;
    arm.workloads.model.calls++;
    arm.samples.failed++;
    arm.samples.total++;
    present(f.baseline.mix.steps[1]).misses = [
      "overloaded: model samples incomplete in the isolated arm (1 of 3 steady calls failed)",
    ];
    await f.run();
  });
  it("requires stock isolated overload evidence and replaces ordinary misses", async () => {
    const f = fixture();
    const step = present(f.baseline.mix.steps[1]);
    step.misses = ["overloaded: channel backlog persists in the isolated arm (steady-a)"];
    await rejected(f);
    present(present(f.baseline.reports[1]).arms.isolated.channel.windows[0]).pressure.persistent =
      true;
    await f.run();
    step.misses.push("warm-p95 (steady)");

    await rejected(f);
  });
});
