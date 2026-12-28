import type { ConnectorTemplateFile } from "@capybara-hq/plugin-sdk";
import { ApiError } from "../../errors.js";
import { setupNeed } from "../../tools/connector-setup.js";
import type { ConnectorAuth } from "../../tools/credentials.js";
import { agentsUsing, connectorsMadeFrom, connectorTemplatesOn } from "../component-state.js";
import type { PluginScope } from "../scope.js";
import { shippedOff, targetInvalid } from "./helpers.js";
import type { PlatformUpgradeHost } from "./host.js";
import type {
  ConnectorChange,
  ConnectorCreate,
  PlatformUpdateComponent,
  PlatformUpdateConnectorOrg,
  TargetContents,
  VersionRow,
} from "./types.js";

// org-filter: a named platform plugin queries its listed orgs across the deployment by item_id
async function loadListedOrgs(host: PlatformUpgradeHost, itemId: string): Promise<Set<string>> {
  const rows = await host.db
    .selectFrom("catalog_item_scope_orgs")
    .select("org_id")
    .where("item_id", "=", itemId)
    .execute();
  return new Set(rows.map((r) => r.org_id));
}

async function planFlippedTemplatesForOrg(
  host: PlatformUpgradeHost,
  orgId: string,
  itemId: string,
  ids: readonly string[],
  flipped: Map<string, boolean>,
  flippedIds: Map<string, string>,
  entry: (orgId: string) => PlatformUpdateConnectorOrg,
): Promise<string[]> {
  if (ids.length === 0) return [];
  const turnedOn: string[] = [];
  const before = await connectorTemplatesOn(host.db, orgId, itemId, ids);
  const after = await connectorTemplatesOn(host.db, orgId, itemId, ids, flipped);
  for (const id of ids) {
    const platformId = flippedIds.get(id) as string;
    if (after.has(id) && !before.has(id)) {
      turnedOn.push(id);
    } else if (before.has(id) && !after.has(id)) {
      const agents = await agentsUsing(host.db, orgId, "connector_template", [platformId]);
      const e = entry(orgId);
      e.turnedOff = [
        ...(e.turnedOff ?? []),
        {
          templateId: id,
          agents: agents.map((a) => ({ id: a.id, name: a.name })),
          connectorsKept: await connectorsMadeFrom(host.db, orgId, platformId),
        },
      ];
    }
  }
  return turnedOn;
}

async function planTurnedOnConnectorsForOrg(
  host: PlatformUpgradeHost,
  orgId: string,
  turnedOn: string[],
  has: Set<string>,
  toTemplates: TargetContents["templates"],
  deps: ReturnType<PlatformUpgradeHost["installer"]["templateDeps"]>,
  creates: ConnectorCreate[],
  deferred: Set<string>,
  entry: (orgId: string) => PlatformUpdateConnectorOrg,
): Promise<void> {
  for (const id of turnedOn.sort()) {
    if (has.has(id)) continue;
    const file = toTemplates.find((x) => x.id === id)?.file;
    if (file === undefined) continue;
    const t = file.template;
    // Decided here, not only at the confirm (ruling R27), with the checks the confirm runs:
    // the template's connector extension loaded on this replica (planning; the bootstrap's
    // first pass runs before the extensions load) and its kind available in the org (the
    // create's own check, `ConnectorsService.kindAvailable`). Otherwise it waits; the update
    // owes the org's template connector ensure, which creates it once both hold
    if (
      !deps.findConnector(t.plugin, t.connector) ||
      !(await host.connectors.kindAvailable(orgId, t.connector))
    ) {
      deferred.add(orgId);
      entry(orgId).deferred.push({
        templateId: id,
        displayName: file.displayName,
        kind: t.connector,
      });
      continue;
    }
    creates.push({ orgId, templateId: id, file });
    entry(orgId).created.push({
      templateId: id,
      displayName: file.displayName,
      setup: setupNeed(t.auth as unknown as ConnectorAuth) === undefined ? "ready" : "needs_config",
    });
  }
}

function validatePlannedCreates(
  host: PlatformUpgradeHost,
  itemId: string,
  version: string,
  creates: readonly ConnectorCreate[],
): void {
  // the connectors as the confirm plans them, checked now: a refusal shows in the preview as
  // a readable target refusal
  for (const id of new Set(creates.map((c) => c.templateId))) {
    const file = creates.find((c) => c.templateId === id)?.file as ConnectorTemplateFile;
    try {
      host.installer.planConnector(null, { itemId, version }, { id, file }, "", undefined);
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      throw targetInvalid(
        `Connector template ${id} of version ${version} cannot become a connector (${e.message}); fix the template and import a new version`,
        [
          {
            reason: "template_connector_invalid",
            template: id,
            code: e.code,
            ...(e.details !== undefined && { causeDetails: e.details }),
          },
        ],
      );
    }
  }
}

/**
 * Plans org connectors for an update: changed templates' connectors, templates turned on (their
 * connectors created or deferred) and templates turned off.
 */
export async function planOrgConnectors(
  host: PlatformUpgradeHost,
  item: { id: string; scope: PluginScope; builtin: boolean },
  to: VersionRow,
  components: readonly PlatformUpdateComponent[],
  toTemplates: TargetContents["templates"],
  connectors: readonly ConnectorChange[],
  flipped: Map<string, boolean>,
  flippedIds: Map<string, string>,
  appliedOrgs: readonly string[],
): Promise<{
  creates: ConnectorCreate[];
  deferredOrgs: string[];
  connectorOrgs: PlatformUpdateConnectorOrg[];
}> {
  const addedTemplates = components
    .filter((c) => c.kind === "connector_template" && c.change === "added")
    .map((c) => c.name)
    // an added template shipped off is on nowhere (no org can have switched it on yet)
    .filter((id) => {
      const f = toTemplates.find((x) => x.id === id)?.file;
      return item.builtin || f === undefined || !shippedOff(f);
    });
  const byOrg = new Map<string, PlatformUpdateConnectorOrg>();
  const entry = (orgId: string) => {
    const e = byOrg.get(orgId) ?? { orgId, connectors: [], created: [], deferred: [] };
    byOrg.set(orgId, e);
    return e;
  };
  for (const c of connectors) {
    entry(c.orgId).connectors.push({
      id: c.id,
      name: c.name,
      templateId: c.templateId,
      credentialsReset: c.credentialsReset,
    });
  }
  const creates: ConnectorCreate[] = [];
  /** The orgs with a deferred connector: the update owes their template connector ensure. */
  const deferred = new Set<string>();
  if (addedTemplates.length > 0 || flipped.size > 0) {
    // a named plugin still on in an org it no longer lists gets nothing new there (the scope
    // sync removes it)
    const listedOrgs =
      item.scope === "named" && !item.builtin ? await loadListedOrgs(host, item.id) : undefined;
    const ids = [...flipped.keys()].sort();
    const deps = host.installer.templateDeps();
    for (const orgId of appliedOrgs) {
      if (listedOrgs !== undefined && !listedOrgs.has(orgId)) continue;
      // a template the org already has a live connector from (one a switch-off kept) needs none
      const has = await host.installer.connectedTemplates(orgId, item.id);
      const turnedOn = [
        ...(await connectorTemplatesOn(host.db, orgId, item.id, addedTemplates)),
        ...(await planFlippedTemplatesForOrg(
          host,
          orgId,
          item.id,
          ids,
          flipped,
          flippedIds,
          entry,
        )),
      ];
      // A builtin plugin gets no connectors from an update until a design covers builtin
      // template connectors (ruling R28): it is on everywhere without an install
      if (item.builtin) continue;
      await planTurnedOnConnectorsForOrg(
        host,
        orgId,
        turnedOn,
        has,
        toTemplates,
        deps,
        creates,
        deferred,
        entry,
      );
    }
    validatePlannedCreates(host, item.id, to.version, creates);
  }
  const connectorOrgs = [...byOrg.values()]
    .map((e) => ({
      ...e,
      created: e.created.sort((a, b) => a.templateId.localeCompare(b.templateId)),
      deferred: e.deferred.sort((a, b) => a.templateId.localeCompare(b.templateId)),
      connectors: e.connectors.sort((a, b) =>
        `${a.templateId}\0${a.id}`.localeCompare(`${b.templateId}\0${b.id}`),
      ),
    }))
    .sort((a, b) => a.orgId.localeCompare(b.orgId));
  return { creates, deferredOrgs: [...deferred].sort(), connectorOrgs };
}
