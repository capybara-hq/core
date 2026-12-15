import { type DeviceProvider, deviceExecTagTime, type ExecStatus } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { BackgroundLaunchLock } from "../../src/background/launch-lock.js";
import { BackgroundTaskStore } from "../../src/background/store.js";
import { EventLog } from "../../src/conversations/event-log.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { liveDelegation } from "../../src/devices/live-delegation.js";
import { withdrawAuthority } from "../../src/devices/withdraw-authority.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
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
import { PermissionCeilingWrites } from "../../src/sandbox/permission-ceiling-writes.js";
import { permissionScopeHash } from "../../src/sandbox/permission-facts.js";
import { PermissionTransitions } from "../../src/sandbox/permission-transitions.js";
import { DevicePrivateHosts } from "../../src/sandbox/private-hosts.js";
import type { ServiceNetworks } from "../../src/sandbox/service-networks.js";
import { NO_PUSH } from "../helpers/identity.js";

let pg: TestContainer;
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
function replica(pool: ReturnType<typeof createDb>, authoritySource?: "auto" | "once") {
  const log = createLogger("error"),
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
    ceilings: new PermissionCeilingWrites(transitions, db, host, lock, epochs, outbox, {
      get: () => ({}) as never,
      fieldSource: () => undefined,
    }),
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
beforeAll(async () => {
  pg = await startTestPostgres();
  pools.push(createDb(pg.url, 5), createDb(pg.url, 5));
  const pool = required(pools[0]);
  await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  await sql`
    insert into capybara.orgs(id,name,slug) values ('org','Org','org');
    insert into capybara.accounts(id,display_name) values ('owner','Owner');
    insert into capybara.devices(id,org_id,owner_kind,owner_account_id) values ('device','org','personal','owner');
    insert into capybara.conversations(id,org_id,account_id,kind,external) values ('root','org','owner','external','{}');
    insert into capybara.runs(id,conversation_id,execution_id,trigger_account_id,status,agent_version) values ('run','root','execution-1','owner','running',1);
    insert into capybara.conversation_events(conversation_id,org_id,run_id,type,payload,seq) values ('root','org','run','tool_call_started','{"callId":"call"}',1);
    insert into capybara.device_instances(device_id,org_id,provider,created_at,handle,status) values ('device','org','fake',to_timestamp(0.001),'{"id":"original"}','running');
  `.execute(pool);
  replicas.push(...pools.map((pool) => replica(pool)));
});
afterAll(async () => {
  await Promise.all(pools.map((p) => p.destroy()));
  await pg?.stop();
});
beforeEach(async () => {
  await sql`truncate capybara.device_work_dependencies,capybara.device_work_bindings,capybara.device_provider_stop_evidence,
    capybara.device_instance_destructions,capybara.device_private_hosts,capybara.background_tasks,capybara.sandbox_operation_payload_chunks,capybara.sandbox_operation_intents,capybara.permission_authority_epochs,capybara.outbox; update capybara.device_instances set handle='{"id":"original"}', created_at=to_timestamp(0.001);update capybara.runs set execution_id='execution-1',status='running'`.execute(
    required(pools[0]),
  );
});
const a = () => required(replicas[0]),
  b = () => required(replicas[1]);

import { KernelConfigSchema } from "../../src/config/schema.js";
import { KernelConfigService } from "../../src/infra/config/kernel-config.service.js";
import { PermissionConfigPublication } from "../../src/sandbox/permission-config-publication.js";

it("publishes config by CAS and rejects stale replicas and stale publication order", async () => {
  const config = KernelConfigSchema.parse({
    db: { url: "postgres://unused/test" },
    redis: { url: "redis://unused" },
    masterKey: Buffer.alloc(32, 1).toString("base64"),
  });
  const c1 = new KernelConfigService({ config, env: {} }, createLogger("error")),
    c2 = new KernelConfigService({ config, env: {} }, createLogger("error"));
  const p1 = new PermissionConfigPublication(a().db, a().host, c1, a().ceilings),
    p2 = new PermissionConfigPublication(b().db, b().host, c2, b().ceilings);
  await p1.initialize();
  await p2.initialize();
  const active = await a()
    .db.selectFrom("permission_config_publication")
    .selectAll()
    .executeTakeFirstOrThrow();
  expect(active).toHaveProperty("projection", {
    version: 3,
    outsideSandbox: { kind: "deployment-setting" },
    network: { default: { kind: "deployment-setting" }, ceiling: { kind: "deployment-setting" } },
    egress: config.sandbox.limits.egress,
    orgHosts: config.sandbox.limits.orgHosts,
    allowHosts: [...new Set(config.sandbox.limits.allowHosts)].sort(),
  });
  expect(JSON.stringify(active)).not.toContain(config.masterKey);
  const next = structuredClone(config);
  next.devices.outsideSandbox = "off";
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
  stale.devices.outsideSandbox = "allowed";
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

it("revocation kills tagged background work across replicas, reowing a lost receipt after replacement", async () => {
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
