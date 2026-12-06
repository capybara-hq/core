"use client";

import {
  Button,
  FormSection,
  KeyValue,
  Stack,
  Subsection,
  SwitchField,
  Text,
  TextLink,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { type ReactNode, useCallback, useMemo } from "react";
import {
  type CapabilityGroup,
  capabilitySections,
  hasPanel,
  pointName,
  sectionIdOf,
  topKey,
} from "../../lib/capability-sections";
import { capabilitiesIn } from "../../lib/extension-capabilities";
import { capabilityGroups, type OrgExtension, type OrgOverrideView } from "../../lib/extensions";
import type { JsonSchema } from "../../lib/json-schema";
import { adminExtensionHref } from "../../lib/plugin-surface";
import { orgExtensionOverridesQuery } from "../../lib/query/channels";
import { retryOnMountOf } from "../../lib/query/client";
import { ApplyAppearanceAction } from "../ApplyAppearance";
import { fieldsSchema } from "../config-form/deployment";
import { useCapabilityLabel } from "../ExtensionTabs";
import { FormError } from "../form-error";
import { OrgOverrideSection } from "../OrgOverrideSection";
import { PermissionReview } from "../PermissionReview";
import { PermissionSummary } from "../PermissionSummary";
import { type OrgExtensionRow, useOrgExtensionActions } from "../useOrgExtensionActions";
import { CapabilityFrame, useDirtySections } from "./capability-frame";
import { CAPABILITY_PANELS, type OrgCapabilityParts } from "./capability-panels";
import {
  sectionOfIn,
  useCapabilityTitle,
  useOrgCapabilityDescription,
} from "./ExtensionCapabilitySection";

/**
 * The extension page of the Plugins surface (org usability spec "One Plugins management surface",
 * layout A; multi-capability extension pages spec §1): one column, the extension's switch first, then
 * one section per capability (its panel and the org's copy of its fields), then its facts. The
 * parts are shared with the platform's extension page: {@link ExtensionStatusSection} (the switch
 * and the lines that explain its state), {@link ExtensionConfigSection} (a titled section frame)
 * and {@link ExtensionDetailsFacts} (capabilities, permissions, availability).
 * {@link OrgExtensionTab} puts them together for an org admin.
 */

/** Why switching an extension was refused, from the error envelope's details. */
export type ToggleProblem =
  | { kind: "dependency_missing"; extensionPoints: string[] }
  | { kind: "has_dependents"; extensions: string[] }
  | { kind: "other"; message: string; extra: string[]; catalog?: boolean };

/** A state line under the switch: what it means and the next step. */
export type StatusLine = {
  text: string;
  tone?: "muted" | "warn" | "fail";
  href?: string;
  link?: string;
};

/**
 * The extension's switch (a design `SwitchField`, its state as text) in its own section, with the
 * lines that explain a locked, stopped, unconfigured or failed state and their next step, and any
 * actions of the extension (`children`: a directory sync, the plugin's appearance).
 */
export function ExtensionStatusSection({
  title,
  description,
  switchLabel,
  checked,
  disabled,
  onChange,
  lines = [],
  problem,
  children,
}: {
  /** The section's heading (the org's "Extension status" by default). */
  title?: string;
  /** What the switch controls, in capability words. */
  description: string;
  /** The switch's accessible and visible name. */
  switchLabel: string;
  checked: boolean;
  disabled: boolean;
  onChange(next: boolean): void;
  lines?: StatusLine[];
  /** Why the last switch was refused (below the lines). */
  problem?: ReactNode;
  children?: ReactNode;
}) {
  const t = useTranslations("plugins.extensionTab");
  return (
    <FormSection id="extension-status" title={title ?? t("status.title")} description={description}>
      <Stack gap={12}>
        <SwitchField
          label={switchLabel}
          checked={checked}
          disabled={disabled}
          onChange={onChange}
        />
        {lines.map((l) => (
          <Stack key={l.text} gap={4}>
            <Text
              variant="prose"
              tone={l.tone ?? "muted"}
              {...(l.tone === "fail" ? { icon: "circle-x" as const } : {})}
            >
              {l.text}
            </Text>
            {l.href !== undefined && l.link !== undefined && (
              <Text>
                <TextLink href={l.href}>{l.link}</TextLink>
              </Text>
            )}
          </Stack>
        ))}
        {problem}
        {children}
      </Stack>
    </FormSection>
  );
}

/** The configuration form's section (the org's copy, or the deployment config on the platform). */
export function ExtensionConfigSection({
  id = "extension-config",
  title,
  description,
  children,
}: {
  /** The section's id, unique on the page (several sections use this frame on the platform). */
  id?: string;
  /** The section's heading (the org's "Organization configuration" by default). */
  title?: string;
  description: string;
  children: ReactNode;
}) {
  const t = useTranslations("plugins.extensionTab");
  return (
    <FormSection id={id} title={title ?? t("config.title")} description={description}>
      {children}
    </FormSection>
  );
}

/**
 * The extension's facts under its controls, a `FormSection` like the tab's other sections (one
 * section kind per tab, multi-capability extension pages spec §5): capabilities in the reader's
 * words, the permissions folded into one line that opens the full blocks, and where it is available.
 */
export function ExtensionDetailsFacts({
  capabilities,
  availability,
  version,
  name,
  permissions,
  permissionsView,
  facts = [],
  children,
}: {
  capabilities: string[];
  /** Where it is available (the org's view; the platform's facts say where it comes from). */
  availability?: string;
  /** The version (the org's view; the platform's 运行状态 says it). (english-comments-ok: zh UI label) */
  version?: string;
  /** The extension's id (mono), when its display name is shown elsewhere. */
  name: string;
  /** Left out where the viewer may not read them. */
  permissions?: Pick<OrgExtension, "plugin" | "permissions" | "client">;
  /** The permissions fact drawn by the caller (the platform's, with its approval). */
  permissionsView?: ReactNode;
  /** More facts after the permissions (the platform's source, desired state, package digest). */
  facts?: { k: string; v: ReactNode; mono?: boolean }[];
  /** Blocks under the facts, unboxed (the platform's UI left out and client code lists). */
  children?: ReactNode;
}) {
  const t = useTranslations("plugins.extensionTab.details");
  const groups = permissions?.permissions ?? [];
  return (
    <FormSection id="extension-details" title={t("title")}>
      <Stack gap={16}>
        <KeyValue
          keyWidth="10ch"
          rows={[
            {
              k: t("capabilities"),
              v: capabilities.length > 0 ? capabilities.join(" · ") : "—",
            },
            ...(permissions !== undefined
              ? [
                  {
                    k: t("permissions"),
                    v:
                      groups.length === 0 ? (
                        t("permissionsNone")
                      ) : (
                        <PermissionSummary groups={groups}>
                          <PermissionReview
                            plugin={permissions.plugin}
                            groups={groups}
                            {...(permissions.client != null && {
                              clientFiles: permissions.client.files,
                            })}
                          />
                        </PermissionSummary>
                      ),
                  },
                ]
              : []),
            ...(permissionsView !== undefined ? [{ k: t("permissions"), v: permissionsView }] : []),
            ...facts,
            ...(availability !== undefined ? [{ k: t("availability"), v: availability }] : []),
            { k: t("name"), v: name, mono: true },
            ...(version !== undefined ? [{ k: t("version"), v: version, mono: true }] : []),
          ]}
        />
        {children}
      </Stack>
    </FormSection>
  );
}

/**
 * Why a switch was refused, with "Disable anyway" for remaining dependents and, for a refusal by
 * the extension's plugin (stopped by the platform, not offered, not installed here), a link to the
 * plugin's Overview where it is turned on or requested.
 */
export function ExtensionProblem({
  problem,
  busy,
  onForceDisable,
  pluginHref,
  name,
}: {
  problem: ToggleProblem;
  busy: boolean;
  onForceDisable(): void;
  /** The plugin's Overview (the Plugins list without a canonical plugin). */
  pluginHref: string;
  /**
   * Where several extensions' problems stand together (Models): the extension's name heads its
   * problem and names its "Disable anyway".
   */
  name?: string;
}) {
  const t = useTranslations("extensions");
  const tp = useTranslations("plugins.extensionTab");
  const body = problemBody();
  return name === undefined ? (
    body
  ) : (
    <Stack gap={4}>
      <Text variant="h3">{name}</Text>
      {body}
    </Stack>
  );
  function problemBody() {
    if (problem.kind === "dependency_missing")
      return <FormError message={t("dependencyMissing")} extra={problem.extensionPoints} />;
    if (problem.kind === "has_dependents")
      return (
        <Stack gap={8}>
          <FormError message={t("hasDependents")} extra={problem.extensions} />
          <Stack direction="row">
            <Button
              density="dense"
              variant="danger"
              disabled={busy}
              onClick={onForceDisable}
              {...(name !== undefined && { "aria-label": t("forceDisableLabel", { name }) })}
            >
              {t("forceDisable")}
            </Button>
          </Stack>
        </Stack>
      );
    return (
      <Stack gap={4}>
        <FormError message={problem.message} extra={problem.extra} />
        {problem.catalog === true && (
          <Text>
            <TextLink href={pluginHref}>{tp("openPlugin")}</TextLink>
          </Text>
        )}
      </Stack>
    );
  }
}

/** The plugin page an extension's plugin refusal links to. */
export const pluginHrefOf = (e: Pick<OrgExtension, "catalogItem">): string =>
  e.catalogItem == null ? "/plugins" : `/plugins/${encodeURIComponent(e.catalogItem.itemId)}`;

/** Where an org extension is available, in the reader's words. */
export function useExtensionAvailability(): (e: OrgExtension) => string {
  const t = useTranslations("plugins.availability");
  return (e) =>
    e.required === true
      ? t("required")
      : e.catalogItem == null
        ? t("deployment")
        : e.switchable === false
          ? t("builtin")
          : e.catalogItem.scope === "all"
            ? t("all")
            : t("choice");
}

/** The extension's capabilities in the reader's words. */
export function useExtensionCapabilities(): (e: OrgExtension) => string[] {
  const label = useCapabilityLabel();
  return (e) => capabilitiesIn(capabilityGroups(e), "all").map(label);
}

/**
 * An org admin's extension page for one extension (multi-capability extension pages spec §1, §2):
 * one column of `FormSection`s. 扩展状态 holds the extension's own switch (switching off asks
 * first: the org loses what it provides, the plugin stays installed and settings are kept; it
 * never installs or removes the plugin) and the plugin's appearance; then one section per
 * provided capability (`CAPABILITY_PANELS[point].org`: this org's channel connections, one
 * read-only 登录 line, the directory sync state with 立即同步), each with the org's follow / own
 * choice for its own overridable fields (still one copy of every overridable field); then 扩展详情.
 * A stopped extension stays here while its plugin is on; a plugin that is off is switched on in
 * Overview first; needing configuration or a failed setup says the next step.
 * english-comments-ok: quotes the zh UI labels the spec names.
 */
export function OrgExtensionTab({
  orgId,
  extension,
  label,
  superAdmin,
  setupFailed = false,
  overviewHref,
  onDirty,
}: {
  orgId: string;
  extension: OrgExtension;
  label: string;
  superAdmin: boolean;
  /** The plugin's setup failed in the org (its Overview shows the error and the clean-up). */
  setupFailed?: boolean;
  /** The plugin's Overview (left out for a deployment extension). */
  overviewHref?: string;
  /** The org configuration has unsaved edits (the page guards leaving it); a stable function. */
  onDirty?: (dirty: boolean) => void;
}) {
  const t = useTranslations("plugins.extensionTab");
  const te = useTranslations("extensions");
  const capabilitiesOf = useExtensionCapabilities();
  const availabilityOf = useExtensionAvailability();
  const actions = useOrgExtensionActions({
    orgId,
    canEdit: true,
    extensions: [extension],
    onOpen: () => {},
  });
  const row = actions.rows[0] as OrgExtensionRow;
  const ext = row.ext;
  const capabilities = capabilitiesOf(ext);
  const busy = actions.busy[ext.plugin];
  // The tab never installs the plugin: with the plugin off the switch waits for Overview
  const pluginOff = ext.pluginUsable === false && !ext.enabled;
  const lines = statusLines({
    row,
    pluginOff,
    setupFailed,
    superAdmin,
    overviewHref,
    t,
    te,
  });
  // The sections: the org copy's fields grouped by their capability hint
  const oq = orgExtensionOverridesQuery(orgId, ext.plugin);
  const overrides = useQuery({
    ...oq,
    enabled: row.overrides,
    retryOnMount: retryOnMountOf(oq.queryKey),
  }).data;
  const groups = useMemo(
    () => orgSections(row.overrides ? overrides : undefined, ext.provides),
    [row.overrides, overrides, ext.provides],
  );
  const dirtyOf = useDirtySections(onDirty);
  const active = !row.unavailable && ext.enabled;
  return (
    <Stack gap={24}>
      <ExtensionStatusSection
        description={
          capabilities.length > 0
            ? t("status.description", { capabilities: capabilities.join(" · ") })
            : t("status.descriptionNone")
        }
        switchLabel={t("status.switchLabel", { name: label })}
        checked={ext.enabled}
        disabled={busy !== undefined || row.locked || pluginOff}
        onChange={(on) => void actions.toggle(row, on)}
        lines={lines}
        {...(row.problem !== undefined && {
          problem: (
            <ExtensionProblem
              problem={row.problem}
              busy={busy !== undefined}
              onForceDisable={actions.rowProps(row).onForceDisable}
              pluginHref={overviewHref ?? pluginHrefOf(ext)}
            />
          ),
        })}
      >
        {ext.enabled && !row.unavailable && ext.suggestedAppearance != null && (
          <Subsection title={te("appearanceTitle")} variant="divided">
            <ApplyAppearanceAction
              level={{ kind: "org", orgId, extension: ext.plugin }}
              name={label}
              clientCode={ext.client != null}
            />
          </Subsection>
        )}
      </ExtensionStatusSection>
      {groups.map((g) => (
        <OrgCapabilitySection
          key={g.id}
          orgId={orgId}
          ext={ext}
          label={label}
          group={g}
          groups={groups}
          schema={overrides?.schema ?? null}
          overrides={row.overrides}
          active={active}
          onSync={actions.rowProps(row).onSync}
          syncing={busy === "sync"}
          busy={busy !== undefined}
          onDirty={dirtyOf}
        />
      ))}
      <ExtensionDetailsFacts
        capabilities={capabilities}
        availability={availabilityOf(ext)}
        name={ext.plugin}
        version={ext.version}
        permissions={ext}
      />
      {actions.switchOffDialog}
    </Stack>
  );
}

/**
 * The org tab's sections: the org copy form's top-level fields (only the overridable ones the
 * view lists) grouped by their capability hint; the points with a panel show without fields too.
 */
export function orgSections(
  view: OrgOverrideView | undefined,
  provides: readonly string[],
): CapabilityGroup[] {
  if (view === undefined) return capabilitySections(null, provides);
  const own = new Set(view.fields.map((f) => topKey(f.path)));
  const schema =
    view.schema ?? fieldsSchema(view.fields.map((f) => ({ path: f.path, secret: f.secret })));
  const groups = capabilitySections(schema, provides)
    .map((g) => ({ ...g, fields: g.fields.filter((k) => own.has(k)) }))
    .filter((g) => g.fields.length > 0 || hasPanel(g.id));
  // A copy whose fields the kernel cannot list (the platform config unknown): one section without
  // fields still draws the copy, so the org can clear it
  if (view.state === "copy" && own.size === 0) {
    const only = provides.length === 1 ? (provides[0] as string) : undefined;
    const id = only !== undefined && !hasPanel(only) ? only : "config";
    return [...groups.filter((g) => g.id !== id), { id, fields: [] }];
  }
  return groups;
}

/** One capability section of the org tab: its panel, else its title, sentence and fields. */
function OrgCapabilitySection({
  orgId,
  ext,
  label,
  group,
  groups,
  schema,
  overrides,
  active,
  onSync,
  syncing,
  busy,
  onDirty,
}: {
  orgId: string;
  ext: OrgExtension;
  label: string;
  group: CapabilityGroup;
  groups: readonly CapabilityGroup[];
  schema: JsonSchema | null;
  overrides: boolean;
  active: boolean;
  onSync(): Promise<boolean>;
  syncing: boolean;
  busy: boolean;
  onDirty(sectionId: string, dirty: boolean): void;
}) {
  const titleOf = useCapabilityTitle();
  const describe = useOrgCapabilityDescription();
  const id = sectionIdOf(group.id);
  const report = useCallback((d: boolean) => onDirty(id, d), [id, onDirty]);
  // without fields and without a panel: the section of a copy whose fields are unknown
  const copyOnly = group.fields.length === 0 && !hasPanel(group.id);
  const fields =
    overrides && (group.fields.length > 0 || copyOnly) ? (
      <OrgOverrideSection
        orgId={orgId}
        plugin={ext.plugin}
        onDirty={report}
        {...(!copyOnly && { fields: group.fields, sectionOf: sectionOfIn(groups, titleOf) })}
        spansSections={groups.filter((g) => g.fields.length > 0).length > 1}
      />
    ) : null;
  const parts: OrgCapabilityParts = {
    orgId,
    ext,
    label,
    group,
    title: titleOf(group.id),
    description: describe({ group, schema, label, provides: ext.provides }),
    fields,
    active,
    onSync,
    syncing,
    busy,
  };
  const Panel = CAPABILITY_PANELS[pointName(group.id)]?.org;
  if (Panel !== undefined) return <Panel {...parts} />;
  return <CapabilityFrame parts={parts}>{fields}</CapabilityFrame>;
}

type T = ReturnType<typeof useTranslations>;

/** The lines under an org extension's switch, most urgent first. */
function statusLines({
  row,
  pluginOff,
  setupFailed,
  superAdmin,
  overviewHref,
  t,
  te,
}: {
  row: OrgExtensionRow;
  pluginOff: boolean;
  setupFailed: boolean;
  superAdmin: boolean;
  overviewHref: string | undefined;
  t: T;
  te: T;
}): StatusLine[] {
  const ext = row.ext;
  const overview =
    overviewHref !== undefined ? { href: overviewHref, link: t("openOverview") } : {};
  if (row.unavailable) {
    const reason = ext.reason;
    const why =
      reason === undefined
        ? te("unavailable")
        : te("unavailableWith", { reason: te(`reasons.${reason}`) });
    const next =
      reason === undefined
        ? te("unavailableHint")
        : reason === "loading" || reason === "pending_migration"
          ? te("unavailableNext.wait")
          : te(`unavailableNext.${superAdmin ? "superAdmin" : "orgAdmin"}`);
    return [
      { text: why, tone: "warn" },
      {
        text: next,
        ...(superAdmin &&
          reason !== undefined &&
          reason !== "loading" &&
          reason !== "pending_migration" && {
            href: adminExtensionHref({ name: ext.plugin }),
            link: te("openAdmin"),
          }),
      },
    ];
  }
  const lines: StatusLine[] = [];
  if (setupFailed) lines.push({ text: t("setupFailed"), tone: "fail", ...overview });
  if (pluginOff) lines.push({ text: t("pluginOff"), tone: "warn", ...overview });
  if (ext.required === true) lines.push({ text: t("required") });
  else if (row.locked) lines.push({ text: te("platformHint") });
  if (!pluginOff && !ext.enabled && !row.locked) lines.push({ text: t("stopped") });
  // Needing config: the org fills in its copy below, or (nothing the org may override) it waits
  if (row.needsConfig)
    lines.push({ text: row.overrides ? te("configFirstHint") : te("needsConfig"), tone: "warn" });
  return lines;
}
