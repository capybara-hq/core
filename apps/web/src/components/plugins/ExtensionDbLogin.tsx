"use client";

import {
  Button,
  Callout,
  CellTitle,
  type Column,
  DangerConfirm,
  DataTable,
  initialOf,
  ObjectMark,
  Stack,
  Text,
  TextLink,
  useToast,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import { usePathname, useRouter, useSearchParams } from "../../i18n/navigation";
import {
  type AdminExtension,
  type DataKeptExtension,
  type DeleteDataBlocker,
  deleteExtensionData,
  type ExtensionDbLogin,
  retryExtensionDbLogin,
} from "../../lib/admin-extensions";
import { ApiClientError } from "../../lib/api";
import { useClientPaging } from "../../lib/client-paging";
import { extensionLabel, labelLocale } from "../../lib/extension-label";
import { adminExtensionHref } from "../../lib/plugin-surface";
import { adminDeleteDataPreflightQuery, extensionChangeKeys } from "../../lib/query/admin";
import { keys } from "../../lib/query/keys";
import { useAppMutation } from "../../lib/query/mutation";
import { useErrorMessage } from "../../lib/use-error-message";
import { FormError } from "../form-error";
import { useDestructiveStepUp } from "../use-destructive-step-up";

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
 * Whether the page says "Database login not ready": the extension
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

/** The search without `?deleteData=1` (the dialog it opened was closed). */
function useClearDeleteDataParam(): () => void {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  return () => {
    if (params.get(DELETE_DATA_PARAM) === null) return;
    const rest = new URLSearchParams(params.toString());
    rest.delete(DELETE_DATA_PARAM);
    const q = rest.toString();
    router.replace(q === "" ? pathname : `${pathname}?${q}`);
  };
}

/** What blocks the deletion, each with where to resolve it (a plugin's own page and delete). */
function Blockers({ blockers, enabled }: { blockers: DeleteDataBlocker[]; enabled: boolean }) {
  const t = useTranslations("admin.extensions.dbLogin.deleteData");
  const lang = labelLocale(useLocale());
  // a plugin's own delete is refused while its extension is on
  const offFirst = enabled && blockers.some((b) => b.reason === "catalog" && !b.builtin);
  return (
    <Stack gap={8}>
      <Text tone="warn">{t("blockedTitle")}</Text>
      {offFirst && <Text>{t("blocked.offFirst")}</Text>}
      {blockers.map((b) =>
        b.reason === "catalog" ? (
          <Stack key={b.itemId} gap={4}>
            <Text>
              {t("blocked.plugin", {
                plugin: extensionLabel(b, lang),
                owner:
                  b.owner.kind === "platform"
                    ? t("owner.platform")
                    : (b.owner.name ?? b.owner.orgId),
              })}
            </Text>
            {b.builtin ? (
              <Text variant="small" tone="muted">
                {t("blocked.builtin")}
              </Text>
            ) : (
              <Text>
                <TextLink href={`/admin/plugins/${encodeURIComponent(b.itemId)}`}>
                  {t("blocked.openPlugin")}
                </TextLink>
              </Text>
            )}
          </Stack>
        ) : (
          <Text key={b.reason}>{t(`blocked.${b.reason}`)}</Text>
        ),
      )}
    </Stack>
  );
}

/**
 * The destructive confirmation of "uninstall and delete data" (or "delete data" of an extension
 * already uninstalled), typed by the extension's name. It reads what blocks the deletion when it
 * opens: a catalog plugin of any owner that still ships the extension is listed with a link to
 * its own page, where its delete has its own confirmation (this action never deletes a plugin),
 * and the confirm stays off until none is left. A disable first says what disabling does. On
 * success the extension's page shows the deletion's progress (the kept-data view).
 */
export function DeleteDataConfirm({
  name,
  open,
  onOpenChange,
  installed,
  drainSeconds,
  orgId,
}: {
  name: string;
  open: boolean;
  onOpenChange(open: boolean): void;
  /** Still installed: the action also turns it off and uninstalls it. */
  installed: boolean;
  /** How long in-flight tool calls drain when it is turned off (the disable's limit). */
  drainSeconds: number | null;
  /** The super admin's current org (what an extension change invalidates there). */
  orgId: string | null;
}) {
  const t = useTranslations("admin.extensions.dbLogin.deleteData");
  const toast = useToast();
  const router = useRouter();
  const errorMessage = useErrorMessage();
  const clearParam = useClearDeleteDataParam();
  const pq = adminDeleteDataPreflightQuery(name);
  const preflight = useQuery({ ...pq, enabled: open, retry: false });
  const pre = preflight.data;
  const purge = useAppMutation({
    fn: () => deleteExtensionData(name),
    invalidates: () => [
      keys.deployment().extensions(),
      keys.deployment().catalog(),
      ...extensionChangeKeys(orgId),
    ],
  });
  const [error, setError] = useState<string>();
  const stepUp = useDestructiveStepUp({
    path: adminExtensionHref({ name }),
    operation: "delete-extension-data",
    run: async () => {
      setError(undefined);
      await purge.mutateAsync(undefined);
      toast.success(t("done", { name }));
      onOpenChange(false);
      router.push(adminExtensionHref({ name }));
    },
    onError: (message, cause) => {
      if (cause instanceof ApiClientError && cause.code === "extension.purge_blocked")
        void preflight.refetch();
      if (open) setError(message);
      else toast.error(message);
    },
  });
  if (stepUp.dialog !== null) return stepUp.dialog;
  return (
    <DangerConfirm
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          clearParam();
          setError(undefined);
        }
        onOpenChange(next);
      }}
      title={t(installed ? "title" : "titleKept", { name })}
      description={
        <Stack gap={8}>
          <Text>{t(installed ? "hint" : "hintKept")}</Text>
          {pre?.enabled === true && (
            <Text tone="warn">{t("disableHint", { seconds: drainSeconds ?? 0 })}</Text>
          )}
          {(preflight.isPending || preflight.isFetching) && open && (
            <Text variant="small" tone="muted">
              {t("checking")}
            </Text>
          )}
          {preflight.isError && <FormError message={errorMessage(preflight.error)} />}
          {pre !== undefined && pre.blockers.length > 0 && (
            <Blockers blockers={pre.blockers} enabled={pre.enabled} />
          )}
          <Text tone="warn">{t("irreversible")}</Text>
          {error !== undefined && <FormError message={error} />}
        </Stack>
      }
      confirmName={name}
      confirmLabel={t(installed ? "confirm" : "confirmKept")}
      confirmDisabled={
        !preflight.isSuccess ||
        preflight.fetchStatus !== "idle" ||
        preflight.data.blockers.length > 0
      }
      onConfirm={() => stepUp.submit(name)}
    />
  );
}

function keptState(login: ExtensionDbLogin) {
  const word = dbLoginWord(login);
  if (word === "failed") return login.desired === "purged" ? "purgeFailed" : "loginFailed";
  return word === "purging" ? "purging" : "kept";
}

function KeptState({ login }: { login: ExtensionDbLogin }) {
  const t = useTranslations("admin.extensions.dbLogin.kept.state");
  const label = t(keptState(login));
  return <Text tone={login.state === "failed" ? "fail" : "ink"}>{label}</Text>;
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
  let hint: "purgeFailedHint" | "purgingHint" | "keptHint" = "keptHint";
  if (keptState(login) === "purgeFailed") hint = "purgeFailedHint";
  else if (purging) hint = "purgingHint";
  const [confirm, setConfirm] = useState(initialConfirm && !purging);
  return (
    <Stack gap={12}>
      <Stack gap={4}>
        <KeptState login={login} />
        <Text variant="prose" tone="muted">
          {t(`kept.${hint}`)}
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
        drainSeconds={null}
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
      compact: "hidden",
      cell: (e) => <CellTitle title={e.name} initial={initialOf(e.name)} mono />,
    },
    {
      key: "compactName",
      header: t("kept.columns.name"),
      compact: "title",
      compactOnly: true,
      cell: (e) => e.name,
    },
    {
      key: "state",
      header: t("kept.columns.state"),
      compact: "subtitle",
      wrap: true,
      cell: (e) => <KeptState login={e.dbLogin} />,
    },
    {
      key: "action",
      header: t("kept.columns.action"),
      interactive: true,
      compact: "hidden",
      wrap: true,
      cell: (e) => (
        <TextLink href={adminExtensionHref(e)}>
          {t(keptState(e.dbLogin) === "kept" ? "kept.manage" : "kept.details")}
        </TextLink>
      ),
    },
  ];
  if (rows.length === 0) return null;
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
        rowHeight="roomy"
        compactLead={(e) => <ObjectMark size={40} text={e.name} />}
        onOpen={(e) => router.push(adminExtensionHref(e))}
        empty={{ title: t("kept.listTitle") }}
      />
    </Stack>
  );
}
