"use client";

import {
  Badge,
  Button,
  Callout,
  Dialog,
  Field,
  formatBytes,
  KeyValue,
  ListPage,
  ObjectRow,
  Stack,
  Subsection,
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
import { useComponentsLabel, usePluginsHead } from "../../../../../components/PluginsHead";
import { usePendingRevisionText } from "../../../../../components/plugins/review/PendingRevision";
import { usePagePath, usePathWord } from "../../../../../components/shell/path";
import { useRouter } from "../../../../../i18n/navigation";
import type { AdminExtension } from "../../../../../lib/admin-extensions";
import {
  hasUnsupportedHost,
  inventoryActionHref,
  isPendingRevision,
  needsRepublish,
  type PermissionInventoryEntry,
} from "../../../../../lib/admin-permission-inventory";
import {
  type CatalogItem,
  type CatalogRequest,
  type ClientBuildSummary,
  confirmPending,
  decideDeploymentRequest,
  declaredPermissions,
  displayNameOf,
  importPageHref,
  requesterOf,
  requestSubject,
  requestVersion,
} from "../../../../../lib/catalog";
import { labelLocale } from "../../../../../lib/extension-label";
import { extensionPermissionConfirmHref } from "../../../../../lib/permission-review";
import {
  adminExtensionsQuery,
  catalogItemQuery,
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
 * reason the requester sees. From the query cache (the layout prefetched both reads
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
      items={read.data.items}
      requests={requests.data?.requests ?? []}
      revisions={inventory.kind === "ready" ? inventory.data.entries.filter(isPendingRevision) : []}
      extensions={extensions.kind === "ready" ? extensions.data.extensions : []}
      orgId={orgId}
    />
  );
}

function Pending({
  items,
  requests,
  revisions,
  extensions,
  orgId,
}: {
  items: CatalogItem[];
  requests: CatalogRequest[];
  revisions: PermissionInventoryEntry[];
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
      toast.error(errorMessage(e));
    } finally {
      setBusy(undefined);
    }
  };

  const ti = useTranslations("catalog.admin.permissionInventory");
  const pendingText = usePendingRevisionText();
  const total = items.length + requests.length + revisions.length;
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
            meta={[versionLabel(revision.candidate?.version ?? revision.revision.version)]}
            state={{
              tone: "warn",
              label: revision.candidate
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
              state={{ label: t("waiting"), tone: "warn" }}
              action={{
                label: t("approve"),
                onSelect: () => {
                  if (busy === undefined) void approve(r);
                },
              }}
              menu={[{ label: t("reject"), onSelect: () => setRejecting(r) }]}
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

/**
 * 审阅权限: the permission set the latest version's extension declares, and the confirmation
 * (with the item's `permissionsHash`; a set changed meanwhile is 409 `extension.approval_stale`).
 */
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
  const tc = useTranslations("catalog.components");
  const tp = useTranslations("extensions");
  const tc2 = useTranslations("catalog.admin.scopeDialog");
  const locale = useLocale();
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const name = displayNameOf(item, locale);
  const dq = catalogItemQuery(item.id);
  const detail = useQuery({ ...dq, retryOnMount: retryOnMountOf(dq.queryKey) }).data;
  const latest = detail?.versions.find((v) => v.version === item.latestVersion);
  const ext = latest?.manifest.extension?.manifest;
  const rawEgressPurpose = ext?.permissions.fullAccess?.rawEgress?.purpose;
  const [error, setError] = useState<string>();
  const confirm = useAppMutation({
    fn: (hash: string) => confirmPending(item.id, { permissionsHash: hash }),
    invalidates: () => pluginScopeChangeKeys(orgId),
  });
  const label = (category: string) =>
    tp.has(`category.${category}`) ? tp(`category.${category}`) : category;
  const hash = item.permissionsHash;
  const submit = async () => {
    if (hash === null) return;
    setError(undefined);
    try {
      await confirm.mutateAsync(hash);
      toast.success(t("confirmed", { name }));
      onClose();
    } catch (e) {
      setError(errorMessage(e));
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
            {tc2("cancel")}
          </Button>
          <Button
            variant="primary"
            loading={confirm.isPending}
            disabled={hash === null || confirm.isPending}
            onClick={() => void submit()}
          >
            {t("confirm")}
          </Button>
        </>
      }
    >
      <Stack gap={16}>
        {hash === null && <Callout tone="warn">{t("noHash")}</Callout>}
        <Text variant="prose">{t("confirmHint")}</Text>
        {ext !== undefined && (
          <Subsection
            title={t("grantsTitle")}
            description={tc("extensionVersion", {
              name: ext.name,
              version: versionLabel(ext.version),
            })}
            variant="divided"
          >
            <KeyValue
              keyWidth="16ch"
              rows={declaredPermissions(ext, latest?.manifest.extension?.client).map((g) => ({
                k: label(g.category),
                // components and client code run the plugin's own code in members' browsers,
                // device services run it in conversations' devices
                v: g.sensitive ? (
                  <Stack gap={4}>
                    <Badge tone="warn">{tp("sensitive")}</Badge>
                    <Text variant="small" tone="muted">
                      {tp(
                        `review.reason.${
                          g.category === "client"
                            ? "client_code"
                            : g.category === "deviceAccess"
                              ? "device_access"
                              : g.category === "fullAccess"
                                ? "raw_egress"
                                : g.category === "privateEndpoints"
                                  ? "private_endpoint"
                                  : "ui_component"
                        }`,
                      )}
                    </Text>
                    {g.category === "client" && latest?.client != null ? (
                      <ClientBuildFiles build={latest.client} />
                    ) : g.category === "fullAccess" && rawEgressPurpose !== undefined ? (
                      <Text>
                        {tp("review.rawEgressPurpose", {
                          purpose: rawEgressPurpose[labelLocale(locale)],
                        })}
                      </Text>
                    ) : (
                      <Text>{g.items.join(", ")}</Text>
                    )}
                  </Stack>
                ) : (
                  g.items.join(", ")
                ),
              }))}
            />
          </Subsection>
        )}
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
function ClientBuildFiles({ build }: { build: ClientBuildSummary }) {
  const t = useTranslations("extensions.review");
  return (
    <Stack gap={4}>
      {build.files.map((f) => (
        <Text key={f.path} variant="small">
          {`${f.path} · ${formatBytes(f.bytes)}`}
        </Text>
      ))}
      <Text variant="small" tone="muted">
        {t("clientTotal", { files: build.files.length, size: formatBytes(build.totalBytes) })}
      </Text>
    </Stack>
  );
}
