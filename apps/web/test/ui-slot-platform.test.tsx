import { describeNestedBox, findNestedBoxes } from "@capybara-hq/design/reference";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { useAdminExtensionPages } from "../src/components/admin-nav";
import { useAdminGroups } from "../src/components/shell/nav";
import type { Me } from "../src/lib/session";
import type { UiContributionItem } from "../src/lib/ui";
import { json, lastStubRoutes, stubApi } from "./support/api";
import { FakeEventSource } from "./support/conversation";
import { resetNavigation } from "./support/navigation";
import { renderRouteWithCache } from "./support/query";
import { ME, renderPage } from "./support/render";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));

const ADMIN = "/api/v1/admin";
const home: UiContributionItem = {
  plugin: "fake-tools-ui",
  id: "platform-home",
  title: { zh: "平台首页", en: "Platform home" },
  slot: "platform.page",
  kind: "view",
  icon: "puzzle",
  compact: "kept" as const,
};
const NOT_SUPER: Me = { ...ME, account: { ...ME.account, isSuperAdmin: false } };

beforeEach(() => {
  resetNavigation("/admin");
  window.history.replaceState(null, "", "/");
  vi.stubGlobal("EventSource", FakeEventSource);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  FakeEventSource.instances = [];
});

/** The admin nav as the shell builds it: the groups, with the platform pages read. */
function useNavGroups() {
  return useAdminGroups({}, useAdminExtensionPages());
}
function Nav() {
  const groups = useNavGroups();
  return (
    <pre data-testid="nav">{JSON.stringify(groups.map((g) => [g.label, g.items.length]))}</pre>
  );
}
function NavItems() {
  const groups = useNavGroups();
  return (
    <pre data-testid="items">
      {JSON.stringify(
        groups
          .find((g) => g.id === "functions")
          ?.items.filter((i) => i.id.startsWith("ext:"))
          .map((i) => [i.label, i.href]),
      )}
    </pre>
  );
}

describe("the admin nav", () => {
  it("the admin nav lists platform pages in 功能, after its core entries", async () => {
    stubApi({ [`GET ${ADMIN}/ui/contributions`]: () => json(200, { items: [home] }) });
    renderPage(<NavItems />, { locale: "zh" });
    await waitFor(() =>
      expect(JSON.parse(screen.getByTestId("items").textContent ?? "null")).toEqual([
        ["平台首页", "/admin/p/fake-tools-ui/platform-home"],
      ]),
    );
    cleanup();
    renderPage(<Nav />, { locale: "zh" });
    await waitFor(() =>
      expect(JSON.parse(screen.getByTestId("nav").textContent ?? "[]")).toEqual([
        [zh.admin.nav.groups.operations, 3],
        [zh.admin.nav.groups.access, 2],
        [zh.admin.nav.groups.functions, 8],
        [zh.admin.nav.groups.settings, 6],
      ]),
    );
  });

  it("no platform pages: 功能 holds only its core entries", async () => {
    const calls = stubApi({ [`GET ${ADMIN}/ui/contributions`]: () => json(200, { items: [] }) });
    renderPage(<Nav />, { locale: "zh" });
    await waitFor(() => expect(calls.some((c) => c.url.endsWith("/ui/contributions"))).toBe(true));
    await waitFor(() =>
      expect(JSON.parse(screen.getByTestId("nav").textContent ?? "[]")).toEqual([
        [zh.admin.nav.groups.operations, 3],
        [zh.admin.nav.groups.access, 2],
        [zh.admin.nav.groups.functions, 7],
        [zh.admin.nav.groups.settings, 6],
      ]),
    );
  });
});

describe("/admin/p/[plugin]/[id]", () => {
  function pageApi() {
    return stubApi({
      [`GET ${ADMIN}/ui/contributions`]: () => json(200, { items: [home] }),
      [`GET ${ADMIN}/ui/views/fake-tools-ui/platform-home`]: () =>
        json(200, { view: { blocks: [{ type: "heading", text: "Platform home" }] } }),
    });
  }

  it("a standalone platform embed has no border and keeps its own height", async () => {
    const embed = { ...home, kind: "embed", path: "/ui/home" };
    stubApi({
      [`GET ${ADMIN}/ui/contributions`]: () => json(200, { items: [embed] }),
      [`POST ${ADMIN}/ui/embeds/fake-tools-ui/platform-home/token`]: () =>
        json(200, {
          token: "tok-1",
          src: "/plugin-ui/fake-tools-ui/home",
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
          expiresIn: 300,
        }),
    });
    resetNavigation("/admin/p/fake-tools-ui/platform-home");
    await renderRouteWithCache("/admin/p/fake-tools-ui/platform-home", lastStubRoutes());
    const frame = await waitFor(() => {
      const iframe = document.querySelector('iframe[title="Platform home"]');
      if (!iframe) throw new Error("no platform iframe yet");
      return iframe;
    });
    expect(frame.getAttribute("data-framed")).toBe("false");
    expect(frame.hasAttribute("data-fill")).toBe(false);
  });

  it("a super admin sees the view, read from the platform routes", async () => {
    const calls = pageApi();
    resetNavigation("/admin/p/fake-tools-ui/platform-home");
    await renderRouteWithCache("/admin/p/fake-tools-ui/platform-home", lastStubRoutes());
    // the page title, then the view's own heading
    expect(await screen.findAllByRole("heading", { name: "Platform home" })).toHaveLength(2);
    expect(document.querySelector('[data-template="DetailPage"]')).not.toBeNull();
    expect(calls.some((c) => c.url.includes("/api/v1/orgs/"))).toBe(false);
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
  });

  it("a person who is not a super admin gets the no-access state and no platform read", async () => {
    const calls = pageApi();
    resetNavigation("/admin/p/fake-tools-ui/platform-home");
    await renderRouteWithCache("/admin/p/fake-tools-ui/platform-home", lastStubRoutes(), {
      me: NOT_SUPER,
    });
    await waitFor(() =>
      expect(
        document.querySelector('[data-template="StatusPage"]')?.getAttribute("data-kind"),
      ).toBe("no-access"),
    );
    expect(screen.getByText(en.roles.noAccess.askSuperAdmin)).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Platform home" })).toBeNull();
    expect(calls.some((c) => c.url.includes("/api/v1/admin/"))).toBe(false);
  });

  /** The platform arrangement listing with `home` hidden (hidden means not listed). */
  const hiddenHome = () =>
    json(200, {
      slots: [{ slot: "platform.page", source: "platform", items: [{ ...home, hidden: true }] }],
    });

  it("offers retry when reading the platform arrangement fails", async () => {
    stubApi({
      [`GET ${ADMIN}/ui/contributions`]: () => json(200, { items: [] }),
      [`GET ${ADMIN}/ui/arrangement`]: () =>
        json(502, { error: { code: "internal", message: "Unavailable" } }),
    });
    resetNavigation("/admin/p/fake-tools-ui/platform-home");
    await renderRouteWithCache("/admin/p/fake-tools-ui/platform-home", lastStubRoutes());
    expect(await screen.findByRole("button", { name: en.errors.page.retry })).toBeTruthy();
    expect(screen.queryByText(en.notFound.description)).toBeNull();
  });

  it("an unknown page offers the standard way back home", async () => {
    stubApi({
      [`GET ${ADMIN}/ui/contributions`]: () => json(200, { items: [] }),
      [`GET ${ADMIN}/ui/arrangement`]: hiddenHome,
    });
    resetNavigation("/admin/p/fake-tools-ui/nope");
    await renderRouteWithCache("/admin/p/fake-tools-ui/nope", lastStubRoutes());
    expect(await screen.findByText(en.notFound.description)).toBeTruthy();
    expect(screen.getByRole("button", { name: en.notFound.back })).toBeTruthy();
    expect(screen.queryByText(en.errors.ui.not_found)).toBeNull();
  });

  it("a page the platform arrangement hides still renders by its direct link", async () => {
    const calls = stubApi({
      [`GET ${ADMIN}/ui/contributions`]: () => json(200, { items: [] }),
      [`GET ${ADMIN}/ui/arrangement`]: hiddenHome,
      [`GET ${ADMIN}/ui/views/fake-tools-ui/platform-home`]: () =>
        json(200, { view: { blocks: [{ type: "heading", text: "Platform home" }] } }),
    });
    resetNavigation("/admin/p/fake-tools-ui/platform-home");
    await renderRouteWithCache("/admin/p/fake-tools-ui/platform-home", lastStubRoutes(), {
      locale: "en",
    });
    // the page title, then the view's own heading (read in the browser: not prefetched)
    await waitFor(() =>
      expect(screen.getAllByRole("heading", { name: "Platform home" })).toHaveLength(2),
    );
    expect(screen.queryByText(en.errors.ui.not_found)).toBeNull();
    expect(calls.some((c) => c.url.includes("/api/v1/orgs/"))).toBe(false);
  });

  it("a listed page does not read the arrangement", async () => {
    const calls = pageApi();
    resetNavigation("/admin/p/fake-tools-ui/platform-home");
    const { calls: server } = await renderRouteWithCache(
      "/admin/p/fake-tools-ui/platform-home",
      lastStubRoutes(),
    );
    expect(await screen.findAllByRole("heading", { name: "Platform home" })).toHaveLength(2);
    expect([...server, ...calls].some((c) => c.url.endsWith("/ui/arrangement"))).toBe(false);
  });

  it("a 404 on the arrangement read is final: the designed not-found, read once", async () => {
    const calls = stubApi({
      [`GET ${ADMIN}/ui/contributions`]: () => json(200, { items: [] }),
      [`GET ${ADMIN}/ui/arrangement`]: () =>
        json(404, { error: { code: "not_found", message: "no" } }),
    });
    resetNavigation("/admin/p/fake-tools-ui/platform-home");
    const { calls: server } = await renderRouteWithCache(
      "/admin/p/fake-tools-ui/platform-home",
      lastStubRoutes(),
      { locale: "en" },
    );
    await waitFor(() =>
      expect(
        document.querySelector('[data-template="StatusPage"]')?.getAttribute("data-kind"),
      ).toBe("404"),
    );
    expect(screen.queryByText(en.errors.ui.not_found)).toBeNull();
    await new Promise((r) => setTimeout(r, 50));
    const reads = [...server, ...calls].filter((c) => c.url.endsWith("/ui/arrangement"));
    expect(reads).toHaveLength(1);
  });
});

describe("UI left out, on the extension page", () => {
  const SHA = "a".repeat(64);
  const ext = (uiDropped: unknown[]) => ({
    name: "demo",
    provides: [],
    version: "1.0.0",
    source: "install",
    sha256: SHA,
    status: "enabled",
    desired: { version: "1.0.0", sha256: SHA, state: "enabled" },
    replicas: [],
    permissions: [],
    added: [],
    addedItems: [],
    warnings: [],
    removed: [],
    reviewHash: "0123456789abcdef",
    sensitive: false,
    configurable: false,
    configValid: true,
    removable: true,
    required: false,
    installSource: "file",
    uiDropped,
  });
  function detail(uiDropped: unknown[]) {
    stubApi({
      [`GET ${ADMIN}/extensions`]: () =>
        json(200, { extensions: [ext(uiDropped)], drainSeconds: 30 }),
      [`GET ${ADMIN}/extension-permissions/demo/kills`]: () => json(200, { kills: [] }),
      [`GET ${ADMIN}/extensions/demo/guides`]: () => json(200, { guides: [] }),
      [`GET ${ADMIN}/extensions/counts/orgs`]: () => json(200, { counts: [] }),
      [`GET ${ADMIN}/extension-permissions`]: () => json(200, { entries: [], missingRequired: [] }),
      [`GET ${ADMIN}/extensions/demo/config`]: () =>
        json(200, {
          plugin: "demo",
          version: "1.0.0",
          configurable: false,
          schema: null,
          fields: [],
          valid: true,
          validated: true,
          issues: [],
        }),
    });
    return renderRouteWithCache("/admin/plugins/extensions/demo", lastStubRoutes(), {
      locale: "zh",
    });
  }

  it("lists the dropped contributions with their reason", async () => {
    resetNavigation("/admin/plugins/extensions/demo");
    await detail([
      { id: "a-page", ref: "nowhere.page@1", reason: "unknown-slot" },
      { id: "b-panel", ref: "conversation.panel@9", reason: "unsupported-version" },
    ]);
    expect(await screen.findByText("未生效的界面")).toBeTruthy();
    // a list inside the details section (a table needs a flush section of its own)
    const list = screen.getByRole("list", { name: "未生效的界面" });
    const rows = within(list)
      .getAllByRole("listitem")
      .map((r) => r.textContent);
    expect(rows).toEqual([
      expect.stringMatching(/a-page.*nowhere\.page@1.*插槽不存在/),
      expect.stringMatching(/b-panel.*conversation\.panel@9.*插槽版本不受支持/),
    ]);
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
  });

  it("no dropped contributions, no section", async () => {
    resetNavigation("/admin/plugins/extensions/demo");
    await detail([]);
    await screen.findAllByText("v1.0.0", { exact: false });
    expect(screen.queryByText("未生效的界面")).toBeNull();
  });
});
