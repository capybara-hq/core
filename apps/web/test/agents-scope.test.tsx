// `/agents` declares its All / Mine / Shared choice as ListPage's `scope`: a segmented
// radiogroup at both widths (responsive spec §4, §6.1).
import { cleanup, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import zh from "../messages/zh.json";
import { resetNavigation } from "./support/navigation";
import { renderRouteEmptyCache, renderRouteWithCache } from "./support/query";
import { ME } from "./support/render";
import type { Routes } from "./support/server";
import { stubWindowWidth } from "./support/width";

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

beforeEach(() => {
  vi.stubGlobal(
    "EventSource",
    class {
      close() {}
      addEventListener() {}
    },
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const O = "/api/v1/orgs/o1";
const json = (body: unknown) => () =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
const AGENT = {
  id: "ag1",
  orgId: "o1",
  visibility: "org",
  ownerAccountId: "someone",
  currentVersion: 1,
  profile: { avatar: null, description: "", quickActions: [], updatedAt: "2026-11-04T10:00:00Z" },
  definition: { name: "Agent ag1", instructions: "", model: { provider: "p", model: "m" } },
  updatedAt: "2026-10-01T00:00:00Z",
};
const served = (): Routes => ({
  [`GET ${O}/agents`]: json({ agents: [AGENT] }),
  [`GET ${O}/members/directory`]: json({ members: [] }),
  [`GET ${O}/agent-templates`]: json({ templates: [] }),
  [`GET ${O}/components`]: json({ components: [] }),
});

const labels = [zh.agents.tabs.all, zh.agents.tabs.mine, zh.agents.tabs.shared];

describe("/agents scope", () => {
  it("at 390 the 全部 / 我的 / 组织共享 choice is three chips with aria-checked", async () => {
    stubWindowWidth(390);
    resetNavigation("/agents");
    await renderRouteWithCache("/agents", served(), { locale: "zh", me: ME });
    await screen.findByText("Agent ag1");
    const group = screen.getByRole("radiogroup", { name: zh.agents.filter });
    const chips = within(group).getAllByRole("radio");
    expect(chips.map((c) => c.textContent)).toEqual(labels);
    expect(chips.map((c) => c.getAttribute("aria-checked"))).toEqual(["true", "false", "false"]);
  });

  it("at 390 the scope options remain visible while the agents load", async () => {
    stubWindowWidth(390);
    resetNavigation("/agents");
    const held = () => new Promise<Response>(() => {});
    await renderRouteEmptyCache("/agents", { ...served(), [`GET ${O}/agents`]: held }, { me: ME });
    // the loading skeleton is one aria-busy group: look the options up by their part
    await vi.waitFor(() => {
      const chips = document.querySelectorAll('[data-part="segmented"] [role="radio"]');
      expect(chips).toHaveLength(3);
    });
  });

  it("at 1440 it is a Segmented", async () => {
    stubWindowWidth(1440);
    resetNavigation("/agents");
    await renderRouteWithCache("/agents", served(), { locale: "zh", me: ME });
    await screen.findByText("Agent ag1");
    expect(document.querySelector('[data-part="scope-chips"]')).toBeNull();
    const seg = document.querySelector('[data-part="segmented"]');
    expect(seg).not.toBeNull();
    expect(
      within(seg as HTMLElement)
        .getAllByRole("radio")
        .map((c) => c.textContent),
    ).toEqual(labels);
  });
});
