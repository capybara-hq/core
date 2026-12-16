import { randomUUID } from "node:crypto";
import {
  DEFAULT_SANDBOX_ROOTS,
  type DeviceProvider,
  deviceExecTag,
  SandboxGoneError,
} from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { BackgroundTaskStore } from "../../src/background/store.js";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import type { Account } from "../../src/identity/accounts.js";
import { SettingsService } from "../../src/identity/settings.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { OUTBOX_DISPATCH_FAILS } from "../../src/infra/outbox/outbox.dispatcher.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { createLogger } from "../../src/log.js";
import { MAINTENANCE_QUEUE_NAME } from "../../src/runtime/maintenance-queue.js";
import { HOLDER_REVOKE, SandboxOperationIntents } from "../../src/sandbox/operation-intents.js";
import { SandboxOperationReconcileJob } from "../../src/sandbox/operation-reconcile.job.js";
import { PermissionCeilingWrites } from "../../src/sandbox/permission-ceiling-writes.js";
import { PrivateHostKills } from "../../src/sandbox/private-host-kills.js";
import { DeviceProviders } from "../../src/sandbox/providers.js";
import { SandboxService } from "../../src/sandbox/sandbox.service.js";
import { networkApplyJob } from "../../src/sandbox/service-network-jobs.js";
import { runInBackgroundManaged } from "../../src/tools/builtins/sandbox/bash.js";
import { truncateTables } from "../helpers/db.js";
import { accountsFor } from "../helpers/identity.js";
import {
  barrier,
  managedCapabilities,
  managedOutputProvider,
  managedTaskFixture,
} from "../helpers/managed-background.js";
import { MODEL_PLUGINS_CONFIG } from "../helpers/model-plugins.js";
import { drainOutbox } from "../helpers/outbox.js";
import { startKernel, type TestKernel, waitFor } from "../helpers/runs.js";
import { seedDevice } from "../helpers/sandbox.js";
import { seedConversation } from "../helpers/tool-fixtures.js";

/** The settings writer, outbox, relay and maintenance worker must fence exactly the tags
 * issued under the previous policy, including a start still in transit. */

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

/** An instance provider supports both open and allowlisted egress. */
async function fullAccessFixture(stat?: DeviceProvider["stat"]) {
  await platformNetwork("open");
  const provider = managedOutputProvider();
  provider.impl = {
    ...provider.impl,
    ...(stat && { stat }),
    declarations: {
      ...provider.impl.declarations,
      owner: false,
      outsideSandbox: false,
      egressAllowlist: true,
    },
  };
  const f = await managedTaskFixture({
    kernels: [k],
    raw,
    login: ownerLogin,
    password: PW,
    accountId: owner.id,
    launch: false,
    provider,
  });
  const intent = (operationId = f.operationId) =>
    f.db
      .selectFrom("sandbox_operation_intents")
      .selectAll()
      .where("operation_id", "=", operationId)
      .executeTakeFirstOrThrow();
  const taskOf = (id: string) =>
    f.db.selectFrom("background_tasks").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
  return { ...f, intent, taskOf };
}

const registryHosts = ["registry.npmjs.org"];
const platformNetwork = (mode: "open" | "allowlist", hosts = registryHosts) =>
  asPlatform("Set the platform public network policy", () =>
    k.app.get(SettingsService).update({ devicesNetwork: { mode, hosts } }, admin.id),
  );
const platformNetworkNarrowed = () => platformNetwork("allowlist");

const revokeJobId = (operationId: string, suffix = "") =>
  `sandbox-operation-revoke-${operationId}${suffix}`;

/**
 * Waits until the maintenance job `jobId` has run: its outbox row was relayed (the job added), then
 * the BullMQ job is gone (it completed: maintenance jobs are removed on completion).
 */
async function maintenanceJobRan(jobId: string): Promise<void> {
  await drainOutbox(k.app, { jobId });
  await waitFor(
    async () => (await maintenance.getJob(jobId)) == null,
    30_000,
    `the maintenance job ${jobId} ran`,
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

it("the maintenance worker confirms the installed network only after a provider reply", async () => {
  const release = barrier();
  const replies: { token: number | undefined; network: unknown }[] = [];
  const f = await fullAccessFixture(async (handle, args) => {
    replies.push({ token: handle.networkFence?.token, network: args.rules.publicNetwork });
    await release.promise;
    return null;
  });
  const sandbox = k.app.get(SandboxService);
  const target = { orgId: f.orgId, deviceId: f.deviceId };
  const limits = () => withOrgScope(f.orgId, () => sandbox.limitsState(target));
  const evidence = () =>
    f.db
      .selectFrom("device_instances")
      .select(["generation", "instance_limits", "status"])
      .where("org_id", "=", f.orgId)
      .where("device_id", "=", f.deviceId)
      .executeTakeFirstOrThrow();
  const prior = await evidence();
  expect(prior.instance_limits).toMatchObject({ network: { kind: "open-public" } });
  const deliveries = vi.spyOn(sandbox, "reconcileNetwork");
  holdMaintenance = true;
  try {
    await platformNetworkNarrowed();
    const job = await f.db
      .selectFrom("outbox")
      .select(["job_id", "data"])
      .where("org_id", "=", f.orgId)
      .where("job_name", "=", "sandbox-network-apply")
      .executeTakeFirstOrThrow();
    const epoch = await f.db
      .selectFrom("permission_authority_epochs")
      .select("revision")
      .where("kind", "=", "platform")
      .where("id", "=", "platform")
      .executeTakeFirstOrThrow();
    const replay = networkApplyJob({ ...target, level: "platform", epoch: epoch.revision });
    expect(job.data).toEqual(replay.data);
    expect(await evidence()).toEqual(prior);
    expect(await limits()).toMatchObject({
      pendingNextUse: true,
      effective: { network: { kind: "allowlist", hosts: registryHosts } },
    });
    holdMaintenance = false;
    await f.db
      .updateTable("outbox")
      .set({ next_attempt_at: new Date(0) })
      .where("org_id", "=", f.orgId)
      .where("job_id", "=", job.job_id)
      .execute();
    await drainOutbox(k.app, { jobId: job.job_id });
    await waitFor(
      async () => replies[0],
      30_000,
      "the provider receives the queued network update",
    );
    const pending = await evidence();
    expect(replies).toEqual([{ token: pending.generation, network: { allowlist: registryHosts } }]);
    expect(pending.instance_limits).toMatchObject({
      network: { kind: "open-public" },
      pending: { network: { kind: "allowlist", hosts: registryHosts } },
    });
    expect(await limits()).toMatchObject({ pendingNextUse: true });
    expect(await (await maintenance.getJob(job.job_id))?.getState()).toBe("active");
    release.resolve();
    await maintenanceJobRan(job.job_id);
    const settled = await evidence();
    expect(settled.generation).toBe(pending.generation + 1);
    expect(settled.instance_limits).toMatchObject({ networkGeneration: settled.generation });
    expect(settled.instance_limits).toMatchObject({
      network: { kind: "allowlist", hosts: registryHosts },
    });
    expect(settled.instance_limits).not.toHaveProperty("pending");
    expect(await limits()).toMatchObject({ pendingNextUse: false });
    // Replay the same wake-up after losing the worker acknowledgement.
    expect(replay.jobId).toBe(job.job_id);
    await k.app.get(TransactionHost).run(() => k.app.get(OutboxService).add(replay));
    await maintenanceJobRan(job.job_id);
    expect(await evidence()).toEqual(settled);
    expect(replies).toHaveLength(1);
    expect(deliveries.mock.calls.filter(([data]) => data.deviceId === f.deviceId)).toEqual([
      [replay.data],
      [replay.data],
    ]);
  } finally {
    deliveries.mockRestore();
    release.resolve();
    holdMaintenance = false;
  }
});

it("a platform network narrowing reaches the exact command tag through the outbox and the worker", async () => {
  const f = await fullAccessFixture();
  await withOrgScope(f.orgId, async () =>
    runInBackgroundManaged(f.depsOf(k), await f.ctxFor(), {
      command: "npm run dev",
      description: "Serve",
      run_in_background: true,
    }),
  );
  expect((await f.intent()).rules).toMatchObject({ writeRoots: "instance", publicNetwork: "open" });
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
  await maintenanceJobRan(revokeJobId(f.operationId));
  expect(await f.intent()).toMatchObject({ revoke_acknowledged: true });
  expect(f.provider.calls.stop).toEqual([ref.tag]);
  expect(f.provider.only()).toMatchObject({ ref, cancelled: true });
  expect(await f.taskRow()).toMatchObject({ status: "stopped", launch_state: "terminal" });
  expect(await f.finishedEvents()).toHaveLength(1);

  // the same revoke delivered again (same job id) is harmless once it has run: no second stop,
  // no second finish
  await redeliver(f.operationId, revokeJobId(f.operationId));
  await maintenanceJobRan(revokeJobId(f.operationId));
  expect(f.provider.calls.stop).toHaveLength(1);
  expect(await f.finishedEvents()).toHaveLength(1);
  expect(await f.intent()).toMatchObject({ state: "revoked", revoke_acknowledged: true });
  expect(await f.taskRow()).toMatchObject({ status: "stopped", launch_state: "terminal" });
});

it.each(["beforeStart", "afterStart"] as const)(
  "a stop received %s fences a delayed provider reply",
  async (when) => {
    const f = await fullAccessFixture();
    const entered = barrier(),
      release = barrier();
    f.provider.state[when] = async () => {
      entered.resolve();
      await release.promise;
    };
    const launch = withOrgScope(f.orgId, async () =>
      runInBackgroundManaged(f.depsOf(k), await f.ctxFor(), {
        command: "true",
        description: "Example",
        run_in_background: true,
      }),
    ).catch((err: unknown) => err);
    try {
      await Promise.race([entered.promise, launch]);
      const before = await f.intent();
      expect(before.state).toBe("dispatching");
      await platformNetworkNarrowed();
      await maintenanceJobRan(revokeJobId(f.operationId));
      expect(f.provider.calls.stop).toEqual([before.tag]);
      expect(await f.intent()).toMatchObject({
        state: "revoked",
        outcome_unknown: true,
        revoke_acknowledged: true,
      });
    } finally {
      release.resolve();
      await launch;
    }
    expect(f.provider.executions.size).toBe(when === "beforeStart" ? 0 : 1);
    if (when === "afterStart") expect(f.provider.only().cancelled).toBe(true);
    expect(await f.taskRow()).toMatchObject({ status: "stopped", launch_state: "terminal" });
    expect(f.provider.calls.start).toBe(1);
  },
);

it("a network narrowing revokes only open-network work: an allowlist sibling keeps its grant and keeps running", async () => {
  const f = await fullAccessFixture();
  // Admit the narrow sibling first. The later widening must not rewrite its recorded scope.
  await platformNetworkNarrowed();
  const allowlistTask = await f.launchAnother();
  await platformNetwork("open");
  const openTask = await f.launchAnother();
  const opOf = async (id: string) => (await f.taskOf(id)).operation_id as string;
  const open = await f.intent(await opOf(openTask)),
    allowed = await f.intent(await opOf(allowlistTask));
  expect(open.rules.publicNetwork).toBe("open");
  expect(allowed.rules.publicNetwork).toEqual({ allowlist: registryHosts });
  await platformNetworkNarrowed();
  expect((await f.intent(await opOf(openTask))).state).toBe("revoked");
  expect((await f.intent(await opOf(allowlistTask))).state).toBe("background-running");
  await maintenanceJobRan(revokeJobId(await opOf(openTask)));
  expect(await f.intent(await opOf(openTask))).toMatchObject({ revoke_acknowledged: true });
  expect(f.provider.calls.stop).toEqual([open.tag]);
  expect(f.provider.executions.get(open.tag)?.cancelled).toBe(true);
  expect(f.provider.executions.get(allowed.tag)?.cancelled).toBeUndefined();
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

it("a narrowed ceiling applies before the dispatch commit", async () => {
  const f = await fullAccessFixture();
  await platformNetworkNarrowed();
  await f.launchAnother();
  expect(f.provider.executions.size).toBe(1);
  for (const e of f.provider.executions.values()) {
    const r = await f.db
      .selectFrom("sandbox_operation_intents")
      .select("rules")
      .where("org_id", "=", f.orgId)
      .where("device_id", "=", f.deviceId)
      .where("tag", "=", e.ref.tag)
      .executeTakeFirstOrThrow();
    expect(r.rules.publicNetwork).toEqual({ allowlist: registryHosts });
  }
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
  // Hold the first stop while both deliveries leave the outbox.
  const entered = barrier();
  const release = barrier();
  f.provider.state.beforeStop = async () => {
    entered.resolve();
    await release.promise;
  };
  const jobs = [revokeJobId(f.operationId), revokeJobId(f.operationId, "-again")];
  await k.app.get(TransactionHost).run(async () => {
    await platformNetworkNarrowed();
    // A second delivery of the same obligation.
    await k.app.get(OutboxService).add({
      queue: "cap-kernel-maintenance",
      name: "sandbox-operation-revoke",
      jobId: jobs[1] as string,
      data: { operationId: f.operationId },
    });
  });
  for (const id of jobs) await drainOutbox(k.app, { jobId: id });
  await entered.promise;
  release.resolve();
  for (const id of jobs)
    await waitFor(async () => (await maintenance.getJob(id)) == null, 30_000, `${id} ran`);
  expect(new Set(f.provider.calls.stop)).toEqual(new Set([f.provider.only().ref.tag]));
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
  await maintenanceJobRan(revokeJobId(f.operationId));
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
    ...managedCapabilities,
    declarations: {
      ...managedCapabilities.declarations,
      owner: false,
      outsideSandbox: false,
      egressAllowlist: true,
    },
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
    async kill(_h: unknown, { tags }: { tags: string[] }) {
      record("kill", { tags });
      return { killed: [], stopped: tags };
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
  const method = o.method === "backgroundStart" ? "background" : "exec";
  const tag = deviceExecTag(Date.now(), randomUUID());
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
      tag,
      input: "{}",
      rules: JSON.stringify({ publicNetwork: "open", privateHosts: [], writeRoots: "instance" }),
      epochs: JSON.stringify({ platform: 0, org: 0, device: 0, root: 0 }),
      provider: o.provider ?? PROVIDER,
      provider_version: "test",
      instance_created_at: new Date(Number(o.generation)),
      instance_id: o.deviceId ?? f.deviceId,
      instance_handle:
        o.provider && o.provider !== PROVIDER
          ? null
          : JSON.stringify({ id: o.deviceId ?? f.deviceId, roots: ROOTS }),
      deadline: new Date(Date.now() + 60_000),
      retain_until: new Date(Date.now() + 120_000),
      state: o.state,
      execution_id: randomUUID(),
      holder_token: o.holder ?? randomUUID(),
      ...(o.state === "background-running" && {
        execution_ref: JSON.stringify({
          tag,
          startedAt: null,
          instanceId: o.deviceId ?? f.deviceId,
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
  const intent = await db()
    .selectFrom("sandbox_operation_intents")
    .selectAll()
    .where("operation_id", "=", operationId)
    .executeTakeFirstOrThrow();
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
        task_tag: intent.tag,
        instance_id: f.deviceId,
        instance_provider: PROVIDER,
        instance_provider_version: "test",
        instance_generation: String(intent.instance_created_at?.getTime()),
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
  await withOrgScope(f.orgId, async () =>
    intents.acknowledgeRevocation(await intents.read(dispatched)),
  );
  await withOrgScope(f.orgId, async () =>
    intents.acknowledgeRevocation(await intents.read(admitted)),
  );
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
  const revokes = f.frames.filter((x) => x.op === "kill");
  const row = await withOrgScope(f.orgId, () => intents.read(operationId));
  expect(revokes.length).toBeGreaterThanOrEqual(1);
  for (const r of revokes) expect(r.args).toEqual({ tags: [row.tag] });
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
    await withOrgScope(f.orgId, async () => intents.defer(await intents.read(op), true));
    const owed = await db()
      .selectFrom("outbox")
      .select(["job_id", "org_id"])
      .where("queue", "=", MAINTENANCE_QUEUE_NAME)
      .orderBy("job_id")
      .execute();
    expect(owed).toEqual([
      { job_id: `${HOLDER_REVOKE}-${f.deviceId}-${dead}`, org_id: f.orgId },
      { job_id: revokeJobId(op), org_id: f.orgId },
      { job_id: revokeJobId(op, "-retry-1"), org_id: f.orgId },
    ]);
  } finally {
    await db().deleteFrom("outbox").where("queue", "=", MAINTENANCE_QUEUE_NAME).execute();
    holdMaintenance = false;
  }
});

it.each(["complete", "partial", "gone", "wrong", "lost"] as const)(
  "resume requires exact durable cancellation for each tag (%s)",
  async (answer) => {
    const f = await machineDevice();
    const sandbox = k.app.get(SandboxService);
    const run = () => withOrgScope(f.orgId, () => sandbox.ensureRunning(f.ctx, signal()));
    await run();
    const instance = await withOrgScope(f.orgId, () => sandbox.currentInstance(f.deviceId));
    if (!instance) throw new Error("missing instance");
    const generation = String(instance.createdAt.getTime());
    const id = await owedStart(f, generation);
    const row = await withOrgScope(f.orgId, () => k.app.get(SandboxOperationIntents).read(id));
    await db()
      .updateTable("device_instances")
      .set({ status: "suspended" })
      .where("device_id", "=", f.deviceId)
      .execute();
    const registry = k.app.get(DeviceProviders),
      entry = registry.forDevice(PROVIDER);
    if (!entry) throw new Error("missing provider");
    const order: string[] = [];
    registry.register({
      ...entry,
      version: "upgraded",
      impl: {
        ...entry.impl,
        async kill(h, { tags }) {
          expect(h.id).toBe(f.deviceId);
          expect(tags).toEqual([row.tag]);
          order.push("kill");
          if (answer === "lost") throw new Error("disconnected");
          if (answer === "gone") throw new Error("gone");
          return {
            killed: [],
            stopped: answer === "partial" ? [] : answer === "wrong" ? [randomUUID()] : [row.tag],
          };
        },
        async resume() {
          order.push("resume");
          return "resumed";
        },
      },
    });
    if (answer === "complete") {
      await run();
      expect(order.indexOf("resume")).toBeGreaterThan(0);
      expect(order[0]).toBe("kill");
    } else {
      await expect(run()).rejects.toThrow();
      expect(order).toEqual(["kill"]);
      expect(await revokeAcknowledged(id)).toBe(false);
    }
  },
);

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
    // Republishing unknown limits discovers a gone instance. Only destruction proves a stop.
    k.app.get(DeviceProviders).register({
      ...entry,
      impl: {
        ...entry.impl,
        async stat() {
          throw new SandboxGoneError("Instance is gone");
        },
      },
    });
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
    expect(destroy.mock.calls.map(([handle]) => handle)).toMatchObject([
      before.handle,
      before.handle,
    ]);
    expect((await read()).fs_handle).toEqual(before.fs_handle);
    expect((await read()).created_at.getTime()).toBeGreaterThan(before.created_at.getTime());
    expect(await destructionReceipts(f.deviceId)).toEqual([
      { provider: PROVIDER, instance_generation: generation, confirmed: true },
    ]);
    await maintenanceJobRan(revokeJobId(op, "-destroyed"));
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
  await maintenanceJobRan(revokeJobId(currentOp, "-destroyed"));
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

it("a deleted device keeps owing its exact stop across destruction", async () => {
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
    await withOrgScope(f.orgId, async () => intents.defer(await intents.read(op), true));
    await withOrgScope(f.orgId, async () => intents.defer(await intents.read(op), true));
    expect(owed).toEqual([revokeJobId(op, "-retry-1"), revokeJobId(op, "-retry-2")]);
    await db()
      .updateTable("devices")
      .set({ deleted_at: new Date() })
      .where("id", "=", f.deviceId)
      .execute();
    await withOrgScope(f.orgId, async () => intents.defer(await intents.read(op), true));
    expect(owed).toHaveLength(3);
    expect(await revokeAcknowledged(op)).toBe(false);
    await withOrgScope(f.orgId, () => sandbox.destroyDevice(f.deviceId));
    const wake = revokeJobId(op, "-destroyed");
    expect(owed).toContain(wake);
    await maintenanceJobRan(wake);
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

it.each(["exec", "backgroundStart"] as const)(
  "neither expiry nor a cloud destruction record confirms a missing enrolled %s stop",
  async (method) => {
    const f = await intentDevice();
    const generation = "1700000001000";
    const id = await seedIntent(f, {
      method,
      generation,
      state: "dispatching",
      provider: "@offline",
    });
    await db()
      .updateTable("sandbox_operation_intents")
      .set({
        state: "revoked",
        instance_machine_id: randomUUID(),
        deadline: new Date(0),
        retain_until: new Date(0),
      })
      .where("operation_id", "=", id)
      .execute();
    await db()
      .insertInto("device_instance_destructions")
      .values({
        device_id: f.deviceId,
        provider: "@offline",
        instance_generation: generation,
        confirmed: true,
      })
      .execute();
    await withOrgScope(f.orgId, () => k.app.get(SandboxOperationReconcileJob).revoke(id));
    const row = await withOrgScope(f.orgId, () => k.app.get(SandboxOperationIntents).read(id));
    expect(row).toMatchObject({ state: "revoked", revoke_acknowledged: false, revoke_attempt: 1 });
  },
);

it.each(["running", "suspended"] as const)(
  "owner retirement replaces a %s cloud instance without claiming a stop",
  async (status) => {
    const f = await machineDevice();
    const sandbox = k.app.get(SandboxService);
    const run = () => withOrgScope(f.orgId, () => sandbox.ensureRunning(f.ctx, signal()));
    await run();
    const read = () =>
      db()
        .selectFrom("device_instances")
        .select(["fs_handle", "created_at"])
        .where("device_id", "=", f.deviceId)
        .executeTakeFirstOrThrow();
    const before = await read();
    const id = await owedStart(f, String(before.created_at.getTime()));
    await db()
      .updateTable("device_instances")
      .set({ status })
      .where("device_id", "=", f.deviceId)
      .execute();
    await db()
      .updateTable("sandbox_operation_intents")
      .set({ owner_acknowledged_uncertain: true, outcome_unknown: true })
      .where("operation_id", "=", id)
      .execute();
    const entry = k.app.get(DeviceProviders).forDevice(PROVIDER);
    if (!entry) throw new Error("missing fixture provider");
    const destroy = vi.spyOn(entry.impl, "destroy");
    const resume = vi.spyOn(entry.impl, "resume");
    await run();
    const after = await read();
    expect(destroy).toHaveBeenCalledOnce();
    expect(resume).not.toHaveBeenCalled();
    expect(after.fs_handle).toEqual(before.fs_handle);
    expect(after.created_at.getTime()).toBeGreaterThan(before.created_at.getTime());
    expect(await revokeAcknowledged(id)).toBe(false);
    await run();
    expect(destroy).toHaveBeenCalledOnce();
  },
);

it.each(["exec", "backgroundStart", "legacy", "orphan", "in-flight", "fenced-empty"] as const)(
  "private host %s debt cannot be acknowledged by a replacement enrollment",
  async (kind) => {
    const f = await machineDevice();
    const old = randomUUID(),
      hostId = randomUUID(),
      current = randomUUID();
    const id = await seedIntent(f, {
      method: kind === "backgroundStart" ? "backgroundStart" : "exec",
      state: "dispatching",
      generation: "1",
    });
    const intent = await db()
      .updateTable("sandbox_operation_intents")
      .set({
        state: "revoked",
        outcome_unknown: true,
        instance_machine_id: old,
        ...(kind === "legacy" && { legacy: true, legacy_method: "exec", tag: id }),
      })
      .where("org_id", "=", f.orgId)
      .where("operation_id", "=", id)
      .returning("tag")
      .executeTakeFirstOrThrow();
    const machine = {
      org_id: f.orgId,
      device_id: f.deviceId,
      account_id: f.accountId,
      name: "Test",
      os: "linux",
      arch: "arm64",
    };
    await db()
      .insertInto("device_machines")
      .values({
        ...machine,
        id: old,
        credential_hash: randomUUID(),
        ...(kind === "fenced-empty" && { legacy_settlement_fence: randomUUID() }),
      })
      .execute();
    const replace = async () => {
      await db()
        .updateTable("device_machines")
        .set({ revoked_at: new Date() })
        .where("org_id", "=", f.orgId)
        .where("id", "=", old)
        .execute();
      await db()
        .insertInto("device_machines")
        .values({ ...machine, id: current, credential_hash: randomUUID() })
        .execute();
    };
    const entry = k.app.get(DeviceProviders).forDevice(PROVIDER);
    if (!entry) throw new Error("missing test provider");
    const kill = vi.spyOn(entry.impl, "kill").mockImplementation(async (_h, { tags }) => {
      await replace();
      return { killed: [], stopped: [...tags] };
    });
    if (kind !== "in-flight") await replace();
    await db()
      .insertInto("device_private_hosts")
      .values({
        id: hostId,
        org_id: f.orgId,
        device_id: f.deviceId,
        granted_by: f.accountId,
        host: "private.example",
        revoked_at: new Date(),
        kill_tags: kind === "fenced-empty" ? [] : [kind === "orphan" ? randomUUID() : intent.tag],
      })
      .execute();
    const delivery = withOrgScope(f.orgId, () =>
      k.app.get(PrivateHostKills).deliver({
        hostId,
        orgId: f.orgId,
        deviceId: f.deviceId,
      }),
    );
    if (kind === "fenced-empty") await delivery;
    else await expect(delivery).rejects.toThrow("unconfirmed");
    expect(kill).toHaveBeenCalledTimes(kind === "in-flight" ? 1 : 0);
    expect(await revokeAcknowledged(id)).toBe(false);
    expect(
      await db()
        .selectFrom("device_private_hosts")
        .select("kill_acked_at")
        .where("org_id", "=", f.orgId)
        .where("id", "=", hostId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ kill_acked_at: null });
  },
);
