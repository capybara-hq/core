import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { PlatformOperations } from "../../src/platform/registry.js";
import { truncateTables } from "../helpers/db.js";
import { builtinsOff } from "../helpers/disabled-tools.js";
import { accountsFor, apiTokensFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import { MODEL_FAKE } from "../helpers/model-plugins.js";
import {
  createOrgWithProviders,
  PW,
  type Req,
  runConfig,
  session,
  startKernel,
  type TestKernel,
} from "../helpers/runs.js";

/** The automations API (spec 2026-11-11-scheduled-tasks §10) on one kernel. */

let pgc: TestContainer;
let rd: TestContainer;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let k: TestKernel;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 3);
  db = kernelDb(raw);
  k = await startKernel(runConfig({ pg: pgc.url, redis: rd.url }, { extensions: [MODEL_FAKE] }));
});
afterAll(async () => {
  await k?.close();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

let orgId: string;
let otherOrgId: string;
let aliceId: string;
let alice: Req;
let bob: Req;
let guest: Req;
let admin: Req;
let outsider: Req;
let agentId: string;

const base = (org = orgId) => `/api/v1/orgs/${org}/automations`;
const codeOf = (res: { json(): unknown }) =>
  (res.json() as { error?: { code?: string } }).error?.code;

beforeEach(async () => {
  await truncateTables(raw, "capybara.accounts, capybara.orgs, capybara.deployment_settings");
  const accounts = accountsFor(db);
  const mk = async (login: string) =>
    (await accounts.createLocal({ login, password: PW, displayName: login })).id;
  const ownerId = await mk("owner");
  const adminId = await mk("admin");
  aliceId = await mk("alice");
  const bobId = await mk("bob");
  const guestId = await mk("guest");
  await mk("outsider");
  const owner = await session(k, "owner");
  orgId = await createOrgWithProviders(k, owner);
  await testMembers(db).add(orgId, adminId, "admin", ownerId);
  await testMembers(db).add(orgId, aliceId, "member", ownerId);
  await testMembers(db).add(orgId, bobId, "member", ownerId);
  await testMembers(db).add(orgId, guestId, "guest", ownerId);
  alice = await session(k, "alice");
  bob = await session(k, "bob");
  guest = await session(k, "guest");
  admin = await session(k, "admin");
  outsider = await session(k, "outsider");
  otherOrgId = await createOrgWithProviders(k, outsider, "Other");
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

const body = (over: Record<string, unknown> = {}) => ({
  agentId,
  name: "Daily digest",
  prompt: "Summarize yesterday.",
  trigger: { kind: "cron", expr: "0 9 * * *" },
  mode: "new",
  ...over,
});

type Task = {
  id: string;
  name: string;
  status: string;
  accountId: string;
  trigger: { timeZone: string };
};

async function create(req: Req, over: Record<string, unknown> = {}): Promise<Task> {
  const res = await req({ method: "POST", url: base(), payload: body(over) });
  expect(res.statusCode, res.body).toBe(201);
  return (res.json() as { task: Task }).task;
}

describe("automations API", () => {
  it("create, get, list, update, pause, resume, delete", async () => {
    const t = await create(alice, { timeZone: "Asia/Shanghai" });
    expect(t).toMatchObject({ name: "Daily digest", status: "active", accountId: aliceId });
    // the browser zone applies because the account has none
    expect(t.trigger.timeZone).toBe("Asia/Shanghai");

    let res = await alice({ method: "GET", url: `${base()}/${t.id}` });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { task: Task }).task.id).toBe(t.id);

    res = await alice({ method: "GET", url: base() });
    expect((res.json() as { items: Task[] }).items.map((x) => x.id)).toEqual([t.id]);

    res = await alice({ method: "PATCH", url: `${base()}/${t.id}`, payload: { name: "Digest 2" } });
    expect(res.statusCode, res.body).toBe(200);
    expect((res.json() as { task: Task }).task.name).toBe("Digest 2");

    res = await alice({ method: "POST", url: `${base()}/${t.id}/pause` });
    expect(res.statusCode, res.body).toBe(200);
    expect((res.json() as { task: Task }).task.status).toBe("paused");

    res = await alice({ method: "POST", url: `${base()}/${t.id}/resume` });
    expect(res.statusCode, res.body).toBe(200);
    expect((res.json() as { task: Task }).task.status).toBe("active");

    res = await alice({ method: "DELETE", url: `${base()}/${t.id}` });
    expect(res.statusCode, res.body).toBe(204);
    res = await alice({ method: "GET", url: `${base()}/${t.id}` });
    expect(res.statusCode).toBe(404);
    expect(codeOf(res)).toBe("automation.not_found");
  });

  it("coalesceSeconds: set on create, cleared on update, at least 1", async () => {
    const t = await create(alice, { coalesceSeconds: 1 });
    expect(t).toMatchObject({ coalesceSeconds: 1 });
    let res = await alice({
      method: "PATCH",
      url: `${base()}/${t.id}`,
      payload: { coalesceSeconds: null },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect((res.json() as { task: { coalesceSeconds: number | null } }).task.coalesceSeconds).toBe(
      null,
    );
    res = await alice({ method: "POST", url: base(), payload: body({ coalesceSeconds: 0 }) });
    expect(res.statusCode).toBe(400);
  });

  it("run now, runs and grants", async () => {
    const t = await create(alice);
    let res = await alice({
      method: "POST",
      url: `${base()}/${t.id}/run`,
      payload: { trial: true },
    });
    expect(res.statusCode, res.body).toBe(202);
    const run = (res.json() as { run: { id: string; trial: boolean } }).run;
    expect(run.trial).toBe(true);

    res = await alice({ method: "GET", url: `${base()}/${t.id}/runs?limit=5` });
    expect(res.statusCode, res.body).toBe(200);
    expect((res.json() as { items: { id: string }[] }).items.map((r) => r.id)).toContain(run.id);

    res = await alice({
      method: "POST",
      url: `${base()}/${t.id}/grants`,
      payload: { grants: [{ toolKey: "AskUserQuestion" }] },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect((res.json() as { items: unknown[] }).items).toEqual([
      expect.objectContaining({ toolKey: "AskUserQuestion", connectorId: null }),
    ]);

    res = await alice({ method: "GET", url: `${base()}/${t.id}/grants` });
    expect(res.statusCode, res.body).toBe(200);
    expect((res.json() as { items: { toolKey: string }[] }).items.map((g) => g.toolKey)).toEqual([
      "AskUserQuestion",
    ]);

    res = await alice({ method: "DELETE", url: `${base()}/${t.id}/grants/AskUserQuestion` });
    expect(res.statusCode, res.body).toBe(204);
    res = await alice({ method: "GET", url: `${base()}/${t.id}/grants` });
    expect((res.json() as { items: unknown[] }).items).toEqual([]);
  });

  it("refuses an unknown automation grant as an unavailable tool", async () => {
    const t = await create(alice);
    const res = await alice({
      method: "POST",
      url: `${base()}/${t.id}/grants`,
      payload: { grants: [{ toolKey: "MissingTool" }] },
    });
    expect(res.statusCode, res.body).toBe(400);
    expect(codeOf(res)).toBe("automation.grant_not_allowed");
    expect(res.body).toContain("MissingTool is not one of the agent's tools now");
  });

  it("git push grants: a person adds git:push and git:push:<owner>/<repo>; bad keys and tokens are refused", async () => {
    const t = await create(alice);
    const add = (toolKey: string, req: Req = alice) =>
      req({ method: "POST", url: `${base()}/${t.id}/grants`, payload: { grants: [{ toolKey }] } });
    let res = await add("git:push:Acme/App.git");
    expect(res.statusCode, res.body).toBe(200);
    res = await add("git:push");
    expect(res.statusCode, res.body).toBe(200);
    res = await alice({ method: "GET", url: `${base()}/${t.id}/grants` });
    // stored normalized, with spec hash git and no connector; a repository is never stale
    expect((res.json() as { items: unknown[] }).items).toEqual([
      { toolKey: "git:push", specHash: "git", connectorId: null, stale: false },
      { toolKey: "git:push:acme/app", specHash: "git", connectorId: null, stale: false },
    ]);
    for (const bad of ["git:push:acme", "git:push:acme/app/x", "git:push:../x"]) {
      res = await add(bad);
      expect(res.statusCode, bad).toBe(400);
      expect(codeOf(res)).toBe("automation.grant_not_allowed");
      expect(res.body).toContain("git:push:<owner>/<repo>");
    }
    // a push is approved by a person on the task page, never with a token
    const pat = await apiTokensFor(db).createPersonal(aliceId, { name: "cli" });
    res = await k.http.inject({
      method: "POST",
      url: `${base()}/${t.id}/grants`,
      headers: { authorization: `Bearer ${pat.token}`, "x-capybara-csrf": "1" },
      payload: { grants: [{ toolKey: "git:push:acme/other" }] },
    });
    expect(res.statusCode, res.body).toBe(400);
    expect(res.body).toContain("Git pushes are approved on the task page by a person.");
    res = await alice({
      method: "DELETE",
      url: `${base()}/${t.id}/grants/${encodeURIComponent("git:push:acme/app")}`,
    });
    expect(res.statusCode).toBe(204);
  });

  it("lists by page number, newest first, with a total; all=true pages every task", async () => {
    const t = await create(alice);
    // 21 more of alice's tasks, cloned from t, one made per minute after it
    await sql`INSERT INTO capybara.automations
      SELECT (jsonb_populate_record(NULL::capybara.automations, to_jsonb(a) || jsonb_build_object(
        'id', gen_random_uuid(), 'name', 'Clone ' || i,
        'created_at', now() + i * interval '1 minute'))).*
      FROM capybara.automations a, generate_series(1, 21) i WHERE a.id = ${t.id}`.execute(raw);
    type Page = { items: Task[]; page: number; size: number; total: number };
    const p1 = (await alice({ method: "GET", url: base() })).json() as Page &
      Record<string, unknown>;
    expect(p1).toMatchObject({ page: 1, size: 20, total: 22, totalCapped: false });
    expect(p1).not.toHaveProperty("asOf");
    expect(p1.items.map((x) => x.name)).toEqual(
      Array.from({ length: 20 }, (_, i) => `Clone ${21 - i}`),
    );
    const p2 = (await alice({ method: "GET", url: `${base()}?page=2` })).json() as Page;
    expect(p2.items.map((x) => x.name)).toEqual(["Clone 1", t.name]);
    const all = (await admin({ method: "GET", url: `${base()}?all=true&size=50` })).json() as Page;
    expect(all.items).toHaveLength(22);
    expect(((await bob({ method: "GET", url: base() })).json() as Page).total).toBe(0);
    for (const q of ["size=10", "page=0", "page=501", "limit=5"]) {
      expect((await alice({ method: "GET", url: `${base()}?${q}` })).statusCode, q).toBe(400);
    }
  });

  it("GET /next-runs gives every task at once, compact; all=true for admins; deleted ones left out", async () => {
    const gone = await create(alice);
    expect((await alice({ method: "DELETE", url: `${base()}/${gone.id}` })).statusCode).toBe(204);
    const paused = await create(bob);
    expect((await bob({ method: "POST", url: `${base()}/${paused.id}/pause` })).statusCode).toBe(
      200,
    );
    const t = await create(alice);
    // 120 more of alice's tasks (more than one page of the largest size; past the per-person
    // limit the API enforces on create), one made per minute
    await sql`INSERT INTO capybara.automations
      SELECT (jsonb_populate_record(NULL::capybara.automations, to_jsonb(a) || jsonb_build_object(
        'id', gen_random_uuid(), 'name', 'Clone ' || i,
        'created_at', now() + i * interval '1 minute'))).*
      FROM capybara.automations a, generate_series(1, 120) i WHERE a.id = ${t.id}`.execute(raw);
    type NextRuns = { items: { id: string; status: string; nextRunAt: string | null }[] };
    const url = `${base()}/next-runs`;

    const mine = await alice({ method: "GET", url });
    expect(mine.statusCode, mine.body).toBe(200);
    const items = (mine.json() as NextRuns).items;
    expect(items).toHaveLength(121);
    expect(items.some((x) => x.id === gone.id)).toBe(false);
    // newest first, as the list; only the fields the calendar reads
    expect(items.at(-1)).toEqual({ id: t.id, status: "active", nextRunAt: expect.any(String) });
    expect(Object.keys(items[0] ?? {}).sort()).toEqual(["id", "nextRunAt", "status"]);

    expect(((await bob({ method: "GET", url })).json() as NextRuns).items).toEqual([
      { id: paused.id, status: "paused", nextRunAt: null },
    ]);
    const all = await admin({ method: "GET", url: `${url}?all=true` });
    expect(all.statusCode, all.body).toBe(200);
    expect((all.json() as NextRuns).items).toHaveLength(122);
    // all is the list's rule: a member gets 403, a guest reads only their own (none)
    const refused = await bob({ method: "GET", url: `${url}?all=true` });
    expect(refused.statusCode).toBe(403);
    expect(codeOf(refused)).toBe("forbidden");
    expect((await guest({ method: "GET", url })).json()).toEqual({ items: [] });
    // another org's member sees none of this org's tasks
    expect((await outsider({ method: "GET", url })).statusCode).toBe(404);
    expect(
      (
        (
          await outsider({
            method: "GET",
            url: `/api/v1/orgs/${otherOrgId}/automations/next-runs?all=true`,
          })
        ).json() as NextRuns
      ).items,
    ).toEqual([]);
  });

  it("admin lists every task with all=true; a member may not", async () => {
    const t = await create(alice);
    let res = await admin({ method: "GET", url: base() });
    expect((res.json() as { items: Task[] }).items).toEqual([]);
    res = await admin({ method: "GET", url: `${base()}?all=true` });
    expect(res.statusCode, res.body).toBe(200);
    expect((res.json() as { items: Task[] }).items.map((x) => x.id)).toEqual([t.id]);

    res = await bob({ method: "GET", url: `${base()}?all=true` });
    expect(res.statusCode).toBe(403);
    // another member's task is invisible
    res = await bob({ method: "GET", url: `${base()}/${t.id}` });
    expect(res.statusCode).toBe(404);
    // an admin pauses it, but cannot edit it
    res = await admin({ method: "POST", url: `${base()}/${t.id}/pause` });
    expect(res.statusCode, res.body).toBe(200);
    res = await admin({ method: "PATCH", url: `${base()}/${t.id}`, payload: { name: "x" } });
    expect(res.statusCode).toBe(403);
    expect(codeOf(res)).toBe("automation.forbidden");
  });

  it("a guest gets 403 except list, pause and delete of a task it created before being demoted", async () => {
    // a guest lists only their own tasks: none
    let res = await guest({ method: "GET", url: base() });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ items: [], total: 0 });
    res = await guest({ method: "POST", url: base(), payload: body() });
    expect(res.statusCode).toBe(403);

    const t = await create(alice);
    await db
      .updateTable("memberships")
      .set({ role: "guest" })
      .where("account_id", "=", aliceId)
      .execute();
    res = await alice({ method: "PATCH", url: `${base()}/${t.id}`, payload: { name: "x" } });
    expect(res.statusCode).toBe(403);
    res = await alice({ method: "POST", url: `${base()}/${t.id}/resume` });
    expect(res.statusCode).toBe(403);
    // the demoted creator still sees their task, to pause or delete it
    res = await alice({ method: "GET", url: base() });
    expect(res.statusCode, res.body).toBe(200);
    expect((res.json() as { items: { id: string }[] }).items.map((x) => x.id)).toEqual([t.id]);
    res = await alice({ method: "GET", url: `${base()}?all=true` });
    expect(res.statusCode).toBe(403);
    res = await alice({ method: "POST", url: `${base()}/${t.id}/pause` });
    expect(res.statusCode, res.body).toBe(200);
    res = await alice({ method: "DELETE", url: `${base()}/${t.id}` });
    expect(res.statusCode, res.body).toBe(204);
    // a guest cannot touch someone else's task
    const other = await create(bob);
    res = await alice({ method: "POST", url: `${base()}/${other.id}/pause` });
    expect(res.statusCode).toBe(404);
    res = await alice({ method: "DELETE", url: `${base()}/${other.id}` });
    expect(res.statusCode).toBe(404);
  });

  it("another org is 404, never the task", async () => {
    const t = await create(alice);
    let res = await outsider({ method: "GET", url: `${base()}/${t.id}` });
    // not a member of the org: the guard answers 404 without disclosing it
    expect(res.statusCode).toBe(404);
    res = await outsider({ method: "GET", url: `${base(otherOrgId)}/${t.id}` });
    expect(res.statusCode).toBe(404);
    expect(codeOf(res)).toBe("automation.not_found");
    res = await outsider({ method: "DELETE", url: `${base(otherOrgId)}/${t.id}` });
    expect(res.statusCode).toBe(404);
  });

  it("validates the body: bounds, strictness, model format, effort", async () => {
    const bad = async (over: Record<string, unknown>) =>
      (await alice({ method: "POST", url: base(), payload: body(over) })).statusCode;
    expect(await bad({ name: "x".repeat(201) })).toBe(400);
    expect(await bad({ prompt: "x".repeat(20_001) })).toBe(400);
    expect(await bad({ model: "no-object" })).toBe(400);
    expect(await bad({ model: { provider: "a", model: "b".repeat(300) } })).toBe(400);
    expect(await bad({ model: "model-fake/fake-1" })).toBe(400);
    expect(await bad({ effort: "extreme" })).toBe(400);
    expect(await bad({ timeZone: "Mars/Base" })).toBe(400);
    expect(await bad({ extra: 1 })).toBe(400);
    expect(await bad({ model: { provider: "model-fake", model: "fake-1" }, effort: "low" })).toBe(
      201,
    );
  });

  it("a service token gets 403, org.read routes included", async () => {
    const t = await create(alice);
    const owner = await session(k, "owner");
    const made = await owner({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/service-tokens`,
      payload: { name: "ci", role: "admin" },
    });
    expect(made.statusCode, made.body).toBe(201);
    const { token } = made.json() as { token: string };
    const headers = { authorization: `Bearer ${token}` };
    for (const [method, url] of [
      ["GET", base()],
      ["POST", `${base()}/${t.id}/pause`],
      ["DELETE", `${base()}/${t.id}`],
    ] as const) {
      const res = await k.http.inject({ method, url, headers });
      expect(res.statusCode, `${method} ${url}`).toBe(403);
    }
  });

  it("operations that create or change a task or its grants are never remembered", () => {
    const ops = k.app.get(PlatformOperations);
    for (const id of [
      "automations.create",
      "automations.update",
      "automations.delete",
      "automations.run",
      "automations.resume",
      "automations.grants-add",
      "automations.grants-remove",
    ]) {
      expect(ops.get(id), id).toMatchObject({ confirm: "personal", rememberable: false });
    }
    for (const id of [
      "automations.list",
      "automations.get",
      "automations.runs",
      "automations.grants-list",
    ]) {
      expect(ops.get(id), id).toMatchObject({ confirm: "read" });
    }
    expect(ops.get("automations.pause")?.authz).toEqual({ orgAction: "org.read" });
    expect(ops.get("automations.list")?.authz).toEqual({ orgAction: "org.read" });
  });
});
