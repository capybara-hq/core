"use client";

import { Badge, DetailPage, ObjectMark } from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { ErrorFrame } from "../../../../../components/ErrorFrame";
import { useLeaveGuard } from "../../../../../components/LeaveGuard";
import { NoAccess } from "../../../../../components/NoAccess";
import { OrgExtensionTab } from "../../../../../components/plugins/ExtensionTab";
import { type PathSegment, usePagePath, usePathWord } from "../../../../../components/shell/path";
import { displayNameOf } from "../../../../../lib/catalog";
import { extensionLabel, labelLocale } from "../../../../../lib/extension-label";
import type { OrgExtension } from "../../../../../lib/extensions";
import { roleAtLeast } from "../../../../../lib/members";
import { orgCatalogItemQuery } from "../../../../../lib/query/catalog";
import { orgExtensionsQuery } from "../../../../../lib/query/channels";
import { retryOnMountOf } from "../../../../../lib/query/client";
import { usePageQuery } from "../../../../../lib/query/page-query";
import { useWorkspace } from "../../../../../lib/query/workspace";
import NotFound from "../../../not-found";

/**
 * `/plugins/extensions/[name]`: the extension page of the org's Plugins surface (plugin package and
 * extension spec §1, §3), for every extension, whatever plugin ships it: the nameplate (named after
 * its plugin package when it has none of its own; the path goes through the package, an 扩展 badge,
 * 「插件包 X 中的扩展」), then its sections, no tab row ({@link OrgExtensionTab}). An org admin gets
 * its switch, the capabilities with the org configuration and its facts, with no package, install
 * or plugin switch of its own; a required or builtin extension's switch is disabled and says why,
 * and one waiting for its plugin links to the plugin page. A member reads it: the state, the
 * capabilities a member meets and the facts, nothing an org admin's route serves. Guests get the
 * no-access state. From the org's extensions in the query cache (a member's list is the kernel's
 * member projection), and the package's catalog item (its name, a failed install) as a section
 * read. english-comments-ok: quotes the zh UI labels the spec names.
 */
export default function DeploymentExtensionView({ name }: { name: string }) {
  const ws = useWorkspace({ min: "member", setup: "step" });
  if (ws.kind === "pending" || ws.kind === "noOrg") return null;
  if (ws.kind === "noAccess") return <NoAccess need={ws.need} />;
  return (
    <DeploymentExtension
      key={name}
      orgId={ws.orgId}
      name={name}
      superAdmin={ws.me.account.isSuperAdmin}
      // the org role alone, as the kernel's org guard decides (no super admin bypass)
      admin={roleAtLeast(ws.role, "admin")}
      accountId={ws.me.account.id}
    />
  );
}

/** The loading shape: the status section, then the facts. */
const LOADING_CONTENT = [
  { kind: "card" as const, card: { field: { control: "switch" as const } } },
  { kind: "key-value" as const, rows: 5 },
];

function DeploymentExtension({
  orgId,
  name,
  superAdmin,
  admin,
  accountId,
}: {
  orgId: string;
  name: string;
  superAdmin: boolean;
  admin: boolean;
  accountId: string;
}) {
  const scope = usePagePath("org");
  const pw = usePathWord("org");
  const read = usePageQuery(orgExtensionsQuery(orgId));
  // Unsaved org configuration: a link out asks first
  const guard = useLeaveGuard();
  const path = [...scope, pw("plugins", "/plugins")];
  if (read.kind === "notFound") return <NotFound />;
  if (read.kind === "error") return <ErrorFrame reset={read.retry} />;
  if (read.kind === "loading") {
    return (
      <DetailPage
        header={{ path, title: "", loading: { title: true, avatar: true } }}
        loading={{ content: LOADING_CONTENT }}
      />
    );
  }
  const ext: OrgExtension | undefined = read.data.extensions.find((e) => e.plugin === name);
  if (ext === undefined) return <NotFound />;
  return (
    <ExtensionPage
      orgId={orgId}
      ext={ext}
      path={path}
      superAdmin={superAdmin}
      admin={admin}
      accountId={accountId}
      onDirty={guard.setDirty}
    >
      {guard.dialog}
    </ExtensionPage>
  );
}

function ExtensionPage({
  orgId,
  ext,
  path,
  superAdmin,
  admin,
  accountId,
  onDirty,
  children,
}: {
  orgId: string;
  ext: OrgExtension;
  path: PathSegment[];
  superAdmin: boolean;
  admin: boolean;
  accountId: string;
  onDirty: (dirty: boolean) => void;
  children: ReactNode;
}) {
  const t = useTranslations("extensionPage");
  const locale = useLocale();
  const canonicalId = ext.canonicalItemId ?? null;
  // The package the extension ships in (its canonical item): its name for the nameplate and
  // whether its install failed. The page waits for it (the nameplate never shows the extension's
  // name in the package's place); when it cannot be read (gone, or not visible to the viewer) the
  // page is drawn as a deployment extension's, without a package
  const iq = orgCatalogItemQuery(orgId, canonicalId ?? "");
  const read = useQuery({
    ...iq,
    enabled: canonicalId !== null,
    retry: false,
    retryOnMount: retryOnMountOf(iq.queryKey),
  });
  const pkg = canonicalId === null ? undefined : read.data?.item;
  // The switch, its confirmation and the head speak of the extension by a human name: its own
  // display name, else its plugin's (the raw id stays in the facts)
  const named =
    ext.displayName != null || pkg === undefined || pkg.displayName === null
      ? ext
      : { ...ext, displayName: pkg.displayName };
  const label = extensionLabel(
    { name: named.plugin, displayName: named.displayName },
    labelLocale(locale),
  );
  if (canonicalId !== null && read.isPending) {
    return (
      <DetailPage
        header={{ path, title: "", loading: { title: true, avatar: true } }}
        loading={{ content: LOADING_CONTENT }}
      />
    );
  }
  const packageHref =
    canonicalId === null || pkg === undefined
      ? undefined
      : `/plugins/${encodeURIComponent(canonicalId)}`;
  const packageName = pkg === undefined ? undefined : displayNameOf(pkg, locale);
  return (
    <DetailPage
      header={{
        // `<org> / Plugins / <package> / Extension`; a deployment extension: `<org> / Plugins / <name>`
        path:
          packageHref === undefined
            ? [...path, { label }]
            : [...path, { label: packageName ?? label, href: packageHref }, { label: t("badge") }],
        avatar: <ObjectMark size={40} text={label} image={ext.icon ?? null} />,
        title: label,
        status: <Badge>{t("badge")}</Badge>,
        ...(packageName !== undefined && {
          description: t("inPackage", { package: packageName }),
        }),
      }}
    >
      <OrgExtensionTab
        orgId={orgId}
        extension={named}
        label={label}
        superAdmin={superAdmin}
        admin={admin}
        accountId={accountId}
        setupFailed={pkg?.setup === "install_failed"}
        {...(packageHref !== undefined && { overviewHref: packageHref })}
        {...(packageName !== undefined && { packageName })}
        onDirty={onDirty}
      />
      {children}
    </DetailPage>
  );
}
