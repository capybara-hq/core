import { randomUUID } from "node:crypto";
import {
  fakeExtensionEntry,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AgentsService } from "../../src/agents/agents.service.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { nextStepFor, toToolError } from "../../src/platform/errors.js";
import type { OperationContext } from "../../src/platform/operation.js";
import { PlatformOperations } from "../../src/platform/registry.js";
import { truncateTables } from "../helpers/db.js";
import { builtinsOff } from "../helpers/disabled-tools.js";
import { accountsFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import {
  createOrgWithProviders,
  enableExtensions,
  PW,
  runConfig,
  session,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";

/** The automations.* Platform operations run through their own `run` and `summary`. */

const MODEL = { provider: "model-fake", model: "fake-1" };
const DIGEST = { kind: "cron", expr: "0 9 * * *" };

let pgc: TestContainer;
let rd: TestContainer;
let db: KernelSchemaDb;
let destroyDb: () => Promise<void>;
let k: TestKernel;
let ops: PlatformOperations;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  const raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  destroyDb = () => raw.destroy();
  k = await startKernel(
    runConfig(
      { pg: pgc.url, redis: rd.url },
      { extensions: [MODEL_FAKE, fakeExtensionEntry("fake-trigger-source")] },
    ),
  );
  ops = k.app.get(PlatformOperations);
});
afterAll(async () => {
  await k?.close();
  await destroyDb?.();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

let orgId: string;
let aliceId: string;
let bobId: string;
let agentId: string;

beforeEach(async () => {
  await truncateTables(db, "capybara.accounts, capybara.orgs, capybara.deployment_settings");
  const accounts = accountsFor(db);
  const mk = async (login: string) =>
    (await accounts.createLocal({ login, password: PW, displayName: login })).id;
  const ownerId = await mk("owner");
  aliceId = await mk("alice");
  bobId = await mk("bob");
  orgId = await createOrgWithProviders(k, await session(k, "owner"));
  await testMembers(db).add(orgId, aliceId, "member", ownerId);
  await testMembers(db).add(orgId, bobId, "member", ownerId);
  await enableExtensions(db, orgId, "fake-trigger-source");
  const r = await withOrgScope(orgId, () =>
    k.app.get(AgentsService).create(orgId, aliceId, {
      definition: {
        name: "Helper",
        instructions: "Be helpful.",
        model: MODEL,
        disabledSkills: [],
        disabledTools: builtinsOff("AskUserQuestion"),
        toolPolicies: {},
        fallback: null,
        modelParams: {},
        fallbackParams: {},
        avatarUrl: null,
      },
      visibility: "org",
    }),
  );
  agentId = r.agent.id;
});

const op = (id: string) => {
  const o = ops.get(id);
  if (o === null) throw new Error(`no operation ${id}`);
  return o;
};
const ctxOf = (accountId: string): OperationContext => ({
  orgId,
  actorAccountId: accountId,
  agentId: randomUUID(),
  conversationId: randomUUID(),
  runId: randomUUID(),
  signal: new AbortController().signal,
});
const run = (id: string, input: unknown, ctx: OperationContext) => {
  const o = op(id);
  return withOrgScope(ctx.orgId, () => o.run(o.input.parse(input), ctx)).catch((e: unknown) => {
    throw toToolError(e, (code) => nextStepFor(o.errors, code, "member"));
  });
};
const summary = (id: string, input: unknown, ctx: OperationContext) => {
  const o = op(id);
  return withOrgScope(ctx.orgId, () => o.summary?.(o.input.parse(input), ctx));
};

async function createTask(accountId = aliceId) {
  const out = (await run(
    "automations.create",
    {
      agentId,
      name: "Daily digest",
      prompt: "Summarize yesterday.",
      trigger: DIGEST,
      mode: "new",
      timeZone: "Asia/Shanghai",
      model: MODEL,
    },
    ctxOf(accountId),
  )) as { task: { id: string; model: unknown; trigger: { timeZone: string } } };
  return out.task;
}

describe("automations operations", () => {
  it("create, list, get: output mapping and the model object", async () => {
    const t = await createTask();
    expect(t.model).toEqual(MODEL);
    expect(t.trigger.timeZone).toBe("Asia/Shanghai");
    const list = (await run("automations.list", {}, ctxOf(aliceId))) as {
      items: object[];
      total: number;
    };
    expect(list.total).toBe(1);
    expect(list.items).toEqual([
      expect.objectContaining({
        id: t.id,
        name: "Daily digest",
        status: "active",
        creator: aliceId,
      }),
    ]);
    expect(list.items[0]).not.toHaveProperty("prompt");
    const got = (await run("automations.get", { automationId: t.id }, ctxOf(aliceId))) as {
      task: { prompt: string };
    };
    expect(got.task.prompt).toBe("Summarize yesterday.");
    const card = await summary(
      "automations.create",
      { agentId, name: "N", prompt: "p", trigger: DIGEST, mode: "new" },
      ctxOf(aliceId),
    );
    expect(card?.en).toContain('"N"');
  });

  it("event-sources lists the org's trigger sources; create takes an event trigger", async () => {
    const out = (await run("automations.event-sources", {}, ctxOf(aliceId))) as {
      items: { source: string; events: { type: string }[] }[];
    };
    expect(out.items.map((i) => i.source)).toEqual(["fake-trigger-source"]);
    expect(out.items[0]?.events.map((e) => e.type)).toContain("item.created");
    const trigger = {
      kind: "event",
      source: "fake-trigger-source",
      types: ["item.created"],
      filter: [{ fact: "status", op: "eq", value: "open" }],
    };
    const created = (await run(
      "automations.create",
      {
        agentId,
        name: "Watch items",
        prompt: "Look.",
        trigger,
        mode: "subject",
        unattendedAsk: "wait",
      },
      ctxOf(aliceId),
    )) as { task: { trigger: unknown; mode: string; nextRunAt: unknown; unattendedAsk: string } };
    expect(created.task).toMatchObject({
      trigger,
      mode: "subject",
      nextRunAt: null,
      unattendedAsk: "wait",
    });
    const card = await summary(
      "automations.create",
      { agentId, name: "Watch items", prompt: "p", trigger, mode: "subject" },
      ctxOf(aliceId),
    );
    expect(card?.en).toContain("item.created");
    expect(card?.en).toContain("fake-trigger-source");
    expect(card?.zh).toContain("item.created");
  });

  it("an event trigger refused by the kernel names its next step", async () => {
    const bad = {
      agentId,
      name: "N",
      prompt: "p",
      trigger: { kind: "event", source: "fake-trigger-source", types: ["item.vanished"] },
      mode: "new",
    };
    const err = await run("automations.create", bad, ctxOf(aliceId)).catch((e: unknown) => e);
    expect(String((err as Error).message)).toContain("automations.event-sources");
    const filter = {
      ...bad,
      trigger: {
        ...bad.trigger,
        types: ["item.created"],
        filter: [{ fact: "internalNote", op: "eq", value: "x" }],
      },
    };
    const err2 = await run("automations.create", filter, ctxOf(aliceId)).catch((e: unknown) => e);
    expect(String((err2 as Error).message)).toContain("filterable");
  });

  it("update takes automationId and names the task in its card", async () => {
    const t = await createTask();
    const ctx = ctxOf(aliceId);
    const out = (await run(
      "automations.update",
      { automationId: t.id, name: "Digest 2", model: null },
      ctx,
    )) as { task: { name: string; model: unknown } };
    expect(out.task).toMatchObject({ name: "Digest 2", model: null });
    expect(await summary("automations.update", { automationId: t.id, name: "x" }, ctx)).toEqual({
      zh: "修改自动化「Digest 2」",
      en: 'Change automation "Digest 2"',
    });
    await expect(
      run("automations.update", { automationId: t.id, name: "y" }, ctxOf(bobId)),
    ).rejects.toThrow();
  });

  it("a guest pauses and deletes their own task but not another's", async () => {
    const t = await createTask(aliceId);
    await db
      .updateTable("memberships")
      .set({ role: "guest" })
      .where("account_id", "=", aliceId)
      .execute();
    const ctx = ctxOf(aliceId);
    const paused = (await run("automations.pause", { automationId: t.id }, ctx)) as {
      task: { status: string; pauseReason: string };
    };
    expect(paused.task).toMatchObject({ status: "paused", pauseReason: "creator" });
    expect(await summary("automations.pause", { automationId: t.id }, ctx)).toEqual({
      zh: "暂停自动化「Daily digest」",
      en: 'Pause automation "Daily digest"',
    });
    await expect(run("automations.resume", { automationId: t.id }, ctx)).rejects.toThrow();
    expect(await run("automations.delete", { automationId: t.id }, ctx)).toEqual({
      id: t.id,
      deleted: true,
    });
    const bobs = await createTask(bobId);
    await expect(run("automations.pause", { automationId: bobs.id }, ctx)).rejects.toThrow();
    await expect(run("automations.delete", { automationId: bobs.id }, ctx)).rejects.toThrow();
  });

  it("grants add, list and remove; run and runs", async () => {
    const t = await createTask();
    const ctx = ctxOf(aliceId);
    const grants = [{ toolKey: "AskUserQuestion" }];
    await expect(
      run("automations.grants-add", { automationId: t.id, grants }, ctx),
    ).rejects.toMatchObject({ code: "auth.session_required" });
    expect(await run("automations.grants-list", { automationId: t.id }, ctx)).toEqual({
      items: [],
    });
    const added = (await run(
      "automations.grants-add",
      { automationId: t.id, grants },
      { ...ctx, personallyConfirmed: true },
    )) as {
      items: object[];
    };
    expect(added.items).toEqual([{ toolKey: "AskUserQuestion", connectorId: null }]);
    expect(await summary("automations.grants-add", { automationId: t.id, grants }, ctx)).toEqual({
      zh: "为自动化「Daily digest」预先批准工具：AskUserQuestion",
      en: 'Approve tools in advance for automation "Daily digest": AskUserQuestion',
    });
    expect(await run("automations.grants-list", { automationId: t.id }, ctx)).toEqual({
      items: [{ toolKey: "AskUserQuestion", connectorId: null, stale: false }],
    });
    expect(
      await run(
        "automations.grants-remove",
        { automationId: t.id, toolKey: "AskUserQuestion" },
        ctx,
      ),
    ).toEqual({ id: t.id, toolKey: "AskUserQuestion", removed: true });
    expect(await run("automations.grants-list", { automationId: t.id }, ctx)).toEqual({
      items: [],
    });

    const r = (await run("automations.run", { automationId: t.id, trial: true }, ctx)) as {
      run: { id: string; trial: boolean; status: string };
    };
    expect(r.run).toMatchObject({ trial: true });
    const runs = (await run("automations.runs", { automationId: t.id }, ctx)) as {
      items: { id: string }[];
    };
    expect(runs.items.map((x) => x.id)).toContain(r.run.id);
    expect(await summary("automations.run", { automationId: t.id, trial: true }, ctx)).toEqual({
      zh: "立即运行自动化「Daily digest」（试运行）",
      en: 'Run automation "Daily digest" now as a trial',
    });
  });
});
