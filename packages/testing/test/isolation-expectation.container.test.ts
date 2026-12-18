import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { type Arm, startArm } from "../src/isolation-load/arm.js";
import { dockerUnavailable, probeIsolationProfile } from "../src/isolation-load/environment.js";
import { INVENTORY } from "../src/isolation-load/expectation.js";
import { type Infra, startInfra, upstreamUrls } from "../src/isolation-load/infra.js";
import type { RpcFrameRow } from "../src/isolation-load/kernel-io-trace.js";

// The hardware-derived expectation's inventory (isolation capacity spec §1, item 1) is a set of
// constants: a judged run never reads a count from its own trace. This test runs one traced call
// of a kind on the isolation-load fixtures and fails when its crossings or components differ from
// the inventory, so the constants cannot drift from the code. It needs the isolation profile
// (Linux, the dedicated Engine, the runtime image) and skips with the probe's reason without it.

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
      const families = trace.callbacks.map((c) => c.method.replace(/^broker\./, ""));
      expect(families).toEqual(["kv.get", "net.fetch", "net.read", "kv.set"]);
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
      expect(1 + received).toBe(row.path["frame-coding"]);
      expect(trace.preflight?.outcome).toBe("admitted");
    });
  });

  it("a cold-grant call adds the grant check to the warm call", async () => {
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
        trace.callbacks.length +
        2 * (trace.pgConnects?.length ?? 0) +
        (trace.pgBorrows?.length ?? 0);
      expect(crossings).toBe(INVENTORY.cold.ipc);
      expect(trace.pgBorrows?.length ?? 0).toBe(INVENTORY.cold.pgSelect);
    });
  });

  // Not observable yet: the kernel traces neither its own PostgreSQL reads in a cold preflight
  // nor a stream's frames up to the first delta, nor the guard and start protocol crossings of a
  // lane start per lane. Each needs kernel instrumentation (#1519 follow-up).
  it.todo("counts the cold preflight's indexed row reads (INVENTORY.cold.pgIndexedRow)");
  it.todo("counts a model stream's frames to the first delta (INVENTORY['first-delta'].ipc)");
  it.todo("counts a lane start's protocol and guard crossings (INVENTORY['lane-start'])");
});
