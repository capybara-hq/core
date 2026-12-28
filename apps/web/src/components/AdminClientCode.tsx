"use client";

import {
  Button,
  DateTime,
  formatBytes,
  ItemList,
  ItemListItem,
  KeyValue,
  Stack,
  Text,
  useToast,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import {
  CLIENT_EXTENSIONS_DEFAULT,
  type DeploymentSettings,
  updateDeploymentSettings,
} from "../lib/admin";
import type { AdminExtension } from "../lib/admin-extensions";
import { adminOrgsQuery, deploymentSettingsQuery } from "../lib/query/admin";
import { retryOnMountOf } from "../lib/query/client";
import { invalidateClientSets } from "../lib/query/client-extensions";
import { useAppMutation } from "../lib/query/mutation";
import { useErrorMessage } from "../lib/use-error-message";

/**
 * 界面代码 on the admin extension detail (client extensions spec §5.4, §10.2, §10.4): whether the
 * extension's client code runs (stopped alone, or with all client code), its build (the package
 * sha256, the client API version, the total size), each file with its size, and the error reports
 * of the current build, newest first. 停用界面代码 adds the extension to the kill switch's
 * per-plugin list (its server side keeps running); 恢复界面代码 takes it out; either reads the list
 * fresh before writing, so a concurrent change to another plugin's entry is kept. Drawn only for an
 * extension with a client build.
 */
export function AdminClientCode({ plugin }: { plugin: AdminExtension }) {
  const t = useTranslations("admin.extensions.clientCode");
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const qc = useQueryClient();
  const sq = deploymentSettingsQuery();
  const settings = useQuery({
    ...sq,
    enabled: plugin.client != null,
    retryOnMount: retryOnMountOf(sq.queryKey),
  }).data;
  const killSwitch = settings?.clientExtensions ?? CLIENT_EXTENSIONS_DEFAULT;
  const stopped = killSwitch.disabled.includes(plugin.name);
  // The list is read fresh when writing (another super admin may have changed it since this page
  // read it), then the answer, the settings as they are now, replaces the cached ones
  const write = useAppMutation({
    fn: async (stop: boolean) => {
      const fresh = await qc.fetchQuery({ ...sq, staleTime: 0 });
      const current = (fresh.clientExtensions ?? CLIENT_EXTENSIONS_DEFAULT).disabled;
      const disabled = stop
        ? [...new Set([...current, plugin.name])]
        : current.filter((n) => n !== plugin.name);
      const r = await updateDeploymentSettings({ clientExtensions: { disabled } });
      await invalidateClientSets(qc);
      return r;
    },
    invalidates: () => [],
    onSuccess: (r: DeploymentSettings) => qc.setQueryData(sq.queryKey, r),
  });
  const reports = plugin.clientReports ?? [];
  // Each report names its org (by name; an org deleted since is said so, never a bare uuid)
  const oq = adminOrgsQuery();
  const orgs = useQuery({
    ...oq,
    enabled: plugin.client != null && reports.some((r) => r.orgId !== null),
    retryOnMount: retryOnMountOf(oq.queryKey),
  }).data?.orgs;
  const client = plugin.client;
  if (client == null) return null;
  const total = client.files.reduce((n, f) => n + f.bytes, 0);
  /** Where a report comes from: admin pages, the org's name, or a deleted org once the list is in. */
  const where = (orgId: string | null): string => {
    if (orgId === null) return t("adminPages");
    if (orgs === undefined) return "—";
    return orgs.find((o) => o.id === orgId)?.name ?? t("deletedOrg");
  };

  async function toggle() {
    try {
      await write.mutateAsync(!stopped);
      toast.success(t(stopped ? "resumed" : "stopped", { name: plugin.name }));
    } catch (e) {
      toast.error(errorMessage(e));
    }
  }

  let state: "allStopped" | "stoppedState" | "running" = "running";
  if (!killSwitch.enabled) {
    state = "allStopped";
  } else if (stopped) {
    state = "stoppedState";
  }

  return (
    <Stack gap={8}>
      <Text variant="small" tone="muted">
        {t("title")}
      </Text>
      <Text variant="prose" tone={state === "running" ? "ok" : "warn"}>
        {t(state)}
      </Text>
      <KeyValue
        keyWidth="12ch"
        rows={[
          { k: t("build"), v: client.build.slice(0, 12) },
          { k: t("apiVersion"), v: String(client.apiVersion) },
          {
            k: t("total"),
            v: t("totalValue", { files: client.files.length, size: formatBytes(total) }),
          },
        ]}
      />
      <Stack direction="row">
        <Button
          variant={stopped ? "default" : "danger"}
          loading={write.isPending}
          disabled={write.isPending || settings === undefined}
          onClick={() => void toggle()}
        >
          {t(stopped ? "resume" : "stop")}
        </Button>
      </Stack>
      <Text variant="prose" tone="muted">
        {t("stopHint")}
      </Text>
      <ItemList
        label={t("filesTitle")}
        rows={client.files.map((f) => ({ id: f.path, title: f.path, meta: formatBytes(f.bytes) }))}
      />
      <Text variant="small" tone="muted">
        {t("reportsTitle")}
      </Text>
      <ItemList label={t("reportsTitle")} empty={t("noReports")}>
        {reports.map((r) => (
          <ItemListItem
            key={`${r.orgId ?? ""}/${r.contribution ?? ""}/${r.kind}`}
            title={r.lastMessage}
            marks={
              <Text variant="small" tone="warn">
                {t(`kind.${r.kind}`)}
              </Text>
            }
            meta={
              <>
                {[r.contribution, where(r.orgId), t("countValue", { count: r.count })]
                  .filter((x): x is string => x !== null)
                  .join(" · ")}
                {" · "}
                <DateTime value={r.lastAt} />
              </>
            }
          />
        ))}
      </ItemList>
    </Stack>
  );
}
