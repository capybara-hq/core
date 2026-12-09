import { findMixedSections, findNestedBoxes } from "@capybara-hq/design/reference";
import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import {
  createEmbedBridge,
  EMBED_PROTOCOL,
  type EmbedBridgeOptions,
  type EmbedParentMessage,
} from "../src/lib/embed-bridge";
import {
  acceptsOverlap,
  builtinTakes,
  formatGroups,
  formatList,
  type OrgFilePreviewer,
  reorderInGroup,
} from "../src/lib/previewers";
import { bodyOf, json, lastStubRoutes, stubApi } from "./support/api";
import { resetNavigation } from "./support/navigation";
import { renderRouteWithCache } from "./support/query";
import { ME } from "./support/render";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));

/** UI refresh B Task 11: file previewers on the web (bridge `file` message, org order section). */

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

function bridge(over: Partial<EmbedBridgeOptions> = {}) {
  const frame = {};
  const posted: EmbedParentMessage[] = [];
  const b = createEmbedBridge({
    post: (m) => posted.push(m),
    frameWindow: () => frame,
    fetchToken: async () => ({ token: "tok", expiresIn: 300 }),
    locale: "en",
    context: { scope: "org", orgId: "o1", conversationId: "c1" },
    readTheme: () => ({ theme: "dark", tokens: {} }),
    onResize: vi.fn(),
    onNavigate: vi.fn(),
    onToast: vi.fn(),
    timers: { setTimeout: () => 0, clearTimeout: () => {} },
    ...over,
  });
  return { b, posted };
}

describe("embed bridge: the file of a file-preview embed", () => {
  it("sends one file message after init, never before load and never twice", async () => {
    const data = new Uint8Array([1, 2, 3]).buffer;
    const file = vi.fn(async () => ({ name: "a.docx", contentType: "x/y", size: 3, data }));
    const { b, posted } = bridge({ file });
    await b.start();
    await flush();
    expect(posted).toEqual([]);
    b.loaded();
    await flush();
    expect(posted.map((m) => m.type)).toEqual(["init", "file"]);
    expect(posted[1]).toEqual({
      protocol: EMBED_PROTOCOL,
      type: "file",
      name: "a.docx",
      contentType: "x/y",
      size: 3,
      data,
    });
    b.themeChanged();
    await flush();
    expect(posted.filter((m) => m.type === "file")).toHaveLength(1);
    expect(file).toHaveBeenCalledTimes(1);
  });

  it("other embeds (no file) get no file message", async () => {
    const { b, posted } = bridge();
    await b.start();
    b.loaded();
    await flush();
    expect(posted.map((m) => m.type)).toEqual(["init"]);
  });

  it("a failed file read is reported, not posted", async () => {
    const onFileError = vi.fn();
    const { b, posted } = bridge({
      file: async () => {
        throw new Error("gone");
      },
      onFileError,
    });
    await b.start();
    b.loaded();
    await flush();
    expect(posted.map((m) => m.type)).toEqual(["init"]);
    expect(onFileError).toHaveBeenCalledTimes(1);
  });

  it("never posts more bytes than the previewer's maxBytes (review M4)", async () => {
    const onFileError = vi.fn();
    const data = new Uint8Array(11).buffer;
    const { b, posted } = bridge({
      file: async () => ({ name: "a.docx", contentType: "x/y", size: 11, data }),
      fileMaxBytes: 10,
      onFileError,
    });
    await b.start();
    b.loaded();
    await flush();
    expect(posted.map((m) => m.type)).toEqual(["init"]);
    expect(onFileError).toHaveBeenCalledTimes(1);
  });

  it("a read still pending when the frame is remounted never reaches the new document (M5)", async () => {
    const data = new Uint8Array([1]).buffer;
    const reads: ((f: {
      name: string;
      contentType: string;
      size: number;
      data: ArrayBuffer;
    }) => void)[] = [];
    const file = vi.fn(
      () =>
        new Promise<{ name: string; contentType: string; size: number; data: ArrayBuffer }>((r) => {
          reads.push(r);
        }),
    );
    const { b, posted } = bridge({ file });
    await b.start();
    b.loaded();
    await flush();
    // the frame navigates away and is remounted before the first read finishes
    b.loaded();
    b.frameReset();
    b.loaded();
    await flush();
    expect(file).toHaveBeenCalledTimes(2);
    const f = { name: "a.docx", contentType: "x/y", size: 1, data };
    reads[0]?.(f);
    await flush();
    expect(posted.filter((m) => m.type === "file")).toHaveLength(0);
    reads[1]?.(f);
    await flush();
    expect(posted.filter((m) => m.type === "file")).toHaveLength(1);
  });
});

const BASE = "/api/v1/orgs/o1";
const P = (id: string, position: number, disabled = false): OrgFilePreviewer => ({
  plugin: "docs",
  id,
  title: { zh: `中-${id}`, en: `En-${id}` },
  kind: "view",
  accepts: { extensions: [".docx"] },
  maxBytes: 1024,
  position,
  disabled,
});

/** A previewer of `plugin` that takes `accepts`, in stored position `position`. */
const Q = (
  id: string,
  accepts: OrgFilePreviewer["accepts"],
  position = 0,
  plugin = "docs",
  disabled = false,
): OrgFilePreviewer => ({
  plugin,
  id,
  title: { zh: id, en: id },
  kind: "view",
  accepts,
  maxBytes: 1024,
  position,
  disabled,
});
const ids = (groups: OrgFilePreviewer[][]) => groups.map((g) => g.map((p) => p.id));

describe("formatGroups (provider list design §4.2)", () => {
  it("previewers of different formats stand alone", () => {
    const items = [
      Q("code", { mimeTypes: ["text/plain"], extensions: [".ts"] }),
      Q("zip", { extensions: ["zip", "jar"] }),
      Q("pdf", { mimeTypes: ["application/pdf"], extensions: ["pdf"] }),
    ];
    expect(ids(formatGroups(items))).toEqual([["code"], ["zip"], ["pdf"]]);
  });

  it("a shared extension groups them, compared lower-case without the dot", () => {
    const items = [
      Q("a", { extensions: [".PDF"] }),
      Q("x", { extensions: ["zip"] }),
      Q("b", { extensions: ["pdf"] }),
    ];
    expect(ids(formatGroups(items))).toEqual([["a", "b"], ["x"]]);
    expect(acceptsOverlap({ extensions: [".PDF"] }, { extensions: ["pdf"] })).toBe(true);
  });

  it("a shared MIME type groups them, and image/* overlaps every image type", () => {
    expect(
      ids(
        formatGroups([
          Q("a", { mimeTypes: ["application/pdf"] }),
          Q("b", { mimeTypes: ["application/pdf; charset=binary"] }),
          Q("c", { mimeTypes: ["image/*"] }),
          Q("d", { mimeTypes: ["image/svg+xml"] }),
          Q("e", { mimeTypes: ["text/csv"] }),
        ]),
      ),
    ).toEqual([["a", "b"], ["c", "d"], ["e"]]);
    expect(acceptsOverlap({ mimeTypes: ["image/png"] }, { mimeTypes: ["text/plain"] })).toBe(false);
  });

  it("closes transitively and keeps the stored order inside a group", () => {
    const items = [
      Q("a", { extensions: ["md"] }),
      Q("b", { extensions: ["md", "txt"] }),
      Q("x", { extensions: ["zip"] }),
      Q("c", { extensions: ["txt"] }),
    ];
    expect(ids(formatGroups(items))).toEqual([["a", "b", "c"], ["x"]]);
  });

  it("keeps disabled previewers in their group", () => {
    const items = [
      Q("a", { extensions: ["pdf"] }),
      Q("b", { extensions: ["pdf"] }, 1, "office", true),
    ];
    expect(ids(formatGroups(items))).toEqual([["a", "b"]]);
  });

  it("a previewer that declares only MIME types and one that declares only extensions are not seen as overlapping", () => {
    const items = [Q("a", { mimeTypes: ["application/pdf"] }), Q("b", { extensions: ["pdf"] })];
    expect(ids(formatGroups(items))).toEqual([["a"], ["b"]]);
  });
});

describe("reorderInGroup", () => {
  it("swaps a previewer with its group neighbour in the full list; other groups keep their order", () => {
    const items = [
      Q("pdf-1", { extensions: ["pdf"] }, 0),
      Q("zip", { extensions: ["zip"] }, 1),
      Q("svg", { extensions: ["svg"] }, 2),
      Q("pdf-2", { extensions: ["pdf"] }, 3, "office", true),
    ];
    const group = formatGroups(items)[0] as OrgFilePreviewer[];
    const body = reorderInGroup(items, group, 1, -1);
    expect(body).toEqual([
      { plugin: "office", id: "pdf-2", disabled: true },
      { plugin: "docs", id: "zip", disabled: false },
      { plugin: "docs", id: "svg", disabled: false },
      { plugin: "docs", id: "pdf-1", disabled: false },
    ]);
    // a move past the group's ends changes nothing, and the PUT body is the full list
    expect(reorderInGroup(items, group, 0, -1).map((p) => p.id)).toEqual([
      "pdf-1",
      "zip",
      "svg",
      "pdf-2",
    ]);
  });
});

describe("what switching a previewer off leaves", () => {
  it("the built-in preview takes text, code, Markdown, CSV and bitmaps, not PDF, SVG or archives", () => {
    expect(builtinTakes({ mimeTypes: ["text/x-python"], extensions: ["py"] })).toBe(true);
    expect(builtinTakes({ extensions: ["csv"] })).toBe(true);
    expect(builtinTakes({ mimeTypes: ["image/png"] })).toBe(true);
    expect(builtinTakes({ mimeTypes: ["application/pdf"], extensions: ["pdf"] })).toBe(false);
    expect(builtinTakes({ mimeTypes: ["image/svg+xml"], extensions: ["svg"] })).toBe(false);
    expect(builtinTakes({ extensions: ["zip", "jar"] })).toBe(false);
  });

  it("names a previewer's formats, the first four and the full count", () => {
    expect(formatList({ extensions: ["zip", ".jar"] })).toEqual({
      list: ".zip .jar",
      count: 2,
      more: false,
    });
    expect(formatList({ extensions: ["ts", "tsx", "py", "json", "go"] })).toEqual({
      list: ".ts .tsx .py .json",
      count: 5,
      more: true,
    });
    expect(formatList({ mimeTypes: ["application/pdf"] }).list).toBe("application/pdf");
  });
});

const FILE_PREVIEWS = "/capabilities/file-previews";

beforeEach(() => resetNavigation(FILE_PREVIEWS));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const previewRoutes = (items: OrgFilePreviewer[]) => ({
  [`GET ${BASE}/file-previewers`]: () => json(200, { items }),
  // the rows name each previewer's extension by its display name (#1725)
  [`GET ${BASE}/extensions`]: () =>
    json(200, { extensions: [{ plugin: "docs", displayName: { zh: "文档", en: "Docs" } }] }),
});
const member = {
  ...ME,
  account: { ...ME.account, isSuperAdmin: false },
  memberships: [{ orgId: "o1", slug: "acme", name: "Acme", role: "member" as const }],
};

describe("org file previewers", () => {
  it.each(["zh", "en"] as const)(
    "orders a format group in its Sheet and switches its previewers with PUT (%s)",
    async (locale) => {
      const m = (locale === "zh" ? zh : en).filePreviewers;
      const pre = locale === "zh" ? "中" : "En";
      const calls = stubApi({
        ...previewRoutes([P("a", 0), P("b", 1)]),
        [`PUT ${BASE}/file-previewers`]: (c) => {
          const items = (bodyOf(c) as { items: { id: string; disabled: boolean }[] }).items;
          return json(200, { items: items.map((i, n) => P(i.id, n, i.disabled)) });
        },
      });
      await renderRouteWithCache(FILE_PREVIEWS, lastStubRoutes(), { locale });
      const section = await screen.findByRole("region", { name: m.formats });
      // both take .docx: one row for the group, its order behind the reorder action
      const rows = within(section).getAllByRole("listitem");
      expect(rows).toHaveLength(1);
      const group = `${pre}-a / ${pre}-b`;
      expect(within(rows[0] as HTMLElement).queryByRole("switch")).toBeNull();
      const user = userEvent.setup();
      await user.click(
        within(section).getByRole("button", { name: m.reorderLabel.replace("{name}", group) }),
      );
      const sheet = await screen.findByRole("dialog", {
        name: m.orderTitle.replace("{name}", group),
      });
      await user.click(
        within(sheet).getByRole("button", { name: m.moveUp.replace("{name}", `${pre}-b`) }),
      );
      await vi.waitFor(() =>
        expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({
          items: [
            { plugin: "docs", id: "b", disabled: false },
            { plugin: "docs", id: "a", disabled: false },
          ],
        }),
      );
      await user.click(
        await within(sheet).findByRole("switch", {
          name: m.enableLabel.replace("{name}", `${pre}-a`),
        }),
      );
      await vi.waitFor(() =>
        expect(bodyOf(calls.filter((c) => c.method === "PUT")[1])).toEqual({
          items: [
            { plugin: "docs", id: "b", disabled: false },
            { plugin: "docs", id: "a", disabled: true },
          ],
        }),
      );
      // .docx is not a built-in format: no "after: built-in preview" line
      expect(within(sheet).queryByText(m.afterBuiltin)).toBeNull();
    },
  );

  it("a previewer alone for its formats is its switch, with what switching it off leaves", async () => {
    const stored = [
      Q("code", { mimeTypes: ["text/plain"], extensions: ["ts", "tsx", "py", "json", "go"] }, 0),
      Q("zip", { extensions: ["zip", "jar"] }, 1, "docs", true),
    ];
    const calls = stubApi({
      ...previewRoutes(stored),
      [`PUT ${BASE}/file-previewers`]: (c) => {
        const items = (bodyOf(c) as { items: { id: string; disabled: boolean }[] }).items;
        return json(200, {
          items: items.map((i, n) => ({
            ...(stored.find((p) => p.id === i.id) as OrgFilePreviewer),
            position: n,
            disabled: i.disabled,
          })),
        });
      },
    });
    const { container } = await renderRouteWithCache(FILE_PREVIEWS, lastStubRoutes(), {
      locale: "en",
    });
    const m = en.filePreviewers;
    const section = await screen.findByRole("region", { name: m.formats });
    expect(within(section).getByText(m.description)).toBeTruthy();
    const [code, zip] = within(section).getAllByRole("listitem") as [HTMLElement, HTMLElement];
    expect(code.querySelector('[data-part="provider-meta"]')?.textContent).toBe(
      [
        m.source.replace("{plugin}", "Docs"),
        ".ts .tsx .py .json and more (5 in all)",
        m.offBuiltin,
      ].join(" · "),
    );
    expect(zip.querySelector('[data-part="provider-meta"]')?.textContent).toBe(
      [m.source.replace("{plugin}", "Docs"), ".zip .jar", m.offDownload].join(" · "),
    );
    // no arrows on a row alone for its formats, and no state word beside the switch
    expect(within(section).queryByRole("button", { name: /Move/ })).toBeNull();
    expect(zip.querySelector('[data-part="provider-state"]')).toBeNull();
    await userEvent.setup().click(within(zip).getByRole("switch", { name: "Use zip" }));
    await vi.waitFor(() =>
      expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({
        items: [
          { plugin: "docs", id: "code", disabled: false },
          { plugin: "docs", id: "zip", disabled: false },
        ],
      }),
    );
    expect(findMixedSections(container)).toEqual([]);
    expect(findNestedBoxes(container)).toEqual([]);
  });

  it("a member reads each state and a group's order, without a switch or a move", async () => {
    stubApi(previewRoutes([P("a", 0), P("b", 1, true), Q("csv", { extensions: ["csv"] }, 2)]));
    await renderRouteWithCache(FILE_PREVIEWS, lastStubRoutes(), {
      locale: "en",
      me: member,
    });
    const m = en.filePreviewers;
    const section = await screen.findByRole("region", { name: m.formats });
    expect(within(section).getByText(m.descriptionReadonly)).toBeTruthy();
    const rows = within(section).getAllByRole("listitem");
    expect(
      rows.map((row) => row.querySelector('[data-part="provider-name"]')?.textContent),
    ).toEqual(["csv", "En-a / En-b"]);
    expect(
      rows.map((row) => row.querySelector('[data-part="provider-state"]')?.textContent),
    ).toEqual([m.on, m.on]);
    expect(within(section).queryByRole("switch")).toBeNull();
    const user = userEvent.setup();
    await user.click(
      within(section).getByRole("button", {
        name: m.viewOrderLabel.replace("{name}", "En-a / En-b"),
      }),
    );
    const sheet = await screen.findByRole("dialog");
    expect(within(sheet).getByText(m.off)).toBeTruthy();
    expect(within(sheet).queryByRole("switch")).toBeNull();
    expect(within(sheet).queryByRole("button", { name: /Move/ })).toBeNull();
  });

  it("explains when no enabled extension provides a previewer", async () => {
    stubApi(previewRoutes([]));
    await renderRouteWithCache(FILE_PREVIEWS, lastStubRoutes(), { locale: "en" });
    expect(await screen.findByText(en.filePreviewers.none)).toBeTruthy();
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("the previous Appearance anchor links to the canonical file preview controls", async () => {
    const path = "/settings/appearance#file-previewers";
    resetNavigation(path);
    const routes = {
      [`GET ${BASE}/themes`]: () =>
        json(200, { themes: [], resolved: null, org: { id: null, personal: "allowed" } }),
      [`GET ${BASE}/components`]: () => json(200, { components: [] }),
      "GET /api/v1/platform/theme": () => json(200, { theme: null }),
      [`GET ${BASE}/ui/arrangement`]: () => json(200, { slots: [] }),
    };
    const browser = stubApi(routes);
    const { calls } = await renderRouteWithCache(path, routes, { me: member });
    const anchor = document.getElementById("file-previewers");
    expect(anchor).not.toBeNull();
    expect(
      within(anchor as HTMLElement)
        .getByRole("link", { name: en.filePreviewers.open })
        .getAttribute("href"),
    ).toBe(FILE_PREVIEWS);
    expect([...calls, ...browser].some((call) => call.url.endsWith("/file-previewers"))).toBe(
      false,
    );
  });

  it("/plugins no longer carries it", async () => {
    resetNavigation("/plugins");
    stubApi({
      [`GET ${BASE}/catalog`]: () => json(200, { items: [] }),
      [`GET ${BASE}/marketplaces/entries`]: () => json(200, { items: [] }),
      [`GET ${BASE}/extensions`]: () => json(200, { extensions: [] }),
      [`GET ${BASE}/extension-points`]: () => json(200, { points: [] }),
      [`GET ${BASE}/file-previewers`]: () => json(200, { items: [P("a", 0)] }),
    });
    await renderRouteWithCache("/plugins", lastStubRoutes(), { locale: "en" });
    await screen.findByText(en.plugins.empty);
    expect(screen.queryByRole("region", { name: en.filePreviewers.formats })).toBeNull();
  });
});
