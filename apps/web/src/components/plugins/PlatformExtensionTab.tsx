"use client";

import {
  Button,
  Callout,
  DangerConfirm,
  Dialog,
  Disclosure,
  formatDateTime,
  formatRelative,
  ItemList,
  ItemListItem,
  KeyValue,
  LinkButton,
  Skeleton,
  Stack,
  Text,
  useNow,
  useTimeZone,
  useToast,
  versionLabel,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useMemo, useState } from "react";
import { useRouter, useSearchParams } from "../../i18n/navigation";
import {
  type AdminExtension,
  clearExtensionConfig,
  disableExtension,
  displaySource,
  type ExtensionReplica,
  enableExtension,
  replicaSummary,
  SINGLE_PROVIDER_CODES,
  type SingleProviderBlock,
  singleProviderBlockOf,
  uninstallExtension,
} from "../../lib/admin-extensions";
import { isPendingRevision } from "../../lib/admin-permission-inventory";
import { ApiClientError } from "../../lib/api";
import { capabilitySections, pointName } from "../../lib/capability-sections";
import { capabilitiesIn, capabilityOfPoint } from "../../lib/extension-capabilities";
import { extensionLabel, labelLocale } from "../../lib/extension-label";
import { adminExtensionHref } from "../../lib/plugin-surface";
import {
  adminExtensionOrgCountsQuery,
  extensionChangeKeys,
  extensionConfigQuery,
  extensionPermissionReviewQuery,
  permissionInventoryQuery,
} from "../../lib/query/admin";
import { retryOnMountOf } from "../../lib/query/client";
import { keys } from "../../lib/query/keys";
import { useAppMutation } from "../../lib/query/mutation";
import { deploymentGuidesQuery } from "../../lib/query/setup";
import type { RenderedSetupGuide } from "../../lib/setup-guides";
import { useErrorMessage } from "../../lib/use-error-message";
import { AdminClientCode } from "../AdminClientCode";
import { AdminExtensionPermissions, useAdminExtensionLive } from "../AdminExtensionPanels";
import { ExtensionStatusMark } from "../AdminExtensionParts";
import { deploymentForm } from "../config-form/deployment";
import { useCapabilityLabel } from "../ExtensionTabs";
import { FormError } from "../form-error";
import { PermissionReview } from "../PermissionReview";
import { PermissionSummary } from "../PermissionSummary";
import { SetupGuideSection } from "../SetupGuideSection";
import { useDirtySections } from "./capability-frame";
import { DirectoryOrgsSection } from "./DirectoryOrgs";
import { ExtensionCapabilitySection } from "./ExtensionCapabilitySection";
import {
  DbLoginNotice,
  DELETE_DATA_PARAM,
  DeleteDataConfirm,
  dbLoginNotReady,
  dbLoginWord,
} from "./ExtensionDbLogin";
import {
  ExtensionConfigSection,
  ExtensionDetailsFacts,
  ExtensionStatusSection,
  type StatusLine,
} from "./ExtensionTab";
import { PendingRevisionCallout } from "./review/PendingRevision";

/** A replica's state → the status word (one set of state words). */
const REPLICA_STATUS: Partial<Record<string, "enabled" | "disabled" | "failed">> = {
  loaded: "enabled",
  unloaded: "disabled",
  failed: "failed",
};
/** Why a replica waits → the status word. */
const PENDING_STATUS: Partial<
  Record<
    string,
    "pending_config" | "pending_approval" | "pending_migration" | "dependency" | "conflict"
  >
> = {
  config: "pending_config",
  approval: "pending_approval",
  migration: "pending_migration",
  dependency: "dependency",
  conflict: "conflict",
};

/**
 * The super admin's extension page (org usability spec "Super admin", layout A; multi-capability
 * extension pages spec §1): one column of `FormSection`s, the controls first, then the facts.
 *
 * - **运行状态**: the design switch says whether the platform runs the extension (the desired
 *   state; enabling and disabling stay the `/api/v1/admin/extensions/:name` actions, and turning it
 *   off asks first with the drain time limit). Required and config-declared extensions keep a
 *   disabled switch and say why. Then the state, the replicas (`2 / 3 正常`) and their list (open
 *   only when a replica failed, waits or runs another version, decision 5), the lines that explain
 *   a single-provider block, a conflict or a package that cannot be read, Upgrade, Uninstall (only
 *   while disabled), and 清空配置 (every stored field, so it lives here and not in a section).
 *   In split database mode a login that keeps the extension off says "Database login not ready"
 *   with its cause and Retry, and "Uninstall and delete data" (typed by the name, also from the
 *   Platform handoff link `?deleteData=1`) turns it off, deletes the plugins shipping it,
 *   uninstalls it and confirms the data purge.
 * - **权限确认**, while an approval waits: the review and its approval.
 * - **One section per provided capability** in the manifest's order (`ExtensionCapabilitySection`):
 *   its kernel-owned state, its own deployment fields with their own save (decision 1), where it
 *   is used, with the setup guides that name the capability after its fields (#1509); then
 *   **配置** (every other field: hinted to several capabilities, to none, or to one the extension
 *   does not provide). Unsaved edits of any section report through `onDirty`.
 * - **接入指南**: the platform setup guides that name no provided capability.
 * - **扩展详情**: capabilities, permissions (approved when, folded review), source, the extension
 *   id, the package digest, the database login (split database mode) and the desired state when
 *   it differs; then the interfaces the platform
 *   left out and the client code.
 *
 * Platform scope and org diagnostics stay on the plugin's Overview and Organizations tabs.
 * english-comments-ok: quotes the zh UI labels the spec names.
 */
export function PlatformExtensionTab({
  extension,
  drainSeconds,
  orgId,
  label,
  onDirty,
  orgsHref = null,
}: {
  extension: AdminExtension;
  drainSeconds: number;
  /** The super admin's current org (what an extension change invalidates there). */
  orgId: string | null;
  label: string;
  /** Some section has unsaved edits (the page guards leaving it); a stable function. */
  onDirty?: (dirty: boolean) => void;
  /** The plugin's 组织 tab (every org's directory row); null on a deployment extension's page. (english-comments-ok: zh UI label) */
  orgsHref?: string | null;
}) {
  const t = useTranslations("admin.extensions");
  const tt = useTranslations("admin.extensions.tab");
  const tl = useTranslations("admin.extensions.dbLogin");
  const capabilityLabel = useCapabilityLabel();
  const { moving, changed } = useAdminExtensionLive(extension.name, orgId, extension);
  const p = extension;
  // Orgs that must configure an overridable field themselves (the running state says so)
  const cq = adminExtensionOrgCountsQuery([p.name]);
  const counts = useQuery({ ...cq, retry: false, retryOnMount: retryOnMountOf(cq.queryKey) });
  const orgsNeedingConfig = counts.data?.counts.find((c) => c.name === p.name)?.orgsNeedingConfig;
  const capabilities = capabilitiesIn(p.permissions, "all").map(capabilityLabel);
  // A revision the grant model holds back (even while the legacy approval is fine): the callout
  // leads to its confirm page (#1512). A section: a failed read shows nothing
  const iq = permissionInventoryQuery();
  const inventory = useQuery({ ...iq, retry: false, retryOnMount: retryOnMountOf(iq.queryKey) });
  const entry = inventory.data?.entries.find((e) => e.plugin === p.name);
  const pending = entry !== undefined && isPendingRevision(entry) ? entry : undefined;
  // a held-back revision's review says which private endpoint aliases it does not declare
  // (#1536): a section read only for it, nothing shown on a failed read
  const rq = extensionPermissionReviewQuery(p.name);
  const pendingReview = useQuery({
    ...rq,
    enabled: pending !== undefined,
    retry: false,
    retryOnMount: retryOnMountOf(rq.queryKey),
  });
  const undeclared = pendingReview.data?.privateEndpoints.undeclared.length ?? 0;
  // An approval waits: the status says so, or the permissions grew past the approved snapshot
  const approval = p.status === "pending_approval" || p.added.length > 0;
  // The sections: the config form's top-level fields grouped by their capability hint
  const fq = extensionConfigQuery(p.name);
  const configRead = useQuery({
    ...fq,
    enabled: p.configurable,
    retryOnMount: retryOnMountOf(fq.queryKey),
  });
  const config = configRead.data;
  const schema = useMemo(
    () => (config?.configurable && config.fields.length > 0 ? deploymentForm(config).schema : null),
    [config],
  );
  // The platform setup guides: each one naming a provided capability sits in its section
  const locale = labelLocale(useLocale());
  const guides = useQuery(deploymentGuidesQuery(p.name, locale)).data;
  const guidePoints = useMemo(
    () =>
      (guides ?? []).flatMap((g) =>
        g.capability != null && p.provides.includes(g.capability) ? [g.capability] : [],
      ),
    [guides, p.provides],
  );
  const groups = useMemo(
    () => capabilitySections(schema, p.provides, guidePoints),
    [schema, p.provides, guidePoints],
  );
  const dirtyOf = useDirtySections(onDirty);
  // `…#capability-identity-source` (the 登录 Sheet's link): the section comes into view once (english-comments-ok: zh UI label)
  // the sections are drawn
  const sectionCount = groups.length;
  useEffect(() => {
    const id = window.location.hash.slice(1);
    if (sectionCount === 0 || !id.startsWith("capability-")) return;
    document.getElementById(id)?.scrollIntoView({ block: "start" });
  }, [sectionCount]);
  const desiredState = p.desired?.state;
  const desiredDiffers =
    desiredState === undefined
      ? p.status === "disabled"
      : (desiredState === "disabled") !== (p.status === "disabled");
  const sha = p.sha256 !== null ? p.sha256.slice(0, 16) : null;
  const source = [
    p.builtin === true ? t("builtin") : t(`source.${displaySource(p)}`),
    p.required && p.builtin !== true ? t("required") : null,
  ]
    .filter((x): x is string => x !== null)
    .join(" · ");
  return (
    <Stack gap={24}>
      {pending !== undefined && <PendingRevisionCallout entry={pending} undeclared={undeclared} />}
      <DeploymentStatus
        extension={p}
        label={label}
        drainSeconds={drainSeconds}
        moving={moving}
        orgsNeedingConfig={orgsNeedingConfig}
        capabilities={capabilities}
        stored={config?.fields.some((f) => f.source === "db") === true}
        {...changed}
      />
      {approval && (
        <ExtensionConfigSection
          id="extension-permissions"
          title={tt("permissions.title")}
          description={tt("permissions.description")}
        >
          <AdminExtensionPermissions plugin={p} />
        </ExtensionConfigSection>
      )}
      {p.configurable && config === undefined && (
        // the sections come from the config's schema: until it is read, one section waits for it
        <ExtensionConfigSection
          id="capability-config"
          title={tt("config.title")}
          description={tt("config.description")}
        >
          {configRead.isError ? (
            <Stack gap={8}>
              <FormError message={t("loadFailed")} />
              <Stack direction="row">
                <Button density="dense" onClick={() => void configRead.refetch()}>
                  {t("retry")}
                </Button>
              </Stack>
            </Stack>
          ) : (
            <Skeleton rows={4} />
          )}
        </ExtensionConfigSection>
      )}
      {groups.flatMap((g) => [
        <ExtensionCapabilitySection
          key={g.id}
          extension={p}
          group={g}
          groups={groups}
          schema={schema}
          label={label}
          drainSeconds={drainSeconds}
          orgId={orgId}
          orgsHref={orgsHref}
          guides={(guides ?? []).filter((x) => x.capability === g.id)}
          onDirty={dirtyOf}
        />,
        // no 组织 tab (a deployment extension's page): every org's sync right after 通讯录 (english-comments-ok: zh UI label)
        ...(orgsHref === null && pointName(g.id) === "directory"
          ? [<DirectoryOrgsSection key={`${g.id}-orgs`} plugin={p.name} label={label} />]
          : []),
      ])}
      <DeploymentGuides
        name={p.name}
        guides={(guides ?? []).filter(
          (g) => g.capability == null || !p.provides.includes(g.capability),
        )}
      />
      <ExtensionDetailsFacts
        capabilities={capabilities}
        name={p.name}
        permissionsView={<PermissionsFact extension={p} approval={approval} />}
        facts={[
          { k: tt("details.source"), v: source },
          ...(desiredDiffers
            ? [
                {
                  k: t("detail.fields.desired"),
                  v:
                    desiredState === undefined
                      ? t("detail.desired.always")
                      : t(`detail.desired.${desiredState}`),
                },
              ]
            : []),
          ...(sha !== null ? [{ k: t("detail.fields.sha"), v: sha, mono: true }] : []),
          // split database mode: the extension's own database login
          ...(p.dbLogin !== undefined
            ? [{ k: tl("fact"), v: tl(`state.${dbLoginWord(p.dbLogin)}`) }]
            : []),
        ]}
      >
        <UiDropped dropped={p.uiDropped} />
        <AdminClientCode plugin={p} />
      </ExtensionDetailsFacts>
    </Stack>
  );
}

/**
 * The deployment state: the switch (the desired state) with its confirmation, the lines that
 * explain a locked, waiting, blocked or failed state, then Upgrade and Uninstall.
 */
function DeploymentStatus({
  extension: p,
  label,
  drainSeconds,
  moving,
  orgsNeedingConfig,
  capabilities,
  stored,
  orgId,
  onChanged,
  onRefresh,
}: {
  extension: AdminExtension;
  label: string;
  drainSeconds: number;
  moving: boolean;
  orgsNeedingConfig: number | undefined;
  capabilities: string[];
  /** Deployment config is saved here (values or secrets): 清空配置 is offered. (english-comments-ok: zh UI label) */
  stored: boolean;
} & ReturnType<typeof useAdminExtensionLive>["changed"]) {
  const t = useTranslations("admin.extensions");
  const tt = useTranslations("admin.extensions.tab");
  const tl = useTranslations("admin.extensions.dbLogin");
  const lang = labelLocale(useLocale());
  const capabilityLabel = useCapabilityLabel();
  const toast = useToast();
  const router = useRouter();
  const errorMessage = useErrorMessage();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const installed = p.source === "install";
  // "Uninstall and delete data" (split database mode): not for a required extension or one a
  // built-in plugin ships (bootstrap imports it again), which the kernel refuses
  const canDeleteData =
    installed && p.dbLogin !== undefined && p.removable && !p.required && p.builtin !== true;
  // the Platform handoff link opens the confirmation (opening it never deletes anything)
  const askDelete = useSearchParams().get(DELETE_DATA_PARAM) === "1";
  const [confirm, setConfirm] = useState<"disable" | "uninstall" | "deleteData" | "clear" | null>(
    canDeleteData && askDelete ? "deleteData" : null,
  );
  const qc = useQueryClient();
  const tc = useTranslations("admin.extensions.config");
  /** An enable the kernel refused for a single-provider point (before the list caught up). */
  const [refused, setRefused] = useState<SingleProviderBlock>();
  const desiredState = p.desired?.state;
  const on = desiredState === undefined ? p.status !== "disabled" : desiredState === "enabled";
  // A single-provider point another enabled extension provides: the switch stays off and the
  // line says which one to disable first, linking to it
  const blocked = desiredState === "disabled" ? (p.enableBlocked ?? refused) : undefined;
  // The platform cannot switch it: declared in the startup config, or required by the deployment
  const locked = !installed || (p.required && on);
  const lifecycle = useAppMutation({
    fn: (op: "enable" | "disable") =>
      op === "enable" ? enableExtension(p.name) : disableExtension(p.name),
    // the plugins list's status and the model services follow the extension's state
    invalidates: () => [
      keys.deployment().catalog(),
      keys.deployment().adminModels(),
      ...extensionChangeKeys(orgId),
    ],
    onSuccess: onChanged,
  });
  // Gone from the deployment: the lists and what the extension brought are read again
  const uninstall = useAppMutation({
    fn: uninstallExtension,
    invalidates: () => [
      keys.deployment().extensions(),
      keys.deployment().catalog(),
      ...extensionChangeKeys(orgId),
    ],
  });
  const run = async (op: "enable" | "disable") => {
    setBusy(true);
    setError(undefined);
    try {
      await lifecycle.mutateAsync(op);
      toast.success(t(`detail.done.${op}`));
      setRefused(undefined);
      setConfirm(null);
    } catch (e) {
      const block =
        e instanceof ApiClientError && SINGLE_PROVIDER_CODES.includes(e.code)
          ? singleProviderBlockOf(e.rawDetails)
          : undefined;
      if (block !== undefined) setRefused(block);
      else setError(errorMessage(e));
      setConfirm(null);
    } finally {
      setBusy(false);
    }
  };
  // Clearing the stored deployment config (every field, not one section's); the answer is the
  // config as it is now
  const clear = useAppMutation({
    fn: () => clearExtensionConfig(p.name),
    invalidates: () => [
      keys.deployment().extensionOrgOverrides(p.name),
      keys.deployment().extensions(),
      keys.deployment().catalog(),
      keys.deployment().adminModels(),
      keys.deployment().deploymentChecksOf(p.name),
      keys.deployment().loginSources(),
      ...extensionChangeKeys(orgId),
    ],
    onSuccess: (next) => qc.setQueryData(extensionConfigQuery(p.name).queryKey, next),
  });
  const replicas = replicaSummary(p);
  const lines: StatusLine[] = [];
  if (p.error !== undefined)
    lines.push({ text: t("detail.packageError", { error: p.error }), tone: "fail" });
  // only a required extension is locked (the kernel refuses to disable only those); a built-in one
  // that is not required says "Built in" among its facts and switches like any install
  if (p.required) lines.push({ text: tt("locked.required") });
  if (p.source === "config") lines.push({ text: tt("locked.config") });
  if (p.status === "conflict" && p.conflict !== undefined && p.conflict.providers.length > 0)
    lines.push({
      text: t(p.conflict.unprovided === true ? "detail.noProviderLine" : "detail.conflictLine", {
        point: capabilityLabel(capabilityOfPoint(p.conflict.extensionPoint)),
        others: p.conflict.providers
          .map((o) => extensionLabel(o, lang))
          .join(t("detail.conflictJoin")),
        name: extensionLabel(p, lang),
      }),
      tone: "warn",
    });
  return (
    <>
      <ExtensionStatusSection
        title={tt("status.title")}
        description={
          capabilities.length > 0
            ? tt("status.description", { capabilities: capabilities.join(" · ") })
            : tt("status.descriptionNone")
        }
        switchLabel={tt("status.switchLabel", { name: label })}
        checked={on}
        disabled={busy || locked || (!on && blocked !== undefined)}
        onChange={(next) => {
          if (next) void run("enable");
          else setConfirm("disable");
        }}
        lines={lines}
        problem={
          <>
            {dbLoginNotReady(p) && <DbLoginNotice name={p.name} login={p.dbLogin ?? null} />}
            {error !== undefined && <FormError message={error} />}
            {blocked !== undefined && (
              <Callout
                tone="warn"
                action={{
                  label: t("detail.openOther", { name: extensionLabel(blocked.enabled, lang) }),
                  href: adminExtensionHref({ name: blocked.enabled.name }),
                }}
              >
                {t(
                  blocked.required === true
                    ? "detail.enableBlockedRequired"
                    : "detail.enableBlocked",
                  {
                    point: capabilityLabel(capabilityOfPoint(blocked.extensionPoint)),
                    other: extensionLabel(blocked.enabled, lang),
                    name: extensionLabel(p, lang),
                  },
                )}
              </Callout>
            )}
          </>
        }
      >
        <KeyValue
          keyWidth="10ch"
          rows={[
            {
              k: tt("stateKey"),
              v: <ExtensionStatusMark status={p.status} orgsNeedingConfig={orgsNeedingConfig} />,
            },
            {
              k: tt("details.replicas"),
              v:
                replicas.total === 0
                  ? t("replicas.none")
                  : tt("replicasHealthy", { ok: replicas.inSync, n: replicas.total }),
            },
            { k: tt("version"), v: versionLabel(p.version), mono: true },
          ]}
        />
        <Replicas extension={p} />
        {moving && (
          <Stack direction="row" gap={8} align="center">
            <Text variant="prose" tone="muted">
              {t("detail.converging")}
            </Text>
            <Button density="dense" onClick={onRefresh}>
              {t("detail.refresh")}
            </Button>
          </Stack>
        )}
        {installed && (
          <Stack gap={8}>
            <Stack direction="row" gap={8} wrap>
              {/* an upgrade is importing the newer plugin version */}
              <LinkButton href="/admin/plugins/import">{t("detail.actions.upgrade")}</LinkButton>
              {desiredState === "disabled" && p.removable && (
                <Button variant="danger" disabled={busy} onClick={() => setConfirm("uninstall")}>
                  {t("detail.actions.uninstall")}
                </Button>
              )}
              {canDeleteData && (
                <Button variant="danger" disabled={busy} onClick={() => setConfirm("deleteData")}>
                  {tl("deleteData.action")}
                </Button>
              )}
            </Stack>
            {desiredState !== "disabled" && !p.required && (
              <Text variant="small" tone="muted">
                {t("detail.uninstallNeedsDisable")}
              </Text>
            )}
          </Stack>
        )}
        {stored && (
          <Stack gap={4} align="start">
            <Button disabled={busy || clear.isPending} onClick={() => setConfirm("clear")}>
              {tc("clear")}
            </Button>
            <Text variant="small" tone="muted">
              {tt("clearHint")}
            </Text>
          </Stack>
        )}
      </ExtensionStatusSection>
      <Dialog
        open={confirm === "disable"}
        onOpenChange={(open) => {
          if (!open) setConfirm(null);
        }}
        title={t("detail.disableConfirm.title", { name: label })}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirm(null)}>
              {t("wizard.cancel")}
            </Button>
            <Button variant="danger" loading={busy} onClick={() => void run("disable")}>
              {t("detail.disableConfirm.confirm")}
            </Button>
          </>
        }
      >
        <Stack gap={8}>
          <Text variant="prose">{t("detail.disableConfirm.hint")}</Text>
          <Text variant="prose" tone="warn">
            {t("detail.drainHint", { seconds: drainSeconds })}
          </Text>
        </Stack>
      </Dialog>
      <DangerConfirm
        open={confirm === "clear"}
        onOpenChange={(open) => {
          if (!open) setConfirm(null);
        }}
        title={tc("clearConfirm.title", { name: p.name })}
        description={tc("clearConfirm.hint")}
        confirmName={p.name}
        confirmLabel={tc("clearConfirm.confirm")}
        onConfirm={async () => {
          await clear.mutateAsync(undefined);
          setConfirm(null);
          toast.success(tc("cleared"));
        }}
      />
      <DangerConfirm
        open={confirm === "uninstall"}
        onOpenChange={(open) => {
          if (!open) setConfirm(null);
        }}
        title={t("detail.uninstallConfirm.title", { name: p.name })}
        description={t("detail.uninstallConfirm.hint")}
        confirmName={p.name}
        confirmLabel={t("detail.uninstallConfirm.confirm")}
        onConfirm={async () => {
          await uninstall.mutateAsync(p.name);
          toast.success(t("detail.done.uninstall", { name: p.name }));
          router.push("/admin/plugins");
        }}
      />
      {canDeleteData && (
        <DeleteDataConfirm
          name={p.name}
          open={confirm === "deleteData"}
          onOpenChange={(open) => {
            if (!open) setConfirm(null);
          }}
          installed
          drainSeconds={drainSeconds}
          orgId={orgId}
        />
      )}
    </>
  );
}

/** A reason code → its words (a code without words shows as it is). */
function useReasonText(): (code: string | null) => string | null {
  const t = useTranslations("admin.extensions");
  return (code) =>
    code === null || code === ""
      ? null
      : t.has(`detail.replicaReason.${code}`)
        ? t(`detail.replicaReason.${code}`)
        : code;
}

/** The permissions fact: when they were approved, then the folded review. */
function PermissionsFact({
  extension: p,
  approval,
}: {
  extension: AdminExtension;
  approval: boolean;
}) {
  const t = useTranslations("admin.extensions.approve");
  const te = useTranslations("plugins.extensionTab.details");
  const timeZone = useTimeZone();
  return (
    <Stack gap={4}>
      <Text tone={approval ? "warn" : "muted"}>
        {approval
          ? t("pendingShort")
          : p.snapshot !== null
            ? t("approved", {
                version: versionLabel(p.snapshot.version),
                at: formatDateTime(p.snapshot.approvedAt, "full", timeZone),
                source: t(`via.${p.snapshot.source}`),
              })
            : t("notApproved")}
      </Text>
      {p.permissions.length === 0 ? (
        <Text tone="muted">{te("permissionsNone")}</Text>
      ) : (
        !approval && (
          <PermissionSummary groups={p.permissions} sensitive={p.sensitive}>
            <PermissionReview
              plugin={p.name}
              groups={p.permissions}
              added={p.addedItems}
              removed={p.removed}
              warnings={p.warnings}
              {...(p.client != null && { clientFiles: p.client.files })}
            />
          </PermissionSummary>
        )
      )}
    </Stack>
  );
}

/**
 * The replicas as a list in a `Disclosure` (spec §5): each replica's state word, then its reason,
 * the version it runs when they differ (and the one it still serves) and its heartbeat; a failed
 * replica's raw text one click away. Open only when a replica failed, waits or runs another
 * version (decision 5).
 */
function Replicas({ extension: p }: { extension: AdminExtension }) {
  const t = useTranslations("admin.extensions");
  const reasonText = useReasonText();
  const replicaWord = (r: ExtensionReplica): string => {
    if (r.state === "pending") {
      const status = r.reason === null ? undefined : PENDING_STATUS[r.reason];
      return status !== undefined ? t(`status.${status}`) : t("detail.replicaPending");
    }
    const status = REPLICA_STATUS[r.state];
    return status !== undefined ? t(`status.${status}`) : r.state;
  };
  if (p.replicas.length === 0) return null;
  const versionsDiffer = p.replicas.some(
    (r) => r.version !== p.version || Boolean(r.servingVersion),
  );
  const trouble =
    versionsDiffer || p.replicas.some((r) => r.state === "failed" || r.state === "pending");
  return (
    <Disclosure summary={t("detail.replicasTitle")} defaultOpen={trouble}>
      <ItemList label={t("detail.replicasTitle")}>
        {p.replicas.map((r) => {
          const reason = reasonText(r.reason);
          return (
            <ItemListItem
              key={r.replicaId}
              title={r.replicaId}
              marks={
                <Text variant="small" tone={r.state === "failed" ? "fail" : "muted"}>
                  {replicaWord(r)}
                </Text>
              }
              invalid={r.state === "failed"}
              meta={[
                ...(reason !== null
                  ? [
                      <Text key="reason" variant="small" tone="muted">
                        {reason}
                      </Text>,
                    ]
                  : []),
                ...(versionsDiffer
                  ? [
                      <Text key="version" variant="small" tone="muted">
                        {versionLabel(r.version)}
                        {r.servingVersion
                          ? ` · ${t("detail.stillServing", { version: versionLabel(r.servingVersion) })}`
                          : ""}
                      </Text>,
                    ]
                  : []),
                <Text key="heartbeat" variant="small" tone="muted">
                  {t("detail.heartbeat")} <RelativeTime value={r.heartbeatAt} />
                </Text>,
              ]}
            >
              {/* the raw text, one click away (never inline, spec §6.24) */}
              {r.detail !== null && r.detail !== "" ? (
                <Disclosure summary={t("detail.rawDetail")}>
                  <Text variant="small" tone="muted" pre>
                    {r.detail}
                  </Text>
                </Disclosure>
              ) : undefined}
            </ItemListItem>
          );
        })}
      </ItemList>
    </Disclosure>
  );
}

/** A heartbeat as a relative time, the full date and time on hover. */
function RelativeTime({ value }: { value: string }) {
  const locale = useLocale();
  const now = useNow();
  const timeZone = useTimeZone();
  return (
    <Text variant="small" tone="muted" title={formatDateTime(value, "full", timeZone)}>
      {formatRelative(value, locale, now)}
    </Text>
  );
}

/**
 * The interfaces the loaded extension declared that the platform left out (UI slots spec §3.2),
 * each with its reason. Drawn only when there are some.
 */
function UiDropped({ dropped }: { dropped: AdminExtension["uiDropped"] | undefined }) {
  const t = useTranslations("admin.extensions.uiDropped");
  if (dropped === undefined || dropped.length === 0) return null;
  return (
    <Stack gap={8}>
      <Text variant="small" tone="muted">
        {t("title")}
      </Text>
      <Text variant="prose">{t("description")}</Text>
      <ItemList
        label={t("title")}
        rows={dropped.map((d) => ({
          id: `${d.id}/${d.ref}`,
          title: d.id,
          code: d.ref,
          meta: d.reason === "unknown-slot" ? t("unknownSlot") : t("unsupportedVersion"),
        }))}
      />
    </Stack>
  );
}

/**
 * 接入指南: the platform's setup guides (place `extension-deployment`) that name no capability the
 * extension provides, each with live check rows run against the saved config. Drawn only when
 * there are some.
 * english-comments-ok: quotes the zh UI label.
 */
function DeploymentGuides({ name, guides }: { name: string; guides: RenderedSetupGuide[] }) {
  const t = useTranslations("setupGuide");
  if (guides.length === 0) return null;
  return (
    <>
      {guides.map((g) => (
        <ExtensionConfigSection
          key={g.id}
          id={`extension-guide-${g.id}`}
          title={t("title")}
          description={t("deploymentHint")}
        >
          <SetupGuideSection
            guide={{ itemId: g.itemId, guideId: g.id, version: g.version }}
            query={{}}
            deployment={name}
          />
        </ExtensionConfigSection>
      ))}
    </>
  );
}
