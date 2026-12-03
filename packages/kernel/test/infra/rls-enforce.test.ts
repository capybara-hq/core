import { randomUUID } from "node:crypto";
import {
  prepareRlsTestDb,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
} from "@capybara-hq/testing";
import { type Kysely, sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { KernelConfigSchema } from "../../src/config/schema.js";
import { EventLog } from "../../src/conversations/event-log.js";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { createDb } from "../../src/db/pool.js";
import { EvalReplaySeeder } from "../../src/evals/run-replay.js";
import { AccountsService } from "../../src/identity/accounts.js";
import { ApiTokenService } from "../../src/identity/api-tokens.js";
import { audit } from "../../src/identity/audit.js";
import { IdentityBinding } from "../../src/identity/binding.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import {
  asPlatform,
  withOrgScope,
  withUnscopedQueryCheck,
} from "../../src/infra/database/org-scope.js";
import { rlsEnforceProblem } from "../../src/infra/database/rls-role.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { createLogger } from "../../src/log.js";
import { accountsFor } from "../helpers/identity.js";
import { PW, type Req, session, startKernel, type TestKernel } from "../helpers/runs.js";

// Probe the shipped policies before and after enabling and forcing them. The application and
// mode-comparison pools use the restricted runtime login. The fixture pool seeds as an admin.

let pgc: TestContainer;
/** The database URL for the non-owner runtime login. */
let url: string;
let rd: TestContainer;
let k: TestKernel;
// biome-ignore lint/suspicious/noExplicitAny: raw pools carry no schema types
let raw: Kysely<any>;
// biome-ignore lint/suspicious/noExplicitAny: raw pools carry no schema types
const pools: Kysely<any>[] = [];
const ORG_A = "rls-org-a";
const ORG_B = "rls-org-b";
let alice: string;
let bob: string;
let root: Req;
let aliceReq: Req;
/** What the shipped migration left, read before the setup enabled RLS. */
let shipped: { table: string; enabled: boolean; forced: boolean; policies: number }[];
let problemBefore: string | undefined;
let darkEnforcedRows: number;

// biome-ignore lint/suspicious/noExplicitAny: raw pools carry no schema types
function pool(rls: "off" | "scoped" | "enforce", max = 2): Kysely<any> {
  const p = createDb(url, max, () => {}, { rls });
  pools.push(p);
  return p;
}

const orgsOf = (rows: { org_id: string | null }[]) =>
  [...new Set(rows.map((r) => r.org_id))].sort();

// biome-ignore lint/suspicious/noExplicitAny: raw pools carry no schema types
const members = (db: Kysely<any>) =>
  db.withSchema("capybara").selectFrom("memberships").select("org_id").execute();

const membersWithoutScope = (db: Parameters<typeof members>[0]) =>
  withUnscopedQueryCheck(undefined, () => members(db));

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  raw = createDb(pgc.url, 2);
  const config = KernelConfigSchema.parse({
    db: { url: pgc.url, poolMax: 5 },
    redis: { url: rd.url },
    masterKey: Buffer.alloc(32, 7).toString("base64"),
    marketplaces: { official: { enabled: false } },
    http: { port: 0, publicUrl: "https://cap.example" },
  });
  const db = await prepareRlsTestDb(config.db, async (dark) => {
    url = dark.url;
    const accounts = accountsFor(kernelDb(raw));
    alice = (await accounts.createLocal({ login: "alice", password: PW, displayName: "Alice" })).id;
    bob = (await accounts.createLocal({ login: "bob", password: PW, displayName: "Bob" })).id;
    const rootId = (
      await accounts.createLocal({ login: "root", password: PW, displayName: "Root" })
    ).id;
    await sql`update capybara.accounts set is_super_admin = true where id = ${rootId}`.execute(raw);
    await sql`insert into capybara.orgs (id, slug, name) values
    (${ORG_A}, 'rls-a', 'A'), (${ORG_B}, 'rls-b', 'B')`.execute(raw);
    await sql`insert into capybara.memberships (org_id, account_id, role) values
    (${ORG_A}, ${alice}, 'owner'), (${ORG_B}, ${bob}, 'owner')`.execute(raw);
    await sql`insert into capybara.audit_events (org_id, action) values
    (${ORG_A}, 'rls.a'), (${ORG_B}, 'rls.b'), (null, 'rls.platform')`.execute(raw);
    await sql`insert into capybara.model_disabled (org_id, provider, model) values
    (${ORG_A}, 'p', 'a-only'), (${ORG_B}, 'p', 'b-only'), (null, 'p', 'platform-default')`.execute(
      raw,
    );
    await sql`insert into capybara.model_purpose_mappings (org_id, purpose, provider, model) values
    (null, 'title', 'p', 'platform-title')`.execute(raw);
    shipped = (
      await sql<{ table: string; enabled: boolean; forced: boolean; policies: number }>`
      select c.relname as table, c.relrowsecurity as enabled, c.relforcerowsecurity as forced,
        (select count(*)::int from pg_policy p where p.polrelid = c.oid) as policies
      from information_schema.columns col
      join pg_class c on c.relname = col.table_name
      join pg_namespace n on n.oid = c.relnamespace and n.nspname = col.table_schema
      where col.table_schema = 'capybara' and col.column_name = 'org_id' and c.relkind = 'r'
      order by 1`.execute(raw)
    ).rows;
    problemBefore = await rlsEnforceProblem(pool("off"));
    // While the policies are dark, an enforcing, unscoped runtime connection sees every row.
    darkEnforcedRows = (await membersWithoutScope(pool("enforce"))).length;
  });
  k = await startKernel({ ...config, db }, { logger: createLogger("error", { write: () => {} }) });
  root = await session(k, "root");
  aliceReq = await session(k, "alice");
});

afterAll(async () => {
  for (const p of pools) await p.destroy();
  await k?.close();
  await raw?.destroy();
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

it("reuses a prepared read across orgs without retaining the earlier scope", async () => {
  const enforce = pool("enforce", 1);
  await sql`set plan_cache_mode = force_generic_plan`.execute(enforce);
  const query = () =>
    sql<{ org_id: string }>`select org_id from capybara.memberships where org_id <> ${"unused"}
  `.execute(enforce);
  for (const org of [ORG_A, ORG_B, ORG_A, ORG_B, ORG_A, ORG_B, ORG_A, ORG_B]) {
    const { rows } = await withOrgScope(org, query);
    expect(orgsOf(rows)).toEqual([org]);
  }
  const names = await sql<{ uses: number }>`select generic_plans::int as uses
      from pg_prepared_statements where name like 'capybara_read_%'`.execute(enforce);
  expect(names.rows).toEqual([{ uses: 7 }]);
});

it("evaluates conversation and event policy settings once per statement", async () => {
  const enforce = pool("enforce");
  await withOrgScope(ORG_A, async () => {
    for (const query of [
      sql<{ "QUERY PLAN": string }>`explain (costs off) select id from capybara.conversations`,
      sql<{
        "QUERY PLAN": string;
      }>`explain (costs off) select seq from capybara.conversation_events`,
    ]) {
      const plan = (await query.execute(enforce)).rows.map((row) => row["QUERY PLAN"]).join("\n");
      expect(plan).toContain("InitPlan");
      expect(plan).not.toContain("rls_admits(");
    }
  });
});

describe("RLS policies, dark", () => {
  it("ship a policy for every kernel table with an org_id column, with RLS left disabled", async () => {
    expect(shipped.length).toBeGreaterThanOrEqual(59);
    // the two tables whose platform defaults every org reads add a SELECT-only policy
    const expected = (t: string) =>
      t === "model_purpose_mappings" || t === "model_disabled" ? 2 : 1;
    expect(shipped.filter((t) => t.policies !== expected(t.table))).toEqual([]);
    // phase 5 enables them in a migration of its own (maintainer decision 2026-11-24)
    expect(shipped.filter((t) => t.enabled || t.forced)).toEqual([]);
    expect(darkEnforcedRows).toBe(2);
    expect(problemBefore).toMatch(
      /^row level security is not enabled and forced on \d+ org-scoped/,
    );
    expect(await rlsEnforceProblem(pool("off"))).toBeUndefined();
  });

  it("are bypassed by a superuser, which the kernel reports when enforcing", async () => {
    const admin = createDb(pgc.url, 1);
    try {
      expect(await rlsEnforceProblem(admin)).toBe("the database role is a superuser");
      // even an enforcing, unscoped superuser connection sees every row
      await sql`select set_config('capybara.rls', 'enforce', false)`.execute(admin);
      const n = await sql<{
        n: number;
      }>`select count(*)::int as n from capybara.memberships`.execute(admin);
      expect(n.rows[0]?.n).toBe(2);
    } finally {
      await admin.destroy();
    }
  });

  it("admit every row while db.rls is off or scoped, and on connections that set nothing", async () => {
    expect(orgsOf(await members(raw))).toEqual([ORG_A, ORG_B]);
    expect(orgsOf(await members(pool("off")))).toEqual([ORG_A, ORG_B]);
    const scoped = pool("scoped");
    expect(orgsOf(await membersWithoutScope(scoped))).toEqual([ORG_A, ORG_B]);
    expect(orgsOf(await withOrgScope(ORG_A, () => members(scoped)))).toEqual([ORG_A, ORG_B]);
  });
});

describe("RLS policies, enforced", () => {
  it("denies unscoped reads after the connection's session settings are reset", async () => {
    const db = pool("enforce", 1);
    await sql`reset all`.execute(db);
    expect(await membersWithoutScope(db)).toEqual([]);
    expect(await db.transaction().execute(membersWithoutScope)).toEqual([]);
    await sql`select set_config('capybara.rls', 'off', false),
      set_config('capybara.scope', 'platform', false)`.execute(db);
    expect(await membersWithoutScope(db)).toEqual([]);
    expect(await db.transaction().execute(membersWithoutScope)).toEqual([]);
    expect(orgsOf(await withOrgScope(ORG_A, () => members(db)))).toEqual([ORG_A]);
  });

  it("an unscoped connection sees no org row (fail closed)", async () => {
    const db = pool("enforce");
    await withUnscopedQueryCheck(undefined, async () => {
      expect(await members(db)).toEqual([]);
      const audit = await db
        .withSchema("capybara")
        .selectFrom("audit_events")
        .select("org_id")
        .execute();
      expect(audit).toEqual([]);
    });
  });

  it("an org scope reads only its org's rows, and platform defaults where the table admits them", async () => {
    const db = pool("enforce");
    expect(orgsOf(await withOrgScope(ORG_A, () => members(db)))).toEqual([ORG_A]);
    const audit = await withOrgScope(ORG_A, () =>
      db.withSchema("capybara").selectFrom("audit_events").select("org_id").execute(),
    );
    // platform audit events are platform-only
    expect(orgsOf(audit)).toEqual([ORG_A]);
    const disabled = await withOrgScope(ORG_A, () =>
      db.withSchema("capybara").selectFrom("model_disabled").select(["org_id", "model"]).execute(),
    );
    // platform defaults (org_id null) are read by every org
    expect(disabled.map((d) => d.model).sort()).toEqual(["a-only", "platform-default"]);
  });

  it("an org scope cannot change, delete or write another org's rows", async () => {
    const db = pool("enforce");
    await withOrgScope(ORG_A, async () => {
      const upd = await db
        .withSchema("capybara")
        .updateTable("memberships")
        .set({ role: "guest" })
        .where("org_id", "=", ORG_B)
        .executeTakeFirst();
      expect(upd.numUpdatedRows).toBe(0n);
      const del = await db
        .withSchema("capybara")
        .deleteFrom("audit_events")
        .where("org_id", "=", ORG_B)
        .executeTakeFirst();
      expect(del.numDeletedRows).toBe(0n);
      await expect(
        db
          .withSchema("capybara")
          .insertInto("audit_events")
          .values({ org_id: ORG_B, action: "rls.cross" })
          .execute(),
      ).rejects.toThrow(/row-level security/);
      // moving an own row into another org fails the WITH CHECK too
      await expect(
        db
          .withSchema("capybara")
          .updateTable("audit_events")
          .set({ org_id: ORG_B })
          .where("action", "=", "rls.a")
          .execute(),
      ).rejects.toThrow(/row-level security/);
      // a platform default an org reads is still not its own: no delete, no update, no takeover
      const delDefault = await db
        .withSchema("capybara")
        .deleteFrom("model_disabled")
        .where("org_id", "is", null)
        .executeTakeFirst();
      expect(delDefault.numDeletedRows).toBe(0n);
      const takeOver = await db
        .withSchema("capybara")
        .updateTable("model_disabled")
        .set({ org_id: ORG_A })
        .where("model", "=", "platform-default")
        .executeTakeFirst();
      expect(takeOver.numUpdatedRows).toBe(0n);
      const delMapping = await db
        .withSchema("capybara")
        .deleteFrom("model_purpose_mappings")
        .where("org_id", "is", null)
        .executeTakeFirst();
      expect(delMapping.numDeletedRows).toBe(0n);
      // a platform default needs the platform scope to be written
      await expect(
        db
          .withSchema("capybara")
          .insertInto("model_disabled")
          .values({ org_id: null, provider: "p", model: "org-wrote-default" })
          .execute(),
      ).rejects.toThrow(/row-level security/);
    });
    const roles = await sql<{ role: string }>`select role from capybara.memberships
      where org_id = ${ORG_B}`.execute(raw);
    expect(roles.rows).toEqual([{ role: "owner" }]);
    const defaults = await sql<{ org_id: string | null }>`select org_id from capybara.model_disabled
      where model = 'platform-default'`.execute(raw);
    expect(defaults.rows).toEqual([{ org_id: null }]);
  });

  it("the platform scope reads and writes across orgs", async () => {
    const db = pool("enforce");
    await asPlatform("rls test", async () => {
      expect(orgsOf(await members(db))).toEqual([ORG_A, ORG_B]);
      await db
        .withSchema("capybara")
        .insertInto("model_disabled")
        .values({ org_id: null, provider: "p", model: "platform-wrote" })
        .execute();
    });
    const n = await sql<{ n: number }>`select count(*)::int as n from capybara.model_disabled
      where model = 'platform-wrote'`.execute(raw);
    expect(n.rows[0]?.n).toBe(1);
  });

  it("no scope leaks across one pooled connection: each checkout sees only its own", async () => {
    const db = pool("enforce", 1);
    for (let i = 0; i < 3; i++) {
      expect(orgsOf(await withOrgScope(ORG_A, () => members(db)))).toEqual([ORG_A]);
      expect(await membersWithoutScope(db)).toEqual([]);
      expect(orgsOf(await asPlatform("p", () => members(db)))).toEqual([ORG_A, ORG_B]);
      expect(await membersWithoutScope(db)).toEqual([]);
      expect(orgsOf(await withOrgScope(ORG_B, () => members(db)))).toEqual([ORG_B]);
    }
  });

  it("concurrent org scopes on a shared pool never see each other's rows", async () => {
    const db = pool("enforce", 3);
    const runs = Array.from({ length: 40 }, (_, i) => {
      const org = i % 2 === 0 ? ORG_A : ORG_B;
      return withOrgScope(org, async () => ({ org, seen: orgsOf(await members(db)) }));
    });
    for (const r of await Promise.all(runs)) expect(r.seen).toEqual([r.org]);
  });

  it("transactions carry their scope, and a nested scope applies to its queries only", async () => {
    const db = pool("enforce", 1);
    const host = new TransactionHost(db, createLogger("error"));
    const kdb = new KernelDb(db, host);
    const seen = await withOrgScope(ORG_A, () =>
      host.run(async () => {
        const own = orgsOf(await kdb.selectFrom("memberships").select("org_id").execute());
        const all = await asPlatform("deployment-wide existence check", async () =>
          orgsOf(await kdb.selectFrom("memberships").select("org_id").execute()),
        );
        const after = orgsOf(await kdb.selectFrom("memberships").select("org_id").execute());
        return { own, all, after };
      }),
    );
    expect(seen).toEqual({ own: [ORG_A], all: [ORG_A, ORG_B], after: [ORG_A] });
    expect(await membersWithoutScope(db)).toEqual([]);
  });
});

it("applies the caller scope to the owned startup transaction", async () => {
  const host = k.app.get(TransactionHost);
  const db = k.app.get(KernelDb);
  const options = {
    connectionString: url,
    rls: "enforce" as const,
    signal: new AbortController().signal,
    remainingMs: () => 30_000,
  };
  await asPlatform("Test the startup transaction", () =>
    host.runStartupActivation(async () => {
      const visible = async () => orgsOf(await members(db.db));
      expect(await visible()).toEqual([ORG_A, ORG_B]);
      expect(await withOrgScope(ORG_A, visible)).toEqual([ORG_A]);
      expect(await withOrgScope(ORG_B, visible)).toEqual([ORG_B]);
      expect(await visible()).toEqual([ORG_A, ORG_B]);
    }, options),
  );
});

describe("a kernel with db.rls enforce", () => {
  it("serves an org route from its org's rows", async () => {
    const res = await aliceReq({ method: "GET", url: `/api/v1/orgs/${ORG_A}/members` });
    expect(res.statusCode).toBe(200);
    const ids = (res.json() as { members: { accountId?: string; account?: { id: string } }[] })
      .members;
    expect(JSON.stringify(ids)).toContain(alice);
    expect(JSON.stringify(ids)).not.toContain(bob);
  });

  it("creates, lists and revokes an account's personal token", async () => {
    const created = await aliceReq({
      method: "POST",
      url: "/api/v1/me/tokens",
      payload: { name: "RLS personal token" },
    });
    expect([200, 201]).toContain(created.statusCode);
    const { record } = created.json<{ record: { id: string } }>();
    const list = await aliceReq({ method: "GET", url: "/api/v1/me/tokens" });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toMatchObject({ tokens: [{ id: record.id }] });
    const revoked = await aliceReq({ method: "DELETE", url: `/api/v1/me/tokens/${record.id}` });
    expect(revoked.statusCode).toBe(204);
  });

  it("refuses another org's route (no membership is visible there)", async () => {
    const res = await aliceReq({ method: "GET", url: `/api/v1/orgs/${ORG_B}/members` });
    expect(res.statusCode).toBe(404);
  });

  it("serves a super admin route across orgs through the platform scope", async () => {
    const platform = await root({ method: "GET", url: "/api/v1/admin/audit?limit=100" });
    expect(platform.statusCode).toBe(200);
    expect(JSON.stringify(platform.json())).toContain("rls.platform");
    // a super admin reads any org's events through the platform route
    for (const [org, action] of [
      [ORG_A, "rls.a"],
      [ORG_B, "rls.b"],
    ] as const) {
      const res = await root({ method: "GET", url: `/api/v1/admin/audit?orgId=${org}&limit=100` });
      expect(res.statusCode).toBe(200);
      expect(JSON.stringify(res.json())).toContain(action);
    }
  });
});

describe("identity operations under enforced RLS", () => {
  it("records account-wide audits from an org without allowing an audit for another org", async () => {
    const db = k.app.get(KernelDb).db;
    await withOrgScope(ORG_A, async () => {
      await audit(db, { action: "rls.account", actorAccountId: alice });
      await expect(audit(db, { action: "rls.wrong-org", orgId: ORG_B })).rejects.toThrow(
        /row-level security/,
      );
    });
    const row = await kernelDb(raw)
      .selectFrom("audit_events")
      .select("org_id")
      .where("action", "=", "rls.account")
      .executeTakeFirstOrThrow();
    expect(row.org_id).toBeNull();
  });

  it("shows an avatar only to a reader sharing a live org with its account", async () => {
    await sql`insert into capybara.identities (account_id, source, external_id, profile, linked_via)
      values (${bob}, 'test:avatar', 'bob', '{"avatarUrl":"https://img.example.com/bob"}', 'sso')`.execute(
      raw,
    );
    const url = `/api/v1/accounts/${bob}/avatar`;
    expect((await aliceReq({ method: "GET", url })).statusCode).toBe(404);
    await sql`insert into capybara.memberships (org_id, account_id, role)
      values (${ORG_A}, ${bob}, 'member')`.execute(raw);
    try {
      const res = await aliceReq({ method: "GET", url });
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toBe("https://img.example.com/bob");
    } finally {
      await sql`delete from capybara.memberships where org_id = ${ORG_A} and account_id = ${bob}`.execute(
        raw,
      );
    }
  });

  it("checks a binding link against its stored connection's org", async () => {
    await sql`insert into capybara.agents (id, org_id, owner_account_id, visibility, current_version)
      values ('bind-agent', ${ORG_A}, ${alice}, 'org', 1)`.execute(raw);
    await sql`insert into capybara.channel_connections (id, org_id, plugin, name, agent_id, created_by)
      values ('bind-conn', ${ORG_A}, 'bind-test', 'Bind', 'bind-agent', ${alice})`.execute(raw);
    await sql`insert into capybara.extension_org_configs (org_id, plugin, enabled)
      values (${ORG_A}, 'bind-test', true), (${ORG_B}, 'bind-test', true)`.execute(raw);
    const binding = k.app.get(IdentityBinding);
    const url = await binding.createBindToken({
      connectionId: "bind-conn",
      identity: {
        source: "bind-test:t1",
        externalId: "person",
        tenantId: "t1",
        emailVerified: false,
        displayName: "Person",
      },
    });
    const token = new URL(url).pathname.slice("/bind/".length);
    await expect(withOrgScope(ORG_B, () => binding.peek(token))).resolves.toMatchObject({
      connectionId: "bind-conn",
    });
    await sql`update capybara.extension_org_configs set enabled = false where org_id = ${ORG_A} and plugin = 'bind-test'`.execute(
      raw,
    );
    await expect(withOrgScope(ORG_B, () => binding.peek(token))).rejects.toMatchObject({
      code: "bind.invalid",
    });
  });

  it("a password change revokes only that account's personal tokens", async () => {
    const accounts = k.app.get(AccountsService);
    const subject = await accounts.createLocal({
      login: "password-test",
      password: PW,
      displayName: "Password",
    });
    const tokens = k.app.get(ApiTokenService);
    const own = await tokens.createPersonal(subject.id, { name: "own" });
    const other = await tokens.createPersonal(bob, { name: "other" });
    const req = await session(k, "password-test");
    const changed = await req({
      method: "PUT",
      url: "/api/v1/me/password",
      payload: { currentPassword: PW, newPassword: "replacement password" },
    });
    expect(changed.statusCode, changed.body).toBe(204);
    expect(await tokens.authenticate(own.token)).toBeNull();
    expect((await tokens.authenticate(other.token))?.id).toBe(other.record.id);
  });

  it("disabling an account resets consent across its orgs and revokes its personal tokens", async () => {
    const accounts = k.app.get(AccountsService);
    const subject = await accounts.createLocal({
      login: "disabled-test",
      password: PW,
      displayName: "Disabled",
    });
    const admin = await accounts.createLocal({
      login: "status-admin",
      password: PW,
      displayName: "Status admin",
      superAdmin: true,
    });
    for (const orgId of [ORG_A, ORG_B]) {
      const agentId = `access-agent-${orgId}`;
      await sql`insert into capybara.memberships (org_id, account_id, role)
        values (${orgId}, ${subject.id}, 'member')`.execute(raw);
      await sql`insert into capybara.agents (id, org_id, owner_account_id, visibility, current_version)
        values (${agentId}, ${orgId}, ${subject.id}, 'org', 1)`.execute(raw);
      await sql`insert into capybara.conversations (id, org_id, account_id, agent_id, permission_profile)
        values (${`access-${orgId}`}, ${orgId}, ${subject.id}, ${agentId}, 'full-access')`.execute(
        raw,
      );
    }
    const tokens = k.app.get(ApiTokenService);
    const { token } = await tokens.createPersonal(subject.id, { name: "own" });
    await withOrgScope(ORG_A, () =>
      accounts.updateAccount(subject.id, { status: "disabled" }, admin.id),
    );
    const rows = await kernelDb(raw)
      .selectFrom("conversations")
      .select("permission_profile")
      .where("account_id", "=", subject.id)
      .execute();
    expect(rows.map((r) => r.permission_profile)).toEqual(["approve-for-me", "approve-for-me"]);
    expect(await tokens.authenticate(token)).toBeNull();
  });
});

describe("conversation_events ownership and enforced RLS", () => {
  it("isolates raw and query-builder reads, rejects cross-org writes, and populates org_id on append and replay seed", async () => {
    const agentA = `ev-agent-${ORG_A}`;
    const agentB = `ev-agent-${ORG_B}`;
    const convA = `ev-conv-${ORG_A}`;
    const convB = `ev-conv-${ORG_B}`;
    await sql`insert into capybara.agents (id, org_id, owner_account_id, visibility, current_version)
      values (${agentA}, ${ORG_A}, ${alice}, 'org', 1), (${agentB}, ${ORG_B}, ${bob}, 'org', 1)`.execute(
      raw,
    );
    await sql`insert into capybara.conversations (id, org_id, account_id, agent_id, last_seq)
      values (${convA}, ${ORG_A}, ${alice}, ${agentA}, 1), (${convB}, ${ORG_B}, ${bob}, ${agentB}, 1)`.execute(
      raw,
    );
    await sql`insert into capybara.conversation_events (conversation_id, seq, org_id, type, payload)
      values
        (${convA}, 1, ${ORG_A}, 'user_message', '{"content":[{"type":"text","text":"a1"}]}'::jsonb),
        (${convB}, 1, ${ORG_B}, 'user_message', '{"content":[{"type":"text","text":"b1"}]}'::jsonb)`.execute(
      raw,
    );

    const db = pool("enforce");
    const qbRead = () =>
      db
        .withSchema("capybara")
        .selectFrom("conversation_events")
        .select(["conversation_id", "seq", "org_id"])
        .where("conversation_id", "in", [convA, convB])
        .orderBy("conversation_id")
        .orderBy("seq")
        .execute();
    const rawRead = () =>
      sql<{ conversation_id: string; seq: string; org_id: string }>`
        select conversation_id, seq, org_id
        from capybara.conversation_events
        where conversation_id in (${convA}, ${convB})
        order by conversation_id, seq`.execute(db);

    // Unscoped connection fails closed on both query-builder and raw SQL reads.
    await withUnscopedQueryCheck(undefined, async () => {
      expect(await qbRead()).toEqual([]);
      expect((await rawRead()).rows).toEqual([]);
    });

    // Org scope sees only rows owned by that org.
    expect(await withOrgScope(ORG_A, qbRead)).toEqual([
      { conversation_id: convA, seq: "1", org_id: ORG_A },
    ]);
    expect((await withOrgScope(ORG_A, rawRead)).rows).toEqual([
      { conversation_id: convA, seq: "1", org_id: ORG_A },
    ]);
    expect(await withOrgScope(ORG_B, qbRead)).toEqual([
      { conversation_id: convB, seq: "1", org_id: ORG_B },
    ]);

    // Platform scope sees rows from both orgs.
    expect((await asPlatform("event ownership rls check", rawRead)).rows).toEqual([
      { conversation_id: convA, seq: "1", org_id: ORG_A },
      { conversation_id: convB, seq: "1", org_id: ORG_B },
    ]);

    // Cross-org writes are rejected by RLS (wrong org) and by FK (wrong owner).
    await withOrgScope(ORG_A, async () => {
      await expect(
        db
          .withSchema("capybara")
          .insertInto("conversation_events")
          .values({
            conversation_id: convB,
            seq: 2,
            org_id: ORG_B,
            type: "user_message",
            payload: JSON.stringify({ content: [{ type: "text", text: "cross-rls" }] }),
          })
          .execute(),
      ).rejects.toThrow(/row-level security/);
      await expect(
        db
          .withSchema("capybara")
          .insertInto("conversation_events")
          .values({
            conversation_id: convB,
            seq: 2,
            org_id: ORG_A,
            type: "user_message",
            payload: JSON.stringify({ content: [{ type: "text", text: "wrong-owner-fk" }] }),
          })
          .execute(),
      ).rejects.toMatchObject({
        code: "23503",
        constraint: "conversation_events_conversation_org_fkey",
      });
    });

    // App EventLog.append writes the persisted conversation org_id under org scope.
    const eventLog = k.app.get(EventLog);
    const [appended] = await withOrgScope(ORG_A, () =>
      eventLog.append(convA, [
        {
          type: "user_message",
          payload: { content: [{ type: "text", text: "via-event-log" }], authorAccountId: alice },
        },
      ]),
    );
    expect(appended?.seq).toBe(2);
    const storedAppended = await sql<{ org_id: string }>`
      select org_id from capybara.conversation_events
      where conversation_id = ${convA} and seq = 2`.execute(raw);
    expect(storedAppended.rows).toEqual([{ org_id: ORG_A }]);

    // Full-run replay seeding writes org_id on seeded events and appended run_started.
    const evalSetId = randomUUID();
    const evalRunId = randomUUID();
    const replayConvId = randomUUID();
    const replayRunId = randomUUID();
    await sql`insert into capybara.eval_sets (id, org_id, agent_id, name, created_by)
      values (${evalSetId}, ${ORG_A}, ${agentA}, 'RLS Replay Set', ${alice})`.execute(raw);
    await sql`insert into capybara.eval_runs
      (id, org_id, set_id, mode, candidate, status, token_cap, cases_total, estimate, created_by)
      values (${evalRunId}, ${ORG_A}, ${evalSetId}, 'run', '{}'::jsonb, 'running', 10000, 1, '{}'::jsonb, ${alice})`.execute(
      raw,
    );
    const seeder = k.app.get(EvalReplaySeeder);
    await withOrgScope(ORG_A, () =>
      seeder.seed({
        evalRunId,
        orgId: ORG_A,
        agentId: agentA,
        source: "web",
        accountId: alice,
        conversationId: replayConvId,
        runId: replayRunId,
        runStartedSeq: 2,
        consumed: 0,
        seeds: [
          {
            seq: 1,
            type: "user_message",
            runId: null,
            payload: { content: [{ type: "text", text: "seed" }], authorAccountId: alice },
            createdAt: new Date().toISOString(),
          },
        ],
        trigger: 1,
        agentVersion: 1,
        model: { provider: "fake", model: "fake-1" },
        catalog: undefined,
        runContext: undefined,
        pluginContexts: [],
        projectRoot: undefined,
      }),
    );
    const replayRows = await sql<{ seq: string; type: string; org_id: string }>`
      select seq, type, org_id from capybara.conversation_events
      where conversation_id = ${replayConvId}
      order by seq`.execute(raw);
    expect(replayRows.rows).toEqual([
      { seq: "1", type: "user_message", org_id: ORG_A },
      { seq: "2", type: "run_started", org_id: ORG_A },
    ]);
  });
});
