"use client";

import { Card, type Column, DataTable, Stack, Text } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import type {
  ConnectorKind,
  ConnectorOperation,
  ConnectorPreview,
  ToolPolicy,
  ToolPreview,
} from "../../lib/connectors";
import { IssuesCard } from "./IssuesCard";
import { annotationHint, operationPolicy, type WizardAuthType } from "./model";

export function ToolsStep({
  connector,
  authType,
  operations,
  selected,
  onSelected,
  preview,
}: {
  connector: ConnectorKind;
  authType: WizardAuthType;
  operations: ConnectorOperation[] | undefined;
  selected: Set<string>;
  onSelected(next: Set<string>): void;
  preview: ConnectorPreview | undefined;
}) {
  const t = useTranslations("connectors");
  const policyCell = (policy: ToolPolicy, hint: "readOnly" | "destructive" | "none") => (
    <Stack gap={0}>
      <Text>{t(`policy.${policy}`)}</Text>
      <Text variant="small" tone="muted">
        {t(`wizard.annotation.${hint}`)}
      </Text>
    </Stack>
  );

  if (connector === "openapi" && operations !== undefined) {
    const columns: Column<ConnectorOperation>[] = [
      {
        key: "operation",
        header: t("wizard.columns.operation"),
        cell: (o) => (
          <Stack gap={0}>
            <Text>{`${o.method} ${o.path}`}</Text>
            <Text variant="small" tone="muted" truncate>
              {o.summary ?? o.id}
            </Text>
          </Stack>
        ),
      },
      {
        key: "policy",
        header: t("tools.columns.policy"),
        width: 200,
        cell: (o) => {
          const p = operationPolicy(o.method);
          return policyCell(p.policy, p.hint);
        },
      },
    ];
    return (
      <Stack gap={12}>
        <Text variant="prose" tone="muted">
          {t("wizard.operationsHint")}
        </Text>
        <IssuesCard issues={preview?.issues ?? []} />
        <DataTable<ConnectorOperation>
          label={t("wizard.operationsLabel")}
          columns={columns}
          rows={operations}
          rowKey={(o) => o.id}
          rowLabel={(o) => `${o.method} ${o.path}`}
          selection={{ selected, onChange: onSelected }}
          empty={{ title: t("wizard.noOperations") }}
        />
        {selected.size === 0 && operations.length > 0 && (
          <Text tone="fail" icon="circle-x">
            {t("wizard.selectOperation")}
          </Text>
        )}
      </Stack>
    );
  }

  if (preview?.tools == null) {
    return (
      <Card title={t("wizard.toolsTitle")}>
        <Text tone="muted">
          {authType === "oauth_code"
            ? t("wizard.toolsAfterConnect")
            : t("wizard.toolsAfterInstall")}
        </Text>
      </Card>
    );
  }

  const columns: Column<ToolPreview>[] = [
    {
      key: "name",
      header: t("tools.columns.name"),
      cell: (x) => (
        <Stack gap={0}>
          <Text>{x.key}</Text>
          <Text variant="small" tone="muted" truncate>
            {x.issue ?? x.description}
          </Text>
        </Stack>
      ),
    },
    {
      key: "policy",
      header: t("tools.columns.policy"),
      width: 200,
      cell: (x) => policyCell(x.defaultPolicy, annotationHint(x)),
    },
  ];
  return (
    <Stack gap={12}>
      <Text variant="prose" tone="muted">
        {t("wizard.toolsHint")}
      </Text>
      <IssuesCard issues={preview.issues} />
      <DataTable<ToolPreview>
        label={t("wizard.toolsTitle")}
        columns={columns}
        rows={preview.tools}
        rowKey={(x) => x.name}
        rowLabel={(x) => x.key}
        empty={{ title: t("tools.empty") }}
      />
    </Stack>
  );
}
