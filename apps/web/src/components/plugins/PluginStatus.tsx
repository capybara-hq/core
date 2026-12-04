"use client";

import { Stack, Switch, Text, TextLink } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import type { OrgCatalogItem } from "../../lib/catalog";
import type { OrgExtension } from "../../lib/extensions";
import { canonicalItemOf, EXTENSION_TAB } from "../../lib/plugin-surface";
import { usePluginState } from "../PluginSwitch";

/**
 * A plugin's status on the Plugins surface (the list's Status column and the Overview's status
 * fact): what needs the org admin first (a failed setup, an extension that needs configuration or
 * was turned off while the plugin is on), each linking to where it is fixed, then built in and
 * locked, enabled, setting up, a pending request or the state the kernel reports.
 */
export interface PluginStatus {
  label: string;
  tone: "ok" | "warn" | "fail" | "muted";
  /** Where the next step is (the detail, or its Extension tab). */
  href?: string;
  /** Built in: a disabled switch is drawn beside the label. */
  locked?: boolean;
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
    const tab = ext === undefined ? detail : `${detail}?tab=${EXTENSION_TAB}`;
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
      if (item.setup === "pending") return { label: t("settingUp"), tone: "muted", rank: 1 };
      return { label: t("enabled"), tone: "ok", rank: 1 };
    }
    const s = stateOf(item);
    return { label: s.label, tone: s.tone, rank: 2 };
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
    return (
      <Text
        tone={status.tone}
        {...(status.tone === "fail"
          ? { icon: "circle-x" as const }
          : status.tone === "warn"
            ? { icon: "circle-alert" as const }
            : {})}
      >
        <TextLink href={status.href}>{status.label}</TextLink>
      </Text>
    );
  }
  return <Text tone={status.tone}>{status.label}</Text>;
}
