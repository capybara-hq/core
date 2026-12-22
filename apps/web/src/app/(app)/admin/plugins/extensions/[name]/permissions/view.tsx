"use client";

import {
  Button,
  Callout,
  ContentSection,
  Stack,
  Text,
  TextLink,
  useToast,
  versionLabel,
  WizardPage,
} from "@capybara-hq/design";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { ErrorFrame } from "../../../../../../../components/ErrorFrame";
import { FormError } from "../../../../../../../components/form-error";
import { NoAccess } from "../../../../../../../components/NoAccess";
import {
  ClientFiles,
  PermissionReview as LegacyPermissionDetails,
} from "../../../../../../../components/PermissionReview";
import { PersonalModeNotice } from "../../../../../../../components/plugins/PersonalModeNotice";
import {
  ConsentArea,
  PermissionReview,
  useReviewConsent,
} from "../../../../../../../components/plugins/review/PermissionReview";
import { RestorePermissionKeys } from "../../../../../../../components/plugins/review/RestorePermissionKeys";
import { usePagePath, usePathWord } from "../../../../../../../components/shell/path";
import { useRouter, useSearchParams } from "../../../../../../../i18n/navigation";
import {
  approveExtension,
  restoreExtensionPermissions,
} from "../../../../../../../lib/admin-extensions";
import { storageObservation } from "../../../../../../../lib/admin-isolation";
import { ApiClientError } from "../../../../../../../lib/api";
import { safeReturnTo } from "../../../../../../../lib/auth-sources";
import {
  type ExtensionPermissionApproval,
  type ExtensionPermissionRestore,
  scopeReviewSearch,
  type TargetApprovalScope,
  targetApprovalScope,
} from "../../../../../../../lib/permission-review";
import {
  adminExtensionQuery,
  extensionChangeKeys,
  extensionPermissionReviewQuery,
} from "../../../../../../../lib/query/admin";
import { keys } from "../../../../../../../lib/query/keys";
import { useAppMutation } from "../../../../../../../lib/query/mutation";
import { usePageQuery } from "../../../../../../../lib/query/page-query";
import { useAdmin } from "../../../../../../../lib/query/workspace";
import { useErrorMessage } from "../../../../../../../lib/use-error-message";
import NotFound from "../../../../../not-found";

export default function ExtensionPermissionConfirmView({ name }: { name: string }) {
  const gate = useAdmin();
  const search = useSearchParams();
  const scope = targetApprovalScope(search);
  const back = safeReturnTo(search.get("back"));
  if (gate.kind === "pending") return null;
  if (gate.kind === "noAccess") return <NoAccess need={gate.need} />;
  return (
    <Review
      key={`${name}${scopeReviewSearch(scope)}`}
      name={name}
      orgId={gate.me.currentOrgId}
      target={scope}
      returnTo={/^\/admin\/plugins\/[\w-]+$/.test(back) ? back : undefined}
    />
  );
}

function Review({
  name,
  orgId,
  target,
  returnTo,
}: {
  name: string;
  orgId: string | null;
  target: TargetApprovalScope | undefined;
  returnTo: string | undefined;
}) {
  const t = useTranslations("admin.extensions.approve");
  const tc = useTranslations("catalog.admin.permissionReview");
  const common = useTranslations("common");
  const extensions = useTranslations("extensions");
  const scopes = useTranslations("catalog.scope");
  const path = usePagePath("admin");
  const pw = usePathWord("admin");
  const router = useRouter();
  const toast = useToast();
  const qc = useQueryClient();
  const errorMessage = useErrorMessage();
  const query = extensionPermissionReviewQuery(name, target);
  const read = usePageQuery(query);
  const live = usePageQuery(adminExtensionQuery(name));
  const [error, setError] = useState<{ code: string; message: string }>();
  const back = `/admin/plugins/extensions/${encodeURIComponent(name)}`;
  const approval = useAppMutation({
    fn: (body: ExtensionPermissionApproval) => approveExtension(name, body),
    invalidates: () => [
      keys.deployment().extension(name),
      keys.deployment().extensions(),
      keys.deployment().catalog(),
      keys.deployment().catalogItemsAll(),
      keys.deployment().catalogPending(),
      ...extensionChangeKeys(orgId),
    ],
  });

  const restore = useAppMutation({
    fn: (body: ExtensionPermissionRestore) => restoreExtensionPermissions(name, body),
    invalidates: () => [
      keys.deployment().extensionPermissionReview(name),
      keys.deployment().extension(name),
      keys.deployment().extensions(),
      keys.deployment().catalog(),
      keys.deployment().catalogItemsAll(),
      keys.deployment().catalogPending(),
      ...extensionChangeKeys(orgId),
    ],
  });

  const data = read.kind === "ready" && live.kind === "ready" ? read.data : undefined;
  const storage =
    data?.isolation === "not_configured" && read.kind === "ready"
      ? storageObservation(data.personalStorage, read.refreshFailed)
      : undefined;
  const review = data?.review;
  const restoration = target === undefined ? data?.restoration : undefined;
  const warnings = live.kind === "ready" ? live.data.warnings : [];
  const warningKey =
    live.kind === "ready" && review ? `${review.hash}:${live.data.reviewHash}` : undefined;
  // One consent beside the submit button: sensitive items read, full-access realms, platform
  // credentials (the kernel still gets each acknowledgement it requires)
  const consented = useReviewConsent(review, {
    sensitive: warnings.some((warning) => warning.sensitive),
    key: warningKey,
    disabled: approval.isPending,
  });
  const acknowledgement = consented.ack;
  if (read.kind === "notFound" || live.kind === "notFound") return <NotFound />;
  const unavailable =
    read.kind === "error" && read.code === "extension.permission_review_unavailable";
  if (read.kind === "error" && !unavailable) return <ErrorFrame reset={read.retry} />;
  if (live.kind === "error" && !unavailable) return <ErrorFrame reset={live.retry} />;

  const stale =
    error?.code === "extension.permission_review_stale" ||
    error?.code === "plugin.full_access_ack_invalid";
  const blocked = review?.blocked !== undefined;

  const submit = async () => {
    if (
      data === undefined ||
      blocked ||
      consented.pending ||
      (data.review.acknowledge.length > 0 && acknowledgement === undefined)
    )
      return;
    setError(undefined);
    try {
      await approval.mutateAsync({
        revision: data.revision,
        reviewHash: data.review.hash,
        ...(target !== undefined && { approvalScope: target }),
        ...(acknowledgement === undefined ? {} : { fullAccessAcknowledgement: acknowledgement }),
      });
      toast.success(t("done"));
      router.replace(returnTo ?? back);
    } catch (cause) {
      const code = cause instanceof ApiClientError ? cause.code : "unknown";
      setError({
        code,
        message: code === "extension.permission_review_stale" ? t("stale") : errorMessage(cause),
      });
    }
  };

  return (
    <WizardPage
      header={{
        path: [
          ...path,
          pw("plugins", "/admin/plugins"),
          { label: name, href: back },
          { label: t("title") },
        ],
        title: data ? `${name} · ${versionLabel(data.revision.version)}` : t("title"),
        ...(review !== undefined && {
          description: blocked
            ? t("descriptionBlocked")
            : review.acknowledge.length > 0
              ? t("descriptionFullAccess")
              : t("descriptionIsolated"),
        }),
      }}
      steps={[t("title")]}
      current={0}
      actionRow={{
        // the acknowledgement sits beside the button it unlocks (option A)
        ...(consented.pending && { note: tc("consentWaitingShort") }),
        ...(blocked && { note: t("blockedNote") }),
        cancel: { label: common("cancel"), onSelect: () => router.push(returnTo ?? back) },
        primary: unavailable
          ? { label: common("retry"), onSelect: read.retry }
          : {
              label: t("submit"),
              onSelect: () => void submit(),
              loading: approval.isPending,
              disabled:
                data === undefined ||
                read.kind !== "ready" ||
                read.refreshing ||
                (live.kind === "ready" && live.refreshing) ||
                stale ||
                restore.isPending ||
                blocked ||
                consented.pending ||
                (data.review.acknowledge.length > 0 && acknowledgement === undefined),
            },
      }}
      {...(data === undefined &&
        !unavailable && { loading: { content: [{ kind: "lines" as const, lines: 4 }] } })}
    >
      {unavailable && (
        <Callout tone="warn" action={{ label: t("pluginDetails"), href: back }}>
          {t("unavailable")}
        </Callout>
      )}
      {data && review && (
        <Stack gap={16}>
          {data.isolation === "not_configured" && <PersonalModeNotice storage={storage} review />}
          {target !== undefined && (
            <Callout tone="info">
              <Stack gap={4}>
                <Text variant="small">{t("targetScope")}</Text>
                <Text variant="prose">
                  {scopes(review.display.approvalScope.mode)}
                  {data.scopeOrgNames?.length ? ` · ${data.scopeOrgNames.join(", ")}` : ""}
                </Text>
              </Stack>
            </Callout>
          )}
          {error && <FormError message={error.message} />}
          {stale && (
            <Stack direction="row">
              <Button
                loading={read.kind === "ready" && read.refreshing}
                onClick={() => {
                  consented.reset();
                  void Promise.all([
                    qc.refetchQueries({ queryKey: query.queryKey }, { throwOnError: true }),
                    qc.refetchQueries(
                      { queryKey: adminExtensionQuery(name).queryKey },
                      { throwOnError: true },
                    ),
                  ])
                    .then(() => setError(undefined))
                    .catch(() => {});
                }}
              >
                {t("refresh")}
              </Button>
            </Stack>
          )}
          {live.kind === "ready" && live.data.canonicalItemId && (
            <Text variant="prose" tone="muted">
              {t("updateElsewhere")}{" "}
              <TextLink href={`/admin/plugins/${encodeURIComponent(live.data.canonicalItemId)}`}>
                {t("updateElsewhereLink")}
              </TextLink>
            </Text>
          )}
          {warnings.length > 0 && (
            <LegacyPermissionDetails plugin={name} groups={[]} warnings={warnings} />
          )}
          <PermissionReview
            review={review}
            serverPlacementUnverified={storage?.state === "unverified"}
            placement={
              storage?.state === "unavailable"
                ? { ...data.placement, server: "unavailable" }
                : data.placement
            }
            isolation={data.isolation}
            version={data.revision.version}
            clientFiles={data.clientFiles}
            privateEndpoints={data.privateEndpoints}
            plugin={name}
            restoreActions={
              restoration && {
                keys: restoration.choices.map(({ key }) => key),
                content: (
                  <RestorePermissionKeys
                    key={restoration.hash}
                    review={review}
                    restoration={restoration}
                    disabled={approval.isPending || (read.kind === "ready" && read.refreshing)}
                    pending={restore.isPending}
                    onRestore={async (keys, realms, platformCredentialKeys) => {
                      await restore.mutateAsync({
                        revision: data.revision,
                        reviewHash: restoration.hash,
                        generation: restoration.generation,
                        disabledKeys: restoration.disabledKeys,
                        keys,
                        ...((realms.length > 0 || platformCredentialKeys?.length) && {
                          fullAccessAcknowledgement: {
                            reviewHash: restoration.hash,
                            realms,
                            ...(platformCredentialKeys && { platformCredentialKeys }),
                          },
                        }),
                      });
                      toast.success(t("restore.done"));
                    }}
                    onRefresh={() => qc.refetchQueries({ queryKey: query.queryKey })}
                  />
                ),
              }
            }
          />
          {data.clientFiles && (
            <ContentSection title={extensions("category.client")}>
              <Stack gap={4}>
                <ClientFiles
                  files={data.clientFiles.map(({ path, size }) => ({ path, bytes: size }))}
                />
              </Stack>
            </ContentSection>
          )}
          <ConsentArea consent={consented} />
        </Stack>
      )}
    </WizardPage>
  );
}
