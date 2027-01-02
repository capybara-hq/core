import { readFileSync } from "node:fs";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { startTestPostgres } from "@capybara-hq/testing";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { kernelDb } from "../../src/db/kernel-schema.js";
import { migrate } from "../../src/db/migrator.js";
import { createDb } from "../../src/db/pool.js";
import { orgCatalogDrift } from "../../src/erasure/org-catalog.js";
import { matchesOrgScopePredicate } from "../../src/infra/database/rls-role.js";
import { KERNEL_MIGRATIONS_DIR } from "../../src/kernel.js";
import { seedConversation } from "../helpers/tool-fixtures.js";

/**
 * The hand-written Kysely types (`src/db/kernel-schema.ts`) against a freshly migrated database:
 * Every table and column of schema `capybara` is declared with matching nullability.
 *
 * Kysely types are compile-time only and TypeScript 7 ships no JS compiler API, so the test reads
 * the source text: `KernelDatabase` maps table -> interface, each interface member is `name: type`.
 * The scanner is deliberately small (comments stripped, members split at depth-0 `;`).
 */

interface DeclaredColumn {
  /** The select type includes null. */
  nullable: boolean | "unknown";
  /** The select type (excluding null) resolves to `string`. */
  stringSelect: boolean;
}

/** Drops a `//` comment from a line unless the `//` sits inside a string literal. */
function stripLineComment(line: string): string {
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i] as string;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
    } else if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "/" && line[i + 1] === "/") return line.slice(0, i);
  }
  return line;
}

const SOURCE = readFileSync(new URL("../../src/db/kernel-schema.ts", import.meta.url), "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .split("\n")
  .map(stripLineComment)
  .join("\n");

/** The members' text of `interface <name> [extends A, B] {`, parents' members included. */
function interfaceBody(name: string): string {
  const header = new RegExp(
    `(?:export )?interface ${name}(?:\\s+extends\\s+([\\w\\s,]+))?\\s*\\{`,
  ).exec(SOURCE);
  if (!header) throw new Error(`interface ${name} not found`);
  const open = header.index + header[0].length - 1;
  let depth = 0;
  for (let i = open; i < SOURCE.length; i++) {
    const c = SOURCE[i];
    if (c === "{") depth++;
    if (c === "}" && --depth === 0) {
      const parents = (header[1] ?? "")
        .split(",")
        .map((p) => p.trim())
        .filter(Boolean);
      return [...parents.map(interfaceBody), SOURCE.slice(open + 1, i)].join(";\n");
    }
  }
  throw new Error(`interface ${name} is not closed`);
}

/** Splits at `sep` outside any (), <>, {}, []. */
function splitTop(text: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if ("(<{[".includes(c)) depth++;
    // `=>` is not a closing angle bracket.
    if (")>}]".includes(c) && !(c === ">" && text[i - 1] === "=")) depth--;
    if (c === sep && depth === 0) {
      out.push(cur);
      cur = "";
    } else cur += c;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

/** The schema file's own `type X<P> = body;` aliases (and its imported names, known non-null). */
const ALIASES = new Map<string, { params: string[]; body: string }>();
for (const m of SOURCE.matchAll(
  /^(?:export )?type (\w+)(?:<(.*?)>(?=\s*=\s))?\s*=\s*([\s\S]*?);\s*$/gm,
)) {
  const params = splitTop(m[2] ?? "", ",")
    .map((p) => p.trim().split(/\s*=\s*|\s+extends\s+/)[0] as string)
    .filter(Boolean);
  ALIASES.set(m[1] as string, { params, body: m[3] as string });
}
const KNOWN_PLAIN = new Set([
  "string",
  "number",
  "boolean",
  "bigint",
  "Date",
  "Buffer",
  "Uint8Array",
  "unknown",
]);
for (const m of SOURCE.matchAll(/^import type \{([^}]*)\}/gm))
  for (const n of (m[1] as string).split(","))
    KNOWN_PLAIN.add(
      n
        .trim()
        .split(/\s+as\s+/)
        .pop() as string,
    );
for (const m of SOURCE.matchAll(/^export (?:interface|type) (\w+)/gm))
  KNOWN_PLAIN.add(m[1] as string);

/** Columns whose nullability could not be derived: reported, and the test requires none. */
const unclassified: string[] = [];

/** Whether a type expression is nullable (the select type; aliases and generics resolved). */
function nullability(type: string, where: string): boolean | "unknown" {
  const t = type.trim().replace(/^\|\s*/, "");
  const ref = /^(\w+)(?:<([\s\S]*)>)?$/.exec(t);
  if (ref) {
    const [, name, rawArgs] = ref as unknown as [string, string, string | undefined];
    const args = rawArgs === undefined ? [] : splitTop(rawArgs, ",").map((a) => a.trim());
    if (name === "Generated" || name === "ColumnType") return nullability(args[0] ?? "", where);
    if (name === "Array" || name === "Record" || name === "Partial" || name === "Readonly")
      return false;
    const alias = ALIASES.get(name);
    if (alias) {
      let body = alias.body;
      alias.params.forEach((p, i) => {
        body = body.replace(new RegExp(`\\b${p}\\b`, "g"), args[i] ?? "unknown");
      });
      return nullability(body, where);
    }
  }
  const parts = splitTop(t, "|").map((p) => p.trim());
  if (parts.length > 1)
    return parts.some((p) => p === "null" || (p !== t && nullability(p, where) === true));
  // `unknown` makes no nullability claim (jsonb columns): compatible with either.
  if (t === "unknown") return "unknown";
  if (t === "null") return true;
  if (ref) {
    if (KNOWN_PLAIN.has(ref[1] as string)) return false;
    unclassified.push(`${where}: ${t}`);
    return false;
  }
  // string / number literal, object literal, array, tuple, function: never null by themselves.
  if (/^(["'`\d{[(]|.*\[\]$)/.test(t)) return false;
  unclassified.push(`${where}: ${t}`);
  return false;
}

/** Whether the select type (excluding null) resolves strictly to `string`. */
function isStringSelectType(type: string): boolean {
  const t = type.trim().replace(/^\|\s*/, "");
  const ref = /^(\w+)(?:<([\s\S]*)>)?$/.exec(t);
  if (ref) {
    const [, name, rawArgs] = ref as unknown as [string, string, string | undefined];
    const args = rawArgs === undefined ? [] : splitTop(rawArgs, ",").map((a) => a.trim());
    if (name === "Generated" || name === "ColumnType") return isStringSelectType(args[0] ?? "");
    const alias = ALIASES.get(name);
    if (alias) {
      let body = alias.body;
      alias.params.forEach((p, i) => {
        body = body.replace(new RegExp(`\\b${p}\\b`, "g"), args[i] ?? "unknown");
      });
      return isStringSelectType(body);
    }
  }
  const parts = splitTop(t, "|")
    .map((p) => p.trim())
    .filter((p) => p !== "" && p !== "null");
  if (parts.length === 0) return false;
  if (parts.length > 1) return parts.every((p) => p !== t && isStringSelectType(p));
  return parts[0] === "string";
}

function declaredTables(): Map<string, Map<string, DeclaredColumn>> {
  const tables = new Map<string, Map<string, DeclaredColumn>>();
  const duplicates: string[] = [];
  for (const member of splitTop(interfaceBody("KernelDatabase"), ";")) {
    const m = /^\s*(\w+)\s*:\s*(\w+)\s*$/.exec(member);
    if (!m) {
      if (member.trim()) throw new Error(`KernelDatabase member not understood: ${member.trim()}`);
      continue;
    }
    if (tables.has(m[1] as string)) duplicates.push(m[1] as string);
    const columns = new Map<string, DeclaredColumn>();
    const members = splitTop(interfaceBody(m[2] as string), ";").filter((c) => c.trim());
    for (const col of members) {
      const c = /^\s*(\w+)\??\s*:\s*([\s\S]+)$/.exec(col);
      if (!c) throw new Error(`${m[2]}: member not understood: ${col.trim()}`);
      if (columns.has(c[1] as string)) duplicates.push(`${m[1]}.${c[1]}`);
      columns.set(c[1] as string, {
        nullable: nullability(c[2] as string, `${m[1]}.${c[1]}`),
        stringSelect: isStringSelectType(c[2] as string),
      });
    }
    // Every member is parsed as a column (a dropped member would hide drift).
    if (columns.size + duplicates.filter((d) => d.startsWith(`${m[1]}.`)).length !== members.length)
      throw new Error(`${m[2]}: parsed ${columns.size} columns from ${members.length} members`);
    tables.set(m[1] as string, columns);
  }
  expect(duplicates, "duplicate keys in kernel-schema.ts").toEqual([]);
  return tables;
}

interface ActualColumn {
  nullable: boolean;
  dataType: string;
}

interface TableRlsFlags {
  enabled: boolean;
  forced: boolean;
}

interface TablePolicy {
  policyname: string;
  cmd: string;
  qual: string | null;
  withCheck: string | null;
}

function compareTables(
  declared: ReadonlyMap<string, ReadonlyMap<string, DeclaredColumn>>,
  real: ReadonlyMap<string, ReadonlyMap<string, ActualColumn>>,
): string[] {
  const problems: string[] = [];
  for (const table of real.keys()) {
    if (!declared.has(table)) problems.push(`${table}: in database, omitted from kernel-schema.ts`);
  }
  for (const table of declared.keys()) {
    if (!real.has(table)) problems.push(`${table}: declared in kernel-schema.ts, not in database`);
  }
  return problems.sort();
}

function compareColumns(
  declared: ReadonlyMap<string, ReadonlyMap<string, DeclaredColumn>>,
  real: ReadonlyMap<string, ReadonlyMap<string, ActualColumn>>,
): { databaseOnly: string[]; problems: string[] } {
  const databaseOnly: string[] = [];
  const problems: string[] = [];
  for (const [table, dCols] of declared) {
    const rCols = real.get(table);
    if (!rCols) continue;
    for (const [name, col] of rCols) {
      const d = dCols.get(name);
      if (!d) databaseOnly.push(`${table}.${name}`);
      else if (d.nullable !== "unknown" && d.nullable !== col.nullable)
        problems.push(
          `${table}.${name}: database ${col.nullable ? "nullable" : "not null"}, declared ${d.nullable ? "nullable" : "not null"}`,
        );
    }
    for (const name of dCols.keys())
      if (!rCols.has(name)) problems.push(`${table}.${name}: declared, not in the database`);
  }
  return { databaseOnly: databaseOnly.sort(), problems: problems.sort() };
}

function compareOrgColumns(
  declared: ReadonlyMap<string, ReadonlyMap<string, DeclaredColumn>>,
  real: ReadonlyMap<string, ReadonlyMap<string, ActualColumn>>,
): string[] {
  const problems: string[] = [];
  const tables = new Set([...declared.keys(), ...real.keys()]);
  for (const table of [...tables].sort()) {
    const dOrg = declared.get(table)?.get("org_id");
    const rOrg = real.get(table)?.get("org_id");
    if (!dOrg && !rOrg) continue;
    if (!dOrg && rOrg) {
      problems.push(`${table}.org_id: in database, missing from kernel-schema.ts`);
      continue;
    }
    if (dOrg && !rOrg) {
      problems.push(`${table}.org_id: declared in kernel-schema.ts, missing from database`);
      continue;
    }
    if (dOrg && !dOrg.stringSelect) {
      problems.push(`${table}.org_id: declared select type is not string`);
    }
    if (rOrg && rOrg.dataType !== "text") {
      problems.push(`${table}.org_id: expected text, got ${rOrg.dataType}`);
    }
    if (dOrg && rOrg && dOrg.nullable !== rOrg.nullable) {
      problems.push(
        `${table}.org_id: database ${rOrg.nullable ? "nullable" : "not null"}, declared ${dOrg.nullable === "unknown" ? "unknown" : dOrg.nullable ? "nullable" : "not null"}`,
      );
    }
  }
  return problems;
}

function compareRlsPolicies(
  real: ReadonlyMap<string, ReadonlyMap<string, ActualColumn>>,
  rlsFlags: ReadonlyMap<string, TableRlsFlags>,
  policies: ReadonlyMap<string, TablePolicy[]>,
): string[] {
  const problems: string[] = [];
  for (const [table, cols] of real) {
    const hasOrgId = cols.has("org_id");
    const tablePolicies = policies.get(table) ?? [];
    const orgScope = tablePolicies.find((p) => p.policyname === "org_scope");
    const flags = rlsFlags.get(table);
    if (!flags) {
      problems.push(`${table}: missing pg_class RLS metadata`);
      continue;
    }
    if (hasOrgId && !(flags.enabled && flags.forced)) {
      problems.push(
        `${table}: org_id table must enable and force RLS (enabled=${flags.enabled}, forced=${flags.forced})`,
      );
    }
    if (hasOrgId) {
      if (!orgScope) {
        problems.push(`${table}: org_id table is missing org_scope RLS policy`);
      } else {
        if (orgScope.cmd !== "ALL") {
          problems.push(
            `${table}: org_scope policy must apply to ALL commands, got ${orgScope.cmd}`,
          );
        }
        if (!matchesOrgScopePredicate(orgScope.qual)) {
          problems.push(`${table}: org_scope USING clause does not call rls_admits(org_id)`);
        }
        if (!matchesOrgScopePredicate(orgScope.withCheck)) {
          problems.push(`${table}: org_scope WITH CHECK clause does not call rls_admits(org_id)`);
        }
      }
    } else if (orgScope) {
      problems.push(`${table}: table without org_id should not define org_scope policy`);
    }
  }
  return problems.sort();
}

let pg: Awaited<ReturnType<typeof startTestPostgres>>;
let db: ReturnType<typeof createDb>;
const actual = new Map<string, Map<string, ActualColumn>>();
const rlsFlags = new Map<string, TableRlsFlags>();
const policies = new Map<string, TablePolicy[]>();

beforeAll(async () => {
  pg = await startTestPostgres();
  db = createDb(pg.url, 3);
  await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  const rows = await sql<{
    table_name: string;
    column_name: string;
    is_nullable: string;
    data_type: string;
  }>`
    select c.table_name, c.column_name, c.is_nullable, c.data_type
    from information_schema.columns c
    join information_schema.tables t
      on t.table_schema = c.table_schema and t.table_name = c.table_name
    where c.table_schema = 'capybara' and t.table_type = 'BASE TABLE'`.execute(db);
  for (const r of rows.rows) {
    const cols = actual.get(r.table_name) ?? new Map<string, ActualColumn>();
    cols.set(r.column_name, {
      nullable: r.is_nullable === "YES",
      dataType: r.data_type,
    });
    actual.set(r.table_name, cols);
  }

  const classRows = await sql<{
    relname: string;
    relrowsecurity: boolean;
    relforcerowsecurity: boolean;
  }>`
    select c.relname, c.relrowsecurity, c.relforcerowsecurity
    from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'capybara' and c.relkind in ('r', 'p')`.execute(db);
  for (const r of classRows.rows) {
    rlsFlags.set(r.relname, {
      enabled: r.relrowsecurity,
      forced: r.relforcerowsecurity,
    });
  }

  const policyRows = await sql<{
    tablename: string;
    policyname: string;
    cmd: string;
    qual: string | null;
    with_check: string | null;
  }>`
    select tablename, policyname, cmd, qual, with_check
    from pg_catalog.pg_policies
    where schemaname = 'capybara'`.execute(db);
  for (const r of policyRows.rows) {
    const list = policies.get(r.tablename) ?? [];
    list.push({
      policyname: r.policyname,
      cmd: r.cmd,
      qual: r.qual,
      withCheck: r.with_check,
    });
    policies.set(r.tablename, list);
  }
});

afterAll(async () => {
  await db?.destroy();
  await pg?.stop();
});

it("includes the fully migrated schema in the erasure inventory", async () => {
  expect(await orgCatalogDrift(kernelDb(db))).toBeUndefined();
});

describe("kernel-schema.ts matches the migrated database", () => {
  it("declares exactly the tables of schema capybara", () => {
    const declared = declaredTables();
    expect(declared.size).toBeGreaterThan(50);
    expect(compareTables(declared, actual)).toEqual([]);
  });

  it("declares every column with matching nullability", () => {
    const { databaseOnly, problems } = compareColumns(declaredTables(), actual);
    expect(databaseOnly).toEqual([]);
    expect(problems).toEqual([]);
    // Every declared column participates in the nullability comparison.
    expect(unclassified).toEqual([]);
  });

  it("declares every org_id column with text type and matching nullability", () => {
    const declared = declaredTables();
    expect(compareOrgColumns(declared, actual)).toEqual([]);
    expect(actual.get("conversation_events")?.get("org_id")).toEqual({
      nullable: false,
      dataType: "text",
    });
    expect(declared.get("conversation_events")?.get("org_id")).toEqual({
      nullable: false,
      stringSelect: true,
    });
  });

  it("enables and forces org_scope policies on every org_id table", () => {
    expect(compareRlsPolicies(actual, rlsFlags, policies)).toEqual([]);
    expect(policies.get("conversation_events")?.some((p) => p.policyname === "org_scope")).toBe(
      true,
    );
  });

  it("detects omitted tables, extra tables, org-column drift, nullability drift, and missing policies", () => {
    const sampleDeclared = new Map<string, Map<string, DeclaredColumn>>([
      ["widgets", new Map([["org_id", { nullable: false, stringSelect: false }]])],
      ["ghost_table", new Map([["org_id", { nullable: false, stringSelect: true }]])],
    ]);
    const sampleActual = new Map<string, Map<string, ActualColumn>>([
      ["widgets", new Map([["org_id", { nullable: true, dataType: "integer" }]])],
      ["unlisted_table", new Map([["org_id", { nullable: false, dataType: "text" }]])],
    ]);

    expect(compareTables(sampleDeclared, sampleActual)).toEqual([
      "ghost_table: declared in kernel-schema.ts, not in database",
      "unlisted_table: in database, omitted from kernel-schema.ts",
    ]);
    expect(compareOrgColumns(sampleDeclared, sampleActual)).toEqual([
      "ghost_table.org_id: declared in kernel-schema.ts, missing from database",
      "unlisted_table.org_id: in database, missing from kernel-schema.ts",
      "widgets.org_id: declared select type is not string",
      "widgets.org_id: expected text, got integer",
      "widgets.org_id: database nullable, declared not null",
    ]);

    const sampleFlags = new Map<string, TableRlsFlags>([
      ["widgets", { enabled: true, forced: false }],
      ["unlisted_table", { enabled: false, forced: false }],
    ]);
    const samplePolicies = new Map<string, TablePolicy[]>([
      ["widgets", []],
      [
        "unlisted_table",
        [
          {
            policyname: "org_scope",
            cmd: "SELECT",
            qual: "rls_admits(org_id) OR true",
            withCheck: "rls_admits(org_id, true, null)",
          },
        ],
      ],
    ]);
    expect(compareRlsPolicies(sampleActual, sampleFlags, samplePolicies)).toEqual([
      "unlisted_table: org_id table must enable and force RLS (enabled=false, forced=false)",
      "unlisted_table: org_scope USING clause does not call rls_admits(org_id)",
      "unlisted_table: org_scope WITH CHECK clause does not call rls_admits(org_id)",
      "unlisted_table: org_scope policy must apply to ALL commands, got SELECT",
      "widgets: org_id table is missing org_scope RLS policy",
      "widgets: org_id table must enable and force RLS (enabled=true, forced=false)",
    ]);
  });
});

it("backfills only bound roots as selected and preserves explicit placement on reapplication", async () => {
  const migration = readFileSync(
    new URL("../../src/migrations/0329_conversation_device_policy.sql", import.meta.url),
    "utf8",
  );
  await db.transaction().execute(async (t) => {
    await sql`SET LOCAL search_path TO pg_temp, capybara, public`.execute(t);
    await sql`CREATE TEMP TABLE conversations(id text primary key,account_id text,automation_id text,kind text, agent_id text, deleted_at timestamptz,parent_conversation_id text,device_id text,project_name text,project_path text) ON COMMIT DROP`.execute(
      t,
    );
    await sql`INSERT INTO conversations(id,parent_conversation_id,device_id) VALUES ('old',null,null),('bound',null,'keep'),('child','bound',null)`.execute(
      t,
    );
    const apply = async () => {
      await sql.raw(migration).execute(t);
    };
    await apply();
    await sql`INSERT INTO conversations(id,device_policy) VALUES ('none','none'),('internal',DEFAULT)`.execute(
      t,
    );
    await sql`INSERT INTO conversations(id,device_id,project_name,project_path)
      VALUES ('legacy','device','app','/app')`.execute(t);
    await sql`UPDATE conversations SET device_id = 'late' WHERE id = 'internal'`.execute(t);
    await apply();
    expect(
      (await sql`SELECT id,device_policy,device_id FROM conversations ORDER BY id`.execute(t)).rows,
    ).toEqual([
      { id: "bound", device_policy: "selected", device_id: "keep" },
      { id: "child", device_policy: "auto", device_id: null },
      { id: "internal", device_policy: "auto", device_id: "late" },
      { id: "legacy", device_policy: "auto", device_id: "device" },
      { id: "none", device_policy: "none", device_id: null },
      { id: "old", device_policy: "auto", device_id: null },
    ]);
  });
});

it("upgrades pre-direct history without relabeling and enforces one reserved identity per org", async () => {
  const server = await startTestPostgres();
  const pool = createDb(server.url, 2);
  const dir = await mkdtemp(join(tmpdir(), "capybara-before-direct-"));
  try {
    await cp(KERNEL_MIGRATIONS_DIR, dir, {
      recursive: true,
      filter: (path) =>
        path === KERNEL_MIGRATIONS_DIR ||
        basename(path) === "migrations" ||
        basename(path) < "0330",
    });
    await migrate(server.url, { schema: "capybara", dir });
    const old = await seedConversation(pool);
    const history = () =>
      kernelDb(pool)
        .selectFrom("conversations")
        .selectAll()
        .where("id", "=", old.conversationId)
        .executeTakeFirstOrThrow();
    const before = await history();
    await migrate(server.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
    expect(await history()).toMatchObject(before);
    const t = kernelDb(pool);
    expect(
      await t
        .selectFrom("agents")
        .select("is_direct")
        .where("id", "=", old.agentId)
        .executeTakeFirst(),
    ).toEqual({ is_direct: false });
    const insert = (id: string) =>
      t
        .insertInto("agents")
        .values({
          id,
          org_id: old.orgId,
          owner_account_id: old.accountId,
          visibility: "org",
          current_version: 1,
          is_direct: true,
        })
        .execute();
    await insert("first");
    await expect(insert("second")).rejects.toMatchObject({ code: "23505" });
    expect(await orgCatalogDrift(t)).toBeUndefined();
  } finally {
    await pool.destroy();
    await server.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
