/**
 * DDL of an extension's append-only effect handoff table. `table` is the quoted, schema-qualified
 * name. Type names resolve through the caller's `search_path`, which starts with `pg_catalog`.
 */
export function createHandoffTable(table: string, ifNotExists = true): string {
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
    create index if not exists _capybara_effect_due on ${table} (next_attempt_at, id)
      where parked_at is null;
    create index if not exists _capybara_effect_parked on ${table} (parked_at, id)
      where parked_at is not null;
    create index if not exists _capybara_effect_key on ${table} ((envelope->>'keyId'))
  `;
}
