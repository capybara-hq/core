"use client";

import { Button, Dialog, Text, useToast } from "@capybara-hq/design";
import { useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useState } from "react";
import { ApiClientError, issueLines } from "../lib/api";
import { extensionLabel, labelLocale } from "../lib/extension-label";
import {
  type OrgExtension,
  type PutOrgExtensionInput,
  putOrgExtension,
  syncDirectory,
} from "../lib/extensions";
import { orgExtensionChangeKeys } from "../lib/query/admin";
import { orgExtensionsQuery } from "../lib/query/channels";
import { keys } from "../lib/query/keys";
import { useAppMutation } from "../lib/query/mutation";
import { useErrorMessage } from "../lib/use-error-message";
import { onStateOf, useOnStateLabel } from "./PluginSwitch";
import type { ToggleProblem } from "./plugins/ExtensionTab";

type Busy = "toggle" | "sync";

/** One org extension and what its page decided about it. */
export interface OrgExtensionRow {
  ext: OrgExtension;
  label: string;
  /** Platform-wide (`all` / builtin): on in every org, the switch is the platform's. */
  platform: boolean;
  /**
   * The switch cannot be used (platform, unavailable or not switchable). Needing config never
   * locks it: an extension is switched on first and configured after, as on the Plugins page (it
   * gets no org-bound call until its effective config is valid, the kernel's `needsConfig`).
   */
  locked: boolean;
  unavailable: boolean;
  /** The deployment form is shown (an admin, an available extension with overridable fields). */
  overrides: boolean;
  /** Needs config: the kernel's `needsConfig` (effective config invalid or a required field missing). */
  needsConfig: boolean;
  problem: ToggleProblem | undefined;
  state: { label: string; tone: "ok" | "warn" | "fail" | "muted" };
  /** 0 needs attention, 1 on, 2 off or unavailable. */
  rank: 0 | 1 | 2;
}

const strings = (raw: unknown[], key: string): string[] => [
  ...new Set(
    raw.flatMap((d) =>
      typeof d === "object" && d !== null && typeof (d as Record<string, unknown>)[key] === "string"
        ? [(d as Record<string, string>)[key] as string]
        : [],
    ),
  ),
];

function extensionRowState(params: {
  ext: OrgExtension;
  canEdit: boolean;
  unavailable: boolean;
  platform: boolean;
  needsConfig: boolean;
  problem: ToggleProblem | undefined;
  t: ReturnType<typeof useTranslations<"extensions">>;
  onStateLabel: ReturnType<typeof useOnStateLabel>;
}): OrgExtensionRow["state"] {
  const { ext, canEdit, unavailable, platform, needsConfig, problem, t, onStateLabel } = params;
  if (unavailable) {
    const label =
      !canEdit || ext.reason === undefined
        ? t("unavailable")
        : t("unavailableWith", { reason: t(`reasons.${ext.reason}`) });
    return { label, tone: "warn" };
  }
  if (problem !== undefined) {
    return { label: t(ext.enabled ? "disableFailed" : "enableFailed"), tone: "fail" };
  }
  if (needsConfig) {
    // an org admin configures it (configure on the row); everyone else waits for one
    return { label: t(canEdit ? "needsConfig" : "needsAdmin"), tone: "warn" };
  }
  if (ext.enabled) {
    // the plugins' words (#1226): a builtin plugin's extension is locked on too
    return onStateLabel(
      onStateOf({
        locked: platform || ext.switchable === false,
        platformDefault: ext.catalogItem?.scope === "all",
      }),
    );
  }
  return { label: t("disabled"), tone: "muted" };
}

function extensionRowRank(
  unavailable: boolean,
  problem: ToggleProblem | undefined,
  needsConfig: boolean,
  enabled: boolean,
): OrgExtensionRow["rank"] {
  if (!unavailable && (problem !== undefined || needsConfig)) return 0;
  if (!unavailable && enabled) return 1;
  return 2;
}

/**
 * What an org admin does with the org's extensions, shared by every place that shows them (the
 * Plugins surface's lists and extension page, Model services on `/capabilities/models`): each
 * extension's row state (unavailable with the kernel's reason, a refused switch, Needs config, on /
 * platform / off), the switch, the directory sync, and why a switch was refused (`onOpen` tells the
 * page, which shows {@link OrgExtensionRow.problem}). The switch
 * starts or stops the extension only, never its plugin (extension switch spec 2026-12-02): switching
 * off asks first in {@link OrgExtensionActions.switchOffDialog} (one confirmation, no preview: the
 * plugin stays installed and its config is kept), switching on does not. A change also invalidates
 * what an extension brings to the org (its readiness, UI, models, purposes, the catalog's view); the
 * cached list takes the answered extension.
 */
export function useOrgExtensionActions({
  orgId,
  canEdit,
  extensions,
  onOpen,
}: {
  orgId: string;
  canEdit: boolean;
  extensions: readonly OrgExtension[];
  /** A switch of this extension was refused (its row's `problem` says why). */
  onOpen(plugin: string): void;
}) {
  const t = useTranslations("extensions");
  const onStateLabel = useOnStateLabel();
  const lang = labelLocale(useLocale());
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const qc = useQueryClient();
  // Per extension: what is in flight and why a switch was refused.
  const [busy, setBusy] = useState<Record<string, Busy>>({});
  const [problems, setProblems] = useState<Record<string, ToggleProblem>>({});
  // The switch-off waiting for its confirmation
  const [off, setOff] = useState<{ plugin: string; label: string; force: boolean } | null>(null);

  const setOne = <V,>(
    set: (f: (m: Record<string, V>) => Record<string, V>) => void,
    plugin: string,
    v: V | undefined,
  ) =>
    set((m) => {
      const { [plugin]: _, ...rest } = m;
      return v === undefined ? rest : { ...rest, [plugin]: v };
    });

  // The answer is the extension as it is now: it replaces that one in the cached list.
  const onSaved = (next: OrgExtension) =>
    qc.setQueryData<{ extensions: OrgExtension[] }>(orgExtensionsQuery(orgId).queryKey, (d) =>
      d === undefined
        ? d
        : { ...d, extensions: d.extensions.map((p) => (p.plugin === next.plugin ? next : p)) },
    );
  const put = useAppMutation({
    fn: (v: { plugin: string; input: PutOrgExtensionInput }) =>
      putOrgExtension(orgId, v.plugin, v.input),
    // (the catalog's view shows the plugin's state, which follows its extension's; the
    // components and their capability projections follow the extension too)
    invalidates: () => [
      ...orgExtensionChangeKeys(orgId),
      keys.org(orgId).catalog(),
      keys.org(orgId).catalogItemsAll(),
      keys.org(orgId).componentsAll(),
    ],
    onSuccess: (r) => onSaved(r.extension),
  });
  const startSync = useAppMutation({
    fn: (plugin: string) => syncDirectory(orgId, plugin),
    // the 202 means a run is queued: the state is read again (and polled while it runs)
    invalidates: (plugin) => [keys.org(orgId).directoryState(plugin)],
  });

  const rows: OrgExtensionRow[] = extensions.map((ext) => {
    const label = extensionLabel({ name: ext.plugin, displayName: ext.displayName }, lang);
    const unavailable = ext.available === false;
    const platform = ext.required === true;
    const overrides =
      canEdit && !unavailable && ext.overrideState !== undefined && ext.overrideState !== "none";
    // The kernel decides (spec A §6)
    const needsConfig = !unavailable && ext.needsConfig;
    const problem = problems[ext.plugin];
    const state = extensionRowState({
      ext,
      canEdit,
      unavailable,
      platform,
      needsConfig,
      problem,
      t,
      onStateLabel,
    });
    const rank = extensionRowRank(unavailable, problem, needsConfig, ext.enabled);
    return {
      ext,
      label,
      platform,
      locked: platform || ext.switchable === false || unavailable,
      unavailable,
      overrides,
      needsConfig,
      problem,
      state,
      rank,
    };
  });

  /** Switching on writes at once; switching off asks first ({@link switchOffDialog}). */
  function request(row: OrgExtensionRow, enabled: boolean, force = false) {
    if (enabled) return toggle(row, true);
    setOff({ plugin: row.ext.plugin, label: row.label, force });
    return Promise.resolve();
  }

  async function toggle(row: OrgExtensionRow, enabled: boolean, force = false) {
    const plugin = row.ext.plugin;
    setOne<Busy>(setBusy, plugin, "toggle");
    setOne<ToggleProblem>(setProblems, plugin, undefined);
    const input: PutOrgExtensionInput = { enabled, ...(force ? { force } : {}) };
    try {
      await put.mutateAsync({ plugin, input });
      toast.success(t(enabled ? "enabledToast" : "disabledToast", { plugin: row.label }));
    } catch (e) {
      refused(row, e);
    } finally {
      setOff(null);
      setOne<Busy>(setBusy, plugin, undefined);
    }
  }

  /** Why a switch was refused, shown under the extension's switch. */
  function refused(row: OrgExtensionRow, e: unknown) {
    const plugin = row.ext.plugin;
    onOpen(plugin);
    let problem: ToggleProblem;
    if (e instanceof ApiClientError && e.code === "extension.dependency_missing")
      problem = {
        kind: "dependency_missing",
        extensionPoints: strings(e.rawDetails, "extensionPoint"),
      };
    else if (e instanceof ApiClientError && e.code === "extension.has_dependents")
      problem = { kind: "has_dependents", extensions: strings(e.rawDetails, "plugin") };
    else
      problem = {
        kind: "other",
        message: errorMessage(e),
        extra: issueLines(e),
        // Refused by its plugin (stopped by the platform, not offered to this org, not installed
        // here): the plugin's Overview requests or enables it
        catalog:
          e instanceof ApiClientError &&
          (e.code === "plugin.disabled" ||
            e.code === "catalog.approval_required" ||
            e.code === "extension.plugin_not_installed"),
      };
    setOne(setProblems, plugin, problem);
  }

  /** Starts a directory sync; true once the kernel queued it (202). */
  async function sync(row: OrgExtensionRow): Promise<boolean> {
    const plugin = row.ext.plugin;
    setOne<Busy>(setBusy, plugin, "sync");
    try {
      await startSync.mutateAsync(plugin);
      toast.success(t("syncStarted"));
      return true;
    } catch (e) {
      toast.error(errorMessage(e));
      return false;
    } finally {
      setOne<Busy>(setBusy, plugin, undefined);
    }
  }

  /** What the actions decide for `row` besides its state: in flight, force-disable, sync. */
  const rowProps = (row: OrgExtensionRow) => ({
    busy: busy[row.ext.plugin],
    onForceDisable: () => void request(row, false, true),
    onSync: () => sync(row),
  });

  const switchOffDialog: ReactNode =
    off === null ? null : (
      <ExtensionSwitchOffDialog
        name={off.label}
        busy={busy[off.plugin] === "toggle"}
        onConfirm={() => {
          const row = rows.find((r) => r.ext.plugin === off.plugin);
          if (row !== undefined) void toggle(row, false, off.force);
        }}
        onCancel={() => setOff(null)}
      />
    );

  return {
    rows,
    /** What is in flight per extension. */
    busy,
    /** Switches on at once; switching off opens {@link switchOffDialog} first. */
    toggle: (row: OrgExtensionRow, enabled: boolean) => request(row, enabled),
    rowProps,
    switchOffDialog,
  };
}

export type OrgExtensionActions = ReturnType<typeof useOrgExtensionActions>;

/**
 * The confirmation of switching one extension off (extension switch spec 2026-12-02 §3.4, org
 * usability spec copy table): the org loses what it provides, while its plugin stays installed and
 * its settings are kept. No preview: nothing is removed. Shared by the extension page and Models.
 */
function ExtensionSwitchOffDialog({
  name,
  busy,
  onConfirm,
  onCancel,
}: {
  name: string;
  busy: boolean;
  onConfirm(): void;
  onCancel(): void;
}) {
  const t = useTranslations("extensions.switchOff");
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
      <Text variant="prose">{t("body")}</Text>
    </Dialog>
  );
}
