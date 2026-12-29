"use client";

import {
  Callout,
  Card,
  ContentSection,
  Disclosure,
  Stack,
  Text,
  versionLabel,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { useCapabilityLabel } from "../../../../../components/ExtensionTabs";
import { UpdateImpact } from "../../../../../components/PlatformUpdateDialog";
import { PluginReviewBody } from "../../../../../components/PluginReviewBody";
import { ScopeFields } from "../../../../../components/PluginScopeDialog";
import { fromReview } from "../../../../../components/plugin-contents/from-review";
import { PluginContents } from "../../../../../components/plugin-contents/PluginContents";
import { withUpdateMarks } from "../../../../../components/plugin-contents/update-marks";
import {
  ConsentArea,
  type useReviewConsent,
} from "../../../../../components/plugins/review/PermissionReview";
import { useAdminThemeName } from "../../../../../components/ThemeImpact";
import { Link } from "../../../../../i18n/navigation";
import {
  type CatalogItem,
  type PermissionsMismatch,
  type PlatformUpdatePreview,
  type PluginConfirmResult,
  type PluginReview,
  type PluginScope,
  pluginReviewSensitive,
} from "../../../../../lib/catalog";
import { capabilityOfPoint } from "../../../../../lib/extension-capabilities";
import { extensionLabel, labelLocale } from "../../../../../lib/extension-label";
import { adminExtensionHref } from "../../../../../lib/plugin-surface";
import { adminOrgsQuery } from "../../../../../lib/query/admin";
import { retryOnMountOf } from "../../../../../lib/query/client";
import { type Problem, ProminentError } from "./SourceStep";

export interface ImportedNotUpdatedInfo {
  version: string;
  from: string | null;
  code: string;
}

/**
 * Whether an update's review asks for the acknowledgement (plugin contents spec, ruling R5): only
 * when it adds something sensitive. A new extension brings all of its permissions and warnings;
 * an upgraded one only the sensitive permissions it adds and its migration warnings (they run on
 * this update); a kept one nothing.
 */
export function updateAddsSensitive(review: PluginReview): boolean {
  const ext = review.extension;
  if (ext === undefined || ext.olderThanDeployed === true) return false;
  if (ext.action === "install") return pluginReviewSensitive(review);
  if (ext.action === "upgrade")
    return ext.addedItems.some((i) => i.sensitive) || ext.warnings.length > 0;
  return false;
}

/**
 * The staged package's contents on an update's review: the update stage, the head reading
 * installed -> staged, and the preview's change marks on the rows once it is read.
 */
function UpdateContents({
  review,
  installedVersion,
  preview,
  mismatch,
}: {
  review: PluginReview;
  installedVersion: string | null;
  preview: PlatformUpdatePreview | null;
  mismatch: PermissionsMismatch;
}) {
  const locale = useLocale();
  const model = fromReview(review, { installedVersion, locale });
  return (
    <PluginContents
      model={preview === null ? model : withUpdateMarks(model, preview)}
      audience="platform"
      stage="update"
      mismatch={mismatch}
    />
  );
}

/** {@link UpdateImpact} naming the platform's themes (an update removing some). */
function ThemedUpdateImpact({
  preview,
  orgName,
}: {
  preview: PlatformUpdatePreview;
  orgName(id: string): string | undefined;
}) {
  const themeName = useAdminThemeName();
  return <UpdateImpact preview={preview} orgName={orgName} themeName={themeName} />;
}

/**
 * What an installed plugin's staged version does beyond its rows (the review's last section): the
 * orgs it names are read here, only for an update, and the themes only when it removes some. The
 * kernel reports `needsApproval` false: this confirm approves the permissions the review showed.
 */
function UpdatePreview({ preview }: { preview: PlatformUpdatePreview }) {
  const oq = adminOrgsQuery();
  const orgs = useQuery({ ...oq, retryOnMount: retryOnMountOf(oq.queryKey) }).data?.orgs;
  const orgName = (id: string) => orgs?.find((o) => o.id === id)?.name;
  return preview.themes !== undefined && preview.themes.length > 0 ? (
    <ThemedUpdateImpact preview={preview} orgName={orgName} />
  ) : (
    <UpdateImpact preview={preview} orgName={orgName} />
  );
}

function UpdatePreviewBody({
  updatePreview,
  updateError,
}: {
  updatePreview: PlatformUpdatePreview | null;
  updateError: Problem | null;
}) {
  const tu = useTranslations("catalog.update");
  if (updatePreview !== null) return <UpdatePreview preview={updatePreview} />;
  if (updateError !== null) return <ProminentError problem={updateError} />;
  return (
    <Text variant="prose" tone="muted">
      {tu("loading")}
    </Text>
  );
}

/** Step 1 of the plugin import wizard when updating an already installed platform plugin. */
export function UpdateReviewStep({
  review,
  installedItem,
  updatePreview,
  updateError,
  mismatch,
  permissionReview,
  updateNotice,
  importedNotUpdated,
  consented,
  submitError,
}: {
  review: PluginReview;
  installedItem: CatalogItem | null;
  updatePreview: PlatformUpdatePreview | null;
  updateError: Problem | null;
  mismatch: PermissionsMismatch;
  permissionReview: ReactNode;
  updateNotice: string | undefined;
  importedNotUpdated: ImportedNotUpdatedInfo | null;
  consented: ReturnType<typeof useReviewConsent>;
  submitError: Problem | undefined;
}) {
  const t = useTranslations("catalog.admin.review");
  const tu = useTranslations("catalog.update");

  return (
    <Stack gap={16}>
      {/* 1. What changes: the version move and the orgs it reaches */}
      <ContentSection
        title={tu("after")}
        description={tu("hint", { version: versionLabel(review.version) })}
      >
        <UpdatePreviewBody updatePreview={updatePreview} updateError={updateError} />
      </ContentSection>
      {/* 2. New permissions and warnings */}
      {permissionReview}
      {/* 3. Contents and dependencies: details, never required */}
      <Disclosure summary={tu("details")}>
        <UpdateContents
          review={review}
          installedVersion={installedItem?.latestVersion ?? null}
          preview={updatePreview}
          mismatch={mismatch}
        />
      </Disclosure>
      {/* A stale confirm read the preview again: said next to the confirm it concerns */}
      {updateNotice !== undefined && <Callout tone="warn">{updateNotice}</Callout>}
      {importedNotUpdated === null && <ConsentArea consent={consented} />}
      {importedNotUpdated !== null && (
        <Callout tone="warn">
          <Stack gap={4}>
            <Text>
              {tu("importedNotUpdated", {
                version: versionLabel(importedNotUpdated.version),
                from:
                  importedNotUpdated.from === null ? "—" : versionLabel(importedNotUpdated.from),
                code: importedNotUpdated.code,
              })}
            </Text>
            {installedItem !== null && (
              <Text>
                <Link href={`/admin/plugins/${encodeURIComponent(installedItem.id)}`}>
                  {t("openItem")}
                </Link>
              </Text>
            )}
          </Stack>
        </Callout>
      )}
      {submitError !== undefined && <ProminentError problem={submitError} />}
    </Stack>
  );
}

function ExtensionStatusNote({ review }: { review: PluginReview }) {
  const t = useTranslations("catalog.admin.review");
  const ext = review.extension;
  if (ext === undefined) {
    return <Text tone="muted">{t("noExtension")}</Text>;
  }
  if (ext.olderThanDeployed === true) {
    return (
      <Text variant="prose" tone="warn">
        {t("olderThanDeployed")}
      </Text>
    );
  }
  if (ext.action === "keep") {
    return (
      <Text tone="muted">
        {t("keepExtension", {
          name: ext.name,
          version: versionLabel(ext.currentVersion ?? ext.version),
        })}
      </Text>
    );
  }
  return (
    <Text variant="small" tone="muted">
      {t("deployOn")}
    </Text>
  );
}

function DeployResultCards({ result }: { result: PluginConfirmResult | null }) {
  const t = useTranslations("catalog.admin.review");
  const capabilityLabel = useCapabilityLabel();
  const lang = labelLocale(useLocale());

  if (!result?.deploy) return null;
  const deploy = result.deploy;

  return (
    <>
      {deploy.singleProvider && (
        <Card title={t("deployResult")}>
          <Stack gap={4}>
            <Text tone="warn">
              {t(
                deploy.singleProvider.required === true
                  ? "deployLeftDisabledRequired"
                  : "deployLeftDisabled",
                {
                  name: deploy.name,
                  version: versionLabel(deploy.version),
                  point: capabilityLabel(capabilityOfPoint(deploy.singleProvider.extensionPoint)),
                  other: extensionLabel(deploy.singleProvider.enabled, lang),
                },
              )}
            </Text>
            <Text>
              <Link href={adminExtensionHref({ name: deploy.singleProvider.enabled.name })}>
                {t("openEnabled", {
                  name: extensionLabel(deploy.singleProvider.enabled, lang),
                })}
              </Link>
            </Text>
            <Text>
              <Link href={`/admin/plugins/${result.item.id}`}>{t("openItem")}</Link>
            </Text>
          </Stack>
        </Card>
      )}
      {deploy.result === "failed" && (
        <Card title={t("deployResult")}>
          <Stack gap={4}>
            <Text tone="fail">
              {t("deployFailed", {
                name: deploy.name,
                version: versionLabel(deploy.version),
                code: deploy.code ?? "",
              })}
            </Text>
            {deploy.message !== undefined && (
              <Text variant="small" tone="muted">
                {deploy.message}
              </Text>
            )}
            <Text>
              <Link href={`/admin/plugins/${result.item.id}`}>{t("openItem")}</Link>
            </Text>
          </Stack>
        </Card>
      )}
    </>
  );
}

/** Step 1 of the plugin import wizard when installing a new platform plugin. */
export function InstallReviewStep({
  review,
  mismatch,
  installedVersion,
  permissionReview,
  modePending,
  linkedOrgName,
  target,
  onScopeChange,
  submitting,
  result,
  scopeInvalid,
  consented,
  scopedError,
  submitError,
}: {
  review: PluginReview;
  mismatch: PermissionsMismatch;
  installedVersion: string | null;
  permissionReview: ReactNode;
  modePending: boolean;
  linkedOrgName: string | undefined;
  target: { scope: PluginScope; orgs: string[] };
  onScopeChange: (next: { scope: PluginScope; orgs: string[] }) => void;
  submitting: boolean;
  result: PluginConfirmResult | null;
  scopeInvalid: boolean;
  consented: ReturnType<typeof useReviewConsent>;
  scopedError: Problem | null;
  submitError: Problem | undefined;
}) {
  const t = useTranslations("catalog.admin.review");

  return (
    <Stack gap={16}>
      <PluginReviewBody review={review} mismatch={mismatch} installedVersion={installedVersion} />
      {permissionReview}
      {/* An install ends here: the scope, the sensitive ack and the result sit under the review */}
      {!modePending && (
        <Stack gap={16}>
          <ExtensionStatusNote review={review} />
          <Card title={t("scopeTitle")}>
            <Stack gap={8}>
              {linkedOrgName !== undefined && (
                <Text variant="small" tone="muted">
                  {t("requestDefault", { org: linkedOrgName })}
                </Text>
              )}
              <ScopeFields
                scope={target.scope}
                orgs={target.orgs}
                onScope={(next) =>
                  onScopeChange({ scope: next, orgs: next === "named" ? target.orgs : [] })
                }
                onOrgs={(next) => onScopeChange({ scope: "named", orgs: next })}
                disabled={submitting || result !== null}
              />
              {scopeInvalid && (
                <Text variant="small" tone="muted">
                  {t("namedNeedsOrg")}
                </Text>
              )}
            </Stack>
          </Card>
          <ConsentArea consent={consented} />
          {scopedError !== null && <ProminentError problem={scopedError} />}
          {submitError !== undefined && <ProminentError problem={submitError} />}
          <DeployResultCards result={result} />
        </Stack>
      )}
    </Stack>
  );
}
