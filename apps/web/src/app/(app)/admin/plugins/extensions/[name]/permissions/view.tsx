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
  type AdminExtension,
  approveExtension,
  restoreExtensionPermissions,
} from "../../../../../../../lib/admin-extensions";
import { storageObservation } from "../../../../../../../lib/admin-isolation";
import { ApiClientError } from "../../../../../../../lib/api";
import { safeReturnTo } from "../../../../../../../lib/auth-sources";
import {
  type ExtensionPermissionApproval,
  type ExtensionPermissionRestore,
  type ExtensionPermissionReview,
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

type ApproveT = ReturnType<typeof useTranslations<"admin.extensions.approve">>;

function reviewDescription(
  review: { blocked?: unknown; acknowledge: readonly unknown[] } | undefined,
  blocked: boolean,
  t: ApproveT,
): string | undefined {
  if (review === undefined) return undefined;
  if (blocked) return t("descriptionBlocked");
  return review.acknowledge.length > 0 ? t("descriptionFullAccess") : t("descriptionIsolated");
}

function formatApprovalError(
  cause: unknown,
  t: ApproveT,
  errorMessage: (e: unknown) => string,
): { code: string; message: string } {
  const code = cause instanceof ApiClientError ? cause.code : "unknown";
  return {
    code,
    message: code === "extension.permission_review_stale" ? t("stale") : errorMessage(cause),
  };
}

function buildApprovalPayload(
  data: ReviewData,
  target: TargetApprovalScope | undefined,
  acknowledgement: ReturnType<typeof useReviewConsent>["ack"],
): ExtensionPermissionApproval {
  return {
    revision: data.revision,
    reviewHash: data.review.hash,
    ...(target !== undefined && { approvalScope: target }),
    ...(acknowledgement === undefined ? {} : { fullAccessAcknowledgement: acknowledgement }),
  };
}

function isSubmitBlocked({
  data,
  readReady,
  refreshing,
  stale,
  restorePending,
  blocked,
  consentPending,
  missingAck,
}: {
  data: ReviewData | undefined;
  readReady: boolean;
  refreshing: boolean;
  stale: boolean;
  restorePending: boolean;
  blocked: boolean;
  consentPending: boolean;
  missingAck: boolean;
}): boolean {
  return (
    data === undefined ||
    !readReady ||
    refreshing ||
    stale ||
    restorePending ||
    blocked ||
    consentPending ||
    missingAck
  );
}

function useReviewMutations(name: string, orgId: string | null) {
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

  return { approval, restore };
}

function reviewReadFallback(
  read: ReturnType<typeof usePageQuery<ExtensionPermissionReview>>,
  live: ReturnType<typeof usePageQuery<AdminExtension>>,
  unavailable: boolean,
) {
  if (read.kind === "notFound" || live.kind === "notFound") return <NotFound />;
  if (read.kind === "error" && !unavailable) return <ErrorFrame reset={read.retry} />;
  if (live.kind === "error" && !unavailable) return <ErrorFrame reset={live.retry} />;
  return null;
}

function isStaleError(error: { code: string; message: string } | undefined): boolean {
  return (
    error?.code === "extension.permission_review_stale" ||
    error?.code === "plugin.full_access_ack_invalid"
  );
}

function buildReviewActionRow({
  consentedPending,
  blocked,
  unavailable,
  retry,
  submit,
  approvalPending,
  submitDisabled,
  onCancel,
  t,
  tc,
  common,
}: {
  consentedPending: boolean;
  blocked: boolean;
  unavailable: boolean;
  retry?: () => void;
  submit(): void;
  approvalPending: boolean;
  submitDisabled: boolean;
  onCancel(): void;
  t: ApproveT;
  tc: ReturnType<typeof useTranslations<"catalog.admin.permissionReview">>;
  common: ReturnType<typeof useTranslations<"common">>;
}) {
  const primary =
    unavailable && retry !== undefined
      ? { label: common("retry"), onSelect: retry }
      : {
          label: t("submit"),
          onSelect: submit,
          loading: approvalPending,
          disabled: submitDisabled,
        };
  return {
    // the acknowledgement sits beside the button it unlocks (option A)
    ...(consentedPending && { note: tc("consentWaitingShort") }),
    ...(blocked && { note: t("blockedNote") }),
    cancel: { label: common("cancel"), onSelect: onCancel },
    primary,
  };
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
  const { approval, restore } = useReviewMutations(name, orgId);

  const data = read.kind === "ready" && live.kind === "ready" ? read.data : undefined;
  const storage =
    data?.isolation === "not_configured" && read.kind === "ready"
      ? storageObservation(data.personalStorage, read.refreshFailed)
      : undefined;
  const review = data?.review;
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
  const unavailable =
    read.kind === "error" && read.code === "extension.permission_review_unavailable";
  const fallback = reviewReadFallback(read, live, unavailable);
  if (fallback !== null) return fallback;

  const stale = isStaleError(error);
  const blocked = review?.blocked !== undefined;
  const readRefreshing = read.kind === "ready" && read.refreshing;
  const liveRefreshing = live.kind === "ready" && live.refreshing;
  const missingAck =
    data !== undefined && data.review.acknowledge.length > 0 && acknowledgement === undefined;
  const submitDisabled = isSubmitBlocked({
    data,
    readReady: read.kind === "ready",
    refreshing: readRefreshing || liveRefreshing,
    stale,
    restorePending: restore.isPending,
    blocked,
    consentPending: consented.pending,
    missingAck,
  });

  const submit = async () => {
    if (data === undefined || blocked || consented.pending || missingAck) return;
    setError(undefined);
    try {
      await approval.mutateAsync(buildApprovalPayload(data, target, acknowledgement));
      toast.success(t("done"));
      router.replace(returnTo ?? back);
    } catch (cause) {
      setError(formatApprovalError(cause, t, errorMessage));
    }
  };

  const refreshStale = () => {
    consented.reset();
    void Promise.all([
      qc.refetchQueries({ queryKey: query.queryKey }, { throwOnError: true }),
      qc.refetchQueries({ queryKey: adminExtensionQuery(name).queryKey }, { throwOnError: true }),
    ])
      .then(() => setError(undefined))
      .catch(() => {});
  };

  const description = reviewDescription(review, blocked, t);
  const canonicalItemId = live.kind === "ready" ? live.data.canonicalItemId : undefined;
  const loadingProp =
    data === undefined && !unavailable
      ? { loading: { content: [{ kind: "lines" as const, lines: 4 }] } }
      : {};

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
        ...(description !== undefined && { description }),
      }}
      steps={[t("title")]}
      current={0}
      actionRow={buildReviewActionRow({
        consentedPending: consented.pending,
        blocked,
        unavailable,
        ...(read.kind === "error" ? { retry: read.retry } : {}),
        submit: () => void submit(),
        approvalPending: approval.isPending,
        submitDisabled,
        onCancel: () => router.push(returnTo ?? back),
        t,
        tc,
        common,
      })}
      {...loadingProp}
    >
      {unavailable && (
        <Callout tone="warn" action={{ label: t("pluginDetails"), href: back }}>
          {t("unavailable")}
        </Callout>
      )}
      {data && review && (
        <ReviewBody
          name={name}
          data={data}
          review={review}
          storage={storage}
          target={target}
          error={error}
          stale={stale}
          refreshing={readRefreshing}
          onRefreshStale={refreshStale}
          canonicalItemId={canonicalItemId}
          warnings={warnings}
          approvalPending={approval.isPending}
          restorePending={restore.isPending}
          onRestore={async (body) => {
            await restore.mutateAsync(body);
            toast.success(t("restore.done"));
          }}
          onRefreshReview={() => qc.refetchQueries({ queryKey: query.queryKey })}
          consented={consented}
        />
      )}
    </WizardPage>
  );
}

type ReviewData = ExtensionPermissionReview;

function ReviewBody({
  name,
  data,
  review,
  storage,
  target,
  error,
  stale,
  refreshing,
  onRefreshStale,
  canonicalItemId,
  warnings,
  approvalPending,
  restorePending,
  onRestore,
  onRefreshReview,
  consented,
}: {
  name: string;
  data: ReviewData;
  review: ReviewData["review"];
  storage: ReturnType<typeof storageObservation> | undefined;
  target: TargetApprovalScope | undefined;
  error: { code: string; message: string } | undefined;
  stale: boolean;
  refreshing: boolean;
  onRefreshStale(): void;
  canonicalItemId: string | null | undefined;
  warnings: NonNullable<Parameters<typeof LegacyPermissionDetails>[0]["warnings"]>;
  approvalPending: boolean;
  restorePending: boolean;
  onRestore(body: ExtensionPermissionRestore): Promise<void>;
  onRefreshReview(): Promise<void>;
  consented: ReturnType<typeof useReviewConsent>;
}) {
  const t = useTranslations("admin.extensions.approve");
  const extensions = useTranslations("extensions");
  const scopes = useTranslations("catalog.scope");
  const restoration = target === undefined ? data.restoration : undefined;
  const placement =
    storage?.state === "unavailable"
      ? { ...data.placement, server: "unavailable" as const }
      : data.placement;
  const restoreActions = restoration
    ? {
        keys: restoration.choices.map(({ key }) => key),
        content: (
          <RestorePermissionKeys
            key={restoration.hash}
            review={review}
            restoration={restoration}
            disabled={approvalPending || refreshing}
            pending={restorePending}
            onRestore={async (keys, realms, platformCredentialKeys) => {
              await onRestore({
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
            }}
            onRefresh={onRefreshReview}
          />
        ),
      }
    : undefined;

  return (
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
          <Button loading={refreshing} onClick={onRefreshStale}>
            {t("refresh")}
          </Button>
        </Stack>
      )}
      {canonicalItemId && (
        <Text variant="prose" tone="muted">
          {t("updateElsewhere")}{" "}
          <TextLink href={`/admin/plugins/${encodeURIComponent(canonicalItemId)}`}>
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
        placement={placement}
        isolation={data.isolation}
        version={data.revision.version}
        clientFiles={data.clientFiles}
        privateEndpoints={data.privateEndpoints}
        plugin={name}
        restoreActions={restoreActions}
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
  );
}
