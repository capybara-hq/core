import { randomUUID } from "node:crypto";
import {
  fakeExtensionEntry,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AutomationsService } from "../../src/automations/automations.service.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { InboxService } from "../../src/inbox/inbox.service.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import { giveUploadAvatar, UPLOAD_AVATAR_URL } from "../helpers/avatar.js";
import { truncateTables } from "../helpers/db.js";
import { builtinsOff } from "../helpers/disabled-tools.js";
import { accountsFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import {
  createOrgWithProviders,
  PW,
  runConfig,
  session,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let k: TestKernel;
let svc: AutomationsService;
let inbox: InboxService;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      {
        extensions: [MODEL_FAKE, fakeExtensionEntry("fake-im")],
        extensionConfig: {
          "fake-im": {
            platformUrl: "http://127.0.0.1:9",
            clientId: "c1",
            clientSecret: "deploy-secret-0b4e7a",
          },
        },
      },
    ),
  );
  svc = k.app.get(AutomationsService);
  inbox = k.app.get(InboxService);
});
afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

let orgId: string;
let ownerId: string;
let adminId: string;
let aliceId: string;
let agentId: string;

beforeEach(async () => {
  await truncateTables(raw, "capybara.accounts, capybara.orgs, capybara.deployment_settings");
  const accounts = accountsFor(db);
  const mk = async (login: string) =>
    (await accounts.createLocal({ login, password: PW, displayName: login })).id;
  ownerId = await mk("owner");
  adminId = await mk("admin");
  aliceId = await mk("alice");
  const owner = await session(k, "owner");
  orgId = await createOrgWithProviders(k, owner);
  await testMembers(db).add(orgId, adminId, "admin", ownerId);
  await testMembers(db).add(orgId, aliceId, "member", ownerId);
  const alice = await session(k, "alice");
  const res = await alice({
    method: "POST",
    url: `/api/v1/orgs/${orgId}/agents`,
    payload: {
      definition: {
        name: "Helper",
        instructions: "Be helpful.",
        model: { provider: "model-fake", model: "fake-1" },
        disabledTools: builtinsOff("AskUserQuestion"),
      },
      visibility: "org",
    },
  });
  expect(res.statusCode, res.body).toBe(201);
  agentId = (res.json() as { agent: { id: string } }).agent.id;
});

const inOrg = <T>(fn: () => T): T => withOrgScope(orgId, fn);

const mkTask = () =>
  inOrg(() =>
    svc.create(
      orgId,
      aliceId,
      { caller: { kind: "web" }, approvedBy: "session" },
      {
        agentId,
        name: "Daily digest",
        prompt: "Summarize.",
        trigger: { kind: "cron", expr: "0 9 * * *" },
        mode: "new",
      },
    ),
  );

const attention = async (accountId: string) =>
  (await inOrg(() => inbox.list(orgId, accountId))).items.filter(
    (i) => i.type === "automation_attention",
  );

async function seedRun(taskId: string, missing: string[], scheduledFor = new Date()) {
  await db
    .insertInto("automation_runs")
    .values({
      id: randomUUID(),
      automation_id: taskId,
      org_id: orgId,
      scheduled_for: scheduledFor,
      trigger_key: scheduledFor.toISOString(),
      status: "completed",
      missing_grants: JSON.stringify(missing),
    })
    .execute();
}

describe("automation_attention inbox items", () => {
  it("a paused task shows in its creator's inbox with the reason", async () => {
    const task = await mkTask();
    expect(await attention(aliceId)).toEqual([]);
    await db.transaction().execute((t) => svc.pauseFor(t, task.id, "failures", null));
    const items = await attention(aliceId);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: `${task.id}:paused`,
      attention: { taskId: task.id, name: "Daily digest", reason: "failures", pausedBy: null },
    });
    // only the creator sees it, and the item counts like any other
    expect(await attention(adminId)).toEqual([]);
  });

  it("pause by the creator shows nothing", async () => {
    const task = await mkTask();
    await inOrg(() => svc.pause(orgId, { accountId: aliceId }, task.id));
    expect(await attention(aliceId)).toEqual([]);
  });

  it("admin pause names the admin", async () => {
    const task = await mkTask();
    await inOrg(() => svc.pause(orgId, { accountId: adminId }, task.id));
    const [item] = await attention(aliceId);
    expect(item).toMatchObject({
      attention: { reason: "admin", pausedBy: { id: adminId, name: "admin", avatarUrl: null } },
    });
    // the admin's own upload avatar shows on the person
    await giveUploadAvatar(db, adminId);
    const [again] = await attention(aliceId);
    expect(again?.attention).toMatchObject({
      pausedBy: { id: adminId, avatarUrl: expect.stringContaining(UPLOAD_AVATAR_URL(adminId)) },
    });
  });

  it("an admin pause whose admin account is gone names no one (null, drawn as departed)", async () => {
    const task = await mkTask();
    await inOrg(() => svc.pause(orgId, { accountId: adminId }, task.id));
    await db
      .updateTable("automations")
      .set({ paused_by: "gone-account" })
      .where("id", "=", task.id)
      .execute();
    const [item] = await attention(aliceId);
    expect(item?.attention).toMatchObject({ reason: "admin", pausedBy: null });
  });

  it("missing grants show the tool keys", async () => {
    const task = await mkTask();
    await seedRun(task.id, ["connection:github", "Bash"], new Date(Date.now() - 60_000));
    const [item] = await attention(aliceId);
    expect(item).toMatchObject({
      id: `${task.id}:grants`,
      attention: {
        reason: "missing_grants",
        missing: ["connection:github", "Bash"],
        needsRole: [],
      },
    });
    // a clean later run clears it
    await seedRun(task.id, []);
    expect(await attention(aliceId)).toEqual([]);
  });

  it("a refused tool granted since drops out, unless its grant is stale", async () => {
    const task = await mkTask();
    await inOrg(() =>
      svc.addGrants(orgId, aliceId, task.id, [{ toolKey: "AskUserQuestion" }], {
        caller: { kind: "web" },
        approvedBy: "session",
      }),
    );
    await seedRun(task.id, ["AskUserQuestion"]);
    expect(await attention(aliceId)).toEqual([]);
    // the tool's definition changed since: the grant no longer covers it
    await db
      .updateTable("automation_grants")
      .set({ spec_hash: "an-older-definition" })
      .where("automation_id", "=", task.id)
      .execute();
    const [item] = await attention(aliceId);
    expect(item).toMatchObject({
      id: `${task.id}:grants`,
      attention: { reason: "missing_grants", missing: ["AskUserQuestion"] },
    });
    // the task page says so too
    expect(
      await withOrgScope(orgId, () => svc.grants(orgId, { accountId: aliceId }, task.id)),
    ).toMatchObject([{ toolKey: "AskUserQuestion", stale: true }]);
  });

  it("unreadable agent tools leave the task page up, staleness unknown", async () => {
    const task = await mkTask();
    await inOrg(() =>
      svc.addGrants(orgId, aliceId, task.id, [{ toolKey: "AskUserQuestion" }], {
        caller: { kind: "web" },
        approvedBy: "session",
      }),
    );
    const stub = vi
      .spyOn(k.app.get(ToolRegistry), "forAgent")
      .mockRejectedValue(new Error("registry down"));
    try {
      expect(
        await withOrgScope(orgId, () => svc.grants(orgId, { accountId: aliceId }, task.id)),
      ).toMatchObject([{ toolKey: "AskUserQuestion", stale: null }]);
    } finally {
      stub.mockRestore();
    }
  });

  it("a tool above the creator's role is marked needsRole", async () => {
    const task = await mkTask();
    const registry = k.app.get(ToolRegistry);
    const real = await withOrgScope(orgId, () =>
      registry.forAgent(orgId, { source: "web", disabledTools: [] }),
    );
    const stub = vi.spyOn(registry, "forAgent").mockResolvedValue({
      ...real,
      tools: [
        ...real.tools,
        { key: "Gated", requiredRole: "admin" } as unknown as (typeof real.tools)[number],
        { key: "Open" } as unknown as (typeof real.tools)[number],
      ],
    });
    try {
      await seedRun(task.id, ["Gated", "Open", "connection:github"]);
      const [item] = await attention(aliceId);
      expect(item).toMatchObject({
        attention: { missing: ["Gated", "Open", "connection:github"], needsRole: ["Gated"] },
      });
    } finally {
      stub.mockRestore();
    }
  });

  it("resuming clears the item", async () => {
    const task = await mkTask();
    await db.transaction().execute((t) => svc.pauseFor(t, task.id, "target_gone", null));
    expect(await attention(aliceId)).toHaveLength(1);
    await inOrg(() => svc.resume(orgId, { accountId: aliceId }, task.id, { kind: "web" }));
    expect(await attention(aliceId)).toEqual([]);
  });
});
