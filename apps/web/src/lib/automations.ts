import { apiFetch } from "./api";
import {
  type AcceptanceMode,
  type AcceptanceRules,
  type ActivationAgent,
  type Automation,
  type AutomationCreateBody,
  type AutomationGrant,
  type AutomationListItem,
  type AutomationNextRun,
  type AutomationTemplateDiff,
  type AutomationTemplatePreview,
  type AutomationUpdateBody,
  type CalendarAnswer,
  type CalendarParams,
  type ChatTarget,
  type EventSource,
  type GrantableTool,
  type OfferedAutomationTemplate,
  RUNS_SHOWN,
  type TaskRun,
} from "./automations/types";
import { type NoFilters, type Page, type PagedArgs, pageQueryOf } from "./paged-url";

export * from "./automations/schedule";
export * from "./automations/types";

/**
 * The kernel's automations API (`packages/kernel/src/automations/automations.controller.ts`,
 * spec 2026-11-11-scheduled-tasks §10; only the fields the UI uses). Web code never imports
 * kernel code.
 */

const enc = encodeURIComponent;
const base = (orgId: string) => `/api/v1/orgs/${enc(orgId)}/automations`;
const one = (orgId: string, id: string) => `${base(orgId)}/${enc(id)}`;
const post = (body: unknown): RequestInit => ({ method: "POST", body: JSON.stringify(body) });

/** A page of my tasks by number; `all`: every task of the org (org admins). No snapshot. */
export const listAutomations = (orgId: string, all: boolean, args: PagedArgs<NoFilters>) =>
  apiFetch<Page<AutomationListItem>>(
    `${base(orgId)}?${all ? "all=true&" : ""}${pageQueryOf(args)}`,
  );

/**
 * Every one of my tasks (`all`: the org's, org admins) at once, compact, newest first: the
 * calendar's empty state ("all paused", the next run). The task tables page instead.
 */
export const listAutomationNextRuns = (orgId: string, all = false) =>
  apiFetch<{ items: AutomationNextRun[] }>(`${base(orgId)}/next-runs${all ? "?all=true" : ""}`);

/** The page size of {@link listConversationAutomations}: the largest the route offers. */
const CONVERSATION_TASKS_SIZE = 100;

/**
 * My tasks that post into a conversation (its side panel): page 1 of the largest size, no whole
 * read, as a member's tasks are capped (`automations.maxTasksPerMemberCap`, 100 by default).
 */
export async function listConversationAutomations(
  orgId: string,
  conversationId: string,
): Promise<{ items: AutomationListItem[] }> {
  const page = await apiFetch<Page<AutomationListItem>>(
    `${base(orgId)}?conversationId=${enc(conversationId)}&page=1&size=${CONVERSATION_TASKS_SIZE}`,
  );
  return { items: page.items };
}

/** The chats a `chat` task of mine can post into. */
export const listChatTargets = (orgId: string) =>
  apiFetch<{ items: ChatTarget[] }>(`${base(orgId)}/chat-targets`);

/** The trigger sources of the org with their event declarations (the event trigger's pickers). */
export const listEventSources = (orgId: string) =>
  apiFetch<{ items: EventSource[] }>(`${base(orgId)}/event-sources`);

/** The org administrator's trigger-source settings, including saved scope intent. */
export const listEventSourceSettings = (orgId: string, signal: AbortSignal) =>
  apiFetch<{
    items: {
      source: string;
      name: { zh: string; en: string };
      enabled: boolean;
      platformAllowed: boolean;
    }[];
    off: string[];
  }>(`${base(orgId)}/event-sources/settings`, { signal });

/** My acceptance rules, one per source that assigns work. */
export const getAcceptanceRules = (orgId: string) =>
  apiFetch<AcceptanceRules>(`${base(orgId)}/acceptance`);

/** Sets (or, with `mode: null`, removes) my rules; answers them all. */
export const putAcceptanceRules = (
  orgId: string,
  rules: { source: string; mode: AcceptanceMode | null }[],
) =>
  apiFetch<AcceptanceRules>(`${base(orgId)}/acceptance`, {
    method: "PUT",
    body: JSON.stringify({ rules }),
  });

/** I accept work offered to me: my acceptance automation for the source runs it. */
export const acceptAutomationOffer = (orgId: string, id: string) =>
  apiFetch<{ automationId: string }>(`${base(orgId)}/offers/${enc(id)}/accept`, {
    method: "POST",
  });

/** I decline work offered to me (204): whoever assigned it is told. */
export const declineAutomationOffer = (orgId: string, id: string) =>
  apiFetch<void>(`${base(orgId)}/offers/${enc(id)}/decline`, { method: "POST" });

/** An agent's tools, each grantable in advance or why not. */
export const listGrantableTools = (orgId: string, agentId: string) =>
  apiFetch<{ items: GrantableTool[] }>(`${base(orgId)}/grantable-tools?agentId=${enc(agentId)}`);

export const getAutomation = (orgId: string, id: string) =>
  apiFetch<{ task: Automation }>(one(orgId, id));

export const listAutomationTemplates = (orgId: string) =>
  apiFetch<{ items: OfferedAutomationTemplate[] }>(`${base(orgId)}/templates`);

export const previewAutomationTemplate = (
  orgId: string,
  body: { plugin: string; name: string; agent: ActivationAgent },
) => apiFetch<AutomationTemplatePreview>(`${base(orgId)}/templates/preview`, post(body));

export const activateAutomationTemplate = (
  orgId: string,
  body: {
    plugin: string;
    name: string;
    agent: ActivationAgent;
    previewHash: string;
    timeZone?: string;
  },
) => apiFetch<{ task: Automation }>(`${base(orgId)}/templates/activate`, post(body));

export const getTemplateUpdate = (orgId: string, id: string) =>
  apiFetch<AutomationTemplateDiff>(`${one(orgId, id)}/template-update`);

export const decideTemplateUpdate = (
  orgId: string,
  id: string,
  body: { action: "apply" | "dismiss"; hash: string },
) => apiFetch<{ task: Automation }>(`${one(orgId, id)}/template-update`, post(body));

export const createAutomation = (orgId: string, body: AutomationCreateBody) =>
  apiFetch<{ task: Automation }>(base(orgId), post(body));

export const updateAutomation = (orgId: string, id: string, body: AutomationUpdateBody) =>
  apiFetch<{ task: Automation }>(one(orgId, id), {
    method: "PATCH",
    body: JSON.stringify(body),
  });

export const deleteAutomation = (orgId: string, id: string) =>
  apiFetch<void>(one(orgId, id), { method: "DELETE" });

export const pauseAutomation = (orgId: string, id: string) =>
  apiFetch<{ task: Automation }>(`${one(orgId, id)}/pause`, post({}));

export const resumeAutomation = (orgId: string, id: string) =>
  apiFetch<{ task: Automation }>(`${one(orgId, id)}/resume`, post({}));

/** Run now (`trial`: an attended run whose approvals become the task's grants). */
export const runAutomation = (orgId: string, id: string, trial: boolean) =>
  apiFetch<{ run: TaskRun }>(`${one(orgId, id)}/run`, post(trial ? { trial: true } : {}));

/** The task's latest runs, newest first. */
export const listAutomationRuns = (orgId: string, id: string, limit = RUNS_SHOWN) =>
  apiFetch<{ items: TaskRun[] }>(`${one(orgId, id)}/runs?limit=${limit}`);

export const listAutomationGrants = (orgId: string, id: string) =>
  apiFetch<{ items: AutomationGrant[] }>(`${one(orgId, id)}/grants`);

export const addAutomationGrants = (orgId: string, id: string, toolKeys: string[]) =>
  apiFetch<{ items: AutomationGrant[] }>(
    `${one(orgId, id)}/grants`,
    post({ grants: toolKeys.map((toolKey) => ({ toolKey })) }),
  );

export const removeAutomationGrant = (orgId: string, id: string, toolKey: string) =>
  apiFetch<void>(`${one(orgId, id)}/grants/${enc(toolKey)}`, { method: "DELETE" });

/** The runs and planned occurrences of a range. */
export const getAutomationCalendar = (orgId: string, p: CalendarParams) => {
  const q = new URLSearchParams({ from: p.from, to: p.to, timeZone: p.timeZone });
  if (p.all) q.set("all", "true");
  if (p.taskId !== undefined) q.set("taskId", p.taskId);
  return apiFetch<CalendarAnswer>(`${base(orgId)}/calendar?${q}`);
};
