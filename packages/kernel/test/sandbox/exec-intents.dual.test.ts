import {
  type DeviceProvider,
  deviceExecTagTime,
  type ExecStatus,
  FileSystemGoneError,
} from "@capybara-hq/plugin-sdk";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { BackgroundLaunchLock } from "../../src/background/launch-lock.js";
import { BackgroundTaskStore } from "../../src/background/store.js";
import { EventLog } from "../../src/conversations/event-log.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { liveDelegation } from "../../src/devices/live-delegation.js";
import { withdrawAuthority } from "../../src/devices/withdraw-authority.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { XactLock } from "../../src/infra/database/xact-lock.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import { createHeldOperations } from "../../src/sandbox/held-operations.js";
import type { SandboxOperationAuthority } from "../../src/sandbox/operation-authority.js";
import {
  type OperationInvocation,
  operationIdFor,
  SandboxOperationIntents,
} from "../../src/sandbox/operation-intents.js";
import { OperationPayloads } from "../../src/sandbox/operation-payloads.js";
import { SandboxOperationReconcileJob } from "../../src/sandbox/operation-reconcile.job.js";
import { PermissionAuthorityEpochStore } from "../../src/sandbox/permission-authority-epochs.js";
import { PermissionAuthorityLock } from "../../src/sandbox/permission-authority-lock.js";
import type { NetworkChange } from "../../src/sandbox/permission-ceiling-writes.js";
import { PermissionCeilingWrites } from "../../src/sandbox/permission-ceiling-writes.js";
import { permissionScopeHash } from "../../src/sandbox/permission-facts.js";
import { PermissionInstanceWrites } from "../../src/sandbox/permission-instance-writes.js";
import { PermissionTransitions } from "../../src/sandbox/permission-transitions.js";
import { DevicePrivateHosts } from "../../src/sandbox/private-hosts.js";
import type { ServiceNetworks } from "../../src/sandbox/service-networks.js";
import { NO_PUSH } from "../helpers/identity.js";
import { sandboxLeasesFor } from "../helpers/sandbox.js";

let pg: TestContainer;
let cache: TestContainer;
let redisA: Redis;
let redisB: Redis;
function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { resolve, promise };
}
const required = <T>(value: T | null | undefined): T => {
  if (value === undefined || value === null) throw new Error("Missing test fixture");
  return value;
};
const pools: ReturnType<typeof createDb>[] = [];
const replicas: ReturnType<typeof replica>[] = [];
const subject = { orgId: "org", deviceId: "device", rootConversationId: "root" };
const ctx = {
  orgId: "org",
  deviceId: "device",
  holderConversationId: "root",
  actor: { accountId: "owner", conversationId: "root", runId: "run" },
};
const instance = {
  verifyPublication: async (rules: import("@capybara-hq/plugin-sdk").OperationRules) => rules,
  provider: "fake",
  providerVersion: "1",
  generation: "1",
  handle: { id: "original" },
};
const invocation = (): OperationInvocation => ({
  claim: {
    orgId: "org",
    conversationId: "root",
    rootId: "root",
    runId: "run",
    executionId: "execution-1",
  },
  callId: "call",
  ordinal: 0,
  deadlineMs: Date.now() + 60000,
});
const testLogger = () => createLogger("error", { write: () => {} });
function replica(
  pool: ReturnType<typeof createDb>,
  authoritySource?: "auto" | "once",
  providers?: ConstructorParameters<typeof PermissionCeilingWrites>[7],
) {
  const log = testLogger(),
    host = new TransactionHost(pool, log),
    db = new KernelDb(pool, host);
  const lock = new PermissionAuthorityLock(db, host, new XactLock(db, host));
  const epochs = new PermissionAuthorityEpochStore(db, host, lock);
  const authority = {
    resolveInvocation: async () => {
      await lock.acquire(subject, { kind: "admit" });
      const vector = await epochs.readLocked(subject);
      return {
        rules: { writeRoots: ["/work"], publicNetwork: "open", privateHosts: ["private.test"] },
        owner: !!authoritySource,
        workSource: {
          authoritySource,
          grant: authoritySource
            ? await liveDelegation(db.db, { ...subject, accountId: "owner", runId: "run" })
            : undefined,
          unattended: false,
          outside: false,
          directories: [],
          hosts: [],
        },
        rootConversationId: "root",
        admitBeforeMs: Date.now() + 60000,
        profileRevision: required(vector.root),
        ceilingRevision: permissionScopeHash(vector),
        permissionGrantId: null,
        grantedHosts: [],
        executionGrants: null,
      };
    },
  } as unknown as SandboxOperationAuthority;
  const outbox = new OutboxService(host, db, async () => {});
  const transitions = new PermissionTransitions(
    db,
    host,
    lock,
    new EventLog(db, { publish: async () => {} }, log, outbox, host, NO_PUSH),
    outbox,
    { publishAfterCommit: () => undefined },
  );
  return {
    outbox,
    host,
    db,
    tasks: new BackgroundTaskStore(
      db,
      host,
      new BackgroundLaunchLock(new XactLock(db, host), host),
      outbox,
    ),
    lock,
    epochs,
    ceilings: new PermissionCeilingWrites(
      transitions,
      db,
      host,
      lock,
      epochs,
      outbox,
      {
        get: () => ({}) as never,
        fieldSource: () => undefined,
      },
      providers,
    ),
    intents: new SandboxOperationIntents(
      db,
      host,
      lock,
      epochs,
      authority,
      outbox,
      new OperationPayloads(db, host),
    ),
  };
}
const initialConfig = () =>
  KernelConfigSchema.parse({
    db: { url: "postgres://unused/test" },
    redis: { url: "redis://unused" },
    masterKey: Buffer.alloc(32, 1).toString("base64"),
  });
beforeAll(async () => {
  pg = await startTestPostgres();
  cache = await startTestRedis({ shared: true });
  redisA = new Redis(cache.url);
  redisB = new Redis(cache.url);
  pools.push(createDb(pg.url, 5), createDb(pg.url, 5));
  const pool = required(pools[0]);
  await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  replicas.push(...pools.map((pool) => replica(pool)));
  const first = required(replicas[0]);
  await new PermissionConfigPublication(
    first.db,
    first.host,
    new KernelConfigService({ config: initialConfig(), env: {} }, testLogger()),
    first.ceilings,
  ).initialize();
  await sql`
    insert into capybara.orgs(id,name,slug) values ('org','Org','org');
    insert into capybara.accounts(id,display_name) values ('owner','Owner');
    insert into capybara.devices(id,org_id,owner_kind,owner_account_id) values ('device','org','personal','owner');
    insert into capybara.conversations(id,org_id,account_id,kind,external,last_seq) values ('root','org','owner','external','{}',1);
    insert into capybara.runs(id,conversation_id,execution_id,trigger_account_id,status,agent_version) values ('run','root','execution-1','owner','running',1);
    insert into capybara.conversation_events(conversation_id,org_id,run_id,type,payload,seq) values ('root','org','run','tool_call_started','{"callId":"call"}',1);
    insert into capybara.device_instances(device_id,org_id,provider,created_at,handle,status) values ('device','org','fake',to_timestamp(0.001),'{"id":"original"}','running');
  `.execute(pool);
});
afterAll(async () => {
  await Promise.all(pools.map((p) => p.destroy()));
  redisA?.disconnect();
  redisB?.disconnect();
  await cache?.stop();
  await pg?.stop();
});
beforeEach(async () => {
  await sql`truncate capybara.device_work_dependencies,capybara.device_work_bindings,capybara.device_provider_stop_evidence,
    capybara.device_instance_destructions,capybara.device_private_hosts,capybara.background_tasks,capybara.sandbox_operation_payload_chunks,capybara.sandbox_operation_intents,capybara.permission_authority_epochs,capybara.outbox; update capybara.device_instances set status='running',instance_limits=null,handle='{"id":"original"}', created_at=to_timestamp(0.001);update capybara.runs set execution_id='execution-1',status='running'`.execute(
    required(pools[0]),
  );
});
const a = () => required(replicas[0]),
  b = () => required(replicas[1]);

import { KernelConfigSchema } from "../../src/config/schema.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { PermissionConfigPublication } from "../../src/sandbox/permission-config-publication.js";

it("publishes config by CAS and rejects stale replicas and stale publication order", async () => {
  const config = initialConfig();
  const c1 = new KernelConfigService({ config, env: {} }, testLogger()),
    c2 = new KernelConfigService({ config, env: {} }, testLogger());
  const p1 = new PermissionConfigPublication(a().db, a().host, c1, a().ceilings),
    p2 = new PermissionConfigPublication(b().db, b().host, c2, b().ceilings);
  await p1.initialize();
  await p2.initialize();
  const active = await a()
    .db.selectFrom("permission_config_publication")
    .selectAll()
    .executeTakeFirstOrThrow();
  expect(active).toHaveProperty("projection", {
    version: 4,
    network: { mode: { kind: "deployment-setting" }, hosts: { kind: "deployment-setting" } },
  });
  expect(JSON.stringify(active)).not.toContain(config.masterKey);
  const next = structuredClone(config);
  next.devices.allowedProfiles = ["request-approval"];
  const ready = barrier(),
    release = barrier(),
    attempt = barrier();
  const writer = a().ceilings.lock.bind(a().ceilings),
    reader = b().lock.acquire.bind(b().lock);
  const writerSpy = vi.spyOn(a().ceilings, "lock").mockImplementation(async (subject, level) => {
    await writer(subject, level);
    ready.resolve();
    await release.promise;
  });
  const readerSpy = vi.spyOn(b().lock, "acquire").mockImplementation(async (subject, intent) => {
    attempt.resolve();
    return reader(subject, intent);
  });
  const publishing = p1.publish(config, next);
  await Promise.race([ready.promise, publishing]);
  const admission = begin(b());
  try {
    await Promise.race([attempt.promise, admission]);
    release.resolve();
    await publishing;
    expect((await admission).row.epochs.platform).toBe(1);
  } finally {
    release.resolve();
    readerSpy.mockRestore();
    writerSpy.mockRestore();
  }
  await p2.publish(config, next);
  await expect(p2.assertCurrent()).rejects.toThrow("has not applied");
  const stale = structuredClone(config);
  stale.devices.allowedProfiles = ["request-approval", "approve-for-me"];
  await expect(p2.publish(config, stale)).rejects.toThrow("changed on another replica");
  const row = await a()
    .db.selectFrom("permission_authority_epochs")
    .select("revision")
    .where("kind", "=", "platform")
    .executeTakeFirstOrThrow();
  expect(row.revision).toBe(1);
});

const start = { command: "true", cwd: "/work", timeoutMs: 10000, maxOutputBytes: 1000 };
const signal = new AbortController().signal;
const begin = (r: ReturnType<typeof replica>, input: unknown = start, i = invocation()) =>
  r.intents.begin(ctx, i, instance, "exec", input, "holder", signal);
function worker(r: ReturnType<typeof replica>, impl: Partial<DeviceProvider>, live = false) {
  return new SandboxOperationReconcileJob(
    r.intents,
    { forDevice: () => ({ plugin: "fake", version: "new-version", impl: impl as DeviceProvider }) },
    r.tasks,
    {
      settleStopped: async (task) => {
        await r.tasks.finish(task.id, { status: "stopped" }, { launchState: "terminal" });
      },
    },
    { holderLive: async () => live },
  );
}
it("an unknown outcome settles by status on the original tag and the command runs once", async () => {
  const exec = vi.fn(async () => {
    throw new Error("response lost");
  });
  const { row } = await begin(a());
  expect(deviceExecTagTime(row.tag)).not.toBeNull();
  const held = createHeldOperations(
    { exec } as unknown as DeviceProvider,
    instance.handle,
    signal,
    async (_, __, invoke) => invoke({ tag: row.tag, actor: ctx.actor, rules: row.rules }, signal),
  );
  await expect(held.exec(instance.handle, { ...start, signal })).rejects.toThrow("response lost");
  await a().intents.unknown(row);
  const backgroundStatus = vi.fn(
    async (): Promise<ExecStatus> => ({ state: "exited", exitCode: 0 }),
  );
  await worker(b(), { exec, backgroundStatus }).reconcile(row.operation_id);
  expect(backgroundStatus).toHaveBeenCalledExactlyOnceWith(
    instance.handle,
    { tag: row.tag },
    expect.any(AbortSignal),
  );
  expect(exec).toHaveBeenCalledOnce();
  const replay = await begin(a());
  expect(replay.fresh).toBe(false);
  expect(replay.row).toMatchObject({ state: "completed", tag: row.tag });
  await expect(begin(b(), { ...start, command: "false" })).rejects.toThrow("different input");
});
it.each(["unknown", "too_old"] as const)(
  "a foreground %s answer remains uncertain without replay",
  async (state) => {
    const { row } = await begin(a());
    await a().intents.unknown(row);
    await worker(b(), { backgroundStatus: async () => ({ state }) }).reconcile(row.operation_id);
    const replay = await begin(a());
    expect(replay.fresh).toBe(false);
    expect(replay.row.outcome_unknown).toBe(true);
    expect(replay.row.revoke_acknowledged).toBe(false);
    expect(replay.row.state).toBe("revoked");
    await b().intents.acknowledgeRevocation({ ...row, device_id: "wrong" });
    await b().intents.acknowledgeRevocation({ ...row, org_id: "wrong" });
    expect((await a().intents.read(row.operation_id)).revoke_acknowledged).toBe(false);
    await expect(a().intents.result(replay.row)).rejects.toThrow();
  },
);
it("an uncertain file write is neither queried nor replayed", async () => {
  const write = () =>
    a().intents.begin(
      ctx,
      invocation(),
      instance,
      "writeFile",
      { path: "/work/file", data: new Uint8Array([1]) },
      "holder",
      signal,
    );
  const { row } = await write();
  await a().intents.unknown(row);
  const backgroundStatus = vi.fn();
  await worker(b(), { backgroundStatus }).reconcile(row.operation_id);
  expect(backgroundStatus).not.toHaveBeenCalled();
  expect(await write()).toMatchObject({
    fresh: false,
    row: { outcome_unknown: true, input: null },
  });
});
it("only a current, recorded run claim may dispatch", async () => {
  await expect(begin(a(), start, { ...invocation(), callId: "forged" })).rejects.toThrow(
    "no recorded",
  );
  await expect(begin(a(), start, { ...invocation(), deadlineMs: Date.now() - 1 })).rejects.toThrow(
    "deadline",
  );
  await expect(
    begin(a(), start, { ...invocation(), claim: { ...invocation().claim, executionId: "stale" } }),
  ).rejects.toThrow("no longer current");
});
it("rejects a changed command on a consumed execution identity across replicas", async () => {
  const first = await begin(a());
  expect(first.fresh).toBe(true);
  await expect(begin(b(), { ...start, command: "false" })).rejects.toThrow("different input");
  expect(await begin(b())).toMatchObject({
    fresh: false,
    row: { tag: first.row.tag, rules: first.row.rules },
  });
});
it("concurrent callers commit one dispatch and reuse large bounded results", async () => {
  const rows = await Promise.all([begin(a()), begin(b())]);
  expect(rows.filter((r) => r.fresh)).toHaveLength(1);
  const { row } = required(rows[0]);
  const result = { ...start, stdout: "x".repeat(140000) };
  await a().intents.settle(row, result);
  expect(await b().intents.result((await begin(b())).row)).toEqual(result);
});
it("an ambiguous paused background result leaves a stop owed", async () => {
  const i = invocation(),
    id = operationIdFor(i),
    now = Date.now();
  const args = {
    ...start,
    taskId: "bt_abcdef",
    retainUntilMs: now + 60000,
    outputPath: "/work/.capybara/tasks/bt_abcdef.out",
  };
  await a().tasks.reserveManaged(
    {
      id: args.taskId,
      orgId: "org",
      conversationId: "root",
      sandboxConversationId: "root",
      deviceId: "device",
      runId: "run",
      callId: "call",
      triggerAccountId: "owner",
      description: "test",
      command: args.command,
      operationId: id,
      workingRoot: args.cwd,
      outputPath: args.outputPath,
      startedAt: new Date(now),
      deadlineAt: new Date(now + 10000),
      retainUntil: new Date(args.retainUntilMs),
    },
    10,
  );
  const { row } = await a().intents.begin(
    ctx,
    i,
    instance,
    "backgroundStart",
    args,
    "holder",
    signal,
  );
  await a().intents.unknown(row);
  await worker(b(), {
    backgroundStatus: async () => ({ state: "exited", exitCode: null }),
  }).reconcile(id);
  expect(await a().intents.read(id)).toMatchObject({
    state: "revoked",
    outcome_unknown: true,
    revoke_acknowledged: false,
  });
});

async function backgroundDispatch() {
  const i = invocation(),
    id = operationIdFor(i),
    now = Date.now();
  const args = {
    ...start,
    taskId: "bt_abcdef",
    retainUntilMs: now + 60000,
    outputPath: "/work/.capybara/tasks/bt_abcdef.out",
  };
  await a().tasks.reserveManaged(
    {
      id: args.taskId,
      orgId: "org",
      conversationId: "root",
      sandboxConversationId: "root",
      deviceId: "device",
      runId: "run",
      callId: "call",
      triggerAccountId: "owner",
      description: "test",
      command: args.command,
      operationId: id,
      workingRoot: args.cwd,
      outputPath: args.outputPath,
      startedAt: new Date(now),
      deadlineAt: new Date(now + 10000),
      retainUntil: new Date(args.retainUntilMs),
    },
    10,
  );
  const { row } = await a().intents.begin(
    ctx,
    i,
    instance,
    "backgroundStart",
    args,
    "holder",
    signal,
  );
  return { row, i, id, now };
}
it("revocation kills tagged background work across replicas, reowing a lost receipt after replacement", async () => {
  const { row, i, id, now } = await backgroundDispatch();
  await a().intents.acknowledgeBackground(row, new Date(now).toISOString());
  const foreground = await begin(a(), start, { ...i, ordinal: 1 });
  await sql`insert into capybara.device_private_hosts(id,org_id,device_id,host,granted_by) values ('00000000-0000-4000-8000-000000000001','org','device','private.test','owner')`.execute(
    required(pools[1]),
  );
  const other = b();
  const privateHosts = new DevicePrivateHosts(
    other.db,
    other.host,
    other.lock,
    other.epochs,
    other.ceilings,
    other.outbox,
    { invalidate: async () => {} } as unknown as ServiceNetworks,
  );
  expect(
    await privateHosts.revoke({
      orgId: "org",
      deviceId: "device",
      actorAccountId: "owner",
      hostId: "00000000-0000-4000-8000-000000000001",
    }),
  ).toBe(true);
  expect(
    (
      await a()
        .db.selectFrom("device_private_hosts")
        .select("kill_tags")
        .where("org_id", "=", "org")
        .where("device_id", "=", "device")
        .executeTakeFirstOrThrow()
    ).kill_tags,
  ).toEqual([row.tag, foreground.row.tag].sort());
  const foregroundKill = vi
    .fn()
    .mockResolvedValue({ killed: [foreground.row.tag], stopped: [foreground.row.tag] });
  await worker(a(), { kill: foregroundKill }).revoke(foreground.row.operation_id, 0, "org");
  expect(foregroundKill).toHaveBeenCalledWith(
    instance.handle,
    { tags: [foreground.row.tag] },
    expect.any(AbortSignal),
  );
  expect((await a().intents.read(foreground.row.operation_id)).revoke_acknowledged).toBe(true);
  await sql`update capybara.device_instances set handle='{"id":"replacement"}',created_at=now()`.execute(
    required(pools[1]),
  );
  const kill = vi
    .fn()
    .mockRejectedValueOnce(new Error("lost reply"))
    .mockResolvedValueOnce({ killed: [row.tag], stopped: [] })
    .mockResolvedValueOnce({ killed: [], stopped: [row.tag] });
  await worker(b(), { kill }).revoke(id, 0, "org");
  expect(await a().intents.read(id)).toMatchObject({
    revoke_acknowledged: false,
    revoke_attempt: 1,
  });
  expect(
    await a()
      .db.selectFrom("outbox")
      .selectAll()
      .where("job_name", "=", "sandbox-operation-revoke")
      .where("job_id", "like", `%${id}%`)
      .execute(),
  ).toHaveLength(2);
  const restarted = replica(required(pools[1]));
  await worker(restarted, { kill }).revoke(id, 1, "org");
  expect((await a().intents.read(id)).revoke_acknowledged).toBe(false);
  await worker(restarted, { kill }).revoke(id, 2, "org");
  expect((await a().intents.read(id)).revoke_acknowledged).toBe(true);
  expect(await a().tasks.byOperation(id)).toMatchObject({
    launchState: "terminal",
    status: "stopped",
  });
  expect(kill).toHaveBeenCalledTimes(3);
  for (const [h, req] of kill.mock.calls) {
    expect(h).toEqual(instance.handle);
    expect(req).toEqual({ tags: [row.tag] });
  }
});

it("keeps cloud legacy commands quarantined until an exact fenced destruction is confirmed", async () => {
  const { row } = await begin(a());
  await sql`update capybara.sandbox_operation_intents set state='revoked',outcome_unknown=true,legacy=true,legacy_method='exec' where operation_id=${row.operation_id}`.execute(
    required(pools[0]),
  );
  const kill = vi.fn().mockResolvedValue({ killed: [], stopped: [row.tag] });
  const job = worker(b(), { kill });
  await job.revoke(row.operation_id);
  expect(kill).not.toHaveBeenCalled();
  expect((await a().intents.read(row.operation_id)).revoke_acknowledged).toBe(false);
  await sql`insert into capybara.device_instance_destructions(device_id,provider,instance_generation,confirmed) values ('device','fake','1',false),('device','fake','2',true)`.execute(
    required(pools[1]),
  );
  await job.revoke(row.operation_id);
  expect((await a().intents.read(row.operation_id)).revoke_acknowledged).toBe(false);
  const age = () =>
    sql`update capybara.sandbox_operation_intents set updated_at=now()-interval '2 hours'`.execute(
      required(pools[1]),
    );
  await age();
  expect(await a().intents.requeueStops()).toBe(0);
  await a().intents.recordDestruction("org", "device", { provider: "fake", generation: "1" });
  expect(await a().intents.requeueStops()).toBe(1);
  await age();
  const pool = required(pools[1]);
  await sql`insert into capybara.device_machines(org_id,device_id,account_id,credential_hash,name,os,arch)
      values('org','device','owner','historical','Local','linux','arm64')`.execute(pool);
  try {
    expect(await b().intents.requeueStops()).toBe(0);
  } finally {
    await sql`delete from capybara.device_machines where org_id='org' and device_id='device'`.execute(
      pool,
    );
  }
  await job.revoke(row.operation_id);
  expect(await a().intents.read(row.operation_id)).toMatchObject({
    outcome_unknown: true,
    revoke_acknowledged: true,
  });
  expect(kill).not.toHaveBeenCalled();
});
it("an enrollment change prevents a tag status or stop reaching the replacement", async () => {
  const { row } = await begin(a());
  const backgroundStatus = vi.fn(),
    kill = vi.fn();
  await sql`update capybara.sandbox_operation_intents set instance_machine_id=gen_random_uuid(),state='started-or-unknown',outcome_unknown=true where operation_id=${row.operation_id}`.execute(
    required(pools[0]),
  );
  const job = worker(b(), { backgroundStatus, kill });
  await job.reconcile(row.operation_id);
  await a().intents.abandon(await a().intents.read(row.operation_id));
  await job.revoke(row.operation_id);
  expect(backgroundStatus).not.toHaveBeenCalled();
  expect(kill).not.toHaveBeenCalled();
  expect(await a().intents.read(row.operation_id)).toMatchObject({
    state: "revoked",
    revoke_acknowledged: false,
  });
});

it("caps retry chains and requeues exhausted debts once from a bounded sweep", async () => {
  const { row } = await begin(a());
  await a().intents.abandon(row);
  const kill = vi.fn().mockRejectedValue(new Error("offline"));
  const job = worker(b(), { kill });
  for (let attempt = 0; attempt < 9; attempt++) await job.revoke(row.operation_id);
  expect(await a().intents.read(row.operation_id)).toMatchObject({
    revoke_attempt: 8,
    revoke_acknowledged: false,
  });
  await sql`update capybara.sandbox_operation_intents set updated_at=now()-interval '2 hours'`.execute(
    required(pools[1]),
  );
  expect(
    await Promise.all([a().intents.requeueStops(), b().intents.requeueStops()]).then(
      ([one, two]) => one + two,
    ),
  ).toBe(1);
});

it("waits for the live dispatcher before recovering and preserves its exact result", async () => {
  const { row } = await begin(a());
  const backgroundStatus = vi.fn().mockResolvedValue({ state: "exited", exitCode: 0 });
  await worker(b(), { backgroundStatus }, true).reconcile(row.operation_id);
  expect(backgroundStatus).not.toHaveBeenCalled();
  const result = { stdout: "original", stderr: "", exitCode: 0, truncated: false, timedOut: false };
  await a().intents.settle(row, result);
  expect(await b().intents.result((await begin(b())).row)).toEqual(result);
});
it("does not trust a stop receipt when enrollment changes inside the provider call", async () => {
  const pool = required(pools[1]);
  await sql`insert into capybara.device_machines(org_id,device_id,account_id,credential_hash,name,os,arch)
 values('org','device','owner','original','First','linux','arm64')`.execute(pool);
  try {
    const { row } = await begin(a());
    await a().intents.abandon(row);
    const kill = vi.fn(async () => {
      await sql`update capybara.device_machines set revoked_at=now() where credential_hash='original';
     insert into capybara.device_machines(org_id,device_id,account_id,credential_hash,name,os,arch)
       values('org','device','owner','replacement','Next','linux','arm64')`.execute(pool);
      return { killed: [], stopped: [row.tag] };
    });
    await worker(b(), { kill }).revoke(row.operation_id);
    expect(kill).toHaveBeenCalledOnce();
    expect(await a().intents.read(row.operation_id)).toMatchObject({
      revoke_acknowledged: false,
      outcome_unknown: true,
    });
    await expect(begin(a(), start, { ...invocation(), ordinal: 1 })).rejects.toThrow(
      "previous enrollment",
    );
  } finally {
    await sql`delete from capybara.device_machines where org_id='org' and device_id='device'`.execute(
      pool,
    );
  }
});

it.each(["auto", "once", undefined] as const)(
  "only forwards the admitted source %s on foreground and background launches",
  async (authoritySource) => {
    const { row } = await begin(a());
    const capture = vi.fn<DeviceProvider["exec"]>(async () => {
      throw new Error("captured");
    });
    const held = createHeldOperations(
      { exec: capture, startBackground: capture } as unknown as DeviceProvider,
      instance.handle,
      signal,
      async (_, __, invoke) =>
        invoke(
          {
            tag: row.tag,
            actor: ctx.actor,
            rules: row.rules,
            ...(authoritySource && { authoritySource }),
          },
          signal,
        ),
    );
    const args = {
      ...start,
      signal,
      authoritySource: authoritySource === "auto" ? "once" : "auto",
      deadline: { revision: 99 },
    };
    await expect(held.exec(instance.handle, args)).rejects.toThrow("captured");
    await expect(
      held.backgroundStart(instance.handle, {
        ...args,
        taskId: "bt_abcdef",
        outputPath: "/work/output",
        retainUntilMs: 1234,
      }),
    ).rejects.toThrow("captured");
    expect(capture).toHaveBeenCalledTimes(2);
    for (const [, request] of capture.mock.calls) {
      expect(request).toMatchObject({ tag: row.tag, timeoutMs: start.timeoutMs });
      expect(request).not.toHaveProperty("deadline");
      if (authoritySource) expect(request).toHaveProperty("authoritySource", authoritySource);
      else expect(request).not.toHaveProperty("authoritySource");
    }
  },
);

it.each([
  ["auto", false],
  ["auto", true],
  ["once", false],
] as const)(
  "a baseline %s command retains its exact authority across replica withdrawal (unknown=%s)",
  async (source, unknownStart) => {
    const pool = required(pools[0]);
    const sender = replica(pool, source);
    await sql`
      insert into capybara.agents(id,org_id,owner_account_id,visibility,current_version) values('agent','org','owner','private',1);
      update capybara.conversations set kind='chat',agent_id='agent',external=null,device_id='device',permission_profile='approve-for-me' where id='root';
      insert into capybara.device_machines(id,org_id,device_id,account_id,credential_hash,name,os,arch,consent,consent_revision)
      values('11000000-0000-4000-8000-000000000001','org','device','owner','credential','Local','linux','arm64',
      '{"epoch":"test","revision":1,"outsideSandbox":false,"hostServices":false}',1);
      insert into capybara.device_delegations(id,org_id,device_id,account_id,conversation_id,scope,decision)
      values('grant','org','device','owner','root','{"machineId":"11000000-0000-4000-8000-000000000001","epoch":"test"}','{}');
      `.execute(pool);
    try {
      const i = invocation();
      const { row, authoritySource } = await begin(sender, start, i);
      expect(authoritySource).toBe(source);
      const dependencies = await sender.db
        .selectFrom("device_work_dependencies")
        .select(["authority_kind", "authority_id"])
        .where("org_id", "=", "org")
        .execute();
      expect(dependencies).toEqual(
        source === "auto" ? [{ authority_kind: "delegation", authority_id: "grant" }] : [],
      );
      await sender.intents.checkCommandDispatch(ctx, i, row, source, signal);
      if (source === "auto" && !unknownStart) {
        const second = required(pools[1]);
        await sql`update capybara.device_work_dependencies set revision=revision+1 where authority_id='grant'`.execute(
          second,
        );
        await expect(
          sender.intents.checkCommandDispatch(ctx, i, row, source, signal),
        ).rejects.toThrow("binding changed");
        await sql`update capybara.device_work_dependencies set revision=revision-1 where authority_id='grant'`.execute(
          second,
        );
      }
      if (unknownStart) await sender.intents.unknown(row);
      const other = b();
      await other.host.run(async () => {
        await other.lock.acquire(subject, { kind: "write", level: "root" });
        await withdrawAuthority(
          other.db.db,
          other.outbox,
          { orgId: "org", rootConversationId: "root", autoOnly: true },
          "owner",
        );
      });
      const current = await other.intents.read(row.operation_id);
      expect(current.state).toBe(source === "auto" ? "revoked" : "dispatching");
      if (source === "auto") {
        expect(current.revoke_acknowledged).toBe(false);
        await expect(
          sender.intents.checkCommandDispatch(ctx, i, row, source, signal),
        ).rejects.toThrow();
      } else await sender.intents.checkCommandDispatch(ctx, i, row, source, signal);
    } finally {
      await sql`
        delete from capybara.device_delegations where id='grant';
        delete from capybara.device_machines where credential_hash='credential';
        update capybara.conversations set kind='external',agent_id=null,external='{}',device_id=null,permission_profile='request-approval' where id='root';
        delete from capybara.agents where id='agent';
      `.execute(pool);
    }
  },
);

const listed = (...hosts: string[]) => ({ mode: "allowlist" as const, hosts });
const mixed = {
  before: listed("*.example.org"),
  after: listed("api.example.org", "new.example.com"),
};
const publishNetwork = (r: ReturnType<typeof replica>, change: NetworkChange) => {
  const run = () =>
    r.host.run(async () => {
      await r.ceilings.lock(
        change.orgId ? { orgId: change.orgId } : {},
        change.orgId ? "org" : "platform",
      );
      await r.ceilings.publishNetworkLocked(change);
    });
  return change.orgId
    ? withOrgScope(change.orgId, run)
    : asPlatform("test platform network publication", run);
};
const changeFor = (policy: typeof mixed): NetworkChange => ({
  profiles: ["request-approval"],
  conversion: false,
  policies: new Map([["org", policy]]),
});
const networkJobs = () =>
  a()
    .db.selectFrom("outbox")
    .select(["job_id", "data"])
    .where("job_name", "in", [
      "sandbox-network-apply",
      "service-network",
      "sandbox-operation-revoke",
    ])
    .orderBy("job_id")
    .execute();
const revisions = () =>
  a()
    .db.selectFrom("permission_authority_epochs")
    .select(["id", "kind", "revision", "full_revision"])
    .orderBy("id")
    .execute();
const setCloudRules = async () =>
  sql`update capybara.sandbox_operation_intents set rules='{"writeRoots":"instance","privateHosts":[],"publicNetwork":{"allowlist":["lost.example.org"]}}'`.execute(
    required(pools[0]),
  );
it.each([false, true])(
  "network writer revokes exact background work and rejects a late start (ack=%s)",
  async (ack) => {
    const { row, now, id } = await backgroundDispatch();
    if (ack) await a().intents.acknowledgeBackground(row, new Date(now).toISOString());
    await setCloudRules();
    await publishNetwork(b(), {
      ...changeFor({ before: mixed.before, after: listed() }),
      orgId: "org",
    });
    await a().intents.acknowledgeBackground(row, new Date(now).toISOString());
    expect(await a().intents.read(id)).toMatchObject({
      tag: row.tag,
      state: "revoked",
      outcome_unknown: true,
    });
    expect(await a().tasks.byOperation(id)).toMatchObject({ launchState: "cancel-pending" });
    expect(await networkJobs()).toContainEqual({
      job_id: `sandbox-operation-revoke-${id}`,
      data: { operationId: id, orgId: "org" },
    });
    expect(await revisions()).toContainEqual({
      kind: "org",
      id: "org",
      revision: 1,
      full_revision: 0,
    });
  },
);
it.each(["admitted", "dispatching", "started-or-unknown"] as const)(
  "network writer revokes %s without a service lease",
  async (state) => {
    const { row } = await begin(a());
    await setCloudRules();
    await sql`update capybara.sandbox_operation_intents set state=${state}`.execute(
      required(pools[0]),
    );
    await publishNetwork(b(), changeFor(mixed));
    expect(await a().intents.read(row.operation_id)).toMatchObject({
      state: "revoked",
      outcome_unknown: state !== "admitted",
    });
    expect(await revisions()).toContainEqual({
      id: "device",
      kind: "device",
      revision: 0,
      full_revision: 1,
    });
    expect(await networkJobs()).toContainEqual({
      job_id: "sandbox-network-apply-platform-1-device",
      data: { level: "platform", epoch: 1, deviceId: "device", orgId: "org" },
    });
  },
);
it("network writer preserves equivalent coverage and existing retry debt", async () => {
  const { row } = await begin(a());
  await setCloudRules();
  const before = listed("*.example.org"),
    after = listed("*.example.org", "api.example.org");
  await publishNetwork(b(), changeFor({ before, after }));
  await publishNetwork(b(), changeFor({ before: after, after: before }));
  expect(await networkJobs()).toEqual([]);
  expect((await a().intents.read(row.operation_id)).state).not.toBe("revoked");
  expect(await revisions()).toContainEqual({
    id: "platform",
    kind: "platform",
    revision: 2,
    full_revision: 0,
  });
  await publishNetwork(b(), changeFor(mixed));
  const owed = await networkJobs();
  await publishNetwork(b(), changeFor({ before: mixed.after, after: mixed.after }));
  expect(await networkJobs()).toEqual(owed);
});
it("network writer refuses a foreign org map before changing epochs", async () => {
  const before = await revisions();
  await expect(
    publishNetwork(b(), {
      ...changeFor(mixed),
      orgId: "org",
      policies: new Map([["another", mixed]]),
    }),
  ).rejects.toThrow("only its own network");
  expect(await revisions()).toEqual(before);
});
it.each(["platform", "org"] as const)(
  "network writer %s mixed change rolls back and then commits only affected roots, revocations and jobs",
  async (level) => {
    const pool = required(pools[0]);
    const { row } = await begin(a());
    await setCloudRules();
    await sql`
 insert into capybara.orgs(id,name,slug) values ('other','Other','other');
 insert into capybara.devices(id,org_id,owner_kind,owner_account_id,provider) values
 ('other-device','other','personal','owner','fake'),('owned','org','personal','owner','personal');
 insert into capybara.device_instances(device_id,org_id,provider,handle,status) values
 ('other-device','other','fake','{"id":"x"}','running'),('owned','org','personal','{"id":"y"}','running');
 insert into capybara.conversations(id,org_id,device_id,account_id,kind,external,permission_profile,permission_consent) values
 ('r1','org','device','owner','external','{}','full-access','{}'),
 ('r2','other','other-device','owner','external','{}','full-access','{}'),
 ('r3','org','owned','owner','external','{}','full-access','{"owner":true}');
 insert into capybara.device_service_networks(org_id,device_id,account_id,machine_id,epoch,service,revision,generation,pending,expires_at,provenance,scopes)
 select org_id,id,'owner','machine','epoch','browser.browser',1,gen_random_uuid(),true,now()+interval '1 minute','test','[]' from capybara.devices where id in ('device','owned','other-device')
 `.execute(pool);
    const writer = replica(required(pools[1]), undefined, {
      forDevice: (provider) =>
        provider === "personal"
          ? {
              plugin: provider,
              version: "1",
              impl: { declarations: { owner: true } } as DeviceProvider,
            }
          : undefined,
    });
    const services = () =>
      a()
        .db.selectFrom("device_service_networks")
        .select(["device_id", "generation"])
        .orderBy("device_id")
        .execute();
    const roots = () =>
      a()
        .db.selectFrom("conversations")
        .select(["id", "permission_profile", "permission_revision"])
        .where("id", "in", ["r1", "r2", "r3"])
        .orderBy("id")
        .execute();
    const audits = () =>
      a()
        .db.selectFrom("audit_events")
        .select("id")
        .where("action", "=", "device.network_published")
        .orderBy("id")
        .execute();
    const change =
      level === "org"
        ? { ...changeFor(mixed), orgId: "org" }
        : {
            ...changeFor(mixed),
            policies: new Map([
              ["org", mixed],
              ["other", { before: listed(), after: listed() }],
            ]),
          };
    const snapshot = async () => [
      await revisions(),
      await services(),
      await roots(),
      await networkJobs(),
      await audits(),
    ];
    const auditCount = (await audits()).length;
    const before = await snapshot(),
      prior = await services(),
      initial = await roots();
    const add = writer.outbox.add.bind(writer.outbox);
    const fail = vi.spyOn(writer.outbox, "add").mockImplementation(async (job) => {
      if (job.name === "sandbox-network-apply") throw Error("rollback network");
      return add(job);
    });
    try {
      await expect(publishNetwork(writer, change)).rejects.toThrow("rollback network");
      expect(await snapshot()).toEqual(before);
      expect((await a().intents.read(row.operation_id)).state).not.toBe("revoked");
      fail.mockRestore();
      await publishNetwork(writer, change);
      expect(await audits()).toHaveLength(auditCount + 1);
      const updated = await services();
      expect(updated[0]).not.toEqual(prior[0]);
      expect(updated.slice(1)).toEqual(prior.slice(1));
      expect((await roots()).slice(1)).toEqual(initial.slice(1));
      expect((await roots())[0]).toMatchObject({
        permission_profile: "request-approval",
        permission_revision: 1,
      });
      expect(
        (await networkJobs()).filter((j) => j.job_id.startsWith("sandbox-network-apply")),
      ).toHaveLength(1);
      expect((await revisions()).filter((r) => r.full_revision)).toEqual([
        level === "org"
          ? { kind: "org", id: "org", revision: 1, full_revision: 1 }
          : { kind: "device", id: "device", revision: 0, full_revision: 1 },
      ]);
      expect((await a().intents.read(row.operation_id)).state).toBe("revoked");
    } finally {
      fail.mockRestore();
      await sql`delete from capybara.device_service_networks;delete from capybara.conversations where id in ('r1','r2','r3');delete from capybara.devices where id in ('other-device','owned');delete from capybara.orgs where id='other'`.execute(
        pool,
      );
    }
  },
);

import {
  permissionConfigFingerprint,
  permissionConfigProjection,
} from "../../src/sandbox/permission-config-publication.js";
import { SandboxService } from "../../src/sandbox/sandbox.service.js";

const job = { level: "platform" as const, epoch: 1, deviceId: "device", orgId: "org" };
const rebuilding = "00000000-0000-4000-8000-00000000000a";
async function deliveryScene(deviceId = job.deviceId) {
  const pool = required(pools[0]);
  const config = KernelConfigSchema.parse({
    db: { url: "postgres://unused/test" },
    redis: { url: "redis://unused" },
    masterKey: Buffer.alloc(32, 1).toString("base64"),
  });
  const logger = testLogger();
  const svc = new KernelConfigService({ config, env: {} }, logger);
  await sql`update capybara.devices set provider='fake' where id='device';
 update capybara.device_instances set instance_limits=null,status='running' where device_id='device';
 insert into capybara.deployment_settings(key,value) values ('devicesNetwork','{"mode":"allowlist","hosts":["api.example.org"]}') on conflict(key) do update set value=excluded.value`.execute(
    pool,
  );
  await sql`insert into capybara.permission_config_publication(id,projection,fingerprint) values('platform',${JSON.stringify(permissionConfigProjection(config))}::jsonb,${permissionConfigFingerprint(config)}) on conflict(id) do update set projection=excluded.projection,fingerprint=excluded.fingerprint`.execute(
    pool,
  );
  await publishNetwork(
    a(),
    changeFor({ before: listed("*.example.org"), after: listed("api.example.org") }),
  );
  const stat = vi.fn(async () => {}),
    suspend = vi.fn(async () => {}),
    create = vi.fn(),
    resume = vi.fn(),
    destroy = vi.fn(async () => {});
  const declarations = { owner: false, egressAllowlist: true };
  const entry = {
    plugin: "fake",
    version: "1",
    impl: { declarations, stat, suspend, create, resume, destroy } as unknown as DeviceProvider,
  };
  const forDevice = vi.fn((): typeof entry | undefined => entry);
  const leasesA = sandboxLeasesFor({ redis: redisA, log: logger, pollMs: 10 });
  const leasesB = sandboxLeasesFor({ redis: redisB, log: logger, pollMs: 10 });
  const build = (r: ReturnType<typeof replica>) =>
    new SandboxService(
      r.db,
      r.host,
      r === a() ? redisA : redisB,
      r === a() ? leasesA : leasesB,
      { forDevice, all: () => [entry] },
      { isOnInOrg: async () => true },
      svc,
      logger,
      {} as never,
      r.intents,
      {} as never,
      new PermissionInstanceWrites(r.db, r.host, r.ceilings),
      { refresh: async () => undefined } as never,
      undefined,
      new PermissionConfigPublication(r.db, r.host, svc, r.ceilings),
      r.lock,
      r.epochs,
    );
  const run = () => withOrgScope("org", () => build(b()).reconcileNetwork({ ...job, deviceId }));
  const state = () =>
    a()
      .db.selectFrom("device_instances")
      .select(["status", "generation", "instance_limits"])
      .where("device_id", "=", deviceId)
      .executeTakeFirstOrThrow();
  return {
    stat,
    suspend,
    create,
    resume,
    destroy,
    declarations,
    forDevice,
    run,
    state,
    build,
    leasesA,
    leasesB,
  };
}
it("network delivery retries a stale completion on current rules and replays without waking", async () => {
  const { stat, run, state, create, resume } = await deliveryScene();
  const entered = barrier(),
    release = barrier();
  stat.mockImplementationOnce(async () => {
    entered.resolve();
    await release.promise;
  });
  const pending = run();
  await Promise.race([entered.promise, pending]);
  try {
    await a().host.run(async () => {
      await a().ceilings.lock({}, "platform");
      await a()
        .db.updateTable("deployment_settings")
        .set({ value: JSON.stringify({ mode: "allowlist", hosts: [] }) })
        .where("key", "=", "devicesNetwork")
        .execute();
      await a().ceilings.publishNetworkLocked(
        changeFor({ before: listed("api.example.org"), after: listed() }),
      );
    });
  } finally {
    release.resolve();
  }
  await expect(pending).rejects.toThrow();
  expect((await state()).instance_limits).toHaveProperty("pending");
  await run();
  const done = await state();
  expect(done.instance_limits).toMatchObject({ network: { kind: "allowlist", hosts: [] } });
  expect(done.instance_limits).not.toHaveProperty("pending");
  await run();
  expect(await state()).toEqual(done);
  expect(stat).toHaveBeenCalledTimes(2);
  expect(create).not.toHaveBeenCalled();
  expect(resume).not.toHaveBeenCalled();
});
it("network delivery keeps unsupported targets pending until suspension succeeds", async () => {
  const { run, suspend, state, declarations, destroy, stat } = await deliveryScene();
  declarations.egressAllowlist = false;
  suspend.mockRejectedValueOnce(Error("unconfirmed suspension"));
  await expect(run()).rejects.toThrow("unconfirmed suspension");
  expect(await state()).toMatchObject({
    status: "running",
    instance_limits: { pending: { network: { kind: "allowlist" } } },
  });
  await run();
  expect((await state()).status).toBe("suspended");
  const confirmed = await state();
  suspend.mockRejectedValueOnce(Error("already stopped"));
  await run();
  expect(await state()).toEqual(confirmed);
  expect(suspend).toHaveBeenCalledTimes(2);
  expect(stat).not.toHaveBeenCalled();
  expect(destroy).not.toHaveBeenCalled();
});
it("network delivery rejects stale publication and quarantines lost narrowing replies", async () => {
  const { run, stat, suspend, state, declarations } = await deliveryScene();
  declarations.owner = true;
  const prior = await state();
  await run();
  expect(await state()).toEqual(prior);
  declarations.owner = false;
  const pool = required(pools[0]);
  await sql`update capybara.permission_config_publication set fingerprint=repeat('a',64)`.execute(
    pool,
  );
  await expect(run()).rejects.toThrow();
  expect(stat).not.toHaveBeenCalled();
  const fresh = await deliveryScene();
  fresh.stat.mockRejectedValueOnce(Error("lost acknowledgement"));
  await expect(fresh.run()).rejects.toThrow("lost acknowledgement");
  const stopped = await fresh.state();
  expect(stopped).toMatchObject({ status: "suspended", instance_limits: null });
  await fresh.run();
  expect(await fresh.state()).toEqual(stopped);
  expect(suspend).not.toHaveBeenCalled();
  expect(fresh.suspend).toHaveBeenCalledOnce();
});
it("network writer converts without a loaded provider while preserving owner evidence", async () => {
  const { row } = await begin(a());
  const cloud = await begin(a(), start, { ...invocation(), ordinal: 1 });
  await sql`update capybara.sandbox_operation_intents set rules='{"writeRoots":"instance","privateHosts":[],"publicNetwork":{"allowlist":[]}}' where operation_id=${cloud.row.operation_id}`.execute(
    required(pools[0]),
  );
  const change = { ...changeFor({ before: listed(), after: listed() }), conversion: true };
  await expect(publishNetwork(b(), { ...change, policies: new Map() })).rejects.toThrow(
    "Incomplete",
  );
  await publishNetwork(b(), change);
  expect((await a().intents.read(row.operation_id)).state).not.toBe("revoked");
  expect((await a().intents.read(cloud.row.operation_id)).state).toBe("revoked");
  expect((await revisions()).filter((r) => r.full_revision)).toContainEqual({
    kind: "device",
    id: "device",
    revision: 0,
    full_revision: 1,
  });
});

const emptyApplied = {
  mode: "sandbox",
  network: { kind: "allowlist", hosts: [] },
  networkGeneration: 0,
};
const closePublicNetwork = () =>
  asPlatform("test close public network under platform writer", () =>
    b().host.run(async () => {
      await b().ceilings.lock({}, "platform");
      await b()
        .db.updateTable("deployment_settings")
        .set({ value: JSON.stringify(listed()) })
        .where("key", "=", "devicesNetwork")
        .execute();
      await b().ceilings.publishNetworkLocked(
        changeFor({ before: listed("api.example.org"), after: listed() }),
      );
    }),
  );
const installEvidence = (
  value: unknown,
  status: "suspended" | "running" | "none" | "destroyed",
  deviceId = job.deviceId,
) =>
  a()
    .db.updateTable("device_instances")
    .set({
      status,
      instance_limits: JSON.stringify(value),
      fs_status: "ready",
      fs_handle: JSON.stringify({ id: "files" }),
      handle:
        status === "none" || status === "destroyed" ? null : JSON.stringify({ id: "original" }),
    })
    .where("org_id", "=", "org")
    .where("device_id", "=", deviceId)
    .execute();
const closeJob = { ...job, epoch: 2 };
async function rebuildScene() {
  const pool = required(pools[0]);
  await sql`insert into capybara.devices(id,org_id,owner_kind,owner_account_id,provider)
    values (${rebuilding},'org','personal','owner','fake')`.execute(pool);
  await sql`insert into capybara.device_instances(device_id,org_id,provider,status)
    values (${rebuilding},'org','fake','none')`.execute(pool);
  onTestFinished(async () => {
    await sql`delete from capybara.device_instances where device_id=${rebuilding}`.execute(pool);
    await sql`delete from capybara.devices where id=${rebuilding}`.execute(pool);
  });
  return deliveryScene(rebuilding);
}
function readStoredPolicy(first: SandboxService) {
  // Only the policy adapter is a fixture. Both lifecycle paths read the actual deployment
  // setting and hold distinct Redis leases over the same device and PostgreSQL rows.
  return vi.spyOn(first, "devicePolicy").mockImplementation(async () => {
    const stored = await a()
      .db.selectFrom("deployment_settings")
      .select("value")
      .where("key", "=", "devicesNetwork")
      .executeTakeFirstOrThrow();
    const hosts = (stored.value as { hosts: string[] }).hosts;
    return { mode: "sandbox", allowedMode: "sandbox", network: { kind: "allowlist", hosts } };
  });
}
it("network delivery preserves a current rebuild and its generation on replay", async () => {
  const { build, create, run, state, destroy } = await rebuildScene();
  await installEvidence(null, "none", rebuilding);
  const first = build(a());
  readStoredPolicy(first);
  create.mockResolvedValue({ id: "new" });
  await withOrgScope("org", () =>
    first.ensureRunning({ ...ctx, deviceId: rebuilding }, new AbortController().signal),
  );
  const committed = await state();
  expect(committed).toMatchObject({
    status: "running",
    instance_limits: { network: { hosts: ["api.example.org"] } },
  });
  await run();
  expect(await state()).toEqual(committed);
  expect(destroy).not.toHaveBeenCalled();
});
it.each(["running", "suspended", "none"] as const)(
  "network delivery rejects old %s acknowledgement after a concurrent publication",
  async (status) => {
    const { build, create, resume, suspend, stat, run, state, destroy } = await rebuildScene();
    await installEvidence(emptyApplied, status, rebuilding);
    const use = { ...ctx, deviceId: rebuilding };
    const first = build(a());
    readStoredPolicy(first);
    const entered = barrier(),
      release = barrier();
    const pause = async () => {
      entered.resolve();
      await release.promise;
    };
    if (status === "running") stat.mockImplementationOnce(pause);
    if (status === "suspended")
      resume.mockImplementationOnce(async () => {
        await pause();
        return "resumed";
      });
    if (status === "none")
      create.mockImplementationOnce(async () => {
        await pause();
        return { id: "new" };
      });
    const sig = new AbortController().signal;
    const old = withOrgScope("org", () =>
      status === "running"
        ? first.applyLimitsIfRunning(use, sig).then(() => {})
        : first.ensureRunning(use, sig),
    );
    try {
      await Promise.race([
        entered.promise,
        old.then(() => {
          throw Error("missing provider call");
        }),
      ]);
      await closePublicNetwork();
    } finally {
      release.resolve();
      await expect(old).rejects.toThrow("generation mismatch");
    }
    if (status === "running") expect((await state()).instance_limits).toHaveProperty("pending");
    if (status === "none") expect(destroy).toHaveBeenCalledOnce();
    await run();
    const final = await state();
    if (status === "running") {
      expect(final.instance_limits).toMatchObject({ network: emptyApplied.network });
      expect(final.instance_limits).not.toHaveProperty("pending");
    } else expect(final.status).toBe(status === "none" ? "destroyed" : "suspended");
    if (status === "suspended") expect(suspend).toHaveBeenCalledOnce();
  },
);
it("network delivery takes over a lost real lease with pending rules before the old reply", async () => {
  const { build, leasesA, stat, state, run } = await deliveryScene();
  const entered = barrier(),
    release = barrier();
  const acquired = vi.spyOn(leasesA, "acquireExclusive");
  stat.mockImplementationOnce(async () => {
    entered.resolve();
    await release.promise;
  });
  const old = withOrgScope("org", () => build(a()).reconcileNetwork(job));
  try {
    await Promise.race([
      entered.promise,
      old.then(() => {
        throw Error("missing stat");
      }),
    ]);
    expect((await state()).instance_limits).toHaveProperty("pending");
    const held = await required(acquired.mock.results[0]).value;
    await held.release();
    await run();
    const repaired = await state();
    expect(repaired.instance_limits).not.toHaveProperty("pending");
    expect(stat).toHaveBeenCalledTimes(2);
    release.resolve();
    await expect(old).rejects.toThrow();
    expect(await state()).toEqual(repaired);
  } finally {
    release.resolve();
    await old.catch(() => {});
  }
});
it.each(["suspended", "running", "none", "destroyed"] as const)(
  "network delivery cannot settle ahead of a real lease holder on %s",
  async (status) => {
    const { build, leasesB, resume, create, stat, state } = await rebuildScene();
    const use = { ...ctx, deviceId: rebuilding };
    await installEvidence(emptyApplied, status, rebuilding);
    resume.mockResolvedValue("resumed");
    create.mockResolvedValue({ id: "rebuilt" });
    const first = build(a()),
      second = build(b());
    const paused = barrier(),
      release = barrier(),
      contended = barrier();
    const policyRead = readStoredPolicy(first);
    const limits = first.deviceLimits.bind(first);
    const read = vi.spyOn(first, "deviceLimits").mockImplementation(async (...args) => {
      const target = await limits(...args);
      if (read.mock.calls.length === 2) {
        paused.resolve();
        await release.promise;
      }
      return target;
    });
    const old = withOrgScope("org", () =>
      status === "running"
        ? first.applyLimitsIfRunning(use, new AbortController().signal).then(() => {})
        : first.ensureRunning(use, new AbortController().signal),
    );
    const settled = old.then(
      () => "committed",
      (e) => String(e),
    );
    let delivery: Promise<void> | undefined;
    let outcome = "no job";
    try {
      expect(await Promise.race([paused.promise.then(() => "paused"), settled])).toBe("paused");
      expect(policyRead).toHaveBeenCalledTimes(2);
      expect((await state()).instance_limits).not.toHaveProperty("pending");
      const probe = await leasesB.tryExclusive(rebuilding);
      await probe?.release();
      expect(probe).toBeNull();
      await closePublicNetwork();
      const owed = (await networkJobs()).find(
        (j) => j.job_id === `sandbox-network-apply-platform-2-${rebuilding}`,
      );
      if (owed) {
        const attempt = leasesB.tryExclusive.bind(leasesB);
        vi.spyOn(leasesB, "tryExclusive").mockImplementation(async (...args) => {
          const lease = await attempt(...args);
          if (!lease) contended.resolve();
          return lease;
        });
        delivery = withOrgScope("org", () =>
          second.reconcileNetwork({ ...closeJob, deviceId: rebuilding }),
        );
        outcome = await Promise.race([
          contended.promise.then(() => "waiting"),
          delivery.then(() => "settled"),
        ]);
      }
    } finally {
      release.resolve();
      await settled;
      await delivery;
    }
    const final = await state();
    expect({ outcome, status: final.status, installed: final.instance_limits }).toMatchObject({
      outcome: "waiting",
    });
    expect(await settled).toContain("generation mismatch");
    expect(resume).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(stat).not.toHaveBeenCalled();
    expect(final.status).toBe(status);
    if (final.status === "running")
      expect(final.instance_limits).toMatchObject({ network: { kind: "allowlist", hosts: [] } });
  },
);
it.each([
  ["missing hosts", { ...emptyApplied, network: { kind: "allowlist" } }],
  ["non-string hosts", { ...emptyApplied, network: { kind: "allowlist", hosts: [42] } }],
  [
    "malformed pending",
    { ...emptyApplied, pending: { mode: "sandbox", network: { kind: "invalid" } } },
  ],
] as const)("network delivery repairs %s even with a valid token", async (_, evidence) => {
  const { build, stat, state } = await deliveryScene();
  await closePublicNetwork();
  await installEvidence(evidence, "running");
  await withOrgScope("org", () => build(b()).reconcileNetwork(closeJob));
  expect(stat).toHaveBeenCalledOnce();
  expect((await state()).instance_limits).toMatchObject({ network: emptyApplied.network });
  expect((await state()).instance_limits).not.toHaveProperty("pending");
});
it("network delivery must isolate suspended malformed pending evidence exactly once", async () => {
  const { run, suspend, state } = await deliveryScene();
  await installEvidence({ ...emptyApplied, pending: { broken: true } }, "suspended");
  await run();
  expect(suspend).toHaveBeenCalledOnce();
  const confirmed = await state();
  await run();
  expect(await state()).toEqual(confirmed);
  expect(suspend).toHaveBeenCalledOnce();
});

function observeContention(leasesB: ReturnType<typeof sandboxLeasesFor>) {
  const waiting = barrier();
  const attempt = leasesB.tryExclusive.bind(leasesB);
  vi.spyOn(leasesB, "tryExclusive").mockImplementation(async (...args) => {
    const held = await attempt(...args);
    if (!held) waiting.resolve();
    return held;
  });
  return waiting;
}

it("network delivery keeps a new viewer through a converged replay and ends it before a real update", async () => {
  const { leasesA, run, state, stat } = await deliveryScene();
  await run();
  const done = await state();
  const viewer = required(await leasesA.streamHold(job.deviceId));
  try {
    await run();
    expect(await state()).toEqual(done);
    expect(stat).toHaveBeenCalledOnce();
    expect(await viewer.renew()).toBe(true);
    await closePublicNetwork();
    stat.mockImplementationOnce(async () => {
      expect(await leasesA.streamHolds(job.deviceId)).toBe(0);
      expect(await viewer.renew()).toBe(false);
    });
    await run();
    expect(stat).toHaveBeenCalledTimes(2);
    expect(viewer.lost.aborted).toBe(true);
    expect((await state()).instance_limits).toMatchObject({ network: emptyApplied.network });
  } finally {
    await viewer.release();
  }
});

it("network delivery preserves viewer renewal while a duplicate waits for a reader", async () => {
  const { leasesA, leasesB, run } = await deliveryScene();
  await run();
  const viewer = required(await leasesA.streamHold(job.deviceId));
  const reader = required(await leasesA.tryShared(job.deviceId, 2));
  const waiting = observeContention(leasesB);
  const replay = run();
  try {
    try {
      expect(await Promise.race([waiting.promise.then(() => "waiting"), replay])).toBe("waiting");
      expect(await viewer.renew()).toBe(true);
      // A second reader would fit. The waiting writer must still block new admissions.
      const next = await leasesA.tryShared(job.deviceId, 2);
      await next?.release();
      expect(next).toBeNull();
      const nextViewer = await leasesA.streamHold(job.deviceId);
      await nextViewer?.release();
      expect(nextViewer).toBeNull();
    } finally {
      await reader.release();
      await replay;
    }
    expect(await viewer.renew()).toBe(true);
  } finally {
    await viewer.release();
  }
});

it.each(["none", "destroyed", "suspended"] as const)(
  "network delivery settles confirmed %s without a provider only after the old lease drains",
  async (status) => {
    const { leasesA, leasesB, run, state, forDevice, build } = await deliveryScene();
    await installEvidence(null, status);
    const stopped = await state();
    forDevice.mockReturnValue(undefined);
    const old = required(await leasesA.tryExclusive(job.deviceId));
    const waiting = observeContention(leasesB);
    const replay = run();
    try {
      expect(await Promise.race([waiting.promise.then(() => "waiting"), replay])).toBe("waiting");
    } finally {
      await old.release();
      await replay;
    }
    expect(await state()).toEqual(stopped);
    await expect(withOrgScope("org", () => build(b()).reconcileNetwork(closeJob))).rejects.toThrow(
      "precedes its publication",
    );
  },
);

it.each(["running", "suspended"] as const)(
  "network delivery keeps unresolved %s work owed when the provider disappears under the old lease",
  async (status) => {
    const { leasesA, leasesB, run, forDevice, state } = await deliveryScene();
    await installEvidence(null, "suspended");
    const old = required(await leasesA.tryExclusive(job.deviceId));
    const waiting = observeContention(leasesB);
    const replay = run();
    try {
      expect(await Promise.race([waiting.promise.then(() => "waiting"), replay])).toBe("waiting");
      await installEvidence({ pending: { broken: true } }, status);
      forDevice.mockReturnValue(undefined);
    } finally {
      await old.release();
    }
    await expect(replay).rejects.toMatchObject({ code: "device.unavailable" });
    expect((await state()).instance_limits).toHaveProperty("pending");
  },
);

it("network delivery rejects a future epoch without invalidating a current viewer", async () => {
  const { run, build, leasesA, stat } = await deliveryScene();
  await run();
  const viewer = required(await leasesA.streamHold(job.deviceId));
  try {
    await expect(withOrgScope("org", () => build(b()).reconcileNetwork(closeJob))).rejects.toThrow(
      "precedes its publication",
    );
    expect(await viewer.renew()).toBe(true);
    expect(stat).toHaveBeenCalledOnce();
  } finally {
    await viewer.release();
  }
});

it("network delivery cannot invalidate a successor's viewer after losing its lease", async () => {
  const { leasesA, leasesB, run, state, stat } = await deliveryScene();
  const before = await state();
  const acquire = leasesB.acquireExclusive.bind(leasesB);
  const released = barrier(),
    proceed = barrier();
  vi.spyOn(leasesB, "acquireExclusive").mockImplementationOnce(async (...args) => {
    const lease = await acquire(...args);
    const renew = lease.renew.bind(lease);
    vi.spyOn(lease, "renew").mockImplementationOnce(async () => {
      const result = await renew();
      await lease.release();
      released.resolve();
      await proceed.promise;
      return result;
    });
    return lease;
  });
  const old = run();
  try {
    expect(await Promise.race([released.promise.then(() => "released"), old])).toBe("released");
    const viewer = required(await leasesA.streamHold(job.deviceId));
    try {
      proceed.resolve();
      await expect(old).rejects.toThrow();
      expect(await viewer.renew()).toBe(true);
      expect(await state()).toEqual(before);
      expect(stat).not.toHaveBeenCalled();
    } finally {
      await viewer.release();
    }
  } finally {
    proceed.resolve();
    await old.catch(() => {});
  }
});

it("network delivery leaves ordinary lifecycle intent invalidation intact", async () => {
  const { leasesA, leasesB } = await deliveryScene();
  const viewer = required(await leasesA.streamHold(job.deviceId));
  const reader = required(await leasesA.tryShared(job.deviceId, 1));
  const token = "ordinary-writer";
  try {
    expect(await leasesB.tryExclusive(job.deviceId, { token, intent: true })).toBeNull();
    expect(await viewer.renew()).toBe(false);
    expect(viewer.lost.aborted).toBe(true);
  } finally {
    await leasesB.clearIntent(job.deviceId, token);
    await reader.release();
    await viewer.release();
  }
});

const pendingDestruction = {
  ...emptyApplied,
  pending: { mode: "sandbox", network: { kind: "allowlist", hosts: ["api.example.org"] } },
};
const afterInactivity = new Date("2100-01-01T00:00:00Z");

it("network delivery clears pending evidence only after the inactivity sweep confirms destruction", async () => {
  const { build, state, run, destroy, stat, suspend, forDevice } = await deliveryScene();
  await installEvidence(pendingDestruction, "running");
  const sweeper = build(a());
  destroy.mockRejectedValueOnce(Error("unconfirmed destruction"));
  expect(await sweeper.destroyInactive(afterInactivity)).toBe(0);
  expect(await state()).toMatchObject({ status: "running", instance_limits: pendingDestruction });
  expect(await sweeper.destroyInactive(afterInactivity)).toBe(1);
  const stopped = await state();
  expect(stopped).toMatchObject({ status: "destroyed", instance_limits: null });
  expect(destroy).toHaveBeenCalledTimes(2);
  forDevice.mockReturnValue(undefined);
  await run();
  await run();
  expect(await state()).toEqual(stopped);
  expect(stat).not.toHaveBeenCalled();
  expect(suspend).not.toHaveBeenCalled();
});

it("network delivery refuses to infer destruction from a missing running handle", async () => {
  const { build, state, destroy } = await deliveryScene();
  await installEvidence(pendingDestruction, "running");
  await sql`update capybara.device_instances set handle=null where device_id='device'`.execute(
    required(pools[0]),
  );
  expect(await build(a()).destroyInactive(afterInactivity)).toBe(0);
  expect(destroy).not.toHaveBeenCalled();
  expect(await state()).toMatchObject({ status: "running", instance_limits: pendingDestruction });
});

async function historicalDestruction() {
  const scene = await deliveryScene();
  await installEvidence(pendingDestruction, "running");
  expect(await scene.build(a()).destroyInactive(afterInactivity)).toBe(1);
  // Reproduce the previous sweep's retained evidence on the actual destroyed generation.
  await sql`update capybara.device_instances set instance_limits=${JSON.stringify(pendingDestruction)}::jsonb where device_id='device'`.execute(
    required(pools[0]),
  );
  return scene;
}

it("network delivery drains the lease before clearing historical destroyed pending with exact proof", async () => {
  const { state, run, build, leasesA, leasesB, forDevice, destroy, suspend, stat } =
    await historicalDestruction();
  const before = await state();
  forDevice.mockReturnValue(undefined);
  await expect(withOrgScope("org", () => build(b()).reconcileNetwork(closeJob))).rejects.toThrow(
    "precedes its publication",
  );
  expect(await state()).toEqual(before);
  const old = required(await leasesA.tryExclusive(job.deviceId));
  const waiting = observeContention(leasesB);
  const replay = run();
  try {
    expect(await Promise.race([waiting.promise.then(() => "waiting"), replay])).toBe("waiting");
    expect(await state()).toEqual(before);
  } finally {
    await old.release();
    await replay;
  }
  const clean = await state();
  expect(clean).toEqual({ ...before, generation: before.generation + 1, instance_limits: null });
  await run();
  expect(await state()).toEqual(clean);
  expect(destroy).toHaveBeenCalledOnce();
  expect(suspend).not.toHaveBeenCalled();
  expect(stat).not.toHaveBeenCalled();
});

it.each(["missing", "unconfirmed", "other generation", "other provider", "other device"] as const)(
  "network delivery retains historical destroyed pending with %s proof",
  async (reason) => {
    const { state, run, destroy } = await historicalDestruction();
    const pool = required(pools[0]);
    if (reason === "missing")
      await sql`delete from capybara.device_instance_destructions`.execute(pool);
    else if (reason === "unconfirmed")
      await sql`update capybara.device_instance_destructions set confirmed=false`.execute(pool);
    else if (reason === "other generation")
      await sql`update capybara.device_instance_destructions set instance_generation='2'`.execute(
        pool,
      );
    else if (reason === "other provider")
      await sql`update capybara.device_instance_destructions set provider='other'`.execute(pool);
    else
      await sql`update capybara.device_instance_destructions set device_id='other'`.execute(pool);
    const before = await state();
    await expect(run()).rejects.toThrow("Unconfirmed network instance state");
    expect(await state()).toEqual(before);
    expect(destroy).toHaveBeenCalledOnce();
  },
);

it.each(["none", "creating", "suspended"] as const)(
  "network delivery never uses previous destruction to settle a %s row with pending work",
  async (status) => {
    const { state, run, suspend, destroy } = await historicalDestruction();
    await sql`update capybara.device_instances set status=${status}, destroyed_at=null,
      handle=case when ${status}::text='suspended' then handle else null end where device_id='device'`.execute(
      required(pools[0]),
    );
    const before = await state();
    if (status === "suspended") {
      await run();
      expect(suspend).toHaveBeenCalledOnce();
      expect(await state()).toMatchObject({ status, instance_limits: null });
    } else {
      await expect(run()).rejects.toThrow("Unconfirmed network instance state");
      expect(await state()).toEqual(before);
      expect(suspend).not.toHaveBeenCalled();
    }
    expect(destroy).toHaveBeenCalledOnce();
  },
);

it("network delivery does not carry destroyed pending into a failed replacement on lost files", async () => {
  const { build, state, run, destroy, resume, create } = await deliveryScene();
  await installEvidence(emptyApplied, "suspended");
  const first = build(a());
  readStoredPolicy(first);
  resume.mockResolvedValueOnce("gone");
  create.mockRejectedValueOnce(new FileSystemGoneError("lost on rebuild"));
  await expect(
    withOrgScope("org", () => first.ensureRunning(ctx, new AbortController().signal)),
  ).rejects.toMatchObject({ code: "device.files_lost" });
  expect(destroy).toHaveBeenCalledOnce();
  const lost = await state();
  expect(lost).toMatchObject({ status: "none", instance_limits: null });
  await run();
  expect(await state()).toEqual(lost);
});

it("network delivery retains historical destroyed pending on stale publication or lease loss", async () => {
  const { run, state, leasesB } = await historicalDestruction();
  const before = await state();
  const acquire = leasesB.acquireExclusive.bind(leasesB);
  vi.spyOn(leasesB, "acquireExclusive").mockImplementationOnce(async (...args) => {
    const lease = await acquire(...args);
    await lease.release();
    return lease;
  });
  await expect(run()).rejects.toThrow();
  expect(await state()).toEqual(before);
  await sql`update capybara.permission_config_publication set fingerprint=repeat('a',64)`.execute(
    required(pools[0]),
  );
  await expect(run()).rejects.toThrow("current permission configuration");
  expect(await state()).toEqual(before);
});

it("network delivery clears exact historical evidence before a rebuild loses its files", async () => {
  const { build, run, state, create, destroy, stat } = await historicalDestruction();
  const first = build(a());
  readStoredPolicy(first);
  let creating: Awaited<ReturnType<typeof state>> | undefined;
  create.mockImplementationOnce(async () => {
    creating = await state();
    throw new FileSystemGoneError("files lost during historical rebuild");
  });
  await expect(
    withOrgScope("org", () => first.ensureRunning(ctx, new AbortController().signal)),
  ).rejects.toMatchObject({ code: "device.files_lost" });
  expect(creating).toMatchObject({ status: "creating", instance_limits: null });
  const lost = await state();
  expect(lost).toMatchObject({ status: "none", instance_limits: null });
  await run();
  await run();
  expect(await state()).toEqual(lost);
  expect(create).toHaveBeenCalledOnce();
  expect(destroy).toHaveBeenCalledOnce();
  expect(stat).not.toHaveBeenCalled();
});

it.each(["unconfirmed", "sub-millisecond", "none", "creating"] as const)(
  "network delivery refuses a historical rebuild with %s evidence",
  async (reason) => {
    const { build, create, destroy, state } = await historicalDestruction();
    const pool = required(pools[0]);
    if (reason === "unconfirmed")
      await sql`update capybara.device_instance_destructions set confirmed=false`.execute(pool);
    else if (reason === "sub-millisecond")
      await sql`update capybara.device_instances set created_at=created_at+interval '1 microsecond' where device_id='device'`.execute(
        pool,
      );
    else
      await sql`update capybara.device_instances set status=${reason}, handle=null, destroyed_at=null where device_id='device'`.execute(
        pool,
      );
    const first = build(a());
    readStoredPolicy(first);
    const before = await state();
    create.mockRejectedValueOnce(new FileSystemGoneError("unexpected create"));
    await expect(
      withOrgScope("org", () => first.ensureRunning(ctx, new AbortController().signal)),
    ).rejects.toThrow("Unconfirmed network instance state");
    expect(await state()).toMatchObject({
      status: before.status,
      instance_limits: pendingDestruction,
    });
    expect(create).not.toHaveBeenCalled();
    expect(destroy).toHaveBeenCalledOnce();
  },
);

it("network delivery cannot clear a newer commitHandle after reading historical evidence", async () => {
  const { build, create, destroy, state, run, leasesB } = await rebuildScene();
  const first = build(a());
  readStoredPolicy(first);
  const use = () =>
    withOrgScope("org", () =>
      first.ensureRunning({ ...ctx, deviceId: rebuilding }, new AbortController().signal),
    );
  const pool = required(pools[0]);
  const instance = () =>
    a()
      .db.selectFrom("device_instances")
      .select(["status", "handle", "generation", "created_at", "instance_limits"])
      .where("device_id", "=", rebuilding)
      .executeTakeFirstOrThrow();
  await installEvidence(null, "none", rebuilding);
  create.mockResolvedValueOnce({ id: "old" }).mockResolvedValueOnce({ id: "successor" });
  await use();
  const original = await instance();
  await sql`update capybara.device_instances set last_used_at=now()-interval '30 days' where device_id=${rebuilding}`.execute(
    pool,
  );
  expect(await first.destroyInactive(new Date())).toBe(1);
  await sql`update capybara.device_instances set instance_limits=${JSON.stringify(pendingDestruction)}::jsonb where device_id=${rebuilding}`.execute(
    pool,
  );
  expect(await state()).toMatchObject({ status: "destroyed", instance_limits: pendingDestruction });
  const paused = barrier(),
    resume = barrier();
  const acquire = leasesB.acquireExclusive.bind(leasesB);
  vi.spyOn(leasesB, "acquireExclusive").mockImplementationOnce(async (...args) => {
    const held = await acquire(...args);
    const renew = held.renew.bind(held);
    // Deliver a previously successful renewal late. The old reader still has the
    // original row, but another replica can acquire the real lease and commit first.
    vi.spyOn(held, "renew").mockImplementationOnce(async () => {
      const renewed = await renew();
      await held.release();
      paused.resolve();
      await resume.promise;
      return renewed;
    });
    return held;
  });
  const old = run();
  try {
    expect(await Promise.race([paused.promise.then(() => "paused"), old])).toBe("paused");
    await use();
    const successor = await instance();
    expect(successor.created_at.getTime()).toBeGreaterThan(original.created_at.getTime());
    expect(successor).toMatchObject({
      status: "running",
      handle: { id: "successor" },
      instance_limits: { network: { hosts: ["api.example.org"] } },
    });
    resume.resolve();
    await expect(old).rejects.toThrow("Unconfirmed network instance state");
    expect(await instance()).toEqual(successor);
    await run();
    expect(await instance()).toEqual(successor);
    expect(destroy).toHaveBeenCalledOnce();
  } finally {
    resume.resolve();
    await old.catch(() => {});
  }
});
