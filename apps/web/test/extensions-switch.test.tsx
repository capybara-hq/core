import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import type { Me } from "../src/lib/session";
import { bodyOf, json, lastStubRoutes, stubApi } from "./support/api";
import { resetNavigation } from "./support/navigation";
import { renderRouteWithCache } from "./support/query";
import { ME } from "./support/render";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));

const msgs = { zh, en } as const;
const BASE = "/api/v1/orgs/o1";

/** An extension of an installed plugin, on in the org. */
const TODO = {
  plugin: "todo",
  version: "1.0.0",
  enabled: true,
  configurable: false,
  permissions: [],
  available: true,
  status: "enabled",
  required: false,
  catalogItem: { itemId: "i1", scope: "optional" },
  switchable: true,
  pluginInstall: "installed",
  overrideState: "none",
  needsConfig: false,
  provides: ["tool@1"],
};

const api = () =>
  stubApi({
    [`GET ${BASE}/extensions`]: () =>
      json(200, {
        extensions: [
          TODO,
          // offered, its plugin not installed here: the Plugins page enables it
          { ...TODO, plugin: "crm", enabled: false, pluginInstall: "not_installed" },
          // declared in the startup config: no plugin path
          { ...TODO, plugin: "local-ext", catalogItem: null, pluginInstall: null },
        ],
      }),
    [`PUT ${BASE}/extensions/todo`]: (c) =>
      json(200, { extension: { ...TODO, ...(bodyOf(c) as object) } }),
    [`GET ${BASE}/file-previewers`]: () => json(200, { items: [] }),
    [`GET ${BASE}/ui/arrangement`]: () => json(200, { slots: [] }),
    [`GET ${BASE}/ui/contributions`]: () => json(200, { items: [] }),
    [`GET ${BASE}/extension-points`]: () => json(200, { points: [] }),
    "GET /api/v1/auth/sources": () => json(200, { sources: [] }),
  });

const admin: Me = {
  ...ME,
  account: { ...ME.account, isSuperAdmin: false },
  memberships: [{ orgId: "o1", slug: "acme", name: "Acme", role: "admin" }],
};

beforeEach(() => {
  resetNavigation("/extensions");
  window.history.replaceState(null, "", "/");
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** Extension switch spec 2026-12-02: the switch starts or stops the extension, never its plugin. */
describe("/extensions: the extension's own switch", () => {
  it("lists installed plugins' extensions and the plugin-less ones, not one whose plugin is not installed", async () => {
    api();
    await renderRouteWithCache("/extensions", lastStubRoutes(), { locale: "en", me: admin });
    expect(await screen.findByRole("row", { name: /todo/ })).toBeTruthy();
    expect(screen.getByRole("row", { name: /local-ext/ })).toBeTruthy();
    expect(screen.queryByRole("row", { name: /crm/ })).toBeNull();
  });

  it.each(["zh", "en"] as const)(
    "switching off asks once, with no uninstall preview, then writes the switch alone (%s)",
    async (locale) => {
      const m = msgs[locale];
      const calls = api();
      await renderRouteWithCache("/extensions", lastStubRoutes(), { locale, me: admin });
      const row = await screen.findByRole("row", { name: /todo/ });
      const user = userEvent.setup();
      await user.click(within(row).getByRole("switch"));
      const dialog = await screen.findByRole("dialog", {
        name: m.extensions.switchOff.title.replace("{name}", "todo"),
      });
      expect(within(dialog).getByText(m.extensions.switchOff.body)).toBeTruthy();
      expect(within(dialog).queryByText(m.plugins.switchOff.removed)).toBeNull();
      expect(calls.filter((c) => c.method === "PUT")).toEqual([]);
      await user.click(
        within(dialog).getByRole("button", { name: m.extensions.switchOff.confirm }),
      );
      await vi.waitFor(() =>
        expect(calls.filter((c) => c.method === "PUT").map(bodyOf)).toEqual([{ enabled: false }]),
      );
      await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    },
  );

  it("cancelling the confirmation writes nothing", async () => {
    const calls = api();
    await renderRouteWithCache("/extensions", lastStubRoutes(), { locale: "en", me: admin });
    const row = await screen.findByRole("row", { name: /todo/ });
    const user = userEvent.setup();
    await user.click(within(row).getByRole("switch"));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: en.extensions.switchOff.cancel }));
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(calls.filter((c) => c.method === "PUT")).toEqual([]);
  });
});
