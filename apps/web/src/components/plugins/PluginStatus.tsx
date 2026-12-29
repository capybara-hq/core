"use client";

import { Stack, Switch, Text, TextLink } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import type { AdminExtension } from "../../lib/admin-extensions";
import type { CatalogItem, OrgCatalogItem } from "../../lib/catalog";
import type { OrgExtension } from "../../lib/extensions";
import { adminExtensionHref, canonicalItemOf, extensionHref } from "../../lib/plugin-surface";
import { usePluginState } from "../PluginSwitch";
import { pluginState } from "../PluginsHead";

/**
 * A plugin's status on the Plugins surface (the list's Status column and the Overview's status
 * fact): what needs the org admin first (a failed setup, an extension that needs configuration or
 * was turned off while the plugin is on), each linking to where it is fixed, then built in and
 * locked, enabled, setting up, a pending request or the state the kernel reports.
 */
export interface PluginStatus {
  label: string;
  tone: "ok" | "warn" | "fail" | "muted";
  /** Where the next step is (the plugin page, or its extension's page). */
  href?: string;
  /** Built in: a disabled switch is drawn beside the label. */
  locked?: boolean;
  /** The label already reports a pending installation. */
  settingUp?: boolean;
  /** The checked bundle switch already communicates this plain enabled state. */
  enabled?: true;
  /** 0 needs attention, 1 on, 2 off or waiting: the list puts attention rows first. */
  rank: 0 | 1 | 2;
}

export function usePluginStatus(): (
  item: OrgCatalogItem,
  extension?: OrgExtension,
) => PluginStatus {
  const t = useTranslations("plugins.status");
  const stateOf = usePluginState();
  return (item, extension) => {
    const detail = `/plugins/${encodeURIComponent(item.id)}`;
    // Only the plugin's own extension (its one canonical source) speaks for the plugin
    const ext =
      extension !== undefined && canonicalItemOf(extension) === item.id ? extension : undefined;
    const tab = ext === undefined ? detail : extensionHref(ext);
    const needsConfig =
      ext?.needsConfig === true || (item.state === "needs_config" && item.installed !== null);
    if (item.setup === "install_failed")
      return { label: t("setupFailed"), tone: "fail", href: detail, rank: 0 };
    if (item.builtin) {
      if (needsConfig) return { label: t("needsConfig"), tone: "warn", href: tab, rank: 0 };
      return { label: t("locked"), tone: "muted", locked: true, rank: 1 };
    }
    if (item.request !== null) {
      const s = stateOf(item);
      return { label: s.label, tone: s.tone, rank: 2 };
    }
    const on = item.state === "on" || (item.state === "needs_config" && item.installed !== null);
    if (on) {
      if (ext !== undefined && !ext.enabled)
        return { label: t("extensionOff"), tone: "warn", href: tab, rank: 0 };
      if (needsConfig) return { label: t("needsConfig"), tone: "warn", href: tab, rank: 0 };
      if (item.setup === "pending")
        return { label: t("settingUp"), tone: "muted", rank: 1, settingUp: true };
      return { label: t("enabled"), tone: "ok", rank: 1, enabled: true };
    }
    const s = stateOf(item);
    return { label: s.label, tone: s.tone, rank: 2 };
  };
}

/** The deployment states of an extension that wait on the super admin (not a passing one). */
const ATTENTION = new Set([
  "pending_approval",
  "pending_config",
  "failed",
  "dependency",
  "conflict",
]);

/**
 * A plugin's status on the super admin's Plugins list: what needs the super admin first (permissions
 * to confirm, its extension waiting for approval or configuration, failed, missing a dependency or
 * in conflict), each linking to where it is fixed (the Pending tab, the extension page), then its
 * extension turned off on the deployment, built in and locked, off, an update available, or running.
 */
export function usePlatformPluginStatus(): (
  item: CatalogItem,
  extension?: AdminExtension,
) => PluginStatus {
  const t = useTranslations("catalog.admin");
  const tp = useTranslations("plugins.status");
  const tx = useTranslations("admin.extensions.status");
  return (item, extension) => {
    const detail = `/admin/plugins/${encodeURIComponent(item.id)}`;
    const ext = extension?.canonicalItemId === item.id ? extension : undefined;
    const tab = ext === undefined ? detail : adminExtensionHref(ext);
    if (item.pending)
      return { label: t("state.pending"), tone: "warn", href: "/admin/plugins/pending", rank: 0 };
    if (ext !== undefined && ATTENTION.has(ext.status))
      return {
        label: tx(ext.status),
        tone: ext.status === "failed" || ext.status === "dependency" ? "fail" : "warn",
        href: tab,
        rank: 0,
      };
    // turned off on the deployment wins over built in: a built-in extension that is not required
    // can be turned off, and the row must not read "locked on"
    if (ext !== undefined && ext.desired?.state === "disabled")
      return { label: tp("extensionOff"), tone: "muted", href: tab, rank: 2 };
    if (item.builtin) return { label: tp("locked"), tone: "muted", locked: true, rank: 1 };
    if (item.disabled) return { label: t("state.disabled"), tone: "muted", rank: 2 };
    const s = pluginState(item, t);
    return { label: s.label, tone: s.tone, rank: 1 };
  };
}

/** A status as a cell or fact: the locked switch, a link to the next step, or the label. */
export function PluginStatusText({ status, name }: { status: PluginStatus; name: string }) {
  const t = useTranslations("plugins.status");
  if (status.locked === true) {
    return (
      <Stack direction="row" gap={8} align="center">
        <Switch label={t("lockedLabel", { name })} checked disabled onChange={() => {}} />
        <Text variant="small" tone="muted">
          {status.label}
        </Text>
      </Stack>
    );
  }
  if (status.href !== undefined) {
    let iconProps: { icon?: "circle-x" | "circle-alert" } = {};
    if (status.tone === "fail") iconProps = { icon: "circle-x" };
    else if (status.tone === "warn") iconProps = { icon: "circle-alert" };
    return (
      <Text tone={status.tone} {...iconProps}>
        <TextLink href={status.href}>{status.label}</TextLink>
      </Text>
    );
  }
  return <Text tone={status.tone}>{status.label}</Text>;
}
