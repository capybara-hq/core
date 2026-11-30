"use client";

import {
  Button,
  FormSection,
  ItemList,
  type ItemListRow,
  LinkButton,
  Stack,
  Text,
  versionLabel,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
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

/** A marketplace entry that brings a model provider (its declared `provides:model-provider@N`). */
const providesModels = (e: MarketplaceEntry): boolean =>
  e.permissions?.keys.some((k) => k.startsWith("provides:model-provider@")) ?? false;

/** Installed model services and compatible marketplace candidates share one list. */
export function AdminModelServices({
  extensions,
  providers,
  drainSeconds,
  orgId,
}: {
  /** The deployment's extensions (`adminExtensionsQuery`). */
  extensions: AdminExtension[];
  providers: AdminProvider[];
  drainSeconds: number;
  /** The super admin's current org, whose cached lists a config save changes. */
  orgId: string | null;
}) {
  const t = useTranslations("models.admin");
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

  const deployed: ItemListRow[] = services.map((p) => {
    const label = extensionLabel(p, lang);
    const provider = providersByPlugin.get(p.name);
    let status: ItemListRow["status"] = {
      label: ts(p.status),
      ...(p.status !== "enabled" && p.status !== "disabled" ? { tone: "accent" } : {}),
    };
    if (p.status === "enabled" && provider !== undefined) {
      switch (provider.status) {
        case "ok":
          status = { label: t("setup.modelCount", { count: provider.models.length }) };
          break;
        case "org_configured":
          status = { label: t("setup.orgConfigured") };
          break;
        case "error":
          status = { label: t("setup.connectionFailed"), tone: "fail" };
          break;
      }
    }
    // disabled on the deployment and not held off by another provider of a single-provider point
    const canEnable = p.desired?.state === "disabled" && p.enableBlocked === undefined;
    return {
      id: `ext:${p.name}`,
      mark: { text: label, image: p.icon ?? provider?.icon ?? null },
      title: label,
      href: `/admin/models/${encodeURIComponent(p.name)}`,
      meta: `${p.name} · ${versionLabel(p.version)}`,
      status,
      ...(p.configurable || canEnable
        ? {
            actions: (
              <>
                {canEnable && (
                  <Button
                    density="dense"
                    variant="secondary"
                    loading={busy === p.name}
                    disabled={busy !== undefined}
                    aria-label={t("setup.enableLabel", { plugin: label })}
                    onClick={() => void enableService(p.name)}
                  >
                    {t("setup.enable")}
                  </Button>
                )}
                {p.configurable && (
                  <Button
                    density="dense"
                    aria-label={t("setup.configureLabel", { plugin: label })}
                    onClick={() => setOpen(p.name)}
                  >
                    {t("setup.configure")}
                  </Button>
                )}
              </>
            ),
          }
        : {}),
    };
  });
  const installable: ItemListRow[] = candidates.map((e) => {
    const label = displayNameOf(e, lang);
    return {
      id: `market:${e.sourceId}/${e.name}`,
      mark: { text: label, image: e.icon ?? null },
      title: label,
      meta: e.version === null ? e.name : `${e.name} · ${versionLabel(e.version)}`,
      status: { label: t("setup.notInstalled") },
      actions: (
        <Button
          density="dense"
          variant="secondary"
          loading={busy === e.name}
          disabled={busy !== undefined}
          aria-label={t("setup.installLabel", { plugin: label })}
          onClick={() => void install(e)}
        >
          {t("setup.install")}
        </Button>
      ),
    };
  });
  const current = open === null ? undefined : services.find((p) => p.name === open);
  return (
    <Stack gap={16}>
      {notice !== undefined && <FormError message={notice.message} extra={notice.extra} />}
      <FormSection
        id="services"
        layout="stacked"
        title={t("setup.title")}
        description={t("setup.description")}
        flush
      >
        <ItemList
          label={t("setup.title")}
          inset="flush"
          rows={[...deployed, ...installable]}
          empty={{
            text: t("noProviders"),
            action: (
              <LinkButton href="/admin/plugins/market" variant="primary">
                {t("toMarket")}
              </LinkButton>
            ),
          }}
        />
      </FormSection>
      {deployed.length + installable.length > 0 && (
        <Stack direction="row" gap={12} align="center" wrap>
          <Text variant="prose" tone="muted">
            {t("setup.marketPointer")}
          </Text>
          <LinkButton href="/admin/plugins/market" density="dense">
            {t("toMarket")}
          </LinkButton>
        </Stack>
      )}
      {current !== undefined && (
        <ModelServiceSheet
          key={current.name}
          plugin={current}
          drainSeconds={drainSeconds}
          orgId={orgId}
          onClose={() => setOpen(null)}
        />
      )}
    </Stack>
  );
}
