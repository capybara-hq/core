import {
  DEVICE_ACCESS_KEY_PREFIX,
  DEVICE_HOST_KEY_PREFIX,
  DIAL_IN_KEY_PREFIX,
} from "@capybara-hq/plugin-sdk";
import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";
import { type Expression, type RawBuilder, sql } from "kysely";
import { z } from "zod";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { freshReplica, grantReachesOrg, liveGrant, servesKey } from "./approved-permissions.js";
import { effectiveRealms, grantHostServices, type RevisionGrant } from "./revision-grants.js";

type Revision = {
  package_sha: string | null;
  config_version: string | null;
  config_digest: string | null;
};

type HostGrant = Pick<
  RevisionGrant,
  "state" | "keys" | "disabledKeys" | "retiredKeys" | "realms" | "retiredForcing"
>;

// A draining package cannot borrow a successor's approval. A config
// revision has no install pointer and must still have a serving replica.
function currentGrants(
  db: KernelSchemaDb,
  orgId: string,
  plugin: string | Expression<string>,
  keys: string[],
  configArchive?: RawBuilder<unknown>,
) {
  const eligible = db
    .selectFrom("extension_revision_grants as g")
    .select([
      "g.plugin",
      "g.version",
      "g.sha512",
      "g.generation",
      "g.state",
      "g.keys",
      "g.disabled_keys",
      "g.retired_keys",
      "g.realms",
      "g.retired_forcing",
    ])
    .where("g.plugin", "=", plugin)
    .where(liveGrant)
    .where((eb) => grantReachesOrg(eb, orgId))
    .where((eb) => eb.and(keys.map((key) => servesKey(key))));
  let config = db
    .selectFrom("extension_replica_status as r")
    .select("r.plugin")
    .where("r.plugin", "=", plugin)
    .where("r.source", "=", "config")
    .where("r.state", "!=", "unloaded")
    .where((eb) => freshReplica(eb, "r"))
    .where(sql<boolean>`r.serving_sha512=g.sha512`);
  // A config archive has both digests. One fresh replica must serve the pair.
  if (configArchive)
    config = config.where(sql<boolean>`r.serving_sha256 IS NOT DISTINCT FROM ${configArchive}`);
  return sql`
    SELECT g.*,inst.sha256 AS package_sha
    FROM (${eligible}) g
    LEFT JOIN capybara.extension_installs inst ON inst.name=g.plugin
    LEFT JOIN capybara.extension_packages pkg ON pkg.name=g.plugin AND pkg.sha256=inst.sha256
    WHERE (inst.desired_state='enabled' AND inst.version=g.version
      AND pkg.version=g.version AND pkg.sha512=g.sha512
      AND inst.approved_version=g.version AND inst.approved_sha512=g.sha512
      AND inst.approved_generation=g.generation)
      OR (inst.name IS NULL AND EXISTS (${config}))
  `;
}

/** Personal start reviews also apply to providers with their own dial-in
 * protocol. An observation still requires the exact device protocol below. */
export function approvedPersonalProvider(
  db: KernelSchemaDb,
  orgId: string,
  plugin: Expression<string>,
) {
  const active = currentGrants(db, orgId, plugin, ["provides:device-provider@2"]);
  return sql<boolean>`EXISTS (SELECT 1 FROM (${active}) g
    CROSS JOIN LATERAL jsonb_array_elements_text(g.keys) k(key)
    WHERE starts_with(k.key,${DIAL_IN_KEY_PREFIX}) AND ${servesKey(sql`k.key`)})`;
}

export function approvedDialInProvider(db: KernelSchemaDb, orgId: string, plugin: string) {
  const active = currentGrants(db, orgId, plugin, [
    "provides:device-provider@2",
    DIAL_IN_KEY_PREFIX + DEVICE_DIAL_IN_PROTOCOL,
  ]);
  return sql<boolean>`EXISTS (${active})`;
}

/** Resolve one placement under the same snapshot as its exact revision grant. */
export async function approvedHostService<T extends Revision>(
  db: KernelSchemaDb,
  orgId: string,
  plugin: string,
  service: string,
  placement: RawBuilder<T>,
): Promise<T | undefined> {
  const [current] = await approvedHostPlacements(db, orgId, plugin, service, placement, 1);
  return current;
}

/** Caller supplies a bounded set of placements and rejects any duplicate identity. */
export async function approvedHostPlacements<T extends Revision>(
  db: KernelSchemaDb,
  orgId: string,
  plugin: string,
  service: string,
  placement: RawBuilder<T>,
  limit: number,
): Promise<T[]> {
  const { rows } = await sql<{ placement: T; approval: HostGrant }>`
    ${hostPlacements(db, orgId, plugin, service, placement)}
    LIMIT ${limit + 1}
  `.execute(db);
  if (rows.length > limit) return [];
  return rows
    .filter((row) => grantHostServices(row.approval).includes(service))
    .map((row) => row.placement);
}

function hostPlacements(
  db: KernelSchemaDb,
  orgId: string,
  plugin: string,
  service: string,
  placement: RawBuilder<Revision>,
  localReadColumns?: RawBuilder<unknown>,
) {
  const keys = [DEVICE_ACCESS_KEY_PREFIX + service, DEVICE_HOST_KEY_PREFIX + service];
  if (localReadColumns) keys.push("provides:conversation-target@1");
  const archive = localReadColumns ? sql`target.package_sha` : undefined;
  const active = currentGrants(db, orgId, plugin, keys, archive);
  return sql`
    SELECT to_jsonb(target) AS placement,jsonb_build_object(
      'state',g.state,'keys',g.keys,'disabledKeys',g.disabled_keys,'retiredKeys',g.retired_keys,
      'realms',g.realms,'retiredForcing',g.retired_forcing) AS approval
    ${localReadColumns ?? sql``}
    FROM (${placement}) target
    JOIN ${archive ? sql`LATERAL` : sql``} (${active}) g ON (
      (target.package_sha=g.package_sha AND target.config_version IS NULL AND target.config_digest IS NULL)
      OR (${archive ? sql`` : sql`target.package_sha IS NULL AND`} g.package_sha IS NULL
        AND target.config_version=g.version AND target.config_digest=g.sha512))
  `;
}

const keys = z.array(z.string().regex(/\S/));
const forcing = z.strictObject({ server: keys, browser: keys, device: keys }).partial();
const hostApproval = z.object({
  keys,
  disabledKeys: keys,
  retiredKeys: keys,
  realms: forcing,
  retiredForcing: forcing,
});
const localGrant = z.strictObject({
  generation: z.number().int().positive(),
  realm: z.enum(["isolated", "in-process"]),
  sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
  version: z
    .string()
    .min(1)
    .refine((version) => version.trim() === version),
  sha512: z.string().regex(/^[0-9a-f]{128}$/),
});

export type LocalSessionGrant = z.infer<typeof localGrant>;

/** An active read needs the target and host permissions of the very same review.
 * Compare JSONB directly so a malformed stamp cannot be coerced into a generation. */
export async function approvedLocalSessionPlacement<T extends Revision>(
  db: KernelSchemaDb,
  orgId: string,
  placement: RawBuilder<T>,
): Promise<{ placement: T; grant: LocalSessionGrant } | undefined> {
  const rows = await approvedLocalPlans(db, orgId, placement, 2);
  return rows.length === 1 ? validatedLocalPlan(rows[0]) : undefined;
}

/** The input folds unloaded matches by location and authority before checking
 * the exact same host grant as a single session, with no placement required. */
export async function approvedLocalStartPlans<T extends Revision>(
  db: KernelSchemaDb,
  orgId: string,
  plans: RawBuilder<T>,
): Promise<T[]> {
  const rows = await approvedLocalPlans(db, orgId, plans);
  return rows.flatMap((row) => validatedLocalPlan(row)?.placement ?? []);
}

type LocalPlan<T> = {
  placement: T;
  approval: HostGrant;
  grant_identity: unknown;
  matches: boolean;
};

async function approvedLocalPlans<T extends Revision>(
  db: KernelSchemaDb,
  orgId: string,
  placement: RawBuilder<T>,
  limit?: number,
) {
  const columns = sql`,jsonb_build_object(
    'generation',g.generation,'realm',target.local_read_grant->'realm',
    'sha256',g.package_sha,'version',g.version,'sha512',g.sha512) AS grant_identity,
    target.local_read_grant=jsonb_build_object(
      'generation',g.generation,'realm',target.local_read_grant->'realm') AS matches`;
  const { rows } = await sql<LocalPlan<T>>`
    ${hostPlacements(db, orgId, "local-agents", "agents", placement, columns)}
    ${limit ? sql`LIMIT ${limit}` : sql``}
  `.execute(db);
  return rows;
}

function validatedLocalPlan<T>(row: LocalPlan<T> | undefined) {
  if (!row?.matches || !hostApproval.safeParse(row.approval).success) return;
  const grant = localGrant.safeParse(row.grant_identity);
  if (!grant.success || !grantHostServices(row.approval).includes("agents")) return;
  // Match server placement: effectiveRealms requires the live full-access key and
  // at least one reviewed reason left after retirement. Host isolation is only one reason.
  if (grant.data.realm === "in-process" && !effectiveRealms(row.approval).server) return;
  return { placement: row.placement, grant: grant.data };
}
