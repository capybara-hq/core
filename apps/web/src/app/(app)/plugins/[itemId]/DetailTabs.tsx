"use client";

import {
  ContentSection,
  DateTime,
  EmptyState,
  FormSection,
  ItemList,
  type ItemListRow,
  KeyValue,
  Stack,
  Text,
  versionLabel,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { ComponentSection } from "../../../../components/CatalogParts";
import { ComponentSwitchList } from "../../../../components/ComponentSwitch";
import { fromOrgDetail } from "../../../../components/plugin-contents/from-org";
import { PluginContents } from "../../../../components/plugin-contents/PluginContents";
import { ExtensionRowLink } from "../../../../components/plugin-contents/rows";
import {
  declaredOfView,
  PackagePermissions,
  realmsOfDisclosure,
} from "../../../../components/plugins/PackagePermissions";
import { useOrgExtensionActions } from "../../../../components/useOrgExtensionActions";
import type {
  FullAccessDisclosure,
  OrgCatalogDetail,
  OrgCatalogItem,
} from "../../../../lib/catalog";
import type { OrgExtension } from "../../../../lib/extensions";
import { extensionHref } from "../../../../lib/plugin-surface";
import { retryOnMountOf } from "../../../../lib/query/client";
import { orgComponentsQuery } from "../../../../lib/query/components";

/**
 * Permissions tab (org admins; spec §1, §4): what the extension of the version the org runs
 * declares, read-only (the org's extension view; a member's projection has none), where it runs
 * and the version the platform approved (its full-access disclosure). A plugin without an
 * extension says so; one whose extension is not on the deployment has no running version to show.
 */
export function OrgPackagePermissions({
  detail,
  extension,
  loaded,
}: {
  detail: OrgCatalogDetail;
  extension: OrgExtension | undefined;
  /** The org's extensions answered. */
  loaded: boolean;
}) {
  const t = useTranslations("packagePermissions");
  if (detail.extension === null) {
    return (
      <PackagePermissions
        audience="org"
        version={detail.item.latestVersion}
        declared={null}
        realms={[]}
      />
    );
  }
  if (extension === undefined) {
    return loaded ? (
      <FormSection id="package-permissions" title={t("declared.title")}>
        <Text tone="muted">{t("declared.noVersion")}</Text>
      </FormSection>
    ) : (
      <FormSection id="package-permissions" title={t("declared.title")} loading={{ fields: 3 }}>
        {null}
      </FormSection>
    );
  }
  const declared = declaredOfView(extension.permissions).filter(
    ({ category }) => category !== "silentTools",
  );
  const disclosure = detail.fullAccessDisclosure ?? null;
  return (
    <>
      <PackagePermissions
        audience="org"
        version={extension.version}
        toolDefaults={new Map(Object.entries(extension.toolDefaults ?? {}))}
        declared={declared}
        realms={realmsOfDisclosure(disclosure, declared)}
      />
      {disclosure !== null && <PlatformApproval disclosure={disclosure} />}
    </>
  );
}

/**
 * The approval the platform gave (its full-access disclosure): the version, who approved it and
 * when, and why it runs with full access; a form section like the tab's others.
 */
function PlatformApproval({ disclosure }: { disclosure: FullAccessDisclosure }) {
  const t = useTranslations("packagePermissions.grants");
  const td = useTranslations("pluginFullAccessDisclosure");
  const version = versionLabel(disclosure.approvedRevision.version);
  return (
    <FormSection id="package-grants" title={t("title")}>
      <Stack gap={12}>
        <Text>{t("orgApproved", { version })}</Text>
        <KeyValue
          wrap
          keyWidth="12ch"
          rows={[
            { k: td("approvedBy"), v: td(`authority.${disclosure.approverAuthority}`) },
            { k: td("approvedAt"), v: <DateTime value={disclosure.approvedAt} /> },
          ]}
        />
        {disclosure.reasons.map((reason) => (
          <Text key={reason} variant="prose" tone="muted">
            {td(`reason.${reason}`)}
          </Text>
        ))}
      </Stack>
    </FormSection>
  );
}

function versionStatus(
  v: string,
  installed: string | null,
  latestVersion: string,
  t: ReturnType<typeof useTranslations<"plugins.versions">>,
): Partial<Pick<ItemListRow, "status">> {
  if (v === installed) return { status: { label: t("installed"), tone: "accent" } };
  if (v === latestVersion) return { status: { label: t("latest") } };
  return {};
}

/**
 * Versions tab (the org's own upload, org admins): the versions the org uploaded, newest first as
 * the kernel lists them, the latest and the one this org runs marked. A new version is uploaded
 * from the plugin list.
 */
export function OwnVersions({ item }: { item: OrgCatalogItem }) {
  const t = useTranslations("plugins.versions");
  const installed = item.installed?.version ?? null;
  return (
    <ContentSection title={t("title")} count={item.versions.length} description={t("description")}>
      <ItemList
        label={t("title")}
        rows={item.versions.map((v) => ({
          id: v,
          title: versionLabel(v),
          ...versionStatus(v, installed, item.latestVersion, t),
        }))}
      />
    </ContentSection>
  );
}

/**
 * The latest version's contents (the shared contents view, detail stage, org audience): the
 * extension, skills, agent templates, connector templates and dependencies. The org section above
 * shows skill and agent descriptions beside their switches. The org extension list supplies the
 * extension name, what it provides and whether it needs configuration. The extension row says its
 * state in the org and links to its page (the one it ships or one several plugins ship); an
 * extension the org's list does not have (not on the deployment) has no page.
 */
export function OrgContents({
  orgId,
  detail,
  extension,
  admin,
}: {
  orgId: string;
  detail: OrgCatalogDetail;
  extension: OrgExtension | undefined;
  admin: boolean;
}) {
  const locale = useLocale();
  const t = useTranslations("orgComponents");
  const q = orgComponentsQuery(orgId, { itemId: detail.item.id });
  const read = useQuery({ ...q, retryOnMount: retryOnMountOf(q.queryKey) });
  const components = read.data?.components;
  // The state words only (a member's say who configures it)
  const { rows } = useOrgExtensionActions({
    orgId,
    canEdit: admin,
    extensions: extension === undefined ? [] : [extension],
    onOpen: () => {},
  });
  const state = rows[0]?.state;
  const model = fromOrgDetail(detail, [], extension, locale, {
    extension: (e) =>
      e === undefined ? null : (
        <ExtensionRowLink
          href={extensionHref(e)}
          {...(state !== undefined && { state: state.label, tone: state.tone })}
        />
      ),
  });
  return (
    <Stack gap={24}>
      {components === undefined && read.error !== null && (
        <Text tone="muted">{t("unavailable")}</Text>
      )}
      {components !== undefined && components.length > 0 && (
        <ComponentSection title={t("inOrg")} count={components.length}>
          <ComponentSwitchList orgId={orgId} admin={admin} components={components} />
        </ComponentSection>
      )}
      <PluginContents
        model={model}
        audience="org"
        stage="detail"
        detailEmpty={components?.length === 0 ? <EmptyState text={t("noneInOrg")} /> : null}
      />
    </Stack>
  );
}
