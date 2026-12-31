import { createHash } from "node:crypto";
import { EXTENSION_RLS_PREDICATE } from "../../db/extension-rls-predicate.js";
import { pluginSchemaName } from "../../db/plugin-schema-name.js";
import { isDestructiveSql, splitSqlStatements } from "../../db/sql-statements.js";
import type { DeploymentExtensionStatus, PackageWarning, StatusInput } from "./types.js";

/**
 * Statuses that require super admin attention (admin overview "extensions needing action"):
 * pending approval, pending config, failed, missing dependency, and replica divergence
 * (`converging`, `pending_migration`).
 */
export function extensionNeedsAction(status: DeploymentExtensionStatus): boolean {
  return status !== "enabled" && status !== "disabled";
}

/**
 * The deployment status derived from the desired state, the snapshot, the config validation,
 * `migrated_sha` and the replicas' rows, in this priority: `failed` > `dependency` > `conflict` >
 * `bootstrap_pin_moved` > `pending_approval` > `pending_config` > `pending_migration` >
 * `converging` > `enabled` / `disabled`.
 * - An install record looks only at the replica rows of its target package (`desired.sha256`):
 *   a failure of the old package does not count;
 * - a disabled install record ignores migrations, and is `converging` while a replica still has
 *   it loaded;
 * - a config-declared extension is always wanted enabled.
 */
export function deriveExtensionStatus(i: StatusInput): DeploymentExtensionStatus {
  const target = i.desired?.sha256 ?? null;
  const rows = target === null ? i.replicas : i.replicas.filter((r) => r.sha256 === target);
  if (rows.some((r) => r.state === "failed")) return "failed";
  if (
    rows.some((r) => r.reason === "dependency" && (r.state === "pending" || r.state === "unloaded"))
  )
    return "dependency";
  if (rows.some((r) => r.reason === "conflict" && r.state === "pending")) return "conflict";
  if (rows.some((r) => r.reason === "bootstrap_pin_moved" && r.state === "pending")) {
    return "bootstrap_pin_moved";
  }
  if (i.pendingApproval) return "pending_approval";
  if (!i.configValid) return "pending_config";
  const wantLoaded = i.desired === null || i.desired.state === "enabled";
  if (!wantLoaded) return i.replicas.some((r) => r.state === "loaded") ? "converging" : "disabled";
  if (i.desired !== null && i.migratedSha !== i.desired.sha256) return "pending_migration";
  if (rows.some((r) => r.state === "pending" && r.reason === "migration"))
    return "pending_migration";
  // a replica whose supervisor fails does not serve a revision that runs isolated (1.5a)
  if (rows.some((r) => r.state === "pending" && r.reason === "isolation_unavailable"))
    return "degraded";
  const done =
    i.replicas.length > 0 &&
    i.replicas.every((r) => r.state === "loaded" && (target === null || r.sha256 === target));
  return done ? "enabled" : "converging";
}

/**
 * Migration SQL review warnings: destructive statements (`destructive_migration`), `DO` blocks
 * whose interior is not statically checked (`dynamic_sql`), and statements writing outside the
 * plugin's own schema or altering permissions/roles/transactions (`foreign_schema`, see
 * {@link isForeignSchemaSql}). All are marked sensitive, not rejected.
 */
export function migrationWarnings(
  files: { file: string; sql: string }[],
  plugin: string,
): PackageWarning[] {
  const own = pluginSchemaName(plugin);
  return files.flatMap((m) =>
    splitSqlStatements(m.sql).flatMap((st): PackageWarning[] => {
      if (m.sql.slice(st.startOffset, st.endOffset) === EXTENSION_RLS_PREDICATE) return [];
      const base = { sensitive: true as const, file: m.file, line: st.line, statement: st.text };
      if (/^DO\b/i.test(st.text)) return [{ kind: "dynamic_sql", ...base }];
      if (isForeignSchemaSql(withQuoted(st), own)) return [{ kind: "foreign_schema", ...base }];
      if (isDestructiveSql(st.text)) return [{ kind: "destructive_migration", ...base }];
      return [];
    }),
  );
}

/**
 * Digest of migration warnings (kind, file and statement, excluding line numbers so moving lines
 * is not a change): first 16 hex characters of sha256, or empty string when there are no warnings.
 * Recorded in the installed package's permission set (`warningsDigest`, Ruling P4) so changed
 * warnings (such as a newly added `GRANT`) require re-approval even when permissions are unchanged.
 */
export function warningsDigest(warnings: readonly PackageWarning[]): string {
  if (warnings.length === 0) return "";
  return createHash("sha256")
    .update(warnings.map((w) => `${w.kind}\t${w.file}\t${w.statement}`).join("\n"))
    .digest("hex")
    .slice(0, 16);
}

const IDENT_RE = `(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)`;
const TARGET_RE = String.raw`(${IDENT_RE}(?:\s*\.\s*${IDENT_RE})?)`;
/**
 * Targets of write statements (creating / altering / dropping tables, indexes, views and so on, and
 * the table of INSERT / UPDATE / DELETE / TRUNCATE / MERGE / COPY).
 */
const WRITE_TARGETS: RegExp[] = [
  new RegExp(String.raw`^INSERT\s+INTO\s+${TARGET_RE}`, "i"),
  new RegExp(String.raw`^UPDATE\s+(?:ONLY\s+)?${TARGET_RE}`, "i"),
  new RegExp(String.raw`^DELETE\s+FROM\s+(?:ONLY\s+)?${TARGET_RE}`, "i"),
  new RegExp(String.raw`^TRUNCATE\s+(?:TABLE\s+)?(?:ONLY\s+)?${TARGET_RE}`, "i"),
  new RegExp(String.raw`^MERGE\s+INTO\s+${TARGET_RE}`, "i"),
  new RegExp(String.raw`^COPY\s+${TARGET_RE}`, "i"),
  new RegExp(
    String.raw`^(?:CREATE|ALTER|DROP)\s+(?:OR\s+REPLACE\s+)?(?:(?:GLOBAL|LOCAL)\s+)?(?:(?:TEMP|TEMPORARY|UNLOGGED|MATERIALIZED|UNIQUE|FOREIGN)\s+)?(?:TABLE|INDEX|VIEW|SEQUENCE|TYPE|DOMAIN)\s+(?:CONCURRENTLY\s+)?(?:IF\s+(?:NOT\s+)?EXISTS\s+)?(?:ONLY\s+)?${TARGET_RE}`,
    "i",
  ),
  // CREATE INDEX … ON <table>
  new RegExp(String.raw`^CREATE\s+(?:UNIQUE\s+)?INDEX\b.*?\bON\s+(?:ONLY\s+)?${TARGET_RE}`, "i"),
];

/** Normalizes a SQL identifier: unquotes quoted identifiers (restoring `""`) and lowercases unquoted ones. */
const normIdent = (s: string) =>
  s.startsWith('"') ? s.slice(1, -1).replaceAll('""', '"') : s.toLowerCase();

/** Whether a write statement targets a schema-qualified object outside `own`. */
function writesOtherSchema(t: string, own: string): boolean {
  for (const re of WRITE_TARGETS) {
    const m = re.exec(t);
    if (!m) continue;
    const parts = (m[1] as string).match(new RegExp(IDENT_RE, "g")) ?? [];
    if (parts.length === 2 && normIdent(parts[0] as string) !== own) return true;
  }
  return false;
}

/** Restores stripped double-quoted identifiers into `st.text` so references like `"capybara".x` are visible. */
function withQuoted(st: { text: string; quoted: string[] }): string {
  let k = 0;
  return st.text.replace(/""/g, () => `"${st.quoted[k++] ?? ""}"`);
}

/**
 * Whether a statement reaches outside the plugin's own schema (`own`, i.e. `plugin_<name>`;
 * pragmatic check rather than a full SQL parser): references the kernel schema `capybara`
 * (`capybara.x` / `"capybara".x`), writes to objects in another schema (`other.x`), `GRANT` /
 * `REVOKE`, `CREATE` / `ALTER` / `DROP ROLE|USER|GROUP`, `ALTER DEFAULT PRIVILEGES`,
 * `ALTER … OWNER TO`, `SET ROLE` / `SET SESSION AUTHORIZATION` / `SET search_path`,
 * `CREATE SCHEMA`, `CREATE EXTENSION`, `CREATE [OR REPLACE] FUNCTION|PROCEDURE|TRIGGER|EVENT TRIGGER`,
 * `COPY … PROGRAM`, and transaction control `COMMIT` / `ROLLBACK` / `BEGIN` / `START TRANSACTION` /
 * `END` / `ABORT` (the migrator wraps each file in a transaction).
 */
export function isForeignSchemaSql(t: string, own: string): boolean {
  return (
    /(?:^|[^\w$"])"?capybara"?\s*\./i.test(t) ||
    writesOtherSchema(t, own) ||
    /^ALTER\b.*\bOWNER\s+TO\b/i.test(t) ||
    /^SET\s+(?:SESSION\s+|LOCAL\s+)?search_path\b/i.test(t) ||
    /^CREATE\s+(?:SCHEMA|EXTENSION)\b/i.test(t) ||
    /^COPY\b.*\bPROGRAM\b/i.test(t) ||
    /^(?:GRANT|REVOKE)\b/i.test(t) ||
    /^(?:CREATE|ALTER|DROP)\s+(?:ROLE|USER|GROUP)\b/i.test(t) ||
    /^ALTER\s+DEFAULT\s+PRIVILEGES\b/i.test(t) ||
    /^SET\s+(?:SESSION\s+|LOCAL\s+)?(?:ROLE|SESSION\s+AUTHORIZATION)\b/i.test(t) ||
    /^CREATE\s+(?:OR\s+REPLACE\s+)?(?:CONSTRAINT\s+)?(?:FUNCTION|PROCEDURE|TRIGGER|EVENT\s+TRIGGER)\b/i.test(
      t,
    ) ||
    /^(?:COMMIT|ROLLBACK|BEGIN|START\s+TRANSACTION|END|ABORT)\b/i.test(t)
  );
}
