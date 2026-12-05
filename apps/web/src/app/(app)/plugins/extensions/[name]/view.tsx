"use client";

import { DetailPage, ObjectMark } from "@capybara-hq/design";
import { useLocale, useTranslations } from "next-intl";
import { ErrorFrame } from "../../../../../components/ErrorFrame";
import { useLeaveGuard } from "../../../../../components/LeaveGuard";
import { NoAccess } from "../../../../../components/NoAccess";
import { OrgExtensionTab } from "../../../../../components/plugins/ExtensionTab";
import { usePagePath, usePathWord } from "../../../../../components/shell/path";
import { extensionLabel, labelLocale } from "../../../../../lib/extension-label";
import type { OrgExtension } from "../../../../../lib/extensions";
import { orgExtensionsQuery } from "../../../../../lib/query/channels";
import { usePageQuery } from "../../../../../lib/query/page-query";
import { useWorkspace } from "../../../../../lib/query/workspace";
import NotFound from "../../../not-found";

/**
 * `/plugins/extensions/[name]`: the extension page of the org admin's Plugins surface (plugin
 * package and extension spec §1, §3), for every extension, whatever plugin ships it: the
 * nameplate, then one column of sections, no tab row ({@link OrgExtensionTab}: its switch, the
 * capabilities with the org configuration and its facts), with no package, install or plugin
 * switch of its own; a required or builtin extension's switch is disabled and says why, and one
 * waiting for its plugin links to the plugin page. Members and guests get the no-access state.
 * From the org's extensions in the query cache.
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
  const t = useTranslations("plugins");
  const locale = useLocale();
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
  const label = extensionLabel(
    { name: ext.plugin, displayName: ext.displayName },
    labelLocale(locale),
  );
  return (
    <DetailPage
      header={{
        path: [...path, { label }],
        avatar: <ObjectMark size={40} text={label} image={ext.icon ?? null} />,
        title: label,
        description: t("deployment.subtitle"),
      }}
    >
      <OrgExtensionTab
        orgId={orgId}
        extension={ext}
        label={label}
        superAdmin={superAdmin}
        {...(ext.canonicalItemId != null && {
          overviewHref: `/plugins/${encodeURIComponent(ext.canonicalItemId)}`,
        })}
        onDirty={guard.setDirty}
      />
      {guard.dialog}
    </DetailPage>
  );
}
