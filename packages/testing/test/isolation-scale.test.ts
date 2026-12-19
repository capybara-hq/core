import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { createServer as createTlsServer } from "node:tls";
import { promisify } from "node:util";
import { resolveCapacity } from "@capybara-hq/kernel";
import { ModelError } from "@capybara-hq/plugin-sdk";
import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import * as capacity from "../src/isolation-load/capacity.js";
import { parseCli } from "../src/isolation-load/cli.js";
import type { HeavyRateStats, Sample } from "../src/isolation-load/driver.js";
import {
  type Calibration,
  canonicalJson,
  checkCalibration,
  expectationRulesHash,
  inventoryComponents,
  leakCheck,
  pathStats,
  RULES,
  recalibrationDrift,
  sealExpectations,
  sha256,
  windowExpectations,
  windowValidity,
} from "../src/isolation-load/expectation.js";
import {
  type ExpectationReport,
  judgeExpectationWindow,
  replayExpectationWindow,
} from "../src/isolation-load/expectation-run.js";
import {
  closeAfter,
  FAILED_STEPS,
  keepFailedStep,
  noteFailure,
  pruneFailedSteps,
} from "../src/isolation-load/failed-steps.js";
import * as host from "../src/isolation-load/host.js";
import { localAddress } from "../src/isolation-load/infra.js";
import { mixLoad } from "../src/isolation-load/load-model.js";
import { workerEnv } from "../src/isolation-load/process-group.js";
import { remoteError } from "../src/isolation-load/process-protocol.js";
import { D3_BUDGETS } from "../src/isolation-load/profile.js";
import { capacityProfile } from "../src/isolation-load/profiles/capacity.js";
import { profileNamed } from "../src/isolation-load/profiles/index.js";
import { DEFAULT_RAMP, stepMembers } from "../src/isolation-load/ramp.js";
import {
  armReport,
  type BudgetResult,
  brokenReason,
  evaluateBudgets,
  FAILURE_CLASSES_LIMIT,
  failureClasses,
  type IsolationLoadReport,
  stepMisses,
} from "../src/isolation-load/report.js";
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
  aliases,
  openAgent,
  Peer,
  privateServiceAddress,
  scaleSecret,
  serveAgent,
  sshOptions,
} from "../src/isolation-load/scale-agent.js";
import * as resources from "../src/isolation-load/scale-resources.js";
import { sampleStep } from "../src/isolation-load/scale-resources.js";
import { ScaleRound } from "../src/isolation-load/scale-round.js";
import * as services from "../src/isolation-load/scale-services.js";
import {
  attachServices,
  type Cleanup,
  certificates,
  cleanup,
  rejectExternalServices,
} from "../src/isolation-load/scale-services.js";
import { runScaleSmoke } from "../src/isolation-load/scale-smoke.js";
import {
  type Measurement,
  SCALE_SMOKE_WARM_SAMPLES,
  scaleWorker,
  transitionEvidence,
  warmSampleFloor,
} from "../src/isolation-load/scale-worker.js";
import {
  measureScale400,
  prepareScale400,
  readScale400,
  SCALE400_MARGIN_MS,
  type Scale400Snapshot,
  scale400DeadlineMs,
} from "../src/isolation-load/scale400.js";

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

/** An agent session over in-memory streams, as the SSH session's stdin and stdout carry it. */
function session() {
  const up = new PassThrough();
  const down = new PassThrough();
  const end = () => {
    up.destroy();
    down.destroy();
  };
  return { controller: new Peer(down, up, end), agent: new Peer(up, down, end) };
}
/** Start an agent on an in-memory session and return the controller's opened peer. */
async function loopbackAgent(run: (peer: Peer) => Promise<void>, serviceHost = false) {
  const { controller, agent } = session();
  const done = serveAgent(agent, (peer) => run(peer));
  return { peer: await openAgent(controller, serviceHost), done };
}

describe("scale", () => {
  it.each([29451, 29452])(
    "refuses occupied 127.0.0.1:%i at the service host's bootstrap",
    async (port) => {
      const occupied = createServer();
      occupied.listen(port, "127.0.0.1");
      await once(occupied, "listening");
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      vi.stubEnv("CAPYBARA_SCALE_SERVICE_ADDRESS", "10.255.255.1");
      try {
        const { controller, agent } = session();
        const done = serveAgent(agent, async () => {});
        await expect(openAgent(controller, true)).rejects.toThrow(/^Scale connection closed$/);
        await expect(done).rejects.toThrow(`Scale requires free service port ${port}`);
        expect(errors).toHaveBeenCalledWith(`Scale requires free service port ${port}`);
      } finally {
        vi.unstubAllEnvs();
        errors.mockRestore();
        await new Promise<void>((resolve) => occupied.close(() => resolve()));
      }
    },
  );

  it("refuses a service host without a private address, and a missing one, before binding", async () => {
    for (const value of [undefined, "127.0.0.1", "8.8.8.8", "172.32.0.1", "db.internal", "10.0.0"])
      expect(() => privateServiceAddress(value)).toThrow("Invalid scale service address");
    for (const value of ["10.0.0.1", "172.16.0.97", "172.31.255.1", "192.168.1.2"])
      expect(privateServiceAddress(value)).toBe(value);
    const { controller, agent } = session();
    const done = serveAgent(agent, async () => {});
    await expect(openAgent(controller, true)).rejects.toThrow(/^Scale connection closed$/);
    await expect(done).rejects.toThrow("Invalid scale service address");
  });

  it("names loopback and the private address in the service certificate", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scale-cert-"));
    try {
      await certificates(dir, "172.16.0.97");
      const text = await promisify(execFile)("openssl", [
        "x509",
        "-noout",
        "-ext",
        "subjectAltName",
        "-in",
        join(dir, "server.crt"),
      ]);
      expect(text.stdout).toContain("IP Address:127.0.0.1");
      expect(text.stdout).toContain("IP Address:172.16.0.97");
      await expect(stat(join(dir, "ca.key"))).rejects.toThrow();
      await expect(certificates(dir, "8.8.8.8")).rejects.toThrow("Invalid scale service address");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("gives the run's CA to replica processes only, never an inherited one", () => {
    const env = { PATH: "/bin", NODE_EXTRA_CA_CERTS: "/etc/host-wide.pem" };
    expect(workerEnv("replica", env, "/run/scale/ca.crt")).toEqual({
      PATH: "/bin",
      NODE_EXTRA_CA_CERTS: "/run/scale/ca.crt",
    });
    expect(workerEnv("upstream", env, "/run/scale/ca.crt")).toEqual({ PATH: "/bin" });
    expect(workerEnv("replica", env, undefined)).toEqual({ PATH: "/bin" });
  });

  it.each(["open", "wrong", "missing", "valid"])(
    "checks cache identity on attach over verified TLS (%s)",
    async (mode) => {
      const stack: Cleanup = [];
      const dir = await mkdtemp(join(tmpdir(), "scale-cache-"));
      await certificates(dir, "10.255.255.1");
      const ticket = {
        address: "10.255.255.1",
        pgPort: 29451,
        redisPort: 29452,
        password: scaleSecret(),
        redisPassword: scaleSecret(),
        ca: await readFile(join(dir, "ca.crt"), "utf8"),
        nonce: scaleSecret(),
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
                : `$64\r\n${mode === "valid" ? ticket.nonce : scaleSecret()}`,
          },
        );
      let connections = 0;
      const cache = createTlsServer(
        {
          key: await readFile(join(dir, "server.key")),
          cert: await readFile(join(dir, "server.crt")),
        },
        (socket) => {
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
        },
      );
      cache.listen(29452, "127.0.0.1");
      try {
        await once(cache, "listening");
        const result = attachServices(stack, ticket, false);
        if (mode === "valid") {
          const attached = await result;
          const url = new URL(attached.pgAdminUrl);
          expect(url.hostname).toBe("127.0.0.1");
          expect(url.searchParams.get("sslmode")).toBe("verify-full");
          expect(url.searchParams.get("sslrootcert")).toBe(attached.caFile);
          expect(attached.redisUrl).toMatch(/^rediss:\/\/:[a-f0-9]{64}@127\.0\.0\.1:29452$/);
          // host 1's run may publish exactly its two services on the private address
          expect(attached.published).toEqual(["10.255.255.1:29451", "10.255.255.1:29452"]);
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
        await rm(dir, { recursive: true, force: true });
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
  it("opens the agent as one SSH session on stdio, without forwards or a listener", async () => {
    const bin = await mkdtemp(join(tmpdir(), "scale-ssh-"));
    const args = join(bin, "args");
    // A stand-in ssh: records its arguments, answers the bootstrap, then waits for the end.
    await writeFile(
      join(bin, "ssh"),
      `#!/bin/sh\nprintf '%s\\n' "$@" >"${args}"\nread boot\necho '"ready"'\nread rest\n`,
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    try {
      const peer = await agent.remoteAgent("host1", false);
      const argv = (await readFile(args, "utf8")).trim().split("\n");
      expect(argv.slice(-2)).toEqual(["host1", "capybara-scale-agent"]);
      expect(argv).toContain("ClearAllForwardings=yes");
      expect(argv.filter((arg) => /^-[LRDWNf]$/.test(arg))).toEqual([]);
      peer.close();
      await expect(agent.remoteAgent("-W", false)).rejects.toThrow(/alias/);
    } finally {
      vi.unstubAllEnvs();
      await rm(bin, { recursive: true, force: true });
    }
    for (const option of sshOptions) expect(option).not.toMatch(/Forward(ing)?=yes|Tunnel=yes/);
  });
  it.each([
    [5432, 29452],
    [29451, 6379],
    [29452, 29451],
    [29451, 29451],
  ])("refuses service targets %i and %i before setup", async (pgPort, redisPort) => {
    const stack: Cleanup = [];
    const ticket = { address: "10.0.0.1", password: "", redisPassword: "", nonce: "", ca: "" };
    try {
      await expect(attachServices(stack, { ...ticket, pgPort, redisPort }, true)).rejects.toThrow(
        "Invalid service port",
      );
      expect(stack).toHaveLength(0);
    } finally {
      await cleanup(stack);
    }
  });
  it.each(["127.0.0.1", "8.8.8.8", "db.internal", ""])(
    "refuses a ticket address %j on a secondary before setup",
    async (address) => {
      const stack: Cleanup = [];
      const ticket = {
        pgPort: 29451,
        redisPort: 29452,
        password: "",
        redisPassword: "",
        nonce: "",
        ca: "",
      };
      try {
        await expect(attachServices(stack, { ...ticket, address }, true)).rejects.toThrow(
          "Invalid scale service address",
        );
        expect(stack).toHaveLength(0);
      } finally {
        await cleanup(stack);
      }
    },
  );

  it("runs one synchronized ladder across two loopback agents and bisects a single replica miss", async () => {
    const servers = await Promise.all(
      [0, 1].map(async (index) => {
        const seen: number[] = [];
        const { peer, done } = await loopbackAgent(async (peer) => {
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
        return { server: { done }, peer, seen };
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
  it("finds a local address by binding to it, whatever its link state", async () => {
    expect(await localAddress("127.0.0.1")).toBe(true);
    // TEST-NET-1 (RFC 5737) is never assigned to a host.
    expect(await localAddress("192.0.2.1")).toBe(false);
  });
  it("refuses a malformed bootstrap without answering", async () => {
    for (const boot of [{}, { serviceHost: "yes" }, { serviceHost: false, token: "x" }, "ready"]) {
      const { controller, agent } = session();
      const run = vi.fn();
      const done = serveAgent(agent, run);
      await controller.write(boot);
      await expect(done).rejects.toThrow(/^Scale connection closed$/);
      await expect(controller.read(1000)).rejects.toThrow(/^Scale connection closed$/);
      expect(run).not.toHaveBeenCalled();
    }
  });
  it("unwinds the run when the controller's session ends", async () => {
    const unwound: string[] = [];
    const { peer, done } = await loopbackAgent(async (peer) => {
      try {
        await peer.read();
      } finally {
        unwound.push("cleanup");
      }
    });
    peer.close();
    await expect(done).rejects.toThrow(/^Scale connection closed$/);
    expect(unwound).toEqual(["cleanup"]);
  });
  it("refuses an existing deployment before doing any work", () => {
    for (const name of [
      "CAPYBARA_DB__URL",
      "CAPYBARA_REDIS__URL",
      "CAPYBARA_TEST_PG_ADMIN_URL",
      "CAPYBARA_TEST_REDIS_URL",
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
      const { peer, done } = await loopbackAgent(async (peer) => {
        const { members } = await peer.read<{ members: number }>();
        const round = new ScaleRound(
          peer,
          index,
          2,
          { pgAdminUrl: "", redisUrl: "", caFile: "", published: [], pgRttMs: 1 },
          "",
          false,
          false,
        );
        const orgs = await round.sync("orgs", index === 0 ? ["one"] : []);
        events.push(...orgs);
        await round.sync("ready");
        await peer.write({ stage: "measured", value: { members, misses: [] } });
      });
      return { server: { done }, peer };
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

it("runs the wiring smoke as one small step on every host, then stops each agent", async () => {
  const seen: Record<string, (Command | { task: "stop" } | object)[]> = { A: [], B: [] };
  const bootstrap = vi.spyOn(agent, "remoteAgent").mockImplementation(async (identity) => {
    let last: { task?: string; members?: number } | undefined;
    return {
      async write(command: { task?: string; members?: number }) {
        seen[identity]?.push(command);
        last = command;
      },
      async read() {
        if (!last?.task)
          return { identity, pgRttMs: 1, ticket: {}, host: { referenceClass: true } };
        if (last.task === "stop") return "closed";
        const misses = identity === "B" ? ["failed calls"] : [];
        return { stage: "measured", value: { members: last.members, misses } };
      },
      close() {},
    } as unknown as agent.Peer;
  });
  const out = await mkdtemp(join(tmpdir(), "scale-smoke-"));
  try {
    vi.stubEnv("CAPYBARA_TEST_PG_ADMIN_URL", undefined);
    vi.stubEnv("CAPYBARA_TEST_REDIS_URL", undefined);
    vi.stubEnv("CAPYBARA_SCALE_AGENTS", "A,B");
    // Replica B reports a failed call: the wiring is complete, the smoke still fails.
    expect(await runScaleSmoke(out, 50)).toBe(false);
    const report = JSON.parse(await readFile(join(out, "scale-smoke.json"), "utf8"));
    expect(report).toMatchObject({
      kind: "scale-smoke",
      evidence: false,
      warmSampleFloor: SCALE_SMOKE_WARM_SAMPLES,
      count: 2,
      members: 50,
      pass: false,
    });
    expect(report.note).toMatch(/^Smoke, not 4\.3b evidence/);
    expect(report.replicas.map((r: { misses: string[] }) => r.misses)).toEqual([
      [],
      ["failed calls"],
    ]);
    for (const commands of Object.values(seen))
      expect(commands.slice(1)).toEqual([{ task: "smoke", members: 50 }, { task: "stop" }]);
    expect(seen.B?.[0]).toMatchObject({ index: 1, count: 2, ticket: {} });
    await expect(runScaleSmoke(out, 501)).rejects.toThrow(/1 to 500 members/);
  } finally {
    vi.unstubAllEnvs();
    bootstrap.mockRestore();
    await rm(out, { recursive: true, force: true });
  }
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
type StepRun = { steadyMs: number; burstMs: number; durationMs: number; coldBursts: number };
/**
 * The step runs runCapacity itself issues (through its runner seam) for each member count: the
 * fixtures below are built from them, so admission must follow capacity's window formula (#2217
 * lengthens windows to the warm-sample floor and spreads more cold bursts over them).
 */
async function capturedStepRuns(counts: number[]): Promise<Map<number, StepRun>> {
  const runs = new Map<number, StepRun>();
  const outDir = await mkdtemp(join(tmpdir(), "scale400-plan-"));
  try {
    for (const members of new Set(counts)) {
      await capacity.runCapacity({
        profile: capacityProfile,
        outDir,
        mixes: ["reference"],
        skipFairness: true,
        skipRevocation: true,
        ramp: { startMembers: members, maxSteps: 1 },
        runner: async (options) => {
          const step = present(options.step);
          runs.set(members, {
            steadyMs: step.schedule.steadyMs,
            burstMs: present(step.schedule.burst).durationMs,
            durationMs: options.profile.durationMs,
            coldBursts: options.profile.load.cold.bursts,
          });
          return {
            report: {
              status: "completed",
              isolation: { available: true, image: "image" },
              arms: {},
              budgets: [],
              windows: { steady: [], burst: [] },
            } as unknown as IsolationLoadReport,
          };
        },
      });
    }
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
  return runs;
}
const stepRuns = await capturedStepRuns([
  100,
  400,
  500,
  625,
  563,
  ...Array.from({ length: 12 }, (_, i) => stepMembers(ramp, i)),
]);
/**
 * The hardware-derived expectations (#2287) of a fixture step, produced by the run's own
 * judgement (`judgeExpectationWindow`, which run.ts calls) from a usable formal calibration, the
 * control arm's loaded chain samples and traced calls whose stages and tails pass. The step report
 * keeps its stock rows until it is bound; `judgedStep` then judges them, so a test edits a stock
 * row and the bound report carries the run's verdict of it.
 */
const fixtureCalibration: Calibration = {
  at: "2026-12-19T00:00:00.000Z",
  chainIdle: {
    warm: Array.from({ length: RULES.idleChainSamples }, () => 1),
    cold: Array.from({ length: RULES.idleChainSamples }, () => 1.5),
    "first-delta": Array.from({ length: RULES.idleChainSamples }, () => 0.3),
  },
  laneStart: Array.from({ length: RULES.laneStartSamples }, () => 900),
  cpu: Array.from({ length: RULES.cpuSamples }, () => 2),
  path: Object.fromEntries(
    inventoryComponents().map((c) => [c, Array.from({ length: RULES.pathSamples }, () => 1e-7)]),
  ),
};
const chainSamples = (count: number) =>
  (["warm", "cold", "first-delta"] as const).flatMap((kind) =>
    Array.from({ length: count }, (_, i) => ({ kind, at: i, ms: 1 + (i % 10) * 0.01 })),
  );
const fixtureChain = {
  control: { steady: chainSamples(1_100), burst: chainSamples(1_100) },
  isolated: { steady: chainSamples(1_050), burst: chainSamples(1_050) },
};
/** A traced member connector call whose stages take no time and whose duration they cover. */
function tracedCall(kind: "warm" | "cold", i: number): Sample {
  const ms = 2 + (i % 100) * 0.01;
  const stage = (name: string) => ({ stage: name, startedAt: 0, endedAt: 0, waitMs: 0 });
  return {
    ok: true,
    principal: "member",
    workload: "connector",
    kind,
    latencyMs: ms,
    diagnosticId: `${kind}-${i}`,
    replicaAcceptedAt: 0,
    timing: {
      preflightMs: ms,
      fairQueueMs: 0,
      laneAdmissionMs: 0,
      requestTransportMs: 0,
      childMs: 0,
      responseTransportMs: 0,
    },
    mcp: { serverMs: 0 },
    kernel: {
      callbacks: 0,
      callbackAdmissionMs: 0,
      callbackHandlingMs: 0,
      stages: [
        "preflight",
        "grant-check",
        "admission",
        "kv-handler",
        "net-handler",
        "frame-coding",
        "multiplexer-borrow",
        "config-fingerprint",
      ].map(stage),
      childFrameCoding: { ms: 0, frames: 12 },
      io: { redisMs: 0, pgWaitMs: 0 },
      pauses: { gc: [], stalls: [] },
      childPause: { loopMaxMs: 0 },
      laneThrottledMs: 0,
    },
  } as unknown as Sample;
}
const fixtureCalls = [
  ...Array.from({ length: RULES.warmP99Floor + 100 }, (_, i) => tracedCall("warm", i)),
  ...Array.from({ length: RULES.coldP99Floor + 20 }, (_, i) => tracedCall("cold", i)),
];
const sameLeak = { kernelHeapAfterGcBytes: 1, kernelHandles: 1, lanes: 1, pgBackends: 1 };
function judgedStep(report: ReturnType<typeof referenceReport>) {
  const before = checkCalibration(fixtureCalibration, "formal");
  const windows = present(report.windows);
  const judged = (["steady", "burst"] as const).map((phase) =>
    judgeExpectationWindow({
      budgets: windows[phase],
      reference: D3_BUDGETS,
      window: {
        window: phase,
        sealed: sealExpectations({
          window: phase,
          writtenAt: "2026-12-19T00:00:00.000Z",
          rulesSha256: expectationRulesHash(),
          calibrationSha256: sha256(canonicalJson(fixtureCalibration)),
          expectations: windowExpectations(fixtureChain.control[phase], fixtureCalibration),
        }),
        isolatedChainSamples: fixtureChain.isolated[phase].length,
        validity: windowValidity({ controlP95: 10, firstControlP95: 10, cpuPressure: 0 }),
        leak: leakCheck(sameLeak, sameLeak),
      },
      calibration: { usable: true, reasons: [] },
      isolatedSamples: fixtureCalls,
      controlSamples: fixtureCalls,
      path: pathStats(fixtureCalibration.path),
    }),
  );
  const [steady, burst] = judged.map((j) => j.budgets);
  const expectations: ExpectationReport = {
    rulesSha256: expectationRulesHash(),
    mode: "formal",
    before,
    after: checkCalibration(fixtureCalibration, "formal", { laneStart: false }),
    drift: recalibrationDrift(fixtureCalibration, fixtureCalibration),
    usable: true,
    reasons: [],
    windows: judged.map((j) => j.window),
  };
  return {
    report: {
      ...report,
      windows: { steady: present(steady), burst: present(burst) },
      expectations,
    },
    files: {
      "calibration-before.json": fixtureCalibration,
      "calibration-after.json": fixtureCalibration,
      "chain-samples.json": fixtureChain,
    },
  };
}
function referenceReport(members: number, mode: "step" | "on" | "off", miss = false) {
  const fair = mode !== "step";
  const run = present(stepRuns.get(members));
  const steadyMs = fair ? 300000 : run.steadyMs;
  const lengthMs = fair ? 600000 : run.steadyMs + run.burstMs;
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
      end: new Date(lengthMs + (fair ? 3 : 2)).toISOString(),
    },
    samples: { ok: total, failed: 0, total, cold, fenced: 0 },
    rejections: { total: 0, byReason: {}, byWorkload: {}, byClass: [] },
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
        start: i ? steadyMs : 0,
        end: i ? lengthMs : steadyMs,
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
    }).map((row) =>
      // no lane started in a fixture window: the stock zero-start pass, never judged against E
      row.id.startsWith("lane-start-")
        ? { ...row, status: "PASS" as const, value: null, nullPolicy: "no-lane-start" as const }
        : { ...row, status: "PASS" as const, value: row.id === "heavy-principal" ? 0.2 : 0 },
    );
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
      durationMs: fair ? 600000 : run.durationMs,
      warmupMs: 30000,
      offered: {
        ...steady,
        heavyConcurrency: 12,
        ...(fair && {
          heavyRate: { perSecond: 50, offered: 30000, sent: 29990, capDrops: 10, failed: 0 },
        }),
      },
      ...(!fair && { burstOffered: burst }),
      model: { tokensPerSecond: 20, streamLength: 40 },
      channel: { updatesPerInbound: 2 },
      cold: { bursts: fair ? 40 : run.coldBursts, burstSize: 8 },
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
      windows: (({ steadyMs, burstMs }) => ({ steadyMs, burstMs }))(
        present(stepRuns.get(load.members)),
      ),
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
    fairness: {
      members,
      atSustainable: true,
      memberRise: 0.2,
      controlRise: 0.2,
      overBudget: false,
      heavyRate: 50,
    },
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
    gates: { formal: true, failed: [] as string[] },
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
  const judgedBudgets = new WeakMap<object, unknown>();
  /** Edits a judged step before it is bound: a record that differs from the run's own verdict. */
  const hooks: { afterJudge?: (dir: string, judged: ReturnType<typeof judgedStep>) => void } = {};
  function bind(role: string, s: ReturnType<typeof series>) {
    const reports: Record<string, string> = {};
    function support(dir: string, value: unknown) {
      reports[dir] = put(`${role}/${dir}/report.json`, value);
    }
    s.reports.forEach((report, i) => {
      const step = present(s.mix.steps[i]);
      const judged = judgedStep(report);
      hooks.afterJudge?.(`${role}/${step.dir}`, judged);
      // the summary carries the judged rows, unless a test replaced them on purpose
      if (step.budgets === report.windows || step.budgets === judgedBudgets.get(step)) {
        step.budgets = judged.report.windows;
        judgedBudgets.set(step, step.budgets);
      }
      support(step.dir, judged.report);
      for (const [name, value] of Object.entries(judged.files))
        put(`${role}/${step.dir}/${name}`, value);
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
  function input(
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
    return [
      argv,
      { manifestSha256, revision, clean: true },
      { env, read, create, canonical, localBuild: () => ({ revision, clean: true }) },
    ] as const;
  }
  async function run(...args: Parameters<typeof input>) {
    return prepareScale400(...input(...args));
  }
  return { baseline, control, argv, env, run, read, create, canonical, input, hooks };
}

describe("scale400 admission", () => {
  it.each(["baseline", "midpoint", "capped"] as const)(
    "replays %s and preserves elapsed time",
    async (mode) => {
      const f = fixture(mode, mode === "midpoint" ? 3 : 2);
      expect(await f.run()).toMatchObject({
        baseline: {
          ...f.baseline.mix.sustainable,
          elapsedMs: expect.arrayContaining([{ control: 917002, isolated: 917002 }]),
          capOffRise: 0.45,
        },
        control: { members: 400, lowerBound: true },
      });
      expect(f.create).toHaveBeenCalledWith("fresh");
    },
  );
  it("follows the lengthened windows and cold bursts runCapacity runs (#2217)", async () => {
    // The 4.3b reference evidence at 87d334e26: capacity steps lengthened to the warm-sample floor.
    const run = (n: number) => present(stepRuns.get(n));
    expect([500, 625, 563, 400].map((n) => [run(n).durationMs, run(n).coldBursts])).toEqual([
      [917000, 220],
      [714000, 171],
      [824000, 197],
      [1147000, 275],
    ]);
    for (const n of [500, 625, 563, 400]) {
      const { coldBursts, ...windows } = capacity.stepPlan(
        capacityProfile,
        ramp,
        mixLoad(n, "reference"),
      );
      expect({ ...windows, durationMs: windows.steadyMs + windows.burstMs, coldBursts }).toEqual(
        run(n),
      );
    }
    // A step report in the format before #2217 (stock 300 + 60 s windows, 86 bursts) is refused.
    const stale = fixture();
    const first = present(stale.baseline.reports[0]);
    first.load.durationMs = 360000;
    first.load.cold.bursts = 86;
    await rejected(stale);
    const summary = fixture();
    present(summary.baseline.mix.steps[0]).windows = { steadyMs: 300000, burstMs: 60000 };
    await rejected(summary);
  });
  it("derives the measurement deadline from the 400 step's planned windows", () => {
    const run = present(stepRuns.get(400));
    expect(scale400DeadlineMs()).toBe(
      2 * (capacityProfile.warmupMs + run.steadyMs + run.burstMs) + SCALE400_MARGIN_MS,
    );
    // Both arms at 1177 s each leave the fixed 45 minutes no margin; the derived bound does.
    expect(scale400DeadlineMs()).toBe(3254000);
  });
  it("requires the fixed-demand heavy stream and passed round gates", async () => {
    const heavy = (change: (h: HeavyRateStats) => void) => {
      const f = fixture();
      change(present(f.baseline.on.load.offered.heavyRate));
      return f;
    };
    await rejected(heavy((h) => (h.perSecond = 40)));
    await rejected(heavy((h) => (h.failed = 1)));
    await rejected(heavy((h) => (h.capDrops += 1)));
    const missing = fixture();
    delete (missing.control.off.load.offered as { heavyRate?: unknown }).heavyRate;
    await rejected(missing);
    const gates = fixture();
    gates.baseline.summary.gates.failed.push("revocation: not run");
    await rejected(gates);
    const control = fixture();
    (control.control.summary as { gates?: unknown }).gates = undefined;
    await rejected(control);
    const fairness = fixture();
    fairness.baseline.mix.fairness.atSustainable = false;
    await rejected(fairness);
  });
  describe("hardware-derived latency rows (#2287)", () => {
    // The third staleness of the D3 shape after #2187 and #2217: admission compared #2287's E rows
    // against the fixed 8 / 40 ms limits. It now replays every row with the run's own judgement.
    const step = "base/reference/step-01-500";
    const edit = (change: (judged: ReturnType<typeof judgedStep>) => void) => {
      const f = fixture();
      f.hooks.afterJudge = (dir, judged) => {
        if (dir === step) change(judged);
      };
      return f;
    };
    const warm = (judged: ReturnType<typeof judgedStep>) => ({
      row: present(judged.report.windows.steady[0]),
      sealed: present(judged.report.expectations.windows[0]).sealed,
      record: present(present(judged.report.expectations.windows[0]).rows[0]),
    });
    async function refusedFor(f: Fixture, field: string) {
      await expect(f.run()).rejects.toThrow(`Invalid scale400 evidence (${field})`);
    }
    it("replays a row that passes E", async () => {
      const f = fixture();
      let row: BudgetResult | undefined;
      f.hooks.afterJudge = (dir, judged) => {
        if (dir === step) row = warm(judged).row;
      };
      await expect(f.run()).resolves.toMatchObject({ control: { members: 400 } });
      expect(row).toMatchObject({ id: "warm-p95", status: "PASS", value: 0 });
      expect(row?.target).toMatch(/^<= E_95 \d+\.\d+ ms \(4 vCPU reference 8 ms\)$/);
    });
    it("refuses a step judged against the fixed limit before #2287", async () => {
      const stock = present(present(referenceReport(500, "step").windows).steady[0]).target;
      expect(stock).not.toMatch(/E_95/);
      await refusedFor(
        edit((judged) => (warm(judged).row.target = stock)),
        "latency rows",
      );
      // a step report without the expectation record at all
      await refusedFor(
        edit((judged) => delete (judged.report as { expectations?: unknown }).expectations),
        "expectations",
      );
    });
    it("refuses a doctored E", async () => {
      const value = (judged: ReturnType<typeof judgedStep>) => {
        const { sealed } = warm(judged);
        return present(sealed.expectations.find((e) => e.kind === "warm"));
      };
      // the seal no longer matches its body
      await refusedFor(
        edit((judged) => (value(judged).e95 = 8)),
        "expectation seal",
      );
      // resealed, but not the E the recorded calibration and chain samples give
      await refusedFor(
        edit((judged) => {
          value(judged).e95 = 8;
          const windows = judged.report.expectations.windows;
          const first = present(windows[0]);
          const { sha256: _, ...body } = first.sealed;
          windows[0] = { ...first, sealed: sealExpectations(body) };
        }),
        "E",
      );
      // the recorded inputs changed under an intact seal
      await refusedFor(
        edit((judged) => {
          const chain = judged.files["chain-samples.json"].control.steady;
          judged.files["chain-samples.json"] = {
            ...judged.files["chain-samples.json"],
            control: {
              ...judged.files["chain-samples.json"].control,
              steady: chain.map((s) => ({ ...s, ms: s.ms * 4 })),
            },
          };
        }),
        "E",
      );
      // the target text carries a different E than the sealed one
      await refusedFor(
        edit((judged) => {
          const { row } = warm(judged);
          row.target = row.target.replace(/E_95 \d+\.\d+ ms/, "E_95 8.00 ms");
        }),
        "latency rows",
      );
    });
    it("refuses a row that misses E but passes the old 8 ms", async () => {
      // 5 ms added: inside the fixed 4 vCPU 8 ms, far above this host's E_95; recorded as a pass
      await refusedFor(
        edit((judged) => {
          const { row, record } = warm(judged);
          row.value = 5;
          record.inputs = { ...record.inputs, added: 5 };
        }),
        "latency rows",
      );
      // the run's own judgement of the same inputs is a miss
      const judged = judgedStep(referenceReport(500, "step"));
      const { record } = warm(judged);
      expect(record.inputs.added).toBe(0);
      const window = present(judged.report.expectations.windows[0]);
      const replay = replayExpectationWindow({
        budgets: judged.report.windows.steady.map((row) =>
          row.id === "warm-p95" ? { ...row, value: 5 } : row,
        ),
        reference: D3_BUDGETS,
        window: {
          ...window,
          rows: window.rows.map((row) =>
            row.id === "warm-p95" ? { ...row, inputs: { ...row.inputs, added: 5 } } : row,
          ),
        },
        expectations: window.sealed.expectations,
        calibration: { usable: true, reasons: [] },
        path: pathStats(fixtureCalibration.path),
        variants: [],
      });
      expect(replay).toMatchObject({ budgets: expect.any(Array) });
      if ("refused" in replay) throw new Error(replay.refused);
      expect(replay.budgets.find((row) => row.id === "warm-p95")).toMatchObject({
        status: "MISS",
        value: 5,
      });
    });
    it("refuses a missing side file and an expectation row that disagrees with its inputs", async () => {
      const f = fixture();
      await refusedFor(
        edit(
          (judged) =>
            (judged.report.expectations.windows[0] = present(
              judged.report.expectations.windows[1],
            )),
        ),
        "expectation windows",
      );
      await expect(
        f.run(undefined, (files) => files.delete(`${step}/chain-samples.json`)),
      ).rejects.toThrow();
      await refusedFor(
        edit((judged) => (warm(judged).record.inputs.quantile = "p99")),
        "expectation replay",
      );
    });
    it("shares one row schema with the run: its rows replay to themselves", () => {
      // judgeExpectationWindow is what run.ts calls; admission replays through the same builder
      for (const members of [500, 400]) {
        const judged = judgedStep(referenceReport(members, "step"));
        for (const [i, phase] of (["steady", "burst"] as const).entries()) {
          const window = present(judged.report.expectations.windows[i]);
          const replay = replayExpectationWindow({
            budgets: judged.report.windows[phase],
            reference: D3_BUDGETS,
            window,
            expectations: window.sealed.expectations,
            calibration: { usable: true, reasons: [] },
            path: pathStats(fixtureCalibration.path),
            variants: [],
          });
          expect(replay).toEqual({
            budgets: judged.report.windows[phase],
            rows: window.rows,
            flips: [],
          });
        }
      }
    });
  });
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
        // The node project's shared fixtures are not inputs to this fake-peer run.
        vi.stubEnv("CAPYBARA_TEST_PG_ADMIN_URL", undefined);
        vi.stubEnv("CAPYBARA_TEST_REDIS_URL", undefined);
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
    // a row the expectation does not judge keeps its stock target (rejections)
    "wrong limit": (s) => (present(s.firstWindows.steady[4]).target = "<= 9"),
    "wrong unit": (s) => (present(s.firstWindows.steady[0]).unit = "count"),
    "missing budget": (s) => s.firstWindows.burst.pop(),
    "duplicate budget": (s) => s.firstWindows.burst.push(present(s.firstWindows.burst[0])),
    "lane mismatch": (s) =>
      (present(s.firstWindows.steady[8]).status = "invalid: lane start count mismatch"),
    "invalid control": (s) =>
      (present(s.firstWindows.steady[11]).status = "invalid: host/harness saturated"),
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
    "legacy seven-stream fairness workload on": (s) => (s.on.load.offered.modelStreams = 7),
    "legacy seven-stream fairness workload off": (s) => (s.off.load.offered.modelStreams = 7),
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

const marked = { task: "ramp", members: 400, evidence: "scale400-v1" } as const;
const ordinary = { task: "ramp", members: 400 } as const;
const stop = { task: "stop" } as const;

function classifiedWindow(arm: Sample["arm"], phase: "steady-a" | "steady-b", cold: number) {
  const start = phase === "steady-a" ? 0 : 300005;
  const end = start + (phase === "steady-a" ? 300000 : 60000);
  const base: Sample = {
    arm,
    phase,
    workload: "connector",
    principal: "member",
    member: 0,
    replica: 0,
    kind: "warm",
    issuedAt: start + 1,
    endedAt: start + 11,
    latencyMs: 10,
    ok: true,
  };
  const channel: Sample = {
    ...base,
    workload: "channel",
    channelDueAt: base.issuedAt,
    replicaAcceptedAt: base.issuedAt,
    replicaCompletedAt: base.endedAt,
    channelUpdates: 2,
  };
  const samples: Sample[] = [
    base,
    ...Array.from({ length: cold }, () => ({ ...base, kind: "cold" as const })),
    { ...base, kind: "cold", ok: false },
    { ...base, kind: "cold", phase: "warmup" },
    { ...base, workload: "model", firstDeltaMs: 1, deltas: 2, latencyMs: 100 },
    { ...base, workload: "model", kind: "fenced" },
    { ...base, workload: "model", kind: "fenced", ok: false },
    channel,
    { ...channel, replicaCompletedAt: end + 1, endedAt: end + 2 },
  ];
  return armReport(
    arm,
    1,
    {
      samples,
      fences: [],
      window: { start, end: end + (start ? 7 : 5) },
      channelPlans: [{ phase, start, end, scheduled: 2, rate: 1, digest: phase }],
      offered: { ...mixLoad(400, "reference").steady, heavyConcurrency: 0 },
    },
    samples,
    {
      kernel: { cpuCores: 1, rssPeakBytes: 1, rssMeanBytes: 1 },
      postgres: { peakBackends: 1, meanBackends: 1, peakByLogin: {} },
      host: [],
    },
  );
}

function projected(steadyCold = 100) {
  const windows = (arm: Sample["arm"], count: number) => ({
    steady: classifiedWindow(arm, "steady-a", count),
    burst: classifiedWindow(arm, "steady-b", 200 - count),
  });
  const { steady, burst } = mixLoad(400, "reference");
  const offers = { control: steady, isolated: { ...steady, modelStreams: 11 }, burst };
  offers.burst.modelStreams++;
  const arms = { control: windows("control", 100), isolated: windows("isolated", steadyCold) };
  return { arms, offers, evidence: load.projectScale400(arms, offers) };
}

describe("scale400 window projection", () => {
  it("keeps pool collection exclusive to model-heavy 500 in the stock scheduler", async () => {
    for (const mix of ["reference", "model-heavy"] as const) {
      for (const members of [400, 500]) {
        const halt = new Error("Stop before driving or writing reports");
        const runner = vi.fn(async (_options: load.RunOptions): Promise<load.RunResult> => {
          throw halt;
        });
        await expect(
          capacity.runCapacity({
            profile: capacityProfile,
            outDir: "unused",
            skipRevocation: true,
            mixes: [mix],
            ramp: { startMembers: members, maxSteps: 1 },
            runner,
          }),
        ).rejects.toBe(halt);
        const options = present(runner.mock.calls[0])[0];
        expect(options.step?.observeModelPool).toBe(
          mix === "model-heavy" && members === 500 ? true : undefined,
        );
        expect(options).not.toHaveProperty("evidence");
      }
    }
  });

  it.each([100, 101])("keeps the actual %i steady successes at equal arm totals", (count) => {
    const { arms, offers, evidence } = projected(count);
    expect(evidence.version).toBe("scale400-v1");
    for (const arm of ["control", "isolated"] as const) {
      const { steady, burst } = arms[arm];
      expect(steady.samples.total + burst.samples.total).toBe(214);
      expect(steady.samples.cold + burst.samples.cold).toBe(202);
      for (const phase of ["steady", "burst"] as const) {
        const first = phase === "steady";
        const cold = arm === "control" ? 100 : first ? count : 200 - count;
        const row = evidence[arm][phase];
        expect(row).toStrictEqual({
          offered: first ? offers[arm] : offers.burst,
          durationMs: first ? 300005 : 60007,
          workloads: {
            connector: { calls: cold + 2, failures: 1, warm: 1, cold },
            model: { calls: 3, failures: 1, warm: 1 },
            channel: { calls: 2, failures: 0, warm: 1 },
          },
          fenced: 2,
          model: { firstDelta: 1, rateCount: 1, meanRate: 20 },
          channel: {
            digest: first ? "steady-a" : "steady-b",
            scheduled: 2,
            issued: 2,
            accepted: 2,
            completed: 1,
            eventual: 2,
            failed: 0,
          },
        });
        if (arm === "isolated") {
          const budgets = present(referenceReport(400, "step").windows)[phase];
          const judged = load.judgeWindow(budgets, {
            cold: row.workloads.connector.cold,
            minimum: load.COLD_P99_MIN_SAMPLES,
            laneStarts: 0,
            laneObservations: 0,
          });
          expect(judged.find((b) => b.id === "cold-p99")).toMatchObject(
            cold < 100 ? { status: "MISS", nullPolicy: "cold-sample-floor" } : { status: "PASS" },
          );
        }
        const totals = arms[arm][phase].samples;
        const calls = Object.values(row.workloads).reduce((n, w) => n + w.calls, 0);
        const failures = Object.values(row.workloads).reduce((n, w) => n + w.failures, 0);
        expect(totals).toEqual({
          total: calls,
          failed: failures,
          ok: calls - failures,
          cold: cold + 1,
          fenced: 2,
        });
      }
    }
  });
});

const containers = { postgres: "pg", valkey: "cache" };
function resourceSamples(owner: boolean) {
  const service = { cpuNs: 912345678901, memoryBytes: 123456789 };
  return Array.from({ length: 90 }, (_, i) => ({
    elapsedMs: i * 10000,
    busyPercent: 67.125,
    nonFreeBytes: 9123456789,
    ...(owner && { postgres: service, valkey: service }),
  }));
}

async function workerFrames(
  commands: object[],
  {
    owner = false,
    fault,
    accepted = commands.length,
    failure,
  }: {
    owner?: boolean;
    fault?: "missing" | "wrong version";
    accepted?: number;
    failure?: RegExp;
  } = {},
) {
  const requests = new PassThrough();
  const replies = new PassThrough({ highWaterMark: 2 ** 22 });
  const controller = new agent.Peer(replies, requests, () => requests.destroy());
  const worker = new agent.Peer(requests, replies, () => replies.destroy());
  const index = owner ? 0 : 1;
  const ticket = {
    address: "10.0.0.1",
    pgPort: 1,
    redisPort: 2,
    password: "",
    redisPassword: "",
    nonce: "",
    ca: "",
  };
  const sample = vi
    .spyOn(resources, "sampleStep")
    .mockImplementation(async (_containers, measure) => ({
      value: await measure(),
      samples: resourceSamples(owner),
      unavailable: 1,
    }));
  const run = vi.spyOn(load, "runIsolationLoad").mockImplementation(async (options) => {
    const report = {
      ...referenceReport(present(options.step).members, "step"),
      services: { postgres: {}, redis: {} },
      overhead: { modelThroughputLoss: 0 },
    };
    return {
      report,
      ...(options.evidence &&
        fault !== "missing" && {
          evidence: { ...projected().evidence, ...(fault && { version: "scale400-v2" }) },
        }),
    } as unknown as load.RunResult;
  });
  const schedule = vi.spyOn(capacity, "runCapacity").mockImplementation(async (options) => {
    const members = present(options.ramp?.startMembers);
    const offered = mixLoad(members, "reference");
    await present(options.runner)({
      step: { members, schedule: { offered: offered.steady, burst: { offered: offered.burst } } },
    } as load.RunOptions);
    return series(members === 400 ? "control" : "baseline")
      .summary as unknown as capacity.CapacityReport;
  });
  const start = vi.spyOn(services, "startServices").mockResolvedValue({ ticket, containers });
  const mocks = [
    start,
    run,
    schedule,
    sample,
    vi.spyOn(services, "preflight").mockResolvedValue(undefined),
    vi.spyOn(services, "attachServices").mockResolvedValue({
      pgRttMs: 1,
      redisUrl: "fake",
      pgAdminUrl: "fake",
      caFile: "fake",
      published: [],
    }),
    vi
      .spyOn(host, "describeHost")
      .mockReturnValue({ ...machine, referenceClass: true, os: "fixture" }),
  ];
  try {
    await controller.write({ index, count: 2, revision: checkout(), ...(!owner && { ticket }) });
    for (const command of commands) await controller.write(command);
    await controller.write(stop);
    requests.end();
    const frames = vi.spyOn(worker, "read");
    const result = scaleWorker(worker, owner);
    if (failure) {
      await expect(result).rejects.toThrow(failure);
      return [];
    }
    if (fault) await expect(result).rejects.toThrow(/evidence/i);
    else if (accepted < commands.length) await expect(result).rejects.toThrow(/invalid scale/i);
    else await result;
    replies.end();
    expect(start).toHaveBeenCalledTimes(owner ? 1 : 0);
    expect(run).toHaveBeenCalledTimes(accepted);
    expect(sample).toHaveBeenCalledTimes(accepted);
    expect(schedule).toHaveBeenCalledTimes(accepted);
    const ready = await controller.read<object>();
    expect(Object.keys(ready).sort()).toEqual([
      "host",
      "identity",
      "pgRttMs",
      ...(owner ? ["ticket"] : []),
    ]);
    const rows: Measurement[] = [];
    for (const [i, command] of commands.slice(0, accepted).entries()) {
      await expect(frames.mock.results[i + 1]?.value).resolves.toEqual(command);
      const opts = present(run.mock.calls[i])[0];
      expect(opts.engineCheck).toBe(i ? "running" : "strict");
      expect(opts.step?.observeModelPool).toBeUndefined();
      if ("evidence" in command) expect(opts.evidence).toBe(marked.evidence);
      else expect(opts).not.toHaveProperty("evidence");
      expect(sample.mock.calls[i]?.[0]).toEqual(owner ? containers : undefined);
      expect(schedule.mock.calls[i]?.[0]).toMatchObject({
        seed: index + 1,
        mixes: ["reference"],
        referenceHost: true,
        skipFairness: true,
        ramp: { startMembers: opts.step?.members, maxSteps: 1 },
      });
      // The warm-sample floor is the worker's: the full one for every formal step.
      expect(schedule.mock.calls[i]?.[0].minWarmSamples).toBe(
        (command as { task?: string }).task === "smoke"
          ? SCALE_SMOKE_WARM_SAMPLES
          : load.WARM_P99_MIN_SAMPLES,
      );
      await expect(stat(present(opts.scale).dir)).rejects.toMatchObject({ code: "ENOENT" });
      if (fault) continue;
      const frame = await controller.read<{ stage: string; value: Measurement }>();
      expect(Object.keys(frame)).toEqual(["stage", "value"]);
      expect(frame.stage).toBe("measured");
      expect(Buffer.byteLength(JSON.stringify(frame)) + 1).toBeLessThan(2 ** 20);
      expect(frame.value.hostResources).toEqual({
        samples: resourceSamples(owner),
        unavailable: 1,
      });
      expect(Object.keys(frame.value.usage.control)).toEqual(["kernel"]);
      rows.push(frame.value);
    }
    if (accepted === commands.length && !fault) expect(await controller.read()).toBe("closed");
    else await expect(controller.read()).rejects.toThrow(/closed/);
    return rows;
  } finally {
    for (const mock of mocks) mock.mockRestore();
    controller.close();
    worker.close();
  }
}

describe("scale400 worker protocol", () => {
  async function checkOrdinary(command: Command) {
    const [row] = await workerFrames([command]);
    expect(Object.keys(present(row))).toEqual([
      "members",
      "misses",
      "windows",
      "services",
      "image",
      "sustainable",
      "usage",
      "control",
      "isolated",
      "failures",
      "overhead",
      ...(command.task === "fairness" ? ["fairness"] : []),
      "transitions",
      "authority",
      "hostResources",
    ]);
    expect(row?.members).toBe(command.members);
    return row;
  }

  it("keeps unmarked 400 frames unchanged across separate marked sessions", async () => {
    const before = await checkOrdinary(ordinary);
    for (const owner of [false, true]) {
      const [row] = await workerFrames([marked], { owner });
      expect(row).toStrictEqual({
        ...before,
        hostResources: { samples: resourceSamples(owner), unavailable: 1 },
        evidence: projected().evidence,
      });
    }
    expect(await checkOrdinary(ordinary)).toStrictEqual(before);
  });

  it.each(["ramp", "fairness"] as const)("preserves ordinary %s frames", async (task) => {
    await checkOrdinary({ task, members: 500 });
  });

  it("keeps the fourteen-command limit for unmarked sessions", async () => {
    const commands = Array.from({ length: 14 }, () => ordinary);
    await workerFrames(commands);
    await workerFrames([...commands, ordinary], { accepted: 14 });
  });

  it.each([
    { ...marked, evidence: null },
    { ...marked, evidence: "scale400-v2" },
    { ...marked, task: "stop" },
    { ...stop, evidence: null },
    { ...marked, task: "soak" },
    { ...marked, task: "fairness" },
    { ...marked, members: 500 },
    { ...marked, members: "400" },
    { ...marked, extra: true },
  ])("rejects malformed first command %j before scheduling", async (command) => {
    await workerFrames([command], { accepted: 0 });
  });

  it("keeps the full warm-sample floor for every formal task and lowers it only for a smoke", () => {
    for (const task of ["ramp", "soak", "fairness"] as const)
      expect(warmSampleFloor(task)).toBe(load.WARM_P99_MIN_SAMPLES);
    expect(load.WARM_P99_MIN_SAMPLES).toBe(1000);
    expect(warmSampleFloor("smoke")).toBe(SCALE_SMOKE_WARM_SAMPLES);
    expect(SCALE_SMOKE_WARM_SAMPLES).toBeLessThan(load.WARM_P99_MIN_SAMPLES);
  });

  it("measures a smoke at the smoke floor as the session's only step", async () => {
    const smoke = { task: "smoke", members: 100 } as const;
    await workerFrames([smoke]);
    await workerFrames([smoke, smoke], { accepted: 1 });
    await workerFrames([smoke, ordinary], { accepted: 1 });
    await workerFrames([ordinary, smoke], { accepted: 1 });
  });

  it.each([
    { ...ordinary, minWarmSamples: 1 },
    { task: "fairness", members: 400, minWarmSamples: 1 },
    { task: "smoke", members: 100, minWarmSamples: 1 },
    { task: "smoke", members: 501 },
    { ...ordinary, extra: true },
  ])("refuses a step %j that would change how it is measured", async (command) => {
    await workerFrames([command], { accepted: 0 });
  });

  it("keeps a failed step's logs and samples in the guard state directory", async () => {
    const state = await mkdtemp(join(tmpdir(), "scale-state-"));
    vi.stubEnv("CAPYBARA_ISOLATION_LOAD_STATE_DIRECTORY", state);
    const write = vi.spyOn(capacity, "runCapacity");
    try {
      // A step that fails after writing its logs: the worker keeps them before removing the step.
      write.mockImplementationOnce(async (options) => {
        await mkdir(join(options.outDir, "reference", "step-01-400", "logs"), { recursive: true });
        await writeFile(join(options.outDir, "reference", "step-01-400", "logs", "a.log"), "x");
        await writeFile(join(options.outDir, "reference", "samples-isolated.jsonl"), "{}\n");
        await writeFile(join(options.outDir, "reference", "key.pem"), "secret");
        throw new Error("arm failed");
      });
      await workerFrames([ordinary], { accepted: 0, failure: /arm failed/ });
      const [kept, ...more] = await fs.promises.readdir(join(state, "failed-steps"));
      expect(more).toEqual([]);
      expect(kept).toMatch(/-host-2-step-1$/);
      const manifest = JSON.parse(
        await readFile(join(state, "failed-steps", present(kept), "kept.json"), "utf8"),
      );
      expect(manifest.files.map((f: { path: string }) => f.path).sort()).toEqual([
        join("reference", "samples-isolated.jsonl"),
        join("reference", "step-01-400", "logs", "a.log"),
      ]);
      expect(manifest.skipped).toBe(1);
      expect((await stat(join(state, "failed-steps", present(kept)))).mode & 0o777).toBe(0o700);
    } finally {
      write.mockRestore();
      vi.unstubAllEnvs();
      await rm(state, { recursive: true, force: true });
    }
  });

  it("rejects a late marker", async () => {
    await workerFrames([ordinary, marked], { accepted: 1 });
  });

  it.each([ordinary, marked, { ...stop, extra: true }, { ...stop, evidence: marked.evidence }])(
    "allows only plain stop after a diagnostic and rejects %j",
    async (command) => {
      await workerFrames([marked, command], { accepted: 1 });
    },
  );

  it.each(["missing", "wrong version"] as const)(
    "fails before measured on %s projection",
    async (fault) => {
      await workerFrames([marked], { fault });
    },
  );
});

const stages400 = [
  "database",
  "orgs",
  "ready-control",
  "steady-control",
  "drained-control",
  "workers-closed",
  "database",
  "orgs",
  "ready-isolated",
  "steady-isolated",
  "drained-isolated",
  "workers-closed",
  "measured",
];
const fakeTicket = {
  address: "172.16.0.97",
  pgPort: 29451,
  redisPort: 29452,
  password: "d".repeat(64),
  redisPassword: "e".repeat(64),
  nonce: "f".repeat(64),
  ca: "fixture-ca",
};
function pairRow(index: number) {
  const report = referenceReport(400, "step");
  const evidence = projected().evidence;
  const offers = mixLoad(400, "reference");
  for (const arm of ["control", "isolated"] as const) {
    for (const phase of ["steady", "burst"] as const) {
      const w = evidence[arm][phase];
      w.offered = offers[phase];
      w.workloads.connector = { calls: 101, failures: 0, cold: 100, warm: 1 };
      w.workloads.model = { calls: 1, failures: 0, warm: 1 };
      w.fenced = 0;
      w.channel.digest = (phase === "steady" ? "a" : "b").repeat(64);
    }
  }
  const totals = { total: 208, ok: 208, failed: 0, cold: 200, fenced: 0 };
  const usage = { kernel: { cpuCores: 1, rssPeakBytes: 100, rssMeanBytes: 50 }, processes: [] };
  return {
    members: 400,
    image: "image",
    evidence,
    windows: present(report.windows),
    misses: [] as string[],
    control: { ...totals },
    isolated: { ...totals },
    usage: { control: usage, isolated: usage },
    hostResources: { samples: resourceSamples(index === 0), unavailable: 1 },
    sustainable: { members: 400, secret: "private" },
  };
}
type PairRow = ReturnType<typeof pairRow>;
function floor(row: PairRow) {
  const { steady, burst } = row.evidence.isolated;
  steady.workloads.connector.calls++;
  steady.workloads.connector.cold++;
  burst.workloads.connector.calls--;
  burst.workloads.connector.cold--;
  Object.assign(present(row.windows.burst.find((b) => b.id === "cold-p99")), {
    status: "MISS",
    value: null,
    nullPolicy: "cold-sample-floor",
  });
  row.misses.push("cold-p99 (burst)");
}

function pair(size = 2) {
  const f = fixture("baseline", size);
  const events: string[] = [];
  const cancel = new AbortController();
  const finished = gate400();
  let artifact = "";
  const reopen = async () => JSON.parse(await readFile(artifact, "utf8"));
  const saved: unknown[] = [];
  const inspect = vi.fn(async (_dir: string, _confirmation?: string) => {});
  f.create.mockImplementation(async (path) => {
    await mkdir(path);
  });
  const snapshots: Scale400Snapshot[] = [];
  const peers = Array.from({ length: size }, (_, i) => {
    const writes: unknown[] = [];
    const row = pairRow(i);
    const ready = {
      identity: "abc".charAt(i).repeat(64),
      host: { ...machine, referenceClass: true },
      pgRttMs: 0,
      ...(i === 0 && { ticket: { ...fakeTicket } }),
    };
    const stages = [...stages400];
    const beforeRow = vi.fn(async () => {});
    const beforeRead = vi.fn(async (_stage: string) => {});
    const beforeWrite = vi.fn(async (_value: unknown) => {});
    const ack = vi.fn(async (): Promise<unknown> => "closed");
    const close = vi.fn(() => {
      events.push(`close-${i}`);
    });
    let reading = false;
    const peer = new agent.Peer(new PassThrough(), new PassThrough(), () => {});
    peer.close = close;
    peer.write = async (value) => {
      events.push(value && (value as { task?: string }).task === "stop" ? `stop-${i}` : "write");
      writes.push(value);
      await beforeWrite(value);
    };
    peer.read = async <T>() => {
      if (reading) throw new Error("Concurrent read");
      reading = true;
      try {
        if ((writes.at(-1) as { task?: string })?.task === "stop") return (await ack()) as T;
        if (writes.length === 1) {
          await beforeRead("init");
          return ready as T;
        }
        const stage = stages.shift();
        await beforeRead(present(stage));
        if (stage === "measured") await beforeRow();
        return { stage, value: stage === "measured" ? row : "private" } as T;
      } finally {
        reading = false;
      }
    };
    return { peer, ready, row, stages, writes, beforeRow, beforeRead, beforeWrite, ack, close };
  });
  const checkpoint = vi.fn(async (snapshot: Scale400Snapshot) => {
    snapshots.push(structuredClone(snapshot));
  });
  const bootstrap = vi.fn(async (alias: string, owner: boolean) => {
    events.push(alias + (owner ? "*" : ""));
    return present(peers["ABC".indexOf(alias)]).peer;
  });
  const run = async () => {
    const root = await mkdtemp(join(tmpdir(), "scale400-fake-"));
    const dir = join(root, "diagnostic");
    f.argv[f.argv.indexOf("--out") + 1] = dir;
    artifact = join(dir, "scale400-diagnostic.json");
    const spy = vi.spyOn(agent, "remoteAgent").mockImplementation(bootstrap);
    try {
      const result = await measureScale400(...f.input(), { checkpoint, signal: cancel.signal });
      await inspect(dir, result.confirmation);
      saved.push(
        result.confirmation ? await readScale400(dir, result.confirmation) : await reopen(),
      );
      return result;
    } finally {
      finished.release();
      spy.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  };
  return {
    f,
    cancel,
    finished,
    reopen,
    saved,
    inspect,
    path: () => artifact,
    peers,
    events,
    snapshots,
    bootstrap,
    checkpoint,
    run,
    first: present(peers[0]),
    second: present(peers[1]),
  };
}

describe("scale400 synchronized pair", () => {
  it.each([2, 3])("observes a single reference pair on %i hosts", async (size) => {
    const p = pair(size);
    const result = await p.run();
    expect(p.events.slice(0, size)).toEqual(["A*", "B", "C"].slice(0, size));
    expect(p.bootstrap).toHaveBeenCalledTimes(size);
    for (const [index, peer] of p.peers.entries()) {
      expect(peer.writes).toEqual([
        { index, count: size, revision, ...(index && { ticket: fakeTicket }) },
        marked,
        ...stages400.slice(0, -1).map((stage) => ({ stage, value: "private" })),
        stop,
      ]);
    }
    expect(result).toMatchObject({
      classification: "observed within budgets",
      streams: { steady: size * 8, burst: size * 12 },
    });
    expect(result.stages.map((s) => s.barriers)).toEqual(p.peers.map(() => stages400.slice(0, -1)));
    expect(result.rows.map((r) => r.slot)).toEqual(Array.from({ length: size }, (_, i) => i));
    expect(result.rows[0]).toMatchObject({
      evidence: {
        control: {
          steady: { offered: { modelStreams: 8 } },
          burst: { offered: { modelStreams: 12 } },
        },
      },
      hostResources: { unavailable: 1 },
    });
    expect(result.rows[0]?.warnings.length).toBeGreaterThan(0);
    expect(JSON.stringify([result, p.snapshots])).not.toMatch(/private|sustainable|fixture-ca/);
  });

  it.each(["EEXIST", "bad input"])("never bootstraps after %s", async (failure) => {
    const p = pair();
    if (failure === "EEXIST")
      p.f.create.mockRejectedValueOnce(Object.assign(new Error(), { code: failure }));
    else p.f.argv.push("--extra", "1");
    if (failure === "EEXIST") await expect(p.run()).rejects.toMatchObject({ code: failure });
    else await expect(p.run()).rejects.toThrow(/arguments/);
    expect(p.f.create).toHaveBeenCalledTimes(failure === "EEXIST" ? 1 : 0);
    expect(p.bootstrap).not.toHaveBeenCalled();
  });

  it.each([
    "identity",
    "duplicate",
    "class",
    "hardware",
    "negative",
    "NaN",
    "ticket",
    "port",
    "secondary ticket",
  ])("rejects bad Ready %s before command", async (fault) => {
    const p = pair();
    const a = p.first.ready,
      b = p.second.ready;
    if (fault === "identity") a.identity = "c".repeat(64);
    if (fault === "duplicate") b.identity = a.identity;
    if (fault === "class") b.host.referenceClass = false;
    if (fault === "hardware") b.host.cpus = 8;
    if (fault === "negative") b.pgRttMs = -1;
    if (fault === "NaN") b.pgRttMs = NaN;
    if (fault === "ticket") delete a.ticket;
    if (fault === "port") present(a.ticket).pgPort++;
    if (fault === "secondary ticket") b.ticket = fakeTicket;
    expect((await p.run()).classification).toBe("incomplete");
    expect(p.peers.every((peer) => !peer.writes.some((w) => (w as Command).task === "ramp"))).toBe(
      true,
    );
  });

  it("refuses a duplicate transport before Init", async () => {
    const p = pair();
    p.bootstrap.mockResolvedValue(p.first.peer);
    expect((await p.run()).classification).toBe("incomplete");
    expect(p.first.writes).toHaveLength(0);
  });

  it("binds rows to their transport even when the last slot arrives first", async () => {
    const p = pair();
    let release!: () => void;
    const arrived = new Promise<void>((resolve) => {
      release = resolve;
    });
    p.first.beforeRow.mockImplementation(() => arrived);
    p.checkpoint.mockImplementation(async (state) => {
      if (state.rows[0]?.slot === 1) release();
    });
    floor(p.second.row);
    const result = await p.run();
    expect(result.rows.map((r) => [r.slot, r.shortages])).toEqual([
      [0, []],
      [1, ["burst"]],
    ]);
  });

  it.each(["unilateral", "omit", "repeat", "reorder", "early"])(
    "rejects %s barrier drift",
    async (fault) => {
      const p = pair();
      for (const { stages } of fault === "unilateral" ? [p.second] : p.peers) {
        if (fault === "early") stages.splice(0, 12);
        else if (fault === "repeat") stages.splice(8, 0, "orgs");
        else if (fault === "reorder") stages.splice(2, 2, "steady-control", "ready-control");
        else stages.splice(5, 1);
      }
      expect(await p.run()).toMatchObject({ classification: "incomplete", rows: [] });
    },
  );

  it("serializes simultaneous measured checkpoints without losing a row", async () => {
    const p = pair(3);
    let active = 0;
    const sizes: number[] = [];
    p.checkpoint.mockImplementation(async (snapshot) => {
      expect(++active).toBe(1);
      await Promise.resolve();
      sizes.push(snapshot.rows.length);
      active--;
    });
    expect((await p.run()).classification).toBe("observed within budgets");
    expect(sizes.filter(Boolean)).toEqual([1, 2, 3]);
  });

  it.each(["saturation", "missing"])(
    "retains a sibling row after stock %s disconnect",
    async (fault) => {
      const p = pair();
      const report = referenceReport(400, "step");
      const budget = present(
        present(report.windows).burst.find((b) => b.id === "model-first-delta"),
      );
      if (fault === "saturation") budget.status = "invalid: host/harness saturated";
      else budget.value = null;
      expect(brokenReason(report as unknown as IsolationLoadReport)).toMatch(
        /burst comparison unusable/,
      );
      p.second.beforeRow.mockImplementation(async () => {
        throw new Error("private worker cause");
      });
      const result = await p.run();
      expect(result).toMatchObject({
        classification: "incomplete",
        failure: { slot: 1, stage: "workers-closed", reason: "worker failure" },
        rows: [{ slot: 0 }],
      });
      expect(p.snapshots.some((s) => s.rows[0]?.slot === 0)).toBe(true);
      expect(JSON.stringify(result)).not.toContain("private");
    },
  );

  const corrupt: Record<string, (r: PairRow) => void> = {
    version: (r) => Object.assign(r.evidence, { version: "other" }),
    members: (r) => r.members++,
    image: (r) => {
      r.image = "other";
    },
    window: (r) => Reflect.deleteProperty(r.evidence.control, "steady"),
    offers: (r) => r.evidence.control.steady.offered.modelStreams++,
    duration: (r) => {
      r.evidence.control.burst.durationMs = 0;
    },
    empty: (r) => {
      r.evidence.isolated.burst.channel.completed = 0;
    },
    digest: (r) => {
      r.evidence.isolated.steady.channel.digest = "f".repeat(64);
    },
    issued: (r) => r.evidence.isolated.steady.channel.issued++,
    counts: (r) => r.evidence.control.steady.workloads.model.calls++,
    negative: (r) => r.evidence.control.steady.workloads.channel.failures--,
    fractional: (r) => {
      r.evidence.isolated.burst.fenced = 0.5;
    },
    model: (r) => r.evidence.isolated.burst.model.rateCount++,
    rate: (r) => {
      r.evidence.control.steady.model.meanRate = Infinity;
    },
    totals: (r) => r.isolated.total++,
    fenced: (r) => r.isolated.fenced++,
    attempts: (r) => r.control.cold++,
    warm: (r) => r.evidence.control.steady.workloads.connector.warm--,
    budget: (r) => r.windows.burst.shift(),
    duplicate: (r) => r.windows.steady.push(present(r.windows.steady[0])),
    null: (r) => {
      present(r.windows.steady[0]).value = null;
    },
    saturation: (r) => {
      present(r.windows.steady[0]).status = "invalid: host/harness saturated";
    },
    falseFloor: (r) => {
      floor(r);
      present(r.windows.burst.find((b) => b.id === "cold-p99")).value = 1;
    },
    missingFloor: (r) => {
      const valid = structuredClone(r.windows.burst);
      floor(r);
      r.windows.burst = valid;
      r.misses = [];
    },
    extraFloor: (r) => {
      const valid = structuredClone(r.evidence.isolated);
      floor(r);
      r.evidence.isolated = valid;
    },
    forgedOverload: (r) =>
      r.misses.push(
        "overloaded: model samples incomplete in the isolated arm (1 of 2 steady calls failed)",
      ),
    falseRate: (r) => {
      r.evidence.isolated.steady.model.meanRate = 10;
    },
    wrongServiceHost: (r) => {
      r.hostResources.samples = resourceSamples(true);
    },
    noEvidence: (r) => Reflect.deleteProperty(r, "evidence"),
    control: (r) => {
      r.evidence.control.steady.workloads.connector.calls++;
      r.evidence.control.steady.workloads.connector.failures++;
      r.control.total++;
      r.control.failed++;
      r.misses.push("failed calls");
    },
  };
  it.each(Object.keys(corrupt))("marks %s evidence invalid", async (key) => {
    const p = pair();
    present(corrupt[key])(p.second.row);
    expect((await p.run()).classification).toBe("invalid");
  });

  it.each([
    ["cold-wait", -0.1],
    ["cold-wait", 1.01],
    ["lane-start-p95", -1],
    ["lane-start-p99", -1],
  ] as const)("rejects out-of-domain %s value %s despite matching status", async (id, value) => {
    const p = pair();
    const row = p.first.row;
    const budget = present(row.windows.steady.find((b) => b.id === id));
    budget.value = value;
    if (value > 1) {
      budget.status = "MISS";
      row.misses.push("cold-wait (steady)");
    }
    expect((await p.run()).classification).toBe("invalid");
  });

  it("allows signed added latencies and throughput improvements at valid wait bounds", async () => {
    const p = pair();
    const row = p.first.row;
    for (const b of row.windows.steady) {
      if (["warm-p95", "warm-p99", "cold-p95", "cold-p99", "model-first-delta"].includes(b.id))
        b.value = -1;
      if (b.id === "model-throughput") b.value = -0.25;
    }
    row.evidence.isolated.steady.model.meanRate = 25;
    expect((await p.run()).classification).toBe("observed within budgets");
    const edge = pair();
    Object.assign(present(edge.first.row.windows.burst.find((b) => b.id === "cold-wait")), {
      value: 1,
      status: "MISS",
    });
    edge.first.row.misses.push("cold-wait (burst)");
    expect((await edge.run()).classification).toBe("observed miss");
  });

  it.each(["control total", "zero cold and missing p95"])(
    "preserves a valid floor despite invalid %s",
    async (fault) => {
      const p = pair();
      const row = p.first.row;
      floor(row);
      if (fault === "control total") row.control.total++;
      else {
        const connector = row.evidence.isolated.burst.workloads.connector;
        row.isolated.total -= connector.cold;
        row.isolated.ok -= connector.cold;
        row.isolated.cold -= connector.cold;
        connector.calls -= connector.cold;
        connector.cold = 0;
        Object.assign(present(row.windows.burst.find((b) => b.id === "cold-p95")), {
          value: null,
          status: "MISS",
        });
        row.misses.unshift("cold-p95 (burst)");
      }
      const result = await p.run();
      expect(result.classification).toBe("invalid");
      expect(result.rows[0]?.shortages).toEqual(["burst"]);
      expect(result.rows[0]?.misses).toContain("cold-p99 (burst)");
      expect(result.rows[0]?.invalid).toContain(
        fault === "control total" ? "control arm" : "burst comparison",
      );
      expect(p.snapshots[0]?.rows[0]?.misses).toContain("cold-p99 (burst)");
    },
  );

  it.each(["duplicate", "negative", "fraction", "bad tag", "wrong version"])(
    "does not retain an unverified floor for %s",
    async (fault) => {
      const p = pair();
      const row = p.first.row;
      floor(row);
      const b = present(row.windows.burst.find((r) => r.id === "cold-p99"));
      if (fault === "duplicate") row.windows.burst.push(b);
      if (fault === "negative") row.evidence.isolated.burst.workloads.connector.cold = -1;
      if (fault === "fraction") row.evidence.isolated.burst.workloads.connector.cold = 0.5;
      if (fault === "bad tag") delete b.nullPolicy;
      if (fault === "wrong version") Object.assign(row.evidence, { version: "other" });
      const result = await p.run();
      expect(result.classification).toBe("invalid");
      expect(result.rows[0]?.misses).not.toContain("cold-p99 (burst)");
    },
  );

  it.each(["steady", "burst"] as const)(
    "retains a floor MISS alongside an invalid %s comparison",
    async (phase) => {
      const p = pair();
      floor(p.first.row);
      const result = await p.run();
      expect(result.classification).toBe("insufficient evidence");
      expect(result.rows[0]?.misses).toContain("cold-p99 (burst)");
      const other = pair();
      floor(other.first.row);
      present(other.first.row.windows[phase][0]).value = NaN;
      const invalid = await other.run();
      expect(invalid.classification).toBe("invalid");
      expect(invalid.rows[0]?.shortages).toEqual(["burst"]);
      expect(invalid.rows[0]?.misses).toContain("cold-p99 (burst)");
      expect(invalid.rows[0]?.invalid.length).toBeGreaterThan(0);
    },
  );

  it.each(["channel", "model"] as const)(
    "retains ordinary misses under %s overload",
    async (kind) => {
      const p = pair();
      const row = p.second.row;
      const burst = row.evidence.isolated.burst;
      if (kind === "channel") {
        burst.channel.eventual--;
        burst.channel.failed++;
        row.misses.push("overloaded: the isolated arm failed 1 of 4 channel deliveries");
        row.isolated.ok--;
      } else {
        burst.workloads.model.calls++;
        row.isolated.total++;
        row.misses.push(
          "overloaded: model samples incomplete in the isolated arm (1 of 3 steady calls failed)",
        );
      }
      row.misses.push("failed calls");
      burst.workloads[kind].failures++;
      row.isolated.failed++;
      Object.assign(present(row.windows.steady.find((b) => b.id === "rejections")), {
        value: 1,
        status: "MISS",
      });
      const result = await p.run();
      expect(result.classification).toBe("observed miss");
      expect(result.rows[1]?.misses).toEqual(["rejections (steady)", "overload", "failed calls"]);
    },
  );

  it.each(["lanes", "ordinary", "overload", "failed", "fenced"])("classifies %s", async (kind) => {
    const p = pair();
    const r = p.first.row;
    if (kind === "lanes") {
      for (const b of r.windows.steady.filter((b) => b.id.startsWith("lane-start-")))
        Object.assign(b, { value: null, nullPolicy: "no-lane-start", status: "PASS" });
    } else if (kind === "ordinary") {
      Object.assign(present(r.windows.steady[0]), { value: 99999, status: "MISS" });
      r.misses.push("warm-p95 (steady)");
    } else if (kind === "overload") {
      r.misses.push("overloaded: channel backlog persists in the isolated arm (steady-a)");
    } else if (kind === "failed") {
      r.evidence.isolated.burst.workloads.connector.calls++;
      r.evidence.isolated.burst.workloads.connector.failures++;
      r.isolated.total++;
      r.isolated.failed++;
      r.isolated.cold++;
      r.misses.push("failed calls");
    } else {
      r.evidence.isolated.burst.workloads.model.calls++;
      r.evidence.isolated.burst.fenced++;
      r.isolated.total++;
      r.isolated.ok++;
      r.isolated.fenced++;
    }
    expect((await p.run()).classification).toBe(
      kind === "lanes" || kind === "fenced" ? "observed within budgets" : "observed miss",
    );
  });
});

function gate400() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { release, wait };
}

describe("scale400 lifecycle", () => {
  it.each([2, 3])(
    "persists incomplete before bootstrap and closes %i slots in reverse",
    async (size) => {
      const p = pair(size);
      let initial: unknown;
      p.bootstrap.mockImplementationOnce(async () => {
        initial = await p.reopen();
        return p.first.peer;
      });
      const result = await p.run();
      expect(initial).toMatchObject({
        kind: "scale400-diagnostic",
        status: "incomplete",
        size,
        revision,
        reconciliationRequired: true,
        rows: [],
        manifestSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
        baselineSha256: expect.any(String),
        controlSha256: expect.any(String),
      });
      const { confirmation, ...observation } = result;
      expect(confirmation).toMatch(/^[a-f0-9]{64}$/);
      expect(p.saved[0]).toEqual(JSON.parse(JSON.stringify(observation)));
      expect(result).toMatchObject({ status: "complete", reconciliationRequired: false });
      expect(p.events.filter((event) => event.startsWith("stop-"))).toEqual(
        size === 2 ? ["stop-1", "stop-0"] : ["stop-2", "stop-1", "stop-0"],
      );
      for (const peer of p.peers) {
        expect(peer.ack).toHaveBeenCalledTimes(1);
        expect(peer.close).toHaveBeenCalledTimes(1);
      }
      expect(JSON.stringify(p.saved)).not.toMatch(
        /private|fixture-ca|[def]{64}|"(?:pass|ratio|S|sustainable|alias|identity|ticket|path|rating|stageValue|services)"\s*:/,
      );
    },
  );

  it("rejects the diagnostic in the formal loader before bootstrap", async () => {
    const p = pair();
    let rejected = false;
    p.second.ack.mockImplementation(async () => {
      const calls = p.bootstrap.mock.calls.length;
      vi.stubEnv("CAPYBARA_SCALE_AGENTS", "A,B");
      try {
        await expect(runScale("unused", p.path())).rejects.toThrow();
        rejected = p.bootstrap.mock.calls.length === calls;
      } finally {
        vi.unstubAllEnvs();
      }
      return "closed";
    });
    await p.run();
    expect(rejected).toBe(true);
  });

  it("reopens an atomic partial checkpoint before a sibling failure", async () => {
    const p = pair();
    const seen = gate400();
    let partial: unknown;
    p.checkpoint.mockImplementation(async () => {
      partial = await p.reopen();
      seen.release();
    });
    p.second.beforeRow.mockImplementation(async () => {
      await seen.wait;
      throw new Error("private measurement");
    });
    p.first.ack.mockRejectedValue(new Error("private close"));
    const result = await p.run();
    expect(partial).toMatchObject({ status: "incomplete", rows: [{ slot: 0 }] });
    expect(result).toMatchObject({
      status: "incomplete",
      reconciliationRequired: true,
      rows: [{ slot: 0 }],
      failure: { slot: 1, reason: "worker failure", stage: "workers-closed" },
      cleanup: [
        { slot: 0, acknowledged: false },
        { slot: 1, acknowledged: false },
      ],
    });
    expect(JSON.stringify(p.saved)).not.toContain("private");
    expect(p.second.ack).not.toHaveBeenCalled();
    expect(p.first.ack).toHaveBeenCalledTimes(1);
  });

  it("closes a bootstrap that resolves after cancellation without Init", async () => {
    const p = pair();
    const late = gate400();
    const returned = gate400();
    p.bootstrap.mockImplementationOnce(async () => {
      p.cancel.abort();
      p.cancel.abort();
      await late.wait;
      returned.release();
      return p.first.peer;
    });
    const result = await p.run();
    expect(result).toMatchObject({ status: "incomplete", reconciliationRequired: true });
    late.release();
    await returned.wait;
    await Promise.resolve();
    expect(p.first.writes).toEqual([]);
    expect(p.first.close).toHaveBeenCalledTimes(1);
    expect(p.bootstrap).toHaveBeenCalledTimes(1);
  });

  it("closes uninitialized slots on partial bootstrap", async () => {
    const p = pair();
    p.bootstrap.mockResolvedValueOnce(p.first.peer).mockRejectedValueOnce(new Error("private"));
    expect(await p.run()).toMatchObject({
      status: "incomplete",
      failure: { slot: 1, stage: "bootstrap" },
    });
    expect(p.first.close).toHaveBeenCalledTimes(1);
    expect(p.first.writes).toEqual([]);
  });

  it.each(["init", "steady-control", "workers-closed"])(
    "disconnects blocked %s before draining",
    async (stage) => {
      const p = pair();
      const disconnected = gate400();
      p.second.close.mockImplementation(() => {
        disconnected.release();
      });
      p.second.beforeRead.mockImplementation(async (current) => {
        if (current !== stage) return;
        p.cancel.abort();
        await disconnected.wait;
        throw new Error("private blocked read");
      });
      expect(await p.run()).toMatchObject({
        status: "incomplete",
        failure: { reason: "cancelled" },
      });
      expect(p.second.close).toHaveBeenCalledTimes(1);
      expect(p.second.ack).not.toHaveBeenCalled();
      expect(p.first.ack).toHaveBeenCalledTimes(stage === "init" ? 1 : 0);
    },
  );

  it("disconnects a failed secondary while stopping the ready leader", async () => {
    const p = pair(3);
    p.second.beforeRead.mockRejectedValueOnce(new Error("private init"));
    expect(await p.run()).toMatchObject({
      status: "incomplete",
      failure: { slot: 1, stage: "init" },
    });
    expect(p.events.slice(-4)).toEqual(["close-1", "close-2", "stop-0", "close-0"]);
  });

  it("retains a late measured row during cancellation without racing a closed read", async () => {
    const p = pair();
    const late = gate400();
    p.second.beforeRow.mockImplementation(() => late.wait);
    p.second.close.mockImplementation(() => {
      late.release();
    });
    p.checkpoint.mockImplementationOnce(async () => {
      p.cancel.abort();
    });
    const result = await p.run();
    expect(result).toMatchObject({
      status: "incomplete",
      reconciliationRequired: true,
      failure: { reason: "cancelled" },
    });
    expect(result.rows.map((r) => r.slot)).toEqual([0, 1]);
    expect(p.second.ack).not.toHaveBeenCalled();
    expect(p.second.close).toHaveBeenCalledTimes(1);
  });

  it("waits for removal and rejects cancellation during acknowledgement", async () => {
    const p = pair();
    let beforeAck: unknown;
    p.second.ack.mockImplementation(async () => {
      beforeAck = await p.reopen();
      p.cancel.abort();
      p.cancel.abort();
      return "closed";
    });
    expect(await p.run()).toMatchObject({ status: "incomplete", reconciliationRequired: true });
    expect(beforeAck).toMatchObject({ status: "incomplete", rows: [{ slot: 0 }, { slot: 1 }] });
    for (const peer of p.peers) expect(peer.ack).toHaveBeenCalledTimes(1);
  });

  it.each(["duplicate measured", "missing ack", "stop rejected", "close throws"])(
    "continues cleanup after %s",
    async (fault) => {
      const p = pair();
      if (fault === "duplicate measured")
        p.second.ack.mockResolvedValue({ stage: "measured", value: p.second.row });
      if (fault === "missing ack") p.second.ack.mockRejectedValue(new Error("private ack"));
      if (fault === "stop rejected")
        p.second.beforeWrite.mockImplementation(async (v) => {
          if ((v as Command | typeof stop).task === "stop") throw new Error("private stop");
        });
      if (fault === "close throws")
        p.second.close.mockImplementation(() => {
          throw new Error("private close");
        });
      const result = await p.run();
      expect(result).toMatchObject({ status: "incomplete", reconciliationRequired: true });
      expect(result.cleanup[1]?.errors.length).toBeGreaterThan(0);
      expect(p.first.ack).toHaveBeenCalledTimes(1);
      expect(p.first.close).toHaveBeenCalledTimes(1);
      expect(p.second.close).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(result)).not.toContain("private");
    },
  );

  it("never treats a rejected measurement write as command-ready", async () => {
    const p = pair();
    p.second.beforeWrite.mockImplementation(async (v) => {
      if ((v as Command).task === "ramp") throw new Error("private write");
    });
    const result = await p.run();
    expect(result).toMatchObject({
      status: "incomplete",
      failure: { slot: 1, reason: "worker failure" },
    });
    expect(p.second.ack).not.toHaveBeenCalled();
    expect(p.second.close).toHaveBeenCalledTimes(1);
  });

  it.each(["initial", "row", "final"])(
    "fails closed on %s atomic replacement failure",
    async (point) => {
      const p = pair();
      const rename = fs.renameSync;
      let injected = false;
      const replace = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (
          !injected &&
          (to === p.path() || to === join(dirname(p.path()), "scale400-candidate.json"))
        ) {
          const record = JSON.parse(fs.readFileSync(from, "utf8"));
          if (
            point === "initial" ||
            (point === "row" && record.rows.length === 1) ||
            (point === "final" && record.kind === "scale400-candidate")
          ) {
            injected = true;
            throw new Error("private disk failure");
          }
        }
        return rename(from, to);
      });
      try {
        if (point === "initial") {
          await expect(p.run()).rejects.toThrow(/checkpoint/);
          expect(p.bootstrap).not.toHaveBeenCalled();
        } else {
          expect(await p.run()).toMatchObject({
            status: "incomplete",
            reconciliationRequired: true,
          });
          expect(p.saved[0]).toMatchObject({ status: "incomplete" });
          expect(p.first.close).toHaveBeenCalledTimes(1);
        }
        expect(injected).toBe(true);
      } finally {
        replace.mockRestore();
      }
    },
  );

  it("never promotes after checkpoint failure", async () => {
    const p = pair();
    p.checkpoint.mockRejectedValueOnce(new Error("private storage"));
    expect(await p.run()).toMatchObject({
      status: "incomplete",
      reconciliationRequired: true,
      failure: { reason: "checkpoint failure" },
    });
    expect(p.first.close).toHaveBeenCalledTimes(1);
    expect(p.second.close).toHaveBeenCalledTimes(1);
  });

  it("records each cleanup acknowledgement before the next stop", async () => {
    const p = pair();
    let partial: unknown;
    p.first.ack.mockImplementation(async () => {
      partial = await p.reopen();
      return "closed";
    });
    await p.run();
    expect(partial).toMatchObject({
      status: "incomplete",
      reconciliationRequired: true,
      cleanup: [{ acknowledged: false }, { acknowledged: true, released: true }],
      stages: [{ stage: "stopping" }, { stage: "closed" }],
    });
  });

  it("drops the write timer on cancellation and ignores late completion", async () => {
    const p = pair();
    const late = gate400();
    p.second.beforeWrite.mockImplementation(async (v) => {
      if ((v as Command).task === "ramp") {
        p.cancel.abort();
        await late.wait;
      }
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const result = await p.run();
      expect(result).toMatchObject({ status: "incomplete", cancelled: true, rows: [] });
      expect(vi.getTimerCount()).toBe(0);
      late.release();
      await vi.advanceTimersByTimeAsync(1);
      expect(p.peers.every((peer) => peer.beforeRead.mock.calls.length === 1)).toBe(true);
      expect(p.second.close).toHaveBeenCalledTimes(1);
    } finally {
      late.release();
      vi.useRealTimers();
    }
  });

  it("reopens the last checkpoint after simulated loss of all subsequent writes", async () => {
    const p = pair();
    const rename = fs.renameSync;
    let lost = false;
    let surviving: unknown;
    const replace = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === p.path()) {
        if (lost) {
          surviving = JSON.parse(fs.readFileSync(to, "utf8"));
          throw new Error("private unavailable disk");
        }
        const record = JSON.parse(fs.readFileSync(from, "utf8"));
        lost = record.rows.length === 1;
      }
      return rename(from, to);
    });
    try {
      await expect(p.run()).rejects.toThrow(/checkpoint failed/);
      expect(surviving).toMatchObject({
        status: "incomplete",
        reconciliationRequired: true,
        rows: [{ slot: 0 }],
      });
    } finally {
      replace.mockRestore();
    }
  });

  it.each(["stop", "ack", "total"])("bounds %s stalls", async (fault) => {
    const p = pair(3);
    const started = gate400();
    const stuck = gate400();
    for (const peer of fault === "total" ? p.peers : [p.second]) {
      if (fault === "stop")
        peer.beforeWrite.mockImplementation(async (v) => {
          if ((v as Command | typeof stop).task === "stop") {
            started.release();
            await stuck.wait;
          }
        });
      else
        peer.ack.mockImplementation(async () => {
          started.release();
          await stuck.wait;
          return "closed";
        });
    }
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const run = p.run();
      await started.wait;
      await vi.advanceTimersByTimeAsync(300001);
      expect(await run).toMatchObject({ status: "incomplete", reconciliationRequired: true });
      for (const peer of p.peers) expect(peer.close).toHaveBeenCalledTimes(1);
      if (fault !== "total") expect(p.first.ack).toHaveBeenCalledTimes(1);
    } finally {
      stuck.release();
      vi.useRealTimers();
    }
  });
});

describe("scale400 review recovery", () => {
  it("requires independent confirmation bound to the exact checkpoint", async () => {
    const p = pair();
    p.inspect.mockImplementation(async (dir, confirmation) => {
      const raw = await p.reopen();
      expect(raw).toMatchObject({
        status: "incomplete",
        classification: "incomplete",
        reconciliationRequired: true,
      });
      expect(confirmation).toMatch(/^[0-9a-f]{64}$/);
      expect(JSON.stringify(raw)).not.toContain(confirmation);
      expect(await readScale400(dir)).toEqual(raw);
      expect(await readScale400(dir, "f".repeat(64))).toEqual(raw);
      expect(await readScale400(dir, confirmation)).toMatchObject({ status: "complete" });
      const original = await readFile(p.path());
      await writeFile(p.path(), Buffer.concat([original, Buffer.from(" ")]));
      expect(await readScale400(dir, confirmation)).toEqual(raw);
      await writeFile(p.path(), original);
    });
    expect((await p.run()).status).toBe("complete");
  });

  it("retains only incomplete evidence after visible rename, failed sync and lost fallback", async () => {
    const p = pair();
    const rename = fs.renameSync;
    const sync = fs.fsyncSync;
    let visible = false;
    let syncFailed = false;
    let blocked = false;
    const replace = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (syncFailed) {
        blocked = true;
        throw new Error("private fallback unavailable");
      }
      rename(from, to);
      if (
        to === join(dirname(p.path()), "scale400-candidate.json") ||
        (to === p.path() && JSON.parse(fs.readFileSync(to, "utf8")).status === "complete")
      )
        visible = true;
    });
    const syncing = vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
      if (visible && !syncFailed) {
        syncFailed = true;
        throw new Error("private sync failure");
      }
      sync(fd);
    });
    try {
      p.inspect.mockImplementation(async (dir, confirmation) => {
        expect(confirmation).toBeUndefined();
        expect(await readScale400(dir, confirmation)).toMatchObject({
          status: "incomplete",
          reconciliationRequired: true,
          rows: [{ slot: 0 }, { slot: 1 }],
        });
      });
      const result = await p.run();
      expect([visible, syncFailed, blocked]).toEqual([true, true, true]);
      expect(result).toMatchObject({
        status: "incomplete",
        outputFailed: true,
        failure: { source: "controller", phase: "publication", reason: "checkpoint failure" },
      });
      expect(result.failure).not.toHaveProperty("slot");
      expect(p.saved[0]).toMatchObject({ status: "incomplete", reconciliationRequired: true });
    } finally {
      syncing.mockRestore();
      replace.mockRestore();
    }
  });

  it("refuses a pre-aborted reservation without reading or creating", async () => {
    const p = pair();
    p.cancel.abort();
    await expect(p.run()).rejects.toThrow(/admission cancelled/);
    expect(p.f.read).not.toHaveBeenCalled();
    expect(p.f.create).not.toHaveBeenCalled();
    expect(p.bootstrap).not.toHaveBeenCalled();
  });

  it.each(["abort", "deadline", "canonical", "reservation"])(
    "bounds admission through %s and ignores late completion",
    async (mode) => {
      const p = pair();
      const entered = gate400();
      const late = gate400();
      const block = async () => {
        entered.release();
        await late.wait;
      };
      const read = present(p.f.read.getMockImplementation());
      const counts = () => ["SIGINT", "SIGTERM", "SIGHUP"].map((s) => process.listenerCount(s));
      const before = counts();
      if (mode === "canonical")
        p.f.canonical.mockImplementationOnce(async (path) => {
          await block();
          return path;
        });
      else if (mode === "reservation") p.f.create.mockImplementationOnce(block);
      else
        p.f.read.mockImplementationOnce(async (path) => {
          await block();
          return read(path);
        });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const run = p.run().then(
        () => "unexpected success",
        (error: Error) => error.message,
      );
      try {
        await entered.wait;
        if (mode === "deadline") await vi.advanceTimersByTimeAsync(scale400DeadlineMs() + 1);
        else p.cancel.abort();
        // Check controller settlement before waiting for asynchronous fixture directory removal.
        const finished = await Promise.race([
          p.finished.wait.then(() => true),
          new Promise<boolean>((resolve) => setImmediate(() => resolve(false))),
        ]);
        expect(finished).toBe(true);
        expect(await run).toMatch(
          mode === "deadline" ? /admission timeout/ : /admission cancelled/,
        );
        expect(counts()).toEqual(before);
        expect(vi.getTimerCount()).toBe(0);
        const calls = p.f.read.mock.calls.length;
        late.release();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(p.f.read).toHaveBeenCalledTimes(calls);
        expect(p.f.canonical).toHaveBeenCalledTimes(
          mode === "reservation" ? 3 : mode === "canonical" ? 1 : 0,
        );
        expect(p.f.create).toHaveBeenCalledTimes(mode === "reservation" ? 1 : 0);
        expect(p.bootstrap).not.toHaveBeenCalled();
      } finally {
        late.release();
        await run;
        vi.useRealTimers();
      }
    },
  );

  it("attributes cancellation while A acknowledges after B closed", async () => {
    const p = pair();
    p.first.ack.mockImplementation(async () => {
      p.cancel.abort();
      return "closed";
    });
    expect(await p.run()).toMatchObject({
      status: "incomplete",
      failure: {
        source: "controller",
        phase: "cleanup",
        slot: 0,
        stage: "stopping",
        reason: "cancelled",
      },
    });
  });

  it("keeps a worker failure separate from later controller cancellation", async () => {
    const p = pair();
    p.second.beforeRow.mockRejectedValueOnce(new Error("private"));
    p.first.ack.mockImplementation(async () => {
      p.cancel.abort();
      return "closed";
    });
    expect(await p.run()).toMatchObject({
      failure: { source: "worker", slot: 1, reason: "worker failure" },
      controllerEvents: [{ phase: "cleanup", slot: 0, reason: "cancelled" }],
    });
  });

  it("locates a measurement deadline when only A is still reading", async () => {
    const p = pair();
    const arrived = gate400();
    const blocked = gate400();
    p.first.beforeRow.mockImplementation(() => blocked.wait);
    p.first.close.mockImplementation(() => {
      blocked.release();
    });
    p.checkpoint.mockImplementationOnce(async () => {
      arrived.release();
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const run = p.run();
    try {
      await arrived.wait;
      await vi.advanceTimersByTimeAsync(scale400DeadlineMs() + 1);
      expect(await run).toMatchObject({
        status: "incomplete",
        failure: {
          source: "controller",
          phase: "measurement",
          reason: "measurement timeout",
          slot: 0,
          stage: "workers-closed",
        },
      });
    } finally {
      blocked.release();
      vi.useRealTimers();
    }
  });
});

describe("scale failure evidence", () => {
  it("keeps the first error when closing after it fails, and throws a close error after success", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const failing = async () => {
        const failure = { failed: false };
        try {
          throw new Error("the drive failed");
        } catch (error) {
          noteFailure(failure, "The arm", error);
          throw error;
        } finally {
          await closeAfter(failure, "The arm", async () => {
            throw new Error("Scale connection closed");
          });
        }
      };
      await expect(failing()).rejects.toThrow("the drive failed");
      // Reported first, then the close failure, in that order.
      expect(quiet.mock.calls.map((call) => call[0])).toEqual([
        "[isolation-load] The arm failed, closing:",
        "[isolation-load] The arm: closing after the failure also failed:",
      ]);
      await expect(
        closeAfter({ failed: false }, "The arm", async () => {
          throw new Error("close");
        }),
      ).rejects.toThrow("close");
    } finally {
      quiet.mockRestore();
    }
  });

  it("names where each host stood when the barriers diverge", async () => {
    const peers = ["drained-control", "workers-closed"].map(
      (stage) =>
        ({
          write: async () => {},
          read: async () => ({ stage, value: { password: "never" } }),
        }) as unknown as agent.Peer,
    );
    const error = await measureTogether(peers, { task: "ramp", members: 5 }).catch((e) => e);
    expect(error.message).toBe(
      "Scale barriers diverged: host 1 at drained-control, host 2 at workers-closed",
    );
  });

  it("groups failed calls by class with their timing", () => {
    const failed = (reason: string | undefined, issuedAt: number, phase = "steady-a") =>
      ({ reason, issuedAt, phase, workload: "connector", kind: "warm", ok: false }) as Sample;
    const classes = failureClasses(
      [failed("refused", 1500), failed(undefined, 1200, "burst"), failed("refused", 1900)],
      1000,
    );
    expect(classes).toEqual([
      {
        reason: "refused",
        workload: "connector",
        phase: "steady-a",
        kind: "warm",
        count: 2,
        firstMs: 500,
        lastMs: 900,
      },
      {
        reason: "error",
        workload: "connector",
        phase: "burst",
        kind: "warm",
        count: 1,
        firstMs: 200,
        lastMs: 200,
      },
    ]);
    const many = Array.from({ length: 30 }, (_, i) => failed(`r${i}`, 1000 + i));
    expect(failureClasses(many, 1000)).toHaveLength(FAILURE_CLASSES_LIMIT);
  });

  it("bounds a kept step by file, size, count and age, and copies no sockets or links", async () => {
    const root = await mkdtemp(join(tmpdir(), "kept-root-"));
    const step = await mkdtemp(join(tmpdir(), "kept-step-"));
    const limits = { ...FAILED_STEPS, keep: 2, maxFileBytes: 4, maxBytes: 6 };
    const server = createServer();
    try {
      await writeFile(join(step, "a.log"), "0123456789");
      await writeFile(join(step, "b.jsonl"), "abcdef");
      await writeFile(join(step, "c.json"), "zz");
      await writeFile(join(step, "d.crt"), "cert");
      fs.symlinkSync(join(step, "a.log"), join(step, "e.log"));
      await new Promise<void>((resolve) => server.listen(join(step, "f.log"), resolve));
      const kept = await keepFailedStep(step, root, "host-1-step-1", 1_000_000, limits);
      // The tail of each file, until the step's budget is spent.
      expect(kept.files).toEqual([
        { path: "a.log", bytes: 4, truncated: true },
        { path: "b.jsonl", bytes: 2, truncated: true },
      ]);
      expect(await readFile(join(kept.path, "a.log"), "utf8")).toBe("6789");
      expect(await readFile(join(kept.path, "b.jsonl"), "utf8")).toBe("ef");
      expect(kept.skipped).toBe(4);
      await expect(keepFailedStep(step, root, "../x", 1, limits)).rejects.toThrow(/label/);
      // Count: the newest two remain.
      await keepFailedStep(step, root, "host-1-step-2", 2_000_000, limits);
      await keepFailedStep(step, root, "host-1-step-3", 3_000_000, limits);
      const names = () => fs.promises.readdir(join(root, limits.directory));
      expect((await names()).map((n) => n.slice(-6))).toEqual(["step-2", "step-3"]);
      // Age: everything older than maxAgeMs goes at the next prune.
      await pruneFailedSteps(root, Date.now() + limits.maxAgeMs + 60_000, limits);
      expect(await names()).toEqual([]);
    } finally {
      server.close();
      await rm(root, { recursive: true, force: true });
      await rm(step, { recursive: true, force: true });
    }
  });
});
