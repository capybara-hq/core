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
  const frame = useOrgCapabilityFrame("context", { description: t("description") });
  if (providers.kind === "error") return <ErrorFrame reset={providers.retry} />;
  const rows = providers.kind === "ready" ? providers.data.providers : [];
  return (
    <SettingsPage
      nav={frame.nav}
      activeNav={frame.activeNav}
      header={{ ...frame.header, path: frame.header.path }}
    >
      {providers.kind === "loading" ? (
        <FormSection id="providers" title={t("providers")} loading={{ items: [{ lines: 2 }] }} />
      ) : rows.length === 0 ? (
        <EmptyState
          text={t("empty")}
          action={<LinkButton href="/plugins/extensions">{t("extensions")}</LinkButton>}
        />
      ) : (
        <FormSection id="providers" title={t("providers")} flush>
          <ItemList label={t("providers")} inset="flush">
            {rows.map((provider) => {
              const extension =
                extensions.kind === "ready"
                  ? extensions.data.extensions.find((item) => item.plugin === provider.extension)
                  : undefined;
              const name = extensionLabel(
                { name: provider.extension, displayName: extension?.displayName },
                locale,
              );
              return (
                <ItemListItem
                  key={provider.extension}
                  title={name}
                  mark={{ text: name, image: extension?.icon ?? null }}
                  href={extensionHref({ plugin: provider.extension })}
                  meta={
                    provider.enabled && !provider.effective ? (
                      <Text variant="small" tone="muted">
                        {t("paused")}
                      </Text>
                    ) : undefined
                  }
                  actions={
                    <Switch
                      label={t("switch", { name })}
                      checked={provider.enabled}
                      disabled={save.isPending}
                      onChange={(enabled) =>
                        save.mutate(
                          { name: provider.extension, enabled },
                          { onError: (error) => toast.error(errorMessage(error)) },
                        )
                      }
                    />
                  }
                />
              );
            })}
          </ItemList>
        </FormSection>
      )}
    </SettingsPage>
  );
}
