import { PAGE_FIXTURE as fixture } from "@capybara-hq/design/fixtures";
import type { Page } from "@playwright/test";
import type { ConversationEvent } from "../src/lib/conversations";
import { READY } from "../test/support/readiness";
// Saturday evening, so the two earlier sessions fall on Wednesday and Tuesday.
export const NOW = Date.parse("2026-12-26T12:00:00Z");

const model = { provider: "model-fake", model: "opus" };
const time = (seconds: number) => new Date(NOW - seconds * 1000).toISOString();
const { sessions, direct, computer } = fixture;
const agents = Object.entries(fixture.bots).map(([id, b]) => ({
  id,
  definition: { name: b.n, model },
  ownerAccountId: "a1",
  profile: {
    avatar: { kind: "preset", id: b.a },
    description: id === "xiaoli" ? direct.assistant.l : b.role,
    updatedAt: time(0),
  },
}));
const me = {
  account: {
    id: "a1",
    displayName: direct.member,
    isSuperAdmin: false,
    email: null,
    avatarUrl: null,
    avatarSource: null,
  },
  via: "session",
  currentOrgId: "o1",
  memberships: [{ orgId: "o1", slug: "acme", name: direct.organization, role: "member" }],
  canCreateOrg: false,
};
const allowedProfiles = ["request-approval", "approve-for-me"];
const providers = [
  {
    provider: model.provider,
    models: [
      {
        id: model.model,
        displayName: "Opus 5.6",
        contextWindow: 1000,
        capabilities: { reasoning: true },
        parameters: [
          {
            key: "effort",
            standard: "effort",
            schema: { type: "string", enum: ["low", "medium", "high"] },
            default: "medium",
            label: { zh: "档位", en: "Effort" },
          },
        ],
      },
    ],
  },
];
const connectors = ["Slack", "GitHub"].map((name) => ({
  name,
  id: name.toLowerCase(),
  state: "ready",
  credential: "ready",
  toolCount: 1,
  resources: false,
}));

type Body<T> = T extends ConversationEvent ? Pick<T, "type" | "payload"> : never;
function transcript(needs: boolean, reply?: string) {
  const [question, answer] = needs ? direct.n2.m : direct.note;
  const events: ConversationEvent[] = [];
  const emit = (body: Body<ConversationEvent>, ago: number) => {
    events.push({
      ...body,
      seq: events.length + 1,
      conversationId: "c1",
      runId: events.length ? "r1" : null,
      createdAt: time(ago + (needs ? 0 : 3 * 86400)),
    });
  };
  const toolKey = needs ? "Bash" : "slack_search";
  const call = { step: 1, callId: "call", toolKey };
  const request = { absorbedUpToSeq: 1, tools: [{ key: toolKey }] };
  emit(
    {
      type: "user_message",
      payload: { content: [{ type: "text", text: question }], authorAccountId: "a1" },
    },
    6,
  );
  emit({ type: "run_started", payload: { agentVersion: 1, model } }, 6);
  emit({ type: "model_call", payload: { step: 1, ...model, request } }, 6);
  emit(
    {
      type: "assistant_message",
      payload: {
        step: 1,
        content: [
          {
            type: "tool_call",
            id: "call",
            name: toolKey,
            input: needs ? { command: "pwd" } : { channel: "#pay-release" },
          },
        ],
        stopReason: "tool_use",
      },
    },
    5,
  );
  emit({ type: "tool_call_started", payload: { ...call, specHash: "hash" } }, 5);
  emit(
    {
      type: "tool_result",
      payload: {
        ...call,
        isError: needs,
        content: needs ? "This conversation does not use a computer." : "#pay-release",
        ...(needs
          ? {
              deviceRefusal: { reason: "device_policy_none", action: "start_new_chat_with_device" },
            }
          : {
              display: {
                summary: { zh: "在 Slack 找到 2 条讨论", en: "Found 2 discussions in Slack" },
              },
            }),
      },
    },
    2,
  );
  emit({ type: "model_call", payload: { step: 2, ...model, request } }, 2);
  emit(
    {
      type: "assistant_message",
      payload: {
        step: 2,
        content: [{ type: "text", text: reply ?? answer }],
        stopReason: "end_turn",
      },
    },
    1,
  );
  emit(
    {
      type: "usage",
      payload: {
        ...model,
        step: 2,
        inputTokens: 340,
        outputTokens: 40,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
    },
    1,
  );
  emit({ type: "run_finished", payload: { reason: "end_turn", consumedUpToSeq: 1 } }, 0);
  return events;
}

function history(needs: boolean, reply?: string) {
  const events = transcript(needs, reply);
  const row = (id: string, title: string, ago: number, extra: Record<string, unknown> = {}) => ({
    id,
    orgId: "o1",
    accountId: "a1",
    entry: "direct",
    kind: "chat",
    devicePolicy: "none",
    deviceId: null,
    agentId: null,
    agent: null,
    external: null,
    title,
    titleSource: "user",
    lastSeq: events.length,
    createdAt: time(ago + 6),
    updatedAt: time(ago),
    selection: { model, effort: "medium" },
    activity: null,
    ...extra,
  });
  const target = (id: "codex" | "build" | "icon" | "slow" | "flag", seconds: number) => {
    const s = sessions[id];
    return row(id, s.t, seconds, {
      kind: "external",
      entry: "target",
      deviceId: "mac",
      external: {
        extension: "local-agents",
        label: s.g === "codex" ? "Codex" : "Claude Code",
        targetKey: s.g === "codex" ? "codex" : "claude-code",
        icon: null,
        state: "idle",
      },
      unread: id === "icon",
      activity: seconds ? null : "running",
      localProcess: seconds ? null : { state: "running", remainingMs: 20000 },
    });
  };
  const note = row(needs ? "note" : "c1", sessions.note.t, 3 * 86400);
  const active = needs ? row("c1", direct.n2.t, 0) : note;
  const directRows = needs ? [active, note] : [note];
  const codex = target("codex", 0),
    build = target("build", 7200),
    icon = target("icon", 4 * 86400);
  function group(key: string, rows: typeof directRows, folder?: string) {
    const location = folder
      ? {
          kind: "project",
          deviceId: "mac",
          deviceAvailable: true,
          deviceName: computer,
          project: { name: folder, path: `/src/${folder}` },
        }
      : { kind: "unbound" };
    return {
      key,
      location,
      conversations: rows,
      total: rows.length,
      canNew: !!folder,
      latestAt: rows[0]?.updatedAt,
      more: false,
      next: null,
    };
  }
  const agent = agents[0];
  const bot = row("limits", sessions.limits.t, 86400, {
    entry: "bot",
    agentId: agent?.id,
    agent: { ...agent, name: agent?.definition.name },
  });
  return {
    events,
    conversation: active,
    bot,
    codex,
    recent: [codex, icon, build],
    groups: {
      direct: [group("unbound", directRows)],
      bot: [group("bot", [bot])],
      target: [
        group("pay-core", [codex, build, target("flag", 86400)], sessions.codex.p),
        group("pay-web", [target("slow", 0), icon], sessions.slow.p),
      ],
    },
  };
}

export async function directApi(page: Page, id: string, errors: string[], reply?: string) {
  const empty = id === "page-direct-first";
  const { events, conversation, recent, groups, bot, codex } = history(
    id === "page-direct-needs-computer",
    reply,
  );
  const responses: Record<string, unknown> = {
    "/me": me,
    "/readiness": { ...READY, agents: empty ? 0 : agents.length, directChat: "enabled" },
    "/agents": { agents: empty ? [] : agents },
    "/devices": { items: [], providers: [] },
    "/conversation-targets": { targets: [] },
    "/models": { providers },
    "/direct-chat": {
      enabled: true,
      available: true,
      model,
      reason: null,
      repair: null,
      connectors: id.endsWith("chat") || id.endsWith("computer") ? connectors : [],
    },
    "/conversation-permission-preview": { devicePolicy: "none", allowedProfiles },
    "/files/limits": {
      types: ["text/plain"],
      extensions: ["txt"],
      maxBytes: 2048,
      imageMaxBytes: 2048,
      maxPerMessage: 10,
      requestMediaBytes: 2048,
      available: true,
    },
    "/files": { files: [], next: null },
    "/inbox": { items: [], next: null },
    "/ui/contributions": { items: [] },
    "/connectors": { connectors },
    "/automations": { items: [], page: 1, size: 20, total: 0 },
    "/automations/acceptance": { items: [], directedDefault: "auto" },
    "/settings": { settings: { automations: { enabled: true, minIntervalMinutes: 60 } } },
    "/catalog": { items: [] },
    "/extensions": { extensions: [] },
    "/themes": {
      themes: [],
      resolved: null,
      org: { id: null, personal: "allowed" },
      avatars: { hidden: [], presets: [] },
    },
    "/components": { components: [] },
    "/platform/theme": null,
    "/ui/arrangement": { slots: [] },
    "/conversations/c1": { conversation },
    "/conversations/c1/events": { events, turnsBefore: 0, people: {} },
    "/conversations/c1/permissions": {
      allowedProfiles,
      profile: "approve-for-me",
      revision: 0,
      rootConversationId: "c1",
      deviceId: null,
    },
    "/conversations/c1/tools": { tools: [] },
    "/conversations/c1/files": { files: [], next: null },
    "/conversations/c1/queue": { items: [], paused: false },
    "/conversations/c1/background-tasks": { tasks: [] },
    "/conversations/c1/subagents": { subagents: [], next: null },
    "/conversations/c1/device": { device: null },
    "/conversations/c1/usage": { usage: events.at(-2)?.payload },
  };
  const localEvents = [
    {
      type: "external_user_message",
      payload: { messageId: "u1", text: sessions.docs.m[0], interrupt: false, deliverySeq: 1 },
    },
    {
      type: "external_message",
      payload: { messageId: "a1", role: "assistant", text: sessions.docs.m[1] },
    },
  ].map((event, index) => ({
    ...event,
    seq: index + 1,
    runId: null,
    createdAt: time(5 - index),
    conversationId: codex.id,
  }));
  for (const row of [bot, codex]) {
    for (const [key, value] of Object.entries(responses)) {
      if (key.startsWith("/conversations/c1/"))
        responses[key.replace("/c1/", `/${row.id}/`)] = value;
    }
    const log =
      row === codex ? localEvents : events.map((event) => ({ ...event, conversationId: row.id }));
    responses[`/conversations/${row.id}`] = { conversation: { ...row, lastSeq: log.length } };
    responses[`/conversations/${row.id}/events`] = {
      events: log,
      turnsBefore: 0,
      people: {},
    };
    responses[`/conversations/${row.id}/permissions`] = {
      ...(responses["/conversations/c1/permissions"] as object),
      rootConversationId: row.id,
    };
  }
  responses["/conversations/codex/device"] = {
    device: {
      id: "mac",
      name: computer,
      ownerKind: "personal",
      available: true,
      dialIn: true,
      online: true,
      provider: { id: "local" },
    },
  };
  for (const agent of agents) responses[`/agents/${agent.id}`] = { agent };
  await page.route("**/api/v1/**", (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.replace(/^\/api\/v1(?:\/orgs\/o1)?/, "");
    const entry = url.searchParams.get("entry");
    const list = empty
      ? []
      : (groups[entry as keyof typeof groups] ?? Object.values(groups).flat());
    if (path === "/conversations/groups")
      return route.fulfill({
        json: { groups: list, next: null, archivedCount: empty ? 0 : 2, recentAgentIds: [] },
      });
    const latest = empty ? [] : recent;
    if (path === "/conversations")
      return route.fulfill({
        json: {
          conversations: entry ? list.flatMap((group) => group.conversations).slice(0, 1) : latest,
          next: null,
          total: list.reduce((sum, g) => sum + g.total, 0),
        },
      });
    // A fulfilled mock stream ends immediately. Avoid a synthetic reconnect
    // invalidating the local process observations during a screenshot.
    if (path.endsWith("/stream"))
      return route.fulfill({ contentType: "text/event-stream", body: "retry: 60000\n: open\n\n" });
    if (path.endsWith("read-position")) return route.fulfill({ status: 204 });
    if (path in responses) return route.fulfill({ json: responses[path] });
    errors.push(path);
    return route.fulfill({ status: 404, json: { error: { code: "not_found" } } });
  });
}
