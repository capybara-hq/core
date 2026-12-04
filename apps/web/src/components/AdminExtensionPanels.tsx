"use client";

import {
  Button,
  Checkbox,
  formatDateTime,
  Stack,
  Subsection,
  Text,
  useTimeZone,
  useToast,
  versionLabel,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { type AdminExtension, approveExtension, reviewSensitive } from "../lib/admin-extensions";
import { ApiClientError } from "../lib/api";
import { adminExtensionQuery, adminExtensionsQuery, extensionChangeKeys } from "../lib/query/admin";
import { keys } from "../lib/query/keys";
import { useAppMutation } from "../lib/query/mutation";
import { useErrorMessage } from "../lib/use-error-message";
import { FormError } from "./form-error";
import { PermissionReview } from "./PermissionReview";

/**
 * The parts of a deployment extension (super admins) the platform Extension tab
 * (`components/plugins/PlatformExtensionTab.tsx`) draws:
 *
 * - `useAdminExtensionLive`: the extension as it is now. An action's answer replaces that one in
 *   the cached list; while it converges only this extension is polled (`refetchInterval`), each
 *   answer written into the list.
 * - `AdminExtensionPermissions`: the same review component as the install confirmation;
 *   approvable while pending (sensitive items must be acknowledged first).
 */

export type ExtensionList = { extensions: AdminExtension[]; drainSeconds: number };

/** 收敛中自动重读的间隔与次数上限（只是浏览器里的轮询）。 */
const POLL_MS = 3000;
const POLL_MAX = 20;

/** What the panels need to report a change: the org whose view an extension changes, and the list. */
export interface AdminExtensionChanged {
  orgId: string | null;
  onChanged(next: AdminExtension): void;
  onRefresh(): void;
}

/**
 * The extension `name` from the cached list, kept current: `moving` while it converges (polled
 * every POLL_MS, at most POLL_MAX reads), `changed` for the panels' actions.
 */
export function useAdminExtensionLive(
  name: string,
  orgId: string | null,
  plugin: AdminExtension | undefined,
): { moving: boolean; changed: AdminExtensionChanged } {
  const qc = useQueryClient();
  const [polls, setPolls] = useState(0);
  const listKey = adminExtensionsQuery().queryKey;
  // The extension as it is now replaces that one in the cached list.
  const intoList = (next: AdminExtension) =>
    qc.setQueryData<ExtensionList>(listKey, (d) =>
      d === undefined
        ? d
        : { ...d, extensions: d.extensions.map((p) => (p.name === next.name ? next : p)) },
    );
  const replace = (next: AdminExtension) => {
    intoList(next);
    qc.setQueryData(adminExtensionQuery(name).queryKey, next);
    setPolls(0);
  };
  // Reads the list again (an approval gone stale, a converging extension).
  const refresh = () => void qc.invalidateQueries({ queryKey: listKey });
  const moving = plugin?.status === "converging" || plugin?.status === "pending_migration";
  // Converging: poll only this extension (`GET /:name`) every POLL_MS, at most POLL_MAX times; it
  // starts from the list's entry, so the first read waits a period. A failed poll keeps the last
  // data and the next round tries again.
  const one = adminExtensionQuery(name);
  const poll = useQuery({
    ...one,
    enabled: moving && plugin !== undefined,
    ...(plugin !== undefined && { initialData: plugin }),
    retry: false,
    refetchInterval: moving && polls < POLL_MAX ? POLL_MS : false,
    refetchIntervalInBackground: true,
  });
  // Only real reads count towards the budget: a fetch that answered or failed. The list entry it
  // starts from and an action's answer written into it (`manual`) are no polls.
  const pollHash = JSON.stringify(one.queryKey);
  // ssr-exempt: live updates after first paint (the extension is still converging)
  useEffect(
    () =>
      qc.getQueryCache().subscribe((event) => {
        if (event.type !== "updated" || JSON.stringify(event.query.queryKey) !== pollHash) return;
        const a = event.action;
        if ((a.type === "success" && a.manual !== true) || a.type === "error")
          setPolls((n) => n + 1);
      }),
    [qc, pollHash],
  );
  // A poll's answer newer than the list's goes into the list (an older one never overwrites it).
  const pollAt = poll.dataUpdatedAt;
  useEffect(() => {
    const next = poll.data;
    const listAt = qc.getQueryState(listKey)?.dataUpdatedAt ?? 0;
    if (next !== undefined && next !== plugin && pollAt > listAt) intoList(next);
  });
  return { moving, changed: { orgId, onChanged: replace, onRefresh: refresh } };
}

export function AdminExtensionPermissions({
  plugin,
  orgId,
  onChanged,
  onRefresh,
}: {
  plugin: AdminExtension;
} & AdminExtensionChanged) {
  const timeZone = useTimeZone();
  const t = useTranslations("admin.extensions.approve");
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const [ack, setAck] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ code: string; message: string }>();
  // 待批准：状态为待批准，或权限超出快照（状态被失败等更高优先级的状态盖住时也能批准）
  const pending = plugin.status === "pending_approval" || plugin.added.length > 0;
  const sensitive = reviewSensitive(plugin);
  const approval = useAppMutation({
    fn: (body: { sha256: string | null; reviewHash: string }) =>
      approveExtension(plugin.name, body),
    invalidates: () => [keys.deployment().catalog(), ...extensionChangeKeys(orgId)],
    onSuccess: onChanged,
  });

  const approve = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await approval.mutateAsync({ sha256: plugin.sha256, reviewHash: plugin.reviewHash });
      toast.success(t("done"));
    } catch (e) {
      const code = e instanceof ApiClientError ? e.code : "unknown";
      setError({
        code,
        message: code === "extension.approval_stale" ? t("stale") : errorMessage(e),
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Stack gap={16}>
      {plugin.snapshot !== null ? (
        <Text tone="muted">
          {t("approved", {
            version: versionLabel(plugin.snapshot.version),
            at: formatDateTime(plugin.snapshot.approvedAt, "full", timeZone),
            source: t(`via.${plugin.snapshot.source}`),
          })}
        </Text>
      ) : (
        <Text tone="muted">{t("notApproved")}</Text>
      )}
      <PermissionReview
        plugin={plugin.name}
        groups={plugin.permissions}
        added={plugin.addedItems}
        removed={plugin.removed}
        warnings={plugin.warnings}
        {...(plugin.client != null && { clientFiles: plugin.client.files })}
      />
      {/* The approval is a subsection under the review, not a card: the permissions sit in the
          list's Sheet too (spec §6.7, §6.32) */}
      {pending && (
        <Subsection title={t("title")} description={t("hint")}>
          {sensitive && <Checkbox checked={ack} onChange={setAck} label={t("ack")} />}
          {error !== undefined && (
            <Stack gap={8}>
              <FormError message={error.message} />
              {error.code === "extension.approval_stale" && (
                <Stack direction="row">
                  <Button
                    density="dense"
                    onClick={() => {
                      setError(undefined);
                      setAck(false);
                      onRefresh();
                    }}
                  >
                    {t("refresh")}
                  </Button>
                </Stack>
              )}
            </Stack>
          )}
          <Stack direction="row">
            <Button
              variant="primary"
              loading={busy}
              disabled={busy || (sensitive && !ack)}
              onClick={() => void approve()}
            >
              {t("submit")}
            </Button>
          </Stack>
        </Subsection>
      )}
    </Stack>
  );
}
