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
  TextLink,
  versionLabel,
} from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { NoAccess } from "../../../../../components/NoAccess";
import { usePluginsHead } from "../../../../../components/PluginsHead";
import { usePagePath, usePathWord } from "../../../../../components/shell/path";
import {
  hasUnsupportedHost,
  hostWithoutSupervisor,
  inventoryPluginHref,
  type PermissionInventoryEntry,
  pendingCandidate,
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
  // A host without an isolation supervisor is said once above the table, not under every replica
  const hostWide = read.kind === "ready" && hostWithoutSupervisor(read.data.entries);
  const columns: Column<PermissionInventoryEntry>[] = [
    {
      key: "plugin",
      header: t("plugin"),
      wrap: true,
      cell: (row) => (
        <Stack gap={4}>
          <Text>
            <TextLink href={inventoryPluginHref(row)}>{row.plugin}</TextLink>
          </Text>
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
      wrap: true,
      cell: (row) => {
        const candidate = pendingCandidate(row);
        return (
          <Stack gap={4}>
            <Text tone={row.status === "granted" ? "ok" : "warn"}>{t(`status.${row.status}`)}</Text>
            {hasUnsupportedHost(row) && <Text tone="fail">{t("unsupportedHost")}</Text>}
            {candidate && (
              <Text tone="muted">
                {t("candidate", { version: versionLabel(candidate.version) })}
              </Text>
            )}
          </Stack>
        );
      },
    },
    {
      key: "decision",
      header: t("admissionTitle"),
      wrap: true,
      cell: (row) => <AdmissionDetail row={row} t={t} hostWide={hostWide} />,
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
      {...((read.data.missingRequired.length > 0 || hostWide) && {
        callout: {
          tone: "warn",
          children: (
            <Stack gap={4}>
              {read.data.missingRequired.length > 0 && (
                <Text>
                  {t("requiredBlocked", { plugins: read.data.missingRequired.join(", ") })}
                </Text>
              )}
              {hostWide && <Text>{t("hostNoSupervisor")}</Text>}
            </Stack>
          ),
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

function AdmissionDetail({
  row,
  t,
  hostWide,
}: {
  row: PermissionInventoryEntry;
  t: T;
  /** The table's callout already says no replica has an isolation supervisor. */
  hostWide: boolean;
}) {
  const withdrawn = row.grant?.withdrawn ?? [];
  return (
    <Stack gap={4}>
      <Text>{t(row.decision.wouldServe ? "admitted" : "admissionBlocked")}</Text>
      {row.placements.map((execution) => (
        <Stack key={execution.replicaId} gap={4}>
          <Text tone="muted">
            {t("replica", {
              replica: execution.replicaId,
              version: versionLabel(execution.version),
              placement: t(`placement.${execution.placement}`),
            })}
          </Text>
          {execution.hostReasonRetired && <Text tone="warn">{t("hostReasonRetired")}</Text>}
          {Object.entries(execution.uncovered).map(([realm, keys]) => (
            <Stack key={realm} gap={4}>
              <Text tone="warn">{t("uncovered", { realm: t(`realm.${realm}`) })}</Text>
              <CodeBlock text={keys.join("\n")} />
            </Stack>
          ))}
          {execution.host !== "available" && !(hostWide && execution.host === "not_configured") && (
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
          {!row.required && (
            <LinkButton href={adminExtensionHref({ name: row.plugin })} density="dense">
              {t("disableExtension")}
            </LinkButton>
          )}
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
