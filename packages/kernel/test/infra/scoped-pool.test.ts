import { startTestPostgres, type TestContainer } from "@capybara-hq/testing";
import { CompiledQuery, Kysely, sql } from "kysely";
import pg from "pg";
import Cursor from "pg-cursor";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb } from "../../src/db/pool.js";
import { KernelDb } from "../../src/infra/database/kernel-db.js";
import {
  asPlatform,
  withOrgScope,
  withUnscopedQueryCheck,
} from "../../src/infra/database/org-scope.js";
import {
  type KernelQueryDiagnostic,
  kernelQueryDiagnostics,
  traceKernelQueries,
} from "../../src/infra/database/query-trace.js";
import { ScopedPostgresDialect } from "../../src/infra/database/scoped-dialect.js";
import { TransactionHost } from "../../src/infra/database/transaction-host.js";
import { createLogger } from "../../src/log.js";

// The scoped pool (RLS spec §5.2, phase 2): what each connection carries, with no policies.

let pgc: TestContainer;
// biome-ignore lint/suspicious/noExplicitAny: the pools have no schema types
const pools: Kysely<any>[] = [];

function pgPool(max = 1): pg.Pool {
  const p = new pg.Pool({ connectionString: pgc.url, max });
  // pg.Pool.end resolves before idle clients finish TCP close, so DROP DATABASE ... WITH (FORCE)
  // in afterAll can deliver 57P01 to an ending client; attach listeners as createDb does.
  p.on("error", () => {});
  p.on("connect", (client) => client.on("error", () => {}));
  return p;
}

// biome-ignore lint/suspicious/noExplicitAny: the pools have no schema types
function pool(rls: "off" | "scoped" | "enforce", max = 1): Kysely<any> {
  const p = createDb(pgc.url, max, () => {}, { rls });
  pools.push(p);
  return p;
}

interface Settings {
  org: string | null;
  scope: string | null;
  rls: string | null;
}

// biome-ignore lint/suspicious/noExplicitAny: the pools have no schema types
async function settings(db: Kysely<any> | KernelDb): Promise<Settings> {
  // biome-ignore lint/suspicious/noExplicitAny: the pools have no schema types
  if (db instanceof KernelDb) return settings(db.db as unknown as Kysely<any>);
  const r = await sql.raw<Settings>(readSettings).execute(db);
  return r.rows[0] as Settings;
}

const none = (rls: string): Settings => ({ org: "", scope: "", rls });
const readSettings = `select current_setting('capybara.org_id', true) as org,
  current_setting('capybara.scope', true) as scope,
  current_setting('capybara.rls', true) as rls`;

beforeAll(async () => {
  pgc = await startTestPostgres();
  const setup = createDb(pgc.url, 1);
  await sql`create schema if not exists capybara`.execute(setup);
  await sql`create table if not exists capybara.scoped_probe (id text primary key, org_id text)`.execute(
    setup,
  );
  await sql`create table if not exists capybara.unscoped_probe (id text primary key)`.execute(
    setup,
  );
  await setup.destroy();
});

afterAll(async () => {
  for (const p of pools) await p.destroy();
  await pgc?.stop();
});

describe("db.rls off", () => {
  it("sends nothing: the connection carries no setting, whatever the scope", async () => {
    const db = pool("off");
    const s = await withOrgScope("org-a", () => settings(db));
    expect(s.scope ?? "").toBe("");
    expect(s.org ?? "").toBe("");
    expect(s.rls ?? "").toBe("");
  });

  it("reuses the plan of a recurring read, bounded like a scoped pool's (#2316)", async () => {
    const db = pool("off", 1);
    const read = (n: number) =>
      sql<{ n: number }>`select ${n}::int as n where ${n}::int > 0`.execute(db);
    for (const n of [1, 2, 3]) expect((await read(n)).rows).toEqual([{ n }]);
    const prepared = await sql<{ name: string; statement: string }>`
      select name, statement from pg_prepared_statements`.execute(db);
    // prepared on its second sighting; the session carries no prepared scope statement
    expect(prepared.rows).toEqual([
      { name: "capybara_read_0", statement: expect.stringContaining("as n where") },
    ]);
    // still nothing in the session settings
    const s = await settings(db);
    expect(s.rls ?? "").toBe("");
  });

  it("discards a session whose prepared read was deallocated (#2316)", async () => {
    const db = pool("off", 1);
    const read = () => sql<{ n: number }>`select ${1}::int as n`.execute(db);
    const pid = async () =>
      (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(db)).rows[0]?.pid;
    await read();
    await read();
    const before = await pid();
    await sql`deallocate all`.execute(db);
    await expect(read()).rejects.toMatchObject({ code: "26000" });
    expect(await pid()).not.toBe(before);
    // a fresh session prepares the read again on its own sightings
    await read();
    expect((await read()).rows).toEqual([{ n: 1 }]);
  });

  it("discards a session whose prepared read's result type changed under it (#2316)", async () => {
    const db = pool("off", 1);
    // an extension's own migration changes a column under a live session
    await sql`create table capybara.retyped_probe (id int primary key, v int)`.execute(db);
    await sql`insert into capybara.retyped_probe values (1, 7)`.execute(db);
    const read = () =>
      sql<{ v: unknown }>`select v from capybara.retyped_probe where id = ${1}`.execute(db);
    const pid = async () =>
      (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(db)).rows[0]?.pid;
    await read();
    await read();
    const before = await pid();
    await sql`alter table capybara.retyped_probe alter column v type text`.execute(db);
    await expect(read()).rejects.toMatchObject({ code: "0A000" });
    expect(await pid()).not.toBe(before);
    expect((await read()).rows).toEqual([{ v: "7" }]);
    expect((await read()).rows).toEqual([{ v: "7" }]);
  });
});

describe("db.rls scoped", () => {
  it("puts the caller's scope on every pool query, empty values when unscoped", async () => {
    const db = pool("scoped");
    expect(await settings(db)).toEqual(none("off"));
    expect(await withOrgScope("org-a", () => settings(db))).toEqual({
      org: "org-a",
      scope: "org",
      rls: "off",
    });
    expect(await asPlatform("test", () => settings(db))).toEqual({
      org: "",
      scope: "platform",
      rls: "off",
    });
  });

  it("traces a traced call's pool checkout as a wait, naming the session it opened (#2308)", async () => {
    const db = pool("enforce", 1);
    const read = () => sql<{ n: number }>`select ${1}::int as n`.execute(db);
    const events: KernelQueryDiagnostic[] = [];
    const sink = (event: unknown) => events.push(event as KernelQueryDiagnostic);
    kernelQueryDiagnostics.subscribe(sink);
    try {
      // untraced: nothing, even with a subscriber
      await read();
      expect(events.filter((event) => event.wait !== undefined)).toEqual([]);
    } finally {
      kernelQueryDiagnostics.unsubscribe(sink);
    }
    const fresh = pool("enforce", 1);
    const again = () => sql<{ n: number }>`select ${1}::int as n`.execute(fresh);
    kernelQueryDiagnostics.subscribe(sink);
    try {
      await traceKernelQueries("call-acquire", async () => {
        await again();
        await again();
      });
    } finally {
      kernelQueryDiagnostics.unsubscribe(sink);
    }
    const waits = events.filter((event) => event.wait !== undefined);
    // the first checkout opened the pool's session; the second reused it
    expect(waits.map(({ callId, wait, ok, newSession }) => [callId, wait, ok, newSession])).toEqual(
      [
        ["call-acquire", "acquire", true, true],
        ["call-acquire", "acquire", true, false],
      ],
    );
    for (const wait of waits) expect(wait.endedAt).toBeGreaterThanOrEqual(wait.startedAt);
  });

  it("enforce sends capybara.rls = enforce", async () => {
    const db = pool("enforce");
    expect(await withOrgScope("org-b", () => settings(db))).toEqual({
      org: "org-b",
      scope: "org",
      rls: "enforce",
    });
  });

  it("a physical connection retains enforcement but no scope between transactions", async () => {
    const reserved: Settings[] = [];
    const db = new Kysely({
      dialect: new ScopedPostgresDialect(
        {
          pool: pgPool(1),
          onReserveConnection: async (connection) => {
            const { rows } = await connection.executeQuery<Settings>(
              CompiledQuery.raw(readSettings),
            );
            if (rows[0]) reserved.push(rows[0]);
          },
        },
        "enforce",
      ),
    });
    pools.push(db);

    expect(await asPlatform("fixture", () => settings(db))).toEqual({
      org: "",
      scope: "platform",
      rls: "enforce",
    });
    const org = "org-'with-\\";
    expect(await withOrgScope(org, () => db.transaction().execute((trx) => settings(trx)))).toEqual(
      { org, scope: "org", rls: "enforce" },
    );
    expect(await settings(db)).toEqual(none("enforce"));
    expect(reserved).toEqual([none("enforce"), none("enforce"), none("enforce")]);
  });

  it("clears the scope after a standalone cursor closes early", async () => {
    const reserved: Settings[] = [];
    const db = new Kysely({
      dialect: new ScopedPostgresDialect(
        {
          pool: pgPool(1),
          cursor: Cursor,
          onReserveConnection: async (connection) => {
            const { rows } = await connection.executeQuery<Settings>(
              CompiledQuery.raw(readSettings),
            );
            if (rows[0]) reserved.push(rows[0]);
          },
        },
        "enforce",
        true,
      ),
    });
    pools.push(db);
    const seen: Settings[] = [];
    await withOrgScope("org-a", async () => {
      const source = sql.raw<Settings>(`(${readSettings} from generate_series(1, 3))`);
      for await (const row of db.selectFrom(source.as("scope_probe")).selectAll().stream(1)) {
        seen.push(row);
        break;
      }
    });
    expect(seen).toEqual([{ org: "org-a", scope: "org", rls: "enforce" }]);
    expect(await settings(db)).toEqual(none("enforce"));
    expect(reserved).toEqual([none("enforce"), none("enforce")]);
  });

  it("a failed standalone scoped statement ends its transaction before pool reuse", async () => {
    const db = pool("enforce", 1);
    await expect(withOrgScope("org-a", () => sql`select 1 / 0`.execute(db))).rejects.toThrow(
      "division by zero",
    );
    expect(await withOrgScope("org-b", () => settings(db))).toEqual({
      org: "org-b",
      scope: "org",
      rls: "enforce",
    });
    expect(await settings(db)).toEqual(none("enforce"));
  });

  it("discards a session whose prepared scope statement was deallocated", async () => {
    const db = pool("enforce", 1);
    const pid = async () =>
      (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(db)).rows[0]?.pid;
    const before = await pid();
    await sql`deallocate all`.execute(db);
    const insert = () =>
      sql`insert into capybara.unscoped_probe (id) values ('failed-scope')`.execute(db);
    await expect(withOrgScope("org-a", insert)).rejects.toMatchObject({ code: "26000" });
    const result =
      await sql`select id from capybara.unscoped_probe where id = 'failed-scope'`.execute(db);
    expect(result.rows).toEqual([]);
    expect(await pid()).not.toBe(before);
    expect(await withOrgScope("org-b", () => settings(db))).toEqual({
      org: "org-b",
      scope: "org",
      rls: "enforce",
    });
    expect(await settings(db)).toEqual(none("enforce"));
  });

  it("never leaks a scope into the next user of a pooled connection", async () => {
    // one connection: every query below reuses the same backend
    const db = pool("scoped", 1);
    const pid = async () =>
      (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(db)).rows[0]?.pid;
    const first = await withOrgScope("org-a", pid);
    expect(await settings(db)).toEqual(none("off"));
    expect(await pid()).toBe(first);
    await asPlatform("test", () => settings(db));
    expect(await withOrgScope("org-c", () => settings(db))).toMatchObject({ org: "org-c" });
    expect(await settings(db)).toEqual(none("off"));
  });

  it("sets the scope transaction-local right after BEGIN, and it ends with the transaction", async () => {
    const db = pool("scoped", 1);
    const host = new TransactionHost(db, createLogger("error"));
    const k = new KernelDb(db, host);
    // The earlier standalone transaction must have reset its scope.
    await withOrgScope("org-x", () => settings(k));
    const inside = await withOrgScope("org-a", () => host.run(() => settings(k)));
    expect(inside).toEqual({ org: "org-a", scope: "org", rls: "off" });
    // The next query uses the session defaults.
    expect(await settings(k)).toEqual(none("off"));
  });

  it("a rolled-back transaction leaves no scope behind", async () => {
    const db = pool("scoped", 1);
    const host = new TransactionHost(db, createLogger("error"));
    const k = new KernelDb(db, host);
    await expect(
      withOrgScope("org-a", () =>
        host.run(async () => {
          await settings(k);
          throw new Error("boom");
        }),
      ),
    ).rejects.toThrow("boom");
    expect(await settings(k)).toEqual(none("off"));
  });

  it("a scope entered inside a transaction applies to its queries, then the outer one resumes", async () => {
    const db = pool("scoped", 1);
    const host = new TransactionHost(db, createLogger("error"));
    const k = new KernelDb(db, host);
    const seen = await withOrgScope("org-a", () =>
      host.run(async () => {
        const before = await settings(k);
        const platform = await asPlatform("deployment-wide check", () => settings(k));
        const other = await withOrgScope("org-b", () => settings(k));
        const after = await settings(k);
        return { before, platform, other, after };
      }),
    );
    expect(seen.before.org).toBe("org-a");
    expect(seen.platform.scope).toBe("platform");
    expect(seen.other.org).toBe("org-b");
    expect(seen.after).toEqual({ org: "org-a", scope: "org", rls: "off" });
  });

  it("concurrent queries of one transaction in different scopes each see their own", async () => {
    const db = pool("scoped", 1);
    const host = new TransactionHost(db, createLogger("error"));
    const k = new KernelDb(db, host);
    const results = await withOrgScope("org-a", () =>
      host.run(() =>
        Promise.all([
          settings(k),
          asPlatform("p", () => settings(k)),
          settings(k),
          withOrgScope("org-b", () => settings(k)),
          settings(k),
        ]),
      ),
    );
    expect(results.map((r) => (r.scope === "platform" ? "platform" : r.org))).toEqual([
      "org-a",
      "platform",
      "org-a",
      "org-b",
      "org-a",
    ]);
  });

  it("a requires_new transaction carries its own caller's scope", async () => {
    const db = pool("scoped", 2);
    const host = new TransactionHost(db, createLogger("error"));
    const k = new KernelDb(db, host);
    const inner = await withOrgScope("org-a", () =>
      host.run(() =>
        asPlatform("own transaction", () =>
          host.run(() => settings(k), { propagation: "requires_new" }),
        ),
      ),
    );
    expect(inner.scope).toBe("platform");
  });

  it("a rollback to a savepoint undoes a scope set after it, and the next query sets it again", async () => {
    const db = pool("scoped", 1);
    const trx = await withOrgScope("org-a", () => db.startTransaction().execute());
    try {
      const sp = await trx.savepoint("s1").execute();
      expect((await asPlatform("p", () => settings(sp))).scope).toBe("platform");
      const back = await sp.rollbackToSavepoint("s1").execute();
      // the connection holds org-a again; a platform query must not trust its stale record
      expect((await asPlatform("p", () => settings(back))).scope).toBe("platform");
      expect((await withOrgScope("org-a", () => settings(back))).org).toBe("org-a");
    } finally {
      await trx.rollback().execute();
    }
    expect(await settings(db)).toEqual(none("off"));
  });

  it("the unscoped-query check sees unscoped queries on org-scoped tables only", async () => {
    const db = pool("scoped", 1);
    const hits: string[] = [];
    await withUnscopedQueryCheck(
      (table) => hits.push(table),
      async () => {
        await db.withSchema("capybara").selectFrom("scoped_probe").selectAll().execute();
        await db.withSchema("capybara").selectFrom("unscoped_probe").selectAll().execute();
        await withOrgScope("org-a", () =>
          db.withSchema("capybara").selectFrom("scoped_probe").selectAll().execute(),
        );
        await sql`select * from capybara.scoped_probe`.execute(db);
      },
    );
    expect(hits).toEqual(["scoped_probe", "scoped_probe"]);
  });
});
