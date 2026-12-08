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
import { type OrgFilePreviewer, reorder } from "../src/lib/previewers";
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

describe("reorder", () => {
  it("swaps neighbours and ignores moves past the ends", () => {
    const items = [P("a", 0), P("b", 1, true)];
    expect(reorder(items, 1, -1)).toEqual([
      { plugin: "docs", id: "b", disabled: true },
      { plugin: "docs", id: "a", disabled: false },
    ]);
    expect(reorder(items, 0, -1).map((i) => i.id)).toEqual(["a", "b"]);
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
  it.each(["zh", "en"] as const)("moves and disables previewers with PUT (%s)", async (locale) => {
    const m = (locale === "zh" ? zh : en).filePreviewers;
    const calls = stubApi({
      ...previewRoutes([P("a", 0), P("b", 1)]),
      [`PUT ${BASE}/file-previewers`]: (c) => {
        const items = (bodyOf(c) as { items: { id: string; disabled: boolean }[] }).items;
        return json(200, { items: items.map((i, n) => P(i.id, n, i.disabled)) });
      },
    });
    await renderRouteWithCache(FILE_PREVIEWS, lastStubRoutes(), { locale });
    const section = await screen.findByRole("region", { name: m.title });
    const user = userEvent.setup();
    await user.click(
      within(section).getByRole("button", {
        name: m.moveUp.replace("{name}", `${locale === "zh" ? "中" : "En"}-b`),
      }),
    );
    await vi.waitFor(() =>
      expect(bodyOf(calls.find((c) => c.method === "PUT"))).toEqual({
        items: [
          { plugin: "docs", id: "b", disabled: false },
          { plugin: "docs", id: "a", disabled: false },
        ],
      }),
    );
    const name = `${locale === "zh" ? "中" : "En"}-a`;
    await user.click(
      await within(section).findByRole("switch", { name: m.enableLabel.replace("{name}", name) }),
    );
    await vi.waitFor(() =>
      expect(bodyOf(calls.filter((c) => c.method === "PUT")[1])).toEqual({
        items: [
          { plugin: "docs", id: "b", disabled: false },
          { plugin: "docs", id: "a", disabled: true },
        ],
      }),
    );
  });

  it("a member reads the order and each state, without a switch or a move", async () => {
    stubApi(previewRoutes([P("a", 0), P("b", 1, true)]));
    await renderRouteWithCache(FILE_PREVIEWS, lastStubRoutes(), {
      locale: "en",
      me: member,
    });
    const m = en.filePreviewers;
    const section = await screen.findByRole("region", { name: m.title });
    expect(within(section).getByText(m.descriptionReadonly)).toBeTruthy();
    expect(
      within(section)
        .getAllByText(/^En-/)
        .map((n) => n.textContent),
    ).toEqual(["En-a", "En-b"]);
    expect(within(section).getByText(m.on)).toBeTruthy();
    expect(within(section).getByText(m.off)).toBeTruthy();
    expect(within(section).getAllByText(m.source.replace("{plugin}", "Docs"))).toHaveLength(2);
    expect(within(section).queryByRole("switch")).toBeNull();
    expect(within(section).queryByRole("button")).toBeNull();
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
    expect(screen.queryByRole("region", { name: en.filePreviewers.title })).toBeNull();
  });
});
