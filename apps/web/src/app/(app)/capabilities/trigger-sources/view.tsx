"use client";

import {
  EmptyState,
  FormSection,
  ItemList,
  ItemListItem,
  LinkButton,
  SettingsPage,
  Switch,
  Text,
  useToast,
} from "@capybara-hq/design";
import { useLocale, useTranslations } from "next-intl";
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
  const frame = useOrgCapabilityFrame("triggerSources", { description: t("description") });
  if (read.kind === "error") return <ErrorFrame reset={read.retry} />;
  const settings = read.kind === "ready" ? read.data : null;
  return (
    <SettingsPage
      nav={frame.nav}
      activeNav={frame.activeNav}
      header={{ ...frame.header, path: frame.header.path }}
    >
      {read.kind === "loading" ? (
        <FormSection id="trigger-sources" title={t("title")} loading={{ items: [{ lines: 2 }] }} />
      ) : settings === null || settings.items.length === 0 ? (
        <EmptyState
          text={t("empty")}
          action={<LinkButton href="/plugins/extensions">{t("extensions")}</LinkButton>}
        />
      ) : (
        <FormSection id="trigger-sources" title={t("title")} flush>
          <ItemList label={t("title")} inset="flush">
            {settings.items.map((item) => (
              <ItemListItem
                key={item.source}
                title={item.name[locale]}
                mark={{ text: item.name[locale] }}
                href={extensionHref({ plugin: item.source })}
                meta={
                  item.platformAllowed ? undefined : (
                    <Text tone="muted" variant="small">
                      {t("paused")}
                    </Text>
                  )
                }
                actions={
                  <Switch
                    label={t("switch", { name: item.name[locale] })}
                    checked={item.enabled}
                    disabled={save.isPending}
                    onChange={(enabled) => {
                      const off = settings.off.filter((source) => source !== item.source);
                      save.mutate(enabled ? off : [...off, item.source], {
                        onError: (error) => toast.error(errorMessage(error)),
                      });
                    }}
                  />
                }
              />
            ))}
          </ItemList>
        </FormSection>
      )}
    </SettingsPage>
  );
}
