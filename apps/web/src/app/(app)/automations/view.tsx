"use client";

import { type Column, DataTable, ListPage, useToast } from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { AcceptanceRulesSheet, useAcceptanceRules } from "../../../components/AcceptanceRulesSheet";
import { AutomationCalendarView } from "../../../components/AutomationCalendarView";
import {
  type AutomationColumnKey,
  automationColumns,
  DeleteAutomationDialog,
  useAutomationActions,
  useAutomationWords,
  useEventSourceName,
} from "../../../components/AutomationParts";
import { AutomationTemplatesSheet } from "../../../components/AutomationTemplateActivateSheet";
import { ErrorFrame } from "../../../components/ErrorFrame";
import { NoAccess } from "../../../components/NoAccess";
import { usePagePath, usePathWord } from "../../../components/shell/path";
import { useRouter } from "../../../i18n/navigation";
import type { AutomationsUrl } from "../../../lib/automation-calendar";
import type { AutomationListItem } from "../../../lib/automations";
import { useAutomationsUrl } from "../../../lib/automations-url";
import { roleAtLeast } from "../../../lib/members";
import type { NoFilters, PagedArgs, PagedUrl } from "../../../lib/paged-url";
import { agentsQuery } from "../../../lib/query/agents";
import { automationsPageQuery, automationsQuery } from "../../../lib/query/automations";
import { retryOnMountOf } from "../../../lib/query/client";
import { usePageQuery } from "../../../lib/query/page-query";
import { usePagedQuery } from "../../../lib/query/paged";
import { orgSettingsQuery } from "../../../lib/query/settings";
import { useWorkspace } from "../../../lib/query/workspace";
import { useErrorMessage } from "../../../lib/use-error-message";
import NotFound from "../not-found";

/**
 * `/automations`: my automations, as a calendar or a list (the page head's Calendar / List
 * tabs, calendar spec §4.1; the calendar is the default). The list (`?view=list`) is ListPage + DataTable: name, agent, the schedule in words
 * with its zone, status, next run and last result; a row opens the task, its menu pauses, resumes
 * or deletes it. The calendar (the bare `/automations`) is ListPage + `ScheduleCalendar`
 * (`components/AutomationCalendarView`). Members up (guests can't create tasks: the no-access
 * state). From the query cache (the layout prefetched the list, the agents and, for a remembered
 * calendar, its range on a first load). `initial` is the view `page.tsx` read from the address and
 * the `cap_automations_view` cookie. When a source directs events to me, the head's Acceptance rules action opens
 * my acceptance rules in a Sheet over either view (`?rules=1`, `AcceptanceRulesSheet`).
 */
export default function AutomationsView({
  initial,
  listInitial,
}: {
  initial: AutomationsUrl;
  /** The list's page in the address (`?view=list&page=&size=`). */
  listInitial: PagedUrl<NoFilters>;
}) {
  const ws = useWorkspace({ min: "member" });
  if (ws.kind === "pending" || ws.kind === "noOrg") return null;
  if (ws.kind === "noAccess") return <NoAccess need={ws.need} />;
  return (
    <Automations
      orgId={ws.orgId}
      accountId={ws.me.account.id}
      admin={roleAtLeast(ws.role, "admin")}
      initial={initial}
      listInitial={listInitial}
    />
  );
}

function Automations({
  orgId,
  accountId,
  admin,
  initial,
  listInitial,
}: {
  orgId: string;
  accountId: string;
  admin: boolean;
  initial: AutomationsUrl;
  listInitial: PagedUrl<NoFilters>;
}) {
  const scope = usePagePath("org");
  const pw = usePathWord("org");
  const t = useTranslations("automations");
  const tr = useTranslations("acceptance");
  const [url, setUrl] = useAutomationsUrl(initial);
  // read only when opened: no first-paint read for a list most members never open
  const [fromPlugins, setFromPlugins] = useState(false);
  const settingsQ = orgSettingsQuery(orgId);
  const off =
    useQuery({ ...settingsQ, retryOnMount: retryOnMountOf(settingsQ.queryKey) }).data?.settings
      .automations.enabled === false;
  // Only when a source directs events to me: the rules sheet's entry.
  const directed = (useAcceptanceRules(orgId).data?.items.length ?? 0) > 0;
  const header = {
    path: [...scope, pw("automations")],
    title: t("title"),
    actions: [
      ...(directed
        ? [
            {
              label: tr("title"),
              variant: "default" as const,
              onSelect: () => setUrl({ ...url, rules: true }),
            },
          ]
        : []),
      {
        label: t("templates.title"),
        variant: "default" as const,
        onSelect: () => setFromPlugins(true),
      },
      { label: t("new"), variant: "primary" as const, href: "/automations/new" },
    ],
    tabs: [
      {
        id: "calendar",
        label: t("tabs.calendar"),
        onSelect: () => setUrl({ ...url, view: "calendar" }),
      },
      { id: "list", label: t("tabs.list"), onSelect: () => setUrl({ ...url, view: "list" }) },
    ],
    activeTab: url.view,
  };
  const sheet = (
    <>
      <AcceptanceRulesSheet
        orgId={orgId}
        open={url.rules}
        onOpenChange={(open) => setUrl({ ...url, rules: open })}
      />
      <AutomationTemplatesSheet orgId={orgId} open={fromPlugins} onOpenChange={setFromPlugins} />
    </>
  );
  if (url.view === "calendar") {
    return (
      <>
        <AutomationCalendar
          orgId={orgId}
          accountId={accountId}
          admin={admin}
          url={url}
          setUrl={setUrl}
          header={header}
          off={off}
        />
        {sheet}
      </>
    );
  }
  return (
    <>
      <AutomationList orgId={orgId} header={header} initial={listInitial} off={off} />
      {sheet}
    </>
  );
}

/** Compact rows (below 600): the name leads, the next run under it, the state at the end. */
const COMPACT: Record<AutomationColumnKey, NonNullable<Column<AutomationListItem>["compact"]>> = {
  name: "title",
  next: "subtitle",
  agent: "meta",
  status: "trailing",
  schedule: "hidden",
  last: "hidden",
};

type Header = Parameters<typeof ListPage>[0]["header"];

/** The calendar view: it reads every task of mine at once, compact (its empty state's next run). */
function AutomationCalendar(props: Omit<Parameters<typeof AutomationCalendarView>[0], "tasks">) {
  const list = usePageQuery(automationsQuery(props.orgId));
  if (list.kind === "notFound") return <NotFound />;
  if (list.kind === "error") return <ErrorFrame reset={list.retry} />;
  return (
    <AutomationCalendarView {...props} tasks={list.kind === "ready" ? list.data.items : null} />
  );
}

/**
 * The list view: my tasks read page by page (table pagination spec §2.3, no snapshot: tasks are
 * edited in place), Pagination from 600, the rows' end below; the page and size live in the
 * address beside `?view=list`.
 */
function AutomationList({
  orgId,
  header,
  initial,
  off,
}: {
  orgId: string;
  header: Header;
  initial: PagedUrl<NoFilters>;
  off: boolean;
}) {
  const t = useTranslations("automations");
  const router = useRouter();
  const toast = useToast();
  const errorMessage = useErrorMessage();
  const when = useAutomationWords();
  const actions = useAutomationActions(orgId);
  const [deleting, setDeleting] = useState<AutomationListItem | null>(null);
  const agentsQ = agentsQuery(orgId);
  const agents = useQuery({ ...agentsQ, retryOnMount: retryOnMountOf(agentsQ.queryKey) }).data;
  // Agent names are display only: the id shows when they can't be read.
  const agentName = (id: string) =>
    (agents?.agents ?? []).find((a) => a.id === id)?.definition.name || id;
  const p = usePagedQuery(
    (args: PagedArgs<NoFilters>) => automationsPageQuery(orgId, "mine", args),
    initial,
  );
  const tasks = p.state === "ready" ? p.rows : null;
  const sourceName = useEventSourceName(orgId, tasks);
  const columns = automationColumns(t, when, agentName, sourceName).map((c) => {
    const compact = COMPACT[c.key];
    return compact === undefined ? c : { ...c, compact };
  });
  if (p.state === "notFound") return <NotFound />;
  if (p.state === "error") return <ErrorFrame reset={p.retry} />;
  if (tasks === null) {
    return <ListPage header={header} loading={{ table: { label: t("listLabel"), columns } }} />;
  }
  const act = async (p: Promise<unknown>, done: string) => {
    try {
      await p;
      toast.success(done);
    } catch (e) {
      toast.error(errorMessage(e));
    }
  };
  return (
    <>
      <ListPage
        header={header}
        {...(off ? { callout: { tone: "warn" as const, children: t("turnedOff") } } : {})}
        {...(tasks.length === 0 && p.paging.page === 1
          ? {
              empty: {
                text: t("empty"),
                hint: t("emptyHint"),
                action: { label: t("new"), variant: "primary" as const, href: "/automations/new" },
              },
            }
          : {})}
      >
        <DataTable<AutomationListItem>
          label={t("listLabel")}
          columns={columns}
          rows={tasks}
          paging={p.paging}
          rowKey={(s) => s.id}
          rowLabel={(s) => s.name}
          state="ready"
          empty={{ title: t("empty"), hint: t("emptyHint") }}
          onOpen={(s) => router.push(`/automations/${encodeURIComponent(s.id)}`)}
          rowMenu={(s) => [
            s.status === "active"
              ? {
                  label: t("actions.pause"),
                  onSelect: () => void act(actions.pause.mutateAsync(s.id), t("actions.paused")),
                }
              : {
                  label: t("actions.resume"),
                  disabled: s.status === "ended",
                  onSelect: () => void act(actions.resume.mutateAsync(s.id), t("actions.resumed")),
                },
            { label: t("actions.delete"), danger: true, onSelect: () => setDeleting(s) },
          ]}
        />
      </ListPage>
      {deleting !== null && (
        <DeleteAutomationDialog
          name={deleting.name}
          origin={deleting.origin}
          onClose={() => setDeleting(null)}
          onDelete={async () => {
            await actions.remove.mutateAsync(deleting.id);
            setDeleting(null);
            toast.success(t("actions.deleted"));
          }}
        />
      )}
    </>
  );
}
