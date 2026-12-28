"use client";

import {
  EmptyState,
  FormSection,
  LinkButton,
  ProviderList,
  SettingsPage,
  useToast,
} from "@capybara-hq/design";
import { useLocale, useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { ErrorFrame } from "../../../../components/ErrorFrame";
import { NoAccess } from "../../../../components/NoAccess";
import { useOrgCapabilityFrame } from "../../../../components/org-capabilities/frame";
import { labelLocale } from "../../../../lib/extension-label";
import { updateOrgSettings } from "../../../../lib/org-settings";
import { extensionHref } from "../../../../lib/plugin-surface";
import { orgTriggerSourceSettingsQuery } from "../../../../lib/query/capability-org";
import { keys } from "../../../../lib/query/keys";
import { useAppMutation } from "../../../../lib/query/mutation";
import { usePageQuery } from "../../../../lib/query/page-query";
import { useWorkspace } from "../../../../lib/query/workspace";
import { useErrorMessage } from "../../../../lib/use-error-message";

export default function TriggerSourcesView() {
  const ws = useWorkspace({ min: "admin" });
  if (ws.kind === "pending" || ws.kind === "noOrg") return null;
  if (ws.kind === "noAccess") return <NoAccess need={ws.need} />;
  return <TriggerSources orgId={ws.orgId} />;
}

function TriggerSources({ orgId }: { orgId: string }) {
  const t = useTranslations("orgCapability.triggers");
  const platform = useTranslations("platformCapability");
  const locale = labelLocale(useLocale());
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const query = orgTriggerSourceSettingsQuery(orgId);
  const read = usePageQuery(query);
  const key = keys.org(orgId);
  const save = useAppMutation({
    fn: (eventSourcesOff: string[]) =>
      updateOrgSettings(orgId, { automations: { eventSourcesOff } }),
    invalidates: () => [query.queryKey, key.orgSettings(), key.automationEventSources()],
  });
  const frame = useOrgCapabilityFrame("triggerSources");
  if (read.kind === "error") return <ErrorFrame reset={read.retry} />;
  const settings = read.kind === "ready" ? read.data : null;
  let content: ReactNode;
  if (read.kind === "loading") {
    content = <FormSection id="trigger-sources" title={t("title")} loading={{ providers: 2 }} />;
  } else if (settings === null || settings.items.length === 0) {
    content = (
      <EmptyState
        text={t("empty")}
        action={<LinkButton href="/plugins/extensions">{t("extensions")}</LinkButton>}
      />
    );
  } else {
    content = (
      <FormSection id="trigger-sources" title={t("title")} flush>
        <ProviderList
          label={t("title")}
          rows={settings.items.map((item) => {
            const name = item.name[locale];
            const paused = item.enabled && !item.platformAllowed;
            return {
              id: item.source,
              mark: { text: name },
              title: name,
              href: extensionHref({ plugin: item.source }),
              ...(item.platformAllowed
                ? {}
                : { meta: [{ text: t("paused"), tone: "warn" as const }] }),
              ...(paused
                ? { state: { label: platform("unavailable"), tone: "warn" as const } }
                : {}),
              toggle: {
                checked: item.enabled,
                label: t("switch", { name }),
                disabled: save.isPending,
                onChange: (enabled: boolean) => {
                  const off = settings.off.filter((source) => source !== item.source);
                  save.mutate(enabled ? off : [...off, item.source], {
                    onError: (error) => toast.error(errorMessage(error)),
                  });
                },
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
