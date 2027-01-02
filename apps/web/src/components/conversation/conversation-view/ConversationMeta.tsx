"use client";

import { formatDuration, RunRow, Text, useNow } from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { Link } from "../../../i18n/navigation";
import type {
  ExternalConversationView,
  ExternalDisplayState,
  ProjectState,
} from "../../../lib/conversations";
import { automationQuery } from "../../../lib/query/automations";
import { retryOnMountOf } from "../../../lib/query/client";
import { type RunStats, workedMsAt } from "../../../lib/timeline";

/**
 * "Turn N · <elapsed> elapsed" in the properties panel's Context section (layered shell spec §6):
 * the run's working time. It ticks each second on its
 * own only while the run works, so the page does not re-render each second (I3); while the run
 * waits for a person it stops at the wait's start and reads the log alone (the status says
 * waiting), and it counts on from there once the run continues.
 */
export function RunStatsText({ stats }: { stats: RunStats }) {
  const t = useTranslations("chat");
  const locale = useLocale() === "zh" ? "zh" : "en";
  // the server's time while hydrating (a running run's elapsed time then matches its render)
  const now = useNow(stats.resumedAt !== null ? 1000 : 0);
  const ms = workedMsAt(stats, now);
  // the one duration format (F29): a counter while the run is active, the run row's figure after
  const shown = ms === null ? "—" : formatDuration(ms, locale, { live: stats.endedAt === null });
  return <>{t("stats", { n: stats.turns, elapsed: shown })}</>;
}

export function ExternalMeta({
  external,
  deviceLabel,
  externalState,
  hasStopNotice,
}: {
  external: ExternalConversationView;
  deviceLabel: string | null;
  externalState: ExternalDisplayState;
  hasStopNotice: boolean;
}) {
  const t = useTranslations("chat");
  const stateLabel = externalState === "ended" ? t("external.ended") : t(`status.${externalState}`);
  return (
    <Text variant="small" tone="muted" data-part="external-meta">
      {[external.label, deviceLabel, stateLabel].filter((x) => x !== null).join(" · ")}
      {externalState === "unknown" && !hasStopNotice && ` · ${t("external.stopUnconfirmed")}`}
    </Text>
  );
}

export function LocalStartReview({ deviceId }: { deviceId: string }) {
  const t = useTranslations("chat");
  return (
    <Text variant="prose" tone="muted">
      {t("external.startReview")}{" "}
      <Link href={`/devices/${encodeURIComponent(deviceId)}`}>{t("project.viewDevice")}</Link>
    </Text>
  );
}

function projectStatusText(
  state: Exclude<ProjectState, { unavailable: string }> | null,
  vars: { name: string; path: string; file: string },
  t: ReturnType<typeof useTranslations<"chat.project">>,
): string {
  if (state === null) return t("bound", vars);
  return state.agentsMd ? t("loaded", vars) : t("noAgentsMd", vars);
}

/**
 * The conversation's project (project root §4.6, §4.7): its name and root, and, from the view's
 * `projectState` (its latest `project_root`, wherever that lies in the log), whether its
 * `AGENTS.md` was loaded, or why the project is unavailable (this conversation then goes on in
 * free mode: the web notice for a lost project). Before the first run (no snapshot yet) the name
 * and root alone. A free conversation draws nothing.
 */
export function ProjectLine({
  project,
  state,
  deviceId,
  agentId,
  open,
  onOpenChange,
}: {
  deviceId?: string | null | undefined;
  agentId?: string | undefined;
  open: boolean;
  onOpenChange(open: boolean): void;
  project: { name: string; path: string } | null;
  state: ProjectState | null;
}) {
  const t = useTranslations("chat.project");
  if (project === null) return null;
  // the file's name is not translated (a placeholder: no Latin "agent" in the Chinese text)
  const vars = { name: project.name, path: project.path, file: "AGENTS.md" };
  if (state !== null && "unavailable" in state) {
    const reason = state.unavailable;
    return (
      <RunRow
        status="warning"
        label={t("title", vars)}
        parts={[]}
        statusText={t("unloaded")}
        detailsLabel={t("details")}
        open={open}
        onOpenChange={onOpenChange}
        links={[
          ...(deviceId
            ? [{ label: t("viewDevice"), href: `/devices/${encodeURIComponent(deviceId)}` }]
            : []),
          {
            label: t("newFreeConversation"),
            href: agentId ? `/?agent=${encodeURIComponent(agentId)}` : "/",
          },
        ]}
      >
        <Text variant="prose">{t("summary")}</Text>
        <Text variant="small" tone="muted" pre>
          {project.path}
        </Text>
        <Text variant="prose" tone="muted">
          {t(`unavailable.${reason}`, vars)}
        </Text>
        <Text variant="prose" tone="muted">
          {t("snapshotHint")}
        </Text>
      </RunRow>
    );
  }
  return (
    <Text variant="small" tone="muted">
      {projectStatusText(state, vars, t)}
    </Text>
  );
}

/**
 * A conversation an automation started (`conversation.automationId`): "Started by the
 * automation <name>", linking to the task (automations spec §10); the task's name is read
 * through the cache, and a task I can no longer read (deleted) is named without a link.
 */
export function StartedBy({ orgId, taskId }: { orgId: string; taskId: string | null }) {
  const t = useTranslations("automations");
  const q = automationQuery(orgId, taskId ?? "");
  const task = useQuery({
    ...q,
    enabled: taskId !== null,
    retry: false,
    retryOnMount: retryOnMountOf(q.queryKey),
  });
  if (taskId === null) return null;
  if (task.data === undefined) {
    return task.error ? (
      <Text variant="small" tone="muted">
        {t("startedByGone")}
      </Text>
    ) : null;
  }
  const name = task.data.task.name;
  return (
    <Text variant="small" tone="muted">
      {t.rich("startedBy", {
        name,
        link: (chunks) => <Link href={`/automations/${encodeURIComponent(taskId)}`}>{chunks}</Link>,
      })}
    </Text>
  );
}
