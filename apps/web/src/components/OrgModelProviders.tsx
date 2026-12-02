"use client";

import {
  Button,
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
import { useState } from "react";
import { capabilitiesIn } from "../lib/extension-capabilities";
import { capabilityGroups, listedInOrg, type OrgExtension } from "../lib/extensions";
import type { OrgModelProvider } from "../lib/models";
import { readinessQuery } from "../lib/query/shell";
import { useCapabilityLabel } from "./ExtensionTabs";
import { useModelServiceStatus } from "./model-service-status";
import { OrgExtensionSheet } from "./OrgExtensionSheet";
import {
  type OrgExtensionActions,
  type OrgExtensionRow,
  useOrgExtensionActions,
} from "./useOrgExtensionActions";

const isModelProvider = (e: OrgExtension): boolean =>
  capabilitiesIn(capabilityGroups(e), "model").length > 0;

/**
 * The org's model services as its Models page lists them: the model providers among its extensions,
 * by the Extensions page's rule ({@link listedInOrg}: not one whose plugin is not installed here).
 */
export const modelProvidersOf = (extensions: readonly OrgExtension[]): OrgExtension[] =>
  extensions.filter((e) => isModelProvider(e) && listedInOrg(e));

/**
 * Whether the org is offered model services whose plugin it has not installed (the Plugins page
 * enables them): the Models page then links there.
 */
export const moreModelPluginsIn = (extensions: readonly OrgExtension[]): boolean =>
  extensions.some((e) => isModelProvider(e) && !listedInOrg(e));

/** Reuse the Extensions page's configuration and switch-off confirmation in both model views. */
export function useOrgModelServiceActions(
  orgId: string,
  superAdmin: boolean,
  providers: readonly OrgExtension[],
) {
  const [open, openSheet] = useState<string | null>(null);
  const capabilityLabel = useCapabilityLabel();
  const actions = useOrgExtensionActions({
    orgId,
    canEdit: true,
    extensions: providers,
    onOpen: openSheet,
  });
  const current = actions.rows.find((row) => row.ext.plugin === open);
  return {
    ...actions,
    openSheet,
    sheet:
      current === undefined ? null : (
        <OrgExtensionSheet
          key={current.ext.plugin}
          orgId={orgId}
          canEdit
          superAdmin={superAdmin}
          capabilities={capabilitiesIn(capabilityGroups(current.ext), "all").map(capabilityLabel)}
          onClose={() => openSheet(null)}
          {...actions.sheetProps(current)}
        />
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
}: {
  orgId: string;
  superAdmin: boolean;
  providers: OrgExtension[];
  catalog: OrgModelProvider[];
  /** The org is offered model plugins it has not installed: one line links to the Plugins page. */
  morePlugins: boolean;
}) {
  const t = useTranslations("models.org.providers");
  const te = useTranslations("extensions");
  const providerStatus = useModelServiceStatus();
  const fixable = useQuery(readinessQuery(orgId)).data?.modelProvider === "org_fixable";
  const actions = useOrgModelServiceActions(orgId, superAdmin, providers);
  const byPlugin = new Map(catalog.map((provider) => [provider.plugin, provider]));

  const listRows: ItemListRow[] = actions.rows.map((r) => {
    const plugin = r.ext.plugin;
    const provider = byPlugin.get(plugin);
    const pending = actions.busy[plugin] !== undefined;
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
        ? { href: `/settings/models/${encodeURIComponent(plugin)}` }
        : {}),
      status,
      actions: (
        <>
          {r.overrides && (
            <Button
              density="dense"
              disabled={pending}
              aria-label={t("configureLabel", { plugin: r.label })}
              onClick={() => actions.openSheet(plugin)}
            >
              {t("configure")}
            </Button>
          )}
          {platformLink && (
            <LinkButton density="dense" href={`/admin/extensions/${encodeURIComponent(plugin)}`}>
              {te("openAdmin")}
            </LinkButton>
          )}
          <OrgModelServiceSwitch row={r} actions={actions} />
        </>
      ),
    };
  });

  return (
    <>
      {fixable && <Callout tone="warn">{t("orgFixable")}</Callout>}
      <FormSection id="providers" title={t("title")} description={t("description")} flush>
        <ItemList label={t("title")} inset="flush" rows={listRows} />
      </FormSection>
      {morePlugins && (
        <Text variant="small" tone="muted">
          <TextLink href="/plugins">{t("morePlugins")}</TextLink>
        </Text>
      )}
      {actions.sheet}
      {actions.switchOffDialog}
    </>
  );
}
