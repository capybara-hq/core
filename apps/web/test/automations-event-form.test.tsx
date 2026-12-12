import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import {
  clauseOf,
  type EventSource,
  eventBodyOf,
  eventDraftOf,
  eventDraftValid,
  type FilterRowDraft,
  filterableFacts,
  opsOf,
} from "../src/lib/automations";
import { bodyOf, json, kernelPage, lastStubRoutes, stubApi } from "./support/api";
import { resetNavigation, router } from "./support/navigation";
import { renderRouteWithCache } from "./support/query";
import { optionLabels, pickOption } from "./support/select";

vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));

const ORG = "/api/v1/orgs/o1";
const BASE = `${ORG}/automations`;
const T = "2026-11-11T08:00:00.000Z";
const E = en.automations;
const Z = zh.automations;

const name = (en: string, zh: string) => ({ en, zh });
const FACTS = {
  status: { type: "string", name: name("Status", "状态"), filterable: true },
  priority: { type: "number", name: name("Priority", "优先级"), filterable: true },
  done: { type: "boolean", name: name("Done", "已完成"), filterable: true },
  labels: { type: "string[]", name: name("Labels", "标签"), filterable: true },
  note: { type: "string", name: name("Note", "备注"), filterable: false },
} as const;
const SOURCE: EventSource = {
  source: "tracker",
  name: name("Tracker", "追踪器"),
  events: [
    {
      type: "item.created",
      name: name("Item created", "条目已创建"),
      directed: false,
      facts: FACTS,
    },
    {
      type: "item.updated",
      name: name("Item updated", "条目已更新"),
      directed: false,
      facts: FACTS,
    },
    {
      type: "item.closed",
      name: name("Item closed", "条目已关闭"),
      directed: false,
      facts: { status: FACTS.status },
    },
    {
      type: "item.assigned",
      name: name("Item assigned", "条目已指派"),
      directed: true,
      facts: FACTS,
    },
  ],
};

const AGENT = {
  id: "ag1",
  orgId: "o1",
  ownerAccountId: "a1",
  visibility: "org",
  currentVersion: 1,
  definition: {
    name: "Helper",
    instructions: "Be helpful.",
    model: { provider: "model-fake", model: "fake-1" },
    fallback: null,
  },
  updatedAt: T,
};
const ok = (body: unknown) => () => json(200, body);

const common = {
  [`GET ${ORG}/agents`]: ok({ agents: [AGENT] }),
  [`GET ${ORG}/models?kind=chat`]: ok({
    providers: [
      {
        provider: "model-fake",
        models: [{ id: "fake-1", displayName: "Fake 1", parameters: [] }],
      },
    ],
  }),
  [`GET ${ORG}/members/directory`]: ok({ members: [] }),
  [`GET ${BASE}/chat-targets`]: ok({
    items: [
      {
        connectionId: "cn1",
        connectionName: "Lark bot",
        plugin: "lark",
        agentId: "ag2",
        chatId: "oc_1",
        chatType: "dm",
        label: "Lark bot",
      },
    ],
  }),
  [`GET ${BASE}/event-sources`]: ok({ items: [SOURCE] }),
  [`GET ${ORG}/devices`]: ok({ items: [] }),
  [`GET ${BASE}/grantable-tools?agentId=ag1`]: ok({ items: [] }),
  [`GET ${ORG}/settings`]: ok({
    settings: { toolSearch: "on", automations: { enabled: true, minIntervalMinutes: 60 } },
  }),
  "GET /api/v1/me/preferences": ok({ timeZone: null }),
};

const eventTask = (over: Record<string, unknown> = {}) => ({
  id: "e1",
  orgId: "o1",
  accountId: "a1",
  agentId: "ag1",
  name: "Triage",
  prompt: "Triage the item.",
  trigger: {
    kind: "event",
    source: "tracker",
    types: ["item.created"],
    filter: [{ fact: "status", op: "eq", value: "open" }],
  },
  mode: "subject",
  conversationId: null,
  chat: null,
  model: null,
  effort: null,
  deviceId: null,
  unattendedAsk: null,
  status: "active",
  pauseReason: null,
  pausedBy: null,
  nextRunAt: null,
  jitterSeconds: 0,
  expiresAt: null,
  consecutiveFailures: 0,
  lastRun: null,
  createdAt: T,
  updatedAt: T,
  ...over,
});

const actionRow = () => screen.queryByRole("region", { name: "Pending changes" });

beforeEach(() => resetNavigation("/automations/new"));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

type User = ReturnType<typeof userEvent.setup>;

/**
 * Every input event re-renders the whole automation form, and the cases are CPU-bound: two long
 * flows (about 40 clicks and keystrokes each) took ten times as long under a full parallel run
 * and passed the 5 s timeout. So each case checks one thing with few steps, user-event waits on no
 * timer between its steps (`delay: null`; its default `0` sleeps before every pointer and key
 * action), and values are pasted (one input event) instead of typed key by key, since typing is
 * not what these cases test.
 */
const setupUser = () => userEvent.setup({ delay: null });

/** Puts `text` into the empty text field `field` with one input event. */
async function enter(user: User, field: HTMLElement, text: string) {
  await user.click(field);
  await user.paste(text);
}

/** The new form with the trigger switched to events, a name and a prompt entered. */
async function newEventForm(user: User) {
  await renderRouteWithCache("/automations/new", lastStubRoutes());
  await enter(user, screen.getByRole("textbox", { name: E.form.name }), "Triage");
  await enter(user, screen.getByRole("textbox", { name: E.form.prompt }), "Triage the item.");
  await user.click(screen.getByRole("radio", { name: E.form.kind.event }));
}

/** The new event form with the tracker source, the event types `types` checked and one filter row. */
async function eventFormWithRow(user: User, types: string[]) {
  await newEventForm(user);
  await pickOption(screen.getByRole("combobox", { name: E.form.eventSource }), "Tracker", user);
  for (const type of types) await user.click(screen.getByRole("checkbox", { name: type }));
  await user.click(screen.getByRole("button", { name: E.form.addFilter }));
}

describe("/automations/new: an event trigger", () => {
  it("a source and a type are needed; the directed type and the chat mode are not offered", async () => {
    stubApi({ ...common, [`GET ${BASE}`]: ok(kernelPage([])) });
    const user = setupUser();
    await newEventForm(user);
    // the schedule's controls give way to the event ones
    expect(screen.queryByRole("combobox", { name: E.form.preset })).toBeNull();
    const create = screen.getByRole("button", { name: E.form.create });
    expect(create).toHaveProperty("disabled", true);
    await pickOption(screen.getByRole("combobox", { name: E.form.eventSource }), "Tracker", user);
    expect(screen.getByRole("checkbox", { name: /Item created/ })).toBeTruthy();
    expect(screen.queryByRole("checkbox", { name: /Item assigned/ })).toBeNull();
    expect(create).toHaveProperty("disabled", true);
    await user.click(screen.getByRole("checkbox", { name: /Item created/ }));
    expect(create).toHaveProperty("disabled", false);
    // mode: the events' own choice, no chat
    expect(screen.getByRole("radio", { name: new RegExp(`^${E.form.mode.subject}`) })).toBeTruthy();
    expect(screen.queryByRole("radio", { name: new RegExp(`^${E.form.mode.chat}`) })).toBeNull();
  });

  it("a filter row offers the filterable facts of the selected types, never the unfilterable one", async () => {
    stubApi({ ...common, [`GET ${BASE}`]: ok(kernelPage([])) });
    const user = setupUser();
    await eventFormWithRow(user, ["Item created", "Item updated"]);
    expect(
      await optionLabels(screen.getByRole("combobox", { name: E.form.filterFact }), user),
    ).toEqual(["Status", "Priority", "Done", "Labels"]);
  });

  it("submits the event trigger, its filter, mode subject and unattendedAsk", async () => {
    const calls = stubApi({
      ...common,
      [`POST ${BASE}`]: () => json(201, { task: eventTask({ id: "e9" }) }),
      [`GET ${BASE}`]: ok(kernelPage([])),
    });
    const user = setupUser();
    await eventFormWithRow(user, ["Item created", "Item updated"]);
    await enter(user, screen.getByRole("textbox", { name: E.form.filterValue }), "open");
    await user.click(screen.getByRole("radio", { name: new RegExp(`^${E.form.mode.subject}`) }));
    await pickOption(
      screen.getByRole("combobox", { name: E.form.unattendedAsk }),
      E.form.ask.wait,
      user,
    );
    await user.click(screen.getByRole("button", { name: E.form.create }));
    const body = bodyOf(calls.find((c) => c.method === "POST" && c.url === BASE));
    expect(body).toEqual({
      agentId: "ag1",
      name: "Triage",
      prompt: "Triage the item.",
      trigger: {
        kind: "event",
        source: "tracker",
        types: ["item.created", "item.updated"],
        filter: [{ fact: "status", op: "eq", value: "open" }],
      },
      mode: "subject",
      unattendedAsk: "wait",
    });
    await vi.waitFor(() => expect(router.push).toHaveBeenCalledWith("/automations/e9"));
  });

  it("subject mode shows the model and effort and sends them; a chat-less event form never shows a device", async () => {
    const calls = stubApi({
      ...common,
      [`POST ${BASE}`]: () => json(201, { task: eventTask({ id: "e9" }) }),
      [`GET ${BASE}`]: ok(kernelPage([])),
    });
    const user = setupUser();
    await newEventForm(user);
    await pickOption(screen.getByRole("combobox", { name: E.form.eventSource }), "Tracker", user);
    await user.click(screen.getByRole("checkbox", { name: /Item created/ }));
    await user.click(screen.getByRole("radio", { name: new RegExp(`^${E.form.mode.subject}`) }));
    const labels = await optionLabels(
      screen.getByRole("combobox", { name: E.form.modelLabel }),
      user,
    );
    await pickOption(
      screen.getByRole("combobox", { name: E.form.modelLabel }),
      labels.find((l) => l.includes("Fake 1")) ?? "",
      user,
    );
    await user.click(screen.getByRole("button", { name: E.form.create }));
    const body = bodyOf(calls.find((c) => c.method === "POST" && c.url === BASE)) as Record<
      string,
      unknown
    >;
    expect(body).toMatchObject({ mode: "subject" });
    expect(body.model).toEqual({ provider: "model-fake", model: "fake-1" });
  });

  describe("each fact type has its operators and value", () => {
    /** Creates the automation with one filter row on `item.created` and returns the filter sent. */
    async function filterSent(
      fill: (user: User, row: HTMLElement) => Promise<void>,
    ): Promise<unknown> {
      const calls = stubApi({
        ...common,
        [`POST ${BASE}`]: () => json(201, { task: eventTask({ id: "e9" }) }),
        [`GET ${BASE}`]: ok(kernelPage([])),
      });
      const user = setupUser();
      await eventFormWithRow(user, ["Item created"]);
      const fact = screen.getByRole("combobox", { name: E.form.filterFact });
      const row = (fact.closest("[data-part='repeater-item']") ??
        fact.parentElement?.parentElement) as HTMLElement;
      await fill(user, row);
      await user.click(screen.getByRole("button", { name: E.form.create }));
      const body = bodyOf(calls.find((c) => c.method === "POST" && c.url === BASE)) as {
        trigger: { filter: unknown };
      };
      return body.trigger.filter;
    }

    it("a string fact: in takes a comma list", async () => {
      const filter = await filterSent(async (user, row) => {
        await pickOption(
          within(row).getByRole("combobox", { name: E.form.filterOp }),
          E.form.op.in,
          user,
        );
        await enter(
          user,
          within(row).getByRole("textbox", { name: E.form.filterValue }),
          "open, new",
        );
      });
      expect(filter).toEqual([{ fact: "status", op: "in", value: ["open", "new"] }]);
    });

    it("a number fact: eq with a number", async () => {
      const filter = await filterSent(async (user, row) => {
        await pickOption(
          within(row).getByRole("combobox", { name: E.form.filterFact }),
          "Priority",
          user,
        );
        expect(
          await optionLabels(within(row).getByRole("combobox", { name: E.form.filterOp }), user),
        ).toEqual([E.form.op.eq]);
        await enter(user, within(row).getByRole("textbox", { name: E.form.filterValue }), "2");
      });
      expect(filter).toEqual([{ fact: "priority", op: "eq", value: 2 }]);
    });

    it("a boolean fact: a yes / no choice", async () => {
      const filter = await filterSent(async (user, row) => {
        await pickOption(
          within(row).getByRole("combobox", { name: E.form.filterFact }),
          "Done",
          user,
        );
        await pickOption(
          within(row).getByRole("combobox", { name: E.form.filterValue }),
          E.form.no,
          user,
        );
      });
      expect(filter).toEqual([{ fact: "done", op: "eq", value: false }]);
    });

    it("a list fact: contains only", async () => {
      const filter = await filterSent(async (user, row) => {
        await pickOption(
          within(row).getByRole("combobox", { name: E.form.filterFact }),
          "Labels",
          user,
        );
        expect(
          await optionLabels(within(row).getByRole("combobox", { name: E.form.filterOp }), user),
        ).toEqual([E.form.op.contains]);
        await enter(user, within(row).getByRole("textbox", { name: E.form.filterValue }), "bug");
      });
      expect(filter).toEqual([{ fact: "labels", op: "contains", value: "bug" }]);
    });
  });

  it("a row with an empty or mistyped value blocks the create; unchecking a type drops the rows that lose their fact", async () => {
    stubApi({ ...common, [`GET ${BASE}`]: ok(kernelPage([])) });
    const user = setupUser();
    await newEventForm(user);
    await pickOption(screen.getByRole("combobox", { name: E.form.eventSource }), "Tracker", user);
    await user.click(screen.getByRole("checkbox", { name: /Item created/ }));
    await user.click(screen.getByRole("checkbox", { name: /Item closed/ }));
    const create = screen.getByRole("button", { name: E.form.create });
    expect(create).toHaveProperty("disabled", false);
    // with `item.closed` selected only `status` is common to both types
    await user.click(screen.getByRole("button", { name: E.form.addFilter }));
    expect(
      await optionLabels(screen.getByRole("combobox", { name: E.form.filterFact }), user),
    ).toEqual(["Status"]);
    // an empty value is no clause: the create waits
    expect(create).toHaveProperty("disabled", true);
    await enter(user, screen.getByRole("textbox", { name: E.form.filterValue }), "open");
    expect(create).toHaveProperty("disabled", false);
    // dropping `item.closed` keeps `status`; the row stays
    await user.click(screen.getByRole("checkbox", { name: /Item closed/ }));
    expect(screen.getByRole("textbox", { name: E.form.filterValue })).toBeTruthy();
    // dropping the last type drops the filter
    await user.click(screen.getByRole("checkbox", { name: /Item created/ }));
    expect(screen.queryByRole("textbox", { name: E.form.filterValue })).toBeNull();
  });

  it("switching the trigger keeps the modes apart: a schedule offers chat, never subject", async () => {
    stubApi({ ...common, [`GET ${BASE}`]: ok(kernelPage([])) });
    const user = setupUser();
    await renderRouteWithCache("/automations/new", lastStubRoutes());
    const mode = (m: string) => new RegExp(`^${m}`);
    expect(screen.queryByRole("radio", { name: mode(E.form.mode.subject) })).toBeNull();
    expect(screen.getByRole("radio", { name: mode(E.form.mode.chat) })).toBeTruthy();
    await user.click(screen.getByRole("radio", { name: E.form.kind.event }));
    await user.click(screen.getByRole("radio", { name: mode(E.form.mode.subject) }));
    // back to a schedule: subject gives way to a new conversation per run
    await user.click(screen.getByRole("radio", { name: E.form.kind.time }));
    expect(screen.queryByRole("radio", { name: mode(E.form.mode.subject) })).toBeNull();
    expect(
      screen.getByRole("radio", { name: mode(E.form.mode.new) }).getAttribute("aria-checked") ??
        (screen.getByRole("radio", { name: mode(E.form.mode.new) }) as HTMLInputElement).checked,
    ).toBeTruthy();
    expect(screen.getByRole("combobox", { name: E.form.preset })).toBeTruthy();
  });

  it("no event source on in the org: the select says so", async () => {
    stubApi({
      ...common,
      [`GET ${BASE}/event-sources`]: ok({ items: [] }),
      [`GET ${BASE}`]: ok(kernelPage([])),
    });
    const user = setupUser();
    await newEventForm(user);
    expect(await screen.findByText(E.form.noEventSources)).toBeTruthy();
    expect(screen.getByRole("button", { name: E.form.create })).toHaveProperty("disabled", true);
  });

  it("zh: 定时 / 事件 and the item mode", async () => {
    stubApi({ ...common, [`GET ${BASE}`]: ok(kernelPage([])) });
    await renderRouteWithCache("/automations/new", lastStubRoutes(), { locale: "zh" });
    const user = setupUser();
    await user.click(screen.getByRole("radio", { name: Z.form.kind.event }));
    expect(Z.form.kind.time).toBe("定时");
    expect(Z.form.kind.event).toBe("事件");
    expect(screen.getByRole("radio", { name: new RegExp(`^${Z.form.mode.subject}`) })).toBeTruthy();
    expect(Z.form.mode.subject).toBe("每个事项一条会话");
  });
});

describe("/automations/[id]: an event automation", () => {
  const routes = (task = eventTask()) => ({
    ...common,
    [`GET ${BASE}/e1`]: ok({ task }),
    [`GET ${BASE}/e1/runs`]: ok({ items: [] }),
    [`GET ${BASE}/e1/grants`]: ok({ items: [] }),
    [`GET ${ORG}/inbox`]: ok({ items: [], truncated: false }),
    [`GET ${ORG}/inbox/count`]: ok({ count: 0, more: false }),
    [`GET ${BASE}`]: ok(kernelPage([])),
  });
  beforeEach(() => resetNavigation("/automations/e1"));

  it("shows the saved trigger and saves only what changed", async () => {
    const calls = stubApi({
      ...routes(),
      [`PATCH ${BASE}/e1`]: (c) =>
        json(200, { task: eventTask(bodyOf(c) as Record<string, unknown>) }),
    });
    await renderRouteWithCache("/automations/e1", lastStubRoutes());
    const user = setupUser();
    expect(screen.getByRole("radio", { name: E.form.kind.event })).toHaveProperty("checked", true);
    // the sources load once the form shows an event trigger
    expect(await screen.findByRole("checkbox", { name: /Item created/ })).toHaveProperty(
      "checked",
      true,
    );
    expect(screen.getByRole("textbox", { name: E.form.filterValue })).toHaveProperty(
      "value",
      "open",
    );
    // nothing changed yet: nothing to save
    expect(
      within(actionRow() as HTMLElement).getByRole("button", { name: E.form.save }),
    ).toHaveProperty("disabled", true);
    await user.click(screen.getByRole("checkbox", { name: /Item updated/ }));
    await user.click(within(actionRow() as HTMLElement).getByRole("button", { name: E.form.save }));
    expect(bodyOf(calls.find((c) => c.method === "PATCH"))).toEqual({
      trigger: {
        kind: "event",
        source: "tracker",
        types: ["item.created", "item.updated"],
        filter: [{ fact: "status", op: "eq", value: "open" }],
      },
    });
  });

  it("offers no run now or trial run: an event automation runs only on its events", async () => {
    stubApi(routes());
    await renderRouteWithCache("/automations/e1", lastStubRoutes());
    expect(await screen.findByRole("button", { name: E.actions.pause })).toBeTruthy();
    expect(screen.queryByRole("button", { name: E.actions.runNow })).toBeNull();
    expect(screen.queryByRole("button", { name: E.actions.trialRun })).toBeNull();
  });

  it("unattendedAsk is saved, and null clears it back to the org default", async () => {
    const calls = stubApi({
      ...routes(eventTask({ unattendedAsk: "fail" })),
      [`PATCH ${BASE}/e1`]: (c) =>
        json(200, { task: eventTask(bodyOf(c) as Record<string, unknown>) }),
    });
    await renderRouteWithCache("/automations/e1", lastStubRoutes());
    const user = setupUser();
    await pickOption(
      screen.getByRole("combobox", { name: E.form.unattendedAsk }),
      E.form.orgDefault,
      user,
    );
    await user.click(within(actionRow() as HTMLElement).getByRole("button", { name: E.form.save }));
    expect(bodyOf(calls.find((c) => c.method === "PATCH"))).toEqual({ unattendedAsk: null });
  });

  it("switching to a schedule sends the trigger with a zone, and the mode that fits it", async () => {
    const calls = stubApi({
      ...routes(),
      [`PATCH ${BASE}/e1`]: (c) =>
        json(200, { task: eventTask(bodyOf(c) as Record<string, unknown>) }),
    });
    await renderRouteWithCache("/automations/e1", lastStubRoutes());
    const user = setupUser();
    await user.click(screen.getByRole("radio", { name: E.form.kind.time }));
    await user.click(within(actionRow() as HTMLElement).getByRole("button", { name: E.form.save }));
    const patch = bodyOf(calls.find((c) => c.method === "PATCH")) as Record<string, unknown>;
    expect(patch).toMatchObject({
      trigger: { kind: "cron", expr: "0 9 * * *" },
      mode: "new",
    });
    expect(typeof patch.timeZone).toBe("string");
  });
});

describe("/settings/automations: event automations", () => {
  const S = en.automationSettings;
  const SETTINGS = `${ORG}/settings`;
  const settings = {
    toolSearch: "on",
    automations: {
      enabled: true,
      minIntervalMinutes: 60,
      maxTasksPerMember: 20,
      maxTasksPerOrg: 200,
      maxRunsPerHour: 60,
      defaultExpiryDays: null,
      catchUpWindowMinutes: 60,
      unattendedAsk: "fail",
      pauseAfterFailures: 5,
      maxEventDepth: 8,
      coalesceSeconds: 30,
      maxEventRunsPerSubjectPerHour: 12,
      eventSourcesOff: ["old-source"],
    },
  };
  const routes = {
    ...common,
    [`GET ${SETTINGS}`]: ok({ settings }),
    [`GET ${BASE}?all=true&page=1&size=20`]: ok(kernelPage([])),
  };
  beforeEach(() => resetNavigation("/settings/automations"));

  it("saves only the changed event limits and links to trigger source settings", async () => {
    const calls = stubApi({
      ...routes,
      [`PATCH ${SETTINGS}`]: (c) => {
        const patch = (bodyOf(c) as { automations: object }).automations;
        return json(200, {
          settings: { ...settings, automations: { ...settings.automations, ...patch } },
        });
      },
    });
    const { calls: prefetch } = await renderRouteWithCache(
      "/settings/automations",
      lastStubRoutes(),
    );
    expect(screen.getByRole("textbox", { name: S.maxEventDepth })).toHaveProperty("value", "8");
    expect(screen.getByRole("textbox", { name: S.coalesceSeconds })).toHaveProperty("value", "30");
    const sources = screen.getByRole("link", { name: S.eventSources });
    expect(sources.getAttribute("href")).toBe("/capabilities/trigger-sources");
    // a way to another page inside a form card is a text link, never a full-width button (#1773)
    expect(sources.getAttribute("data-part")).toBe("text-link");
    const user = setupUser();
    const depth = screen.getByRole("textbox", { name: S.maxEventDepth });
    await user.clear(depth);
    await enter(user, depth, "4");
    await user.click(within(actionRow() as HTMLElement).getByRole("button", { name: S.save }));
    expect(bodyOf(calls.find((c) => c.method === "PATCH"))).toEqual({
      automations: { maxEventDepth: 4 },
    });
    expect([...prefetch, ...calls].some((call) => call.url.includes("/event-sources"))).toBe(false);
  });

  it("writes trigger settings on the canonical page and preserves unlisted preferences", async () => {
    const path = "/capabilities/trigger-sources";
    resetNavigation(path);
    let off = ["old-source"];
    const sources = `${BASE}/event-sources/settings`;
    const calls = stubApi({
      [`GET ${sources}`]: () =>
        json(200, {
          items: [
            {
              source: SOURCE.source,
              name: SOURCE.name,
              enabled: !off.includes(SOURCE.source),
              platformAllowed: true,
            },
          ],
          off,
        }),
      [`PATCH ${SETTINGS}`]: (call) => {
        off = (bodyOf(call) as { automations: { eventSourcesOff: string[] } }).automations
          .eventSourcesOff;
        return json(200, {
          settings: { ...settings, automations: { ...settings.automations, eventSourcesOff: off } },
        });
      },
    });
    await renderRouteWithCache(path, lastStubRoutes());
    const tracker = screen.getByRole("switch", {
      name: en.orgCapability.triggers.switch.replace("{name}", "Tracker"),
    });
    expect(tracker.getAttribute("aria-checked")).toBe("true");
    expect(screen.queryByText("old-source")).toBeNull();
    await setupUser().click(tracker);
    await vi.waitFor(() =>
      expect(bodyOf(calls.find((call) => call.method === "PATCH"))).toEqual({
        automations: { eventSourcesOff: ["old-source", "tracker"] },
      }),
    );
    await vi.waitFor(() => expect(tracker.getAttribute("aria-checked")).toBe("false"));
  });

  it("a chain depth past the kernel's bound blocks the save", async () => {
    stubApi(routes);
    await renderRouteWithCache("/settings/automations", lastStubRoutes());
    const user = setupUser();
    const depth = screen.getByRole("textbox", { name: S.maxEventDepth });
    await user.clear(depth);
    await enter(user, depth, "1001");
    expect(screen.getByText(S.invalid)).toBeTruthy();
    expect(within(actionRow() as HTMLElement).getByRole("button", { name: S.save })).toHaveProperty(
      "disabled",
      true,
    );
  });
});

describe("event filter helpers", () => {
  const row = (over: Partial<FilterRowDraft>): FilterRowDraft => ({
    key: "k",
    fact: "status",
    factType: "string",
    op: "eq",
    value: "open",
    ...over,
  });

  it("clauseOf writes the clause the kernel's validateFilter accepts, or null", () => {
    expect(clauseOf(row({}))).toEqual({ fact: "status", op: "eq", value: "open" });
    expect(clauseOf(row({ op: "in", value: " a, b ,a,, " }))).toEqual({
      fact: "status",
      op: "in",
      value: ["a", "b"],
    });
    expect(clauseOf(row({ factType: "number", value: "-2.5" }))).toEqual({
      fact: "status",
      op: "eq",
      value: -2.5,
    });
    expect(clauseOf(row({ factType: "number", value: "two" }))).toBeNull();
    expect(clauseOf(row({ factType: "boolean", value: "true" }))).toEqual({
      fact: "status",
      op: "eq",
      value: true,
    });
    expect(clauseOf(row({ factType: "boolean", value: "yes" }))).toBeNull();
    expect(clauseOf(row({ factType: "string[]", op: "contains", value: "bug" }))).toEqual({
      fact: "status",
      op: "contains",
      value: "bug",
    });
    expect(clauseOf(row({ value: "  " }))).toBeNull();
    expect(clauseOf(row({ op: "in", value: " , " }))).toBeNull();
    expect(clauseOf(row({ fact: "" }))).toBeNull();
  });

  it("opsOf and filterableFacts follow the declarations", () => {
    expect(opsOf("string")).toEqual(["eq", "in"]);
    expect(opsOf("number")).toEqual(["eq"]);
    expect(opsOf("boolean")).toEqual(["eq"]);
    expect(opsOf("string[]")).toEqual(["contains"]);
    expect(filterableFacts(SOURCE, ["item.created"]).map((f) => f.fact)).toEqual([
      "status",
      "priority",
      "done",
      "labels",
    ]);
    expect(filterableFacts(SOURCE, ["item.created", "item.closed"]).map((f) => f.fact)).toEqual([
      "status",
    ]);
    // a directed type is not one to select
    expect(filterableFacts(SOURCE, ["item.assigned"])).toEqual([]);
    expect(filterableFacts(undefined, ["item.created"])).toEqual([]);
  });

  it("a saved trigger reads back into rows and writes the same body", () => {
    const trigger = {
      kind: "event" as const,
      source: "tracker",
      types: ["item.created"],
      filter: [
        { fact: "status", op: "in" as const, value: ["a", "b"] },
        { fact: "priority", op: "eq" as const, value: 3 },
        { fact: "done", op: "eq" as const, value: false },
        { fact: "labels", op: "contains" as const, value: "bug" },
      ],
    };
    const draft = eventDraftOf(trigger);
    expect(draft.filter.map((r) => [r.factType, r.value])).toEqual([
      ["string", "a, b"],
      ["number", "3"],
      ["boolean", "false"],
      ["string[]", "bug"],
    ]);
    expect(eventDraftValid(draft)).toBe(true);
    expect(eventBodyOf(draft)).toEqual(trigger);
    expect(eventDraftValid({ ...draft, types: [] })).toBe(false);
    expect(eventDraftValid({ ...draft, source: "" })).toBe(false);
  });
});
