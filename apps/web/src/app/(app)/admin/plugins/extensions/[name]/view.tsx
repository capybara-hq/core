"use client";

import { DetailPage, ObjectMark } from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { ErrorFrame } from "../../../../../../components/ErrorFrame";
import { useLeaveGuard } from "../../../../../../components/LeaveGuard";
import { NoAccess } from "../../../../../../components/NoAccess";
import {
  DELETE_DATA_PARAM,
  KeptDataStatus,
} from "../../../../../../components/plugins/ExtensionDbLogin";
import { ExtensionConfigSection } from "../../../../../../components/plugins/ExtensionTab";
import { PlatformExtensionTab } from "../../../../../../components/plugins/PlatformExtensionTab";
import { usePagePath, usePathWord } from "../../../../../../components/shell/path";
import { useSearchParams } from "../../../../../../i18n/navigation";
import { displayNameOf } from "../../../../../../lib/catalog";
import { extensionLabel, labelLocale } from "../../../../../../lib/extension-label";
import { adminExtensionsQuery, catalogItemQuery } from "../../../../../../lib/query/admin";
import { retryOnMountOf } from "../../../../../../lib/query/client";
import { usePageQuery } from "../../../../../../lib/query/page-query";
import { useAdmin } from "../../../../../../lib/query/workspace";
import NotFound from "../../../../not-found";

/** The page's loading shape: the switch section, then the facts. */
const LOADING = {
  content: [
    { kind: "card" as const, card: { field: { control: "switch" as const } } },
    { kind: "key-value" as const, rows: 5 },
  ],
};

/**
 * `/admin/plugins/extensions/[name]`: the extension page of the super admin's Plugins surface
 * (plugin package and extension spec §1, §3), for every extension, whatever plugin ships it: the
 * nameplate (with the plugin package it ships in), then its sections ({@link PlatformExtensionTab}:
 * the deployment switch, the capabilities with their configuration, the setup guides and the
 * facts), no tab row; a
 * built-in, required or config-declared extension's switch is disabled and says why. An
 * uninstalled extension whose data is kept (split database mode) shows its login state and
 * "delete data" instead. From the deployment's extensions in the query cache.
 */
export default function AdminDeploymentExtensionView({ name }: { name: string }) {
  const gate = useAdmin();
  if (gate.kind === "pending") return null;
  if (gate.kind === "noAccess") return <NoAccess need={gate.need} />;
  return <DeploymentExtension key={name} name={name} orgId={gate.me.currentOrgId} />;
}

function DeploymentExtension({ name, orgId }: { name: string; orgId: string | null }) {
  const scope = usePagePath("admin");
  const pw = usePathWord("admin");
  const t = useTranslations("extensionPage");
  const tk = useTranslations("admin.extensions.dbLogin.kept");
  const locale = useLocale();
  const read = usePageQuery(adminExtensionsQuery());
  // Unsaved deployment configuration: a link out asks first
  const guard = useLeaveGuard();
  const ext = read.kind === "ready" ? read.data.extensions.find((e) => e.name === name) : undefined;
  const params = useSearchParams();
  // The package the extension ships in (its canonical item), for the nameplate: a section read
  const canonicalId = ext?.canonicalItemId ?? null;
  const iq = catalogItemQuery(canonicalId ?? "");
  const pkg = useQuery({
    ...iq,
    enabled: canonicalId !== null,
    retry: false,
    retryOnMount: retryOnMountOf(iq.queryKey),
  }).data?.item;
  const path = [...scope, pw("plugins", "/admin/plugins")];
  if (read.kind === "notFound") return <NotFound />;
  if (read.kind === "error") return <ErrorFrame reset={read.retry} />;
  if (read.kind === "loading") {
    return (
      <DetailPage
        header={{ path, title: "", loading: { title: true, avatar: true } }}
        loading={LOADING}
      />
    );
  }
  if (ext === undefined) {
    // uninstalled, its data kept (split database mode): the login state and "delete data"
    const kept = read.data.dataKept?.find((e) => e.name === name);
    if (kept === undefined) return <NotFound />;
    return (
      <DetailPage
        header={{
          path: [...path, { label: name }],
          avatar: <ObjectMark size={40} text={name} />,
          title: name,
          description: tk("description"),
        }}
      >
        <ExtensionConfigSection
          id="extension-data"
          title={tk("title")}
          description={tk("sectionDescription")}
        >
          <KeptDataStatus
            kept={kept}
            orgId={orgId}
            initialConfirm={params.get(DELETE_DATA_PARAM) === "1"}
          />
        </ExtensionConfigSection>
      </DetailPage>
    );
  }
  const label = extensionLabel(ext, labelLocale(locale));
  return (
    <DetailPage
      header={{
        path: [...path, { label }],
        avatar: <ObjectMark size={40} text={label} image={ext.icon ?? null} />,
        title: label,
        ...(canonicalId !== null &&
          pkg !== undefined && {
            description: t("inPackage", { package: displayNameOf(pkg, locale) }),
          }),
      }}
    >
      <PlatformExtensionTab
        extension={ext}
        drainSeconds={read.data.drainSeconds}
        orgId={orgId}
        label={label}
        onDirty={guard.setDirty}
      />
      {guard.dialog}
    </DetailPage>
  );
}
