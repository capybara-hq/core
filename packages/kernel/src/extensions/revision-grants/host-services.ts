import { sql } from "kysely";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import {
  oweHostServicesStopOfExtension,
  oweHostServicesStopOfProvider,
} from "../../device-access/host-service-stop.js";
import { providerOrgs } from "../../device-access/provider-intent.js";
import { asPlatform } from "../../infra/database/org-scope.js";
import { UNQUALIFIED_DEVICE_PROVIDER } from "../execution-realm.js";
import type { ExtensionRevisionGrantsHost } from "./host.js";
import { grantHostServices, hostServicesByKey, inScope, isLive } from "./model.js";
import { hydrateGrant, queryLiveRow, revisionIs, selectGrants } from "./queries.js";
import {
  type GrantRow,
  type GrantUpdateSet,
  type HostKeyGrant,
  type RevisionGrant,
  RevisionGrantError,
  type RevisionIdentity,
} from "./types.js";

/**
 * Whether the plugin may be running `revision` now: it is the install's approved or candidate
 * revision, or a replica reports serving it; a plugin with no install record (config-declared)
 * may run any revision it has a grant for. Host service stops are keyed by plugin, so a grant
 * change owes them only for a revision that may run: revoking another revision's grant leaves
 * the running one's services alone.
 */
async function mayRunRevision(db: KernelSchemaDb, revision: RevisionIdentity): Promise<boolean> {
  const install = await db
    .selectFrom("extension_installs")
    .select(["approved_version", "approved_sha512", "candidate_version", "candidate_sha512"])
    .where("name", "=", revision.plugin)
    .executeTakeFirst();
  if (install === undefined) return true;
  if (
    (install.approved_version === revision.version &&
      install.approved_sha512 === revision.sha512) ||
    (install.candidate_version === revision.version && install.candidate_sha512 === revision.sha512)
  )
    return true;
  const serving = await db
    .selectFrom("extension_replica_status")
    .select("replica_id")
    .where("plugin", "=", revision.plugin)
    .where("serving_sha512", "=", revision.sha512)
    .executeTakeFirst();
  return serving !== undefined;
}

/**
 * When the plugin is a device provider (it serves devices): in each org where it serves live
 * devices and its extension intent is off after this change (read in the same transaction, so
 * another revision still serving keeps it on), owes their host services' stops and their
 * machines' close ({@link oweHostServicesStopOfProvider}): every such org when the grant stopped
 * being live (`lostLive`), else the orgs a narrowed named scope dropped. Nothing for a plugin
 * that serves no device. In the caller's transaction.
 */
async function oweLostProvider(
  host: ExtensionRevisionGrantsHost,
  before: Pick<RevisionGrant, "approvalScope">,
  after: RevisionGrant,
  lostLive: boolean,
  reason: string,
): Promise<void> {
  const plugin = after.revision.plugin;
  if (!lostLive && after.approvalScope.mode !== "named") return;
  for (const p of await providerOrgs(host.db, [plugin])) {
    if (p.on) continue;
    const dropped =
      inScope(before.approvalScope, p.orgId) && !inScope(after.approvalScope, p.orgId);
    if (lostLive || dropped)
      await oweHostServicesStopOfProvider(
        host.db,
        host.outbox,
        p.orgId,
        plugin,
        reason,
        "platform-provider",
      );
  }
}

/**
 * Owes stops for host keys effective before the change but no longer covered, in every org (only
 * when the plugin may be running `after`'s revision, {@link mayRunRevision}), and,
 * when `after` narrowed its approval scope to named orgs, of those it still covers in the orgs
 * that left it (each org that runs one of the plugin's host services), and, for a device
 * provider, what its devices owe where it no longer serves them ({@link oweLostProvider}); in
 * the caller's transaction. Called with the plugin's grant row locked, so concurrent changes of one
 * grant owe in order.
 *
 * Browser delivery locks device -> permission authority -> machines -> network ledger ->
 * install -> package -> leaf grant -> named grant org -> catalog -> ordered ancestors.
 * Revocation and retirement each lock one existing grant per transaction, then mark
 * host services and lock their work bindings. Keep device reads unlocked and machine
 * closure in the outbox. Taking delivery's device, machine or ledger locks here would
 * reverse its order (see ServiceNetworkAuthority.provenance).
 */
export async function oweLostHostServices(
  host: ExtensionRevisionGrantsHost,
  before: HostKeyGrant & Pick<RevisionGrant, "approvalScope">,
  after: RevisionGrant,
  reason: string,
  unowedOnly = false,
): Promise<void> {
  const plugin = after.revision.plugin;
  const had = hostServicesByKey(before);
  const lostLive = isLive(before.state) && !isLive(after.state);
  const narrowed =
    isLive(before.state) && isLive(after.state) && after.approvalScope.mode === "named";
  if (
    (had.length === 0 && !lostLive && !narrowed) ||
    !(await mayRunRevision(host.db, after.revision))
  )
    return;
  await oweLostProvider(host, before, after, lostLive, reason);
  if (had.length === 0) return;
  const kept = new Set(grantHostServices(after));
  const lost = had.filter((service) => !kept.has(service));
  if (lost.length > 0)
    await oweHostServicesStopOfExtension(
      host.db,
      host.outbox,
      null,
      plugin,
      reason,
      lost,
      unowedOnly,
    );
  if (kept.size === 0 || after.approvalScope.mode !== "named") return;
  // org-filter: deployment-wide: the orgs where the plugin runs host services, to stop them in
  // the orgs a grant's narrowed approval scope no longer names
  const placed = await asPlatform("find the orgs running a plugin's host services", () =>
    host.db
      .selectFrom("device_host_services")
      .select("org_id")
      .distinct()
      .where("extension", "=", plugin)
      .execute(),
  );
  for (const { org_id } of placed)
    if (!inScope(after.approvalScope, org_id) && inScope(before.approvalScope, org_id))
      await oweHostServicesStopOfExtension(host.db, host.outbox, org_id, plugin, reason, [...kept]);
}

/**
 * The one update of a stored generation. Unless the generation is `superseded` (its caller
 * compares it with its successor), the host services it stopped covering are owed a stop here
 * ({@link oweLostHostServices}).
 */
export async function updateGrantRow(
  host: ExtensionRevisionGrantsHost,
  row: GrantRow,
  actor: string | null,
  set: GrantUpdateSet,
  opts: { superseded?: boolean } = {},
): Promise<RevisionGrant> {
  await host.db
    .updateTable("extension_revision_grants")
    .set({
      ...(set.state !== undefined && { state: set.state }),
      ...(set.revoked_by_keys !== undefined && { revoked_by_keys: set.revoked_by_keys }),
      ...(set.disabled_keys !== undefined && {
        disabled_keys: JSON.stringify(set.disabled_keys),
      }),
      ...(set.retired_keys !== undefined && { retired_keys: JSON.stringify(set.retired_keys) }),
      ...(set.retired_forcing !== undefined && {
        retired_forcing: JSON.stringify(set.retired_forcing),
      }),
      state_changed_by: actor,
      state_changed_at: sql<Date>`now()`,
    })
    .where(revisionIs(row))
    .where("generation", "=", row.generation)
    .execute();
  const stored = (await selectGrants(host.db)
    .where(revisionIs(row))
    .where("generation", "=", row.generation)
    .executeTakeFirst()) as GrantRow | undefined;
  if (!stored) throw new RevisionGrantError("not_found", "The grant is missing");
  const after = await hydrateGrant(host.db, stored);
  if (opts.superseded !== true) {
    const before = {
      state: row.state,
      keys: row.keys,
      disabledKeys: row.disabled_keys,
      retiredKeys: row.retired_keys,
      approvalScope: after.approvalScope,
    };
    await oweLostHostServices(host, before, after, `a revision grant ${after.state}`);
  }
  return after;
}

/**
 * Placement can become pending on upgrade without any grant write. Take the same install
 * row lock as promotion, then the live grant. Only one replica owes previously unmarked
 * placements. If a concurrent writer holds the install, periodic convergence checks again.
 */
export async function owePendingProviderStops(
  host: ExtensionRevisionGrantsHost,
  revision: RevisionIdentity,
  generation: number,
): Promise<void> {
  const install = await host.db
    .selectFrom("extension_installs")
    .select("name")
    .where("name", "=", revision.plugin)
    .where("approved_version", "=", revision.version)
    .where("approved_sha512", "=", revision.sha512)
    .where("approved_generation", "=", generation)
    .forUpdate()
    .skipLocked()
    .executeTakeFirst();
  if (!install) return;
  const row = await queryLiveRow(host.db, revision, "update");
  if (
    !row ||
    row.generation !== generation ||
    !row.realms.server?.includes(UNQUALIFIED_DEVICE_PROVIDER)
  )
    return;
  const live = await hydrateGrant(host.db, row);
  await oweLostHostServices(host, live, live, "pending device provider transport review", true);
}
