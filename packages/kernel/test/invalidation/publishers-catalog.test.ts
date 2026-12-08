import { randomUUID } from "node:crypto";
import { defineExtension, staticManifestOf } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { settleRequestRows } from "../../src/catalog/enable-requests.js";
import { switchOffItemConnectors } from "../../src/catalog/plugin-connectors.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { InvalidationHints } from "../../src/invalidation/invalidation-hints.js";
import { AgentSkillsService } from "../../src/skills/agent-skills.service.js";
import { ConnectorEgress } from "../../src/tools/connector-egress.js";
import {
  configureConnector,
  importDeployedPlugin,
  MCP_TOKEN,
  type OrgEnv,
  scopeQueueIdle,
  seedPlugin,
  settleScope,
  startOrgEnv,
  syncItemNow,
  templateConnectors,
} from "../catalog/org-env.js";
import { accountsFor, kernelTransaction, orgKernelTransaction } from "../helpers/identity.js";
import {
  expectHints,
  expectHintsWithSentinel,
  expectNoHints,
  type HintWatch,
  mark,
  watchHints,
} from "../helpers/me-stream.js";
import { createOrg, PW, type Req, session, waitFor } from "../helpers/runs.js";
import { makeZip } from "../skills/zip.js";

/**
 * The hint publishers of the catalog, capability and skill writers (account invalidation stream
 * spec §4) on the org catalog environment: `root` is a super admin and the org's owner, `boss` an
 * org admin (not an owner), `mem` and `mem2` members. Each test makes a real write and asserts the
 * exact hints on the streams that should get them and none on the others.
 */

let env: OrgEnv;
let mem2: Req;
let mem2Id: string;
const open: HintWatch[] = [];
const MODEL = '["model-fake","fake-1"]';

beforeAll(async () => {
  env = await startOrgEnv();
  mem2Id = (
    await accountsFor(env.db).createLocal({ login: "mem2", password: PW, displayName: "M2" })
  ).id;
  await env.db
    .insertInto("memberships")
    .values({ org_id: env.orgId, account_id: mem2Id, role: "member" })
    .execute();
  mem2 = await session(env.k, "mem2");
});
afterEach(() => {
  for (const w of open.splice(0)) w.s.close();
});
afterAll(async () => {
  await env?.stop();
});

async function streams() {
  const w = async (login: string, id: string) => {
    const x = await watchHints(env.k, login, id, env.orgId);
    open.push(x);
    return x;
  };
  return {
    root: await w("root", env.rootId),
    boss: await w("boss", env.bossId),
    mem: await w("mem", env.memId),
    mem2: await w("mem2", mem2Id),
  };
}

describe("catalog request hints", () => {
  it("an admin (not owner) gets admin-role hints; a follower joins and a dropped one is told", async () => {
    const off = await env.root({
      method: "PATCH",
      url: `/api/v1/orgs/${env.orgId}/models/model-fake/disabled`,
      payload: { disable: ["fake-1"] },
    });
    expect(off.statusCode, off.body).toBe(200);
    const s = await streams();
    const asked = await env.mem({
      method: "POST",
      url: `/api/v1/orgs/${env.orgId}/catalog-requests/enable`,
      payload: { subject: { kind: "model", id: MODEL } },
    });
    expect(asked.statusCode, asked.body).toBe(201);
    const id = (asked.json() as { request: { id: string } }).request.id;
    await expectHints(s.boss, ["requests"]);
    await expectHints(s.root, ["requests"]);
    await expectHints(s.mem, ["requests"]);
    await expectNoHints(env.k, s.mem2, "capabilities");

    // another member asking for the same switch follows the request
    const follows = await mem2({
      method: "POST",
      url: `/api/v1/orgs/${env.orgId}/catalog-requests/enable`,
      payload: { subject: { kind: "model", id: MODEL } },
    });
    expect(follows.statusCode, follows.body).toBe(200);
    await expectHints(s.mem2, ["requests"]);
    await expectHints(s.mem, ["requests"]);
    await expectHints(s.boss, ["requests"]);

    // the follower's own subject no longer needs this switch (fake-2 is on): reconciliation drops
    // the follower, who is told, and keeps the request
    await sql`update capybara.catalog_requests
      set detail = jsonb_set(detail, '{followers,0,subject}',
        jsonb_build_object('kind', 'model', 'id', '["model-fake","fake-2"]'))
      where id = ${id}`.execute(env.db);
    const row = await env.db
      .selectFrom("catalog_requests")
      .select(["id", "detail", "item_id"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    await orgKernelTransaction(env.k, env.orgId, () =>
      settleRequestRows(
        env.k.app.get(KernelDb).db,
        env.k.app.get(InvalidationHints),
        env.orgId,
        [row],
        { kind: "reconcile" },
        () => ({ actor: null }),
      ),
    );
    await expectHints(s.mem2, ["requests"]);
    await expectHints(s.mem, ["requests"]);
    await expectHints(s.boss, ["requests"]);
    const after = await env.db
      .selectFrom("catalog_requests")
      .select(["status", "detail"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(after.status).toBe("pending");
    expect((after.detail as { followers: unknown[] }).followers).toEqual([]);
    // the model back on for the other tests (it settles the request)
    const on = await env.root({
      method: "PATCH",
      url: `/api/v1/orgs/${env.orgId}/models/model-fake/disabled`,
      payload: { disable: [], enable: ["fake-1"] },
    });
    expect(on.statusCode, on.body).toBe(200);
  });

  it("a request the super admin decides reaches the platform inbox", async () => {
    const itemId = await seedPlugin(env, {
      name: `acc-${randomUUID().slice(0, 8)}`,
      extension: false,
      skills: [],
      templates: false,
    });
    const requestId = randomUUID();
    await env.db
      .insertInto("catalog_requests")
      .values({
        id: requestId,
        org_id: env.orgId,
        item_id: itemId,
        kind: "access",
        stage: "deployment",
        requested_by: env.bossId,
      })
      .execute();
    const s = await streams();
    const r = await env.root({
      method: "POST",
      url: `/api/v1/admin/catalog/requests/${requestId}/decide`,
      payload: { approve: false },
    });
    expect(r.statusCode, r.body).toBe(200);
    // root: the org's owner and a super admin
    await expectHints(s.root, ["requests", "platform-inbox"]);
    // boss: not a super admin; one hint on each of its topics the publish named (its account as
    // the requester, the admin role)
    await expectHints(s.boss, ["requests", "requests"]);
    await expectNoHints(env.k, s.mem, "capabilities");
  });
});

describe("connector setup request hints", () => {
  it("an owner change moves the setup request: the new and the previous owner are told", async () => {
    const agent = await env.mem({
      method: "POST",
      url: `/api/v1/orgs/${env.orgId}/agents`,
      payload: {
        definition: {
          name: "Setup",
          instructions: "Work.",
          model: { provider: "model-fake", model: "fake-1" },
        },
        visibility: "org",
      },
    });
    expect(agent.statusCode, agent.body).toBe(201);
    const agentId = (agent.json() as { agent: { id: string } }).agent.id;
    await env.db
      .insertInto("catalog_requests")
      .values({
        id: randomUUID(),
        org_id: env.orgId,
        kind: "connector_setup",
        stage: "org",
        agent_id: agentId,
        pending_keys: JSON.stringify(["gh"]),
        requested_by: env.memId,
      })
      .execute();
    const s = await streams();
    const moved = await env.boss({
      method: "POST",
      url: `/api/v1/orgs/${env.orgId}/agents/${agentId}/owner`,
      payload: { accountId: mem2Id },
    });
    expect(moved.statusCode, moved.body).toBe(200);
    await expectHints(s.mem2, ["requests"]);
    await expectHints(s.mem, ["requests"]);
    // boss: the admin role topic
    await expectHints(s.boss, ["requests"]);
  });
});

describe("capability hints", () => {
  it("the extension switch and the connector writers reach the org's members", async () => {
    // the connector kind's extension on in the org first
    const kind = await env.root({
      method: "PUT",
      url: `/api/v1/orgs/${env.orgId}/extensions/fake-connector`,
      payload: { enabled: true },
    });
    expect(kind.statusCode, kind.body).toBe(200);
    const s = await streams();
    for (const enabled of [true, false]) {
      const r = await env.root({
        method: "PUT",
        url: `/api/v1/orgs/${env.orgId}/extensions/fake-tools-ui`,
        payload: { enabled },
      });
      expect(r.statusCode, r.body).toBe(200);
      await expectHints(s.mem, ["capabilities"]);
    }
    const created = await env.boss({
      method: "POST",
      url: `/api/v1/orgs/${env.orgId}/connectors`,
      payload: {
        name: `Docs ${randomUUID().slice(0, 6)}`,
        connector: "fake",
        endpoint: { url: env.mcp.url },
        auth: { type: "bearer", ownership: "org" },
        credential: { token: MCP_TOKEN },
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    await expectHints(s.mem, ["capabilities"]);
    const id = (created.json() as { connector: { id: string } }).connector.id;
    const off = await env.boss({
      method: "PATCH",
      url: `/api/v1/orgs/${env.orgId}/connectors/${id}`,
      payload: { status: "disabled" },
    });
    expect(off.statusCode, off.body).toBe(200);
    await expectHints(s.mem, ["capabilities"]);
    // every member gets them, and nothing else
    await expectHints(s.mem2, ["capabilities", "capabilities", "capabilities", "capabilities"]);
    await expectNoHints(env.k, s.mem2, "inbox");
  });

  it("switching off a deleted plugin's connectors publishes capabilities to their orgs", async () => {
    const itemId = await seedPlugin(env, { name: `gh-${randomUUID().slice(0, 8)}`, skills: [] });
    const on = await env.boss({
      method: "PUT",
      url: `/api/v1/orgs/${env.orgId}/catalog/${itemId}/switch`,
      payload: { enabled: true },
    });
    expect(on.statusCode, on.body).toBe(200);
    await settleScope(
      env,
      itemId,
      async () => (await templateConnectors(env, { itemId })).length > 0,
    );
    const s = await streams();
    const touched = await asPlatform("test a plugin delete's connector switch-off", () =>
      kernelTransaction(env.k, () =>
        switchOffItemConnectors(
          env.k.app.get(KernelDb).db,
          env.k.app.get(InvalidationHints),
          itemId,
          env.k.app.get(ConnectorEgress),
        ),
      ),
    );
    expect(touched).toBe(1);
    await expectHints(s.mem, ["capabilities"]);
    await expectNoHints(env.k, s.mem, "inbox");
  });

  it("a settled plugin effect pair publishes capabilities to its org", async () => {
    const itemId = await seedPlugin(env, {
      name: `eff-${randomUUID().slice(0, 8)}`,
      extension: false,
      skills: [],
      templates: false,
    });
    const s = await streams();
    await syncItemNow(env, itemId);
    await expectHints(s.mem, ["capabilities"]);
  });
});

describe("inbox hints of skill changes", () => {
  it("a member's share request reaches the org's admins, not the member", async () => {
    const agent = await env.mem({
      method: "POST",
      url: `/api/v1/orgs/${env.orgId}/agents`,
      payload: {
        definition: {
          name: "Writer",
          instructions: "Write.",
          model: { provider: "model-fake", model: "fake-1" },
        },
        visibility: "private",
      },
    });
    expect(agent.statusCode, agent.body).toBe(201);
    const agentId = (agent.json() as { agent: { id: string } }).agent.id;
    const actor = { orgId: env.orgId, agentId, accountId: env.memId };
    const svc = env.k.app.get(AgentSkillsService);
    const name = `notes-${randomUUID().slice(0, 6)}`;
    const zip = new Uint8Array(
      makeZip([
        { name: "SKILL.md", data: `---\nname: ${name}\ndescription: Notes.\n---\nSteps.\n` },
      ]),
    );
    const own = await withOrgScope(env.orgId, () => svc.register(actor, zip));
    const s = await streams();
    mark(s.mem);
    const out = await withOrgScope(env.orgId, () => svc.share(actor, own.skillId));
    expect(out.kind).toBe("requested");
    await expectHints(s.boss, ["inbox"]);
    await expectHints(s.root, ["inbox"]);
    await expectNoHints(env.k, s.mem, "capabilities");
  });
});

describe("configuration hints", () => {
  it("configuring a needs_config connector publishes capabilities to the org", async () => {
    const itemId = await seedPlugin(env, { name: `cfg-${randomUUID().slice(0, 8)}`, skills: [] });
    const on = await env.boss({
      method: "PUT",
      url: `/api/v1/orgs/${env.orgId}/catalog/${itemId}/switch`,
      payload: { enabled: true },
    });
    expect(on.statusCode, on.body).toBe(200);
    await settleScope(
      env,
      itemId,
      async () => (await templateConnectors(env, { itemId })).length > 0,
    );
    const [c] = await templateConnectors(env, { itemId });
    if (c === undefined) throw new Error("no template connector");
    const s = await streams();
    await configureConnector(env, c.id, { tools: false });
    await expectHints(s.mem, ["capabilities"]);
    await expectNoHints(env.k, s.mem, "inbox");
  });
});

describe("org overrides and platform capability hints", () => {
  const name = `caps-ext-${randomUUID().slice(0, 6)}`;
  let itemId: string;

  beforeAll(async () => {
    const real = defineExtension({
      name,
      version: "1.0.0",
      sdk: "^0.1.0-rc.0",
      provides: [],
      permissions: {},
      config: { deployment: z.object({ region: z.string().optional() }) },
      setup() {},
    });
    const entry = [
      'import { defineExtension } from "@capybara-hq/plugin-sdk";',
      'import { z } from "zod";',
      `export default defineExtension({ name: "${name}", version: "1.0.0", sdk: "^0.1.0-rc.0", provides: [], permissions: {}, config: { deployment: z.object({ region: z.string().optional() }) }, setup() {} });`,
    ].join("\n");
    ({ itemId } = await importDeployedPlugin(env, name, {
      manifest: { ...staticManifestOf(real) },
      entry,
    }));
    const on = await env.boss({
      method: "PUT",
      url: `/api/v1/orgs/${env.orgId}/catalog/${itemId}/switch`,
      payload: { enabled: true },
    });
    expect(on.statusCode, on.body).toBe(200);
    await settleScope(env, itemId);
  });

  it("saving the org's copy of an extension's config publishes capabilities to the org", async () => {
    const s = await streams();
    const saved = await env.boss({
      method: "PUT",
      url: `/api/v1/orgs/${env.orgId}/extensions/${name}/overrides`,
      payload: { values: { region: "eu" } },
    });
    expect(saved.statusCode, saved.body).toBe(200);
    await expectHints(s.mem, ["capabilities"]);
    await expectNoHints(env.k, s.mem, "inbox");
  });

  it("platform-wide changes publish platform-caps to every org's members, never guests", async () => {
    const guestLogin = `guest${randomUUID().slice(0, 6)}`;
    const guestId = (
      await accountsFor(env.db).createLocal({ login: guestLogin, password: PW, displayName: "G" })
    ).id;
    await env.db
      .insertInto("memberships")
      .values({ org_id: env.orgId, account_id: guestId, role: "guest" })
      .execute();
    const otherOrg = await createOrg(env.root, `Other ${randomUUID().slice(0, 6)}`);
    await waitFor(() => scopeQueueIdle(env), 30_000, "scope sync from setup to settle");
    const mem = await watchHints(env.k, "mem", env.memId, env.orgId);
    const elsewhere = await watchHints(env.k, "root", env.rootId, otherOrg);
    const guest = await watchHints(env.k, guestLogin, guestId, env.orgId);
    open.push(mem, elsewhere, guest);
    const steps: {
      method: "PATCH" | "PUT" | "POST";
      url: string;
      payload: unknown;
      syncsOrg?: true;
    }[] = [
      // a platform model disable, and back
      {
        method: "PATCH",
        url: "/api/v1/admin/models/model-fake/disabled",
        payload: { disable: ["fake-3"] },
      },
      {
        method: "PATCH",
        url: "/api/v1/admin/models/model-fake/disabled",
        payload: { disable: [], enable: ["fake-3"] },
      },
      // a deployment config change
      {
        method: "PUT",
        url: `/api/v1/admin/extensions/${name}/config`,
        payload: { values: { region: "us" } },
      },
      // a platform extension disable, and back
      { method: "POST", url: `/api/v1/admin/extensions/${name}/disable`, payload: {} },
      {
        method: "POST",
        url: `/api/v1/admin/extensions/${name}/enable`,
        payload: {},
        syncsOrg: true,
      },
    ];
    for (const { syncsOrg, ...step } of steps) {
      const r = await env.root(step as Parameters<Req>[0]);
      expect(r.statusCode, `${step.url}: ${r.body}`).toBe(200);
      // Re-enabling also settles the installed plugin's scope in the original org, which sends
      // its own org-caps hint. Wait for the worker to publish it before sending the sentinel.
      if (syncsOrg)
        await waitFor(() => scopeQueueIdle(env), 30_000, "re-enable scope sync to settle");
      await expectHintsWithSentinel(
        env.k,
        mem,
        syncsOrg ? ["capabilities", "capabilities"] : ["capabilities"],
        "inbox",
      );
      await expectHintsWithSentinel(env.k, elsewhere, ["capabilities"], "inbox");
    }
    await expectNoHints(env.k, guest, "inbox");
  });
});
