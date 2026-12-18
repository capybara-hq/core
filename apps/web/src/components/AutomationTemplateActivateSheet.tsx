"use client";

import {
  Button,
  Callout,
  EmptyState,
  Field,
  KeyValue,
  RadioGroup,
  Select,
  Sheet,
  Skeleton,
  Stack,
  Text,
  useToast,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import { useRouter } from "../i18n/navigation";
import { ApiClientError } from "../lib/api";
import {
  type ActivationAgent,
  activateAutomationTemplate,
  decideTemplateUpdate,
  localizedText,
  type OfferedAutomationTemplate,
} from "../lib/automations";
import { agentsQuery } from "../lib/query/agents";
import {
  automationTemplatePreviewQuery,
  automationTemplatesQuery,
  automationTemplateUpdateQuery,
} from "../lib/query/automations";
import { retryOnMountOf } from "../lib/query/client";
import { keys } from "../lib/query/keys";
import { useAppMutation } from "../lib/query/mutation";
import { useErrorMessage } from "../lib/use-error-message";
import { useAutomationWords } from "./AutomationParts";

/**
 * `/automations`' From plugins sheet (plugin automation templates spec §4.3): the automation
 * templates of the plugins usable in the org, each activated in place (the agent: a new one from
 * the plugin's agent template, or one of mine) after a read-only preview of what it will run with;
 * the activation sends the preview's hash, so a template changed since is refused.
 */
export function AutomationTemplatesSheet({
  orgId,
  open,
  onOpenChange,
}: {
  orgId: string;
  open: boolean;
  onOpenChange(open: boolean): void;
}) {
  const t = useTranslations("automations.templates");
  const tc = useTranslations("common");
  const locale = useLocale();
  const errorMessage = useErrorMessage();
  const [picked, setPicked] = useState<OfferedAutomationTemplate | null>(null);
  const list = useQuery({ ...automationTemplatesQuery(orgId), enabled: open });
  const close = (o: boolean) => {
    if (!o) setPicked(null);
    onOpenChange(o);
  };
  return (
    <Sheet
      open={open}
      onOpenChange={close}
      title={picked ? t("sheetTitle", { title: localizedText(picked.title, locale) }) : t("title")}
      width={480}
    >
      {picked ? (
        <Activation orgId={orgId} template={picked} onDone={() => close(false)} />
      ) : (
        <Stack gap={16}>
          <Text variant="prose" tone="muted">
            {t("hint")}
          </Text>
          {list.isPending ? (
            <Skeleton rows={3} />
          ) : list.isError ? (
            <Callout
              tone="fail"
              action={{ label: tc("retry"), onSelect: () => void list.refetch() }}
            >
              {errorMessage(list.error)}
            </Callout>
          ) : list.data.length === 0 ? (
            <EmptyState size="panel" text={t("hint")} />
          ) : (
            list.data.map((x) => (
              <Stack key={`${x.plugin}:${x.name}`} gap={4}>
                <Text variant="h3">{localizedText(x.title, locale)}</Text>
                <Text variant="small" tone="muted">
                  {localizedText(x.description, locale)}
                </Text>
                <div>
                  {x.activeAutomationId === null ? (
                    <Button variant="default" onClick={() => setPicked(x)}>
                      {t("activate")}
                    </Button>
                  ) : (
                    <Text variant="small" tone="muted">
                      {t("activeTag")}
                    </Text>
                  )}
                </div>
              </Stack>
            ))
          )}
        </Stack>
      )}
    </Sheet>
  );
}

function Activation({
  orgId,
  template,
  onDone,
}: {
  orgId: string;
  template: OfferedAutomationTemplate;
  onDone(): void;
}) {
  const t = useTranslations("automations.templates");
  const tw = useTranslations("automations.when");
  const toast = useToast();
  const router = useRouter();
  const errorMessage = useErrorMessage();
  const agentsQ = agentsQuery(orgId);
  const agents =
    useQuery({ ...agentsQ, retryOnMount: retryOnMountOf(agentsQ.queryKey) }).data?.agents ?? [];
  const [kind, setKind] = useState<"new" | "existing">("new");
  const [agentId, setAgentId] = useState("");
  const chosen = agentId || agents[0]?.id || "";
  const agent: ActivationAgent =
    kind === "new" ? { kind: "new" } : { kind: "existing", agentId: chosen };
  const ref = { plugin: template.plugin, name: template.name };
  const preview = useQuery({
    ...automationTemplatePreviewQuery(orgId, ref, agent),
    enabled: agent.kind === "new" || chosen !== "",
  });
  const activate = useAppMutation({
    fn: (previewHash: string) => activateAutomationTemplate(orgId, { ...ref, agent, previewHash }),
    invalidates: () => [keys.org(orgId).automationsAll()],
  });
  const trigger =
    template.trigger.kind === "cron"
      ? tw("cron", { expr: template.trigger.expr })
      : t("onEvents", { plugin: template.plugin, types: template.trigger.types.join(", ") });
  const submit = async () => {
    if (!preview.data) return;
    try {
      const { task } = await activate.mutateAsync(preview.data.previewHash);
      toast.success(t("activated"));
      onDone();
      router.push(`/automations/${encodeURIComponent(task.id)}`);
    } catch (e) {
      toast.error(errorMessage(e));
      // the template changed since the preview: show what it runs with now
      if (e instanceof ApiClientError && e.code === "automation.template_preview_stale") {
        void preview.refetch();
      }
    }
  };
  return (
    <Stack gap={16}>
      <RadioGroup
        label={t("agent")}
        value={kind}
        onChange={(v) => setKind(v as "new" | "existing")}
        options={[
          { value: "new", label: t("agentNew") },
          { value: "existing", label: t("agentExisting"), disabled: agents.length === 0 },
        ]}
      />
      {kind === "existing" && (
        <Field label={t("pickAgent")}>
          <Select
            value={chosen}
            onChange={(e) => setAgentId(e.target.value)}
            options={agents.map((a) => ({ value: a.id, label: a.definition.name || a.id }))}
          />
        </Field>
      )}
      {preview.isPending ? (
        <Skeleton rows={4} />
      ) : preview.isError ? (
        <Callout tone="fail">{errorMessage(preview.error)}</Callout>
      ) : (
        <KeyValue
          rows={[
            { k: t("trigger"), v: trigger },
            ...(template.coalesceSeconds !== null
              ? [{ k: "", v: t("coalesce", { n: template.coalesceSeconds }) }]
              : []),
            { k: t("prompt"), v: preview.data.prompt },
            {
              k: t("grants"),
              v:
                preview.data.grants.length === 0 ? (
                  t("noGrants")
                ) : (
                  <Stack gap={4}>
                    {preview.data.grants.map((g) => (
                      <Text key={g.toolKey} variant="small">
                        {g.toolKey}
                      </Text>
                    ))}
                  </Stack>
                ),
            },
          ]}
        />
      )}
      <div>
        <Button
          variant="primary"
          disabled={!preview.data || activate.isPending}
          onClick={() => void submit()}
        >
          {t("confirm")}
        </Button>
      </div>
    </Stack>
  );
}

/**
 * A plugin automation's template update (spec §4.4): what applying it changes (now → after), then
 * Apply (takes the template's prompt, trigger, coalescing and tools) or Keep mine (dismisses it);
 * both send the hash shown, so a template changed again since is refused.
 */
export function TemplateUpdateSheet({
  orgId,
  taskId,
  open,
  onOpenChange,
}: {
  orgId: string;
  taskId: string;
  open: boolean;
  onOpenChange(open: boolean): void;
}) {
  const t = useTranslations("automations.templateUpdate");
  const when = useAutomationWords();
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const diff = useQuery({ ...automationTemplateUpdateQuery(orgId, taskId), enabled: open });
  const decide = useAppMutation({
    fn: (body: { action: "apply" | "dismiss"; hash: string }) =>
      decideTemplateUpdate(orgId, taskId, body),
    invalidates: () => [keys.org(orgId).automationsAll(), keys.org(orgId).automation(taskId)],
  });
  const run = async (action: "apply" | "dismiss") => {
    if (!diff.data) return;
    try {
      await decide.mutateAsync({ action, hash: diff.data.hash });
      toast.success(t(action === "apply" ? "applied" : "dismissed"));
      onOpenChange(false);
    } catch (e) {
      toast.error(errorMessage(e));
    }
  };
  const d = diff.data;
  const shown = (v: unknown) =>
    v === null || v === undefined ? t("orgDefault") : typeof v === "string" ? v : JSON.stringify(v);
  const pair = (label: string, v: [unknown, unknown] | undefined) =>
    v === undefined
      ? []
      : [
          {
            k: label,
            v: (
              <Stack gap={4}>
                <Text variant="small" tone="muted">
                  {`${t("now")}: ${shown(v[0])}`}
                </Text>
                <Text variant="prose">{shown(v[1])}</Text>
              </Stack>
            ),
          },
        ];
  const tools = (label: string, keys: string[]) =>
    keys.length === 0
      ? []
      : [
          {
            k: label,
            v: (
              <Stack gap={4}>
                {keys.map((k) => (
                  <Text key={k} variant="small">
                    {k}
                  </Text>
                ))}
              </Stack>
            ),
          },
        ];
  return (
    <Sheet open={open} onOpenChange={onOpenChange} title={t("title")} width={480}>
      {diff.isPending ? (
        <Skeleton rows={4} />
      ) : diff.isError || d === undefined ? (
        <Callout tone="fail">{errorMessage(diff.error)}</Callout>
      ) : (
        <Stack gap={16}>
          {(() => {
            const rows = [
              ...pair(t("prompt"), d.prompt),
              ...pair(t("trigger"), d.trigger && [when(d.trigger[0]), when(d.trigger[1])]),
              ...pair(t("mode"), d.mode),
              ...pair(t("coalesce"), d.coalesceSeconds),
              ...pair(t("unattendedAsk"), d.unattendedAsk),
              ...tools(t("grantsAdded"), d.grantsAdded),
              ...tools(t("grantsRemoved"), d.grantsRemoved),
            ];
            return rows.length === 0 ? (
              <Text variant="prose" tone="muted">
                {t("nothing")}
              </Text>
            ) : (
              <KeyValue rows={rows} />
            );
          })()}
          <Stack gap={8}>
            <div>
              <Button
                variant="primary"
                disabled={decide.isPending}
                onClick={() => void run("apply")}
              >
                {t("apply")}
              </Button>
            </div>
            <div>
              <Button disabled={decide.isPending} onClick={() => void run("dismiss")}>
                {t("dismiss")}
              </Button>
            </div>
          </Stack>
        </Stack>
      )}
    </Sheet>
  );
}
