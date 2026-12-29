import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  isDestructiveBody,
  isDestructiveSql,
  pluginSchemaName,
  splitSqlStatements,
} from "@capybara-hq/kernel";
import { readSourceManifest } from "../pack/pack.js";
import { checkMigrationSchema } from "./migration-schema.js";
import type { Finding } from "./source.js";

export type { Finding };

const NAME_RE = /^\d{4}_[a-z0-9_]+\.sql$/;
const ALLOW_RE = /^\s*--\s*capybara:allow-destructive(?:\s+(.*\S))?\s*$/;

const MSG_DESTRUCTIVE =
  "stop reading and writing the column in this version and drop it in the next one; if it must run in this version, add -- capybara:allow-destructive <reason>";
const MSG_REASON =
  "-- capybara:allow-destructive needs a reason (it cannot be empty) saying why this version may run it directly";
const MSG_DO =
  "the statements inside a DO block cannot be reviewed statically: split it into plain idempotent statements if you can; if a DO block is needed (e.g. a RENAME COLUMN guarded by an IF EXISTS test), add -- capybara:allow-destructive <reason> right above the DO line";
const MSG_TX =
  "the migrator already wraps each file in a transaction: remove the transaction control statements. CONCURRENTLY cannot run in a transaction; use a plain CREATE INDEX IF NOT EXISTS";

const CREATE_RE =
  /^CREATE\s+(?:(?:UNIQUE|UNLOGGED|TEMP|TEMPORARY)\s+)*(TABLE|INDEX|SCHEMA|EXTENSION|SEQUENCE)\s+(?:CONCURRENTLY\s+)?(IF NOT EXISTS\b)?/i;
const TX_RE =
  /^(BEGIN|START\s+TRANSACTION|COMMIT|ROLLBACK|SAVEPOINT|END|ABORT|RELEASE|PREPARE\s+TRANSACTION)\b/i;
const CONCURRENTLY_RE = /^(CREATE|DROP)\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\b/i;

type AddSqlFinding = (line: number, rule: string, message: string) => void;

function checkAlterTableDrops(t: string, line: number, add: AddSqlFinding): boolean {
  let dropsColumn = false;
  for (const m of t.matchAll(
    /\bDROP\s+(COLUMN\s+)?(IF\s+EXISTS\s+)?(NOT\s+NULL\b|DEFAULT\b|EXPRESSION\b|IDENTITY\b|CONSTRAINT\b|\S+)/gi,
  )) {
    const kw = (m[3] ?? "").toUpperCase();
    if (!m[1] && /^(NOT\s+NULL|DEFAULT|EXPRESSION|IDENTITY)$/.test(kw)) continue;
    if (!m[1] && kw === "CONSTRAINT") {
      if (!/^\s*(IF\s+EXISTS\b)/i.test(t.slice((m.index ?? 0) + m[0].length))) {
        add(line, "idempotent", "DROP CONSTRAINT needs IF EXISTS");
      }
      continue;
    }
    dropsColumn = true;
    if (!m[2]) add(line, "idempotent", "DROP COLUMN needs IF EXISTS");
  }
  return dropsColumn;
}

function checkDropStatements(t: string, line: number, add: AddSqlFinding): boolean {
  if (/^DROP\b/i.test(t)) {
    if (!/\bIF EXISTS\b/i.test(t)) add(line, "idempotent", "DROP needs IF EXISTS");
    return false;
  }
  if (/^ALTER\s+TABLE\b/i.test(t)) return checkAlterTableDrops(t, line, add);
  return false;
}

function checkSqlStatement(
  st: ReturnType<typeof splitSqlStatements>[number],
  lines: string[],
  add: AddSqlFinding,
): void {
  const t = st.text;

  if (TX_RE.test(t) || CONCURRENTLY_RE.test(t)) add(st.line, "transaction-control", MSG_TX);

  const create = CREATE_RE.exec(t);
  if (create && !create[2]) {
    add(st.line, "idempotent", `CREATE ${create[1]?.toUpperCase()} needs IF NOT EXISTS`);
  }
  const prev = st.line >= 2 ? (lines[st.line - 2] ?? "") : "";
  const allow = ALLOW_RE.exec(prev);
  const isDo = /^DO\b/i.test(t);
  if (isDo && !allow) add(st.line, "do-block", MSG_DO);

  const dropsColumn = checkDropStatements(t, st.line, add);
  const isDestructive =
    dropsColumn ||
    isDestructiveSql(t) ||
    (isDo && (allow !== null || st.bodies.some(isDestructiveBody)));
  if (isDestructive) {
    if (!allow) add(st.line, "destructive", MSG_DESTRUCTIVE);
    else if (!allow[1]) add(st.line, "destructive", MSG_REASON);
  }
}

/**
 * Checks the SQL text of one migration file (not its name); `file` is only used in the findings.
 */
export function checkSql(file: string, source: string): Finding[] {
  const findings: Finding[] = [];
  const lines = source.split("\n");
  const add: AddSqlFinding = (line, rule, message) => findings.push({ file, line, rule, message });

  for (const st of splitSqlStatements(source)) {
    checkSqlStatement(st, lines, add);
  }
  return findings;
}

/** Checks migration directories whose schemas are managed by core. */
export function checkMigrations(dirs: string[]): Finding[] {
  return dirs.flatMap((dir) => {
    const { findings, files } = migrationFiles(dir);
    return [...findings, ...files.flatMap(({ file, source }) => checkSql(file, source))];
  });
}

/** Checks plugin migrations against the schema named by their source manifest. */
export async function checkPluginMigrations(plugins: string[]): Promise<Finding[]> {
  const findings: Finding[] = [];
  for (const plugin of plugins) {
    const migration = migrationFiles(join(plugin, "migrations"));
    findings.push(...migration.findings);
    if (!migration.files.length) continue;
    const manifest = await readSourceManifest(plugin, plugin);
    const own = pluginSchemaName(manifest.name);
    for (const { file, source } of migration.files) {
      findings.push(...checkSql(file, source), ...(await checkMigrationSchema(file, source, own)));
    }
  }
  return findings;
}

function migrationFiles(dir: string) {
  const findings: Finding[] = [];
  const files: { file: string; source: string }[] = [];
  if (!existsSync(dir)) return { findings, files };
  const entries = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort();
  findings.push(...duplicateNumbers(dir, entries));
  for (const name of entries) {
    const file = join(dir, name);
    if (NAME_RE.test(name)) {
      files.push({ file, source: readFileSync(file, "utf8") });
    } else {
      findings.push({
        file,
        line: 1,
        rule: "naming",
        message:
          "the file name must match NNNN_<snake_desc>.sql (four digits, lowercase letters / digits / underscores)",
      });
    }
  }
  return { findings, files };
}

/**
 * Two files of one directory with the same `NNNN` (rule `migration-duplicate-number`): the
 * migrator runs files in name order and records them by name, so the pair runs in an order
 * nobody chose, and a database that already ran one of them under that number ends up with a
 * different numbering than a fresh one (as when a branch's `0063` met main's released `0063`).
 * Every file after the first of a number is reported, naming the first.
 */
function duplicateNumbers(dir: string, sortedNames: readonly string[]): Finding[] {
  const first = new Map<string, string>();
  const findings: Finding[] = [];
  for (const name of sortedNames) {
    if (!NAME_RE.test(name)) continue;
    const n = name.slice(0, 4);
    const earlier = first.get(n);
    if (earlier === undefined) {
      first.set(n, name);
      continue;
    }
    findings.push({
      file: join(dir, name),
      line: 1,
      rule: "migration-duplicate-number",
      message: `migration number ${n} is also used by ${earlier}: each number is used once per directory; renumber the file that is not applied anywhere yet to the next free number`,
    });
  }
  return findings;
}
