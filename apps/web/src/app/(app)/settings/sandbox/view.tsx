"use client";

import {
  Button,
  Dialog,
  Field,
  FormSection,
  KeyValue,
  RadioGroup,
  SettingsPage,
  Stack,
  Text,
  Textarea,
  useToast,
} from "@capybara-hq/design";
import { useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import { ErrorFrame } from "../../../../components/ErrorFrame";
import { NoAccess } from "../../../../components/NoAccess";
import { useOrgSettingsNav } from "../../../../components/settings-nav";
import { usePagePath, usePathWord } from "../../../../components/shell/path";
import { useSession } from "../../../../components/shell/session";
import { ApiClientError } from "../../../../lib/api";
import { allowHostProblem } from "../../../../lib/network-hosts";
import {
  canUpdateOrg,
  deviceNetworkToSave,
  type OrgSettingsPatch,
  type OrgSettingsResponse,
  updateOrgSettings,
} from "../../../../lib/org-settings";
import { invalidateDeviceModes } from "../../../../lib/query/admin";
import { useAppMutation } from "../../../../lib/query/mutation";
import { usePageQuery } from "../../../../lib/query/page-query";
import { orgSettingsQuery } from "../../../../lib/query/settings";
import { useWorkspace } from "../../../../lib/query/workspace";
import { useErrorMessage } from "../../../../lib/use-error-message";
import NotFound from "../../not-found";

export default function SandboxSettingsView() {
  const { me } = useSession();
  const t = useTranslations("sandboxSettings");
  const ws = useWorkspace({ min: "member", setup: "step" });
  if (ws.kind === "pending" || ws.kind === "noOrg") return null;
  if (ws.kind === "noAccess") return <NoAccess need={ws.need} resource={t("title")} />;
  const manage = canUpdateOrg(me);
  return (
    <SandboxSettings
      key={JSON.stringify([ws.orgId, me.account.id, manage])}
      orgId={ws.orgId}
      manage={manage}
    />
  );
}

function SandboxSettings({ orgId, manage }: { orgId: string; manage: boolean }) {
  const networkKeyWidth = useLocale() === "zh" ? "12ch" : "16ch";
  const scope = usePagePath("org");
  const pw = usePathWord("org");
  const t = useTranslations("orgSettings");
  const ts = useTranslations("sandboxSettings");
  const tc = useTranslations("common");
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const nav = useOrgSettingsNav();
  const qc = useQueryClient();
  const read = usePageQuery(orgSettingsQuery(orgId));
  const [draft, setDraft] = useState<string>();
  const update = useAppMutation({
    fn: async (patch: OrgSettingsPatch) => {
      const response = await updateOrgSettings(orgId, patch);
      const queryKey = orgSettingsQuery(orgId).queryKey;
      await qc.cancelQueries({ queryKey, exact: true });
      qc.setQueryData<OrgSettingsResponse>(queryKey, (old) => ({ ...old, ...response }));
      await invalidateDeviceModes(qc, orgId);
      return response;
    },
    invalidates: () => [],
  });
  const [confirmingFollow, setConfirmingFollow] = useState(false);
  const header = {
    path: [...scope, pw("settings", "/settings/organization"), pw("sandbox")],
    title: ts("title"),
  };
  if (read.kind === "notFound") return <NotFound />;
  if (read.kind === "error") return <ErrorFrame reset={read.retry} />;
  if (read.kind === "loading") {
    return (
      <SettingsPage
        header={header}
        nav={nav}
        activeNav="sandbox"
        loading={{
          sections: [
            {
              fields: [
                { control: "key-value", rows: 2, keyWidth: networkKeyWidth },
                { control: "radio-cards", options: 2 },
                { control: "textarea", rows: 8 },
              ],
              title: t("deviceNetwork.title"),
              description: t("deviceNetwork.description"),
            },
            {
              fields: [{ control: "key-value", rows: 3, keyWidth: "10ch", help: true }],
              title: t("limits.title"),
              description: t("limits.description"),
            },
          ],
        }}
      />
    );
  }
  const { settings: saved, deployment, effectiveNetwork, sandboxLimits } = read.data;
  const platform = deployment.deviceNetwork;
  const stored = saved.deviceNetwork;
  const editing = manage && (stored !== undefined || draft !== undefined);
  const hostsText = draft ?? stored?.hosts.join("\n") ?? "";
  const network = deviceNetworkToSave(stored, draft);
  const badHost = network?.hosts.find((h) => allowHostProblem(h, { wildcard: true }) !== null);
  const hostsInvalid = badHost !== undefined || (network?.hosts.length ?? 0) > 200;
  const dirty = manage && network !== undefined;
  const describe = (n: typeof effectiveNetwork) => {
    if (n.mode === "open") return t("deviceNetwork.open");
    return n.hosts.length === 0 ? t("deviceNetwork.blocked") : n.hosts.join(", ");
  };
  let hostsError: string | undefined;
  if (badHost !== undefined) {
    hostsError = t("deviceNetwork.invalidHost", { host: badHost });
  } else if (hostsInvalid) {
    hostsError = t("deviceNetwork.limit");
  }
  async function save() {
    if (!manage || !network || hostsInvalid) return;
    const patch = { deviceNetwork: network };
    try {
      await update.mutateAsync(patch);
      setDraft(undefined);
      toast.success(ts("saved"));
    } catch (e) {
      toast.error(saveError(e));
    }
  }

  async function followPlatform() {
    if (!manage || !stored) return;
    try {
      await update.mutateAsync({ deviceNetwork: null });
      setDraft(undefined);
      setConfirmingFollow(false);
      toast.success(t("deviceNetwork.followPlatformDone"));
    } catch (e) {
      setConfirmingFollow(false);
      toast.error(saveError(e));
    }
  }

  function saveError(e: unknown): string {
    if (e instanceof ApiClientError && e.code === "org.sandbox_egress_not_allowed")
      return t("deviceNetwork.outsideCeiling");
    return errorMessage(e);
  }

  return (
    <SettingsPage
      header={header}
      nav={nav}
      activeNav="sandbox"
      {...(dirty
        ? {
            actionRow: {
              unsaved: 1,
              ...(hostsInvalid ? { errors: 1 } : {}),
              cancel: {
                label: tc("cancel"),
                onSelect: () => setDraft(undefined),
              },
              primary: {
                label: t("save"),
                onSelect: () => void save(),
                loading: update.isPending,
                disabled: hostsInvalid,
              },
            },
          }
        : {})}
    >
      <FormSection
        id="device-network"
        title={t("deviceNetwork.title")}
        description={t("deviceNetwork.description")}
      >
        <Stack gap={8}>
          <KeyValue
            wrap
            keyWidth={networkKeyWidth}
            rows={[
              { k: t("deviceNetwork.platform"), v: describe(platform) },
              { k: t("deviceNetwork.effective"), v: describe(effectiveNetwork) },
            ]}
          />
          {manage && !stored && (
            <RadioGroup
              label={t("deviceNetwork.choice")}
              disabled={update.isPending}
              variant="card"
              value={editing ? "restrict" : "follow"}
              onChange={(v) => setDraft(v === "follow" ? undefined : "")}
              options={[
                { value: "follow", label: t("deviceNetwork.followPlatform") },
                { value: "restrict", label: t("deviceNetwork.restrict") },
              ]}
            />
          )}
          {editing && (
            <Field
              label={t("deviceNetwork.hosts")}
              help={t("deviceNetwork.hostsHelp")}
              {...(hostsError !== undefined ? { error: hostsError } : {})}
            >
              <Textarea
                code
                rows={8}
                value={hostsText}
                disabled={update.isPending}
                onChange={(e) => setDraft(e.target.value)}
              />
            </Field>
          )}
          {manage && stored && (
            <Stack direction="row" gap={8}>
              <Button
                density="dense"
                disabled={update.isPending}
                onClick={() => setConfirmingFollow(true)}
              >
                {t("deviceNetwork.followPlatform")}
              </Button>
            </Stack>
          )}
          {manage && stored && confirmingFollow && (
            <Dialog
              open
              onOpenChange={(o) => {
                if (!o) setConfirmingFollow(false);
              }}
              title={t("deviceNetwork.followPlatform")}
              danger
              initialFocus="cancel"
              footer={
                <>
                  <Button variant="ghost" onClick={() => setConfirmingFollow(false)}>
                    {tc("cancel")}
                  </Button>
                  <Button
                    variant="danger-solid"
                    loading={update.isPending}
                    onClick={() => void followPlatform()}
                  >
                    {t("deviceNetwork.followPlatform")}
                  </Button>
                </>
              }
            >
              <Text variant="prose">{t("deviceNetwork.followPlatformBody")}</Text>
            </Dialog>
          )}
          {!manage && (
            <Text variant="small" tone="muted">
              {t("readonly")}
            </Text>
          )}
        </Stack>
      </FormSection>
      <FormSection
        id="sandbox-limits"
        title={t("limits.title")}
        description={t("limits.description")}
      >
        <Stack gap={8}>
          <KeyValue
            keyWidth="10ch"
            rows={[
              { k: t("limits.cpu"), v: t("limits.cpuValue", { cpu: sandboxLimits.cpu }) },
              {
                k: t("limits.memory"),
                v: t("limits.memoryValue", { mb: sandboxLimits.memoryMb }),
              },
              { k: t("limits.sourceLabel"), v: t(`limits.source.${sandboxLimits.source}`) },
            ]}
          />
          <Text variant="small" tone="muted">
            {t("limits.newOnly")}
          </Text>
        </Stack>
      </FormSection>
    </SettingsPage>
  );
}
