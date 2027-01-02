import { act, cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { keys } from "../src/lib/query/keys";
import { bodyOf, type Call, json, stubApi } from "./support/api";
import {
  backspaceComposer,
  draftText,
  pasteComposer,
  pressComposer,
  sendComposer,
  typeComposer,
} from "./support/composer";
import {
  AGENTS,
  CONV,
  DEVICES,
  ev,
  FakeEventSource,
  LIMITS,
  MODELS,
  noProjects,
  renderChatRoute,
  runStarted,
  userMsg,
} from "./support/conversation";
import { resetNavigation } from "./support/navigation";
import { renderRouteWithCache } from "./support/query";

/**
 * Phase D Task 11: the composer's `/` menu lists the agent's skills first (then the connector
 * prompts); picking one shows the skill chip and the text after it is the arguments; a typed
 * `/name args` is sent as an invocation of a listed skill; the bubble shows the chip, the
 * arguments and the rendered instructions; a fork shows its sub-agent row and the report.
 */

const params = { conversationId: "c1" };
const search = new URLSearchParams();
vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
vi.mock("next/navigation", () => ({
  useParams: () => params,
  useSearchParams: () => search,
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));

const ORG = "/api/v1/orgs/o1";
const BASE = `${ORG}/conversations/c1`;
const INVOCABLE = `${ORG}/agents/ag1/invocable-skills`;

const SKILLS = {
  skills: [
    {
      id: "s1",
      name: "brainstorming",
      source: "plugin",
      plugin: "superpowers",
      description: "Think before building",
      version: 1,
      manual: false,
      fork: false,
    },
    {
      id: "s2",
      name: "fix-issue",
      source: "platform",
      description: "Fix a GitHub issue",
      version: 3,
      argumentHint: "[issue-number]",
      manual: false,
      fork: false,
    },
    {
      id: "s3",
      name: "release-check",
      source: "platform",
      description: "Run the release checks",
      version: 1,
      manual: true,
      fork: false,
    },
    {
      id: "s4",
      name: "review",
      source: "platform",
      description: "Review in a sub-agent",
      version: 1,
      argumentHint: "[path]",
      manual: false,
      fork: true,
    },
  ],
};
const PROMPTS = {
  prompts: [
    {
      connectorId: "a1",
      connectorSlug: "docs",
      connectorName: "Docs",
      name: "summarize",
      description: "Summarize a topic",
      arguments: [],
    },
  ],
  unavailable: [],
};

const RENDERED =
  'The user invoked the skill "fix-issue" with /fix-issue 123. Follow its instructions for this request.\n\n<skill_invocation name="fix-issue" version="3">\nFix GitHub issue 123.\n</skill_invocation>';
const skillRecord = (over: Record<string, unknown> = {}) => ({
  id: "s2",
  version: 3,
  source: "skills/s2/",
  name: "fix-issue",
  arguments: "123",
  mode: "inline",
  ...over,
});
const invocation = (seq: number, text = RENDERED, skill = skillRecord()) =>
  userMsg(seq, text, { skill });

/** The agent tree the page reads with sub-agents (AC3 fix round 1: the agents chip counts it). */
const treeOf = (id: string, children: { id: string; status: string }[]) => ({
  root: {
    id,
    description: "",
    agentType: null,
    status: "running",
    model: null,
    startedAt: null,
    finishedAt: null,
    durationMs: 0,
    tokens: 0,
    toolCalls: 0,
    children: children.map((c) => ({
      ...c,
      description: c.id,
      agentType: "general-purpose",
      model: null,
      startedAt: null,
      finishedAt: null,
      durationMs: 0,
      tokens: 0,
      toolCalls: 0,
      children: [],
    })),
  },
});

function api(extra: Record<string, (c: Call) => Response | Promise<Response>> = {}) {
  return stubApi({
    [`GET ${BASE}`]: () => json(200, CONV()),
    [`GET ${ORG}/agents`]: () => json(200, AGENTS),
    [`GET ${ORG}/models`]: () => json(200, MODELS),
    [`GET ${BASE}/queue`]: () => json(200, { items: [], paused: false }),
    [`GET ${BASE}/tools`]: () => json(200, { tools: [] }),
    [`GET ${BASE}/subagents`]: () => json(200, { subagents: [] }),
    [`GET ${BASE}/agent-tree`]: () => json(200, treeOf("c1", [])),
    [`GET ${INVOCABLE}`]: () => json(200, SKILLS),
    [`GET ${ORG}/connectors/prompts`]: () => json(200, PROMPTS),
    ...extra,
  });
}

const input = () => screen.getByLabelText(en.chat.inputLabel, { selector: "[contenteditable]" });
/** Empties the draft's text, character by character from its end. */
function clearComposer() {
  for (let i = draftText().length; i > 0 && draftText() !== ""; i--) backspaceComposer();
}
/** The skill token in the draft (the skill is an inline token, composer inline tokens §1). */
const skillToken = (name: string) => screen.queryByRole("img", { name: `Skill: /${name}` });
/** The skill's argument hint: ghost text after a lone skill token. */
const argumentHint = () =>
  document.querySelector('[data-part="composer-editor"] .cb-composer-editor-hint')?.textContent;
/** The composer menu anchored above the composer (spec 2026-11-28 composer menus §1). */
const menu = async () => {
  await screen.findByRole("listbox");
  return document.querySelector('[data-part="composer-menu"]') as HTMLElement;
};
const headingsOf = (el: HTMLElement) =>
  [...el.querySelectorAll('[data-part="composer-menu-label"]')].map((h) => h.textContent);
const optionTexts = (el: HTMLElement) =>
  within(el)
    .getAllByRole("option")
    .map((o) => o.textContent);
const posts = (calls: Call[], path: string) =>
  calls.filter((c) => c.method === "POST" && c.url.split("?")[0] === path);
const sentMessage = (c: Call) => {
  const b = bodyOf(c) as { text: string; skill?: unknown; clientMessageId: string };
  return { text: b.text, ...(b.skill !== undefined ? { skill: b.skill } : {}) };
};
const echo = (c: Call) =>
  json(202, {
    event: userMsg(9, (bodyOf(c) as { text: string }).text),
  });

beforeEach(() => {
  params.conversationId = "c1";
  for (const k of [...search.keys()]) search.delete(k);
  resetNavigation("/chat/c1");
  vi.stubGlobal("EventSource", FakeEventSource);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  FakeEventSource.instances = [];
});

describe("the / menu", () => {
  it("lists the agent's skills first, sorted, with tags and the argument hint; then the connector prompts", async () => {
    const calls = api({
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
    });
    await renderChatRoute();
    await screen.findByText("hi");
    typeComposer("/");
    const dialog = await menu();
    await within(dialog).findByText("fix-issue");
    // one heading per source (project root §4.6): the library's, then the plugins'
    expect(headingsOf(dialog)).toEqual([
      en.chat.skillSource.platform,
      en.chat.skillSource.plugin,
      "Docs",
      en.chat.commandsGroup,
    ]);
    // names without a leading `/` (spec §3), the argument hint, then the tags and description
    expect(optionTexts(dialog)).toEqual([
      "fix-issue[issue-number]Fix a GitHub issue",
      `release-check${en.chat.skillTag.manual} · Run the release checks`,
      `review[path]${en.chat.skillTag.fork} · Review in a sub-agent`,
      // a plugin's skill names its plugin
      "brainstormingsuperpowers · Think before building",
      // a prompt leads with its connector's mark (no icon here: the initial)
      "DsummarizeSummarize a topic",
      // the built-in command closes the `/` menu, after the agent's skills and prompts
      `compact${en.chat.compactCommandHint}`,
    ]);
    // the textarea stays the combobox driving the list
    expect(input().getAttribute("aria-expanded")).toBe("true");
    // loaded for the conversation's agent, with the conversation (its trial drafts)
    expect(calls.some((c) => c.url === `${INVOCABLE}?conversationId=c1`)).toBe(true);
  });

  it("typing narrows the list; /superpowers:brainstorming finds brainstorming", async () => {
    api({ [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }) });
    await renderChatRoute();
    await screen.findByText("hi");
    typeComposer("/");
    await within(await menu()).findByText("fix-issue");
    // the query is the composer text after the trigger (no search box of its own)
    typeComposer("fix");
    expect(optionTexts(await menu())).toEqual(["fix-issue[issue-number]Fix a GitHub issue"]);
    clearComposer();
    typeComposer("/superpowers:brain");
    expect(optionTexts(await menu())).toEqual(["brainstormingsuperpowers · Think before building"]);
  });

  it("picking a skill inserts its token; the text after it is sent as its arguments", async () => {
    const calls = api({
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
      [`POST ${BASE}/messages`]: () => json(202, { event: invocation(2) }),
    });
    await renderChatRoute();
    await screen.findByText("hi");
    const user = userEvent.setup();
    typeComposer("/");
    await user.click(await screen.findByRole("option", { name: /^fix-issue/ }));
    // the trigger and query gave way to the token (and the space after it)
    expect(draftText()).toBe("/fix-issue ");
    expect(skillToken("fix-issue")).not.toBeNull();
    // the argument hint is ghost text after the lone token
    expect(argumentHint()).toBe("[issue-number]");
    sendComposer("123");
    await vi.waitFor(() => expect(posts(calls, `${BASE}/messages`)).toHaveLength(1));
    const post = posts(calls, `${BASE}/messages`);
    expect(sentMessage(post[0] as Call)).toEqual({ text: "123", skill: { name: "fix-issue" } });
    // sent: the token is gone
    await vi.waitFor(() => expect(skillToken("fix-issue")).toBeNull());
  });

  it("restores the picked skill with its token even when the list changed", async () => {
    let answer: (r: Response) => void = () => {};
    const calls = api({
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
      [`POST ${BASE}/messages`]: () =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        }),
    });
    const { client } = await renderChatRoute();
    await screen.findByText("hi");
    const user = userEvent.setup();
    typeComposer("/");
    await user.click(await screen.findByRole("option", { name: /^fix-issue/ }));
    sendComposer();
    await vi.waitFor(() => expect(posts(calls, `${BASE}/messages`)).toHaveLength(1));
    typeComposer("/");
    await user.click(await screen.findByRole("option", { name: /^release-check/ }));
    await act(async () => {
      client.setQueryData(keys.org("o1").invocableSkills("ag1", "c1", undefined), []);
      answer(json(400, { error: { code: "validation_failed", message: "invalid" } }));
    });
    await vi.waitFor(() => expect(skillToken("fix-issue")).not.toBeNull());
    expect(argumentHint()).toBe("[issue-number]");
  });

  it("a skill without arguments can be sent with its token alone; Backspace removes the token", async () => {
    const calls = api({
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
      [`POST ${BASE}/messages`]: () =>
        json(202, {
          event: invocation(2, "x", skillRecord({ name: "release-check", arguments: "" })),
        }),
    });
    await renderChatRoute();
    await screen.findByText("hi");
    const user = userEvent.setup();
    typeComposer("/");
    await user.click(await screen.findByRole("option", { name: /^release-check/ }));
    // the space after the token, then the token itself as one unit
    backspaceComposer();
    pressComposer("Backspace");
    await vi.waitFor(() => expect(skillToken("release-check")).toBeNull());
    typeComposer("/");
    await user.click(await screen.findByRole("option", { name: /^release-check/ }));
    await user.click(screen.getByRole("button", { name: en.chat.send }));
    expect(sentMessage(posts(calls, `${BASE}/messages`)[0] as Call)).toEqual({
      text: "",
      skill: { name: "release-check" },
    });
  });
});

describe("a lone /", () => {
  it("is never sent as a message", async () => {
    const calls = api({
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
      [`POST ${BASE}/messages`]: echo,
    });
    await renderChatRoute();
    await screen.findByText("hi");
    pasteComposer("/");
    pressComposer("Enter");
    await new Promise((r) => setTimeout(r, 50));
    expect(posts(calls, `${BASE}/messages`)).toHaveLength(0);
  });

  it("with no skills and no prompts the menu explains why and links an editor to the agent's skills", async () => {
    api({
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
      [`GET ${INVOCABLE}`]: () => json(200, { skills: [] }),
      [`GET ${ORG}/connectors/prompts`]: () => json(200, { prompts: [], unavailable: [] }),
    });
    await renderChatRoute();
    await screen.findByText("hi");
    typeComposer("/");
    const dialog = await menu();
    expect(await within(dialog).findByText(en.chat.noInvocable)).toBeTruthy();
    // The owner of the agent can edit it: the next step is its skills section
    const link = within(dialog).getByRole("link", { name: en.chat.noInvocableAction });
    expect(link.getAttribute("href")).toBe("/agents/ag1?s=skills");
  });

  it.each(["en"] as const)(
    "someone who cannot edit the agent reads the explanation without a link (%s)",
    async (locale) => {
      const m = { zh, en }[locale].chat;
      api({
        [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
        [`GET ${INVOCABLE}`]: () => json(200, { skills: [] }),
        [`GET ${ORG}/connectors/prompts`]: () => json(200, { prompts: [], unavailable: [] }),
      });
      // a member who does not own the agent (owned by a1)
      await renderChatRoute({
        locale,
        me: {
          account: {
            id: "a2",
            displayName: "Mia",
            email: null,
            isSuperAdmin: false,
            avatarUrl: null,
            avatarSource: null,
          },
          via: "session",
          currentOrgId: "o1",
          memberships: [{ orgId: "o1", slug: "acme", name: "Acme", role: "member" }],
          canCreateOrg: true,
        },
      });
      await screen.findByText("hi");
      typeComposer("/");
      const dialog = await menu();
      expect(await within(dialog).findByText(m.noInvocableReadOnly)).toBeTruthy();
      expect(within(dialog).queryByRole("link")).toBeNull();
    },
  );
});

describe("typed /name", () => {
  it("/fix-issue 7 without the menu is sent as an invocation; /nope 7 and /etc/hosts as text", async () => {
    const calls = api({
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
      [`POST ${BASE}/messages`]: echo,
    });
    await renderChatRoute();
    await screen.findByText("hi");
    // pasted, so the menu never opens
    pasteComposer("/fix-issue 7");
    pressComposer("Enter");
    await vi.waitFor(() => expect(posts(calls, `${BASE}/messages`)).toHaveLength(1));
    pasteComposer("/nope 7");
    pressComposer("Enter");
    await vi.waitFor(() => expect(posts(calls, `${BASE}/messages`)).toHaveLength(2));
    pasteComposer("/etc/hosts");
    pressComposer("Enter");
    await vi.waitFor(() => expect(posts(calls, `${BASE}/messages`)).toHaveLength(3));
    pasteComposer("/superpowers:brainstorming  a b ");
    pressComposer("Enter");
    await vi.waitFor(() => expect(posts(calls, `${BASE}/messages`)).toHaveLength(4));
    expect(posts(calls, `${BASE}/messages`).map((c) => sentMessage(c))).toEqual([
      { text: "7", skill: { name: "fix-issue" } },
      { text: "/nope 7" },
      { text: "/etc/hosts" },
      { text: "a b", skill: { name: "superpowers:brainstorming" } },
    ]);
  });
});

describe("a typed /name from a stale list", () => {
  it("refused with skill.not_invocable: the list is read again and the draft is sent as text (spec §3.2)", async () => {
    const calls = api({
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
      [`POST ${BASE}/messages`]: (c) =>
        (bodyOf(c) as { skill?: unknown }).skill !== undefined
          ? json(400, {
              error: {
                code: "skill.not_invocable",
                message: "not invocable",
                details: [{ reason: "not_found" }],
              },
            })
          : echo(c),
    });
    const { calls: server } = await renderChatRoute();
    await screen.findByText("hi");
    // the first list comes with the server's snapshot
    expect(server.filter((c) => c.url.split("?")[0] === INVOCABLE)).toHaveLength(1);
    pasteComposer("/fix-issue 7");
    pressComposer("Enter");
    await vi.waitFor(() => expect(posts(calls, `${BASE}/messages`)).toHaveLength(2));
    const sent = posts(calls, `${BASE}/messages`);
    expect(sent.map(sentMessage)).toEqual([
      { text: "7", skill: { name: "fix-issue" } },
      { text: "/fix-issue 7" },
    ]);
    const ids = sent.map((c) => (bodyOf(c) as { clientMessageId: string }).clientMessageId);
    expect(ids[0]).not.toBe(ids[1]);
    // the refusal reads the list again in the browser
    await vi.waitFor(() =>
      expect(
        calls.filter((c) => c.method === "GET" && c.url.split("?")[0] === INVOCABLE),
      ).toHaveLength(1),
    );
    await vi.waitFor(() => expect(draftText()).toBe(""));
  });
});

describe("a pending send", () => {
  it("the composer clears at once; text typed while the send is pending is kept when it returns", async () => {
    let release: (() => void) | undefined;
    const calls = api({
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
      [`POST ${BASE}/messages`]: (c) =>
        new Promise<Response>((resolve) => {
          release = () => resolve(echo(c));
        }),
    });
    await renderChatRoute();
    await screen.findByText("hi");
    pasteComposer("first");
    pressComposer("Enter");
    // cleared before the kernel answers (conversation send spec §2.1)
    expect(draftText()).toBe("");
    await vi.waitFor(() => expect(posts(calls, `${BASE}/messages`)).toHaveLength(1));
    // typed after the send left, before it returns
    pasteComposer("and then");
    release?.();
    await new Promise((r) => setTimeout(r, 20));
    expect(draftText()).toBe("and then");
    // a draft replaced while pending stays whole
    clearComposer();
    pasteComposer("second");
    pressComposer("Enter");
    await vi.waitFor(() => expect(posts(calls, `${BASE}/messages`)).toHaveLength(2));
    clearComposer();
    pasteComposer("other");
    release?.();
    await vi.waitFor(() =>
      expect(posts(calls, `${BASE}/messages`).map(sentMessage)).toEqual([
        { text: "first" },
        { text: "second" },
      ]),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(draftText()).toBe("other");
  });
});

describe("an invocation while running", () => {
  it("↵ while running posts the invocation as a message; the pending bubble shows the chip", async () => {
    let answer: (r: Response) => void = () => {};
    const calls = api({
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi"), runStarted(2)] }),
      [`POST ${BASE}/messages`]: () =>
        new Promise<Response>((r) => {
          answer = r;
        }),
    });
    await renderChatRoute();
    await screen.findByText("hi");
    const user = userEvent.setup();
    typeComposer("/");
    await user.click(await screen.findByRole("option", { name: /^fix-issue/ }));
    sendComposer("9");
    await vi.waitFor(() => expect(posts(calls, `${BASE}/messages`)).toHaveLength(1));
    expect(sentMessage(posts(calls, `${BASE}/messages`)[0] as Call)).toEqual({
      text: "9",
      skill: { name: "fix-issue" },
    });
    expect(posts(calls, `${BASE}/queue`)).toHaveLength(0);
    expect(document.querySelector('[data-pending] [data-part="bubble-skill"]')?.textContent).toBe(
      "/fix-issue",
    );
    await act(async () => answer(json(202, { event: invocation(3) })));
  });

  it("a typed /name args with ↵ while running posts the invocation", async () => {
    const calls = api({
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi"), runStarted(2)] }),
      [`POST ${BASE}/messages`]: () => json(202, { event: invocation(3) }),
    });
    await renderChatRoute();
    await screen.findByText("hi");
    pasteComposer("/fix-issue 9");
    pressComposer("Enter");
    await vi.waitFor(() => expect(posts(calls, `${BASE}/messages`)).toHaveLength(1));
    expect(sentMessage(posts(calls, `${BASE}/messages`)[0] as Call)).toEqual({
      text: "9",
      skill: { name: "fix-issue" },
    });
    expect(posts(calls, `${BASE}/queue`)).toHaveLength(0);
  });
});

describe("a leftover queued invocation", () => {
  it("shows the chip; paused because its skill can no longer be invoked, it says so", async () => {
    api({
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
      [`GET ${BASE}/queue`]: () =>
        json(200, {
          items: [
            {
              id: "q1",
              text: "9",
              files: [],
              attachments: [],
              clientMessageId: "cm",
              model: null,
              effort: null,
              createdAt: "2026-10-26T06:00:00.000Z",
              position: 1,
              skill: { name: "fix-issue", arguments: "9", mode: "inline" },
            },
          ],
          paused: true,
          pauseReason: "skill_not_invocable",
        }),
    });
    await renderChatRoute({ locale: "zh" });
    expect(await screen.findByText(zh.chat.queuePaused.skill_not_invocable)).toBeTruthy();
    expect(screen.queryByText(/运行已停止/)).toBeNull();
    expect(
      document.querySelector('[data-leftover="q1"] [data-part="bubble-skill"]')?.textContent,
    ).toBe("/fix-issue");
  });
});

describe("the invocation in the thread", () => {
  it("the bubble shows the chip and the arguments; the disclosure holds what was sent", async () => {
    api({ [`GET ${BASE}/events`]: () => json(200, { events: [invocation(1)] }) });
    await renderChatRoute();
    const bubble = await vi.waitFor(() => {
      const b = document.querySelector('[data-entry="user"] [data-part="bubble"]');
      if (!b) throw new Error("no bubble");
      return b;
    });
    expect(bubble.querySelector('[data-part="bubble-skill"]')?.textContent).toBe("/fix-issue");
    expect(bubble.textContent).toBe("/fix-issue123");
    expect(screen.queryByText(/Fix GitHub issue 123/)).toBeNull();
    await userEvent.setup().click(screen.getByRole("button", { name: en.chat.skillInstructions }));
    expect(screen.getByText(/Fix GitHub issue 123/).textContent).toBe(RENDERED);
  });

  it("a fork: the sub-agent row under the bubble, then the report, then the reply", async () => {
    const fork = invocation(
      1,
      'The user ran the skill "review" in a sub-agent (general-purpose) with /review src. …',
      skillRecord({
        name: "review",
        arguments: "src",
        mode: "fork",
        agentType: "general-purpose",
      }),
    );
    api({
      [`GET ${BASE}/events`]: () =>
        json(200, {
          events: [
            fork,
            runStarted(2),
            ev(3, "subagent_dispatched", {
              step: 0,
              callId: "skill-1",
              subagentId: "child-1",
              childRunId: "cr1",
              agentType: "general-purpose",
              description: "review",
              resumed: false,
              model: { provider: "model-fake", model: "fake-1" },
              invokedSeq: 1,
            }),
            ev(4, "subagent_finished", {
              subagentId: "child-1",
              childRunId: "cr1",
              callId: "skill-1",
              status: "completed",
              toolCalls: 2,
              durationMs: 1200,
              usage: {
                inputTokens: 1,
                outputTokens: 1,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
              },
            }),
            ev(5, "skill_fork_result", {
              invokedSeq: 1,
              subagentId: "child-1",
              childRunId: "cr1",
              text: 'Report from the sub-agent that ran the skill "review":\n\nLooks good.',
            }),
            ev(6, "assistant_message", {
              step: 1,
              content: [{ type: "text", text: "The review found nothing." }],
              stopReason: "end_turn",
            }),
          ],
        }),
    });
    await renderChatRoute();
    await screen.findByText("The review found nothing.");
    const kinds = [...document.querySelectorAll("[data-entry]")].map((e) =>
      e.getAttribute("data-entry"),
    );
    // the fork's one foreground sub-agent is a step of a process block (process blocks §10.3)
    expect(kinds).toEqual(["user", "process", "skill-report", "prose"]);
    const bubble = document.querySelector('[data-entry="user"] [data-part="bubble"]');
    expect(bubble?.textContent).toBe("/reviewsrc");
    const row = document.querySelector('[data-entry="process"]') as HTMLElement;
    const user = userEvent.setup();
    await user.click(within(row).getByRole("button", { expanded: false }));
    // the fork's child as one line: "Sub-agent review · 2 tools"
    const line = row.querySelector(
      '[data-part="rail-step"] [data-part="tool-line"]',
    ) as HTMLElement;
    expect(line.textContent).toContain("Sub-agent");
    expect(line.textContent).toContain("review");
    expect(line.textContent).toContain("2 tools");
    const report = document.querySelector('[data-entry="skill-report"]') as HTMLElement;
    expect(within(report).queryByText(/Looks good/)).toBeNull();
    await user.click(within(report).getByRole("button", { name: en.chat.skillReport }));
    expect(within(report).getByText(/Looks good/)).toBeTruthy();
  });

  it("a plain message absorbed into a later fork's run waits for the sub-agent, not stuck", async () => {
    const fork = invocation(
      2,
      "lead",
      skillRecord({ name: "review", arguments: "", mode: "fork", agentType: "general-purpose" }),
    );
    api({
      [`GET ${BASE}/events`]: () =>
        json(200, {
          events: [
            userMsg(1, "also check the docs"),
            fork,
            runStarted(3),
            ev(4, "subagent_dispatched", {
              step: 0,
              callId: "skill-2",
              subagentId: "child-1",
              childRunId: "cr1",
              agentType: "general-purpose",
              description: "review",
              resumed: false,
              model: { provider: "model-fake", model: "fake-1" },
              invokedSeq: 2,
            }),
          ],
        }),
    });
    await renderChatRoute();
    const plain = (await screen.findByText("also check the docs")).closest(
      "[data-entry]",
    ) as HTMLElement;
    expect(plain.textContent).toContain(en.chat.skillWaits.replace("{skill}", "/review"));
    // the fork's own bubble carries no such note
    const bubbles = document.querySelectorAll('[data-entry="user"]');
    expect(bubbles[1]?.textContent).not.toContain(en.chat.skillWaits.replace("{skill}", "/review"));
  });

  it("a sub-agent's task message is a task, never a person's invocation (batch 3 ruling)", async () => {
    params.conversationId = "c1";
    api({
      [`GET ${BASE}/events`]: () =>
        json(200, {
          events: [
            userMsg(1, "Review src.", {
              skill: skillRecord({ name: "review", mode: "fork" }),
              dispatch: { parentConversationId: "p1", parentRunId: "pr", callId: "skill-1" },
            }),
          ],
        }),
    });
    await renderChatRoute();
    await vi.waitFor(() => expect(document.querySelector('[data-entry="task"]')).not.toBeNull());
    expect(document.querySelector('[data-part="bubble-skill"]')).toBeNull();
  });
});

describe("a new conversation", () => {
  it("lists the picked agent's skills without a conversation and sends the first message with the skill", async () => {
    resetNavigation("/");
    const calls = api({
      [`GET ${ORG}/conversations/groups`]: () => json(200, { groups: [] }),
      [`POST ${ORG}/conversations/first-message`]: () =>
        json(201, { conversation: CONV().conversation, event: invocation(1) }),
    });
    await renderRouteWithCache("/", {
      [`GET ${ORG}/agents`]: () => json(200, AGENTS),
      [`GET ${ORG}/models`]: () => json(200, MODELS),
      [`GET ${ORG}/devices`]: () => json(200, DEVICES),
      [`GET ${ORG}/conversation-targets`]: () => json(200, { targets: [] }),
      ...noProjects(),
      [`GET ${ORG}/conversations/groups`]: () => json(200, { groups: [] }),
      [`GET ${ORG}/files/limits`]: () => json(200, LIMITS),
    });
    expect(input().getAttribute("contenteditable")).toBe("true");
    const user = userEvent.setup();
    typeComposer("/");
    await user.click(await screen.findByRole("option", { name: /^fix-issue/ }));
    sendComposer("123");
    await vi.waitFor(() =>
      expect(posts(calls, `${ORG}/conversations/first-message`)).toHaveLength(1),
    );
    expect(
      (bodyOf(posts(calls, `${ORG}/conversations/first-message`)[0]) as { message: unknown })
        .message,
    ).toMatchObject({ text: "123", skill: { name: "fix-issue" } });
    expect(calls.some((c) => c.url === INVOCABLE)).toBe(true);
    act(() => {});
  });

  it("a typed /name resolves before the composer clears, then the pending bubble shows with it (review fix 4)", async () => {
    resetNavigation("/");
    let answer: (r: Response) => void = () => {};
    const calls = api({
      [`GET ${ORG}/conversations/groups`]: () => json(200, { groups: [] }),
      [`GET ${INVOCABLE}`]: () =>
        new Promise<Response>((r) => {
          answer = r;
        }),
      [`POST ${ORG}/conversations/first-message`]: () => new Promise<Response>(() => {}),
    });
    await renderRouteWithCache("/", {
      [`GET ${ORG}/agents`]: () => json(200, AGENTS),
      [`GET ${ORG}/models`]: () => json(200, MODELS),
      [`GET ${ORG}/devices`]: () => json(200, DEVICES),
      [`GET ${ORG}/conversation-targets`]: () => json(200, { targets: [] }),
      ...noProjects(),
      [`GET ${ORG}/conversations/groups`]: () => json(200, { groups: [] }),
      [`GET ${ORG}/files/limits`]: () => json(200, LIMITS),
    });
    pasteComposer("/fix-issue 7");
    pressComposer("Enter");
    await vi.waitFor(() => expect(calls.some((c) => c.url === INVOCABLE)).toBe(true));
    // still resolving: the text stays, nothing pending yet
    expect(draftText()).toBe("/fix-issue 7");
    expect(document.querySelector("[data-pending]")).toBeNull();
    await act(async () => answer(json(200, SKILLS)));
    await vi.waitFor(() => expect(document.querySelector("[data-pending]")).not.toBeNull());
    expect(draftText()).toBe("");
    const pending = document.querySelector("[data-pending]") as HTMLElement;
    expect(pending.querySelector('[data-part="bubble-skill"]')?.textContent).toBe("/fix-issue");
    expect(posts(calls, `${ORG}/conversations/first-message`)).toHaveLength(1);
  });
});

describe("quick actions in a conversation under way", () => {
  const withQuick = () => ({
    agents: AGENTS.agents.map((a) =>
      a.id === "ag1"
        ? {
            ...a,
            profile: {
              ...a.profile,
              quickActions: [
                { title: "Weekly report", body: "Turn this week's work into a report" },
              ],
            },
          }
        : a,
    ),
  });

  it("the agent's quick actions sit in the composer and fill it", async () => {
    api({
      [`GET ${ORG}/agents`]: () => json(200, withQuick()),
      [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
    });
    await renderChatRoute();
    await screen.findByText("hi");
    const user = userEvent.setup();
    const zap = await screen.findByRole("button", { name: "Common tasks" });
    await user.click(zap);
    await user.click(await screen.findByRole("menuitem", { name: "Weekly report" }));
    await vi.waitFor(() =>
      expect(input().textContent).toContain("Turn this week's work into a report"),
    );
  });

  it("an agent without quick actions shows no button", async () => {
    api({ [`GET ${BASE}/events`]: () => json(200, { events: [userMsg(1, "hi")] }) });
    await renderChatRoute();
    await screen.findByText("hi");
    expect(screen.queryByRole("button", { name: "Common tasks" })).toBeNull();
  });
});
