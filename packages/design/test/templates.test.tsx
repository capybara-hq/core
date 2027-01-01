// biome-ignore-all lint/correctness/useJsxKeyInIterable: 用例表是 [名称, 元素] 元组，不是渲染列表
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as design from "../src/index";
import {
  AuthPage,
  Button,
  ConversationPage,
  DesignProvider,
  DetailPage,
  FormPage,
  FormSection,
  InboxPage,
  KeyValue,
  ListPage,
  OnboardingPage,
  OverviewPage,
  PAGE_TEMPLATES,
  PendingState,
  SettingsPage,
  SetupPage,
  StatusPage,
  TracePage,
  WizardPage,
} from "../src/index";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const zh = (ui: React.ReactElement) => render(<DesignProvider locale="zh">{ui}</DesignProvider>);

const header = { path: [{ label: "capybara" }], title: "页面标题" };
const row = { primary: { label: "保存", onSelect: () => {} } };

function root(name: string) {
  return document.querySelector(`[data-template="${name}"]`);
}

describe("页面模板根节点与页头", () => {
  const cases: [string, React.ReactElement][] = [
    ["OverviewPage", <OverviewPage header={header}>x</OverviewPage>],
    [
      "ListPage",
      <ListPage header={header} rail={<div>r</div>}>
        x
      </ListPage>,
    ],
    [
      "DetailPage",
      <DetailPage
        header={header}
        tabs={{ items: [{ id: "a", label: "概要" }], value: "a", label: "标签" }}
        facts={<div>i</div>}
      >
        x
      </DetailPage>,
    ],
    [
      "FormPage",
      <FormPage header={header} actionRow={row}>
        x
      </FormPage>,
    ],
    [
      "SettingsPage",
      <SettingsPage
        header={header}
        nav={[{ group: "g", items: [{ id: "org", label: "组织", href: "/org" }] }]}
        activeNav="org"
      >
        x
      </SettingsPage>,
    ],
    [
      "InboxPage",
      <InboxPage header={header} list={<div>l</div>} facts={[{ label: "键", value: "i" }]}>
        x
      </InboxPage>,
    ],
    ["TracePage", <TracePage header={header} waterfall={<div>w</div>} detail={<div>d</div>} />],
    [
      "WizardPage",
      <WizardPage header={header} steps={["一", "二", "三"]} current={1} actionRow={row}>
        x
      </WizardPage>,
    ],
    [
      "StatusPage",
      <StatusPage header={header} kind="404" title="未找到" description="页面不存在" />,
    ],
    [
      "OnboardingPage",
      <OnboardingPage
        header={header}
        steps={[{ label: "接入模型", description: "d", done: false }]}
      />,
    ],
  ];
  for (const [name, el] of cases) {
    it(`${name}`, () => {
      zh(el);
      expect(root(name)).toBeTruthy();
      expect(screen.getByRole("heading", { level: 1, name: "页面标题" })).toBeTruthy();
    });
    it(`${name}: the root and the head use the one content width (no full-width template)`, () => {
      zh(el);
      expect(root(name)?.getAttribute("data-width")).toBe("content");
      const head = document.querySelector(".cb-template-head-frame");
      expect(head?.getAttribute("data-width")).toBe("content");
    });
  }

  it("AuthPage 无 Shell：标题可见，含 Dither 与 Logo，无页头", () => {
    zh(
      <AuthPage title="登录" subtitle="欢迎回来" footer={<span>页脚</span>}>
        <input aria-label="邮箱" />
      </AuthPage>,
    );
    expect(root("AuthPage")).toBeTruthy();
    expect(screen.getByText("登录")).toBeTruthy();
    expect(document.querySelectorAll(".cb-dither").length).toBe(2);
    expect(document.querySelector(".cb-logo")).toBeTruthy();
    expect(document.querySelector(".cb-pageheader")).toBeNull();
  });

  it("allows unbroken organization and account names to wrap throughout the auth card", () => {
    const style = document.createElement("style");
    style.textContent = readFileSync(
      resolve(import.meta.dirname, "../src/styles/templates.css"),
      "utf8",
    );
    document.head.append(style);
    try {
      const name = "SpringResearchCenter".repeat(3);
      const { container } = zh(<AuthPage title="Accept invitation" subtitle={name} />);
      const card = container.querySelector('[data-part="auth-card"]');
      if (!card) throw new Error("Missing authentication card");
      expect(getComputedStyle(card).overflowWrap).toBe("anywhere");
    } finally {
      style.remove();
    }
  });

  it("allows long sign-in provider names to wrap inside prominent auth buttons", () => {
    const style = document.createElement("style");
    style.textContent = ["controls", "templates"]
      .map((file) =>
        readFileSync(resolve(import.meta.dirname, `../src/styles/${file}.css`), "utf8"),
      )
      .join("\n");
    document.head.append(style);
    try {
      const { container } = zh(
        <AuthPage title="Sign in">
          <Button density="prominent">Workspace single sign-on</Button>
        </AuthPage>,
      );
      const action = container.querySelector(".cb-btn");
      if (!action) throw new Error("Missing sign-in action");
      expect(getComputedStyle(action).whiteSpace).toBe("normal");
      expect(getComputedStyle(action).height).toBe("auto");
      expect(getComputedStyle(action).overflowWrap).toBe("anywhere");
    } finally {
      style.remove();
    }
  });

  it.each([
    { state: "title only", props: {}, margin: "0px" },
    { state: "title and subtitle only", props: { subtitle: "Welcome back" }, margin: "0px" },
    { state: "ordinary body", props: { children: <input aria-label="Email" /> }, margin: "16px" },
    { state: "loading body", props: { loading: { fields: 2 } }, margin: "16px" },
  ])("AuthPage spaces its heading for $state", ({ props, margin }) => {
    const style = document.createElement("style");
    style.textContent = readFileSync(
      resolve(import.meta.dirname, "../src/styles/templates.css"),
      "utf8",
    );
    document.head.append(style);
    try {
      const { container } = zh(<AuthPage title="Sign in" {...props} />);
      const heading = container.querySelector(".cb-auth-head");
      if (heading === null) throw new Error("Missing AuthPage heading");
      expect(getComputedStyle(heading).marginBottom).toBe(margin);
    } finally {
      style.remove();
    }
  });

  describe("decoration (theme brand coverage §3)", () => {
    const brand = (decoration: "dither" | "none"): design.Brand => ({
      markUrl: null,
      wordmark: null,
      illustrationUrl: null,
      decoration,
      productName: null,
    });
    const auth = (decoration?: "dither" | "none") =>
      render(
        <DesignProvider locale="en" {...(decoration ? { brand: brand(decoration) } : {})}>
          <AuthPage
            title="Sign in"
            preferences={{
              language: { label: "Language", value: "en", options: [], onChange: () => {} },
            }}
          >
            <input aria-label="Email" />
          </AuthPage>
        </DesignProvider>,
      ).container;

    it("decoration none draws no dither columns; the card and its width are unchanged", () => {
      const c = auth("none");
      expect(c.querySelector(".cb-dither")).toBeNull();
      // the side columns stay as empty spacers: the card keeps its place and its 400 width
      expect(c.querySelectorAll(".cb-auth-side")).toHaveLength(2);
      expect(c.querySelector('[data-part="auth-card"]')?.className).toBe("cb-auth-card");
      expect(c.querySelector('[data-template="AuthPage"]')?.getAttribute("data-decoration")).toBe(
        "none",
      );
    });

    it("PreferenceBar keeps its corner without the columns", () => {
      const c = auth("none");
      const prefs = c.querySelector(".cb-auth-prefs");
      expect(prefs).not.toBeNull();
      expect(prefs?.parentElement?.getAttribute("data-template")).toBe("AuthPage");
    });

    it("without a brand the DOM equals the markup before the decoration switch existed", () => {
      const html = auth().innerHTML.replace(/_r_[0-9a-z]+_/g, "ID");
      // the dither squares are long and covered by the Dither tests: compare the frame around them
      expect(
        html.replace(/(<svg class="cb-dither"[^>]*>)<path [^>]*><\/path>(<\/svg>)/g, "$1$2"),
      ).toMatchInlineSnapshot(
        `"<div class="cb-template cb-auth" data-template="AuthPage"><div class="cb-auth-side" data-side="left"><svg class="cb-dither" data-side="left" width="96" height="480" viewBox="0 0 96 480" preserveAspectRatio="xMinYMin slice" shape-rendering="crispEdges" aria-hidden="true" focusable="false"></svg></div><main class="cb-auth-main"><div class="cb-auth-logo"><span class="cb-logo" data-tone="accent"><svg width="84" height="60" viewBox="0 0 84 60" shape-rendering="crispEdges" aria-hidden="true" focusable="false"><path d="M60 0h6v6h-6zM54 6h6v6h-6zM60 6h6v6h-6zM66 6h6v6h-6zM18 12h6v6h-6zM24 12h6v6h-6zM30 12h6v6h-6zM36 12h6v6h-6zM42 12h6v6h-6zM48 12h6v6h-6zM54 12h6v6h-6zM60 12h6v6h-6zM66 12h6v6h-6zM72 12h6v6h-6zM78 12h6v6h-6zM12 18h6v6h-6zM18 18h6v6h-6zM24 18h6v6h-6zM30 18h6v6h-6zM36 18h6v6h-6zM42 18h6v6h-6zM48 18h6v6h-6zM54 18h6v6h-6zM60 18h6v6h-6zM72 18h6v6h-6zM78 18h6v6h-6zM6 24h6v6h-6zM12 24h6v6h-6zM18 24h6v6h-6zM24 24h6v6h-6zM30 24h6v6h-6zM36 24h6v6h-6zM42 24h6v6h-6zM48 24h6v6h-6zM54 24h6v6h-6zM60 24h6v6h-6zM66 24h6v6h-6zM72 24h6v6h-6zM78 24h6v6h-6zM6 30h6v6h-6zM12 30h6v6h-6zM18 30h6v6h-6zM24 30h6v6h-6zM30 30h6v6h-6zM36 30h6v6h-6zM42 30h6v6h-6zM48 30h6v6h-6zM54 30h6v6h-6zM60 30h6v6h-6zM66 30h6v6h-6zM72 30h6v6h-6zM78 30h6v6h-6zM6 36h6v6h-6zM12 36h6v6h-6zM18 36h6v6h-6zM24 36h6v6h-6zM30 36h6v6h-6zM36 36h6v6h-6zM42 36h6v6h-6zM48 36h6v6h-6zM54 36h6v6h-6zM60 36h6v6h-6zM66 36h6v6h-6zM72 36h6v6h-6zM12 42h6v6h-6zM18 42h6v6h-6zM24 42h6v6h-6zM30 42h6v6h-6zM36 42h6v6h-6zM42 42h6v6h-6zM48 42h6v6h-6zM54 42h6v6h-6zM60 42h6v6h-6zM66 42h6v6h-6zM12 48h6v6h-6zM18 48h6v6h-6zM36 48h6v6h-6zM54 48h6v6h-6zM60 48h6v6h-6zM12 54h6v6h-6zM18 54h6v6h-6zM36 54h6v6h-6zM54 54h6v6h-6zM60 54h6v6h-6z"></path></svg><span class="cb-logo-word">CAPYBARA</span></span></div><div class="cb-auth-card" data-part="auth-card"><section class="cb-card" data-part="card" data-cap-part="card" data-tone="default"><div class="cb-card-body"><div class="cb-auth-head"><h1 class="cb-text" data-variant="h1" data-tone="ink">Sign in</h1></div><input aria-label="Email"></div></section></div></main><div class="cb-auth-prefs"><div class="cb-prefs" data-part="preferences"><div class="cb-select-root"><button type="button" id="ID-select" role="combobox" aria-haspopup="listbox" aria-expanded="false" aria-label="Language" value="en" class="cb-select" data-part="select" data-cap-part="input" data-density="dense"><span class="cb-select-value" data-part="input-control"></span><span class="cb-input-affix" aria-hidden="true"><svg class="cb-icon" data-part="icon" data-icon="chevron-down" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" focusable="false" aria-hidden="true"><path d="m6 9 6 6 6-6"></path></svg></span></button></div></div></div><div class="cb-auth-side" data-side="right"><svg class="cb-dither" data-side="right" width="96" height="480" viewBox="0 0 96 480" preserveAspectRatio="xMaxYMin slice" shape-rendering="crispEdges" aria-hidden="true" focusable="false"></svg></div></div>"`,
      );
    });

    it("default draws both columns, and without a brand the DOM equals the dither brand's", () => {
      // useId values differ per render; the rest must be identical
      const html = (c: HTMLElement) => c.innerHTML.replace(/_r_[0-9a-z]+_/g, "ID");
      const plain = html(auth());
      cleanup();
      const dithered = auth("dither");
      expect(dithered.querySelectorAll(".cb-dither")).toHaveLength(2);
      expect(html(dithered)).toBe(plain);
    });
  });

  describe("AuthPage result", () => {
    it.each([
      { tone: "success" as const, icon: "circle-check" },
      { tone: "neutral" as const, icon: "circle-x" },
      { tone: "danger" as const, icon: "circle-alert" },
    ])(
      "renders the centered status icon, heading and full-width actions for $tone",
      ({ tone, icon }) => {
        const style = document.createElement("style");
        style.textContent = readFileSync(
          resolve(import.meta.dirname, "../src/styles/templates.css"),
          "utf8",
        );
        document.head.append(style);
        try {
          const { container } = zh(
            <AuthPage title="Connected" subtitle="Ready to continue." result={{ tone }}>
              <button type="button" className="cb-btn">
                Open device
              </button>
              <button type="button" className="cb-btn">
                Go home
              </button>
            </AuthPage>,
          );
          const card = container.querySelector('[data-part="auth-card"]');
          expect(card?.getAttribute("data-result")).toBe(tone);
          const badge = container.querySelector('[data-part="auth-result-icon"]');
          expect(badge?.getAttribute("data-tone")).toBe(tone);
          expect(badge?.querySelector(`[data-icon="${icon}"]`)).not.toBeNull();
          const head = container.querySelector(".cb-auth-head");
          if (head === null) throw new Error("Missing AuthPage heading");
          expect(getComputedStyle(head).textAlign).toBe("center");
          expect(getComputedStyle(head).alignItems).toBe("center");
          const actions = container.querySelector('[data-part="auth-actions"]');
          if (actions === null) throw new Error("Missing AuthPage actions");
          expect(actions.querySelectorAll("button")).toHaveLength(2);
          expect(getComputedStyle(actions).flexDirection).toBe("column");
          for (const btn of actions.querySelectorAll("button")) {
            expect(getComputedStyle(btn).width).toBe("100%");
          }
        } finally {
          style.remove();
        }
      },
    );

    it("omits the action container when a result card has no children", () => {
      const style = document.createElement("style");
      style.textContent = readFileSync(
        resolve(import.meta.dirname, "../src/styles/templates.css"),
        "utf8",
      );
      document.head.append(style);
      try {
        const { container } = zh(
          <AuthPage
            title="Done"
            subtitle="You can close this page."
            result={{ tone: "success" }}
          />,
        );
        expect(container.querySelector('[data-part="auth-actions"]')).toBeNull();
        const head = container.querySelector(".cb-auth-head");
        if (head === null) throw new Error("Missing AuthPage heading");
        expect(getComputedStyle(head).marginBottom).toBe("0px");
      } finally {
        style.remove();
      }
    });
  });

  it("其他模板不含 Dither", () => {
    zh(<OverviewPage header={header}>x</OverviewPage>);
    expect(document.querySelector(".cb-dither")).toBeNull();
  });
});

describe("FormPage", () => {
  it("unsaved>0 注册 beforeunload，卸载后移除", () => {
    const add = vi.spyOn(window, "addEventListener");
    const remove = vi.spyOn(window, "removeEventListener");
    const { unmount } = zh(
      <FormPage header={header} actionRow={{ ...row, unsaved: 1 }}>
        x
      </FormPage>,
    );
    expect(add.mock.calls.some((c) => c[0] === "beforeunload")).toBe(true);
    unmount();
    expect(remove.mock.calls.some((c) => c[0] === "beforeunload")).toBe(true);
  });

  it("beforeunload：preventDefault 且 returnValue 设为空串（兼容旧浏览器）", () => {
    const add = vi.spyOn(window, "addEventListener");
    zh(
      <FormPage header={header} actionRow={{ ...row, unsaved: 2 }}>
        x
      </FormPage>,
    );
    const call = add.mock.calls.find((c) => c[0] === "beforeunload");
    const handler = call?.[1] as (e: BeforeUnloadEvent) => void;
    const e = { preventDefault: vi.fn(), returnValue: undefined as unknown };
    handler(e as unknown as BeforeUnloadEvent);
    expect(e.preventDefault).toHaveBeenCalled();
    expect(e.returnValue).toBe("");
  });

  it("a create form never says 没有未保存的修改 and starts on its first field", () => {
    zh(
      <FormPage header={header} actionRow={{ ...row, unsaved: 0 }} create>
        <FormSection id="basic" title="基本信息">
          <input aria-label="名称" />
          <input aria-label="描述" />
        </FormSection>
      </FormPage>,
    );
    expect(screen.queryByText("没有未保存的修改")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "名称" }));
  });

  it("an edit form keeps 没有未保存的修改 and does not move the focus", () => {
    zh(
      <FormPage header={header} actionRow={{ ...row, unsaved: 0 }}>
        <input aria-label="名称" />
      </FormPage>,
    );
    expect(screen.getByText("没有未保存的修改")).toBeTruthy();
    expect(document.activeElement).toBe(document.body);
  });

  it("a DangerZone after columned form sections sits in their field column (spec §6.21)", () => {
    const css = readFileSync(resolve(import.meta.dirname, "../src/styles/templates.css"), "utf8");
    const wide =
      css.match(
        /@container cb-body \(min-width: 792px\) \{[^@]*\.cb-form-section:not\(\[data-layout="stacked"\]\)\s*~ \.cb-danger-zone \{[^}]*\}/,
      )?.[0] ?? "";
    expect(wide).toContain("margin-left: calc(240px + var(--cb-space-7))");
    const narrow =
      css.match(
        /@media not all and \(min-width: 841px\) \{[^@]*\.cb-form-section:not\(\[data-layout="stacked"\]\)\s*~ \.cb-danger-zone \{[^}]*\}/,
      )?.[0] ?? "";
    expect(narrow).toContain("margin-left: 0");
    // after stacked sections (one or two, every SettingsPage) no rule indents it
    expect(css).not.toMatch(/^\.cb-form-section ~ \.cb-danger-zone/m);
  });

  it("unsaved=0 不注册 beforeunload", () => {
    const add = vi.spyOn(window, "addEventListener");
    zh(
      <FormPage header={header} actionRow={{ ...row, unsaved: 0 }}>
        x
      </FormPage>,
    );
    expect(add.mock.calls.some((c) => c[0] === "beforeunload")).toBe(false);
  });

  it("FormSection renders its id, title, description and the head beside the card in one grid", () => {
    zh(
      <FormSection id="basic" title="基础信息" description="名称与描述">
        <div>字段</div>
      </FormSection>,
    );
    expect(document.getElementById("basic")).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: "基础信息" })).toBeTruthy();
    expect(screen.getByText("名称与描述")).toBeTruthy();
    // One grid: the title and description, then the fields on a card (the template's section
    // count decides whether the head stands beside the card or above it)
    const head = document.querySelector('[data-part="form-section-head"]') as HTMLElement;
    const card = document.querySelector('[data-part="form-card"]') as HTMLElement;
    expect(head.parentElement).toBe(card.parentElement);
    expect(card.textContent).toBe("字段");
    // 分组以标题命名为 region，便于辅助技术与测试按分组定位
    expect(screen.getByRole("region", { name: "基础信息" }).id).toBe("basic");
  });

  it("FormSection marks stand on the title's line in the head, the region still named by the title", () => {
    zh(
      <FormSection id="eval" title="评测评委" marks={<span>已覆盖</span>} description="说明">
        <div>字段</div>
      </FormSection>,
    );
    const head = document.querySelector('[data-part="form-section-head"]') as HTMLElement;
    const line = head.querySelector('[data-part="form-section-title"]') as HTMLElement;
    expect(line.querySelector("h2")?.textContent).toBe("评测评委");
    expect(line.textContent).toContain("已覆盖");
    expect(screen.getByRole("region", { name: "评测评委" }).id).toBe("eval");
  });

  it("始终渲染 ActionRow", () => {
    zh(
      <FormPage header={header} actionRow={row}>
        x
      </FormPage>,
    );
    expect(screen.getByRole("button", { name: "保存" })).toBeTruthy();
  });
});

describe("widths, stat cards and the form without anchors", () => {
  const width = () =>
    document.querySelector('[data-part="content"]')?.getAttribute("data-width") ?? null;
  const widths: [string, React.ReactElement, string][] = [
    ["OverviewPage", <OverviewPage header={header}>x</OverviewPage>, "content"],
    ["ListPage", <ListPage header={header}>x</ListPage>, "content"],
    [
      "FormPage",
      <FormPage header={header} actionRow={row}>
        x
      </FormPage>,
      "content",
    ],
    [
      "SettingsPage",
      <SettingsPage
        header={header}
        nav={[{ group: "g", items: [{ id: "o", label: "组织", href: "/o" }] }]}
        activeNav="o"
      >
        x
      </SettingsPage>,
      "content",
    ],
    [
      "WizardPage",
      <WizardPage header={header} steps={["一"]} current={0} actionRow={row}>
        x
      </WizardPage>,
      "content",
    ],
    [
      "DetailPage",
      <DetailPage
        header={header}
        tabs={{ items: [{ id: "a", label: "概要" }], value: "a", label: "t" }}
      >
        x
      </DetailPage>,
      "content",
    ],
    [
      "InboxPage",
      <InboxPage header={header} list={<div>l</div>}>
        x
      </InboxPage>,
      "content",
    ],
    [
      "TracePage",
      <TracePage header={header} waterfall={<div>w</div>} detail={<div>d</div>} />,
      "content",
    ],
    [
      "StatusPage",
      <StatusPage header={header} kind="404" title="未找到" description="页面不存在" />,
      "content",
    ],
    [
      "OnboardingPage",
      <OnboardingPage
        header={header}
        steps={[{ label: "接入模型", description: "d", done: false }]}
      />,
      "content",
    ],
  ];
  for (const [name, el, w] of widths) {
    it(`${name} is data-width="${w}" (frame templates share the content width)`, () => {
      zh(el);
      expect(width()).toBe(w);
    });
  }

  it("DetailPage: the head and the content share one width container", () => {
    zh(
      <DetailPage
        header={header}
        tabs={{ items: [{ id: "a", label: "概要" }], value: "a", label: "t" }}
        facts={<div>i</div>}
      >
        x
      </DetailPage>,
    );
    const head = document.querySelector(".cb-template-head-frame") as HTMLElement;
    const content = document.querySelector('[data-part="content"]') as HTMLElement;
    expect(head.getAttribute("data-width")).toBe("content");
    expect(content.getAttribute("data-width")).toBe("content");
    expect(head.closest(".cb-body-main")).not.toBeNull();
    expect(head.closest(".cb-body-main")).toBe(content.closest(".cb-body-main"));
  });

  it("DetailPage: the facts are a block at the top of the one centred column, no right pane", () => {
    zh(
      <DetailPage
        header={header}
        tabs={{ items: [{ id: "a", label: "概要" }], value: "a", label: "t" }}
        facts={<dl>FACTS</dl>}
      >
        <p>TAB</p>
      </DetailPage>,
    );
    expect(document.querySelector(".cb-body-inspector")).toBeNull();
    expect(screen.queryByRole("complementary")).toBeNull();
    expect(document.querySelector(".cb-body")?.getAttribute("data-layout")).toBe("single");
    const content = document.querySelector('[data-part="content"]') as HTMLElement;
    const facts = content.firstElementChild as HTMLElement;
    expect(facts.getAttribute("data-part")).toBe("detail-facts");
    expect(facts.textContent).toBe("FACTS");
    expect(facts.nextElementSibling?.textContent).toBe("TAB");
    // no 详情 button opening a sheet below 1280 either: the facts are always in the column
    expect(screen.queryByRole("button", { name: "详情" })).toBeNull();
  });

  it("ListPage renders StatCards after the header when metrics are given", () => {
    zh(
      <ListPage
        header={{
          path: [{ label: "capybara" }],
          title: "连接器",
          metrics: [
            { label: "已接入", value: "24" },
            { label: "需要授权", value: "2", tone: "warn" },
          ],
        }}
      >
        <div>表格</div>
      </ListPage>,
    );
    const h1 = screen.getByRole("heading", { level: 1 });
    const stats = document.querySelector('[data-part="stat-cards"]') as HTMLElement;
    const table = screen.getByText("表格");
    expect(stats).toBeTruthy();
    expect(h1.compareDocumentPosition(stats) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(stats.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(stats.querySelectorAll('[data-part="stat-card"]').length).toBe(2);
  });

  it("ListPage without metrics has no stat cards", () => {
    zh(<ListPage header={header}>x</ListPage>);
    expect(document.querySelector('[data-part="stat-cards"]')).toBeNull();
  });

  it("FormPage has no anchor navigation", () => {
    zh(
      <FormPage header={header} actionRow={row}>
        <FormSection id="basic" title="基础信息">
          <div>字段</div>
        </FormSection>
      </FormPage>,
    );
    expect(screen.queryByRole("navigation", { name: "页内导航" })).toBeNull();
    // no navigation landmark at all: a first-level page draws no path line
    expect(screen.queryAllByRole("navigation")).toEqual([]);
  });
});

describe("WizardPage", () => {
  it("current=1：第 1 步 done，第 2 步 current，第 3 步 todo", () => {
    zh(
      <WizardPage header={header} steps={["一", "二", "三"]} current={1} actionRow={row}>
        x
      </WizardPage>,
    );
    const steps = document.querySelectorAll("[data-step]");
    expect(Array.from(steps).map((s) => s.getAttribute("data-state"))).toEqual([
      "done",
      "current",
      "todo",
    ]);
    expect(document.querySelector('[data-state="current"]')?.getAttribute("aria-current")).toBe(
      "step",
    );
  });

  it("draws no step bar for one step", () => {
    zh(
      <WizardPage header={header} steps={["一"]} current={0} actionRow={row}>
        x
      </WizardPage>,
    );
    expect(document.querySelector(".cb-steps")).toBeNull();
    expect(document.querySelector('[data-part="step-count"]')).toBeNull();
  });

  it("draws the step bar for two steps", () => {
    zh(
      <WizardPage header={header} steps={["一", "二"]} current={0} actionRow={row}>
        x
      </WizardPage>,
    );
    expect(document.querySelector(".cb-steps")).toBeTruthy();
    expect(document.querySelector('[data-part="step-count"]')).toBeTruthy();
  });
});

describe("其他模板行为", () => {
  it("InboxPage with no items: one page empty state instead of the list + detail split", () => {
    zh(
      <InboxPage header={header} list={<div>l</div>} empty={{ text: "没有待处理的事项" }}>
        x
      </InboxPage>,
    );
    expect(screen.getByText("没有待处理的事项")).toBeTruthy();
    expect(document.querySelector('[data-part="empty-state"]')?.getAttribute("data-size")).toBe(
      "page",
    );
    expect(document.querySelector(".cb-body-rail")).toBeNull();
    expect(screen.queryByText("l")).toBeNull();
    expect(screen.queryByText("x")).toBeNull();
    expect(document.querySelector(".cb-body")?.getAttribute("data-layout")).toBe("single");
  });

  it("InboxPage: the pane pair is capped at the content width, inside the content padding", () => {
    const css = readFileSync(resolve(import.meta.dirname, "../src/styles/templates.css"), "utf8");
    expect(css).toMatch(
      /\.cb-inbox-frame \{[^}]*padding: 0 var\(--cb-content-pad\);[^}]*scrollbar-gutter: stable;/,
    );
    expect(css).toMatch(
      /\.cb-inbox-content \{[^}]*max-width: var\(--cb-layout-content\);[^}]*margin: 0 auto;/,
    );
  });

  it("the template head has one padding rule: the content padding, no page gutter", () => {
    const css = readFileSync(resolve(import.meta.dirname, "../src/styles/shell.css"), "utf8");
    const head = /\.cb-template-head \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(head).toContain(
      "padding: var(--cb-space-5) var(--cb-content-pad) var(--cb-layout-head-content);",
    );
    expect(head).toContain("scrollbar-gutter: stable;");
    expect(css).not.toContain('.cb-template-head[data-width="content"]');
  });

  it("TracePage: an info grid in the detail panel is one label/value pair per row", () => {
    // The real stylesheets: the conversation's argument grid must not lay KeyValue out in pairs
    const styles = ["display.css", "conversation.css"].map((f) => {
      const el = document.createElement("style");
      el.textContent = readFileSync(resolve(import.meta.dirname, `../src/styles/${f}`), "utf8");
      document.head.append(el);
      return el;
    });
    try {
      zh(
        <TracePage
          header={header}
          waterfall={<div>w</div>}
          detail={
            <KeyValue
              keyWidth="16ch"
              rows={[
                { k: "版本", v: "v3" },
                { k: "发起人", v: "Grant" },
                { k: "开始", v: "10:00" },
                { k: "结束", v: "10:01" },
              ]}
            />
          }
        />,
      );
      const dl = document.querySelector(".cb-trace-detail dl.cb-kv") as HTMLElement;
      expect(getComputedStyle(dl).display).toBe("flex");
      expect(getComputedStyle(dl).flexDirection).toBe("column");
      const rows = [...dl.children];
      expect(rows).toHaveLength(4);
      for (const r of rows) {
        expect([...r.children].map((c) => c.tagName)).toEqual(["DT", "DD"]);
      }
    } finally {
      for (const el of styles) el.remove();
    }
    const css = readFileSync(resolve(import.meta.dirname, "../src/styles/templates.css"), "utf8");
    // the right panel never scrolls sideways
    expect(css).toMatch(/\.cb-trace-detail \{[^}]*overflow: hidden auto;/);
  });

  it("SettingsPage on phones: the scrolling sub-nav draws its focus ring inside the item", () => {
    const css = readFileSync(resolve(import.meta.dirname, "../src/styles/templates.css"), "utf8");
    const phone = css.slice(
      css.indexOf("@media not all and (min-width: 600px) {\n  .cb-settings-nav {") + 1,
    );
    expect(phone).toMatch(/^[^@]*\.cb-settings-nav-item:focus-visible \{\s*outline-offset: -2px;/);
  });

  it("TracePage: the detail follows the waterfall in one column, a right panel from 1280", () => {
    zh(<TracePage header={header} waterfall={<div>w</div>} detail={<div>d</div>} />);
    const waterfall = document.querySelector(".cb-trace-waterfall") as HTMLElement;
    const detail = document.querySelector(".cb-trace-detail") as HTMLElement;
    expect(waterfall.parentElement).toBe(detail.parentElement);
    expect(waterfall.nextElementSibling).toBe(detail);
    const css = readFileSync(resolve(import.meta.dirname, "../src/styles/templates.css"), "utf8");
    const trace = /\.cb-trace \{([^}]*)\}/.exec(css)?.[1] ?? "";
    // no stretched waterfall pinning the detail to the bottom (the dead gap)
    expect(trace).not.toContain("min-height: 100%");
    expect(css).toMatch(
      /@media \(min-width: 1280px\) \{[^@]*\.cb-trace \{[^}]*grid-template-columns: minmax\(0, 1fr\) 400px;/,
    );
  });

  it("ListPage 无 rail 时为 single", () => {
    zh(<ListPage header={header}>x</ListPage>);
    expect(document.querySelector('.cb-body[data-layout="single"]')).toBeTruthy();
  });

  it("returns focus to the settings control when its focused action row disappears", async () => {
    const view = (dirty: boolean) => (
      <DesignProvider locale="en">
        <SettingsPage
          header={header}
          nav={[]}
          activeNav="profile"
          {...(dirty
            ? {
                actionRow: {
                  cancel: { label: "Cancel", onSelect: () => {} },
                  primary: { label: "Save", onSelect: () => {} },
                },
              }
            : {})}
        >
          <input aria-label="Name" />
          <input aria-label="Other" />
        </SettingsPage>
      </DesignProvider>
    );
    const { rerender } = render(view(true));
    const name = screen.getByLabelText("Name");
    name.focus();
    screen.getByRole("button", { name: "Cancel" }).focus();
    rerender(view(false));
    expect(document.activeElement).toBe(name);
    rerender(view(true));
    screen.getByRole("button", { name: "Save" }).focus();
    const other = screen.getByLabelText("Other");
    other.focus();
    rerender(view(false));
    expect(document.activeElement).toBe(other);
    rerender(view(true));
    const save = screen.getByRole("button", { name: "Save" });
    save.focus();
    save.blur();
    await Promise.resolve();
    rerender(view(false));
    expect(document.activeElement).toBe(document.body);

    rerender(view(true));
    name.focus();
    const pending = screen.getByRole("button", { name: "Save" });
    pending.focus();
    pending.setAttribute("disabled", "");
    pending.blur();
    await Promise.resolve();
    rerender(view(false));
    expect(document.activeElement).toBe(name);
  });

  it("keeps Save available for a keyboard retry unless focus moved during the request", async () => {
    const view = (loading: boolean) => (
      <DesignProvider locale="en">
        <SettingsPage
          header={header}
          nav={[]}
          activeNav="profile"
          actionRow={{ primary: { label: "Save", loading, onSelect: () => {} } }}
        >
          <input aria-label="Name" />
        </SettingsPage>
      </DesignProvider>
    );
    const { rerender } = render(view(false));
    const save = screen.getByRole("button", { name: "Save" });
    const field = screen.getByLabelText("Name");
    const submit = async () => {
      field.focus();
      save.focus();
      rerender(view(true));
      // jsdom ignores blur() on disabled buttons. Simulate the browser's loss of focus.
      save.removeAttribute("disabled");
      save.addEventListener("blur", () => save.setAttribute("disabled", ""), { once: true });
      save.blur();
      await Promise.resolve();
      expect(save.hasAttribute("disabled")).toBe(true);
      expect(document.activeElement).toBe(document.body);
    };
    await submit();
    rerender(view(false));
    expect(document.activeElement).toBe(save);
    await submit();
    field.focus();
    rerender(view(false));
    expect(document.activeElement).toBe(field);
    await submit();
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    rerender(view(false));
    expect(document.activeElement).toBe(document.body);
  });

  it("SettingsPage 当前导航项 aria-current", () => {
    zh(
      <SettingsPage
        header={header}
        nav={[
          {
            group: "g",
            items: [
              { id: "org", label: "组织", href: "/org" },
              { id: "sec", label: "安全", href: "/sec" },
            ],
          },
        ]}
        activeNav="sec"
      >
        x
      </SettingsPage>,
    );
    expect(screen.getByRole("link", { name: "安全" }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("link", { name: "组织" }).getAttribute("aria-current")).toBeNull();
  });

  it("SettingsPage: an item that cannot open yet is a disabled link with its reason, no href", () => {
    zh(
      <SettingsPage
        header={header}
        nav={[
          {
            group: "g",
            items: [
              { id: "org", label: "组织", href: "/org" },
              { id: "auto", label: "自动化", href: "/auto", disabled: "先新建一个智能体" },
            ],
          },
        ]}
        activeNav="org"
      >
        x
      </SettingsPage>,
    );
    const item = screen.getByRole("link", { name: "自动化，先新建一个智能体" });
    expect(item.getAttribute("aria-disabled")).toBe("true");
    expect(item.hasAttribute("href")).toBe(false);
    expect(item.querySelector('[data-part="settings-nav-reason"]')?.textContent).toBe(
      "先新建一个智能体",
    );
  });

  it("OnboardingPage marks done and to-do steps; a to-do step shows only its action", () => {
    zh(
      <OnboardingPage
        header={header}
        steps={[
          { label: "接入模型", description: "d1", done: true },
          {
            label: "新建 agent",
            description: "d2",
            done: false,
            action: <button type="button">开始</button>,
          },
        ]}
      />,
    );
    const items = document.querySelectorAll("[data-step]");
    expect(Array.from(items).map((i) => i.getAttribute("data-state"))).toEqual(["done", "todo"]);
    expect(screen.getByRole("button", { name: "开始" })).toBeTruthy();
    expect(screen.getByText("已完成")).toBeTruthy();
    expect(screen.queryByText("待办")).toBeNull();
  });

  it("StatusPage 渲染标题、说明、操作与 kind", () => {
    zh(
      <StatusPage
        header={header}
        kind="maintenance"
        title="维护中"
        description="稍后再试"
        action={<button type="button">刷新</button>}
      />,
    );
    expect(root("StatusPage")?.getAttribute("data-kind")).toBe("maintenance");
    expect(screen.getByRole("heading", { level: 2, name: "维护中" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "刷新" })).toBeTruthy();
  });
});

describe("PAGE_TEMPLATES", () => {
  // 15 templates; ConversationPage replaced PlaygroundPage when the conversation page moved over;
  // SetupPage is the guided setup layout (acceptance round 2, D); SharedFilePage is a shared
  // file's public page (file sharing design §6); LibraryPage is the Files page (file library §6).
  it("has 15 entries, each an exported component", () => {
    expect(PAGE_TEMPLATES.length).toBe(15);
    for (const n of PAGE_TEMPLATES) {
      expect(typeof (design as Record<string, unknown>)[n]).toBe("function");
    }
  });
});

describe("ConversationPage 跟随最新消息", () => {
  /** jsdom 不做布局：用内容行数模拟 scrollHeight（每行 40px），视口高 100px。 */
  function mockLayout() {
    const tops = new WeakMap<Element, number>();
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) {
      return this.querySelectorAll("p").length * 40;
    });
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(100);
    vi.spyOn(Element.prototype, "scrollTop", "get").mockImplementation(function (this: Element) {
      return tops.get(this) ?? 0;
    });
    vi.spyOn(Element.prototype, "scrollTop", "set").mockImplementation(function (
      this: Element,
      v: number,
    ) {
      tops.set(this, Math.max(0, Math.min(v, this.scrollHeight - this.clientHeight)));
    });
  }
  const page = (n: number) => (
    <DesignProvider locale="zh">
      <ConversationPage
        titleBar={{
          title: "t",
          untitled: "u",
          menu: [],
          properties: { pressed: false, onToggle: () => {} },
          panels: [],
        }}
        thread={Array.from({ length: n }, (_, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: 静态用例
          <p key={i}>消息 {i}</p>
        ))}
        composer={<div>c</div>}
        right="none"
        onCloseRight={() => {}}
      />
    </DesignProvider>
  );
  const thread = () => document.querySelector(".cb-conv-scroll") as HTMLElement;
  const scrollTo = (el: HTMLElement, top: number) => {
    el.scrollTop = top;
    el.dispatchEvent(new Event("scroll"));
  };

  it("挂载时滚到底部，内容增长时继续跟随", async () => {
    mockLayout();
    const r = render(page(10));
    expect(thread().scrollTop).toBe(300);
    r.rerender(page(12));
    await vi.waitFor(() => expect(thread().scrollTop).toBe(380));
  });

  it("在底部 48px 以内仍跟随；上翻后停止跟随，回到底部恢复", async () => {
    mockLayout();
    const r = render(page(10));
    const el = thread();
    scrollTo(el, 260); // 距底 40px：仍算在底部
    r.rerender(page(11));
    await vi.waitFor(() => expect(el.scrollTop).toBe(340));

    scrollTo(el, 100); // 上翻
    r.rerender(page(13));
    await new Promise((res) => setTimeout(res, 0));
    expect(el.scrollTop).toBe(100);

    scrollTo(el, 420); // 回到底部
    r.rerender(page(14));
    await vi.waitFor(() => expect(el.scrollTop).toBe(460));
  });
});

describe("SettingsPage column (blind round 2)", () => {
  const settings = () =>
    zh(
      <SettingsPage
        header={{ path: [], title: "组织设置" }}
        nav={[
          {
            group: "g",
            items: [
              { id: "org", label: "组织", href: "/org" },
              { id: "members", label: "成员", href: "/members" },
            ],
          },
        ]}
        activeNav="org"
      >
        <p>内容</p>
      </SettingsPage>,
    );

  it("the header spans the content width above the sub-nav and the content", () => {
    settings();
    const title = screen.getByRole("heading", { name: "组织设置" });
    const nav = screen.getByRole("navigation", { name: "设置导航" });
    const content = document.querySelector('[data-part="content"]') as HTMLElement;
    expect(content.contains(nav)).toBe(true);
    expect(content.contains(title)).toBe(false);
    expect(title.compareDocumentPosition(nav) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(title.closest(".cb-template-head-frame")?.getAttribute("data-width")).toBe("content");
  });

  it("the head's description sits at the top of the content column, so the sub-nav never moves", () => {
    zh(
      <SettingsPage
        header={{ path: [], title: "服务令牌", description: "给脚本用的令牌。" }}
        nav={[{ group: "g", items: [{ id: "tokens", label: "服务令牌", href: "/t" }] }]}
        activeNav="tokens"
      >
        <p>内容</p>
      </SettingsPage>,
    );
    const description = screen.getByText("给脚本用的令牌。");
    expect(description.closest(".cb-template-head")).toBeNull();
    const column = description.closest(".cb-settings-content") as HTMLElement;
    expect(column).not.toBeNull();
    expect(column.firstElementChild).toBe(description);
    expect(document.querySelector('[data-part="page-header-description"]')).toBeNull();
  });

  it("the sub-nav has a name and no collapse button", () => {
    settings();
    expect(screen.queryByRole("button", { name: "收起侧栏" })).toBeNull();
    const nav = screen.getByRole("navigation", { name: "设置导航" });
    expect(nav.querySelector('[aria-current="page"]')?.textContent).toBe("组织");
  });

  it("a sub-nav switch replaces the history entry: the sibling views add no back step", () => {
    const seen: { href: string; replace: boolean | undefined }[] = [];
    const link: design.LinkComponent = ({ href, children, replace, ...rest }) => {
      seen.push({ href, replace });
      return (
        <a href={href} {...rest}>
          {children}
        </a>
      );
    };
    render(
      <DesignProvider locale="zh" link={link}>
        <SettingsPage
          header={{ path: [], title: "个人资料" }}
          nav={[
            {
              group: "g",
              items: [
                { id: "profile", label: "个人资料", href: "/account/profile" },
                { id: "preferences", label: "偏好设置", href: "/account/preferences" },
              ],
            },
          ]}
          activeNav="profile"
        >
          <p>内容</p>
        </SettingsPage>
      </DesignProvider>,
    );
    const items = seen.filter((s) => s.href.startsWith("/account/"));
    expect(items.map((s) => s.href)).toEqual(
      expect.arrayContaining(["/account/profile", "/account/preferences"]),
    );
    expect(items.every((s) => s.replace === true)).toBe(true);
  });
});

describe("SetupPage (the guided setup layout)", () => {
  const org = {
    name: "Acme",
    initial: "A",
    slug: "acme",
    role: "所有者",
    menu: [{ label: "Beta", checked: false, onSelect: vi.fn() }],
  };
  const account = { name: "Grant", menu: [{ label: "退出登录", onSelect: vi.fn() }] };
  const steps: design.SetupStep[] = [
    { id: "model", label: "配置模型", state: "done", href: "/admin/capabilities/models" },
    { id: "agent", label: "创建 agent", state: "todo", href: "/agents/new" },
    {
      id: "channels",
      label: "连接渠道",
      state: "todo",
      href: "/channels/new",
      optional: true,
      icon: "channel",
    },
  ];
  const sidebar = { org, home: { href: "/" }, steps, activeNav: "home", account };

  it("the shell's geometry: the setup sidebar and the content area; no top bar, no status bar", () => {
    zh(
      <SetupPage sidebar={sidebar}>
        <p>清单</p>
      </SetupPage>,
    );
    const root = document.querySelector('[data-template="SetupPage"]') as HTMLElement;
    expect(root.querySelector('[data-part="setup-top-bar"]')).toBeNull();
    const shell = root.querySelector(".cb-shell") as HTMLElement;
    const aside = shell.querySelector('[data-part="sidebar"]') as HTMLElement;
    expect(aside.getAttribute("data-context")).toBe("setup");
    const content = shell.querySelector('[data-part="shell-content"]') as HTMLElement;
    expect(content.querySelector("main")?.textContent).toBe("清单");
    expect(root.querySelector('[data-part="status-bar"]')).toBeNull();
    // the steps are the navigation; no search, no inbox, no conversations
    const nav = screen.getAllByRole("navigation", { name: "主导航" })[0] as HTMLElement;
    expect(nav.textContent).toContain("配置模型");
    expect(screen.queryByRole("button", { name: /搜索/ })).toBeNull();
    expect(screen.queryByRole("region", { name: "会话" })).toBeNull();
  });

  it("the org opens its menu; the account opens its menu", async () => {
    zh(<SetupPage sidebar={sidebar} />);
    const user = userEvent.setup();
    const [orgButton] = screen.getAllByRole("button", { name: "当前组织：Acme，切换组织" });
    if (!orgButton) throw new Error("no org switcher");
    await user.click(orgButton);
    await user.click(await screen.findByRole("menuitemradio", { name: "Beta" }));
    expect(org.menu[0]?.onSelect).toHaveBeenCalledTimes(1);
    const [accountButton] = screen.getAllByRole("button", { name: "账户: Grant" });
    if (!accountButton) throw new Error("no account button");
    await user.click(accountButton);
    await user.click(await screen.findByRole("menuitem", { name: "退出登录" }));
    expect(account.menu[0]?.onSelect).toHaveBeenCalledTimes(1);
  });

  it("⌘K opens nothing (no command palette in the setup frame)", async () => {
    zh(<SetupPage sidebar={sidebar} />);
    await userEvent.keyboard("{Meta>}k{/Meta}");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("the compact floating row pushes the steps as a page of their own; back closes it", async () => {
    window.history.replaceState(null, "", "/setup");
    zh(<SetupPage sidebar={sidebar} />);
    const bar = document.querySelector('[data-part="floating-bar"]') as HTMLElement;
    expect(bar.querySelector('[aria-label^="打开菜单"]')).toBeNull();
    expect(bar.querySelector('[aria-label^="搜索"]')).toBeNull();
    expect(bar.getAttribute("data-lead")).toBe("steps");
    expect(document.querySelector('[data-part="setup-steps"]')).toBeNull();
    await userEvent.click(within(bar).getByRole("button", { name: "步骤" }));
    expect(window.location.hash).toBe("#steps");
    const steps = document.querySelector('[data-part="setup-steps"]') as HTMLElement;
    expect(within(steps).getByRole("link", { name: "开始之前" })).toBeTruthy();
    expect(
      within(steps).getByRole("link", { name: "连接渠道" }).querySelector('[data-icon="channel"]'),
    ).not.toBeNull();
    // the setup home is hidden while the steps page is open, and the shell shows back
    expect(document.querySelector(".cb-setup-body")?.getAttribute("data-steps-open")).toBe("true");
    expect(bar.getAttribute("data-lead")).toBe("back");
    await userEvent.click(within(bar).getByRole("button", { name: "返回" }));
    await vi.waitFor(() => expect(document.querySelector('[data-part="setup-steps"]')).toBeNull());
    expect(window.location.hash).toBe("");
  });
});

describe("PendingState (the neutral loading state)", () => {
  afterEach(() => vi.useRealTimers());

  it("is empty at first and shows a quiet skeleton only after 300 ms", () => {
    vi.useFakeTimers();
    zh(<PendingState frame="app" />);
    const el = screen.getByRole("status");
    expect(el.getAttribute("aria-busy")).toBe("true");
    expect(el.querySelectorAll('[data-part="pending-bar"]')).toHaveLength(0);
    act(() => vi.advanceTimersByTime(299));
    expect(el.querySelectorAll('[data-part="pending-bar"]')).toHaveLength(0);
    act(() => vi.advanceTimersByTime(1));
    expect(el.querySelectorAll('[data-part="pending-bar"]').length).toBeGreaterThan(0);
  });
});

describe("InboxPage list column", () => {
  it("the list is a 320 column beside a detail of at least 360 (ListDetail)", () => {
    render(
      <DesignProvider locale="zh">
        <InboxPage header={{ path: [{ label: "admin" }], title: "收件箱" }} list={<div>l</div>}>
          <div>c</div>
        </InboxPage>
      </DesignProvider>,
    );
    const list = document.querySelector('[data-part="list-detail"]') as HTMLElement;
    expect(list.getAttribute("data-fit")).toBe("680");
    expect(list.style.getPropertyValue("--cb-ld-list")).toBe("320px");
    expect(document.querySelector('[data-part="list-pane"]')?.textContent).toBe("l");
  });
});
