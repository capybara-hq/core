"use client";

import {
  Callout,
  FormSection,
  ItemList,
  type ItemListRow,
  LinkButton,
  Switch,
  Text,
  TextLink,
  versionLabel,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { capabilitiesIn } from "../lib/extension-capabilities";
import { capabilityGroups, listedInOrg, type OrgExtension } from "../lib/extensions";
import type { OrgModelProvider } from "../lib/models";
import { adminExtensionHref, extensionHref } from "../lib/plugin-surface";
import { readinessQuery } from "../lib/query/shell";
import { useModelServiceStatus } from "./model-service-status";
import { ExtensionProblem, pluginHrefOf } from "./plugins/ExtensionTab";
import {
  type OrgExtensionActions,
  type OrgExtensionRow,
  useOrgExtensionActions,
} from "./useOrgExtensionActions";

const isModelProvider = (e: OrgExtension): boolean =>
  capabilitiesIn(capabilityGroups(e), "model").length > 0;

/**
 * The org's model services as its Models page lists them: the model providers among its extensions,
 * by the Plugins surface's rule ({@link listedInOrg}: not one whose plugin is not installed here).
 */
export const modelProvidersOf = (extensions: readonly OrgExtension[]): OrgExtension[] =>
  extensions.filter((e) => isModelProvider(e) && listedInOrg(e));

/**
 * Whether the org is offered model services whose plugin it has not installed (the Plugins page
 * enables them): the Models page then links there.
 */
export const moreModelPluginsIn = (extensions: readonly OrgExtension[]): boolean =>
  extensions.some((e) => isModelProvider(e) && !listedInOrg(e));

/**
 * The model services' switch on both model views: the same mutation and switch-off confirmation as
 * the Plugins surface's extension page (`useOrgExtensionActions`); configuration lives on that tab
 * ({@link extensionHref}). `problems` draws why a switch was refused.
 */
export function useOrgModelServiceActions(orgId: string, providers: readonly OrgExtension[]) {
  const actions = useOrgExtensionActions({
    orgId,
    canEdit: true,
    extensions: providers,
    onOpen: () => {},
  });
  const refused = actions.rows.filter((row) => row.problem !== undefined);
  return {
    ...actions,
    problems:
      refused.length === 0
        ? null
        : refused.map((row) =>
            row.problem === undefined ? null : (
              <ExtensionProblem
                key={row.ext.plugin}
                problem={row.problem}
                busy={actions.busy[row.ext.plugin] !== undefined}
                onForceDisable={actions.rowProps(row).onForceDisable}
                pluginHref={pluginHrefOf(row.ext)}
                name={row.label}
              />
            ),
          ),
  };
}

export function OrgModelServiceSwitch({
  row,
  actions,
}: {
  row: OrgExtensionRow;
  actions: OrgExtensionActions;
}) {
  const t = useTranslations("models.org.providers");
  return (
    <Switch
      label={t("enableLabel", { plugin: row.label })}
      checked={row.ext.enabled}
      disabled={actions.busy[row.ext.plugin] !== undefined || row.locked}
      onChange={(on) => void actions.toggle(row, on)}
    />
  );
}

export function OrgModelProviders({
  orgId,
  superAdmin,
  providers,
  catalog,
  morePlugins,
  capability = false,
}: {
  orgId: string;
  superAdmin: boolean;
  providers: OrgExtension[];
  catalog: OrgModelProvider[];
  /** The org is offered model plugins it has not installed: one line links to the Plugins page. */
  morePlugins: boolean;
  capability?: boolean;
}) {
  const t = useTranslations("models.org.providers");
  const te = useTranslations("extensions");
  const providerStatus = useModelServiceStatus();
  const fixable = useQuery(readinessQuery(orgId)).data?.modelProvider === "org_fixable";
  const actions = useOrgModelServiceActions(orgId, providers);
  const byPlugin = new Map(catalog.map((provider) => [provider.plugin, provider]));

  const listRows: ItemListRow[] = actions.rows.map((r) => {
    const plugin = r.ext.plugin;
    const provider = byPlugin.get(plugin);
    const platformLink =
      superAdmin &&
      r.unavailable &&
      r.ext.reason !== undefined &&
      r.ext.reason !== "loading" &&
      r.ext.reason !== "pending_migration";
    const status =
      r.unavailable || r.problem !== undefined
        ? {
            label: r.state.label,
            tone: r.state.tone === "fail" ? ("fail" as const) : ("accent" as const),
          }
        : !r.ext.enabled
          ? { label: te("disabled") }
          : provider !== undefined
            ? providerStatus(provider)
            : { label: r.state.label, ...(r.needsConfig ? { tone: "accent" as const } : {}) };
    return {
      id: plugin,
      mark: { text: r.label, image: r.ext.icon ?? provider?.icon ?? null },
      title: r.label,
      meta: `${plugin} · ${versionLabel(r.ext.version)}`,
      ...(r.ext.enabled && !r.unavailable
        ? {
            href: `${capability ? "/capabilities/models" : "/settings/models"}/${encodeURIComponent(plugin)}`,
          }
        : {}),
      status,
      actions: (
        <>
          {r.overrides && (
            // configured on the extension's tab of the Plugins surface (kept while a switch runs)
            <LinkButton
              density="dense"
              href={extensionHref(r.ext)}
              aria-label={t("configureLabel", { plugin: r.label })}
            >
              {t("configure")}
            </LinkButton>
          )}
          {platformLink && (
            <LinkButton density="dense" href={adminExtensionHref({ name: plugin })}>
              {te("openAdmin")}
            </LinkButton>
          )}
          {!capability && <OrgModelServiceSwitch row={r} actions={actions} />}
        </>
      ),
    };
  });

  return (
    <>
      {fixable && <Callout tone="warn">{t("orgFixable")}</Callout>}
      {actions.problems}
      <FormSection id="providers" title={t("title")} description={t("description")} flush>
        <ItemList label={t("title")} inset="flush" rows={listRows} />
      </FormSection>
      {morePlugins && (
        <Text variant="small" tone="muted">
          <TextLink href="/plugins">{t("morePlugins")}</TextLink>
        </Text>
      )}
      {actions.switchOffDialog}
    </>
  );
}
