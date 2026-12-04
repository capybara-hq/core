import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { EventLog } from "../../src/conversations/event-log.js";
import { PromptSuggestionGenerator } from "../../src/conversations/prompt-suggestions.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { SettingsService } from "../../src/identity/settings.js";
import { CacheService } from "../../src/infra/cache/cache.service.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { withOrgScope } from "../../src/infra/database/org-scope.js";
import { ModelBudgetAdmission } from "../../src/models/budget-admission.js";
import { readSettledModelUsage } from "../../src/models/budget-counters.js";
import {
  orgModelBudgetCacheKey,
  PLATFORM_MODEL_BUDGET_CACHE_KEY,
} from "../../src/models/budget-policy.js";
import type { HookRunner } from "../../src/runtime/hook-calls.js";
import { ProviderRegistry, prepareModelStream } from "../../src/runtime/providers.js";
import { truncateTables } from "../helpers/db.js";
import { accountsFor } from "../helpers/identity.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import {
  createAgent,
  createConv,
  createOrgWithProviders,
  eventsOf,
  PW,
  postMessage,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
  waitForTerminal,
} from "../helpers/runs.js";

const model = { provider: "model-fake", model: "fake-1" };
const signal = new AbortController().signal;
let pg: TestContainer;
let redis: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let apiA: TestKernel;
let apiB: TestKernel;
let orgId: string;
let conversationA: string;
let conversationB: string;
let accountId: string;
let owner: Req;

beforeAll(async () => {
  [pg, redis] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pg.url, 5);
  db = kernelDb(raw);
  const config = runConfig(
    { pg: pg.url, redis: redis.url },
    { roles: ["api", "worker"], extensions: [MODEL_FAKE] },
  );
  apiA = await startKernel(config);
  const account = await accountsFor(db).createLocal({
    login: "budget-owner",
    displayName: "Budget owner",
    password: PW,
  });
  accountId = account.id;
  owner = await session(apiA, "budget-owner");
  orgId = await createOrgWithProviders(apiA, owner);
  const agentId = await createAgent(owner, orgId);
  conversationA = await createConv(owner, orgId, agentId);
  conversationB = await createConv(owner, orgId, agentId);
  apiB = await startKernel(config);
});

afterAll(async () => {
  await apiB?.close();
  await apiA?.close();
  await raw?.destroy();
  await Promise.all([pg?.stop(), redis?.stop()]);
});

beforeEach(async () => {
  await truncateTables(raw, "capybara.model_budget_org_usage, capybara.model_budget_member_usage");
  await setPolicy({});
  await db
    .deleteFrom("deployment_settings")
    .where("key", "in", ["priceCurrency", "modelBudgets"])
    .execute();
  await apiA.app.get(CacheService).del(PLATFORM_MODEL_BUDGET_CACHE_KEY);
});

async function setPolicy(settings: Record<string, unknown>) {
  await db
    .updateTable("orgs")
    .set({ settings: JSON.stringify(settings) })
    .where("id", "=", orgId)
    .execute();
  await apiA.app.get(CacheService).del(orgModelBudgetCacheKey(orgId));
}

function prepare(api: TestKernel, conversationId: string, hooks?: HookRunner) {
  return withOrgScope(orgId, async () => {
    const { provider } = await api.app.get(ProviderRegistry).resolve(orgId, model);
    return prepareModelStream(
      provider,
      { model: model.model, system: [], messages: [], tools: [], maxOutputTokens: 8, params: {} },
      {
        ...model,
        orgId,
        purpose: "step",
        step: 1,
        attempt: 1,
        hooks,
        budgetSite: { conversationId },
      },
      signal,
    );
  });
}

/** Settle a dispatched request on the replica that owns the usage-write transaction. */
function settle(api: TestKernel, conversationId: string, inputTokens: number, outputTokens = 0) {
  return withOrgScope(orgId, () =>
    api.app.get(EventLog).append(conversationId, [
      {
        type: "usage",
        idemKey: `monthly-budget-provider-${inputTokens}-${outputTokens}`,
        payload: {
          ...model,
          step: 1,
          inputTokens,
          outputTokens,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
      },
    ]),
  );
}

it("admits two in-flight calls below the settled total and refuses the next call at the limit", async () => {
  await setPolicy({ modelBudgets: { org: { tokens: 10 } } });
  const inFlight = await Promise.all([prepare(apiA, conversationA), prepare(apiB, conversationB)]);
  expect(inFlight.every((call) => typeof call === "function")).toBe(true);
  await Promise.all([settle(apiA, conversationA, 7), settle(apiB, conversationB, 7)]);
  expect(await readSettledModelUsage(db, orgId, accountId, new Date())).toMatchObject({
    org: { tokens: "14" },
    member: { tokens: "14" },
  });
  await expect(prepare(apiB, conversationB)).rejects.toMatchObject({
    code: "model.budget_exceeded",
    budgetDetail: { scope: "org", constraint: "tokens", resetAt: expect.any(String) },
  });
});

it("checks an inherited member cap independently of an unconfigured org budget", async () => {
  await setPolicy({ modelBudgets: { memberDefault: { tokens: 0 } } });
  await expect(prepare(apiA, conversationA)).rejects.toMatchObject({
    code: "model.budget_exceeded",
    budgetDetail: { scope: "member", constraint: "tokens" },
  });
  await setPolicy({});
  await expect(prepare(apiB, conversationB)).resolves.toBeTypeOf("function");
});

it("refuses a mismatched spend currency and allows correction within the same UTC month", async () => {
  await setPolicy({ modelBudgets: { org: { spend: { currency: "CNY", amount: "0.3" } } } });
  await expect(prepare(apiA, conversationA)).rejects.toMatchObject({
    code: "model.budget_currency_mismatch",
    budgetDetail: { scope: "org", constraint: "spend" },
  });
  await db
    .insertInto("deployment_settings")
    .values({ key: "priceCurrency", value: '"CNY"' })
    .execute();
  await expect(prepare(apiB, conversationB)).resolves.toBeTypeOf("function");
});

it("compares exact spend at equality and separately from a token limit", async () => {
  await db
    .insertInto("model_prices")
    .values({
      ...model,
      input_per_mtok: sql`0.1::numeric`,
      output_per_mtok: sql`0.2::numeric`,
    })
    .execute();
  try {
    await settle(apiA, conversationA, 1_000_000, 1_000_000);
    await setPolicy({
      modelBudgets: {
        org: { tokens: 2_000_001, spend: { currency: "USD", amount: "0.300000000000000001" } },
      },
    });
    await expect(prepare(apiB, conversationB)).resolves.toBeTypeOf("function");
    await setPolicy({ modelBudgets: { org: { spend: { currency: "USD", amount: "0.3" } } } });
    await expect(prepare(apiB, conversationB)).rejects.toMatchObject({
      code: "model.budget_exceeded",
      budgetDetail: { scope: "org", constraint: "spend" },
    });
  } finally {
    await db
      .deleteFrom("model_prices")
      .where("provider", "=", model.provider)
      .where("model", "=", model.model)
      .execute();
  }
});

it("fails a live worker run before recording or sending a model request", async () => {
  await setPolicy({ modelBudgets: { memberDefault: { tokens: 0 } } });
  await postMessage(owner, orgId, conversationA, "A person started this run.");
  const [terminal] = await waitForTerminal(db, conversationA);
  expect(terminal).toMatchObject({
    type: "run_failed",
    payload: {
      error: {
        code: "model.budget_exceeded",
        budget: { scope: "member", constraint: "tokens", resetAt: expect.any(String) },
      },
    },
  });
  expect((await eventsOf(db, conversationA)).map((event) => event.type)).not.toContain(
    "model_call",
  );
});

it("keeps the unconfigured path available but fails closed if a configured total cannot be read", async () => {
  await sql`ALTER TABLE capybara.model_budget_org_usage RENAME TO unavailable_budget_totals`.execute(
    raw,
  );
  try {
    await expect(prepare(apiA, conversationA)).resolves.toBeTypeOf("function");
    await setPolicy({ modelBudgets: { org: { tokens: 100 } } });
    await expect(prepare(apiB, conversationB)).rejects.toMatchObject({
      code: "model.budget_unavailable",
    });
  } finally {
    await sql`ALTER TABLE capybara.unavailable_budget_totals RENAME TO model_budget_org_usage`.execute(
      raw,
    );
  }
});

it("lets the existing policy hook deny a call before checking an exhausted budget", async () => {
  await setPolicy({ modelBudgets: { org: { tokens: 0 } } });
  const hooks: HookRunner = {
    has: () => true,
    run: vi.fn().mockResolvedValue({
      allowed: false,
      plugin: "policy",
      reason: "Refused by policy",
      cause: "deny",
    }),
  };
  await expect(prepare(apiA, conversationA, hooks)).rejects.toMatchObject({
    code: "model.hook_denied",
  });
  expect(hooks.run).toHaveBeenCalledOnce();
});

it("attributes a run-less prompt suggestion to the triggering account", async () => {
  const trigger = await accountsFor(db).createLocal({
    login: "budget-trigger",
    displayName: "Budget trigger",
    password: PW,
  });
  const runId = randomUUID();
  await db
    .insertInto("runs")
    .values({
      id: runId,
      conversation_id: conversationB,
      status: "completed",
      agent_version: 1,
      trigger_account_id: trigger.id,
      trigger_seq: 0,
    })
    .execute();
  const written = await withOrgScope(orgId, () =>
    apiB.app.get(PromptSuggestionGenerator).writeUsage(conversationB, runId, {
      ...model,
      usage: { inputTokens: 7, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
    }),
  );
  expect(written).toMatchObject({ type: "usage", runId: null, payload: { purpose: "suggestion" } });
  expect(await readSettledModelUsage(db, orgId, trigger.id, new Date())).toMatchObject({
    org: { tokens: "8" },
    member: { tokens: "8" },
  });
  expect(await readSettledModelUsage(db, orgId, accountId, new Date())).toMatchObject({
    member: { tokens: "0" },
  });
});

it("uses cached permissive settings across replicas and evicts them on an org settings write", async () => {
  const check = (api: TestKernel) =>
    withOrgScope(orgId, () => api.app.get(ModelBudgetAdmission).check(orgId));
  await check(apiA);
  // Worker jobs on replica B share this getter. Count only this admission call's accesses.
  const checkingAdmission = new AsyncLocalStorage<true>();
  const dbAccess = vi.fn();
  const replicaDb = apiB.app.get(KernelDb);
  const dbGetter = vi.spyOn(replicaDb, "db", "get").mockImplementation(() => {
    if (checkingAdmission.getStore()) dbAccess();
    return Reflect.get(KernelDb.prototype, "db", replicaDb);
  });
  try {
    await checkingAdmission.run(true, () => check(apiB));
    expect(dbAccess).not.toHaveBeenCalled();
  } finally {
    dbGetter.mockRestore();
  }

  const update = await owner({
    method: "PATCH",
    url: `/api/v1/orgs/${orgId}/settings`,
    payload: { modelBudgets: { org: { tokens: 0 } } },
  });
  expect(update.statusCode, update.body).toBe(200);
  await expect(check(apiB)).rejects.toMatchObject({ code: "model.budget_exceeded" });
});

it("evicts cached admission settings on platform and individual member writes", async () => {
  await db
    .updateTable("accounts")
    .set({ is_super_admin: true })
    .where("id", "=", accountId)
    .execute();
  const settings = apiA.app.get(SettingsService);
  await expect(prepare(apiB, conversationB)).resolves.toBeTypeOf("function");
  await settings.update({ modelBudgets: { orgDefault: { tokens: 0 } } }, accountId);
  await expect(prepare(apiB, conversationB)).rejects.toMatchObject({
    code: "model.budget_exceeded",
    budgetDetail: { scope: "org" },
  });
  await settings.update({ modelBudgets: null }, accountId);
  await expect(prepare(apiB, conversationB)).resolves.toBeTypeOf("function");

  const update = await owner({
    method: "PATCH",
    url: `/api/v1/orgs/${orgId}/members/${accountId}/model-budget`,
    payload: { budget: { tokens: 0 } },
  });
  expect(update.statusCode, update.body).toBe(200);
  await expect(prepare(apiB, conversationB)).rejects.toMatchObject({
    code: "model.budget_exceeded",
    budgetDetail: { scope: "member" },
  });
});

it("keeps the settings view readable while admission refuses a malformed platform policy", async () => {
  await db
    .insertInto("deployment_settings")
    .values({
      key: "modelBudgets",
      value: JSON.stringify({ orgDefault: { tokens: "invalid" } }),
    })
    .execute();
  await setPolicy({ memberRunConcurrency: "invalid" });
  const response = await owner({ method: "GET", url: `/api/v1/orgs/${orgId}/settings` });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json().deployment.modelBudgets).toEqual({});
  expect(response.json().settings).not.toHaveProperty("memberRunConcurrency");
  await expect(prepare(apiB, conversationB)).rejects.toMatchObject({
    code: "model.budget_unavailable",
  });
});
