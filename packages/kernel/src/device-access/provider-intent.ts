import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { assertWithdrawalComplete } from "../devices/withdrawal-fence.js";
import { isExtensionEnabled } from "../extensions/enabled.js";
import { extensionSourcesQuery } from "../extensions/plugin-items.js";
import { asPlatform, withOrgScope } from "../infra/database/org-scope.js";
import type { OutboxService } from "../infra/outbox/outbox.service.js";
import { oweHostServicesStopOfProvider } from "./host-service-stop.js";

/** A device provider in one org where it serves live devices, and whether it is on there. */
export interface ProviderOrg {
  orgId: string;
  plugin: string;
  on: boolean;
  scope?: "org-provider" | "platform-provider";
}

/**
 * The orgs where `plugins` serve live devices (only `orgId` when given), each with whether the
 * plugin's extension intent is on there now (`isExtensionEnabled`), read in the caller's
 * transaction. Read before a write that may switch a device provider off, then passed to
 * {@link oweWhereProviderWentOff} after it.
 */
export async function providerOrgs(
  db: KernelSchemaDb,
  plugins: readonly string[],
  orgId?: string,
): Promise<ProviderOrg[]> {
  if (plugins.length === 0) return [];
  const read = () =>
    db
      .selectFrom("devices")
      .select(["org_id", "provider"])
      .distinct()
      .where("provider", "in", [...plugins])
      .where("deleted_at", "is", null)
      .$if(orgId !== undefined, (q) => q.where("org_id", "=", orgId as string))
      .execute();
  const rows =
    orgId !== undefined
      ? await withOrgScope(orgId, read)
      : // org-filter: deployment-wide: the orgs where a device provider serves devices, each
        // checked and owed in its own org's scope below
        await asPlatform("find the orgs a device provider serves", read);
  const out: ProviderOrg[] = [];
  for (const r of rows) {
    if (r.provider === null) continue;
    const plugin = r.provider;
    const on = await withOrgScope(r.org_id, () => isExtensionEnabled(db, r.org_id, plugin));
    out.push({
      orgId: r.org_id,
      plugin,
      on,
      scope: orgId === undefined ? "platform-provider" : "org-provider",
    });
  }
  return out;
}

/** {@link providerOrgs} for the extensions of catalog item `itemId` (its extension sources). */
export async function providerOrgsOfItem(
  db: KernelSchemaDb,
  itemId: string,
  orgId?: string,
): Promise<ProviderOrg[]> {
  const sources = await db
    .selectFrom(extensionSourcesQuery(db).as("source"))
    .select("source.plugin")
    .where("source.item_id", "=", itemId)
    .execute();
  return providerOrgs(
    db,
    sources.map((s) => s.plugin),
    orgId,
  );
}

/**
 * Owes, in the caller's transaction, what a device provider switched off owes in each org of
 * `before` where it was on and its extension intent is off now
 * ({@link oweHostServicesStopOfProvider}): the stops of the host services on its devices and the
 * close of their machines. `reason` names the change.
 */
export async function oweWhereProviderWentOff(
  db: KernelSchemaDb,
  outbox: Pick<OutboxService, "add">,
  before: readonly ProviderOrg[],
  reason: string,
): Promise<void> {
  for (const p of before) {
    const on = await withOrgScope(p.orgId, () => isExtensionEnabled(db, p.orgId, p.plugin));
    if (!p.on && on) await assertWithdrawalComplete(db, p.plugin, p.orgId);
    if (p.on && !on)
      await oweHostServicesStopOfProvider(db, outbox, p.orgId, p.plugin, reason, p.scope);
  }
}
