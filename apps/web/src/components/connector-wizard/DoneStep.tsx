"use client";

import { Button, Card, Stack, Text } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { useRouter } from "../../i18n/navigation";
import type { ConnectorDetail, ToolIssue } from "../../lib/connectors";
import { connectionHref } from "../ConnectCard";
import { IssuesCard } from "./IssuesCard";

export function DoneStep({ app, issues }: { app: ConnectorDetail; issues: ToolIssue[] }) {
  const t = useTranslations("connectors");
  const router = useRouter();
  const needsConnect =
    app.credential.ownership === "personal" && app.credential.status === "missing";
  return (
    <Stack gap={12}>
      <Card title={t("wizard.doneTitle", { name: app.name })}>
        <Stack gap={8}>
          <Text>{t("wizard.doneTools", { count: app.tools.length })}</Text>
          {app.auth.type === "oauth_code" && <Text tone="muted">{t("wizard.doneOAuthCode")}</Text>}
          {needsConnect && (
            <Stack direction="row">
              {/* The sole primary action in this view lives in ActionRow. */}
              <Button onClick={() => router.push(connectionHref(app.id))}>
                {t("wizard.connectNow")}
              </Button>
            </Stack>
          )}
        </Stack>
      </Card>
      <IssuesCard issues={issues} />
    </Stack>
  );
}
