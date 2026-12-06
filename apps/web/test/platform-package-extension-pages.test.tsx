import {
  describeMixedSection,
  describeNestedBox,
  findMixedSections,
  findNestedBoxes,
} from "@capybara-hq/design/reference";
import { cleanup, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import { SuperAdminPageCatalog } from "../src/dev/catalog/super-admin-pages";
import { renderPage } from "./support/render";
import { expectNoFirstPaintFetch } from "./support/server";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const template = (name: string) => document.querySelector(`[data-template="${name}"]`);

/**
 * The super admin's plugin package page and its extension page as the dev catalog draws them
 * (plugin package and extension spec §1–§3): from the seeded cache alone, one section kind per
 * tab, no box inside a box.
 */
describe("dev catalog: the platform package and extension pages", () => {
  it.each([
    ["plugin", "link", en.extensionPage.open],
    ["plugin-permissions", "region", en.packagePermissions.declared.title],
    ["extension", "region", en.admin.extensions.tab.status.title],
  ] as const)("pages/platform-%s draws from the seeded cache", async (page, role, name) => {
    const calls = expectNoFirstPaintFetch();
    renderPage(<SuperAdminPageCatalog page={page} />, { locale: "en" });
    expect(await screen.findByRole(role, { name })).toBeTruthy();
    expect(template("DetailPage")).not.toBeNull();
    expect(calls).toEqual([]);
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
    expect(findMixedSections(document.body).map(describeMixedSection)).toEqual([]);
  });

  it("the package's 权限 tab: where it runs, what it declares and each version's grant", async () => {
    renderPage(<SuperAdminPageCatalog page="plugin-permissions" />, { locale: "en" });
    const x = en.packagePermissions;
    const realms = await screen.findByRole("region", { name: x.realms.title });
    expect(within(realms).getByText(x.realms.mode.isolated)).toBeTruthy();
    const grants = screen.getByRole("region", { name: x.grants.title });
    expect(within(grants).getByText("v1.2.0")).toBeTruthy();
    expect(within(grants).getByText(x.grants.running)).toBeTruthy();
    // the version tab row: 组件 · 权限 · 版本 · 范围, 权限 open (english-comments-ok: zh UI labels)
    const tabs = screen.getAllByRole("tab").map((t) => t.textContent);
    const d = en.catalog.admin.detail.tabs;
    expect(tabs.map((t) => t?.replace(/\d+$/, ""))).toEqual([
      d.components,
      d.permissions,
      d.versions,
      d.scope,
    ]);
    expect(screen.getByRole("tab", { name: d.permissions }).getAttribute("aria-selected")).toBe(
      "true",
    );
  });

  it("the extension page: its package, how it runs, the newer version and the head's path", async () => {
    renderPage(<SuperAdminPageCatalog page="extension" />, { locale: "en" });
    const x = en.extensionPage;
    const status = await screen.findByRole("region", {
      name: en.admin.extensions.tab.status.title,
    });
    expect(within(status).getByText(x.runModeValue.isolated)).toBeTruthy();
    expect(status.textContent).toContain(x.newerVersion.replace("{version}", "v1.3.0"));
    expect(within(status).getByText(x.followsPackage)).toBeTruthy();
    const path = screen.getByRole("navigation", { name: "Path" });
    expect(within(path).getByRole("link", { name: "北辰模型" }).getAttribute("href")).toBe(
      "/admin/plugins/item-polaris",
    );
    expect(screen.getByText(x.inPackage.replace("{package}", "北辰模型"))).toBeTruthy();
  });
});
