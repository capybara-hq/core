import {
  DEVICE_ACCESS_KEY_PREFIX,
  DEVICE_HOST_KEY_PREFIX,
  DIAL_IN_KEY_PREFIX,
} from "@capybara-hq/plugin-sdk";
import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";
import { type RawBuilder, sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { freshReplica, grantReachesOrg, liveGrant, servesKey } from "./approved-permissions.js";
import { grantHostServices, type RevisionGrant } from "./revision-grants.js";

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
function currentGrants(db: KernelSchemaDb, orgId: string, plugin: string, keys: string[]) {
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
  const config = db
    .selectFrom("extension_replica_status as r")
    .select("r.plugin")
    .where("r.plugin", "=", plugin)
    .where("r.source", "=", "config")
    .where("r.state", "!=", "unloaded")
    .where((eb) => freshReplica(eb, "r"))
    .where(sql<boolean>`r.serving_sha512=g.sha512`);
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
  const active = currentGrants(db, orgId, plugin, [
    DEVICE_ACCESS_KEY_PREFIX + service,
    DEVICE_HOST_KEY_PREFIX + service,
  ]);
  const { rows } = await sql<{ placement: T; approval: HostGrant }>`
    SELECT to_jsonb(target) AS placement,jsonb_build_object(
      'state',g.state,'keys',g.keys,'disabledKeys',g.disabled_keys,'retiredKeys',g.retired_keys,
      'realms',g.realms,'retiredForcing',g.retired_forcing) AS approval
    FROM (${placement}) target
    JOIN (${active}) g ON (
      (target.package_sha=g.package_sha AND target.config_version IS NULL AND target.config_digest IS NULL)
      OR (target.package_sha IS NULL AND g.package_sha IS NULL
        AND target.config_version=g.version AND target.config_digest=g.sha512))
    LIMIT ${limit + 1}
  `.execute(db);
  if (rows.length > limit) return [];
  return rows
    .filter((row) => grantHostServices(row.approval).includes(service))
    .map((row) => row.placement);
}
