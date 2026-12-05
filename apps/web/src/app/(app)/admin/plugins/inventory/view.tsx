"use client";

import {
  CodeBlock,
  type Column,
  DataTable,
  Disclosure,
  LinkButton,
  ListPage,
  Stack,
  Text,
  versionLabel,
} from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { NoAccess } from "../../../../../components/NoAccess";
import { usePluginsHead } from "../../../../../components/PluginsHead";
import { usePagePath, usePathWord } from "../../../../../components/shell/path";
import {
  hasUnsupportedHost,
  inventoryPluginHref,
  type PermissionInventoryEntry,
} from "../../../../../lib/admin-permission-inventory";
import { adminExtensionHref } from "../../../../../lib/plugin-surface";
import { permissionInventoryQuery } from "../../../../../lib/query/admin";
import { usePageQuery } from "../../../../../lib/query/page-query";
import { useAdmin } from "../../../../../lib/query/workspace";

type T = ReturnType<typeof useTranslations<"catalog.admin.permissionInventory">>;

export default function PermissionInventoryView() {
  const gate = useAdmin();
  if (gate.kind === "pending") return null;
  if (gate.kind === "noAccess") return <NoAccess need={gate.need} />;
  return <InventoryRead />;
}

function InventoryRead() {
  const t = useTranslations("catalog.admin.permissionInventory");
  const scope = usePagePath("admin");
  const word = usePathWord("admin");
  const head = usePluginsHead("inventory");
  const header = {
    ...head,
    path: [...scope, word("plugins", "/admin/plugins"), { label: t("title") }],
  };
  const read = usePageQuery(permissionInventoryQuery());
  const columns: Column<PermissionInventoryEntry>[] = [
    {
      key: "plugin",
      header: t("plugin"),
      cell: (row) => (
        <Stack gap={4}>
          <LinkButton href={inventoryPluginHref(row)} density="dense">
            {row.plugin}
          </LinkButton>
          <Text tone="muted">
            {versionLabel(row.revision.version)}
            {row.required ? ` · ${t("required")}` : ""}
          </Text>
        </Stack>
      ),
    },
    {
      key: "status",
      header: t("statusTitle"),
      cell: (row) => (
        <Stack gap={4}>
          <Text tone={row.status === "granted" ? "ok" : "warn"}>{t(`status.${row.status}`)}</Text>
          {hasUnsupportedHost(row) && <Text tone="fail">{t("unsupportedHost")}</Text>}
          {row.candidate && (
            <Text tone="muted">
              {t("candidate", { version: versionLabel(row.candidate.version) })}
            </Text>
          )}
        </Stack>
      ),
    },
    {
      key: "decision",
      header: t("shadowTitle"),
      cell: (row) => <ShadowDetail row={row} t={t} />,
    },
  ];
  if (read.kind === "loading") {
    return <ListPage header={header} listLabel={t("title")} loading />;
  }
  if (read.kind !== "ready") {
    return <ListPage header={header} listLabel={t("title")} empty={{ text: t("unavailable") }} />;
  }
  return (
    <ListPage
      header={header}
      listLabel={t("title")}
      {...(read.data.missingRequired.length > 0 && {
        callout: {
          tone: "warn",
          children: t("requiredWaiting", { plugins: read.data.missingRequired.join(", ") }),
        },
      })}
      {...(read.data.entries.length === 0 && { empty: { text: t("empty") } })}
    >
      <DataTable
        label={t("title")}
        columns={columns}
        rows={read.data.entries}
        rowKey={(row) => row.plugin}
        state="ready"
      />
    </ListPage>
  );
}

function ShadowDetail({ row, t }: { row: PermissionInventoryEntry; t: T }) {
  const withdrawn = row.grant?.withdrawn ?? [];
  return (
    <Stack gap={4}>
      <Text>{t(row.decision.wouldServe ? "wouldServe" : "wouldWait")}</Text>
      <Text tone="muted">
        {t("legacy", {
          status: t(row.decision.legacy === "approved" ? "legacyApproved" : "legacyPending"),
        })}
      </Text>
      {row.decision.diverges && <Text tone="warn">{t("differs")}</Text>}
      {row.executions.map((execution) => (
        <Stack key={execution.replicaId} gap={4}>
          <Text tone="muted">
            {t("replica", {
              replica: execution.replicaId,
              version: versionLabel(execution.version),
              placement: t(`placement.${execution.would}`),
            })}
          </Text>
          {execution.diverges && <Text tone="warn">{t("placementDiffers")}</Text>}
          {execution.hostReasonRetired && <Text tone="warn">{t("hostReasonRetired")}</Text>}
          {Object.entries(execution.uncovered).map(([realm, keys]) => (
            <Stack key={realm} gap={4}>
              <Text tone="warn">{t("uncovered", { realm: t(`realm.${realm}`) })}</Text>
              <CodeBlock text={keys.join("\n")} />
            </Stack>
          ))}
          {execution.host !== "available" && (
            <Text tone="warn">
              {t(execution.host === "not_configured" ? "replicaNoSupervisor" : "replicaFailing", {
                replica: execution.replicaId,
              })}
            </Text>
          )}
        </Stack>
      ))}
      {withdrawn.length > 0 && (
        <Disclosure summary={t("withdrawn", { count: withdrawn.length })} defaultOpen>
          {/* Inventory has no enforcement flag. Remove this note when 1.5a enforces revocation. */}
          <Stack gap={4}>
            <Text tone="warn">{t("shadowRevocation")}</Text>
            {!row.required && (
              <LinkButton
                href={adminExtensionHref({ name: row.plugin, canonicalItemId: row.catalogItemId })}
                density="dense"
              >
                {t("disableExtension")}
              </LinkButton>
            )}
          </Stack>
          <CodeBlock text={withdrawn.join("\n")} />
          {row.grant?.serving.length ? (
            <>
              <Text variant="h3">{t("serving")}</Text>
              <CodeBlock text={row.grant.serving.join("\n")} />
            </>
          ) : null}
        </Disclosure>
      )}
      <Disclosure summary={t("artifact")}>
        <Text tone="muted">{t("source", { source: row.source })}</Text>
        {row.revision.sha512 !== null && <CodeBlock title="SHA-512" text={row.revision.sha512} />}
      </Disclosure>
    </Stack>
  );
}
