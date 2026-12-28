"use client";

import { Callout, Card, Stack, Text, versionLabel } from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { SetupGuideSection } from "../../../../../components/SetupGuideSection";
import { displayNameOf } from "../../../../../lib/catalog";
import { ackConnectorGuide, type ConnectorDetail } from "../../../../../lib/connectors";
import { labelLocale } from "../../../../../lib/extension-label";
import { orgCatalogItemQuery } from "../../../../../lib/query/catalog";
import { retryOnMountOf } from "../../../../../lib/query/client";
import { keys } from "../../../../../lib/query/keys";
import { useAppMutation } from "../../../../../lib/query/mutation";
import { setupGuideQuery } from "../../../../../lib/query/setup";

/**
 * The plugin's display name for the drift notice, from the org's catalog; when the item cannot be
 * read, the plugin's name from the guide rendered for the connector (the guide tab's read).
 */
function usePluginLabel(
  orgId: string,
  connectorId: string,
  guide: NonNullable<ConnectorDetail["setupGuide"]>,
): string | undefined {
  const locale = useLocale();
  const q = orgCatalogItemQuery(orgId, guide.itemId);
  const read = useQuery({ ...q, retryOnMount: retryOnMountOf(q.queryKey) });
  const gq = setupGuideQuery(orgId, guide, {
    connectorId,
    audience: "admin",
    locale: labelLocale(locale),
  });
  const fallback = useQuery({
    ...gq,
    enabled: read.isError,
    retryOnMount: retryOnMountOf(gq.queryKey),
  }).data?.plugin;
  const item = read.data?.item;
  return item === undefined ? fallback : displayNameOf(item, locale);
}

/**
 * On the other tabs, the plugin changed the template's setup since the connector was set up: the
 * notice, leading to the Setup guide tab where "I've updated the app" records it.
 */
export function GuideDriftCallout({
  orgId,
  connectorId,
  guide,
  drift,
  onOpen,
}: {
  orgId: string;
  connectorId: string;
  guide: NonNullable<ConnectorDetail["setupGuide"]>;
  drift: { from: string; to: string };
  onOpen(): void;
}) {
  const t = useTranslations("setupGuide");
  const plugin = usePluginLabel(orgId, connectorId, guide);
  if (plugin === undefined) return null;
  return (
    <Callout tone="warn" action={{ label: t("openGuide"), onSelect: onOpen }}>
      {t("connectorDriftNotice", {
        plugin,
        from: versionLabel(drift.from),
        to: versionLabel(drift.to),
      })}
    </Callout>
  );
}

/**
 * The Setup guide tab (setup guides v2 spec §9.3, §11): the template's guide rendered for this
 * connector, the admin text, with the notice when an upgrade changed its code or checks since the
 * connector was set up and "I've updated the app" (records the shown guide by its hash).
 */
export function GuideTab({
  orgId,
  app,
  guide,
  onSaved,
}: {
  orgId: string;
  app: ConnectorDetail;
  guide: NonNullable<ConnectorDetail["setupGuide"]>;
  onSaved(next: ConnectorDetail): void;
}) {
  const t = useTranslations("setupGuide");
  const plugin = usePluginLabel(orgId, app.id, guide);
  const ack = useAppMutation({
    fn: (hash: string) => ackConnectorGuide(orgId, app.id, hash),
    invalidates: () => [keys.org(orgId).connectors()],
    onSuccess: (r) => onSaved(r.connector),
  });
  const drift = app.guideDrift ?? null;
  return (
    <Card title={t("title")}>
      <Stack gap={16}>
        <Text variant="prose" tone="muted">
          {t("connectorHint")}
        </Text>
        <SetupGuideSection
          key={guide.version}
          orgId={orgId}
          guide={guide}
          query={{ connectorId: app.id, audience: "admin" }}
          targetLabel={app.name}
          checks="live"
          {...(plugin !== undefined ? { pluginLabel: plugin } : {})}
          drift={
            drift === null
              ? null
              : {
                  ...drift,
                  onAck: async (hash) => {
                    await ack.mutateAsync(hash);
                  },
                }
          }
        />
      </Stack>
    </Card>
  );
}
