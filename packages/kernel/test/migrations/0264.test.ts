import { prepareRlsTestDb, startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, it } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";

let pg: Awaited<ReturnType<typeof startTestPostgres>>;
let db: ReturnType<typeof createDb>;
let runtime: ReturnType<typeof createDb>;

beforeAll(async () => {
  pg = await startTestPostgres();
  await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  db = createDb(pg.url, 2);
  await sql`
    INSERT INTO capybara.orgs (id, slug, name) VALUES ('one', 'one', 'One'), ('two', 'two', 'Two');
    INSERT INTO capybara.accounts (id, display_name) VALUES ('alice', 'Alice'), ('bob', 'Bob');
    INSERT INTO capybara.devices (id, org_id, owner_kind, owner_account_id)
    VALUES ('dev-a', 'one', 'personal', 'alice'), ('dev-b', 'two', 'personal', 'bob'),
      ('dev-c', 'one', 'personal', 'alice');
    INSERT INTO capybara.conversations (id, org_id, account_id, kind, external)
    VALUES ('conv-a', 'one', 'alice', 'external', '{}'), ('conv-b', 'two', 'bob', 'external', '{}');
    INSERT INTO capybara.agents (id, org_id, visibility, owner_account_id, current_version)
    VALUES ('agent-a', 'one', 'org', 'alice', 1);
    INSERT INTO capybara.automations (id, org_id, account_id, agent_id, name, prompt, trigger, mode)
    VALUES ('task-a', 'one', 'alice', 'agent-a', 'Task', 'Prompt', '{"kind":"event"}', 'new');
  `.execute(db);
  const config = await prepareRlsTestDb(
    KernelConfigSchema.shape.db.parse({ url: pg.url, rls: "enforce" }),
  );
  runtime = createDb(config.url, 1);
});

afterAll(async () => {
  await runtime?.destroy();
  await db?.destroy();
  await pg?.stop();
});

const tables = ["account_signing_keys", "device_delegations", "device_signed_ops"];

it("forces RLS on all three signed approval tables", async () => {
  const { rows } = await sql`
    SELECT c.relname AS "table", c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
      EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'org_scope') AS policy
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'capybara' AND c.relname IN (${sql.join(tables)})
    ORDER BY 1
  `.execute(db);
  expect(rows).toEqual(
    tables.map((table) => ({ table, enabled: true, forced: true, policy: true })),
  );
});

it("requires a delegation to name exactly one of conversation and task", async () => {
  const insert = (id: string, conversationId: string | null, taskId: string | null) =>
    sql`
    INSERT INTO capybara.device_delegations
      (id, org_id, device_id, account_id, conversation_id, task_id, statement, signature, expires_at)
    VALUES (${id}, 'one', 'dev-a', 'alice', ${conversationId}, ${taskId}, '{}', '{}', now() + interval '1 day')
  `.execute(db);
  await expect(insert("no-target", null, null)).rejects.toMatchObject({ code: "23514" });
  await expect(insert("both-targets", "conv-a", "task-a")).rejects.toMatchObject({ code: "23514" });
  await insert("conversation-target", "conv-a", null);
  await insert("task-target", null, "task-a");
  await expect(insert("second-conversation", "conv-a", null)).rejects.toMatchObject({
    code: "23505",
  });
  await expect(insert("second-task", null, "task-a")).rejects.toMatchObject({ code: "23505" });
  await sql`UPDATE capybara.device_delegations SET revoked_at=now() WHERE id='task-target'`.execute(
    db,
  );
  await insert("second-task", null, "task-a");
});

it("hides each org's signed approval rows from the other org", async () => {
  await sql`
    INSERT INTO capybara.account_signing_keys
      (key_id, org_id, account_id, kind, alg, public_key_spki, client_name)
    VALUES ('key-b', 'two', 'bob', 'app', -7, 'spki', 'Client');
    INSERT INTO capybara.device_delegations
      (id, org_id, device_id, account_id, conversation_id, statement, signature, expires_at)
    VALUES ('delegation-b', 'two', 'dev-b', 'bob', 'conv-b', '{}', '{}', now() + interval '1 day');
    INSERT INTO capybara.device_signed_ops (org_id, device_id, seq, kind, payload)
    VALUES ('two', 'dev-b', 1, 'record', '{}');
  `.execute(db);

  for (const orgId of ["one", "two"]) {
    await runtime.transaction().execute(async (tx) => {
      await sql`SELECT set_config('capybara.rls', 'enforce', true),
        set_config('capybara.scope', 'org', true), set_config('capybara.org_id', ${orgId}, true)
      `.execute(tx);
      for (const table of tables) {
        const { rows } = await sql`
          SELECT org_id FROM ${sql.id("capybara", table)} WHERE org_id = 'two'
        `.execute(tx);
        expect(rows).toEqual(orgId === "two" ? [{ org_id: "two" }] : []);
      }
    });
  }
});

it("cascades delegations and signed operations when a device is deleted", async () => {
  await sql`
    INSERT INTO capybara.device_delegations
      (id, org_id, device_id, account_id, task_id, statement, signature, expires_at)
    VALUES ('delegation-c', 'one', 'dev-c', 'alice', 'task-a', '{}', '{}', now() + interval '1 day');
    INSERT INTO capybara.device_signed_ops (org_id, device_id, seq, kind, payload)
    VALUES ('one', 'dev-c', 1, 'revocations', '{}');
    DELETE FROM capybara.devices WHERE id = 'dev-c';
  `.execute(db);
  for (const table of ["device_delegations", "device_signed_ops"]) {
    const { rows } = await sql`
      SELECT FROM ${sql.id("capybara", table)} WHERE device_id = 'dev-c'
    `.execute(db);
    expect(rows).toEqual([]);
  }
});

it("refuses signed approval writes into another org", async () => {
  const writes = [
    sql`INSERT INTO capybara.account_signing_keys
      (key_id, org_id, account_id, kind, alg, public_key_spki, client_name)
      VALUES ('foreign-key', 'two', 'bob', 'app', -7, 'spki', 'Client')`,
    sql`INSERT INTO capybara.device_delegations
      (id, org_id, device_id, account_id, conversation_id, statement, signature, expires_at)
      VALUES ('foreign-delegation', 'two', 'dev-b', 'bob', 'conv-b', '{}', '{}', now() + interval '1 day')`,
    sql`INSERT INTO capybara.device_signed_ops (org_id, device_id, seq, kind, payload)
      VALUES ('two', 'dev-b', 50, 'record', '{}')`,
  ];
  for (const write of writes) {
    await expect(
      runtime.transaction().execute(async (tx) => {
        await sql`SELECT set_config('capybara.rls', 'enforce', true),
          set_config('capybara.scope', 'org', true), set_config('capybara.org_id', 'one', true)
        `.execute(tx);
        await write.execute(tx);
      }),
    ).rejects.toMatchObject({ code: "42501" });
  }
});

it("allocates distinct increasing sequences concurrently and keeps the high water after pruning", async () => {
  const insert = () =>
    db.transaction().execute(async (tx) => {
      const {
        rows: [allocated],
      } = await sql<{ signed_ops_last_seq: string }>`
      UPDATE capybara.devices SET signed_ops_last_seq = signed_ops_last_seq + 1
      WHERE org_id = 'one' AND id = 'dev-a' RETURNING signed_ops_last_seq
    `.execute(tx);
      const {
        rows: [op],
      } = await sql<{ seq: string }>`
      INSERT INTO capybara.device_signed_ops (org_id, device_id, seq, kind, payload, acked_at)
      VALUES ('one', 'dev-a', ${allocated?.signed_ops_last_seq}, 'record', '{}', now()) RETURNING seq
    `.execute(tx);
      return op?.seq;
    });
  const allocated = await Promise.allSettled([insert(), insert()]);
  expect(allocated).toEqual(
    expect.arrayContaining([
      { status: "fulfilled", value: "1" },
      { status: "fulfilled", value: "2" },
    ]),
  );
  await sql`DELETE FROM capybara.device_signed_ops
    WHERE device_id = 'dev-a' AND acked_at IS NOT NULL`.execute(db);
  expect(await insert()).toBe("3");
});

it("requires WebAuthn credentials and allows only one live key per org and credential", async () => {
  const insert = (keyId: string, orgId: string, kind: string, credentialId: string | null) =>
    sql`
    INSERT INTO capybara.account_signing_keys
      (key_id, org_id, account_id, kind, alg, public_key_spki, client_name, credential_id)
    VALUES (${keyId}, ${orgId}, 'alice', ${kind}, -7, 'spki', 'Client', ${credentialId})
  `.execute(db);
  await expect(insert("missing-credential", "one", "webauthn", null)).rejects.toMatchObject({
    code: "23514",
  });
  await expect(insert("app-credential", "one", "app", "credential")).rejects.toMatchObject({
    code: "23514",
  });
  await insert("first-credential", "one", "webauthn", "credential");
  await expect(
    insert("duplicate-credential", "one", "webauthn", "credential"),
  ).rejects.toMatchObject({ code: "23505" });
  await insert("other-org-credential", "two", "webauthn", "credential");
  await sql`UPDATE capybara.account_signing_keys SET revoked_at = now() WHERE key_id = 'first-credential'`.execute(
    db,
  );
  await insert("replacement-credential", "one", "webauthn", "credential");
});

it("enforces delegation expiry and tenant-safe target cascades", async () => {
  const insert = (
    id: string,
    conversationId: string | null,
    taskId: string | null,
    expiresAt: string,
  ) =>
    sql`
    INSERT INTO capybara.device_delegations
      (id, org_id, device_id, account_id, conversation_id, task_id, statement, signature, created_at, expires_at)
    VALUES (${id}, 'one', 'dev-a', 'alice', ${conversationId}, ${taskId}, '{}', '{}', now(), now() + ${expiresAt}::interval)
  `.execute(db);
  await expect(insert("expired", "conv-a", null, "0 seconds")).rejects.toMatchObject({
    code: "23514",
  });
  await expect(insert("foreign-conversation", "conv-b", null, "1 day")).rejects.toMatchObject({
    code: "23503",
  });
  await expect(insert("missing-task", null, "missing-task", "1 day")).rejects.toMatchObject({
    code: "23503",
  });

  await sql`
    INSERT INTO capybara.conversations (id, org_id, account_id, kind, external)
    VALUES ('cascade-conv', 'one', 'alice', 'external', '{}');
    INSERT INTO capybara.automations (id, org_id, account_id, agent_id, name, prompt, trigger, mode)
    VALUES ('cascade-task', 'one', 'alice', 'agent-a', 'Task', 'Prompt', '{"kind":"event"}', 'new');
  `.execute(db);
  await insert("cascade-conv", "cascade-conv", null, "1 day");
  await insert("cascade-task", null, "cascade-task", "1 day");
  await sql`DELETE FROM capybara.conversations WHERE id = 'cascade-conv';
    DELETE FROM capybara.automations WHERE id = 'cascade-task'`.execute(db);
  expect(
    (
      await sql`SELECT id FROM capybara.device_delegations
    WHERE id IN ('cascade-conv', 'cascade-task')`.execute(db)
    ).rows,
  ).toEqual([]);
});

it("rejects signing data over the storage byte limits", async () => {
  const key = (name: string, spki: string) =>
    sql`
    INSERT INTO capybara.account_signing_keys (org_id, account_id, kind, alg, public_key_spki, client_name)
    VALUES ('one', 'alice', 'app', -7, ${spki}, ${name}) RETURNING key_id
  `.execute(db);
  const { rows } = await key("é".repeat(100), "k".repeat(4096));
  expect(rows).toEqual([{ key_id: expect.stringMatching(/^[0-9a-f-]{36}$/) }]);
  await expect(key("é".repeat(101), "spki")).rejects.toMatchObject({ code: "23514" });
  await expect(key("Client", "k".repeat(4097))).rejects.toMatchObject({ code: "23514" });

  const delegation = (statement: string, signature: string) =>
    sql`
    INSERT INTO capybara.device_delegations
      (id, org_id, device_id, account_id, conversation_id, statement, signature, expires_at)
    VALUES ('large-delegation', 'one', 'dev-a', 'alice', 'conv-a', ${statement}::jsonb,
      ${signature}::jsonb, now() + interval '1 day')
  `.execute(db);
  await expect(delegation(JSON.stringify("s".repeat(16383)), "{}")).rejects.toMatchObject({
    code: "23514",
  });
  await expect(delegation("{}", JSON.stringify("s".repeat(2047)))).rejects.toMatchObject({
    code: "23514",
  });
  await expect(
    sql`
    INSERT INTO capybara.device_signed_ops (org_id, device_id, seq, kind, payload)
    VALUES ('one', 'dev-a', 99, 'record', ${JSON.stringify("s".repeat(16383))}::jsonb)
  `.execute(db),
  ).rejects.toMatchObject({ code: "23514" });
  await expect(
    sql`
    INSERT INTO capybara.device_projects (device_id, name, path, signature)
    VALUES ('dev-a', 'notes', '/notes', ${JSON.stringify("s".repeat(20479))}::jsonb)
  `.execute(db),
  ).rejects.toMatchObject({ code: "23514" });
});
