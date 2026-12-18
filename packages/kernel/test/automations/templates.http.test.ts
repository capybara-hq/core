import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PluginReview } from "../../src/catalog/plugin-import.js";
import { install, type OrgEnv, resetOrgCatalog, startOrgEnv } from "../catalog/org-env.js";
import { bundlePlugin } from "../catalog/packages.js";
import type { Req } from "../helpers/runs.js";

/**
 * Plugin automation templates (spec 2026-12-18 §4.3): the offered list, the preview and the
 * member's activation (agent + automation with provenance in one transaction).
 */

let env: OrgEnv;

beforeAll(async () => {
  env = await startOrgEnv();
});

afterAll(async () => {
  await env?.stop();
});

beforeEach(async () => {
  await resetOrgCatalog(env);
  await env.db.deleteFrom("automations").execute();
  await env.db.deleteFrom("agent_versions").execute();
  await env.db.deleteFrom("agents").execute();
});

const AGENT = "---\nname: reviewer\ndescription: Reviews work.\n---\nReview.\n";
const AUTOMATION = JSON.stringify({
  name: "hourly-review",
  title: { en: "Hourly review", zh: "每小时复盘" },
  description: "Reviews every hour.",
  agent: "reviewer",
  prompt: "Review the last hour.",
  trigger: { kind: "cron", expr: "7 * * * *" },
  mode: "new",
  grants: [],
  coalesceSeconds: 5,
});

const plugin = (auto = AUTOMATION) =>
  bundlePlugin({
    name: "ops",
    version: "1.0.0",
    files: { "agents/reviewer.md": AGENT, "automations/hourly-review.json": auto },
  });

async function importAndInstall(bytes: Uint8Array): Promise<string> {
  const p = await env.root({
    method: "POST",
    url: "/api/v1/admin/catalog/import/file",
    headers: { "content-type": "application/octet-stream" },
    payload: Buffer.from(bytes),
  });
  expect(p.statusCode, p.body).toBe(200);
  const { stagingId, review } = p.json() as { stagingId: string; review: PluginReview };
  const c = await env.root({
    method: "POST",
    url: `/api/v1/admin/catalog/imports/${stagingId}/confirm`,
    payload: { reviewHash: review.reviewHash },
  });
  expect(c.statusCode, c.body).toBe(201);
  const itemId = c.json().item.id as string;
  const i = await install(env.boss, env, itemId);
  expect(i.statusCode, i.body).toBe(201);
  return itemId;
}

const url = (p = "") => `/api/v1/orgs/${env.orgId}/automations/templates${p}`;
const errCode = (r: { json(): unknown }) => (r.json() as { error?: { code?: string } }).error?.code;

async function previewOk(req: Req, agent: Record<string, unknown> = { kind: "new" }) {
  const r = await req({
    method: "POST",
    url: url("/preview"),
    payload: { plugin: "ops", name: "hourly-review", agent },
  });
  expect(r.statusCode, r.body).toBe(200);
  return r.json() as { previewHash: string; grants: unknown[]; prompt: string };
}

const activate = (
  req: Req,
  previewHash: string,
  agent: Record<string, unknown> = { kind: "new" },
) =>
  req({
    method: "POST",
    url: url("/activate"),
    payload: { plugin: "ops", name: "hourly-review", agent, previewHash },
  });

describe("plugin automation templates: activation", () => {
  it("lists the templates of plugins usable in the org", async () => {
    let r = await env.mem({ method: "GET", url: url() });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().items).toEqual([]);
    await importAndInstall(await plugin());
    r = await env.mem({ method: "GET", url: url() });
    expect(r.json().items).toEqual([
      expect.objectContaining({
        plugin: "ops",
        name: "hourly-review",
        mode: "new",
        coalesceSeconds: 5,
        activeAutomationId: null,
      }),
    ]);
  });

  it("preview then activate creates the agent and the automation with provenance", async () => {
    await importAndInstall(await plugin());
    const p = await previewOk(env.mem);
    expect(p.prompt).toBe("Review the last hour.");
    const r = await activate(env.mem, p.previewHash);
    expect(r.statusCode, r.body).toBe(201);
    const task = r.json().task;
    expect(task).toMatchObject({
      origin: "plugin",
      accountId: env.memId,
      coalesceSeconds: 5,
      templateRef: { plugin: "ops", name: "hourly-review", version: "1.0.0" },
      templateUpdate: null,
    });
    const agent = await env.db
      .selectFrom("agents")
      .select(["id", "created_from_template_name"])
      .where("id", "=", task.agentId)
      .executeTakeFirstOrThrow();
    expect(agent.created_from_template_name).toBe("reviewer");
    const list = await env.mem({ method: "GET", url: url() });
    expect(list.json().items[0].activeAutomationId).toBe(task.id);
  });

  it("activating with an existing agent creates only the automation", async () => {
    await importAndInstall(await plugin());
    const first = await activate(env.mem, (await previewOk(env.mem)).previewHash);
    const agentId = first.json().task.agentId as string;
    await env.db.deleteFrom("automations").execute();
    const p = await previewOk(env.mem, { kind: "existing", agentId });
    const r = await activate(env.mem, p.previewHash, { kind: "existing", agentId });
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json().task.agentId).toBe(agentId);
    const agents = await env.db.selectFrom("agents").select("id").execute();
    expect(agents).toHaveLength(1);
  });

  it("a stale preview hash is refused and writes nothing", async () => {
    await importAndInstall(await plugin());
    const r = await activate(env.mem, "sha256-stale.x");
    expect(r.statusCode).toBe(409);
    expect(errCode(r)).toBe("automation.template_preview_stale");
    expect(await env.db.selectFrom("agents").select("id").execute()).toEqual([]);
    expect(await env.db.selectFrom("automations").select("id").execute()).toEqual([]);
  });

  it("a second activation by the same member is refused; another member gets their own", async () => {
    await importAndInstall(await plugin());
    const r1 = await activate(env.mem, (await previewOk(env.mem)).previewHash);
    expect(r1.statusCode, r1.body).toBe(201);
    const r2 = await activate(env.mem, (await previewOk(env.mem)).previewHash);
    expect(r2.statusCode).toBe(409);
    expect(errCode(r2)).toBe("automation.template_active");
    const r3 = await activate(env.boss, (await previewOk(env.boss)).previewHash);
    expect(r3.statusCode, r3.body).toBe(201);
    expect(await env.db.selectFrom("agents").select("id").execute()).toHaveLength(2);
  });

  it("a refused automation write rolls back the new agent", async () => {
    const second = AUTOMATION.replace('"name":"hourly-review"', '"name":"daily-review"');
    const bytes = await bundlePlugin({
      name: "ops",
      version: "1.0.0",
      files: {
        "agents/reviewer.md": AGENT,
        "automations/hourly-review.json": AUTOMATION,
        "automations/daily-review.json": second,
      },
    });
    await importAndInstall(bytes);
    const limited = await env.root({
      method: "PATCH",
      url: `/api/v1/orgs/${env.orgId}/settings`,
      payload: { automations: { maxTasksPerMember: 1 } },
    });
    expect(limited.statusCode, limited.body).toBe(200);
    expect((await activate(env.mem, (await previewOk(env.mem)).previewHash)).statusCode).toBe(201);
    const p = await env.mem({
      method: "POST",
      url: url("/preview"),
      payload: { plugin: "ops", name: "daily-review", agent: { kind: "new" } },
    });
    const r = await env.mem({
      method: "POST",
      url: url("/activate"),
      payload: {
        plugin: "ops",
        name: "daily-review",
        agent: { kind: "new" },
        previewHash: p.json().previewHash,
      },
    });
    expect(r.statusCode).toBe(409);
    expect(errCode(r)).toBe("automation.limit_reached");
    expect(await env.db.selectFrom("agents").select("id").execute()).toHaveLength(1);
    await env.root({
      method: "PATCH",
      url: `/api/v1/orgs/${env.orgId}/settings`,
      payload: { automations: { maxTasksPerMember: 20 } },
    });
  });

  it("an unknown template is 404", async () => {
    const r = await env.mem({
      method: "POST",
      url: url("/preview"),
      payload: { plugin: "ops", name: "nope", agent: { kind: "new" } },
    });
    expect(r.statusCode).toBe(404);
    expect(errCode(r)).toBe("automation.template_not_found");
  });
});

/** Imports `version` of plugin `ops` with the template changed by `over` (not yet serving). */
async function importVersion(version: string, over: Record<string, unknown>): Promise<void> {
  const auto = JSON.stringify({ ...JSON.parse(AUTOMATION), ...over });
  const p = await env.root({
    method: "POST",
    url: "/api/v1/admin/catalog/import/file",
    headers: { "content-type": "application/octet-stream" },
    payload: Buffer.from(
      await bundlePlugin({
        name: "ops",
        version,
        files: { "agents/reviewer.md": AGENT, "automations/hourly-review.json": auto },
      }),
    ),
  });
  expect(p.statusCode, p.body).toBe(200);
  const { stagingId, review } = p.json() as { stagingId: string; review: PluginReview };
  const c = await env.root({
    method: "POST",
    url: `/api/v1/admin/catalog/imports/${stagingId}/confirm`,
    payload: { reviewHash: review.reviewHash },
  });
  expect(c.statusCode, c.body).toBe(201);
}

async function updateTo(itemId: string, version: string): Promise<void> {
  const p = await env.root({
    method: "POST",
    url: `/api/v1/admin/catalog/items/${itemId}/update/preview`,
    payload: { version },
  });
  expect(p.statusCode, p.body).toBe(200);
  const u = await env.root({
    method: "PUT",
    url: `/api/v1/admin/catalog/items/${itemId}/update`,
    payload: { version, diffHash: p.json().diffHash },
  });
  expect(u.statusCode, u.body).toBe(200);
}

const updateUrl = (id: string) => `/api/v1/orgs/${env.orgId}/automations/${id}/template-update`;

describe("plugin automation templates: updates", () => {
  async function activated(): Promise<{ itemId: string; taskId: string }> {
    const itemId = await importAndInstall(await plugin());
    const r = await activate(env.mem, (await previewOk(env.mem)).previewHash);
    expect(r.statusCode, r.body).toBe(201);
    return { itemId, taskId: r.json().task.id };
  }

  it("shows the diff against the serving template and applies it", async () => {
    const { itemId, taskId } = await activated();
    await importVersion("1.1.0", { prompt: "Review the last two hours.", coalesceSeconds: 9 });
    await updateTo(itemId, "1.1.0");
    let r = await env.mem({ method: "GET", url: updateUrl(taskId) });
    expect(r.statusCode, r.body).toBe(200);
    const diff = r.json();
    expect(diff).toMatchObject({
      prompt: ["Review the last hour.", "Review the last two hours."],
      coalesceSeconds: [5, 9],
      grantsAdded: [],
      grantsRemoved: [],
    });
    r = await env.mem({
      method: "POST",
      url: updateUrl(taskId),
      payload: { action: "apply", hash: diff.hash },
    });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().task).toMatchObject({
      prompt: "Review the last two hours.",
      coalesceSeconds: 9,
      templateUpdate: null,
      templateRef: { version: "1.1.0", hash: diff.hash },
    });
  });

  it("dismiss keeps the automation and records the new hash", async () => {
    const { itemId, taskId } = await activated();
    await importVersion("1.1.0", { prompt: "Other." });
    await updateTo(itemId, "1.1.0");
    const diff = (await env.mem({ method: "GET", url: updateUrl(taskId) })).json();
    const r = await env.mem({
      method: "POST",
      url: updateUrl(taskId),
      payload: { action: "dismiss", hash: diff.hash },
    });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().task).toMatchObject({
      prompt: "Review the last hour.",
      templateUpdate: null,
      templateRef: { hash: diff.hash },
    });
  });

  it("a stale hash is refused; a hand-made automation has no template update", async () => {
    const { taskId } = await activated();
    const r = await env.mem({
      method: "POST",
      url: updateUrl(taskId),
      payload: { action: "apply", hash: "sha256-old" },
    });
    expect(r.statusCode).toBe(409);
    expect(errCode(r)).toBe("automation.template_update_stale");
    await env.db
      .updateTable("automations")
      .set({ origin: "person", template_ref: null })
      .where("id", "=", taskId)
      .execute();
    const g = await env.mem({ method: "GET", url: updateUrl(taskId) });
    expect(g.statusCode).toBe(404);
  });
});

describe("plugin automation templates: catalog lifecycle", () => {
  async function activated(): Promise<{ itemId: string; taskId: string }> {
    const itemId = await importAndInstall(await plugin());
    const r = await activate(env.mem, (await previewOk(env.mem)).previewHash);
    expect(r.statusCode, r.body).toBe(201);
    return { itemId, taskId: r.json().task.id };
  }
  const row = (id: string) =>
    env.db
      .selectFrom("automations")
      .select(["status", "pause_reason", "template_update", "prompt", "deleted_at"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
  async function orgSwitch(itemId: string, enabled: boolean): Promise<void> {
    const u = `/api/v1/orgs/${env.orgId}/catalog/${itemId}/switch`;
    let r = await env.boss({ method: "PUT", url: u, payload: { enabled } });
    expect(r.statusCode, r.body).toBe(200);
    if (!enabled) {
      r = await env.boss({
        method: "PUT",
        url: u,
        payload: { enabled, confirm: r.json().confirm },
      });
      expect(r.statusCode, r.body).toBe(200);
    }
  }

  it("an upgrade changing the template marks the update and changes nothing else", async () => {
    const { itemId, taskId } = await activated();
    await importVersion("1.1.0", { prompt: "Other." });
    await updateTo(itemId, "1.1.0");
    expect(await row(taskId)).toMatchObject({
      status: "active",
      template_update: "available",
      prompt: "Review the last hour.",
    });
  });

  it("an upgrade changing only the agent template leaves the automation unmarked", async () => {
    const { itemId, taskId } = await activated();
    const p = await env.root({
      method: "POST",
      url: "/api/v1/admin/catalog/import/file",
      headers: { "content-type": "application/octet-stream" },
      payload: Buffer.from(
        await bundlePlugin({
          name: "ops",
          version: "1.1.0",
          files: {
            "agents/reviewer.md": AGENT.replace("Review.", "Review carefully."),
            "automations/hourly-review.json": AUTOMATION,
          },
        }),
      ),
    });
    expect(p.statusCode, p.body).toBe(200);
    const c = await env.root({
      method: "POST",
      url: `/api/v1/admin/catalog/imports/${p.json().stagingId}/confirm`,
      payload: { reviewHash: p.json().review.reviewHash },
    });
    expect(c.statusCode, c.body).toBe(201);
    await updateTo(itemId, "1.1.0");
    expect(await row(taskId)).toMatchObject({ status: "active", template_update: null });
  });

  it("an upgrade removing the template pauses the automation", async () => {
    const { itemId, taskId } = await activated();
    const p = await env.root({
      method: "POST",
      url: "/api/v1/admin/catalog/import/file",
      headers: { "content-type": "application/octet-stream" },
      payload: Buffer.from(
        await bundlePlugin({
          name: "ops",
          version: "1.1.0",
          files: { "agents/reviewer.md": AGENT },
        }),
      ),
    });
    expect(p.statusCode, p.body).toBe(200);
    const c = await env.root({
      method: "POST",
      url: `/api/v1/admin/catalog/imports/${p.json().stagingId}/confirm`,
      payload: { reviewHash: p.json().review.reviewHash },
    });
    expect(c.statusCode, c.body).toBe(201);
    await updateTo(itemId, "1.1.0");
    expect(await row(taskId)).toMatchObject({
      status: "paused",
      pause_reason: "template_removed",
      deleted_at: null,
    });
  });

  it("switching the plugin off in the org pauses it, switching it on resumes it", async () => {
    const { itemId, taskId } = await activated();
    await orgSwitch(itemId, false);
    expect(await row(taskId)).toMatchObject({ status: "paused", pause_reason: "plugin_off" });
    await orgSwitch(itemId, true);
    expect(await row(taskId)).toMatchObject({ status: "active", pause_reason: null });
  });

  it("a member's own pause survives the plugin going off and on", async () => {
    const { itemId, taskId } = await activated();
    const r = await env.mem({
      method: "POST",
      url: `/api/v1/orgs/${env.orgId}/automations/${taskId}/pause`,
    });
    expect(r.statusCode, r.body).toBeLessThan(300);
    await orgSwitch(itemId, false);
    await orgSwitch(itemId, true);
    expect(await row(taskId)).toMatchObject({ status: "paused", pause_reason: "creator" });
  });

  it("switching off (a platform plugin's uninstall) deletes nothing", async () => {
    const { itemId, taskId } = await activated();
    await orgSwitch(itemId, false);
    expect(await row(taskId)).toMatchObject({
      status: "paused",
      pause_reason: "plugin_off",
      deleted_at: null,
    });
    const agents = await env.db
      .selectFrom("agents")
      .select("id")
      .where("deleted_at", "is", null)
      .execute();
    expect(agents).toHaveLength(1);
  });
});

describe("plugin automation templates: final review fixes", () => {
  async function activated(): Promise<{ itemId: string; taskId: string }> {
    const itemId = await importAndInstall(await plugin());
    const r = await activate(env.mem, (await previewOk(env.mem)).previewHash);
    expect(r.statusCode, r.body).toBe(201);
    return { itemId, taskId: r.json().task.id };
  }
  const row = (id: string) =>
    env.db
      .selectFrom("automations")
      .select(["status", "pause_reason", "trigger"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
  async function orgSwitch(itemId: string, enabled: boolean): Promise<void> {
    const u = `/api/v1/orgs/${env.orgId}/catalog/${itemId}/switch`;
    let r = await env.boss({ method: "PUT", url: u, payload: { enabled } });
    expect(r.statusCode, r.body).toBe(200);
    if (!enabled) {
      r = await env.boss({
        method: "PUT",
        url: u,
        payload: { enabled, confirm: r.json().confirm },
      });
      expect(r.statusCode, r.body).toBe(200);
    }
  }

  it("two activations at once: one is created, the other is a clear conflict", async () => {
    await importAndInstall(await plugin());
    const { previewHash } = await previewOk(env.mem);
    const rs = await Promise.all([activate(env.mem, previewHash), activate(env.mem, previewHash)]);
    expect(rs.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    const conflict = rs.find((r) => r.statusCode === 409);
    expect(conflict && errCode(conflict)).toBe("automation.template_active");
    const agents = await env.db.selectFrom("agents").select("id").execute();
    expect(agents).toHaveLength(1);
  });

  it("a template removed while its plugin is off stays paused when the plugin is back", async () => {
    const { itemId, taskId } = await activated();
    await orgSwitch(itemId, false);
    const p = await env.root({
      method: "POST",
      url: "/api/v1/admin/catalog/import/file",
      headers: { "content-type": "application/octet-stream" },
      payload: Buffer.from(
        await bundlePlugin({
          name: "ops",
          version: "1.1.0",
          files: { "agents/reviewer.md": AGENT },
        }),
      ),
    });
    expect(p.statusCode, p.body).toBe(200);
    const c = await env.root({
      method: "POST",
      url: `/api/v1/admin/catalog/imports/${p.json().stagingId}/confirm`,
      payload: { reviewHash: p.json().review.reviewHash },
    });
    expect(c.statusCode, c.body).toBe(201);
    await updateTo(itemId, "1.1.0");
    await orgSwitch(itemId, true);
    expect(await row(taskId)).toMatchObject({ status: "paused", pause_reason: "template_removed" });
  });

  it("a member cannot resume a plugin automation while its plugin is off", async () => {
    const { itemId, taskId } = await activated();
    await orgSwitch(itemId, false);
    const r = await env.mem({
      method: "POST",
      url: `/api/v1/orgs/${env.orgId}/automations/${taskId}/resume`,
    });
    expect(r.statusCode).toBe(409);
    expect(await row(taskId)).toMatchObject({ status: "paused", pause_reason: "plugin_off" });
  });

  it("applying an update from an event trigger to a schedule takes the member's zone", async () => {
    const { itemId, taskId } = await activated();
    // the automation as an event one (as from an earlier template version)
    await env.db
      .updateTable("automations")
      .set({
        trigger: JSON.stringify({ kind: "event", source: "ops", types: ["x.happened"] }),
        next_run_at: null,
        jitter_seconds: 0,
      })
      .where("id", "=", taskId)
      .execute();
    await importVersion("1.1.0", { prompt: "Review the last two hours." });
    await updateTo(itemId, "1.1.0");
    const diff = (await env.mem({ method: "GET", url: updateUrl(taskId) })).json();
    expect(diff.trigger).toBeDefined();
    const r = await env.mem({
      method: "POST",
      url: updateUrl(taskId),
      payload: { action: "apply", hash: diff.hash },
    });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().task.trigger).toMatchObject({ kind: "cron", expr: "7 * * * *" });
  });

  it("a deleted agent template of the plugin is not used to preview a new agent", async () => {
    await importAndInstall(await plugin());
    await env.db
      .updateTable("platform_agent_templates")
      .set({ deleted_at: new Date() })
      .where("plugin_name", "=", "ops")
      .execute();
    const r = await env.mem({
      method: "POST",
      url: url("/preview"),
      payload: { plugin: "ops", name: "hourly-review", agent: { kind: "new" } },
    });
    expect(errCode(r), r.body).toBe("automation.template_not_found");
  });
});
