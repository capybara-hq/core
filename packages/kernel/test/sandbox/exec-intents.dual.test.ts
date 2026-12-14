import { type DeviceProvider, deviceExecTagTime, type ExecStatus } from "@capybara-hq/plugin-sdk";
import { startTestPostgres, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { BackgroundLaunchLock } from "../../src/background/launch-lock.js";
import { BackgroundTaskStore } from "../../src/background/store.js";
import { EventLog } from "../../src/conversations/event-log.js";
import { createDb } from "../../src/db/pool.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { XactLock } from "../../src/infra/database/xact-lock.js";
import { OutboxService } from "../../src/infra/outbox/outbox.service.js";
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
import { NO_PUSH } from "../helpers/identity.js";
import { migrateThrough } from "../migrations/migrate-through.js";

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
function replica(pool: ReturnType<typeof createDb>) {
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
        owner: false,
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
  await migrateThrough(pg.url, "0269");
  await sql`
    insert into capybara.orgs(id,name,slug) values ('org','Org','org');
    insert into capybara.accounts(id,display_name) values ('owner','Owner');
    insert into capybara.devices(id,org_id,owner_kind,owner_account_id) values ('device','org','personal','owner');
    insert into capybara.conversations(id,org_id,account_id,kind,external) values ('root','org','owner','external','{}');
    insert into capybara.runs(id,conversation_id,execution_id,trigger_account_id,status,agent_version) values ('run','root','execution-1','owner','running',1);
    insert into capybara.conversation_events(conversation_id,org_id,run_id,type,payload,seq) values ('root','org','run','tool_call_started','{"callId":"call"}',1);
    insert into capybara.device_instances(device_id,org_id,provider,created_at,handle,status) values ('device','org','fake',to_timestamp(0.001),'{"id":"original"}','running');
  `.execute(pool);
  replicas.push(...pools.map(replica));
});
afterAll(async () => {
  await Promise.all(pools.map((p) => p.destroy()));
  await pg?.stop();
});
beforeEach(async () => {
  await sql`truncate capybara.background_tasks,capybara.sandbox_operation_payload_chunks,capybara.sandbox_operation_intents,capybara.permission_authority_epochs,capybara.outbox; update capybara.device_instances set handle='{"id":"original"}', created_at=to_timestamp(0.001);update capybara.runs set execution_id='execution-1',status='running'`.execute(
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
function worker(r: ReturnType<typeof replica>, impl: Partial<DeviceProvider>) {
  return new SandboxOperationReconcileJob(
    r.intents,
    { forDevice: () => ({ plugin: "fake", version: "1", impl: impl as DeviceProvider }) },
    r.tasks,
    {
      settleStopped: async (task) => {
        await r.tasks.finish(task.id, { status: "stopped" }, { launchState: "terminal" });
      },
    },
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
  "a foreground %s answer is failed without replay",
  async (state) => {
    const { row } = await begin(a());
    await a().intents.unknown(row);
    await worker(b(), { backgroundStatus: async () => ({ state }) }).reconcile(row.operation_id);
    const replay = await begin(a());
    expect(replay.fresh).toBe(false);
    expect(replay.row.outcome_unknown).toBe(state === "too_old");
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
it("concurrent callers commit one dispatch and reuse large bounded results", async () => {
  const rows = await Promise.all([begin(a()), begin(b())]);
  expect(rows.filter((r) => r.fresh)).toHaveLength(1);
  const { row } = required(rows[0]);
  const result = { ...start, stdout: "x".repeat(140000) };
  await a().intents.settle(row, result);
  expect(await b().intents.result((await begin(b())).row)).toEqual(result);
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
  await b().host.run(async () => {
    await b().lock.acquire(subject, { kind: "write", level: "device" });
    await b().intents.oweKill({
      orgId: "org",
      deviceId: "device",
      tags: [row.tag],
      reason: "private-host",
    });
  });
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
