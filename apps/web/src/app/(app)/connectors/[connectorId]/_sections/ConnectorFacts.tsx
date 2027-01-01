"use client";

import { KeyValue, Stack, Text } from "@capybara-hq/design";
import { useLocale, useTranslations } from "next-intl";
import { type ConnectorDetail, connectorDescriptionOf } from "../../../../../lib/connectors";

/**
 * The connector's facts at the top of the column (spec §5.2). The slug is the head's count and the
 * status the head's mark, so neither is repeated here.
 */
export function ConnectorFacts({ app }: { app: ConnectorDetail }) {
  const t = useTranslations("connectors");
  const locale = useLocale();
  const ownership = app.auth.type === "none" ? null : app.auth.ownership;
  // its own description, else its template's; line breaks kept, over the facts
  const description = connectorDescriptionOf(app, locale);
  const facts = (
    <KeyValue
      wrap
      keyWidth="10ch"
      rows={[
        { k: t("inspector.connector"), v: app.connector },
        { k: t("inspector.endpoint"), v: app.endpoint.url ?? "—" },
        { k: t("inspector.auth"), v: t(`auth.${app.auth.type}`) },
        ...(ownership ? [{ k: t("inspector.ownership"), v: t(`ownership.${ownership}`) }] : []),
        {
          k: t("inspector.credential"),
          v:
            app.credential.ownership === null
              ? t("credential.notNeeded")
              : t(`credential.${app.credential.status}`),
        },
      ]}
    />
  );
  if (description === null) return facts;
  return (
    <Stack gap={12}>
      <Text variant="prose" tone="muted" pre>
        {description}
      </Text>
      {facts}
    </Stack>
  );
}
