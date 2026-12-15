import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import type { Job } from "bullmq";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { DeviceCleanupAllowance } from "../../src/extensions/isolated/lanes.js";
import { MaintenanceProcessor } from "../../src/runtime/maintenance.js";
import { OPERATION_REVOKE, SandboxOperationIntents } from "../../src/sandbox/operation-intents.js";
import type { StopTarget } from "../../src/sandbox/provider-transports/contracts.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { barrier } from "../helpers/managed-background.js";
import { runConfig, startKernelUnscheduled, type TestKernel } from "../helpers/runs.js";
import { debt, verified } from "./provider-emergency-stop.fixture.js";

let pg: TestContainer;
let redis: TestContainer;
let a: TestKernel;
let b: TestKernel;
let raw: ReturnType<typeof createDb>;
beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  const config = runConfig({ pg: pg.url, redis: redis.url }, { roles: ["worker"] });
  a = await startKernelUnscheduled(config, ["outbox-relay"]);
  b = await startKernelUnscheduled(config, ["outbox-relay"]);
  raw = createDb(pg.url, 4);
});
afterAll(async () => {
  await raw?.destroy();
  await Promise.all([a?.close(), b?.close()]);
  await Promise.all([pg?.stop(), redis?.stop()]);
});

it("takes over through maintenance after a lost receipt, without the plugin or a stale retry counter", async () => {
  const f = await debt(raw, a);
  f.stop.mockRejectedValueOnce(new Error("Lost after effect"));
  await f.run();
  expect(await f.state()).toEqual({ acknowledged: false, settled: false });
  expect(b.app.get(DeviceProviders).forDevice(f.provider)).toBeUndefined();
  f.bind(b);
  const job = {
    name: OPERATION_REVOKE,
    id: `${OPERATION_REVOKE}-cutoff-${f.evidence.obligation_id}`,
    data: { orgId: f.orgId, operationId: f.row.operation_id },
  } as Job;
  const processor = b.app.get(MaintenanceProcessor);
  await processor.process(job);
  await processor.process(job);
  expect(await f.state()).toEqual({ acknowledged: true, settled: true });
  expect(f.stop).toHaveBeenCalledTimes(2);
  for (const [target] of f.stop.mock.calls) {
    expect(target.owedAtMs).toBe(f.evidence.stop_owed_at.getTime());
    expect(target.obligation).toEqual({
      kind: "kill",
      tag: f.row.tag,
      operationId: f.row.operation_id,
      executionId: f.row.execution_id,
    });
  }
});

it("serializes duplicate direct work and leaves a durable retry when a lease is held", async () => {
  const f = await debt(raw, a);
  f.bind(b);
  const entered = barrier(),
    release = barrier();
  f.stop.mockImplementation(async (target) => {
    entered.resolve();
    await release.promise;
    return verified(target);
  });
  const first = f.run();
  try {
    await entered.promise;
    await f.run(b);
    expect(f.stop).toHaveBeenCalledOnce();
    const retry = await kernelDb(raw)
      .selectFrom("outbox")
      .selectAll()
      .where("job_id", "=", `${OPERATION_REVOKE}-${f.row.operation_id}-retry-1`)
      .executeTakeFirstOrThrow();
    expect(retry.data).toEqual({ orgId: f.orgId, operationId: f.row.operation_id, attempt: 1 });
    expect(await f.state()).toEqual({ acknowledged: false, settled: false });
  } finally {
    release.resolve();
    await first;
  }
  expect(await f.state()).toEqual({ acknowledged: true, settled: true });
});

it("a second worker can settle while the original control is stuck and its late proof cannot win twice", async () => {
  const f = await debt(raw, a, "device-docker", 50);
  f.bind(b);
  const entered = barrier(),
    release = barrier();
  f.bind(a, {
    ...f.host,
    control: {
      withdrawn: new AbortController().signal,
      deliver: async (target: StopTarget) => {
        entered.resolve();
        await release.promise;
        return { reply: { killed: [], stopped: [f.row.tag] }, proof: verified(target) };
      },
    },
  });
  const first = f.run();
  try {
    await entered.promise;
    await f.run(b);
    expect(await f.state()).toEqual({ acknowledged: true, settled: true });
  } finally {
    release.resolve();
    await first;
  }
  expect(f.stop).toHaveBeenCalledOnce();
  expect(f.observe.mock.calls.filter(([event]) => event.kind === "settled")).toHaveLength(1);
});

it.each(["allocation", "index", "owner"])(
  "rechecks %s in the receipt transaction after the last transport check",
  async (change) => {
    const f = await debt(raw, a);
    const intents = a.app.get(SandboxOperationIntents);
    const ack = intents.acknowledgeRevocation.bind(intents);
    const race = vi
      .spyOn(intents, "acknowledgeRevocation")
      .mockImplementationOnce(async (...args) => {
        if (change === "allocation")
          await kernelDb(raw)
            .updateTable("device_provider_allocations")
            .set({ state: "retired" })
            .where("device_id", "=", f.deviceId)
            .execute();
        if (change === "index")
          await kernelDb(raw)
            .updateTable("device_provider_stop_evidence")
            .set({ retired_at: new Date() })
            .where("device_id", "=", f.deviceId)
            .execute();
        if (change === "owner")
          await kernelDb(raw)
            .updateTable("sandbox_operation_intents")
            .set({ owner_acknowledged_uncertain: true, outcome_unknown: true })
            .where("operation_id", "=", f.row.operation_id)
            .execute();
        return ack(...args);
      });
    try {
      await f.run();
      expect(race).toHaveBeenCalledOnce();
      expect(await f.state()).toEqual({ acknowledged: false, settled: false });
    } finally {
      race.mockRestore();
    }
  },
);

it("refuses another org's live route on takeover without discharging either operation", async () => {
  const original = await debt(raw, a);
  const other = await debt(raw, b);
  expect(original.orgId).not.toBe(other.orgId);
  original.bind(b, other.host);
  await original.run(b);
  expect(original.stop).not.toHaveBeenCalled();
  expect(other.stop).not.toHaveBeenCalled();
  expect(await original.state()).toEqual({ acknowledged: false, settled: false });
  expect(await other.state()).toEqual({ acknowledged: false, settled: false });

  other.bind(b);
  await Promise.all([original.run(a), other.run(b)]);
  expect(original.stop).toHaveBeenCalledOnce();
  expect(other.stop).toHaveBeenCalledOnce();
  expect(await original.state()).toEqual({ acknowledged: true, settled: true });
  expect(await other.state()).toEqual({ acknowledged: true, settled: true });
});

it("lets a sibling recover an overdue stop when the first replica has no permit", async () => {
  const f = await debt(raw, a);
  f.bind(b);
  const pool = a.app.get(DeviceCleanupAllowance);
  const first = pool.tryAcquire();
  const second = pool.tryAcquire();
  try {
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    await f.run(a);
    expect(f.observe).toHaveBeenCalledWith({ kind: "busy" });
    expect(f.stop).not.toHaveBeenCalled();
    expect(await f.state()).toEqual({ acknowledged: false, settled: false });
    await f.run(b);
    expect(f.stop).toHaveBeenCalledOnce();
    expect(f.stop.mock.calls[0]?.[0].owedAtMs).toBe(f.evidence.stop_owed_at.getTime());
    expect(await f.state()).toEqual({ acknowledged: true, settled: true });
  } finally {
    second?.();
    first?.();
  }
});
