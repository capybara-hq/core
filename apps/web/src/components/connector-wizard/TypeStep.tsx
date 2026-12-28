"use client";

import { Card, EmptyState, RadioGroup } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import type { ConnectorKind } from "../../lib/connectors";

export function TypeStep({
  kinds,
  connector,
  onSelect,
}: {
  kinds: readonly ConnectorKind[];
  connector: ConnectorKind;
  onSelect(kind: ConnectorKind): void;
}) {
  const t = useTranslations("connectors");

  if (kinds.length === 0) {
    return (
      <Card title={t("wizard.typeTitle")}>
        <EmptyState
          size="panel"
          text={t("wizard.noKinds")}
          action={{ label: t("wizard.noKindsAction"), variant: "default", href: "/plugins" }}
        />
      </Card>
    );
  }

  return (
    <Card title={t("wizard.typeTitle")}>
      <RadioGroup
        label={t("wizard.typeTitle")}
        variant="card"
        value={connector}
        onChange={(v) => onSelect(v as ConnectorKind)}
        options={kinds.map((k) => ({
          value: k,
          label: t(`wizard.connector.${k}`),
          description: t(`wizard.connectorHint.${k}`),
        }))}
      />
    </Card>
  );
}
