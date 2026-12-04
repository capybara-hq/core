"use client";

import {
  Button,
  ContentSection,
  FormSection,
  KeyValue,
  Stack,
  Subsection,
  SwitchField,
  Text,
  TextLink,
} from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { capabilitiesIn } from "../../lib/extension-capabilities";
import { capabilityGroups, type OrgExtension, provides } from "../../lib/extensions";
import { adminDeploymentExtensionHref } from "../../lib/plugin-surface";
import { ApplyAppearanceAction } from "../ApplyAppearance";
import { useCapabilityLabel } from "../ExtensionTabs";
import { FormError } from "../form-error";
import { OrgOverrideSection } from "../OrgOverrideSection";
import { PermissionReview } from "../PermissionReview";
import { PermissionSummary } from "../PermissionSummary";
import { type OrgExtensionRow, useOrgExtensionActions } from "../useOrgExtensionActions";

/**
 * The Extension tab of the Plugins surface (org usability spec "One Plugins management surface",
 * layout A): one column, the extension's switch and its configuration first, then its facts. The
 * parts are shared with the platform's Extension tab: {@link ExtensionStatusSection} (the switch
 * and the lines that explain its state), {@link ExtensionConfigSection} (the configuration form's
 * section) and {@link ExtensionDetailsFacts} (capabilities, permissions, availability).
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
 * The extension's facts under its controls: capabilities in the reader's words, the permissions
 * folded into one line that opens the full blocks, and where it is available.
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
  version: string;
  /** The extension's id (mono), when its display name is shown elsewhere. */
  name: string;
  /** Left out where the viewer may not read them. */
  permissions?: Pick<OrgExtension, "plugin" | "permissions" | "client">;
  /** The permissions fact drawn by the caller (the platform's, with its approval). */
  permissionsView?: ReactNode;
  /** More facts after the permissions (the platform's source, replicas, package). */
  facts?: { k: string; v: ReactNode; mono?: boolean }[];
  /** Blocks under the facts (the platform's replicas table, client code, UI left out). */
  children?: ReactNode;
}) {
  const t = useTranslations("plugins.extensionTab.details");
  const groups = permissions?.permissions ?? [];
  return (
    <ContentSection title={t("title")}>
      <Stack gap={16}>
        <KeyValue
          keyWidth="14ch"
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
            { k: t("version"), v: version, mono: true },
          ]}
        />
        {children}
      </Stack>
    </ContentSection>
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
 * An org admin's Extension tab for one extension: the extension's own switch (switching off asks
 * first: the org loses what it provides, the plugin stays installed and settings are kept; it never
 * installs or removes the plugin), the org configuration (follow the platform or keep the org's own
 * copy: take, save, reset), directory sync and the plugin's appearance, then its details. A stopped
 * extension stays here while its plugin is on; a plugin that is off is switched on in Overview
 * first; needing configuration or a failed setup says the next step.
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
  const directory = provides(ext, "directory");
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
        {!row.unavailable && directory && ext.enabled && (
          <Subsection title={t("directory.title")} variant="divided">
            <Stack gap={8} align="start">
              <Text variant="prose" tone="muted">
                {te("syncHint")}
              </Text>
              <Button
                loading={busy === "sync"}
                disabled={busy !== undefined}
                aria-label={te("syncLabel", { plugin: label })}
                onClick={actions.rowProps(row).onSync}
              >
                {te("sync")}
              </Button>
            </Stack>
          </Subsection>
        )}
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
      {row.overrides && (
        <ExtensionConfigSection description={t("config.description")}>
          <OrgOverrideSection orgId={orgId} plugin={ext.plugin} onDirty={onDirty ?? ignoreDirty} />
        </ExtensionConfigSection>
      )}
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
            href: adminDeploymentExtensionHref(ext.plugin),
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

/** No guard on the page: the form's edits are its own. */
const ignoreDirty = () => {};
