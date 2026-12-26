import { ComposerBox } from "@capybara-hq/design";
import { describeNestedBox, findNestedBoxes } from "@capybara-hq/design/reference";
import { useQuery } from "@tanstack/react-query";
import { act, cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { cloudSelection, useSelection } from "../src/components/conversation/useSelection";
import { useEnableAsk } from "../src/components/use-enable-ask";
import { enableSubjectHref, modelSubject } from "../src/lib/catalog";
import { modelsQuery } from "../src/lib/query/conversation";
import type { Me } from "../src/lib/session";
import { renderEditAgent } from "./support/agents";
import { bodyOf, type Call, json, stubApi } from "./support/api";
import { resetNavigation } from "./support/navigation";
import { renderRouteWithCache } from "./support/query";
import { ME, renderPage } from "./support/render";
import type { Routes } from "./support/server";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));

/**
 * "Ask to turn on" in the capability pickers (org-usable spec "Members and guests"): a
 * member sees an off entry the kernel marks requestable as an unavailable row, asks for it once,
 * then sees the pending state; a 200 duplicate is the same pending state; a guest gets no row (the
 * kernel sends no request fields); an org admin gets the status but never an ask; the composer's
 * model picker reads its list again as it opens; a refusal says what happened in the member's terms.
 */

const ORG = "/api/v1/orgs/o1";
const T = "2026-12-02T08:00:00.000Z";
const E = en.enableAsk;

const as = (role: "guest" | "member" | "admin"): Me => ({
  ...ME,
  account: { ...ME.account, isSuperAdmin: false },
  memberships: [{ orgId: "o1", slug: "acme", name: "Acme", role }],
});
const MEMBER = as("member");

const CAPS = { tools: true, vision: false, reasoning: false };
const chat = (id: string, displayName: string) => ({
  id,
  displayName,
  kind: "chat",
  contextWindow: 100_000,
  capabilities: CAPS,
  parameters: [],
});
/** One usable model; Vision off and requestable; Audio off and asked for already. */
const providers = (pending: { vision?: string | null } = {}, requestable = true) => ({
  providers: [
    {
      provider: "ns",
      displayName: { en: "Northstar", zh: "Northstar" },
      icon: null,
      models: [chat("std", "Northstar Standard")],
      requestableModels: requestable
        ? [
            { ...chat("vision", "Northstar Vision"), requestable: true, pendingRequestId: null },
            { ...chat("audio", "Northstar Audio"), requestable: true, pendingRequestId: "rq0" },
          ].map((m) =>
            m.id === "vision" && pending.vision !== undefined
              ? { ...m, pendingRequestId: pending.vision }
              : m,
          )
        : [],
    },
  ],
});

const request = (over: Record<string, unknown> = {}) => ({
  id: "rq1",
  kind: "enable",
  status: "pending",
  item: null,
  entry: null,
  requester: null,
  note: "",
  reason: null,
  decidedAt: null,
  createdAt: T,
  enable: {
    target: { kind: "model", id: '["ns","vision"]' },
    subject: { kind: "model", id: '["ns","vision"]' },
    name: "vision",
    displayName: null,
    cancelReason: null,
  },
  ...over,
});

const settle = () => act(() => new Promise((r) => setTimeout(r, 20)));
const modelReads = (calls: Call[]) =>
  calls.filter((c) => c.method === "GET" && c.url.startsWith(`${ORG}/models`)).length;
const asks = (calls: Call[]) =>
  calls.filter((c) => c.method === "POST" && c.url === `${ORG}/catalog-requests/enable`);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** The composer's model picker, as the conversation pages build it (the real hooks). */
function ComposerModelPicker() {
  const list = useQuery(modelsQuery("o1")).data?.providers;
  const ask = useEnableAsk("o1");
  const selection = useSelection(list, undefined, undefined, { newConversation: true, ask });
  return (
    <ComposerBox
      pickers={{}}
      selection={cloudSelection("draft", selection, undefined, "")}
      segments={[]}
      onChange={() => {}}
      onAttach={() => {}}
      onSubmit={() => {}}
      placeholder="Message"
      send={{ mode: "send", onClick: () => {} }}
    />
  );
}

const openPicker = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(await screen.findByRole("button", { name: /^Switch model: / }));
  return screen.getByRole("menu");
};

describe("the composer's model picker", () => {
  /** Models answer `first`, then `after` (once asked); the ask answers `status`. */
  function routes(status = 201, after = providers({ vision: "rq1" })): Routes {
    let asked = false;
    return {
      [`GET ${ORG}/models`]: () => json(200, asked ? after : providers()),
      [`POST ${ORG}/catalog-requests/enable`]: () => {
        asked = true;
        return json(status, { request: request() });
      },
      [`GET ${ORG}/inbox`]: () => json(200, { items: [], truncated: false }),
      [`GET ${ORG}/catalog`]: () => json(200, { items: [] }),
    };
  }

  it("a member sees the off model as a row, asks, and sees the pending state; it is never a choice", async () => {
    const user = userEvent.setup();
    const calls = stubApi(routes());
    renderPage(<ComposerModelPicker />, { me: MEMBER });
    const menu = await openPicker(user);
    // the choices are the usable models only
    expect(
      within(menu)
        .getAllByRole("menuitemradio")
        .map((i) => i.textContent),
    ).toEqual(["Northstar Standard"]);
    // named by what it does (the sheet button's name), under the provider's label
    const vision = within(menu).getByRole("menuitem", { name: `${E.ask} · Northstar Vision` });
    expect(vision.textContent).toBe(`Northstar Vision${E.off}${E.ask}`);
    // asked for already by someone: the pending state, no ask, named by name and status
    const audio = within(menu).getByRole("menuitem", {
      name: `Northstar Audio · ${E.pending}`,
    });
    expect(audio.textContent).toBe(`Northstar Audio${E.pending}`);
    expect(audio.hasAttribute("data-disabled")).toBe(true);
    await user.click(vision);
    await vi.waitFor(() => expect(asks(calls)).toHaveLength(1));
    expect(bodyOf(asks(calls)[0])).toEqual({
      subject: { kind: "model", id: JSON.stringify(["ns", "vision"]) },
    });
    // the toast, and the list read again: the row is pending now
    expect((await screen.findAllByText(E.pending)).length).toBeGreaterThan(0);
    const again = await openPicker(user);
    await vi.waitFor(() =>
      expect(
        within(again).getByRole("menuitem", { name: `Northstar Vision · ${E.pending}` })
          .textContent,
      ).toBe(`Northstar Vision${E.pending}`),
    );
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
  });

  it("the ask invalidates the pickers' lists, the inbox and the catalog: the open lists are read again", async () => {
    const user = userEvent.setup();
    const calls = stubApi(routes());
    renderPage(<ComposerModelPicker />, { me: MEMBER });
    const menu = await openPicker(user);
    const before = modelReads(calls);
    await user.click(within(menu).getByRole("menuitem", { name: `${E.ask} · Northstar Vision` }));
    await vi.waitFor(() => expect(modelReads(calls)).toBeGreaterThan(before));
  });

  it("a 200 duplicate (the org's pending request) ends in the same pending state", async () => {
    const user = userEvent.setup();
    stubApi(routes(200));
    renderPage(<ComposerModelPicker />, { me: MEMBER });
    await user.click(
      within(await openPicker(user)).getByRole("menuitem", { name: `${E.ask} · Northstar Vision` }),
    );
    expect((await screen.findAllByText(E.pending)).length).toBeGreaterThan(0);
    const again = await openPicker(user);
    await vi.waitFor(() =>
      expect(
        within(again).getByRole("menuitem", { name: `Northstar Vision · ${E.pending}` })
          .textContent,
      ).toBe(`Northstar Vision${E.pending}`),
    );
  });

  it("a guest gets no rows: the kernel sends no request fields, so nothing is drawn", async () => {
    const user = userEvent.setup();
    stubApi({ [`GET ${ORG}/models`]: () => json(200, providers({}, false)) });
    renderPage(<ComposerModelPicker />, { me: as("guest") });
    const menu = await openPicker(user);
    expect(within(menu).queryAllByRole("menuitem")).toEqual([]);
    expect(within(menu).queryByText(E.ask)).toBeNull();
  });

  it("an org admin gets no rows: never an ask to themselves, never a dead disabled row", async () => {
    const user = userEvent.setup();
    const calls = stubApi(routes());
    renderPage(<ComposerModelPicker />, { me: as("admin") });
    const menu = await openPicker(user);
    expect(within(menu).queryAllByRole("menuitem")).toEqual([]);
    expect(within(menu).queryByText("Northstar Vision")).toBeNull();
    await settle();
    expect(asks(calls)).toHaveLength(0);
  });

  it("opening the picker reads the models again (other people's requests and switches)", async () => {
    const user = userEvent.setup();
    const calls = stubApi(routes());
    renderPage(<ComposerModelPicker />, { me: MEMBER });
    await screen.findByRole("button", { name: /^Switch model: / });
    await vi.waitFor(() => expect(modelReads(calls)).toBe(1));
    await openPicker(user);
    await vi.waitFor(() => expect(modelReads(calls)).toBe(2));
    await user.keyboard("{Escape}");
    await openPicker(user);
    await vi.waitFor(() => expect(modelReads(calls)).toBe(3));
    // no polling: nothing more without an open
    await settle();
    expect(modelReads(calls)).toBe(3);
  });

  it.each([
    ["model.not_found", 404, E.errors.notFound],
    ["catalog.request_invalid", 409, E.errors.invalid],
  ])(
    "a %s refusal says so in the member's terms and reads the list again",
    async (code, status, text) => {
      const user = userEvent.setup();
      const calls = stubApi({
        [`GET ${ORG}/models`]: () => json(200, providers()),
        [`POST ${ORG}/catalog-requests/enable`]: () =>
          json(status, { error: { code, message: "refused" } }),
        [`GET ${ORG}/inbox`]: () => json(200, { items: [], truncated: false }),
        [`GET ${ORG}/catalog`]: () => json(200, { items: [] }),
      });
      renderPage(<ComposerModelPicker />, { me: MEMBER });
      const menu = await openPicker(user);
      const before = modelReads(calls);
      await user.click(within(menu).getByRole("menuitem", { name: `${E.ask} · Northstar Vision` }));
      expect(await screen.findByText(text)).toBeTruthy();
      await vi.waitFor(() => expect(modelReads(calls)).toBeGreaterThan(before));
    },
  );

  it("says it in Chinese: 本组织未启用 · 申请启用 · 已向组织管理员发送申请", async () => {
    const user = userEvent.setup();
    stubApi(routes());
    renderPage(<ComposerModelPicker />, { me: MEMBER, locale: "zh" });
    await user.click(await screen.findByRole("button", { name: /^切换模型: / }));
    const menu = screen.getByRole("menu");
    expect(
      within(menu).getByRole("menuitem", { name: `${zh.enableAsk.ask} · Northstar Vision` })
        .textContent,
    ).toBe(`Northstar Vision${zh.enableAsk.off}${zh.enableAsk.ask}`);
    expect(
      within(menu).getByRole("menuitem", { name: `Northstar Audio · ${zh.enableAsk.pending}` })
        .textContent,
    ).toBe(`Northstar Audio${zh.enableAsk.pending}`);
  });
});

describe("the agent page's pickers (connectors in Tools, models in Model)", () => {
  beforeEach(() => resetNavigation("/agents/ag1"));
  const agent = {
    id: "ag1",
    orgId: "o1",
    ownerAccountId: "a1",
    visibility: "private",
    currentVersion: 1,
    memberIds: null,
    needsReassignment: false,
    createdAt: T,
    updatedAt: T,
    profile: { avatar: null, description: "", quickActions: [], updatedAt: T },
    definition: {
      name: "Helper",
      instructions: "Help.",
      model: { provider: "ns", model: "std" },
      fallback: null,
      modelParams: {},
      fallbackParams: {},
      disabledTools: [],
      toolPolicies: {},
    },
  };
  const connector = (
    id: string,
    name: string,
    over: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    id,
    name,
    slug: name.toLowerCase(),
    status: "active",
    auth: { type: "none" },
    setup: "ready",
    tools: [],
    ...over,
  });
  const pageRoutes = (connectors: unknown[], pendingConnector: string | null = null): Routes => {
    let asked = false;
    return {
      [`GET ${ORG}/agents/ag1`]: () => json(200, { agent }),
      [`GET ${ORG}/models`]: () => json(200, providers()),
      [`GET ${ORG}/connectors`]: () =>
        json(200, {
          connectors: connectors.map((c) =>
            asked && (c as { id: string }).id === "cn2"
              ? { ...(c as object), pendingRequestId: pendingConnector ?? "rq2" }
              : c,
          ),
        }),
      [`GET ${ORG}/connectors/cn1`]: () => json(200, { connector: connector("cn1", "Tracker") }),
      [`POST ${ORG}/catalog-requests/enable`]: () => {
        asked = true;
        return json(201, { request: request() });
      },
      [`GET ${ORG}/inbox`]: () => json(200, { items: [], truncated: false }),
      [`GET ${ORG}/catalog`]: () => json(200, { items: [] }),
      [`GET ${ORG}/components`]: () => json(200, { components: [] }),
    };
  };
  const off = connector("cn2", "Wiki", {
    status: "disabled",
    requestable: true,
    pendingRequestId: null,
  });

  it("Tools: a member's off connector is a row with its status and the ask, which posts the connector", async () => {
    const r = pageRoutes([connector("cn1", "Tracker"), off]);
    const calls = stubApi(r);
    await renderEditAgent({ routes: r, section: "tools", me: MEMBER });
    const list = await screen.findByRole("list", { name: en.agents.form.groupsLabel });
    const row = within(list).getByText("Wiki").closest("li") as HTMLElement;
    expect(within(row).getByText(E.off)).toBeTruthy();
    // no configure: it is no group of tools
    expect(within(row).queryByRole("button", { name: /Configure/ })).toBeNull();
    await userEvent.setup().click(within(row).getByRole("button", { name: `${E.ask} · Wiki` }));
    await vi.waitFor(() => expect(asks(calls)).toHaveLength(1));
    expect(bodyOf(asks(calls)[0])).toEqual({ subject: { kind: "connector", id: "cn2" } });
    await vi.waitFor(() =>
      expect(
        within(within(list).getByText("Wiki").closest("li") as HTMLElement).getByText(E.pending),
      ).toBeTruthy(),
    );
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
  });

  it("Tools: the ask shows loading while it runs, then focus moves to the row's status, never the page", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    const base = pageRoutes([connector("cn1", "Tracker"), off]);
    const r: Routes = {
      ...base,
      [`POST ${ORG}/catalog-requests/enable`]: async (c) => {
        await held;
        return (base[`POST ${ORG}/catalog-requests/enable`] as (c: Call) => Response)(c);
      },
    };
    stubApi(r);
    await renderEditAgent({ routes: r, section: "tools", me: MEMBER });
    const list = await screen.findByRole("list", { name: en.agents.form.groupsLabel });
    const button = within(list).getByRole("button", { name: `${E.ask} · Wiki` });
    await userEvent.setup().click(button);
    await vi.waitFor(() => expect(button.getAttribute("aria-busy")).toBe("true"));
    await act(async () => release());
    await vi.waitFor(() => expect(document.activeElement?.textContent).toBe(E.pending));
    expect(document.activeElement?.getAttribute("tabindex")).toBe("-1");
    expect(document.activeElement?.closest("li")?.textContent).toContain("Wiki");
  });

  it("Model: after the ask, focus moves to the row's status", async () => {
    let asked = false;
    const base = pageRoutes([]);
    const r: Routes = {
      ...base,
      [`GET ${ORG}/models`]: () => json(200, asked ? providers({ vision: "rq1" }) : providers()),
      [`POST ${ORG}/catalog-requests/enable`]: () => {
        asked = true;
        return json(201, { request: request() });
      },
    };
    stubApi(r);
    await renderEditAgent({ routes: r, section: "model", me: MEMBER });
    const list = await screen.findByRole("list", { name: E.offModels });
    await userEvent
      .setup()
      .click(within(list).getByRole("button", { name: `${E.ask} · Northstar Vision` }));
    await vi.waitFor(() =>
      expect(document.activeElement?.closest("li")?.textContent).toBe(
        `Northstar Vision${E.pending}`,
      ),
    );
    expect(document.activeElement?.textContent).toBe(E.pending);
  });

  it("Tools: an org admin's off connector links to its page without an ask; a guest's list has no such row", async () => {
    const r = pageRoutes([connector("cn1", "Tracker"), off]);
    stubApi(r);
    await renderEditAgent({ routes: r, section: "tools", me: as("admin") });
    const list = await screen.findByRole("list", { name: en.agents.form.groupsLabel });
    const row = within(list).getByText("Wiki").closest("li") as HTMLElement;
    // the status and a handoff to the connector's page, where an admin turns it on
    expect(within(row).getByText(E.offAdmin)).toBeTruthy();
    expect(within(row).queryByRole("button")).toBeNull();
    expect(within(row).getByRole("link", { name: "Wiki" }).getAttribute("href")).toBe(
      "/connectors/cn2",
    );
    cleanup();
    // the kernel sends a guest no request fields: the disabled connector is not offered at all
    const { requestable: _r, pendingRequestId: _p, ...plain } = off;
    const g = pageRoutes([connector("cn1", "Tracker"), plain]);
    stubApi(g);
    await renderEditAgent({ routes: g, section: "tools", me: MEMBER });
    const guestList = await screen.findByRole("list", { name: en.agents.form.groupsLabel });
    expect(within(guestList).queryByText("Wiki")).toBeNull();
  });

  it("Model: an org admin's off model links to its model service's settings page, without an ask", async () => {
    const r = pageRoutes([]);
    const calls = stubApi(r);
    await renderEditAgent({ routes: r, section: "model", me: as("admin") });
    const list = await screen.findByRole("list", { name: E.offModels });
    const vision = within(list).getByText("Northstar Vision").closest("li") as HTMLElement;
    expect(within(vision).getByText(E.offAdmin)).toBeTruthy();
    expect(within(vision).queryByRole("button")).toBeNull();
    expect(
      within(vision).getByRole("link", { name: "Northstar Vision" }).getAttribute("href"),
    ).toBe("/capabilities/models/ns");
    await settle();
    expect(asks(calls)).toHaveLength(0);
  });

  it("Model: the off models are listed under the selects with the ask, never as options", async () => {
    const r = pageRoutes([]);
    const calls = stubApi(r);
    await renderEditAgent({ routes: r, section: "model", me: MEMBER });
    const list = await screen.findByRole("list", { name: E.offModels });
    const vision = within(list).getByText("Northstar Vision").closest("li") as HTMLElement;
    expect(within(vision).getByText(E.off)).toBeTruthy();
    const audio = within(list).getByText("Northstar Audio").closest("li") as HTMLElement;
    expect(within(audio).getByText(E.pending)).toBeTruthy();
    expect(within(audio).queryByRole("button")).toBeNull();
    await userEvent
      .setup()
      .click(within(vision).getByRole("button", { name: `${E.ask} · Northstar Vision` }));
    await vi.waitFor(() => expect(asks(calls)).toHaveLength(1));
    expect(bodyOf(asks(calls)[0])).toEqual({ subject: modelSubject("ns", "vision") });
  });
});

describe("the agent templates (members' new agent from a template)", () => {
  const PATH = "/agents?tab=templates";
  beforeEach(() => {
    resetNavigation(PATH);
    window.history.replaceState(null, "", PATH);
  });
  const component = (over: Record<string, unknown> = {}) => ({
    kind: "agent_template",
    id: "t2",
    name: "writer",
    description: "Use for writer.",
    plugin: "docs",
    itemId: "11111111-1111-4111-8111-111111111111",
    version: "2",
    scopeMode: "follow",
    switch: null,
    on: false,
    locked: false,
    pluginOn: true,
    switchable: true,
    owner: { kind: "platform" },
    ...over,
  });
  const routes = (c: Record<string, unknown>, after?: Record<string, unknown>): Routes => {
    let asked = false;
    return {
      [`GET ${ORG}/agents`]: () => json(200, { agents: [] }),
      [`GET ${ORG}/members/directory`]: () => json(200, { members: [] }),
      [`GET ${ORG}/agent-templates`]: () => json(200, { templates: [] }),
      [`GET ${ORG}/components?kind=agent_template`]: () =>
        json(200, { components: [asked && after !== undefined ? after : c] }),
      [`POST ${ORG}/catalog-requests/enable`]: () => {
        asked = true;
        return json(201, { request: request() });
      },
      [`GET ${ORG}/inbox`]: () => json(200, { items: [], truncated: false }),
      [`GET ${ORG}/catalog`]: () => json(200, { items: [] }),
    };
  };
  const card = async () =>
    (await screen.findByRole("link", { name: "writer" })).closest("li") as HTMLElement;

  it("a member's off template has the ask as its primary; then it reads Request sent", async () => {
    const r = routes(
      component({ requestable: true, pendingRequestId: null }),
      component({ requestable: true, pendingRequestId: "rq1" }),
    );
    const calls = stubApi(r);
    await renderRouteWithCache(PATH, r, { me: MEMBER });
    const writer = await card();
    await userEvent.setup().click(within(writer).getByRole("button", { name: E.ask }));
    await vi.waitFor(() => expect(asks(calls)).toHaveLength(1));
    expect(bodyOf(asks(calls)[0])).toEqual({ subject: { kind: "agent_template", id: "t2" } });
    await vi.waitFor(async () => expect(within(await card()).getByText(E.pending)).toBeTruthy());
    expect(within(await card()).queryByRole("button", { name: E.ask })).toBeNull();
    // the ask went from under the focus: it stays in the card, on its next control (its View link)
    await vi.waitFor(async () => {
      const writer = await card();
      expect(writer.contains(document.activeElement)).toBe(true);
      expect(document.activeElement?.getAttribute("href")).toBe("/agents/templates/t2");
    });
  });

  it("without request fields (nothing to ask for) the member's card has no ask; an admin keeps the switch", async () => {
    const r = routes(component());
    stubApi(r);
    await renderRouteWithCache(PATH, r, { me: MEMBER });
    expect(within(await card()).queryByRole("button")).toBeNull();
    cleanup();
    const a = routes(component({ requestable: true, pendingRequestId: null }));
    stubApi(a);
    await renderRouteWithCache(PATH, a, { me: as("admin") });
    const writer = await card();
    expect(within(writer).queryByRole("button", { name: E.ask })).toBeNull();
    expect(
      within(writer).getByRole("button", { name: en.orgComponents.action.enable }),
    ).toBeTruthy();
  });
});

describe("the member's decision notices lead back to where the thing is used", () => {
  it("enableSubjectHref: the model picker, the connectors, the skills; no plugin page", () => {
    for (const status of ["approved", "rejected", "cancelled"] as const) {
      expect(enableSubjectHref(modelSubject("ns", "vision"), status)).toBe("/");
      expect(enableSubjectHref({ kind: "connector", id: "cn2" }, status)).toBe("/connectors");
      expect(enableSubjectHref({ kind: "skill", id: "s1" }, status)).toBe("/skills");
      expect(enableSubjectHref({ kind: "plugin", id: "p1" }, status)).toBeNull();
      expect(enableSubjectHref({ kind: "extension", id: "x" }, status)).toBeNull();
    }
  });

  it("an approved agent template links to its page", () => {
    expect(enableSubjectHref({ kind: "agent_template", id: "t 2" }, "approved")).toBe(
      "/agents/templates/t%202",
    );
  });

  it("a rejected agent template links to the templates tab (its page 404s while not usable)", () => {
    expect(enableSubjectHref({ kind: "agent_template", id: "t2" }, "rejected")).toBe(
      "/agents?tab=templates",
    );
  });

  it("a cancelled agent template links to the templates tab, where its card asks again", () => {
    expect(enableSubjectHref({ kind: "agent_template", id: "t2" }, "cancelled")).toBe(
      "/agents?tab=templates",
    );
  });
});
