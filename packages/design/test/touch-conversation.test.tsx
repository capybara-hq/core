import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ApprovalBlock,
  type ApprovalBlockProps,
  ComposerBox,
  type ComposerBoxProps,
  DesignProvider,
  MOBILE_SIZE_QUERY,
  type NativeHandlers,
  type PickerProps,
} from "../src/index";
import { css, parseCss } from "./css-rules";

// The conversation on touch (spec §6.16.2, §6.16.6, §6.16.8, §6.16.11; mobile touch plan Task 26):
// the floating composer pill (attach, input, send; no voice button), the settings chip and sheet,
// the user bubble at the end edge, the approval card's two 48 px buttons. These rules sit only
// under MOBILE_SIZE_QUERY (compact or touch, maintainer decision 2026-11-22); the same components
// outside it keep their order and look.

const realMatchMedia = window.matchMedia;
afterEach(() => {
  cleanup();
  window.matchMedia = realMatchMedia;
});

/** A touch device: the primary pointer is coarse. */
function touchDevice() {
  window.matchMedia = ((q: string) => ({
    matches: q === "(pointer: coarse)",
    media: q,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
}

const rules = [...parseCss(css("conversation.css")), ...parseCss(css("conversation-page.css"))];
const toolbarQuery = `(max-width: 599px), ${MOBILE_SIZE_QUERY}`;
/** The declarations of `selector` under the touch query, merged in source order. */
function touch(selector: string): Record<string, string> {
  const hits = rules.filter(
    (r) =>
      (r.at === MOBILE_SIZE_QUERY || r.at === toolbarQuery) &&
      r.selector
        .split(",")
        .map((s) => s.trim())
        .includes(selector),
  );
  if (hits.length === 0) throw new Error(`no touch rule for ${selector}`);
  return Object.assign({}, ...hits.map((r) => r.decls));
}

describe("touch rules (stylesheets)", () => {
  it("keeps the focus ring on the field with the same draft and toolbar on touch", () => {
    expect(touch(".cb-composer-field")["grid-template-columns"]).toBe(
      "auto minmax(0, 1fr) auto auto auto",
    );
    expect(touch(".cb-composer-input")["font-size"]).toBe("16px");
    const caps = rules
      .filter((r) => r.at === MOBILE_SIZE_QUERY && r.selector.includes(".cb-composer-input"))
      .map((r) => r.decls["max-height"])
      .filter(Boolean);
    expect(caps).toEqual(["min(20dvh, 140px)", "round(down, min(20dvh, 140px), 1lh)"]);
    expect(rules.filter((r) => r.selector.includes(".cb-composer::before"))).toEqual([]);
    expect(
      rules.filter(
        (r) =>
          (r.at === MOBILE_SIZE_QUERY || r.at === toolbarQuery) &&
          r.selector === ".cb-composer-box",
      ),
    ).toEqual([]);
  });

  it("keeps attach, mode, send and stop on one touch size", () => {
    for (const button of [
      ".cb-composer-box > .cb-composer-attach.cb-btn",
      ".cb-composer-mode .cb-mode-button.cb-btn",
      ".cb-composer-box > .cb-send.cb-btn",
      ".cb-composer-box > .cb-stop.cb-btn",
    ]) {
      expect(touch(button)).toMatchObject({ width: "34px", height: "34px", "min-height": "34px" });
    }
  });

  it("reserves independent cells for model, usage and mode", () => {
    expect(touch(".cb-composer-bar > .cb-composer-options.cb-btn")["grid-column"]).toBe("2");
    expect(touch(".cb-composer-bar > .cb-context-meter")["grid-column"]).toBe("3");
    expect(touch(".cb-composer-mode .cb-mode-button.cb-btn")["grid-column"]).toBe("4");
  });

  it("the approval buttons are primary high", () => {
    expect(touch(".cb-hcard-actions > .cb-btn")["min-height"]).toBe("var(--cb-touch-primary)");
  });

  it("the user bubble sits at the end edge", () => {
    expect(touch(".cb-user-msg > .cb-bubble")["margin-inline-start"]).toBe("auto");
  });

  it("the thread clears the floating composer, which floats above the insets", () => {
    const composer = touch(".cb-conv-composer");
    expect(composer.position).toBe("absolute");
    expect(composer["padding-bottom"]).toContain("--cb-inset-bottom");
    const scroll = touch('.cb-conv-scroll:not([data-center="true"])');
    expect(scroll["--cb-thread-cover"]).toContain("--cb-touch-composer");
    expect(scroll["padding-bottom"]).toBe("calc(var(--cb-thread-cover) + var(--cb-space-3))");
    // the page lifts its column by the keyboard's height, once
    const page = rules.find((r) => r.at === null && r.selector === ".cb-conv-page");
    expect(page?.decls["padding-bottom"]).toContain("--cb-keyboard-inset");
    expect(touch('.cb-shell[data-keyboard="open"] .cb-conv-composer')["padding-bottom"]).toBe(
      "var(--cb-space-3)",
    );
  });

  it("keeps scrolled messages and their hit targets above the floating controls", () => {
    const rule = touch('.cb-conv-scroll:not([data-center="true"])');
    expect(rule["clip-path"]).toBe("inset(0 0 var(--cb-thread-cover))");
    expect(rule["scroll-padding-bottom"]).toBe("var(--cb-thread-cover)");
    expect(rule["--cb-thread-fade"]).toContain("transparent calc(100% - var(--cb-thread-cover))");
    expect(rule["--cb-thread-fade"]).toContain("var(--cb-space-3)");
  });

  it("the new conversation's scroll keeps no floating composer reserve (its composer is in it)", () => {
    // The new conversation draws its composer inside its scroll (sticky at the bottom on compact),
    // never as the floating composer, and measures no `--cb-composer-h`: a reserve for the floating
    // composer there leaves an empty band (~128 px) under the composer.
    for (const r of rules) {
      if (r.at !== MOBILE_SIZE_QUERY) continue;
      for (const sel of r.selector.split(",").map((s) => s.trim())) {
        if (!sel.startsWith(".cb-conv-scroll") || sel.includes(':not([data-center="true"])')) {
          continue;
        }
        expect(r.decls["padding-bottom"] ?? "", sel).not.toContain("--cb-touch-composer");
        expect(r.decls["padding-bottom"] ?? "", sel).not.toContain("--cb-composer-h");
        expect(r.decls["--cb-thread-cover"], sel).toBeUndefined();
      }
    }
  });

  it("keeps all short command whitespace visible and bounds only expanded code", () => {
    const pre = rules.find((r) => r.selector === ".cb-hcard-command .cb-code-pre");
    expect(pre?.decls["white-space"]).toBe("break-spaces");
    expect(pre?.decls["overflow-wrap"]).toBe("anywhere");
    expect(pre?.decls["max-height"]).toBeUndefined();
    expect(
      rules.find((r) => r.selector === ".cb-hcard-command[data-expanded] .cb-code-pre")?.decls[
        "overflow"
      ],
    ).toBe("auto");
  });

  it("the command is set in the code font", () => {
    const code = rules.find((r) => r.at === null && r.selector === ".cb-hcard-command");
    expect(code?.decls["font-family"]).toBe("var(--cb-font-code)");
  });
});

const noop = () => {};
const picker = (label: string, value: string, items: string[], onPick = noop): PickerProps => ({
  label,
  value,
  groups: [{ items: items.map((l) => ({ id: l, label: l, checked: l === value })) }],
  onPick,
});
const box = (over: Partial<ComposerBoxProps> = {}) => (
  <ComposerBox
    segments={[]}
    onSubmit={() => {}}
    onChange={noop}
    placeholder="p"
    onAttach={noop}
    pickers={{
      model: picker("模型", "DeepSeek", ["DeepSeek"]),
      effort: picker("思考程度", "中", ["低", "中", "高"]),
      device: picker("设备", "个人设备", ["个人设备"]),
    }}
    send={{ mode: "send", onClick: noop }}
    {...over}
  />
);
const wrap = (ui: React.ReactElement, native?: NativeHandlers) =>
  render(
    <DesignProvider locale="zh" {...(native ? { native } : {})}>
      {ui}
    </DesignProvider>,
  );

describe("the shared composer box", () => {
  it("holds attach, the input and send; stop while running; no voice button", () => {
    touchDevice();
    wrap(box());
    const content = document.querySelector('[data-cap-part~="composer.box"]') as HTMLElement;
    expect(within(content).getByRole("button", { name: "添加附件" })).toBeTruthy();
    expect(content.querySelector(".cb-send")).not.toBeNull();
    expect(content.querySelectorAll('[contenteditable][data-part="composer-input"]')).toHaveLength(
      1,
    );
    const labels = [...content.querySelectorAll("button")].map(
      (b) => b.getAttribute("aria-label") ?? "",
    );
    expect(labels.filter((l) => /voice|dictat|speech|语音|麦克风|听写/i.test(l))).toEqual([]);
    expect(labels[0]).toBe("添加附件");
    expect(labels.at(-1)).toBe("发送");
    expect(content.querySelector('[data-part="composer-bar"]')).not.toBeNull();
    cleanup();
    wrap(box({ send: { mode: "stop", onClick: noop } }));
    expect(document.querySelector(".cb-stop")).not.toBeNull();
    expect(document.querySelector(".cb-send")).toBeNull();
  });

  it("has no voice prop", () => {
    const source = readFileSync(
      resolve(import.meta.dirname, "../src/conversation/composer.tsx"),
      "utf8",
    );
    expect(source).not.toMatch(/voice/i);
  });
});

describe("outside touch the composer and thread keep their base rules", () => {
  const base = (sel: string) => rules.find((r) => r.at === null && r.selector === sel)?.decls;
  it("the field is still the box, with its border, radius and shadow", () => {
    expect(base(".cb-composer-field")).toMatchObject({
      display: "grid",
      border: "1px solid var(--cb-line)",
      "border-radius": "var(--cb-space-3)",
      "box-shadow": "var(--cb-shadow-dialog-near)",
    });
    expect(base(".cb-composer-bar")).toMatchObject({ display: "flex" });
    // the text box draws nothing of its own outside the mobile form
    expect(base(".cb-composer-box")).toMatchObject({ display: "contents" });
    expect(
      rules.some(
        (r) =>
          r.at === null && r.selector === ".cb-conv-composer" && r.decls.position === "relative",
      ),
    ).toBe(true);
    expect(base(".cb-hcard-actions")?.["flex-wrap"]).toBe("wrap");
  });
  it("outside the touch block the grid keeps one line of ＋ · control row · send under the text", () => {
    const rows = rules
      .filter(
        (r) =>
          r.at !== MOBILE_SIZE_QUERY &&
          r.at !== toolbarQuery &&
          r.selector.startsWith(".cb-composer") &&
          r.decls["grid-row"],
      )
      .map((r) => [r.selector, r.decls["grid-row"], r.decls["grid-column"]]);
    // the field's rows: 1 to 3 the token warning and the attachments, 4 the text (the top strip
    // is the tray above the field, outside its grid)
    expect(rows).toEqual([
      [".cb-composer-box > .cb-composer-editor", "4", "1 / -1"],
      [".cb-composer-box > .cb-composer-attach", "5", "1"],
      [".cb-composer-bar", "5", "2"],
      [".cb-composer-box > .cb-send, .cb-composer-box > .cb-stop", "5", "3"],
    ]);
  });
  it("the DOM order is the text, ＋, the control row, then send (one order for both forms)", () => {
    wrap(box());
    const frame = document.querySelector('[data-part="composer"]') as HTMLElement;
    expect(
      [...frame.querySelectorAll('[data-part="composer-input"], button')].map((el) =>
        el.matches("[contenteditable]") ? "TEXT" : (el.getAttribute("aria-label") ?? el.tagName),
      ),
    ).toEqual([
      "TEXT",
      "添加附件",
      "设备: 个人设备",
      "模型: DeepSeek 中",
      "会话选项: DeepSeek · 中 · 个人设备",
      "发送",
    ]);
  });
});

describe("the tool group on touch", () => {
  it("the summary line is hit high, full width, one line", () => {
    expect(touch(".cb-tool-group > .cb-tool-line")["min-height"]).toBe("var(--cb-touch-hit)");
    expect(touch(".cb-tool-group > .cb-tool-line")).toMatchObject({ width: "100%" });
    expect(touch(".cb-tool-group > .cb-tool-line > .cb-tool-label")).toMatchObject({
      flex: "1 1 auto",
    });
  });
});

describe("the settings chip and sheet", () => {
  it("opens the sheet, shows the note, and picking 高 calls onChange once and plays selection", async () => {
    touchDevice();
    const onPick = vi.fn();
    const haptics = vi.fn();
    wrap(
      box({
        pickers: {
          model: picker("模型", "DeepSeek", ["DeepSeek"]),
          effort: picker("思考程度", "中", ["低", "中", "高"], onPick),
          device: picker("设备", "个人设备", ["个人设备"]),
        },
      }),
      { haptics },
    );
    await userEvent.click(document.querySelector('[data-part="composer-options"]') as HTMLElement);
    const sheet = screen.getByRole("dialog");
    expect(within(sheet).getByText("设置只对这次会话生效。")).toBeTruthy();
    await userEvent.click(within(sheet).getByRole("radio", { name: "高" }));
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick).toHaveBeenCalledWith("高");
    expect(haptics).toHaveBeenCalledWith("selection");
    expect(haptics).toHaveBeenCalledTimes(1);
    // a segmented control, not a list of rows
    expect(sheet.querySelector('[data-part="segmented"]')).not.toBeNull();
  });

  it("the same effort track works with a mouse without a touch note", async () => {
    wrap(box());
    await userEvent.click(document.querySelector('[data-part="composer-options"]') as HTMLElement);
    const sheet = screen.getByRole("dialog");
    expect(sheet.querySelector('[data-part="segmented"]')).not.toBeNull();
    expect(within(sheet).queryByText("设置只对这次会话生效。")).toBeNull();
  });
});

describe("the approval card on touch", () => {
  const approval: ApprovalBlockProps = {
    tool: "Acme",
    toolKey: "mcp__acme__send",
    input: { text: "x" },
    scopes: ["once"],
    state: { kind: "pending" },
    onApprove: noop,
    onDeny: noop,
  };
  const names = () =>
    [...document.querySelectorAll(".cb-hcard-actions button")].map((b) => b.textContent);

  it("renders 拒绝 before 批准, 批准 primary", () => {
    touchDevice();
    wrap(<ApprovalBlock {...approval} />);
    expect(names()).toEqual(["拒绝", "批准"]);
    expect(document.querySelector(".cb-hcard-actions")?.hasAttribute("data-stack")).toBe(false);
    const approve = screen.getByRole("button", { name: "批准" });
    expect(approve.getAttribute("data-variant")).toBe("primary");
  });

  it("lays out four tool decisions in two or four columns in mobile action order", () => {
    touchDevice();
    wrap(<ApprovalBlock {...approval} scopes={["once", "session", "always"]} />);
    expect(names()).toEqual(["拒绝", "本会话内都批准", "总是批准", "批准"]);
    expect(screen.getByRole("button", { name: "批准" }).getAttribute("data-variant")).toBe(
      "primary",
    );
    const grid = '.cb-hcard-actions[data-scope-grid="true"]';
    expect(document.querySelector(grid)?.getAttribute("data-stack")).toBe("true");
    expect(touch(".cb-hcard-actions > .cb-btn")).toMatchObject({ flex: "1 1 0", "min-width": "0" });
    expect(touch(`.cb-hcard:has(> ${grid})`).container).toBe("tool-approval / inline-size");
    expect(touch(grid)).toMatchObject({
      display: "grid",
      "grid-template-columns": "repeat(2, minmax(0, 1fr))",
      "row-gap": "var(--cb-space-1)",
    });
    expect(
      rules.find((r) => r.at === "tool-approval (min-width: 556px)" && r.selector === grid)?.decls[
        "grid-template-columns"
      ],
    ).toBe("repeat(4, minmax(0, 1fr))");
    expect(touch(`${grid} > .cb-hcard-note`)).toMatchObject({
      "grid-column": "1 / -1",
      "margin-left": "0",
    });
    expect(touch(`${grid} > .cb-btn`)).toMatchObject({
      "min-height": "calc(var(--cb-touch-primary) - 2 * var(--cb-space-2))",
      "margin-block": "var(--cb-space-2)",
    });
    expect(touch(`${grid} > .cb-btn::before`).inset).toBe("-9px 0");
  });

  it("keeps three decisions and four caller-defined choices stacked", () => {
    touchDevice();
    wrap(<ApprovalBlock {...approval} scopes={["once", "session"]} />);
    const actions = ["a", "b", "c", "d"].map((id) => ({
      id,
      label: id,
      kind: "other" as const,
      onSelect: noop,
    }));
    wrap(<ApprovalBlock {...approval} actions={actions} />);
    expect(document.querySelectorAll('.cb-hcard-actions[data-stack="true"]')).toHaveLength(2);
    expect(document.querySelector("[data-scope-grid]")).toBeNull();
  });

  it("keeps 批准 first outside touch", () => {
    wrap(<ApprovalBlock {...approval} />);
    expect(names()).toEqual(["批准", "拒绝…"]);
  });

  it("the command card sets its command in a font-code element", () => {
    touchDevice();
    wrap(
      <ApprovalBlock
        {...approval}
        command={{ kind: "command", command: "ls -la", reason: "list" }}
      />,
    );
    const el = document.querySelector(".cb-hcard-command") as HTMLElement;
    expect(el.textContent).toContain("ls -la");
  });
});
