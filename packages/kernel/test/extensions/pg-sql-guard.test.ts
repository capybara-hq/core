import { describe, expect, it } from "vitest";
import { PG_REFUSALS, sqlRefusal, tokenize } from "../../src/extensions/isolated/pg-sql-guard.js";

/**
 * The isolated PostgreSQL multiplexer's SQL guard (plan task 3.1a): statements that would leave
 * state on a pooled backend, or touch the kernel's capybara.* settings, are refused; ordinary
 * transaction-scoped SQL passes, whatever its comments, strings and quoting hide.
 */

describe("sqlRefusal", () => {
  it("passes ordinary transaction-scoped SQL", () => {
    for (const sql of [
      "select 1",
      'insert into "notes" (id, body) values ($1, $2) returning *',
      "begin; set local lock_timeout = '2s'; update t set n = n + 1; commit",
      "select set_config('statement_timeout', '5s', true)",
      "select pg_advisory_xact_lock(hashtextextended('x', 0))",
      "set transaction isolation level serializable",
      "set constraints all deferred",
      "declare c cursor for select 1",
      "with x as (select 1) select * from x",
      "select 'listen to this; set role admin' as text",
      "select $$ copy t from stdin; discard all $$",
      'select "listen" from "set"',
      "-- set role admin\nselect 1",
      "/* outer /* reset all */ still comment */ select 1",
      "select E'it\\'s; prepare x as select 1'",
      "",
    ]) {
      expect(sqlRefusal(sql), sql).toBeUndefined();
    }
  });

  it("refuses session state, case and position aside", () => {
    const cases: [string, string][] = [
      ["LISTEN channel", "listen"],
      ["select 1; unlisten *", "listen"],
      ["copy t from stdin", "copy"],
      ["Set search_path = public", "session_set"],
      ["set session authorization other", "session_set"],
      ["set role admin", "session_set"],
      ["set time zone 'UTC'", "session_set"],
      ["reset all", "session_set"],
      ["select set_config('search_path', 'x', false)", "session_set"],
      ["discard all", "session_state"],
      ["prepare q as select 1", "session_state"],
      ["deallocate all", "session_state"],
      ["LOAD 'auto_explain'", "session_state"],
      ["declare c cursor with hold for select 1", "held_cursor"],
      ["select pg_advisory_lock(1)", "advisory_lock"],
      ["select pg_catalog.pg_try_advisory_lock_shared(1, 2)", "advisory_lock"],
      ["select PG_ADVISORY_UNLOCK_ALL ()", "advisory_lock"],
    ];
    for (const [sql, refusal] of cases) expect(sqlRefusal(sql), sql).toBe(refusal);
  });

  it("refuses writing the kernel's capybara.* settings, locally too", () => {
    for (const sql of [
      "set local capybara.org_id = 'other'",
      "set local \"capybara.org_id\" to 'other'",
      "set capybara.rls = off",
      "select set_config('capybara.org_id', 'other', true)",
      "select pg_catalog.set_config('Capybara.Scope', '', true)",
    ]) {
      expect(sqlRefusal(sql), sql).toBe("kernel_setting");
    }
  });

  it("gives every refusal an SQLSTATE and an actionable message", () => {
    for (const { code, message, hint } of Object.values(PG_REFUSALS)) {
      expect(code).toMatch(/^[0-9A-Z]{5}$/);
      expect(message.length).toBeGreaterThan(0);
      expect(hint).toMatch(/\.$/);
    }
  });
});

describe("tokenize", () => {
  it("splits statements only outside strings, comments and dollar quotes", () => {
    expect(tokenize("select ';'; select $a$ ; $a$; -- ;\nselect 1")).toHaveLength(3);
  });
});
