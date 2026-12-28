"use client";

import { DangerConfirm, type HeaderAction, useToast } from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { type ReactNode, useState } from "react";
import { useRouter, useSearchParams } from "../../i18n/navigation";
import {
  type AdminExtension,
  clearExtensionConfig,
  uninstallExtension,
} from "../../lib/admin-extensions";
import { extensionChangeKeys, extensionConfigQuery } from "../../lib/query/admin";
import { retryOnMountOf } from "../../lib/query/client";
import { keys } from "../../lib/query/keys";
import { useAppMutation } from "../../lib/query/mutation";
import { DELETE_DATA_PARAM, DeleteDataConfirm } from "./ExtensionDbLogin";
import { runsOnPlatform } from "./platform-extension-helpers";

/**
 * The header's More menu of an extension page (decision 3) and the confirmations it opens: Clear
 * config (only with stored deployment config: every field, not one section's), Uninstall extension
 * (an install the platform may remove; disabled with its reason while the extension runs) and
 * "Uninstall and delete data" (typed by the name; the Platform handoff link `?deleteData=1` opens
 * it, opening it never deletes anything).
 */
export function usePlatformExtensionActions({
  extension: p,
  drainSeconds,
  orgId,
}: {
  extension: AdminExtension;
  drainSeconds: number;
  orgId: string | null;
}): { actions: HeaderAction[]; dialogs: ReactNode } {
  const t = useTranslations("admin.extensions");
  const tt = useTranslations("admin.extensions.tab");
  const tl = useTranslations("admin.extensions.dbLogin");
  const tc = useTranslations("admin.extensions.config");
  const tcm = useTranslations("common");
  const toast = useToast();
  const router = useRouter();
  const qc = useQueryClient();
  const installed = p.source === "install";
  // "Uninstall and delete data": not for a required extension or one a
  // built-in plugin ships (bootstrap imports it again), which the kernel refuses
  const canDeleteData =
    installed && p.dbLogin !== undefined && p.removable && !p.required && p.builtin !== true;
  const askDelete = useSearchParams().get(DELETE_DATA_PARAM) === "1";
  const [confirm, setConfirm] = useState<"uninstall" | "deleteData" | "clear" | null>(
    canDeleteData && askDelete ? "deleteData" : null,
  );
  // Deployment config saved here (values or secrets): Clear config is offered
  const fq = extensionConfigQuery(p.name);
  const stored =
    useQuery({
      ...fq,
      enabled: p.configurable,
      retryOnMount: retryOnMountOf(fq.queryKey),
    }).data?.fields.some((f) => f.source === "db") === true;
  // Gone from the deployment: the lists and what the extension brought are read again
  const uninstall = useAppMutation({
    fn: uninstallExtension,
    invalidates: () => [
      keys.deployment().extensions(),
      keys.deployment().catalog(),
      ...extensionChangeKeys(orgId),
    ],
  });
  // Clearing the stored deployment config; the answer is the config as it is now
  const clear = useAppMutation({
    fn: () => clearExtensionConfig(p.name),
    invalidates: () => [
      ...(p.name === "device-e2b" ? [keys.deployment().e2bTemplate()] : []),
      keys.deployment().extensionOrgOverrides(p.name),
      keys.deployment().extensions(),
      keys.deployment().catalog(),
      keys.deployment().adminModels(),
      keys.deployment().deploymentChecksOf(p.name),
      keys.deployment().loginSources(),
      ...extensionChangeKeys(orgId),
    ],
    onSuccess: (next) => qc.setQueryData(fq.queryKey, next),
  });
  const running = runsOnPlatform(p);
  const menu = [
    ...(stored
      ? [
          {
            label: tc("clear"),
            description: tt("clearHint"),
            disabled: clear.isPending,
            onSelect: () => setConfirm("clear"),
          },
        ]
      : []),
    ...(installed && p.removable && !p.required
      ? [
          {
            label: t("detail.actions.uninstall"),
            danger: true,
            disabled: running,
            ...(running && { description: t("detail.uninstallNeedsDisable") }),
            onSelect: () => setConfirm("uninstall"),
          },
        ]
      : []),
    ...(canDeleteData
      ? [{ label: tl("deleteData.action"), danger: true, onSelect: () => setConfirm("deleteData") }]
      : []),
  ];
  const actions: HeaderAction[] = menu.length > 0 ? [{ label: tcm("moreActions"), menu }] : [];
  const dialogs = (
    <>
      <DangerConfirm
        open={confirm === "clear"}
        onOpenChange={(open) => {
          if (!open) setConfirm(null);
        }}
        title={tc("clearConfirm.title", { name: p.name })}
        description={tc("clearConfirm.hint")}
        confirmName={p.name}
        confirmLabel={tc("clearConfirm.confirm")}
        onConfirm={async () => {
          await clear.mutateAsync(undefined);
          setConfirm(null);
          toast.success(tc("cleared"));
        }}
      />
      <DangerConfirm
        open={confirm === "uninstall"}
        onOpenChange={(open) => {
          if (!open) setConfirm(null);
        }}
        title={t("detail.uninstallConfirm.title", { name: p.name })}
        description={t("detail.uninstallConfirm.hint")}
        confirmName={p.name}
        confirmLabel={t("detail.uninstallConfirm.confirm")}
        onConfirm={async () => {
          await uninstall.mutateAsync(p.name);
          toast.success(t("detail.done.uninstall", { name: p.name }));
          router.push("/admin/plugins");
        }}
      />
      {canDeleteData && (
        <DeleteDataConfirm
          name={p.name}
          open={confirm === "deleteData"}
          onOpenChange={(open) => {
            if (!open) setConfirm(null);
          }}
          installed
          drainSeconds={drainSeconds}
          orgId={orgId}
        />
      )}
    </>
  );
  return { actions, dialogs };
}
