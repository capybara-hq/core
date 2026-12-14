"use client";

import {
  Badge,
  Button,
  Callout,
  Checkbox,
  type Column,
  DataTable,
  Dialog,
  ImpactPreview,
  type ImpactPreviewGroup,
  type ImpactPreviewNote,
  Stack,
  Text,
  useToast,
  versionLabel,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useCallback, useEffect, useRef, useState } from "react";
import type { SingleProviderNote } from "../lib/admin-extensions";
import { ApiClientError } from "../lib/api";
import {
  type CatalogItem,
  displayNameOf,
  type PlatformUpdateComponent,
  type PlatformUpdatePreview,
  previewPlatformUpdate,
  updatePlatformPlugin,
} from "../lib/catalog";
import { capabilityOfPoint } from "../lib/extension-capabilities";
import { extensionLabel, labelLocale } from "../lib/extension-label";
import type { FullAccessAcknowledgement, RevisionPermissionReview } from "../lib/permission-review";
import { adminOrgsQuery } from "../lib/query/admin";
import { pluginScopeChangeKeys } from "../lib/query/catalog";
import { retryOnMountOf } from "../lib/query/client";
import { keys } from "../lib/query/keys";
import { useAppMutation } from "../lib/query/mutation";
import { useErrorMessage } from "../lib/use-error-message";
import { useCatalogErrorLines } from "./CatalogParts";
import { useCapabilityLabel } from "./ExtensionTabs";
import { FormError } from "./form-error";
import { PermissionReview as LegacyPermissionDetails } from "./PermissionReview";
import {
  PermissionReviewSections,
  useAcknowledgeLabel,
  usePlatformCredentialConsent,
} from "./plugins/review/PermissionReview";
import { useAdminThemeName, useThemeImpactGroup } from "./ThemeImpact";

const optVersion = (v: string | null) => (v === null ? "—" : versionLabel(v));

/**
 * "Update to x" of a platform plugin (spec §7.1, ruling F2: one version per platform): the
 * preview lists every component with its change (added / removed / upgrade / downgrade / same)
 * and marks those updated on their own, those with their own scope and removed ones kept because
 * agents use them; the orgs pinned to their own version of a component, the extension's move with the orgs using it (and whether the new
 * version waits for a permission confirmation), and per org the connectors updated, those whose
 * credentials are cleared and the added templates needing input. Confirmed with `diffHash`; 409
 * `plugin.upgrade_stale` previews again.
 */
export function PlatformUpdateDialog({
  item,
  version,
  orgId,
  onClose,
}: {
  item: CatalogItem;
  version: string;
  orgId: string | null;
  onClose(): void;
}) {
  const adminThemeName = useAdminThemeName();
  const t = useTranslations("catalog.update");
  const ta = useTranslations("admin.extensions.approve");
  const locale = useLocale();
  const toast = useToast();
  const leftDisabledLine = useLeftDisabledLine();
  const errorMessage = useErrorMessage();
  const oq = adminOrgsQuery();
  const orgs = useQuery({ ...oq, retryOnMount: retryOnMountOf(oq.queryKey) }).data?.orgs ?? [];
  const orgName = (id: string) => orgs.find((o) => o.id === id)?.name;
  const name = displayNameOf(item, locale);
  const [preview, setPreview] = useState<PlatformUpdatePreview | null>(null);
  const catalogLines = useCatalogErrorLines();
  const [error, setError] = useState<{ message: string; extra: string[] }>();
  const problem = useCallback(
    (e: unknown) => ({ message: errorMessage(e), extra: catalogLines(e) }),
    [errorMessage, catalogLines],
  );
  const [notice, setNotice] = useState<string>();
  const asked = useRef(false);
  const previewIt = useAppMutation({
    fn: () => previewPlatformUpdate(item.id, version),
    invalidates: () => [],
  });
  const update = useAppMutation({
    fn: (body: { diffHash: string; fullAccessAcknowledgement?: FullAccessAcknowledgement }) =>
      updatePlatformPlugin(item.id, { version, ...body }),
    invalidates: () => [
      ...pluginScopeChangeKeys(orgId),
      keys.deployment().permissionInventory(),
      keys.deployment().catalogPending(),
    ],
  });
  const acknowledgeLabel = useAcknowledgeLabel();
  // The target revision needs full access acknowledged: confirmed here, in the update, as on the
  // confirm page (#1512): its review (the same view model and parts), its risky migration
  // statements read first, then the acknowledgement; the update grants it in its transaction
  const target = preview?.extension?.review;
  const review: RevisionPermissionReview | undefined =
    target !== undefined &&
    target.blocked === undefined &&
    target.consent.kind === "review" &&
    (target.acknowledge.length > 0 ||
      target.display.rows.some((row) => row.platformCredential && row.change !== "withdrawn"))
      ? { hash: target.hash, acknowledge: target.acknowledge, display: target.display }
      : undefined;
  const needsAck = review !== undefined;
  const warnings = target?.warnings ?? [];
  const [acked, setAcked] = useState<string>();
  const [warningsReadFor, setWarningsReadFor] = useState<string>();
  const warningsPending =
    needsAck && warnings.some((w) => w.sensitive) && warningsReadFor !== review.hash;
  const realmChecked = needsAck && acked === review.hash;
  const platform = usePlatformCredentialConsent(
    review,
    realmChecked ? { reviewHash: review.hash, realms: review.acknowledge } : undefined,
  );
  const acknowledged = platform.ack !== undefined;
  const { mutateAsync: ask } = previewIt;
  const load = useCallback(
    () =>
      ask(undefined).then(
        (p) => setPreview(p),
        (e: unknown) => setError(problem(e)),
      ),
    [ask, problem],
  );
  useEffect(() => {
    if (asked.current) return;
    asked.current = true;
    void load();
  }, [load]);
  const confirm = async () => {
    if (preview === null || (needsAck && (!acknowledged || warningsPending))) return;
    setError(undefined);
    setNotice(undefined);
    try {
      const r = await update.mutateAsync({
        diffHash: preview.diffHash,
        ...(platform.ack && {
          fullAccessAcknowledgement: platform.ack,
        }),
      });
      toast.success(t("done", { name, version: versionLabel(version) }));
      if (r.extensionLeftDisabled !== undefined) {
        toast.error(leftDisabledLine(r.extensionLeftDisabled, name));
      }
      onClose();
    } catch (e) {
      if (e instanceof ApiClientError && e.code === "plugin.upgrade_stale") {
        setPreview(null);
        await load();
        setNotice(t("stale"));
      } else setError(problem(e));
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={t("title", { name })}
      size={640}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t("cancel")}
          </Button>
          <Button
            variant="primary"
            loading={update.isPending}
            disabled={
              preview === null ||
              update.isPending ||
              (needsAck && (!acknowledged || warningsPending))
            }
            onClick={() => void confirm()}
          >
            {t("confirm")}
          </Button>
        </>
      }
    >
      <Stack gap={12}>
        {notice !== undefined && <Callout tone="warn">{notice}</Callout>}
        {preview === null ? (
          error === undefined && (
            <Text variant="prose" tone="muted">
              {t("loading")}
            </Text>
          )
        ) : (
          <PlatformUpdatePreviewBody
            preview={preview}
            orgName={orgName}
            themeName={adminThemeName}
          />
        )}
        {review !== undefined && (
          <Stack gap={12}>
            {review.acknowledge.length > 0 && (
              <Callout tone="warn">
                {t("fullAccess", { realms: acknowledgeLabel.realms(review.acknowledge) })}
              </Callout>
            )}
            <PermissionReviewSections
              platformConsent={platform.control}
              review={review}
              version={preview?.extension?.to ?? undefined}
              privateEndpoints={target?.privateEndpoints}
              plugin={preview?.name}
            />
            {warnings.length > 0 && (
              <LegacyPermissionDetails
                plugin={preview?.name ?? ""}
                groups={[]}
                warnings={warnings}
              />
            )}
            {warnings.some((w) => w.sensitive) && (
              <Checkbox
                label={ta("ack")}
                checked={!warningsPending}
                disabled={update.isPending}
                onChange={(value) => setWarningsReadFor(value ? review.hash : undefined)}
              />
            )}
            {review.acknowledge.length > 0 && (
              <Checkbox
                label={acknowledgeLabel(review.acknowledge)}
                checked={realmChecked}
                disabled={update.isPending}
                onChange={(value) => setAcked(value ? review.hash : undefined)}
              />
            )}
          </Stack>
        )}
        {target?.blocked !== undefined && <Callout tone="warn">{t("fullAccessBlocked")}</Callout>}
        {error !== undefined && <FormError message={error.message} extra={error.extra} />}
      </Stack>
    </Dialog>
  );
}

/** How an update preview names orgs (see {@link PlatformUpdatePreviewBody}). */
interface OrgNaming {
  preview: PlatformUpdatePreview;
  /** The org's name, or undefined when unknown (then its id, or a count with `hideUnknown`). */
  orgName(id: string): string | undefined;
  /** A theme's name by its `platform_themes` id (the themes group). */
  themeName?: (id: string) => string;
  hideUnknown?: boolean;
}

/**
 * The impact groups of an update preview, without its components table: the extension's move
 * with the orgs using it, per org the connectors updated, those whose credentials are cleared,
 * those the update creates (and how many wait for configuration), those deferred until their
 * connector plugin is on and turned off, and the orgs where the scope sync will try to install
 * the plugin (warned with the last failure there), then the pinned components, the components
 * kept for agents and the removed themes still on in some org.
 */
function useImpactGroups({
  preview,
  orgName,
  themeName = (id) => id,
  hideUnknown = false,
}: OrgNaming): ImpactPreviewGroup[] {
  const t = useTranslations("catalog.update");
  const locale = useLocale();
  const sep = locale === "zh" ? "、" : ", ";
  const lang = labelLocale(locale);
  const nameOf = (id: string) => preview.orgNames?.[id] ?? orgName(id);
  const one = (id: string) => nameOf(id) ?? (hideUnknown ? t("otherOrg") : id);
  const names = (ids: string[]) => {
    if (!hideUnknown) return ids.map(one).join(sep);
    const known = ids.flatMap((id) => {
      const n = nameOf(id);
      return n === undefined ? [] : [n];
    });
    const unknown = ids.length - known.length;
    if (unknown === 0) return known.join(sep);
    if (known.length === 0) return t("orgCount", { count: unknown });
    return [...known, t("otherOrgs", { count: unknown })].join(sep);
  };
  // the orgs whose default a removed theme is: named by the same rules as the other orgs here
  const themeGroup = useThemeImpactGroup(preview.themes, themeName, (orgs) =>
    names(orgs.map((o) => o.orgId)),
  );
  const pinned = preview.components.filter(
    (c) => c.pinnedOrgs.length > 0 && c.change !== "removed",
  );
  const kept = preview.components.filter((c) => c.kept !== undefined && c.kept.length > 0);
  const ext = preview.extension;
  const extOrgs =
    ext === null ? "" : ext.orgs.length === 0 ? t("extensionNoOrgs") : names(ext.orgs);
  // per org: the connectors updated, cleared, created and turned off, and a scope sync's install
  const orgNotes = new Map<string, ImpactPreviewNote[]>();
  const notesOf = (orgId: string) => {
    const notes = orgNotes.get(orgId) ?? [];
    orgNotes.set(orgId, notes);
    return notes;
  };
  for (const o of preview.connectorOrgs) {
    const notes = notesOf(o.orgId);
    const reset = o.connectors.filter((c) => c.credentialsReset);
    const updated = o.connectors.filter((c) => !c.credentialsReset);
    if (updated.length > 0)
      notes.push({
        text: t("connectorsNote", { names: updated.map((c) => c.name).join(sep) }),
      });
    if (reset.length > 0)
      notes.push({
        text: t("credentialsResetNote", { names: reset.map((c) => c.name).join(sep) }),
        tone: "warn",
      });
    if (o.created.length > 0) {
      const pending = o.created.filter((c) => c.setup === "needs_config").length;
      notes.push({
        text: t("createdNote", {
          names: o.created.map((c) => c.displayName[lang]).join(sep),
          pending,
        }),
        ...(pending > 0 ? { tone: "warn" as const } : {}),
      });
    }
    if (o.deferred.length > 0)
      notes.push({
        text: t("deferredNote", { names: o.deferred.map((c) => c.displayName[lang]).join(sep) }),
        tone: "warn",
      });
    if (o.turnedOff !== undefined && o.turnedOff.length > 0)
      notes.push({
        text: t("turnedOffNote", { ids: o.turnedOff.map((x) => x.templateId).join(sep) }),
        tone: "warn",
      });
  }
  for (const o of preview.scopeInstalls) {
    notesOf(o.orgId).push(
      o.failing === true
        ? {
            text: t("scopeInstallFailingNote", { failure: o.lastFailure ?? "" }),
            tone: "warn",
          }
        : { text: t("scopeInstallNote") },
    );
  }
  const scopeNames = new Map(preview.scopeInstalls.map((o) => [o.orgId, o.orgName]));
  const orgItems = [...orgNotes].map(([orgId, notes]) => ({
    id: orgId,
    title: nameOf(orgId) ?? scopeNames.get(orgId) ?? one(orgId),
    notes,
  }));
  const groups: ImpactPreviewGroup[] = [
    {
      id: "extension",
      title: t("groups.extension"),
      items:
        ext === null
          ? []
          : [
              {
                id: "extension",
                title:
                  ext.from === null
                    ? t("extensionInstall", { to: optVersion(ext.to) })
                    : t("versions", { from: versionLabel(ext.from), to: optVersion(ext.to) }),
                notes: [{ text: t("extensionOrgs", { orgs: extOrgs }) }],
              },
            ],
    },
    { id: "orgs", title: t("groups.orgs"), items: orgItems },
    {
      id: "pinned",
      title: t("groups.pinned"),
      items: pinned.map((c) => ({
        id: `${c.kind}:${c.name}`,
        title: c.name,
        code: t(`kind.${c.kind}`),
        notes: [{ text: t("pinnedNote", { orgs: names(c.pinnedOrgs) }) }],
      })),
    },
    {
      id: "kept",
      title: t("groups.kept"),
      items: kept.map((c) => ({
        id: `${c.kind}:${c.name}`,
        title: c.name,
        code: t(`kind.${c.kind}`),
        notes: [
          {
            text: t("keptNote", {
              agents: (c.kept ?? []).flatMap((k) => k.agents.map((a) => a.name)).join(sep),
            }),
          },
        ],
      })),
    },
    ...(themeGroup === null ? [] : [themeGroup]),
  ];
  return groups;
}

/**
 * What an update does beyond the package's own rows (the "after the update" section of the
 * platform update's review page, plugin contents spec): the impact groups of
 * {@link PlatformUpdatePreviewBody} without its components table, whose changes are marked on the
 * contents rows there. Nothing to say is one line.
 */
export function UpdateImpact(props: OrgNaming) {
  const t = useTranslations("catalog.update");
  const groups = useImpactGroups(props);
  // The components table's notes, which the rows' change marks do not carry: updated on its own
  // (moves to the plugin's version) and its own scope (kept)
  const own = props.preview.components.filter((c) => c.updatedOnOwn || c.ownScope);
  const ownGroup: ImpactPreviewGroup = {
    id: "own",
    title: t("groups.own"),
    description: t("marksHint"),
    items: own.map((c) => ({
      id: `${c.kind}:${c.name}`,
      title: c.name,
      code: t(`kind.${c.kind}`),
      marks: (
        <Stack direction="row" gap={4} align="center">
          {c.updatedOnOwn && <Badge tone="warn">{t("marks.updatedOnOwn")}</Badge>}
          {c.ownScope && <Badge>{t("marks.ownScope")}</Badge>}
        </Stack>
      ),
    })),
  };
  return <ImpactPreview groups={[...groups, ownGroup]} empty={t("impactNone")} />;
}

/**
 * The body of an update preview (shared by {@link PlatformUpdateDialog} and an org's upload of a
 * new version of its own plugin, ruling P3-12): the versions, every component with its change and
 * marks, then the impact groups ({@link UpdateImpact}). `orgName` names an org id (its id when
 * unknown). An org's own upload (`hideUnknown`, ruling P3-19: an org admin cannot read other
 * orgs) names the orgs the kernel named in `orgNames` or the viewer belongs to, and counts the
 * others ("N organizations"), never showing an id.
 */
export function PlatformUpdatePreviewBody(props: OrgNaming) {
  const { preview } = props;
  const t = useTranslations("catalog.update");
  const groups = useImpactGroups(props);
  const columns: Column<PlatformUpdateComponent>[] = [
    { key: "name", header: t("columns.name"), cell: (c) => c.name },
    { key: "kind", header: t("columns.kind"), tone: "muted", cell: (c) => t(`kind.${c.kind}`) },
    {
      key: "change",
      header: t("columns.change"),
      cell: (c) => (
        <Badge tone={c.change === "removed" || c.change === "downgrade" ? "warn" : "default"}>
          {t(`change.${c.change}`)}
        </Badge>
      ),
    },
    {
      key: "version",
      header: t("columns.version"),
      tone: "muted",
      cell: (c) => `${optVersion(c.from)} → ${optVersion(c.to)}`,
    },
    {
      key: "marks",
      header: t("columns.marks"),
      cell: (c) => (
        <Stack direction="row" gap={4} align="center">
          {c.updatedOnOwn && <Badge tone="warn">{t("marks.updatedOnOwn")}</Badge>}
          {c.ownScope && <Badge>{t("marks.ownScope")}</Badge>}
          {c.kept !== undefined && c.kept.length > 0 && <Badge>{t("marks.kept")}</Badge>}
        </Stack>
      ),
    },
  ];
  const changed = preview.components.filter((c) => c.change !== "same");
  const marked = preview.components.some((c) => c.updatedOnOwn || c.ownScope);
  const componentHint = changed.length === 0 ? t("none") : marked ? t("marksHint") : undefined;
  const components: ImpactPreviewGroup = {
    id: "components",
    title: t("components"),
    ...(componentHint !== undefined ? { description: componentHint } : {}),
    ...(preview.components.length > 0
      ? {
          content: (
            <DataTable
              label={t("components")}
              columns={columns}
              rows={preview.components}
              rowKey={(c) => `${c.kind}:${c.id ?? c.name}`}
              state="ready"
              framed={false}
            />
          ),
        }
      : {}),
  };
  return (
    <>
      {preview.extension?.needsApproval === true && (
        <Callout tone="warn">{t("needsApproval")}</Callout>
      )}
      <Stack direction="row" gap={8} align="center">
        <Text>{preview.name}</Text>
        <Badge>
          {t("versions", {
            from: optVersion(preview.from),
            to: versionLabel(preview.to),
          })}
        </Badge>
      </Stack>
      <ImpactPreview groups={[components, ...groups]} empty={t("none")} />
    </>
  );
}

/**
 * The line of an update that left the plugin's extension disabled (kernel
 * `extensionLeftDisabled`): which single-provider point is held, and by which extension.
 */
export function useLeftDisabledLine(): (note: SingleProviderNote, name: string) => string {
  const t = useTranslations("catalog.update");
  const capabilityLabel = useCapabilityLabel();
  const lang = labelLocale(useLocale());
  return (note, name) =>
    t(note.singleProvider.required === true ? "leftDisabledRequired" : "leftDisabled", {
      name,
      point: capabilityLabel(capabilityOfPoint(note.singleProvider.extensionPoint)),
      other: extensionLabel(note.singleProvider.enabled, lang),
    });
}
