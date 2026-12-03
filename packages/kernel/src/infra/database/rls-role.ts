import { type QueryExecutorProvider, sql } from "kysely";

/** Checks the serving login and migrated schema before the kernel starts in enforce mode. */
export async function rlsEnforceProblem(pool: QueryExecutorProvider): Promise<string | undefined> {
  const {
    rows: [role],
  } = await sql<{ superuser: boolean; bypass: boolean }>`
    select bool_or(rolsuper) as superuser, bool_or(rolbypassrls) as bypass
    from pg_catalog.pg_roles where rolname in (current_user, session_user)`.execute(pool);
  if (role?.superuser) return "the database role is a superuser";
  if (role?.bypass) return "the database role has BYPASSRLS";

  const {
    rows: [schema],
  } = await sql<{ owner: string; canOwn: boolean }>`
    select pg_catalog.pg_get_userbyid(nspowner) as owner,
      (pg_catalog.pg_has_role(current_user, nspowner, 'MEMBER')
        or pg_catalog.pg_has_role(session_user, nspowner, 'MEMBER')) as "canOwn"
    from pg_catalog.pg_namespace where nspname = 'capybara'`.execute(pool);
  if (!schema) return "the capybara schema is missing";
  if (schema.canOwn)
    return "the database role owns or is a member of the owner of the capybara schema";
  if (schema.owner !== "capybara_owner")
    return `the capybara schema has unexpected owner ${schema.owner}; expected capybara_owner`;

  const {
    rows: [problem],
  } = await sql<{
    table: string;
    owner: string;
    active: boolean;
    hasPolicy: boolean;
    nullableEventOrg: boolean;
  }>`
    select c.relname as "table", pg_catalog.pg_get_userbyid(c.relowner) as owner,
      (c.relrowsecurity and c.relforcerowsecurity) as active,
      (p.oid is not null) as "hasPolicy",
      (c.relname = 'conversation_events' and not a.attnotnull) as "nullableEventOrg"
    from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace and n.nspname = 'capybara'
    join pg_catalog.pg_attribute a on a.attrelid = c.oid and a.attname = 'org_id' and not a.attisdropped
    left join pg_catalog.pg_policy p on p.polrelid = c.oid and p.polname = 'org_scope'
    where c.relkind in ('r', 'p') and (
      c.relowner <> n.nspowner or not (c.relrowsecurity and c.relforcerowsecurity)
      or p.oid is null
      or (c.relname = 'conversation_events' and not a.attnotnull)
    )
    order by c.relname
    limit 1`.execute(pool);

  if (!problem) return undefined;
  if (problem.owner !== schema.owner)
    return `capybara.${problem.table} has unexpected owner ${problem.owner}; expected ${schema.owner}`;
  if (!problem.hasPolicy) return `capybara.${problem.table} is missing its org_scope policy`;
  if (!problem.active)
    return `row level security is not enabled and forced on capybara.${problem.table}`;
  if (problem.nullableEventOrg) return "capybara.conversation_events.org_id must be NOT NULL";
  return undefined;
}
