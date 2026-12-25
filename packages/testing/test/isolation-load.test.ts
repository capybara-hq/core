import childProcess from "node:child_process";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
} from "node:fs/promises";
import { createServer } from "node:http";
import { Server, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import threads from "node:worker_threads";
import { KERNEL_ISOLATION_TEST_SEAMS, resolveCapacity } from "@capybara-hq/kernel";
import type { Channel, ModelStreamEvent } from "@capybara-hq/plugin-sdk";
import { DataPointType } from "@opentelemetry/sdk-metrics";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import loadChannel from "../fixtures/extensions/isolation-load-channel/src/index.js";
import { fakeGroupMessage, startFakeChannelServer } from "../src/fake-channel.js";
import {
  ENGINE_PROXY_CONFIG,
  freeLoopbackPort,
  loopbackEngineProxyConfig,
} from "../src/isolation/stack.js";
import {
  invocationTiming,
  summarizeAdmission,
} from "../src/isolation-load/admission-diagnostics.js";
import type { Arm } from "../src/isolation-load/arm.js";
import { openChannel } from "../src/isolation-load/channel-session.js";
import { type ChannelPlan, replayChannel } from "../src/isolation-load/channel-windows.js";
import { monitorRunnerCpu } from "../src/isolation-load/cpu-diagnostics.js";
import {
  classify,
  type DriverResult,
  drive,
  type Sample,
  scheduleArrivals,
} from "../src/isolation-load/driver.js";
import { probeIsolationProfile } from "../src/isolation-load/environment.js";
import { closeGuardState, guardState } from "../src/isolation-load/guard-state.js";
import {
  bucketSummary,
  callbackCoverage,
  decodeModelPool,
  type HostSnapshot,
  hostMetricsReport,
  type MetricPoint,
  type ModelPoolArm,
  modelPoolDelta,
  observedServingClasses,
  type PoolCut,
  principalDeferrals,
  reduceModelPool,
} from "../src/isolation-load/host-metrics.js";
import * as infrastructure from "../src/isolation-load/infra.js";
import { loadFixtureSeam, modelLoadMembers, WORKLOADS } from "../src/isolation-load/infra.js";
import {
  comparisonReplicas,
  orgLoad,
  poissonGapMs,
  seededRandom,
  steadyLoad,
  zipfSampler,
} from "../src/isolation-load/load-model.js";
import type { MonitorResult } from "../src/isolation-load/monitor.js";
import { LoadProcessGroup, replyError } from "../src/isolation-load/process-group.js";
import { remoteError } from "../src/isolation-load/process-protocol.js";
import { D3_BUDGETS, defineProfile, parseDuration } from "../src/isolation-load/profile.js";
import {
  capacityProfile,
  ciProfile,
  profileNamed,
  smokeProfile,
} from "../src/isolation-load/profiles/index.js";
import { measureModelStream } from "../src/isolation-load/provider-stream.js";
import {
  armReport,
  brokenReason,
  checkFairness,
  evaluateBudgets,
  type IsolationLoadReport,
  overheadOf,
  renderMarkdown,
} from "../src/isolation-load/report.js";
import { runRollingLoad } from "../src/isolation-load/rolling.js";
import { added, percentile, summarize } from "../src/isolation-load/stats.js";
import { waitFor } from "../src/kernel-helpers.js";

describe("load channel gateway", () => {
  it.each(["connect_rejected", "connect_returned", "shutdown"] as const)(
    "preserves the first channel closure through the IPC rejection (%s)",
    async (category) => {
      const input = {
        url: "http://example.invalid",
        appId: "load",
        chatId: "room",
        text: "sentinel",
        updates: 2,
        key: "first",
      };
      let finish!: () => void;
      const connection = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const refused = Object.assign(new Error("private-sentinel"), {
        name: "IsolatedRpcError",
        code: "refused",
      });
      const provider = {
        async connect() {
          await connection;
          if (category === "connect_rejected") throw refused;
        },
      } satisfies Pick<Channel, "connect">;
      const session = openChannel(provider as unknown as Channel, "org", input);
      session.prepare("org", input);
      const pending = session.result("org", input);
      const closing = category === "shutdown" ? session.close() : undefined;
      finish();
      try {
        const sample = await pending;
        expect(sample.ok).toBe(false);
        await closing;
        const failure = await Promise.resolve()
          .then(() => session.prepare("org", { ...input, key: "second" }))
          .catch(remoteError);
        if (typeof failure === "string") throw Error("Closed channel accepted an event");
        expect(failure).toMatchObject({ channelClose: category });
        const reply = replyError("replica", "prepareChannel", JSON.parse(JSON.stringify(failure)));
        expect(reply.message).toContain("role=replica method=prepareChannel");
        expect(reply.message).toContain(`channelClose=${category}`);
        if (category === "connect_rejected") {
          expect(reply).toMatchObject({ name: "IsolatedRpcError", code: "refused" });
          expect(reply.message).toContain("code=refused");
        }
        expect(JSON.stringify(failure)).not.toContain("sentinel");
        expect(reply.stack).not.toContain("sentinel");
      } finally {
        await session.close();
      }
    },
  );

  it("uses one stream, carries keys through repeated edits and fails closed on an edit error", async () => {
    const server = await startFakeChannelServer();
    let channel!: Channel;
    const input = {
      url: server.url,
      appId: "isolation-load",
      chatId: "chat-3",
      text: "Inbound event",
      updates: 2,
      key: "inbound-1",
    };
    await loadChannel.setup({
      net: { fetch: globalThis.fetch },
      provide(point: string, impl: Channel) {
        expect(point).toBe("channel@1");
        channel = impl;
      },
    } as unknown as Parameters<typeof loadChannel.setup>[0]);
    const session = openChannel(channel, "org", input);
    const id = session.prepare("org", input);
    try {
      await waitFor(async () => server.active(id).length === 1);
      const push = (key: string) =>
        server.push(
          id,
          fakeGroupMessage(key, "member", input.text, {
            chatId: input.chatId,
            tenantId: input.appId,
          }),
        );
      expect(() => session.prepare("other", input)).toThrow("Wrong channel");
      expect(() => session.prepare("org", input)).toThrow("Invalid channel");
      expect(push(input.key)).toBe(1);
      const result = await session.result("org", input);
      expect(result).toMatchObject({ ok: true, answer: { channelUpdates: 2 } });
      if (!result.ok) throw new Error("Delivery failed");
      expect(result.answer.startedAt).toBeGreaterThanOrEqual(result.acceptedAt);
      expect(result.completedAt).toBeGreaterThanOrEqual(result.answer.finishedAt);
      const [sent] = server.sent;
      expect(sent).toMatchObject({
        appId: input.appId,
        idempotencyKey: input.key,
        target: { chatId: input.chatId, chatType: "group" },
        message: { text: "Inbound event (0/2)" },
      });
      expect(server.updated.map((row) => [row.messageId, row.message.text])).toEqual([
        [sent?.messageId, "Inbound event (1/2)"],
        [sent?.messageId, "Inbound event (2/2)"],
      ]);
      server.failNext("/update", 500);
      const next = { ...input, key: "inbound-2" };
      expect(session.prepare("org", next)).toBe(id);
      expect(push(next.key)).toBe(1);
      expect(await session.result("org", next)).toMatchObject({ ok: false });
      expect(server.updated).toHaveLength(2);
      expect(server.maxConcurrent(id)).toBe(1);
      const pending = { ...input, key: "inbound-3" };
      session.prepare("org", pending);
      const outstanding = session.result("org", pending);
      await session.close();
      expect(await outstanding).toMatchObject({ ok: false });
      await waitFor(async () => !server.active(id).length);
    } finally {
      await session.close();
      await server.stop();
    }
  });

  it("splits callback refusals by fixture, method and source inside the window", () => {
    const counts = (n: number) =>
      [
        "isolation-load-model/net.read/hard_limit",
        "isolation-load-model/net.fetch/in_flight",
        "isolation-load-channel/other/budget",
      ].map((key, i) => ({
        name: "harness.callback_pressure",
        attributes: { key },
        value: n * (i + 1),
      }));
    const samples = [2, 3, 5].map((n, at) => ({ at, points: counts(n) }));
    expect(hostMetricsReport(samples, { start: 0, end: 2 })?.callbackPressure).toEqual({
      "isolation-load-model/net.read/hard_limit": 3,
      "isolation-load-model/net.fetch/in_flight": 6,
      "isolation-load-channel/other/budget": 9,
    });
  });

  it("attributes broker frames and open stream peaks only to the channel fixture", () => {
    const points = (n: number, i: number) =>
      ["isolation-load-channel", "isolation-load-model"].flatMap((plugin) => [
        { name: "capybara.isolation.stream_frames", attributes: { plugin }, value: i * 5 },
        { name: "capybara.isolation.streams", attributes: { plugin }, value: n },
      ]);
    const samples = [1, 3, 2].map((n, i) => ({ at: i, points: points(n, i) }));
    expect(hostMetricsReport(samples, { start: 0, end: 2 })?.channelStreams).toEqual({
      frames: 10,
      peakOpen: 3,
    });
  });
});

describe("isolation load child processes", () => {
  it("correlates each IPC rejection with its pending method and actual worker role", async () => {
    const dir = await mkdtemp(join(tmpdir(), "load-ipc-"));
    const group = new LoadProcessGroup();
    try {
      const worker = await group.start("test-label", dir, { role: "upstream" });
      const failures = await Promise.allSettled([
        worker.request("metrics", undefined),
        worker.request("fence", { orgId: "private-sentinel" }),
      ]);
      for (const [i, method] of ["metrics", "fence"].entries()) {
        const reply = failures[i];
        if (reply?.status !== "rejected") throw Error("Expected replica-only request to fail");
        expect(reply.reason.message).toContain(`role=upstream method=${method}`);
        expect(reply.reason.message).not.toContain("sentinel");
        expect(reply.reason.message).not.toContain("channelClose=");
      }
      expect(group.signal.aborted).toBe(false);
    } finally {
      await group.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
  it("reports an upstream process and propagates its unexpected exit", async () => {
    const dir = await mkdtemp(join(tmpdir(), "load-processes-"));
    const group = new LoadProcessGroup(true);
    try {
      const upstream = await group.start("upstream", dir, { role: "upstream" });
      expect(upstream.pid).not.toBe(process.pid);
      if (process.platform !== "win32") {
        const pgid = Number(
          await readFile(join(dir, "logs", `upstream-${upstream.pid}.pgid`), "utf8"),
        );
        expect(pgid).toBe(upstream.pid);
        expect(process.kill(-pgid, 0)).toBe(true);
      }
      const urls = upstream.ready;
      expect(urls.mcp).toMatch(/^http:/);
      await upstream.request("phase", { phase: "steady-a" });
      const measured = await upstream.request("phase", { phase: null });
      expect(measured).toMatchObject({ pid: upstream.pid, phase: "steady-a" });
      expect(measured?.eventLoopDelayMs).toHaveProperty("p99");
      const sibling = await group.start("heavy-upstream", dir, { role: "heavy-upstream" });
      expect(sibling.pid).not.toBe(upstream.pid);
      expect(sibling.ready.mcp).not.toBe(upstream.ready.mcp);
      process.kill(upstream.pid, "SIGKILL");
      await group.failed;
      expect(group.signal.reason).toEqual(
        expect.objectContaining({
          message: expect.stringContaining(`upstream (PID ${upstream.pid})`),
        }),
      );
      await group.close();
      expect(() => process.kill(sibling.pid, 0)).toThrow();
    } finally {
      await group.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
  it("fails the group and closes all workers when a reply times out", async () => {
    const dir = await mkdtemp(join(tmpdir(), "load-processes-timeout-"));
    const group = new LoadProcessGroup();
    try {
      // Each worker loads the harness entry through the TypeScript loader, which takes a second or
      // more on a busy machine. Start both at once so the 5 s budget does not pay for two serially.
      const [upstream, sibling] = await Promise.all([
        group.start("upstream", dir, { role: "upstream" }),
        group.start("sibling", dir, { role: "upstream" }),
      ]);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const reply = upstream.request("phase", { phase: "steady-a" });
      const rejection = expect(reply).rejects.toThrow(
        `upstream (PID ${upstream.pid}) phase timed out`,
      );
      // Expire the deadline before returning to the IPC event loop.
      vi.runOnlyPendingTimers();
      vi.useRealTimers();
      await rejection;
      expect(group.signal.aborted).toBe(true);
      await group.close();
      for (const worker of [upstream, sibling]) {
        expect(() => process.kill(worker.pid, 0)).toThrow();
      }
    } finally {
      vi.useRealTimers();
      await group.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("rolling policy arrivals", () => {
  async function stalled(
    fault?: "missing" | "duplicate" | "overloaded" | "late" | "late-duplicate" | "late-old",
  ) {
    let time = 0;
    const sends = new Map<string, number[]>();
    let freezeAt: number | undefined;
    let deliver: (() => void) | undefined;
    return runRollingLoad(
      {
        rate: 40,
        minimumMs: 1000,
        targetVersion: "B",
        snapshot: () => [{ replica: 1, version: "A", ready: 1, frozen: time === freezeAt }],
        starts: () => 0,
        launchedAt: () => 0,
        dispatches: (id) => sends.get(id) ?? [],
        flushDispatches: async () => {
          await Promise.resolve();
          deliver?.();
        },
        send: async (_replica, id) => {
          if (id === "load-install-39" && fault?.startsWith("late")) {
            // The last reply beats its IPC observation. A duplicate can also
            // arrive after a valid first observation.
            if (fault === "late-duplicate") sends.set(id, [time]);
            deliver = () => sends.set(id, [...(sends.get(id) ?? []), time]);
            return { id, version: fault === "late-old" ? "A" : "B", pid: 1 };
          }
          if (id === "load-add-before-remove-11" && fault && !fault.startsWith("late")) {
            if (fault === "overloaded")
              throw Object.assign(new Error("budget exhausted"), {
                code: "overloaded",
                reason: "preflight_limit",
                limit: "principal",
              });
            if (fault === "duplicate") sends.set(id, [time, time]);
            return { id, version: "A", pid: 1 };
          }
          const calls = sends.get(id) ?? [];
          sends.set(id, [...calls, time]);
          return { id, version: "A", pid: 1 };
        },
        replace: async () => {
          time += 500;
        },
        upgrade: async () => {
          // Transition starts at 250 ms. Freeze only the final offer at 975 ms.
          if (fault?.startsWith("late")) freezeAt = time + 975 - 250;
        },
      },
      {
        now: () => time,
        delay: async (ms) => {
          await new Promise<void>((resolve) => setImmediate(resolve));
          // Overshoot each baseline timer by 1 ms, then use an exact clock.
          time += ms + (time < 975 ? 1 : 0);
        },
      },
    );
  }

  it("keeps every offer spaced after a synchronous replica startup stall", async () => {
    const report = await stalled();
    expect(report.phases[0]?.samples.at(-1)?.sentMs).toBe(976);
    const replacement = report.phases[1];
    if (!replacement) throw new Error("Missing replacement phase");
    // The original schedule still owes 40/s through 500 ms after the change.
    expect(replacement.offered).toBe(50);
    expect(replacement.completed).toBe(50);
    expect(report.violations).toEqual([]);
    expect(replacement.samples[10]).toMatchObject({ offeredMs: 250, sentMs: 750 });
    expect(replacement.samples.map((s) => s.sentMs)).toEqual(
      Array.from({ length: 50 }, (_, i) => i * 25 + (i >= 10 ? 500 : 0)),
    );
  });

  it("counts a final admission delivered after its successor reply", async () => {
    const report = await stalled("late");
    expect(report.violations).toEqual([]);
    expect(report.phases.at(-1)?.samples.at(-1)?.admissionsMs).toHaveLength(1);
  });

  it("rejects a frozen arrival completed on the predecessor even with one admission", async () => {
    const report = await stalled("late-old");
    expect(report.violations).toEqual(["install"]);
    expect(report.phases.at(-1)).toMatchObject({
      frozenOffers: 1,
      frozenCompleted: 0,
      missing: 0,
      duplicates: 0,
    });
  });

  it("detects a duplicate delivered after the final reply", async () => {
    const report = await stalled("late-duplicate");
    expect(report.violations).toEqual(["install"]);
    expect(report.phases.at(-1)?.duplicates).toBe(1);
  });

  it.each(["missing", "duplicate", "overloaded"] as const)(
    "still fails on a %s dispatch after a stall",
    async (fault) => {
      const report = await stalled(fault);
      expect(report.violations).toEqual(["add-before-remove"]);
      if (fault === "overloaded")
        expect(report.phases[1]?.samples[11]).toMatchObject({
          id: "load-add-before-remove-11",
          outcome: "overloaded",
          reason: "preflight_limit",
          limit: "principal",
          admissionsMs: [],
        });
    },
  );
});

describe("load model (isolation capacity spec §1)", () => {
  it.each([
    [1_000, { steadyRuns: 20, burstRuns: 30, modelStreams: 30, deltaFramesPerSecond: 600 }],
    [10_000, { steadyRuns: 200, burstRuns: 300, modelStreams: 300, deltaFramesPerSecond: 6_000 }],
    [
      100_000,
      { steadyRuns: 2_000, burstRuns: 3_000, modelStreams: 3_000, deltaFramesPerSecond: 60_000 },
    ],
  ])("matches the table for a %i-member org", (members, expected) => {
    const load = orgLoad(members);
    expect(load).toMatchObject({ activeMembers: members / 10, ...expected });
    expect(load.toolInvocationsPerSecond).toBeCloseTo(expected.burstRuns * 0.2);
    expect(load.brokerCallbacksPerSecond).toBeCloseTo(expected.burstRuns * 0.6);
    expect(load.connectorSessions).toBeCloseTo(expected.burstRuns * 0.2);
    expect(load.inboundEventsPerSecond).toBeCloseTo(members * 0.002);
    expect(load.channelSendsPerSecond).toBeCloseTo(members * 0.006);
  });

  it("offers one stream per steady run and 0.2 tool calls per run per second", () => {
    expect(steadyLoad(1_000)).toEqual({
      modelStreams: 20,
      toolInvocationsPerSecond: 4,
      inboundEventsPerSecond: 2,
    });
  });

  it("pins at most seven closed-loop model streams to each comparison replica", () => {
    const load = steadyLoad(1000);
    const replicas = comparisonReplicas(load.modelStreams, 2);
    expect(replicas).toEqual(Array.from({ length: 14 }, (_, i) => i % 2));
    expect(comparisonReplicas(3, 2)).toEqual([0, 1, 0]);
    expect(comparisonReplicas(20, 3)).toHaveLength(20);
    expect(load.modelStreams).toBe(20);
  });

  it("draws a reproducible Zipf population with a heavy head", () => {
    const draws = (seed: number) => {
      const sample = zipfSampler(1_000, 1.1, seededRandom(seed));
      return Array.from({ length: 20_000 }, () => sample());
    };
    const first = draws(7);
    expect(draws(7)).toEqual(first);
    expect(first.every((rank) => rank >= 0 && rank < 1_000)).toBe(true);
    const counts = new Map<number, number>();
    for (const rank of first) counts.set(rank, (counts.get(rank) ?? 0) + 1);
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    expect(top).toBe(0);
    // The ten most active members (1%) carry far more than 1% of the activity.
    const head = first.filter((rank) => rank < 10).length / first.length;
    expect(head).toBeGreaterThan(0.3);
  });

  it("schedules no arrival at a zero rate and stops when told", () => {
    vi.useFakeTimers();
    try {
      let zero = 0;
      scheduleArrivals(
        0,
        () => 0.5,
        () => zero++,
        () => true,
      );
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(1_000);
      expect(zero).toBe(0);

      let fired = 0;
      let active = true;
      const stop = scheduleArrivals(
        100,
        () => 0.5,
        () => fired++,
        () => active,
      );
      vi.advanceTimersByTime(1_000);
      expect(fired).toBeGreaterThan(50);
      active = false;
      vi.advanceTimersByTime(1_000);
      const settled = fired;
      vi.advanceTimersByTime(1_000);
      expect(fired).toBe(settled);
      stop();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("spaces Poisson arrivals around the mean gap", () => {
    const random = seededRandom(3);
    const gaps = Array.from({ length: 10_000 }, () => poissonGapMs(4, random));
    const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length;
    expect(mean).toBeGreaterThan(225);
    expect(mean).toBeLessThan(275);
    expect(poissonGapMs(0, random)).toBe(Number.POSITIVE_INFINITY);
  });
});

describe("the loopback Engine API proxy", () => {
  it("keeps the shipped policy and moves only its bind to 127.0.0.1", async () => {
    const shipped = await readFile(ENGINE_PROXY_CONFIG, "utf8");
    const config = loopbackEngineProxyConfig(shipped, 41234);
    expect(config).toContain("  bind 127.0.0.1:41234\n");
    expect(config).not.toMatch(/^\s*bind :2375$/m);
    // Every other line is the shipped policy's.
    expect(config.split("\n").filter((line) => !line.includes("bind "))).toEqual(
      shipped.split("\n").filter((line) => !line.includes("bind ")),
    );
    expect(() => loopbackEngineProxyConfig("frontend x\n  bind :8080\n", 1)).toThrow(/bind :2375/);
    expect(() => loopbackEngineProxyConfig("frontend x\n  bind :2375\n  bind :9999\n", 1)).toThrow(
      /exactly once/,
    );
  });

  it("finds a free loopback port", async () => {
    const port = await freeLoopbackPort();
    expect(port).toBeGreaterThan(0);
    expect(port).toBeLessThan(65_536);
  });
});

describe("statistics", () => {
  it("uses nearest-rank percentiles and subtracts arms percentile by percentile", () => {
    const values = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(values, 50)).toBe(50);
    expect(percentile(values, 95)).toBe(95);
    expect(percentile(values, 99)).toBe(99);
    expect(percentile([], 95)).toBeNull();
    const isolated = summarize(values.map((v) => v + 3));
    const control = summarize(values);
    expect(added(isolated, control)).toEqual({ p50: 3, p95: 3, p99: 3 });
    expect(added(summarize([]), control)).toEqual({ p50: null, p95: null, p99: null });
  });
});

describe("profiles", () => {
  it("validates both profiles and runs only the ci shape directly", async () => {
    const { assertRunnable } = await import("../src/isolation-load/run.js");
    expect(defineProfile(ciProfile)).toEqual(ciProfile);
    expect(defineProfile(capacityProfile)).toEqual(capacityProfile);
    expect(profileNamed("capacity")).toBe(capacityProfile);
    expect(() => profileNamed("full")).toThrow(/Unknown profile "full"/);
    expect(profileNamed("ci")).toBe(ciProfile);
    expect(() => profileNamed("nope")).toThrow(/Unknown profile "nope"/);
    expect(ciProfile).toMatchObject({
      replicas: [2],
      deployments: [{ orgs: [{ members: 1_000, heavyPrincipals: 1 }] }],
      durationMs: 300_000,
      budgets: D3_BUDGETS,
    });
    expect(capacityProfile).toMatchObject({
      replicas: [1],
      ramp: {
        startMembers: 500,
        growth: 1.25,
        steadyMs: 300_000,
        burstMs: 60_000,
        mixes: ["reference", "model-heavy", "channel-heavy", "connector-heavy"],
      },
    });
    expect(() => assertRunnable(ciProfile)).not.toThrow();
    expect(() => assertRunnable(capacityProfile)).toThrow(/is a ramp: run it with runCapacity/);
  });

  it("refuses to run a ramp profile as a single run before probing anything", async () => {
    const { runIsolationLoad } = await import("../src/isolation-load/run.js");
    await expect(
      runIsolationLoad({ profile: capacityProfile, outDir: "/nonexistent" }),
    ).rejects.toThrow(/is a ramp: run it with runCapacity/);
  });

  it("refuses a malformed profile", () => {
    expect(() => defineProfile({ ...ciProfile, replicas: [] })).toThrow();
    expect(() => defineProfile({ ...ciProfile, durationMs: 10 })).toThrow();
  });

  it("enables spans only by request", async () => {
    const { parseCli } = await import("../src/isolation-load/cli.js");
    expect(parseCli(["--diagnostics"])).not.toHaveProperty("spans");
    expect(parseCli(["--spans"])).toMatchObject({ spans: true, diagnostics: true });
    expect(() => parseCli(["--profile", "capacity", "--spans"])).toThrow(/needs the ci profile/);
  });

  it("parses durations and the command line", async () => {
    const { parseCli } = await import("../src/isolation-load/cli.js");
    expect(parseDuration("60s")).toBe(60_000);
    expect(parseDuration("90")).toBe(90_000);
    expect(parseDuration("5m")).toBe(300_000);
    expect(parseDuration("1500ms")).toBe(1_500);
    expect(() => parseDuration("soon")).toThrow(/Invalid duration/);
    expect(
      parseCli(["--", "--profile", "ci", "--duration", "60s", "--out", "x", "--control-only"]),
    ).toEqual({
      profile: ciProfile,
      durationMs: 60_000,
      out: "x",
      controlOnly: true,
      splitHeavyUpstream: false,
    });
    expect(parseCli(["--capacity", '{"preset":"large","callsPerLane":16}'])).toMatchObject({
      capacity: { preset: "large", callsPerLane: 16 },
    });
    expect(() => parseCli(["--capacity", "large"])).toThrow(/JSON object/);
    expect(() => parseCli(["--capacity", "[1]"])).toThrow(/JSON object/);
    expect(parseCli(["--split-heavy-upstream"])).toMatchObject({ splitHeavyUpstream: true });
    expect(parseCli([])).toMatchObject({ splitHeavyUpstream: false });
    expect(parseCli(["--help"])).toBeUndefined();
    expect(() => parseCli(["--cold-bursts", "0"])).toThrow(/positive integer/);
    expect(() => parseCli(["--profile", "huge"])).toThrow(/Unknown profile/);
  });
});

describe("isolation profile probe", () => {
  it("names why it skips", async () => {
    expect(await probeIsolationProfile({}, "darwin")).toEqual({
      ok: false,
      reason: "isolated sandboxes need Linux (this host is darwin)",
    });
    const unset = await probeIsolationProfile({}, "linux");
    expect(unset.ok).toBe(false);
    expect(!unset.ok && unset.reason).toMatch(
      /not configured \(set CAPYBARA_ISOLATION_LOAD_ENGINE_SOCKET, CAPYBARA_ISOLATION_LOAD_IMAGE, CAPYBARA_ISOLATION_LOAD_STATE_DIRECTORY\)/,
    );
    const badImage = await probeIsolationProfile(
      {
        CAPYBARA_ISOLATION_LOAD_ENGINE_SOCKET: "/run/engine.sock",
        CAPYBARA_ISOLATION_LOAD_IMAGE: "latest",
        CAPYBARA_ISOLATION_LOAD_STATE_DIRECTORY: "/srv/state",
      },
      "linux",
    );
    expect(!badImage.ok && badImage.reason).toMatch(/must be a local image ID/);
  });
});

/** A synthetic sample; the defaults describe a successful warm member connector call. */
function sample(fields: Partial<Sample>): Sample {
  return {
    arm: "control",
    phase: "steady-a",
    workload: "connector",
    principal: "member",
    member: 0,
    replica: 0,
    kind: "warm",
    issuedAt: 1_000,
    endedAt: 1_010,
    latencyMs: 10,
    ok: true,
    dispatchMs: 0.2,
    ...fields,
  };
}

const MONITOR: MonitorResult = {
  kernel: { cpuCores: 0.5, rssPeakBytes: 1, rssMeanBytes: 1 },
  postgres: { peakBackends: 3, meanBackends: 2, peakByLogin: { capybara_runtime: 3 } },
  host: [],
};

const plugin = "isolation-load-connector";
const labels = (extra: Record<string, string> = {}) => ({
  plugin,
  revision: "aaaaaaaaaaaa",
  lane_class: "standard",
  mode: "org",
  role: "api",
  org: "other",
  ...extra,
});
const histogramPoint = (name: string, counts: number[], sum: number): MetricPoint => ({
  name,
  attributes: labels(name.endsWith("call_overhead_seconds") ? { temperature: "warm" } : {}),
  value: {
    count: counts.reduce((a, b) => a + b, 0),
    sum,
    boundaries: [0.001, 0.01, 0.1],
    counts,
  },
});
/** Cumulative metrics at one moment: `n` scales the counters and histograms. */
function snapshot(at: number, n: number, busy: number): HostSnapshot {
  return {
    at,
    points: [
      histogramPoint("capybara.isolation.queue_seconds", [n * 8, n * 2, 0, 0], n * 0.02),
      histogramPoint("capybara.isolation.call_overhead_seconds", [n * 10, 0, 0, 0], n * 0.005),
      histogramPoint("capybara.isolation.lane_start_seconds", [0, 0, n, 0], n * 0.05),
      {
        name: "capybara.isolation.lane_starts",
        attributes: labels({ reason: "demand" }),
        value: n,
      },
      { name: "capybara.isolation.cold_wait", attributes: labels(), value: n },
      { name: "capybara.isolation.principal_deferrals", attributes: labels(), value: n * 2 },
      {
        name: "capybara.isolation.rejections",
        attributes: labels({ reason: "preflight_limit" }),
        value: n * 3,
      },
      { name: "capybara.isolation.lanes", attributes: labels({ state: "busy" }), value: busy },
      { name: "capybara.isolation.lanes", attributes: labels({ state: "warm" }), value: 1 },
      { name: "capybara.isolation.lane_utilization", attributes: labels(), value: busy / 4 },
    ],
  };
}

function arm(kind: "control" | "isolated", extra: number, failures = 0) {
  const samples: Sample[] = [];
  for (let i = 0; i < 100; i++) {
    const phase = i % 2 === 0 ? "steady-a" : "steady-b";
    samples.push(sample({ arm: kind, phase, latencyMs: 10 + i / 10 + extra }));
    samples.push(
      sample({
        arm: kind,
        workload: "model",
        phase,
        latencyMs: 2_000 + extra,
        firstDeltaMs: 50 + extra,
        deltas: 40,
      }),
    );
    samples.push(sample({ arm: kind, kind: "cold", latencyMs: 12 + extra * 2 }));
    samples.push(
      sample({
        arm: kind,
        phase,
        workload: "channel",
        channelUpdates: 2,
        channelDueAt: phase === "steady-a" ? 1000 : 6000,
        issuedAt: phase === "steady-a" ? 1000 : 6000,
        replicaAcceptedAt: phase === "steady-a" ? 1000 : 6000,
        replicaCompletedAt: phase === "steady-a" ? 1010 : 6010,
        latencyMs: 8 + extra,
      }),
    );
  }
  for (let i = 0; i < failures; i++) {
    samples.push(sample({ arm: kind, ok: false, reason: "overloaded", phase: "steady-b" }));
  }
  samples.push(sample({ arm: kind, phase: "warmup", latencyMs: 9_999 }));
  const driven: DriverResult = {
    samples,
    fences: [],
    window: { start: 0, end: 10_000 },
    channelPlans: [
      { phase: "steady-a", start: 0, end: 5000, rate: 10, scheduled: 50, digest: "a" },
      { phase: "steady-b", start: 5000, end: 10000, rate: 10, scheduled: 50, digest: "b" },
    ],
    offered: {
      modelStreams: 20,
      toolInvocationsPerSecond: 4,
      inboundEventsPerSecond: 2,
      heavyConcurrency: 8,
    },
  };
  return armReport(kind, 2, driven, samples, MONITOR);
}

// Route the driver's promise timers through the same virtual clock as its arrival timers.
vi.mock(import("node:timers/promises"), async (original) => {
  const timers = await original();
  return {
    ...timers,
    setTimeout: ((ms, value, options) =>
      vi.isFakeTimers()
        ? new Promise<unknown>((resolve) => setTimeout(() => resolve(value), ms))
        : timers.setTimeout(ms, value, options)) as typeof timers.setTimeout,
  };
});

describe("channel window evidence", () => {
  function evidence(mode: "healthy" | "empty" | "growing" | "drain" | "crossing" | "across") {
    const measure = (kind: "control" | "isolated") => {
      const samples: Sample[] = [];
      for (const phase of ["steady-a", "steady-b"] as const) {
        const start = phase === "steady-a" ? 0 : 5000;
        for (const offset of [100, 1000, 3000, 4000]) {
          const issuedAt = start + offset;
          const burst = phase === "steady-b" && kind === "isolated";
          if (burst && mode === "empty") continue;
          const delayed =
            (kind === "isolated" && mode === "across" && offset === 4000) ||
            (burst &&
              (mode === "drain" ||
                (mode === "growing" && [1000, 4000].includes(offset)) ||
                (mode === "crossing" && offset === 4000)));
          const endedAt = delayed ? 11000 : issuedAt + 10;
          samples.push(
            sample({
              arm: kind,
              phase,
              workload: "channel",
              channelUpdates: 2,
              channelDueAt: issuedAt,
              issuedAt,
              endedAt,
              replicaAcceptedAt: issuedAt,
              replicaCompletedAt: endedAt,
            }),
          );
        }
      }
      const driven: DriverResult = {
        samples,
        fences: [],
        window: { start: 0, end: 10000 },
        heavyStartedAt: 5000,
        channelPlans: [
          { phase: "steady-a", start: 0, end: 5000, rate: 0.8, scheduled: 4, digest: "a" },
          { phase: "steady-b", start: 5000, end: 10000, rate: 0.8, scheduled: 4, digest: "b" },
        ],
        offered: { ...steadyLoad(100), heavyConcurrency: 0 },
      };
      return armReport(kind, 2, driven, samples, MONITOR);
    };
    return {
      profile: "capacity",
      status: "completed",
      isolation: { available: true },
      load: { channel: ciProfile.load.channel, offered: { ...steadyLoad(100), modelStreams: 0 } },
      arms: { control: measure("control"), isolated: measure("isolated") },
    } as IsolationLoadReport;
  }
  function trace(
    steady: number[],
    burst: number[],
    delay: (at: number) => number,
    lag: (at: number) => number = () => 0,
    affected: "control" | "isolated" = "isolated",
  ) {
    const report = evidence("healthy");
    for (const kind of ["control", "isolated"] as const) {
      const samples = [...steady, ...burst.map((at) => at + 5000)].map((due) => {
        const at = due + (kind === affected ? lag(due) : 0);
        const end = at + (kind === affected ? delay(due) : 10);
        return sample({
          arm: kind,
          workload: "channel",
          channelUpdates: 2,
          phase: due < 5000 ? "steady-a" : "steady-b",
          channelDueAt: due,
          issuedAt: at,
          endedAt: end,
          replicaAcceptedAt: at,
          replicaCompletedAt: end,
        });
      });
      report.arms[kind] = armReport(
        kind,
        2,
        {
          samples,
          fences: [],
          window: { start: 0, end: 10000 },
          offered: { ...steadyLoad(100), heavyConcurrency: 0 },
          channelPlans: [
            {
              phase: "steady-a",
              start: 0,
              end: 5000,
              rate: steady.length / 5,
              scheduled: steady.length,
              digest: "a",
            },
            {
              phase: "steady-b",
              start: 5000,
              end: 10000,
              rate: burst.length / 5,
              scheduled: burst.length,
              digest: "b",
            },
          ],
        },
        samples,
        MONITOR,
      );
    }
    return report;
  }
  it("does not mistake independent 10 ms boundary calls for persistent backlog", () => {
    expect(brokenReason(trace([100, 2495, 4995, 4997], [100], () => 10))).toBeUndefined();
  });
  it("allows a higher burst rate at unchanged service time", () => {
    expect(brokenReason(trace([100, 4995], [100, 200, 4995, 4997], () => 10))).toBeUndefined();
  });
  it.each(["control", "isolated"] as const)("rejects 0/0/100 late drain on %s", (kind) => {
    const report = trace(
      [100],
      [100, ...Array.from({ length: 100 }, (_, i) => 2510 + 24 * i)],
      (at) => (at > 7500 ? 11000 - at : 10),
      () => 0,
      kind,
    );
    const pressure = report.arms[kind]?.channel.windows[1]?.pressure;
    expect(pressure?.drainMs).toBe(1000);
    expect(pressure?.checkpoints.at(-1)).toMatchObject({
      offered: 101,
      completed: 1,
      deficit: 100,
      oldestMs: 2490,
    });
    expect(report.arms[kind]?.channel.windows[1]?.backlog).toEqual([0, 0, 100]);
    expect(brokenReason(report)).toMatch(/backlog/);
  });
  it("catches a queue formed after the last interior checkpoint", () => {
    const report = trace([100], [100, 4990, 4995], (at) => (at > 9900 ? 2000 : 10));
    expect(report.arms.isolated?.channel.windows[1]?.pressure.slowCrossings).toBe(2);
    expect(brokenReason(report)).toMatch(/backlog/);
  });
  it("rejects incomplete due-time coverage", () => {
    const report = trace(
      [100, 200],
      [300],
      () => 10,
      () => -1,
    );
    expect(brokenReason(report)).toMatch(/driver-saturated/);
  });
  it("rejects all-issued catch-up even when the gateway finishes each delivery quickly", () => {
    const report = trace(
      [100, 200, 300],
      [100],
      () => 10,
      (at) => Math.max(0, 400 - at),
    );
    expect(brokenReason(report)).toMatch(/driver-saturated.*isolated/);
  });
  it("rejects a single long driver stall below the p99 rank", () => {
    const report = trace(
      [100, ...Array.from({ length: 101 }, (_, i) => 500 + 30 * i)],
      [100],
      () => 10,
      (at) => (at === 100 ? 150 : 0),
    );
    expect(brokenReason(report)).toMatch(/driver-saturated/);
  });
  it.each([400, 1100])(
    "stops the replay on a late wake at %i ms without flushing the queue",
    (at) => {
      vi.useFakeTimers();
      try {
        let clock = 0;
        const send = vi.fn();
        const plan: ChannelPlan = {
          phase: "steady-a",
          start: 0,
          end: 1000,
          scheduled: 3,
          digest: "a",
          rate: 3,
        };
        const offers = [100, 200, 300].map((offset) => ({
          offset,
          member: 0,
          replica: 0,
          key: String(offset),
          chatId: "chat",
        }));
        const stop = replayChannel(
          { rate: 3, digest: "a", offers },
          plan,
          () => clock,
          () => true,
          send,
        );
        clock = at;
        vi.advanceTimersByTime(1100);
        expect(send).not.toHaveBeenCalled();
        expect(plan).toMatchObject({ largestDueBatch: 3, stoppedLagMs: at - 100 });
        stop();
      } finally {
        vi.useRealTimers();
      }
    },
  );
  it("rejects repeat driver delays below the single-stall cutoff", () => {
    expect(
      brokenReason(
        trace(
          [100, 200],
          [300],
          () => 10,
          () => 60,
        ),
      ),
    ).toMatch(/driver-saturated/);
  });
  it("accepts ordinary timer jitter", () => {
    expect(
      brokenReason(
        trace(
          [100, 200],
          [300],
          () => 10,
          () => 2,
        ),
      ),
    ).toBeUndefined();
  });
  it("rejects an offer delayed across the deadline", () => {
    expect(
      brokenReason(
        trace(
          [100, 4950],
          [300],
          () => 10,
          (at) => (at === 4950 ? 150 : 0),
        ),
      ),
    ).toMatch(/driver-saturated/);
  });
  type WindowIssue = "saturated" | "control" | "isolated";
  function rampWindow(issue?: WindowIssue, metrics?: ReturnType<typeof hostMetricsReport>) {
    const measure = (kind: "control" | "isolated") => {
      const samples = [
        sample({ arm: kind }),
        sample({ arm: kind, kind: "cold" }),
        sample({
          arm: kind,
          workload: "model",
          kind: issue === kind ? "fenced" : "warm",
          firstDeltaMs: issue === "saturated" && kind === "control" ? 250 : 50,
          latencyMs: 2000,
          deltas: 40,
        }),
      ];
      return armReport(
        kind,
        1,
        {
          samples,
          fences: [],
          window: { start: 0, end: 5000 },
          offered: { ...steadyLoad(100), heavyConcurrency: 0 },
        },
        samples,
        MONITOR,
      );
    };
    const control = measure("control");
    const isolated = measure("isolated");
    const host =
      metrics ?? hostMetricsReport([snapshot(0, 0, 1), snapshot(1, 1, 1)], { start: 0, end: 1 });
    if (!host) throw new Error("Missing host metrics");
    host.coldWait.ratio = 0;
    host.rejections.total = 0;
    isolated.host = host;
    return evaluateBudgets({
      profile: "capacity",
      budgets: capacityProfile.budgets,
      tokensPerSecond: 20,
      control,
      isolated,
      overhead: overheadOf(isolated, control),
      revocation: { status: "skipped", reason: "ramp" },
    });
  }
  it.each([
    ["burst", "saturated"],
    ["steady", "saturated"],
    ["burst", "control"],
    ["steady", "control"],
    ["burst", "isolated"],
    ["steady", "isolated"],
  ] as const)(
    "stops before bisection with unusable %s model evidence (%s), zero failures and isolated backlog",
    async (phase, issue) => {
      const { runCapacity } = await import("../src/isolation-load/capacity.js");
      const outDir = await mkdtemp(join(tmpdir(), "channel-control-"));
      const visited: number[] = [];
      try {
        const result = runCapacity({
          profile: capacityProfile,
          outDir,
          skipRevocation: true,
          mixes: ["channel-heavy"],
          skipFairness: true,
          ramp: { startMembers: 100, growth: 2, maxSteps: 5, bisect: true },
          runner: async ({ step }) => {
            if (!step) throw new Error("Expected ramp");
            visited.push(step.members);
            const knee = step.members === 200;
            const report = evidence(knee ? "growing" : "healthy");
            const { control, isolated } = report.arms;
            if (!control || !isolated || !report.load) throw new Error("Missing arms");
            report.load.offered.modelStreams = step.schedule.offered.modelStreams;
            for (const side of [control, isolated]) {
              const model = arm(side.kind, 0);
              side.workloads.model = model.workloads.model;
              side.model = model.model;
              expect(side.samples.failed).toBe(0);
            }
            report.budgets = rampWindow();
            report.windows = {
              steady: rampWindow(knee && phase === "steady" ? issue : undefined),
              burst: rampWindow(knee && phase === "burst" ? issue : undefined),
            };
            if (knee) {
              const models = report.windows[phase].filter((b) => b.id.startsWith("model-"));
              expect(
                report.budgets.filter((b) => b.id.startsWith("model-")).map((b) => b.status),
              ).toEqual(["PASS", "PASS"]);
              if (issue === "saturated")
                expect(models[0]).toMatchObject({
                  status: "invalid: host/harness saturated",
                  note: expect.stringMatching(/250.00 ms.*200.00 ms/),
                });
              else
                expect(models.map((b) => [b.status, b.value])).toEqual([
                  ["MISS", null],
                  ["MISS", null],
                ]);
              expect(isolated.channel.windows[1]?.pressure.persistent).toBe(true);
            }
            const broken = brokenReason(report);
            return { report, ...(broken && { broken }) };
          },
        });
        await expect(result).rejects.toThrow(
          new RegExp(
            `no usable data: .*${phase}.*${issue === "saturated" ? "invalid: host/harness saturated" : "model-first-delta"}`,
          ),
        );
        expect(visited).toEqual([100, 200]);
      } finally {
        await rm(outDir, { recursive: true, force: true });
      }
    },
  );
  it.each([
    [2, 1],
    [1, 2],
    [3, 2],
    [2, 2],
    [1, 1],
  ] as const)(
    "uses only burst lane starts (%i cumulative starts, %i observations)",
    async (starts, observations) => {
      const { judgeWindow } = await import("../src/isolation-load/run.js");
      const start = snapshot(0, 0, 1);
      const shared = snapshot(100, 1, 1);
      const end = snapshot(200, 2, 1);
      for (const point of end.points) if (point.name.endsWith(".lane_starts")) point.value = starts;
      for (const point of [shared, end]) {
        const slow = point === shared ? 0 : observations - 1;
        point.points = point.points.filter((p) => !p.name.endsWith(".lane_start_seconds"));
        point.points.push(
          histogramPoint(
            "capybara.isolation.lane_start_seconds",
            [1, 0, slow, 0],
            0.001 + 0.09 * slow,
          ),
        );
      }
      // No periodic tick lands on the transition. Both windows need the explicit read.
      const history = [start, snapshot(90, 0, 1), snapshot(110, 1, 1), end];
      const steady = hostMetricsReport(
        history,
        { start: 0, end: 100 },
        { start: start.points, end: shared.points },
      );
      const burst = hostMetricsReport(
        history,
        { start: 100, end: 200 },
        { start: shared.points, end: end.points },
      );
      if (!steady || !burst) throw new Error("Missing host");
      const judge = (host: typeof burst) =>
        judgeWindow(rampWindow(undefined, host), {
          cold: 100,
          minimum: 100,
          laneStarts: host.laneStarts.total,
          laneObservations: host.laneStarts.seconds.count,
        });
      const report = evidence("growing");
      report.windows = { steady: judge(steady), burst: judge(burst) };
      if (starts !== observations)
        expect(brokenReason(report)).toMatch(/burst.*lane-start-p95.*mismatch/);
      else {
        expect(brokenReason(report)).toMatch(/^channel backlog persists in the isolated arm/);
        expect(report.windows.burst.find((b) => b.id === "lane-start-p95")).toMatchObject({
          status: "PASS",
          value: starts === 1 ? null : 100,
        });
      }
      expect(steady.laneStarts.seconds.p95).toBe(1);
      expect(burst.laneStarts.total).toBe(starts - 1);
      expect(burst.laneStarts.seconds.count).toBe(observations - 1);
      expect(hostMetricsReport(history, { start: 100, end: 200 })?.laneStarts.total).toBe(starts);
    },
  );
  it("passes a reference ramp at 20 members with warm and model traffic only in burst", async () => {
    const { runCapacity } = await import("../src/isolation-load/capacity.js");
    const outDir = await mkdtemp(join(tmpdir(), "channel-small-"));
    try {
      const result = await runCapacity({
        profile: capacityProfile,
        outDir,
        skipRevocation: true,
        mixes: ["reference"],
        skipFairness: true,
        ramp: { startMembers: 20, growth: 2, maxSteps: 1, bisect: false },
        runner: async ({ step }) => {
          if (!step?.schedule.burst) throw new Error("Missing burst");
          const report = evidence("healthy");
          if (!report.load) throw new Error("Missing load");
          Object.assign(report.load.offered, step.schedule.offered);
          report.load.burstOffered = step.schedule.burst.offered;
          expect(report.load.offered).toMatchObject({
            modelStreams: 0,
            toolInvocationsPerSecond: 0,
          });
          expect(report.load.burstOffered.modelStreams).toBe(1);
          for (const side of Object.values(report.arms)) {
            if (!side) throw new Error("Missing arm");
            const model = arm(side.kind, 0);
            side.model = model.model;
            side.workloads.model = model.workloads.model;
          }
          report.windows = {
            steady: rampWindow().map((b) =>
              /^(warm|model)-/.test(b.id) ? { ...b, value: null, status: "MISS" as const } : b,
            ),
            burst: rampWindow(),
          };
          const broken = brokenReason(report);
          return { report, ...(broken && { broken }) };
        },
      });
      expect(result.mixes[0]?.steps[0]).toMatchObject({ members: 20, pass: true, misses: [] });
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });
  it("distinguishes invalid step budgets from intentionally skipped non-step checks", async () => {
    const { judgeWindow } = await import("../src/isolation-load/run.js");
    const report = evidence("growing");
    const budgets = judgeWindow(
      rampWindow().map((b) =>
        b.id.startsWith("lane-start-") ? { ...b, value: null, status: "MISS" as const } : b,
      ),
      { cold: 1, minimum: 100, laneStarts: 0, laneObservations: 0 },
    );
    report.windows = { steady: budgets, burst: rampWindow() };
    expect(brokenReason(report)).toMatch(/^channel backlog persists in the isolated arm/);
    const throughput = budgets.find((b) => b.id === "model-throughput");
    if (!throughput) throw new Error("Missing throughput");
    if (!report.load) throw new Error("Missing load");
    report.load.offered.modelStreams = 1;
    throughput.status = "invalid: boundary sensitive";
    expect(brokenReason(report)).toMatch(/steady.*model-throughput.*invalid: boundary sensitive/);
  });
  it.each([
    "warm-p95",
    "warm-p99",
    "cold-p95",
    "cold-p99",
    "rejections",
    "cold-wait",
    "lane-start-p95",
    "lane-start-p99",
    "model-first-delta",
    "model-throughput",
  ])("rejects missing or nonfinite %s before isolated overload", (id) => {
    const report = evidence("growing");
    if (!report.load) throw new Error("Missing load");
    report.load.offered.modelStreams = 2;
    report.load.cold = capacityProfile.load.cold;
    const budgets = rampWindow();
    const row = budgets.find((b) => b.id === id);
    if (!row) throw new Error("Missing fixture row");
    report.windows = { steady: rampWindow(), burst: budgets.filter((b) => b !== row) };
    const reason = new RegExp(`burst.*${id}`);
    expect(brokenReason(report)).toMatch(reason);
    report.windows.burst = budgets;
    row.status = "MISS";
    for (const value of [null, Number.NaN, Number.POSITIVE_INFINITY]) {
      row.value = value;
      expect(brokenReason(report)).toMatch(reason);
    }
  });
  it("checks a positive burst even when steady offers no streams", () => {
    const report = evidence("growing");
    if (!report.load) throw new Error("Missing load");
    report.load.burstOffered = { ...report.load.offered, modelStreams: 1 };
    report.windows = { steady: rampWindow("control"), burst: rampWindow("control") };
    expect(brokenReason(report)).toMatch(/burst.*model-first-delta/);
  });
  it("checks the other window and control failures before reporting isolated backlog", () => {
    const report = evidence("healthy");
    const { control, isolated } = report.arms;
    if (!control || !isolated) throw new Error("Missing arm");
    const [steady, burst] = isolated.channel.windows;
    if (!steady || !burst) throw new Error("Missing window");
    steady.pressure.persistent = true;
    burst.completed = 0;
    expect(brokenReason(report)).toMatch(/delivery evidence missing.*steady-b/);
    burst.completed = 4;
    const first = control.channel.windows[0];
    if (!first) throw new Error("Missing control window");
    first.completed--;
    first.eventual--;
    first.failed++;
    first.updates -= 2;
    control.workloads.channel.failures++;
    control.channel.callbacks--;
    control.channel.sends--;
    control.channel.updates -= 2;
    expect(brokenReason(report)).toMatch(/control arm failed/);
  });
  it("preserves first channel dispatch per replica separately from kernel lane start", () => {
    const samples = [
      sample({ workload: "channel", phase: "warmup", issuedAt: 200, replica: 0, dispatchMs: 22 }),
      sample({
        workload: "channel",
        phase: "warmup",
        issuedAt: 100,
        replica: 0,
        dispatchMs: 2650,
        latencyMs: 2840,
      }),
    ];
    const driven: DriverResult = {
      samples,
      window: { start: 4000, end: 9000 },
      fences: [],
      offered: { ...steadyLoad(100), heavyConcurrency: 0 },
    };
    const points = ["isolation-load-channel", "isolation-load-model", "isolation-load-channel"].map(
      (plugin, index) => ({
        name: "capybara.isolation.lane_start_seconds",
        attributes: {
          plugin,
          "harness.replica": "0",
          reason: index === 2 ? "registration" : "demand",
        },
        value: { count: 1, sum: index ? 10 : 2.1, boundaries: [], counts: [1] },
      }),
    );
    const isolated = armReport("isolated", 2, driven, samples, {
      ...MONITOR,
      host: [{ at: 3000, points }],
    });
    expect(isolated.channelColdStarts).toMatchObject([
      { replica: 0, source: "warmup", dispatchMs: 2650, deliveryMs: 2840, laneStartMs: 2100 },
      { replica: 1, dispatchMs: null, laneStartMs: null },
    ]);
    driven.channelProbes = [{ replica: 0, dispatchMs: 89, deliveryMs: 94 }];
    expect(armReport("control", 1, driven, samples, MONITOR).channelColdStarts).toMatchObject([
      { replica: 0, source: "beforeDrive", dispatchMs: 89, deliveryMs: 94, laneStartMs: null },
    ]);
  });
  it("rejects an empty channel burst despite a healthy steady phase", () => {
    expect(brokenReason(evidence("empty"))).toMatch(/channel.*steady-b/);
  });
  it("refuses positive channel load without the delivery contract", () => {
    const report = evidence("healthy");
    if (!report.load) throw new Error("Expected a load description");
    delete report.load.channel;
    expect(brokenReason(report)).toBe("channel configuration missing");
  });
  it("fails before classifying overload if an arm has no channel evidence", () => {
    const report = evidence("healthy");
    const isolated = report.arms.isolated;
    if (!isolated) throw new Error("Expected the isolated arm");
    isolated.workloads.channel.calls = 0;
    isolated.channel = { windows: [], callbacks: 0, sends: 0, updates: 0 };
    expect(brokenReason(report)).toMatch(/^channel delivery evidence missing/);
  });
  it("refuses a mismatched channel schedule even with identical counts", () => {
    const report = evidence("healthy");
    const burst = report.arms.isolated?.channel.windows[1];
    if (!burst) throw new Error("Expected the burst");
    burst.digest = "different";
    expect(brokenReason(report)).toMatch(/channel schedule mismatch/);
  });
  it("rejects growing channel backlog even when drain eventually succeeds", () => {
    expect(brokenReason(evidence("growing"))).toMatch(/backlog/);
  });
  it("includes old carry-in without crediting it as a burst completion", () => {
    const report = evidence("across");
    expect(report.arms.isolated?.channel.windows[1]?.pressure).toMatchObject({
      carryIn: 1,
      persistent: true,
    });
    expect(brokenReason(report)).toMatch(/backlog.*steady-b/);
  });
  it("does not credit a channel burst completed only in drain", () => {
    expect(brokenReason(evidence("drain"))).toMatch(/channel.*steady-b/);
  });
  it("allows ordinary boundary work but separates its eventual outcome", () => {
    const report = evidence("crossing");
    expect(brokenReason(report)).toBeUndefined();
    expect(report.arms.isolated?.channel).toMatchObject({
      callbacks: 7,
      sends: 7,
      updates: 14,
      windows: [{}, { issued: 4, completed: 3, eventual: 4, backlog: [0, 0, 1] }],
    });
  });
  it.each([
    [undefined, 7, 2, 1],
    ["reference", 10, 2, 1],
    ["model-heavy", 30, 2, 1],
    ["connector-heavy", 10, 6, 1],
    ["channel-heavy", 10, 2, 3],
  ] as const)(
    "drives the fairness workload for %s without changing plain comparison",
    async (fairnessMix, streams, tools, rate) => {
      vi.useFakeTimers();
      try {
        let models = 0;
        const arm = {
          kind: "control",
          replicas: [{}],
          async call(_replica: number, workload: string) {
            if (workload === "model") {
              models++;
              await new Promise((resolve) => setTimeout(resolve, 3000));
            }
            return { ok: true, answer: {}, latencyMs: 1 };
          },
        } as unknown as Arm;
        const fake = { url: "fake" };
        const infra = {
          processes: new AbortController(),
          upstream: { ready: {} },
          mcp: fake,
          channel: fake,
          model: fake,
        } as unknown as Parameters<typeof drive>[0]["infra"];
        const pending = drive({
          arm,
          infra,
          members: 500,
          heavyPrincipals: 0,
          seed: 1,
          profile: {
            ...ciProfile,
            warmupMs: 100,
            durationMs: 2000,
            load: { ...ciProfile.load, cold: { bursts: 0, burstSize: 1 } },
          },
          ...(fairnessMix && { fairnessMix }),
          onPhase: async () => {},
        });
        await vi.advanceTimersByTimeAsync(3500);
        const result = await pending;
        expect(models).toBe(streams);
        expect(result.offered).toMatchObject({
          modelStreams: streams,
          toolInvocationsPerSecond: tools,
          inboundEventsPerSecond: rate,
        });
        expect(result.channelPlans?.map((plan) => plan.rate)).toEqual([rate, rate, rate]);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([
    ["stops once enough", true, 1_000],
    ["stops at its maximum, partial", false, 2_000],
  ] as const)(
    "runs the traced sub-window before the untraced verdict windows (%s)",
    async (_name, enoughAfterFirstCheck, maxMs) => {
      vi.useFakeTimers();
      try {
        const events: string[] = [];
        const arm = {
          kind: "control",
          replicas: [{}],
          async trace(on: boolean) {
            events.push(`trace ${on}`);
          },
          async fenceGrant() {},
          async call(_replica: number, workload: string) {
            if (workload === "model") await new Promise((resolve) => setTimeout(resolve, 300));
            return { ok: true, answer: {}, latencyMs: 1 };
          },
        } as unknown as Arm;
        const fake = { url: "fake" };
        const infra = {
          processes: new AbortController(),
          upstream: { ready: {} },
          mcp: fake,
          channel: fake,
          model: fake,
        } as unknown as Parameters<typeof drive>[0]["infra"];
        let checks = 0;
        const pending = drive({
          arm,
          infra,
          members: 500,
          heavyPrincipals: 0,
          seed: 1,
          profile: {
            ...ciProfile,
            warmupMs: 100,
            durationMs: 2000,
            load: { ...ciProfile.load, cold: { bursts: 1, burstSize: 1 } },
          },
          tracedWindow: {
            maxMs,
            enough: () => enoughAfterFirstCheck && ++checks > 1,
          },
          onPhase: async (phase) => {
            events.push(`phase ${phase}`);
          },
        });
        await vi.advanceTimersByTimeAsync(6_000);
        const result = await pending;
        // tracing opens after the warm-up and closes before steady-a starts
        expect(events.slice(0, 4)).toEqual([
          "phase warmup",
          "trace true",
          "trace false",
          "phase steady-a",
        ]);
        expect(result.tracedWindow?.complete).toBe(enoughAfterFirstCheck);
        const traced = result.samples.filter((s) => s.traced);
        expect(traced.length).toBeGreaterThan(0);
        // the traced samples are in no verdict window: they belong to the warm-up phase
        expect(new Set(traced.map((s) => s.phase))).toEqual(new Set(["warmup"]));
        expect(result.samples.some((s) => s.phase === "steady-a" && s.traced)).toBe(false);
        // the sub-window ends only after its traced calls settled
        const end = result.tracedWindow?.end ?? 0;
        expect(traced.every((s) => s.endedAt <= end)).toBe(true);
        if (!enoughAfterFirstCheck)
          expect(end - (result.tracedWindow?.start ?? 0)).toBeGreaterThanOrEqual(maxMs);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("offers inbound channel events through the traced sub-window, the verdict windows' unchanged", async () => {
    vi.useFakeTimers();
    try {
      const run = async (tracedWindow: boolean) => {
        const events: string[] = [];
        const arm = {
          kind: "control",
          replicas: [{}],
          async trace(on: boolean) {
            events.push(`trace ${on}`);
          },
          async fenceGrant() {},
          async call(_replica: number, workload: string) {
            if (workload === "channel") events.push("channel");
            return { ok: true, answer: {}, latencyMs: 1 };
          },
        } as unknown as Arm;
        const fake = { url: "fake" };
        const infra = {
          processes: new AbortController(),
          upstream: { ready: {} },
          mcp: fake,
          channel: fake,
          model: fake,
        } as unknown as Parameters<typeof drive>[0]["infra"];
        const offered = {
          modelStreams: 0,
          toolInvocationsPerSecond: 0,
          inboundEventsPerSecond: 20,
        };
        const pending = drive({
          arm,
          infra,
          members: 100,
          heavyPrincipals: 0,
          seed: 1,
          profile: {
            ...ciProfile,
            warmupMs: 100,
            load: { ...ciProfile.load, cold: { bursts: 1, burstSize: 1 } },
          },
          schedule: { offered, steadyMs: 1000, burst: { offered, durationMs: 1000 } },
          ...(tracedWindow && { tracedWindow: { maxMs: 2_000, enough: () => false } }),
          onPhase: async () => {},
        });
        await vi.advanceTimersByTimeAsync(8_000);
        return { events, result: await pending };
      };
      const traced = await run(true);
      // the gateway stream is never idle through the sub-window: it carries the steady channel load
      const open = traced.events.indexOf("trace true");
      const close = traced.events.indexOf("trace false");
      expect(open).toBeGreaterThanOrEqual(0);
      expect(
        traced.events.slice(open, close).filter((e) => e === "channel").length,
      ).toBeGreaterThan(10);
      // the verdict windows' channel schedules do not depend on the sub-window
      const digests = (r: Awaited<ReturnType<typeof run>>) =>
        r.result.channelPlans
          ?.filter((p) => p.phase !== "warmup")
          .map((p) => [p.phase, p.digest, p.scheduled]);
      expect(digests(traced)).toEqual(digests(await run(false)));
    } finally {
      vi.useRealTimers();
    }
  });

  it("lowers the load to a burst below the steady offer (the 4.3b recovery)", async () => {
    vi.useFakeTimers();
    try {
      let models = 0;
      const concurrent: { at: number; models: number }[] = [];
      const arm = {
        kind: "control",
        replicas: [{}],
        async call(_replica: number, workload: string) {
          if (workload === "model") {
            models++;
            concurrent.push({ at: Date.now(), models });
            await new Promise((resolve) => setTimeout(resolve, 100));
            models--;
          }
          return { ok: true, answer: {}, latencyMs: 1 };
        },
      } as unknown as Arm;
      const fake = { url: "fake" };
      const infra = {
        processes: new AbortController(),
        upstream: { ready: {} },
        mcp: fake,
        channel: fake,
        model: fake,
      } as unknown as Parameters<typeof drive>[0]["infra"];
      let burstAt = 0;
      const pending = drive({
        arm,
        infra,
        members: 100,
        heavyPrincipals: 0,
        seed: 1,
        profile: {
          ...ciProfile,
          warmupMs: 100,
          load: { ...ciProfile.load, cold: { bursts: 0, burstSize: 1 } },
        },
        schedule: {
          offered: { modelStreams: 4, toolInvocationsPerSecond: 40, inboundEventsPerSecond: 0 },
          steadyMs: 2000,
          burst: {
            offered: { modelStreams: 2, toolInvocationsPerSecond: 10, inboundEventsPerSecond: 0 },
            durationMs: 2000,
          },
        },
        onPhase: async (phase) => {
          if (phase === "steady-b") burstAt = Date.now();
        },
      });
      await vi.advanceTimersByTimeAsync(5_000);
      const { samples } = await pending;
      const connector = (phase: string) =>
        samples.filter((s) => s.workload === "connector" && s.phase === phase).length;
      // about 80 calls in the 2 s at 40/s, about 20 at 10/s: the arrivals restarted lower
      expect(connector("steady-a")).toBeGreaterThan(50);
      expect(connector("steady-b")).toBeGreaterThan(5);
      expect(connector("steady-b")).toBeLessThan(40);
      // four streams before the switch, at most two once the running streams ended
      expect(Math.max(...concurrent.filter((c) => c.at < burstAt).map((c) => c.models))).toBe(4);
      const after = concurrent.filter((c) => c.at > burstAt + 150).map((c) => c.models);
      expect(after.length).toBeGreaterThan(0);
      expect(Math.max(...after)).toBeLessThanOrEqual(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("replays identical channel offers despite different model completion rates", async () => {
    vi.useFakeTimers();
    try {
      const run = async (duration: number) => {
        const offers: unknown[] = [];
        let models = 0;
        const arm = {
          kind: "control",
          replicas: [{}, {}],
          async call(replica: number, workload: string, input: unknown) {
            if (workload === "model") {
              models++;
              await new Promise((resolve) => setTimeout(resolve, duration));
            } else if (workload === "channel") offers.push({ replica, input });
            return { ok: true, answer: {}, latencyMs: duration };
          },
        } as unknown as Arm;
        const fake = { url: "fake" };
        const infra = {
          processes: new AbortController(),
          upstream: { ready: {} },
          mcp: fake,
          channel: fake,
          model: fake,
        } as unknown as Parameters<typeof drive>[0]["infra"];
        const offered = {
          modelStreams: 1,
          toolInvocationsPerSecond: 0,
          inboundEventsPerSecond: 20,
        };
        const result = drive({
          arm,
          infra,
          members: 100,
          heavyPrincipals: 0,
          seed: 1,
          profile: {
            ...ciProfile,
            warmupMs: 100,
            load: { ...ciProfile.load, cold: { bursts: 0, burstSize: 1 } },
          },
          schedule: { offered, steadyMs: 1000, burst: { offered, durationMs: 1000 } },
          onPhase: async () => {},
        });
        await vi.advanceTimersByTimeAsync(2500);
        const { samples, channelPlans } = await result;
        return {
          models,
          offsets: samples
            .filter((s) => s.workload === "channel")
            .map((s) =>
              Math.round(
                (s.channelDueAt ?? 0) -
                  (channelPlans?.find((p) => p.phase === s.phase)?.start ?? 0),
              ),
            ),
          offers,
          members: samples.filter((s) => s.workload === "channel").map((s) => [s.phase, s.member]),
        };
      };
      const fast = await run(10);
      const slow = await run(100);
      expect(fast.models).toBeGreaterThan(slow.models);
      expect(fast.offers.length).toBeGreaterThan(10);
      expect(fast.offers).toEqual(slow.offers);
      expect(fast.offsets).toEqual(slow.offsets);
      expect(fast.members).toEqual(slow.members);
    } finally {
      vi.useRealTimers();
    }
  });
  it("keeps missing channel telemetry distinct from recorded zero", () => {
    const snapshots = [0, 1].map((at) => ({
      at,
      points: [
        {
          name: "capybara.isolation.streams",
          attributes: { plugin: "isolation-load-model" },
          value: 1,
        },
      ],
    }));
    expect(hostMetricsReport(snapshots, { start: 0, end: 1 })?.channelStreams).toEqual({
      frames: null,
      peakOpen: null,
    });
    const recorded = [0, 1].map((at) => ({
      at,
      points: ["streams", "stream_frames"].map((name) => ({
        name: `capybara.isolation.${name}`,
        attributes: { plugin: "isolation-load-channel" },
        value: 0,
      })),
    }));
    expect(hostMetricsReport(recorded, { start: 0, end: 1 })?.channelStreams).toEqual({
      frames: 0,
      peakOpen: 0,
    });
  });
});

describe("admission diagnostics", () => {
  it("samples runner load at both ends of the heavy phase", () => {
    const finish = monitorRunnerCpu();
    const result = finish();
    expect(result.logicalCpus).toBeGreaterThan(0);
    expect(result.loadSamples).toBe(2);
    expect(finish()).toBe(result);
  });

  it("separates the five timed stages while keeping the attribution on the loaded replica", () => {
    const timing = invocationTiming(
      {
        laneId: "same-lane",
        queuedAt: 104,
        reservedAt: 108,
        sendingAt: 111,
        principalReserved: 8,
        laneReserved: 9,
        laneSlots: 16,
        readySlots: 32,
        configuredSlots: 128,
      },
      100,
      113,
      150,
      152,
    );
    expect(timing).toMatchObject({
      preflightMs: 4,
      fairQueueMs: 4,
      laneAdmissionMs: 3,
      requestTransportMs: 2,
      childMs: 37,
      responseTransportMs: 2,
    });
    const heavy = sample({ phase: "steady-b", principal: "heavy", timing });
    const member = sample({ phase: "steady-b", timing });
    const byReplica = summarizeAdmission([heavy, member, { ...member, replica: 1 }]);
    expect(byReplica).toHaveLength(1);
    expect(byReplica[0]).toMatchObject({
      replica: 0,
      heavyPrincipalReserved: 8,
      readySlots: { min: 32, max: 32 },
      configuredSlots: 128,
      member: { fairQueueMs: { p95: 4 }, childMs: { p95: 37 } },
    });
  });
});

describe("model provider delivery", () => {
  const delta = { type: "text_delta", text: "token" } as const;
  const terminal: ModelStreamEvent = {
    type: "message_complete",
    content: [
      {
        type: "text",
        text: "tokentoken",
        opaque: { provider: "isolation-load-model", model: "paced", data: 1 },
      },
    ],
    stopReason: "end_turn",
    usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
  };
  async function* events(...items: ModelStreamEvent[]) {
    yield* items;
  }
  it("timestamps first delivery and waits for verified EOF", async () => {
    let time = 2;
    async function* paced() {
      time = 4;
      yield delta;
      time = 12;
      yield delta;
      time = 18;
      yield terminal;
      time = 22;
    }
    expect(await measureModelStream(paced(), 2, () => time)).toEqual({
      startedAt: 1,
      firstDeltaAt: 4,
      finishedAt: 22,
      deltas: 2,
    });
  });
  it("rejects truncation, wrong counts, events after completion and late transport errors", async () => {
    async function* failed() {
      yield* events(delta, delta, terminal);
      throw new Error("lane lost");
    }
    for (const source of [
      events(delta, delta),
      events(delta, terminal),
      events(delta, delta, terminal, delta),
      failed(),
    ]) {
      await expect(measureModelStream(source, 2)).rejects.toThrow();
    }
  });
});

describe("smoke profile (correctness only)", () => {
  const refused = {
    status: "measured",
    latencyMs: 300,
    reason: "refused",
    waitedMs: 300,
    epoch: { before: "1", after: "2" },
  } as const;
  function smoke(
    overrides: Partial<IsolationLoadReport> = {},
    failures: { control?: number; isolated?: number } = {},
  ): IsolationLoadReport {
    return {
      harness: "isolation-load",
      version: 1,
      profile: "smoke",
      correctnessOnly: true,
      status: "completed",
      startedAt: "2026-12-18T00:00:00.000Z",
      finishedAt: "2026-12-18T00:05:00.000Z",
      host: { platform: "linux", arch: "x64", node: "v24", cpus: 4, memoryBytes: 2 ** 34 },
      isolation: { available: true, image: "sha256:test" },
      arms: {
        control: arm("control", 0, failures.control),
        isolated: arm("isolated", 1, failures.isolated),
      },
      revocation: refused,
      budgets: [],
      notes: [],
      ...overrides,
    };
  }

  it("is a short two-replica profile that judges correctness only", async () => {
    const { assertRunnable } = await import("../src/isolation-load/run.js");
    expect(profileNamed("smoke")).toBe(smokeProfile);
    expect(defineProfile(smokeProfile)).toEqual(smokeProfile);
    expect(smokeProfile).toMatchObject({
      correctnessOnly: true,
      replicas: [2],
      deployments: [{ orgs: [{ members: 1_000, heavyPrincipals: 1 }] }],
      durationMs: 60_000,
    });
    expect(smokeProfile.durationMs).toBeLessThan(ciProfile.durationMs);
    expect(ciProfile.correctnessOnly).toBeUndefined();
    expect(() => assertRunnable(smokeProfile)).not.toThrow();
  });

  it("passes a clean run with both arms and a refused sibling", () => {
    expect(brokenReason(smoke())).toBeUndefined();
  });

  it.each(["control", "isolated"] as const)("fails on any failed call in the %s arm", (kind) => {
    expect(brokenReason(smoke({}, { [kind]: 2 }))).toMatch(
      new RegExp(`^smoke: 2 failed calls in the ${kind} arm \\(overloaded: 2\\)`),
    );
  });

  it("fails when the revocation did not take effect on the sibling replica", () => {
    expect(brokenReason(smoke({ revocation: { status: "skipped", reason: "x" } }))).toMatch(
      /^smoke: the sibling-replica revocation was not measured: x/,
    );
    expect(
      brokenReason(
        smoke({ revocation: { ...refused, latencyMs: null, reason: "connection_failed" } }),
      ),
    ).toMatch(/^smoke: the sibling replica never refused the revoked grant \(connection_failed\)/);
  });

  it("keeps the advisory budgets of the other profiles", () => {
    const report = smoke({ revocation: { status: "skipped", reason: "x" } }, { isolated: 2 });
    delete report.correctnessOnly;
    expect(brokenReason(report)).toBeUndefined();
  });

  it("records every budget without judging it", () => {
    const control = arm("control", 0);
    const isolated = arm("isolated", 50);
    const budgets = evaluateBudgets({
      profile: "smoke",
      correctnessOnly: true,
      tokensPerSecond: 20,
      budgets: D3_BUDGETS,
      isolated,
      control,
      overhead: overheadOf(isolated, control),
      revocation: refused,
    });
    expect(budgets.length).toBeGreaterThan(0);
    for (const budget of budgets) {
      expect(budget).toMatchObject({ status: "SKIPPED", note: "smoke: correctness only" });
    }
    expect(budgets.find((b) => b.id === "warm-p95")?.value).toEqual(expect.any(Number));
  });

  it("says so at the top of the report", () => {
    const markdown = renderMarkdown(smoke());
    expect(markdown.split("\n").slice(0, 3).join("\n")).toContain("**smoke: correctness only.**");
    const { correctnessOnly: _, ...ci } = smoke({ profile: "ci" });
    expect(renderMarkdown(ci)).not.toContain("correctness only");
  });
});

describe("report", () => {
  it("aggregates an arm without the warm-up", () => {
    const control = arm("control", 0, 2);
    expect(control.samples).toMatchObject({ total: 402, failed: 2, cold: 100 });
    expect(control.workloads.connector.warm.count).toBe(100);
    expect(control.workloads.connector.warm.max).toBeLessThan(9_999);
    expect(control.rejections).toEqual({
      total: 2,
      byReason: { overloaded: 2 },
      byWorkload: { connector: 2 },
      byClass: [
        {
          reason: "overloaded",
          workload: "connector",
          phase: "steady-b",
          kind: "warm",
          count: 2,
          firstMs: 1000,
          lastMs: 1000,
        },
      ],
    });
    expect(control.host).toBeUndefined();
    expect(control.model.deltasPerSecond.p50).toBeCloseTo(20);
  });

  it("compares first-delta p95 and logical throughput with the same-run control", () => {
    const control = arm("control", 0);
    const isolated = arm("isolated", 0);
    for (const [delay, rate, status] of [
      [10, 19, "PASS"],
      [11, 18, "MISS"],
      [10, 18.999, "MISS"],
    ] as const) {
      isolated.model.firstDelta = summarize([50 + delay]);
      isolated.model.deltasPerSecond = summarize([rate]);
      const overhead = overheadOf(isolated, control);
      expect(overhead.modelFirstDelta.p95).toBe(delay);
      expect(overhead.modelThroughputLoss).toBeCloseTo(1 - rate / 20, 12);
      const budgets = evaluateBudgets({
        tokensPerSecond: 20,
        budgets: D3_BUDGETS,
        isolated,
        overhead,
        revocation: { status: "skipped", reason: "test" },
      });
      expect(budgets.find((b) => b.id === "model-throughput")?.status).toBe(status);
      expect(budgets.find((b) => b.id === "model-first-delta")?.status).toBe(
        delay > 10 ? "MISS" : "PASS",
      );
    }
    control.model.firstDelta = summarize([]);
    control.model.deltasPerSecond = summarize([0]);
    expect(overheadOf(isolated, control)).toMatchObject({
      modelFirstDelta: { p95: null },
      modelThroughputLoss: null,
    });
  });
  function comparison(
    count = 1000,
    connector = 12,
    first = 50,
    baseline = 10,
    options: {
      crossings?: [number, number];
      slowTail?: boolean;
      isolatedFirst?: number;
      isolatedRate?: number;
      slowCrossing?: boolean;
    } = {},
  ): IsolationLoadReport {
    function measured(kind: "control" | "isolated") {
      const control = kind === "control";
      const stream = sample({
        arm: kind,
        workload: "model",
        firstDeltaMs: control ? first : (options.isolatedFirst ?? 52),
        deltas: 40,
        latencyMs: control ? 2000 : 40000 / (options.isolatedRate ?? 20),
        endedAt: 3000,
      });
      const samples = [
        sample({ phase: "warmup", latencyMs: baseline, issuedAt: 0, endedAt: 100 }),
        sample({ latencyMs: connector }),
        sample({ phase: "steady-b", latencyMs: 100 }),
        sample({ phase: "steady-b", principal: "heavy" }),
        ...Array.from({ length: control ? 1000 : count }, (_, i) =>
          !control && options.slowTail && i >= 950 ? { ...stream, firstDeltaMs: 80 } : stream,
        ),
        ...Array.from({ length: options.crossings?.[control ? 0 : 1] ?? 1 }, () => ({
          ...stream,
          issuedAt: 3500,
          endedAt: 3500 + stream.latencyMs,
          ...(!control && options.slowTail && { firstDeltaMs: 80 }),
          ...(!control && options.slowCrossing && { latencyMs: 10000, endedAt: 13500 }),
        })),
        { ...stream, kind: "fenced" as const },
        ...Array.from({ length: 200 }, () => ({
          ...stream,
          phase: "steady-b" as const,
          issuedAt: 5100,
          endedAt: 9000,
          firstDeltaMs: control ? 300 : 900,
          latencyMs: control ? 2500 : 4000,
        })),
      ];
      return armReport(
        kind,
        2,
        {
          samples,
          fences: [],
          window: { start: 500, end: 10000 },
          heavyStartedAt: 5000,
          offered: { ...steadyLoad(1000), heavyConcurrency: 12 },
        },
        samples,
        MONITOR,
        "ci",
      );
    }
    const control = measured("control");
    const isolated = measured("isolated");
    const overhead = overheadOf(isolated, control);
    const revocation = { status: "skipped", reason: "test" } as const;
    return {
      harness: "isolation-load",
      version: 1,
      profile: "ci",
      status: "completed",
      startedAt: control.window.start,
      finishedAt: isolated.window.end,
      host: { platform: "linux", arch: "x64", node: "v24", cpus: 4, memoryBytes: 1 },
      isolation: { available: true, image: "fixture" },
      arms: { control, isolated },
      overhead,
      revocation,
      budgets: evaluateBudgets({
        profile: "ci",
        tokensPerSecond: 20,
        budgets: D3_BUDGETS,
        control,
        isolated,
        overhead,
        revocation,
      }),
      notes: [],
    };
  }

  const modelBudgets = (report: IsolationLoadReport) =>
    report.budgets.filter((b) => b.id.startsWith("model-"));

  it("retains callback pressure for steady and burst separately", () => {
    const report = comparison(1000, 12, 50, 10, {
      crossings: [14, 14],
      slowTail: true,
      isolatedFirst: 50,
    });
    const key = "isolation-load-model/net.read/hard_limit";
    const markdown = renderMarkdown({
      ...report,
      callbackWindows: { steady: {}, burst: { [key]: 14 } },
    });
    expect(markdown).toContain("steady callbacks — none");
    expect(markdown).toContain(`burst callbacks — ${key}: 14`);
  });

  it("invalidates equal exclusions that hide an isolated p95 tail", () => {
    const report = comparison(1000, 12, 50, 10, {
      crossings: [14, 14],
      slowTail: true,
      isolatedFirst: 50,
    });
    expect(report.overhead?.modelFirstDelta.p95).toBe(0);
    expect(modelBudgets(report).map((b) => b.status)).toEqual(
      Array(2).fill("invalid: boundary sensitive"),
    );
    expect(report.overhead?.sensitivity).toMatchObject({ addedP95Ms: 30, upperP95Ms: 30 });
    expect(report.arms.isolated?.modelWindows).toMatchObject({
      crossing: 14,
      fenced: 1,
      issued: { firstDelta: { count: 1014 } },
    });
    expect(renderMarkdown(report)).toContain("| isolated | 1014 | 1000 | 14 | 1 |");
  });

  it("invalidates an asymmetric crossing slowdown that changes throughput alone", () => {
    const report = comparison(1000, 12, 50, 10, {
      crossings: [0, 14],
      isolatedRate: 19.2,
      slowCrossing: true,
    });
    expect(report.overhead?.modelThroughputLoss).toBeCloseTo(0.04);
    expect(modelBudgets(report).map((b) => b.status)).toEqual(
      Array(2).fill("invalid: boundary sensitive"),
    );
    expect(report.overhead?.sensitivity?.throughputLoss).toBeGreaterThan(0.05);
  });

  it("allows exactly five percent crossings and rejects a larger share in either arm", () => {
    const statuses = (pairs: [number, number]) =>
      modelBudgets(comparison(1007, 12, 50, 10, { crossings: pairs })).map((b) => b.status);
    expect(statuses([0, 53])).toEqual(["PASS", "PASS"]);
    for (const pair of [
      [0, 54],
      [53, 0],
    ] as const)
      expect(statuses([...pair])).toEqual(Array(2).fill("invalid: boundary sensitive"));
  });

  it("compares unrounded first delta and throughput against inclusive limits", () => {
    const result = (isolatedFirst: number, isolatedRate: number) =>
      modelBudgets(comparison(1000, 12, 50, 10, { isolatedFirst, isolatedRate })).map(
        (b) => b.status,
      );
    expect(result(60, 19)).toEqual(["PASS", "PASS"]);
    expect(result(60.0004, 18.9996)).toEqual(["MISS", "MISS"]);
    expect(modelBudgets(comparison(1000, 12, 200)).map((b) => b.status)).toEqual(["PASS", "PASS"]);
  });

  it("keeps the pre-heavy budget independent of heavy saturation and crossing streams", () => {
    const report = comparison();
    expect(brokenReason(report)).toBeUndefined();
    expect(report.overhead?.modelFirstDelta.p95).toBe(2);
    expect(report.overhead?.modelThroughputLoss).toBe(0);
    expect(report.arms.control?.modelWindows?.preHeavy.firstDelta.count).toBe(1000);
    expect(report.arms.control?.modelWindows?.heavy.firstDelta.count).toBe(200);
    expect(report.overhead?.heavyModel).toMatchObject({
      addedP95Ms: 600,
      throughputLoss: 0.375,
      saturated: true,
    });
    expect(report.budgets.find((b) => b.id === "heavy-principal")?.status).toBe(
      "invalid: host/harness saturated",
    );
    expect(report.budgets.filter((b) => b.id.startsWith("model-")).map((b) => b.status)).toEqual([
      "PASS",
      "PASS",
    ]);
    expect(renderMarkdown(report)).toContain("Heavy phase (diagnostic only)");
  });

  it.each([
    [12.0004, 50, 10],
    [10, 200.0004, 10],
    [10, 50, 0],
  ])(
    "rejects a saturated or uncalibrated pre-heavy window (%s, %s, %s)",
    (connector, first, baseline) => {
      const report = comparison(1000, connector, first, baseline);
      for (const b of report.budgets.filter((b) => b.id.startsWith("model-"))) {
        expect(b.status).toBe("invalid: host/harness saturated");
        expect(b.note).toMatch(/pre-heavy/i);
      }
    },
  );

  it("fails a short pre-heavy sample even with abundant heavy deliveries", () => {
    const report = comparison(999);
    expect(brokenReason(report)).toMatch(/pre-heavy.*isolated.*999.*1000/);
    expect(report.budgets.filter((b) => b.id.startsWith("model-")).map((b) => b.status)).toEqual([
      "SKIPPED",
      "SKIPPED",
    ]);
  });

  it("uses four paced intervals for model saturation with or without a heavy phase", () => {
    const control = arm("control", 0);
    const isolated = arm("isolated", 0);
    for (const rise of [null, 0, -0.1956]) {
      control.fairness.rise = rise;
      control.heavy.calls = rise === 0 ? 0 : 1;
      for (const tokensPerSecond of [10, 20]) {
        const bound = (4 * 1000) / tokensPerSecond;
        for (const delay of [bound, bound + 1]) {
          control.model.firstDelta = summarize([delay]);
          const results = evaluateBudgets({
            budgets: D3_BUDGETS,
            tokensPerSecond,
            control,
            isolated,
            overhead: overheadOf(isolated, control),
            revocation: { status: "skipped", reason: "test" },
          });
          for (const id of ["model-first-delta", "model-throughput"]) {
            expect(results.find((b) => b.id === id)?.status).toBe(
              delay === bound ? "PASS" : "invalid: host/harness saturated",
            );
          }
        }
      }
    }
  });

  it("pairs IPC and replica latency before taking the p95 by phase and replica", () => {
    const samples = [
      sample({ phase: "warmup", driverRoundTripMs: 11 }),
      sample({ latencyMs: 10, driverRoundTripMs: 12 }),
      sample({ latencyMs: 5, driverRoundTripMs: 10 }),
      sample({ phase: "steady-b", driverRoundTripMs: 17 }),
      sample({ replica: 1, phase: "steady-b", driverRoundTripMs: 14 }),
      sample({ principal: "heavy", phase: "steady-b", driverRoundTripMs: 110 }),
      sample({ kind: "fenced", driverRoundTripMs: 100 }),
    ];
    const report = armReport(
      "control",
      2,
      {
        samples,
        window: { start: 0, end: 10_000 },
        fences: [],
        offered: {
          modelStreams: 0,
          toolInvocationsPerSecond: 0,
          inboundEventsPerSecond: 0,
          heavyConcurrency: 0,
        },
      },
      samples,
      MONITOR,
    );
    expect(report.fairnessByReplica).toMatchObject([
      { ipcAndQueueP95Ms: { warmup: 1, "steady-a": 5, "steady-b": 7 } },
      { ipcAndQueueP95Ms: { warmup: null, "steady-a": null, "steady-b": 4 } },
    ]);
  });

  it("keeps background calls during a grant fence out of the warm figures", () => {
    const samples = [
      sample({ issuedAt: 5 }),
      sample({ issuedAt: 15 }),
      sample({ issuedAt: 15, replica: 1 }),
    ];
    const result = classify({
      samples,
      fences: [{ replica: 0, start: 10, end: 20 }],
      window: { start: 0, end: 30 },
      offered: {
        modelStreams: 0,
        toolInvocationsPerSecond: 0,
        inboundEventsPerSecond: 0,
        heavyConcurrency: 0,
      },
    });
    expect(result.map((s) => s.kind)).toEqual(["warm", "fenced", "warm"]);
  });

  it("marks budgets PASS, MISS or SKIPPED and never throws on a miss", () => {
    const control = arm("control", 0);
    const fast = arm("isolated", 1);
    const slow = arm("isolated", 30, 3);
    const revocation = { status: "skipped" as const, reason: "needs two replicas" };
    const passing = evaluateBudgets({
      tokensPerSecond: 20,
      budgets: D3_BUDGETS,
      isolated: fast,
      overhead: overheadOf(fast, control),
      revocation,
    });
    const status = Object.fromEntries(passing.map((b) => [b.id, b.status]));
    expect(status).toMatchObject({
      "warm-p95": "PASS",
      "warm-p99": "PASS",
      "cold-p95": "PASS",
      rejections: "PASS",
      revocation: "SKIPPED",
      "model-first-delta": "PASS",
    });
    expect(passing.find((b) => b.id === "revocation")?.note).toBe("needs two replicas");
    expect(passing.find((b) => b.id === "warm-p95")?.value).toBeCloseTo(1);
    const missing = evaluateBudgets({
      tokensPerSecond: 20,
      budgets: D3_BUDGETS,
      isolated: slow,
      overhead: overheadOf(slow, control),
      revocation: {
        status: "measured",
        latencyMs: 7_000,
        waitedMs: 7_000,
        reason: "refused",
        epoch: { before: "1", after: "2" },
      },
    });
    const missed = Object.fromEntries(missing.map((b) => [b.id, b]));
    expect(missed["warm-p95"]?.status).toBe("MISS");
    expect(missed["cold-p95"]?.status).toBe("MISS");
    expect(missed.rejections).toMatchObject({ status: "MISS", value: 3, note: "overloaded: 3" });
    expect(missed.revocation).toMatchObject({ status: "MISS", value: 7_000 });
    const skipped = evaluateBudgets({
      tokensPerSecond: 20,
      budgets: D3_BUDGETS,
      revocation,
      skipReason: "no Linux",
    });
    expect(skipped.every((b) => b.status === "SKIPPED" && b.note === "no Linux")).toBe(true);
    expect(new Set(skipped.map((b) => b.id)).size).toBe(skipped.length);
  });

  it("checks both member admission stages and the isolation rise against the control", () => {
    const control = arm("control", 0);
    const isolated = arm("isolated", 1);
    control.fairness.rise = 0.1;
    isolated.fairness.rise = 0.3;
    isolated.fairness.principalDeferrals = 10;
    const measured = summarize([1]);
    const stages = {
      preflightMs: measured,
      fairQueueMs: measured,
      laneAdmissionMs: summarize([10]),
      requestTransportMs: measured,
      childMs: measured,
      responseTransportMs: measured,
    };
    const replica = {
      replica: 0,
      memberBaseline: stages,
      member: {
        ...stages,
        fairQueueMs: summarize([2]),
        laneAdmissionMs: summarize([12]),
        childMs: summarize([100]),
      },
      memberDispatch: { baseline: measured, heavy: measured },
      admission: { baseline: measured, heavy: measured },
      pgByLane: [],
      heavyPrincipalReserved: 8,
      selectedLaneReserved: 8,
      laneSlots: 16,
      readySlots: { min: 16, max: 16 },
      configuredSlots: 16,
    };
    isolated.admissionDiagnostics = [replica];

    expect(checkFairness(isolated, control, 8)).toMatchObject({
      admission: {
        pass: true,
        deferrals: 10,
        principalCap: 8,
        replicas: [
          {
            heavyMaxInFlight: 8,
            fairQueue: { increaseMs: 1, limitMs: 1, pass: true },
            reservationToSend: { increaseMs: 2, limitMs: 2, pass: true },
          },
        ],
      },
      comparison: { riseDifferencePercentagePoints: 20, pass: true },
    });
    expect(checkFairness(isolated, control, 9).admission.pass).toBe(false);
    isolated.fairness.principalDeferrals = 0;
    expect(checkFairness(isolated, control, 8).admission.pass).toBe(false);
    isolated.fairness.principalDeferrals = 10;
    replica.member.laneAdmissionMs = summarize([12.01]);
    isolated.fairness.rise = 0.301;
    expect(checkFairness(isolated, control, 8)).toMatchObject({
      admission: { pass: false, replicas: [{ reservationToSend: { pass: false } }] },
      comparison: { riseDifferencePercentagePoints: 20.1, pass: false },
    });
    replica.member.laneAdmissionMs = summarize([]);
    expect(
      checkFairness(isolated, control, 8).admission.replicas[0]?.reservationToSend,
    ).toMatchObject({ increaseMs: null, pass: false });
  });

  it("invalidates only the absolute budget when the control rise exceeds 20%", () => {
    const control = arm("control", 0);
    const isolated = arm("isolated", 1);
    isolated.fairness.rise = 0.25;
    isolated.fairness.principalDeferrals = 10;
    const budget = () =>
      evaluateBudgets({
        tokensPerSecond: 20,
        budgets: D3_BUDGETS,
        control,
        isolated,
        overhead: overheadOf(isolated, control),
        revocation: { status: "skipped", reason: "test" },
      }).find(({ id }) => id === "heavy-principal");

    control.fairness.rise = 0.2;
    expect(budget()).toMatchObject({ status: "MISS", value: 0.25, unit: "ratio" });
    control.fairness.rise = 0.201;
    expect(budget()).toMatchObject({ status: "invalid: host/harness saturated", value: 0.25 });
    expect(checkFairness(isolated, control, 8).comparison).toMatchObject({
      saturated: true,
      pass: true,
    });
    isolated.fairness.rise = 0.41;
    expect(checkFairness(isolated, control, 8).comparison).toMatchObject({
      saturated: true,
      pass: false,
    });
    isolated.fairness.rise = 0.25;
    isolated.fairness.principalDeferrals = 0;
    expect(budget()).toMatchObject({ status: "invalid: host/harness saturated", value: 0.25 });
  });

  it.each([
    [20, "model samples missing in the isolated arm"],
    [0, "the isolated arm produced no successful calls"],
  ] as const)(
    "keeps control evidence when the isolated arm is missing (%i streams)",
    (modelStreams, reason) => {
      const control = arm("control", 0);
      const revocation = { status: "skipped", reason: "missing arm" } as const;
      const report: IsolationLoadReport = {
        harness: "isolation-load",
        version: 1,
        profile: "ci",
        status: "completed",
        startedAt: "2026-12-04T00:00:00.000Z",
        finishedAt: "2026-12-04T00:10:00.000Z",
        host: { platform: "linux", arch: "x64", node: "v24", cpus: 4, memoryBytes: 8 * 1024 ** 3 },
        isolation: { available: true, image: "sha256:test" },
        load: {
          org: "test",
          members: 1000,
          heavyPrincipals: 1,
          replicas: 2,
          seed: 1,
          durationMs: ciProfile.durationMs,
          warmupMs: ciProfile.warmupMs,
          // This partial report exercises model and connector diagnostics without channel traffic.
          offered: {
            ...steadyLoad(1000),
            modelStreams,
            inboundEventsPerSecond: 0,
            heavyConcurrency: 12,
          },
          model: ciProfile.load.model,
          cold: ciProfile.load.cold,
        },
        arms: { control },
        budgets: evaluateBudgets({ tokensPerSecond: 20, budgets: D3_BUDGETS, control, revocation }),
        revocation,
        notes: ["Partial run."],
      };
      expect(brokenReason(report)).toBe(reason);
      const markdown = renderMarkdown(report);
      expect(markdown).toContain("# Isolation load: `ci` profile");
      expect(markdown).toContain("Host: linux/x64");
      expect(markdown).toContain("| Added warm p95");
      expect(markdown).toContain("| connector | control |");
      expect(markdown).toContain("| control | all |");
      expect(markdown).toContain("Partial run.");
      expect(markdown.split(reason)).toHaveLength(2);
      if (!modelStreams) expect(markdown).not.toContain("model samples missing");
    },
  );

  it("renders the budget table and says why a run was skipped", () => {
    const control = arm("control", 0);
    const isolated = arm("isolated", 2, 1);
    const overhead = overheadOf(isolated, control);
    const revocation = {
      status: "measured" as const,
      latencyMs: 1_250,
      waitedMs: 1_250,
      reason: "refused",
      epoch: { before: "4", after: "5" },
    };
    const report: IsolationLoadReport = {
      harness: "isolation-load",
      version: 1,
      profile: "ci",
      status: "completed",
      startedAt: "2026-12-04T00:00:00.000Z",
      finishedAt: "2026-12-04T00:10:00.000Z",
      host: { platform: "linux", arch: "x64", node: "v24", cpus: 4, memoryBytes: 8 * 1024 ** 3 },
      isolation: { available: true, image: `sha256:${"a".repeat(64)}` },
      arms: { control, isolated },
      overhead,
      revocation,
      budgets: evaluateBudgets({
        profile: "ci",
        control,
        tokensPerSecond: 20,
        budgets: D3_BUDGETS,
        isolated,
        overhead,
        revocation,
      }),
      notes: ["Measured by the harness."],
    };
    const markdown = renderMarkdown(report);
    expect(markdown).toContain("## Channel cold start by replica");
    expect(markdown).toContain("raw demand lane admission to initialize");
    expect(markdown).toContain("## Channel delivery (channel@1)");
    expect(markdown).toContain("isolated steady-b scheduled 50");
    expect(markdown).toContain("Peak open streams observed at sample times unavailable");
    const load = {
      org: "test",
      members: 1000,
      heavyPrincipals: 1,
      replicas: 2,
      durationMs: ciProfile.durationMs,
      warmupMs: ciProfile.warmupMs,
      seed: 1,
      offered: { ...steadyLoad(1000), heavyConcurrency: 12 },
      model: ciProfile.load.model,
      cold: ciProfile.load.cold,
      channel: ciProfile.load.channel,
    };
    const ramp = { ...report, profile: "capacity", load };
    expect(brokenReason(ramp)).toBeUndefined();
    expect(
      brokenReason({
        ...ramp,
        arms: { control, isolated: { ...isolated, channel: { ...isolated.channel, updates: 0 } } },
      }),
    ).toContain("channel delivery evidence missing");
    expect(markdown).toContain("## Budgets (D3, advisory)");
    expect(markdown).toMatch(
      /\| Added warm p95 \(connector call, cached grant\) \| <= 8 ms \| 2\.00 ms \| PASS \|/,
    );
    expect(markdown).toMatch(/\| Added cold-grant p95 \| <= 40 ms \| 4\.00 ms \| PASS \|/);
    expect(markdown).toMatch(
      /\| Rejected isolated calls at target load \| <= 0 \| 1 \| MISS \| overloaded: 1 \|/,
    );
    expect(markdown).toContain(
      "Sibling-replica revocation: 1250.00 ms (refused), grant epoch 4 -> 5.",
    );
    expect(markdown).toContain("- Measured by the harness.");
    expect(brokenReason(report)).toMatch(/Missing pre-heavy model window/);
    expect(modelBudgets(JSON.parse(JSON.stringify(report)))).toMatchObject([
      { status: "SKIPPED", value: null, note: expect.stringContaining("Missing pre-heavy") },
      { status: "SKIPPED", value: null, note: expect.stringContaining("Missing pre-heavy") },
    ]);
    expect(brokenReason({ ...report, profile: "capacity" })).toBeUndefined();
    for (const arm of [control, isolated]) {
      const empty = {
        ...arm,
        model: { firstDelta: summarize([]), deltasPerSecond: summarize([]) },
      };
      const partial = {
        ...arm,
        workloads: { ...arm.workloads, model: { ...arm.workloads.model, failures: 1 } },
      };
      for (const profile of ["ci", "capacity"]) {
        const mismatched = (metric: keyof typeof arm.model) => ({
          ...arm,
          model: { ...arm.model, [metric]: summarize([1]) },
        });
        for (const bad of [
          empty,
          partial,
          mismatched("firstDelta"),
          mismatched("deltasPerSecond"),
        ]) {
          const reason = brokenReason({
            ...report,
            profile,
            arms: { control, isolated, [arm.kind]: bad },
          });
          expect(reason).toMatch(/^model samples/);
          expect(reason).toContain(arm.kind);
        }
      }
    }
    expect(
      brokenReason({
        ...report,
        profile: "capacity",
        arms: { control, isolated: { ...isolated, samples: { ...isolated.samples, ok: 0 } } },
      }),
    ).toMatch(/isolated arm produced no successful calls \(overloaded: 1\)/);
    expect(brokenReason({ ...report, arms: { control } })).toMatch(
      /^model samples missing in the isolated arm/,
    );
    expect(brokenReason({ ...report, arms: {} })).toMatch(/control arm/);
    expect(renderMarkdown({ ...report, status: "skipped", skipReason: "no Linux" })).toContain(
      "**SKIPPED:** no Linux",
    );
    expect(brokenReason({ ...report, status: "skipped", arms: {} })).toBeUndefined();
  });
});

describe("sibling-replica revocation check", () => {
  function fakeArm(refuseAfter: number, steps: string[]) {
    let calls = 0;
    let disabled = false;
    const arm = {
      replicas: [{}, {}],
      dropHints: (replica: number) => steps.push(`drop hints ${replica}`),
      disable: async (replica: number, workload: string) => {
        disabled = true;
        steps.push(`disable ${workload} on ${replica}`);
      },
    } as unknown as Arm;
    const probe = async (replica: number) => {
      steps.push(`call ${replica}`);
      if (!disabled) return;
      calls += 1;
      if (calls === 1) throw Object.assign(new Error("busy"), { code: "overloaded" });
      if (calls > refuseAfter) throw Object.assign(new Error("refused"), { code: "refused" });
    };
    return { arm, probe };
  }

  it("drops the sibling's hints, switches off on replica 0 and waits for a refusal on replica 1", async () => {
    const { checkSiblingRevocation } = await import("../src/isolation-load/revocation.js");
    const steps: string[] = [];
    const { arm, probe } = fakeArm(2, steps);
    const epochs = ["7", "8"];
    const result = await checkSiblingRevocation({
      arm,
      databaseUrl: "postgres://unused",
      probe,
      deadlineMs: 5_000,
      readEpoch: async () => epochs.shift() ?? "8",
    });
    expect(steps.slice(0, 3)).toEqual(["drop hints 1", "call 1", "disable connector on 0"]);
    expect(steps.slice(3).every((step) => step === "call 1")).toBe(true);
    expect(result).toMatchObject({
      status: "measured",
      reason: "refused",
      epoch: { before: "7", after: "8" },
    });
    expect(result.status === "measured" && result.latencyMs).toEqual(expect.any(Number));
  });

  it("reports no refusal with the last other error when the deadline passes", async () => {
    const { checkSiblingRevocation } = await import("../src/isolation-load/revocation.js");
    const { arm, probe } = fakeArm(Number.POSITIVE_INFINITY, []);
    const epochs = ["1", "2"];
    const result = await checkSiblingRevocation({
      arm,
      databaseUrl: "postgres://unused",
      probe,
      deadlineMs: 60,
      readEpoch: async () => epochs.shift() ?? "2",
    });
    expect(result).toMatchObject({ status: "measured", latencyMs: null, reason: "overloaded" });
  });

  it("fails as a broken harness when the switch-off leaves the epoch unchanged", async () => {
    const { checkSiblingRevocation } = await import("../src/isolation-load/revocation.js");
    const { arm, probe } = fakeArm(0, []);
    await expect(
      checkSiblingRevocation({
        arm,
        databaseUrl: "postgres://unused",
        probe,
        deadlineMs: 5_000,
        readEpoch: async () => "3",
      }),
    ).rejects.toThrow("did not advance the grant epoch (still 3)");
  });

  it("skips with one replica", async () => {
    const { checkSiblingRevocation } = await import("../src/isolation-load/revocation.js");
    const arm = { replicas: [{}] } as unknown as Arm;
    await expect(
      checkSiblingRevocation({
        arm,
        databaseUrl: "postgres://unused",
        probe: async () => {},
        deadlineMs: 5_000,
      }),
    ).resolves.toEqual({ status: "skipped", reason: "needs two replicas" });
  });
});

describe("isolated host metrics (task 1.2c)", () => {
  it("records observed serving classes by plugin without inferring a class from auto", () => {
    const gauge = (lane_class: string, value: number): MetricPoint => ({
      name: "capybara.isolation.lanes",
      attributes: labels({ plugin: "isolation-load-model", lane_class }),
      value,
    });
    const observed = observedServingClasses([
      snapshot(500, 1, 1),
      { at: 1000, points: [gauge("control", 1), gauge("standard", 0), gauge("stream", 2)] },
      { at: 2000, points: [gauge("stream", 1), { ...gauge("standard", 1), name: "other" }] },
    ]);
    expect(observed).toEqual({ [plugin]: ["standard"], "isolation-load-model": ["stream"] });
    expect(observedServingClasses([])).toEqual({});
  });

  it("drops stale lane gauge states without dropping cumulative samples", async () => {
    const { metrics } = await import("@opentelemetry/api");
    const { installHostMetrics } = await import("../src/isolation-load/host-metrics.js");
    const reader = installHostMetrics();
    try {
      const meter = metrics.getMeter("test-lane-snapshots");
      const lane = meter.createObservableGauge("capybara.isolation.lanes");
      const count = meter.createCounter("capybara.isolation.test_count");
      const wait = meter.createHistogram("capybara.isolation.test_wait");
      let state: string | undefined;
      lane.addCallback((result) => {
        if (state) result.observe(2, { plugin: "test", lane_class: "standard", state });
      });
      const snapshots: HostSnapshot[] = [];
      for (const next of ["warm", "busy", "warm", undefined]) {
        state = next;
        count.add(1);
        wait.record(5);
        const points = await reader.collect();
        snapshots.push({ at: snapshots.length, points });
        expect(points.find((p) => p.name.endsWith(".test_count"))?.value).toBe(snapshots.length);
        expect(points.find((p) => p.name.endsWith(".test_wait"))?.value).toMatchObject({
          count: snapshots.length,
          sum: 5 * snapshots.length,
        });
        expect(
          points
            .filter((p) => p.name === "capybara.isolation.lanes")
            .map((p) => p.attributes.state),
        ).toEqual(next ? [next] : []);
      }
      expect(hostMetricsReport(snapshots, { start: 0, end: 3 })?.saturation.test).toMatchObject({
        peakLanes: 2,
        meanLanes: 1.5,
        peakBusyLanes: 2,
      });
    } finally {
      metrics.disable();
      vi.resetModules();
    }
  });

  it("reads the steady window's counters, histograms and gauges from the snapshots", () => {
    const snapshots = [
      snapshot(500, 1, 0),
      snapshot(1_000, 2, 1),
      snapshot(5_000, 5, 3),
      snapshot(9_000, 12, 2),
      snapshot(11_000, 50, 4),
    ];
    const host = hostMetricsReport(snapshots, { start: 1_000, end: 10_000 });
    // Differences between the snapshots at 1 s and 9 s: n goes from 2 to 12.
    expect(host?.queue).toEqual({ count: 100, mean: 2, p50: 1, p95: 10, p99: 10 });
    expect(principalDeferrals(snapshots, { start: 5_000, end: 10_000 }, plugin)).toBe(14);
    expect(principalDeferrals(snapshots, { start: 10_000, end: 12_000 }, plugin)).toBeNull();
    expect(host?.overhead.warm.count).toBe(100);
    // Lane starts count from the arm's first snapshot (warm-up): n goes from 1 to 12.
    expect(host?.laneStarts).toMatchObject({ total: 11, byReason: { demand: 11 } });
    expect(host?.laneStarts.seconds.p95).toBe(100);
    expect(host?.coldWait).toEqual({ calls: 10, total: 100, ratio: 0.1 });
    expect(host?.rejections).toEqual({ total: 30, byReason: { preflight_limit: 30 } });
    expect(host?.preflightRefusals).toEqual([
      { replica: null, limit: "unknown", cause: "unknown", count: 30 },
    ]);
    expect(host?.saturation[plugin]).toEqual({
      peakLanes: 4,
      meanLanes: 3,
      peakBusyLanes: 3,
      peakUtilization: 0.75,
      meanUtilization: 0.5,
    });
    expect(hostMetricsReport(snapshots, { start: 20_000, end: 30_000 })).toBeUndefined();
  });

  it("estimates percentiles as bucket upper bounds, the overflow bucket at the maximum", () => {
    expect(
      bucketSummary({ count: 10, sum: 1, boundaries: [0.01, 0.1], counts: [5, 4, 1], max: 0.5 }),
    ).toEqual({ count: 10, mean: 100, p50: 10, p95: 500, p99: 500 });
    expect(bucketSummary({ count: 0, sum: 0, boundaries: [], counts: [] }).p95).toBeNull();
  });

  it("classifies preflight refusals jointly per replica within the requested window", () => {
    const point = (
      replica: string,
      value: number,
      limit: string,
      cause: string,
      reason = "preflight_limit",
    ): MetricPoint => ({
      name: "capybara.isolation.rejections",
      attributes: { "harness.replica": replica, reason, limit, cause },
      value,
    });
    const start = [point("0", 5, "org", "full"), point("1", 3, "org", "full")];
    const end = [
      point("0", 7, "org", "full"),
      point("0", 1, "org", "timeout"),
      point("1", 4, "org", "full"),
      point("1", 2, "principal", "timeout"),
      point("1", 4, "principal", "private-value"),
      point("invalid", 1, "private-key", "full"),
      point("1", 7, "principal", "full", "queue_full"),
    ];
    const report = hostMetricsReport([], { start: 1, end: 2 }, { start, end });
    expect(report?.rejections).toEqual({
      total: 18,
      byReason: { preflight_limit: 11, queue_full: 7 },
    });
    expect(report?.preflightRefusals).toEqual([
      { replica: 0, limit: "org", cause: "full", count: 2 },
      { replica: 0, limit: "org", cause: "timeout", count: 1 },
      { replica: 1, limit: "org", cause: "full", count: 1 },
      { replica: 1, limit: "principal", cause: "timeout", count: 2 },
      { replica: 1, limit: "principal", cause: "unknown", count: 4 },
      { replica: null, limit: "unknown", cause: "full", count: 1 },
    ]);
    // A reset on one replica must not disappear into a larger increase on another.
    const reset = [point("0", 1, "org", "full"), point("1", 12, "org", "full")];
    expect(
      hostMetricsReport([], { start: 1, end: 2 }, { start, end: reset })?.preflightRefusals,
    ).toBeNull();
    expect(
      hostMetricsReport([], { start: 1, end: 2 }, { start, end: start })?.preflightRefusals,
    ).toEqual([]);
  });

  describe.each([false, true])("preflight history with explicit boundaries %s", (explicit) => {
    const point = (value: number, plugin = "a"): MetricPoint => ({
      name: "capybara.isolation.rejections",
      attributes: {
        "harness.replica": "0",
        reason: "preflight_limit",
        limit: "org",
        cause: "full",
        plugin,
      },
      value,
    });
    function report(middle: MetricPoint[], end: MetricPoint[]) {
      const start = [point(5)];
      const samples = [
        { at: 0, points: [point(99)] },
        { at: 1, points: explicit ? [] : start },
        { at: 2, points: middle },
        // A delayed sample still belongs before the frame at t=2.
        { at: 1.5, points: [point(5)] },
        { at: 3, points: explicit ? [] : end },
        { at: 4, points: [] },
      ];
      return hostMetricsReport(
        samples,
        { start: 1, end: 3 },
        explicit ? { start, end } : undefined,
      );
    }

    it("rejects a reset even when the counter recovers above its baseline", () => {
      const result = report([point(1)], [point(7)]);
      expect(result?.rejections.total).toBe(2);
      expect(result?.preflightRefusals).toBeNull();
    });

    it("rejects a briefly visible series even if another in the same group grows", () => {
      expect(report([point(5), point(3, "b")], [point(9)])?.preflightRefusals).toBeNull();
    });

    it("rejects a gap before the same series returns", () => {
      expect(report([], [point(7)])?.preflightRefusals).toBeNull();
    });

    it("counts a sustained new series once and ignores samples outside the window", () => {
      expect(
        report([point(6), point(3, "b")], [point(7), point(4, "b")])?.preflightRefusals,
      ).toEqual([{ replica: 0, limit: "org", cause: "full", count: 6 }]);
    });
  });

  it("takes the rejection budget from the host metrics with their reasons", () => {
    const control = arm("control", 0);
    const isolated = {
      ...arm("isolated", 1),
      host: hostMetricsReport([snapshot(1_000, 2, 1), snapshot(9_000, 12, 2)], {
        start: 0,
        end: 10_000,
      }),
    };
    const budgets = evaluateBudgets({
      tokensPerSecond: 20,
      budgets: D3_BUDGETS,
      isolated,
      overhead: overheadOf(isolated, control),
      revocation: { status: "skipped", reason: "one replica" },
    });
    const byId = Object.fromEntries(budgets.map((b) => [b.id, b]));
    expect(byId.rejections).toMatchObject({
      status: "MISS",
      value: 30,
      note: "preflight_limit: 30 (capybara.isolation.rejections)",
    });
    expect(byId["cold-wait"]).toMatchObject({ status: "MISS", value: 0.1 });
    expect(byId["lane-start-p95"]).toMatchObject({ status: "PASS", value: 100 });
    const markdown = renderMarkdown({
      harness: "isolation-load",
      version: 1,
      profile: "ci",
      status: "completed",
      startedAt: "2026-12-05T00:00:00.000Z",
      finishedAt: "2026-12-05T00:10:00.000Z",
      host: { platform: "linux", arch: "arm64", node: "v24", cpus: 4, memoryBytes: 8 * 1024 ** 3 },
      isolation: { available: true, image: `sha256:${"a".repeat(64)}` },
      capacity: {
        config: { preset: "large" },
        resolved: resolveCapacity({ preset: "large" }),
      },
      arms: { control, isolated },
      revocation: { status: "skipped", reason: "one replica" },
      budgets,
      notes: [],
    });
    expect(markdown).toContain(
      '- Capacity: `{"preset":"large"}` -> preset large: 16 serving lanes (16 per group), class auto',
    );
    expect(markdown).toContain("## Isolated host metrics (§7, steady window)");
    expect(markdown).toContain("| Replica | Last blocking limit | Refusal cause | Count |");
    expect(markdown).toContain("| unknown | unknown | unknown | 30 |");
    expect(markdown).toContain(
      "Rejections (`capybara.isolation.rejections`): 30 (preflight_limit: 30)",
    );
    expect(markdown).toMatch(
      /\| isolation-load-connector \| 3 \| 2\.5 \| 2 \| 50\.00% \| 37\.50% \|/,
    );
  });
});

it("keeps concurrent and repeated model load members local to each driver call", async () => {
  const members = modelLoadMembers();
  const seam = loadFixtureSeam("digest", members)[KERNEL_ISOLATION_TEST_SEAMS];
  expect(seam.modelLoadPlugin).toBe(WORKLOADS.model.plugin);
  expect(seam.readModelLoadMember).toBe(members.read);
  const ids = ["one", "two", "one"];
  const observed = await Promise.all(
    ids.map((id) =>
      members.run("org", id, async () => {
        await Promise.resolve();
        return members.read();
      }),
    ),
  );
  expect(observed).toEqual(ids.map((accountId) => ({ orgId: "org", accountId })));
  expect(members.read()).toBeUndefined();
  expect(() => members.run("org", "", async () => {})).toThrow("Missing driver member");
});

describe("isolation-load guard ownership", () => {
  async function fixture() {
    const root = await realpath(await mkdtemp(join(tmpdir(), "guard-")));
    await mkdir(join(root, "stage"));
    await mkdir(join(root, "binds"));
    const engineSocket = join(root, "engine.sock");
    let containers: unknown[] = [];
    let lists = 0;
    let onList: ((count: number) => void) | undefined;
    const server = createServer((req, res) => {
      if (req.url !== "/v1.44/containers/json?all=1") res.writeHead(404);
      else {
        lists++;
        onList?.(lists);
      }
      res.end(JSON.stringify(containers));
    });
    await new Promise<void>((resolve, reject) =>
      server.once("error", reject).listen(engineSocket, resolve),
    );
    return {
      root,
      open: () => guardState({ stateDirectory: root, engineSocket, image: "fixture" }),
      occupy: (list: unknown[] = [{}]) => {
        containers = list;
      },
      onList: (handler: (count: number) => void) => {
        onList = handler;
      },
      lists: () => lists,
      async [Symbol.asyncDispose]() {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await rm(root, { recursive: true, force: true });
      },
    };
  }

  it("removes only this run's empty owners and leftover bind links without following them", async () => {
    await using run = await fixture();
    const state = await run.open();
    const other = await run.open();
    const binds = join(state.profile.stateDirectory, "binds");
    const sibling = join(other.profile.stateDirectory, "binds", "other");
    await mkdir(sibling);
    await mkdir(join(binds, "empty"));
    await symlink(sibling, join(binds, "stale"));
    await state.close();
    expect(await readdir(join(run.root, "binds"))).not.toContain("empty");
    await expect(lstat(binds)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await lstat(sibling)).isDirectory()).toBe(true);
    await other.close();
    expect(await readdir(join(run.root, "binds"))).toEqual([]);
  });

  it("refuses a replaced run directory even at the recorded path", async () => {
    await using run = await fixture();
    const state = await run.open();
    const dir = state.profile.stateDirectory;
    expect(dir).not.toBe(run.root);
    await rename(dir, join(run.root, "moved"));
    await mkdir(dir);
    await expect(state.close()).rejects.toThrow(/identity/);
    expect((await lstat(dir)).isDirectory()).toBe(true);
  });

  it("retains guard state when the Engine still holds a container", async () => {
    await using run = await fixture();
    const state = await run.open();
    run.occupy();
    await expect(state.close()).rejects.toThrow(/Engine/);
    expect((await lstat(state.profile.stateDirectory)).isDirectory()).toBe(true);
  });

  it("waits for this run's containers to disappear before closing guard state", async () => {
    await using run = await fixture();
    const state = await run.open();
    const ownedMount = join(state.profile.stateDirectory, "binds", "owner", "sandbox", "rpc.sock");
    run.occupy([{ Id: "a".repeat(64), Mounts: [{ Type: "bind", Source: ownedMount }] }]);
    // Simulate delayed container removal (e.g. AutoRemove or mid-launch timeout finishing after stop).
    run.onList((count) => {
      if (count >= 3) run.occupy([]);
    });
    await closeGuardState(state, { timeoutMs: 2_000, pollMs: 10 });
    expect(run.lists()).toBeGreaterThanOrEqual(3);
    await expect(lstat(state.profile.stateDirectory)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("still refuses and retains guard state when this run's container remains past the wait bound", async () => {
    await using run = await fixture();
    const state = await run.open();
    const ownedMount = join(state.profile.stateDirectory, "binds", "owner", "sandbox", "rpc.sock");
    run.occupy([
      {
        Id: "a".repeat(64),
        State: "removing",
        Status: "Removal In Progress",
        Mounts: [{ Type: "bind", Source: ownedMount }],
      },
      { Id: "b".repeat(64), State: "created", Status: "Created", Mounts: [] },
    ]);
    await expect(closeGuardState(state, { timeoutMs: 60, pollMs: 10 })).rejects.toMatchObject({
      message: "Retaining guard state until the dedicated Engine is empty",
      cause:
        "left: aaaaaaaaaaaa (this run's, removing, Removal In Progress); bbbbbbbbbbbb (not this run's, created, Created)",
    });
    expect(run.lists()).toBeGreaterThanOrEqual(2);
    expect((await lstat(state.profile.stateDirectory)).isDirectory()).toBe(true);
  });

  it("refuses immediately without waiting when only a foreign or sibling-prefix container remains", async () => {
    await using run = await fixture();
    const state = await run.open();
    const siblingMount = `${state.profile.stateDirectory}-sibling/binds/owner/sandbox/rpc.sock`;
    run.occupy([
      { Id: "b".repeat(64), Mounts: [{ Type: "bind", Source: siblingMount }] },
      { Id: "c".repeat(64), Mounts: [{ Type: "bind", Source: "/other/state/binds/x/rpc.sock" }] },
    ]);
    await expect(closeGuardState(state, { timeoutMs: 10_000, pollMs: 10 })).rejects.toThrow(
      /Retaining guard state until the dedicated Engine is empty/,
    );
    // One poll in the drain check (0 owned containers) plus the authoritative check in close().
    expect(run.lists()).toBe(2);
    expect((await lstat(state.profile.stateDirectory)).isDirectory()).toBe(true);
  });
});

// Keep run, cli and capacity imports local to their callers so these pure cases never load the runner.
describe("model pool", () => {
  let connections = 0,
    launches = 0;
  function blockConnection(): never {
    connections++;
    throw new Error("offline connection");
  }
  function blockLaunch(): never {
    launches++;
    throw new Error("offline launch");
  }
  // A Vitest timeout stops waiting for the test, but its later imports and finally blocks
  // still share the module registry. Keep the entire case guarded across offline calls.
  let active: Promise<void> | undefined;
  function guardedIt(title: string, body: () => Promise<void>) {
    it(title, () => {
      active = body();
      return active;
    });
  }

  async function drain(body: Promise<void> | undefined, restore: () => void) {
    try {
      await body;
    } catch (failure) {
      try {
        restore();
      } catch (guardFailure) {
        throw new AggregateError([failure, guardFailure], "Case and guard checks both failed");
      }
      throw failure;
    }
    restore();
  }

  beforeEach(() => {
    if (active) throw new Error("Previous model pool case is still draining");
    connections = launches = 0;
    vi.spyOn(infrastructure, "startInfra").mockImplementation(blockLaunch);
    vi.doMock("../src/isolation-load/arm.js", () => ({ startArm: blockLaunch }));
    vi.doMock("../src/isolation-load/monitor.js", () => ({ startMonitor: blockLaunch }));
    vi.doMock("../src/isolation-load/revocation.js", () => ({
      checkSiblingRevocation: blockConnection,
    }));
    vi.doMock("../src/isolation-load/run.js", () => ({ runIsolationLoad: blockLaunch }));
    vi.spyOn(Socket.prototype, "connect").mockImplementation(blockConnection);
    vi.spyOn(Server.prototype, "listen").mockImplementation(blockConnection);
    vi.spyOn(threads, "Worker").mockImplementation(blockLaunch);
    for (const key of [
      "fork",
      "spawn",
      "spawnSync",
      "exec",
      "execSync",
      "execFile",
      "execFileSync",
    ] as const)
      vi.spyOn(childProcess, key).mockImplementation(blockLaunch);
  });
  function restoreGuards() {
    try {
      expect({ connections, launches }).toEqual({ connections: 0, launches: 0 });
    } finally {
      vi.doUnmock("../src/isolation-load/run.js");
      vi.doUnmock("../src/isolation-load/revocation.js");
      vi.doUnmock("../src/isolation-load/monitor.js");
      vi.doUnmock("../src/isolation-load/arm.js");
      vi.restoreAllMocks();
      active = undefined;
    }
  }
  afterEach(() => drain(active, restoreGuards));

  guardedIt("keeps guards through delayed cleanup and propagates a late failure", async () => {
    const events: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const failure = new Error("late fixture failure");
    const body = (async () => {
      try {
        await Promise.resolve();
        events.push("second call");
        throw failure;
      } finally {
        await gate;
        events.push("cleanup");
      }
    })();
    // Enter teardown while the case is still running, without a real timeout or I/O.
    const finished = drain(body, () => events.push("restore"));
    await Promise.resolve();
    release();
    await expect(finished).rejects.toBe(failure);
    expect(events).toEqual(["second call", "cleanup", "restore"]);
  });

  it("detects even caught attempts", () => {
    const connect = Socket.prototype.connect;
    const spawn = childProcess.spawn;
    expect(vi.isMockFunction(connect) && connect.getMockImplementation()).toBe(blockConnection);
    expect(vi.isMockFunction(spawn) && spawn.getMockImplementation()).toBe(blockLaunch);
    expect(() => Reflect.apply(connect, {}, [])).toThrow("offline connection");
    expect(() => Reflect.apply(spawn, {}, [])).toThrow("offline launch");
    expect({ connections, launches }).toEqual({ connections: 1, launches: 1 });
    connections--;
    launches--;
  });

  const plugin = "isolation-load-model";
  const name = "capybara.extension.net.pool_wait_seconds";
  const status = "harness.model_pool_status";
  const cap = "harness.model_pool_cap";
  function raw(queued: boolean, count: number, sum: number, counts: number[]) {
    return {
      attributes: { plugin, queued },
      value: { count, sum, buckets: { boundaries: [0, 0.5, 1], counts } },
    };
  }
  function read(
    dataPoints: { attributes: Record<string, unknown>; value: unknown }[],
    errors: Error[] = [],
    instrument = name,
    dataPointType = DataPointType.HISTOGRAM,
  ) {
    return decodeModelPool(
      {
        scopeMetrics: [
          { metrics: [{ descriptor: { name: instrument }, dataPointType, dataPoints }] },
        ],
        errors,
      },
      plugin,
    );
  }
  type Row = ReturnType<typeof raw>[];
  type History = [Row, Row, Row];
  function fixture(): [History, History] {
    const i = (n: number) => raw(false, n, 0, [n, 0, 0, 0]);
    const q = (n: number, sum: number, low = 0) => raw(true, n, sum, [0, low, n - low, 0]);
    return [
      [
        [i(5), q(2, 1.5)],
        [i(7), q(10, 7.5)],
        [i(13), q(14, 8.5, 4)],
      ],
      [
        [i(2), q(1, 0.25, 1)],
        [i(30), q(3, 0.75, 3)],
        [i(39), q(4, 1.5, 3)],
      ],
    ];
  }
  type MutableCut = PoolCut & { points: MetricPoint[] };
  type Cuts = [MutableCut, MutableCut, MutableCut];
  function required<T>(value: T | null | undefined): T {
    if (value == null) throw new Error("Missing fixture value");
    return value;
  }
  function cuts(workers = 1, data = fixture()): Cuts {
    function cut(index: 0 | 1 | 2, elapsedMs: number) {
      return {
        elapsedMs,
        points: data.slice(0, workers).flatMap((rows, worker) =>
          [...read(rows[index]), { name: cap, value: 32, attributes: {} }].map((p) => ({
            ...p,
            attributes: { ...p.attributes, "harness.replica": String(worker) },
          })),
        ),
      };
    }
    return [cut(0, 2), cut(1, 5), cut(2, 3)];
  }
  function result(input: Cuts, workers = 1): ModelPoolArm {
    const arm = reduceModelPool(workers === 1 ? [0] : [0, 1], input);
    expect(arm.cuts.map((c) => c.elapsedMs)).toEqual([2, 5, 3]);
    return JSON.parse(JSON.stringify(arm));
  }
  type Window = ModelPoolArm["steady"];
  function vector(w: Window) {
    const { starts, queuedStarts, queuedSeconds, queuedShare, queuedMeanMs, overallMeanMs } = w;
    return [starts, queuedStarts, queuedSeconds, queuedShare, queuedMeanMs, overallMeanMs];
  }
  function complete(w: Window, v: (number | null)[]) {
    expect(w.status).toBe("complete");
    expect(vector(w)).toStrictEqual(v);
  }
  function invalid(w: Window, reason: string, cut: string, replica = 0) {
    expect(w.status).toBe("incomplete");
    expect(w.reasons).toContainEqual({ reason, cut, replica });
    expect(vector(w)).toStrictEqual([null, null, null, null, null, null]);
  }
  function both(arm: ModelPoolArm, reason: string, replica = 0) {
    for (const w of [arm.steady, arm.burst]) invalid(w, reason, "B", replica);
  }
  const steady = [10, 8, 6, 0.8, 750, 600],
    burst = [10, 4, 1, 0.4, 250, 100];
  const fleet = [40, 10, 6.5, 0.25, 650, 162.5];
  const immediate = [2, 0, 0, 0, null, 0];
  const total = [20, 12, 7, 0.6, 7000 / 12, 350];
  type Options = import("../src/isolation-load/run.js").RunOptions;
  type Mix = import("../src/isolation-load/load-model.js").Mix;
  type Kind = Arm["kind"];
  type Phase = import("../src/isolation-load/process-metrics.js").Phase | null;

  // Capture real ramp options. The synthetic passing verdict also reaches both fairness calls.
  async function capture(mix: Mix = "model-heavy", members = 500, burstMs = 60000, fair = false) {
    const outDir = await mkdtemp(join(tmpdir(), "pool-capacity-"));
    try {
      const { runCapacity } = await import("../src/isolation-load/capacity.js");
      const calls: Options[] = [];
      await runCapacity({
        profile: capacityProfile,
        outDir,
        skipRevocation: true,
        mixes: [mix],
        ramp: { startMembers: members, growth: 2, maxSteps: 1, bisect: false, burstMs },
        // window selection only: keep the ramp's window lengths (no warm p99 sample floor)
        minWarmSamples: 1,
        adjustStep: (v) => ({ ...v, pass: true, misses: [] }),
        runner: async (options) => {
          calls.push(options);
          return {
            report: {
              harness: "isolation-load",
              version: 1,
              profile: "capacity",
              status: "completed",
              startedAt: "",
              finishedAt: "",
              host: {
                platform: "fixture",
                arch: "fixture",
                node: "fixture",
                cpus: 1,
                memoryBytes: 1,
              },
              isolation: { available: true },
              arms: {},
              budgets: [],
              notes: [],
              revocation: { status: "skipped", reason: "fixture" },
            },
          };
        },
      });
      expect(calls).toHaveLength(3);
      expect(calls.slice(1).map((c) => c.step)).toEqual([undefined, undefined]);
      for (const c of calls) expect(c).not.toHaveProperty("controlOnly");
      const first = required(calls[0]);
      expect(first.profile.ramp).toBeUndefined();
      expect(first.step?.schedule.burst?.durationMs).toBe(burstMs);
      return fair ? required(calls[1]) : first;
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  }

  type Scenario = {
    wrongOffer?: Kind;
    channelPlans?: Record<Kind, ChannelPlan[]>;
    controlOnly?: boolean;
    skip?: "probe" | "docker";
    damage?: "partial" | "missing" | "callback" | "isolated" | "rpc";
  };
  async function offline<T extends Options | { report: IsolationLoadReport }>(
    scenario: Scenario,
    body: (outDir: string) => Promise<T>,
    expectedReads?: number,
  ) {
    vi.resetModules();
    vi.doUnmock("../src/isolation-load/run.js");
    expect({ connections, launches }).toEqual({ connections: 0, launches: 0 });
    connections = launches = 0;
    const outDir = await mkdtemp(join(tmpdir(), "pool-run-"));
    const events: string[] = [];
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const probe = vi.fn(() =>
      scenario.skip === "probe"
        ? { ok: false, reason: "fixture unavailable" }
        : { ok: true, profile: { image: "fixture" } },
    );
    const redisUrl = "redis://fixture.invalid:6379/0";
    const stop = vi.fn(async () => {
      events.push("stop");
    });
    function phaseReply(pid: number, previous: Phase) {
      return (
        previous && {
          pid,
          phase: previous,
          start: 0,
          end: 1,
          elapsedMs: 1,
          cpu: { user: 0, system: 0 },
          cpuCores: 0,
          mainThreadCpuCores: 0,
          rssPeakBytes: 1,
          rssMeanBytes: 1,
          eventLoopDelayMs: { p50: null, p99: null, max: null },
        }
      );
    }
    let upstreamPhase: Phase = null;
    const startInfra = vi.fn(() => ({
      pgAdminUrl: "postgresql://fixture.invalid:5432/postgres",
      redisUrl,
      processes: { signal: new AbortController().signal, cancel: () => {} },
      stop,
      upstream: {
        pid: 99,
        request: (method: string, { phase }: { phase: Phase }) => {
          expect(method).toBe("phase");
          const reply = phaseReply(99, upstreamPhase);
          upstreamPhase = phase;
          return reply;
        },
      },
    }));
    const requests: Record<Kind, number[]> = { control: [], isolated: [] };
    const batches: Record<Kind, MetricPoint[][]> = { control: [], isolated: [] };
    const startArm = vi.fn(({ kind, replicas: count }: { kind: Kind; replicas: number }) => {
      const replicas = Array.from({ length: count }, (_, index) => ({
        index,
        pid: (kind === "control" ? 100 : 200) + index,
      }));
      const input = cuts(count);
      const b = input[1];
      if (kind === "control" && scenario.damage === "partial") {
        const s = required(b.points.find((p) => p.name === status));
        s.value = 0;
        s.attributes.reason = "collection_error";
      }
      if (
        (kind === "control" && scenario.damage === "missing") ||
        (kind === "isolated" && scenario.damage === "isolated")
      )
        b.points = b.points.filter((p) => p.attributes.queued !== "true");
      if (kind === "isolated") {
        for (const [i, cut] of input.entries()) {
          for (const { index } of replicas) {
            for (const [key, values] of Object.entries({
              "net.fetch/admitted": [10, 110, 1110],
              "net.read/admitted": [40, 4040, 44040],
              "net.fetch/hard_limit": [5, 5, 356],
              "net.read/hard_limit": [2, 2, 83],
            })) {
              if (scenario.damage === "callback" && i === 1 && key === "net.read/hard_limit")
                continue;
              cut.points.push({
                name: "harness.callback_pressure",
                attributes: { key: `${plugin}/${key}`, "harness.replica": String(index) },
                value: required(values[i]),
              });
            }
          }
        }
      }
      let previous: Phase = null;
      return {
        kind,
        database: `fixture_${kind}`,
        replicas,
        metrics: async () => {
          const i = batches[kind].length;
          events.push(`${kind} read ${i}`);
          if (scenario.damage === "rpc" && i === 1) throw new Error("fixture RPC rejected");
          const cut = required(input[i]);
          const points = replicas.flatMap(({ index }) => {
            requests[kind].push(index);
            const tagged = cut.points.filter(
              (p) => p.attributes["harness.replica"] === String(index),
            );
            expect(tagged.length).toBeGreaterThan(0);
            return tagged;
          });
          batches[kind].push(points);
          await Promise.resolve();
          now += cut.elapsedMs;
          return points;
        },
        phase: (phase: Phase) => {
          events.push(`${kind} ${phase}`);
          const replies = replicas.map(({ pid }) => phaseReply(pid, previous));
          previous = phase;
          return replies;
        },
        pgAcquires: () => [],
        laneStarts: async () => [],
        laneStops: async () => [],
        subscriberFaults: async () => [],
        trace: async () => {},
        call: blockConnection,
        dropHints: blockConnection,
        disable: blockConnection,
        epoch: blockConnection,
        serviceProbes: blockConnection,
        close: async () => {
          events.push(`${kind} close`);
        },
      };
    });
    const revoke = vi.fn(({ arm }: { arm: Arm }) => {
      events.push(`${arm.kind} revoke`);
      return arm.replicas.length === 1
        ? { status: "skipped", reason: "needs two replicas" }
        : {
            status: "measured",
            latencyMs: 1,
            reason: "refused",
            waitedMs: 1,
            epoch: { before: "7", after: "8" },
          };
    });
    const reduce = vi.fn(reduceModelPool);
    const coverage = vi.fn(callbackCoverage);
    vi.doMock("../src/isolation-load/host-metrics.js", async () => ({
      ...(await vi.importActual<typeof import("../src/isolation-load/host-metrics.js")>(
        "../src/isolation-load/host-metrics.js",
      )),
      reduceModelPool: reduce,
      callbackCoverage: coverage,
    }));
    const windowReport = vi.fn(armReport);
    const monitor = vi.fn(({ hostMetrics }: { hostMetrics?: unknown }) => ({
      stop: async () => {
        events.push(`${hostMetrics ? "isolated" : "control"} stop`);
        return MONITOR;
      },
    }));
    const close = vi.fn();
    const flushall = vi.fn();
    vi.doMock("node:child_process", () => ({
      ...childProcess,
      execFileSync: (file: string, args: string[]) => {
        if (file === "git" && args.join(" ") === "rev-parse HEAD") return "a".repeat(40);
        if (file === "git" && args.join(" ") === "merge-base HEAD refs/remotes/origin/main")
          return "b".repeat(40);
        return blockLaunch();
      },
    }));
    vi.doMock("../src/containers.js", () => ({
      withRedis: (url: string, fn: (client: { flushall: typeof flushall }) => unknown) => {
        expect(url).toBe(redisUrl);
        return fn({ flushall });
      },
    }));
    vi.doMock("../src/isolation-load/environment.js", () => ({
      probeIsolationProfile: probe,
      productionProblem: () => undefined,
      referenceHostProblem: () => undefined,
      referenceDaemonsProblem: () => undefined,
      dockerUnavailable: () =>
        scenario.skip === "docker" ? "fixture docker unavailable" : undefined,
      publishedBeyondLoopback: () => [],
    }));
    vi.doMock("../src/isolation-load/host.js", () => ({
      describeServices: () => undefined,
      describeHost: () => ({}),
    }));
    vi.doMock("../src/isolation-load/infra.js", () => ({
      startInfra,
      WORKLOADS: infrastructure.WORKLOADS,
      upstreamUrls: blockConnection,
    }));
    vi.doMock("../src/isolation-load/arm.js", () => ({ startArm }));
    // The calibration needs the real stack: offline it fails, and the latency rows are no data.
    vi.doMock("../src/isolation-load/calibration.js", () => ({
      startCalibrationProbe: async () => {
        throw new Error("offline calibration");
      },
    }));
    vi.doMock("../src/isolation-load/revocation.js", () => ({ checkSiblingRevocation: revoke }));
    vi.doMock("../src/isolation-load/monitor.js", () => ({ startMonitor: monitor }));
    vi.doMock("../src/isolation-load/process-metrics.js", () => ({
      processMeter: () => ({ transition: () => null, close }),
    }));
    vi.doMock("../src/isolation-load/report.js", async () => ({
      ...(await vi.importActual<typeof import("../src/isolation-load/report.js")>(
        "../src/isolation-load/report.js",
      )),
      armReport: windowReport,
    }));
    vi.doMock("../src/isolation-load/driver.js", () => ({
      classify,
      drive: async ({ arm, schedule, fairnessMix, onPhase }: Parameters<typeof drive>[0]) => {
        for (const phase of ["warmup", "steady-a", "steady-b", null] as const)
          await required(onPhase)(phase);
        events.push(`${arm.kind} driven`);
        return {
          ...(scenario.channelPlans && { channelPlans: scenario.channelPlans[arm.kind] }),
          samples: [],
          fences: [],
          window: { start: 0, end: 10000 },
          heavyStartedAt: 5000,
          offered: {
            ...(fairnessMix
              ? {
                  modelStreams: scenario.wrongOffer === arm.kind ? 7 : 10,
                  toolInvocationsPerSecond: 2,
                  inboundEventsPerSecond: 1,
                }
              : required(schedule).offered),
            heavyConcurrency: 0,
          },
        };
      },
    }));

    try {
      const value = await body(outDir);
      if (expectedReads === undefined) return value;
      if (!value || !("report" in value)) throw new Error("Missing runner report");
      const { report } = value;
      const paired = !scenario.controlOnly && !scenario.skip;
      expect(probe).toHaveBeenCalledTimes(scenario.controlOnly ? 0 : 1);
      expect(startInfra).toHaveBeenCalledTimes(scenario.skip ? 0 : 1);
      expect(stop).toHaveBeenCalledTimes(scenario.skip ? 0 : 1);
      expect(flushall).toHaveBeenCalledTimes(paired ? 1 : 0);
      expect(revoke).toHaveBeenCalledTimes(paired ? 1 : 0);
      const kinds: Kind[] = scenario.skip ? [] : paired ? ["control", "isolated"] : ["control"];
      expect(startArm.mock.calls.map(([o]) => o.kind)).toEqual(kinds);
      expect(close).toHaveBeenCalledTimes(kinds.length);
      expect(monitor).toHaveBeenCalledTimes(kinds.length);
      expect(reduce).toHaveBeenCalledTimes(expectedReads ? kinds.length : 0);
      expect(coverage).toHaveBeenCalledTimes(expectedReads && paired ? 1 : 0);
      const expectedEvents: string[] = [];
      for (const [i, kind] of kinds.entries()) {
        const arm = required(startArm.mock.results[i]).value;
        if (expectedReads) {
          const middle = required(reduce.mock.calls[i])[1][1];
          expect(middle.points).toBe(batches[kind][1]);
          if (kind === "isolated") expect(coverage.mock.calls[0]?.[1][1]).toBe(middle);
        }
        const n = required(report.load).replicas;
        expect(startArm.mock.calls[i]?.[0].replicas).toBe(n);
        const indices = n === 1 ? [0] : [0, 1];
        expect(arm.replicas.map(({ index }: { index: number }) => index)).toEqual(indices);
        expect(new Set(arm.replicas.map(({ pid }: { pid: number }) => pid)).size).toBe(n);
        const processes = report.arms[kind]?.processes?.filter((p) => p.role === "replica");
        expect(processes?.map((p) => p.replica)).toEqual(indices);
        for (const p of processes ?? []) expect(p.phases).toHaveLength(3);
        expect(monitor.mock.calls[i]?.[0].hostMetrics).toEqual(
          kind === "isolated" ? { collect: arm.metrics } : undefined,
        );
        const reads = kind === "isolated" && report.windows ? 3 : expectedReads;
        expect(requests[kind]).toEqual(Array.from({ length: reads }, () => indices).flat());
        expectedEvents.push(`${kind} warmup`);
        for (const [j, phase] of ["steady-a", "steady-b", null].entries()) {
          if (reads) expectedEvents.push(`${kind} read ${j}`);
          expectedEvents.push(`${kind} ${phase}`);
        }
        expectedEvents.push(`${kind} driven`, `${kind} stop`);
        if (kind === "isolated") {
          expectedEvents.push("isolated revoke");
          expect(revoke.mock.calls[0]?.[0].arm).toBe(arm);
          expect(revoke.mock.calls[0]?.[0]).toMatchObject({
            databaseUrl: "postgresql://fixture.invalid:5432/fixture_isolated",
            deadlineMs: 3 * capacityProfile.budgets.revocationMs,
          });
          expect(report.revocation).toEqual(
            n === 1
              ? { status: "skipped", reason: "needs two replicas" }
              : {
                  status: "measured",
                  latencyMs: 1,
                  reason: "refused",
                  waitedMs: 1,
                  epoch: { before: "7", after: "8" },
                },
          );
          if (reads) {
            const windows = windowReport.mock.calls.filter((c) => c[0] === kind && c[6]);
            expect(windows).toHaveLength(2);
            expect(windows[0]?.[6]?.end).toBe(batches[kind][1]);
            expect(windows[1]?.[6]?.start).toBe(batches[kind][1]);
          }
        }
        expectedEvents.push(`${kind} close`);
      }
      if (kinds.length) expectedEvents.push("stop");
      expect(events).toEqual(expectedEvents);
      return value;
    } finally {
      try {
        await rm(outDir, { recursive: true, force: true });
        expect({ connections, launches }).toEqual({ connections: 0, launches: 0 });
        if (scenario.damage === "rpc")
          expect(events.slice(-3)).toEqual(["control stop", "control close", "stop"]);
      } finally {
        clock.mockRestore();
        vi.doUnmock("node:child_process");
        vi.doUnmock("../src/containers.js");
        vi.doUnmock("../src/isolation-load/environment.js");
        vi.doUnmock("../src/isolation-load/host.js");
        vi.doUnmock("../src/isolation-load/infra.js");
        vi.doUnmock("../src/isolation-load/driver.js");
        vi.doUnmock("../src/isolation-load/process-metrics.js");
        vi.doUnmock("../src/isolation-load/host-metrics.js");
        vi.doUnmock("../src/isolation-load/report.js");
        vi.doUnmock("../src/isolation-load/arm.js");
        vi.doUnmock("../src/isolation-load/monitor.js");
        vi.doUnmock("../src/isolation-load/revocation.js");
        vi.resetModules();
      }
    }
  }

  async function runCase(options: Options, selected: boolean, scenario: Scenario = {}) {
    return offline(
      scenario,
      async (outDir) => {
        const { runIsolationLoad } = await import("../src/isolation-load/run.js");
        const result = await runIsolationLoad({
          ...options,
          outDir,
          controlOnly: scenario.controlOnly ?? false,
        });
        const report: IsolationLoadReport = JSON.parse(
          await readFile(join(outDir, "report.json"), "utf8"),
        );
        expect(report).toEqual(JSON.parse(JSON.stringify(result.report)));
        expect(report.arms.control?.host).toBeUndefined();
        if (!selected || scenario.skip) expect(report).not.toHaveProperty("modelPoolWindows");
        if (!scenario.skip) {
          expect(report.status).toBe("completed");
          expect(report.source).toEqual({ checkout: "a".repeat(40), mainBase: "b".repeat(40) });
          expect(report.load?.replicas).toBe(options.profile.replicas[0]);
          expect(report.isolation.available).toBe(!scenario.controlOnly);
          expect(!!report.windows).toBe(!scenario.controlOnly && !!options.step?.schedule.burst);
          expect(!!report.callbackWindows).toBe(!!report.windows);
          expect(result.broken).toBeTruthy();
        }
        return { ...result, report };
      },
      selected ? 3 : 0,
    );
  }
  function withFlag(options: Options, flag: boolean): Options {
    return { ...options, step: { ...required(options.step), observeModelPool: flag } };
  }
  async function compare(options: Options, scenario: Scenario = {}) {
    const disabled = await runCase(withFlag(options, false), false, scenario);
    const enabled = await runCase(options, true, scenario);
    expect(enabled.broken).toBe(disabled.broken);
    // The new evidence and wall clock timestamps are the only allowed differences.
    const comparable = ({
      modelPoolWindows: _pool,
      startedAt: _start,
      finishedAt: _finish,
      ...rest
    }: IsolationLoadReport) => rest;
    expect(comparable(enabled.report)).toStrictEqual(comparable(disabled.report));
    expect(enabled.report).toHaveProperty("modelPoolWindows");
    const pool = required(enabled.report.modelPoolWindows);
    expect(Object.keys(pool).sort()).toEqual(
      scenario.controlOnly ? ["control"] : ["control", "isolated"],
    );
    for (const [kind, arm] of Object.entries(pool)) {
      const two = options.profile.replicas[0] === 2;
      expect(arm.expected).toEqual(two ? [0, 1] : [0]);
      expect(arm.cuts.map((c) => c.elapsedMs)).toEqual([2, 5, 3]);
      for (const cut of arm.cuts)
        expect(cut.replicas.map((r) => r.cap)).toEqual(two ? [32, 32] : [32]);
      if (kind === "control" && scenario.damage === "partial") both(arm, "collection_error");
      else if (
        (kind === "control" && scenario.damage === "missing") ||
        (kind === "isolated" && scenario.damage === "isolated")
      )
        both(arm, "disappeared");
      else {
        complete(arm.steady, two ? fleet : steady);
        complete(arm.burst, two ? [20, 5, 1.75, 0.25, 350, 87.5] : burst);
      }
      if (kind === "control") expect(arm).not.toHaveProperty("callbackCoverage");
      else
        for (const window of Object.values(required(arm.callbackCoverage))) {
          expect(window["net.fetch"].status).toBe("covered");
          expect(window["net.read"].status).toBe(
            scenario.damage === "callback" ? "inconclusive" : "covered",
          );
        }
    }
    return enabled.report;
  }
  guardedIt(
    "projects only marked scale400 windows without changing the reference run",
    async () => {
      const options = await offline({}, () => capture("reference", 400));
      expect(options).not.toHaveProperty("evidence");
      const step = required(options.step);
      expect(step.members).toBe(400);
      expect(step.observeModelPool).toBeUndefined();
      const steady = step.schedule.offered;
      const burst = required(step.schedule.burst).offered;
      // Distinct digests expose a swapped arm or window even with no completed samples.
      const plans = (kind: Kind): ChannelPlan[] => [
        {
          phase: "steady-a",
          start: 0,
          end: 4900,
          rate: steady.inboundEventsPerSecond,
          scheduled: 3,
          digest: `${kind}-a`,
        },
        {
          phase: "steady-b",
          start: 5000,
          end: 9900,
          rate: burst.inboundEventsPerSecond,
          scheduled: 7,
          digest: `${kind}-b`,
        },
      ];
      const scenario = { channelPlans: { control: plans("control"), isolated: plans("isolated") } };
      const plain = await runCase(options, false, scenario);
      const marked = await runCase({ ...options, evidence: "scale400-v1" }, false, scenario);
      expect(plain).not.toHaveProperty("evidence");
      expect(marked.broken).toBe(plain.broken);
      const comparable = ({
        startedAt: _start,
        finishedAt: _finish,
        ...rest
      }: IsolationLoadReport) => rest;
      expect(comparable(marked.report)).toStrictEqual(comparable(plain.report));
      expect(marked.report).not.toHaveProperty("evidence");
      const evidence = required(marked.evidence);
      expect(evidence.version).toBe("scale400-v1");
      for (const kind of ["control", "isolated"] as const) {
        expect(evidence[kind].steady).toMatchObject({
          offered: steady,
          durationMs: 5000,
          channel: { digest: `${kind}-a`, scheduled: 3, issued: 0 },
        });
        expect(evidence[kind].burst).toMatchObject({
          offered: burst,
          durationMs: 5000,
          channel: { digest: `${kind}-b`, scheduled: 7, issued: 0 },
        });
      }
    },
  );

  guardedIt("selects only the intended capacity burst", async () => {
    const selected = await offline({}, () => capture());
    expect(selected.step?.observeModelPool).toBe(true);
    const lookalike = structuredClone(required(selected.step));
    delete lookalike.observeModelPool;
    await runCase({ ...selected, step: lookalike }, false);
    const noBurst = structuredClone(required(selected.step));
    delete noBurst.schedule.burst;
    await runCase({ ...selected, step: noBurst }, false);
  });

  guardedIt("selects a shortened capacity burst", async () => {
    const short = await offline({}, () => capture("model-heavy", 500, 1000));
    expect(short.step?.observeModelPool).toBe(true);
    await compare(short);
  });

  for (const mix of ["channel-heavy", "connector-heavy", "reference", "model-heavy"] as const) {
    const members = mix === "model-heavy" ? 1000 : 500;
    guardedIt(`excludes ${mix} with ${members} members`, async () => {
      const other = await offline({}, () => capture(mix, members));
      expect(other.step?.observeModelPool).toBeUndefined();
      await runCase(other, false);
      if (mix === "model-heavy") await runCase(withFlag(other, true), false);
    });
  }

  guardedIt("excludes reference even with the selected schedule", async () => {
    const selected = await offline({}, () => capture());
    const other = await offline({}, () => capture("reference"));
    await runCase(
      {
        ...other,
        step: { ...required(other.step), schedule: required(selected.step).schedule },
      },
      false,
    );
  });

  for (const replicas of [[1], [2]]) {
    guardedIt(`keeps paired revocation offline with replicas [${replicas}]`, async () => {
      const selected = await offline({}, () => capture());
      expect(selected.profile.replicas).toEqual([1]);
      await compare({ ...selected, profile: { ...selected.profile, replicas } });
    });
  }

  for (const scenario of [
    { controlOnly: true },
    { controlOnly: true, damage: "missing" },
  ] as const) {
    const label = "damage" in scenario ? "missing" : "complete";
    guardedIt(`retains programmatic control-only evidence (${label})`, async () => {
      const selected = await offline({}, () => capture());
      const report = await compare(selected, scenario);
      expect(report.isolation).toEqual({
        available: false,
        reason: "control arm only (--control-only)",
      });
      expect(Object.keys(report.arms)).toEqual(["control"]);
    });
  }

  guardedIt(
    "checks each fairness workload before publishing control-only offer metadata",
    async () => {
      const options = await offline({}, () => capture("reference", 500, 60000, true));
      for (const wrongOffer of ["control", "isolated"] as const) {
        await expect(runCase(options, false, { wrongOffer })).rejects.toThrow(
          `${wrongOffer} fairness offer`,
        );
      }
      const { report } = await runCase(options, false);
      expect(report.load?.offered.modelStreams).toBe(10);
    },
  );

  guardedIt("skips model pool reads for control-only reference", async () => {
    await runCase(await offline({}, () => capture("reference")), false, { controlOnly: true });
  });

  for (const skip of ["probe", "docker"] as const) {
    guardedIt(`skips before infrastructure or reads (${skip})`, async () => {
      const selected = await offline({}, () => capture());
      const reason = skip === "probe" ? "fixture unavailable" : "fixture docker unavailable";
      const { report } = await runCase(selected, false, { skip, controlOnly: skip === "docker" });
      expect(report).toMatchObject({
        status: "skipped",
        skipReason: reason,
        isolation: { available: false, reason },
      });
      expect(report.arms).toEqual({});
    });
  }

  for (const damage of ["partial", "isolated", "callback"] as const) {
    guardedIt(`preserves independent arm evidence (${damage})`, async () => {
      const selected = await offline({}, () => capture());
      await compare(selected, { damage });
    });
  }

  guardedIt("propagates an explicit RPC rejection", async () => {
    const selected = await offline({}, () => capture());
    await expect(runCase(selected, true, { damage: "rpc" })).rejects.toThrow(
      "fixture RPC rejected",
    );
  });

  guardedIt("keeps ramp selection out of direct CLI runs", async () => {
    await offline({}, async (outDir) => {
      const runner = await import("../src/isolation-load/run.js");
      expect(() => runner.assertRunnable(capacityProfile)).toThrow(/is a ramp/);
      const capacity = await import("../src/isolation-load/capacity.js");
      const ramp = vi.spyOn(capacity, "runCapacity").mockImplementation(blockLaunch);
      const direct = vi
        .spyOn(runner, "runIsolationLoad")
        .mockRejectedValue(new Error("fixture stop"));
      vi.spyOn(console, "error").mockImplementation(() => {});
      const { main } = await import("../src/isolation-load/cli.js");
      expect(await main(["--profile", "capacity", "--control-only", "--out", outDir])).toBe(2);
      expect(ramp).not.toHaveBeenCalled();
      expect(await main(["--profile", "ci", "--out", outDir])).toBe(1);
      expect(direct).toHaveBeenCalledTimes(1);
      const options = required(direct.mock.calls[0])[0];
      expect(options.step).toBeUndefined();
      return options;
    });
  });
  guardedIt("preserves existing worker metrics", async () => {
    const isolation = { name: "capybara.isolation.lanes", attributes: { workers: "2" }, value: 3 };
    const errors: Error[] = [];
    const collect = vi.fn(async () => ({
      errors,
      resourceMetrics: {
        scopeMetrics: [
          {
            metrics: [
              {
                descriptor: { name },
                dataPointType: DataPointType.HISTOGRAM,
                dataPoints: fixture()[0][0],
              },
              {
                descriptor: { name: isolation.name },
                dataPointType: DataPointType.SUM,
                dataPoints: [{ attributes: { workers: 2 }, value: 3 }],
              },
            ],
          },
        ],
      },
    }));
    vi.resetModules();
    vi.doMock("@opentelemetry/sdk-metrics", () => ({
      DataPointType,
      MetricReader: class {
        collect = collect;
      },
      MeterProvider: class {},
    }));
    vi.doMock("@opentelemetry/api", () => ({ metrics: { setGlobalMeterProvider: () => true } }));
    const closeKernelApp = vi.fn();
    vi.doMock("@capybara-hq/kernel", () => ({
      startKernelApp: async () => ({ get: () => ({}) }),
      closeKernelApp,
      createLogger: vi.fn(),
      ExtensionHost: class {},
      ExtensionRegistry: class {},
      ProviderRegistry: class {},
      KERNEL_FIXTURE_TRUST: Symbol(),
      ISOLATED_SERVING_DIAGNOSTICS: "fixture.serving",
      ISOLATED_PG_ACQUIRE_DIAGNOSTICS: "fixture.pg",
      ISOLATED_CALLBACK_DIAGNOSTICS: "fixture.callback",
      ISOLATED_PREFLIGHT_DIAGNOSTICS: "fixture.preflight",
      ISOLATED_PRESSURE_DIAGNOSTICS: "fixture.pressure",
      ISOLATED_PG_BORROW_DIAGNOSTICS: "fixture.pgBorrow",
      ISOLATED_REDIS_DIAGNOSTICS: "fixture.redis",
      ISOLATED_RPC_FRAME_DIAGNOSTICS: "fixture.rpcFrame",
      ISOLATED_CHILD_PAUSE_DIAGNOSTICS: "fixture.childPause",
      ISOLATED_CHILD_FRAME_CODING_DIAGNOSTICS: "fixture.childFrameCoding",
      ISOLATED_PG_CONNECT_DIAGNOSTICS: "fixture.pgConnect",
      ISOLATED_NET_FETCH_DIAGNOSTICS: "fixture.netFetch",
      ISOLATED_STAGE_DIAGNOSTICS: "fixture.stage",
      KERNEL_QUERY_DIAGNOSTICS: "fixture.kernelQuery",
      ISOLATED_START_DIAGNOSTICS: "fixture.start",
      ISOLATED_LANE_STOP_DIAGNOSTICS: "fixture.laneStop",
      diagnosticCallContext: { run: (_id: string, run: () => unknown) => run() },
      EffectiveConfigs: class {},
    }));
    vi.doMock("../src/kernel-helpers.js", () => ({ waitFor: vi.fn() }));
    vi.doMock("../src/isolation-load/infra.js", () => ({
      WORKLOADS: infrastructure.WORKLOADS,
      modelLoadMembers: () => [],
    }));
    vi.doMock("../src/isolation-load/channel-session.js", () => ({ openChannel: blockConnection }));
    vi.doMock("../src/isolation-load/provider-stream.js", () => ({
      runModelStream: blockConnection,
    }));
    vi.doMock("../src/isolation-load/service-probes.js", () => ({
      serviceProbes: blockConnection,
    }));
    try {
      const { installHostMetrics } = await import("../src/isolation-load/host-metrics.js");
      const { startReplica } = await import("../src/isolation-load/replica-worker.js");
      const plain = installHostMetrics();
      expect(await plain.collect()).toEqual([isolation]);
      for (const limit of [32, 48]) {
        const worker = await startReplica({
          role: "replica",
          kind: "control",
          config: { marketplaces: { official: {} }, net: { maxConnectionsPerOrigin: limit } },
        } as Parameters<typeof startReplica>[0]);
        try {
          const points = await worker.metrics();
          expect(points.filter((p) => p.name === cap)).toMatchObject([{ value: limit }]);
          expect(points.filter((p) => p.name === status)).toMatchObject([{ value: 1 }]);
          expect(points.filter((p) => p.name === name).map((p) => p.attributes.queued)).toEqual([
            "false",
            "true",
          ]);
          expect(points).toContainEqual(isolation);
          errors.push(new Error("partial"));
          const partial = await worker.metrics();
          expect(partial).toContainEqual(isolation);
          expect(partial.filter((p) => p.name === status)).toMatchObject([
            { value: 0, attributes: { reason: "collection_error" } },
          ]);
          errors.pop();
          collect.mockRejectedValueOnce(new Error("explicit read"));
          await expect(worker.metrics()).rejects.toThrow("explicit read");
          expect(await plain.collect()).toEqual([isolation]);
          // a diagnostics subscriber never throws (#2287 review): Node would rethrow it on the
          // next tick as an uncaught exception, which the kernel's process guard counts as fatal
          const { channel } = await import("node:diagnostics_channel");
          const uncaught = vi.fn();
          process.on("uncaughtException", uncaught);
          worker.trace({ on: true });
          try {
            channel("fixture.stage").publish(null);
            channel("fixture.stage").publish(null);
            await new Promise((resolve) => setImmediate(resolve));
          } finally {
            worker.trace({ on: false });
            process.off("uncaughtException", uncaught);
          }
          expect(uncaught).not.toHaveBeenCalled();
          expect(worker.subscriberFaults()).toEqual([
            { subscriber: "observeStage", count: 2, message: expect.any(String) },
          ]);
        } finally {
          await worker.stop();
        }
      }
      expect(closeKernelApp).toHaveBeenCalledTimes(2);
    } finally {
      vi.doUnmock("@opentelemetry/sdk-metrics");
      vi.doUnmock("@opentelemetry/api");
      vi.doUnmock("@capybara-hq/kernel");
      vi.doUnmock("../src/kernel-helpers.js");
      vi.doUnmock("../src/isolation-load/infra.js");
      vi.doUnmock("../src/isolation-load/channel-session.js");
      vi.doUnmock("../src/isolation-load/provider-stream.js");
      vi.doUnmock("../src/isolation-load/service-probes.js");
      vi.resetModules();
    }
  });

  it("checks callback continuity before aggregation", () => {
    const keys = [
      "net.fetch/admitted",
      "net.read/admitted",
      "net.fetch/hard_limit",
      "net.read/hard_limit",
    ];
    function sample(values: number[], replica = 0) {
      return {
        elapsedMs: 1,
        points: values.map((value, i) => ({
          name: "harness.callback_pressure",
          value,
          attributes: { key: `${plugin}/${keys[i]}`, "harness.replica": String(replica) },
        })),
      };
    }
    const a = sample([10, 40, 5, 2]),
      b = sample([110, 4040, 5, 2]),
      t = sample([1100, 43640, 350, 82]),
      c = sample([1110, 44040, 356, 83]);
    const report = (start: typeof a, end: typeof a) =>
      required(
        hostMetricsReport(
          [start, end].map(({ points }, at) => ({ points, at })),
          { start: 0, end: 1 },
        )?.callbackPressure,
      );
    const fetch = `${plugin}/net.fetch/hard_limit`,
      read = `${plugin}/net.read/hard_limit`;
    expect(report(a, b)).toEqual({
      [`${plugin}/net.fetch/admitted`]: 100,
      [`${plugin}/net.read/admitted`]: 4000,
    });
    for (const [end, total] of [
      [t, 425],
      [c, 432],
    ] as const) {
      const delta = report(b, end);
      expect(required(delta[fetch]) + required(delta[read])).toBe(total);
    }
    const coverage = () => callbackCoverage([0], [a, b, c], plugin);
    const covered = { status: "covered" };
    const methods = { "net.fetch": covered, "net.read": covered };
    expect(coverage()).toMatchObject({ steady: methods, burst: methods });
    const noRefusals = [a, b, c].map((cut) => ({ ...cut, points: cut.points.slice(0, 2) }));
    expect(
      callbackCoverage(
        [0],
        [required(noRefusals[0]), required(noRefusals[1]), required(noRefusals[2])],
        plugin,
      ),
    ).toMatchObject({ steady: methods, burst: methods });
    const refusal = required(b.points.pop());
    expect(report(b, c)[read]).toBe(83);
    for (const window of Object.values(coverage())) {
      expect(window["net.read"]).toEqual({
        status: "inconclusive",
        reasons: [{ replica: 0, cut: "B", reason: "disappeared" }],
      });
      expect(window["net.fetch"]).toMatchObject(covered);
    }
    expect(report(b, c)[read]).toBe(83);
    b.points.push(refusal);
    const fleet = () => callbackCoverage([0, 1], [a, b, c], plugin);
    for (const [i, cut] of [a, b, c].entries())
      cut.points.push(...sample([1 + i, 1 + i, i * 20, i * 20], 1).points);
    refusal.value = 1;
    expect(fleet().steady["net.read"].status).toBe("inconclusive");
    expect(fleet().burst["net.read"].reasons).toContainEqual({
      replica: 0,
      cut: "B",
      reason: "reset",
    });
    refusal.value = 2;
    required(c.points[1]).value = 4040;
    expect(fleet().steady["net.read"].status).toBe("covered");
    expect(fleet().burst["net.read"].status).toBe("inconclusive");
    for (const cut of [a, b, c]) cut.points.splice(1, 1);
    expect(fleet().steady["net.read"].status).toBe("inconclusive");
  });

  it("limits unattributed callback pressure to windows touching the damaged cut", () => {
    function point(value: number, key?: string): MetricPoint {
      return {
        name: "harness.callback_pressure",
        attributes: { "harness.replica": "0", ...(key !== undefined && { key }) },
        value,
      };
    }
    function admissions(value: number) {
      return {
        elapsedMs: 1,
        points: [
          point(value, `${plugin}/net.fetch/admitted`),
          point(value, `${plugin}/net.read/admitted`),
        ],
      };
    }
    const covered = { status: "covered", reasons: [] };
    for (const key of [undefined, "", "isolation-load-channel/net.read/hard_limit"]) {
      for (const [index, cut] of ["A", "B", "C"].entries()) {
        const input: Cuts = [admissions(1), admissions(2), admissions(3)];
        required(input[index]).points.push(point(1, key));
        const { steady, burst } = callbackCoverage([0], input, plugin);
        const damaged = {
          status: "inconclusive",
          reasons: [{ replica: 0, cut, reason: "missing_key" }],
        };
        for (const method of ["net.fetch", "net.read"] as const) {
          expect(steady[method]).toEqual(key || cut === "C" ? covered : damaged);
          expect(burst[method]).toEqual(key || cut === "A" ? covered : damaged);
        }
      }
    }
  });

  guardedIt("separates monitor stop from the final cut", async () => {
    const end = vi.fn(async () => {});
    vi.doMock("pg", () => ({
      default: {
        Client: class {
          connect = async () => {};
          query = async () => ({ rows: [] });
          end = end;
        },
      },
    }));
    vi.doMock("../src/isolation-load/environment.js", () => ({ engineGet: blockConnection }));
    vi.doMock("../src/isolation-load/lane-cpu.js", () => ({ createLaneCpuSampler: blockLaunch }));
    vi.doMock("../src/isolation-load/resource-diagnostics.js", () => ({
      readCpuPressure: blockLaunch,
      readSchedulerWait: blockLaunch,
    }));
    vi.useFakeTimers();
    let release!: (points: MetricPoint[]) => void;
    const pending = new Promise<MetricPoint[]>((resolve) => {
      release = resolve;
    });
    try {
      const { startMonitor } = await vi.importActual<
        typeof import("../src/isolation-load/monitor.js")
      >("../src/isolation-load/monitor.js");
      const periodic = vi.fn(async (): Promise<MetricPoint[]> => []);
      const explicit = vi.fn(async (): Promise<MetricPoint[]> => []);
      const monitor = startMonitor({
        adminUrl: "postgresql://fixture.invalid/db",
        database: "fixture",
        hostMetrics: { collect: periodic },
        intervalMs: 1000,
      });
      await vi.advanceTimersByTimeAsync(0);
      await explicit();
      await vi.advanceTimersByTimeAsync(1000);
      await explicit();
      periodic.mockReturnValueOnce(pending);
      await vi.advanceTimersByTimeAsync(2000);
      await explicit();
      const stopped = monitor.stop({ cpuCores: 0, rssPeakBytes: 0, rssMeanBytes: 0 });
      await vi.advanceTimersByTimeAsync(1000);
      const endedEarly = end.mock.calls.length;
      release([]);
      expect((await stopped).host).toHaveLength(3);
      expect(endedEarly).toBe(0);
      expect(periodic).toHaveBeenCalledTimes(3);
      expect(explicit).toHaveBeenCalledTimes(3);
      expect(end).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      release([]);
      vi.useRealTimers();
      vi.doUnmock("pg");
      vi.doUnmock("../src/isolation-load/environment.js");
      vi.doUnmock("../src/isolation-load/lane-cpu.js");
      vi.doUnmock("../src/isolation-load/resource-diagnostics.js");
      vi.resetModules();
    }
  });
  it("validates raw points before conversion", () => {
    const i = raw(false, 7, 0, [7, 0, 0, 0]);
    const q = raw(true, 10, 7.5, [0, 0, 10, 0]);
    expect(read([i, q]).map((p) => p.attributes.queued)).toEqual(["false", "true", undefined]);
    for (const points of [
      read([]),
      read([{ ...q, attributes: { plugin: "other", queued: true } }]),
      read([q], [], "capybara.extension.other"),
    ])
      expect(points).toMatchObject([{ name: status, value: 1 }]);
    for (const points of [
      read([q, q]),
      read([{ ...q, value: { sum: q.value.sum, buckets: q.value.buckets } }]),

      read([q], [], name, DataPointType.SUM),
      ...[{ queued: "true", plugin }, { queued: true }].map((attributes) =>
        read([{ ...q, attributes }]),
      ),
      ...[
        { sum: undefined },
        { sum: Infinity },
        { sum: -1 },
        { count: 1.5 },
        { count: 0, buckets: { boundaries: [], counts: [0] } },
        ...[
          [0, -1, 11, 0],
          [0, 0, 9, 0],
          [0, 0, 10],
        ].map((counts) => ({ buckets: { ...q.value.buckets, counts } })),
        { buckets: { boundaries: [0, 1, 1], counts: [0, 0, 10, 0] } },
      ].map((change) => read([{ ...q, value: { ...q.value, ...change } }])),
      read([raw(false, 1, 1, [1, 0, 0, 0])]),
    ]) {
      const s = points.filter((p) => p.name === status);
      expect(s).toMatchObject([{ value: 0, attributes: { reason: expect.any(String) } }]);
      const input = cuts();
      input[1].points = [
        ...input[1].points.filter((p) => p.name === cap),
        ...points.map((p) => ({ ...p, attributes: { ...p.attributes, "harness.replica": "0" } })),
      ];
      both(result(input), required(s[0]?.attributes.reason));
    }
  });
  it("reduces continuous series", () => {
    for (const n of [1, 2]) {
      const input = cuts(n);
      const arm = result(input, n);
      expect(Object.keys(arm).sort()).toEqual(["burst", "cuts", "expected", "steady"]);
      for (const cut of arm.cuts)
        expect(cut.replicas.map((r) => r.cap)).toEqual(n === 1 ? [32] : [32, 32]);
      complete(arm.steady, n === 1 ? steady : fleet);
      complete(arm.burst, n === 1 ? burst : [20, 5, 1.75, 0.25, 350, 87.5]);
      const { steady: a, burst: b } = arm;
      const starts = required(a.starts) + required(b.starts),
        queued = required(a.queuedStarts) + required(b.queuedStarts),
        seconds = required(a.queuedSeconds) + required(b.queuedSeconds);
      expect([
        starts,
        queued,
        seconds,
        queued / starts,
        (1000 * seconds) / queued,
        (1000 * seconds) / starts,
      ]).toEqual(n === 1 ? total : [60, 15, 8.25, 0.25, 550, 137.5]);
      const rows = fixture().slice(0, n);
      const buckets = [0, 1].map((k) => {
        const counts = [0, 0, 0, 0];
        for (const row of rows) {
          const histogram = (j: number) => {
            const v = required(row[j]?.[1]).value;
            return { ...v, ...v.buckets };
          };
          const delta = modelPoolDelta(histogram(k), histogram(k + 1));
          delta.counts.forEach((v, j) => {
            counts[j] = required(counts[j]) + v;
          });
        }
        return counts;
      });
      expect(buckets).toEqual(
        n === 1
          ? [
              [0, 0, 8, 0],
              [0, 4, 0, 0],
            ]
          : [
              [0, 2, 8, 0],
              [0, 4, 1, 0],
            ],
      );
    }
    for (const [indices, label, a, b] of [
      [[0], 1, [12, 10, 7.5, 5 / 6, 750, 625], burst],
      [[0, 1], 1, immediate, [20, 14, 8.5, 0.7, 8500 / 14, 425]],
      [[0, 1, 2], 1, immediate, [6, 0, 0, 0, null, 0]],
      [[0, 1, 2], 0, [8, 8, 6, 1, 750, 750], [4, 4, 1, 1, 250, 250]],
    ] as const) {
      const rows = fixture();
      for (const k of indices) rows[0][k].splice(label, 1);
      const arm = result(cuts(1, rows));
      complete(arm.steady, [...a]);
      complete(arm.burst, [...b]);
    }
    const input = cuts();
    input[1].points = input[0].points;
    const arm = result(input);
    complete(arm.steady, [0, 0, 0, null, null, null]);
    complete(arm.burst, total);
  });
  it("rejects corrupted cuts", () => {
    function changed(k: 1 | 2, count: number, sum: number, low: number) {
      const rows = fixture();
      rows[0][k][1] = raw(true, count, sum, [0, low, count - low, 0]);
      return result(cuts(1, rows));
    }
    both(changed(1, 1, 0.75, 0), "reset");
    const r2 = changed(2, 5, 1.25, 5);
    complete(r2.steady, steady);
    invalid(r2.burst, "reset", "C");
    const rows = fixture();
    rows[0][1][1] = raw(true, 10, 3, [0, 9, 1, 0]);
    rows[0][2][1] = raw(true, 14, 4, [0, 13, 1, 0]);
    rows[1][1][1] = raw(true, 3, 1.75, [0, 1, 2, 0]);
    rows[1][2][1] = raw(true, 4, 2.5, [0, 1, 3, 0]);
    both(result(cuts(2, rows), 2), "reset");
    both(result(cuts(2)), "unexpected_worker", 1);
    const r4 = cuts(2);
    r4[1].points = r4[1].points.filter((p) => p.attributes["harness.replica"] === "0");
    both(result(r4, 2), "missing_worker", 1);
    const r5 = cuts();
    const partialRead = read(fixture()[0][1], [new Error("partial")]);
    expect(partialRead).toMatchObject([
      { name },
      { name },
      { name: status, value: 0, attributes: { reason: "collection_error" } },
    ]);
    r5[1].points = [
      ...r5[1].points.filter((p) => p.name === cap),
      ...partialRead.map((p) => ({
        ...p,
        attributes: { ...p.attributes, "harness.replica": "0" },
      })),
    ];
    both(result(r5), "collection_error");
    const partial = cuts();
    const s = required(partial[0].points.find((p) => p.name === status));
    s.value = 0;
    s.attributes.reason = "collection_error";
    partial[0].points = partial[0].points.filter((p) => p.attributes.queued !== "true");
    invalid(result(partial).steady, "collection_error", "A");
    complete(result(partial).burst, burst);
    const missing = fixture();
    for (const k of [0, 1] as const) missing[0][k].pop();
    Reflect.deleteProperty(required(missing[0][2][1]).value, "sum");
    const r6 = result(cuts(1, missing));
    complete(r6.steady, immediate);
    invalid(r6.burst, "invalid_histogram", "C");
    const duplicate = cuts();
    duplicate[1].points.push(
      required(duplicate[1].points.find((p) => p.attributes.queued === "true")),
    );
    both(result(duplicate), "duplicate_series");
    const r7 = cuts();
    required(r7[1].points.find((p) => p.name === cap)).value = 48;
    both(result(r7), "cap_changed");
    both(changed(1, 10, 1, 10), "reset");
    for (const key of [cap, status]) {
      for (const duplicate of [true, false]) {
        const input = cuts(),
          b = input[1];
        if (duplicate) b.points.push(required(b.points.find((p) => p.name === key)));
        else b.points = b.points.filter((p) => p.name !== key);
        const arm = result(input);
        both(arm, key === cap ? "invalid_cap" : "invalid_status");
        if (key === cap) expect(arm.cuts[1]?.replicas[0]?.cap).toBeNull();
      }
    }
    const edges = fixture();
    required(edges[0][1][1]).value.buckets.boundaries[1] = 0.6;
    both(result(cuts(1, edges)), "edges_changed");
    const gone = fixture();
    gone[0][1].pop();
    both(result(cuts(1, gone)), "disappeared");
    const late = fixture();
    late[0][2].shift();
    const arm = result(cuts(1, late));
    complete(arm.steady, steady);
    invalid(arm.burst, "disappeared", "C");
  });
  it("cannot detect an unreported restart whose counters caught up before B", () => {
    const arm = result(cuts());
    complete(arm.steady, steady);
    complete(arm.burst, burst);
    expect(arm).not.toHaveProperty("continuityProven");
  });
  it("rejects waits without starts", () => {
    for (const n of [1, 2]) {
      const b = fixture();
      b[0][1][1] = raw(true, 2, 1.6, [0, 0, 2, 0]);
      both(result(cuts(n, b), n), "wait_without_start");
      const c = fixture();
      c[0][2][1] = raw(true, 10, 7.6, [0, 0, 10, 0]);
      const arm = result(cuts(n, c), n);
      complete(arm.steady, n === 1 ? steady : fleet);
      invalid(arm.burst, "wait_without_start", "C");
    }
  });
  it("requires coverage from every worker", () => {
    for (const n of [1, 2]) {
      const rows = fixture();
      rows[n - 1] = [[], [], []];
      const arm = result(cuts(n, rows), n);
      for (const cut of arm.cuts)
        expect(cut.replicas[n - 1]).toMatchObject({ cap: 32, valid: true });
      invalid(arm.steady, "missing_coverage", "B", n - 1);
      invalid(arm.burst, "missing_coverage", "C", n - 1);
    }
  });
});
