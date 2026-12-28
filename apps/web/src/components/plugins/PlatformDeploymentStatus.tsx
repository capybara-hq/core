"use client";

import {
  Button,
  Callout,
  Dialog,
  KeyValue,
  Stack,
  Text,
  TextLink,
  useToast,
  versionLabel,
} from "@capybara-hq/design";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import {
  type AdminExtension,
  disableExtension,
  enableExtension,
  replicaSummary,
  SINGLE_PROVIDER_CODES,
  type SingleProviderBlock,
  singleProviderBlockOf,
} from "../../lib/admin-extensions";
import { ApiClientError } from "../../lib/api";
import { type CatalogItemDetail, displayNameOf } from "../../lib/catalog";
import { capabilityOfPoint } from "../../lib/extension-capabilities";
import { extensionLabel, labelLocale } from "../../lib/extension-label";
import { adminExtensionHref } from "../../lib/plugin-surface";
import { extensionChangeKeys } from "../../lib/query/admin";
import { keys } from "../../lib/query/keys";
import { useAppMutation } from "../../lib/query/mutation";
import { useErrorMessage } from "../../lib/use-error-message";
import type { useAdminExtensionLive } from "../AdminExtensionPanels";
import { ExtensionStatusMark } from "../AdminExtensionParts";
import { useCapabilityLabel } from "../ExtensionTabs";
import { FormError } from "../form-error";
import { DbLoginNotice, dbLoginNotReady } from "./ExtensionDbLogin";
import { ExtensionStatusSection, type StatusLine } from "./ExtensionTab";
import type { RealmMode } from "./PackagePermissions";
import { Replicas } from "./PlatformExtensionDetails";
import { newerPackageVersion, packageHref, runsOnPlatform } from "./platform-extension-helpers";

/** How the server runs the extension, in words (spec §3: run mode). */
function useRunModeText(): (mode: RealmMode) => string {
  const t = useTranslations("extensionPage.runModeValue");
  const tm = useTranslations("packagePermissions.realms.mode");
  return (mode) => {
    if (mode === "isolated") return t("isolated");
    if (mode === "full-access") return t("fullAccess");
    return tm(mode);
  };
}

function buildStatusLines({
  extension: p,
  installed,
  on,
  lang,
  capabilityLabel,
  t,
  tt,
}: {
  extension: AdminExtension;
  installed: boolean;
  on: boolean;
  lang: ReturnType<typeof labelLocale>;
  capabilityLabel: ReturnType<typeof useCapabilityLabel>;
  t: ReturnType<typeof useTranslations<"admin.extensions">>;
  tt: ReturnType<typeof useTranslations<"admin.extensions.tab">>;
}): StatusLine[] {
  const lines: StatusLine[] = [];
  if (p.error !== undefined) {
    lines.push({ text: t("detail.packageError", { error: p.error }), tone: "fail" });
  }
  // Only a required extension is locked (the kernel refuses to disable only those); a built-in one
  // that is not required says "Built in" among its facts and switches like any install
  if (p.required) lines.push({ text: tt("locked.required") });
  if (p.source === "config") lines.push({ text: tt("locked.config") });
  if (p.status === "conflict" && p.conflict !== undefined && p.conflict.providers.length > 0) {
    lines.push({
      text: t(p.conflict.unprovided === true ? "detail.noProviderLine" : "detail.conflictLine", {
        point: capabilityLabel(capabilityOfPoint(p.conflict.extensionPoint)),
        others: p.conflict.providers
          .map((o) => extensionLabel(o, lang))
          .join(t("detail.conflictJoin")),
        name: extensionLabel(p, lang),
      }),
      tone: "warn",
    });
  }
  // The header's uninstall item waits for the switch: said here too, since the More menu does not
  // draw a menu of disabled items only
  if (installed && on && p.removable && !p.required) {
    lines.push({ text: t("detail.uninstallNeedsDisable") });
  }
  return lines;
}

/**
 * The deployment state: the switch (the desired state) with its confirmation, the lines that
 * explain a locked, waiting, blocked or failed state, the run facts (state, replicas, version,
 * how it runs, its package and a newer package version) and the caption that the version follows
 * the package. The page-level actions are the header's (`usePlatformExtensionActions`).
 */
export function DeploymentStatus({
  extension: p,
  label,
  drainSeconds,
  moving,
  orgsNeedingConfig,
  capabilities,
  runMode,
  pkg,
  orgId,
  onChanged,
  onRefresh,
}: {
  extension: AdminExtension;
  label: string;
  drainSeconds: number;
  moving: boolean;
  orgsNeedingConfig: number | undefined;
  capabilities: string[];
  /** How the server runs it (from the permission inventory); null while unknown. */
  runMode: RealmMode | null;
  pkg: CatalogItemDetail["item"] | undefined;
} & ReturnType<typeof useAdminExtensionLive>["changed"]) {
  const t = useTranslations("admin.extensions");
  const tt = useTranslations("admin.extensions.tab");
  const te = useTranslations("extensionPage");
  const locale = useLocale();
  const lang = labelLocale(locale);
  const capabilityLabel = useCapabilityLabel();
  const runModeText = useRunModeText();
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const installed = p.source === "install";
  const [confirm, setConfirm] = useState<"disable" | null>(null);
  /** An enable the kernel refused for a single-provider point (before the list caught up). */
  const [refused, setRefused] = useState<SingleProviderBlock>();
  const desiredState = p.desired?.state;
  const on = runsOnPlatform(p);
  // A single-provider point another enabled extension provides: the switch stays off and the
  // line says which one to disable first, linking to it
  const blocked = desiredState === "disabled" ? (p.enableBlocked ?? refused) : undefined;
  // The platform cannot switch it: declared in the startup config, or required by the deployment
  const locked = !installed || (p.required && on);
  const lifecycle = useAppMutation({
    fn: (op: "enable" | "disable") =>
      op === "enable" ? enableExtension(p.name) : disableExtension(p.name),
    // The plugins list's status and the model services follow the extension's state
    invalidates: () => [
      keys.deployment().catalog(),
      keys.deployment().adminModels(),
      ...extensionChangeKeys(orgId),
    ],
    onSuccess: onChanged,
  });
  const run = async (op: "enable" | "disable") => {
    setBusy(true);
    setError(undefined);
    try {
      await lifecycle.mutateAsync(op);
      toast.success(t(`detail.done.${op}`));
      setRefused(undefined);
      setConfirm(null);
    } catch (e) {
      const block =
        e instanceof ApiClientError && SINGLE_PROVIDER_CODES.includes(e.code)
          ? singleProviderBlockOf(e.rawDetails)
          : undefined;
      if (block !== undefined) setRefused(block);
      else setError(errorMessage(e));
      setConfirm(null);
    } finally {
      setBusy(false);
    }
  };
  const replicas = replicaSummary(p);
  const replicaStatus =
    replicas.total === 0
      ? t("replicas.none")
      : tt("replicasHealthy", { ok: replicas.inSync, n: replicas.total });
  const newer = pkg === undefined ? null : newerPackageVersion(pkg);
  const lines = buildStatusLines({ extension: p, installed, on, lang, capabilityLabel, t, tt });
  return (
    <>
      <ExtensionStatusSection
        title={tt("status.title")}
        description={
          capabilities.length > 0
            ? tt("status.description", { capabilities: capabilities.join(" · ") })
            : tt("status.descriptionNone")
        }
        switchLabel={tt("status.switchLabel", { name: label })}
        checked={on}
        disabled={busy || locked || (!on && blocked !== undefined)}
        onChange={(next) => {
          if (next) void run("enable");
          else setConfirm("disable");
        }}
        lines={lines}
        problem={
          <>
            {dbLoginNotReady(p) && <DbLoginNotice name={p.name} login={p.dbLogin ?? null} />}
            {error !== undefined && <FormError message={error} />}
            {blocked !== undefined && (
              <Callout
                tone="warn"
                action={{
                  label: t("detail.openOther", { name: extensionLabel(blocked.enabled, lang) }),
                  href: adminExtensionHref({ name: blocked.enabled.name }),
                }}
              >
                {t(
                  blocked.required === true
                    ? "detail.enableBlockedRequired"
                    : "detail.enableBlocked",
                  {
                    point: capabilityLabel(capabilityOfPoint(blocked.extensionPoint)),
                    other: extensionLabel(blocked.enabled, lang),
                    name: extensionLabel(p, lang),
                  },
                )}
              </Callout>
            )}
          </>
        }
      >
        <KeyValue
          wrap
          keyWidth={locale === "zh" ? "8ch" : "16ch"}
          rows={[
            {
              k: tt("stateKey"),
              v: <ExtensionStatusMark status={p.status} orgsNeedingConfig={orgsNeedingConfig} />,
            },
            { k: tt("details.replicas"), v: replicaStatus },
            { k: tt("version"), v: versionLabel(p.version), mono: true },
            ...(runMode !== null ? [{ k: te("runMode"), v: runModeText(runMode) }] : []),
            ...(pkg !== undefined
              ? [
                  {
                    k: te("package"),
                    v: (
                      <Stack gap={4}>
                        <Text>
                          <TextLink href={packageHref(pkg.id)}>
                            {displayNameOf(pkg, locale)}
                          </TextLink>
                        </Text>
                        {newer !== null && (
                          <Text variant="small" tone="muted">
                            {te("newerVersion", { version: versionLabel(newer) })}
                            <TextLink href={packageHref(pkg.id, "versions")}>
                              {te("newerVersionLink")}
                            </TextLink>
                          </Text>
                        )}
                      </Stack>
                    ),
                  },
                ]
              : []),
          ]}
        />
        <Replicas extension={p} />
        {moving && (
          <Stack direction="row" gap={8} align="center">
            <Text variant="prose" tone="muted">
              {t("detail.converging")}
            </Text>
            <Button density="dense" onClick={onRefresh}>
              {t("detail.refresh")}
            </Button>
          </Stack>
        )}
        {/* The version is the package's: upgrade and rollback live there (spec §2) */}
        {pkg !== undefined && (
          <Text variant="small" tone="muted">
            {te("followsPackage")}
          </Text>
        )}
      </ExtensionStatusSection>
      <Dialog
        open={confirm === "disable"}
        onOpenChange={(open) => {
          if (!open) setConfirm(null);
        }}
        title={t("detail.disableConfirm.title", { name: label })}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirm(null)}>
              {t("wizard.cancel")}
            </Button>
            <Button variant="danger" loading={busy} onClick={() => void run("disable")}>
              {t("detail.disableConfirm.confirm")}
            </Button>
          </>
        }
      >
        <Stack gap={8}>
          <Text variant="prose">{t("detail.disableConfirm.hint")}</Text>
          <Text variant="prose" tone="warn">
            {t("detail.drainHint", { seconds: drainSeconds })}
          </Text>
        </Stack>
      </Dialog>
    </>
  );
}
