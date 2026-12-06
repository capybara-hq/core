"use client";

import { DetailPage, ObjectMark } from "@capybara-hq/design";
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
import { orgCatalogItemQuery } from "../../../../../lib/query/catalog";
import { orgExtensionsQuery } from "../../../../../lib/query/channels";
import { retryOnMountOf } from "../../../../../lib/query/client";
import { usePageQuery } from "../../../../../lib/query/page-query";
import { useWorkspace } from "../../../../../lib/query/workspace";
import NotFound from "../../../not-found";

/**
 * `/plugins/extensions/[name]`: the extension page of the org admin's Plugins surface (plugin
 * package and extension spec §1, §3), for every extension, whatever plugin ships it: the
 * nameplate (named after its plugin package when it has none of its own), then its sections, no
 * tab row ({@link OrgExtensionTab}: its switch, the capabilities with the org configuration and
 * its facts), with no package, install or plugin switch of its own; a required or builtin extension's switch is disabled and says why, and one
 * waiting for its plugin links to the plugin page. Members and guests get the no-access state.
 * From the org's extensions in the query cache, and the package's catalog item (its name, a failed
 * install) as a section read.
 */
export default function DeploymentExtensionView({ name }: { name: string }) {
  const ws = useWorkspace({ min: "admin", setup: "step" });
  if (ws.kind === "pending" || ws.kind === "noOrg") return null;
  if (ws.kind === "noAccess") return <NoAccess need={ws.need} />;
  return (
    <DeploymentExtension
      key={name}
      orgId={ws.orgId}
      name={name}
      superAdmin={ws.me.account.isSuperAdmin}
    />
  );
}

function DeploymentExtension({
  orgId,
  name,
  superAdmin,
}: {
  orgId: string;
  name: string;
  superAdmin: boolean;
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
        loading={{
          content: [
            { kind: "card", card: { field: { control: "switch" } } },
            { kind: "key-value", rows: 5 },
          ],
        }}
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
  onDirty,
  children,
}: {
  orgId: string;
  ext: OrgExtension;
  path: PathSegment[];
  superAdmin: boolean;
  onDirty: (dirty: boolean) => void;
  children: ReactNode;
}) {
  const t = useTranslations("extensionPage");
  const locale = useLocale();
  const canonicalId = ext.canonicalItemId ?? null;
  // The package the extension ships in (its canonical item): its name for the nameplate and
  // whether its install failed; until it answers, or without one, the extension alone
  const iq = orgCatalogItemQuery(orgId, canonicalId ?? "");
  const item = useQuery({
    ...iq,
    enabled: canonicalId !== null,
    retry: false,
    retryOnMount: retryOnMountOf(iq.queryKey),
  }).data?.item;
  const pkg = canonicalId === null ? undefined : item;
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
  return (
    <DetailPage
      header={{
        path: [...path, { label }],
        avatar: <ObjectMark size={40} text={label} image={ext.icon ?? null} />,
        title: label,
        ...(pkg !== undefined && {
          description: t("inPackage", { package: displayNameOf(pkg, locale) }),
        }),
      }}
    >
      <OrgExtensionTab
        orgId={orgId}
        extension={named}
        label={label}
        superAdmin={superAdmin}
        setupFailed={pkg?.setup === "install_failed"}
        {...(canonicalId !== null && {
          overviewHref: `/plugins/${encodeURIComponent(canonicalId)}`,
        })}
        onDirty={onDirty}
      />
      {children}
    </DetailPage>
  );
}
