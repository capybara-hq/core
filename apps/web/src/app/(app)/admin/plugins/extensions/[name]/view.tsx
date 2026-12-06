"use client";

import { Badge, DetailPage, ObjectMark } from "@capybara-hq/design";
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
import {
  PlatformExtensionTab,
  usePlatformExtensionActions,
} from "../../../../../../components/plugins/PlatformExtensionTab";
import { usePagePath, usePathWord } from "../../../../../../components/shell/path";
import { useSearchParams } from "../../../../../../i18n/navigation";
import type { AdminExtension } from "../../../../../../lib/admin-extensions";
import { type CatalogItemDetail, displayNameOf } from "../../../../../../lib/catalog";
import { extensionLabel, labelLocale } from "../../../../../../lib/extension-label";
import { adminExtensionsQuery, catalogItemQuery } from "../../../../../../lib/query/admin";
import { retryOnMountOf } from "../../../../../../lib/query/client";
import { usePageQuery } from "../../../../../../lib/query/page-query";
import { useAdmin } from "../../../../../../lib/query/workspace";
import NotFound from "../../../../not-found";

/**
 * The page's loading shape: 运行状态 (the switch over its five facts: state, replicas, version,
 * how it runs, the package), then 扩展详情.
 * english-comments-ok: quotes the zh UI labels the spec names.
 */
const LOADING = {
  content: [
    { kind: "card" as const, card: { field: { control: "switch" as const } } },
    { kind: "key-value" as const, rows: 5 },
    { kind: "key-value" as const, rows: 4 },
  ],
};

/**
 * `/admin/plugins/extensions/[name]`: the extension page of the super admin's Plugins surface
 * (plugin package and extension spec §1, §3), for every extension, whatever plugin ships it. Its
 * head: the path `平台 / 插件 / <package> / 扩展` (a deployment extension without a package:
 * `平台 / 插件 / <name>`), the name and mark, the 扩展 badge, the line 「插件包 X 中的扩展」 and the ⋯
 * menu (清空配置, 卸载扩展, decision 3); then its sections ({@link PlatformExtensionTab}: the
 * deployment switch and run facts, the capabilities with their configuration, the setup guides and
 * the facts), no tab row; a built-in, required or config-declared extension's switch is disabled
 * and says why. An uninstalled extension whose data is kept (split database mode) shows its login
 * state and "delete data" instead. From the deployment's extensions in the query cache.
 * english-comments-ok: quotes the zh UI labels the spec names.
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
  const read = usePageQuery(adminExtensionsQuery());
  const ext = read.kind === "ready" ? read.data.extensions.find((e) => e.name === name) : undefined;
  const params = useSearchParams();
  // The package the extension ships in (its canonical item), for the nameplate: a section read
  const canonicalId = ext?.canonicalItemId ?? null;
  const iq = catalogItemQuery(canonicalId ?? "");
  const pkgRead = useQuery({
    ...iq,
    enabled: canonicalId !== null,
    retry: false,
    retryOnMount: retryOnMountOf(iq.queryKey),
  });
  const pkg = pkgRead.data?.item;
  const path = [...scope, pw("plugins", "/admin/plugins")];
  if (read.kind === "notFound") return <NotFound />;
  if (read.kind === "error") return <ErrorFrame reset={read.retry} />;
  // the head's path and line name the package: held until its read settles, so the head does not
  // move; a failed read draws the head without a package
  if (read.kind === "loading" || (canonicalId !== null && pkgRead.isPending)) {
    return (
      <DetailPage
        header={{
          path,
          title: "",
          status: <Badge>{t("badge")}</Badge>,
          loading: { title: true, avatar: true },
        }}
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
          status: <Badge>{t("badge")}</Badge>,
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
  return (
    <ExtensionPage
      extension={ext}
      drainSeconds={read.data.drainSeconds}
      orgId={orgId}
      path={path}
      pkg={canonicalId !== null ? pkg : undefined}
    />
  );
}

/** The page of an extension on the deployment: its head with the ⋯ menu, then its sections. */
function ExtensionPage({
  extension: ext,
  drainSeconds,
  orgId,
  path,
  pkg,
}: {
  extension: AdminExtension;
  drainSeconds: number;
  orgId: string | null;
  path: { label: string; href?: string }[];
  pkg: CatalogItemDetail["item"] | undefined;
}) {
  const t = useTranslations("extensionPage");
  const locale = useLocale();
  // Unsaved deployment configuration: a link out asks first
  const guard = useLeaveGuard();
  const { actions, dialogs } = usePlatformExtensionActions({ extension: ext, drainSeconds, orgId });
  const label = extensionLabel(ext, labelLocale(locale));
  const canonicalId = ext.canonicalItemId ?? null;
  const packageName = pkg !== undefined ? displayNameOf(pkg, locale) : null;
  return (
    <DetailPage
      header={{
        // 平台 / 插件 / <package> / 扩展; without a package 平台 / 插件 / <name> (english-comments-ok: zh UI labels)
        path:
          canonicalId !== null && packageName !== null
            ? [
                ...path,
                { label: packageName, href: `/admin/plugins/${encodeURIComponent(canonicalId)}` },
                { label: t("badge") },
              ]
            : [...path, { label }],
        avatar: <ObjectMark size={40} text={label} image={ext.icon ?? null} />,
        title: label,
        status: <Badge>{t("badge")}</Badge>,
        ...(packageName !== null && { description: t("inPackage", { package: packageName }) }),
        actions,
      }}
    >
      <PlatformExtensionTab
        extension={ext}
        drainSeconds={drainSeconds}
        orgId={orgId}
        label={label}
        onDirty={guard.setDirty}
        pkg={pkg}
      />
      {guard.dialog}
      {dialogs}
    </DetailPage>
  );
}
