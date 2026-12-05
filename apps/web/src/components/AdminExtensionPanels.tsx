"use client";

import {
  CodeBlock,
  formatDateTime,
  LinkButton,
  Stack,
  Text,
  useTimeZone,
  versionLabel,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import type { AdminExtension } from "../lib/admin-extensions";
import { extensionPermissionConfirmHref } from "../lib/permission-review";
import { adminExtensionQuery, adminExtensionsQuery } from "../lib/query/admin";
import { PermissionReview } from "./PermissionReview";

/** Live deployment-extension state and the link to its revision permission review. */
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

export function AdminExtensionPermissions({ plugin }: { plugin: AdminExtension }) {
  const timeZone = useTimeZone();
  const t = useTranslations("admin.extensions.approve");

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
      {plugin.source === "config" ? (
        <Stack gap={8}>
          <Text variant="prose">{t("configuredApproval")}</Text>
          <CodeBlock text={`capybara extensions approve ${plugin.name}`} language="sh" copyable />
        </Stack>
      ) : (
        <Stack direction="row">
          <LinkButton href={extensionPermissionConfirmHref(plugin.name)}>{t("title")}</LinkButton>
        </Stack>
      )}
    </Stack>
  );
}
