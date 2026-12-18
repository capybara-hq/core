import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { type Arm, startArm } from "../src/isolation-load/arm.js";
import { dockerUnavailable, probeIsolationProfile } from "../src/isolation-load/environment.js";
import { INVENTORY } from "../src/isolation-load/expectation.js";
import { type Infra, startInfra, upstreamUrls, WORKLOADS } from "../src/isolation-load/infra.js";
import type { RpcFrameRow } from "../src/isolation-load/kernel-io-trace.js";

// The hardware-derived expectation's inventory (isolation capacity spec §1, item 1) is a set of
// constants: a judged run never reads a count from its own trace. This test runs one traced call
// of a kind on the isolation-load fixtures and fails when its crossings or components differ from
// the inventory, so the constants cannot drift from the code: the crossings, the kernel's own
// PostgreSQL reads of a cold preflight, a model stream's frames to its first delta and a lane
// start's guard and start protocol crossings. It needs the isolation profile (Linux, the
// dedicated Engine, the runtime image) and skips with the probe's reason without it.

const docker = dockerUnavailable();
const probe = await probeIsolationProfile();
const skip = docker ?? (probe.ok ? null : probe.reason);

const frames = (rows: readonly RpcFrameRow[], kind: RpcFrameRow["kind"]) =>
  rows.filter((row) => row.kind === kind).reduce((sum, row) => sum + row.frames, 0);

describe.skipIf(skip !== null)("the expectation inventory against a traced call", () => {
  const dirs: string[] = [];
  afterAll(async () => {
    for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  });

  async function withArm(run: (arm: Arm, infra: Infra) => Promise<void>) {
    if (!probe.ok) throw new Error(probe.reason);
    const workDir = await mkdtemp(join(tmpdir(), "cap-expectation-"));
    dirs.push(workDir);
    const infra = await startInfra({ workDir, isolation: probe.profile, diagnostics: true });
    try {
      const arm = await startArm({ kind: "isolated", replicas: 1, infra, workDir });
      try {
        await arm.phase("steady-a");
        await run(arm, infra);
      } finally {
        await arm.close();
      }
    } finally {
      await infra.stop();
    }
  }

  it("a warm connector call makes the inventory's crossings and runs its components", async () => {
    await withArm(async (arm, infra) => {
      const url = upstreamUrls(infra, "isolated").mcp;
      // the first call starts the lane and takes the cold grant
      const first = await arm.call(0, "connector", { url, key: "warm-up" }, randomUUID());
      expect(first.ok).toBe(true);
      const before = await arm.rpcFrames();
      const traced = await arm.call(0, "connector", { url, key: "traced" }, randomUUID());
      const after = await arm.rpcFrames();
      if (!traced.ok) throw new Error(traced.error.message);
      const trace = traced.answer.kernelTrace;
      if (!trace) throw new Error("The call carried no kernel trace");
      // the diagnostics-only `metrics.*` callbacks are the harness's, not the call's
      const families = trace.callbacks
        .map((c) => c.method.replace(/^broker\./, ""))
        .filter((family) => !family.startsWith("metrics."));
      // as recorded on load2 (2026-12-19): the body and its end are two reads
      expect(families).toEqual(["kv.get", "net.fetch", "net.read", "net.read", "kv.set"]);
      const connects = trace.pgConnects?.length ?? 0;
      const borrows = trace.pgBorrows?.length ?? 0;
      const row = INVENTORY.warm;
      // invoke frame and answer 1, the callbacks, the PostgreSQL socket's connect 2 and one leg
      // per query
      expect(1 + families.length + 2 * connects + borrows).toBe(row.ipc);
      expect(borrows).toBe(row.pgSelect);
      expect(borrows).toBe(row.path["multiplexer-borrow"]);
      expect(families.filter((f) => f.startsWith("kv.")).length).toBe(row.path["kv-handler"]);
      expect(families.filter((f) => f.startsWith("net.")).length).toBe(row.path["net-handler"]);
      // the kernel codes the invocation it sends, and every frame it receives: the callbacks'
      // requests and the answer
      const received =
        frames(after, "request") -
        frames(before, "request") +
        frames(after, "reply") -
        frames(before, "reply");
      // less the diagnostics-only callbacks' request frames
      const diagnosticOnly = trace.callbacks.length - families.length;
      expect(1 + received - diagnosticOnly).toBe(row.path["frame-coding"]);
      expect(trace.preflight?.outcome).toBe("admitted");
      // a warm preflight reads nothing from PostgreSQL: its grant and config are cached
      expect(trace.kernelQueries ?? []).toHaveLength(row.pgIndexedRow);
      // every traced path component of the kind has its stage
      const stages = new Set(trace.stages?.map((stage) => stage.stage));
      for (const stage of ["preflight", "admission", "kv-handler", "net-handler"] as const)
        expect(stages.has(stage)).toBe(true);
      // the lane's throttled time over the call is measured (a tail source)
      expect(trace.laneThrottledMs).toBeGreaterThanOrEqual(0);
    });
  });

  it("a cold-grant call adds the grant check and the cold preflight's reads", async () => {
    await withArm(async (arm, infra) => {
      const url = upstreamUrls(infra, "isolated").mcp;
      await arm.call(0, "connector", { url, key: "warm-up" }, randomUUID());
      await arm.fenceGrant(0);
      const traced = await arm.call(0, "connector", { url, key: "cold" }, randomUUID());
      if (!traced.ok) throw new Error(traced.error.message);
      const trace = traced.answer.kernelTrace;
      if (!trace) throw new Error("The call carried no kernel trace");
      expect(trace.preflight?.grantMs).toBeGreaterThan(0);
      const crossings =
        1 +
        trace.callbacks.filter((c) => !c.method.replace(/^broker\./, "").startsWith("metrics."))
          .length +
        2 * (trace.pgConnects?.length ?? 0) +
        (trace.pgBorrows?.length ?? 0);
      expect(crossings).toBe(INVENTORY.cold.ipc);
      expect(trace.pgBorrows?.length ?? 0).toBe(INVENTORY.cold.pgSelect);
      // each kernel round trip of the cold preflight is modelled as one indexed row read
      expect(trace.kernelQueries?.length ?? 0).toBe(INVENTORY.cold.pgIndexedRow);
      const stages = new Set(trace.stages?.map((stage) => stage.stage));
      expect(stages.has("grant-check")).toBe(true);
      // both arms resolve the config before the call (the tool pipeline's read): the isolated
      // preflight does not (coordinator ruling, #2245)
      expect(stages.has("config-resolution")).toBe(false);
    });
  });

  it("a model stream's first delta takes the inventory's frames", async () => {
    await withArm(async (arm, infra) => {
      const url = upstreamUrls(infra, "isolated").model;
      const input = { url, deltas: 3, intervalMs: 0 };
      // the first stream starts the model lane
      const first = await arm.call(0, "model", input, randomUUID());
      if (!first.ok) throw new Error(first.error.message);
      const traced = await arm.call(0, "model", input, randomUUID());
      if (!traced.ok) throw new Error(traced.error.message);
      const counted = traced.answer.kernelFrames;
      if (!counted) throw new Error("The stream carried no frame count");
      const row = INVENTORY["first-delta"];
      // the request frame the kernel wrote and the frames it received up to the first delta
      expect(counted.sent + counted.received).toBe(row.ipc);
      // the kernel codes each of them once
      expect(counted.sent + counted.received).toBe(row.path["frame-coding"]);
    });
  });

  it("a lane start makes the inventory's guard and start protocol crossings", async () => {
    await withArm(async (arm, infra) => {
      const url = upstreamUrls(infra, "isolated").mcp;
      const first = await arm.call(0, "connector", { url, key: "start" }, randomUUID());
      expect(first.ok).toBe(true);
      const starts = (await arm.laneStarts()).filter(
        (start) => start.plugin === WORKLOADS.connector.plugin && start.kind === "serving",
      );
      expect(starts.length).toBeGreaterThan(0);
      const row = INVENTORY["lane-start"];
      for (const start of starts) {
        // the guard requests: the Engine check, the image check, the launch and the attach
        expect(start.engineRequests).toBe(row.unix);
        // the RPC socket's credential handshake, then `initialize` and its reply
        expect(start.frames).toEqual({ sent: 1, received: 1 });
        expect(1 + (start.frames.sent + start.frames.received) / 2).toBe(row.ipc);
        expect(start.initializedAt).toBeGreaterThan(start.startedAt);
      }
      // the leak check's kernel inputs: every replica's heap after GC and open handles
      const resources = await arm.kernelResources();
      expect(resources.heapAfterGcBytes).toBeGreaterThan(0);
      expect(resources.handles).toBeGreaterThan(0);
    });
  });
});
