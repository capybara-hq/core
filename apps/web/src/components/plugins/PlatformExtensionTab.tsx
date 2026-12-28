"use client";

import { Button, Skeleton, Stack } from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useMemo, useState } from "react";
import { type AdminExtension, displaySource } from "../../lib/admin-extensions";
import { isPendingRevision } from "../../lib/admin-permission-inventory";
import { capabilitySections, pointName } from "../../lib/capability-sections";
import type { CatalogItemDetail } from "../../lib/catalog";
import { capabilitiesIn } from "../../lib/extension-capabilities";
import { labelLocale } from "../../lib/extension-label";
import {
  adminExtensionOrgCountsQuery,
  extensionConfigQuery,
  extensionPermissionReviewQuery,
  permissionInventoryQuery,
} from "../../lib/query/admin";
import { retryOnMountOf } from "../../lib/query/client";
import { deploymentGuidesQuery } from "../../lib/query/setup";
import type { RenderedSetupGuide } from "../../lib/setup-guides";
import { AdminClientCode } from "../AdminClientCode";
import { AdminExtensionPermissions, useAdminExtensionLive } from "../AdminExtensionPanels";
import { deploymentForm } from "../config-form/deployment";
import { useCapabilityLabel } from "../ExtensionTabs";
import { FormError } from "../form-error";
import { SetupGuideSection } from "../SetupGuideSection";
import { BrowserKillsSection } from "./BrowserKillsSection";
import { useDirtySections } from "./capability-frame";
import { DirectoryOrgsSection } from "./DirectoryOrgs";
import { E2bTemplateSection } from "./E2bTemplateSection";
import { ExtensionCapabilitySection } from "./ExtensionCapabilitySection";
import { dbLoginWord } from "./ExtensionDbLogin";
import { ExtensionDetailsFacts } from "./ExtensionDetailsFacts";
import { ExtensionConfigSection } from "./ExtensionTab";
import { realmsOfEntry, revisionGrants } from "./PackagePermissions";
import { DeploymentStatus } from "./PlatformDeploymentStatus";
import { PermissionsFact, UiDropped } from "./PlatformExtensionDetails";
import { PendingRevisionCallout } from "./review/PendingRevision";

export { usePlatformExtensionActions } from "./usePlatformExtensionActions";

function resolveGrant(
  hasEntry: boolean,
  runsUnder: string | undefined,
): { version: string } | "waiting" | null {
  if (!hasEntry) return null;
  return runsUnder !== undefined ? { version: runsUnder } : "waiting";
}

function desiredStateDiffers(p: AdminExtension): boolean {
  const desiredState = p.desired?.state;
  if (desiredState === undefined) return p.status === "disabled";
  return (desiredState === "disabled") !== (p.status === "disabled");
}

/**
 * The super admin's extension page body (plugin package and extension spec §3; multi-capability
 * extension pages spec §1): one column of `FormSection`s, the controls first, then the facts.
 *
 * - **Status**: the design switch says whether the platform runs the extension (the desired state;
 *   enabling and disabling stay the `/api/v1/admin/extensions/:name` actions, and turning it off
 *   asks first with the drain time limit). Required and config-declared extensions keep a disabled
 *   switch and say why. Then the state, the replicas, the version, how it runs (isolated or full
 *   access) and its plugin package (with a line when the package has a newer version, linking to
 *   the package's Versions tab), the replicas list (open only when a replica failed, waits or runs
 *   another version, decision 5), the lines that explain a single-provider block, a conflict or a
 *   package that cannot be read, and a caption: the version follows the package (spec §2: no
 *   upgrade here). A login that keeps the extension off says "Database login not ready" with its
 *   cause and Retry. Clear config, Uninstall extension and "Uninstall and delete data" are in the
 *   header's More menu (`usePlatformExtensionActions`, decision 3).
 * - **Permission approval**, while an approval waits: the review and its approval.
 * - **One section per provided capability** in the manifest's order (`ExtensionCapabilitySection`):
 *   its kernel-owned state, its own deployment fields with their own save (decision 1), where it
 *   is used, with the setup guides that name the capability after its fields (#1509); a directory
 *   is followed by every org's sync; then **Config** (every other field: hinted to several
 *   capabilities, to none, or to one the extension does not provide). Unsaved edits of any section
 *   report through `onDirty`.
 * - **Setup guides**: the platform setup guides that name no provided capability.
 * - **Extension details**: capabilities, permissions (the grant it runs under and a link to the
 *   package's Permissions tab; without a package, approved when and the folded review), source,
 *   the extension id, the package digest, the database login and the desired state when it
 *   differs; then the interfaces the platform left out and the client code.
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
  // Only from the inventory entry: nothing while it is read, or when the extension has none
  const runsUnder = revisionGrants(entry).find((g) => g.running && g.state !== "pending")?.version;
  const grant = resolveGrant(entry !== undefined, runsUnder);
  // A held-back revision's review says which private endpoint aliases it does not declare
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
  // `#capability-identity-source` (the login Sheet's link): scroll the section into view once drawn
  const sectionCount = groups.length;
  useEffect(() => {
    const id = window.location.hash.slice(1);
    if (sectionCount === 0 || !id.startsWith("capability-")) return;
    document.getElementById(id)?.scrollIntoView({ block: "start" });
  }, [sectionCount]);
  const desiredState = p.desired?.state;
  const desiredDiffers = desiredStateDiffers(p);
  const sha = p.sha256 !== null ? p.sha256.slice(0, 16) : null;
  const source = [
    p.builtin === true ? t("builtin") : t(`source.${displaySource(p)}`),
    p.required && p.builtin !== true ? t("required") : null,
  ]
    .filter((x): x is string => x !== null)
    .join(" · ");
  const revocable =
    entry?.revision.sha512 && entry.grant?.serving.includes("execution.full-access:browser")
      ? { version: entry.revision.version, sha512: entry.revision.sha512 }
      : undefined;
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
        {...(revocable !== undefined ? { revocable } : {})}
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
        // The sections come from the config's schema: until it is read, one section waits for it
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
        // Every org's sync is extension run state: right after the directory capability section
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
          // The extension's own database login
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
 * Setup guides: the platform's setup guides (place `extension-deployment`) that name no capability
 * the extension provides, each with live check rows run against the saved config. Drawn only when
 * there are some.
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
