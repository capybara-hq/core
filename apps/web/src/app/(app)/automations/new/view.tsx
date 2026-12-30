"use client";

import { Callout, FormPage, FormSection, useTimeZone, useToast } from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useState } from "react";
import {
  ApprovedToolsSection,
  type AutomationDraft,
  AutomationFormSections,
  createBodyOf,
  draftValid,
  emptyDraft,
  LOADING_SECTIONS,
  NetworkAccessSection,
  useGrantableTools,
} from "../../../../components/AutomationForm";
import { useAutomationActions } from "../../../../components/AutomationParts";
import { ErrorFrame } from "../../../../components/ErrorFrame";
import { FormError } from "../../../../components/form-error";
import { NoAccess } from "../../../../components/NoAccess";
import { usePagePath, usePathWord } from "../../../../components/shell/path";
import { useRouter } from "../../../../i18n/navigation";
import type { Agent, ProviderModels } from "../../../../lib/agents";
import { ApiClientError } from "../../../../lib/api";
import { browserTimeZone, createAutomation } from "../../../../lib/automations";
import { networkGrantHost } from "../../../../lib/network-hosts";
import { preferencesQuery } from "../../../../lib/query/account";
import { agentsQuery } from "../../../../lib/query/agents";
import { retryOnMountOf } from "../../../../lib/query/client";
import { modelsQuery } from "../../../../lib/query/conversation";
import { keys } from "../../../../lib/query/keys";
import { useAppMutation } from "../../../../lib/query/mutation";
import { usePageQuery } from "../../../../lib/query/page-query";
import { orgSettingsQuery } from "../../../../lib/query/settings";
import { useWorkspace } from "../../../../lib/query/workspace";
import { useErrorMessage } from "../../../../lib/use-error-message";
import NotFound from "../../not-found";

/**
 * `/automations/new`: a new automation (FormPage, spec §10): basics, the schedule (presets that
 * write cron; the task takes my time zone), where runs go, model and effort, and the tools approved
 * up front. A create form: focus starts on the name, the primary waits for a valid form; creating
 * opens the task. Members up (guests: the no-access state). From the query cache (the layout
 * prefetched the agents and the models on a first load).
 */
export default function NewAutomationView() {
  const ws = useWorkspace({ min: "member" });
  if (ws.kind === "pending" || ws.kind === "noOrg") return null;
  if (ws.kind === "noAccess") return <NoAccess need={ws.need} />;
  return <NewAutomation orgId={ws.orgId} accountId={ws.me.account.id} />;
}

function NewAutomation({ orgId, accountId }: { orgId: string; accountId: string }) {
  const read = usePageQuery(agentsQuery(orgId));
  const modelsQ = modelsQuery(orgId);
  const models = useQuery({ ...modelsQ, retryOnMount: retryOnMountOf(modelsQ.queryKey) }).data;
  if (read.kind === "notFound") return <NotFound />;
  if (read.kind === "error") return <ErrorFrame reset={read.retry} />;
  const agents = read.kind === "ready" ? read.data.agents : null;
  return (
    <NewAutomationForm
      key={agents === null ? "loading" : "ready"}
      orgId={orgId}
      accountId={accountId}
      agents={agents}
      providers={models?.providers ?? []}
    />
  );
}

function NewAutomationForm({
  orgId,
  accountId,
  agents,
  providers,
}: {
  orgId: string;
  accountId: string;
  /** `null` while the agents load. */
  agents: Agent[] | null;
  providers: ProviderModels[];
}) {
  const scope = usePagePath("org");
  const pw = usePathWord("org");
  const t = useTranslations("automations");
  const tc = useTranslations("common");
  const router = useRouter();
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const list = agents ?? [];
  const loading = agents === null;
  const [draft, setDraft] = useState<AutomationDraft>(() => emptyDraft(list[0]?.id ?? ""));
  const [grants, setGrants] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  // a create refused for a network grant: shown in the Network access section with the reason
  const [networkError, setNetworkError] = useState<unknown>(null);
  // The zone the task takes, as the kernel picks it: my account's, else the browser's (the end
  // date is the end of that day there)
  const prefsQ = preferencesQuery(accountId);
  const accountZone = useQuery({ ...prefsQ, retryOnMount: retryOnMountOf(prefsQ.queryKey) }).data
    ?.timeZone;
  const browserZone = useTimeZone();
  const zone = accountZone ?? browserZone ?? "UTC";
  const tools = useGrantableTools(orgId, draft.agentId);
  const settingsQ = orgSettingsQuery(orgId);
  const settings = useQuery({ ...settingsQ, retryOnMount: retryOnMountOf(settingsQ.queryKey) }).data
    ?.settings.automations;
  // Turned off by the org: the form shows, read-only, under the notice
  const off = settings?.enabled === false;
  const actions = useAutomationActions(orgId);
  const create = useAppMutation({
    fn: () => createAutomation(orgId, createBodyOf(draft, grants, browserTimeZone(), zone)),
    invalidates: () => [keys.org(orgId).automationsAll()],
  });
  const unsaved = [draft.name, draft.prompt].filter((v) => v.trim() !== "").length + grants.length;
  const valid = draftValid(draft);

  const submit = async () => {
    if (!valid || actions.resume.isPending) return;
    setError(null);
    setNetworkError(null);
    try {
      const { task } = await create.mutateAsync(undefined);
      if (task.status === "paused") {
        try {
          await actions.resume.mutateAsync(task.id);
        } catch (e) {
          toast.error(errorMessage(e));
        }
      }
      toast.success(t("actions.created"));
      router.push(`/automations/${encodeURIComponent(task.id)}`);
    } catch (e) {
      if (
        e instanceof ApiClientError &&
        e.code === "automation.grant_not_allowed" &&
        grants.some((k) => networkGrantHost(k) !== null)
      ) {
        setNetworkError(e);
      } else setError(errorMessage(e));
    }
  };

  return (
    <FormPage
      create
      loading={loading}
      header={{
        path: [...scope, pw("automations", "/automations"), pw("new")],
        title: t("form.createTitle"),
        ...(off ? { notice: <Callout tone="warn">{t("turnedOff")}</Callout> } : {}),
      }}
      actionRow={{
        unsaved,
        cancel: { label: tc("cancel"), onSelect: () => router.push("/automations") },
        primary: {
          label: t("form.create"),
          onSelect: () => void submit(),
          loading: create.isPending,
          disabled: create.isPending || !valid || off,
        },
      }}
    >
      {loading ? (
        <>
          <FormSection
            id="basic"
            title={t("form.basic")}
            description={t("form.basicHint")}
            loading={{ fields: LOADING_SECTIONS.basic }}
          />
          <FormSection
            id="schedule"
            title={t("form.schedule")}
            description={t("form.scheduleHint")}
            loading={{ fields: LOADING_SECTIONS.schedule }}
          />
          <FormSection
            id="target"
            title={t("form.target")}
            description={t("form.targetHint")}
            loading={{ fields: LOADING_SECTIONS.target }}
          />
        </>
      ) : (
        <>
          <AutomationFormSections
            orgId={orgId}
            draft={draft}
            setDraft={setDraft}
            agents={list}
            providers={providers}
            readOnly={off}
            createZone={zone}
            {...(settings !== undefined ? { minIntervalMinutes: settings.minIntervalMinutes } : {})}
          />
          <ApprovedToolsSection
            granted={grants.map((toolKey) => ({ toolKey }))}
            tools={tools}
            refused={[]}
            readOnly={off}
            onAdd={(k) => setGrants((g) => (g.includes(k) ? g : [...g, k]))}
            onRemove={(k) => setGrants((g) => g.filter((x) => x !== k))}
          />
          <NetworkAccessSection
            granted={grants}
            refused={[]}
            readOnly={off}
            error={networkError}
            onAdd={(k) => {
              setGrants((g) => (g.includes(k) ? g : [...g, k]));
              return undefined;
            }}
            onRemove={(k) => {
              setNetworkError(null);
              setGrants((g) => g.filter((x) => x !== k));
              return undefined;
            }}
          />
          {error !== null ? <FormError message={error} /> : null}
        </>
      )}
    </FormPage>
  );
}
