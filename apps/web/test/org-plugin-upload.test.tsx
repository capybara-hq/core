import { describeNestedBox, findNestedBoxes } from "@capybara-hq/design/reference";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { OrgPluginUploadDialog } from "../src/components/OrgPluginUploadDialog";
import type { Me } from "../src/lib/session";
import { bodyOf, json, lastStubRoutes, noContent, stubApi as stubApiOnly } from "./support/api";
import { resetNavigation, router } from "./support/navigation";
import { renderRouteWithCache } from "./support/query";
import { ME, renderPage } from "./support/render";
import type { Routes } from "./support/server";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
const params = { current: {} as Record<string, string> };
vi.mock("next/navigation", () => ({
  useParams: () => params.current,
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));

const ORG = "/api/v1/orgs/o1";
const ID = "11111111-1111-4111-8111-111111111111";
const ACME = { kind: "org", orgId: "o1", name: "Acme" } as const;
const MEMBER: Me = {
  ...ME,
  memberships: [{ ...ME.memberships[0], role: "member" } as Me["memberships"][number]],
};
const fill = (s: string, vars: Record<string, string | number>) =>
  s.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k]));

/** The reads every org 插件 page makes besides the catalog (answered empty). */
const DEFAULTS: Routes = {
  [`GET ${ORG}/extensions`]: () => json(200, { extensions: [] }),
  [`GET ${ORG}/marketplaces/entries`]: () => json(200, { items: [] }),
  [`GET ${ORG}/plugin-installs`]: () => json(200, { installs: [] }),
  [`GET ${ORG}/components`]: () => json(200, { components: [] }),
  [`GET ${ORG}/connectors`]: () => json(200, { connectors: [] }),
  [`GET ${ORG}/extension-points`]: () => json(200, { points: [] }),
  [`GET ${ORG}/file-previewers`]: () => json(200, { items: [] }),
};
const stubApi = (routes: Routes) => stubApiOnly({ ...DEFAULTS, ...routes });

function orgItem(over: Record<string, unknown> = {}) {
  return {
    id: ID,
    name: "crm",
    publisher: "Acme",
    displayName: null,
    description: "CRM helpers",
    descriptionZh: null,
    policy: "allow",
    scope: "named",
    builtin: false,
    disabled: false,
    owner: { kind: "platform" },
    shareable: false,
    latestVersion: "1.0.0",
    versions: ["1.0.0"],
    source: "file",
    updatedAt: "2026-11-06T00:00:00.000Z",
    state: "on",
    switchable: true,
    notDeployed: false,
    installed: null,
    request: null,
    componentCounts: { extension: 0, skills: 1, connectorTemplates: 0, agentTemplates: 0 },
    sourceFormat: "capybara",
    ...over,
  };
}

const detailOf = (item: Record<string, unknown>) => ({
  item,
  hasIcon: false,
  extension: null,
  templates: [],
  dependencies: [],
  skills: ["skills/notes"],
  agents: [],
});

const REVIEW = {
  name: "crm",
  version: "1.0.0",
  packageName: "@acme/plugin-crm",
  publisher: "Acme",
  description: "CRM plugin",
  connectorTemplates: [],
  skills: [
    { name: "notes", description: "Notes", body: "# Notes", path: "skills/notes", files: 1 },
  ],
  dependencies: [],
  source: { kind: "file", ref: "upload" },
  provenance: { checked: false, reason: "not from npm" },
  contentDigest: "d".repeat(64),
  sensitive: false,
  reviewHash: "h1",
};

const renderPlugins = (opts: Parameters<typeof renderRouteWithCache>[2] = {}) =>
  renderRouteWithCache("/plugins", lastStubRoutes(), opts);
const renderItem = (opts: Parameters<typeof renderRouteWithCache>[2] = {}) => {
  params.current = { itemId: ID };
  return renderRouteWithCache(`/plugins/${ID}`, lastStubRoutes(), opts);
};

/** Opens 上传插件包 and uploads `file` in the dialog. */
async function uploadIn(file: File, locale: "zh" | "en" = "zh") {
  const m = { zh, en }[locale].plugins.upload;
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: m.action }));
  const dialog = await screen.findByRole("dialog");
  const input = dialog.querySelector('input[type="file"]') as HTMLInputElement;
  await user.upload(input, file);
  return { user, dialog };
}
const tgz = () => new File([new Uint8Array([1, 2, 3])], "crm.tgz");

beforeEach(() => {
  resetNavigation("/");
  params.current = {};
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** A long, multi-line description: detail pages show it in full (fix round 1). */
const LONG =
  "Use when a meeting ends.\nIt writes the minutes, lists the decisions and the follow-ups, and names who owns each one, so nothing said in the room is lost on the way out of it.";

describe("/plugins: 上传插件包", () => {
  it("org admins see 上传插件包; members read the list without it", async () => {
    stubApi({ [`GET ${ORG}/catalog`]: () => json(200, { items: [] }) });
    await renderPlugins({ locale: "zh" });
    expect(await screen.findByRole("button", { name: zh.plugins.upload.action })).toBeTruthy();
    cleanup();
    stubApi({ [`GET ${ORG}/catalog`]: () => json(200, { items: [] }) });
    await renderPlugins({ locale: "zh", me: MEMBER });
    expect(document.querySelector('[data-template="StatusPage"]')).toBeNull();
    expect(screen.queryByRole("button", { name: zh.plugins.upload.action })).toBeNull();
  });

  it("confirms a declarative upload with its review hash and sharing choice", async () => {
    const m = zh.plugins.upload;
    const calls = stubApi({
      [`GET ${ORG}/catalog`]: () => json(200, { items: [] }),
      [`POST ${ORG}/catalog/uploads/file`]: () =>
        json(200, { stagingId: "st1", review: REVIEW, update: null }),
      [`POST ${ORG}/catalog/uploads/st1/confirm`]: () =>
        json(201, {
          item: orgItem({ owner: ACME }),
          outcome: "installed",
        }),
      "GET /api/v1/me": () => json(200, ME),
    });
    await renderPlugins({ locale: "zh" });
    const { user, dialog } = await uploadIn(tgz());
    // the scope block is a titled section, its one fact as the help line
    const scope = await within(dialog).findByRole("region", { name: m.scope });
    expect(within(scope).getByText(m.scopeOnly)).toBeTruthy();
    // One box (acceptance item AB): the Dialog holds headings and rows, never a card
    expect(dialog.querySelector('[data-part="card"]')).toBeNull();
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
    const share = within(dialog).getByRole("switch", { name: m.shareable });
    expect(share.getAttribute("aria-checked")).toBe("false");
    // org mode: no scope picker, no pinned suggestions
    expect(within(dialog).queryByRole("radio")).toBeNull();
    await user.click(share);
    await user.click(within(dialog).getByRole("button", { name: m.confirm }));
    await waitFor(() =>
      expect(bodyOf(calls.find((c) => c.url.endsWith("/st1/confirm")))).toEqual({
        reviewHash: "h1",
        shareable: true,
      }),
    );
    expect(await screen.findByText(fill(m.installed, { name: "crm" }))).toBeTruthy();
  });

  it("shows the localized action when an org upload contains code", async () => {
    stubApi({
      [`GET ${ORG}/catalog`]: () => json(200, { items: [] }),
      [`POST ${ORG}/catalog/uploads/file`]: () =>
        json(403, { error: { code: "catalog.org_upload_code", message: "Remove the extension" } }),
      "GET /api/v1/me": () => json(200, ME),
    });
    await renderPlugins({ locale: "zh" });
    const { dialog } = await uploadIn(tgz());
    expect(await within(dialog).findByText(zh.errors.catalog.org_upload_code)).toBeTruthy();
  });

  it("a new version of the org's own plugin shows the update preview and sends no pinnedSuggestions", async () => {
    const m = en.plugins.upload;
    const calls = stubApi({
      [`GET ${ORG}/catalog`]: () =>
        json(200, { items: [orgItem({ owner: ACME, shareable: true })] }),
      [`POST ${ORG}/catalog/uploads/file`]: () =>
        json(200, {
          stagingId: "st2",
          review: { ...REVIEW, version: "1.1.0", extension: undefined, reviewHash: "h2" },
          update: {
            itemId: ID,
            name: "crm",
            from: "1.0.0",
            to: "1.1.0",
            components: [],
            extension: null,
            connectorOrgs: [],
            scopeInstalls: [],
            diffHash: "d2",
          },
        }),
      [`POST ${ORG}/catalog/uploads/st2/confirm`]: () =>
        json(201, { item: orgItem({ owner: ACME, latestVersion: "1.1.0" }), outcome: "updated" }),
      "GET /api/v1/me": () => json(200, ME),
    });
    await renderPlugins({ locale: "en" });
    const { user, dialog } = await uploadIn(tgz(), "en");
    expect(
      await within(dialog).findByText(
        fill(en.catalog.update.versions, { from: "v1.0.0", to: "v1.1.0" }),
      ),
    ).toBeTruthy();
    // the update preview sits under its heading in the Dialog, not in a card
    expect(within(dialog).getByRole("region", { name: m.updateTitle })).toBeTruthy();
    expect(dialog.querySelector('[data-part="card"]')).toBeNull();
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
    await user.click(within(dialog).getByRole("button", { name: m.confirm }));
    await waitFor(() =>
      expect(bodyOf(calls.find((c) => c.url.endsWith("/st2/confirm")))).toEqual({
        reviewHash: "h2",
      }),
    );
  });

  it("confirm waits for the org catalog: a new version of an own plugin never sends shareable", async () => {
    const m = en.plugins.upload;
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    const calls = stubApi({
      // the dialog opened before the catalog was read (nothing cached): its read is held
      [`GET ${ORG}/catalog`]: async () => {
        await held;
        return json(200, { items: [orgItem({ owner: ACME, shareable: true })] });
      },
      [`POST ${ORG}/catalog/uploads/file`]: () =>
        json(200, {
          stagingId: "st3",
          review: { ...REVIEW, version: "1.2.0", extension: undefined, reviewHash: "h3" },
          update: null,
        }),
      [`POST ${ORG}/catalog/uploads/st3/confirm`]: () =>
        json(201, { item: orgItem({ owner: ACME }), outcome: "updated" }),
      "GET /api/v1/me": () => json(200, ME),
    });
    renderPage(<OrgPluginUploadDialog orgId="o1" me={ME} onClose={() => {}} />);
    const dialog = await screen.findByRole("dialog");
    const user = userEvent.setup();
    await user.upload(dialog.querySelector('input[type="file"]') as HTMLInputElement, tgz());
    await within(dialog).findByText(m.scope);
    const confirm = within(dialog).getByRole("button", { name: m.confirm });
    expect(confirm).toHaveProperty("disabled", true);
    expect(within(dialog).queryByRole("switch", { name: m.shareable })).toBeNull();
    release();
    await waitFor(() => expect(confirm).toHaveProperty("disabled", false));
    expect(within(dialog).queryByRole("switch", { name: m.shareable })).toBeNull();
    await user.click(confirm);
    await waitFor(() =>
      expect(bodyOf(calls.find((c) => c.url.endsWith("/st3/confirm")))).toEqual({
        reviewHash: "h3",
      }),
    );
  });

  it("the update preview names other orgs by the kernel's names, else as a count, never as ids", async () => {
    const preview = (orgNames?: Record<string, string>) => ({
      itemId: ID,
      name: "crm",
      from: "1.0.0",
      to: "1.1.0",
      components: [],
      extension: { from: "1.0.0", to: null, orgs: ["o1", "o7", "o8"], needsApproval: false },
      connectorOrgs: [],
      scopeInstalls: [],
      diffHash: "d4",
      ...(orgNames !== undefined && { orgNames }),
    });
    for (const [names, expected] of [
      [undefined, "Acme, 2 other organizations"],
      [{ o7: "Beta", o8: "Gamma" }, "Acme, Beta, Gamma"],
    ] as const) {
      stubApi({
        [`GET ${ORG}/catalog`]: () =>
          json(200, { items: [orgItem({ owner: ACME, shareable: true })] }),
        [`POST ${ORG}/catalog/uploads/file`]: () =>
          json(200, {
            stagingId: "st4",
            review: { ...REVIEW, version: "1.1.0", extension: undefined, reviewHash: "h4" },
            update: preview(names),
          }),
        "GET /api/v1/me": () => json(200, ME),
      });
      await renderPlugins({ locale: "en" });
      const { dialog } = await uploadIn(tgz(), "en");
      const line = await within(dialog).findByText(
        fill(en.catalog.update.extensionOrgs, { orgs: expected }),
        { exact: false },
      );
      expect(line.textContent).not.toContain("o7");
      cleanup();
    }
  });

  it("plugin.name_taken names the owner", async () => {
    stubApi({
      [`GET ${ORG}/catalog`]: () => json(200, { items: [] }),
      [`POST ${ORG}/catalog/uploads/file`]: () =>
        json(409, {
          error: {
            code: "plugin.name_taken",
            message: "x",
            details: [{ owner: { kind: "org", orgId: "o2", name: "Beta" } }],
          },
        }),
      "GET /api/v1/me": () => json(200, ME),
    });
    await renderPlugins({ locale: "zh" });
    const { dialog } = await uploadIn(tgz());
    expect(
      await within(dialog).findByText(fill(zh.catalog.components.nameTakenBy, { owner: "Beta" })),
    ).toBeTruthy();
  });
});

describe("/plugins/<id>: the org's own plugin", () => {
  it("shows 本组织上传; the 可共享 switch calls the route and reads the plugin again", async () => {
    let shareable = false;
    const calls = stubApi({
      [`GET ${ORG}/catalog/${ID}`]: () => json(200, detailOf(orgItem({ owner: ACME, shareable }))),
      [`PUT ${ORG}/owned-plugins/${ID}/shareable`]: (c) => {
        shareable = (bodyOf(c) as { shareable: boolean }).shareable;
        return noContent();
      },
    });
    await renderItem({ locale: "zh" });
    expect(await screen.findByText(zh.plugins.chips.ownUpload)).toBeTruthy();
    expect(screen.getByText(zh.plugins.owned.shareableHelp)).toBeTruthy();
    const sw = screen.getByRole("switch", { name: zh.plugins.owned.shareable });
    expect(sw.getAttribute("aria-checked")).toBe("false");
    await userEvent.setup().click(sw);
    await waitFor(() =>
      expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({ shareable: true }),
    );
    await waitFor(() =>
      expect(
        screen
          .getByRole("switch", { name: zh.plugins.owned.shareable })
          .getAttribute("aria-checked"),
      ).toBe("true"),
    );
    expect(calls.some((c) => c.method === "GET" && c.url.endsWith(`/catalog/${ID}`))).toBe(true);
  });

  it("删除 previews the transfer with the orgs and the agents, then deletes with the preview's hash", async () => {
    const m = zh.plugins.delete;
    const calls = stubApi({
      [`GET ${ORG}/catalog/${ID}`]: () => json(200, detailOf(orgItem({ owner: ACME }))),
      [`GET ${ORG}/catalog`]: () => json(200, { items: [] }),
      [`POST ${ORG}/owned-plugins/${ID}/delete/preview`]: () =>
        json(200, {
          outcome: "transferred",
          orgs: [
            { id: "o2", name: "Beta" },
            { id: "o3", name: "Gamma" },
          ],
          agents: [{ id: "a1", name: "Sales bot" }],
          previewHash: "ph1",
        }),
      [`POST ${ORG}/owned-plugins/${ID}/delete`]: () => noContent(),
    });
    await renderItem({ locale: "zh" });
    const user = userEvent.setup();
    // 删除 is the head's ⋯ menu item (destructive)
    await user.click(await screen.findByRole("button", { name: zh.common.moreActions }));
    const item = await screen.findByRole("menuitem", { name: zh.plugins.action.delete });
    expect(item.getAttribute("data-danger")).toBe("true");
    await user.click(item);
    const dialog = await screen.findByRole("dialog");
    expect(
      await within(dialog).findByText(fill(m.transferred, { orgs: "Beta、Gamma" })),
    ).toBeTruthy();
    expect(within(dialog).getByText(/Sales bot/)).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: m.confirm }));
    await waitFor(() =>
      expect(bodyOf(calls.find((c) => c.url.endsWith(`/${ID}/delete`)))).toEqual({
        previewHash: "ph1",
      }),
    );
    await waitFor(() => expect(router.push).toHaveBeenCalledWith("/plugins"));
  });

  it("a plugin no other org uses says it cannot be undone", async () => {
    stubApi({
      [`GET ${ORG}/catalog/${ID}`]: () => json(200, detailOf(orgItem({ owner: ACME }))),
      [`POST ${ORG}/owned-plugins/${ID}/delete/preview`]: () =>
        json(200, { outcome: "removed", orgs: [], agents: [], previewHash: "ph2" }),
    });
    await renderItem({ locale: "en" });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: en.common.moreActions }));
    await user.click(await screen.findByRole("menuitem", { name: en.plugins.action.delete }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText(en.plugins.delete.removed)).toBeTruthy();
  });

  it("members read the plugin page: no 可共享 switch, no 删除, no 版本 tab", async () => {
    stubApi({
      [`GET ${ORG}/catalog/${ID}`]: () =>
        json(200, detailOf(orgItem({ owner: ACME, shareable: true }))),
    });
    await renderItem({ locale: "zh", me: MEMBER });
    expect(await screen.findByText(zh.plugins.chips.ownUpload)).toBeTruthy();
    expect(screen.queryAllByRole("switch")).toEqual([]);
    expect(screen.queryByRole("button", { name: zh.common.moreActions })).toBeNull();
    expect(screen.getAllByRole("tab").map((x) => x.textContent)).toEqual([
      zh.plugins.detail.tabs.overview,
      zh.plugins.detail.tabs.components,
    ]);
  });

  it("a member asking for ?tab=versions of the org's own upload reads the overview", async () => {
    stubApi({
      [`GET ${ORG}/catalog/${ID}`]: () => json(200, detailOf(orgItem({ owner: ACME }))),
    });
    params.current = { itemId: ID };
    window.history.replaceState(null, "", `/plugins/${ID}?tab=versions`);
    await renderRouteWithCache(`/plugins/${ID}?tab=versions`, lastStubRoutes(), {
      locale: "zh",
      me: MEMBER,
    });
    expect(await screen.findByRole("region", { name: zh.plugins.bundle.title })).toBeTruthy();
    expect(screen.queryByRole("list", { name: zh.plugins.versions.title })).toBeNull();
    expect(
      screen
        .getByRole("tab", { name: zh.plugins.detail.tabs.overview })
        .getAttribute("aria-selected"),
    ).toBe("true");
    window.history.replaceState(null, "", "/");
  });

  it("an org admin's own upload has 版本: the uploaded versions, the one in use marked", async () => {
    stubApi({
      [`GET ${ORG}/catalog/${ID}`]: () =>
        json(
          200,
          detailOf(
            orgItem({
              owner: ACME,
              latestVersion: "1.1.0",
              versions: ["1.1.0", "1.0.0"],
              installed: { pluginInstallId: "pi1", version: "1.0.0", upgradeAvailable: "1.1.0" },
            }),
          ),
        ),
    });
    params.current = { itemId: ID };
    window.history.replaceState(null, "", `/plugins/${ID}?tab=versions`);
    await renderRouteWithCache(`/plugins/${ID}?tab=versions`, lastStubRoutes(), { locale: "zh" });
    const list = await screen.findByRole("list", { name: zh.plugins.versions.title });
    const rows = within(list).getAllByRole("listitem");
    expect(rows.map((r) => r.textContent)).toEqual([
      expect.stringContaining(zh.plugins.versions.latest),
      expect.stringContaining(zh.plugins.versions.installed),
    ]);
    window.history.replaceState(null, "", "/");
  });

  it("the plugin's switch waits (disabled) while switching on is pending", async () => {
    let answer: () => void = () => {};
    const held = new Promise<void>((r) => {
      answer = r;
    });
    stubApi({
      [`GET ${ORG}/catalog/${ID}`]: () =>
        json(200, detailOf(orgItem({ owner: ACME, state: "off" }))),
      [`PUT ${ORG}/catalog/${ID}/switch`]: async () => {
        await held;
        return json(200, { item: orgItem({ owner: ACME, state: "on" }) });
      },
    });
    await renderItem({ locale: "en" });
    const user = userEvent.setup();
    const sw = (await screen.findByRole("switch", {
      name: fill(en.plugins.bundle.switchLabel, { name: "crm" }),
    })) as HTMLButtonElement;
    expect(sw.getAttribute("aria-checked")).toBe("false");
    await user.click(sw);
    await waitFor(() => expect(sw.disabled).toBe(true));
    await act(async () => answer());
    await waitFor(() => expect(sw.disabled).toBe(false));
  });

  it("one centred column: the plugin's switch first, then its details: the full description and the facts with the owner", async () => {
    stubApi({
      [`GET ${ORG}/catalog/${ID}`]: () =>
        json(200, detailOf(orgItem({ owner: ACME, description: LONG }))),
    });
    await renderItem({ locale: "zh" });
    await screen.findByText(zh.plugins.chips.ownUpload);
    expect(document.querySelector(".cb-body")?.getAttribute("data-layout")).toBe("single");
    // The head carries no description: the switch's section comes first (layout A), then the
    // details, where the full text (line breaks kept) leads the facts
    expect(document.querySelector('[data-part="page-header-description"]')).toBeNull();
    const sections = [
      ...document.querySelectorAll('[data-part="form-section"], [data-part="content-section"]'),
    ];
    expect(sections[0]?.getAttribute("aria-label")).toBe(zh.plugins.bundle.title);
    const block = screen.getByRole("region", { name: zh.plugins.details.title });
    const first = block.querySelector(".cb-stack")?.firstElementChild;
    expect(first?.textContent).toBe(LONG);
    expect(first?.getAttribute("data-pre")).toBe("true");
    const facts = block.querySelector('[data-part="key-value"]');
    expect(facts?.textContent).toContain(zh.catalog.org.detail.fields.owner);
    expect(facts?.textContent).toContain(zh.catalog.owner.self);
    // no extension tab; the version is the head's, not a fact again
    expect(screen.getAllByRole("tab").map((x) => x.textContent)).toEqual([
      zh.plugins.detail.tabs.overview,
      zh.plugins.detail.tabs.components,
      zh.plugins.detail.tabs.permissions,
      zh.plugins.detail.tabs.versions,
    ]);
    expect(facts?.textContent).not.toContain(zh.catalog.org.detail.fields.version);
  });
});
