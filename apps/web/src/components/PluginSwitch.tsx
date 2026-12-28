"use client";

import {
  Button,
  Dialog,
  ImpactPreview,
  type MenuItem,
  Stack,
  Text,
  useToast,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useState } from "react";
import { ApiClientError, issueLines } from "../lib/api";
import {
  displayNameOf,
  type OrgCatalogItem,
  requestCatalogItem,
  type SwitchPreview,
  setOrgPluginSwitch,
  type UninstallPreview,
} from "../lib/catalog";
import { pluginChangeKeys } from "../lib/query/catalog";
import { retryOnMountOf } from "../lib/query/client";
import { keys } from "../lib/query/keys";
import { useAppMutation } from "../lib/query/mutation";
import { pluginInstallsQuery } from "../lib/query/settings";
import { skillsQuery } from "../lib/query/skills";
import { useErrorMessage } from "../lib/use-error-message";
import { useCatalogErrorLines } from "./CatalogParts";
import { FormError } from "./form-error";
import { useOrgThemeName, useThemeImpactGroup } from "./ThemeImpact";

/** A plugin's state in the org as a label and its tone (spec §9, the workspace 插件 page). */
export type PluginStateLabel = { label: string; tone: "ok" | "warn" | "muted" };

/**
 * How something that is on in the org reads: one vocabulary for plugins, their components and
 * extensions, so the same state reads the same on every page (#1226). `platform` (on, set by the
 * platform) when the platform keeps it on and the org cannot switch it off (a builtin plugin and
 * its extensions, a required extension, a component the platform turned on for every org);
 * `platformDefault` (on by default for all orgs) when the platform turns it on for every org and
 * an org admin may switch it off (scope `all`); else `on`.
 */
export type OnState = "platform" | "platformDefault" | "on";

export function onStateOf(x: { locked: boolean; platformDefault: boolean }): OnState {
  if (x.locked) return "platform";
  if (x.platformDefault) return "platformDefault";
  return "on";
}

/** The label of an {@link OnState} (always tone `ok`). */
export function useOnStateLabel(): (s: OnState) => PluginStateLabel {
  const t = useTranslations("plugins.state");
  return (s) => ({ label: t(s), tone: "ok" });
}

/**
 * The state copy of a plugin from the org's view: a pending request first (已申请，等待处理),
 * then the state; `on` for an `all` or builtin plugin reads 已启用 · 平台统一. An extension the
 * deployment lacks is said instead of off (it cannot be switched on); one that cannot run reads
 * unavailable with the kernel's reason (unavailable · missing deployment config). A plugin never
 * reads needs configuration: an invalid extension config shows on the extensions page.
 */
export function usePluginState(): (item: OrgCatalogItem) => PluginStateLabel {
  const t = useTranslations("plugins.state");
  const tx = useTranslations("extensions");
  const onStateLabel = useOnStateLabel();
  const onLabel = (i: OrgCatalogItem): PluginStateLabel =>
    onStateLabel(onStateOf({ locked: i.builtin, platformDefault: i.scope === "all" }));
  return (i) => {
    if (i.request !== null) return { label: t("requested"), tone: "muted" };
    switch (i.state) {
      case "unavailable":
        // its extension cannot run on the platform: the same reason the 扩展 page shows
        if (i.reason !== undefined && i.reason !== "plugin_disabled") {
          return {
            label: tx("unavailableWith", { reason: tx(`reasons.${i.reason}`) }),
            tone: "warn",
          };
        }
        return { label: t("unavailable"), tone: "muted" };
      case "not_offered":
        return { label: t("not_offered"), tone: "muted" };
      case "needs_config":
        // its extension's config is invalid: configured on the extensions page, which shows
        // needs setup; the plugin itself reads on when installed, else off (spec §5.2.3, §5.6)
        if (i.installed === null) {
          return i.notDeployed
            ? { label: t("notDeployed"), tone: "warn" }
            : { label: t("off"), tone: "muted" };
        }
        return onLabel(i);
      case "on":
        return onLabel(i);
      default:
        if (i.notDeployed) return { label: t("notDeployed"), tone: "warn" };
        return { label: t("off"), tone: "muted" };
    }
  };
}

/**
 * Whether switching a plugin on goes through its review page first (`/plugins/<id>/enable`, spec
 * §5.6): it brings an extension (code that runs in the org) or connector templates (which become
 * connectors, some needing configuration); else it is a direct switch.
 */
export function reviewsFirst(item: OrgCatalogItem): boolean {
  return item.componentCounts.extension > 0 || item.componentCounts.connectorTemplates > 0;
}

/** One action on a plugin: a link, or a call. `danger` (停用) belongs in a row's menu. */
export interface PluginAction {
  id: "enable" | "disable" | "request" | "requestEnable";
  label: string;
  href?: string;
  onSelect?(): void;
  danger?: boolean;
  /** Its call is running: drawn pending (the Button's loading state), not pressable again. */
  loading?: boolean;
  /** An admin's configuration: absent on a touch device (design §6.72). */
  desktopOnly?: boolean;
}

/**
 * A card's actions as ObjectCard wants them: {@link rowActions} with `action` named `primary`.
 */
export function cardActions(actions: readonly Omit<PluginAction, "id">[]) {
  const { action, ...rest } = rowActions(actions);
  return { ...rest, ...(action !== undefined && { primary: action }) };
}

/**
 * A row's actions as ObjectRow wants them: the first safe one as its action, the others (停用
 * last) in its menu. A running action keeps its place: the row action draws its loading state, a
 * running menu item makes the row `busy` (the menu button draws the spinner).
 */
export function rowActions(actions: readonly Omit<PluginAction, "id">[]): {
  action?: {
    label: string;
    href?: string;
    onSelect?(): void;
    loading?: boolean;
    desktopOnly?: boolean;
  };
  menu?: MenuItem[];
  busy?: boolean;
} {
  const safe = actions.find((a) => a.danger !== true);
  // The other actions sit in the menu: more safe ones (撤回 of a pending version), then 停用
  const danger = [
    ...actions.filter((a) => a.danger !== true && a !== safe),
    ...actions.filter((a) => a.danger === true),
  ];
  return {
    ...(safe !== undefined && {
      action: {
        label: safe.label,
        ...(safe.href !== undefined ? { href: safe.href } : {}),
        ...(safe.onSelect !== undefined ? { onSelect: safe.onSelect } : {}),
        ...(safe.loading === true && { loading: true }),
        ...(safe.desktopOnly === true && { desktopOnly: true }),
      },
    }),
    ...(danger.some((a) => a.loading === true) && { busy: true }),
    ...(danger.length > 0 && {
      menu: danger.map((a) => ({
        label: a.label,
        ...(a.danger === true && { danger: true }),
        ...(a.desktopOnly === true && { desktopOnly: true }),
        ...(a.href !== undefined ? { href: a.href } : { onSelect: a.onSelect ?? (() => {}) }),
      })),
    }),
  };
}

/**
 * The actions on the org's plugins (spec §5.1, §9) and the switch-off dialog they open. Org admins:
 * Enable (straight to the switch, or to the input wizard when it asks for input), Finish setup (a
 * plugin whose connector template misses its connector), Disable (previewed: what it takes away and
 * the agents that use it; confirmed with the preview's hash; never on `all` / builtin plugins),
 * Request access (`access`, a plugin not offered to the org). Members: Request enable (`enable`) on an `optional`
 * plugin that is off.
 * Nothing while a request is pending, or on a plugin the platform stopped. Each call invalidates
 * what a plugin change touches; failures land in `error`.
 */
export function usePluginActions({ orgId, admin }: { orgId: string; admin: boolean }): {
  actionsOf(item: OrgCatalogItem): PluginAction[];
  /** The switch-off dialog, to render once on the page. */
  dialog: ReactNode;
  error: { message: string; extra: string[] } | undefined;
  busy: boolean;
} {
  const t = useTranslations("plugins");
  const locale = useLocale();
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const catalogLines = useCatalogErrorLines();
  const [busy, setBusy] = useState(false);
  /** The action whose call is running (drawn pending on its row). */
  const [running, setRunning] = useState<{ itemId: string; id: PluginAction["id"] }>();
  const [error, setError] = useState<{ message: string; extra: string[] }>();
  /** The switch-off preview, with how many of the plugin's skills every agent loses. */
  const [off, setOff] = useState<{
    item: OrgCatalogItem;
    preview: SwitchPreview;
    skills: number;
  } | null>(null);
  /** A plugin without an install whose skills go off: confirmed before the switch. */
  const [skillsOff, setSkillsOff] = useState<{ item: OrgCatalogItem; skills: number } | null>(null);
  const qc = useQueryClient();
  /**
   * How many skills of the plugin every agent loses (builtin ones never go off), read from the
   * library when 停用 is chosen (0 when it cannot be read).
   */
  const skillsOf = async (i: OrgCatalogItem): Promise<number> => {
    try {
      const { skills } = await qc.fetchQuery(skillsQuery(orgId));
      return skills.filter((s) => s.plugin === i.name && s.builtin !== true).length;
    } catch {
      return 0;
    }
  };
  const [notice, setNotice] = useState<string>();
  const sw = useAppMutation({
    fn: (v: { itemId: string; enabled: boolean; confirm?: string }) =>
      setOrgPluginSwitch(
        orgId,
        v.itemId,
        v.enabled
          ? { enabled: true }
          : { enabled: false, ...(v.confirm !== undefined && { confirm: v.confirm }) },
      ),
    invalidates: () => pluginChangeKeys(orgId),
  });
  const ask = useAppMutation({
    fn: (v: { itemId: string; kind: "access" | "enable" }) =>
      requestCatalogItem(orgId, v.itemId, v.kind, ""),
    invalidates: () => [keys.org(orgId).catalog(), keys.org(orgId).catalogItemsAll()],
  });

  const run = async (
    action: { itemId: string; id: PluginAction["id"] },
    op: () => Promise<string | { msg: string; undo(): void } | undefined>,
  ) => {
    if (busy) return;
    setBusy(true);
    setRunning(action);
    setError(undefined);
    try {
      const done = await op();
      if (typeof done === "string") toast.success(done);
      else if (done !== undefined) {
        toast.success(done.msg, { actionLabel: t("toast.undo"), onAction: done.undo });
      }
    } catch (e) {
      setError({ message: errorMessage(e), extra: [...issueLines(e), ...catalogLines(e)] });
    } finally {
      setBusy(false);
      setRunning(undefined);
    }
  };
  const nameOf = (i: OrgCatalogItem) => displayNameOf(i, locale);

  const enable = (i: OrgCatalogItem) =>
    run({ itemId: i.id, id: "enable" }, async () => {
      await sw.mutateAsync({ itemId: i.id, enabled: true });
      // Say what arrived; Undo switches it off again without the skills confirmation (the
      // person has just switched it on)
      const c = i.componentCounts;
      const parts = [
        ...(c.skills > 0 ? [t("toast.part.skills", { n: c.skills })] : []),
        ...(c.agentTemplates > 0 ? [t("toast.part.agentTemplates", { n: c.agentTemplates })] : []),
        ...(c.themes > 0 ? [t("toast.part.themes", { n: c.themes })] : []),
      ];
      const sep = locale === "zh" ? "、" : ", ";
      const msg =
        parts.length === 0
          ? t("toast.enabled", { name: nameOf(i) })
          : t("toast.enabledWith", { name: nameOf(i), what: parts.join(sep) });
      return { msg, undo: () => void disable(i, true) };
    });
  // The first off call answers the preview (or switches off at once when nothing is installed:
  // a plugin whose skills every agent would lose is confirmed here first, skills default-on §10)
  const disable = (i: OrgCatalogItem, confirmed = false) =>
    run({ itemId: i.id, id: "disable" }, async () => {
      const skills = await skillsOf(i);
      if (!confirmed && i.installed === null && skills > 0) {
        setSkillsOff({ item: i, skills });
        return undefined;
      }
      const r = await sw.mutateAsync({ itemId: i.id, enabled: false });
      if ("preview" in r) {
        setNotice(undefined);
        setOff({ item: i, preview: r, skills });
        return undefined;
      }
      return t("toast.disabled", { name: nameOf(i) });
    });
  const confirmOff = async () => {
    if (off === null) return;
    const { item, preview, skills } = off;
    setBusy(true);
    try {
      const r = await sw.mutateAsync({ itemId: item.id, enabled: false, confirm: preview.confirm });
      if ("preview" in r) {
        setOff({ item, preview: r, skills });
        return;
      }
      setOff(null);
      toast.success(t("toast.disabled", { name: nameOf(item) }));
    } catch (e) {
      // What it takes away changed since the preview: show the new one before confirming again
      if (e instanceof ApiClientError && e.code === "plugin.switch_stale") {
        try {
          const again = await sw.mutateAsync({ itemId: item.id, enabled: false });
          if ("preview" in again) {
            setOff({ item, preview: again, skills });
            setNotice(t("switchOff.stale"));
            return;
          }
          setOff(null);
          return;
        } catch (e2) {
          setNotice(errorMessage(e2));
          return;
        }
      }
      setNotice(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const request = (i: OrgCatalogItem, kind: "access" | "enable") =>
    run({ itemId: i.id, id: kind === "access" ? "request" : "requestEnable" }, async () => {
      await ask.mutateAsync({ itemId: i.id, kind });
      return t("toast.requested");
    });

  const actionsOf = (i: OrgCatalogItem): PluginAction[] =>
    baseActions(i).map((a) =>
      running?.itemId === i.id && running.id === a.id ? { ...a, loading: true } : a,
    );
  const baseActions = (i: OrgCatalogItem): PluginAction[] => {
    if (i.request !== null || i.state === "unavailable") return [];
    if (!admin) {
      return i.state === "off" && i.scope === "optional" && !i.builtin
        ? [
            {
              id: "requestEnable",
              label: t("action.requestEnable"),
              onSelect: () => void request(i, "enable"),
            },
          ]
        : [];
    }
    if (i.state === "not_offered") {
      return [
        { id: "request", label: t("action.request"), onSelect: () => void request(i, "access") },
      ];
    }
    // Installed and on, its extension's config waiting (it is configured on extensions): as on
    if (i.state === "off" || (i.state === "needs_config" && i.installed === null)) {
      if (i.notDeployed) return [];
      return [
        reviewsFirst(i)
          ? {
              id: "enable",
              label: t("action.enable"),
              href: `/plugins/${encodeURIComponent(i.id)}/enable`,
            }
          : { id: "enable", label: t("action.enable"), onSelect: () => void enable(i) },
      ];
    }
    // On: Disable unless the platform turned it on
    return [
      ...(i.switchable
        ? [
            {
              id: "disable" as const,
              label: t("action.disable"),
              danger: true,
              onSelect: () => void disable(i),
            },
          ]
        : []),
    ];
  };

  let dialog: ReactNode = null;
  if (off !== null) {
    dialog = (
      <SwitchOffDialog
        orgId={orgId}
        name={nameOf(off.item)}
        preview={off.preview.preview}
        skills={off.skills}
        busy={busy}
        notice={notice}
        onConfirm={() => void confirmOff()}
        onCancel={() => setOff(null)}
      />
    );
  } else if (skillsOff !== null) {
    dialog = (
      <Dialog
        open
        onOpenChange={(o) => {
          if (!o) setSkillsOff(null);
        }}
        title={t("switchOff.title", { name: nameOf(skillsOff.item) })}
        danger
        initialFocus="cancel"
        footer={
          <>
            <Button variant="ghost" onClick={() => setSkillsOff(null)}>
              {t("switchOff.cancel")}
            </Button>
            <Button
              variant="danger-solid"
              onClick={() => {
                const i = skillsOff.item;
                setSkillsOff(null);
                void disable(i, true);
              }}
            >
              {t("switchOff.confirm")}
            </Button>
          </>
        }
      >
        <Text variant="prose">{t("switchOff.skills", { n: skillsOff.skills })}</Text>
      </Dialog>
    );
  }
  return { actionsOf, dialog, error, busy };
}

/**
 * The switch-off confirmation of a plugin, its uninstall (spec §5 rule 8): one sentence that its
 * components go offline and their config is kept, then what switching it off removes (the
 * components it created and nothing else uses), what is disabled with it, what it keeps and why,
 * and the agents that use its components (they lose them). A dependency install (`plugin`) is
 * named by its plugin, from the org's installs (its id until they are read). The Plugins page's
 * only: an extension's own switch stops the extension alone (extension switch spec 2026-12-02).
 */
export function SwitchOffDialog({
  orgId,
  name,
  preview,
  skills = 0,
  busy,
  notice,
  onConfirm,
  onCancel,
}: {
  orgId: string;
  name: string;
  preview: UninstallPreview;
  /** How many of the plugin's skills every agent loses (skills default-on spec §10). */
  skills?: number;
  busy: boolean;
  /** A line above the lists (the preview changed; a failure). */
  notice?: string | undefined;
  onConfirm(): void;
  onCancel(): void;
}) {
  const t = useTranslations("plugins.switchOff");
  const tk = useTranslations("catalog.plugins");
  const locale = useLocale();
  const sep = locale === "zh" ? "、" : ", ";
  const kind = (k: string) => (tk.has(`componentKind.${k}`) ? tk(`componentKind.${k}`) : k);
  const themeGroup = useThemeImpactGroup(preview.themes, useOrgThemeName(orgId));
  const iq = pluginInstallsQuery(orgId);
  const installs = useQuery({ ...iq, retryOnMount: retryOnMountOf(iq.queryKey) }).data?.installs;
  const refOf = (c: { kind: string; ref: string }) =>
    c.kind === "plugin" ? (installs?.find((i) => i.id === c.ref)?.name ?? c.ref) : c.ref;
  // Connectors are kept but switched off with the plugin, not removed: their row stays
  const removed = preview.components.filter((c) => c.created && c.kind !== "connector");
  const disabled = preview.kept.filter((c) => c.reason === "disabled_with_plugin");
  const kept = preview.kept.filter((c) => c.reason !== "disabled_with_plugin");
  // Nothing the switch takes away or changes: the intro alone, no empty groups
  const nothingToLose =
    skills === 0 &&
    removed.length === 0 &&
    disabled.length === 0 &&
    kept.length === 0 &&
    preview.agents.length === 0 &&
    themeGroup === null;
  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o) onCancel();
      }}
      title={t("title", { name })}
      danger
      initialFocus="cancel"
      footer={
        <>
          <Button variant="ghost" onClick={onCancel}>
            {t("cancel")}
          </Button>
          <Button variant="danger-solid" loading={busy} disabled={busy} onClick={onConfirm}>
            {t("confirm")}
          </Button>
        </>
      }
    >
      <Stack gap={16}>
        {notice !== undefined && <FormError message={notice} />}
        <Text variant="prose">{t("intro")}</Text>
        {skills > 0 && (
          <Text variant="prose" tone="warn">
            {t("skills", { n: skills })}
          </Text>
        )}
        {!nothingToLose && (
          <ImpactPreview
            empty=""
            groups={[
              {
                id: "agents",
                title: t("agents"),
                items: preview.agents.map((a) => ({
                  id: a.id,
                  title: a.name,
                  notes: [
                    {
                      text: t("uses", {
                        names: a.uses.map((u) => `${kind(u.kind)} ${refOf(u)}`).join(sep),
                      }),
                      tone: "warn" as const,
                    },
                  ],
                })),
              },
              {
                id: "removed",
                title: t("removed"),
                items: removed.map((c) => ({
                  id: `${c.kind}:${c.ref}`,
                  title: refOf(c),
                  code: kind(c.kind),
                })),
              },
              {
                id: "disabled",
                title: t("disabled"),
                description: t("disabledNote"),
                items: disabled.map((c) => ({
                  id: `${c.kind}:${c.ref}`,
                  title: refOf(c),
                  code: kind(c.kind),
                  notes: [
                    {
                      text: tk.has(`report.reason.${c.reason}`)
                        ? tk(`report.reason.${c.reason}`)
                        : c.reason,
                    },
                  ],
                })),
              },
              {
                id: "kept",
                title: t("kept"),
                items: kept.map((c) => ({
                  id: `${c.kind}:${c.ref}`,
                  title: refOf(c),
                  code: kind(c.kind),
                  notes: [
                    {
                      text: tk.has(`report.reason.${c.reason}`)
                        ? tk(`report.reason.${c.reason}`)
                        : c.reason,
                    },
                  ],
                })),
              },
              ...(themeGroup === null ? [] : [themeGroup]),
            ]}
          />
        )}
      </Stack>
    </Dialog>
  );
}
