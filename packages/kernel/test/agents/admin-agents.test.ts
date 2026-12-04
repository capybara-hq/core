import { randomUUID } from "node:crypto";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { Redis } from "ioredis";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AdminAgents } from "../../src/agents/admin-agents.js";
import { AgentsService } from "../../src/agents/agents.service.js";
import { type AgentDefinition, AgentDefinitionSchema } from "../../src/agents/definition.js";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { type KernelSchemaDb, kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { ApiError } from "../../src/errors.js";
import { PluginIcons } from "../../src/extensions/plugin-icons.js";
import type { Account, AccountsService } from "../../src/identity/accounts.js";
import { asPlatform, withOrgScope } from "../../src/infra/database/org-scope.js";
import { createLogger } from "../../src/log.js";
import type { MembersService } from "../../src/orgs/members.service.js";
import type { OrgsService } from "../../src/orgs/orgs.service.js";
import { giveUploadAvatar, UPLOAD_AVATAR_URL } from "../helpers/avatar.js";
import { anonymousGuestsFor } from "../helpers/channels.js";
import { truncateTables } from "../helpers/db.js";
import { accountsFor, orgsFor } from "../helpers/identity.js";
import { testMembers } from "../helpers/members.js";
import { MODEL_PLUGINS_CONFIG } from "../helpers/model-plugins.js";
import { enableModelProviders, startKernel, type TestKernel } from "../helpers/runs.js";

let pgc: TestContainer;
let rd: TestContainer;
let k: TestKernel;
let raw: ReturnType<typeof createDb>;
let db: KernelSchemaDb;
let redis: Redis;
let accounts: AccountsService;
let members: MembersService;
let orgs: OrgsService;
let agents: AgentsService;
let admin: AdminAgents;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  k = await startKernel(
    KernelConfigSchema.parse({
      db: { url: pgc.url, poolMax: 5 },
      redis: { url: rd.url },
      masterKey: Buffer.alloc(32, 7).toString("base64"),
      marketplaces: { official: { enabled: false } },
      http: { port: 0 },
      ...MODEL_PLUGINS_CONFIG,
    }),
    { env: {}, logger: createLogger("error", { write: () => {} }) },
  );
  raw = createDb(pgc.url, 5);
  db = kernelDb(raw);
  redis = new Redis(rd.url);
  accounts = accountsFor(db);
  members = testMembers(db);
  orgs = orgsFor(db);
  agents = k.app.get(AgentsService);
  admin = k.app.get(AdminAgents);
});
afterAll(async () => {
  await k?.close();
  redis?.disconnect();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

const codeOf = async (p: Promise<unknown>): Promise<string | undefined> => {
  try {
    await p;
    return undefined;
  } catch (e) {
    if (e instanceof ApiError) return e.code;
    throw e;
  }
};

let n = 0;
const account = (): Promise<Account> => {
  n++;
  return accounts.createLocal({
    login: `adm${n}`,
    password: "correct horse battery",
    displayName: `U${n}`,
  });
};

const def = (over: Partial<AgentDefinition> = {}): AgentDefinition =>
  AgentDefinitionSchema.parse({
    name: "Helper",
    model: { provider: "model-fake", model: "fake-1" },
    ...over,
  });

interface Fixture {
  orgA: string;
  orgB: string;
  ownerA: Account;
  memberA: Account;
  ownerB: Account;
  memberB: Account;
  /** a private agent of a member of A, named "Support bot" */
  agentA: string;
  /** a private agent of a member of B */
  agentB: string;
  /** a soft-deleted agent of A */
  deleted: string;
  /** a live agent of a deleted org */
  inDeletedOrg: string;
}

let f: Fixture;

beforeEach(async () => {
  await truncateTables(raw, "capybara.accounts, capybara.orgs, capybara.audit_events");
  await redis.flushdb();
  const ownerA = await account();
  const orgA = (await orgs.create({ name: "Org A", slug: `org-a-${n}` }, ownerA)).id;
  const memberA = await account();
  await members.add(orgA, memberA.id, "member", ownerA.id);
  const ownerB = await account();
  const orgB = (await orgs.create({ name: "Org B", slug: `org-b-${n}` }, ownerB)).id;
  const memberB = await account();
  await members.add(orgB, memberB.id, "member", ownerB.id);
  const ownerC = await account();
  const orgC = (await orgs.create({ name: "Org C", slug: `org-c-${n}` }, ownerC)).id;
  for (const id of [orgA, orgB, orgC]) await enableModelProviders(k, id);

  const agentA = (
    await withOrgScope(orgA, () =>
      agents.create(orgA, memberA.id, {
        definition: def({ name: "Support bot", instructions: "Answer support tickets politely." }),
        visibility: "private",
        profile: {
          description: "Helps customers",
          quickActions: [{ title: "Triage", body: "Triage the latest ticket in full detail" }],
        },
      }),
    )
  ).agent.id;
  const agentB = (
    await withOrgScope(orgB, () =>
      agents.create(orgB, memberB.id, {
        definition: def({ name: "Sales bot" }),
        visibility: "private",
      }),
    )
  ).agent.id;
  const deleted = (
    await withOrgScope(orgA, () =>
      agents.create(orgA, memberA.id, {
        definition: def({ name: "Support old" }),
        visibility: "private",
      }),
    )
  ).agent.id;
  await withOrgScope(orgA, () => agents.softDelete(orgA, deleted, memberA.id));
  const inDeletedOrg = (
    await withOrgScope(orgC, () =>
      agents.create(orgC, ownerC.id, { definition: def({ name: "Ghost" }), visibility: "org" }),
    )
  ).agent.id;
  await db.updateTable("orgs").set({ deleted_at: sql`now()` }).where("id", "=", orgC).execute();
  f = { orgA, orgB, ownerA, memberA, ownerB, memberB, agentA, agentB, deleted, inDeletedOrg };
});

/** An org skill (or the agent's own, with `agentId`) with one version; returns its id. */
async function seedSkill(orgId: string, by: string, name: string, agentId?: string) {
  const id = randomUUID();
  await db
    .insertInto("skills")
    .values({
      id,
      org_id: orgId,
      scope: agentId === undefined ? "org" : "agent",
      agent_id: agentId ?? null,
      name,
      description: `Use for ${name} work.`,
      current_version: 1,
      created_by: by,
    })
    .execute();
  await db
    .insertInto("skill_versions")
    .values({
      skill_id: id,
      version: 1,
      manifest: JSON.stringify({
        name,
        description: `Use for ${name} work.`,
        files: [{ path: "SKILL.md", size: 1, sha256: "0".repeat(64) }],
      }),
      object_prefix: `skills/${id}/`,
      created_by: by,
    })
    .execute();
  return id;
}

/** A connector of `orgId` with `tools` (no auth unless given); returns its id. */
async function seedConnector(
  orgId: string,
  by: string,
  name: string,
  tools: string[],
  auth: Record<string, unknown> = { type: "none" },
) {
  const id = randomUUID();
  await sql`INSERT INTO capybara.connectors (id, org_id, slug, name, connector, endpoint, auth, created_by)
    VALUES (${id}, ${orgId}, ${name.toLowerCase()}, ${name}, 'mcp', '{}'::jsonb,
      ${JSON.stringify(auth)}::jsonb, ${by})`.execute(raw);
  if (tools.length > 0) {
    await db
      .insertInto("connector_tools")
      .values(
        tools.map((t) => ({
          connector_id: id,
          name: t,
          spec: JSON.stringify({ name: t, description: "d", inputSchema: { type: "object" } }),
          spec_hash: "h",
          status: "enabled" as const,
          default_policy: "allow" as const,
        })),
      )
      .execute();
  }
  return id;
}

const P1 = { page: 1, size: 20 } as const;

describe("AdminAgents", () => {
  it("lists live agents of every org, private ones included", async () => {
    const { items: rows, total } = await asPlatform("Test a super-admin agent operation", () =>
      admin.list(P1),
    );
    expect(rows.map((r) => r.id).sort()).toEqual([f.agentA, f.agentB].sort());
    expect(total).toBe(2);
    const a = rows.find((r) => r.id === f.agentA);
    expect(a).toMatchObject({
      orgId: f.orgA,
      orgName: "Org A",
      name: "Support bot",
      ownerAccountId: f.memberA.id,
      ownerName: f.memberA.displayName,
      needsReassignment: false,
      visibility: "private",
      createdFrom: null,
    });
    expect(a?.updatedAt).toBeInstanceOf(Date);
  });

  it("names each owner's avatar URL: the upload of one, null for the other", async () => {
    await giveUploadAvatar(db, f.memberA.id);
    const { items: rows } = await asPlatform("Test a super-admin agent operation", () =>
      admin.list(P1),
    );
    expect(rows.find((r) => r.id === f.agentA)?.ownerAvatarUrl).toEqual(
      expect.stringContaining(UPLOAD_AVATAR_URL(f.memberA.id)),
    );
    expect(rows.find((r) => r.id === f.agentB)?.ownerAvatarUrl).toBeNull();
  });

  it("filters by org and searches the name case-insensitively", async () => {
    const { items: rows } = await asPlatform("Test a super-admin agent operation", () =>
      admin.list({ orgId: f.orgA, q: "SUPP", ...P1 }),
    );
    expect(rows.map((r) => r.id)).toEqual([f.agentA]);
    expect(
      (
        await asPlatform("Test a super-admin agent operation", () =>
          admin.list({ orgId: f.orgB, q: "SUPP", ...P1 }),
        )
      ).items,
    ).toEqual([]);
    // LIKE wildcards in the search are matched literally
    expect(
      (await asPlatform("Test a super-admin agent operation", () => admin.list({ q: "%", ...P1 })))
        .items,
    ).toEqual([]);
    expect(
      (await asPlatform("Test a super-admin agent operation", () => admin.list({ q: "_", ...P1 })))
        .items,
    ).toEqual([]);
  });

  it("pages by number with a total", async () => {
    const first = await asPlatform("Test a super-admin agent operation", () => admin.list(P1));
    expect(first).toMatchObject({ page: 1, size: 20, total: 2, totalCapped: false });
    const second = await asPlatform("Test a super-admin agent operation", () =>
      admin.list({ page: 2, size: 20 }),
    );
    expect(second).toMatchObject({ items: [], page: 2, total: 2 });
    await expect(
      asPlatform("Test a super-admin agent operation", () => admin.list({ page: 501, size: 20 })),
    ).rejects.toMatchObject({ code: "validation_failed" });
  });

  it("the list counts the org skills each agent turns off; a skill it shared never counts", async () => {
    const by = f.ownerA.id;
    const a = await seedSkill(f.orgA, by, "alpha");
    const b = await seedSkill(f.orgA, by, "beta");
    const narrow = (
      await withOrgScope(f.orgA, () =>
        agents.create(f.orgA, f.memberA.id, {
          definition: def({
            name: "Narrow",
            disabledSkills: [
              { kind: "skill", skillId: a },
              { kind: "skill", skillId: b },
            ],
          }),
          visibility: "private",
        }),
      )
    ).agent.id;
    // `beta` is an org skill this agent shared: it always has it, so it is not counted as off
    await db.updateTable("skills").set({ origin_agent_id: narrow }).where("id", "=", b).execute();
    const { items: rows } = await asPlatform("Test a super-admin agent operation", () =>
      admin.list({ orgId: f.orgA, ...P1 }),
    );
    const off = Object.fromEntries(rows.map((r) => [r.name, r.skillsOff]));
    expect(off).toMatchObject({ Narrow: 1, "Support bot": 0 });
    expect(
      (await asPlatform("Test a super-admin agent operation", () => admin.get(narrow))).skillsOff,
    ).toBe(1);
  });

  it("detail has instructions and quick action labels only", async () => {
    const d = await asPlatform("Test a super-admin agent operation", () => admin.get(f.agentA));
    expect(d.definition.instructions).toBe("Answer support tickets politely.");
    expect(d.profile).toEqual({
      description: "Helps customers",
      quickActions: [{ label: "Triage" }],
    });
    expect(d).toMatchObject({
      id: f.agentA,
      orgId: f.orgA,
      orgName: "Org A",
      name: "Support bot",
      ownerName: f.memberA.displayName,
      memberIds: null,
      versions: 1,
    });
    expect(d.createdAt).toBeInstanceOf(Date);
    expect(JSON.stringify(d)).not.toContain("full detail");
  });

  it("detail names the skills and connectors it has, never their bodies or auth", async () => {
    const by = f.ownerA.id;
    const live = await seedSkill(f.orgA, by, "triage");
    const gone = await seedSkill(f.orgA, by, "old-style");
    const off = await seedSkill(f.orgA, by, "turned-off");
    const github = await seedConnector(f.orgA, by, "GitHub", ["issues", "prs"]);
    const jira = await seedConnector(f.orgA, by, "Jira", ["search"]);
    const notion = await seedConnector(f.orgA, by, "Notion", ["read"]);
    const empty = await seedConnector(f.orgA, by, "Empty", []);
    const removed = await seedConnector(f.orgA, by, "Removed", ["x"]);
    await seedConnector(f.orgB, f.ownerB.id, "Other org", ["y"]);
    const id = (
      await withOrgScope(f.orgA, () =>
        agents.create(f.orgA, f.memberA.id, {
          definition: def({
            name: "Skilled",
            disabledSkills: [{ kind: "skill", skillId: off }],
            disabledTools: [
              // one tool of two off: still listed
              { kind: "connector", connectorId: github, tools: ["prs"] },
              // every tool off by name, or as a unit: not listed
              { kind: "connector", connectorId: jira, tools: ["search"] },
              { kind: "connector", connectorId: notion, tools: "all" },
            ],
          }),
          visibility: "private",
        }),
      )
    ).agent.id;
    const own = await seedSkill(f.orgA, f.memberA.id, "my-notes", id);
    await db.updateTable("skills").set({ deleted_at: sql`now()` }).where("id", "=", gone).execute();
    await db
      .updateTable("connectors")
      .set({ deleted_at: sql`now()`, status: "disabled" })
      .where("id", "=", removed)
      .execute();
    await db
      .updateTable("connectors")
      .set({ status: "disabled" })
      .where("id", "=", empty)
      .execute();
    const d = await asPlatform("Test a super-admin agent operation", () => admin.get(id));
    expect(d.skills).toEqual([
      { id: own, name: "my-notes", scope: "agent" },
      { id: live, name: "triage", scope: "org" },
    ]);
    // the org's skills it turns off, counted (skills default-on spec §11)
    expect(d.skillsOff).toBe(1);
    expect(d.connectors).toEqual([
      { id: empty, name: "Empty", slug: "empty", status: "disabled", setup: "ready", icon: null },
      { id: github, name: "GitHub", slug: "github", status: "active", setup: "ready", icon: null },
    ]);
    expect(JSON.stringify(d.connectors)).not.toContain("auth");
  });

  it("detail gives each connector its setup state and its icon on the admin routes", async () => {
    const by = f.ownerA.id;
    // an org credential that is not stored: needs_config, like the org's connector routes say
    const wiki = await seedConnector(f.orgA, by, "Wiki", ["read"], {
      type: "bearer",
      ownership: "org",
    });
    const plain = await seedConnector(f.orgA, by, "Plain", ["read"]);
    const id = (
      await withOrgScope(f.orgA, () =>
        agents.create(f.orgA, f.memberA.id, {
          definition: def({ name: "Connected" }),
          visibility: "org",
        }),
      )
    ).agent.id;
    const icons = k.app.get(PluginIcons);
    const spy = vi
      .spyOn(icons, "ofTemplatesOrItems")
      .mockImplementation(async (refs) =>
        refs.map((_, i) => (i === 0 ? "/api/v1/admin/icon-of-plain" : null)),
      );
    try {
      const d = await asPlatform("Test a super-admin agent operation", () => admin.get(id));
      expect(d.connectors).toEqual([
        {
          id: plain,
          name: "Plain",
          slug: "plain",
          status: "active",
          setup: "ready",
          icon: "/api/v1/admin/icon-of-plain",
        },
        {
          id: wiki,
          name: "Wiki",
          slug: "wiki",
          status: "active",
          setup: "needs_config",
          icon: null,
        },
      ]);
      // resolved for the super admin, from each connector's template and plugin, in list order
      expect(spy).toHaveBeenCalledWith(
        [
          { templateId: null, itemId: null },
          { templateId: null, itemId: null },
        ],
        { kind: "admin" },
      );
    } finally {
      spy.mockRestore();
    }
  });

  it("get of a deleted agent is agent.not_found", async () => {
    expect(
      await codeOf(asPlatform("Test a super-admin agent operation", () => admin.get(f.deleted))),
    ).toBe("agent.not_found");
    expect(
      await codeOf(
        asPlatform("Test a super-admin agent operation", () => admin.get(f.inDeletedOrg)),
      ),
    ).toBe("agent.not_found");
    expect(
      await codeOf(
        asPlatform("Test a super-admin agent operation", () =>
          admin.get("00000000-0000-0000-0000-000000000000"),
        ),
      ),
    ).toBe("agent.not_found");
  });
});

describe("AgentsService platform paths", () => {
  it("reassignOwnerAsPlatform works for an account outside the org", async () => {
    const superAdmin = await account();
    await db
      .updateTable("agents")
      .set({ needs_reassignment: true })
      .where("id", "=", f.agentA)
      .execute();
    const view = await asPlatform("Test a super-admin agent operation", () =>
      agents.reassignOwnerAsPlatform(f.agentA, f.ownerA.id, {
        accountId: superAdmin.id,
      }),
    );
    expect(view.ownerAccountId).toBe(f.ownerA.id);
    const row = await db
      .selectFrom("agents")
      .select(["owner_account_id", "needs_reassignment"])
      .where("id", "=", f.agentA)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ owner_account_id: f.ownerA.id, needs_reassignment: false });
    const ev = await db
      .selectFrom("audit_events")
      .select(["actor_account_id", "org_id", "detail"])
      .where("action", "=", "agent.owner_changed")
      .where("target", "=", f.agentA)
      .executeTakeFirstOrThrow();
    expect(ev.actor_account_id).toBe(superAdmin.id);
    expect(ev.org_id).toBe(f.orgA);
    expect(ev.detail).toMatchObject({
      from: f.memberA.id,
      to: f.ownerA.id,
      neededReassignment: true,
      via: "platform",
    });
  });

  it("reassignOwnerAsPlatform rejects a member of another org and an anonymous guest", async () => {
    const superAdmin = await account();
    expect(
      await codeOf(
        asPlatform("Test a super-admin agent operation", () =>
          agents.reassignOwnerAsPlatform(f.agentA, f.memberB.id, { accountId: superAdmin.id }),
        ),
      ),
    ).toBe("member.not_found");
    const guest = await anonymousGuestsFor(raw).ensure(f.orgA);
    expect(
      await codeOf(
        asPlatform("Test a super-admin agent operation", () =>
          agents.reassignOwnerAsPlatform(f.agentA, guest, { accountId: superAdmin.id }),
        ),
      ),
    ).toBe("member.anonymous_guest");
    const row = await db
      .selectFrom("agents")
      .select("owner_account_id")
      .where("id", "=", f.agentA)
      .executeTakeFirstOrThrow();
    expect(row.owner_account_id).toBe(f.memberA.id);
    expect(
      await codeOf(
        asPlatform("Test a super-admin agent operation", () =>
          agents.reassignOwnerAsPlatform(f.deleted, f.ownerA.id, { accountId: superAdmin.id }),
        ),
      ),
    ).toBe("agent.not_found");
    expect(
      await codeOf(
        asPlatform("Test a super-admin agent operation", () =>
          agents.reassignOwnerAsPlatform(f.inDeletedOrg, f.ownerA.id, { accountId: superAdmin.id }),
        ),
      ),
    ).toBe("agent.not_found");
  });

  it("softDeleteAsPlatform deletes and audits via platform", async () => {
    const superAdmin = await account();
    await asPlatform("Test a super-admin agent operation", () =>
      agents.softDeleteAsPlatform(f.agentB, { accountId: superAdmin.id }),
    );
    const row = await db
      .selectFrom("agents")
      .select("deleted_at")
      .where("id", "=", f.agentB)
      .executeTakeFirstOrThrow();
    expect(row.deleted_at).toBeInstanceOf(Date);
    const ev = await db
      .selectFrom("audit_events")
      .select(["actor_account_id", "org_id", "detail"])
      .where("action", "=", "agent.deleted")
      .where("target", "=", f.agentB)
      .executeTakeFirstOrThrow();
    expect(ev.actor_account_id).toBe(superAdmin.id);
    expect(ev.org_id).toBe(f.orgB);
    expect((ev.detail as { via?: string }).via).toBe("platform");
    expect(
      await codeOf(
        asPlatform("Test a super-admin agent operation", () =>
          agents.softDeleteAsPlatform(f.agentB, { accountId: superAdmin.id }),
        ),
      ),
    ).toBe("agent.not_found");
    expect(
      await codeOf(
        asPlatform("Test a super-admin agent operation", () =>
          agents.softDeleteAsPlatform(f.inDeletedOrg, { accountId: superAdmin.id }),
        ),
      ),
    ).toBe("agent.not_found");
  });
});
