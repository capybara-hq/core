"use client";

import {
  Button,
  Callout,
  DangerConfirm,
  Dialog,
  Disclosure,
  formatDateTime,
  formatRelative,
  type HeaderAction,
  ItemList,
  ItemListItem,
  KeyValue,
  Skeleton,
  Stack,
  Text,
  TextLink,
  useNow,
  useTimeZone,
  useToast,
  versionLabel,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useEffect, useMemo, useState } from "react";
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
import { type CatalogItemDetail, compareSemver, displayNameOf } from "../../lib/catalog";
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
import { BrowserKillsSection } from "./BrowserKillsSection";
import { useDirtySections } from "./capability-frame";
import { DirectoryOrgsSection } from "./DirectoryOrgs";
import { E2bTemplateSection } from "./E2bTemplateSection";
import { ExtensionCapabilitySection } from "./ExtensionCapabilitySection";
import {
  DbLoginNotice,
  DELETE_DATA_PARAM,
  DeleteDataConfirm,
  dbLoginNotReady,
  dbLoginWord,
} from "./ExtensionDbLogin";
import { ExtensionDetailsFacts } from "./ExtensionDetailsFacts";
import { ExtensionConfigSection, ExtensionStatusSection, type StatusLine } from "./ExtensionTab";
import { type RealmMode, realmsOfEntry, revisionGrants } from "./PackagePermissions";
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
    | "pending_config"
    | "pending_approval"
    | "pending_migration"
    | "dependency"
    | "conflict"
    | "bootstrap_pin_moved"
  >
> = {
  config: "pending_config",
  approval: "pending_approval",
  migration: "pending_migration",
  dependency: "dependency",
  conflict: "conflict",
  bootstrap_pin_moved: "bootstrap_pin_moved",
};

/**
 * The platform runs the extension: its desired state, or its status before one is recorded. The
 * switch, the uninstall in the head's menu and the line that says why it waits all read this.
 */
const runsOnPlatform = (p: AdminExtension): boolean => {
  const desiredState = p.desired?.state;
  return desiredState === undefined ? p.status !== "disabled" : desiredState === "enabled";
};

/** The package page of an extension's canonical plugin, at one of its tabs. */
const packageHref = (itemId: string, tab?: "versions" | "permissions") =>
  `/admin/plugins/${encodeURIComponent(itemId)}${tab === undefined ? "" : `?tab=${tab}`}`;

/**
 * The newest version the package can move to: the marketplace's when it is newer than every
 * imported one, else the newest imported one past the platform's (what the package page's 更新到
 * offers); null when there is none.
 * english-comments-ok: quotes the zh UI label.
 */
function newerPackageVersion(item: CatalogItemDetail["item"]): string | null {
  const platform = item.platformVersion ?? item.latestVersion;
  const imported =
    item.versions
      .filter((v) => (compareSemver(v, platform) ?? 0) > 0)
      .sort((a, b) => compareSemver(b, a) ?? 0)[0] ?? null;
  const market =
    item.newerInMarketplace &&
    item.latestMarketplaceVersion !== null &&
    (imported === null || (compareSemver(item.latestMarketplaceVersion, imported) ?? 0) > 0)
      ? item.latestMarketplaceVersion
      : null;
  return market ?? imported;
}

/**
 * The super admin's extension page body (plugin package and extension spec §3; multi-capability
 * extension pages spec §1): one column of `FormSection`s, the controls first, then the facts.
 *
 * - **运行状态**: the design switch says whether the platform runs the extension (the desired
 *   state; enabling and disabling stay the `/api/v1/admin/extensions/:name` actions, and turning it
 *   off asks first with the drain time limit). Required and config-declared extensions keep a
 *   disabled switch and say why. Then the state, the replicas (`2 / 3 正常`), the version, how it
 *   runs (isolated or full access) and its plugin package (with a line when the package has a
 *   newer version, linking to the package's 版本 tab), the replicas' list (open only when a replica
 *   failed, waits or runs another version, decision 5), the lines that explain a single-provider
 *   block, a conflict or a package that cannot be read, and a caption: the version follows the
 *   package (spec §2: no upgrade here). A login that keeps the extension off
 *   says "Database login not ready" with its cause and Retry. 清空配置, 卸载扩展 and "Uninstall
 *   and delete data" are the head's ⋯ menu ({@link usePlatformExtensionActions}, decision 3).
 * - **权限确认**, while an approval waits: the review and its approval.
 * - **One section per provided capability** in the manifest's order (`ExtensionCapabilitySection`):
 *   its kernel-owned state, its own deployment fields with their own save (decision 1), where it
 *   is used, with the setup guides that name the capability after its fields (#1509); a directory
 *   is followed by every org's sync (各组织的同步); then **配置** (every other field: hinted to
 *   several capabilities, to none, or to one the extension does not provide). Unsaved edits of any
 *   section report through `onDirty`.
 * - **接入指南**: the platform setup guides that name no provided capability.
 * - **扩展详情**: capabilities, permissions (the grant it runs under and a link to the package's
 *   权限 tab; without a package, approved when and the folded review), source, the extension id,
 *   the package digest, the database login and the desired state when it
 *   differs; then the interfaces the platform left out and the client code.
 *
 * english-comments-ok: quotes the zh UI labels the spec names.
 */
export function PlatformExtensionTab({
  extension,
  drainSeconds,
  orgId,
  label,
  onDirty,
  pkg,
}: {
  extension: AdminExtension;
  drainSeconds: number;
  /** The super admin's current org (what an extension change invalidates there). */
  orgId: string | null;
  label: string;
  /** Some section has unsaved edits (the page guards leaving it); a stable function. */
  onDirty?: (dirty: boolean) => void;
  /** The plugin package the extension ships in (its canonical item); none for a deployment extension. */
  pkg?: CatalogItemDetail["item"] | undefined;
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
  // A revision held back by the grant check links to its permission confirmation.
  const iq = permissionInventoryQuery();
  const inventory = useQuery({ ...iq, retry: false, retryOnMount: retryOnMountOf(iq.queryKey) });
  const entry = inventory.data?.entries.find((e) => e.plugin === p.name);
  const pending = entry !== undefined && isPendingRevision(entry) ? entry : undefined;
  // How the server runs it (spec §4), and the revision whose grant it runs under
  const runMode =
    entry === undefined
      ? null
      : (realmsOfEntry(entry, []).find((r) => r.realm === "server")?.mode ?? null);
  // only from the inventory entry: nothing while it is read, or when the extension has none
  const runsUnder = revisionGrants(entry).find((g) => g.running && g.state !== "pending")?.version;
  const grant: { version: string } | "waiting" | null =
    entry === undefined ? null : runsUnder !== undefined ? { version: runsUnder } : "waiting";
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
  const approval = p.status === "pending_approval" || pending !== undefined;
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
  const [dirty, setDirty] = useState(false);
  const dirtyOf = useDirtySections(setDirty);
  useEffect(() => onDirty?.(dirty), [dirty, onDirty]);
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
        runMode={runMode}
        pkg={pkg}
        {...changed}
      />
      <BrowserKillsSection
        plugin={p.name}
        orgId={orgId}
        {...(entry?.revision.sha512 &&
        entry.grant?.serving.includes("execution.full-access:browser")
          ? { revocable: { version: entry.revision.version, sha512: entry.revision.sha512 } }
          : {})}
      />
      {p.name === "device-e2b" && <E2bTemplateSection dirty={dirty} orgId={orgId} />}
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
          orgsHref={null}
          guides={(guides ?? []).filter((x) => x.capability === g.id)}
          onDirty={dirtyOf}
        />,
        // every org's sync is extension run state: right after 通讯录 (english-comments-ok: zh UI label)
        ...(pointName(g.id) === "directory"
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
        permissionsView={
          <PermissionsFact
            extension={p}
            approval={approval}
            grant={grant}
            packageId={p.canonicalItemId ?? null}
          />
        }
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
          // the extension's own database login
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
 * The head's ⋯ menu of an extension page (decision 3) and the confirmations it opens: 清空配置
 * (only with stored deployment config: every field, not one section's), 卸载扩展 (an install the
 * platform may remove; disabled with its reason while the extension runs) and "Uninstall and
 * delete data" (typed by the name; the Platform handoff link `?deleteData=1` opens it, opening it
 * never deletes anything).
 * english-comments-ok: quotes the zh UI labels the spec names.
 */
export function usePlatformExtensionActions({
  extension: p,
  drainSeconds,
  orgId,
}: {
  extension: AdminExtension;
  drainSeconds: number;
  orgId: string | null;
}): { actions: HeaderAction[]; dialogs: ReactNode } {
  const t = useTranslations("admin.extensions");
  const tt = useTranslations("admin.extensions.tab");
  const tl = useTranslations("admin.extensions.dbLogin");
  const tc = useTranslations("admin.extensions.config");
  const tcm = useTranslations("common");
  const toast = useToast();
  const router = useRouter();
  const qc = useQueryClient();
  const installed = p.source === "install";
  // "Uninstall and delete data": not for a required extension or one a
  // built-in plugin ships (bootstrap imports it again), which the kernel refuses
  const canDeleteData =
    installed && p.dbLogin !== undefined && p.removable && !p.required && p.builtin !== true;
  const askDelete = useSearchParams().get(DELETE_DATA_PARAM) === "1";
  const [confirm, setConfirm] = useState<"uninstall" | "deleteData" | "clear" | null>(
    canDeleteData && askDelete ? "deleteData" : null,
  );
  // Deployment config saved here (values or secrets): 清空配置 is offered (english-comments-ok: zh UI label)
  const fq = extensionConfigQuery(p.name);
  const stored =
    useQuery({
      ...fq,
      enabled: p.configurable,
      retryOnMount: retryOnMountOf(fq.queryKey),
    }).data?.fields.some((f) => f.source === "db") === true;
  // Gone from the deployment: the lists and what the extension brought are read again
  const uninstall = useAppMutation({
    fn: uninstallExtension,
    invalidates: () => [
      keys.deployment().extensions(),
      keys.deployment().catalog(),
      ...extensionChangeKeys(orgId),
    ],
  });
  // Clearing the stored deployment config; the answer is the config as it is now
  const clear = useAppMutation({
    fn: () => clearExtensionConfig(p.name),
    invalidates: () => [
      ...(p.name === "device-e2b" ? [keys.deployment().e2bTemplate()] : []),
      keys.deployment().extensionOrgOverrides(p.name),
      keys.deployment().extensions(),
      keys.deployment().catalog(),
      keys.deployment().adminModels(),
      keys.deployment().deploymentChecksOf(p.name),
      keys.deployment().loginSources(),
      ...extensionChangeKeys(orgId),
    ],
    onSuccess: (next) => qc.setQueryData(fq.queryKey, next),
  });
  const running = runsOnPlatform(p);
  const menu = [
    ...(stored
      ? [
          {
            label: tc("clear"),
            description: tt("clearHint"),
            disabled: clear.isPending,
            onSelect: () => setConfirm("clear"),
          },
        ]
      : []),
    ...(installed && p.removable && !p.required
      ? [
          {
            label: t("detail.actions.uninstall"),
            danger: true,
            disabled: running,
            ...(running && { description: t("detail.uninstallNeedsDisable") }),
            onSelect: () => setConfirm("uninstall"),
          },
        ]
      : []),
    ...(canDeleteData
      ? [{ label: tl("deleteData.action"), danger: true, onSelect: () => setConfirm("deleteData") }]
      : []),
  ];
  const actions: HeaderAction[] = menu.length > 0 ? [{ label: tcm("moreActions"), menu }] : [];
  const dialogs = (
    <>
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
  return { actions, dialogs };
}

/** How the server runs the extension, in words (spec §3: 运行方式). (english-comments-ok: zh UI label) */
function useRunModeText(): (mode: RealmMode) => string {
  const t = useTranslations("extensionPage.runModeValue");
  const tm = useTranslations("packagePermissions.realms.mode");
  return (mode) =>
    mode === "isolated" ? t("isolated") : mode === "full-access" ? t("fullAccess") : tm(mode);
}

/**
 * The deployment state: the switch (the desired state) with its confirmation, the lines that
 * explain a locked, waiting, blocked or failed state, the run facts (state, replicas, version,
 * how it runs, its package and a newer package version) and the caption that the version follows
 * the package. The page-level actions are the head's ({@link usePlatformExtensionActions}).
 */
function DeploymentStatus({
  extension: p,
  label,
  drainSeconds,
  moving,
  orgsNeedingConfig,
  capabilities,
  runMode,
  pkg,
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
  /** How the server runs it (from the permission inventory); null while unknown. */
  runMode: RealmMode | null;
  pkg: CatalogItemDetail["item"] | undefined;
} & ReturnType<typeof useAdminExtensionLive>["changed"]) {
  const t = useTranslations("admin.extensions");
  const tt = useTranslations("admin.extensions.tab");
  const te = useTranslations("extensionPage");
  const locale = useLocale();
  const lang = labelLocale(locale);
  const capabilityLabel = useCapabilityLabel();
  const runModeText = useRunModeText();
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const installed = p.source === "install";
  const [confirm, setConfirm] = useState<"disable" | null>(null);
  /** An enable the kernel refused for a single-provider point (before the list caught up). */
  const [refused, setRefused] = useState<SingleProviderBlock>();
  const desiredState = p.desired?.state;
  const on = runsOnPlatform(p);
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
  const replicas = replicaSummary(p);
  const replicaStatus =
    replicas.total === 0
      ? t("replicas.none")
      : tt("replicasHealthy", { ok: replicas.inSync, n: replicas.total });
  const newer = pkg === undefined ? null : newerPackageVersion(pkg);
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
  // the head's uninstall item waits for the switch: said here too, since the ⋯ menu does not draw
  // a menu of disabled items only
  if (installed && on && p.removable && !p.required)
    lines.push({ text: t("detail.uninstallNeedsDisable") });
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
          wrap
          keyWidth={locale === "zh" ? "8ch" : "16ch"}
          rows={[
            {
              k: tt("stateKey"),
              v: <ExtensionStatusMark status={p.status} orgsNeedingConfig={orgsNeedingConfig} />,
            },
            { k: tt("details.replicas"), v: replicaStatus },
            { k: tt("version"), v: versionLabel(p.version), mono: true },
            ...(runMode !== null ? [{ k: te("runMode"), v: runModeText(runMode) }] : []),
            ...(pkg !== undefined
              ? [
                  {
                    k: te("package"),
                    v: (
                      <Stack gap={4}>
                        <Text>
                          <TextLink href={packageHref(pkg.id)}>
                            {displayNameOf(pkg, locale)}
                          </TextLink>
                        </Text>
                        {newer !== null && (
                          <Text variant="small" tone="muted">
                            {te("newerVersion", { version: versionLabel(newer) })}
                            <TextLink href={packageHref(pkg.id, "versions")}>
                              {te("newerVersionLink")}
                            </TextLink>
                          </Text>
                        )}
                      </Stack>
                    ),
                  },
                ]
              : []),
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
        {/* the version is the package's: upgrade and rollback live there (spec §2) */}
        {pkg !== undefined && (
          <Text variant="small" tone="muted">
            {te("followsPackage")}
          </Text>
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
 * The permissions fact. An extension with a plugin package says the grant it runs under and links
 * to the package's 权限 tab (spec §4: the declared permissions belong to the package revision); a
 * deployment extension without one shows its serving grant and the folded review.
 * english-comments-ok: quotes the zh UI label.
 */
function PermissionsFact({
  extension: p,
  approval,
  grant,
  packageId,
}: {
  extension: AdminExtension;
  approval: boolean;
  /**
   * From the permission inventory: the approved revision the platform runs, `waiting` when none is
   * approved yet, null while it is read or when the extension has no entry (no line then).
   */
  grant: { version: string } | "waiting" | null;
  /** Its plugin package; null for a deployment extension. */
  packageId: string | null;
}) {
  const tx = useTranslations("extensionPage");
  const t = useTranslations("admin.extensions.approve");
  const te = useTranslations("plugins.extensionTab.details");
  if (packageId !== null) {
    return (
      <Stack gap={4}>
        {grant !== null && (
          <Text tone={grant === "waiting" && approval ? "warn" : "muted"}>
            {grant !== "waiting"
              ? tx("runsUnder", { version: versionLabel(grant.version) })
              : approval
                ? t("pendingShort")
                : t("notApproved")}
          </Text>
        )}
        <Text>
          <TextLink href={packageHref(packageId, "permissions")}>
            {tx("packagePermissions")}
          </TextLink>
        </Text>
      </Stack>
    );
  }
  return (
    <Stack gap={4}>
      {(approval || grant !== null) && (
        <Text tone={approval ? "warn" : "muted"}>
          {approval
            ? t("pendingShort")
            : grant !== null && grant !== "waiting"
              ? tx("runsUnder", { version: versionLabel(grant.version) })
              : t("notApproved")}
        </Text>
      )}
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
  const servingIssue =
    p.desired?.state !== "disabled" && p.serving !== "serving" ? p.serving : undefined;
  if (p.replicas.length === 0 && servingIssue === undefined) return null;
  const versionsDiffer = p.replicas.some(
    (r) => r.version !== p.version || Boolean(r.servingVersion),
  );
  const trouble =
    versionsDiffer || p.replicas.some((r) => r.state === "failed" || r.state === "pending");
  return (
    <Disclosure
      summary={t("detail.replicasTitle")}
      defaultOpen={trouble || servingIssue !== undefined}
    >
      {servingIssue !== undefined && <Text tone="warn">{t(`detail.serving.${servingIssue}`)}</Text>}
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
