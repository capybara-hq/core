"use client";

import {
  Button,
  Checkbox,
  Dialog,
  Field,
  ListPage,
  ObjectRow,
  Stack,
  Text,
  Textarea,
  useToast,
  versionLabel,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import { ErrorFrame } from "../../../../../components/ErrorFrame";
import { FormError } from "../../../../../components/form-error";
import { NoAccess } from "../../../../../components/NoAccess";
import {
  pendingPluginRows,
  useComponentsLabel,
  usePluginsHead,
} from "../../../../../components/PluginsHead";
import { usePendingRevisionText } from "../../../../../components/plugins/review/PendingRevision";
import {
  PermissionReviewSections,
  useAcknowledgeLabel,
  usePlatformCredentialConsent,
} from "../../../../../components/plugins/review/PermissionReview";
import { usePagePath, usePathWord } from "../../../../../components/shell/path";
import { useRouter } from "../../../../../i18n/navigation";
import type { AdminExtension } from "../../../../../lib/admin-extensions";
import {
  hasUnsupportedHost,
  inventoryActionHref,
  needsRepublish,
  reviewCandidate,
} from "../../../../../lib/admin-permission-inventory";
import {
  type CatalogItem,
  type CatalogRequest,
  confirmPending,
  decideDeploymentRequest,
  displayNameOf,
  importPageHref,
  requesterOf,
  requestSubject,
  requestVersion,
} from "../../../../../lib/catalog";
import {
  extensionPermissionConfirmHref,
  type FullAccessAcknowledgement,
  fullAccessAcknowledgement,
  scopeReviewRequired,
} from "../../../../../lib/permission-review";
import {
  adminExtensionsQuery,
  catalogPermissionReviewQuery,
  deploymentRequestsQuery,
  pendingPluginsQuery,
  permissionInventoryQuery,
  stagedImportQuery,
} from "../../../../../lib/query/admin";
import { pluginScopeChangeKeys } from "../../../../../lib/query/catalog";
import { retryOnMountOf } from "../../../../../lib/query/client";
import { keys } from "../../../../../lib/query/keys";
import { useAppMutation } from "../../../../../lib/query/mutation";
import { usePageQuery } from "../../../../../lib/query/page-query";
import { useAdmin } from "../../../../../lib/query/workspace";
import { useErrorMessage } from "../../../../../lib/use-error-message";
import NotFound from "../../../not-found";

/**
 * `/admin/plugins/pending`: what waits for a super admin (ListPage, tab 待确认; spec §4, §5.1, Ruling
 * I). First the plugins whose extension permissions are not confirmed (a built-in plugin keeps
 * running meanwhile). Installed extensions that are waiting to run open their revision review.
 * A plugin still to be deployed uses the catalog confirmation, which also installs or enables it.
 * Then the
 * organizations' requests (`access`: use a plugin shown to them; `import`: bring in a marketplace
 * entry): 批准 takes effect at once, except an `import` request, whose approval stages the entry and
 * opens its import review (the scope defaults to the requesting org there); 拒绝 asks for an optional
 * reason the requester sees. From the query cache (the layout prefetched the reads
 * on a first load); the requests are a section of the page.
 */
export default function PendingView() {
  const gate = useAdmin();
  if (gate.kind === "pending") return null;
  if (gate.kind === "noAccess") return <NoAccess need={gate.need} />;
  return <PendingRead orgId={gate.me.currentOrgId} />;
}

function PendingRead({ orgId }: { orgId: string | null }) {
  const scope = usePagePath("admin");
  const pw = usePathWord("admin");
  const head = usePluginsHead("pending");
  const read = usePageQuery(pendingPluginsQuery());
  const inventory = usePageQuery(permissionInventoryQuery());
  const extensions = usePageQuery(adminExtensionsQuery());
  const rq = deploymentRequestsQuery();
  const requests = useQuery({ ...rq, retryOnMount: retryOnMountOf(rq.queryKey) });
  if (read.kind === "notFound") return <NotFound />;
  if (read.kind === "error") return <ErrorFrame reset={read.retry} />;
  if (extensions.kind === "error" && read.kind === "ready" && read.data.items.length > 0) {
    return <ErrorFrame reset={extensions.retry} />;
  }
  if (
    read.kind === "loading" ||
    (read.kind === "ready" && read.data.items.length > 0 && extensions.kind === "loading") ||
    inventory.kind === "loading" ||
    (requests.data === undefined && requests.isPending)
  ) {
    return (
      <ListPage
        header={{
          ...head,
          path: [...scope, pw("plugins", "/admin/plugins"), pw("pending")],
        }}
        variant="objects"
        loading
      />
    );
  }
  return (
    <Pending
      {...pendingPluginRows(
        read.data.items,
        requests.data?.requests ?? [],
        inventory.kind === "ready" ? inventory.data.entries : [],
      )}
      extensions={extensions.kind === "ready" ? extensions.data.extensions : []}
      orgId={orgId}
    />
  );
}

function Pending({
  items,
  requests,
  revisions,
  total,
  extensions,
  orgId,
}: ReturnType<typeof pendingPluginRows> & {
  extensions: AdminExtension[];
  orgId: string | null;
}) {
  const scope = usePagePath("admin");
  const pw = usePathWord("admin");
  const head = usePluginsHead("pending");
  const t = useTranslations("catalog.admin.pending");
  const ta = useTranslations("catalog.admin");
  const tp = useTranslations("people");
  const componentsLabel = useComponentsLabel();
  const locale = useLocale();
  const toast = useToast();
  const router = useRouter();
  const qc = useQueryClient();
  const errorMessage = useErrorMessage();
  const [reviewing, setReviewing] = useState<CatalogItem | null>(null);
  const [rejecting, setRejecting] = useState<CatalogRequest | null>(null);
  const [busy, setBusy] = useState<string>();
  const [reviewLinks, setReviewLinks] = useState<Record<string, string>>({});
  const scopeText = useTranslations("catalog.admin.scopeDialog");
  // A decision ends the request (an approval may grant the plugin to the org): the requests, the
  // catalog and the overview's count are read again.
  const decide = useAppMutation({
    fn: (v: { id: string; approve: boolean; reason?: string }) =>
      decideDeploymentRequest(v.id, {
        approve: v.approve,
        ...(v.reason !== undefined && v.reason !== "" ? { reason: v.reason } : {}),
      }),
    invalidates: () => [keys.deployment().catalogRequests(), ...pluginScopeChangeKeys(orgId)],
    onSuccess: (r) => {
      if (r.import) qc.setQueryData(stagedImportQuery(r.import.stagingId).queryKey, r.import);
    },
  });

  const approve = async (r: CatalogRequest) => {
    setBusy(r.id);
    try {
      const res = await decide.mutateAsync({ id: r.id, approve: true });
      if (res.import) router.push(importPageHref(res.import.stagingId));
      else toast.success(t("approved"));
    } catch (e) {
      const review = scopeReviewRequired(e);
      if (review === undefined) {
        toast.error(errorMessage(e));
      } else {
        const href = extensionPermissionConfirmHref(
          review.plugin,
          review.approvalScope,
          "/admin/plugins/pending",
        );
        setReviewLinks((links) => ({ ...links, [r.id]: href }));
      }
    } finally {
      setBusy(undefined);
    }
  };

  const ti = useTranslations("catalog.admin.permissionInventory");
  const pendingText = usePendingRevisionText();
  return (
    <>
      <ListPage
        header={{
          ...head,
          path: [...scope, pw("plugins", "/admin/plugins"), pw("pending")],
        }}
        variant="objects"
        listLabel={t("listLabel")}
        {...(total === 0 ? { empty: { text: t("empty") } } : {})}
      >
        {revisions.map((revision) => (
          <ObjectRow
            key={`revision/${revision.plugin}`}
            mark={{ text: revision.plugin }}
            name={revision.plugin}
            href={inventoryActionHref(revision)}
            description={pendingText(revision)}
            meta={[versionLabel(reviewCandidate(revision)?.version ?? revision.revision.version)]}
            state={{
              tone: "warn",
              label: reviewCandidate(revision)
                ? ti("status.missing_grant")
                : hasUnsupportedHost(revision)
                  ? ti("unsupportedHost")
                  : ti(`status.${revision.status}`),
            }}
            action={{
              label: needsRepublish(revision) ? ti("need.view") : ti("need.confirm"),
              href: inventoryActionHref(revision),
            }}
          />
        ))}
        {items.map((i) => {
          const name = displayNameOf(i, locale);
          const installed = extensions.find((extension) => extension.name === i.name);
          const reviewHref =
            installed?.source === "config"
              ? `/admin/plugins/extensions/${encodeURIComponent(i.name)}`
              : installed !== undefined && installed.desired?.state !== "disabled"
                ? extensionPermissionConfirmHref(i.name)
                : undefined;

          return (
            <ObjectRow
              key={i.id}
              mark={{ text: name, image: i.icon ?? null, tone: "warn" }}
              name={name}
              href={`/admin/plugins/${encodeURIComponent(i.id)}`}
              chips={i.builtin ? [{ label: ta("chips.builtin") }] : []}
              description={i.builtin ? t("builtinDescription") : t("permissionsDescription")}
              meta={[versionLabel(i.latestVersion), i.name, componentsLabel(i.componentCounts)]}
              state={{ label: t("waiting"), tone: "warn" }}
              action={
                reviewHref !== undefined
                  ? { label: t("review"), href: reviewHref }
                  : { label: t("review"), onSelect: () => setReviewing(i) }
              }
            />
          );
        })}
        {requests.map((r) => {
          const subject = displayNameOf(requestSubject(r), locale);
          const version = requestVersion(r);
          const reviewHref = reviewLinks[r.id];
          const approveAction = {
            label: t("approve"),
            onSelect: () => {
              if (busy === undefined) void approve(r);
            },
          };
          return (
            <ObjectRow
              key={r.id}
              mark={{ text: r.orgName }}
              name={`${r.orgName} · ${subject}`}
              {...(requestSubject(r).id !== null
                ? { href: `/admin/plugins/${encodeURIComponent(requestSubject(r).id ?? "")}` }
                : {})}
              chips={[{ label: t(`kind.${r.kind}`) }]}
              {...(r.note !== "" ? { description: r.note } : {})}
              meta={[
                t("requester"),
                { person: requesterOf(r) ?? { name: tp("departed"), avatarUrl: null } },
                ...(version !== null ? [versionLabel(version)] : []),
              ]}
              state={{
                label: reviewHref === undefined ? t("waiting") : t("reviewRequired"),
                tone: "warn",
              }}
              action={
                reviewHref === undefined
                  ? approveAction
                  : { label: scopeText("scopeReviewLink"), href: reviewHref }
              }
              menu={[
                ...(reviewHref === undefined ? [] : [approveAction]),
                { label: t("reject"), onSelect: () => setRejecting(r) },
              ]}
            />
          );
        })}
      </ListPage>
      {reviewing !== null && (
        <ConfirmPermissionsDialog
          item={reviewing}
          orgId={orgId}
          onClose={() => setReviewing(null)}
        />
      )}
      {rejecting !== null && (
        <RejectDialog
          title={t("rejectTitle", { org: rejecting.orgName })}
          help={t("reasonHelp")}
          onReject={async (reason) => {
            await decide.mutateAsync({ id: rejecting.id, approve: false, reason });
            toast.success(t("rejected"));
            setRejecting(null);
          }}
          onClose={() => setRejecting(null)}
        />
      )}
    </>
  );
}

/** Reviews the exact pending revision and its full-access realms before installing it. */
function ConfirmPermissionsDialog({
  item,
  orgId,
  onClose,
}: {
  item: CatalogItem;
  orgId: string | null;
  onClose(): void;
}) {
  const t = useTranslations("catalog.admin.pending");
  const tc = useTranslations("catalog.admin.scopeDialog");
  const name = displayNameOf(item, useLocale());
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const acknowledgeLabel = useAcknowledgeLabel();
  const query = catalogPermissionReviewQuery(item.id);
  const read = useQuery({ ...query, retryOnMount: retryOnMountOf(query.queryKey) });
  const pending = read.data;
  const review = pending?.review;
  const [consent, setConsent] = useState<FullAccessAcknowledgement>();
  const [error, setError] = useState<string>();
  const realmAck = fullAccessAcknowledgement(review, consent);
  const platform = usePlatformCredentialConsent(review, realmAck);
  const acknowledgement = platform.ack;
  const needsAck = !!review?.acknowledge.length;
  const confirm = useAppMutation({
    fn: (body: Parameters<typeof confirmPending>[1]) => confirmPending(item.id, body),
    invalidates: () => pluginScopeChangeKeys(orgId),
  });
  const ready =
    !platform.pending &&
    pending !== undefined &&
    !review?.blocked &&
    !read.isFetching &&
    !read.isError &&
    (!needsAck || acknowledgement !== undefined);
  const submit = async () => {
    if (!ready) return;
    setError(undefined);
    try {
      await confirm.mutateAsync({
        revision: pending.revision,
        reviewHash: pending.review.hash,
        ...(acknowledgement !== undefined && { fullAccessAcknowledgement: acknowledgement }),
      });
      toast.success(t("confirmed", { name }));
      onClose();
    } catch (e) {
      setError(errorMessage(e));
      void read.refetch();
    }
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={t("confirmTitle", { name })}
      size={640}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {tc("cancel")}
          </Button>
          <Button
            variant="primary"
            loading={confirm.isPending}
            disabled={!ready || confirm.isPending}
            onClick={() => void submit()}
          >
            {t("confirm")}
          </Button>
        </>
      }
    >
      <Stack gap={16}>
        <Text variant="prose">{t("confirmHint")}</Text>
        {pending !== undefined && (
          <PermissionReviewSections
            platformConsent={platform.control}
            review={pending.review}
            version={pending.revision.version}
            plugin={item.name}
          />
        )}
        {review !== undefined && needsAck && !review.blocked && (
          <Checkbox
            label={acknowledgeLabel(review.acknowledge)}
            checked={realmAck !== undefined}
            onChange={(checked) =>
              setConsent(
                checked ? { reviewHash: review.hash, realms: review.acknowledge } : undefined,
              )
            }
          />
        )}
        {read.isError && <FormError message={errorMessage(read.error)} />}
        {error !== undefined && <FormError message={error} />}
      </Stack>
    </Dialog>
  );
}

/** 拒绝: an optional reason the requester (or the uploading org) sees. */
function RejectDialog({
  title,
  help,
  onReject,
  onClose,
}: {
  title: string;
  help: string;
  onReject(reason: string): Promise<void>;
  onClose(): void;
}) {
  const t = useTranslations("catalog.admin.pending");
  const tc = useTranslations("catalog.admin.scopeDialog");
  const errorMessage = useErrorMessage();
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const submit = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await onReject(reason.trim());
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={title}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {tc("cancel")}
          </Button>
          <Button variant="danger" loading={busy} disabled={busy} onClick={() => void submit()}>
            {t("reject")}
          </Button>
        </>
      }
    >
      <Stack gap={12}>
        <Field label={t("reason")} help={help} optional>
          <Textarea value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
        {error !== undefined && <FormError message={error} />}
      </Stack>
    </Dialog>
  );
}

/** The pending package's client build: each file with its size, then the total (spec §5.4). */
