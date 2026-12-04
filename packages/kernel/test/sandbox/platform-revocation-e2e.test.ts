import { randomUUID } from "node:crypto";
import { DEFAULT_SANDBOX_ROOTS, type DeviceProvider } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { BackgroundTaskStore } from "../../src/background/store.js";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { PermissionProfilesService } from "../../src/conversations/permission-profiles.service.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import type { Account } from "../../src/identity/accounts.js";
import { SettingsService } from "../../src/identity/settings.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { OUTBOX_DISPATCH_FAILS } from "../../src/infra/outbox/outbox.dispatcher.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { createLogger } from "../../src/log.js";
import { MAINTENANCE_QUEUE_NAME } from "../../src/runtime/maintenance-queue.js";
import { HOLDER_REVOKE, SandboxOperationIntents } from "../../src/sandbox/operation-intents.js";
import { SandboxOperationReconcileJob } from "../../src/sandbox/operation-reconcile.job.js";
import { MANAGED_REVOKE_ATTEMPTS, OPERATION_REVOKE } from "../../src/sandbox/operation-revoke.js";
import { PermissionCeilingWrites } from "../../src/sandbox/permission-ceiling-writes.js";
import { PermissionFacts } from "../../src/sandbox/permission-facts.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { SandboxService } from "../../src/sandbox/sandbox.service.js";
import { runInBackgroundManaged } from "../../src/tools/builtins/sandbox/bash.js";
import { truncateTables } from "../helpers/db.js";
import { accountsFor } from "../helpers/identity.js";
import {
  barrier,
  managedOutputProvider,
  managedTaskFixture,
} from "../helpers/managed-background.js";
import { MODEL_PLUGINS_CONFIG } from "../helpers/model-plugins.js";
import { drainOutbox } from "../helpers/outbox.js";
import { startKernel, type TestKernel, waitFor } from "../helpers/runs.js";
import { seedDevice } from "../helpers/sandbox.js";
import { seedConversation } from "../helpers/tool-fixtures.js";

/**
 * B3 evidence end to end (permission activation B-6): the platform's network ceiling narrowed to
 * the allowlist by the super admin (approval-only profiles: Full access runs in the sandbox, on
 * the device's open network) goes through the real writer (`SettingsService` →
 * `PermissionCeilingWrites`), its outbox row, the outbox relay and the maintenance worker's
 * revoke, to the exact `backgroundStop` of the open-network task by its recorded ref. Allowlist
 * work keeps its grant. A duplicate delivery of
 * the same revoke (again, or two at once) changes nothing. Stop before start: a revocation landing
 * before the start is dispatched never sends it; one landing while the start is in flight stops it
 * by its ref once known. A crashed holder's revocation is durable too (W5-P3a): owed in an outbox
 * row before its holder record is forgotten, it reaches the device by operation id even when the
 * inline revoke fails once on a database error; nothing is ever killed broadly.
 */

const PW = "correct horse battery";

let pgc: TestContainer;
let rd: TestContainer;
let k: TestKernel;
let raw: ReturnType<typeof createDb>;
let owner: Account;
let ownerLogin: string;
let admin: Account;
/** The maintenance queue as BullMQ holds it: a finished revoke job is gone (removeOnComplete). */
let maintenance: Queue;
/** While true, `OUTBOX_DISPATCH_FAILS` holds outbox dispatch to the maintenance queue. */
let holdMaintenance = false;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  k = await startKernel(
    KernelConfigSchema.parse({
      db: { url: pgc.url, poolMax: 8 },
      redis: { url: rd.url },
      masterKey: Buffer.alloc(32, 7).toString("base64"),
      marketplaces: { official: { enabled: false } },
      http: { port: 0 },
      roles: ["api", "worker"],
      // the poller never applies a cancellation here: only the revoke worker does
      sandbox: { background: { pollSeconds: 3600 } },
      ...MODEL_PLUGINS_CONFIG,
    }),
    {
      env: {},
      logger: createLogger("error", { write: () => {} }),
      overrides: [
        {
          provide: OUTBOX_DISPATCH_FAILS,
          useValue: (queue: string) => holdMaintenance && queue === MAINTENANCE_QUEUE_NAME,
        },
      ],
    },
  );
  raw = createDb(pgc.url, 4);
  maintenance = new Queue(MAINTENANCE_QUEUE_NAME, {
    connection: new Redis(rd.url, { maxRetriesPerRequest: null }),
  });
});
afterAll(async () => {
  await maintenance?.close();
  await k?.close();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});
beforeEach(async () => {
  holdMaintenance = false;
  await truncateTables(
    raw,
    "capybara.accounts, capybara.orgs, capybara.audit_events, capybara.deployment_settings, capybara.outbox",
  );
  const accounts = accountsFor(kernelDb(raw));
  ownerLogin = `owner-${randomUUID().slice(0, 8)}`;
  owner = await accounts.createLocal({
    login: ownerLogin,
    password: PW,
    displayName: "Owner",
  });
  admin = await accounts.createLocal({
    login: `admin-${randomUUID().slice(0, 8)}`,
    password: PW,
    displayName: "Admin",
    superAdmin: true,
  });
});

/**
 * The device's provider allows work outside the sandbox and enforces the open network; the
 * conversation consents to Full on it, so its commands run sandboxed on the open public network.
 */
async function fullAccessFixture() {
  const provider = managedOutputProvider();
  const support = provider.impl.permissionSupport?.bind(provider.impl);
  if (!support) throw new Error("the managed provider reports no permission support");
  provider.impl.permissionSupport = async (h, signal) => ({
    ...(await support(h, signal)),
    network: { openPublic: true, allowlist: true, perOperationHosts: true },
  });
  const f = await managedTaskFixture({
    kernels: [k],
    raw,
    login: ownerLogin,
    password: PW,
    accountId: owner.id,
    launch: false,
    provider,
  });
  const preview = await withOrgScope(f.orgId, () =>
    k.app.get(PermissionFacts).scope(f.orgId, f.deviceId, null, null),
  );
  if (!preview.scopeRevision) throw new Error("the fixture device has no Full scope");
  const { revision } = await withOrgScope(f.orgId, () =>
    k.app.get(PermissionProfilesService).set(f.orgId, f.conversationId, owner.id, {
      profile: "full-access",
      consentScopeRevision: preview.scopeRevision,
      expectedRevision: 0,
    }),
  );
  const intent = (operationId = f.operationId) =>
    f.db
      .selectFrom("sandbox_operation_intents")
      .selectAll()
      .where("operation_id", "=", operationId)
      .executeTakeFirstOrThrow();
  const taskOf = (id: string) =>
    f.db.selectFrom("background_tasks").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
  return { ...f, intent, taskOf, profileRevision: revision };
}

/** The super admin narrows the platform's network ceiling to the allowlist (the real writer). */
const platformNetworkNarrowed = () =>
  asPlatform("Set the platform network ceiling", () =>
    k.app.get(SettingsService).update({ devicesNetwork: { ceiling: "allowlist" } }, admin.id),
  );

const revokeJobId = (operationId: string, suffix = "") =>
  `sandbox-operation-revoke-${operationId}${suffix}`;

/**
 * Waits until the revoke job `jobId` has run: its outbox row was relayed (the job added), then
 * the BullMQ job is gone (it completed: maintenance jobs are removed on completion).
 */
async function revokeJobRan(jobId: string): Promise<void> {
  await drainOutbox(k.app, { jobId });
  await waitFor(
    async () => (await maintenance.getJob(jobId)) == null,
    30_000,
    `the revoke job ${jobId} ran`,
  );
}

/** Adds one more delivery of the revoke of `operationId` under `jobId` (committed at once). */
const redeliver = (operationId: string, jobId: string) =>
  k.app.get(TransactionHost).run(() =>
    k.app.get(OutboxService).add({
      queue: "cap-kernel-maintenance",
      name: "sandbox-operation-revoke",
      jobId,
      data: { operationId },
    }),
  );

it("a platform network narrowing reaches the exact backgroundStop through the outbox and the worker", async () => {
  const f = await fullAccessFixture();
  await withOrgScope(f.orgId, async () =>
    runInBackgroundManaged(f.depsOf(k), await f.ctxFor(), {
      command: "npm run dev",
      description: "Serve",
      run_in_background: true,
    }),
  );
  expect((await f.intent()).scope).toMatchObject({
    profile: "full-access",
    network: { kind: "open-public" },
  });
  expect(await f.taskRow()).toMatchObject({ status: "running", launch_state: "acknowledged" });
  const ref = f.provider.only().ref;

  await asPlatform("Inspect the platform setting transaction", () =>
    k.app.get(TransactionHost).run(async () => {
      await platformNetworkNarrowed();
      // inside the writer's transaction: the intent revoked, the task's cancellation owed and the
      // revoke queued as an outbox row; nothing can reach the device before the commit
      const tx = k.app.get(KernelDb);
      const intent = await tx
        .selectFrom("sandbox_operation_intents")
        .select(["state", "revoke_acknowledged"])
        .where("operation_id", "=", f.operationId)
        .executeTakeFirstOrThrow();
      expect(intent).toEqual({ state: "revoked", revoke_acknowledged: false });
      const task = await tx
        .selectFrom("background_tasks")
        .select("launch_state")
        .where("operation_id", "=", f.operationId)
        .executeTakeFirstOrThrow();
      expect(task.launch_state).toBe("cancel-pending");
      const queued = await tx
        .selectFrom("outbox")
        .select(["job_name", "job_id"])
        .where("job_name", "=", "sandbox-operation-revoke")
        .execute();
      expect(queued).toEqual([
        {
          job_name: "sandbox-operation-revoke",
          job_id: `sandbox-operation-revoke-${f.operationId}`,
        },
      ]);
      expect(f.provider.calls.stop).toEqual([]);
    }),
  );

  // the relay hands it to the maintenance queue; only the worker's revoke acknowledges it
  await revokeJobRan(revokeJobId(f.operationId));
  expect(await f.intent()).toMatchObject({ revoke_acknowledged: true });
  expect(f.provider.calls.stop).toEqual([{ graceMs: 5000 }]);
  expect(f.provider.only()).toMatchObject({ ref, cancelled: true });
  expect(await f.taskRow()).toMatchObject({ status: "stopped", launch_state: "terminal" });
  expect(await f.finishedEvents()).toHaveLength(1);

  // the same revoke delivered again (same job id) is harmless once it has run: no second stop,
  // no second finish
  await redeliver(f.operationId, revokeJobId(f.operationId));
  await revokeJobRan(revokeJobId(f.operationId));
  expect(f.provider.calls.stop).toHaveLength(1);
  expect(await f.finishedEvents()).toHaveLength(1);
  expect(await f.intent()).toMatchObject({ state: "revoked", revoke_acknowledged: true });
  expect(await f.taskRow()).toMatchObject({ status: "stopped", launch_state: "terminal" });
});

it("a revocation that arrives before the start is acknowledged stops it by its ref once known", async () => {
  const f = await fullAccessFixture();
  const entered = barrier();
  const release = barrier();
  f.provider.state.beforeStart = async () => {
    entered.resolve();
    await release.promise;
  };
  const launch = withOrgScope(f.orgId, async () =>
    runInBackgroundManaged(f.depsOf(k), await f.ctxFor(), {
      command: "npm run dev",
      description: "Serve",
      run_in_background: true,
    }),
  );
  await entered.promise;
  expect((await f.intent()).state).toBe("dispatching");

  await platformNetworkNarrowed();
  // dispatched but unacknowledged: revoked with an unknown outcome, the exact revoke owed
  expect(await f.intent()).toMatchObject({ state: "revoked", outcome_unknown: true });
  await revokeJobRan(revokeJobId(f.operationId));
  // the worker applied the operation's tombstone; with no ref yet no backgroundStop was sent
  expect(await f.intent()).toMatchObject({ state: "revoked", revoke_acknowledged: true });
  expect(f.provider.calls.stop).toEqual([]);

  // the start returns: its ref joins the owed cancellation, which the worker applies exactly
  release.resolve();
  await expect(launch).rejects.toThrow(/is being stopped/);
  expect(f.provider.calls.start).toBe(1);
  // the acknowledgement owes the exact revoke of the attached ref under its own job
  await revokeJobRan(revokeJobId(f.operationId, "-ack"));
  expect(f.provider.calls.stop).toEqual([{ graceMs: 5000 }]);
  expect(f.provider.only().cancelled).toBe(true);
  expect(await f.taskRow()).toMatchObject({ status: "stopped", launch_state: "terminal" });
  expect(await f.intent()).toMatchObject({ revoke_acknowledged: true });
  expect(f.provider.executions.size).toBe(1);
});

// final review M1: a start revoked while its ref is unknown ends its task `lost` / `terminal`;
// a ref arriving later is no proof the process ended, so its exact stop runs before the
// revocation is acknowledged
it.each([
  ["a dead holder's revocation", "holder"],
  ["an abandoned unknown launch", "abandon"],
] as const)(
  "%s: a late ref is stopped exactly before the revocation is acknowledged",
  async (_name, how) => {
    const f = await fullAccessFixture();
    const entered = barrier();
    const release = barrier();
    f.provider.state.beforeStart = async () => {
      entered.resolve();
      await release.promise;
    };
    const launch = withOrgScope(f.orgId, async () =>
      runInBackgroundManaged(f.depsOf(k), await f.ctxFor(), {
        command: "npm run dev",
        description: "Serve",
        run_in_background: true,
      }),
    );
    await entered.promise;
    const dispatching = await f.intent();
    expect(dispatching.state).toBe("dispatching");
    const intents = k.app.get(SandboxOperationIntents);
    // the dispatcher's lease lapsed: an acquirer revokes its holder (or the launch is given up)
    if (how === "holder")
      await withOrgScope(f.orgId, () =>
        intents.revokeHolders(f.deviceId, [dispatching.holder_token ?? ""]),
      );
    else
      await withOrgScope(f.orgId, () => intents.abandonBackgroundLaunch(f.operationId, "expired"));
    expect(await f.taskRow()).toMatchObject({ status: "lost", launch_state: "terminal" });
    // the first revoke runs before the ref is known: only the operation's tombstone
    await revokeJobRan(revokeJobId(f.operationId, how === "holder" ? "" : "-expired"));
    expect(f.provider.calls.stop).toEqual([]);

    // the late ref joins the owed cancellation; acknowledging needs a verified stop by that ref
    const order: string[] = [];
    const stop = f.provider.impl.background?.stop.bind(f.provider.impl.background);
    if (!stop || !f.provider.impl.background) throw new Error("no background stop");
    f.provider.impl.background.stop = async (...args: Parameters<typeof stop>) => {
      order.push("stop");
      return stop(...args);
    };
    const acknowledge = intents.acknowledgeRevocation.bind(intents);
    const ack = vi.spyOn(intents, "acknowledgeRevocation").mockImplementation(async (id) => {
      order.push("acknowledge");
      return acknowledge(id);
    });
    try {
      release.resolve();
      // the process may have started before its launch was revoked: the call never claims that
      // nothing runs, says it is being stopped and to check its effects
      const err = (await launch.catch((e: unknown) => e)) as Error;
      expect(err).toBeInstanceOf(Error);
      expect(err.message).not.toMatch(/was not started|Nothing runs/);
      expect(err.message).toMatch(
        /^Background task \S+ \("Serve"\) may have started before its launch was (revoked|given up) \(.+\); any process it started is being stopped and will not keep running, but it may already have had effects\. Check them before calling Bash again as a new call\.$/,
      );
      expect(await f.intent()).toMatchObject({ state: "revoked", revoke_acknowledged: false });
      await revokeJobRan(revokeJobId(f.operationId, "-ack"));
    } finally {
      ack.mockRestore();
    }
    expect(order).toEqual(["stop", "acknowledge"]);
    expect(f.provider.calls.stop).toEqual([{ graceMs: 5000 }]);
    expect(f.provider.only()).toMatchObject({ ref: f.provider.only().ref, cancelled: true });
    expect(await f.intent()).toMatchObject({ state: "revoked", revoke_acknowledged: true });
    // the task's record stays as it ended (lost, its slot freed)
    expect(await f.taskRow()).toMatchObject({ status: "lost", launch_state: "terminal" });
  },
);

it("a network narrowing revokes only open-network work: an allowlist sibling keeps its grant and keeps running", async () => {
  const f = await fullAccessFixture();
  const openTask = await f.launchAnother();
  // the device's network on the allowlist from here on (setup only: the next task's admission
  // reads it; the device network writer is covered elsewhere)
  await f.db
    .updateTable("devices")
    .set({ network_mode: "allowlist", network_hosts: JSON.stringify(["registry.npmjs.org"]) })
    .where("id", "=", f.deviceId)
    .execute();
  // the instance already runs at the limits that network gives (no recreation on launch)
  const limits = await withOrgScope(f.orgId, () =>
    k.app.get(SandboxService).deviceLimits({ orgId: f.orgId, deviceId: f.deviceId }),
  );
  await f.db
    .updateTable("device_instances")
    .set({ instance_limits: JSON.stringify({ mode: limits.mode, network: limits.network }) })
    .where("device_id", "=", f.deviceId)
    .execute();
  await withOrgScope(f.orgId, () =>
    k.app.get(PermissionProfilesService).set(f.orgId, f.conversationId, owner.id, {
      profile: "approve-for-me",
      expectedRevision: f.profileRevision,
    }),
  );
  const allowlistTask = await f.launchAnother();
  const opOf = async (id: string) => (await f.taskOf(id)).operation_id as string;
  expect((await f.intent(await opOf(openTask))).scope).toMatchObject({
    network: { kind: "open-public" },
  });
  expect((await f.intent(await opOf(allowlistTask))).scope).toMatchObject({
    profile: "approve-for-me",
    network: { kind: "allowlist" },
  });

  await platformNetworkNarrowed();
  expect((await f.intent(await opOf(openTask))).state).toBe("revoked");
  expect((await f.intent(await opOf(allowlistTask))).state).toBe("background-running");
  await revokeJobRan(revokeJobId(await opOf(openTask)));
  expect(await f.intent(await opOf(openTask))).toMatchObject({ revoke_acknowledged: true });
  expect(f.provider.calls.stop).toEqual([{ graceMs: 5000 }]);
  expect(f.provider.executions.get(await opOf(openTask))?.cancelled).toBe(true);
  expect(f.provider.executions.get(await opOf(allowlistTask))?.cancelled).toBeUndefined();
  expect(await f.taskOf(openTask)).toMatchObject({ status: "stopped", launch_state: "terminal" });
  expect(await f.taskOf(allowlistTask)).toMatchObject({
    status: "running",
    launch_state: "acknowledged",
  });
  expect(await f.intent(await opOf(allowlistTask))).toMatchObject({
    state: "background-running",
    revoke_acknowledged: false,
  });
});

it("a revocation that lands before the start is dispatched: the start is never sent", async () => {
  const f = await fullAccessFixture();
  const intents = k.app.get(SandboxOperationIntents);
  const claim = intents.claimDispatch.bind(intents);
  // the platform write commits between the start's admission and its dispatch claim
  const spy = vi
    .spyOn(intents, "claimDispatch")
    .mockImplementationOnce(async (...args: Parameters<typeof claim>) => {
      await platformNetworkNarrowed();
      return claim(...args);
    });
  await expect(
    withOrgScope(f.orgId, async () =>
      runInBackgroundManaged(f.depsOf(k), await f.ctxFor(), {
        command: "npm run dev",
        description: "Serve",
        run_in_background: true,
      }),
    ),
  ).rejects.toThrow(/was not started/);
  spy.mockRestore();
  expect(f.provider.calls.start).toBe(0);
  // nothing was dispatched: a definite outcome, and the operation's tombstone is still applied
  expect(await f.intent()).toMatchObject({ state: "revoked", outcome_unknown: false });
  await revokeJobRan(revokeJobId(f.operationId));
  expect(await f.intent()).toMatchObject({ revoke_acknowledged: true });
  expect(f.provider.calls.stop).toEqual([]);
  expect(f.provider.executions.size).toBe(0);
  expect(await f.taskRow()).toMatchObject({ launch_state: "terminal" });
});

it("two deliveries of the revoke running at once stop the task exactly once", async () => {
  const f = await fullAccessFixture();
  await withOrgScope(f.orgId, async () =>
    runInBackgroundManaged(f.depsOf(k), await f.ctxFor(), {
      command: "npm run dev",
      description: "Serve",
      run_in_background: true,
    }),
  );
  // the first delivery to reach the device is held there until the other one has run
  const entered = barrier();
  const release = barrier();
  const stop = f.provider.impl.background?.stop.bind(f.provider.impl.background);
  if (!stop || !f.provider.impl.background) throw new Error("no background stop");
  let reached = 0;
  f.provider.impl.background.stop = async (...args: Parameters<typeof stop>) => {
    reached++;
    entered.resolve();
    await release.promise;
    return stop(...args);
  };
  const jobs = [revokeJobId(f.operationId), revokeJobId(f.operationId, "-again")];
  await k.app.get(TransactionHost).run(async () => {
    await platformNetworkNarrowed();
    // a second copy of the same obligation under another job id (a redelivery)
    await k.app.get(OutboxService).add({
      queue: "cap-kernel-maintenance",
      name: "sandbox-operation-revoke",
      jobId: jobs[1] as string,
      data: { operationId: f.operationId },
    });
  });
  for (const id of jobs) await drainOutbox(k.app, { jobId: id });
  await entered.promise;
  // one delivery holds the stop on the device; the other runs to its end meanwhile (it finds the
  // stop claimed and keeps the revocation owed, a later attempt deferred)
  await waitFor(
    async () => {
      // a second stop reaching the device ends the wait too, and fails below
      if (reached > 1) return true;
      const left = await Promise.all(jobs.map((id) => maintenance.getJob(id)));
      return left.filter((j) => j != null).length === 1;
    },
    30_000,
    "the second delivery ran while the first holds the stop",
  );
  expect(reached).toBe(1);
  release.resolve();
  for (const id of jobs)
    await waitFor(async () => (await maintenance.getJob(id)) == null, 30_000, `${id} ran`);
  expect(reached).toBe(1);
  expect(f.provider.calls.stop).toHaveLength(1);
  expect(await f.finishedEvents()).toHaveLength(1);
  expect(await f.intent()).toMatchObject({ revoke_acknowledged: true });
  expect(await f.taskRow()).toMatchObject({ status: "stopped", launch_state: "terminal" });
});

it("narrowing the network again writes no new revocation", async () => {
  const f = await fullAccessFixture();
  await withOrgScope(f.orgId, async () =>
    runInBackgroundManaged(f.depsOf(k), await f.ctxFor(), {
      command: "npm run dev",
      description: "Serve",
      run_in_background: true,
    }),
  );
  await platformNetworkNarrowed();
  await revokeJobRan(revokeJobId(f.operationId));
  expect(await f.intent()).toMatchObject({ revoke_acknowledged: true });
  const before = await f.intent();
  const publish = vi.spyOn(k.app.get(PermissionCeilingWrites), "publishLocked");
  const queued = vi.spyOn(k.app.get(OutboxService), "add");
  await platformNetworkNarrowed();
  // no publication and no revoke job: the stored choice did not change
  expect(publish).not.toHaveBeenCalled();
  expect(queued.mock.calls.filter(([job]) => job.name === "sandbox-operation-revoke")).toEqual([]);
  publish.mockRestore();
  queued.mockRestore();
  expect(await f.intent()).toMatchObject({
    state: "revoked",
    revoke_acknowledged: true,
    reconcile_attempt: before.reconcile_attempt,
    updated_at: before.updated_at,
  });
  expect(f.provider.calls.stop).toHaveLength(1);
});

// ---- a crashed holder (permission runtime cutover B-1, W5-P3a gap (c))

const db = () => kernelDb(raw);
const signal = () => AbortSignal.timeout(20_000);
const ROOTS = { ...DEFAULT_SANDBOX_ROOTS, workspace: "/Users/owner/capybara" };
const support = {
  version: 2 as const,
  restricted: null,
  boundary: "operation",
  network: { openPublic: false, allowlist: false, perOperationHosts: false },
  outsideSandbox: true,
  background: true,
  unavailableReason: "Restricted per-instance validation pending",
};

/** The in-process provider of {@link machineDevice}: an operation-boundary machine runtime. */
const PROVIDER = "@revocation-test";

/** A device whose provider records every machine operation in `frames` (no broad kill exists). */
async function machineDevice() {
  const seed = await seedConversation(raw);
  const deviceId = randomUUID();
  await db()
    .insertInto("devices")
    .values({
      id: deviceId,
      org_id: seed.orgId,
      owner_kind: "personal",
      owner_account_id: seed.accountId,
      provider: PROVIDER,
      name: "Laptop",
    })
    .execute();
  const frames: { op: string; args: Record<string, unknown> }[] = [];
  const record = (op: string, args: Record<string, unknown> = {}) => frames.push({ op, args });
  const impl = {
    concurrentExec: true,
    async createFileSystem({ name }: { name: string }) {
      record("createFileSystem");
      return { id: name };
    },
    async destroyFileSystem() {},
    async destroyFileSystemByName() {},
    async create() {
      record("create");
      return { id: deviceId, roots: ROOTS };
    },
    async resume() {
      return "resumed";
    },
    async suspend() {},
    async destroy() {},
    async destroyByName() {},
    async permissionSupport() {
      return support;
    },
    async operation() {
      throw new Error("unexpected device operation");
    },
    async revokeOperation(_h: unknown, ref: unknown) {
      record("revokeOperation", { ref });
    },
    async killAll() {
      record("killAll");
    },
    async killTagged() {
      record("killTagged");
    },
  } as unknown as DeviceProvider;
  k.app.get(DeviceProviders).register({ plugin: PROVIDER, version: "test", impl });
  const ctx = {
    orgId: seed.orgId,
    deviceId,
    holderConversationId: seed.conversationId,
    actor: { accountId: seed.accountId, conversationId: seed.conversationId },
  };
  return { ...seed, deviceId, ctx, frames };
}

/** One operation intent of `f`'s device, as an admission (or a crashed holder) left it. */
async function seedIntent(
  f: { orgId: string; accountId: string; conversationId: string; deviceId: string },
  o: {
    holder?: string;
    generation: string;
    state: "admitted" | "dispatching" | "started-or-unknown" | "background-running" | "completed";
    method?: "exec" | "backgroundStart";
    provider?: string;
    deviceId?: string;
  },
): Promise<string> {
  const operationId = randomUUID();
  const method = o.method ?? "exec";
  await db()
    .insertInto("sandbox_operation_intents")
    .values({
      operation_id: operationId,
      org_id: f.orgId,
      account_id: f.accountId,
      device_id: o.deviceId ?? f.deviceId,
      root_conversation_id: f.conversationId,
      conversation_id: f.conversationId,
      run_id: null,
      call_id: null,
      ordinal: 0,
      method,
      input_hash: "a".repeat(64),
      admission_hash: "b".repeat(64),
      input: "{}",
      scope: "{}",
      epochs: JSON.stringify({ platform: 0, org: 0, device: 0, root: 0 }),
      provider: o.provider ?? PROVIDER,
      provider_version: "test",
      instance_generation: o.generation,
      deadline: new Date(Date.now() + 60_000),
      retain_until: new Date(Date.now() + 120_000),
      state: o.state,
      execution_id: randomUUID(),
      holder_token: o.holder ?? randomUUID(),
      ...(o.state === "background-running" && {
        execution_ref: JSON.stringify({
          operationId,
          executionId: "x",
          instanceId: o.deviceId ?? f.deviceId,
          instanceGeneration: o.generation,
        }),
      }),
    })
    .execute();
  return operationId;
}

/** The admitted Bash a crashed replica held on the device's current instance. */
const admittedBash = (
  f: Awaited<ReturnType<typeof machineDevice>>,
  holder: string,
  generation: string,
): Promise<string> => seedIntent(f, { holder, generation, state: "admitted" });

/** A managed background task reserved for `operationId` (dispatched, no exact ref yet). */
async function launchingTask(
  f: { orgId: string; accountId: string; conversationId: string; deviceId: string },
  operationId: string,
  launchState: "pending" | "dispatched",
): Promise<string> {
  const id = `bt_${randomUUID()
    .replace(/[^a-z2-7]/g, "")
    .slice(0, 6)
    .padEnd(6, "a")}`;
  await db()
    .insertInto("background_tasks")
    .values({
      id,
      org_id: f.orgId,
      conversation_id: f.conversationId,
      sandbox_conversation_id: f.conversationId,
      device_id: f.deviceId,
      run_id: randomUUID(),
      call_id: `call-${id}`,
      trigger_account_id: f.accountId,
      description: "d",
      command: "sleep 600",
      output_path: `/workspace/.capybara/tasks/${id}.out`,
      status: "running",
      deadline_at: new Date(Date.now() + 3_600_000),
      sandbox_created_at: null,
      launch_state: launchState,
      operation_id: operationId,
      working_root: "/workspace",
      retain_until: new Date(Date.now() + 86_400_000),
      ...(launchState === "dispatched" && {
        input_digest: "d".repeat(64),
        run_execution_id: randomUUID(),
        task_tag: randomUUID(),
        instance_id: f.deviceId,
        instance_provider: PROVIDER,
        instance_provider_version: "test",
        instance_generation: "1",
        profile_revision: 0,
        ceiling_revision: "c",
      }),
    })
    .execute();
  return id;
}

/** A cloud device of a fresh org (the intents tests need no instance). */
async function intentDevice() {
  const seed = await seedConversation(raw);
  const deviceId = await seedDevice(raw, seed.orgId, seed.accountId);
  return { ...seed, deviceId };
}

const stateOf = async (operationId: string) =>
  (
    await db()
      .selectFrom("sandbox_operation_intents")
      .select("state")
      .where("operation_id", "=", operationId)
      .executeTakeFirstOrThrow()
  ).state;

it("revokeIncarnation revokes the generation's admitted, dispatching and started-or-unknown intents only", async () => {
  const f = await intentDevice();
  const other = await seedDevice(raw, f.orgId, f.accountId);
  const g = "1700000000001";
  const ids = {
    admitted: await seedIntent(f, { generation: g, state: "admitted" }),
    dispatching: await seedIntent(f, { generation: g, state: "dispatching" }),
    unknown: await seedIntent(f, { generation: g, state: "started-or-unknown" }),
    running: await seedIntent(f, {
      generation: g,
      state: "background-running",
      method: "backgroundStart",
    }),
    completed: await seedIntent(f, { generation: g, state: "completed" }),
    olderGeneration: await seedIntent(f, { generation: "1600000000000", state: "admitted" }),
    otherProvider: await seedIntent(f, { generation: g, state: "dispatching", provider: "x" }),
    otherDevice: await seedIntent(f, {
      generation: g,
      state: "started-or-unknown",
      deviceId: other,
    }),
  };
  await withOrgScope(f.orgId, () =>
    k.app
      .get(SandboxOperationIntents)
      .revokeIncarnation(f.deviceId, { provider: PROVIDER, generation: g }),
  );
  expect({
    admitted: await stateOf(ids.admitted),
    dispatching: await stateOf(ids.dispatching),
    unknown: await stateOf(ids.unknown),
    running: await stateOf(ids.running),
    completed: await stateOf(ids.completed),
    olderGeneration: await stateOf(ids.olderGeneration),
    otherProvider: await stateOf(ids.otherProvider),
    otherDevice: await stateOf(ids.otherDevice),
  }).toEqual({
    admitted: "revoked",
    dispatching: "revoked",
    unknown: "revoked",
    running: "background-running",
    completed: "completed",
    olderGeneration: "admitted",
    otherProvider: "dispatching",
    otherDevice: "started-or-unknown",
  });
});

it("a revoked launch without an exact ref ends its task and frees its maxTasks slot", async () => {
  const f = await intentDevice();
  const intents = k.app.get(SandboxOperationIntents);
  const store = k.app.get(BackgroundTaskStore);
  const dead = randomUUID();
  // a crashed holder's dispatched start, and an admitted one of a resumed generation
  const dispatched = await seedIntent(f, {
    holder: dead,
    generation: "1",
    state: "dispatching",
    method: "backgroundStart",
  });
  const admitted = await seedIntent(f, {
    generation: "2",
    state: "admitted",
    method: "backgroundStart",
  });
  const t1 = await launchingTask(f, dispatched, "dispatched");
  const t2 = await launchingTask(f, admitted, "pending");
  expect(await withOrgScope(f.orgId, () => store.countRunning(f.conversationId))).toBe(2);
  await withOrgScope(f.orgId, () => intents.revokeHolders(f.deviceId, [dead]));
  await withOrgScope(f.orgId, () =>
    intents.revokeIncarnation(f.deviceId, { provider: PROVIDER, generation: "2" }),
  );
  // the exact revokes are acknowledged (the device confirmed): the tasks stay ended
  await withOrgScope(f.orgId, () => intents.acknowledgeRevocation(dispatched));
  await withOrgScope(f.orgId, () => intents.acknowledgeRevocation(admitted));
  expect(await withOrgScope(f.orgId, () => store.countRunning(f.conversationId))).toBe(0);
  for (const id of [t1, t2]) {
    const task = await withOrgScope(f.orgId, () => store.get(id));
    expect(task).toMatchObject({ status: "lost", launchState: "terminal" });
    expect(task?.lostReason).toMatch(/revoked/);
    expect(task?.finishedAt).toBeInstanceOf(Date);
  }
});

it("a crashed holder's revocation survives a failed inline revoke: the owed job revokes its admitted Bash and the device gets the exact revoke", async () => {
  const redis = new Redis(rd.url);
  try {
    await crashedHolderScenario(redis);
  } finally {
    vi.restoreAllMocks();
    redis.disconnect();
  }
});

async function crashedHolderScenario(redis: Redis) {
  const f = await machineDevice();
  const sandbox = k.app.get(SandboxService);
  // the first holder makes the instance, then leaves
  await withOrgScope(f.orgId, () => sandbox.ensureRunning(f.ctx, signal()));
  const instance = await withOrgScope(f.orgId, () => sandbox.currentInstance(f.deviceId));
  if (!instance) throw new Error("expected the running instance");
  // a replica crashed holding an admitted Bash: its holder record stays, its lease is gone
  const dead = randomUUID();
  const operationId = await admittedBash(f, dead, String(instance.createdAt.getTime()));
  await redis.hset(`capk:sandbox-holders:${f.deviceId}`, dead, Date.now() + 600_000);
  await redis.pexpire(`capk:sandbox-holders:${f.deviceId}`, 600_000);
  // the revocation fails once on a database error (the inline one or the job's, whichever
  // runs first); the other delivers it
  const intents = k.app.get(SandboxOperationIntents);
  const revokeHolders = intents.revokeHolders.bind(intents);
  let failed = 0;
  const calls: string[][] = [];
  vi.spyOn(intents, "revokeHolders").mockImplementation(async (deviceId, tokens) => {
    calls.push([...tokens]);
    if (failed++ === 0) throw new Error("Connection terminated unexpectedly");
    return revokeHolders(deviceId, tokens);
  });

  const outbox = k.app.get(OutboxService);
  const add = outbox.add.bind(outbox);
  const owed: string[] = [];
  vi.spyOn(outbox, "add").mockImplementation(async (job) => {
    owed.push(job.jobId);
    return add(job);
  });

  // the next holder takes over
  await withOrgScope(f.orgId, () => sandbox.ensureRunning(f.ctx, signal()));
  // the record is forgotten only once the revocation is owed
  expect(await redis.hexists(`capk:sandbox-holders:${f.deviceId}`, dead)).toBe(0);

  await waitFor(
    async () => {
      const row = await db()
        .selectFrom("sandbox_operation_intents")
        .select(["state", "revoke_acknowledged"])
        .where("operation_id", "=", operationId)
        .executeTakeFirstOrThrow();
      return row.state === "revoked" && row.revoke_acknowledged;
    },
    30_000,
    "the dead holder's admitted Bash revoked and acknowledged",
  );
  expect(calls.length).toBeGreaterThanOrEqual(2);
  for (const c of calls) expect(c).toEqual([dead]);
  const revokes = f.frames.filter((x) => x.op === "revokeOperation");
  expect(revokes.length).toBeGreaterThanOrEqual(1);
  for (const r of revokes)
    expect(r.args).toEqual({ ref: { operationId, admitBeforeMs: expect.any(Number) } });
  // no broad kill ever reaches the device
  expect(f.frames.filter((x) => x.op === "killAll" || x.op === "killTagged")).toEqual([]);
  // the owed job was written under its deterministic id, and so was the operation revoke
  expect(owed).toContain(`${HOLDER_REVOKE}-${f.deviceId}-${dead}`);
  expect(owed).toContain(`sandbox-operation-revoke-${operationId}`);
}

// final review m3: every owed revocation row carries its org, so the org's deletion removes it
it("owed holder and operation revocations carry the device's org", async () => {
  const f = await intentDevice();
  const intents = k.app.get(SandboxOperationIntents);
  // Hold maintenance outbox dispatch so the live worker does not pick up
  // `sandbox-operation-revoke-<op>` and defer a second retry while this test drives each writer.
  holdMaintenance = true;
  try {
    const dead = randomUUID();
    const op = await seedIntent(f, { holder: dead, generation: "1", state: "admitted" });
    await withOrgScope(f.orgId, () => intents.oweHolderRevocations(f.deviceId, [dead]));
    await withOrgScope(f.orgId, () => intents.revokeHolders(f.deviceId, [dead]));
    await withOrgScope(f.orgId, () => intents.deferRevocation(op));
    const owed = await db()
      .selectFrom("outbox")
      .select(["job_id", "org_id"])
      .where("queue", "=", MAINTENANCE_QUEUE_NAME)
      .orderBy("job_id")
      .execute();
    expect(owed).toEqual([
      { job_id: `${HOLDER_REVOKE}-${f.deviceId}-${dead}`, org_id: f.orgId },
      { job_id: revokeJobId(op), org_id: f.orgId },
      { job_id: revokeJobId(op, "-1"), org_id: f.orgId },
    ]);
  } finally {
    await db().deleteFrom("outbox").where("queue", "=", MAINTENANCE_QUEUE_NAME).execute();
    holdMaintenance = false;
  }
});

it("a suspended instance takes each revoked ref's exact stop before resuming", async () => {
  const f = await machineDevice();
  const sandbox = k.app.get(SandboxService);
  await withOrgScope(f.orgId, () => sandbox.ensureRunning(f.ctx, signal()));
  const instance = await withOrgScope(f.orgId, () => sandbox.currentInstance(f.deviceId));
  if (!instance) throw new Error("expected the running instance");
  const generation = String(instance.createdAt.getTime());
  const revoked = await seedIntent(f, {
    generation,
    state: "background-running",
    method: "backgroundStart",
  });
  await seedIntent(f, { generation, state: "background-running", method: "backgroundStart" });
  await db()
    .updateTable("sandbox_operation_intents")
    .set({ state: "revoked" })
    .where("operation_id", "=", revoked)
    .execute();
  expect(
    await asPlatform("run the idle suspension sweep", () =>
      sandbox.suspendIdle(new Date(Date.now() + 86400000)),
    ),
  ).toBe(1);
  const registry = k.app.get(DeviceProviders);
  const original = registry.forDevice(PROVIDER);
  if (!original) throw new Error("expected the registered provider");
  const calls: string[] = [];
  let available = false;
  const background = managedOutputProvider().impl.background;
  if (!background) throw new Error("expected background supervision");
  registry.register({
    ...original,
    impl: {
      ...original.impl,
      background: {
        ...background,
        stop: async (_handle, ref) => {
          calls.push(`stop-${ref.operationId}`);
          if (!available) throw new Error("cancel unavailable");
          return { outcome: "cancel-pending" };
        },
      },
      resume: async (...args) => {
        calls.push("resume");
        return original.impl.resume(...args);
      },
    },
  });
  try {
    await expect(
      withOrgScope(f.orgId, () => sandbox.ensureRunning(f.ctx, signal())),
    ).rejects.toThrow(/cancel/);
    expect(calls).toEqual([`stop-${revoked}`]);
    available = true;
    await withOrgScope(f.orgId, () => sandbox.ensureRunning(f.ctx, signal()));
    expect(calls).toEqual([`stop-${revoked}`, `stop-${revoked}`, "resume"]);
    expect(
      await db()
        .selectFrom("sandbox_operation_intents")
        .select("revoke_acknowledged")
        .where("operation_id", "=", revoked)
        .executeTakeFirstOrThrow(),
    ).toEqual({ revoke_acknowledged: false });
  } finally {
    registry.register(original);
  }
});

it("a person's stop on a suspended task reaches its exact execution before resume", async () => {
  const f = await fullAccessFixture();
  await withOrgScope(f.orgId, async () =>
    runInBackgroundManaged(f.depsOf(k), await f.ctxFor(), {
      command: "npm run dev",
      description: "Serve",
      run_in_background: true,
    }),
  );
  const task = await f.taskRow();
  const calls: string[] = [];
  f.provider.impl.suspend = async () => {};
  f.provider.impl.resume = async () => {
    calls.push("resume");
    return "resumed";
  };
  f.provider.state.beforeStop = async (_signal, ref) => {
    calls.push(`stop-${ref.operationId}`);
  };
  const sandbox = k.app.get(SandboxService);
  expect(
    await asPlatform("run the idle suspension sweep", () =>
      sandbox.suspendIdle(new Date(Date.now() + 86400000)),
    ),
  ).toBe(1);
  const stopped = await f.req({
    method: "POST",
    url: `/api/v1/orgs/${f.orgId}/conversations/${f.conversationId}/background-tasks/${task.id}/stop`,
  });
  expect(stopped.statusCode).toBe(200);
  expect(await f.taskRow()).toMatchObject({
    launch_state: "cancel-pending",
    cancel_requested_by: "person",
  });
  expect(await f.intent()).toMatchObject({ state: "background-running" });
  expect(calls).toEqual([]);
  await withOrgScope(f.orgId, () =>
    sandbox.ensureRunning(
      {
        orgId: f.orgId,
        deviceId: f.deviceId,
        holderConversationId: f.conversationId,
        actor: { accountId: owner.id, conversationId: f.conversationId },
      },
      signal(),
    ),
  );
  expect(calls).toEqual([`stop-${f.operationId}`, "resume"]);
});

it("a suspended unknown launch requires its exact operation revoke before resume", async () => {
  const f = await machineDevice();
  const sandbox = k.app.get(SandboxService);
  await withOrgScope(f.orgId, () => sandbox.ensureRunning(f.ctx, signal()));
  const instance = await withOrgScope(f.orgId, () => sandbox.currentInstance(f.deviceId));
  if (!instance) throw new Error("expected the running instance");
  const generation = String(instance.createdAt.getTime());
  const op = await seedIntent(f, {
    generation,
    state: "started-or-unknown",
    method: "backgroundStart",
  });
  const intent = await db()
    .updateTable("sandbox_operation_intents")
    .set({ state: "revoked", outcome_unknown: true })
    .where("operation_id", "=", op)
    .returning("deadline")
    .executeTakeFirstOrThrow();
  const task = await launchingTask(f, op, "dispatched");
  await db()
    .updateTable("background_tasks")
    .set({ instance_generation: generation })
    .where("id", "=", task)
    .execute();
  expect(
    await asPlatform("run the idle suspension sweep", () =>
      sandbox.suspendIdle(new Date(Date.now() + 86400000)),
    ),
  ).toBe(1);
  const registry = k.app.get(DeviceProviders);
  const entry = registry.forDevice(PROVIDER);
  if (!entry) throw new Error("missing fixture provider");
  const calls: string[] = [];
  let offline = true;
  registry.register({
    ...entry,
    impl: {
      ...entry.impl,
      revokeOperation: async (handle, ref) => {
        expect(handle.id).toBe(f.deviceId);
        expect(ref).toEqual({ operationId: op, admitBeforeMs: intent.deadline.getTime() });
        calls.push("revoke");
        if (offline) throw new Error("revoke unavailable");
      },
      resume: async () => {
        calls.push("resume");
        return "resumed";
      },
    },
  });
  try {
    await expect(
      withOrgScope(f.orgId, () => sandbox.ensureRunning(f.ctx, signal())),
    ).rejects.toThrow("revoke unavailable");
    expect(calls).toEqual(["revoke"]);
    offline = false;
    calls.length = 0;
    await withOrgScope(f.orgId, () => sandbox.ensureRunning(f.ctx, signal()));
    expect(calls.slice(0, 2)).toEqual(["revoke", "resume"]);
    await waitFor(() => revokeAcknowledged(op), 30_000, "the worker consumed the tombstone");
    expect(
      await db()
        .selectFrom("background_tasks")
        .select(["status", "launch_state"])
        .where("id", "=", task)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: "stopped", launch_state: "cancel-pending" });
  } finally {
    registry.register(entry);
  }
});

it.each(["stopped", "already-exited", "tombstone", "cancel-pending", "racing stop"] as const)(
  "an owner resume settles exact proof around the final stop retry (%s)",
  async (scenario) => {
    const outcome = scenario === "racing stop" ? "stopped" : scenario;
    const f = await machineDevice();
    const sandbox = k.app.get(SandboxService);
    await withOrgScope(f.orgId, () => sandbox.ensureRunning(f.ctx, signal()));
    const instance = await withOrgScope(f.orgId, () => sandbox.currentInstance(f.deviceId));
    if (!instance) throw new Error("missing running instance");
    const generation = String(instance.createdAt.getTime());
    const op = await seedIntent(f, {
      generation,
      method: "backgroundStart",
      state: outcome === "tombstone" ? "started-or-unknown" : "background-running",
    });
    const intent = await db()
      .updateTable("sandbox_operation_intents")
      .set({ state: "revoked", outcome_unknown: true, revoke_attempt: MANAGED_REVOKE_ATTEMPTS - 1 })
      .where("operation_id", "=", op)
      .returning("execution_ref")
      .executeTakeFirstOrThrow();
    const task = await launchingTask(f, op, "dispatched");
    await db()
      .updateTable("background_tasks")
      .set({
        execution_ref: intent.execution_ref === null ? null : JSON.stringify(intent.execution_ref),
        instance_generation: generation,
        launch_state: "cancel-pending",
      })
      .where("id", "=", task)
      .execute();
    expect(
      await asPlatform("run the idle suspension sweep", () =>
        sandbox.suspendIdle(new Date(Date.now() + 86400000)),
      ),
    ).toBe(1);
    const registry = k.app.get(DeviceProviders);
    const entry = registry.forDevice(PROVIDER);
    const background = managedOutputProvider().impl.background;
    if (!entry || !background) throw new Error("missing fixture provider");
    const deadLetter = () =>
      db()
        .selectFrom("outbox")
        .select("id")
        .where("org_id", "=", f.orgId)
        .where("job_name", "=", OPERATION_REVOKE)
        .where("dead_at", "is not", null)
        .executeTakeFirst();
    const taskState = () =>
      db()
        .selectFrom("background_tasks")
        .select(["lost_reason", "launch_state"])
        .where("id", "=", task)
        .executeTakeFirstOrThrow();
    const exhaustRetries = async () => {
      await withOrgScope(f.orgId, () =>
        k.app.get(SandboxOperationReconcileJob).revoke(op, MANAGED_REVOKE_ATTEMPTS - 1),
      );
      expect(await deadLetter()).toBeDefined();
      expect(await taskState()).toEqual({
        lost_reason: "stop_unconfirmed",
        launch_state: "cancel-pending",
      });
    };
    let online = false;
    registry.register({
      ...entry,
      impl: {
        ...entry.impl,
        revokeOperation: async () => {
          if (!online) throw new Error("offline");
        },
        background: {
          ...background,
          stop: async () => {
            if (!online || outcome === "tombstone") throw new Error("unexpected exact stop");
            if (scenario === "racing stop") await exhaustRetries();
            return outcome === "already-exited"
              ? { outcome, timedOut: false, exitCode: 0 }
              : { outcome };
          },
        },
      },
    });
    try {
      if (scenario !== "racing stop") await exhaustRetries();
      online = true;
      await withOrgScope(f.orgId, () => sandbox.ensureRunning(f.ctx, signal()));
      const proven = outcome !== "cancel-pending";
      if (proven) await waitFor(() => revokeAcknowledged(op), 30_000, "the resume proof settled");
      else expect(await revokeAcknowledged(op)).toBe(false);
      expect(await taskState()).toEqual({
        lost_reason: proven ? "stop_confirmed" : "stop_unconfirmed",
        // A later ref for a tombstoned launch will still need an exact stop.
        launch_state: proven && outcome !== "tombstone" ? "terminal" : "cancel-pending",
      });
      expect(Boolean(await deadLetter())).toBe(!proven);
    } finally {
      registry.register(entry);
    }
  },
);

it("lost supervision replaces only a confirmed non-dial-in instance on its existing files", async () => {
  const f = await machineDevice();
  const sandbox = k.app.get(SandboxService);
  await withOrgScope(f.orgId, () => sandbox.ensureRunning(f.ctx, signal()));
  const read = () =>
    db()
      .selectFrom("device_instances")
      .select(["created_at", "fs_handle"])
      .where("device_id", "=", f.deviceId)
      .executeTakeFirstOrThrow();
  const before = await read();
  const generation = String(before.created_at.getTime());
  const op = await seedIntent(f, {
    generation,
    state: "background-running",
    method: "backgroundStart",
  });
  await db()
    .updateTable("sandbox_operation_intents")
    .set({ state: "revoked" })
    .where("operation_id", "=", op)
    .execute();
  expect(
    await asPlatform("run the idle suspension sweep", () =>
      sandbox.suspendIdle(new Date(Date.now() + 86400000)),
    ),
  ).toBe(1);
  const registry = k.app.get(DeviceProviders);
  const entry = registry.forDevice(PROVIDER);
  const background = managedOutputProvider().impl.background;
  if (!entry || !background) throw new Error("missing fixture provider");
  const calls: string[] = [];
  let failDestroy = true;
  const impl: DeviceProvider = {
    ...entry.impl,
    background: {
      ...background,
      stop: async () => {
        calls.push("stop");
        return { outcome: "lost" };
      },
    },
    destroy: async () => {
      calls.push("destroy");
      if (failDestroy) throw new Error("destroy unavailable");
    },
    create: async (input) => {
      calls.push("create");
      return entry.impl.create(input);
    },
    resume: async () => {
      calls.push("resume");
      return "resumed";
    },
  };
  const receipts = () =>
    db()
      .selectFrom("device_instance_destructions")
      .selectAll()
      .where("device_id", "=", f.deviceId)
      .execute();
  try {
    registry.register({
      ...entry,
      impl: { ...impl, dialIn: { onHello: async () => ({ ok: true }) } },
    });
    await expect(
      withOrgScope(f.orgId, () => sandbox.ensureRunning(f.ctx, signal())),
    ).rejects.toThrow(/cancel/);
    expect(calls.splice(0)).toEqual(["stop"]);
    registry.register({ ...entry, impl });
    await expect(
      withOrgScope(f.orgId, () => sandbox.ensureRunning(f.ctx, signal())),
    ).rejects.toThrow("destroy unavailable");
    expect(calls.splice(0)).toEqual(["stop", "destroy"]);
    expect(await read()).toEqual(before);
    expect(await receipts()).toEqual([]);
    failDestroy = false;
    await withOrgScope(f.orgId, () => sandbox.ensureRunning(f.ctx, signal()));
    expect(calls).toEqual(["stop", "destroy", "create"]);
    expect((await read()).fs_handle).toEqual(before.fs_handle);
    expect((await read()).created_at.getTime()).toBeGreaterThan(before.created_at.getTime());
    expect(await receipts()).toMatchObject([
      { provider: PROVIDER, instance_generation: generation, confirmed: true },
    ]);
  } finally {
    registry.register(entry);
  }
});

/** A revoked managed start whose execution still requires exact cancellation. */
async function owedStart(
  f: Awaited<ReturnType<typeof machineDevice>>,
  generation: string,
  provider = PROVIDER,
) {
  const id = await seedIntent(f, {
    generation,
    provider,
    method: "backgroundStart",
    state: "background-running",
  });
  await db()
    .updateTable("sandbox_operation_intents")
    .set({ state: "revoked" })
    .where("operation_id", "=", id)
    .execute();
  return id;
}

const revokeAcknowledged = async (id: string) =>
  (
    await db()
      .selectFrom("sandbox_operation_intents")
      .select("revoke_acknowledged")
      .where("operation_id", "=", id)
      .executeTakeFirstOrThrow()
  ).revoke_acknowledged;

const destructionReceipts = (deviceId: string) =>
  db()
    .selectFrom("device_instance_destructions")
    .select(["provider", "instance_generation", "confirmed"])
    .where("device_id", "=", deviceId)
    .execute();

it("a limits replacement keeps the revoked start's instance until its destroy is confirmed", async () => {
  const f = await machineDevice();
  const sandbox = k.app.get(SandboxService);
  await withOrgScope(f.orgId, () => sandbox.ensureRunning(f.ctx, signal()));
  const read = () =>
    db()
      .selectFrom("device_instances")
      .select(["handle", "fs_handle", "created_at"])
      .where("device_id", "=", f.deviceId)
      .executeTakeFirstOrThrow();
  const before = await read();
  const generation = String(before.created_at.getTime());
  const op = await owedStart(f, generation);
  const entry = k.app.get(DeviceProviders).forDevice(PROVIDER);
  if (!entry) throw new Error("missing fixture provider");
  const destroy = vi
    .spyOn(entry.impl, "destroy")
    .mockRejectedValueOnce(new Error("destroy unavailable"));
  try {
    // A device with unknown applied limits needs to recreate on its existing files.
    await db()
      .updateTable("device_instances")
      .set({ instance_limits: null })
      .where("device_id", "=", f.deviceId)
      .execute();
    await expect(
      withOrgScope(f.orgId, () => sandbox.ensureRunning(f.ctx, signal())),
    ).rejects.toThrow("destroy unavailable");
    expect(await read()).toEqual(before);
    expect(f.frames.filter((frame) => frame.op === "create")).toHaveLength(1);
    expect(await destructionReceipts(f.deviceId)).toEqual([]);
    expect(await revokeAcknowledged(op)).toBe(false);

    await withOrgScope(f.orgId, () => sandbox.ensureRunning(f.ctx, signal()));
    expect(destroy.mock.calls.map(([handle]) => handle)).toEqual([before.handle, before.handle]);
    expect((await read()).fs_handle).toEqual(before.fs_handle);
    expect((await read()).created_at.getTime()).toBeGreaterThan(before.created_at.getTime());
    expect(await destructionReceipts(f.deviceId)).toEqual([
      { provider: PROVIDER, instance_generation: generation, confirmed: true },
    ]);
    await revokeJobRan(revokeJobId(op, "-destroyed"));
    expect(await revokeAcknowledged(op)).toBe(true);
  } finally {
    destroy.mockRestore();
  }
});

it("device deletion retries the previous handle and records destruction only for the proven generation", async () => {
  const f = await machineDevice();
  const sandbox = k.app.get(SandboxService);
  await withOrgScope(f.orgId, () => sandbox.ensureRunning(f.ctx, signal()));
  const instance = await withOrgScope(f.orgId, () => sandbox.currentInstance(f.deviceId));
  if (!instance) throw new Error("missing running instance");
  const generation = String(instance.createdAt.getTime());
  const previous = `@previous-${randomUUID()}`;
  const handle = { id: "old-instance" };
  const currentOp = await owedStart(f, generation);
  const previousOp = await owedStart(f, generation, previous);
  await db()
    .updateTable("device_instances")
    .set({ prev_provider: previous, prev_handle: JSON.stringify(handle) })
    .where("device_id", "=", f.deviceId)
    .execute();
  await db()
    .updateTable("devices")
    .set({ deleted_at: new Date() })
    .where("id", "=", f.deviceId)
    .execute();
  const registry = k.app.get(DeviceProviders);
  const entry = registry.forDevice(PROVIDER);
  if (!entry) throw new Error("missing fixture provider");
  const destroy = vi
    .fn<DeviceProvider["destroy"]>()
    .mockRejectedValueOnce(new Error("old destroy unavailable"))
    .mockResolvedValue(undefined);
  const prevRow = () =>
    db()
      .selectFrom("device_instances")
      .select(["prev_provider", "prev_handle"])
      .where("device_id", "=", f.deviceId)
      .executeTakeFirst();
  await expect(withOrgScope(f.orgId, () => sandbox.destroyDevice(f.deviceId))).rejects.toThrow(
    `provider ${previous} is not loaded`,
  );
  expect(await prevRow()).toEqual({ prev_provider: previous, prev_handle: handle });
  registry.register({ ...entry, plugin: previous, impl: { ...entry.impl, destroy } });
  await expect(withOrgScope(f.orgId, () => sandbox.destroyDevice(f.deviceId))).rejects.toThrow(
    "old destroy unavailable",
  );
  expect(await prevRow()).toEqual({ prev_provider: previous, prev_handle: handle });
  expect(await destructionReceipts(f.deviceId)).toEqual([
    { provider: PROVIDER, instance_generation: generation, confirmed: true },
  ]);
  await revokeJobRan(revokeJobId(currentOp, "-destroyed"));
  expect(await revokeAcknowledged(currentOp)).toBe(true);

  await withOrgScope(f.orgId, () => sandbox.destroyDevice(f.deviceId));
  expect(destroy.mock.calls.map(([h]) => h)).toEqual([handle, handle]);
  expect(await prevRow()).toBeUndefined();
  // An intent sharing the current timestamp cannot supply the previous handle’s missing generation.
  await withOrgScope(f.orgId, () => k.app.get(SandboxOperationReconcileJob).revoke(previousOp));
  expect(await revokeAcknowledged(previousOp)).toBe(false);
  expect(await destructionReceipts(f.deviceId)).toEqual([
    { provider: PROVIDER, instance_generation: generation, confirmed: true },
  ]);
});

it("a deleted device's revoke waits for confirmed destruction and its outbox job", async () => {
  const f = await machineDevice();
  const sandbox = k.app.get(SandboxService);
  await withOrgScope(f.orgId, () => sandbox.ensureRunning(f.ctx, signal()));
  const instance = await withOrgScope(f.orgId, () => sandbox.currentInstance(f.deviceId));
  if (!instance) throw new Error("expected the running instance");
  const generation = String(instance.createdAt.getTime());
  const intents = k.app.get(SandboxOperationIntents);
  const outbox = k.app.get(OutboxService);
  const add = outbox.add.bind(outbox);
  const owed: string[] = [];
  const spy = vi.spyOn(outbox, "add").mockImplementation(async (job) => {
    owed.push(job.jobId);
    return add(job);
  });
  try {
    const op = await seedIntent(f, {
      generation,
      state: "background-running",
      method: "backgroundStart",
    });
    await db()
      .updateTable("sandbox_operation_intents")
      .set({ state: "revoked" })
      .where("operation_id", "=", op)
      .execute();
    await withOrgScope(f.orgId, () => intents.deferRevocation(op));
    await withOrgScope(f.orgId, () => intents.deferRevocation(op));
    expect(owed).toEqual([revokeJobId(op, "-1"), revokeJobId(op, "-2")]);
    await db()
      .updateTable("devices")
      .set({ deleted_at: new Date() })
      .where("id", "=", f.deviceId)
      .execute();
    await withOrgScope(f.orgId, () => intents.deferRevocation(op));
    expect(owed).toEqual([revokeJobId(op, "-1"), revokeJobId(op, "-2")]);
    const row = await db()
      .selectFrom("sandbox_operation_intents")
      .select(["state", "revoke_acknowledged", "reconcile_attempt"])
      .where("operation_id", "=", op)
      .executeTakeFirstOrThrow();
    // nothing claims a cleanup that did not happen
    expect(row).toEqual({ state: "revoked", revoke_acknowledged: false, reconcile_attempt: 2 });
    // A historical best-effort receipt for the same generation cannot resume retries.
    await db()
      .insertInto("device_instance_destructions")
      .values({ device_id: f.deviceId, provider: PROVIDER, instance_generation: generation })
      .execute();
    await withOrgScope(f.orgId, () => intents.deferRevocation(op));
    expect(owed).toHaveLength(2);
    await withOrgScope(f.orgId, () => sandbox.destroyDevice(f.deviceId));
    const wake = revokeJobId(op, "-destroyed");
    expect(owed).toContain(wake);
    await revokeJobRan(wake);
    expect(
      await db()
        .selectFrom("sandbox_operation_intents")
        .select("revoke_acknowledged")
        .where("operation_id", "=", op)
        .executeTakeFirstOrThrow(),
    ).toEqual({ revoke_acknowledged: true });
  } finally {
    spy.mockRestore();
  }
});

it("a successful dial-in destroy leaves a historical receipt unconfirmed", async () => {
  const f = await machineDevice();
  const sandbox = k.app.get(SandboxService);
  await withOrgScope(f.orgId, () => sandbox.ensureRunning(f.ctx, signal()));
  const instance = await withOrgScope(f.orgId, () => sandbox.currentInstance(f.deviceId));
  if (!instance) throw new Error("expected the running instance");
  const exact = {
    device_id: f.deviceId,
    provider: PROVIDER,
    instance_generation: String(instance.createdAt.getTime()),
  };
  await db().insertInto("device_instance_destructions").values(exact).execute();
  const registry = k.app.get(DeviceProviders);
  const entry = registry.forDevice(PROVIDER);
  if (!entry) throw new Error("expected the registered provider");
  registry.register({
    ...entry,
    impl: { ...entry.impl, dialIn: { onHello: async () => ({ ok: true }) } },
  });
  try {
    await withOrgScope(f.orgId, () => sandbox.resetFileSystem(f.deviceId));
  } finally {
    registry.register(entry);
  }
  const receipt = await db()
    .selectFrom("device_instance_destructions")
    .select("confirmed")
    .where("device_id", "=", f.deviceId)
    .executeTakeFirstOrThrow();
  expect(receipt.confirmed).toBe(false);
});

it("confirmed destruction settles every revoked operation while only foreground work has a time bound", async () => {
  const f = await intentDevice();
  const provider = "unloaded-provider";
  // the device now runs a newer incarnation
  await db()
    .insertInto("device_instances")
    .values({
      device_id: f.deviceId,
      org_id: f.orgId,
      provider,
      status: "running",
      handle: JSON.stringify({ id: f.deviceId }),
      created_at: new Date(1700000009000),
      fs_status: "ready",
      had_instance: true,
    })
    .execute();
  const revoked = async (
    generation: string,
    o: { method?: "exec" | "backgroundStart"; deadline?: Date } = {},
  ) => {
    const id = await seedIntent(f, {
      generation,
      provider,
      state: o.method === "backgroundStart" ? "background-running" : "admitted",
      ...(o.method && { method: o.method }),
    });
    await db()
      .updateTable("sandbox_operation_intents")
      .set({ state: "revoked", ...(o.deadline && { deadline: o.deadline }) })
      .where("operation_id", "=", id)
      .execute();
    return id;
  };
  const maxCommandMs = k.app.get(KernelConfigService).get().sandbox.limits.maxCommandSeconds * 1000;
  const ids = {
    // a cloud incarnation whose destruction the provider confirmed
    destroyed: await revoked("1700000001000"),
    // a replaced incarnation, nothing recorded, admitted a moment ago: it may still run
    unproven: await revoked("1700000002000"),
    // a replaced incarnation, past the admission deadline plus the longest command
    expired: await revoked("1700000003000", {
      deadline: new Date(Date.now() - maxCommandMs - 11 * 60_000),
    }),
    // the same confirmation covers a background start without calling its provider
    start: await revoked("1700000001000", { method: "backgroundStart" }),
  };
  await db()
    .insertInto("device_instance_destructions")
    .values({
      device_id: f.deviceId,
      provider,
      instance_generation: "1700000001000",
      confirmed: true,
    })
    .execute();
  const job = k.app.get(SandboxOperationReconcileJob);
  for (const id of Object.values(ids)) await withOrgScope(f.orgId, () => job.revoke(id));
  const read = async (id: string) =>
    db()
      .selectFrom("sandbox_operation_intents")
      .select(["revoke_acknowledged", "reconcile_attempt"])
      .where("operation_id", "=", id)
      .executeTakeFirstOrThrow();
  expect({
    destroyed: await read(ids.destroyed),
    unproven: await read(ids.unproven),
    expired: await read(ids.expired),
    start: await read(ids.start),
  }).toEqual({
    destroyed: { revoke_acknowledged: true, reconcile_attempt: 0 },
    unproven: { revoke_acknowledged: false, reconcile_attempt: 1 },
    expired: { revoke_acknowledged: true, reconcile_attempt: 0 },
    start: { revoke_acknowledged: true, reconcile_attempt: 0 },
  });
});
