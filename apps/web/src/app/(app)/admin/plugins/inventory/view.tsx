"use client";

import {
  Button,
  CodeBlock,
  type Column,
  DataTable,
  Disclosure,
  LinkButton,
  ListPage,
  Sheet,
  Stack,
  Text,
  TextLink,
  versionLabel,
} from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { NoAccess } from "../../../../../components/NoAccess";
import { usePluginsHead } from "../../../../../components/PluginsHead";
import { usePagePath, usePathWord } from "../../../../../components/shell/path";
import {
  canSummarizePlacements,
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
  // The revision details open in a Sheet: drawn inside the row, a full SHA-512 changed the
  // columns' widths each time a row opened or closed (#1770).
  const [details, setDetails] = useState<PermissionInventoryEntry | null>(null);
  // A host without an isolation supervisor is said once above the table, not under every replica
  const hostWide = read.kind === "ready" && hostWithoutSupervisor(read.data.entries);
  const columns: Column<PermissionInventoryEntry>[] = [
    {
      key: "plugin",
      compact: "hidden",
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
      key: "name",
      header: t("plugin"),
      compact: "title",
      compactOnly: true,
      cell: (row) => <TextLink href={inventoryPluginHref(row)}>{row.plugin}</TextLink>,
    },
    {
      key: "version",
      header: t("version"),
      compact: "subtitle",
      compactOnly: true,
      cell: (row) =>
        row.required
          ? `${versionLabel(row.revision.version)} · ${t("required")}`
          : versionLabel(row.revision.version),
    },
    {
      key: "status",
      compact: "trailing",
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
                {candidate.unavailable && ` · ${t("need.packageUnavailable")}`}
              </Text>
            )}
          </Stack>
        );
      },
    },
    {
      key: "decision",
      compact: "hidden",
      header: t("admissionTitle"),
      wrap: true,
      cell: (row) => (
        <AdmissionDetail row={row} t={t} hostWide={hostWide} onDetails={() => setDetails(row)} />
      ),
    },
    {
      key: "summary",
      header: t("admissionTitle"),
      compactOnly: true,
      compact: "meta",
      cell: (row) =>
        canSummarizePlacements(row, hostWide) ? (
          <Stack direction="row" gap={8} align="center" justify="between" wrap>
            <Text variant="small" tone="muted">
              {t("admitted")}
            </Text>
            <RevisionButton t={t} onDetails={() => setDetails(row)} />
          </Stack>
        ) : (
          <AdmissionDetail row={row} t={t} hostWide={hostWide} onDetails={() => setDetails(row)} />
        ),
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
        compactSummary
        rows={read.data.entries}
        rowKey={(row) => row.plugin}
        state="ready"
      />
      <Sheet
        open={details !== null}
        onOpenChange={(open) => {
          if (!open) setDetails(null);
        }}
        title={t("artifact")}
        {...(details !== null && {
          meta: `${details.plugin} · ${versionLabel(details.revision.version)}`,
        })}
        width={720}
      >
        {details !== null && (
          <Stack gap={12}>
            <Text tone="muted">{t("source", { source: details.source })}</Text>
            {canSummarizePlacements(details, hostWide) && (
              <ReplicaLines row={details} t={t} hostWide={hostWide} />
            )}
            {details.revision.sha512 !== null && (
              <CodeBlock title="SHA-512" text={details.revision.sha512} />
            )}
          </Stack>
        )}
      </Sheet>
    </ListPage>
  );
}

function RevisionButton({ t, onDetails }: { t: T; onDetails(): void }) {
  return (
    <Button
      density="dense"
      onClick={(event) => {
        // WebKit does not focus tapped buttons. Give the controlled Sheet a return target.
        event.currentTarget.focus({ preventScroll: true });
        onDetails();
      }}
    >
      {t("artifact")}
    </Button>
  );
}

function AdmissionDetail({
  row,
  t,
  hostWide,
  onDetails,
}: {
  row: PermissionInventoryEntry;
  t: T;
  /** The table's callout already says no replica has an isolation supervisor. */
  hostWide: boolean;
  /** Opens the revision details (source, SHA-512) in the page's Sheet. */
  onDetails(): void;
}) {
  const withdrawn = row.grant?.withdrawn ?? [];
  return (
    <Stack gap={4}>
      <Text>{t(row.decision.wouldServe ? "admitted" : "admissionBlocked")}</Text>
      <ReplicaLines row={row} t={t} hostWide={hostWide} />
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
      <Stack direction="row">
        <RevisionButton t={t} onDetails={onDetails} />
      </Stack>
    </Stack>
  );
}

function ReplicaLines({
  row,
  t,
  hostWide,
}: {
  row: PermissionInventoryEntry;
  t: T;
  hostWide: boolean;
}) {
  return (
    <>
      {" "}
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
    </>
  );
}
