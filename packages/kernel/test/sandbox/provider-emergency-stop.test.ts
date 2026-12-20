import { randomUUID } from "node:crypto";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import pgDriver from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { CloudErasureHost, CloudRecovery } from "../../src/erasure/cloud-recovery.js";
import { E2bCloudErasure } from "../../src/erasure/e2b-cloud-erasure.js";
import { DeviceCleanupAllowance } from "../../src/extensions/isolated/lanes.js";
import { IsolatedRpcError } from "../../src/extensions/isolated/rpc-frame.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { MaintenanceProcessor } from "../../src/runtime/maintenance.js";
import { DeviceReports } from "../../src/sandbox/device-reports.js";
import { E2bMaintenance } from "../../src/sandbox/e2b-maintenance.js";
import { SandboxOperationIntents } from "../../src/sandbox/operation-intents.js";
import {
  DeviceStopHost,
  ProviderEmergencyStop,
  verifiedDockerExit,
} from "../../src/sandbox/provider-emergency-stop.js";
import type { StopTarget } from "../../src/sandbox/provider-transports/contracts.js";
import { e2bCleanup } from "../../src/sandbox/provider-transports/e2b.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { TEST_E2B_MARKERS } from "../helpers/e2b-markers.js";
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
    runConfig({ pg: pg.url, redis: redis.url }, { roles: ["worker"], db: { rls: "enforce" } }),
    ["outbox-relay"],
  );
  raw = createDb(pg.url, 4);
});
afterAll(async () => {
  await raw?.destroy();
  await kernel?.close();
  await Promise.all([pg?.stop(), redis?.stop()]);
});

it("wires the E2B worker and erasure adapter to the shared cleanup allowance without the plugin", () => {
  expect(kernel.app.get(DeviceProviders).forDevice("device-e2b")).toBeUndefined();
  expect(kernel.app.get(DeviceStopHost).e2b).toBe(kernel.app.get(E2bMaintenance));
  expect(kernel.app.get(DeviceReports)).toHaveProperty(
    "e2b.worker",
    kernel.app.get(E2bMaintenance),
  );
  expect(kernel.app.get(CloudErasureHost)).toBeInstanceOf(E2bCloudErasure);
  expect(kernel.app.get(CloudRecovery)).toHaveProperty(
    "permits",
    kernel.app.get(DeviceCleanupAllowance),
  );
  expect(kernel.app.get(ProviderEmergencyStop)).toHaveProperty(
    "allowance",
    kernel.app.get(DeviceCleanupAllowance),
  );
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
  const ack = vi.spyOn(kernel.app.get(SandboxOperationIntents), "acknowledgeRevocation");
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
    expect(lane?.aborted).toBe(true);
    await direct.promise;
    resume.resolve();
    await released.promise;
    await run;
    expect(await f.state()).toEqual(open);
    expect(ack).not.toHaveBeenCalled();
  } finally {
    ack.mockRestore();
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
    await vi.advanceTimersByTimeAsync(9999);
    expect(f.observe).not.toHaveBeenCalledWith({ kind: "overdue" });
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(attempt?.aborted).toBe(true);
    expect(f.observe.mock.calls.filter(([event]) => event.kind === "overdue")).toHaveLength(1);
    expect(f.observe).not.toHaveBeenCalledWith({ kind: "late" });
    const extra = pool.tryAcquire();
    extra?.();
    expect(extra).toBeUndefined();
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

it.each([true, false])(
  "uses only exact confirmed destruction on a retired allocation (matching generation %s)",
  async (matching) => {
    const f = await debt(raw, kernel);
    await kernelDb(raw)
      .updateTable("device_provider_allocations")
      .set({ state: "retired" })
      .where("device_id", "=", f.deviceId)
      .execute();
    await kernelDb(raw)
      .insertInto("device_instance_destructions")
      .values({
        device_id: f.deviceId,
        provider: f.provider,
        instance_generation: String(Number(f.row.instance_created_at) + (matching ? 0 : 1)),
        confirmed: true,
      })
      .execute();
    await f.run();
    expect(await f.state()).toEqual({ acknowledged: matching, settled: false });
    const marker = await kernelDb(raw)
      .selectFrom("device_provider_stop_evidence")
      .select("retired_at")
      .where("obligation_id", "=", f.evidence.obligation_id)
      .executeTakeFirstOrThrow();
    expect(marker.retired_at !== null).toBe(matching);
    if (matching)
      expect(
        (
          await kernelDb(raw)
            .selectFrom("sandbox_operation_intents")
            .select("outcome_unknown")
            .where("operation_id", "=", f.row.operation_id)
            .executeTakeFirstOrThrow()
        ).outcome_unknown,
      ).toBe(true);
    expect(f.stop).not.toHaveBeenCalled();
    expect(f.observe).not.toHaveBeenCalledWith({ kind: "settled" });
  },
);

it("retains the open-row predicates in the final evidence write even after locking", async () => {
  const f = await debt(raw, kernel);
  const queries = vi.spyOn(pgDriver.Client.prototype, "query");
  try {
    await f.run();
    expect(await f.state()).toEqual(done);
    const update = queries.mock.calls
      .map(([query]) => (typeof query === "string" ? query : (query as { text?: string }).text))
      .find((sql) => /^update .*"device_provider_stop_evidence" set/i.test(sql ?? ""));
    expect(update).toMatch(/"settled_at" is null/i);
    expect(update).toMatch(/"retired_at" is null/i);
  } finally {
    queries.mockRestore();
  }
});

it("keeps the permit charged for an exited Docker inspection ignoring abort", async () => {
  const pool = kernel.app.get(DeviceCleanupAllowance);
  const release = pool.tryAcquire();
  const f = await debt(raw, kernel);
  const entered = barrier(),
    resume = barrier(),
    late = barrier();
  f.observe.mockImplementation((event) => {
    if (event.kind === "late") late.resolve();
  });
  let inspect: AbortSignal | undefined;
  f.bind(kernel, {
    ...f.host,
    exited: async (_target, signal) => {
      inspect = signal;
      entered.resolve();
      await resume.promise;
      return null;
    },
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    const run = f.run();
    await entered.promise;
    await vi.advanceTimersByTimeAsync(10000);
    await run;
    expect(inspect?.aborted).toBe(true);
    const extra = pool.tryAcquire();
    extra?.();
    expect(extra).toBeUndefined();
    expect(f.observe).toHaveBeenCalledWith({ kind: "overdue" });
    resume.resolve();
    await late.promise;
    expect(f.stop).not.toHaveBeenCalled();
    expect(await f.state()).toEqual(open);
  } finally {
    release?.();
    resume.resolve();
    vi.useRealTimers();
  }
});

async function e2bStop(startReply: unknown = { event: { start: { pid: 78 } } }) {
  const f = await debt(raw, kernel, "device-e2b");
  const route = f.route;
  if (!route) throw new Error("Missing E2B route");
  const send = vi.fn(async (wire: string) => {
    const { method } = JSON.parse(wire);
    return {
      body:
        method === "GET"
          ? {
              sandboxID: route.resourceId,
              templateID: "tpl",
              domain: "example.invalid",
              state: "running",
              envdAccessToken: "fixture",
              metadata: { "capybara-sandbox-name": TEST_E2B_MARKERS.sandbox(route.allocationId) },
            }
          : startReply,
    };
  });
  const host = {
    markers: async () => TEST_E2B_MARKERS,
    db: kernelDb(raw),
    recordFailure: vi.fn(),
    route: {
      ...route,
      apiKey: "fixture",
      userAuth: "fixture",
      apiOrigin: "https://api.example.invalid",
      domain: "example.invalid",
      send,
    },
    profile: {
      alias: "test",
      templateID: "tpl",
      cpuCount: 1,
      memoryMB: 512,
      diskSizeMB: 100,
      timeout: 60,
      digest: route.profileDigest,
    },
    verifyNetwork: async () => true,
  };
  return { f, host, send };
}

it.each(["response", "event", "start", "valid"])(
  "strictly checks E2B tag stop Start fields at %s",
  async (level) => {
    const { f, host, send } = await e2bStop({
      ...(level === "response" && { extra: true }),
      event: {
        ...(level === "event" && { extra: true }),
        start: { pid: 78, ...(level === "start" && { extra: true }) },
      },
    });
    const verifyStop = vi.fn(async (target: StopTarget) => verified(target));
    const transport = e2bCleanup({
      ...host,
      supervisor: async (target) => ({ target }),
      verifyStop,
      verifyProcess: async () => true,
    });
    f.bind(kernel, { ...f.host, transport });
    await f.run();
    expect(send).toHaveBeenCalledTimes(3);
    expect(verifyStop).toHaveBeenCalledTimes(level === "valid" ? 1 : 0);
    expect(await f.state()).toEqual(level === "valid" ? done : open);
  },
);
it.each(["supervisor", "verifyStop", "verifyProcess"])(
  "charges the real E2B transport until a hung %s returns",
  async (stage) => {
    const pool = kernel.app.get(DeviceCleanupAllowance);
    const { f, host, send } = await e2bStop();
    const entered = barrier(),
      resume = barrier(),
      late = barrier();
    let received: AbortSignal | undefined;
    const block = async (name: string, signal: AbortSignal) => {
      if (stage !== name) return;
      received = signal;
      entered.resolve();
      await resume.promise;
    };
    f.observe.mockImplementation((event) => {
      if (event.kind === "late") late.resolve();
    });
    const transport = e2bCleanup({
      ...host,
      supervisor: async (target, signal) => {
        await block("supervisor", signal);
        return { target, pid: 78, startId: "original" };
      },
      verifyStop: async (_target, signal) => {
        await block("verifyStop", signal);
        return null;
      },
      verifyProcess: async (_binding, _pid, _tag, signal) => {
        await block("verifyProcess", signal);
        return true;
      },
    });
    f.bind(kernel, { ...f.host, transport });
    const release = pool.tryAcquire();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const run = f.run();
      await Promise.race([entered.promise, run]);
      expect(received?.aborted).toBe(false);
      const sent = send.mock.calls.length;
      await vi.advanceTimersByTimeAsync(10000);
      await run;
      expect(received?.aborted).toBe(true);
      const extra = pool.tryAcquire();
      extra?.();
      expect(extra).toBeUndefined();
      expect(f.observe).toHaveBeenCalledWith({ kind: "overdue" });
      expect(f.observe).not.toHaveBeenCalledWith({ kind: "late" });
      resume.resolve();
      await late.promise;
      expect(send).toHaveBeenCalledTimes(sent);
      expect(await f.state()).toEqual(open);
    } finally {
      release?.();
      resume.resolve();
      vi.useRealTimers();
    }
  },
);

it("dispatches the persisted E2B cutoff through maintenance without a plugin", async () => {
  const f = await debt(raw, kernel, "device-e2b", 2000);
  await withOrgScope(f.orgId, () => kernel.app.get(ProviderEmergencyStop).clock(f.row));
  const job = await kernelDb(raw)
    .selectFrom("outbox")
    .selectAll()
    .where("job_id", "=", `sandbox-operation-revoke-cutoff-${f.evidence.obligation_id}`)
    .executeTakeFirstOrThrow();
  expect(job.run_at?.getTime()).toBe(f.evidence.stop_owed_at.getTime() + 5000);
  expect(await f.state()).toEqual(open);
  await kernel.app.get(MaintenanceProcessor).process({
    id: job.job_id,
    name: job.job_name,
    data: job.data,
  } as never);
  expect(f.stop).toHaveBeenCalledOnce();
  expect(await f.state()).toEqual(done);
});
