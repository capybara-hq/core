"use client";

import {
  DangerConfirm,
  DangerZone,
  DangerZoneItem,
  FormSection,
  formatBytes,
  SettingsPage,
  Stack,
  Text,
  useToast,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { ErrorFrame } from "../../../../components/ErrorFrame";
import { ExtensionSlot } from "../../../../components/extension-ui/ExtensionSlot";
import { NoAccess } from "../../../../components/NoAccess";
import { OrgNetworkSection } from "../../../../components/OrgNetworkAllowances";
import { CompactionSection } from "../../../../components/settings/CompactionSection";
import { LoopDetectionSection } from "../../../../components/settings/LoopDetectionSection";
import { PromptCacheSection } from "../../../../components/settings/PromptCacheSection";
import {
  RetentionConfirmation,
  RetentionSection,
} from "../../../../components/settings/RetentionSection";
import { useOrgSettingsNav } from "../../../../components/settings-nav";
import { usePagePath, usePathWord } from "../../../../components/shell/path";
import { useSession } from "../../../../components/shell/session";
import { ApiClientError } from "../../../../lib/api";
import { navigateBrowser } from "../../../../lib/browser";
import { myRole } from "../../../../lib/members";
import { validCount } from "../../../../lib/model-budgets";
import {
  canUpdateOrg,
  type OrgSettingsPatch,
  type OrgSettingsResponse,
  updateOrgSettings,
} from "../../../../lib/org-settings";
import { deleteOrg } from "../../../../lib/orgs";
import { browserQueryClient } from "../../../../lib/query/client";
import { useAppMutation } from "../../../../lib/query/mutation";
import { usePageQuery } from "../../../../lib/query/page-query";
import { deletionPreviewQuery, orgSettingsQuery } from "../../../../lib/query/settings";
import { resetSession, useWorkspace } from "../../../../lib/query/workspace";
import { retentionConfirmationRequired } from "../../../../lib/retention";
import { HOME_PATH } from "../../../../lib/routes";
import { broadcastSession } from "../../../../lib/session-sync";
import { useErrorMessage } from "../../../../lib/use-error-message";
import NotFound from "../../not-found";
import {
  deriveOrgSettingsState,
  GeneralOrgSections,
  OrganizationSettingsLoading,
  type OrgDraft,
  OrgModelBudgetsSection,
  toggleCompactionFollow,
  togglePromptCacheFollow,
} from "./org-settings-helpers";

/**
 * `/settings/organization`：组织设置（SettingsPage）——工具搜索开关、IM 语言（机器人固定话术的语言）、
 * the org's default time zone (run context spec §3.3),
 * the Platform tool's org switch (on / read-only / off);
 * 沙箱的设置在 `/settings/sandbox`。
 * 成员可看，管理员可改；有改动时出现 ActionRow。From the query cache (the layout prefetched it on a
 * first load); a save writes the answer into the cache (the sandbox page shares it).
 */
export default function OrganizationSettingsView() {
  const ws = useWorkspace({ min: "member", setup: "step" });
  if (ws.kind === "pending" || ws.kind === "noOrg") return null;
  if (ws.kind === "noAccess") return <NoAccess need={ws.need} />;
  return <OrganizationSettings key={ws.orgId} orgId={ws.orgId} />;
}

function OrganizationSettings({ orgId }: { orgId: string }) {
  const scope = usePagePath("org");
  const pw = usePathWord("org");
  const t = useTranslations("orgSettings");
  const tc = useTranslations("common");
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const nav = useOrgSettingsNav();
  const { me } = useSession();
  const manage = canUpdateOrg(me);
  const qc = useQueryClient();
  const read = usePageQuery(orgSettingsQuery(orgId));
  const [draft, setDraft] = useState<OrgDraft>({});
  const [retentionConfirmation, setRetentionConfirmation] = useState<OrgSettingsPatch>();
  // PATCH updates the settings and effective values. The storage count comes from GET.
  const update = useAppMutation({
    fn: (patch: OrgSettingsPatch) => updateOrgSettings(orgId, patch),
    invalidates: (patch) =>
      patch.modelBudgets !== undefined || patch.memberRunConcurrency !== undefined
        ? [orgSettingsQuery(orgId).queryKey]
        : [],
    onSuccess: (res) =>
      qc.setQueryData<OrgSettingsResponse>(orgSettingsQuery(orgId).queryKey, (old) => ({
        ...old,
        ...res,
      })),
  });
  const header = {
    path: [...scope, pw("settings", "/settings/organization"), pw("organization")],
    title: t("title"),
  };
  if (read.kind === "notFound") return <NotFound />;
  if (read.kind === "error") return <ErrorFrame reset={read.retry} />;
  if (read.kind === "loading") {
    return (
      <OrganizationSettingsLoading
        header={header}
        nav={nav}
        manage={manage}
        deleteOrg={myRole(me) === "owner" ? <DeleteOrg orgId={orgId} /> : null}
      />
    );
  }

  const { fileLibraryBytes, settings: saved } = read.data;
  const state = deriveOrgSettingsState(read.data, draft);

  async function save(attempt: OrgSettingsPatch) {
    try {
      await update.mutateAsync(attempt);
      setRetentionConfirmation(undefined);
      setDraft({});
      toast.success(t("saved"));
    } catch (e) {
      if (retentionConfirmationRequired(e) && !attempt.confirmRetentionShortening) {
        setRetentionConfirmation(attempt);
        return;
      }
      const message = errorMessage(e);
      if (attempt.confirmRetentionShortening) throw new Error(message);
      toast.error(message);
    }
  }

  return (
    <SettingsPage
      header={header}
      nav={nav}
      activeNav="organization"
      {...(state.dirty
        ? {
            actionRow: {
              unsaved: state.unsaved,
              cancel: { label: tc("cancel"), onSelect: () => setDraft({}) },
              primary: {
                label: t("save"),
                onSelect: () => void save(state.patch),
                loading: update.isPending,
                disabled:
                  !state.budget.valid || !validCount(state.cap) || state.retention.errors > 0,
              },
            },
          }
        : {})}
    >
      <GeneralOrgSections
        manage={manage}
        savedTimeZone={saved.timeZone}
        state={state}
        setDraft={setDraft}
      />
      <CompactionSection
        value={state.compaction}
        disabled={!manage || state.followingPlatform}
        follow={{
          checked: state.followingPlatform,
          disabled: !manage,
          onChange: (next) => setDraft((d) => toggleCompactionFollow(d, saved.compaction, next)),
        }}
        onChange={(p) =>
          // only the fields the admin edits: the rest keep following the platform (or the stored
          // override), and a later platform change reaches the org
          setDraft((d) => ({ ...d, compaction: { ...(d.compaction ?? {}), ...p } }))
        }
      />
      <LoopDetectionSection
        value={state.loop}
        disabled={!manage}
        follow={{
          checked: state.followLoop,
          onChange: (follow) =>
            setDraft(({ loopDetection: current, ...rest }) => {
              if (follow)
                return saved.loopDetection === undefined ? rest : { ...rest, loopDetection: null };
              if (saved.loopDetection !== undefined) return rest;
              return { ...rest, loopDetection: current ?? {} };
            }),
        }}
        onChange={(patch) =>
          setDraft((d) => ({ ...d, loopDetection: { ...d.loopDetection, ...patch } }))
        }
      />
      <PromptCacheSection
        longTtl={state.longTtl}
        disabled={!manage || state.cacheFollowing}
        follow={{
          checked: state.cacheFollowing,
          disabled: !manage,
          onChange: (next) => setDraft((d) => togglePromptCacheFollow(d, saved.promptCache, next)),
        }}
        onChange={(next) => setDraft((d) => ({ ...d, promptCache: { longTtl: next } }))}
      />
      {manage && (
        <OrgModelBudgetsSection
          data={read.data}
          draft={draft}
          currency={state.currency}
          cap={state.cap}
          setDraft={setDraft}
        />
      )}
      <RetentionSection
        scope="org"
        saved={saved.retention}
        draft={draft.retention}
        deployment={read.data.deployment.retention}
        effective={read.data.effectiveRetention}
        disabled={!manage || update.isPending}
        onChange={(field, value) =>
          setDraft((old) => ({ ...old, retention: { ...old.retention, [field]: value } }))
        }
      />
      {manage && fileLibraryBytes !== undefined ? (
        <FormSection id="file-library-storage" title={t("fileLibraryStorage")}>
          <Text>{formatBytes(fileLibraryBytes)}</Text>
        </FormSection>
      ) : null}
      {manage ? <OrgNetworkSection orgId={orgId} /> : null}
      {manage ? <ExtensionSlot slot="org.settings.section" args={{ orgId }} /> : null}
      {myRole(me) === "owner" ? <DeleteOrg orgId={orgId} /> : null}
      {retentionConfirmation && (
        <RetentionConfirmation
          onClose={() => setRetentionConfirmation(undefined)}
          onConfirm={() => save({ ...retentionConfirmation, confirmRetentionShortening: true })}
        />
      )}
    </SettingsPage>
  );
}

/**
 * 删除组织 (owners only, `org.delete`): the danger zone at the bottom of 通用, confirmed by typing
 * the org's slug; afterwards no org is current, so the org chooser opens.
 */
function DeleteOrg({ orgId }: { orgId: string }) {
  const t = useTranslations("orgLifecycle");
  const toast = useToast();
  const { me } = useSession();
  const errorMessage = useErrorMessage();
  const [open, setOpen] = useState(false);
  const common = useTranslations("common");
  const [changed, setChanged] = useState(0);
  const previewQuery = useQuery({
    ...deletionPreviewQuery(orgId),
    enabled: open,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  const data = previewQuery.data;
  const preview =
    previewQuery.isSuccess &&
    !previewQuery.isFetching &&
    data &&
    Number.isSafeInteger(data.count) &&
    data.count >= 0 &&
    /^[0-9a-f]{64}$/.test(data.revision)
      ? data
      : undefined;
  // The cache is dropped as a whole after it (`resetSession`): nothing to invalidate.
  const remove = useAppMutation({ fn: deleteOrg, invalidates: () => [] });
  const org = me.memberships.find((m) => m.orgId === orgId);
  if (org === undefined) return null;
  let previewStatus = t("delete.unavailable");
  if (preview) previewStatus = t("delete.cloud", { count: preview.count });
  else if (previewQuery.isFetching) previewStatus = common("loading");
  return (
    <>
      <DangerZone title={t("danger.title")}>
        <DangerZoneItem
          title={t("delete.item")}
          description={t("delete.hint")}
          action={{
            label: t("delete.action"),
            onSelect: () => {
              setChanged(0);
              setOpen(true);
            },
          }}
        />
      </DangerZone>
      <DangerConfirm
        open={open}
        onOpenChange={setOpen}
        title={t("delete.title")}
        key={changed}
        confirmDisabled={!preview}
        description={
          <Stack gap={8}>
            <Text variant="prose">{t("delete.description", { name: org.name })}</Text>
            {changed > 0 && <Text variant="prose">{t("delete.changed")}</Text>}
            <Text variant="prose">{previewStatus}</Text>
            <Text variant="prose">{t("delete.credentials")}</Text>
            <Text variant="prose">{t("delete.candidates")}</Text>
          </Stack>
        }
        confirmName={org.slug}
        confirmLabel={t("delete.confirm")}
        onConfirm={async () => {
          try {
            if (!preview) return;
            await remove.mutateAsync({ orgId, preview });
          } catch (e) {
            if (e instanceof ApiClientError && e.code === "org.deletion_preview_changed") {
              setChanged((value) => value + 1);
              await previewQuery.refetch();
              return;
            }
            // DangerConfirm shows the message: the localized one, never the kernel's English
            throw new Error(errorMessage(e));
          }
          // The kernel cleared the current org with the org: a full navigation home (the org
          // chooser covers it), told to the other tabs (ruling R4). The dialog stays busy until
          // the unload.
          toast.success(t("delete.done"));
          broadcastSession("org-switched");
          // The browser's one client (the provider's): drop the old org's cache before leaving.
          await resetSession(browserQueryClient(), () => navigateBrowser(HOME_PATH));
          await new Promise<never>(() => {});
        }}
      />
    </>
  );
}
