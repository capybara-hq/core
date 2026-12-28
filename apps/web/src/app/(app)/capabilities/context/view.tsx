"use client";

import {
  EmptyState,
  FormSection,
  LinkButton,
  ProviderList,
  SettingsPage,
  useToast,
  versionLabel,
} from "@capybara-hq/design";
import { useLocale, useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { ErrorFrame } from "../../../../components/ErrorFrame";
import { NoAccess } from "../../../../components/NoAccess";
import { useOrgCapabilityFrame } from "../../../../components/org-capabilities/frame";
import { setCapabilityProvider } from "../../../../lib/capability-policy";
import { extensionLabel, labelLocale } from "../../../../lib/extension-label";
import { extensionHref } from "../../../../lib/plugin-surface";
import { orgContextProvidersQuery } from "../../../../lib/query/capability-org";
import { orgExtensionsQuery } from "../../../../lib/query/channels";
import { useAppMutation } from "../../../../lib/query/mutation";
import { usePageQuery } from "../../../../lib/query/page-query";
import { useWorkspace } from "../../../../lib/query/workspace";
import { useErrorMessage } from "../../../../lib/use-error-message";

export default function ContextView() {
  const ws = useWorkspace({ min: "admin" });
  if (ws.kind === "pending" || ws.kind === "noOrg") return null;
  if (ws.kind === "noAccess") return <NoAccess need={ws.need} />;
  return <ContextProviders orgId={ws.orgId} />;
}

function ContextProviders({ orgId }: { orgId: string }) {
  const t = useTranslations("orgCapability.context");
  const platform = useTranslations("platformCapability");
  const locale = labelLocale(useLocale());
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const query = orgContextProvidersQuery(orgId);
  const providers = usePageQuery(query);
  const extensions = usePageQuery(orgExtensionsQuery(orgId));
  const save = useAppMutation({
    fn: ({ name, enabled }: { name: string; enabled: boolean }) =>
      setCapabilityProvider({ kind: "org", orgId, point: "context" }, name, enabled),
    invalidates: () => [query.queryKey],
  });
  const frame = useOrgCapabilityFrame("context");
  if (providers.kind === "error") return <ErrorFrame reset={providers.retry} />;
  const rows = providers.kind === "ready" ? providers.data.providers : [];
  let content: ReactNode;
  if (providers.kind === "loading") {
    content = <FormSection id="providers" title={t("providers")} loading={{ providers: 2 }} />;
  } else if (rows.length === 0) {
    content = (
      <EmptyState
        text={t("empty")}
        action={<LinkButton href="/plugins/extensions">{t("extensions")}</LinkButton>}
      />
    );
  } else {
    content = (
      <FormSection id="providers" title={t("providers")} flush>
        <ProviderList
          label={t("providers")}
          rows={rows.map((provider) => {
            const extension =
              extensions.kind === "ready"
                ? extensions.data.extensions.find((item) => item.plugin === provider.extension)
                : undefined;
            const name = extensionLabel(
              { name: provider.extension, displayName: extension?.displayName },
              locale,
            );
            const paused = provider.enabled && !provider.effective;
            return {
              id: provider.extension,
              mark: { text: name, image: extension?.icon ?? null },
              title: name,
              href: extensionHref({ plugin: provider.extension }),
              meta: [
                ...(extension === undefined ? [] : [versionLabel(extension.version)]),
                ...(paused ? [{ text: t("paused"), tone: "warn" as const }] : []),
              ],
              ...(paused
                ? { state: { label: platform("unavailable"), tone: "warn" as const } }
                : {}),
              toggle: {
                checked: provider.enabled,
                label: t("switch", { name }),
                disabled: save.isPending,
                onChange: (enabled: boolean) =>
                  save.mutate(
                    { name: provider.extension, enabled },
                    { onError: (error) => toast.error(errorMessage(error)) },
                  ),
              },
            };
          })}
        />
      </FormSection>
    );
  }
  return (
    <SettingsPage
      nav={frame.nav}
      activeNav={frame.activeNav}
      header={{ path: frame.path, title: frame.title, description: t("description") }}
    >
      {content}
    </SettingsPage>
  );
}
