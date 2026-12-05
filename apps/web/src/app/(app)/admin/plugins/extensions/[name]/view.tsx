"use client";

import { DetailPage, ObjectMark } from "@capybara-hq/design";
import { useLocale, useTranslations } from "next-intl";
import { useEffect } from "react";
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
import { useRouter, useSearchParams } from "../../../../../../i18n/navigation";
import { extensionLabel, labelLocale } from "../../../../../../lib/extension-label";
import { adminExtensionHref } from "../../../../../../lib/plugin-surface";
import { adminExtensionsQuery } from "../../../../../../lib/query/admin";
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
 * `/admin/plugins/extensions/[name]`: a deployment extension of the super admin's Plugins surface
 * (org usability spec "Extensions without a single canonical plugin"): the nameplate, then the
 * Extension tab's content alone, no tab row for one view ({@link PlatformExtensionTab}: the
 * deployment switch, the permissions, the deployment configuration and the facts), with no
 * package, install or plugin switch of its own; a built-in, required or config-declared
 * extension's switch is disabled and says why. An extension that has a canonical plugin goes on to
 * that plugin's Extension tab, its query and hash kept (old links to the retired extension page land
 * right). An uninstalled extension whose data is kept (split database mode) shows its login state
 * and "delete data" instead. From the deployment's extensions in the query cache.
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
  const t = useTranslations("catalog.admin.deployment");
  const tk = useTranslations("admin.extensions.dbLogin.kept");
  const locale = useLocale();
  const router = useRouter();
  const read = usePageQuery(adminExtensionsQuery());
  // Unsaved deployment configuration: a link out asks first
  const guard = useLeaveGuard();
  const ext = read.kind === "ready" ? read.data.extensions.find((e) => e.name === name) : undefined;
  const forward =
    ext !== undefined && (ext.canonicalItemId ?? null) !== null ? adminExtensionHref(ext) : null;
  // the incoming query and hash go along (the tab param is the Extension tab's own)
  const params = useSearchParams();
  const search = params.toString();
  useEffect(() => {
    if (forward === null) return;
    const url = new URL(forward, window.location.origin);
    for (const [k, v] of new URLSearchParams(search))
      if (k !== "tab") url.searchParams.append(k, v);
    router.replace(`${url.pathname}${url.search}${window.location.hash}`);
  }, [forward, router, search]);
  const path = [...scope, pw("plugins", "/admin/plugins")];
  if (read.kind === "notFound") return <NotFound />;
  if (read.kind === "error") return <ErrorFrame reset={read.retry} />;
  if (read.kind === "loading" || forward !== null) {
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
        description: t("subtitle"),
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
