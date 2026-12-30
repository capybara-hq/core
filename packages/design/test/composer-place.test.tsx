import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ComposerBox,
  type ComposerBoxProps,
  type ComposerPlace,
  ComposerPlaceChip,
  DesignProvider,
  MOBILE_SIZE_QUERY,
  type ModeMenuProps,
  type PickerProps,
} from "../src/index";
import { describeNestedBox, findNestedBoxes } from "../src/reference/index";
import { parseCss, css as stylesheet } from "./css-rules";
import { matchMediaFor } from "./width";

// The composer's top strip (spec §6.16.2 "Top strip", composer menus spec §6, §7): device then
// project above the text, the control row's place layout, the medium and compact forms.

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const wrap = (ui: React.ReactElement, locale: "zh" | "en" = "zh") =>
  render(<DesignProvider locale={locale}>{ui}</DesignProvider>);

const css = readFileSync(resolve(__dirname, "../src/styles/conversation-page.css"), "utf8");

function devicePicker(over: Partial<PickerProps> = {}): PickerProps {
  return {
    label: "切换设备",
    value: "开发沙盒",
    groups: [
      {
        items: [
          { id: "dev", label: "开发沙盒", checked: true },
          { id: "cloud", label: "云端设备", tag: "未配置", disabled: true },
          { id: "laptop", label: "我的电脑" },
        ],
      },
    ],
    onPick: vi.fn(),
    ...over,
  };
}

function projectPicker(over: Partial<PickerProps> = {}): PickerProps {
  return {
    label: "切换项目",
    value: "billing-reconciliation-service",
    groups: [
      {
        items: [
          { id: "free", label: "自由模式" },
          { id: "core", label: "capybara-core" },
          {
            id: "billing",
            label: "billing-reconciliation-service",
            checked: true,
          },
        ],
      },
    ],
    onPick: vi.fn(),
    ...over,
  };
}

const mode: ModeMenuProps = {
  label: "权限",
  modes: [
    { id: "ask", label: "请求批准", icon: "hand", description: "每个审批都先问你。" },
    {
      id: "approve",
      label: "帮我批准",
      icon: "shield-check",
      description: "审查模型替你批准。",
      checked: true,
    },
  ],
  onPickMode: vi.fn(),
};

function props(over: Partial<ComposerBoxProps> = {}): ComposerBoxProps {
  return {
    segments: [],
    onChange: vi.fn(),
    onSubmit: vi.fn(),
    placeholder: "输入消息",
    onAttach: vi.fn(),
    pickers: {
      device: devicePicker({ label: "旧设备选择" }),
      permission: {
        label: "权限",
        value: "帮我批准",
        groups: [{ items: [{ id: "approve", label: "帮我批准", checked: true }] }],
        onPick: vi.fn(),
      },
      model: {
        label: "切换模型",
        value: "opus 5.5",
        groups: [{ items: [{ id: "opus", label: "opus 5.5", checked: true }] }],
        onPick: vi.fn(),
      },
      effort: {
        label: "思考程度",
        value: "高",
        groups: [{ items: [{ id: "high", label: "高", checked: true }] }],
        onPick: vi.fn(),
      },
    },
    mode,
    send: { mode: "send", disabled: true, onClick: vi.fn() },
    place: { device: devicePicker(), project: projectPicker() },
    ...over,
  };
}

const strip = () => document.querySelector('[data-part="composer-place"]') as HTMLElement;
const full = () => document.querySelector('[data-part="composer-place-full"]') as HTMLElement;

describe("the top strip", () => {
  it("draws the device then the project with no separator, above the text", () => {
    wrap(<ComposerBox {...props()} />);
    expect(strip().getAttribute("aria-label")).toBe("运行位置");
    const parts = [...full().children].map((el) => el.getAttribute("aria-label") ?? el.textContent);
    expect(parts).toEqual(["切换设备: 开发沙盒", "切换项目: billing-reconciliation-service"]);
    // the long project's whole name is its tooltip
    const project = within(full()).getByRole("button", { name: /切换项目/ });
    expect(project.getAttribute("title")).toBe("billing-reconciliation-service");
    // the strip comes before the text in the frame
    const frame = document.querySelector('[data-part="composer"]') as HTMLElement;
    expect(frame.getAttribute("data-place")).toBe("true");
    const input = screen.getByRole("textbox");
    expect(strip().compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("opens the device and project menus and calls their onPick", async () => {
    const user = userEvent.setup();
    const place: ComposerPlace = { device: devicePicker(), project: projectPicker() };
    wrap(<ComposerBox {...props({ place })} />);
    await user.click(within(full()).getByRole("button", { name: /切换项目/ }));
    await user.click(screen.getByRole("menuitemradio", { name: "capybara-core" }));
    expect(place.project?.onPick).toHaveBeenCalledWith("core");
    await user.click(within(full()).getByRole("button", { name: /切换设备/ }));
    await user.click(screen.getByRole("menuitemradio", { name: "我的电脑" }));
    expect(place.device.onPick).toHaveBeenCalledWith("laptop");
  });

  it("draws locked pickers as static text with the value and the hint as the tooltip", () => {
    wrap(
      <ComposerBox
        {...props({
          place: {
            device: devicePicker({ locked: { hint: "发送第一条消息后不能再换设备" } }),
            project: projectPicker({ locked: { hint: "发送第一条消息后不能再换项目" } }),
          },
        })}
      />,
    );
    expect(within(full()).queryAllByRole("button")).toEqual([]);
    const locked = [...full().querySelectorAll('[data-part="picker"][data-locked="true"]')];
    expect(locked.map((el) => el.getAttribute("title"))).toEqual([
      "开发沙盒: 发送第一条消息后不能再换设备",
      "billing-reconciliation-service: 发送第一条消息后不能再换项目",
    ]);
    // the compact chip is static text too: nothing in it can change
    const chip = strip().querySelector('[data-part="composer-place-chip"]') as HTMLElement;
    expect(chip.tagName).toBe("SPAN");
    expect(chip.getAttribute("data-locked")).toBe("true");
  });

  it("draws the device alone when it offers no project", () => {
    wrap(<ComposerBox {...props({ place: { device: devicePicker() } })} />);
    expect(full().textContent).toBe("开发沙盒");
    expect(full().querySelector('[data-part="composer-place-sep"]')).toBeNull();
  });

  it("holds no box inside the composer's box", () => {
    wrap(<ComposerBox {...props()} />);
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
  });
});

describe("the control row with the top strip", () => {
  it("orders model, meter, mode and send", () => {
    wrap(<ComposerBox {...props({ context: { pct: 40, over: false } })} />);
    const bar = document.querySelector('[data-part="composer-bar"]') as HTMLElement;
    // the old control-row device picker is gone: the strip holds the device
    expect(within(bar).queryByRole("button", { name: /旧设备选择/ })).toBeNull();
    const shown = [...bar.querySelectorAll("button")]
      .filter((b) => !b.closest('[data-part="composer-options"]'))
      .filter((b) => b.getAttribute("data-part") !== "composer-options")
      .map((b) => b.getAttribute("aria-label"));
    expect(shown).toEqual(["切换模型: opus 5.5 高", "权限: 帮我批准"]);
    // the frame's line: + first (the text box), then the row, then the meter and send
    const box = document.querySelector('[data-part="composer-box"]') as HTMLElement;
    const attach = within(box).getByRole("button", { name: "添加附件" });
    const meter = screen.getByRole("meter");
    const send = within(box).getByRole("button", { name: "发送" });
    const mode = within(bar).getByRole("button", { name: /^权限/ });
    const model = within(bar).getByRole("button", { name: /^切换模型/ });
    expect(attach.compareDocumentPosition(meter) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(attach.compareDocumentPosition(send) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(model.compareDocumentPosition(meter) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(meter.compareDocumentPosition(mode) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("names the mode in its tooltip, so the icon alone on medium still says it", () => {
    wrap(<ComposerBox {...props()} />);
    const button = screen.getByRole("button", { name: /^权限/ });
    expect(button.getAttribute("title")).toBe("帮我批准: 审查模型替你批准。");
  });

  it("keeps the old row (the device picker, no strip) without place", () => {
    const { place: _place, ...rest } = props();
    wrap(<ComposerBox {...rest} />);
    expect(document.querySelector('[data-part="composer-place"]')).toBeNull();
    const bar = document.querySelector('[data-part="composer-bar"]') as HTMLElement;
    expect(within(bar).getByRole("button", { name: /旧设备选择/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^权限/ }).getAttribute("title")).toBe(
      "帮我批准: 审查模型替你批准。",
    );
  });

  it("hands the settings chip both model and effort", async () => {
    const user = userEvent.setup();
    wrap(<ComposerBox {...props()} />);
    const chip = document.querySelector('[data-part="composer-options"]') as HTMLElement;
    expect(chip.closest('[data-part="composer-bar"]')).not.toBeNull();
    expect(chip.querySelector('[data-part="options-effort"]')).not.toBeNull();
    expect(chip.querySelector('[data-part="options-device"]')).toBeNull();
    await user.click(chip);
    const sheet = screen.getByRole("dialog", { name: "会话选项" });
    const groups = [...sheet.querySelectorAll('[data-part="options-group"]')].map((g) =>
      g.getAttribute("data-group"),
    );
    expect(groups).toEqual(["model", "effort"]);
  });
});

describe("the medium and compact forms", () => {
  it("hides the mode's label on medium windows and in the forced medium form", () => {
    expect(css).toMatch(
      /@media \(min-width: 600px\) and \(not \(min-width: 841px\)\) \{\s*\.cb-composer-mode \.cb-picker-value \{\s*display: none;/,
    );
    wrap(<ComposerBox {...props({ referenceForm: "medium" })} />);
    const frame = document.querySelector('[data-part="composer"]') as HTMLElement;
    expect(frame.getAttribute("data-form")).toBe("medium");
  });

  it("collapses place into one chip only for unusually narrow embedded frames", () => {
    const hidden = parseCss(css).filter(
      (r) => r.selector === ".cb-composer-place-full" && r.decls.display === "none",
    );
    expect(hidden.map((r) => r.at)).toEqual(["composer (max-width: 250px)"]);
  });

  it("opens the place sheet from the chip: the device group, then the project group", async () => {
    const user = userEvent.setup();
    const place: ComposerPlace = { device: devicePicker(), project: projectPicker() };
    wrap(<ComposerBox {...props({ place })} />);
    const chip = within(strip()).getByRole("button", {
      name: "运行位置: 开发沙盒 / billing-reconciliation-service",
    });
    expect(chip.getAttribute("data-part")).toBe("composer-place-chip");
    await user.click(chip);
    const sheet = screen.getByRole("dialog", { name: "运行位置" });
    expect(sheet.getAttribute("data-part")).toBe("composer-place-sheet");
    const headings = [...sheet.querySelectorAll('[data-part="sheet-group-heading"]')].map(
      (h) => h.textContent,
    );
    expect(headings).toEqual(["设备", "项目"]);
    const devices = within(sheet).getByRole("group", { name: "设备" });
    expect(
      (within(devices).getByRole("radio", { name: /云端设备/ }) as HTMLInputElement).disabled,
    ).toBe(true);
    // a device pick keeps the sheet open: the project group follows the new device
    await user.click(within(devices).getByRole("radio", { name: "我的电脑" }));
    expect(place.device.onPick).toHaveBeenCalledWith("laptop");
    expect(screen.getByRole("dialog", { name: "运行位置" })).toBe(sheet);
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
    // a project pick closes it
    const projects = within(sheet).getByRole("group", { name: "项目" });
    await user.click(within(projects).getByRole("radio", { name: "capybara-core" }));
    expect(place.project?.onPick).toHaveBeenCalledWith("core");
    expect(screen.queryByRole("dialog", { name: "运行位置" })).toBeNull();
  });

  it("draws the sheet in place for the reference set, in English too", () => {
    wrap(
      <ComposerPlaceChip device={devicePicker()} project={projectPicker()} referenceSheet={{}} />,
      "en",
    );
    const sheet = screen.getByRole("dialog", { name: "Where it runs" });
    const headings = [...sheet.querySelectorAll('[data-part="sheet-group-heading"]')].map(
      (h) => h.textContent,
    );
    expect(headings).toEqual(["Device", "Project"]);
  });
});

describe("review fixes", () => {
  it("moves through the projects with the arrow keys without picking or closing", async () => {
    const user = userEvent.setup();
    const place: ComposerPlace = { device: devicePicker(), project: projectPicker() };
    wrap(<ComposerBox {...props({ place })} />);
    await user.click(within(strip()).getByRole("button", { name: /^运行位置/ }));
    const sheet = screen.getByRole("dialog", { name: "运行位置" });
    const projects = within(sheet).getByRole("group", { name: "项目" });
    const free = within(projects).getByRole("radio", { name: "自由模式" });
    free.focus();
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(
      within(projects).getByRole("radio", { name: "capybara-core" }),
    );
    expect(place.project?.onPick).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "运行位置" })).toBe(sheet);
    // Enter picks the focused project and closes the sheet
    await user.keyboard("{Enter}");
    expect(place.project?.onPick).toHaveBeenCalledWith("core");
    expect(screen.queryByRole("dialog", { name: "运行位置" })).toBeNull();
  });

  it("draws the chip as static text when the device is locked and the project disabled", () => {
    wrap(
      <ComposerBox
        {...props({
          place: {
            device: devicePicker({ locked: { hint: "发送第一条消息后不能再换设备" } }),
            project: projectPicker({ disabled: true }),
          },
        })}
      />,
    );
    const chip = strip().querySelector('[data-part="composer-place-chip"]') as HTMLElement;
    expect(chip.tagName).toBe("SPAN");
  });

  it("keeps the agent picker off the strip's row in the touch form", () => {
    expect(css).toMatch(/\.cb-composer-bar > \.cb-picker\.cb-btn \{\s*grid-row: 7;/);
    expect(css).toMatch(
      /\.cb-composer-bar > \.cb-composer-options\.cb-btn \{[^}]*max-width: 100%;/,
    );
  });

  it("keeps the effort out of the compact mode menu", async () => {
    vi.stubGlobal("matchMedia", matchMediaFor(390).matchMedia);
    const user = userEvent.setup();
    wrap(<ComposerBox {...props()} />);
    const button = screen.getByRole("button", { name: /^权限/ });
    expect(button.getAttribute("aria-label")).toBe("权限: 帮我批准");
    await user.click(button);
    const menu = screen.getByRole("menu");
    expect(menu.getAttribute("data-compact-sheet")).toBe("true");
    expect(within(menu).queryByRole("group", { name: "思考程度" })).toBeNull();
  });

  it("moves between declared effort segments by keyboard without closing the model menu", async () => {
    const user = userEvent.setup();
    const box = props();
    const onPick = vi.fn();
    box.pickers.effort = {
      label: "思考程度",
      value: "低",
      onPick,
      groups: [
        {
          items: [
            { id: "low", label: "低", checked: true },
            { id: "high", label: "高" },
          ],
        },
      ],
    };
    wrap(<ComposerBox {...box} />);
    const model = screen.getByRole("button", { name: "切换模型: opus 5.5 低" });
    await user.click(model);
    const group = screen.getByRole("group", { name: "思考程度" });
    const choices = within(group).getAllByRole("menuitemradio");
    expect(choices.map((el) => el.textContent)).toEqual(["低", "高"]);
    choices[0]?.focus();
    await user.keyboard("{ArrowRight}{Enter}");
    expect(onPick).toHaveBeenCalledWith("high");
    expect(screen.getByRole("menu")).toBeTruthy();
    await user.keyboard("{Escape}");
    expect(document.activeElement).toBe(model);
  });

  it("keeps the effort in the model menu from 600 up", async () => {
    vi.stubGlobal("matchMedia", matchMediaFor(1000).matchMedia);
    const user = userEvent.setup();
    wrap(<ComposerBox {...props()} />);
    await user.click(screen.getByRole("button", { name: /^切换模型/ }));
    expect(within(screen.getByRole("menu")).getByRole("group", { name: "思考程度" })).toBeTruthy();
  });

  it("joins both locked hints in the static chip's tooltip", () => {
    wrap(
      <ComposerBox
        {...props({
          place: {
            device: devicePicker({ locked: { hint: "不能换设备" } }),
            project: projectPicker({ locked: { hint: "不能换项目" } }),
          },
        })}
      />,
    );
    const chip = strip().querySelector('[data-part="composer-place-chip"]') as HTMLElement;
    expect(chip.getAttribute("title")).toBe(
      "开发沙盒 / billing-reconciliation-service: 不能换设备; 不能换项目",
    );
  });

  it("keeps a locked project's warning reachable on the compact chip", async () => {
    const user = userEvent.setup();
    const onInspect = vi.fn();
    wrap(
      <ComposerBox
        {...props({
          place: {
            device: devicePicker({ locked: { hint: "不能换设备" } }),
            project: projectPicker({
              locked: { hint: "不能换项目", warning: { label: "项目不可用", onInspect } },
            }),
          },
        })}
      />,
    );
    const chip = strip().querySelector('[data-part="composer-place-chip"]') as HTMLElement;
    expect(chip.tagName).toBe("BUTTON");
    expect(within(chip).getByText("项目不可用")).toBeTruthy();
    await user.click(chip);
    expect(onInspect).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("announces the static chip's lock reasons", () => {
    wrap(
      <ComposerBox
        {...props({
          place: {
            device: devicePicker({ locked: { hint: "不能换设备" } }),
            project: projectPicker({ locked: { hint: "不能换项目" } }),
          },
        })}
      />,
    );
    const chip = strip().querySelector('[data-part="composer-place-chip"]') as HTMLElement;
    const hint = chip.querySelector('[data-part="place-hint"]') as HTMLElement;
    expect(hint.className).toBe("cb-sr-only");
    expect(hint.textContent).toBe("不能换设备; 不能换项目");
  });

  it("keeps the effort in the model menu on a touch device at 800", async () => {
    const sized = matchMediaFor(800).matchMedia;
    vi.stubGlobal("matchMedia", (q: string) =>
      q === "(pointer: coarse)" || q === "(any-pointer: coarse)"
        ? { ...sized(q), matches: true }
        : sized(q),
    );
    const user = userEvent.setup();
    wrap(<ComposerBox {...props()} />);
    await user.click(screen.getByRole("button", { name: /^切换模型/ }));
    expect(within(screen.getByRole("menu")).getByRole("group", { name: "思考程度" })).toBeTruthy();
  });

  it("keeps the project heading and its notice while the projects load", async () => {
    const user = userEvent.setup();
    wrap(
      <ComposerBox
        {...props({
          place: {
            device: devicePicker(),
            project: projectPicker({ disabled: true, groups: [], notice: "正在加载项目" }),
          },
        })}
      />,
    );
    await user.click(within(strip()).getByRole("button", { name: /^运行位置/ }));
    const sheet = screen.getByRole("dialog", { name: "运行位置" });
    const project = sheet.querySelector('[data-group="project"]') as HTMLElement;
    expect(project.querySelector('[data-part="sheet-group-heading"]')?.textContent).toBe("项目");
    expect(project.querySelector('[data-part="place-notice"]')?.textContent).toBe("正在加载项目");
  });

  it("draws a disabled sheet option in the disabled color and the disabled send icon faint", () => {
    expect(css).toMatch(
      /\.cb-sheet-option\[data-disabled="true"\] \{\s*color: var\(--cb-disabled\);/,
    );
    expect(css).toMatch(
      /\.cb-send\.cb-btn:disabled \{\s*border-color: transparent;\s*background: var\(--cb-selected\);\s*color: var\(--cb-faint\);/,
    );
  });
});

// The composer frame's even inset and the place tray (spec §6.16.2, maintainer review 2026-11-28):
// the field is the box, padded space.2 on every side; from 600 with a fine pointer the strip is a
// tray above the field, outside its box, which the field overlaps by radius.md; the touch form
// keeps the strip on the chip row above the pill.
describe("the place tray and the even inset", () => {
  const rules = [
    ...parseCss(stylesheet("conversation.css")),
    ...parseCss(stylesheet("composer-editor.css")),
    ...parseCss(stylesheet("conversation-page.css")),
    ...parseCss(stylesheet("composer-menu.css")),
  ];
  /** The declarations of `selector` in the rules sitting under `at` (null: no at-rule), merged. */
  const toolbarQuery = `(max-width: 599px), ${MOBILE_SIZE_QUERY}`;
  const decl = (selector: string, at: string | null = null): Record<string, string> => {
    const hits = rules.filter(
      (r) =>
        r.at === at &&
        r.selector
          .split(",")
          .map((x) => x.trim())
          .includes(selector),
    );
    if (hits.length === 0) throw new Error(`no rule for ${selector} under ${at}`);
    return Object.assign({}, ...hits.map((r) => r.decls));
  };
  it("keeps the enabled model name distinct when reasoning effort is visible", () => {
    const model =
      ".cb-picker.cb-btn:enabled .cb-model-summary:has(> .cb-picker-detail) > .cb-picker-value";
    expect(decl(model).color).toBe("var(--cb-ink)");
  });

  it.each([".cb-composer-editor-placeholder", ".cb-composer-editor-ghost", ".cb-picker-detail"])(
    "uses the readable secondary text token for %s",
    (selector) => {
      expect(decl(selector).color).toBe("var(--cb-muted)");
    },
  );

  const field = () => document.querySelector('[data-part="composer-field"]') as HTMLElement;
  const frame = () => document.querySelector('[data-part="composer"]') as HTMLElement;

  it("draws the strip as a sibling before the field, never inside the box (1000, fine pointer)", () => {
    vi.stubGlobal("matchMedia", matchMediaFor(1000).matchMedia);
    wrap(<ComposerBox {...props()} />);
    expect(strip().parentElement).toBe(frame());
    expect(strip().nextElementSibling).toBe(field());
    expect(field().contains(strip())).toBe(false);
    // the field holds the text, +, send and the control row
    expect(field().contains(screen.getByRole("textbox"))).toBe(true);
    expect(field().querySelector('[data-part="composer-bar"]')).not.toBeNull();
    expect(findNestedBoxes(document.body).map(describeNestedBox)).toEqual([]);
  });

  it("keeps both pickers visible above the same field at 390", () => {
    vi.stubGlobal("matchMedia", matchMediaFor(390).matchMedia);
    wrap(<ComposerBox {...props()} />);
    expect(strip().nextElementSibling).toBe(field());
    expect(full().querySelectorAll("button")).toHaveLength(2);
    expect(decl(".cb-composer-field", toolbarQuery).display).toBeUndefined();
    expect(decl(".cb-composer > .cb-composer-place", MOBILE_SIZE_QUERY)["padding-block"]).toBe(
      "2px",
    );
  });

  it("draws locked pickers in the tray as plain text with no hover and no separator", () => {
    wrap(
      <ComposerBox
        {...props({
          place: {
            device: devicePicker({ locked: { hint: "不能换设备" } }),
            project: projectPicker({ locked: { hint: "不能换项目" } }),
          },
        })}
      />,
    );
    const locked = [...full().children];
    expect(locked.map((el) => [el.tagName, el.getAttribute("data-locked")])).toEqual([
      ["SPAN", "true"],
      ["SPAN", "true"],
    ]);
    expect(full().textContent).toBe("开发沙盒billing-reconciliation-service");
    expect(decl('.cb-picker[data-locked="true"]').color).toBe("var(--cb-muted)");
    // the pill hover is a button's alone (`.cb-btn`): a locked span never gets it
    const hover = rules.filter(
      (r) => r.selector.includes(".cb-composer-place-full") && r.selector.includes(":hover"),
    );
    expect(hover.length).toBeGreaterThan(0);
    for (const r of hover) expect(r.selector).toContain(".cb-picker.cb-btn");
  });

  it("stands the warning line at the top of the field, under the tray", () => {
    // the refusal line, which shares the token warning's place (the warning's own test is
    // composer-token-warning.test.tsx)
    wrap(
      <ComposerBox
        {...props({ refused: { label: "Slack", reason: "不可用", onRemove: vi.fn() } })}
      />,
    );
    const callout = field().querySelector('[data-part="callout"]') as HTMLElement;
    expect(callout.parentElement).toBe(field());
    expect(field().firstElementChild).toBe(callout);
    expect(
      strip().compareDocumentPosition(callout) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("pads the field space.2 on every side and pulls no row into the padding", () => {
    expect(decl(".cb-composer-field")).toMatchObject({
      padding: "var(--cb-space-2)",
      border: "1px solid var(--cb-line)",
      "border-radius": "var(--cb-space-3)",
      background: "var(--cb-field)",
      "box-shadow": "var(--cb-shadow-dialog-near)",
      position: "relative",
    });
    // the frame itself draws nothing: no border, ground, shadow or padding
    const frameDecls = decl(".cb-composer");
    for (const p of ["border", "background", "box-shadow", "padding"]) {
      expect(frameDecls[p], p).toBeUndefined();
    }
    // no negative margin anywhere on the composer's rows (+, the strip, the control row)
    const pulls = rules.filter(
      (r) =>
        r.at === null &&
        /\.cb-composer/.test(r.selector) &&
        Object.entries(r.decls).some(
          ([k, v]) => k.startsWith("margin") && v.includes("-1 * var(--cb-space"),
        ),
    );
    expect(pulls.map((r) => r.selector)).toEqual([]);
    // the focus ring is the field's alone
    expect(decl(".cb-composer-field:has(.cb-composer-input:focus)")["border-color"]).toBe(
      "var(--cb-accent)",
    );
    expect(
      rules.some((r) => r.selector.includes(".cb-composer-place") && r.selector.includes(":focus")),
    ).toBe(false);
  });

  it("aligns the draft, uploads and the token warning at one inset", () => {
    for (const selector of [
      ".cb-composer-box > .cb-composer-editor",
      ".cb-composer-field > .cb-attachment-strip",
      ".cb-composer-field > .cb-callout",
    ]) {
      expect(decl(selector).margin?.startsWith("0 var(--cb-space-1)")).toBe(true);
    }
    expect(decl(".cb-composer-field .cb-strip-chip").padding).toBe("2px var(--cb-space-2)");
  });

  it("wraps the field in the tray and keeps hover feedback within the picker", () => {
    expect(decl('.cb-composer:not([data-frame="bare"])[data-place="true"]')).toMatchObject({
      background: "var(--cb-panel)",
      padding: "0 3px 3px",
    });
    expect(decl(".cb-composer-place-full > .cb-picker.cb-btn")["border-radius"]).toBe(
      "var(--cb-radius-control-default)",
    );
    expect(
      decl(
        '.cb-composer-place-full > .cb-picker.cb-btn:not([data-warning="true"]):hover:not(:disabled)',
      ).background,
    ).toBe("var(--cb-selected)");
    expect(
      decl(
        '.cb-composer-place-full > .cb-picker.cb-btn:not([data-warning="true"])[aria-expanded="true"]',
      ).background,
    ).toBe("var(--cb-selected)");
    // the separator is gone; the project still gives way first
    expect(rules.some((r) => r.selector.includes("composer-place-sep"))).toBe(false);
    expect(decl(".cb-composer-place-full > .cb-picker + .cb-picker")["flex-shrink"]).toBe("3");
  });

  it("draws the tray's pickers dense, with the leading mark aligned to the draft", () => {
    wrap(<ComposerBox {...props()} />);
    for (const b of within(full()).getAllByRole("button")) {
      expect(b.getAttribute("data-density")).toBe("dense");
    }
    for (const tray of [
      '.cb-composer:not([data-frame="bare"]) > .cb-composer-place .cb-picker.cb-btn',
      '.cb-composer:not([data-frame="bare"]) > .cb-composer-place .cb-picker[data-locked="true"]',
    ]) {
      expect(decl(tray).padding).toBe("0 6px");
    }
    // a locked one keeps the same box: control.dense high
    expect(decl('.cb-composer-place-full > .cb-picker[data-locked="true"]')).toMatchObject({
      height: "var(--cb-control-dense)",
      border: "1px solid transparent",
    });
  });

  it("anchors the open menu to the frame's edges, space.2 above the tray", () => {
    expect(decl(".cb-cmm")).toMatchObject({
      left: "0",
      right: "0",
      bottom: "calc(100% + var(--cb-space-2))",
    });
    expect(decl(".cb-composer").position).toBe("relative");
  });

  it("reserves the last touch column for either send or stop", () => {
    for (const control of ["send", "stop"]) {
      expect(decl(`.cb-composer-box > .cb-${control}.cb-btn`, toolbarQuery)["grid-column"]).toBe(
        "5",
      );
    }
  });

  it("draws no tray without the box (frame={false}): no ground, radius or overlap", () => {
    wrap(<ComposerBox {...props({ frame: false })} />);
    expect(frame().getAttribute("data-frame")).toBe("bare");
    expect(strip().parentElement).toBe(frame());
    expect(decl('.cb-composer[data-frame="bare"] > .cb-composer-place')).toMatchObject({
      margin: "0 0 var(--cb-space-1)",
      padding: "0",
    });
    expect(decl('.cb-composer[data-frame="bare"] > .cb-composer-place').background).toBeUndefined();
  });

  it("keeps a locked value with a warning muted, with no hover pill", () => {
    wrap(
      <ComposerBox
        {...props({
          place: {
            device: devicePicker({ locked: { hint: "不能换设备" } }),
            project: projectPicker({
              locked: { hint: "不能换项目", warning: { label: "项目不可用", onInspect: vi.fn() } },
            }),
          },
        })}
      />,
    );
    const warning = within(full()).getByRole("button", { name: /项目不可用/ });
    expect(warning.getAttribute("data-warning")).toBe("true");
    const sel = '.cb-composer-place-full > .cb-picker.cb-btn[data-warning="true"]';
    expect(decl(sel)).toMatchObject({ background: "transparent", color: "var(--cb-muted)" });
    expect(decl(`${sel}:hover:not(:disabled)`)).toMatchObject({
      background: "transparent",
      color: "var(--cb-muted)",
    });
  });

  it("puts the tray and the open menu in the frame, outside the field", () => {
    wrap(
      <ComposerBox
        {...props({
          menu: {
            node: <div className="cb-cmm" data-testid="menu-node" />,
            combobox: { role: "combobox", "aria-expanded": true, "aria-autocomplete": "list" },
            onKeyDown: () => false,
          },
        })}
      />,
    );
    const node = screen.getByTestId("menu-node");
    expect(node.parentElement).toBe(frame());
    expect(field().contains(node)).toBe(false);
    expect(strip().parentElement?.classList.contains("cb-composer")).toBe(true);
    expect(strip().closest(".cb-composer-field")).toBeNull();
    // the menu comes first, then the tray, then the field
    expect([...frame().children].map((c) => c.getAttribute("data-part") ?? c.className)).toEqual([
      "cb-cmm",
      "composer-place",
      "composer-field",
    ]);
    // the UI part `composer` is the field (the box), never the frame around the tray
    expect(field().getAttribute("data-cap-part")).toBe("composer");
    expect(frame().getAttribute("data-cap-part")).toBeNull();
  });
});

it("keeps the complete target choices accessible when toolbar labels collapse", () => {
  const effort = "Maximum extended thinking";
  const review = "Review and approve each individual update before any changes";
  const model = "DeepSeek-V4.1-Flash";
  const value = props();
  wrap(
    <ComposerBox
      {...value}
      pickers={{
        model: { label: "Model", value: model, groups: [], onPick: vi.fn() },
        effort: { label: "Effort", value: effort, groups: [], onPick: vi.fn() },
      }}
      mode={{
        ...mode,
        label: "Mode",
        modes: mode.modes.map((item) => (item.checked ? { ...item, label: review } : item)),
      }}
      usage={{ context: { pct: 40, over: false } }}
      send={{ mode: "stop", onClick: vi.fn() }}
    />,
    "en",
  );
  expect(screen.getByRole("button", { name: `Model: ${model} ${effort}` })).toBeTruthy();
  expect(
    screen.getByRole("button", { name: `Conversation options: ${model} · ${effort}` }),
  ).toBeTruthy();
  expect(screen.getByRole("button", { name: `Mode: ${review}` })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
});
