import { readFileSync } from "node:fs";
import { describe, expect, expectTypeOf, it } from "vitest";
import {
  defineExtension,
  EMBED_PROTOCOL,
  type EmbedClaims,
  type EmbedParentMessage,
  type ExtensionContext,
  type ExtensionManifest,
  type HttpPermission,
  parseEmbedChildMessage,
  resolveUiSlots,
  type ToolResult,
  UI_ICONS,
  UI_LIMITS,
  type UiBlock,
  type UiRenderArgs,
  type UiRole,
  type UiView,
  validatePermissions,
  validateToolDisplay,
  validateUiContributions,
  validateUiView,
} from "../src/index.js";

/** navigate 路径的共享测试向量（与 apps/web/test/embed-bridge.test.tsx 共用）。 */
const NAV_VECTORS = JSON.parse(
  readFileSync(
    new URL("../../../tools/fixtures/embed-navigate-vectors.json", import.meta.url),
    "utf8",
  ),
) as { accept: string[]; reject: string[] };

const view = (...blocks: unknown[]): unknown => ({ blocks });
const ok = (...blocks: unknown[]) => expect(validateUiView(view(...blocks))).toEqual([]);
const bad = (re: RegExp, ...blocks: unknown[]) =>
  expect(validateUiView(view(...blocks)).join("\n")).toMatch(re);

const FORM = {
  title: "Pick",
  fields: [{ key: "color", label: "Color", schema: { type: "string", enum: ["red", "blue"] } }],
};

describe("validateUiView：每种块一个合法、一个非法用例", () => {
  it("整体结构", () => {
    expect(validateUiView({ blocks: [], badge: "2/4" })).toEqual([]);
    expect(validateUiView(null).join()).toMatch(/object/);
    expect(validateUiView({}).join()).toMatch(/blocks/);
    expect(validateUiView({ blocks: [], badge: 3 }).join()).toMatch(/badge/);
    bad(/type/, { type: "marquee", text: "x" });
    bad(/object/, "heading");
  });
  it("heading", () => {
    ok({ type: "heading", text: "Tasks" });
    bad(/text/, { type: "heading", text: 1 });
  });
  it("text", () => {
    ok({ type: "text", markdown: "see [docs](https://example.com/a) and <https://x.io>" });
    bad(/markdown/, { type: "text" });
  });
  it("checklist", () => {
    ok({
      type: "checklist",
      items: [
        { text: "a", status: "pending" },
        { text: "b", status: "in_progress" },
        { text: "c", status: "completed" },
      ],
    });
    bad(/status/, { type: "checklist", items: [{ text: "a", status: "done" }] });
    bad(/text/, { type: "checklist", items: [{ text: "", status: "pending" }] });
  });
  it("keyValue", () => {
    ok({ type: "keyValue", items: [{ label: "Owner", value: "Ann" }] });
    bad(/value/, { type: "keyValue", items: [{ label: "Owner", value: 3 }] });
  });
  it("table", () => {
    ok({
      type: "table",
      columns: [
        { key: "name", label: "Name" },
        { key: "state", label: "State" },
      ],
      rows: [{ name: "a", state: "open" }, { name: "b" }],
    });
    bad(/unknown column/, {
      type: "table",
      columns: [{ key: "name", label: "Name" }],
      rows: [{ nope: "a" }],
    });
    bad(/duplicate/, {
      type: "table",
      columns: [
        { key: "a", label: "A" },
        { key: "a", label: "B" },
      ],
      rows: [],
    });
  });
  it("code", () => {
    ok({ type: "code", language: "ts", text: "const a = 1;" });
    ok({ type: "code", text: "plain" });
    bad(/language/, { type: "code", language: 3, text: "x" });
  });
  it("image", () => {
    ok({ type: "image", url: "https://example.com/a.png", alt: "chart" });
    bad(/url/, { type: "image", url: "/relative.png", alt: "x" });
  });
  it("chart", () => {
    ok({ type: "chart", kind: "bar", series: [{ label: "Mon", value: 3 }] });
    ok({ type: "chart", kind: "line", series: [] });
    bad(/value/, { type: "chart", kind: "line", series: [{ label: "Mon", value: Number.NaN }] });
    bad(/kind/, { type: "chart", kind: "pie", series: [] });
  });
  it("actions", () => {
    ok({
      type: "actions",
      buttons: [
        { actionId: "retry", label: "Retry", payload: { id: 1 } },
        { actionId: "drop", label: "Drop", danger: true },
      ],
    });
    bad(/actionId/, { type: "actions", buttons: [{ label: "Retry" }] });
    bad(/danger/, { type: "actions", buttons: [{ actionId: "a", label: "A", danger: "yes" }] });
  });
  it("form", () => {
    ok({ type: "form", form: FORM, actionId: "pick", submitLabel: "Save" });
    bad(/form/, {
      type: "form",
      form: { title: "x", fields: [] },
      actionId: "pick",
      submitLabel: "Save",
    });
    bad(/submitLabel/, { type: "form", form: FORM, actionId: "pick" });
  });
});

describe("validateUiView：actionId 在整个视图内唯一", () => {
  it("按钮之间、按钮与表单之间、跨块重复都报错", () => {
    ok(
      {
        type: "actions",
        buttons: [
          { actionId: "a", label: "A" },
          { actionId: "b", label: "B" },
        ],
      },
      { type: "form", form: FORM, actionId: "c", submitLabel: "Save" },
    );
    bad(/duplicate actionId "a"/, {
      type: "actions",
      buttons: [
        { actionId: "a", label: "A" },
        { actionId: "a", label: "B" },
      ],
    });
    bad(
      /duplicate actionId "a"/,
      { type: "actions", buttons: [{ actionId: "a", label: "A" }] },
      { type: "actions", buttons: [{ actionId: "a", label: "B" }] },
    );
    bad(
      /duplicate actionId "pick"/,
      { type: "actions", buttons: [{ actionId: "pick", label: "A" }] },
      { type: "form", form: FORM, actionId: "pick", submitLabel: "Save" },
    );
    bad(
      /duplicate actionId "pick"/,
      { type: "form", form: FORM, actionId: "pick", submitLabel: "Save" },
      { type: "form", form: FORM, actionId: "pick", submitLabel: "Again" },
    );
  });
});

describe("validateUiView：上限", () => {
  it("块数", () => {
    const blocks = Array.from({ length: UI_LIMITS.blocks }, () => ({ type: "heading", text: "h" }));
    ok(...blocks);
    bad(/blocks/, ...blocks, { type: "heading", text: "h" });
  });
  it("表格行数", () => {
    const rows = (n: number) => Array.from({ length: n }, () => ({ a: "x" }));
    const t = (n: number) => ({
      type: "table",
      columns: [{ key: "a", label: "A" }],
      rows: rows(n),
    });
    ok(t(UI_LIMITS.tableRows));
    bad(/rows/, t(UI_LIMITS.tableRows + 1));
  });
  it("清单项数", () => {
    const items = (n: number) =>
      Array.from({ length: n }, () => ({ text: "t", status: "pending" }));
    ok({ type: "checklist", items: items(UI_LIMITS.checklistItems) });
    bad(/items/, { type: "checklist", items: items(UI_LIMITS.checklistItems + 1) });
  });
  it("文本总长（跨块累计）", () => {
    ok({ type: "text", markdown: "x".repeat(UI_LIMITS.textChars) });
    bad(/characters/, { type: "text", markdown: "x".repeat(UI_LIMITS.textChars + 1) });
    const half = "x".repeat(UI_LIMITS.textChars / 2 + 1);
    bad(/characters/, { type: "code", text: half }, { type: "heading", text: half });
  });
  it("按钮 payload 字节数（UTF-8）", () => {
    // JSON.stringify("…") 带两个引号
    const fits = "a".repeat(UI_LIMITS.payloadBytes - 2);
    ok({ type: "actions", buttons: [{ actionId: "a", label: "A", payload: fits }] });
    bad(/payload/, {
      type: "actions",
      buttons: [{ actionId: "a", label: "A", payload: `${fits}a` }],
    });
    // 多字节字符按字节计
    const cjk = "汉".repeat(700);
    bad(/payload/, { type: "actions", buttons: [{ actionId: "a", label: "A", payload: cjk }] });
  });
  it("payload 必须可 JSON 序列化", () => {
    const cyc: Record<string, unknown> = {};
    cyc.self = cyc;
    bad(/payload/, { type: "actions", buttons: [{ actionId: "a", label: "A", payload: cyc }] });
    bad(/payload/, { type: "actions", buttons: [{ actionId: "a", label: "A", payload: 10n }] });
    bad(/payload/, { type: "actions", buttons: [{ actionId: "a", label: "A", payload: () => 1 }] });
  });
});

describe("validateUiView：链接与图片只允许 http(s)", () => {
  it("javascript: 链接", () => {
    bad(/link/, { type: "text", markdown: "[click](javascript:alert(1))" });
    bad(/link/, { type: "text", markdown: "[click]( JavaScript:alert(1) )" });
    bad(/link/, { type: "text", markdown: "![img](javascript:alert(1))" });
    bad(/link/, { type: "text", markdown: "<javascript:alert(1)>" });
    bad(/link/, { type: "text", markdown: "[x]: javascript:alert(1)\n\n[go][x]" });
    bad(/link/, { type: "text", markdown: "[data](data:text/html,hi)" });
    bad(/link/, { type: "text", markdown: "[rel](/local/path)" });
  });
  it("javascript: 图片", () => {
    bad(/url/, { type: "image", url: "javascript:alert(1)", alt: "x" });
    bad(/url/, { type: "image", url: "data:image/png;base64,AAAA", alt: "x" });
  });
  it("表单的外部链接沿用 InputForm 校验", () => {
    bad(/url/, {
      type: "form",
      form: { ...FORM, url: "javascript:alert(1)" },
      actionId: "pick",
      submitLabel: "Go",
    });
  });
});

describe("parseEmbedChildMessage", () => {
  const msg = (o: Record<string, unknown>) => ({ protocol: EMBED_PROTOCOL, ...o });
  it("接受三种合法消息，只留已知字段", () => {
    expect(parseEmbedChildMessage(msg({ type: "resize", height: 320, extra: 1 }))).toEqual(
      msg({ type: "resize", height: 320 }),
    );
    expect(parseEmbedChildMessage(msg({ type: "navigate", path: "/c/123?x=1#y" }))).toEqual(
      msg({ type: "navigate", path: "/c/123?x=1#y" }),
    );
    expect(parseEmbedChildMessage(msg({ type: "toast", text: "Saved" }))).toEqual(
      msg({ type: "toast", text: "Saved" }),
    );
  });
  it("panel-mode: full must be a boolean, only known fields kept", () => {
    expect(parseEmbedChildMessage(msg({ type: "panel-mode", full: true, extra: 1 }))).toEqual(
      msg({ type: "panel-mode", full: true }),
    );
    expect(parseEmbedChildMessage(msg({ type: "panel-mode", full: false }))).toEqual(
      msg({ type: "panel-mode", full: false }),
    );
    for (const full of ["true", 1, null, undefined]) {
      expect(parseEmbedChildMessage(msg({ type: "panel-mode", full }))).toBeNull();
    }
  });
  it("拒绝协议不符", () => {
    expect(
      parseEmbedChildMessage({ protocol: "capybara-embed/2", type: "toast", text: "x" }),
    ).toBeNull();
    expect(parseEmbedChildMessage({ type: "toast", text: "x" })).toBeNull();
    expect(parseEmbedChildMessage(null)).toBeNull();
    expect(parseEmbedChildMessage("toast")).toBeNull();
  });
  it("navigate：共享向量里的 accept 原样放行、reject 一律拒绝（站外、//、. / .. 段、编码的 / \\ 与控制字符）", () => {
    for (const path of NAV_VECTORS.accept) {
      expect(parseEmbedChildMessage(msg({ type: "navigate", path })), path).toEqual(
        msg({ type: "navigate", path }),
      );
    }
    for (const path of NAV_VECTORS.reject) {
      expect(parseEmbedChildMessage(msg({ type: "navigate", path })), path).toBeNull();
    }
  });
  it("拒绝负数 / NaN / 无穷 / 超过 10000 的高度", () => {
    expect(parseEmbedChildMessage(msg({ type: "resize", height: 10000 }))).not.toBeNull();
    for (const height of [-1, Number.NaN, Number.POSITIVE_INFINITY, "100", 10001]) {
      expect(parseEmbedChildMessage(msg({ type: "resize", height }))).toBeNull();
    }
  });
  it("拒绝多余的类型与空提示", () => {
    expect(parseEmbedChildMessage(msg({ type: "init", token: "t" }))).toBeNull();
    expect(parseEmbedChildMessage(msg({ type: "eval", code: "1" }))).toBeNull();
    expect(parseEmbedChildMessage(msg({ type: "toast", text: "" }))).toBeNull();
  });
});

describe("validateToolDisplay", () => {
  it("合法摘要", () => {
    expect(
      validateToolDisplay({ summary: { zh: "更新任务清单（4 项）", en: "Updated tasks (4)" } }),
    ).toEqual([]);
    expect(validateToolDisplay({ summary: { zh: "汉".repeat(200), en: "x".repeat(200) } })).toEqual(
      [],
    );
  });
  it("任一语言超过 200 字符报错", () => {
    expect(validateToolDisplay({ summary: { zh: "汉".repeat(201), en: "ok" } }).join()).toMatch(
      /zh/,
    );
    expect(validateToolDisplay({ summary: { zh: "ok", en: "x".repeat(201) } }).join()).toMatch(
      /en/,
    );
  });
  it("结构不对报错", () => {
    expect(validateToolDisplay(null).length).toBeGreaterThan(0);
    expect(validateToolDisplay({ summary: "hi" }).length).toBeGreaterThan(0);
    expect(validateToolDisplay({ summary: { zh: "", en: "x" } }).join()).toMatch(/zh/);
  });
  it("ToolResult 可带 display", () => {
    expectTypeOf<ToolResult["display"]>().toEqualTypeOf<
      { summary: { zh: string; en: string } } | undefined
    >();
  });
});

describe("permissions.ui", () => {
  it("合法与非法形状", () => {
    expect(validatePermissions("p", { ui: { views: ["tasks"], embeds: ["board"] } })).toEqual([]);
    expect(validatePermissions("p", { ui: { views: "tasks" } }).join()).toMatch(/ui\.views/);
    expect(validatePermissions("p", { ui: { bogus: [] } }).join()).toMatch(/bogus/);
    expect(validatePermissions("p", { ui: { views: ["a"], embeds: ["a"] } }).join()).toMatch(
      /both/,
    );
  });
});

describe("清单校验：ui 贡献与 permissions 交叉核对", () => {
  const title = { zh: "任务", en: "Tasks" };
  const base = (over: Partial<ExtensionManifest> = {}): ExtensionManifest => ({
    name: "demo-plugin",
    version: "1.0.0",
    sdk: "^0.1.0-rc.0",
    provides: [],
    setup() {},
    ...over,
  });
  const GET_BOARD = [{ method: "GET" as const, path: "/ui/board", access: "public" as const }];
  const good = base({
    ui: [
      { id: "tasks", title, slot: "conversation.panel", kind: "view" },
      { id: "board", title, slot: "org.page", kind: "embed", path: "/ui/board" },
    ],
    permissions: {
      http: GET_BOARD,
      ui: { views: ["tasks"], embeds: ["board"] },
    },
  });

  it("合法清单通过", () => {
    expect(defineExtension(good)).toBe(good);
  });
  it("缺 permissions.ui 条目报错", () => {
    expect(() =>
      defineExtension({ ...good, permissions: { ...good.permissions, ui: { embeds: ["board"] } } }),
    ).toThrow(/tasks.*permissions\.ui\.views/);
    expect(() => defineExtension({ ...good, permissions: { http: GET_BOARD } })).toThrow(
      /permissions\.ui/,
    );
    // kind 与列表不匹配：embed 写进了 views
    expect(() =>
      defineExtension({
        ...good,
        permissions: { ...good.permissions, ui: { views: ["tasks", "board"] } },
      }),
    ).toThrow(/board.*permissions\.ui\.embeds/);
  });
  it("permissions.ui 有贡献里没有的 id 报错", () => {
    expect(() =>
      defineExtension({
        ...good,
        permissions: { ...good.permissions, ui: { views: ["tasks", "ghost"], embeds: ["board"] } },
      }),
    ).toThrow(/ghost/);
  });
  it("embed 的 path 不在 /ui/ 下报错", () => {
    const m = base({
      ui: [{ id: "board", title, slot: "org.page", kind: "embed", path: "/board" }],
      permissions: {
        http: [{ method: "GET", path: "/board", access: "public" }],
        ui: { embeds: ["board"] },
      },
    });
    expect(() => defineExtension(m)).toThrow(/\/ui\//);
  });
  it("an embed path not declared as a public GET in permissions.http is an error", () => {
    const m = (http: HttpPermission[]) =>
      base({
        ui: [{ id: "board", title, slot: "org.page", kind: "embed", path: "/ui/board" }],
        permissions: { http, ui: { embeds: ["board"] } },
      });
    const msg =
      'embed path "/ui/board" must be declared in permissions.http as GET with access public';
    expect(() =>
      defineExtension(m([{ method: "POST", path: "/ui/board", access: "public" }])),
    ).toThrow(msg);
    expect(() =>
      defineExtension(m([{ method: "GET", path: "/ui/board", access: "member" }])),
    ).toThrow(msg);
    expect(() =>
      defineExtension(
        m([{ method: "GET", path: "/ui/board", access: "embed", surfaces: ["board"] }]),
      ),
    ).toThrow(msg);
    expect(() =>
      defineExtension(m([{ method: "GET", path: "/ui/board", access: "public" }])),
    ).not.toThrow();
  });
  it("embed route surfaces name only this manifest's embed contributions (plan task 3.2c)", () => {
    const m = (surfaces: string[]) =>
      base({
        ui: [
          { id: "board", title, slot: "org.page", kind: "embed", path: "/ui/board" },
          { id: "tasks", title, slot: "conversation.panel", kind: "view" },
        ],
        permissions: {
          http: [
            { method: "GET", path: "/ui/board", access: "public" },
            { method: "GET", path: "/ui/cards", access: "embed", surfaces },
          ],
          ui: { embeds: ["board"], views: ["tasks"] },
        },
      });
    expect(() => defineExtension(m(["board"]))).not.toThrow();
    // a view, an id that does not exist here, and another plugin's contribution
    for (const bad of ["tasks", "nope", "other-plugin:board"]) {
      expect(() => defineExtension(m(["board", bad])), bad).toThrow(
        `surface "${bad}" is not an embed contribution of this extension`,
      );
    }
  });
  it("贡献本身的形状", () => {
    const errs = (ui: unknown, perms: unknown = { ui: { views: ["a"] } }) =>
      validateUiContributions(ui, perms).join("\n");
    expect(errs([{ id: "a", title, slot: "Sidebar", kind: "view" }])).toMatch(/slot/);
    expect(errs([{ id: "a", title, slot: "org.page", kind: "widget" }])).toMatch(/kind/);
    expect(errs([{ id: "a", title: { zh: "x" }, slot: "org.page", kind: "view" }])).toMatch(
      /title/,
    );
    expect(errs([{ id: "a", title, slot: "org.page", kind: "view", path: "/ui/a" }])).toMatch(
      /path/,
    );
    expect(errs([{ id: "Bad Id", title, slot: "org.page", kind: "view" }])).toMatch(/id/);
    expect(
      errs([
        { id: "a", title, slot: "org.page", kind: "view" },
        { id: "a", title, slot: "conversation.panel", kind: "view" },
      ]),
    ).toMatch(/duplicate/);
    expect(errs("nope")).toMatch(/array/);
    expect(validateUiContributions(undefined, undefined)).toEqual([]);
  });
});

describe("类型", () => {
  it("ctx.ui 与块联合", () => {
    expectTypeOf<ExtensionContext["ui"]["invalidate"]>()
      .parameter(0)
      .toEqualTypeOf<{ orgId?: string; conversationId?: string; contribution: string }>();
    expectTypeOf<UiView["blocks"][number]>().toEqualTypeOf<UiBlock>();
  });

  it("EmbedClaims and UiRenderArgs narrow on scope", () => {
    const org = (c: EmbedClaims) => (c.scope === "org" ? c : null);
    expectTypeOf<NonNullable<ReturnType<typeof org>>["orgId"]>().toEqualTypeOf<string>();
    expectTypeOf<NonNullable<ReturnType<typeof org>>["role"]>().toEqualTypeOf<UiRole>();
    const platform = (c: EmbedClaims) => (c.scope === "platform" ? c : null);
    expectTypeOf<NonNullable<ReturnType<typeof platform>>["orgId"]>().toEqualTypeOf<undefined>();
    expectTypeOf<NonNullable<ReturnType<typeof platform>>["role"]>().toEqualTypeOf<"superAdmin">();
    const orgArgs = (a: UiRenderArgs) => (a.scope !== "platform" ? a : null);
    expectTypeOf<NonNullable<ReturnType<typeof orgArgs>>["orgId"]>().toEqualTypeOf<string>();
  });
});

describe("slot file.preview (file-preview@1 embed previewers)", () => {
  const title = { zh: "预览", en: "Preview" };
  it("is allowed for embeds only", () => {
    const http = [{ method: "GET", path: "/ui/pdf", access: "public" }];
    expect(
      validateUiContributions(
        [{ id: "pdf", title, slot: "file.preview", kind: "embed", path: "/ui/pdf" }],
        { http, ui: { embeds: ["pdf"] } },
      ),
    ).toEqual([]);
    expect(
      validateUiContributions([{ id: "pdf", title, slot: "file.preview", kind: "view" }], {
        ui: { views: ["pdf"] },
      }),
    ).toEqual(['ui "pdf" slot file.preview does not accept kind view']);
  });

  it("the host sends the file after init as a message, never a URL", () => {
    const m: EmbedParentMessage = {
      protocol: EMBED_PROTOCOL,
      type: "file",
      name: "a.pdf",
      contentType: "application/pdf",
      size: 3,
      data: new ArrayBuffer(3),
    };
    expect(m.type).toBe("file");
  });
});

describe("conversation page slots, icons and open targets (UI refresh B Task 12)", () => {
  const title = { zh: "任务", en: "Tasks" };
  const views = (...ids: string[]) => ({ ui: { views: ids } });

  it("accepts panel, section and inline views with an icon from UI_ICONS", () => {
    expect(UI_ICONS).toContain("list-checks");
    expect(UI_ICONS).toContain("puzzle");
    expect(
      validateUiContributions(
        [
          { id: "p", title, slot: "conversation.panel", kind: "view", icon: "list-checks" },
          { id: "s", title, slot: "conversation.properties.section", kind: "view" },
          { id: "c", title, slot: "conversation.tool-result.card", kind: "view" },
          { id: "old", title, slot: "conversation.panel", kind: "view" },
        ],
        views("p", "s", "c", "old"),
      ),
    ).toEqual([]);
    expect(
      validateUiContributions(
        [{ id: "p", title, slot: "conversation.panel", kind: "view", icon: "rocket" as never }],
        views("p"),
      ).join(),
    ).toMatch(/icon/);
  });

  it("validateUiView accepts open targets and ids on checklist and keyValue items, the view and tables", () => {
    const open = { contribution: "tasks-panel", item: "2" };
    expect(
      validateUiView({
        open: { contribution: "tasks-panel" },
        blocks: [
          { type: "checklist", items: [{ text: "a", status: "pending", id: "2", open }] },
          { type: "keyValue", items: [{ label: "k", value: "v", id: "k", open }] },
          {
            type: "table",
            columns: [{ key: "a", label: "A" }],
            rows: [{ a: "1" }, { a: "2" }],
            open: [open, null],
          },
        ],
      }),
    ).toEqual([]);
  });

  it("validateUiView rejects an open with an empty contribution, a bad item, or a table open longer than rows", () => {
    bad(/open\.contribution/, {
      type: "checklist",
      items: [{ text: "a", status: "pending", open: { contribution: "" } }],
    });
    expect(validateUiView({ open: { contribution: "" }, blocks: [] }).join()).toMatch(
      /open\.contribution/,
    );
    bad(/open\.item/, {
      type: "keyValue",
      items: [{ label: "k", value: "v", open: { contribution: "p", item: 3 } }],
    });
    bad(/\.id/, { type: "checklist", items: [{ text: "a", status: "pending", id: "" }] });
    bad(/open/, {
      type: "table",
      columns: [{ key: "a", label: "A" }],
      rows: [{ a: "1" }],
      open: [null, null],
    });
  });

  it("ToolResult may name an inline card view", () => {
    const r: ToolResult = { content: [], card: { view: "tasks-card", key: "k" } };
    expect(r.card?.view).toBe("tasks-card");
    expectTypeOf<UiRenderArgs["card"]>().toEqualTypeOf<
      { callId: string; key?: string } | undefined
    >();
    expectTypeOf<UiRenderArgs["item"]>().toEqualTypeOf<string | undefined>();
  });
});

describe("contributions name a slot (UI slots spec §3.2, §4)", () => {
  const title = { zh: "任务", en: "Tasks" };
  const views = (...ids: string[]) => ({ ui: { views: ids } });

  it("validateUiContributions refuses a contribution without a slot", () => {
    const errs = validateUiContributions([{ id: "a", title, kind: "view" }], views("a"));
    expect(errs).toEqual(['ui "a" slot must be a slot reference like "org.page" or "org.page@1"']);
  });

  it("the retired place key does not name a slot", () => {
    const errs = validateUiContributions(
      [{ id: "a", title, kind: "view", place: "page" }],
      views("a"),
    );
    expect(errs).toEqual(['ui "a" slot must be a slot reference like "org.page" or "org.page@1"']);
  });

  it("a known slot refuses a kind it does not accept", () => {
    expect(
      validateUiContributions([{ id: "a", title, slot: "file.preview", kind: "view" }], views("a")),
    ).toEqual(['ui "a" slot file.preview does not accept kind view']);
  });

  it("an unknown slot is not a structural error", () => {
    expect(
      validateUiContributions(
        [{ id: "a", title, slot: "nowhere.at-all", kind: "view" }],
        views("a"),
      ),
    ).toEqual([]);
    expect(
      validateUiContributions(
        [{ id: "a", title, slot: "conversation.panel@2", kind: "view" }],
        views("a"),
      ),
    ).toEqual([]);
  });

  it("a known slot at an unsupported version skips the slot checks and is only dropped", () => {
    const http = [{ method: "GET", path: "/ui/pdf", access: "public" }];
    const ui = [
      { id: "a", title, slot: "file.preview@2", kind: "view" as const },
      { id: "pdf", title, slot: "file.preview", kind: "embed" as const, path: "/ui/pdf" },
    ];
    expect(validateUiContributions(ui, { http, ui: { views: ["a"], embeds: ["pdf"] } })).toEqual(
      [],
    );
    const r = resolveUiSlots(ui);
    expect(r.dropped).toEqual([{ id: "a", ref: "file.preview@2", reason: "unsupported-version" }]);
    expect(r.resolved.map((x) => x.contribution.id)).toEqual(["pdf"]);
  });

  it("a malformed slot ref is structural", () => {
    for (const slot of ["Nope", "org.page@0", 3]) {
      expect(validateUiContributions([{ id: "a", title, slot, kind: "view" }], views("a"))).toEqual(
        ['ui "a" slot must be a slot reference like "org.page" or "org.page@1"'],
      );
    }
  });

  it("a slot with a version and an after that names no anchor are accepted", () => {
    expect(
      validateUiContributions(
        [{ id: "a", title, slot: "conversation.properties.section@1", kind: "view", after: "x" }],
        views("a"),
      ),
    ).toEqual([]);
    expect(
      validateUiContributions(
        [{ id: "a", title, slot: "conversation.properties.section", kind: "view", after: 3 }],
        views("a"),
      ),
    ).toEqual(['ui "a" after must be a string']);
  });
});

describe("EmbedInitContext narrows on scope", () => {
  it("an org context names its org, a platform one has none", () => {
    const init = (context: Extract<EmbedParentMessage, { type: "init" }>["context"]) => context;
    const c = init({ scope: "org", orgId: "o1", conversationId: "c1" });
    if (c.scope === "org") expectTypeOf(c.orgId).toEqualTypeOf<string>();
    const p = init({ scope: "platform" });
    expect(p.orgId).toBeUndefined();
    // @ts-expect-error a platform context carries no org
    init({ scope: "platform", orgId: "o1" });
    // @ts-expect-error an org context needs its org
    init({ scope: "org" });
  });
});

describe("component contributions (client extensions spec §5.1)", () => {
  const title = { zh: "徽标", en: "Brand" };
  const component = (over: Record<string, unknown> = {}) => ({
    id: "a",
    title,
    slot: "org.page",
    kind: "component",
    ...over,
  });

  it("a component must be listed in permissions.ui.components", () => {
    expect(validateUiContributions([component()], { client: true })).toEqual([
      'ui "a" is a component; list it in permissions.ui.components',
    ]);
  });

  it("permissions.ui.components must name a component contribution", () => {
    expect(validateUiContributions([], { client: true, ui: { components: ["a"] } })).toEqual([
      'permissions.ui.components lists "a", which is not a component contribution',
    ]);
  });

  it("an id in both views and components is refused", () => {
    expect(
      validateUiContributions([component()], {
        client: true,
        ui: { views: ["a"], components: ["a"] },
      }),
    ).toEqual(['ui "a" is listed in more than one of permissions.ui.views / embeds / components']);
  });

  it("a component with a path is refused", () => {
    expect(
      validateUiContributions([component({ path: "/ui/a" })], {
        client: true,
        ui: { components: ["a"] },
      }),
    ).toEqual(['ui "a" is a component and cannot have a path']);
  });

  it("components need permissions.client", () => {
    expect(validateUiContributions([component()], { ui: { components: ["a"] } })).toEqual([
      "permissions.ui.components needs permissions.client: true",
    ]);
    expect(
      validateUiContributions([component()], { client: false, ui: { components: ["a"] } }),
    ).toEqual(["permissions.ui.components needs permissions.client: true"]);
  });

  it("a component in file.preview is a structural error", () => {
    expect(
      validateUiContributions([component({ slot: "file.preview" })], {
        client: true,
        ui: { components: ["a"] },
      }),
    ).toEqual(['ui "a" slot file.preview does not accept kind component']);
  });

  it("a component in an unknown slot is not structural", () => {
    expect(
      validateUiContributions([component({ slot: "nowhere.at-all" })], {
        client: true,
        ui: { components: ["a"] },
      }),
    ).toEqual([]);
  });

  it("validatePermissions accepts client and ui.components and checks their shape", () => {
    expect(validatePermissions("p", { client: true, ui: { components: ["a"] } })).toEqual([]);
    expect(validatePermissions("p", { client: "yes" })).toEqual([
      "permissions.client must be a boolean",
    ]);
    expect(validatePermissions("p", { ui: { components: "a" } })).toEqual([
      "permissions.ui.components must be an array",
    ]);
  });

  it("view data is refused for views and accepted for components", () => {
    const v = { blocks: [], data: { run: "running", steps: [1, 2] } };
    expect(validateUiView(v)).toEqual(["view data is only allowed for component views"]);
    expect(validateUiView(v, { component: false })).toEqual([
      "view data is only allowed for component views",
    ]);
    expect(validateUiView(v, { component: true })).toEqual([]);
    expect(validateUiView({ blocks: [] }, { component: true })).toEqual([]);
  });

  it("view data over 32768 bytes is refused", () => {
    expect(UI_LIMITS.componentDataBytes).toBe(32768);
    // a JSON string adds its two quotes
    const at = (n: number) => ({ blocks: [], data: "x".repeat(n - 2) });
    expect(validateUiView(at(32768), { component: true })).toEqual([]);
    expect(validateUiView(at(32769), { component: true })).toEqual([
      "view data is 32769 bytes; the limit is 32768",
    ]);
  });

  it("the limit counts UTF-8 bytes, not characters", () => {
    // é is 2 bytes: 16383 of them plus the quotes is exactly 32768 bytes (16385 characters)
    const e = (n: number) => ({ blocks: [], data: "é".repeat(n) });
    expect(validateUiView(e(16383), { component: true })).toEqual([]);
    expect(validateUiView(e(16384), { component: true })).toEqual([
      "view data is 32770 bytes; the limit is 32768",
    ]);
    // a 4-byte character (2 UTF-16 code units)
    const emoji = { blocks: [], data: { s: "😀".repeat(8191) } };
    expect(validateUiView(emoji, { component: true })).toEqual([
      "view data is 32772 bytes; the limit is 32768",
    ]);
  });

  it("view data JSON would silently rewrite is refused", () => {
    const check = (data: unknown) => validateUiView({ blocks: [], data }, { component: true });
    expect(check({ a: Number.NaN })).toEqual([
      "view data must be JSON (null, booleans, finite numbers, strings, arrays, plain objects): data.a is NaN",
    ]);
    expect(check([1, Number.POSITIVE_INFINITY])).toEqual([
      "view data must be JSON (null, booleans, finite numbers, strings, arrays, plain objects): data[1] is Infinity",
    ]);
    expect(check({ f: () => 1 })).toEqual([
      "view data must be JSON (null, booleans, finite numbers, strings, arrays, plain objects): data.f is a function",
    ]);
    expect(check([undefined])).toEqual([
      "view data must be JSON (null, booleans, finite numbers, strings, arrays, plain objects): data[0] is undefined",
    ]);
    expect(check({ m: new Map([["k", 1]]) })).toEqual([
      "view data must be JSON (null, booleans, finite numbers, strings, arrays, plain objects): data.m is a Map",
    ]);
    expect(check({ d: new Date(0) })).toEqual([
      "view data must be JSON (null, booleans, finite numbers, strings, arrays, plain objects): data.d is a Date",
    ]);
    expect(check(10n)).toEqual([
      "view data must be JSON (null, booleans, finite numbers, strings, arrays, plain objects): data is a bigint",
    ]);
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    expect(check(loop)).toEqual([
      "view data must be JSON (null, booleans, finite numbers, strings, arrays, plain objects): data.self is a cycle",
    ]);
    // an undefined property is dropped as an absent optional field: accepted
    expect(check({ a: 1, b: undefined, nested: { c: [null, true, "x", -0.5] } })).toEqual([]);
    expect(check(Object.assign(Object.create(null), { k: 1 }))).toEqual([]);
  });

  it("narrows embed claims on scope, including share", () => {
    const describeClaims = (c: EmbedClaims): string => {
      const unnarrowed = () =>
        // @ts-expect-error accountId is possibly undefined until narrowed to an account scope
        c.accountId.length;
      void unnarrowed;
      return c.scope === "share" ? c.shareId : c.accountId;
    };
    const c: EmbedClaims = {
      plugin: "p",
      contribution: "x",
      exp: 1,
      scope: "share",
      orgId: "o",
      shareId: "s",
      generation: 1,
    };
    expect(describeClaims({ ...c, scope: "share" })).toBe("s");
  });
});
