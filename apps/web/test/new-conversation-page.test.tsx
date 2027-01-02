import {
  DesignProvider,
  type LinkComponent,
  Sidebar,
  type SidebarProps,
} from "@capybara-hq/design";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { useConversationGroups } from "../src/components/shell/conversations";
import type { AgentProfile } from "../src/lib/agents";
import type { LibraryFileView } from "../src/lib/library-files";
import { agentsQuery } from "../src/lib/query/agents";
import { devicesQuery } from "../src/lib/query/devices";
import { keys } from "../src/lib/query/keys";
import { conversationGroupsQuery } from "../src/lib/query/shell";
import { conversationTargetsQuery } from "../src/lib/query/targets";
import { onboardingConversationPath } from "../src/lib/routes";
import { bodyOf, json, stubApi } from "./support/api";
import {
  appendTokens,
  draftSegments,
  draftText,
  sendComposer,
  typeComposer,
} from "./support/composer";
import {
  CONV,
  DEVICES,
  ENV_SANDBOX,
  envView,
  ev,
  FakeEventSource,
  LIMITS,
  MODELS,
  noProjects,
  permissionPreview,
  permissionsView,
  renderChatRoute,
  snapshotDefaults,
  userMsg,
} from "./support/conversation";
import { Link, resetNavigation, router } from "./support/navigation";
import { grantRoutes } from "./support/owner";
import {
  hydrateRouteWithCache,
  preloadRoute,
  renderRouteEmptyCache,
  renderRouteWithCache,
  testQueryClient,
} from "./support/query";
import { expectNoFirstPaintFetch } from "./support/server";
import { stubPointer, stubWindowWidth } from "./support/width";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
vi.mock("next/navigation", () => ({
  useParams: () => ({ conversationId: "c1" }),
  useSearchParams: () => new URLSearchParams(),
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));

const ORG = "/api/v1/orgs/o1";

const agent = (id: string, name: string, profile: Partial<AgentProfile> = {}) => ({
  id,
  orgId: "o1",
  ownerAccountId: "a1",
  visibility: "org",
  currentVersion: 1,
  definition: {
    name,
    instructions: "x",
    model: { provider: "model-fake", model: "fake-1" },
    fallback: null,
  },
  profile: {
    avatar: { kind: "preset", id: "fox" },
    description: "",
    quickActions: [],
    updatedAt: "2026-11-01T00:00:00.000Z",
    ...profile,
  },
  updatedAt: "2026-10-26T06:00:00.000Z",
});

const qa = (title: string) => ({ title, body: `${title} body` });

/** Seven agents: Beta and Alpha were talked to last (in that order), the rest go by name. */
const AGENTS = {
  agents: [
    agent("ag1", "Alpha", { quickActions: [qa("Summarize"), qa("Translate")] }),
    agent("ag2", "Beta", {
      quickActions: [qa("Plan"), qa("Review"), qa("Draft"), qa("Polish"), qa("Ship")],
    }),
    agent("ag3", "Gamma"),
    agent("ag4", "Delta"),
    agent("ag5", "Epsilon"),
    agent("ag6", "Zeta"),
    agent("ag7", "Eta"),
  ],
};

const GROUPS = {
  recentAgentIds: ["ag2", "ag1"],
  groups: [],
  next: null,
};

const routes = (agents: unknown = AGENTS, groups: unknown = GROUPS) => ({
  [`GET ${ORG}/files/limits`]: () => json(200, LIMITS),
  [`GET ${ORG}/agents`]: () => json(200, agents),
  [`GET ${ORG}/models`]: () => json(200, MODELS),
  [`GET ${ORG}/devices`]: () => json(200, DEVICES),
  [`GET ${ORG}/conversation-targets`]: () => json(200, { targets: [] }),
  ...noProjects(),
  [`GET ${ORG}/conversations/groups`]: () => json(200, groups),
});

const input = () => screen.getByLabelText(en.chat.inputLabel, { selector: "[contenteditable]" });
/*
 * The agent row, the zap button and its menu are found with selectors on their accessible names
 * (`aria-label`), not role queries by name: those compute the accessible name of every candidate on
 * the whole page, and these helpers run several times per case, polling in waits (#1582).
 */
const row = () =>
  document.querySelector<HTMLElement>('[role="group"][aria-label="Choose an agent"]');
/** The quick actions: a zap button in the composer's control row (spec §6.16.27). */
const quick = () => document.querySelector<HTMLElement>('button[aria-label="Common tasks"]');
/** Opens the quick actions menu and reads its titles, then closes it with Escape. */
async function titles(user: ReturnType<typeof userEvent.setup>) {
  await user.click(quick() as HTMLElement);
  const menu = await vi.waitFor(() => {
    const open = document.querySelector<HTMLElement>('[role="menu"][aria-label="Common tasks"]');
    if (open === null) throw new Error("the quick actions menu is not open");
    return open;
  });
  const out = [...menu.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent);
  await user.keyboard("{Escape}");
  await vi.waitFor(() => expect(document.querySelector('[role="menu"]')).toBeNull());
  return out;
}
/** Picks a quick action from the zap menu. */
async function pick(user: ReturnType<typeof userEvent.setup>, title: string) {
  await user.click(quick() as HTMLElement);
  await user.click(await screen.findByRole("menuitem", { name: title }));
}

// The routes' page modules load outside the 5 s per-test timeout: the first test rendering a
// route does not pay Vite's cold transform under parallel load (issue #1582).
beforeAll(() => preloadRoute("/", "/agents", "/onboarding/unknown"));

beforeEach(() => {
  resetNavigation("/");
  vi.stubGlobal("EventSource", FakeEventSource);
  // 09:00 local: the morning set; the first line of it
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 10, 4, 9, 0, 0));
  vi.spyOn(Math, "random").mockReturnValue(0);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  FakeEventSource.instances = [];
});

describe("the new conversation page (agent profile design §4)", () => {
  it("the page shows a greeting for the bucket, the agents row and the first agent's quick actions", async () => {
    expectNoFirstPaintFetch();
    const { container } = await renderRouteWithCache("/", routes());
    // picked after mount: the morning's first line with the person's name
    expect(
      await screen.findByRole("heading", {
        name: String(en.chat.greeting.morning[0]).replace("{name}", "Grant"),
      }),
    ).toBeTruthy();
    expect(screen.getByText(en.chat.greeting.sub)).toBeTruthy();
    // most recent conversation per agent first, then by name; 5 then More +2
    const chips = within(row() as HTMLElement).getAllByRole("button");
    expect(chips.map((c) => c.textContent?.trim())).toEqual([
      "Beta",
      "Alpha",
      "Delta",
      "Epsilon",
      "Eta",
      "More +2",
    ]);
    expect(chips[0]?.getAttribute("aria-pressed")).toBe("true");
    // Beta's quick actions: a zap button before the model, its menu lists all five
    const bar = container.querySelector('[data-part="composer-bar"]') as HTMLElement;
    expect(bar.contains(quick())).toBe(true);
    const parts = [...bar.children].map((e) => e.getAttribute("data-part"));
    expect(quick()?.parentElement?.getAttribute("data-part")).toBe("composer-extras");
    expect(parts.indexOf("composer-pickers")).toBeGreaterThan(parts.indexOf("composer-extras"));
    expect(await titles(userEvent.setup())).toEqual(["Plan", "Review", "Draft", "Polish", "Ship"]);
    // the composer has no agent picker; the model picker stays
    expect(bar.textContent).not.toContain("Beta");
    expect(input().getAttribute("aria-placeholder")).toBe("What should Beta do?");
    // top to bottom: greeting, agents, composer (no line of quick actions between them)
    const body = container.querySelector('[data-part="new-conversation-body"]') as HTMLElement;
    expect(body.querySelector('[data-part="quick-action"]')).toBeNull();
    const order = [body.querySelector("h2"), row(), input()] as HTMLElement[];
    for (let i = 1; i < order.length; i++) {
      expect(
        (order[i - 1] as HTMLElement).compareDocumentPosition(order[i] as HTMLElement) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    }
  });

  it("the model and effort menus carry no 'from the next message' note: nothing was sent yet", async () => {
    const { container } = await renderRouteWithCache("/", routes());
    await screen.findByRole("heading", {
      name: String(en.chat.greeting.morning[0]).replace("{name}", "Grant"),
    });
    const bar = container.querySelector('[data-part="composer-bar"]') as HTMLElement;
    const model = await within(bar).findByRole("button", {
      name: new RegExp(`^${en.chat.pickModel}: `),
    });
    await userEvent.setup().click(model);
    expect(await screen.findByRole("menu")).toBeTruthy();
    expect(screen.queryByText(en.chat.nextMessage)).toBeNull();
  });

  it("selecting another agent switches the quick actions and the composer's agent", async () => {
    const calls = stubApi({
      [`POST ${ORG}/conversations/first-message`]: () =>
        json(201, {
          ...CONV("c9", { agentId: "ag1" }),
          event: userMsg(1, "go"),
          events: [userMsg(1, "go")],
        }),
    });
    await renderRouteWithCache("/", routes());
    const user = userEvent.setup();
    await user.click(within(row() as HTMLElement).getByRole("button", { name: "Alpha" }));
    expect(input().getAttribute("aria-placeholder")).toBe("What should Alpha do?");
    // the composer takes the focus, ready to type
    expect(document.activeElement).toBe(input());
    expect(await titles(user)).toEqual(["Summarize", "Translate"]);
    // an agent with no quick actions has no zap button; one picked in the panel focuses the composer
    await user.click(within(row() as HTMLElement).getByRole("button", { name: "More +2" }));
    await user.click(await screen.findByRole("option", { name: /Gamma/ }));
    expect(quick()).toBeNull();
    expect(input().getAttribute("aria-placeholder")).toBe("What should Gamma do?");
    await vi.waitFor(() => expect(document.activeElement).toBe(input()));
    await act(() => new Promise((r) => setTimeout(r, 10)));
    expect(document.activeElement).toBe(input());
    // the send goes to the selected agent
    await user.click(within(row() as HTMLElement).getByRole("button", { name: "Alpha" }));
    sendComposer("go");
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toMatchObject({ agentId: "ag1" });
  });

  it("while the agents load, the row draws placeholder chips and nothing is interactive", async () => {
    const { container } = await renderRouteEmptyCache("/", {
      ...routes(),
      [`GET ${ORG}/agents`]: () => new Promise<Response>(() => {}),
    });
    await vi.waitFor(() =>
      expect(container.querySelector('[data-part="agent-row"][data-loading="true"]')).toBeTruthy(),
    );
    const loading = container.querySelector('[data-part="agent-row"][data-loading="true"]');
    expect(loading?.querySelectorAll('[data-part="agent-chip"]').length).toBe(3);
    expect(within(loading as HTMLElement).queryAllByRole("button")).toEqual([]);
    expect(container.querySelector('[aria-busy="true"]')).toBeTruthy();
  });

  it("one usable agent: no row", async () => {
    expectNoFirstPaintFetch();
    await renderRouteWithCache(
      "/",
      routes({ agents: [AGENTS.agents[0]] }, { groups: [], next: null }),
    );
    await screen.findByRole("heading", { name: /Grant/ });
    expect(row()).toBeNull();
    // nothing to choose: the line under the greeting names the agent instead of "pick one"
    expect(screen.getByText("Start a conversation with Alpha")).toBeTruthy();
    expect(screen.queryByText(en.chat.greeting.sub)).toBeNull();
    expect(await titles(userEvent.setup())).toEqual(["Summarize", "Translate"]);
    expect(input().getAttribute("aria-placeholder")).toBe("What should Alpha do?");
  });

  it("picking a quick action fills the composer and leaves the focus in it", async () => {
    expectNoFirstPaintFetch();
    await renderRouteWithCache("/", routes());
    const user = userEvent.setup();
    typeComposer("my draft");
    await pick(user, "Review");
    expect(draftText()).toBe("Review body");
    // the menu closes and leaves the focus in the composer it filled
    expect(screen.queryByRole("menu")).toBeNull();
    await vi.waitFor(() => expect(document.activeElement).toBe(input()));
    await pick(user, "Plan");
    expect(draftText()).toBe("Plan body");
    // ⌘Z / Ctrl+Z back to the replaced draft is the editor's history (one undo step per fill),
    // covered by the design's editor tests: jsdom cannot drive Lexical's history here
  });

  it("an agent with avatar null shows its initial in the row, the cards, title bar and sidebar", async () => {
    const plain = {
      agents: [
        agent("ag1", "echo agent", { avatar: null }),
        agent("ag2", "Beta", { avatar: { kind: "preset", id: "owl" } }),
      ],
    };
    const initialIn = (el: Element | null) =>
      el?.querySelector('[data-part="avatar"][data-kind="initial"]')?.textContent;
    // the new conversation's agents row (24)
    expectNoFirstPaintFetch();
    await renderRouteWithCache("/", routes(plain, { groups: [], next: null }));
    const chip = within(row() as HTMLElement).getByRole("button", { name: "echo agent" });
    expect(initialIn(chip)).toBe("E");
    expect(
      within(row() as HTMLElement)
        .getByRole("button", { name: "Beta" })
        .querySelector('[data-part="avatar"]')
        ?.getAttribute("data-preset"),
    ).toBe("owl");
    cleanup();

    // the agent cards (40, ruling P4-15)
    await renderRouteWithCache("/agents", {
      [`GET ${ORG}/agents`]: () => json(200, plain),
      [`GET ${ORG}/members/directory`]: () => json(200, { members: [] }),
      [`GET ${ORG}/agent-templates`]: () => json(200, { templates: [] }),
      [`GET ${ORG}/components`]: () => json(200, { components: [] }),
    });
    const listRow = screen.getByText("echo agent").closest("li");
    expect(initialIn(listRow)).toBe("E");
    expect(listRow?.querySelector('[data-part="avatar"]')?.getAttribute("data-size")).toBe("40");
    cleanup();

    // the conversation title bar, next to the agent name (16)
    stubApi({
      [`GET ${ORG}/conversations/c1`]: () => json(200, CONV("c1")),
      [`GET ${ORG}/conversations/c1/events`]: () => json(200, { events: [userMsg(1, "hi")] }),
      [`GET ${ORG}/agents`]: () => json(200, plain),
    });
    const { container } = await renderChatRoute({ locale: "en" });
    await screen.findByText("hi");
    const nav = within(container.querySelector('[data-part="title-bar"]') as HTMLElement).getByRole(
      "navigation",
      { name: "Path" },
    );
    const link = within(nav).getByRole("link", { name: "echo agent" });
    expect(initialIn(link)).toBe("E");
    expect(link.querySelector('[data-part="avatar"]')?.getAttribute("data-size")).toBe("16");
    cleanup();

    // Mixed rows in one location keep their own icons without an agents query.
    const client = testQueryClient();
    const updatedAt = "2026-11-03T08:00:00.000Z";
    const rowAgent = (id: string, name: string, avatar: AgentProfile["avatar"] = null) => ({
      id: `c-${id}`,
      agent: { id, name, profile: { avatar, updatedAt } },
      title: name,
      createdAt: updatedAt,
      updatedAt,
    });
    client.setQueryData(conversationGroupsQuery("o1").queryKey, {
      groups: [
        {
          key: "abc",
          location: { kind: "unbound" },
          total: 3,
          next: null,
          conversations: [
            rowAgent("ag1", "echo agent"),
            rowAgent("ag2", "Beta", { kind: "preset", id: "owl" }),
            rowAgent("ag9", "gone agent"),
          ],
        },
      ],
      next: null,
    });
    stubApi({ [`GET ${ORG}/conversations/groups`]: () => new Promise<Response>(() => {}) });
    render(
      <QueryClientProvider client={client}>
        <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
          <DesignProvider locale="en" link={Link as LinkComponent}>
            <SidebarHarness />
          </DesignProvider>
        </NextIntlClientProvider>
      </QueryClientProvider>,
    );
    const head = (name: string) => screen.getByRole("link", { name });
    expect(initialIn(head("echo agent"))).toBe("E");
    expect(
      head("echo agent")?.querySelector('[data-part="avatar"]')?.getAttribute("data-size"),
    ).toBe("16");
    expect(head("Beta")?.querySelector('[data-part="avatar"]')?.getAttribute("data-preset")).toBe(
      "owl",
    );
    expect(initialIn(head("gone agent"))).toBe("G");
    // nothing read the agents for the sidebar
    expect(client.getQueryState(agentsQuery("o1").queryKey)).toBeUndefined();
  });
});

describe("?draft= (a setup guide's 让智能体协助)", () => {
  it("prefills the composer once and sends nothing until the person sends", async () => {
    const calls = stubApi(routes());
    const draft = "Help me finish setting up “Create the Slack app” for Acme Bot.\n\nSetup guide";
    await renderRouteWithCache(`/?draft=${encodeURIComponent(draft)}`, routes());
    await vi.waitFor(() => expect(draftText()).toBe(draft));
    // the page settled (its greeting is picked after mount); nothing but the person sends
    await screen.findByRole("heading", { name: /Grant/ });
    await act(async () => {});
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    expect(router.replace).not.toHaveBeenCalled();
    // the agent the home picks (the most recent one)
    expect(input().getAttribute("aria-placeholder")).toBe("What should Beta do?");
  });

  it("a blank draft leaves the composer empty", async () => {
    await renderRouteWithCache("/?draft=%20%20", routes());
    await vi.waitFor(() => expect(draftText()).toBe(""));
  });
});

describe("onboarding conversation drafts", () => {
  it("opens a checklist draft from home without sending and marks its source", async () => {
    const calls = stubApi(routes());
    const { navigate } = await renderRouteWithCache("/", routes());
    expect(screen.queryByText(en.chat.onboardingDraft)).toBeNull();
    const draft = en.shell.onboarding.draft.sandbox;
    await navigate(onboardingConversationPath("sandbox"));
    expect(await screen.findByText(en.chat.onboardingDraft)).toBeTruthy();
    await vi.waitFor(() => expect(draftText()).toBe(draft));
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    expect(router.replace).not.toHaveBeenCalled();
  });

  it.each([
    ["en", en],
    ["zh", zh],
  ] as const)(
    "hydrates a direct checklist link in %s without sending",
    async (locale, messages) => {
      const calls = stubApi(routes());
      const path = onboardingConversationPath("members");
      resetNavigation(path);
      const view = await hydrateRouteWithCache(path, routes(), { locale });
      try {
        expect(view.errors).toEqual([]);
        expect(view.html).toContain(messages.chat.onboardingDraft);
        expect(view.html).not.toContain("cb-composer-editor-placeholder");
        expect(draftText()).toBe(messages.shell.onboarding.draft.members);
        expect(calls.some((c) => c.method === "POST")).toBe(false);
      } finally {
        view.unmount();
      }
    },
  );

  it("returns not found for an unknown checklist step", async () => {
    await expect(renderRouteWithCache("/onboarding/unknown", routes())).rejects.toThrow(
      "NOT_FOUND",
    );
  });
});

describe("?files= (the Files detail action)", () => {
  const file = (id: string, name: string): LibraryFileView => ({
    id,
    name,
    contentType: "application/pdf",
    size: 2048,
    origin: "upload",
    agentId: null,
    sourceConversation: null,
    versions: 1,
    createdAt: "2026-11-01T00:00:00.000Z",
    previewable: null,
  });
  const report = file("f1", "report.pdf");
  const notes = file("f2", "notes.pdf");
  const details = (entry: LibraryFileView) =>
    json(200, { file: entry, conversations: [], versions: [] });
  const firstMessage = `${ORG}/conversations/first-message`;
  const sendResult = () =>
    json(201, {
      ...CONV("c9", { agentId: "ag2" }),
      event: userMsg(1, "Summarize"),
      events: [userMsg(1, "Summarize")],
    });
  const remove = (name: string) => screen.queryByRole("button", { name: `Remove ${name}` });

  it("resolves unique owned files and sends their IDs with the person's draft", async () => {
    const api = {
      ...routes(),
      [`GET ${ORG}/files/f1`]: () => details(report),
      [`GET ${ORG}/files/f2`]: () => details(notes),
      [`GET ${ORG}/files/denied`]: () => json(404, { code: "file.not_found" }),
      [`POST ${firstMessage}`]: sendResult,
    };
    const browser = stubApi(api);
    const { calls } = await renderRouteWithCache("/?files=f2,denied,f1,f2&draft=Summarize", api, {
      strict: true,
    });
    const strip = await screen.findByRole("group", { name: en.chat.files });
    expect(
      within(strip)
        .getAllByRole("button")
        .map((b) => b.getAttribute("aria-label")),
    ).toEqual(["Remove notes.pdf", "Remove report.pdf"]);
    expect(calls.filter((c) => c.url === `${ORG}/files/f2`)).toHaveLength(1);
    expect(browser.filter((c) => c.method === "POST")).toEqual([]);
    sendComposer();
    await vi.waitFor(() => {
      expect(browser.filter((c) => c.method === "POST").map((c) => c.url)).toEqual([firstMessage]);
    });
    expect(bodyOf(browser.find((c) => c.url === firstMessage))).toMatchObject({
      message: { text: "Summarize", files: ["f2", "f1"] },
    });
  });

  it("keeps edits and ignores a pending answer after the URL changes", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls = stubApi({
      ...routes(),
      [`GET ${ORG}/files/f1`]: async () => {
        await held;
        return details(report);
      },
      [`GET ${ORG}/files/f2`]: () => details(notes),
    });
    const { navigate, client } = await renderRouteWithCache("/", routes());
    await navigate("/?files=f1");
    await vi.waitFor(() => expect(calls.some((c) => c.url === `${ORG}/files/f1`)).toBe(true));
    sendComposer("my edit");
    expect(calls.some((c) => c.url === firstMessage)).toBe(false);
    await navigate("/?files=f2");
    expect(await screen.findByRole("button", { name: "Remove notes.pdf" })).toBeTruthy();
    await act(async () => release());
    await vi.waitFor(() =>
      expect(client.getQueryData(keys.org("o1").file("f1"))).toMatchObject({ file: report }),
    );
    expect(remove("report.pdf")).toBeNull();
    expect(draftText()).toBe("my edit");
  });

  it("keeps the @ selection inline when it names the same attachment", async () => {
    const api = {
      ...routes(),
      [`GET ${ORG}/files/limits`]: () => json(200, { ...LIMITS, maxPerMessage: 1 }),
      [`GET ${ORG}/files/f1`]: () => details(report),
      [`GET ${ORG}/files`]: () => json(200, { files: [report], next: null }),
      [`POST ${firstMessage}`]: sendResult,
    };
    const calls = stubApi(api);
    await renderRouteWithCache("/?files=f1", api);
    expect(await screen.findByRole("button", { name: "Remove report.pdf" })).toBeTruthy();
    typeComposer("see @");
    await userEvent.setup().click(await screen.findByRole("option", { name: /report\.pdf/ }));
    expect(draftText()).toBe("see @report.pdf ");
    expect(remove("report.pdf")).toBeNull();
    sendComposer();
    await vi.waitFor(() => expect(calls.some((c) => c.url === firstMessage)).toBe(true));
    const sent = bodyOf(calls.find((c) => c.url === firstMessage));
    expect(sent).toMatchObject({ message: { tokens: [{ type: "file", id: "f1" }] } });
    expect(sent).not.toHaveProperty("message.files");
  });

  it("applies a new URL seed to the draft restored after an in-flight send", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls = stubApi({
      ...routes(),
      [`GET ${ORG}/files/f1`]: () => details(report),
      [`POST ${firstMessage}`]: async () => {
        await held;
        return json(403, { code: "permission.denied" });
      },
    });
    const { navigate, client } = await renderRouteWithCache("/", routes());
    sendComposer("Summarize");
    await vi.waitFor(() => expect(calls.some((c) => c.url === firstMessage)).toBe(true));
    await navigate("/?files=f1");
    await vi.waitFor(() =>
      expect(client.getQueryData(keys.org("o1").file("f1"))).toMatchObject({ file: report }),
    );
    await act(async () => release());
    expect(await screen.findByRole("button", { name: "Remove report.pdf" })).toBeTruthy();
    expect(draftText()).toBe("Summarize");
  });

  it("keeps a removed library file out of a draft restored after a failed send", async () => {
    const api = {
      ...routes(),
      [`GET ${ORG}/files/f1`]: () => details(report),
      [`POST ${firstMessage}`]: () => json(403, { code: "permission.denied" }),
    };
    const calls = stubApi(api);
    await renderRouteWithCache("/?files=f1", api);
    await userEvent.setup().click(await screen.findByRole("button", { name: "Remove report.pdf" }));
    sendComposer("Summarize");
    await vi.waitFor(() => expect(draftText()).toBe("Summarize"));
    expect(remove("report.pdf")).toBeNull();
    expect(calls.filter((c) => c.method !== "GET").map((c) => c.url)).toEqual([firstMessage]);
  });
});

describe("the device picker (environments design §4.1)", () => {
  const picker = () =>
    screen.queryByRole("button", { name: new RegExp(`^${en.chat.pickDevice}: `) });
  const withDevices = (devices: unknown) => ({
    ...routes(),
    [`GET ${ORG}/devices`]: () => json(200, devices),
  });
  const send = async (text: string) => {
    const user = userEvent.setup();
    sendComposer(text);
    return user;
  };
  const createdAt = () =>
    json(201, {
      ...CONV("c9", { agentId: "ag2" }),
      event: userMsg(1, "go"),
      events: [userMsg(1, "go")],
    });

  it("sends the first message on an owner device without asking for a delegation by default", async () => {
    resetNavigation("/");
    const api = {
      ...withDevices({
        ...DEVICES,
        items: [envView("e1", "Laptop", { dialIn: true, online: true })],
      }),
      [`POST ${ORG}/conversations/first-message`]: createdAt,
    };
    const calls = stubApi(api);
    await renderRouteWithCache("/", api);
    await screen.findByRole("button", { name: /^Permissions: Request approval/ });
    await send("go");
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
    const writes = calls.filter((c) => c.method !== "GET");
    expect(writes.map((c) => c.url)).toEqual([`${ORG}/conversations/first-message`]);
    expect(bodyOf(writes[0])).toMatchObject({
      deviceId: "e1",
      permission: { profile: "request-approval" },
    });
  });

  const outcomes = ["sent", "retry", "conflict"];
  it.each(outcomes)(
    "switches to an auto mode without a dialog, then sends it (%s)",
    async (scenario) => {
      let attempts = 0;
      resetNavigation("/");
      const api = {
        ...withDevices({
          ...DEVICES,
          items: [envView("e1", "Laptop", { dialIn: true, online: true })],
        }),
        [`POST ${ORG}/conversations/first-message`]: () => {
          if (scenario === "conflict")
            return json(409, { error: { code: "conflict", message: "Changed" } });
          if (scenario === "retry" && attempts++ === 0) throw new TypeError("Failed to fetch");
          return createdAt();
        },
        [`GET ${ORG}/conversation-permission-preview?deviceId=e1`]: () =>
          json(200, permissionPreview({ deviceId: "e1", owner: true })),
        ...grantRoutes(`${ORG}/devices/e1`),
        [`POST ${ORG}/devices/e1/delegations`]: () => json(201, {}),
      };
      const calls = stubApi(api);
      await renderRouteWithCache("/", api);
      const pickerUser = userEvent.setup();
      await pickerUser.click(
        await screen.findByRole("button", { name: /^Permissions: Request approval/ }),
      );
      const item = await screen.findByRole("menuitemradio", { name: /^Approve for me/ });
      await vi.waitFor(() => expect(item.hasAttribute("disabled")).toBe(false));
      await pickerUser.click(item);
      // no dialog, nothing written, no inline scope line (no layout shift): the scope and the
      // way to the device page are inside the mode menu
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
      expect(screen.queryByText(en.owner.scopeSandbox)).toBeNull();
      expect(screen.queryByRole("link", { name: en.owner.manage })).toBeNull();
      await pickerUser.click(await screen.findByRole("button", { name: /^Permissions: Approve/ }));
      const menu = await screen.findByRole("menu");
      expect(within(menu).getByText(en.owner.scopeSandbox)).toBeTruthy();
      expect(
        within(menu).getByRole("menuitem", { name: en.chat.permission.manageDevice }),
      ).toBeTruthy();
      await pickerUser.keyboard("{Escape}");
      await send("go");
      const posts = () => calls.filter((c) => c.url.endsWith("first-message"));
      if (scenario === "conflict") {
        expect(await screen.findByText(en.errors.conflict)).toBeTruthy();
        expect(
          await screen.findByRole("button", { name: /^Permissions: Request approval/ }),
        ).toBeTruthy();
        expect(posts()).toHaveLength(1);
        expect(calls.filter((c) => c.method !== "GET")).toEqual(posts());
        return;
      }
      if (scenario === "retry") {
        await vi.waitFor(() =>
          expect(document.body.textContent).toContain(en.chat.firstSend.unconfirmed),
        );
        await pickerUser.click(input());
        await pickerUser.keyboard("{Enter}");
      }
      await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
      expect(bodyOf(posts()[0])).toMatchObject({
        permission: {
          profile: "approve-for-me",
          deviceGrant: {
            machineId: "m1",
            epoch: "enrolled",
            ceilingRevision: 1,
            expectedRevision: 0,
            scope: { kinds: [], directories: [], hosts: [], services: [], serviceScopes: {} },
          },
        },
      });
      expect(bodyOf(posts()[0])).not.toHaveProperty("permission.deviceGrant.outsideConsent");
      if (scenario === "retry") expect(posts()[1]?.body).toBe(posts()[0]?.body);
      expect(posts()).toHaveLength(scenario === "retry" ? 2 : 1);
      expect(calls.filter((c) => c.method !== "GET")).toEqual(posts());
    },
  );

  it("new conversation sends the chosen device", async () => {
    resetNavigation("/");
    const calls = stubApi({ [`POST ${ORG}/conversations/first-message`]: createdAt });
    await renderRouteWithCache("/", withDevices(DEVICES));
    const user = userEvent.setup();
    expect(picker()?.textContent).toContain(en.devices.personal);
    await user.click(picker() as HTMLElement);
    // the one whose provider is gone is listed but cannot be chosen
    const gone = await screen.findByRole("menuitemradio", { name: /Old box/ });
    expect(gone.hasAttribute("data-disabled")).toBe(true);
    expect(gone.textContent).toContain(en.devices.state.unavailable);
    await user.click(screen.getByRole("menuitemradio", { name: /Build box/ }));
    expect(picker()?.textContent).toContain("Build box");
    await send("go");
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toMatchObject({
      message: { text: "go" },
      deviceId: "e2",
    });
  });

  it("a first message with a library file picked by @ sends it as a file token", async () => {
    resetNavigation("/");
    const LIBRARY = `${ORG}/files`;
    const libraryFile = {
      id: "lf1",
      name: "report.pdf",
      contentType: "application/pdf",
      size: 1024,
      origin: "upload",
      agentId: null,
      sourceConversation: null,
      versions: 1,
      createdAt: "2026-11-01T08:00:00Z",
      previewable: null,
    };
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls = stubApi({
      [`POST ${ORG}/conversations/first-message`]: async () => {
        await held;
        return createdAt();
      },
      [`GET ${LIBRARY}`]: () => json(200, { files: [libraryFile], next: null }),
      [`GET ${ORG}/connectors`]: () => json(200, { connectors: [] }),
      [`GET ${ORG}/connectors/resources`]: () => json(200, { resources: [], unavailable: [] }),
    });
    const libraryReads = () =>
      calls.filter((c) => c.method === "GET" && c.url.split("?")[0] === LIBRARY);
    await renderRouteWithCache("/", routes());
    const user = userEvent.setup();
    typeComposer("@");
    await user.click(await screen.findByRole("option", { name: /report\.pdf/ }));
    expect(libraryReads()).toHaveLength(1);
    // a library file picked by @ is a file token in the sentence, not an upload
    expect(screen.getByRole("img", { name: "File: report.pdf" })).toBeTruthy();
    expect(document.querySelector('[data-part="lake"]')).not.toBeNull();
    sendComposer("go");
    await vi.waitFor(() => {
      const bubble = document.querySelector<HTMLElement>('[data-pending] [data-part="bubble"]');
      expect(bubble).not.toBeNull();
      expect(
        within(bubble as HTMLElement).getByRole("img", { name: "File: report.pdf" }),
      ).toBeTruthy();
      expect(bubble?.textContent).toContain("go");
      expect(document.querySelector('[data-part="lake"], [data-part="lake-mascot"]')).toBeNull();
    });
    await act(async () => release());
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
    const message = (bodyOf(calls.find((c) => c.method === "POST")) as { message: unknown })
      .message;
    expect(message).toMatchObject({
      text: "\uFFFC go",
      tokens: [{ type: "file", id: "lf1" }],
    });
    expect(message).not.toHaveProperty("files");
  });

  it("picker defaults to the last used device", async () => {
    resetNavigation("/");
    const calls = stubApi({ [`POST ${ORG}/conversations/first-message`]: createdAt });
    await renderRouteWithCache("/", withDevices({ ...DEVICES, lastUsedId: "e2" }));
    expect(picker()?.textContent).toContain("Build box");
    await send("go");
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toMatchObject({ deviceId: "e2" });
  });

  it("falls back to the default when the last used one is unavailable", async () => {
    resetNavigation("/");
    await renderRouteWithCache("/", withDevices({ ...DEVICES, lastUsedId: "e3" }));
    expect(picker()?.textContent).toContain(en.devices.personal);
  });

  it("a device whose files are lost is tagged and not preselected", async () => {
    resetNavigation("/");
    const lost = {
      ...DEVICES,
      items: DEVICES.items.map((e) => (e.id === "e2" ? { ...e, filesLost: true } : e)),
      lastUsedId: "e2",
    };
    await renderRouteWithCache("/", withDevices(lost));
    expect(picker()?.textContent).toContain(en.devices.personal);
    const user = userEvent.setup();
    await user.click(picker() as HTMLElement);
    const item = await screen.findByRole("menuitemradio", { name: /Build box/ });
    expect(item.hasAttribute("data-disabled")).toBe(true);
    expect(item.textContent).toContain(en.devices.state.filesLost);
  });

  it("picker disables an offline local device", async () => {
    resetNavigation("/");
    const devices = {
      ...DEVICES,
      items: [
        ...DEVICES.items,
        envView("d1", "Laptop", { dialIn: true, provider: "@local", online: true }),
        envView("d2", "Server", { dialIn: true, provider: "@local", online: false }),
      ],
      lastUsedId: "d2",
    };
    await renderRouteWithCache("/", withDevices(devices));
    // the last used one is offline: it is not preselected
    expect(picker()?.textContent).toContain(en.devices.personal);
    const user = userEvent.setup();
    await user.click(picker() as HTMLElement);
    const offline = await screen.findByRole("menuitemradio", { name: /Server/ });
    expect(offline.hasAttribute("data-disabled")).toBe(true);
    expect(offline.textContent).toContain(en.devices.state.offline);
    const online = screen.getByRole("menuitemradio", { name: /Laptop/ });
    expect(online.hasAttribute("data-disabled")).toBe(false);
    expect(online.textContent).toContain(en.devices.state.online);
  });

  it("the picker draws no daily auto / sandbox mark on local devices", async () => {
    resetNavigation("/");
    const sandbox = (outsideSandbox: boolean) => ({
      ...ENV_SANDBOX,
      network: "allowlist",
      outsideSandbox,
      layer: { network: "device", outsideSandbox: outsideSandbox ? null : "device" },
    });
    const local = { dialIn: true, provider: "@local", online: true };
    const devices = {
      ...DEVICES,
      items: [
        ...DEVICES.items,
        envView("d1", "Laptop", { ...local, sandbox: sandbox(true) }),
        envView("d2", "Server", { ...local, sandbox: sandbox(false) }),
      ],
    };
    await renderRouteWithCache("/", withDevices(devices));
    const user = userEvent.setup();
    await user.click(picker() as HTMLElement);
    const open = await screen.findByRole("menuitemradio", { name: /Laptop/ });
    const mark = (item: HTMLElement) => item.querySelector(".cb-badge");
    // the conversation's permission picker says what may run; the location picker names places
    expect(mark(open)).toBeNull();
    expect(mark(screen.getByRole("menuitemradio", { name: /Server/ }))).toBeNull();
    for (const item of screen.getAllByRole("menuitemradio")) {
      expect(item.textContent).not.toMatch(/\b(Auto|Sandbox)\b/);
    }
  });

  it("without a cloud sandbox the picker still lists the local devices", async () => {
    resetNavigation("/");
    const calls = stubApi({ [`POST ${ORG}/conversations/first-message`]: createdAt });
    await renderRouteWithCache(
      "/",
      withDevices({
        items: [envView("d1", "Laptop", { dialIn: true, provider: "@local", online: true })],
        defaultId: null,
        lastUsedId: null,
        providers: [],
        defaultProvider: null,
      }),
    );
    expect(picker()?.textContent).toContain("Laptop");
    await send("go");
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toMatchObject({ deviceId: "d1" });
  });

  it("without a device, Auto asks the device-less question and the first send carries no consent", async () => {
    resetNavigation("/");
    const calls = stubApi({ [`POST ${ORG}/conversations/first-message`]: createdAt });
    await renderRouteWithCache(
      "/",
      withDevices({
        items: [envView("d1", "Laptop", { dialIn: true, provider: "@local", online: false })],
        defaultId: null,
        lastUsedId: null,
        providers: [],
        defaultProvider: null,
      }),
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /^Permissions: / }));
    await user.click(await screen.findByRole("menuitemradio", { name: /^Auto/ }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(en.chat.permission.full.titleNoDevice)).toBeTruthy();
    expect(dialog.textContent).toContain(en.chat.permission.full.bodyNoDevice);
    await user.click(within(dialog).getByRole("button", { name: "Use Auto" }));
    sendComposer("go");
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
    const body = bodyOf(calls.find((c) => c.method === "POST")) as Record<string, unknown>;
    expect(body.permission).toEqual({ profile: "full-access" });
    expect(body).not.toHaveProperty("deviceId");
  });

  it("without a cloud sandbox and only offline devices, a restricted first send goes without a device", async () => {
    resetNavigation("/");
    const calls = stubApi({ [`POST ${ORG}/conversations/first-message`]: createdAt });
    await renderRouteWithCache(
      "/",
      withDevices({
        items: [envView("d1", "Laptop", { dialIn: true, provider: "@local", online: false })],
        defaultId: null,
        lastUsedId: null,
        providers: [],
        defaultProvider: null,
      }),
    );
    expect(picker()?.textContent).toContain("—");
    // the reason is said, without blocking a device-less conversation
    expect(screen.getByText(en.chat.deviceOffline)).toBeTruthy();
    const user = userEvent.setup();
    // every profile is offered without a device
    await user.click(screen.getByRole("button", { name: /^Permissions: / }));
    const full = await screen.findByRole("menuitemradio", { name: /^Auto/ });
    expect(full.getAttribute("aria-disabled")).toBeNull();
    await user.click(screen.getByRole("menuitemradio", { name: /^Request approval/ }));
    sendComposer("go");
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
    const body = bodyOf(calls.find((c) => c.method === "POST")) as Record<string, unknown>;
    expect(body).not.toHaveProperty("deviceId");
    expect(body).not.toHaveProperty("project");
    expect(body.permission).toEqual({ profile: "request-approval" });
    // no device: no preview read, nothing provisioned
    expect(calls.filter((c) => c.url.includes("permission-preview"))).toEqual([]);
    expect(calls.filter((c) => c.method !== "GET").map((c) => c.url)).toEqual([
      `${ORG}/conversations/first-message`,
    ]);
  });

  it("no device but a provider on: the chip says No device with the device icon, its menu offers only New device", async () => {
    resetNavigation("/");
    const calls = stubApi({ [`POST ${ORG}/conversations/first-message`]: createdAt });
    await renderRouteWithCache(
      "/",
      withDevices({ ...DEVICES, items: [], defaultId: null, lastUsedId: null }),
    );
    const chip = await vi.waitFor(() => {
      const c = picker();
      expect(c).not.toBeNull();
      return c as HTMLElement;
    });
    // it states what happens (the conversation runs without a device), never "—"
    expect(chip.getAttribute("aria-label")).toBe(`${en.chat.pickDevice}: ${en.chat.noDevice}`);
    expect(chip.textContent).not.toContain("—");
    expect(chip.querySelector("svg")).not.toBeNull();
    const user = userEvent.setup();
    await user.click(chip);
    const action = await screen.findByRole("menuitem", { name: en.devices.new });
    const menu = action.closest('[role="menu"]') as HTMLElement;
    expect(menu.getAttribute("aria-label")).toBe(en.chat.pickDevice);
    // no empty list and no "no matches": one action and the note
    expect(within(menu).queryAllByRole("menuitemradio")).toEqual([]);
    expect(within(menu).queryByText("No matches")).toBeNull();
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((e) => e.textContent),
    ).toEqual([en.devices.new]);
    expect(within(menu).getByText(en.chat.deviceNote)).toBeTruthy();
    // New device opens the Devices page's new-device dialog
    await user.click(action);
    const dialog = await screen.findByRole("dialog", { name: en.devices.create.title });
    await user.keyboard("{Escape}");
    await vi.waitFor(() => expect(dialog.isConnected).toBe(false));
    // the first send goes without a device
    await send("go");
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
    const body = bodyOf(calls.find((c) => c.method === "POST")) as Record<string, unknown>;
    expect(body).not.toHaveProperty("deviceId");
  });

  it("no device and no provider to create one on: no picker and the send carries no device", async () => {
    resetNavigation("/");
    const calls = stubApi({ [`POST ${ORG}/conversations/first-message`]: createdAt });
    await renderRouteWithCache(
      "/",
      withDevices({
        items: [],
        defaultId: null,
        lastUsedId: null,
        providers: [],
        defaultProvider: null,
      }),
    );
    expect(picker()).toBeNull();
    await send("go");
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
    const body = bodyOf(calls.find((c) => c.method === "POST")) as Record<string, unknown>;
    expect(body).not.toHaveProperty("deviceId");
    expect(body.permission).toEqual({ profile: "approve-for-me" });
    expect(calls.filter((c) => c.url.includes("permission-preview"))).toEqual([]);
  });
});

const sidebarBase: Omit<SidebarProps, "conversations"> = {
  context: { kind: "work", org: null, primary: [], more: [] },
  newConversation: { href: "/agents" },
  activeNav: "",
  account: { name: "Grant", menu: [] },
  onOpenCommands: () => {},
};

function SidebarHarness() {
  const conversations = useConversationGroups("o1", "/", "viewer");
  return <Sidebar {...sidebarBase} conversations={conversations} mode="full" />;
}

describe("the new conversation on a touch device (phones, maintainer decision 2026-11-09)", () => {
  const original = window.matchMedia;
  afterEach(() => {
    window.matchMedia = original;
  });
  /** A coarse primary pointer, no fine one (a phone). */
  const touch = () => {
    window.matchMedia = ((query: string) => ({
      matches: query.includes("coarse"),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
  };

  it("lists the agent's quick actions on the page; a tap fills the composer without focusing it", async () => {
    expectNoFirstPaintFetch();
    touch();
    await renderRouteWithCache("/", routes());
    const user = userEvent.setup();
    const list = document.querySelector('[data-part="quick-action-list"]') as HTMLElement;
    expect(
      within(list)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["Plan", "Review", "Draft", "Polish", "Ship"]);
    await user.click(within(list).getByRole("button", { name: "Review" }));
    expect(draftText()).toBe("Review body");
    // no keyboard popping up for a tap that only placed the text
    expect(document.activeElement).not.toBe(input());
  });

  it("a ?draft= prefills the phone composer without focusing it", async () => {
    touch();
    await renderRouteWithCache("/?draft=Help%20me", routes());
    await vi.waitFor(() => expect(draftText()).toBe("Help me"));
    expect(document.activeElement).not.toBe(input());
  });

  it("choosing an agent does not focus the composer", async () => {
    touch();
    await renderRouteWithCache("/", routes());
    const user = userEvent.setup();
    await user.click(within(row() as HTMLElement).getByRole("button", { name: "Alpha" }));
    expect(input().getAttribute("aria-placeholder")).toBe("What should Alpha do?");
    expect(document.activeElement).not.toBe(input());
    // the list follows the agent
    const list = document.querySelector('[data-part="quick-action-list"]') as HTMLElement;
    expect(
      within(list)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["Summarize", "Translate"]);
  });
});

describe("the first send carries the permission choice (atomic first message, Task 10 slice C)", () => {
  const FIRST = `POST ${ORG}/conversations/first-message`;
  const PREVIEW_E1 = `GET ${ORG}/conversation-permission-preview?deviceId=e1`;
  const created =
    (id = "c9", events?: unknown[]) =>
    () =>
      json(201, {
        ...CONV(id, { agentId: "ag2" }),
        event: userMsg(1, "go"),
        events: events ?? [userMsg(1, "go")],
      });
  const conflict = () =>
    json(409, { error: { code: "conflict", message: "The displayed permission scope changed" } });
  const permissionButton = () => screen.getByRole("button", { name: /^Permissions: / });
  const writes = (calls: { method: string; url: string }[]) =>
    calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.url}`);
  const firstBodies = (calls: { method: string; url: string; body: unknown }[]) =>
    calls.filter((c) => c.method === "POST").map((c) => String(c.body));
  const idOf = (body: string | undefined) =>
    (JSON.parse(body ?? "{}") as { message: { clientMessageId: string } }).message.clientMessageId;
  async function choose(user: ReturnType<typeof userEvent.setup>, name: string) {
    await user.click(permissionButton());
    // Wait for the menu to accept input and for the scope preview to enable the item.
    // Retrying the click itself can close the menu while the preview is still loading.
    const item = await vi.waitFor(() => {
      const option = screen.getByRole("menuitemradio", { name: new RegExp(`^${name}`) });
      expect(option.getAttribute("aria-disabled")).toBeNull();
      expect(getComputedStyle(option).pointerEvents).not.toBe("none");
      return option;
    });
    await user.click(item);
  }
  async function chooseFull(user: ReturnType<typeof userEvent.setup>) {
    await choose(user, "Auto");
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Use Auto" }));
    await vi.waitFor(() =>
      expect(permissionButton().getAttribute("aria-label")).toMatch(/^Permissions: Auto/),
    );
  }
  const retryOriginal = () =>
    screen.getAllByRole("button", { name: en.chat.firstSend.retryOriginal });

  it("Approve for me is the default and the only write is one first-message request", async () => {
    const browser = expectNoFirstPaintFetch();
    const calls = stubApi({ [FIRST]: created() });
    await renderRouteWithCache("/", routes());
    expect(browser).toEqual([]);
    expect(permissionButton().getAttribute("aria-label")).toMatch(/^Permissions: Approve for me/);
    sendComposer("go");
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
    // never the legacy create, never a create-then-PATCH
    expect(writes(calls)).toEqual([FIRST]);
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toMatchObject({
      agentId: "ag2",
      deviceId: "e1",
      message: { text: "go" },
      permission: { profile: "approve-for-me" },
    });
  });

  it("Request approval reaches the first message with the model choice", async () => {
    const calls = stubApi({ [FIRST]: created() });
    await renderRouteWithCache("/", routes());
    const user = userEvent.setup();
    await choose(user, "Request approval");
    sendComposer("go");
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
    expect(writes(calls)).toEqual([FIRST]);
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toMatchObject({
      permission: { profile: "request-approval" },
      deviceId: "e1",
    });
  });

  it("Auto asks first and sends the consented scope revision of the displayed device", async () => {
    const calls = stubApi({ [FIRST]: created() });
    await renderRouteWithCache("/", routes());
    const user = userEvent.setup();
    await user.click(permissionButton());
    await user.click(await screen.findByRole("menuitemradio", { name: /^Auto/ }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Commands still run in the sandbox");
    // cancel changes nothing
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(permissionButton().getAttribute("aria-label")).toMatch(/^Permissions: Approve for me/);
    await chooseFull(user);
    // unprobed: Full stays choosable with no note in the menu, nothing provisioned
    await user.click(permissionButton());
    expect(screen.getByRole("menu").textContent).not.toContain("Checked when this device starts");
    await user.keyboard("{Escape}");
    sendComposer("go");
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
    expect(writes(calls)).toEqual([FIRST]);
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toMatchObject({
      deviceId: "e1",
      permission: { profile: "full-access", consentScopeRevision: "scope-1" },
    });
  });

  it("another device clears Full back to Approve for me before the send", async () => {
    const calls = stubApi({
      [FIRST]: created(),
      [`GET ${ORG}/conversation-permission-preview?deviceId=e2`]: () =>
        json(200, permissionPreview({ deviceId: "e2", scopeRevision: "scope-9" })),
    });
    await renderRouteWithCache("/", routes());
    const user = userEvent.setup();
    await chooseFull(user);
    await user.click(screen.getByRole("button", { name: new RegExp(`^${en.chat.pickDevice}: `) }));
    await user.click(await screen.findByRole("menuitemradio", { name: /Build box/ }));
    await vi.waitFor(() =>
      expect(permissionButton().getAttribute("aria-label")).toBe("Permissions: Approve for me"),
    );
    sendComposer("go");
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toMatchObject({
      deviceId: "e2",
      permission: { profile: "approve-for-me" },
    });
  });

  it("on a phone the mode button chooses the profile the first message carries", async () => {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes("coarse"),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
    try {
      const calls = stubApi({ [FIRST]: created() });
      await renderRouteWithCache("/", routes());
      const user = userEvent.setup();
      // with the top strip the settings sheet holds the model and the effort, never the profile
      await user.click(document.querySelector('[data-part="composer-options"]') as HTMLElement);
      const sheet = screen.getByRole("dialog");
      expect(within(sheet).queryByRole("radiogroup", { name: "Permissions" })).toBeNull();
      await user.keyboard("{Escape}");
      await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await user.click(permissionButton());
      await user.click(await screen.findByRole("menuitemradio", { name: /^Request approval/ }));
      // on a touch device ↵ is a newline: the send button sends
      typeComposer("go");
      await user.click(screen.getByRole("button", { name: en.chat.send }));
      await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
      expect(bodyOf(calls.find((c) => c.method === "POST"))).toMatchObject({
        permission: { profile: "request-approval" },
      });
    } finally {
      window.matchMedia = original;
    }
  });

  it("on a compact touch window the options sheet holds one history entry; back closes it", async () => {
    stubPointer(true, 390);
    try {
      window.history.replaceState(null, "", "/");
      stubApi({});
      await renderRouteWithCache("/", routes());
      const user = userEvent.setup();
      const before = window.history.length;
      await user.click(document.querySelector('[data-part="composer-options"]') as HTMLElement);
      expect(screen.getByRole("dialog")).toBeTruthy();
      expect(window.history.length).toBe(before + 1);
      act(() => window.history.back());
      await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(window.location.pathname).toBe("/");
      expect(router.push).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a lost reply is retried with the same bytes and id: one conversation, one navigation", async () => {
    let n = 0;
    const calls = stubApi({
      [FIRST]: () => {
        n += 1;
        if (n === 1) throw new TypeError("Failed to fetch");
        return created()();
      },
    });
    await renderRouteWithCache("/", routes());
    const user = userEvent.setup();
    sendComposer("go");
    // the outcome is unknown: the draft comes back, nothing claims the create failed
    await vi.waitFor(() => expect(draftText()).toBe("go"));
    expect(document.body.textContent).toContain(en.chat.firstSend.unconfirmed);
    expect(router.replace).not.toHaveBeenCalled();
    // an unchanged send is the original's retry
    await user.click(input());
    await user.keyboard("{Enter}");
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
    const bodies = firstBodies(calls);
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toBe(bodies[0]);
    expect(router.replace).toHaveBeenCalledTimes(1);
  });

  it("stale Full consent (409): the original stays recoverable, consent is asked again, the updated send is a new request", async () => {
    let n = 0;
    const calls = stubApi({
      [FIRST]: () => {
        n += 1;
        return n <= 2 ? conflict() : created()();
      },
      [PREVIEW_E1]: () =>
        json(200, permissionPreview({ deviceId: "e1", scopeRevision: "scope-2" })),
    });
    await renderRouteWithCache("/", routes());
    const user = userEvent.setup();
    await chooseFull(user);
    sendComposer("go");
    // the draft comes back, Full consent is dropped, the device's preview is read again
    await vi.waitFor(() => expect(draftText()).toBe("go"));
    expect(permissionButton().getAttribute("aria-label")).toMatch(/^Permissions: Approve for me/);
    await vi.waitFor(() =>
      expect(calls.some((c) => c.method === "GET" && c.url.endsWith("preview?deviceId=e1"))).toBe(
        true,
      ),
    );
    expect(document.body.textContent).toContain(en.errors.conflict);
    expect(router.replace).not.toHaveBeenCalled();
    // Retry original sends the original bytes and id again; another conflict sends nothing more
    await user.click(retryOriginal()[0] as HTMLElement);
    await vi.waitFor(() => expect(n).toBe(2));
    // settled: its recovery line is back (hidden while it is on its way), and nothing more went
    await vi.waitFor(() => expect(retryOriginal()).toHaveLength(1));
    expect(n).toBe(2);
    const [first, retried] = firstBodies(calls);
    expect(retried).toBe(first);
    // the composer kept the person's draft through the retry
    expect(draftText()).toBe("go");
    // fresh consent to the new scope, then the updated send: a new id, the new revision
    await chooseFull(user);
    await user.click(input());
    await user.keyboard("{Enter}");
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
    const bodies = firstBodies(calls);
    expect(bodies).toHaveLength(3);
    expect(JSON.parse(bodies[0] as string).permission).toEqual({
      profile: "full-access",
      consentScopeRevision: "scope-1",
    });
    expect(JSON.parse(bodies[2] as string).permission).toEqual({
      profile: "full-access",
      consentScopeRevision: "scope-2",
    });
    expect(idOf(bodies[2])).not.toBe(idOf(bodies[0]));
    expect(writes(calls).every((w) => w === FIRST)).toBe(true);
  });

  it("a 409 drops Full consent even when the scope read again looks unchanged", async () => {
    const calls = stubApi({
      [FIRST]: conflict,
      [PREVIEW_E1]: () => json(200, permissionPreview({ deviceId: "e1" })),
    });
    await renderRouteWithCache("/", routes());
    const user = userEvent.setup();
    await chooseFull(user);
    sendComposer("go");
    await vi.waitFor(() => expect(draftText()).toBe("go"));
    await vi.waitFor(() =>
      expect(calls.some((c) => c.method === "GET" && c.url.endsWith("preview?deviceId=e1"))).toBe(
        true,
      ),
    );
    expect(permissionButton().getAttribute("aria-label")).toMatch(/^Permissions: Approve for me/);
    // settled into its recovery line; nothing resent on its own
    await vi.waitFor(() => expect(retryOriginal()).toHaveLength(1));
    expect(writes(calls)).toEqual([FIRST]);
  });

  it("lost reply, then a changed profile and a generic conflict: the original is still recovered with its own bytes", async () => {
    let n = 0;
    const calls = stubApi({
      [FIRST]: () => {
        n += 1;
        if (n === 1) throw new TypeError("Failed to fetch");
        if (n === 2) return conflict();
        return created()();
      },
    });
    await renderRouteWithCache("/", routes());
    const user = userEvent.setup();
    sendComposer("go");
    await vi.waitFor(() => expect(draftText()).toBe("go"));
    // a changed choice makes it a new logical request with a new id
    await choose(user, "Request approval");
    await user.click(input());
    await user.keyboard("{Enter}");
    await vi.waitFor(() => expect(n).toBe(2));
    await vi.waitFor(() => expect(draftText()).toBe("go"));
    const [original, updated] = firstBodies(calls);
    expect(idOf(updated)).not.toBe(idOf(original));
    expect(JSON.parse(updated as string).permission).toEqual({ profile: "request-approval" });
    // both stay recoverable, each line naming its text, profile and device; only the original's
    // choices differ from the composer's now
    expect(retryOriginal()).toHaveLength(2);
    const lines = retryOriginal().map((b) => b.parentElement?.textContent ?? "");
    expect(lines[0]).toContain("“go” with Approve for me on Personal.");
    expect(lines[0]).toContain(en.chat.firstSend.changed);
    expect(lines[1]).toContain("“go” with Request approval on Personal.");
    expect(lines[1]).toContain(en.chat.firstSend.newRequest);
    await user.click(retryOriginal()[0] as HTMLElement);
    await vi.waitFor(() => expect(n).toBe(3));
    expect(firstBodies(calls)[2]).toBe(original);
    // the original's own conversation is offered; the newer draft and view stay
    const open = await screen.findByRole("link", { name: en.chat.firstSend.open });
    expect(open.getAttribute("href")).toBe("/chat/c9");
    expect(router.replace).not.toHaveBeenCalled();
    expect(draftText()).toBe("go");
    expect(permissionButton().getAttribute("aria-label")).toMatch(/^Permissions: Request approval/);
  });

  it("a 409 on the original for another device refreshes that device's preview too", async () => {
    let n = 0;
    stubApi({
      [FIRST]: () => {
        n += 1;
        if (n === 1) throw new TypeError("Failed to fetch");
        return conflict();
      },
      [`GET ${ORG}/conversation-permission-preview?deviceId=e2`]: () =>
        json(200, permissionPreview({ deviceId: "e2" })),
      [PREVIEW_E1]: () => json(200, permissionPreview({ deviceId: "e1" })),
    });
    const { client } = await renderRouteWithCache("/", routes());
    const user = userEvent.setup();
    await chooseFull(user);
    sendComposer("go");
    await vi.waitFor(() => expect(retryOriginal()).toHaveLength(1));
    // another device on display, then the original (Full on e1) is retried and refused
    await user.click(screen.getByRole("button", { name: new RegExp(`^${en.chat.pickDevice}: `) }));
    await user.click(await screen.findByRole("menuitemradio", { name: /Build box/ }));
    await user.click(retryOriginal()[0] as HTMLElement);
    await vi.waitFor(() => expect(n).toBe(2));
    await vi.waitFor(() => expect(retryOriginal()).toHaveLength(1));
    expect(retryOriginal()[0]?.parentElement?.textContent).toContain("“go” with Auto on Personal.");
    expect(client.getQueryState(keys.org("o1").permissionPreview("e1"))?.isInvalidated).toBe(true);
  });

  it("a late answer after the page is gone neither navigates nor resends", async () => {
    let answer: (r: Response) => void = () => {};
    const calls = stubApi({
      [FIRST]: () =>
        new Promise<Response>((r) => {
          answer = r;
        }),
    });
    const { client } = await renderRouteWithCache("/", routes());
    sendComposer("go");
    await vi.waitFor(() => expect(document.querySelector("[data-pending]")).not.toBeNull());
    cleanup();
    await act(async () => answer(created()()));
    // the answer was handled: the cache is seeded and the sidebar's groups marked stale, which
    // happens right before the page's own (skipped) navigation
    await vi.waitFor(() =>
      expect(client.getQueryState(conversationGroupsQuery("o1").queryKey)?.isInvalidated).toBe(
        true,
      ),
    );
    expect(client.getQueryData(keys.org("o1").conversation("c9").row())).toBeDefined();
    expect(router.replace).not.toHaveBeenCalled();
    expect(writes(calls)).toEqual([FIRST]);
  });

  it("the chosen profile survives the handoff: the recorded label shows while the owner read loads, never Approve", async () => {
    const calls = stubApi({
      [FIRST]: created("c1", [
        ev(
          1,
          "permission_profile_changed",
          {
            oldProfile: "approve-for-me",
            newProfile: "request-approval",
            actorAccountId: "a1",
            deviceId: "e1",
            scopeRevision: null,
            revision: 0,
          },
          null,
        ),
        { ...userMsg(2, "go"), runId: null },
      ]),
    });
    const view = await renderRouteWithCache("/", routes());
    const user = userEvent.setup();
    await choose(user, "Request approval");
    sendComposer("go");
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c1"));
    // the pending bubble showed once and the composer never said Approve for me
    stubApi({
      ...snapshotDefaults("c1"),
      [`GET ${ORG}/conversations/c1/permissions`]: () => new Promise<Response>(() => {}),
    });
    await act(() => view.navigate("/chat/c1"));
    const mode = await vi.waitFor(() => {
      const p = document.querySelector('[data-part="composer-mode"]') as HTMLElement;
      expect(within(p).getByText("Request approval")).toBeTruthy();
      return p;
    });
    expect(within(mode).queryByText("Approve for me")).toBeNull();
    expect(screen.getAllByText("go")).toHaveLength(1);
    expect(writes(calls)).toEqual([FIRST]);
  });

  it("a shared viewer of a conversation never sees the recorded profile as a live choice", async () => {
    stubApi({
      ...snapshotDefaults("c1"),
      [`GET ${ORG}/conversations/c1`]: () => json(200, CONV("c1", { accountId: "someone-else" })),
      [`GET ${ORG}/conversations/c1/events`]: () =>
        json(200, {
          events: [
            ev(
              1,
              "permission_profile_changed",
              {
                oldProfile: "approve-for-me",
                newProfile: "full-access",
                actorAccountId: "someone-else",
                deviceId: "e1",
                scopeRevision: "scope-1",
                revision: 0,
              },
              null,
            ),
            userMsg(2, "hi"),
          ],
        }),
      [`GET ${ORG}/conversations/c1/permissions`]: () => json(200, permissionsView()),
    });
    const { calls } = await renderChatRoute({ locale: "en" });
    await screen.findByText("hi");
    expect(screen.queryByText("Auto")).toBeNull();
    expect(calls.filter((c) => c.url.endsWith("/permissions"))).toEqual([]);
  });
});

describe("local agents on the new conversation page (local agents spec Part 2)", () => {
  const FIRST = `POST ${ORG}/conversations/first-message`;
  const opt = (id: string, en: string) => ({ id, label: { zh: en, en } });
  const deviceOptions = (deviceId: string, ready: boolean | null, over: object = {}) => ({
    deviceId,
    ready,
    models: [opt("m1", "Model One"), opt("m2", "Model Two")],
    efforts: ["low", "high"],
    modes: [opt("plan", "Plan only"), opt("build", "Build")],
    defaults: { model: "m1", effort: "low", mode: "plan" },
    ...over,
  });
  const targetItem = (key: string, name: string, devices: unknown[]) => ({
    extension: "agent-codex",
    label: "Codex",
    displayName: { zh: "Codex 本地", en: "Codex local" },
    target: { key, label: { zh: name, en: name }, devices },
  });
  const withTargets = (targets: unknown[]) => ({
    ...routes(),
    [`GET ${ORG}/conversation-targets`]: () => json(200, { targets }),
  });
  const created = () =>
    json(201, {
      ...CONV("c9", { agentId: null }),
      event: userMsg(1, "go"),
      events: [userMsg(1, "go")],
    });
  const _chip = (name: string) =>
    within(row() as HTMLElement).getByRole("button", { name: new RegExp(name) });
  const picker = (label: string) =>
    screen.queryByRole("button", { name: new RegExp(`^${label}: `) });

  const codexPath = "/?agent=target%3Aagent-codex%3Acodex";
  const codex = (...devices: unknown[]) => targetItem("codex", "Codex CLI", devices);
  const projects = (path: string) => ({
    supported: true,
    base: null,
    projects: path ? [{ name: "core", path }] : [],
  });
  const choose = async (label: string, name: RegExp) => {
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: new RegExp(`^${label}: `) }));
    await user.click(await screen.findByRole("menuitemradio", { name }));
  };

  it("keeps a picked device across tool switches and never sends on the other machine", async () => {
    const calls = stubApi({ [FIRST]: created });
    const first = deviceOptions("e1", true);
    const second = deviceOptions("e2", true, {
      defaults: { model: "m2", effort: "high", mode: "build" },
    });
    const { client } = await renderRouteWithCache("/", {
      ...withTargets([codex(first), targetItem("other", "Other", [first, second])]),
      [`GET ${ORG}/agents`]: () => json(200, { agents: AGENTS.agents.slice(0, 1) }),
    });
    const user = userEvent.setup();
    await choose(en.chat.pickDevice, /Build box/);
    await user.click(_chip("Other"));
    typeComposer("local draft");
    await user.click(_chip("Codex CLI"));
    await screen.findByText(en.chat.targetNotReady);
    sendComposer();
    expect(draftText()).toBe("local draft");
    act(() => {
      client.setQueryData(conversationTargetsQuery("o1").queryKey, {
        targets: [codex(second, first)],
      });
    });
    await screen.findByRole("button", { name: /Switch model: Model Two/ });
    expect(picker(en.chat.pickDevice)?.textContent).toContain("Build box");
    act(() => {
      client.setQueryData(keys.org("o1").devices(), {
        ...DEVICES,
        items: DEVICES.items.slice(0, 1),
      });
    });
    await screen.findByText(en.chat.targetNotReady);
    sendComposer();
    expect(draftText()).toBe("local draft");
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it.each(["", "/replacement"])(
    "requires a new choice when a selected directory becomes %j",
    async (path) => {
      const calls = stubApi({ [FIRST]: created });
      const { client } = await renderRouteWithCache(codexPath, {
        ...withTargets([codex(deviceOptions("e1", true), deviceOptions("e2", true))]),
        [`GET ${ORG}/devices/e1/projects`]: () => json(200, projects("/src/core")),
      });
      await choose(en.chat.projectGroup, /core/);
      typeComposer("stay here");
      act(() => {
        client.setQueryData(keys.org("o1").deviceProjects("e1"), projects(path));
      });
      await screen.findByText(en.chat.external.failures.invalid_cwd);
      sendComposer();
      expect(calls.some((c) => c.method === "POST")).toBe(false);
      expect(draftText()).toBe("stay here");
      await choose(en.chat.projectGroup, new RegExp(en.chat.freeMode));
      sendComposer();
      await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
      expect(bodyOf(calls.find((c) => c.method === "POST"))).not.toHaveProperty("project");
    },
  );

  it("starts a detected tool on the chosen machine with its own options and restores a denied draft", async () => {
    const first = deviceOptions("e1", true);
    const second = deviceOptions("e2", true, {
      models: [opt("m3", "Model Three")],
      efforts: ["max"],
      modes: [opt("inspect", "Inspect")],
      defaults: { model: "m3", effort: "max", mode: "inspect" },
    });
    const calls = stubApi({
      [FIRST]: () => json(403, { code: "conversation.target_unavailable", message: "Denied" }),
      [`GET ${ORG}/devices/e2/projects`]: () => json(200, projects("/repo")),
    });
    await renderRouteWithCache(codexPath, withTargets([codex(second, first)]));
    await choose(en.chat.pickDevice, /Build box/);
    await choose(en.chat.projectGroup, /core/);
    sendComposer("keep this");
    await vi.waitFor(() => expect(calls.some((c) => c.method === "POST")).toBe(true));
    await vi.waitFor(() => expect(draftText()).toBe("keep this"));
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toMatchObject({
      deviceId: "e2",
      project: "core",
      model: "m3",
      effort: "max",
      mode: "inspect",
      target: { extension: "agent-codex", targetKey: "codex" },
      message: { text: "keep this" },
    });
    expect(picker(en.chat.projectGroup)?.textContent).toContain("core");
    expect(router.replace).not.toHaveBeenCalled();
  });

  it.each(["hidden", "missing device", "pending"])(
    "keeps the draft for a %s local choice",
    async (state) => {
      const calls = stubApi({ [FIRST]: created });
      await renderRouteWithCache(codexPath, {
        ...withTargets(state === "hidden" ? [] : [codex(deviceOptions("e1", state !== "pending"))]),
        [`GET ${ORG}/devices`]: () =>
          json(200, state === "missing device" ? { ...DEVICES, items: [] } : DEVICES),
      });
      await screen.findByText(en.chat.targetNotReady);
      sendComposer("wait");
      expect(draftText()).toBe("wait");
      expect(calls.some((c) => c.method === "POST")).toBe(false);
      expect(screen.queryByRole("button", { name: en.devices.new })).toBeNull();
    },
  );

  it.each(["devices", "targets"])(
    "waits for delayed %s before resolving the group device",
    async (late) => {
      let finish!: (value: Response) => void;
      const delayed = new Promise<Response>((resolve) => {
        finish = resolve;
      });
      const targets = [codex(deviceOptions("e1", true), deviceOptions("e2", true))];
      const { calls, client } = await renderRouteEmptyCache(`${codexPath}&deviceId=e2`, {
        ...withTargets(targets),
        [`GET ${ORG}/${late === "devices" ? "devices" : "conversation-targets"}`]: () => delayed,
        [FIRST]: created,
      });
      const ready =
        late === "devices" ? keys.org("o1").conversationTargets() : keys.org("o1").devices();
      await vi.waitFor(() => expect(client.getQueryData(ready)).toBeDefined());
      await screen.findByRole("textbox", { name: en.chat.inputLabel, hidden: true });
      sendComposer("wait");
      expect(draftText()).toBe("wait");
      expect(calls.some((c) => c.method === "POST")).toBe(false);
      finish(json(200, late === "devices" ? DEVICES : { targets }));
      await vi.waitFor(() =>
        expect(picker(en.chat.pickDevice)?.textContent).toContain("Build box"),
      );
      expect(draftText()).toBe("wait");
    },
  );

  it("refreshes scoped choices on return with a bounded follow-up for delayed discovery", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const item = codex(deviceOptions("e2", true));
    let reads = 0;
    const calls = stubApi({
      ...routes(),
      [`GET ${ORG}/conversation-targets`]: () =>
        json(200, { targets: ++reads === 1 ? [] : [item] }),
    });
    await renderRouteWithCache(`${codexPath}&deviceId=e2`, withTargets([]));
    typeComposer("hold");
    expect(reads).toBe(0);
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    await vi.waitFor(() => expect(reads).toBe(1));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    await vi.waitFor(() => expect(screen.queryByText(en.chat.targetDeviceOnly)).toBeTruthy());
    expect(draftText()).toBe("hold");
    expect(reads).toBe(2);
    expect(calls.some((c) => c.url === `${ORG}/devices`)).toBe(true);
    expect(calls.every((c) => c.method === "GET")).toBe(true);
  });

  it("re-reads a fresh cache on client return and starts a managed tool without setup", async () => {
    const detected = {
      ...codex(
        deviceOptions("e1", true, {
          modes: [{ ...opt("plan", "Plan"), launch: { agent: "codex", mode: "plan" } }],
        }),
      ),
      extension: "local-agents",
    };
    const calls = stubApi({ ...withTargets([detected]), [FIRST]: created });
    const { navigate } = await renderRouteWithCache("/", withTargets([]));
    await navigate("/agents");
    await navigate("/");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "More +3" }));
    await user.click(await screen.findByRole("option", { name: /Codex CLI/ }));
    sendComposer("go");
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
    expect(calls.filter((c) => c.method !== "GET").map((c) => c.url)).toEqual([
      `${ORG}/conversations/first-message`,
    ]);
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toMatchObject({
      deviceId: "e1",
      model: "m1",
      effort: "low",
      mode: "plan",
      target: { extension: "local-agents", targetKey: "codex" },
    });
  });

  it.each(["cold", "cached", "hydrated", "partial"])(
    "follows up delayed first discovery on a %s entry",
    async (entry) => {
      vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
      const empty = { ...DEVICES, items: [] };
      const target = codex(deviceOptions("e2", true));
      const loaded = {
        ...DEVICES,
        items: [envView("e2", "Laptop", { dialIn: true, online: true })],
      };
      const direct = entry === "hydrated" || entry === "partial";
      const path = direct ? `${codexPath}&deviceId=e2` : "/";
      let reads = 0;
      const api = {
        ...routes(),
        [`GET ${ORG}/devices`]: () => json(200, loaded),
        [`GET ${ORG}/conversation-targets`]: () =>
          json(200, { targets: ++reads === 1 && !direct ? [] : [target] }),
      };
      if (direct) {
        stubApi(api);
        const other =
          entry === "partial" ? [envView("e1", "Other", { dialIn: true, online: true })] : [];
        await renderRouteWithCache(path, {
          ...withTargets(other.length ? [codex(deviceOptions("e1", true))] : []),
          [`GET ${ORG}/devices`]: () => json(200, { ...empty, items: other }),
        });
        expect(reads).toBe(0);
      } else {
        const client = testQueryClient();
        if (entry === "cached") {
          stubApi({ ...routes(), [`GET ${ORG}/devices`]: () => json(200, empty) });
          await client.fetchQuery(conversationTargetsQuery("o1"));
          await client.fetchQuery(devicesQuery("o1"));
        }
        await renderRouteEmptyCache(path, api, { client });
        await vi.waitFor(() => expect(reads).toBe(1));
      }
      await screen.findByRole("textbox", { name: en.chat.inputLabel, hidden: true });
      typeComposer("hold");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      if (direct)
        await vi.waitFor(() => expect(screen.queryByText(en.chat.targetDeviceOnly)).toBeTruthy());
      else await vi.waitFor(() => expect(row()?.textContent).toContain("More +3"));
      expect(reads).toBe(direct ? 1 : 2);
      expect(draftText()).toBe("hold");
    },
  );

  it("allows an explicit native switch when the sole local device disappears", async () => {
    const calls = stubApi({ [FIRST]: created });
    const { client } = await renderRouteWithCache(
      codexPath,
      withTargets([codex(deviceOptions("e1", true))]),
    );
    typeComposer("keep");
    act(() => {
      client.setQueryData(keys.org("o1").devices(), { ...DEVICES, items: [], providers: [] });
    });
    await screen.findByText(en.chat.targetNotReady);
    sendComposer();
    expect(draftText()).toBe("keep");
    await userEvent.setup().click(_chip("Alpha"));
    sendComposer();
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
    const body = bodyOf(calls.find((c) => c.method === "POST"));
    expect(body).toMatchObject({ agentId: "ag1", message: { text: "keep" } });
    expect(body).not.toHaveProperty("deviceId");
  });

  it("keeps project file tokens while a selected directory or device is unavailable", async () => {
    const { client } = await renderRouteWithCache("/", {
      ...routes(),
      [`GET ${ORG}/devices/e1/projects`]: () => json(200, projects("/src/core")),
    });
    await choose(en.chat.projectGroup, /core/);
    appendTokens([{ kind: "projectFile", id: "file", label: "file" }]);
    const before = draftSegments();
    act(() => {
      client.setQueryData(keys.org("o1").deviceProjects("e1"), projects(""));
    });
    await screen.findByText(en.chat.external.failures.invalid_cwd);
    expect(draftSegments()).toEqual(before);
    act(() => {
      client.setQueryData(keys.org("o1").devices(), { ...DEVICES, items: [] });
    });
    await screen.findByText(en.chat.targetNotReady);
    expect(draftSegments()).toEqual(before);
    act(() => {
      client.setQueryData(keys.org("o1").deviceProjects("e1"), projects("/src/core"));
      client.setQueryData(keys.org("o1").devices(), DEVICES);
    });
    await vi.waitFor(() => expect(picker(en.chat.projectGroup)?.textContent).toContain("core"));
    expect(draftSegments()).toEqual(before);
    await choose(en.chat.projectGroup, new RegExp(en.chat.freeMode));
    await vi.waitFor(() => expect(draftSegments()).toEqual([]));
  });

  it("requires explicit free mode to leave a lost project after choosing a native agent", async () => {
    const calls = stubApi({ [FIRST]: created });
    const { client } = await renderRouteWithCache(codexPath, {
      ...withTargets([codex(deviceOptions("e1", true))]),
      [`GET ${ORG}/devices/e1/projects`]: () => json(200, projects("/src/core")),
    });
    await choose(en.chat.projectGroup, /core/);
    typeComposer("keep");
    act(() => {
      client.setQueryData(keys.org("o1").devices(), { ...DEVICES, items: [], providers: [] });
    });
    await screen.findByText(en.chat.targetNotReady);
    await userEvent.setup().click(_chip("Alpha"));
    sendComposer();
    expect(draftText()).toBe("keep");
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    await choose(en.chat.projectGroup, new RegExp(en.chat.freeMode));
    sendComposer();
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
    const body = bodyOf(calls.find((c) => c.method === "POST"));
    expect(body).toMatchObject({ agentId: "ag1", message: { text: "keep" } });
    expect(body).not.toHaveProperty("deviceId");
    expect(body).not.toHaveProperty("project");
  });

  it("drops old project files only after choosing a same-name replacement directory", async () => {
    const calls = stubApi({ [FIRST]: created });
    const { client } = await renderRouteWithCache("/", {
      ...routes(),
      [`GET ${ORG}/devices/e1/projects`]: () => json(200, projects("/old")),
    });
    await choose(en.chat.projectGroup, /core/);
    appendTokens([{ kind: "projectFile", id: "README", label: "README" }]);
    typeComposer("keep");
    const before = draftSegments();
    act(() => {
      client.setQueryData(keys.org("o1").deviceProjects("e1"), projects("/new"));
    });
    await screen.findByText(en.chat.external.failures.invalid_cwd);
    expect(draftSegments()).toEqual(before);
    await choose(en.chat.projectGroup, /core/);
    await vi.waitFor(() => expect(draftText()).toBe("keep"));
    sendComposer();
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
    const body = bodyOf(calls.find((c) => c.method === "POST"));
    expect(body).toMatchObject({ deviceId: "e1", project: "core", message: { text: "keep" } });
    expect(body).not.toHaveProperty("message.tokens");
  });

  it("lets a sole native agent return to automatic device selection after losing its last machine", async () => {
    const calls = stubApi({ [FIRST]: created });
    const { client } = await renderRouteWithCache(
      "/",
      routes({ agents: AGENTS.agents.slice(0, 1) }),
    );
    await choose(en.chat.pickDevice, /Build box/);
    typeComposer("keep");
    act(() => {
      client.setQueryData(keys.org("o1").devices(), { ...DEVICES, items: [], providers: [] });
    });
    await screen.findByText(en.chat.targetNotReady);
    sendComposer();
    expect(draftText()).toBe("keep");
    await choose(en.chat.pickDevice, new RegExp(en.chat.modeTier.auto));
    act(() => {
      client.setQueryData(keys.org("o1").devices(), DEVICES);
    });
    await vi.waitFor(() =>
      expect(picker(en.chat.pickDevice)?.textContent).toContain(en.devices.personal),
    );
    sendComposer();
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
    const body = bodyOf(calls.find((c) => c.method === "POST"));
    expect(body).toMatchObject({ agentId: "ag1", message: { text: "keep" } });
    expect(body).toHaveProperty("deviceId", "e1");
  });

  it("follows up both lists after foreground when only the original machine is ready at first", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const first = deviceOptions("e1", true);
    const second = deviceOptions("e2", true);
    let targets = 0;
    let devices = 0;
    stubApi({
      ...routes(),
      [`GET ${ORG}/devices`]: () =>
        json(200, ++devices === 1 ? { ...DEVICES, items: DEVICES.items.slice(0, 1) } : DEVICES),
      [`GET ${ORG}/conversation-targets`]: () =>
        json(200, { targets: [++targets === 1 ? codex(first) : codex(first, second)] }),
    });
    await renderRouteWithCache(`${codexPath}&deviceId=e1`, withTargets([codex(first, second)]));
    await choose(en.chat.pickDevice, /Build box/);
    typeComposer("keep");
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    await screen.findByText(en.chat.targetNotReady);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    await vi.waitFor(() => expect(picker(en.chat.pickDevice)?.textContent).toContain("Build box"));
    expect(draftText()).toBe("keep");
    expect([targets, devices]).toEqual([2, 2]);
  });

  it("lists targets after agents", async () => {
    const item = targetItem("codex", "Codex CLI", [deviceOptions("e1", true)]);
    await renderRouteWithCache(
      "/",
      withTargets([{ ...item, target: { ...item.target, icon: { light: "/codex.svg" } } }]),
    );
    await screen.findByRole("heading", {
      name: String(en.chat.greeting.morning[0]).replace("{name}", "Grant"),
    });
    const chips = within(row() as HTMLElement).getAllByRole("button");
    // five chips of the seven agents first, then the rest in the panel (the target after them)
    expect(chips.map((c) => c.textContent?.trim()).at(-1)).toBe("More +3");
    await userEvent.setup().click(chips.at(-1) as HTMLElement);
    const options = (await screen.findAllByRole("option")).map((o) => o.textContent);
    expect(options.findIndex((t) => t?.includes("Codex CLI"))).toBe(options.length - 1);
    expect(options.at(-1)).toContain("Codex local");
    expect(screen.getAllByRole("option").at(-1)?.querySelector("img")?.getAttribute("src")).toBe(
      "/codex.svg",
    );
  });

  it("choosing a target with one device locks the device", async () => {
    await renderRouteWithCache(
      "/",
      withTargets([targetItem("codex", "Codex CLI", [deviceOptions("e2", true)])]),
    );
    const user = userEvent.setup();
    await user.click(await within(row() as HTMLElement).findByRole("button", { name: "More +3" }));
    await user.click(await screen.findByRole("option", { name: /Codex CLI/ }));
    // locked: plain text with the hint, no button to open
    expect(picker(en.chat.pickDevice)).toBeNull();
    const hint = await screen.findByText(en.chat.targetDeviceOnly);
    const device = hint.closest('[data-part="composer-place-chip"]') as HTMLElement;
    expect(device.getAttribute("data-locked")).toBe("true");
    expect(device.textContent).toContain("Build box");
    await user.click(device);
    expect(screen.queryByRole("menuitemradio")).toBeNull();
    expect(input().getAttribute("aria-placeholder")).toBe("What should Codex CLI do?");
  });

  it("`?agent=target:<extension>:<key>` (a sidebar group's ＋) starts with the local agent picked", async () => {
    await renderRouteWithCache(
      `/?agent=${encodeURIComponent("target:agent-codex:codex")}`,
      withTargets([targetItem("codex", "Codex CLI", [deviceOptions("e2", true)])]),
    );
    expect(await screen.findByText(en.chat.targetDeviceOnly)).toBeTruthy();
    expect(input().getAttribute("aria-placeholder")).toBe("What should Codex CLI do?");
  });

  it("prefers the group device to the account default", async () => {
    await renderRouteWithCache(
      "/?agent=target%3Aagent-codex%3Acodex&deviceId=e2",
      withTargets([
        targetItem("codex", "Codex CLI", [deviceOptions("e1", true), deviceOptions("e2", true)]),
      ]),
    );
    expect(picker(en.chat.pickDevice)?.textContent).toContain("Build box");
  });

  it("keeps references intact when a local launch cannot accept them", async () => {
    const calls = stubApi({ [FIRST]: created });
    await renderRouteWithCache(
      "/",
      withTargets([targetItem("codex", "Codex CLI", [deviceOptions("e2", true)])]),
    );
    const user = userEvent.setup();
    typeComposer("read ");
    appendTokens([{ kind: "file", id: "lf1", label: "report.pdf" }]);
    const before = draftSegments();
    await user.click(await within(row() as HTMLElement).findByRole("button", { name: "More +3" }));
    await user.click(await screen.findByRole("option", { name: /Codex CLI/ }));
    sendComposer();
    expect(await screen.findByText(en.chat.targetNoReferences)).toBeTruthy();
    await vi.waitFor(() => expect(draftSegments()).toEqual(before));
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("never falls back to a cloud agent when a local target disappears mid-draft", async () => {
    const calls = stubApi({ [FIRST]: created });
    const row = targetItem("codex", "Codex CLI", [
      deviceOptions("e1", true, {
        efforts: ["deep.strict"],
        defaults: { model: "m2", effort: "deep.strict" },
      }),
    ]);
    const { client } = await renderRouteWithCache("/?agent=target%3Aagent-codex%3Acodex", {
      ...withTargets([{ ...row, target: { ...row.target, icon: { light: "/codex.svg" } } }]),
      [`GET ${ORG}/agents`]: () => json(200, { agents: AGENTS.agents.slice(0, 1) }),
    });
    expect(document.querySelectorAll('[data-part="agent-row"]')).toHaveLength(1);
    const model = await screen.findByRole("button", {
      name: /Switch model: Model Two.*deep.strict/,
    });
    expect(model.querySelector("img")?.getAttribute("src")).toBe("/codex.svg");
    typeComposer("local draft");
    act(() => {
      client.setQueryData(conversationTargetsQuery("o1").queryKey, { targets: [] });
    });
    await screen.findByText(en.chat.targetNotReady);
    expect(picker(en.chat.pickModel)).toBeNull();
    expect(picker(en.chat.permission.label)).toBeNull();
    sendComposer();
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    expect(draftText()).toBe("local draft");
    await userEvent.setup().click(screen.getByRole("button", { name: /Alpha/ }));
    expect(picker(en.chat.pickModel)).toBeTruthy();
    expect(draftText()).toBe("local draft");
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("invalidates a pending launch review when another device offers the same mode", async () => {
    const calls = stubApi({ [FIRST]: created });
    const policy = { tier: "full", requiresOwnerReview: true, canSwitch: false, restarts: false };
    const first = deviceOptions("e1", true, {
      modes: [{ ...opt("plan", "Elevated"), policy, launch: { agent: "codex", mode: "plan" } }],
    });
    const second = deviceOptions("e2", true, {
      models: [],
      efforts: [],
      modes: [
        {
          ...opt("plan", "Inspect"),
          policy: { ...policy, tier: "read-only", requiresOwnerReview: false },
        },
      ],
      defaults: { model: "m1", effort: "low", mode: "missing" },
    });
    const target = (devices: unknown[]) => targetItem("codex", "Codex CLI", devices);
    const { client } = await renderRouteWithCache(
      "/?agent=target%3Aagent-codex%3Acodex",
      withTargets([target([first, second])]),
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /^Mode: Elevated/ }));
    expect((await screen.findByRole("menuitemradio", { name: "Elevated" })).textContent).toContain(
      "Full access",
    );
    await user.keyboard("{Escape}");
    sendComposer("go");
    expect((await screen.findByRole("dialog")).textContent).toContain("Elevated");
    act(() => {
      client.setQueryData(conversationTargetsQuery("o1").queryKey, { targets: [target([second])] });
    });
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await vi.waitFor(() => expect(draftText()).toBe("go"));
    expect(picker(en.chat.pickModel)).toBeNull();
    expect(picker(en.chat.pickEffort)).toBeNull();
    await screen.findByText(en.chat.targetNotReady);
    await user.click(picker(en.chat.pickDevice) as HTMLElement);
    await user.click(await screen.findByRole("menuitemradio", { name: /Build box/ }));
    expect(picker(en.chat.pickMode)?.textContent).toContain(en.chat.effortDefault);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    await user.click(picker(en.chat.pickMode) as HTMLElement);
    const item = await screen.findByRole("menuitemradio", { name: "Inspect" });
    expect(item.textContent).toContain("Read only");
    await user.click(item);
    sendComposer();
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
    const body = bodyOf(calls.find((c) => c.method === "POST"));
    expect(body).toMatchObject({ deviceId: "e2", mode: "plan", message: { text: "go" } });
    expect(body).not.toHaveProperty("confirmedLaunch");
    expect(body).not.toHaveProperty("model");
    expect(body).not.toHaveProperty("effort");
  });

  it("pickers show the target's models, efforts and modes", async () => {
    await renderRouteWithCache(
      "/",
      withTargets([targetItem("codex", "Codex CLI", [deviceOptions("e2", true)])]),
    );
    const user = userEvent.setup();
    await user.click(await within(row() as HTMLElement).findByRole("button", { name: "More +3" }));
    await user.click(await screen.findByRole("option", { name: /Codex CLI/ }));
    const model = picker(en.chat.pickModel) as HTMLElement;
    expect(model.textContent).toContain("Model One");
    await user.click(model);
    expect((await screen.findAllByRole("menuitemradio")).map((i) => i.textContent?.trim())).toEqual(
      ["Model One", "Model Two", "Low", "High"],
    );
    await user.keyboard("{Escape}");
    const mode = picker(en.chat.pickMode) as HTMLElement;
    expect(mode.textContent).toContain("Plan only");
    await user.click(mode);
    expect((await screen.findAllByRole("menuitemradio")).map((i) => i.textContent?.trim())).toEqual(
      ["Plan only", "Build"],
    );
    await user.keyboard("{Escape}");
    // the agent's permission picker is gone
    expect(picker(en.chat.permission.label)).toBeNull();
  });

  const managed = (mode: object, ready: boolean | null = true, restarting = false) => ({
    ...targetItem("codex", "Codex CLI", [
      deviceOptions("e2", ready, { restarting, modes: [mode], defaults: { mode: "full-access" } }),
    ]),
    extension: "local-agents",
  });
  const elevated = {
    ...opt("full-access", "Elevated"),
    launch: { agent: "codex", mode: "full-access" },
    policy: { tier: "full", requiresOwnerReview: true, canSwitch: true, restarts: true },
  };
  const localPath = "/?agent=target%3Alocal-agents%3Acodex";

  it("links a cold local target to setup before first send", async () => {
    const target = managed(elevated, false);
    await renderRouteWithCache(
      localPath,
      withTargets([
        {
          ...target,
          target: {
            ...target.target,
            devices: [
              deviceOptions("e2", false, { serviceState: "not_started", modes: [elevated] }),
            ],
          },
        },
      ]),
    );
    await screen.findByText(en.chat.localServiceNotStarted);
    expect(
      (await screen.findByRole("link", { name: en.chat.localServiceSetup })).getAttribute("href"),
    ).toContain("/p/local-agents/agents?view=setup&deviceId=e2");
  });
  const locationRef = { locationKey: "a".repeat(64), conversationId: "c1" };
  const locationSearch = new URLSearchParams(locationRef);
  const locationPath = `/?${locationSearch}`;
  const resolve = `GET ${ORG}/conversation-location?${locationSearch}`;
  const locationRoutes = () => ({
    ...withTargets([managed(elevated)]),
    [resolve]: () => json(200, { deviceId: "e2", project: { name: "core", path: "/repo/core" } }),
    [`GET ${ORG}/agents`]: () => json(200, { agents: AGENTS.agents.slice(0, 1) }),
    [`GET ${ORG}/devices/e2/projects`]: () => json(200, projects("/repo/core")),
    [`GET ${ORG}/conversation-permission-preview?deviceId=e2&project=core`]: () =>
      json(200, permissionPreview({ deviceId: "e2" })),
  });

  it("refreshes host permission after a first-send refusal without resending", async () => {
    const target = managed(elevated, false);
    const calls = stubApi({
      ...locationRoutes(),
      [`GET ${ORG}/conversation-targets`]: () =>
        json(200, {
          targets: [
            {
              ...target,
              target: {
                ...target.target,
                devices: [
                  deviceOptions("e2", false, { serviceState: "unauthorized", modes: [elevated] }),
                ],
              },
            },
          ],
        }),
      [FIRST]: () =>
        json(409, {
          error: { code: "conversation.local_service_unauthorized", message: "Denied" },
        }),
    });
    await renderRouteWithCache(locationPath, locationRoutes());
    const user = userEvent.setup();
    await user.click(_chip("Codex CLI"));
    sendComposer("keep");
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: en.owner.confirm }),
    );
    expect(
      (await screen.findByRole("link", { name: en.chat.localDeviceSettings })).getAttribute("href"),
    ).toContain("/devices/e2");
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    expect(draftText()).toBe("keep");
  });

  it("inherits a location across agents and reviews its exact root on each local launch", async () => {
    const calls = stubApi({ [FIRST]: created });
    const { calls: reads } = await renderRouteWithCache(locationPath, locationRoutes());
    expect(reads.map((r) => r.url)).not.toContain(`${ORG}/devices/e1/projects`);
    expect(picker(en.chat.projectGroup)?.textContent).toContain("core");
    const user = userEvent.setup();
    typeComposer("keep");
    await user.click(_chip("Codex CLI"));
    sendComposer();
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("/repo/core");
    await user.click(within(dialog).getByRole("button", { name: en.owner.cancel }));
    expect(draftText()).toBe("keep");
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    sendComposer();
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: en.owner.confirm }),
    );
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
    const posts = calls.filter((c) => c.method === "POST");
    expect(posts).toHaveLength(1);
    expect(bodyOf(posts[0])).toMatchObject({
      locationRef,
      deviceId: "e2",
      projectBinding: "8c5186b0a0c0dfdc305fc652b3666db64b4ce7e3f7349fa70621fcc2f6fcfd43",
      project: "core",
      message: { text: "keep" },
      confirmedLaunch: { deviceId: "e2", root: "/repo/core" },
    });
  });

  it("does not report changed controls after an unchanged reviewed launch loses its response", async () => {
    stubApi({
      [FIRST]: () => {
        throw new TypeError("Failed to fetch");
      },
    });
    await renderRouteWithCache(locationPath, locationRoutes());
    const user = userEvent.setup();
    await user.click(_chip("Codex CLI"));
    sendComposer("keep");
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: en.owner.confirm }),
    );
    const retry = await screen.findByRole("button", { name: en.chat.firstSend.retryOriginal });
    expect(retry.parentElement?.textContent).toContain(en.chat.firstSend.newRequest);
    expect(retry.parentElement?.textContent).not.toContain(en.chat.firstSend.changed);
  });

  it.each([
    [404, "device.project_not_found"],
    [422, "device.project_outside_mode"],
  ] as const)(
    "refreshes the explicit project after a %i refusal without resending",
    async (status, code) => {
      const calls = stubApi({
        ...locationRoutes(),
        [`GET ${ORG}/devices/e2/projects`]: () =>
          json(200, projects(status === 422 ? "/repo/core" : "")),
        [FIRST]: () => json(status, { error: { code, message: "Unavailable" } }),
      });
      await renderRouteWithCache(locationPath, locationRoutes());
      await choose(en.chat.projectGroup, /core/);
      sendComposer("keep");
      await screen.findByText(en.chat.external.failures.invalid_cwd);
      expect(draftText()).toBe("keep");
      sendComposer();
      expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
      expect(bodyOf(calls.find((c) => c.method === "POST"))).not.toHaveProperty("locationRef");
    },
  );

  it("blocks a local launch when the selected directory still needs confirmation", async () => {
    const routes = {
      ...locationRoutes(),
      [`GET ${ORG}/devices/e2/projects`]: () =>
        json(200, {
          supported: true,
          base: null,
          projects: [{ name: "core", path: "/repo/core", needsConfirmation: true }],
        }),
    };
    const calls = stubApi({ ...routes, [FIRST]: created });
    await renderRouteWithCache(locationPath, routes);
    await choose(en.chat.projectGroup, /core/);
    typeComposer("keep");
    await userEvent.click(_chip("Codex CLI"));
    await screen.findByText(en.chat.external.failures.invalid_cwd);
    sendComposer();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(draftText()).toBe("keep");
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("keeps the local directory confirmation rule out of unrelated targets", async () => {
    const routes = {
      ...locationRoutes(),
      [`GET ${ORG}/conversation-targets`]: () =>
        json(200, { targets: [{ ...managed(elevated), extension: "source" }] }),
      [`GET ${ORG}/devices/e2/projects`]: () =>
        json(200, {
          supported: true,
          base: null,
          projects: [{ name: "core", path: "/repo/core", needsConfirmation: true }],
        }),
    };
    const calls = stubApi({ ...routes, [FIRST]: created });
    await renderRouteWithCache(locationPath, routes);
    await choose(en.chat.projectGroup, /core/);
    await userEvent.click(_chip("Codex CLI"));
    sendComposer("keep");
    expect((await screen.findByRole("dialog")).textContent).toContain("Elevated");
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("preserves a refused native draft and only drops the reference on explicit replacement", async () => {
    let attempt = 0;
    const calls = stubApi({
      ...locationRoutes(),
      [FIRST]: () =>
        attempt++ ? created() : json(409, { error: { code: "conflict", message: "Changed" } }),
    });
    const { client } = await renderRouteWithCache(locationPath, locationRoutes());
    sendComposer("keep");
    await screen.findByText(en.errors.conflict);
    expect(draftText()).toBe("keep");
    const posts = () => calls.filter((c) => c.method === "POST");
    expect(bodyOf(posts()[0])).toMatchObject({
      locationRef,
      agentId: "ag1",
      deviceId: "e2",
      project: "core",
    });
    act(() => {
      client.setQueryData(keys.org("o1").deviceProjects("e2"), projects("/replacement"));
    });
    await screen.findByText(en.chat.external.failures.invalid_cwd);
    sendComposer();
    expect(posts()).toHaveLength(1);
    await choose(en.chat.projectGroup, /core/);
    sendComposer();
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
    expect(bodyOf(posts()[1])).not.toHaveProperty("locationRef");
    expect(bodyOf(posts()[1])).toMatchObject({
      deviceId: "e2",
      projectBinding: "241dd7dca0c7bc0bb69ebdd8ca88baf66387ca361147209cfd0eacfb5b9b353d",
      project: "core",
      message: { text: "keep" },
    });
  });

  it("keeps a device-only location on an unchanged retry without inheriting permissions", async () => {
    let attempt = 0;
    const calls = stubApi({
      [FIRST]: () => {
        if (!attempt++) throw new TypeError("Lost reply");
        return created();
      },
    });
    await renderRouteWithCache(locationPath, {
      ...locationRoutes(),
      [resolve]: () => json(200, { deviceId: "e2", project: null }),
    });
    sendComposer("keep");
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain(en.chat.firstSend.unconfirmed),
    );
    sendComposer();
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
    const posts = calls.filter((c) => c.method === "POST");
    expect(posts).toHaveLength(2);
    expect(posts[1]?.body).toBe(posts[0]?.body);
    expect(bodyOf(posts[0])).toMatchObject({
      locationRef,
      deviceId: "e2",
      permission: { profile: "request-approval" },
    });
    expect(bodyOf(posts[0])).not.toHaveProperty("project");
  });

  it.each(["online", "visibilitychange"])(
    "rechecks a pinned directory on %s without discarding the draft",
    async (event) => {
      let reads = 0;
      const calls = stubApi({
        ...locationRoutes(),
        [resolve]: () => {
          reads++;
          return json(409, { error: { code: "conflict", message: "Location changed" } });
        },
        [FIRST]: created,
      });
      await renderRouteWithCache(locationPath, locationRoutes());
      typeComposer("preserve");
      expect(reads).toBe(0);
      act(() => (event === "online" ? window : document).dispatchEvent(new Event(event)));
      await screen.findByText(en.chat.draftLocationUnavailable);
      expect(reads).toBe(1);
      expect(draftText()).toBe("preserve");
      sendComposer();
      expect(calls.some((c) => c.method === "POST")).toBe(false);
    },
  );

  it("refuses a location that changes before confirmation reaches React", async () => {
    const calls = stubApi({ [FIRST]: created });
    const { client } = await renderRouteWithCache(locationPath, locationRoutes());
    await userEvent.setup().click(_chip("Codex CLI"));
    sendComposer("keep");
    const confirm = within(await screen.findByRole("dialog")).getByRole("button", {
      name: en.owner.confirm,
    });
    act(() => {
      client.setQueryData(
        keys.org("o1").draftLocation(locationRef.locationKey, locationRef.conversationId),
        {
          deviceId: "e2",
          project: { name: "core", path: "/replacement" },
        },
      );
      confirm.click();
    });
    await screen.findByText(en.chat.draftLocationUnavailable);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    expect(draftText()).toBe("keep");
  });

  it.each([
    [en.chat.pickDevice, en.devices.personal],
    [en.chat.projectGroup, en.chat.freeMode],
  ] as const)(
    "rebinds after %s on the same sidebar plus and keeps the draft and library file",
    async (pickerLabel, value) => {
      const api = { ...locationRoutes(), [FIRST]: created };
      const calls = stubApi(api);
      window.history.replaceState(null, "", locationPath);
      try {
        const { navigate } = await renderRouteWithCache(locationPath, api);
        typeComposer("save");
        appendTokens([{ kind: "file", id: "f1", label: "report.pdf" }]);
        await choose(pickerLabel, new RegExp(value));
        expect(window.location.search).toBe("");
        expect(picker(pickerLabel)?.textContent).toContain(value);
        // Next reuses the page tree when the same location and representative are opened again.
        window.history.pushState(null, "", locationPath);
        await navigate(locationPath);
        await vi.waitFor(() => expect(picker(en.chat.projectGroup)?.textContent).toContain("core"));
        sendComposer();
        await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
        expect(bodyOf(calls.find((c) => c.method === "POST"))).toMatchObject({
          locationRef,
          deviceId: "e2",
          project: "core",
          permission: { profile: "request-approval" },
          message: {
            text: expect.stringContaining("save"),
            tokens: [expect.objectContaining({ type: "file" })],
          },
        });
      } finally {
        window.history.replaceState(null, "", "/");
      }
    },
  );

  it.each(["project", "agent"])(
    "resets only project skills after a same-name replacement (%s)",
    async (source) => {
      const name = source === "project" ? "project:inspect" : "inspect";
      const api = {
        ...locationRoutes(),
        [`GET ${ORG}/agents/ag1/invocable-skills`]: () =>
          json(200, {
            skills: [
              {
                name,
                id: name,
                source,
                description: "Inspect",
                version: 1,
                manual: false,
                fork: false,
              },
            ],
          }),
        [`GET ${ORG}/connectors/prompts`]: () => json(200, { prompts: [], unavailable: [] }),
        [FIRST]: created,
      };
      const calls = stubApi(api);
      const { client } = await renderRouteWithCache(locationPath, api);
      typeComposer("/");
      await userEvent.setup().click(await screen.findByRole("option", { name: /^inspect/ }));
      typeComposer("keep");
      act(() => {
        client.setQueryData(keys.org("o1").deviceProjects("e2"), projects("/other"));
      });
      await screen.findByText(en.chat.external.failures.invalid_cwd);
      expect(screen.getByRole("img", { name: "Skill: /inspect" })).toBeTruthy();
      await choose(en.chat.projectGroup, /core/);
      sendComposer();
      await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
      const body = bodyOf(calls.find((c) => c.method === "POST"));
      expect(body).toMatchObject({ project: "core", message: { text: "keep" } });
      if (source === "project") expect(body).not.toHaveProperty("message.skill");
      else expect(body).toHaveProperty("message.skill.name", name);
    },
  );

  it("never substitutes a default device when a location cannot be resolved", async () => {
    const calls = stubApi({ [FIRST]: created });
    await renderRouteWithCache(locationPath, {
      ...locationRoutes(),
      [resolve]: () => json(409, { error: { code: "conflict", message: "Changed" } }),
    });
    sendComposer("wait");
    expect(draftText()).toBe("wait");
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    await choose(en.chat.pickDevice, /Build box/);
    sendComposer();
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
    expect(bodyOf(calls.find((c) => c.method === "POST"))).not.toHaveProperty("locationRef");
  });

  it.each([
    ["absent", undefined, false],
    ["wrong agent", { agent: "other", mode: "full-access" }, true],
    ["wrong mode", { agent: "codex", mode: "other" }, false],
  ] as const)(
    "blocks a managed launch before review or send for %s binding",
    async (_case, launch, requiresOwnerReview) => {
      const calls = stubApi({ [FIRST]: created });
      const target = managed({
        ...elevated,
        launch,
        policy: { ...elevated.policy, requiresOwnerReview },
      });
      await renderRouteWithCache(localPath, withTargets([target]));
      await screen.findByText(en.chat.targetDeviceOnly);
      sendComposer("go");
      await screen.findByText(en.chat.noLaunch);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(calls.some((c) => c.method === "POST")).toBe(false);
      await vi.waitFor(() => expect(draftText()).toBe("go"));
    },
  );

  it.each([
    ["label", managed({ ...elevated, ...opt("full-access", "Renamed") })],
    ["readiness", managed(elevated, null)],
    ["restart", managed(elevated, true, true)],
  ] as const)("invalidates an open review after a change in %s", async (_case, replacement) => {
    const calls = stubApi({ [FIRST]: created });
    const { client } = await renderRouteWithCache(localPath, withTargets([managed(elevated)]));
    await screen.findByText(en.chat.targetDeviceOnly);
    sendComposer("go");
    await screen.findByRole("dialog");
    act(() => {
      client.setQueryData(conversationTargetsQuery("o1").queryKey, { targets: [replacement] });
    });
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await vi.waitFor(() => expect(draftText()).toBe("go"));
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it.each([
    { offered: [], expected: undefined },
    { offered: ["deep.strict"], expected: "deep.strict" },
    { offered: undefined, expected: "low" },
  ])("uses the selected model's effort list: $offered", async ({ offered, expected }) => {
    const calls = stubApi({ [FIRST]: created });
    const options = deviceOptions("e2", true, {
      models: [{ ...opt("m1", "Model One"), ...(offered ? { efforts: offered } : {}) }],
      defaults: { model: "m1", mode: "plan", effort: offered?.[0] ?? "low" },
    });
    await renderRouteWithCache(
      "/?agent=target%3Aagent-codex%3Acodex",
      withTargets([targetItem("codex", "Codex CLI", [options])]),
    );
    await screen.findByText(en.chat.targetDeviceOnly);
    const user = userEvent.setup();
    await user.click(picker(en.chat.pickModel) as HTMLElement);
    expect(
      (await screen.findAllByRole("menuitemradio")).map((item) => item.textContent?.trim()),
    ).toEqual(["Model One", ...(offered ?? ["Low", "High"])]);
    await user.keyboard("{Escape}");
    sendComposer("go");
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
    const body = bodyOf(calls.find((c) => c.method === "POST"));
    if (expected === undefined) expect(body).not.toHaveProperty("effort");
    else expect(body).toMatchObject({ model: "m1", effort: expected });
  });

  it("clears unsupported effort without reviving it when switching back", async () => {
    const calls = stubApi({ [FIRST]: created });
    const options = deviceOptions("e2", true, {
      models: [opt("m1", "Model One"), { ...opt("m2", "Model Two"), efforts: ["deep.strict"] }],
    });
    await renderRouteWithCache(
      "/?agent=target%3Aagent-codex%3Acodex",
      withTargets([targetItem("codex", "Codex CLI", [options])]),
    );
    await screen.findByText(en.chat.targetDeviceOnly);
    const user = userEvent.setup();
    for (const name of ["High", "Model Two", "Model One"]) {
      await user.click(picker(en.chat.pickModel) as HTMLElement);
      await user.click(await screen.findByRole("menuitemradio", { name }));
      await user.keyboard("{Escape}");
    }
    sendComposer("go");
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toMatchObject({
      model: "m1",
      effort: "low",
    });
  });

  it.each([
    { model: "missing", expected: "high" },
    { model: "m1", expected: undefined },
  ])(
    "uses device efforts only without a valid default model ($model)",
    async ({ model, expected }) => {
      const calls = stubApi({ [FIRST]: created });
      const options = deviceOptions("e2", true, {
        models: [{ ...opt("m1", "Model One"), efforts: ["low"] }],
        defaults: { model, effort: "high", mode: "plan" },
      });
      await renderRouteWithCache(
        "/?agent=target%3Aagent-codex%3Acodex",
        withTargets([targetItem("codex", "Codex CLI", [options])]),
      );
      await screen.findByText(en.chat.targetDeviceOnly);
      sendComposer("go");
      await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
      const body = bodyOf(calls.find((c) => c.method === "POST"));
      if (expected === undefined) {
        expect(body).toHaveProperty("model", "m1");
        expect(body).not.toHaveProperty("effort");
      } else {
        expect(body).not.toHaveProperty("model");
        expect(body).toHaveProperty("effort", expected);
      }
    },
  );

  it("uses an explicitly selected model's opaque effort even without a device list", async () => {
    const calls = stubApi({ [FIRST]: created });
    const options = deviceOptions("e2", true, {
      efforts: [],
      models: [opt("m1", "Model One"), { ...opt("m2", "Model Two"), efforts: ["deep.strict"] }],
    });
    await renderRouteWithCache(
      "/?agent=target%3Aagent-codex%3Acodex",
      withTargets([targetItem("codex", "Codex CLI", [options])]),
    );
    await screen.findByText(en.chat.targetDeviceOnly);
    const user = userEvent.setup();
    for (const name of ["Model Two", "deep.strict"]) {
      await user.click(picker(en.chat.pickModel) as HTMLElement);
      await user.click(await screen.findByRole("menuitemradio", { name }));
      await user.keyboard("{Escape}");
    }
    sendComposer("go");
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toMatchObject({
      model: "m2",
      effort: "deep.strict",
    });
  });

  it("does not restore a withdrawn effort after two refreshes of the same device", async () => {
    const calls = stubApi({ [FIRST]: created });
    const target = (efforts: string[]) =>
      targetItem("codex", "Codex CLI", [
        deviceOptions("e2", true, {
          models: [{ ...opt("m1", "Model One"), efforts }],
        }),
      ]);
    const { client } = await renderRouteWithCache(
      "/?agent=target%3Aagent-codex%3Acodex",
      withTargets([target(["low", "high"])]),
    );
    await screen.findByText(en.chat.targetDeviceOnly);
    const user = userEvent.setup();
    const model = () => picker(en.chat.pickModel) as HTMLElement;
    await user.click(model());
    await user.click(await screen.findByRole("menuitemradio", { name: "High" }));
    await user.keyboard("{Escape}");
    await vi.waitFor(() => expect(model().textContent).toContain("High"));
    for (const efforts of [[], ["low", "high"]]) {
      act(() => {
        client.setQueryData(conversationTargetsQuery("o1").queryKey, {
          targets: [target(efforts)],
        });
      });
      await vi.waitFor(() =>
        expect(model().textContent).toContain(efforts.length ? "Low" : "Model One"),
      );
      await vi.waitFor(() => expect(model().textContent).not.toContain("High"));
    }
    sendComposer("go");
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
    expect(bodyOf(calls.find((c) => c.method === "POST"))).toMatchObject({
      model: "m1",
      effort: "low",
    });
  });

  it("rechecks model-specific effort before accepting an owner review", async () => {
    const calls = stubApi({ [FIRST]: created });
    const target = (efforts: string[]) => ({
      ...targetItem("codex", "Codex CLI", [
        deviceOptions("e2", true, {
          models: [{ ...opt("m1", "Model One"), efforts }],
          modes: [elevated],
          defaults: { model: "m1", effort: "high", mode: "full-access" },
        }),
      ]),
      extension: "local-agents",
    });
    const { client } = await renderRouteWithCache(localPath, withTargets([target(["high"])]));
    await screen.findByText(en.chat.targetDeviceOnly);
    sendComposer("go");
    const confirm = within(await screen.findByRole("dialog")).getByRole("button", {
      name: en.owner.confirm,
    });
    await act(async () => {
      client.setQueryData(conversationTargetsQuery("o1").queryKey, { targets: [target([])] });
      confirm.click();
    });
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    await vi.waitFor(() => expect(draftText()).toBe("go"));
  });

  it.each(["device", "directory"])(
    "rechecks the %s before accepting a pending launch",
    async (changed) => {
      const calls = stubApi({
        [FIRST]: created,
        [`GET ${ORG}/devices/e2/projects`]: () => json(200, projects("/src/core")),
      });
      const { client } = await renderRouteWithCache(localPath, withTargets([managed(elevated)]));
      await choose(en.chat.projectGroup, /core/);
      sendComposer("keep");
      const dialog = await screen.findByRole("dialog");
      expect(dialog.textContent).toContain("/src/core");
      const confirm = within(dialog).getByRole("button", { name: en.owner.confirm });
      await act(async () => {
        if (changed === "device")
          client.setQueryData(keys.org("o1").devices(), { ...DEVICES, items: [] });
        else client.setQueryData(keys.org("o1").deviceProjects("e2"), projects("/other"));
        confirm.click();
      });
      await vi.waitFor(() => expect(draftText()).toBe("keep"));
      expect(calls.some((c) => c.method === "POST")).toBe(false);
    },
  );

  it.each(["before render", "after render"])(
    "rejects retained project data on a failed review refresh %s",
    async (timing) => {
      const route = `GET ${ORG}/devices/e2/projects`;
      let denied = false;
      const calls = stubApi({
        [FIRST]: created,
        [route]: () =>
          denied
            ? json(403, { code: "device.denied", message: "Denied" })
            : json(200, projects("/src/core")),
      });
      const { client } = await renderRouteWithCache(localPath, withTargets([managed(elevated)]));
      await choose(en.chat.projectGroup, /core/);
      sendComposer("keep");
      const confirm = within(await screen.findByRole("dialog")).getByRole("button", {
        name: en.owner.confirm,
      });
      denied = true;
      const queryKey = keys.org("o1").deviceProjects("e2");
      await act(async () => {
        await client.invalidateQueries({ queryKey });
        expect(client.getQueryState(queryKey)).toMatchObject({
          status: "error",
          data: projects("/src/core"),
        });
        if (timing === "before render") confirm.click();
      });
      await screen.findByText(en.chat.external.failures.invalid_cwd);
      expect(screen.queryByRole("dialog")).toBeNull();
      await vi.waitFor(() => expect(draftText()).toBe("keep"));
      expect(calls.some((c) => c.method === "POST")).toBe(false);
    },
  );

  it("rejects confirmation when the cache changes before React renders the new launch", async () => {
    const calls = stubApi({ [FIRST]: created });
    const { client } = await renderRouteWithCache(localPath, withTargets([managed(elevated)]));
    await screen.findByText(en.chat.targetDeviceOnly);
    sendComposer("go");
    const confirm = within(await screen.findByRole("dialog")).getByRole("button", {
      name: en.owner.confirm,
    });
    await act(async () => {
      client.setQueryData(conversationTargetsQuery("o1").queryKey, {
        targets: [managed({ ...elevated, launch: { agent: "other", mode: "full-access" } })],
      });
      confirm.click();
    });
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    await vi.waitFor(() => expect(draftText()).toBe("go"));
  });

  it("sends a non-full managed launch without a review or confirmation payload", async () => {
    const calls = stubApi({ [FIRST]: created });
    const mode = "default";
    const options = deviceOptions("e2", true, {
      modes: [
        {
          ...opt(mode, "Project edits"),
          launch: { agent: "codex", mode },
          policy: { tier: "edits", requiresOwnerReview: false, canSwitch: true, restarts: true },
        },
      ],
      defaults: { mode },
    });
    await renderRouteWithCache(
      "/",
      withTargets([{ ...targetItem("codex", "Codex CLI", [options]), extension: "local-agents" }]),
    );
    const user = userEvent.setup();
    await user.click(await within(row() as HTMLElement).findByRole("button", { name: "More +3" }));
    await user.click(await screen.findByRole("option", { name: /Codex CLI/ }));
    sendComposer("go");
    await vi.waitFor(() => expect(calls.some((c) => c.method === "POST")).toBe(true));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(bodyOf(calls.find((c) => c.method === "POST"))).not.toHaveProperty("confirmedLaunch");
  });

  it("requires review of the exact local launch before the first message", async () => {
    const calls = stubApi({ [FIRST]: created });
    const mode = "full-access";
    const options = deviceOptions("e2", true, {
      modes: [
        {
          ...opt("native", "Full access"),
          policy: { tier: "full", requiresOwnerReview: true, restarts: true, canSwitch: true },
          launch: { agent: "codex", mode },
        },
      ],
      defaults: { mode: "native" },
    });
    await renderRouteWithCache(
      "/",
      withTargets([{ ...targetItem("workspace", "Codex CLI", [options]), extension: "source" }]),
    );
    const user = userEvent.setup();
    await user.click(await within(row() as HTMLElement).findByRole("button", { name: "More +3" }));
    await user.click(await screen.findByRole("option", { name: /Codex CLI/ }));
    sendComposer("go");
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Build box");
    expect(dialog.textContent).toContain("~/.capybara/workspace/…");
    expect(dialog.textContent).toContain("Full access");
    expect(dialog.textContent).toContain(en.owner.yolo);
    expect(dialog.textContent).not.toContain(en.owner.restartSession);
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    await user.click(within(dialog).getByRole("button", { name: en.owner.confirm }));
    await vi.waitFor(() =>
      expect(bodyOf(calls.find((c) => c.method === "POST"))).toMatchObject({
        mode: "native",
        confirmedLaunch: { deviceId: "e2", agent: "codex", mode, root: "~/.capybara/workspace/e2" },
      }),
    );
  });

  it.each([320, 390, 720, 1280])(
    "keeps mode selection without empty model or effort controls at %i px",
    async (width) => {
      stubWindowWidth(width);
      const calls = stubApi({ [FIRST]: created });
      const options = deviceOptions("e2", true, {
        models: [],
        efforts: [],
        modes: ["plan", "build"].map((mode) => ({
          ...opt(mode, mode === "plan" ? "Plan only" : "Build"),
          launch: { agent: "kimi", mode },
          policy: {
            tier: mode === "plan" ? "read-only" : "edits",
            requiresOwnerReview: false,
            canSwitch: true,
            restarts: false,
          },
        })),
        defaults: { mode: "plan" },
      });
      await renderRouteWithCache(
        "/?agent=target%3Alocal-agents%3Akimi",
        withTargets([
          {
            ...targetItem("kimi", "Kimi", [options]),
            extension: "local-agents",
            label: "Kimi",
            displayName: { en: "Kimi", zh: "Kimi" },
          },
        ]),
      );
      await screen.findByText(en.chat.targetDeviceOnly);
      expect(picker(en.chat.pickModel)).toBeNull();
      expect(picker(en.chat.pickEffort)).toBeNull();
      expect(document.querySelector('[data-part="composer-options"]')).toBeNull();
      const user = userEvent.setup();
      await user.click(picker(en.chat.pickMode) as HTMLElement);
      await user.click(await screen.findByRole("menuitemradio", { name: "Build" }));
      sendComposer("go");
      await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
      const body = bodyOf(calls.find((c) => c.method === "POST"));
      expect(body).toMatchObject({
        target: { extension: "local-agents", targetKey: "kimi" },
        mode: "build",
      });
      expect(body).not.toHaveProperty("model");
      expect(body).not.toHaveProperty("effort");
    },
  );

  it.each([390, 720, 1280])("sends a target effort without models at %i px", async (width) => {
    stubWindowWidth(width);
    const calls = stubApi({ [FIRST]: created });
    const options = deviceOptions("e2", true, {
      models: [],
      defaults: { effort: "low", mode: "plan" },
    });
    await renderRouteWithCache(
      "/?agent=target%3Aagent-codex%3Acodex",
      withTargets([targetItem("codex", "Codex CLI", [options])]),
    );
    await screen.findByText(en.chat.targetDeviceOnly);
    const user = userEvent.setup();
    if (width === 390) {
      await user.click(document.querySelector('[data-part="composer-options"]') as HTMLElement);
      const sheet = within(await screen.findByRole("dialog"));
      expect(document.querySelector('[data-group="model"]')).toBeNull();
      await user.click(sheet.getByText("High"));
      await user.keyboard("{Escape}");
    } else {
      expect(picker(en.chat.pickModel)).toBeNull();
      const trigger = picker(en.chat.pickEffort) as HTMLButtonElement;
      expect(trigger.disabled).toBe(false);
      await user.click(trigger);
      const menu = within(await screen.findByRole("menu"));
      expect(menu.queryByRole("searchbox")).toBeNull();
      expect(document.querySelector('[data-part="menu-empty"]')).toBeNull();
      expect(menu.queryByRole("textbox")).toBeNull();
      expect(menu.getAllByRole("menuitemradio").map((item) => item.textContent)).toEqual([
        "Low",
        "High",
      ]);
      await user.click(menu.getByRole("menuitemradio", { name: "High" }));
      await user.keyboard("{Escape}");
    }
    await vi.waitFor(() => expect(picker(en.chat.pickMode)?.textContent).toContain("Plan only"));
    sendComposer("go");
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
    const body = bodyOf(calls.find((c) => c.method === "POST"));
    expect(body).toMatchObject({ effort: "high", mode: "plan", message: { text: "go" } });
    expect(body).not.toHaveProperty("model");
    expect(body).not.toHaveProperty("permission");
  });

  it("send posts a target first message", async () => {
    const calls = stubApi({ [FIRST]: created });
    await renderRouteWithCache(
      "/",
      withTargets([targetItem("codex", "Codex CLI", [deviceOptions("e2", true)])]),
    );
    const user = userEvent.setup();
    await user.click(await within(row() as HTMLElement).findByRole("button", { name: "More +3" }));
    await user.click(await screen.findByRole("option", { name: /Codex CLI/ }));
    await user.click(picker(en.chat.pickMode) as HTMLElement);
    await user.click(await screen.findByRole("menuitemradio", { name: "Build" }));
    sendComposer("go");
    await vi.waitFor(() => expect(router.replace).toHaveBeenCalledWith("/chat/c9"));
    const body = bodyOf(calls.find((c) => c.method === "POST")) as Record<string, unknown>;
    expect(body).toMatchObject({
      target: { extension: "agent-codex", targetKey: "codex" },
      deviceId: "e2",
      model: "m1",
      effort: "low",
      mode: "build",
      message: { text: "go" },
    });
    expect(body).not.toHaveProperty("agentId");
    expect(body).not.toHaveProperty("permission");
  });

  it("a not-ready device is disabled and a device that cannot tell is selectable", async () => {
    await renderRouteWithCache(
      "/",
      withTargets([
        targetItem("codex", "Codex CLI", [deviceOptions("e1", false), deviceOptions("e2", null)]),
      ]),
    );
    const user = userEvent.setup();
    await user.click(await within(row() as HTMLElement).findByRole("button", { name: "More +3" }));
    await user.click(await screen.findByRole("option", { name: /Codex CLI/ }));
    // the not-ready device is never the starting one
    const device = picker(en.chat.pickDevice) as HTMLElement;
    expect(device.textContent).toContain("Build box");
    await user.click(device);
    const notReady = await screen.findByRole("menuitemradio", {
      name: new RegExp(en.devices.personal),
    });
    expect(notReady.hasAttribute("data-disabled")).toBe(true);
    expect(notReady.textContent).toContain(en.chat.targetNotReady);
    // a device that has no deviceOptions is not listed at all
    expect(screen.queryByRole("menuitemradio", { name: /Old box/ })).toBeNull();
    expect(
      screen.getByRole("menuitemradio", { name: /Build box/ }).hasAttribute("data-disabled"),
    ).toBe(false);
  });
});
