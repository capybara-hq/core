"use client";

import { EmptyState, FormSection, LinkButton, SettingsPage, Text } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { ErrorFrame } from "../../../../components/ErrorFrame";
import { useOrgDirectoryStatus } from "../../../../components/plugins/capability-panels";
import { useOrgSettingsNav } from "../../../../components/settings-nav";
import { usePagePath, usePathWord } from "../../../../components/shell/path";
import {
  type OrgExtensionRow,
  useOrgExtensionActions,
} from "../../../../components/useOrgExtensionActions";
import type { OrgExtension } from "../../../../lib/extensions";
import { extensionHref } from "../../../../lib/plugin-surface";
import { orgDirectories } from "../../../../lib/query/capability-org";
import { orgExtensionsQuery } from "../../../../lib/query/channels";
import { usePageQuery } from "../../../../lib/query/page-query";

export default function DirectoryView({ orgId, onMembers }: { orgId: string; onMembers(): void }) {
  const t = useTranslations("orgCapability.directory");
  const tm = useTranslations("members");
  const scope = usePagePath("org");
  const pw = usePathWord("org");
  const nav = useOrgSettingsNav();
  const read = usePageQuery(orgExtensionsQuery(orgId));
  if (read.kind === "error") return <ErrorFrame reset={read.retry} />;
  const directories = read.kind === "ready" ? orgDirectories(read.data.extensions) : [];
  return (
    <SettingsPage
      nav={nav}
      activeNav="members"
      header={{
        path: [...scope, pw("settings", "/settings/organization"), pw("members")],
        title: tm("title"),
        tabs: [
          { id: "members", label: tm("title"), onSelect: onMembers },
          { id: "directory", label: t("title"), onSelect: () => {} },
        ],
        activeTab: "directory",
      }}
    >
      {read.kind === "loading" ? (
        <FormSection id="directory-loading" title={t("title")} loading={{ fields: 3 }} />
      ) : directories.length === 0 ? (
        <EmptyState text={t("empty")} />
      ) : (
        <DirectorySections orgId={orgId} directories={directories} />
      )}
    </SettingsPage>
  );
}

function DirectorySections({ orgId, directories }: { orgId: string; directories: OrgExtension[] }) {
  const actions = useOrgExtensionActions({
    orgId,
    canEdit: true,
    extensions: directories,
    onOpen: () => {},
  });
  return actions.rows.map((row) => (
    <DirectorySection key={row.ext.plugin} orgId={orgId} row={row} actions={actions} />
  ));
}

function DirectorySection({
  orgId,
  row,
  actions,
}: {
  orgId: string;
  row: OrgExtensionRow;
  actions: ReturnType<typeof useOrgExtensionActions>;
}) {
  const t = useTranslations("orgCapability.directory");
  const { onSync, busy } = actions.rowProps(row);
  const available = row.ext.enabled && !row.unavailable && !row.needsConfig;
  const { status } = useOrgDirectoryStatus({
    orgId,
    plugin: row.ext.plugin,
    label: row.label,
    active: true,
    onSync,
    syncing: busy === "sync",
    busy: !available || busy !== undefined,
  });
  return (
    <FormSection id={`directory-${row.ext.plugin}`} title={row.label}>
      <LinkButton href={extensionHref(row.ext)}>{t("extension")}</LinkButton>
      {!available && (
        <Text variant="prose" tone="muted">
          {row.state.label}
        </Text>
      )}
      {status}
    </FormSection>
  );
}
