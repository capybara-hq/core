/** The handoff table's indexes: name, then the key and predicate after `on <table>`. */
const HANDOFF_INDEXES = [
  ["_capybara_effect_due", "(next_attempt_at, id)\n      where parked_at is null"],
  ["_capybara_effect_parked", "(parked_at, id)\n      where parked_at is not null"],
  ["_capybara_effect_key", "((envelope->>'keyId'))"],
] as const;

export const HANDOFF_INDEX_NAMES: readonly string[] = HANDOFF_INDEXES.map(([name]) => name);

/**
 * One handoff index. Without `ifNotExists`, a relation that pre-empts the name in the
 * extension-owned schema fails the statement instead of being skipped.
 */
export function createHandoffIndex(table: string, name: string, ifNotExists = true): string {
  const index = HANDOFF_INDEXES.find(([candidate]) => candidate === name);
  if (!index) throw new Error(`Unknown handoff index ${name}`);
  return `create index ${ifNotExists ? "if not exists " : ""}${name} on ${table} ${index[1]}`;
}

/**
 * DDL of an extension's append-only effect handoff table. `table` is the quoted, schema-qualified
 * name. Type names resolve through the caller's `search_path`, which starts with `pg_catalog`.
 */
export function createHandoffTable(
  table: string,
  ifNotExists = true,
  indexesIfNotExists = true,
): string {
  return `
    create table ${ifNotExists ? "if not exists " : ""}${table} (
      id uuid primary key,
      created_at timestamptz not null default pg_catalog.now(),
      attempts integer not null default 0,
      last_error text,
      parked_at timestamptz,
      next_attempt_at timestamptz not null default pg_catalog.now(),
      envelope jsonb not null check (pg_catalog.octet_length(envelope::text) <= 131500)
    );
    ${HANDOFF_INDEX_NAMES.map((name) => createHandoffIndex(table, name, indexesIfNotExists)).join(";\n    ")}
  `;
}
