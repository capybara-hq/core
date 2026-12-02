import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";

const expansion = "0212_org_security_policy.sql";
const contract = "0213_contract_org_security_policy.sql";
let pg: Awaited<ReturnType<typeof startTestPostgres>>;
let raw: ReturnType<typeof createDb>;
let dir: string;

beforeAll(async () => {
  pg = await startTestPostgres();
  raw = createDb(pg.url, 2);
  dir = mkdtempSync(join(tmpdir(), "cap-security-contract-"));
  for (const name of readdirSync(KERNEL_MIGRATIONS_DIR)) {
    if (name.endsWith(".sql") && name < expansion) {
      copyFileSync(join(KERNEL_MIGRATIONS_DIR, name), join(dir, name));
    }
  }
  await migrate(pg.url, { schema: "capybara", dir });
});

afterAll(async () => {
  await raw?.destroy();
  await pg?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function apply(file: string) {
  copyFileSync(join(KERNEL_MIGRATIONS_DIR, file), join(dir, file));
  return migrate(pg.url, { schema: "capybara", dir });
}

it("contracts a populated expansion without changing either new policy table", async () => {
  const settings = {
    locale: "zh",
    projectReach: "paths",
    automations: { unattendedAsk: "wait", maxRunsPerHour: 3, eventSourcesOff: ["foo"] },
  };
  const oldSettings = {
    ...settings,
    sandboxToolPolicy: "ask",
    automations: { ...settings.automations, forbiddenTools: ["Bash", "git:push:acme/old"] },
  };
  await sql`INSERT INTO capybara.orgs (id, slug, name, settings) VALUES
    ('one', 'one', 'One', ${JSON.stringify(oldSettings)}::jsonb),
    ('two', 'two', 'Two', '{"locale":"en","sandboxToolPolicy":null}'),
    ('three', 'three', 'Three', '{"locale":"zh"}')`.execute(raw);
  await sql`INSERT INTO capybara.org_tool_switches (org_id, plugin, tool, enabled)
    VALUES ('one', 'probe', 'hidden', false)`.execute(raw);
  await sql`INSERT INTO capybara.connectors (id, org_id, slug, name, connector, status, template_tool_policies)
    VALUES ('docs', 'one', 'docs', 'Docs', 'mcp', 'active', '{"templated":"deny","untouched":"allow"}')`.execute(
    raw,
  );
  await sql`INSERT INTO capybara.connector_tools
    (connector_id, name, spec, spec_hash, status, default_policy, policy_source)
    VALUES ('docs', 'templated', '{}', 'one', 'enabled', 'allow', 'admin'),
      ('docs', 'readonly', '{"annotations":{"readOnlyHint":true}}', 'two', 'enabled', 'deny', 'admin'),
      ('docs', 'changed', '{}', 'three', 'disabled', 'deny', 'admin'),
      ('docs', 'untouched', '{}', 'four', 'pending_review', 'allow', 'template'),
      ('docs', 'derived', '{}', 'five', 'enabled', 'ask', 'derived')`.execute(raw);

  await apply(expansion);
  const db = kernelDb(raw);
  // A declaration may have moved since expansion. Use the last baseline alongside new rules.
  await sql`UPDATE capybara.connector_tools SET declaration_policy = 'allow'
    WHERE connector_id = 'docs' AND name = 'changed'`.execute(raw);
  await db.deleteFrom("org_tool_policies").where("tool_key", "=", "Bash").execute();
  await db.deleteFrom("org_git_push_denials").where("target", "=", "acme/old").execute();
  await db
    .insertInto("org_git_push_denials")
    .values({ org_id: "two", target: "acme/new" })
    .execute();
  const toolRules = () =>
    db.selectFrom("org_tool_policies").selectAll().orderBy(["org_id", "tool_key"]).execute();
  const gitRules = () =>
    db.selectFrom("org_git_push_denials").selectAll().orderBy(["org_id", "target"]).execute();
  const before = { toolRules: await toolRules(), gitRules: await gitRules() };
  expect(before.toolRules).toContainEqual(
    expect.objectContaining({ tool_key: "plugin__probe__hidden" }),
  );
  expect(before.gitRules).toContainEqual(
    expect.objectContaining({ org_id: "two", target: "acme/new" }),
  );

  await apply(contract);

  const orgs = await db.selectFrom("orgs").select(["id", "settings"]).orderBy("id").execute();
  expect(orgs).toEqual([
    { id: "one", settings },
    { id: "three", settings: { locale: "zh" } },
    { id: "two", settings: { locale: "en" } },
  ]);
  expect(await toolRules()).toEqual(before.toolRules);
  expect(await gitRules()).toEqual(before.gitRules);
  const objects = await sql`
    SELECT to_regclass('capybara.org_tool_switches') AS switches,
      (SELECT count(*)::int FROM pg_trigger WHERE tgname LIKE 'org_security_legacy_%') AS triggers,
      (SELECT count(*)::int FROM pg_proc
        WHERE pronamespace = 'capybara'::regnamespace AND proname IN (
          'fence_legacy_org_security_settings', 'fence_legacy_org_tool_switches',
          'fence_legacy_connector_tool_policy'
        )) AS functions`.execute(raw);
  expect(objects.rows).toEqual([{ switches: null, triggers: 0, functions: 0 }]);
  const baselines = await sql`
    SELECT name, status, default_policy, policy_source, declaration_policy
    FROM capybara.connector_tools WHERE connector_id = 'docs' ORDER BY name`.execute(raw);
  expect(baselines.rows).toEqual([
    {
      name: "changed",
      status: "disabled",
      default_policy: "allow",
      policy_source: "derived",
      declaration_policy: null,
    },
    {
      name: "derived",
      status: "enabled",
      default_policy: "ask",
      policy_source: "derived",
      declaration_policy: null,
    },
    {
      name: "readonly",
      status: "enabled",
      default_policy: "allow",
      policy_source: "derived",
      declaration_policy: null,
    },
    {
      name: "templated",
      status: "enabled",
      default_policy: "deny",
      policy_source: "template",
      declaration_policy: null,
    },
    {
      name: "untouched",
      status: "pending_review",
      default_policy: "allow",
      policy_source: "template",
      declaration_policy: null,
    },
  ]);
  await expect(
    sql`UPDATE capybara.connector_tools SET policy_source = 'admin'
    WHERE connector_id = 'docs' AND name = 'derived'`.execute(raw),
  ).rejects.toThrow("connector_tools_policy_source_check");
});
