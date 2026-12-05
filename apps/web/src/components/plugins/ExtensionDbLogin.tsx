"use client";

import {
  Button,
  Callout,
  CellTitle,
  type Column,
  DangerConfirm,
  DataTable,
  initialOf,
  Stack,
  Text,
  useToast,
} from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { useRouter } from "../../i18n/navigation";
import {
  type AdminExtension,
  type DataKeptExtension,
  deleteExtensionData,
  type ExtensionDbLogin,
  retryExtensionDbLogin,
} from "../../lib/admin-extensions";
import { ApiClientError } from "../../lib/api";
import { useClientPaging } from "../../lib/client-paging";
import { adminDeploymentExtensionHref } from "../../lib/plugin-surface";
import { extensionChangeKeys } from "../../lib/query/admin";
import { keys } from "../../lib/query/keys";
import { useAppMutation } from "../../lib/query/mutation";
import { useErrorMessage } from "../../lib/use-error-message";
import { FormError } from "../form-error";

/** The search parameter of the link that opens the "delete data" confirmation (Platform handoff). */
export const DELETE_DATA_PARAM = "deleteData";

/** The words of a login's state (one word set for the fact, the kept-data list and page). */
export type DbLoginWord = "none" | "ready" | "pending" | "disabled" | "failed" | "purging";

export function dbLoginWord(login: ExtensionDbLogin | null): DbLoginWord {
  if (login === null) return "none";
  if (login.desired === "purged" && login.state !== "failed") return "purging";
  return login.state;
}

/**
 * Whether the page says "Database login not ready" (split database mode only): the extension
 * should run (enabled, or declared in the startup config) but its login is not desired active and
 * ready, so the start gate keeps it off; or the login's last reconcile failed, whatever it was for.
 */
export function dbLoginNotReady(p: Pick<AdminExtension, "dbLogin" | "desired">): boolean {
  if (p.dbLogin === undefined) return false;
  const login = p.dbLogin;
  if (login?.state === "failed") return true;
  const shouldRun = p.desired === null || p.desired.state === "enabled";
  return shouldRun && !(login?.desired === "active" && login.state === "ready");
}

/** The cause of a login that is not ready, in words (an unknown code shows as it is). */
function useCause(): (login: ExtensionDbLogin | null) => string {
  const t = useTranslations("admin.extensions.dbLogin.causes");
  return (login) => {
    if (login === null) return t("none");
    const code = login.errorCode;
    if (code !== null && code !== "") return t.has(code) ? t(code) : code;
    if (login.desired === "purged") return t("purging");
    return t(login.state === "disabled" ? "disabled" : "pending");
  };
}

/** The super admin's retry of the login reconcile (a new generation, one owed reconcile). */
function useRetry(name: string) {
  const t = useTranslations("admin.extensions.dbLogin");
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const [error, setError] = useState<string>();
  const retry = useAppMutation({
    fn: () => retryExtensionDbLogin(name),
    invalidates: () => [keys.deployment().extensions()],
  });
  return {
    error,
    busy: retry.isPending,
    run: async () => {
      setError(undefined);
      try {
        await retry.mutateAsync(undefined);
        toast.success(t("retried"));
      } catch (e) {
        setError(errorMessage(e));
      }
    },
  };
}

/**
 * "Database login not ready" (provisioning spec, "The start gate"): the cause and, once the
 * extension has a login row, the retry. Drawn in the deployment status section.
 */
export function DbLoginNotice({ name, login }: { name: string; login: ExtensionDbLogin | null }) {
  const t = useTranslations("admin.extensions.dbLogin");
  const cause = useCause();
  const retry = useRetry(name);
  return (
    <Stack gap={4}>
      <Callout
        tone={login?.state === "failed" ? "fail" : "warn"}
        {...(login !== null && {
          action: { label: t("retry"), onSelect: () => void retry.run() },
        })}
      >
        <Stack gap={4}>
          <Text>{t("notReady")}</Text>
          <Text variant="small" tone="muted">
            {t("cause", { cause: cause(login) })}
          </Text>
        </Stack>
      </Callout>
      {retry.error !== undefined && <FormError message={retry.error} />}
    </Stack>
  );
}

/** The words of a `extension.purge_blocked` refusal, by reason; else the error's own message. */
function useDeleteError(): (e: unknown) => string {
  const t = useTranslations("admin.extensions.dbLogin.deleteData.blocked");
  const errorMessage = useErrorMessage();
  return (e) => {
    if (e instanceof ApiClientError && e.code === "extension.purge_blocked") {
      const reasons = e.rawDetails
        .map((d) => (d as { reason?: unknown }).reason)
        .filter((r): r is string => typeof r === "string" && t.has(r));
      if (reasons.length > 0) return [...new Set(reasons)].map((r) => t(r)).join(" ");
    }
    return errorMessage(e);
  };
}

/**
 * The destructive confirmation of "uninstall and delete data" (or "delete data" of an extension
 * already uninstalled), typed by the extension's name. On success the extension's page shows the
 * deletion's progress (the kept-data view).
 */
export function DeleteDataConfirm({
  name,
  open,
  onOpenChange,
  installed,
  withPlugins,
  orgId,
}: {
  name: string;
  open: boolean;
  onOpenChange(open: boolean): void;
  /** Still installed: the action also turns it off and uninstalls it. */
  installed: boolean;
  /** Catalog plugins ship it: they are deleted from the platform too. */
  withPlugins: boolean;
  /** The super admin's current org (what an extension change invalidates there). */
  orgId: string | null;
}) {
  const t = useTranslations("admin.extensions.dbLogin.deleteData");
  const toast = useToast();
  const router = useRouter();
  const deleteError = useDeleteError();
  const purge = useAppMutation({
    fn: () => deleteExtensionData(name),
    invalidates: () => [
      keys.deployment().extensions(),
      keys.deployment().catalog(),
      ...extensionChangeKeys(orgId),
    ],
  });
  return (
    <DangerConfirm
      open={open}
      onOpenChange={onOpenChange}
      title={t(installed ? "title" : "titleKept", { name })}
      description={
        <Stack gap={8}>
          <Text>{t(installed ? "hint" : "hintKept")}</Text>
          {withPlugins && <Text>{t("hintPlugins")}</Text>}
          <Text tone="warn">{t("irreversible")}</Text>
        </Stack>
      }
      confirmName={name}
      confirmLabel={t(installed ? "confirm" : "confirmKept")}
      onConfirm={async () => {
        await purge.mutateAsync(undefined).catch((e: unknown) => {
          throw new Error(deleteError(e));
        });
        toast.success(t("done", { name }));
        onOpenChange(false);
        router.push(adminDeploymentExtensionHref(name));
      }}
    />
  );
}

/**
 * The page body of an uninstalled extension whose data is kept: the login's state and cause, the
 * retry, and "delete data" while no deletion is under way.
 */
export function KeptDataStatus({
  kept,
  orgId,
  initialConfirm,
}: {
  kept: DataKeptExtension;
  orgId: string | null;
  /** Opened by the Platform handoff link (`?deleteData=1`). */
  initialConfirm: boolean;
}) {
  const t = useTranslations("admin.extensions.dbLogin");
  const cause = useCause();
  const retry = useRetry(kept.name);
  const login = kept.dbLogin;
  const purging = login.desired === "purged";
  const [confirm, setConfirm] = useState(initialConfirm && !purging);
  return (
    <Stack gap={12}>
      <Stack gap={4}>
        <Text>{t(`kept.state.${purging ? "purging" : "kept"}`)}</Text>
        <Text variant="prose" tone="muted">
          {t(purging ? "kept.purgingHint" : "kept.keptHint")}
        </Text>
      </Stack>
      {(login.state === "failed" || login.errorCode !== null) && (
        <Callout
          tone={login.state === "failed" ? "fail" : "warn"}
          action={{ label: t("retry"), onSelect: () => void retry.run() }}
        >
          {t("cause", { cause: cause(login) })}
        </Callout>
      )}
      {retry.error !== undefined && <FormError message={retry.error} />}
      {!purging && (
        <Stack direction="row" gap={8} wrap>
          <Button variant="danger" onClick={() => setConfirm(true)}>
            {t("kept.action")}
          </Button>
        </Stack>
      )}
      <DeleteDataConfirm
        name={kept.name}
        open={confirm}
        onOpenChange={setConfirm}
        installed={false}
        withPlugins={(kept.pluginItemIds ?? []).length > 0}
        orgId={orgId}
      />
    </Stack>
  );
}

/** The address prefix of the kept-data table (`keptPage`, `keptSize`). */
const KEPT_PREFIX = "kept";

/**
 * Uninstalled extensions whose data is kept (a subordinate block of the Plugins list: its heading
 * and one DataTable), each with its login's state; a row opens the extension's page.
 */
export function KeptDataExtensions({
  rows,
  resetKey,
}: {
  rows: DataKeptExtension[];
  resetKey: string;
}) {
  const t = useTranslations("admin.extensions.dbLogin");
  const router = useRouter();
  const paged = useClientPaging(rows, { prefix: KEPT_PREFIX, resetKey });
  const columns: Column<DataKeptExtension>[] = [
    {
      key: "name",
      header: t("kept.columns.name"),
      width: 320,
      cell: (e) => <CellTitle title={e.name} initial={initialOf(e.name)} mono />,
    },
    {
      key: "state",
      header: t("kept.columns.state"),
      cell: (e) => {
        const word = dbLoginWord(e.dbLogin);
        return word === "failed" ? (
          <Text tone="fail">{t(`state.${word}`)}</Text>
        ) : (
          t(word === "purging" ? "state.purging" : "kept.state.kept")
        );
      },
    },
  ];
  return (
    <Stack gap={8}>
      <Text variant="h2" as="h2">
        {t("kept.listTitle")}
      </Text>
      <Text variant="prose" tone="muted">
        {t("kept.listDescription")}
      </Text>
      <DataTable<DataKeptExtension>
        label={t("kept.listTitle")}
        columns={columns}
        rows={paged.rows}
        paging={paged.paging}
        rowKey={(e) => e.name}
        rowLabel={(e) => e.name}
        onOpen={(e) => router.push(adminDeploymentExtensionHref(e.name))}
        empty={{ title: t("kept.listTitle") }}
      />
    </Stack>
  );
}
