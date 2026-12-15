import { randomUUID } from "node:crypto";
import type { ExtensionContext } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import type { Job } from "bullmq";
import type { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { stopBinding } from "../../src/devices/grant-lifecycle.js";
import { storedResult, wireFrameOf } from "../../src/dial-in/envelope.js";
import {
  deviceLeaseKey,
  deviceReqKey,
  deviceReqTopic,
  deviceResKey,
  deviceResTopic,
  deviceTransportKey,
} from "../../src/dial-in/keys.js";
import { DialInMachines } from "../../src/dial-in/machines.js";
import { DialInRelay } from "../../src/dial-in/relay.js";
import { DeviceTargets } from "../../src/dial-in/targets.js";
import { DeviceCleanupAllowance } from "../../src/extensions/isolated/lanes.js";
import { sha256Hex } from "../../src/identity/hash.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { LockService } from "../../src/infra/lock/lock.service.js";
import { KERNEL_BUS, REDIS } from "../../src/infra/tokens.js";
import { MaintenanceProcessor } from "../../src/runtime/maintenance.js";
import { DeviceStopHost } from "../../src/sandbox/provider-emergency-stop.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { barrier } from "../helpers/managed-background.js";
import { runConfig, startKernelUnscheduled, type TestKernel } from "../helpers/runs.js";
import { debt } from "./provider-emergency-stop.fixture.js";

let pg: TestContainer, redis: TestContainer, kernel: TestKernel, raw: ReturnType<typeof createDb>;
let release: (() => Promise<void>) | undefined;
beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  kernel = await startKernelUnscheduled(
    runConfig({ pg: pg.url, redis: redis.url }, { roles: ["worker"] }),
    ["outbox-relay"],
  );
  raw = createDb(pg.url, 5);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await release?.();
  release = undefined;
});
afterAll(async () => {
  await raw?.destroy();
  await kernel?.close();
  await Promise.all([pg?.stop(), redis?.stop()]);
});

async function setup() {
  const f = await debt(raw, kernel, "device-local", 0);
  const { orgId, accountId, deviceId, epoch, connection, machineId } = f;
  if (!machineId) throw Error("missing machine");
  const host = kernel.app.get(DeviceStopHost);
  delete host.isolated;
  delete host.operation;
  expect(kernel.app.get(DeviceProviders).forDevice("device-local")).toBeUndefined();
  const db = kernelDb(raw);
  await sql`INSERT INTO capybara.memberships(org_id,account_id,role) VALUES(${orgId},${accountId},'owner')`.execute(
    raw,
  );
  const programRunId = randomUUID(),
    token = randomUUID(),
    credential = randomUUID();
  await db
    .updateTable("device_machines")
    .set({ program_run_id: programRunId, credential_hash: sha256Hex(credential) })
    .where("id", "=", machineId)
    .execute();
  const lease = await kernel.app.get(LockService).hold(deviceLeaseKey(deviceId), token, 30000);
  if (!lease) throw Error("missing lease");
  release = () => lease.release();
  const transport = {
    programRunId,
    connectionId: connection.connectionId,
    machineId,
    maxFrameBytes: 65536,
  };
  const publish = (info: typeof transport) =>
    kernel.app
      .get<Redis>(REDIS)
      .set(deviceTransportKey(deviceId, token), JSON.stringify(info), "EX", 30);
  await publish(transport);
  const service = "local-agents.agents",
    placementId = randomUUID(),
    treeId = randomUUID();
  const tree = { service, placementId, treeId },
    stop = { service, placementId, machineId };
  const send = vi.spyOn(kernel.app.get(DialInRelay), "request");
  const answer = async (body: unknown) => {
    const op = (body as { op: string }).op;
    return {
      ok: true,
      result:
        op === "kill" ? { killed: [], stopped: [f.row.tag] } : op === "stopTree" ? tree : stop,
    };
  };
  const holder = async () => {
    const bus = kernel.app.get<ExtensionContext["bus"]>(KERNEL_BUS);
    const store = kernel.app.get<Redis>(REDIS);
    const unsubscribe = await bus.subscribe(deviceReqTopic(deviceId), async () => {
      const item = await store.lpop(deviceReqKey(deviceId));
      if (!item) return;
      const decision = wireFrameOf(item, transport);
      if (!("send" in decision) || decision.send.type !== "req") return;
      const id = decision.send.id;
      const response = storedResult({ id, body: await answer(decision.send.body) }, transport);
      await store.set(deviceResKey(id), JSON.stringify(response), "EX", 30);
      await bus.publish(deviceResTopic(id), response);
    });
    release = async () => {
      await unsubscribe();
      await lease.release();
    };
  };
  const dispatch = () =>
    withOrgScope(orgId, () =>
      kernel.app
        .get(DialInMachines)
        .dispatchGeneration({ machineId, accountId, orgId, deviceId }, credential, false),
    );
  const run = (name: string, data: unknown) =>
    kernel.app.get(MaintenanceProcessor).process({ id: randomUUID(), name, data } as Job);
  const install = async () => {
    await sql`INSERT INTO capybara.device_service_placements(org_id,device_id,account_id,extension,service,placement_id,generation,status,spec,digest,machine_id,epoch,install_dispatched_at)
 VALUES (${orgId},${deviceId},${accountId},'local-agents','agents',${placementId},1,'ready','{}','digest',${machineId},${epoch},now())`.execute(
      raw,
    );
    await sql`INSERT INTO capybara.device_host_services(org_id,device_id,extension,service,placement_id,stop_owed_at)
 VALUES (${orgId},${deviceId},'local-agents','agents',${placementId},clock_timestamp())`.execute(
      raw,
    );
  };
  const oweTree = async () => {
    const id = randomUUID();
    if (!f.row.instance_id) throw Error("missing instance");
    const binding = await db
      .insertInto("device_work_bindings")
      .values({
        id,
        org_id: orgId,
        account_id: accountId,
        device_id: deviceId,
        instance_id: f.row.instance_id,
        machine_id: machineId,
        epoch,
        service,
        placement_id: placementId,
        tree_id: treeId,
        required_scope: "{}",
        status: "running",
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const add = vi.fn(async () => true);
    await db.transaction().execute((tx) => stopBinding(tx, { add }, binding, "fixture"));
    expect(add).toHaveBeenCalledOnce();
    return () =>
      run("device-grant", { orgId, deviceId, id, revision: binding.revision, kind: "stop" });
  };
  const deliver = () => run("device-host-services-stop", { orgId, deviceId });
  const rows = () =>
    db.selectFrom("device_host_services").selectAll().where("device_id", "=", deviceId).execute();
  return {
    holder,
    f,
    db,
    dispatch,
    tree,
    stop,
    publish,
    transport,
    send,
    install,
    oweTree,
    deliver,
    rows,
  };
}

it("drains the original tag and tree without the plugin, then requires an independent host receipt within five seconds", async () => {
  const { holder, f, db, dispatch, tree, stop, send, install, oweTree, deliver, rows } =
    await setup();
  await holder();
  expect(await dispatch()).toBeUndefined();
  await f.run();
  expect(await f.state()).toEqual({ acknowledged: true, settled: true });
  expect(await dispatch()).toBeDefined();
  await install();
  const runTree = await oweTree();
  expect(await dispatch()).toBeUndefined();
  await runTree();
  expect(send.mock.calls[1]?.[1]).toEqual({ op: "stopTree", args: tree });
  expect(
    (
      await sql`SELECT settled_at IS NOT NULL AS verified,settled_at-stop_owed_at < interval '5 seconds' AS timely FROM capybara.device_provider_stop_evidence WHERE device_id=${f.deviceId} AND target_kind='tree'`.execute(
        raw,
      )
    ).rows,
  ).toEqual([{ verified: true, timely: true }]);
  const [owed] = await rows();
  expect(owed).toBeDefined();
  await deliver();
  expect(send.mock.calls[2]?.[1]).toEqual({ op: "service.stopHost", ...stop });
  expect(await rows()).toEqual([]);
  expect(
    (
      await sql`SELECT clock_timestamp()-${owed?.stop_owed_at}::timestamptz < interval '5 seconds' AS timely`.execute(
        raw,
      )
    ).rows,
  ).toEqual([{ timely: true }]);
  expect(await dispatch()).toBeDefined();
  expect(
    await db
      .selectFrom("device_machines")
      .select("revoked_at")
      .where("id", "=", stop.machineId)
      .executeTakeFirst(),
  ).toEqual({ revoked_at: null });
});

it.each(["machineId", "placementId", "service", "tree"] as const)(
  "keeps the host debt on a mismatched %s receipt",
  async (field) => {
    const { holder, f, tree, stop, rows, install, deliver, send, dispatch } = await setup();
    await holder();
    await f.run();
    await install();
    const before = await rows();
    send.mockResolvedValueOnce({
      ok: true,
      result:
        field === "tree"
          ? tree
          : { ...stop, [field]: field === "service" ? "other.agents" : randomUUID() },
    });
    await expect(deliver()).rejects.toThrow();
    expect(await rows()).toEqual(before);
    expect(await dispatch()).toBeUndefined();
    await deliver();
    expect(await rows()).toEqual([]);
    expect(await dispatch()).toBeDefined();
  },
);

it("does not treat detached placement debt or the missing host row as an acknowledgment", async () => {
  const { holder, f, db, stop, rows, install, deliver, send } = await setup();
  await holder();
  await f.run();
  await install();
  const { orgId, deviceId, accountId } = f;
  let replacement: string | undefined;
  send.mockImplementationOnce(async () => {
    const issued = await withOrgScope(orgId, () =>
      kernel.app.get(DialInMachines).issue({
        orgId,
        deviceId,
        accountId,
        name: "replacement",
        os: "linux",
        arch: "arm64",
        programVersion: "1",
      }),
    );
    replacement = issued.machineId;
    return { ok: true, result: stop };
  });
  await expect(deliver()).rejects.toThrow();
  expect(replacement).toBeDefined();
  expect(await rows()).toEqual([]);
  const detached = () =>
    db
      .selectFrom("device_enrollment_debts")
      .select(["service", "machine_id", "placement_id"])
      .where("device_id", "=", deviceId)
      .execute();
  expect(await detached()).toContainEqual({
    service: stop.service,
    machine_id: stop.machineId,
    placement_id: stop.placementId,
  });
  await deliver();
  expect(await detached()).toHaveLength(1);
});

it("fences the exact tree and the shared cleanup slots while the socket changes", async () => {
  const { holder, f, db, tree, rows, install, oweTree, send, dispatch, publish, transport } =
    await setup();
  await holder();
  await f.run();
  await install();
  const run = await oweTree();
  const allowance = kernel.app.get(DeviceCleanupAllowance);
  const a = allowance.tryAcquire(),
    b = allowance.tryAcquire();
  try {
    await expect(run()).rejects.toThrow();
    expect(send).toHaveBeenCalledOnce();
  } finally {
    a?.();
    b?.();
  }
  send.mockResolvedValueOnce({ ok: true, result: { ...tree, treeId: randomUUID() } });
  await expect(run()).rejects.toThrow();
  send.mockImplementationOnce(async () => {
    await publish({ ...transport, connectionId: randomUUID() });
    return { ok: true, result: tree };
  });
  await expect(run()).rejects.toThrow();
  expect(await dispatch()).toBeUndefined();
  expect(await rows()).toHaveLength(1);
  expect(
    await db
      .selectFrom("device_provider_stop_evidence")
      .select(["settled_at", "retired_at"])
      .where("device_id", "=", f.deviceId)
      .where("target_kind", "=", "tree")
      .execute(),
  ).toEqual([{ settled_at: null, retired_at: null }]);
});

it("opens the reconnect gate for an exact tree receipt independently of a host stop", async () => {
  const { holder, f, db, install, oweTree, dispatch, rows } = await setup();
  await holder();
  await f.run();
  await install();
  await db
    .updateTable("device_host_services")
    .set({ stop_owed_at: null })
    .where("device_id", "=", f.deviceId)
    .execute();
  const run = await oweTree();
  expect(await dispatch()).toBeUndefined();
  await run();
  expect(await dispatch()).toBeDefined();
  expect(await rows()).toHaveLength(1);
});

it("refuses another machine on the lease and never settles killed-only replies", async () => {
  const { f, send, publish, transport, dispatch } = await setup();
  await publish({ ...transport, machineId: randomUUID() });
  await f.run();
  expect(send).not.toHaveBeenCalled();
  await publish(transport);
  send.mockResolvedValueOnce({ ok: true, result: { killed: [f.row.tag], stopped: [] } });
  await f.run();
  expect(send).toHaveBeenCalledOnce();
  expect(await f.state()).toEqual({ acknowledged: false, settled: false });
  expect(await dispatch()).toBeUndefined();
});

it.each(["placement", "mark"])(
  "preserves the replacement host %s while the old reply is pending",
  async (field) => {
    const { holder, f, install, rows, stop, send, deliver } = await setup();
    await holder();
    await f.run();
    await install();
    send.mockImplementationOnce(async () => {
      if (field === "placement") {
        await sql`UPDATE capybara.device_host_services SET placement_id=${randomUUID()} WHERE device_id=${f.deviceId}`.execute(
          raw,
        );
      } else
        await sql`UPDATE capybara.device_host_services SET stop_owed_at=clock_timestamp() WHERE device_id=${f.deviceId}`.execute(
          raw,
        );
      return { ok: true, result: stop };
    });
    await expect(deliver()).rejects.toThrow();
    expect(await rows()).toHaveLength(1);
  },
);

it("aborts the relay within the remaining original budget and refuses a late host reply", async () => {
  const { holder, f, install, rows, stop, send, deliver } = await setup();
  await holder();
  await f.run();
  await install();
  await sql`UPDATE capybara.device_host_services SET stop_owed_at=clock_timestamp() - interval '3 seconds' WHERE device_id=${f.deviceId}`.execute(
    raw,
  );
  const before = await rows();
  let observed: AbortSignal | undefined;
  send.mockImplementationOnce(async (_id, _body, options) => {
    const signal = options?.signal;
    if (!signal) throw Error("missing abort");
    observed = signal;
    await new Promise<void>((resolve) =>
      signal.addEventListener("abort", () => resolve(), { once: true }),
    );
    return { ok: true, result: stop };
  });
  const start = performance.now();
  await expect(deliver()).rejects.toThrow();
  expect(observed?.aborted).toBe(true);
  expect(performance.now() - start).toBeLessThan(3000);
  expect(await rows()).toEqual(before);
  await deliver();
  expect(await rows()).toEqual([]);
});

it.each(["Redis pin", "relay"] as const)(
  "holds the cleanup permit after timeout until the pending %s finishes",
  async (stage) => {
    const { f, send } = await setup();
    const pool = kernel.app.get(DeviceCleanupAllowance);
    const release = pool.tryAcquire();
    expect(release).toBeDefined();
    const entered = barrier(),
      resume = barrier(),
      late = barrier();
    f.observe.mockImplementation(({ kind }) => {
      if (kind === "late") late.resolve();
    });
    if (stage === "Redis pin") {
      vi.spyOn(kernel.app.get(DeviceTargets), "cleanup").mockImplementationOnce(async () => {
        entered.resolve();
        await resume.promise;
        return null;
      });
    } else {
      send.mockImplementationOnce(async () => {
        entered.resolve();
        await resume.promise;
        return { ok: true, result: { killed: [], stopped: [f.row.tag] } };
      });
    }
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const delivery = f.run();
      await entered.promise;
      await vi.advanceTimersByTimeAsync(4500);
      await delivery;
      expect(f.observe).toHaveBeenCalledWith({ kind: "overdue" });
      const extra = pool.tryAcquire();
      extra?.();
      expect(extra).toBeUndefined();
      expect(f.observe).not.toHaveBeenCalledWith({ kind: "late" });
      resume.resolve();
      await late.promise;
      expect(f.observe.mock.calls.filter(([event]) => event.kind === "late")).toHaveLength(1);
      const available = pool.tryAcquire();
      available?.();
      expect(available).toBeDefined();
      expect(await f.state()).toEqual({ acknowledged: false, settled: false });
      expect(send).toHaveBeenCalledTimes(stage === "relay" ? 1 : 0);
    } finally {
      resume.resolve();
      release?.();
      vi.useRealTimers();
    }
  },
);
