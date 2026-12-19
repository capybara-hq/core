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
import type { KernelTrace } from "../src/isolation-load/process-protocol.js";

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

/** Traced cold calls whose round trips the cold assertion takes the mode of (at least 10). */
const COLD_CALLS = 10;

/** The most common value; a tie goes to the larger one, so a tie never passes a lower count. */
function mode(values: readonly number[]): number {
  const seen = new Map<number, number>();
  for (const value of values) seen.set(value, (seen.get(value) ?? 0) + 1);
  let best: [number, number] | undefined;
  for (const [value, n] of seen)
    if (!best || n > best[1] || (n === best[1] && value > best[0])) best = [value, n];
  if (!best) throw new Error("No values to take the mode of");
  return best[0];
}

describe.skipIf(skip !== null)("the expectation inventory against a traced call", () => {
  const dirs: string[] = [];
  afterAll(async () => {
    for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  });

  async function withArm(run: (arm: Arm, infra: Infra, workDir: string) => Promise<void>) {
    if (!probe.ok) throw new Error(probe.reason);
    const workDir = await mkdtemp(join(tmpdir(), "cap-expectation-"));
    dirs.push(workDir);
    const infra = await startInfra({ workDir, isolation: probe.profile, diagnostics: true });
    try {
      const arm = await startArm({ kind: "isolated", replicas: 1, infra, workDir });
      try {
        await arm.phase("steady-a");
        await run(arm, infra, workDir);
      } finally {
        await arm.close();
      }
    } finally {
      await infra.stop();
    }
  }

  /**
   * The PostgreSQL round trips of one warm control connector call: the in-process extension's
   * statements, each with its scope prelude pipelined (scoped-dialect.ts), on a fresh database.
   */
  async function controlRoundTrips(infra: Infra, workDir: string): Promise<number> {
    const control = await startArm({ kind: "control", replicas: 1, infra, workDir });
    try {
      await control.phase("steady-a");
      const url = upstreamUrls(infra, "control").mcp;
      const first = await control.call(0, "connector", { url, key: "warm-up" }, randomUUID());
      if (!first.ok) throw new Error(first.error.message);
      const traced = await control.call(0, "connector", { url, key: "traced" }, randomUUID());
      if (!traced.ok) throw new Error(traced.error.message);
      const roundTrips = traced.answer.pgRoundTrips;
      if (roundTrips === undefined) throw new Error("The control call carried no round trips");
      return roundTrips;
    } finally {
      await control.close();
    }
  }

  /**
   * The isolated arm's PostgreSQL round trips over the control's (the counting unit, coordinator
   * ruling 2026-12-19): the kernel's own, plus the extension's borrows minus the control's
   * statements (0 when they are equal, else the difference). Each part is returned so a miss
   * shows which one moved.
   */
  function pgRoundTrips(trace: KernelTrace, control: number) {
    const kernel = trace.kernelQueries?.length ?? 0;
    const borrows = (trace.pgBorrows ?? []).reduce((sum, borrow) => sum + borrow.roundTrips, 0);
    return { kernel, borrows, control, total: kernel + borrows - control };
  }

  it("a warm connector call makes the inventory's crossings and runs its components", async () => {
    await withArm(async (arm, infra, workDir) => {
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
      const families = trace.callbacks.map((c) => c.method.replace(/^broker\./, ""));
      // as recorded on load2 (2026-12-19): the body and its end are two reads
      expect(families).toEqual(["kv.get", "net.fetch", "net.read", "net.read", "kv.set"]);
      const connects = trace.pgConnects?.length ?? 0;
      const borrows = trace.pgBorrows?.length ?? 0;
      const row = INVENTORY.warm;
      // invoke frame and answer 1, the callbacks, the PostgreSQL socket's connect 2 and one leg
      // per query
      expect(1 + families.length + 2 * connects + borrows).toBe(row.ipc);
      expect(borrows).toBe(row.path["multiplexer-borrow"]);
      expect(families.filter((f) => f.startsWith("kv.")).length).toBe(row.path["kv-handler"]);
      expect(families.filter((f) => f.startsWith("net.")).length).toBe(row.path["net-handler"]);
      // the kernel codes every frame it receives (the callbacks' requests and the answer)
      const received =
        frames(after, "request") -
        frames(before, "request") +
        frames(after, "reply") -
        frames(before, "reply");
      // and every frame it sends: the invocation and its reply to each callback
      expect(1 + families.length + received).toBe(row.path["frame-coding"]);
      expect(trace.preflight?.outcome).toBe("admitted");
      // the kernel's capacity policy read (its scope prelude shares the statement's Sync, so it is
      // no round trip of its own); the borrows over the control's statements (coordinator rulings,
      // load2 2026-12-19)
      const counted = pgRoundTrips(trace, await controlRoundTrips(infra, workDir));
      // the parts, so the run's report shows which part moved
      console.info(`warm PostgreSQL round trips: ${JSON.stringify(counted)}`);
      expect(counted).toMatchObject({ total: row.pgSelect });
      // every traced path component of the kind has its stage
      const stages = new Set(trace.stages?.map((stage) => stage.stage));
      for (const stage of ["preflight", "admission", "kv-handler", "net-handler"] as const)
        expect(stages.has(stage)).toBe(true);
      // the lane's throttled time over the call is measured (a tail source)
      expect(trace.laneThrottledMs).toBeGreaterThanOrEqual(0);
    });
  });

  it("a cold-grant call adds the grant check and the cold preflight's reads", async () => {
    await withArm(async (arm, infra, workDir) => {
      const url = upstreamUrls(infra, "isolated").mcp;
      await arm.call(0, "connector", { url, key: "warm-up" }, randomUUID());
      const control = await controlRoundTrips(infra, workDir);
      const counts: ReturnType<typeof pgRoundTrips>[] = [];
      for (let i = 0; i < COLD_CALLS; i++) {
        await arm.fenceGrant(0);
        const traced = await arm.call(0, "connector", { url, key: `cold-${i}` }, randomUUID());
        if (!traced.ok) throw new Error(traced.error.message);
        const trace = traced.answer.kernelTrace;
        if (!trace) throw new Error("The call carried no kernel trace");
        expect(trace.preflight?.grantMs).toBeGreaterThan(0);
        const crossings =
          1 +
          trace.callbacks.length +
          2 * (trace.pgConnects?.length ?? 0) +
          (trace.pgBorrows?.length ?? 0);
        expect(crossings).toBe(INVENTORY.cold.ipc);
        const stages = new Set(trace.stages?.map((stage) => stage.stage));
        expect(stages.has("grant-check")).toBe(true);
        // both arms resolve the config before the call (the tool pipeline's read): the isolated
        // preflight does not (coordinator ruling, #2245)
        expect(stages.has("config-resolution")).toBe(false);
        counts.push(pgRoundTrips(trace, control));
      }
      // every call's parts, so the run's report shows which part moved
      console.info(`cold PostgreSQL round trips per call: ${JSON.stringify(counts)}`);
      // the grant read the fence started and the call joined, and the capacity policy read; the
      // borrows over the control's statements as warm (coordinator ruling, load2 2026-12-19). The
      // most common total over the calls is the inventory's and no call exceeds it (coordinator
      // ruling, 2026-12-19): one round trip fewer only lowers the cost, never the verdict.
      const totals = counts.map((count) => count.total);
      expect(mode(totals)).toBe(INVENTORY.cold.pgSelect);
      expect(Math.max(...totals)).toBeLessThanOrEqual(INVENTORY.cold.pgSelect);
    });
  });

  it("a model stream's first delta takes the inventory's frames", async () => {
    await withArm(async (arm, infra) => {
      // the fake model server serves only `/stream` (upstream-worker.ts; the driver's path)
      const url = `${upstreamUrls(infra, "isolated").model}/stream`;
      const input = { url, deltas: 3, intervalMs: 0 };
      // the first stream starts the model lane
      const first = await arm.call(0, "model", input, randomUUID());
      if (!first.ok) throw new Error(first.error.message);
      const traced = await arm.call(0, "model", input, randomUUID());
      if (!traced.ok) throw new Error(traced.error.message);
      // a stream that failed upstream has no first delta to count frames to
      expect(traced.answer.firstDeltaAt).toBeDefined();
      const counted = traced.answer.kernelFrames;
      if (!counted) throw new Error("The stream carried no frame count");
      const row = INVENTORY["first-delta"];
      // up to the first delta: the invoke, net.fetch and net.read with their replies, and the
      // text delta; no credit frames (coordinator ruling, load2 2026-12-19)
      expect(counted.sent + counted.received).toBe(2 * row.ipc);
      // the kernel codes each of them once
      expect(counted.sent + counted.received).toBe(row.path["frame-coding"]);
      expect(counted.callbacks).toEqual({ net: row.path["net-handler"] });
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
