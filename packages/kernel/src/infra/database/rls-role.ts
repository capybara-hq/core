import { type QueryExecutorProvider, sql } from "kysely";

// PostgreSQL deparses the uncorrelated subqueries with result aliases. Check the
// policy expression in full so an extra condition or a substituted setting is drift.
export function matchesOrgScopePredicate(clause: string | null): boolean {
  const normalized = clause
    ?.replace(/\s+/g, " ")
    .replace(/\b(?:capybara|pg_catalog)\.(?=\w+\()/g, "");
  return (
    normalized === "rls_admits(org_id)" ||
    normalized ===
      "rls_admits(org_id, ( SELECT rls_scope_unrestricted() AS rls_scope_unrestricted), " +
        "( SELECT current_setting('capybara.org_id'::text, true) AS current_setting))"
  );
}

/** Checks the serving login and migrated schema before the kernel starts in enforce mode. */
export async function rlsEnforceProblem(
  pool: QueryExecutorProvider,
  expectedOwner: string,
): Promise<string | undefined> {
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
  if (schema.owner !== expectedOwner)
    return `the capybara schema has unexpected owner ${schema.owner}; expected ${expectedOwner}`;

  // The deparser may omit a visible function's schema. Check its catalog dependencies too.
  const { rows: tables } = await sql<{
    table: string;
    owner: string;
    active: boolean;
    command: string | null;
    using: string | null;
    withCheck: string | null;
    hasOtherFunctions: boolean;
    nullableEventOrg: boolean;
  }>`
    select c.relname as "table", pg_catalog.pg_get_userbyid(c.relowner) as owner,
      (c.relrowsecurity and c.relforcerowsecurity) as active,
      p.polcmd as command,
      pg_catalog.pg_get_expr(p.polqual, c.oid) as "using",
      pg_catalog.pg_get_expr(p.polwithcheck, c.oid) as "withCheck",
      exists (
        select from pg_catalog.pg_depend d
        where d.classid = 'pg_catalog.pg_policy'::pg_catalog.regclass and d.objid = p.oid
          and d.refclassid = 'pg_catalog.pg_proc'::pg_catalog.regclass
          and not exists (
            select from (values
              (pg_catalog.to_regprocedure('capybara.rls_admits(text)')),
              (pg_catalog.to_regprocedure('capybara.rls_admits(text,boolean,text)')),
              (pg_catalog.to_regprocedure('capybara.rls_scope_unrestricted()'))
            ) as allowed(oid) where allowed.oid = d.refobjid
          )
      ) as "hasOtherFunctions",
      (c.relname = 'conversation_events' and not a.attnotnull) as "nullableEventOrg"
    from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace and n.nspname = 'capybara'
    join pg_catalog.pg_attribute a on a.attrelid = c.oid and a.attname = 'org_id' and not a.attisdropped
    left join pg_catalog.pg_policy p on p.polrelid = c.oid and p.polname = 'org_scope'
    where c.relkind in ('r', 'p')
    order by c.relname`.execute(pool);

  for (const table of tables) {
    const name = `capybara.${table.table}`;
    if (table.owner !== expectedOwner)
      return `${name} has unexpected owner ${table.owner}; expected ${expectedOwner}`;
    if (table.command === null) return `${name} is missing its org_scope policy`;
    if (!table.active) return `row level security is not enabled and forced on ${name}`;
    if (table.command !== "*") return `${name} org_scope policy must apply to ALL commands`;
    if (
      table.hasOtherFunctions ||
      !matchesOrgScopePredicate(table.using) ||
      !matchesOrgScopePredicate(table.withCheck)
    )
      return `${name} org_scope policy must use the kernel rls_admits(org_id) predicate for USING and WITH CHECK`;
    if (table.nullableEventOrg) return "capybara.conversation_events.org_id must be NOT NULL";
  }
  return undefined;
}
