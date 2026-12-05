"use client";

import {
  Button,
  Callout,
  type Column,
  DangerConfirm,
  DataTable,
  Dialog,
  Disclosure,
  formatDateTime,
  formatRelative,
  LinkButton,
  Stack,
  Text,
  useNow,
  useTimeZone,
  useToast,
  versionLabel,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import { useRouter, useSearchParams } from "../../i18n/navigation";
import {
  type AdminExtension,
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
import { capabilitiesIn, capabilityOfPoint, pointsOf } from "../../lib/extension-capabilities";
import { extensionLabel, labelLocale } from "../../lib/extension-label";
import { adminExtensionHref } from "../../lib/plugin-surface";
import {
  adminExtensionOrgCountsQuery,
  extensionChangeKeys,
  loginSourcesQuery,
  permissionInventoryQuery,
} from "../../lib/query/admin";
import { retryOnMountOf } from "../../lib/query/client";
import { keys } from "../../lib/query/keys";
import { useAppMutation } from "../../lib/query/mutation";
import { deploymentGuidesQuery } from "../../lib/query/setup";
import { useErrorMessage } from "../../lib/use-error-message";
import { AdminClientCode } from "../AdminClientCode";
import { AdminExtensionPermissions, useAdminExtensionLive } from "../AdminExtensionPanels";
import { ExtensionStatusMark } from "../AdminExtensionParts";
import { ExtensionDeploymentConfig } from "../ExtensionDeploymentConfig";
import { useCapabilityLabel } from "../ExtensionTabs";
import { FormError } from "../form-error";
import { LoginSourceSection } from "../LoginSourceSection";
import { PermissionReview } from "../PermissionReview";
import { PermissionSummary } from "../PermissionSummary";
import { SetupGuideSection } from "../SetupGuideSection";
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
 * The super admin's Extension tab (org usability spec "Super admin", layout A): one column, the
 * deployment controls first, then the facts.
 *
 * - **Deployment status**: the design switch says whether the platform runs the extension (the
 *   desired state; enabling and disabling stay the `/api/v1/admin/extensions/:name` actions, and turning
 *   it off asks first with the drain time limit). Required and config-declared extensions
 *   keep a disabled switch and say why (a built-in one that is not required switches as usual). The lines under it say the running state, a
 *   single-provider block or conflict (linking to the other extension), a package that cannot be
 *   read, converging replicas (with Refresh) and each failed replica (the raw text one click away);
 *   Upgrade opens the import page and Uninstall (only while disabled) is confirmed by typing the
 *   name. In split database mode a login that keeps the extension off says "Database login not
 *   ready" with its cause and Retry, and "Uninstall and delete data" (typed by the name, also from
 *   the Platform handoff link `?deleteData=1`) turns it off, deletes the plugins shipping it,
 *   uninstalls it and confirms the data purge.
 * - **Permissions**, while an approval waits: the review and its approval (sensitive items
 *   acknowledged first).
 * - **Deployment configuration**: the one config form, its save and clear, the orgs holding their
 *   own copy; unsaved edits report through `onDirty` (the page's leave guard). Then an identity
 *   source's sign-in section and the platform setup guides with their live checks.
 * - **Extension details**: capabilities, permissions (approved when, folded review), source,
 *   running replicas ("2 / 2"), version, package digest and the desired state when it differs;
 *   then the replicas table, the interfaces the platform left out and the client code.
 *
 * Platform scope and org diagnostics stay on the plugin's Overview and Organizations tabs.
 */
export function PlatformExtensionTab({
  extension,
  drainSeconds,
  orgId,
  label,
  onDirty,
}: {
  extension: AdminExtension;
  drainSeconds: number;
  /** The super admin's current org (what an extension change invalidates there). */
  orgId: string | null;
  label: string;
  /** The deployment configuration has unsaved edits (the page guards leaving it). */
  onDirty?: (dirty: boolean) => void;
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
  // An approval waits: the status says so, or the permissions grew past the approved snapshot
  const approval = p.status === "pending_approval" || p.added.length > 0;
  const replicas = replicaSummary(p);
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
      {pending !== undefined && <PendingRevisionCallout entry={pending} />}
      <DeploymentStatus
        extension={p}
        label={label}
        drainSeconds={drainSeconds}
        moving={moving}
        orgsNeedingConfig={orgsNeedingConfig}
        capabilities={capabilities}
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
      {p.configurable && (
        <ExtensionConfigSection
          id="extension-config"
          title={tt("config.title")}
          description={tt("config.description")}
        >
          <PlatformConfig
            extension={p}
            drainSeconds={drainSeconds}
            orgId={orgId}
            onDirty={onDirty}
          />
        </ExtensionConfigSection>
      )}
      {pointsOf(p.permissions).includes("identity-source") && <LoginSection plugin={p} />}
      <DeploymentGuides name={p.name} />
      <ExtensionDetailsFacts
        capabilities={capabilities}
        name={p.name}
        version={versionLabel(p.version)}
        permissionsView={<PermissionsFact extension={p} approval={approval} />}
        facts={[
          { k: tt("details.source"), v: source },
          {
            k: tt("details.replicas"),
            v:
              replicas.total === 0
                ? t("replicas.none")
                : tt(replicas.consistent ? "details.replicasValue" : "details.replicasDiverged", {
                    ok: replicas.inSync,
                    n: replicas.total,
                  }),
          },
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
        <Replicas extension={p} />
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
  const [confirm, setConfirm] = useState<"disable" | "uninstall" | "deleteData" | null>(
    canDeleteData && askDelete ? "deleteData" : null,
  );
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
  const reasonText = useReasonText();
  const { failed } = replicaSummary(p);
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
        <Stack direction="row" gap={8} align="center">
          <Text variant="small" tone="muted">
            {tt("state")}
          </Text>
          <ExtensionStatusMark status={p.status} orgsNeedingConfig={orgsNeedingConfig} />
        </Stack>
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
        {failed.length > 0 && (
          <Callout tone="fail">
            <Stack gap={8}>
              {failed.map((r) => (
                <Stack key={r.replicaId} gap={4}>
                  <Text tone="fail">
                    {t("detail.failedReplica", {
                      replica: r.replicaId,
                      reason: reasonText(r.reason) ?? "—",
                    })}
                  </Text>
                  {r.servingVersion && (
                    <Text variant="small" tone="muted">
                      {t("detail.stillServing", { version: versionLabel(r.servingVersion) })}
                    </Text>
                  )}
                  {/* the raw text, one click away (never inline, spec §6.24) */}
                  {r.detail !== null && r.detail !== "" && (
                    <Disclosure summary={t("detail.rawDetail")}>
                      <Text variant="small" tone="muted" pre>
                        {r.detail}
                      </Text>
                    </Disclosure>
                  )}
                </Stack>
              ))}
            </Stack>
          </Callout>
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

/**
 * The deployment configuration: the form with its save and clear, the orgs holding their own copy;
 * a save changes the extension's state, the org's readiness, the platform guide checks and the
 * login methods (an identity source may start or stop waiting for its config).
 */
function PlatformConfig({
  extension: p,
  drainSeconds,
  orgId,
  onDirty,
}: {
  extension: AdminExtension;
  drainSeconds: number;
  orgId: string | null;
  onDirty: ((dirty: boolean) => void) | undefined;
}) {
  const qc = useQueryClient();
  return (
    <ExtensionDeploymentConfig
      name={p.name}
      drainSeconds={drainSeconds}
      pending={p.status === "pending_config"}
      onChanged={() => {
        for (const queryKey of [
          keys.deployment().extensions(),
          keys.deployment().catalog(),
          keys.deployment().adminModels(),
          ...extensionChangeKeys(orgId),
          keys.deployment().deploymentChecksOf(p.name),
          keys.deployment().loginSources(),
        ])
          void qc.invalidateQueries({ queryKey });
      }}
      {...(onDirty !== undefined ? { onDirty } : {})}
    />
  );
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

/** Each replica's state, version (when they differ), the reason and the heartbeat. */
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
  // the version column only when a replica runs another version than the extension's
  const versionsDiffer = p.replicas.some(
    (r) => r.version !== p.version || Boolean(r.servingVersion),
  );
  const columns: Column<ExtensionReplica>[] = [
    {
      key: "replica",
      header: t("detail.replicaColumns.replica"),
      fit: true,
      cell: (r) => r.replicaId,
    },
    ...(versionsDiffer
      ? [
          {
            key: "version",
            header: t("detail.replicaColumns.version"),
            tone: "muted" as const,
            fit: true,
            cell: (r: ExtensionReplica) =>
              r.servingVersion ? (
                <Stack gap={4}>
                  <Text>{versionLabel(r.version)}</Text>
                  <Text variant="small" tone="muted">
                    {t("detail.stillServing", { version: versionLabel(r.servingVersion) })}
                  </Text>
                </Stack>
              ) : (
                versionLabel(r.version)
              ),
          },
        ]
      : []),
    {
      key: "state",
      header: t("detail.replicaColumns.state"),
      fit: true,
      cell: (r) => {
        const word = replicaWord(r);
        return r.state === "failed" ? <Text tone="fail">{word}</Text> : word;
      },
    },
    {
      key: "reason",
      header: t("detail.replicaColumns.reason"),
      tone: "muted",
      wrap: true,
      cell: (r) => reasonText(r.reason) ?? "—",
    },
    {
      key: "heartbeat",
      header: t("detail.replicaColumns.heartbeat"),
      tone: "muted",
      fit: true,
      cell: (r) => <RelativeTime value={r.heartbeatAt} />,
    },
  ];
  return (
    <Stack gap={8}>
      <Text variant="small" tone="muted">
        {t("detail.replicasTitle")}
      </Text>
      <DataTable
        label={t("detail.replicasTitle")}
        columns={columns}
        rows={p.replicas}
        rowKey={(r) => r.replicaId}
        empty={{ title: t("detail.noReplicas") }}
      />
    </Stack>
  );
}

/** A heartbeat as a relative time, the full date and time on hover. */
function RelativeTime({ value }: { value: string }) {
  const locale = useLocale();
  const now = useNow();
  const timeZone = useTimeZone();
  return (
    <Text tone="muted" title={formatDateTime(value, "full", timeZone)}>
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
  const columns: Column<AdminExtension["uiDropped"][number]>[] = [
    { key: "id", header: t("columns.id"), fit: true, cell: (d) => d.id },
    { key: "slot", header: t("columns.slot"), tone: "muted", fit: true, cell: (d) => d.ref },
    {
      key: "reason",
      header: t("columns.reason"),
      tone: "muted",
      wrap: true,
      cell: (d) => (d.reason === "unknown-slot" ? t("unknownSlot") : t("unsupportedVersion")),
    },
  ];
  return (
    <Stack gap={8}>
      <Text variant="small" tone="muted">
        {t("title")}
      </Text>
      <Text variant="prose">{t("description")}</Text>
      <DataTable
        label={t("title")}
        columns={columns}
        rows={dropped}
        rowKey={(d) => `${d.id}/${d.ref}`}
      />
    </Stack>
  );
}

/**
 * Sign-in of an identity source: its entry in the login methods. An extension waiting for its
 * deployment config is not loaded, so the list may not hold it yet: the section then shows only the
 * switch, off, with the hint to fill in the config first.
 */
function LoginSection({ plugin }: { plugin: AdminExtension }) {
  const q = loginSourcesQuery();
  const read = useQuery({ ...q, retryOnMount: retryOnMountOf(q.queryKey) });
  if (read.isPending) return <LoginSourceSection source="loading" />;
  if (read.isError) {
    return <LoginSourceSection source={{ error: read.error, retry: () => void read.refetch() }} />;
  }
  const source = read.data.items.find((s) => s.plugin === plugin.name);
  if (source !== undefined) return <LoginSourceSection source={source} />;
  return plugin.status === "pending_config" ? <LoginSourceSection source={null} /> : null;
}

/**
 * The platform's setup guides (place `extension-deployment`): each guide the extension ships for
 * its deployment config, with live check rows run against the saved config. Drawn only when there
 * are some.
 */
function DeploymentGuides({ name }: { name: string }) {
  const t = useTranslations("setupGuide");
  const locale = labelLocale(useLocale());
  const read = useQuery(deploymentGuidesQuery(name, locale));
  const guides = read.data ?? [];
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
