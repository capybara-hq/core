import { randomUUID } from "node:crypto";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BackgroundTaskFinisher } from "../../src/background/finish.js";
import { BackgroundTaskPollJob } from "../../src/background/poll.job.js";
import { BackgroundTaskStopper } from "../../src/background/stop.js";
import { BackgroundTaskStore } from "../../src/background/store.js";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { EventLog } from "../../src/conversations/event-log.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { ConversationDevices } from "../../src/devices/conversation-devices.js";
import { DevicesService } from "../../src/devices/devices.service.js";
import type { Account, AccountsService } from "../../src/identity/accounts.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import type { LockService } from "../../src/infra/lock/lock.service.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { createLogger } from "../../src/log.js";
import { SandboxLeases } from "../../src/sandbox/leases.js";
import { SandboxOperationIntents } from "../../src/sandbox/operation-intents.js";
import { SandboxOperationReconcileJob } from "../../src/sandbox/operation-reconcile.job.js";
import { PermissionCeilingWrites } from "../../src/sandbox/permission-ceiling-writes.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { SandboxService } from "../../src/sandbox/sandbox.service.js";
import { runInBackgroundManaged } from "../../src/tools/builtins/sandbox/bash.js";
import { truncateTables } from "../helpers/db.js";
import { accountsFor } from "../helpers/identity.js";
import {
  barrier,
  MANAGED_GENERATION,
  MANAGED_PROVIDER,
  managedTaskFixture,
  textOf,
} from "../helpers/managed-background.js";
import { MODEL_PLUGINS_CONFIG } from "../helpers/model-plugins.js";
import { startKernel, type TestKernel } from "../helpers/runs.js";

/**
 * Managed background task lifetime across two replicas (permission runtime cutover phase 8.3):
 * two kernels on one database and Redis read, poll, stop and revoke the same exact-ref task at
 * the same time. The finish is one conditional update in its event's transaction, so exactly one
 * `background_task_finished` is written, the byte cursor only moves forward by delivered bytes,
 * and a start dispatched on one replica is never re-sent by the other's recovery.
 */

const PW = "correct horse battery";

let pgc: TestContainer;
let rd: TestContainer;
let a: TestKernel;
let b: TestKernel;
let raw: ReturnType<typeof createDb>;
let redis: Redis;
let accounts: AccountsService;
let owner: Account;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  const config = KernelConfigSchema.parse({
    db: { url: pgc.url, poolMax: 6 },
    redis: { url: rd.url },
    masterKey: Buffer.alloc(32, 7).toString("base64"),
    marketplaces: { official: { enabled: false } },
    http: { port: 0 },
    roles: ["api"],
    ...MODEL_PLUGINS_CONFIG,
  });
  a = await startKernel(config, { env: {}, logger: createLogger("error", { write: () => {} }) });
  b = await startKernel(config, { env: {}, logger: createLogger("error", { write: () => {} }) });
  raw = createDb(pgc.url, 6);
  redis = new Redis(rd.url);
  accounts = accountsFor(kernelDb(raw));
});
afterAll(async () => {
  await b?.close();
  await a?.close();
  redis?.disconnect();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});
beforeEach(async () => {
  await truncateTables(raw, "capybara.accounts, capybara.orgs, capybara.audit_events");
  await redis.flushdb();
  owner = await accounts.createLocal({ login: "owner", password: PW, displayName: "Owner" });
});

const fixture = (launch = true) =>
  managedTaskFixture({
    kernels: [a, b],
    raw,
    login: "owner",
    password: PW,
    accountId: owner.id,
    launch,
  });

const poller = (k: TestKernel) =>
  new BackgroundTaskPollJob(
    k.app.get(BackgroundTaskStore),
    k.app.get(BackgroundTaskFinisher),
    k.app.get(EventLog),
    k.app.get(SandboxService),
    k.app.get(KernelConfigService),
    {} as LockService,
    createLogger("error", { write: () => {} }),
    k.app.get(BackgroundTaskStopper),
  );

const reconciler = (k: TestKernel) =>
  new SandboxOperationReconcileJob(
    k.app.get(SandboxOperationIntents),
    k.app.get(DeviceProviders),
    k.app.get(BackgroundTaskStore),
    k.app.get(BackgroundTaskStopper),
    k.app.get(SandboxLeases),
  );

const revokeOperation = (k: TestKernel, f: { orgId: string; operationId: string }) =>
  withOrgScope(f.orgId, () => reconciler(k).revoke(f.operationId));

const revokeDevice = ({ orgId, deviceId }: { orgId: string; deviceId: string }) =>
  withOrgScope(orgId, () =>
    a.app.get(TransactionHost).run(async () => {
      const ceiling = a.app.get(PermissionCeilingWrites);
      const subject = { orgId, deviceId };
      await ceiling.lock(subject, "device");
      await ceiling.publishLocked(subject, "device");
    }),
  );

/** Holds the next `n` output reads until all of them arrived (both replicas read at once). */
function holdReads(f: Awaited<ReturnType<typeof fixture>>, n: number) {
  const all = barrier();
  let arrived = 0;
  f.provider.state.beforeRead = async () => {
    if (arrived >= n) return;
    arrived++;
    if (arrived === n) all.resolve();
    await all.promise;
  };
}

describe("managed background tasks across two replicas", () => {
  it("concurrent TaskOutput reads of an exited task finish it once and deliver every byte", async () => {
    const f = await fixture();
    const body = `${Array.from({ length: 300 }, (_, i) => `line ${i}`).join("\n")}\n`;
    f.provider.write(body);
    f.provider.exit(0);
    holdReads(f, 2);
    const [ra, rb] = await Promise.all([f.taskOutput({}, a), f.taskOutput({}, b)]);
    // concurrent readers both deliver the unread bytes; the cursor only moves forward
    expect(textOf(ra)).toContain("line 299");
    expect(textOf(rb)).toContain("line 299");
    expect(Number((await f.taskRow()).read_offset)).toBe(Buffer.byteLength(body));
    const events = await f.finishedEvents();
    expect(events).toHaveLength(1);
    expect((events[0]?.payload as { reported: boolean } | undefined)?.reported).toBe(true);
    expect(await f.taskRow()).toMatchObject({ status: "completed", launch_state: "terminal" });
  });

  it("a poll on one replica and a TaskStop on the other write one finish", async () => {
    const f = await fixture();
    f.provider.write("done\n");
    f.provider.exit(0);
    const [polled] = await Promise.all([poller(b).pollOnce(), f.taskStop(a)]);
    expect(polled).toBeLessThanOrEqual(1);
    expect(await f.finishedEvents()).toHaveLength(1);
    expect((await f.taskRow()).status).toBe("completed");
  });

  it("two replicas applying the same owed cancellation stop it once by its exact ref", async () => {
    const f = await fixture();
    f.provider.only().stopAs = "cancel-pending";
    expect(textOf(await f.taskStop(a))).toMatch(/stop requested/);
    f.provider.only().stopAs = "stopped";
    const [na, nb] = await Promise.all([poller(a).pollOnce(), poller(b).pollOnce()]);
    expect(na + nb).toBe(1);
    expect(f.provider.calls.stop).toHaveLength(2);
    expect(await f.finishedEvents()).toHaveLength(1);
    expect(await f.taskRow()).toMatchObject({ status: "stopped", launch_state: "terminal" });
  });

  it("a revocation written on one replica is applied by the other's poller, exactly once", async () => {
    const f = await fixture();
    await revokeDevice(f);
    expect((await f.intent()).state).toBe("revoked");
    const [na, nb] = await Promise.all([poller(a).pollOnce(), poller(b).pollOnce()]);
    expect(na + nb).toBe(1);
    expect(f.provider.calls.stop).toEqual([f.provider.only().ref.tag]);
    expect(await f.taskRow()).toMatchObject({ status: "stopped", launch_state: "terminal" });
    expect(await f.finishedEvents()).toHaveLength(1);
  });

  it("two replicas settle a destroyed incarnation once and preserve a person's stop", async () => {
    const f = await fixture();
    f.provider.only().stopAs = "cancel-pending";
    const stopped = await f.req({
      method: "POST",
      url: `/api/v1/orgs/${f.orgId}/conversations/${f.conversationId}/background-tasks/${f.taskId}/stop`,
    });
    expect(stopped.statusCode).toBe(200);
    await revokeDevice(f);
    await f.db
      .insertInto("device_instance_destructions")
      .values({
        device_id: f.deviceId,
        provider: MANAGED_PROVIDER,
        confirmed: true,
        instance_generation: String(MANAGED_GENERATION),
      })
      .execute();
    // Destruction cannot confirm a stop. Only a later durable receipt settles it.
    await revokeOperation(a, f);
    expect((await f.intent()).revoke_acknowledged).toBe(false);
    f.provider.only().stopAs = "stopped";
    const writes = [a, b].map((k) => vi.spyOn(k.app.get(OutboxService), "add"));
    await Promise.all([revokeOperation(a, f), revokeOperation(b, f)]);
    await revokeOperation(a, f);
    expect(await f.intent()).toMatchObject({ state: "revoked", revoke_acknowledged: true });
    expect(await f.taskRow()).toMatchObject({
      status: "stopped",
      launch_state: "terminal",
    });
    expect((await f.finishedEvents()).map((e) => e.payload)).toEqual([
      expect.objectContaining({ status: "stopped", stoppedBy: "person", reported: false }),
    ]);
    expect(new Set(f.provider.calls.stop)).toEqual(new Set([f.provider.only().ref.tag]));
    const jobs = writes.flatMap((spy) => spy.mock.calls.map(([job]) => job.name));
    expect(jobs).not.toContain("ensure-run");
    for (const spy of writes) spy.mockRestore();
  });

  it("a person claiming a destroyed task before its finish commits suppresses the wake", async () => {
    const f = await fixture();
    await revokeDevice(f);
    await f.db
      .insertInto("device_instance_destructions")
      .values({
        device_id: f.deviceId,
        provider: MANAGED_PROVIDER,
        confirmed: true,
        instance_generation: String(MANAGED_GENERATION),
      })
      .execute();
    const finisher = a.app.get(BackgroundTaskFinisher);
    const finish = finisher.finish.bind(finisher);
    const entered = barrier();
    const resume = barrier();
    const intercepted = vi.spyOn(finisher, "finish").mockImplementationOnce(async (...args) => {
      entered.resolve();
      await resume.promise;
      return finish(...args);
    });
    const settling = revokeOperation(a, f);
    try {
      await Promise.race([
        entered.promise,
        settling.then(() => {
          throw new Error("No finish attempted");
        }),
      ]);
      await withOrgScope(f.orgId, () =>
        b.app.get(BackgroundTaskStore).requestCancel(f.taskId, "person", false),
      );
    } finally {
      resume.resolve();
      await settling;
      intercepted.mockRestore();
    }
    expect((await f.finishedEvents()).map((event) => event.payload)).toEqual([
      expect.objectContaining({ status: "stopped", stoppedBy: "person" }),
    ]);
  });

  it("an HTTP read on one replica ends at its probed total while the other reads and finishes", async () => {
    const f = await fixture();
    f.provider.write("first part\n");
    // both replicas probe first; the output grows before either reads its range
    const probes = barrier();
    let reads = 0;
    f.provider.state.beforeRead = async () => {
      reads++;
      if (reads === 2) probes.resolve();
      if (reads <= 2) await probes.promise;
    };
    const http = f.req({
      method: "GET",
      url: `/api/v1/orgs/${f.orgId}/conversations/${f.conversationId}/background-tasks/${f.taskId}/output`,
    });
    const tool = (async () => {
      const r = await f.taskOutput({}, b);
      f.provider.write("GROWN\nsecond part\n");
      f.provider.exit(0);
      return r;
    })();
    const [res, out] = await Promise.all([http, tool]);
    expect(res.statusCode).toBe(200);
    expect((res.json() as { text: string }).text).toBe("first part\n");
    expect(textOf(out)).toContain("first part");
    expect(textOf(out)).not.toContain("GROWN");
    f.provider.state.beforeRead = undefined;
    const rest = textOf(await f.taskOutput({}, a));
    expect(rest).toContain("GROWN");
    expect(rest).toContain("second part");
    expect(await f.finishedEvents()).toHaveLength(1);
    expect(Number((await f.taskRow()).read_offset)).toBe(
      Buffer.byteLength("first part\nGROWN\nsecond part\n"),
    );
  });

  it("recovery on one replica never re-sends a start the other replica is still dispatching", async () => {
    const f = await fixture(false);
    const entered = barrier();
    const release = barrier();
    f.provider.state.beforeStart = async () => {
      entered.resolve();
      await release.promise;
    };
    const launch = withOrgScope(f.orgId, async () =>
      runInBackgroundManaged(f.depsOf(a), await f.ctxFor(), {
        command: "npm run dev",
        description: "Serve",
        run_in_background: true,
      }),
    );
    try {
      await Promise.race([
        entered.promise,
        launch.then(() => {
          throw new Error("The launch ended before dispatch");
        }),
      ]);
      expect((await f.intent()).state).toBe("dispatching");
      await withOrgScope(f.orgId, () => reconciler(b).reconcile(f.operationId));
      expect(f.provider.calls.start).toBe(1);
    } finally {
      release.resolve();
      await Promise.allSettled([launch]);
    }
    expect(textOf(await launch)).toContain("Output:");
    expect(f.provider.executions.size).toBe(1);
    expect(await f.taskRow()).toMatchObject({ launch_state: "acknowledged" });
    expect((await f.intent()).state).toBe("background-running");
  });

  it("a TaskOutput on one replica and a poll on the other settle an applied cancellation once, stopped", async () => {
    const f = await fixture();
    f.provider.only().stopAs = "cancel-pending";
    await f.taskStop(a);
    f.provider.applyPendingCancel();
    await Promise.all([f.taskOutput({}, a), poller(b).pollOnce()]);
    const events = await f.finishedEvents();
    expect(events).toHaveLength(1);
    expect((events[0]?.payload as { status: string } | undefined)?.status).toBe("stopped");
  });
});

it("blocks late binding and a concurrent child wake on separate replicas before provisioning", async () => {
  const f = await fixture(false);
  const { orgId, conversationId: id, agentId } = f;
  await f.db
    .updateTable("conversations")
    .set({ device_id: null, device_policy: "none" })
    .where("id", "=", id)
    .execute();
  const child = randomUUID();
  await f.db
    .insertInto("conversations")
    .values({
      id: child,
      org_id: orgId,
      account_id: owner.id,
      agent_id: agentId,
      kind: "subagent",
      source: "subagent",
      parent_conversation_id: id,
      subagent_type: "general",
      subagent_depth: 1,
    })
    .execute();
  const spies = [a, b].map((k) => vi.spyOn(k.app.get(DevicesService), "ensureDefault"));
  try {
    await withOrgScope(orgId, async () => {
      const left = a.app.get(ConversationDevices),
        right = b.app.get(ConversationDevices);
      expect(await right.usableNow(orgId, child)).toBe(false);
      const refused = {
        details: [{ reason: "device_policy_none", action: "start_new_chat_with_device" }],
      };
      await Promise.all([
        expect(left["bind"](orgId, id, f.deviceId)).rejects.toMatchObject(refused),
        expect(right.forTool(orgId, child)).rejects.toMatchObject(refused),
      ]);
      expect(await left.reviewFacts(orgId, id, child)).toBeNull();
    });
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect(
      await f.db
        .selectFrom("conversations")
        .select("device_id")
        .where("id", "in", [id, child])
        .execute(),
    ).toEqual([{ device_id: null }, { device_id: null }]);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
});

it("does not probe or dispatch a retained task after the root denies device work", async () => {
  const f = await fixture();
  await f.db
    .updateTable("conversations")
    .set({ device_id: null, device_policy: "none" })
    .where("id", "=", f.conversationId)
    .execute();
  const sandbox = b.app.get(SandboxService);
  const probe = vi.spyOn(sandbox, "availableFor");
  try {
    expect(await poller(b).pollOnce()).toBe(0);
    expect(probe).not.toHaveBeenCalled();
    expect((await f.taskRow()).status).toBe("running");
  } finally {
    probe.mockRestore();
  }
});
