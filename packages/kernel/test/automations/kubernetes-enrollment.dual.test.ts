import { randomUUID } from "node:crypto";
import { startTestPostgres, startTestRedis } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { AutomationFirer, automationClientMessageId } from "../../src/automations/fire.js";
import { AutomationStore } from "../../src/automations/store.js";
import { ConversationsService } from "../../src/conversations/conversations.service.js";
import { ConversationQueue } from "../../src/conversations/queue.service.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { ConversationDevices } from "../../src/devices/conversation-devices.js";
import { DevicesService } from "../../src/devices/devices.service.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { LockService } from "../../src/infra/lock/lock.service.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { createLogger } from "../../src/log.js";
import { DeviceKubernetesEnrollment } from "../../src/sandbox/kubernetes/enrollment.js";
import { databaseHandles } from "../helpers/database.js";

let pg: Awaited<ReturnType<typeof startTestPostgres>>,
  rd: Awaited<ReturnType<typeof startTestRedis>>,
  redis: Redis,
  first: ReturnType<typeof createDb>,
  second: ReturnType<typeof createDb>;
const log = createLogger("error");
const deploymentId = randomUUID(),
  namespace = "capybara-devices",
  clusterUid = randomUUID();

beforeAll(async () => {
  pg = await startTestPostgres();
  rd = await startTestRedis();
  redis = new Redis(rd.url);
  await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  first = createDb(pg.url, 1, undefined, { connectTimeoutMs: 1500 });
  second = createDb(pg.url, 1, undefined, { connectTimeoutMs: 1500 });
});
afterAll(async () => {
  await first?.destroy();
  await second?.destroy();
  redis?.disconnect();
  await pg?.stop();
  await rd?.stop();
});

// Separate single-connection replicas. Keep queue writes real but hold the
// delivery worker so that even a committed message leaves the run pending.
function replica(pool: ReturnType<typeof createDb>) {
  const { db, txHost } = databaseHandles(pool, log);
  const enrollment = new DeviceKubernetesEnrollment(
    db,
    txHost,
    new LockService(redis, log),
    {} as never,
  );
  const measure = vi
    .spyOn(enrollment, "measure")
    .mockResolvedValue({ deploymentId, namespace, clusterUid });
  const devices = Object.assign(Object.create(DevicesService.prototype), {
    db,
    txHost,
    kubernetes: enrollment,
    config: {
      get: () => ({ deployment: { id: deploymentId }, devices: { kubernetes: { namespace } } }),
    },
    selection: {
      defaultFor: async () => ({ plugin: "device-kubernetes", impl: {} }),
      provisioningPaused: async () => false,
    },
    publication: { assertCurrent: async () => {} },
  });
  const binding = Object.assign(Object.create(ConversationDevices.prototype), {
    db,
    txHost,
    devices,
  });
  const agents = { get: vi.fn(async () => ({})) };
  const conversations = Object.assign(Object.create(ConversationsService.prototype), {
    db,
    txHost,
    devices: binding,
    agents,
    permissions: { lockInitial: async () => {}, defaultProfile: async () => "request-approval" },
    writable: async () => ({}),
    checkPick: async () => {},
    prepareQueuedSkill: async () => undefined,
    bindIn: async () => [],
  });
  const queue = new ConversationQueue(
    db,
    { findByIdem: async () => undefined, publishChanged: async () => {} } as never,
    conversations,
    { oweEnsureRun: async () => {}, ensureRunAfterCommit: async () => {} } as never,
    txHost,
  );
  const add = vi.spyOn(queue, "add");
  const firer = Object.assign(Object.create(AutomationFirer.prototype), {
    kdb: db,
    txHost,
    conversations,
    queue,
    store: new AutomationStore(),
    log,
  });
  return { firer, measure, add, agents };
}

async function fixture(mode: string) {
  const org = randomUUID(),
    account = randomUUID(),
    agent = randomUUID(),
    task = randomUUID(),
    run = randomUUID(),
    connection = randomUUID();
  await sql`INSERT INTO capybara.orgs(id,slug,name) VALUES(${org},${org},'test')`.execute(first);
  await sql`INSERT INTO capybara.accounts(id,display_name) VALUES(${account},'test')`.execute(
    first,
  );
  await sql`INSERT INTO capybara.memberships(org_id,account_id,role) VALUES(${org},${account},'member')`.execute(
    first,
  );
  await sql`INSERT INTO capybara.agents(id,org_id,visibility,owner_account_id,current_version) VALUES(${agent},${org},'members',${account},1)`.execute(
    first,
  );
  await sql`INSERT INTO capybara.channel_connections(id,org_id,plugin,name,agent_id,created_by) VALUES(${connection},${org},'fake-im','bot',${agent},${account})`.execute(
    first,
  );
  await sql`INSERT INTO capybara.automations(id,org_id,account_id,agent_id,name,prompt,trigger,mode) VALUES(${task},${org},${account},${agent},'Task','Prompt','{"kind":"event"}','new')`.execute(
    first,
  );
  await sql`INSERT INTO capybara.automation_runs(id,org_id,automation_id,trigger_key,status,fired_at) VALUES(${run},${org},${task},'fixture','pending',now())`.execute(
    first,
  );
  const plan = {
    mode,
    task: {
      id: task,
      orgId: org,
      accountId: account,
      agentId: agent,
      prompt: "Prompt",
      model: null,
      effort: null,
      trigger: { kind: "event", source: "fixture" },
    },
    run: { id: run },
    event: { automationId: task, automationRunId: run, events: [] },
    thread: { connectionId: connection, chatId: "dm", threadKey: "", accountId: account },
    target: { chatId: "dm", chatType: "dm" },
    connectionId: connection,
    chatId: "group",
    subject: { kind: "item", id: "one", title: "Item" },
  };
  const start = (r: ReturnType<typeof replica>) =>
    withOrgScope(org, () => r.firer.start(plan) as Promise<void>);
  const state = async () =>
    (
      await sql`SELECT r.status,r.skip_reason,r.fired_at,r.conversation_id,q.client_message_id FROM capybara.automation_runs r LEFT JOIN capybara.conversation_queue q ON q.conversation_id=r.conversation_id WHERE r.id=${run}`.execute(
        first,
      )
    ).rows;
  const pending = [
    {
      status: "pending",
      skip_reason: null,
      fired_at: expect.any(Date),
      conversation_id: expect.any(String),
      client_message_id: automationClientMessageId(run),
    },
  ];
  return { start, state, pending, connection };
}

it.each(["chat", "group", "subject"])(
  "reuses the queued %s binding when the other replica fails enrollment",
  async (mode) => {
    const { start, state, pending, connection } = await fixture(mode);
    const win = replica(first),
      late = replica(second);
    const unstart = vi.spyOn(late.firer, "unstart");
    let queued: unknown;
    late.measure.mockImplementationOnce(async () => {
      await start(win);
      queued = await state();
      // A retry belongs to the run's original conversation even if the DM
      // thread has since been archived.
      if (mode === "chat")
        await sql`UPDATE capybara.channel_threads SET archived_at=now() WHERE connection_id=${connection}`.execute(
          first,
        );
      throw new Error("attestation failed");
    });
    await start(late);
    expect(queued).toEqual(pending);
    expect(await state()).toEqual(queued);
    expect(late.measure).toHaveBeenCalledTimes(1);
    expect(unstart).not.toHaveBeenCalled();
    expect(late.add).toHaveBeenCalledTimes(1);
    expect((await late.add.mock.results[0]?.value)?.created).toBe(false);
  },
);

it("protects a binding committed between the failed recheck and unstart", async () => {
  const { start, state, pending } = await fixture("group");
  const win = replica(first),
    late = replica(second);
  late.measure.mockRejectedValueOnce(new Error("attestation failed"));
  const unstart = late.firer.unstart.bind(late.firer);
  vi.spyOn(late.firer, "unstart").mockImplementationOnce(async (...args) => {
    await start(win);
    return unstart(...args);
  });
  await start(late);
  expect(await state()).toEqual(pending);
  expect(late.agents.get).toHaveBeenCalledTimes(2);
});

it("skips a still unbound run only after a fresh locked check", async () => {
  const { start, state } = await fixture("subject");
  const late = replica(second);
  late.measure.mockRejectedValueOnce(new Error("attestation failed"));
  await start(late);
  expect(late.agents.get).toHaveBeenCalledTimes(2);
  expect(late.measure).toHaveBeenCalledTimes(1);
  expect(late.add).not.toHaveBeenCalled();
  expect(await state()).toEqual([
    {
      status: "skipped",
      skip_reason: "device_offline",
      fired_at: null,
      conversation_id: null,
      client_message_id: null,
    },
  ]);
});
