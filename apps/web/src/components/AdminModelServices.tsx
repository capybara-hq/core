"use client";

import { type ProviderRow, versionLabel } from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useState } from "react";
import { useRouter } from "../i18n/navigation";
import { type AdminExtension, enableExtension } from "../lib/admin-extensions";
import { issueLines } from "../lib/api";
import {
  displayNameOf,
  entryDeprecated,
  groupMarketplaceEntries,
  importMarketplaceEntry,
  importPageHref,
  type MarketplaceEntry,
} from "../lib/catalog";
import { extensionLabel, labelLocale } from "../lib/extension-label";
import { type AdminProvider, isModelService } from "../lib/models";
import {
  adminExtensionsQuery,
  extensionChangeKeys,
  marketplaceEntriesQuery,
  stagedImportQuery,
} from "../lib/query/admin";
import { retryOnMountOf } from "../lib/query/client";
import { keys } from "../lib/query/keys";
import { useAppMutation } from "../lib/query/mutation";
import { useErrorMessage } from "../lib/use-error-message";
import { FormError } from "./form-error";
import { ModelServiceSheet } from "./ModelServiceSheet";
import { useModelServiceStatus } from "./model-service-status";

/** A marketplace entry that brings a model provider (its declared `provides:model-provider@N`). */
const providesModels = (e: MarketplaceEntry): boolean =>
  e.permissions?.keys.some((k) => k.startsWith("provides:model-provider@")) ?? false;

/**
 * The model services that do not serve yet, as provider rows after the registered providers in
 * the one model services list (provider list design 2026-12-10, decision 2): installed services that are
 * not registered (enable when the super admin disabled the extension, configure) and compatible
 * marketplace candidates (not installed, install). It also holds the config Sheet a row's configure action opens and the
 * notice of a failed enable or install.
 */
export function useAdminModelServices({
  extensions,
  providers,
  drainSeconds,
  orgId,
  registered,
}: {
  /** The deployment's extensions (`adminExtensionsQuery`). */
  extensions: AdminExtension[];
  providers: AdminProvider[];
  drainSeconds: number;
  /** The super admin's current org, whose cached lists a config save changes. */
  orgId: string | null;
  /** The registered providers (drawn by the provider section itself). */
  registered: ReadonlySet<string>;
}): {
  rows: ProviderRow[];
  configure(name: string): void;
  notice: ReactNode;
  sheet: ReactNode;
} {
  const t = useTranslations("models.admin");
  const providerStatus = useModelServiceStatus();
  const ts = useTranslations("admin.extensions.status");
  const locale = useLocale();
  const lang = labelLocale(locale);
  const router = useRouter();
  const errorMessage = useErrorMessage();
  const qc = useQueryClient();
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState<string>();
  const [notice, setNotice] = useState<{ message: string; extra: string[] }>();
  const providersByPlugin = new Map(providers.map((provider) => [provider.plugin, provider]));
  const services = extensions.filter((plugin) =>
    isModelService(plugin, providersByPlugin.get(plugin.name)),
  );
  const mq = marketplaceEntriesQuery("", "");
  const market = useQuery({ ...mq, retryOnMount: retryOnMountOf(mq.queryKey) });
  const installed = new Set(extensions.map((p) => p.name));
  const candidates = groupMarketplaceEntries(market.data?.items ?? [])
    .map((g) => g.latest)
    .filter(
      (e) =>
        providesModels(e) &&
        e.adopted === null &&
        !installed.has(e.name) &&
        e.compatible &&
        e.importable &&
        !entryDeprecated(e),
    );
  // Stages the entry for review: the answer is the staged import, which the review page reads.
  const stage = useAppMutation({
    fn: (e: MarketplaceEntry) => importMarketplaceEntry(e, e.version),
    invalidates: () => [],
    onSuccess: (p) => qc.setQueryData(stagedImportQuery(p.stagingId).queryKey, p),
  });
  // A deployed service the super admin disabled: the extension page's enable, from its row
  const enable = useAppMutation({
    fn: (name: string) => enableExtension(name),
    invalidates: () => [
      adminExtensionsQuery().queryKey,
      keys.deployment().adminModels(),
      ...extensionChangeKeys(orgId),
    ],
  });
  async function enableService(name: string) {
    setBusy(name);
    setNotice(undefined);
    try {
      await enable.mutateAsync(name);
    } catch (err) {
      setNotice({ message: errorMessage(err), extra: issueLines(err) });
    } finally {
      setBusy(undefined);
    }
  }
  async function install(e: MarketplaceEntry) {
    setBusy(e.name);
    setNotice(undefined);
    try {
      const p = await stage.mutateAsync(e);
      router.push(importPageHref(p.stagingId));
    } catch (err) {
      setNotice({ message: errorMessage(err), extra: issueLines(err) });
    } finally {
      setBusy(undefined);
    }
  }

  const deployed: ProviderRow[] = services
    .filter((service) => !registered.has(service.name))
    .map((p) => {
      const label = extensionLabel(p, lang);
      const provider = providersByPlugin.get(p.name);
      const known =
        p.status === "enabled" && provider !== undefined ? providerStatus(provider) : null;
      const state: ProviderRow["state"] =
        known !== null
          ? {
              label: known.label,
              ...(known.tone === "default" || known.tone === undefined ? {} : { tone: known.tone }),
            }
          : { label: ts(p.status), ...(p.status === "enabled" ? {} : { tone: "warn" }) };
      // disabled on the deployment and not held off by another provider of a single-provider point
      const canEnable = p.desired?.state === "disabled" && p.enableBlocked === undefined;
      return {
        id: `ext:${p.name}`,
        mark: { text: label, image: p.icon ?? provider?.icon ?? null },
        title: label,
        href: `/admin/capabilities/models/${encodeURIComponent(p.name)}`,
        meta: [p.name, versionLabel(p.version)],
        state,
        actions: [
          ...(canEnable
            ? [
                {
                  label: t("setup.enable"),
                  ariaLabel: t("setup.enableLabel", { plugin: label }),
                  loading: busy === p.name,
                  disabled: busy !== undefined,
                  onSelect: () => void enableService(p.name),
                },
              ]
            : []),
          ...(p.configurable
            ? [
                {
                  label: t("setup.configure"),
                  ariaLabel: t("setup.configureLabel", { plugin: label }),
                  onSelect: () => setOpen(p.name),
                },
              ]
            : []),
        ],
      };
    });
  const installable: ProviderRow[] = candidates.map((e) => {
    const label = displayNameOf(e, lang);
    return {
      id: `market:${e.sourceId}/${e.name}`,
      mark: { text: label, image: e.icon ?? null },
      title: label,
      meta: e.version === null ? [e.name] : [e.name, versionLabel(e.version)],
      state: { label: t("setup.notInstalled") },
      actions: [
        {
          label: t("setup.install"),
          ariaLabel: t("setup.installLabel", { plugin: label }),
          loading: busy === e.name,
          disabled: busy !== undefined,
          onSelect: () => void install(e),
        },
      ],
    };
  });
  const current = open === null ? undefined : services.find((p) => p.name === open);
  return {
    rows: [...deployed, ...installable],
    configure: setOpen,
    notice:
      notice === undefined ? null : <FormError message={notice.message} extra={notice.extra} />,
    sheet:
      current === undefined ? null : (
        <ModelServiceSheet
          key={current.name}
          plugin={current}
          drainSeconds={drainSeconds}
          orgId={orgId}
          onClose={() => setOpen(null)}
        />
      ),
  };
}
