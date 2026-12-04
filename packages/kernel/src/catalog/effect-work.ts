import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { asPlatform } from "../infra/database/org-scope.js";
import type { OutboxService } from "../infra/outbox/outbox.service.js";

export const PLUGIN_EFFECT_QUEUE = "cap-kernel-plugin-effects";
export const PLUGIN_EFFECT_JOB = "plugin-effect";
export const EFFECT_CANDIDATES_LOCK = "capybara.plugin-effect-candidates";

type Pair = { item_id: string; org_id: string; generation: string };
export type EffectJob = { kind: "chunk"; itemId: string; orgIds: [string] };
type Outbox = Pick<OutboxService, "addMany">;

const pairPrefix = (itemId: string, orgId: string) => `${itemId}-${orgId}-`;

export function effectGeneration(jobId: string, { itemId, orgIds }: EffectJob): string {
  const orgId = orgIds[0];
  const prefix = pairPrefix(itemId, orgId);
  const generation = jobId.slice(prefix.length);
  if (
    orgIds.length !== 1 ||
    !orgId ||
    !jobId.startsWith(prefix) ||
    jobId.includes(":") ||
    !/^[1-9][0-9]{0,18}$/.test(generation) ||
    BigInt(generation) > 9223372036854775807n
  ) {
    throw new Error("invalid plugin effect job id");
  }
  return generation;
}

async function owePairs(outbox: Outbox, pairs: readonly Pair[]): Promise<void> {
  await outbox.addMany<EffectJob>(
    pairs.map(({ item_id: itemId, org_id: orgId, generation }) => ({
      queue: PLUGIN_EFFECT_QUEUE,
      name: PLUGIN_EFFECT_JOB,
      jobId: `${pairPrefix(itemId, orgId)}${generation}`,
      data: { kind: "chunk", itemId, orgIds: [orgId] },
      orgId,
    })),
  );
}

type EffectMutation =
  | {
      itemIds: readonly string[];
      previousOrgs?: readonly string[];
      orgId?: string;
      includeDependents?: boolean;
    }
  | { orgId: string };

/** Selects sparse intent or ownership first. Only an all-scope root needs the org census. */
export async function oweEffectWork(
  outbox: Outbox,
  db: KernelSchemaDb,
  mutation: EffectMutation,
): Promise<void> {
  const itemIds = "itemIds" in mutation ? [...mutation.itemIds] : null;
  if (itemIds?.length === 0) return;
  const previousOrgs = "itemIds" in mutation ? [...(mutation.previousOrgs ?? [])] : [];
  const orgId = mutation.orgId ?? null;
  const includeDependents = !("itemIds" in mutation) || mutation.includeDependents !== false;
  // org-filter: deployment-wide effect candidates derived from a single committed intent graph.
  await asPlatform("Select affected plugin effect pairs", async () => {
    const { rows } = await sql<Pair>`
      WITH RECURSIVE affected(id) AS (
        SELECT id FROM capybara.catalog_items
        WHERE (${itemIds}::uuid[] IS NULL OR id = ANY(${itemIds}::uuid[]))
        UNION
        SELECT edge.item_id
        FROM capybara.catalog_dependency_edges AS edge
        JOIN affected ON affected.id = edge.dependency_item_id
        WHERE ${includeDependents}::boolean
      ), subjects AS (
        SELECT item.id, item.scope, item.owner_org_id, item.shareable, item.deleted_at
        FROM affected
        JOIN capybara.catalog_items AS item USING (id)
        WHERE NOT item.builtin
      ), candidates(item_id, org_id) AS (
        SELECT subjects.id, org.id
        FROM subjects CROSS JOIN capybara.orgs AS org
        WHERE subjects.scope = 'all' AND subjects.deleted_at IS NULL
          AND (subjects.owner_org_id IS NULL OR subjects.owner_org_id = org.id OR subjects.shareable)
          AND (${orgId}::text IS NULL OR org.id = ${orgId})
        UNION
        SELECT named.item_id, named.org_id
        FROM capybara.catalog_item_scope_orgs AS named
        JOIN subjects ON subjects.id = named.item_id
        UNION
        SELECT choice.item_id, choice.org_id
        FROM capybara.catalog_item_org_switches AS choice
        JOIN subjects ON subjects.id = choice.item_id
        UNION
        SELECT template.catalog_item_id, org.id
        FROM capybara.platform_connector_templates AS template
        JOIN subjects ON subjects.id = template.catalog_item_id
        CROSS JOIN capybara.orgs AS org
        WHERE template.scope_mode = 'own' AND template.scope = 'all'
          AND template.deleted_at IS NULL AND NOT template.disabled
          AND (template.owner_org_id IS NULL OR template.owner_org_id = org.id OR template.shareable)
          AND (${orgId}::text IS NULL OR org.id = ${orgId})
        UNION
        SELECT template.catalog_item_id, named.org_id
        FROM capybara.platform_connector_templates AS template
        JOIN subjects ON subjects.id = template.catalog_item_id
        JOIN capybara.component_scope_orgs AS named
          ON named.kind = 'connector_template' AND named.component_id = template.id
        UNION
        SELECT template.catalog_item_id, choice.org_id
        FROM capybara.platform_connector_templates AS template
        JOIN subjects ON subjects.id = template.catalog_item_id
        JOIN capybara.component_org_switches AS choice
          ON choice.kind = 'connector_template' AND choice.component_id = template.id
        UNION
        SELECT inst.item_id, inst.org_id
        FROM capybara.plugin_installs AS inst
        JOIN subjects ON subjects.id = inst.item_id
        UNION
        SELECT work.item_id, work.org_id
        FROM capybara.plugin_effect_work AS work
        JOIN subjects ON subjects.id = work.item_id
        WHERE work.state = 'pending'
        UNION
        SELECT subjects.id, old.org_id
        FROM subjects CROSS JOIN unnest(${previousOrgs}::text[]) AS old(org_id)
      )
      INSERT INTO capybara.plugin_effect_work (item_id, org_id, generation, state, generation_started_at, updated_at)
      SELECT candidate.item_id, candidate.org_id, 1, 'pending',
             statement_timestamp(), statement_timestamp()
      FROM candidates AS candidate
      JOIN capybara.orgs AS org ON org.id = candidate.org_id AND org.deleted_at IS NULL
      WHERE ${orgId}::text IS NULL OR candidate.org_id = ${orgId}
      ORDER BY candidate.item_id, candidate.org_id
      ON CONFLICT (item_id, org_id) DO UPDATE
        SET generation = plugin_effect_work.generation + 1,
            state = 'pending',
            generation_started_at = EXCLUDED.generation_started_at,
            updated_at = EXCLUDED.updated_at
        -- Multiple writes in the same transaction owe its final state once.
        WHERE plugin_effect_work.xmin <> pg_current_xact_id()::xid
      RETURNING item_id, org_id, generation
    `.execute(db);
    await owePairs(outbox, rows);
  });
}

/** Re-owes the same generation if a worker did not settle it. */
export async function recoverEffectWork(outbox: Outbox, db: KernelSchemaDb): Promise<void> {
  // org-filter: deployment-wide stale effect pairs; the job itself enters the pair's org scope.
  await asPlatform("Recover stale plugin effect pairs", async () => {
    const { rows } = await sql<Pair>`
      WITH stale AS (
        SELECT item_id, org_id FROM capybara.plugin_effect_work
        WHERE state = 'pending' AND updated_at < statement_timestamp() - INTERVAL '2 minutes'
        ORDER BY updated_at, item_id, org_id
        LIMIT 100
        FOR UPDATE SKIP LOCKED
      )
      UPDATE capybara.plugin_effect_work AS work SET updated_at = statement_timestamp()
      FROM stale WHERE work.item_id = stale.item_id AND work.org_id = stale.org_id
      RETURNING work.item_id, work.org_id, work.generation
    `.execute(db);
    await owePairs(outbox, rows);
  });
}

/** Resolve a deployed extension's live catalog item before owing its affected pairs. */
export async function oweDeployedExtensionSync(
  outbox: Outbox,
  db: KernelSchemaDb,
  extensionName: string,
): Promise<void> {
  const item = await db
    .selectFrom("catalog_items")
    .select("id")
    .where("name", "=", extensionName)
    .where("deleted_at", "is", null)
    .where("builtin", "=", false)
    .executeTakeFirst();
  if (item) await oweEffectWork(outbox, db, { itemIds: [item.id] });
}
