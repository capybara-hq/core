import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import {
  readOrgGitPushDenials,
  readOrgToolPolicies,
  readOrgToolPolicy,
  writeOrgGitPushDenial,
  writeOrgToolPolicy,
} from "../../src/tools/org-tool-policies.js";

const file = "0212_org_security_policy.sql";
const moved = "security policy moved; retry after the upgrade";
let pg: Awaited<ReturnType<typeof startTestPostgres>>;
let db: ReturnType<typeof createDb>;
let earlier: string;

beforeAll(async () => {
  pg = await startTestPostgres();
  db = createDb(pg.url, 2);
  earlier = mkdtempSync(join(tmpdir(), "cap-security-migration-"));
  for (const name of readdirSync(KERNEL_MIGRATIONS_DIR)) {
    if (name.endsWith(".sql") && name < file) {
      copyFileSync(join(KERNEL_MIGRATIONS_DIR, name), join(earlier, name));
    }
  }
  await migrate(pg.url, { schema: "capybara", dir: earlier });
});

afterAll(async () => {
  await db?.destroy();
  await pg?.stop();
  if (earlier) rmSync(earlier, { recursive: true, force: true });
});

function apply() {
  const source = readFileSync(join(KERNEL_MIGRATIONS_DIR, file), "utf8");
  return db.transaction().execute(async (trx) => {
    await sql.raw(`SET LOCAL search_path TO capybara, public; ${source}`).execute(trx);
  });
}

async function insertOrg(id: string, settings: Record<string, unknown>) {
  await sql`INSERT INTO capybara.orgs (id, slug, name, settings)
    VALUES (${id}, ${id}, ${id}, ${JSON.stringify(settings)}::jsonb)`.execute(db);
}

it("validates, copies and fences legacy policy in one transaction", async () => {
  const org = "security-org";
  const tenant = "other-org";
  const actor = "actor-one";
  await sql`INSERT INTO capybara.accounts (id, display_name) VALUES (${actor}, 'Policy actor')`.execute(
    db,
  );

  const keys = [
    null,
    "",
    "d".repeat(201),
    "𐀀".repeat(101),
    "a".repeat(200),
    "𐀀".repeat(100),
    "Bash",
    "Platform:org-security.get",
    "mcp__legacy__managed",
    "plugin__dormant__hidden",
    " \tGIT:PUSH\n",
    "\u00a0GIT:PUSH: ACME/APP.GIT \t",
    "git:push:acme/app",
    "git:push:ACME/KI.git",
    "git:push:acme/..",
    ...Array.from({ length: 505 }, (_, i) => `Absent${i}`),
  ];
  const legacySettings = {
    sandboxToolPolicy: null,
    automations: { forbiddenTools: keys, unattendedAsk: "wait", maxRunsPerHour: 3 },
    outsideSandbox: "off",
    toolSearch: "off",
  };
  await insertOrg(org, legacySettings);
  await insertOrg(tenant, { sandboxToolPolicy: "allow", automations: {} });
  await insertOrg("bad-list", {
    automations: { forbiddenTools: { secret_input: "keep private" } },
  });
  await insertOrg("bad-group", { automations: null });
  await insertOrg("bad-empty", { automations: { forbiddenTools: null } });
  await insertOrg("other-sandbox", { sandboxToolPolicy: { unknown: true } });
  await insertOrg("explicit-ask", {
    sandboxToolPolicy: "ask",
    automations: { forbiddenTools: [] },
  });

  await sql`INSERT INTO capybara.org_tool_switches (org_id, plugin, tool, enabled, updated_by)
    VALUES (${org}, 'dormant', 'hidden', false, ${actor}), (${org}, 'dormant', 'on', true, ${actor})`.execute(
    db,
  );
  await sql`INSERT INTO capybara.connectors (id, org_id, slug, name, connector, status, template_tool_policies)
    VALUES ('legacy-id', ${org}, 'legacy', 'Legacy connector', 'mcp', 'disabled', '{"managed":"deny"}')`.execute(
    db,
  );
  await sql`INSERT INTO capybara.connector_tools
    (connector_id, name, spec, spec_hash, status, default_policy, policy_source)
    VALUES ('legacy-id', 'managed', '{"annotations":{"readOnlyHint":true}}', 'm', 'disabled', 'ask', 'admin'),
      ('legacy-id', 'dangerous', '{}', 'd', 'enabled', 'allow', 'admin'),
      ('legacy-id', 'blocked', '{"annotations":{"readOnlyHint":true}}', 'b', 'pending_review', 'deny', 'admin'),
      ('legacy-id', 'derived', '{}', 'd', 'enabled', 'ask', 'derived'),
      ('legacy-id', 'template', '{}', 't', 'enabled', 'allow', 'template')`.execute(db);

  await expect(apply()).rejects.toThrow(
    /^Cannot migrate unreadable organization tool policy for org IDs: bad-empty, bad-group, bad-list$/,
  );
  const rolledBack = await sql<{ policies: string | null }>`
    SELECT to_regclass('capybara.org_tool_policies') AS policies`.execute(db);
  expect(rolledBack.rows[0]?.policies).toBeNull();
  const old = await sql<{ settings: object }>`
    SELECT settings FROM capybara.orgs WHERE id = ${org}`.execute(db);
  expect(old.rows[0]?.settings).toEqual(legacySettings);
  await sql`UPDATE capybara.orgs SET settings = '{}'::jsonb WHERE id LIKE 'bad-%'`.execute(db);
  await apply();

  const scoped = kernelDb(db);
  const policy = Object.fromEntries(
    (await readOrgToolPolicies(scoped, org)).map((row) => [row.toolKey, row]),
  );
  expect(policy.Bash).toMatchObject({ policy: "ask", unattendedPolicy: "deny" });
  for (const key of ["Write", "Edit", "Deliver"]) {
    expect(policy[key]).toMatchObject({ policy: "ask", unattendedPolicy: "allow" });
  }
  for (const key of [
    "Platform:org-security.get",
    "Absent504",
    "git:push:acme/..",
    "a".repeat(200),
    "𐀀".repeat(100),
  ]) {
    expect(policy[key]).toMatchObject({ policy: "allow", unattendedPolicy: "deny" });
  }
  expect(policy["d".repeat(201)]).toBeUndefined();
  expect(policy["𐀀".repeat(101)]).toBeUndefined();
  expect(policy.plugin__dormant__hidden).toMatchObject({
    policy: "deny",
    unattendedPolicy: "deny",
  });
  expect(policy.plugin__dormant__on).toBeUndefined();
  expect(policy.mcp__legacy__managed).toMatchObject({ policy: "ask", unattendedPolicy: "deny" });
  expect(policy.mcp__legacy__blocked).toMatchObject({ policy: "deny", unattendedPolicy: "allow" });
  expect(policy.mcp__legacy__dangerous).toBeUndefined();
  expect(policy.mcp__legacy__template).toBeUndefined();
  expect(policy.mcp__legacy__derived).toBeUndefined();
  expect(await readOrgToolPolicies(scoped, tenant)).toEqual([]);
  expect(await readOrgToolPolicies(scoped, "other-sandbox")).toHaveLength(4);
  expect(await readOrgToolPolicies(scoped, "explicit-ask")).toHaveLength(4);
  expect(await readOrgGitPushDenials(scoped, org)).toEqual(["*", "acme/app", "acme/ki"]);
  expect(await readOrgGitPushDenials(scoped, tenant)).toEqual([]);

  const rows = await scoped
    .selectFrom("connector_tools")
    .select(["name", "status", "default_policy", "declaration_policy", "policy_source"])
    .where("connector_id", "=", "legacy-id")
    .orderBy("name")
    .execute();
  expect(rows).toEqual([
    {
      name: "blocked",
      status: "pending_review",
      default_policy: "deny",
      declaration_policy: "allow",
      policy_source: "admin",
    },
    {
      name: "dangerous",
      status: "enabled",
      default_policy: "allow",
      declaration_policy: "ask",
      policy_source: "admin",
    },
    {
      name: "derived",
      status: "enabled",
      default_policy: "ask",
      declaration_policy: null,
      policy_source: "derived",
    },
    {
      name: "managed",
      status: "disabled",
      default_policy: "ask",
      declaration_policy: "deny",
      policy_source: "admin",
    },
    {
      name: "template",
      status: "enabled",
      default_policy: "allow",
      declaration_policy: null,
      policy_source: "template",
    },
  ]);
  const unchanged = await sql<{ settings: object }>`
    SELECT settings FROM capybara.orgs WHERE id = ${org}`.execute(db);
  expect(unchanged.rows[0]?.settings).toEqual(legacySettings);

  await expect(
    sql`UPDATE capybara.orgs
    SET settings = jsonb_set(settings, '{sandboxToolPolicy}', '"allow"') WHERE id = ${org}`.execute(
      db,
    ),
  ).rejects.toThrow(moved);
  await expect(
    sql`UPDATE capybara.orgs
    SET settings = jsonb_set(settings, '{automations,forbiddenTools}', '[]') WHERE id = ${org}`.execute(
      db,
    ),
  ).rejects.toThrow(moved);
  await expect(
    sql`UPDATE capybara.orgs
    SET settings = jsonb_set(settings, '{automations}', '{"unattendedAsk":"fail"}') WHERE id = ${org}`.execute(
      db,
    ),
  ).rejects.toThrow(moved);
  await expect(
    sql`UPDATE capybara.org_tool_switches SET enabled = true WHERE org_id = ${org}`.execute(db),
  ).rejects.toThrow(moved);
  await expect(
    sql`DELETE FROM capybara.org_tool_switches WHERE org_id = ${org}`.execute(db),
  ).rejects.toThrow(moved);
  await expect(
    sql`INSERT INTO capybara.org_tool_switches (org_id, plugin, tool, enabled)
    VALUES (${org}, 'dormant', 'other', false)`.execute(db),
  ).rejects.toThrow(moved);
  await expect(
    sql`UPDATE capybara.connector_tools SET default_policy = 'allow', policy_source = 'admin'
    WHERE connector_id = 'legacy-id' AND name = 'managed'`.execute(db),
  ).rejects.toThrow(moved);
  await expect(
    sql`UPDATE capybara.connector_tools SET policy_source = 'derived'
    WHERE connector_id = 'legacy-id' AND name = 'managed'`.execute(db),
  ).rejects.toThrow(moved);
  await sql`UPDATE capybara.connector_tools SET status = 'enabled'
    WHERE connector_id = 'legacy-id' AND name = 'managed'`.execute(db);
  await sql`UPDATE capybara.connector_tools SET default_policy = 'ask'
    WHERE connector_id = 'legacy-id' AND name = 'template'`.execute(db);
  await sql`UPDATE capybara.orgs SET settings = jsonb_set(settings, '{automations,maxRunsPerHour}', '4')
    WHERE id = ${org}`.execute(db);
  // An old replica serializes its parsed policy along with an unrelated setting. The malformed
  // sandbox value reads as ask and the former list reader kept the first 500 valid strings.
  const oldReadProjection = keys
    .filter((key): key is string => typeof key === "string" && key.length >= 1 && key.length <= 200)
    .slice(0, 500);
  expect(oldReadProjection).toHaveLength(500);
  const projected = {
    ...legacySettings,
    locale: "zh",
    sandboxToolPolicy: "ask",
    automations: {
      ...legacySettings.automations,
      forbiddenTools: oldReadProjection,
    },
  };
  await sql`UPDATE capybara.orgs SET settings = ${JSON.stringify(projected)}::jsonb
    WHERE id = ${org}`.execute(db);
  const afterOldWrite = await sql<{ settings: object }>`
    SELECT settings FROM capybara.orgs WHERE id = ${org}`.execute(db);
  expect(afterOldWrite.rows[0]?.settings).toEqual({ ...legacySettings, locale: "zh" });
  await expect(
    sql`UPDATE capybara.orgs SET settings = ${JSON.stringify(projected)}::jsonb
      WHERE id = ${org}`.execute(db),
  ).rejects.toThrow(moved);
  const changedProjection = {
    ...projected,
    locale: "en",
    automations: {
      ...projected.automations,
      forbiddenTools: oldReadProjection.slice(1),
    },
  };
  await expect(
    sql`UPDATE capybara.orgs SET settings = ${JSON.stringify(changedProjection)}::jsonb
      WHERE id = ${org}`.execute(db),
  ).rejects.toThrow(moved);
  const widenedSandbox = { ...projected, locale: "en", sandboxToolPolicy: "allow" };
  await expect(
    sql`UPDATE capybara.orgs SET settings = ${JSON.stringify(widenedSandbox)}::jsonb
      WHERE id = ${org}`.execute(db),
  ).rejects.toThrow(moved);

  await sql`UPDATE capybara.orgs SET settings = '{"sandboxToolPolicy":"allow","automations":{"forbiddenTools":[]},"locale":"zh"}'
    WHERE id = 'bad-empty'`.execute(db);
  const neutral = await sql<{ settings: object }>`
    SELECT settings FROM capybara.orgs WHERE id = 'bad-empty'`.execute(db);
  expect(neutral.rows[0]?.settings).toEqual({ automations: {}, locale: "zh" });
  expect(await readOrgToolPolicy(scoped, org, "Bash")).toMatchObject({ policy: "ask" });
  expect(await readOrgToolPolicy(scoped, org, "Bash", "Bash", true)).toEqual({
    policy: "deny",
    revisions: [],
  });

  const ask = {
    toolKey: "Platform:org-security.get",
    policy: "ask",
    unattendedPolicy: "allow",
  } as const;
  const parentAsk = { ...ask, toolKey: "Platform" };
  await db.transaction().execute(async (trx) => {
    const t = kernelDb(trx);
    expect(await writeOrgToolPolicy(t, org, ask, actor)).toBe(true);
    expect(await writeOrgToolPolicy(t, org, parentAsk, actor)).toBe(true);
    expect(await writeOrgToolPolicy(t, tenant, { ...ask, policy: "deny" }, actor)).toBe(true);
    expect(await writeOrgGitPushDenial(t, org, "acme/app", false, actor)).toBe(true);
  });
  const approved = await readOrgToolPolicy(scoped, org, "Platform", ask.toolKey);
  expect(approved.policy).toBe("ask");
  expect(approved.revisions.map(({ toolKey }) => toolKey)).toEqual(["Platform", ask.toolKey]);
  expect(await readOrgToolPolicy(scoped, tenant, "Platform", ask.toolKey)).toEqual({
    policy: "deny",
    revisions: [],
  });
  await db.transaction().execute(async (trx) => {
    const t = kernelDb(trx);
    expect(await writeOrgToolPolicy(t, org, ask, actor)).toBe(false);
    expect(await writeOrgToolPolicy(t, org, { ...ask, toolKey: "AnotherTool" }, actor)).toBe(true);
  });
  expect(await readOrgToolPolicy(scoped, org, "Platform", ask.toolKey)).toEqual(approved);
  await db.transaction().execute(async (trx) => {
    const t = kernelDb(trx);
    expect(await writeOrgToolPolicy(t, org, { ...ask, policy: "allow" }, actor)).toBe(true);
    expect(await writeOrgToolPolicy(t, org, ask, actor)).toBe(true);
    expect(
      await writeOrgToolPolicy(
        t,
        org,
        { toolKey: "Bash", policy: "allow", unattendedPolicy: "allow" },
        actor,
      ),
    ).toBe(true);
  });
  const renewed = await readOrgToolPolicy(scoped, org, "Platform", ask.toolKey);
  expect(renewed.revisions[0]).toEqual(approved.revisions[0]);
  expect(renewed.revisions[1]).not.toEqual(approved.revisions[1]);

  await apply();
  expect(await readOrgToolPolicy(scoped, org, "Platform", ask.toolKey)).toEqual(renewed);
  expect(await readOrgToolPolicy(scoped, org, "Bash", "Bash", true)).toEqual({
    policy: "allow",
    revisions: [],
  });
  expect(await readOrgGitPushDenials(scoped, org)).toEqual(["*", "acme/ki"]);
  const retained = await sql<{ settings: object }>`
    SELECT settings FROM capybara.orgs WHERE id = ${org}`.execute(db);
  expect(retained.rows).toEqual(afterOldWrite.rows);

  await sql`DELETE FROM capybara.accounts WHERE id = ${actor}`.execute(db);
  const switches = await sql<{ enabled: boolean; updated_by: string | null }>`
    SELECT enabled, updated_by FROM capybara.org_tool_switches WHERE org_id = ${org}
    ORDER BY tool`.execute(db);
  expect(switches.rows).toEqual([
    { enabled: false, updated_by: null },
    { enabled: true, updated_by: null },
  ]);

  const dark = await sql<{ relname: string; relrowsecurity: boolean }>`
    SELECT relname, relrowsecurity FROM pg_class
    WHERE oid IN ('capybara.org_tool_policies'::regclass, 'capybara.org_git_push_denials'::regclass)
    ORDER BY relname`.execute(db);
  expect(dark.rows).toEqual([
    { relname: "org_git_push_denials", relrowsecurity: false },
    { relname: "org_tool_policies", relrowsecurity: false },
  ]);
  // Phase 5 enables these policies. Exercise that future mode under a non-owner role and roll back
  // the test role and table changes when its attempted cross-org insert is refused.
  await expect(
    db.transaction().execute(async (trx) => {
      await sql
        .raw(`
      SET LOCAL search_path TO capybara, public;
      CREATE ROLE security_scope_fixture;
      GRANT USAGE ON SCHEMA capybara TO security_scope_fixture;
      GRANT SELECT, INSERT ON org_tool_policies, org_git_push_denials TO security_scope_fixture;
      GRANT USAGE ON SEQUENCE org_tool_policy_row_revision_seq TO security_scope_fixture;
      ALTER TABLE org_tool_policies ENABLE ROW LEVEL SECURITY;
      ALTER TABLE org_git_push_denials ENABLE ROW LEVEL SECURITY;
      SET LOCAL ROLE security_scope_fixture;
      SET LOCAL capybara.rls = 'enforce';
      SET LOCAL capybara.scope = 'org';
      SET LOCAL capybara.org_id = 'security-org';`)
        .execute(trx);
      const t = kernelDb(trx);
      expect(await readOrgToolPolicies(t, org)).not.toHaveLength(0);
      expect(await readOrgToolPolicies(t, tenant)).toEqual([]);
      expect(await readOrgGitPushDenials(t, org)).toEqual(["*", "acme/ki"]);
      expect(await readOrgGitPushDenials(t, tenant)).toEqual([]);
      await sql`INSERT INTO capybara.org_git_push_denials (org_id, target)
      VALUES (${tenant}, '*')`.execute(trx);
    }),
  ).rejects.toThrow("row-level security policy");
});
