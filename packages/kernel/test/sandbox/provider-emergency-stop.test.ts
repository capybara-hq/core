import { randomUUID } from "node:crypto";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { DeviceCleanupAllowance } from "../../src/extensions/isolated/lanes.js";
import { IsolatedRpcError } from "../../src/extensions/isolated/rpc-frame.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { DeviceStopHost, verifiedDockerExit } from "../../src/sandbox/provider-emergency-stop.js";
import type { StopTarget } from "../../src/sandbox/provider-transports/contracts.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { barrier } from "../helpers/managed-background.js";
import { runConfig, startKernelUnscheduled, type TestKernel } from "../helpers/runs.js";
import { debt, verified } from "./provider-emergency-stop.fixture.js";

let pg: TestContainer;
let redis: TestContainer;
let kernel: TestKernel;
let raw: ReturnType<typeof createDb>;
beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  kernel = await startKernelUnscheduled(
    runConfig({ pg: pg.url, redis: redis.url }, { roles: ["worker"] }),
    ["outbox-relay"],
  );
  raw = createDb(pg.url, 4);
});
afterAll(async () => {
  await raw?.destroy();
  await kernel?.close();
  await Promise.all([pg?.stop(), redis?.stop()]);
});

it("recovers a persisted stop after losing the original plugin", async () => {
  const f = await debt(raw, kernel);
  expect(kernel.app.get(DeviceProviders).forDevice(f.provider)).toBeUndefined();
  await f.run();
  expect(await f.state()).toEqual({ acknowledged: true, settled: true });
});

const open = { acknowledged: false, settled: false };
const done = { acknowledged: true, settled: true };

it.each(["device-local", "device-e2b"])(
  "rechecks the original %s target without the plugin",
  async (provider) => {
    const f = await debt(raw, kernel, provider);
    await f.run();
    expect(f.stop).toHaveBeenCalledOnce();
    expect(f.stop.mock.calls[0]?.[0]).toMatchObject({
      orgId: f.orgId,
      deviceId: f.deviceId,
      provider,
      obligation: {
        kind: "kill",
        operationId: f.row.operation_id,
        executionId: f.row.execution_id,
        tag: f.row.tag,
      },
    });
    expect(await f.state()).toEqual(done);
  },
);

it("does not fall back to a registered provider without a cleanup binding", async () => {
  const f = await debt(raw, kernel);
  kernel.app.get(DeviceStopHost).operation = () => undefined;
  const lookup = vi.spyOn(kernel.app.get(DeviceProviders), "forDevice");
  try {
    await f.run();
    expect(lookup).not.toHaveBeenCalledWith(f.provider);
    expect(await f.state()).toEqual(open);
  } finally {
    lookup.mockRestore();
  }
});

it.each(["capacity", "refused", "crash", "disabled", "revoked", "deadline"] as const)(
  "goes direct on %s under the original cutoff",
  async (cause) => {
    const f = await debt(raw, kernel, "device-docker", cause === "deadline" ? 8000 : 1000);
    const controller = new AbortController();
    const deliver = vi.fn(async (target: StopTarget) => {
      if (cause === "capacity") throw new IsolatedRpcError("overloaded");
      if (cause === "crash") throw new IsolatedRpcError("closed");
      if (cause === "revoked") controller.abort();
      return { reply: { killed: [f.row.tag], stopped: [] }, proof: verified(target) };
    });
    f.bind(kernel, {
      ...f.host,
      control: { withdrawn: controller.signal, deliver },
      ...(cause === "disabled" && { unavailable: "disabled" }),
    });
    await f.run();
    expect(deliver).toHaveBeenCalledTimes(cause === "deadline" || cause === "disabled" ? 0 : 1);
    expect(f.stop).toHaveBeenCalledOnce();
    expect(f.observe).toHaveBeenCalledWith(expect.objectContaining({ kind: "direct", cause }));
    expect(await f.state()).toEqual(done);
  },
);

it("persists one attempt-independent cutoff and fences a hung lane and its late receipt", async () => {
  const f = await debt(raw, kernel, "device-docker", 2000);
  const entered = barrier(),
    resume = barrier(),
    released = barrier();
  let lane: AbortSignal | undefined;
  const direct = barrier();
  const control = {
    withdrawn: new AbortController().signal,
    deliver: async (target: StopTarget, _deadline: number, signal: AbortSignal) => {
      lane = signal;
      entered.resolve();
      await resume.promise;
      released.resolve();
      return { reply: { stopped: [f.row.tag], killed: [] }, proof: verified(target) };
    },
  };
  f.stop.mockImplementation(async () => {
    direct.resolve();
    throw new Error("offline");
  });
  f.bind(kernel, { ...f.host, control });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    const run = f.run();
    await entered.promise;
    const job = await kernelDb(raw)
      .selectFrom("outbox")
      .selectAll()
      .where("job_id", "=", `sandbox-operation-revoke-cutoff-${f.evidence.obligation_id}`)
      .executeTakeFirstOrThrow();
    expect(job.run_at?.getTime()).toBe(f.evidence.stop_owed_at.getTime() + 5000);
    expect(job.data).toEqual({ orgId: f.orgId, operationId: f.row.operation_id });
    await vi.advanceTimersByTimeAsync(3000);
    await direct.promise;
    expect(lane?.aborted).toBe(true);
    resume.resolve();
    await released.promise;
    await run;
    expect(await f.state()).toEqual(open);
  } finally {
    resume.resolve();
    vi.useRealTimers();
  }
});

it("accepts only an exact, independently verified normal receipt", async () => {
  const f = await debt(raw, kernel, "device-docker", 50);
  f.bind(kernel, {
    ...f.host,
    control: {
      withdrawn: new AbortController().signal,
      deliver: async (target) => ({
        reply: { stopped: [f.row.tag], killed: [] },
        proof: verified(target),
      }),
    },
  });
  await f.run();
  expect(f.stop).not.toHaveBeenCalled();
  expect(await f.state()).toEqual(done);
});

it.each([
  "generation",
  "resourceId",
  "engineId",
  "deploymentId",
  "cleanupCredentialRef",
  "fence",
  "profileDigest",
  "orgId",
  "deviceId",
  "allocationId",
] as const)("refuses a substituted %s before dispatch", async (key) => {
  const f = await debt(raw, kernel);
  if (!f.route) throw new Error("Missing route");
  f.bind(kernel, { ...f.host, cloud: { ...f.route, [key]: randomUUID() } });
  await f.run();
  expect(f.stop).not.toHaveBeenCalled();
  expect(await f.state()).toEqual(open);
});

it.each(["retired", "owner", "rebound", "offline", "foreign", "unfenced", "no-exit"] as const)(
  "retains debt on %s during dispatch",
  async (change) => {
    const f = await debt(raw, kernel);
    f.stop.mockImplementation(async (target) => {
      if (change === "offline") throw new Error("dropped");
      if (change === "retired")
        await kernelDb(raw)
          .updateTable("device_provider_stop_evidence")
          .set({ retired_at: new Date() })
          .where("obligation_id", "=", f.evidence.obligation_id)
          .execute();
      if (change === "owner")
        await kernelDb(raw)
          .updateTable("sandbox_operation_intents")
          .set({ outcome_unknown: true, owner_acknowledged_uncertain: true })
          .where("operation_id", "=", f.row.operation_id)
          .execute();
      if (change === "rebound")
        await kernelDb(raw)
          .updateTable("device_provider_allocations")
          .set({ state: "retired" })
          .where("device_id", "=", f.deviceId)
          .execute();
      if (change === "foreign") return verified({ ...target });
      if (change === "unfenced") return { ...verified(target), admissionFenced: false as true };
      if (change === "no-exit") return { ...verified(target), descendantsExited: false as true };
      return verified(target);
    });
    await f.run();
    expect(f.stop).toHaveBeenCalledOnce();
    expect(await f.state()).toEqual(open);
  },
);

it("retains a permit for a noncooperative stop and counts its late completion exactly once", async () => {
  const pool = kernel.app.get(DeviceCleanupAllowance);
  const release = pool.tryAcquire();
  const f = await debt(raw, kernel);
  const entered = barrier(),
    resume = barrier(),
    late = barrier();
  f.observe.mockImplementation((event) => {
    if (event.kind === "late") late.resolve();
  });
  let attempt: AbortSignal | undefined;
  f.stop.mockImplementation(async (target, signal) => {
    attempt = signal;
    entered.resolve();
    await resume.promise;
    return verified(target);
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    const pending = f.run();
    await entered.promise;
    await vi.advanceTimersByTimeAsync(10000);
    await pending;
    expect(attempt?.aborted).toBe(true);
    expect(pool.tryAcquire()).toBeUndefined();
    await f.run();
    expect(f.observe).toHaveBeenCalledWith({ kind: "busy" });
    expect(f.stop).toHaveBeenCalledOnce();
    resume.resolve();
    await late.promise;
    expect(f.observe.mock.calls.filter(([event]) => event.kind === "late")).toHaveLength(1);
    expect(await f.state()).toEqual(open);
    const available = pool.tryAcquire();
    expect(available).toBeDefined();
    available?.();
  } finally {
    release?.();
    resume.resolve();
    vi.useRealTimers();
  }
});

it.each(["valid", "wrong-daemon", "wrong-label", "running", "no-fence", "wrong-attempt"])(
  "checks exited Docker instance proof for %s",
  async (mode) => {
    const f = await debt(raw, kernel);
    const route = f.route;
    if (!route) throw new Error("Missing route");
    const exited = async (target: StopTarget) => ({
      inspection: {
        deploymentId: route.deploymentId,
        engineId: mode === "wrong-daemon" ? "other" : route.engineId,
        Id: route.resourceId,
        Config: {
          Labels: {
            owner: "kernel",
            device: `cap-device-${route.deviceId}`,
            binding: route.allocationId,
            role: "instance",
            generation: mode === "wrong-label" ? randomUUID() : route.generation,
            fence: route.fence,
          },
        },
        State: { Status: "exited", Running: mode === "running" },
      },
      proof: {
        ...verified(mode === "wrong-attempt" ? { ...target } : target),
        admissionFenced: (mode !== "no-fence") as true,
      },
    });
    const service: StopTarget = {
      ...route,
      instanceId: route.resourceId,
      transport: { ...route, kind: "docker" },
      owedAtMs: f.evidence.stop_owed_at.getTime(),
      obligation: { kind: "stopService", service: "fixture" },
      check: async () => {},
    };
    const inspection = withOrgScope(f.orgId, () =>
      verifiedDockerExit(service, route, exited, new AbortController().signal),
    );
    if (mode === "valid") await expect(inspection).resolves.toBe(true);
    else await expect(inspection).rejects.toThrow();
    f.bind(kernel, { ...f.host, exited });
    await f.run();
    expect(f.stop).not.toHaveBeenCalled();
    expect(await f.state()).toEqual(mode === "valid" ? done : open);
  },
);
