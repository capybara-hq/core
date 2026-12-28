type OrgPrefix = readonly ["org", string];

/** Automation, schedule, calendar, template, and acceptance keys under one org. */
export function orgAutomationKeys(all: OrgPrefix) {
  return {
    /** Automation lists (an invalidation prefix: mine and the org's). */
    automationsAll: (): readonly unknown[] => [...all, "automations"],
    /** My automations' next runs (`all`: every task of the org, org admins). */
    automations: (scope: "mine" | "all"): readonly unknown[] => [...all, "automations", scope],
    /** A page of the task table (under `automations(scope)`: a task change refreshes it). */
    automationsPage: (scope: "mine" | "all", args: object): readonly unknown[] => [
      ...all,
      "automations",
      scope,
      "page",
      args,
    ],
    /**
     * A calendar range (under `automationsAll`: every task mutation refreshes it); `taskId`: one
     * task's day in the run panel.
     */
    automationCalendar: (
      scope: "mine" | "all",
      from: string,
      to: string,
      timeZone: string,
      taskId?: string,
    ): readonly unknown[] => [
      ...all,
      "automations",
      "calendar",
      scope,
      from,
      to,
      timeZone,
      taskId ?? null,
    ],
    /** One automation, its runs and grants (under it: invalidating the task refreshes them). */
    automation: (id: string): readonly unknown[] => [...all, "automation", id],
    automationRuns: (id: string): readonly unknown[] => [...all, "automation", id, "runs"],
    automationGrants: (id: string): readonly unknown[] => [...all, "automation", id, "grants"],
    /** A plugin automation's pending template update (under the task: applying refreshes it). */
    automationTemplateUpdate: (id: string): readonly unknown[] => [
      ...all,
      "automation",
      id,
      "template-update",
    ],
    /** The plugins' automation templates offered to me (under `automationsAll`). */
    automationTemplates: (): readonly unknown[] => [...all, "automations", "templates"],
    /** One template's activation preview with the chosen agent. */
    automationTemplatePreview: (ref: object, agent: object): readonly unknown[] => [
      ...all,
      "automations",
      "templates",
      "preview",
      ref,
      agent,
    ],
    /** The chats a `chat` task of mine can post into. */
    automationChatTargets: (): readonly unknown[] => [...all, "automations", "chatTargets"],
    automationEventSourceSettings: (): readonly unknown[] => [
      ...all,
      "automations",
      "eventSourceSettings",
    ],
    automationEventSources: (): readonly unknown[] => [...all, "automations", "eventSources"],
    /** My acceptance rules (the sources that assign me work). */
    acceptanceRules: (): readonly unknown[] => [...all, "automations", "acceptance"],
    /** An agent's tools as a task's grant picker offers them. */
    automationGrantable: (agentId: string): readonly unknown[] => [
      ...all,
      "automations",
      "grantable",
      agentId,
    ],
    /** My tasks that post into a conversation (its side panel). */
    conversationAutomations: (conversationId: string): readonly unknown[] => [
      ...all,
      "automations",
      "conversation",
      conversationId,
    ],
    /** My conversations with an agent that a task can post into. */
    automationTargets: (agentId: string): readonly unknown[] => [
      ...all,
      "automations",
      "targets",
      agentId,
    ],
  };
}
