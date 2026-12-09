"use client";

import {
  Field,
  FormSection,
  LinkButton,
  ProviderList,
  Select,
  SettingsPage,
  Text,
  useToast,
} from "@capybara-hq/design";
import { useLocale, useTranslations } from "next-intl";
import { ErrorFrame } from "../../../../components/ErrorFrame";
import { NoAccess } from "../../../../components/NoAccess";
import { useOrgCapabilityFrame } from "../../../../components/org-capabilities/frame";
import { extensionLabel, labelLocale } from "../../../../lib/extension-label";
import { putExtensionPointDefault } from "../../../../lib/extensions";
import { parseOrgWebToolsTab } from "../../../../lib/org-capability-tabs";
import { extensionHref } from "../../../../lib/plugin-surface";
import { orgExtensionsQuery } from "../../../../lib/query/channels";
import { keys } from "../../../../lib/query/keys";
import { useAppMutation } from "../../../../lib/query/mutation";
import { usePageQuery } from "../../../../lib/query/page-query";
import { extensionPointDefaultsQuery } from "../../../../lib/query/settings";
import { useWorkspace } from "../../../../lib/query/workspace";
import { useUrlTab } from "../../../../lib/url-tab";
import { useErrorMessage } from "../../../../lib/use-error-message";

type Tab = ReturnType<typeof parseOrgWebToolsTab>;

export default function WebToolsView({ initial }: { initial: Tab }) {
  const ws = useWorkspace({ min: "admin" });
  if (ws.kind === "pending" || ws.kind === "noOrg") return null;
  if (ws.kind === "noAccess") return <NoAccess need={ws.need} />;
  return <WebTools orgId={ws.orgId} initial={initial} />;
}

function WebTools({ orgId, initial }: { orgId: string; initial: Tab }) {
  const t = useTranslations("orgCapability.webTools");
  const locale = labelLocale(useLocale());
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const [tab, selectTab] = useUrlTab(initial, parseOrgWebToolsTab, "search");
  const point = tab === "search" ? "web-search" : "web-fetch";
  const points = usePageQuery(extensionPointDefaultsQuery(orgId));
  const extensions = usePageQuery(orgExtensionsQuery(orgId));
  const save = useAppMutation({
    fn: (extension: string) => putExtensionPointDefault(orgId, point, extension),
    invalidates: () => [
      keys.org(orgId).extensionPointDefaults(),
      keys.org(orgId).extensionPointsAvailable(),
    ],
  });
  const extensionOf = (plugin: string) =>
    extensions.kind === "ready"
      ? extensions.data.extensions.find((item) => item.plugin === plugin)
      : undefined;
  const labelOf = (plugin: string) =>
    extensionLabel({ name: plugin, displayName: extensionOf(plugin)?.displayName }, locale);
  const header = {
    description: t("description"),
    activeTab: tab,
    tabs: (["search", "fetch"] as const).map((id) => ({
      id,
      label: t(id),
      onSelect: () => selectTab(id),
    })),
  };
  const frame = useOrgCapabilityFrame("webTools");
  if (points.kind === "error") return <ErrorFrame reset={points.retry} />;
  const selected =
    points.kind === "ready" ? points.data.points.find((item) => item.point === point) : undefined;
  const candidates = selected?.candidates ?? [];
  const saved = selected?.default ?? null;
  const effective = selected?.effective ?? null;
  const unavailable = saved !== null && !candidates.includes(saved);

  return (
    <SettingsPage
      nav={frame.nav}
      activeNav={frame.activeNav}
      header={{ path: frame.path, title: frame.title, ...header }}
    >
      <FormSection
        id="default-provider"
        title={t("defaultTitle")}
        {...(points.kind === "loading" ? { loading: { fields: [{ control: "select" }] } } : {})}
      >
        {unavailable && (
          <Text variant="prose" tone="warn">
            {t("unavailable", { name: labelOf(saved) })}
          </Text>
        )}
        {effective === null ? (
          <Text variant="prose" tone="muted">
            {t("noEffective")}
          </Text>
        ) : (
          <Text variant="prose" tone="muted">
            {t(
              selected?.effectiveSource === "org_default"
                ? "orgDefault"
                : selected?.effectiveSource === "platform_default"
                  ? "platformDefault"
                  : "onlyCandidate",
              { name: labelOf(effective) },
            )}
          </Text>
        )}
        {candidates.length > 0 && (
          <Field label={t("defaultLabel")}>
            <Select
              value={saved !== null && !unavailable ? saved : ""}
              disabled={save.isPending}
              options={[
                { value: "", label: t("choose"), disabled: true },
                ...candidates.map((name) => ({ value: name, label: labelOf(name) })),
              ]}
              onChange={(event) => {
                const name = event.target.value;
                if (!candidates.includes(name)) return;
                save.mutate(name, { onError: (error) => toast.error(errorMessage(error)) });
              }}
            />
          </Field>
        )}
      </FormSection>
      {points.kind === "loading" ? (
        <FormSection id="providers" title={t("providers")} loading={{ providers: 2 }} />
      ) : (
        <FormSection id="providers" title={t("providers")} flush>
          <ProviderList
            label={t("providers")}
            rows={candidates.map((plugin) => {
              const name = labelOf(plugin);
              const meta = [
                ...(saved === plugin ? [t("defaultMark")] : []),
                ...(effective === plugin ? [t("effectiveMark")] : []),
              ];
              return {
                id: plugin,
                mark: { text: name, image: extensionOf(plugin)?.icon ?? null },
                title: name,
                href: extensionHref({ plugin }),
                ...(meta.length > 0 ? { meta } : {}),
              };
            })}
            empty={{
              text: t("empty"),
              action: <LinkButton href="/plugins/extensions">{t("extensions")}</LinkButton>,
            }}
          />
        </FormSection>
      )}
    </SettingsPage>
  );
}
