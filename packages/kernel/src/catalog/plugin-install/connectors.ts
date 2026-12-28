import type { Connector, ConnectorTemplateFile } from "@capybara-hq/plugin-sdk";
import { ApiError } from "../../errors.js";
import { setupNeed } from "../../tools/connector-setup.js";
import {
  type ConnectorDetail,
  type CreateConnectorInput,
  destinationWideningRefused,
  type ToolIssue,
} from "../../tools/connectors.service.js";
import { templateEndpointMoves } from "../../tools/editable-endpoint.js";
import { findConnectorIn, templateConnectorInput } from "../catalog-content.js";
import { connectorTemplateState } from "../component-state.js";
import { oweTemplateConnectors } from "../template-connector-jobs.js";
import { fail, isDcr, personalWithoutCredential } from "./helpers.js";
import type { PluginInstallHost } from "./host.js";
import { type ConnectorInstallInput, type InstallActorOpts, UUID_RE } from "./types.js";

/**
 * The org's live connectors made from one of the item's connector templates, oldest first
 * (`templateId` picks one): an uninstall keeps a connector its agents use, and the plugin's next
 * switch-on reuses it.
 */
export async function queryLiveTemplateConnectors(
  host: PluginInstallHost,
  orgId: string,
  itemId: string,
  templateId?: string,
): Promise<{ templateId: string; connectorId: string }[]> {
  let q = host.db
    .selectFrom("connectors as c")
    .innerJoin("platform_connector_templates as p", "p.id", "c.platform_template_id")
    .select(["p.template_id", "c.id"])
    .where("c.org_id", "=", orgId)
    .where("c.deleted_at", "is", null)
    .where("p.catalog_item_id", "=", itemId);
  if (templateId !== undefined) q = q.where("p.template_id", "=", templateId);
  const rows = await q.orderBy("c.created_at").orderBy("c.id").execute();
  return rows.map((r) => ({ templateId: r.template_id, connectorId: r.id }));
}

/** {@link queryLiveTemplateConnectors} for one template. */
export async function queryLiveTemplateConnector(
  host: PluginInstallHost,
  orgId: string,
  itemId: string,
  templateId: string,
): Promise<string | undefined> {
  const [row] = await host.liveTemplateConnectors(orgId, itemId, templateId);
  return row?.connectorId;
}

/**
 * The org's connector templates it already has a live connector for, by template id: the install
 * takes that connector back instead of creating one.
 */
export async function queryConnectedTemplates(
  host: PluginInstallHost,
  orgId: string,
  itemId: string,
): Promise<Set<string>> {
  const rows = await host.liveTemplateConnectors(orgId, itemId);
  return new Set(rows.map((r) => r.templateId));
}

/** Rebases install-input and create validation paths under `config` (`name` stays). */
function rebaseTemplateValidationError(e: unknown, at: string): unknown {
  if (!(e instanceof ApiError) || e.code !== "validation_failed" || !e.details) return e;
  return new ApiError(
    e.code,
    e.message,
    e.details.map((d) => {
      const path = (d as { path?: unknown }).path;
      if (typeof path !== "string") return d;
      const rest = path === at || path.startsWith(`${at}.`) ? path.slice(at.length + 1) : path;
      if (!/^(slug|credential|endpoint|client)(\.|$)/.test(rest)) {
        return rest === path ? d : { ...(d as object), path: rest };
      }
      return { ...(d as object), path: `config.${rest}` };
    }),
  );
}

/**
 * One more connector from a platform connector template on in the org (rulings P4-7, P4-T6-8;
 * `POST …/connector-templates/:templateId/connectors`).
 */
export async function addTemplateConnectorFlow(
  host: PluginInstallHost,
  orgId: string,
  actor: string,
  templateId: string,
  input: { name?: string | undefined; config: Omit<ConnectorInstallInput, "name"> },
  opts: InstallActorOpts & {
    /**
     * The Platform tool or an API token: endpoint values that move the destination off the
     * template's reviewed preset are refused (`connector.destination_widening_not_allowed`).
     */
    onlyNarrows?: boolean;
  } = {},
): Promise<{ connector: ConnectorDetail; issues: ToolIssue[] }> {
  const notFound = () =>
    new ApiError(
      "component.not_found",
      "The connector template does not exist or is not available in this organization",
    );
  if (!UUID_RE.test(templateId)) throw notFound();
  // read here to fail early, and again under the org lock by the create (`mustBeOn`)
  const state = await connectorTemplateState(host.db, orgId, templateId);
  if (state === "absent") throw notFound();
  if (state === "off") {
    throw new ApiError(
      "component.off",
      "This connector template is off in this organization; switch it (or its plugin) on first",
    );
  }
  const row = await host.db
    .selectFrom("platform_connector_templates as t")
    .innerJoin("catalog_items as i", "i.id", "t.catalog_item_id")
    .leftJoin("plugin_installs as a", (j) =>
      j
        .onRef("a.item_id", "=", "t.catalog_item_id")
        .on("a.org_id", "=", orgId)
        .on("a.version", "is not", null),
    )
    .select([
      "t.template_id",
      "t.catalog_item_id",
      "t.file",
      "i.name",
      "i.latest_version",
      "a.version",
    ])
    .where("t.id", "=", templateId)
    .executeTakeFirstOrThrow();
  const ct = { id: row.template_id, file: row.file as ConnectorTemplateFile };
  if (
    opts.onlyNarrows &&
    templateEndpointMoves(
      ct.file.template.endpoint,
      ct.file.template.editableEndpoint ?? [],
      input.config.endpoint,
    )
  ) {
    throw destinationWideningRefused();
  }
  const at = `connectors.${ct.id}`;
  const display = ct.file.displayName?.en ?? ct.id;
  // a slug given by the caller is theirs (409 when taken); otherwise the create picks the first
  // free default under the org lock, after its outbound calls (no retry repeats them)
  const defaulted = input.config.slug === undefined;
  let ci: CreateConnectorInput;
  try {
    ci = templateConnectorInput(
      host.templateDeps(),
      ct.file.template,
      {
        itemId: row.catalog_item_id,
        version: row.version ?? row.latest_version,
        templateId: ct.id,
      },
      { ...input.config, ...(input.name !== undefined && { name: input.name }) },
      display,
      at,
    );
    // as on the connectors page's own create, the org-level input is required here
    const need = setupNeed(ci.auth);
    if (need !== undefined && ci.credential === undefined) {
      throw fail(
        `${at}.${need}`,
        need === "client"
          ? "This connector template needs an OAuth client"
          : "This connector template needs an org credential",
      );
    }
  } catch (e) {
    throw rebaseTemplateValidationError(e, at);
  }
  ci = {
    ...ci,
    template: ci.template && { ...ci.template, mustBeOn: true },
    ...(defaulted && {
      slugDefault: { display, ...(input.name !== undefined && { name: input.name }) },
    }),
  };
  try {
    // a personal static template without the creator's own credential: created ready with no
    // credential and no tool list, its members connect their own (plugin pages spec §5.2.1); a
    // dcr template registers its client on the first connect, as an install's (ruling R16)
    if (personalWithoutCredential(ci) || isDcr(ci)) {
      const id = await host.connectors.createDeferredIn(orgId, actor, ci, opts);
      await host.recordOnLiveInstall(orgId, row.catalog_item_id, id, ct.id);
      return { connector: await host.connectors.get(orgId, id, actor), issues: [] };
    }
    const r = await host.connectors.create(orgId, actor, ci, opts.actorTokenId, opts.auditDetail);
    await host.recordOnLiveInstall(orgId, row.catalog_item_id, r.connector.id, ct.id);
    return r;
  } catch (e) {
    throw rebaseTemplateValidationError(e, at);
  }
}

/**
 * The connector of a platform connector template an org admin just switched on (plugin pages
 * spec §5.2.2: a template switched on later creates its connector under the install rule), in
 * the switch's transaction.
 */
export async function createSwitchedOnTemplateConnectorFlow(
  host: PluginInstallHost,
  orgId: string,
  actor: string | null,
  platformTemplateId: string,
  opts: InstallActorOpts & { deferUnavailable?: boolean } = {},
): Promise<string | undefined> {
  const row = await host.db
    .selectFrom("platform_connector_templates as t")
    .innerJoin("plugin_installs as a", (j) =>
      j
        .onRef("a.item_id", "=", "t.catalog_item_id")
        .on("a.org_id", "=", orgId)
        .on("a.version", "is not", null),
    )
    .select(["t.template_id", "t.catalog_item_id", "t.file", "a.version"])
    .where("t.id", "=", platformTemplateId)
    .where("t.deleted_at", "is", null)
    .executeTakeFirst();
  if (row?.catalog_item_id == null || row.version === null) return undefined;
  const itemId = row.catalog_item_id;
  if ((await host.liveTemplateConnector(orgId, itemId, row.template_id)) !== undefined) {
    return undefined;
  }
  const ct = { id: row.template_id, file: row.file as ConnectorTemplateFile };
  const { plugin, connector } = ct.file.template;
  // Only a missing provider prevents validation. A loaded one still checks the preset
  // and version before an org switch can defer creation.
  const ci =
    opts.deferUnavailable && !findConnectorIn(host.registry, plugin, connector)
      ? undefined
      : host.planConnector(actor, { itemId, version: row.version }, ct, "", undefined);
  if (
    ci === undefined ||
    (opts.deferUnavailable && !(await host.connectors.kindAvailable(orgId, connector)))
  ) {
    await oweTemplateConnectors(host.outbox, host.db, orgId);
    return undefined;
  }
  const connectorId = await host.connectors.createDeferredIn(orgId, actor, ci, opts);
  await host.recordTemplateConnectorIn(orgId, itemId, connectorId, ct.id);
  return connectorId;
}

/**
 * Records a connector made from one of the item's connector templates on the org's live install,
 * in the caller's transaction. True when such an install exists.
 */
export async function recordTemplateConnectorFlow(
  host: PluginInstallHost,
  orgId: string,
  itemId: string,
  connectorId: string,
  templateId: string,
): Promise<boolean> {
  const install = await host.db
    .selectFrom("plugin_installs")
    .select("id")
    .where("org_id", "=", orgId)
    .where("item_id", "=", itemId)
    .where("version", "is not", null)
    .executeTakeFirst();
  if (!install) return false;
  await host.db
    .insertInto("plugin_install_components")
    .values({
      install_id: install.id,
      kind: "connector",
      ref: connectorId,
      created: true,
      skill_version: null,
      template_id: templateId,
    })
    .onConflict((oc) => oc.columns(["install_id", "kind", "ref"]).doNothing())
    .execute();
  return true;
}

/**
 * Records a connector made from a plugin's template on the org's live install of that plugin,
 * when there is one, under the org lock (so an uninstall in between is seen).
 */
export async function recordOnLiveInstallFlow(
  host: PluginInstallHost,
  orgId: string,
  itemId: string,
  connectorId: string,
  templateId: string,
): Promise<void> {
  await host.orgLock.lock(orgId);
  await host.recordTemplateConnectorIn(orgId, itemId, connectorId, templateId);
}

/** The `connector@1` implementations loaded on this replica, by extension and kind. */
export function listLoadedConnectors(host: PluginInstallHost): { plugin: string; kind: string }[] {
  return host.registry
    .list("connector")
    .map((e) => ({ plugin: e.plugin, kind: (e.impl as Connector | undefined)?.kind }))
    .filter((c): c is { plugin: string; kind: string } => typeof c.kind === "string");
}

/** The connector kinds an extension provides (the `connector@1` implementations loaded on this replica). */
export function listConnectorKindsOf(host: PluginInstallHost, plugin: string): string[] {
  return host.registry
    .list("connector")
    .filter((e) => e.plugin === plugin)
    .map((e) => (e.impl as Connector | undefined)?.kind)
    .filter((k): k is string => typeof k === "string");
}
