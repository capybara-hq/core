import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ComposerBox,
  type ComposerBoxProps,
  type ComposerEditorHandle,
  type ComposerSegment,
  type ComposerSelection,
  type ComposerSelectionResult,
  type ComposerSelector,
  type ComposerTokenData,
  DesignProvider,
} from "../src/index";
import { findNestedBoxes } from "../src/reference/index";
import { composerText, focusEnd, select } from "./composer-editor-helpers";

// The composer box on the inline token editor (composer inline tokens spec §1, §2): the skill
// token, the refusal line, ↵, the menu's keys and the editor's handle.

afterEach(cleanup);

const noop = () => {};
const wrap = (ui: React.ReactElement, locale: "zh" | "en" = "en") =>
  render(<DesignProvider locale={locale}>{ui}</DesignProvider>);

const props = (over: Partial<ComposerBoxProps> = {}): ComposerBoxProps => ({
  segments: [],
  onChange: noop,
  onSubmit: noop,
  placeholder: "Message, / for commands",
  onAttach: noop,
  pickers: {
    agent: { label: "Agent", value: "Research", groups: [], onPick: noop },
    model: { label: "Model", value: "opus 5.5", groups: [], onPick: noop },
  },
  send: { mode: "send", disabled: true, onClick: noop },
  ...over,
});

const skill: ComposerTokenData = { kind: "skill", id: "fix-issue", label: "/fix-issue" };
const slack: ComposerTokenData = { kind: "connector", id: "c-slack", label: "Slack" };

/** A page holding the draft in state, as ComposerBar does. */
function Harness({
  initial,
  over = {},
  seen,
}: {
  initial: ComposerSegment[];
  over?: Partial<ComposerBoxProps>;
  seen?(s: ComposerSegment[]): void;
}) {
  const [segments, setSegments] = useState(initial);
  return (
    <ComposerBox
      {...props({
        segments,
        onChange: (s) => {
          setSegments(s);
          seen?.(s);
        },
        ...over,
      })}
    />
  );
}

describe("ComposerBox skill token", () => {
  it("the skill is an inline token leading the draft", () => {
    wrap(<ComposerBox {...props({ segments: [skill, " 42"] })} />);
    const token = screen.getByRole("img", { name: "Skill: /fix-issue" });
    expect(token.getAttribute("data-kind")).toBe("skill");
    expect(composerText().contains(token)).toBe(true);
    expect(composerText().textContent).toContain("42");
    // no chip and no remove button any more
    expect(screen.queryByRole("button", { name: /Remove/ })).toBeNull();
  });

  it("the skill's argument hint is ghost text after a lone skill token", () => {
    wrap(<ComposerBox {...props({ segments: [skill, " "], skillHint: "[issue-number]" })} />);
    const hint = document.querySelector(".cb-composer-editor-hint");
    expect(hint?.textContent).toBe("[issue-number]");
    const ids = (composerText().getAttribute("aria-describedby") ?? "").split(" ");
    expect(ids).toContain(hint?.id);
  });

  it("the hint goes once arguments follow the token", () => {
    wrap(<ComposerBox {...props({ segments: [skill, " 42"], skillHint: "[issue-number]" })} />);
    expect(document.querySelector(".cb-composer-editor-hint")).toBeNull();
  });

  it("an empty draft shows the placeholder", () => {
    wrap(<ComposerBox {...props({ skillHint: "[issue-number]" })} />);
    expect(composerText().getAttribute("aria-placeholder")).toBe("Message, / for commands");
    expect(document.querySelector(".cb-composer-editor-placeholder")?.textContent).toBe(
      "Message, / for commands",
    );
  });

  it("Backspace right after the skill token removes it and keeps the text", async () => {
    const seen = vi.fn();
    wrap(<Harness initial={[skill, "123"]} seen={seen} />);
    focusEnd();
    select(0);
    await act(async () => {
      fireEvent.keyDown(composerText(), { key: "Backspace" });
    });
    expect(seen).toHaveBeenLastCalledWith(["123"]);
    expect(screen.queryByRole("img", { name: "Skill: /fix-issue" })).toBeNull();
  });
});

describe("ComposerBox keys and handle", () => {
  it("shows a disabled spinner on a busy send without blocking Enter for a new draft", async () => {
    const onClick = vi.fn();
    const onSubmit = vi.fn();
    wrap(
      <Harness
        initial={["next"]}
        over={{ onSubmit, send: { mode: "send", busy: true, onClick } }}
      />,
    );
    const send = screen.getByRole("button", { name: "Send" });
    expect(send).toHaveProperty("disabled", true);
    expect(send.getAttribute("aria-busy")).toBe("true");
    expect(send.querySelector('[data-part="spinner"]')).not.toBeNull();
    send.click();
    expect(onClick).not.toHaveBeenCalled();
    focusEnd();
    await act(async () => {
      fireEvent.keyDown(composerText(), { key: "Enter" });
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("Enter sends through onSubmit; Shift+Enter does not", async () => {
    const onSubmit = vi.fn();
    wrap(<Harness initial={["hello"]} over={{ onSubmit }} />);
    focusEnd();
    await act(async () => {
      fireEvent.keyDown(composerText(), { key: "Enter", shiftKey: true });
    });
    expect(onSubmit).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.keyDown(composerText(), { key: "Enter" });
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("the menu's keys come first, with the caret facts from the editor", async () => {
    const onSubmit = vi.fn();
    const onKeyDown = vi.fn((e: KeyboardEvent) => e.key === "Enter");
    wrap(
      <Harness
        initial={["@sl"]}
        over={{
          onSubmit,
          menu: {
            combobox: { role: "combobox", "aria-expanded": true, "aria-autocomplete": "list" },
            onKeyDown,
          },
        }}
      />,
    );
    focusEnd();
    await act(async () => {
      fireEvent.keyDown(composerText(), { key: "Enter" });
    });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onKeyDown).toHaveBeenLastCalledWith(expect.objectContaining({ key: "Enter" }), {
      collapsed: true,
      atStart: false,
      atEnd: true,
    });
    select(0);
    fireEvent.keyDown(composerText(), { key: "ArrowLeft" });
    expect(onKeyDown).toHaveBeenLastCalledWith(expect.anything(), {
      collapsed: true,
      atStart: true,
      atEnd: false,
    });
    select(0, 2);
    fireEvent.keyDown(composerText(), { key: "ArrowLeft" });
    expect(onKeyDown).toHaveBeenLastCalledWith(expect.anything(), {
      collapsed: false,
      atStart: false,
      atEnd: false,
    });
  });

  it("editorRef is the editor's handle", () => {
    const ref = createRef<ComposerEditorHandle>();
    wrap(<Harness initial={["hi ", slack]} over={{ editorRef: ref }} />);
    expect(ref.current?.value()).toEqual(["hi ", slack]);
    act(() => ref.current?.replace(["new"]));
    expect(ref.current?.value()).toEqual(["new"]);
  });

  it("a page's new segments replace the draft", () => {
    const { rerender } = wrap(<ComposerBox {...props({ segments: ["old"] })} />);
    rerender(
      <DesignProvider locale="en">
        <ComposerBox {...props({ segments: ["restored ", slack] })} />
      </DesignProvider>,
    );
    expect(screen.getByRole("img", { name: "Connector: Slack" })).toBeTruthy();
    expect(composerText().textContent).toContain("restored");
  });

  it("pasted files go to onPasteFiles and change no text", async () => {
    const onPasteFiles = vi.fn();
    const seen = vi.fn();
    wrap(<Harness initial={[]} seen={seen} over={{ onPasteFiles }} />);
    focusEnd();
    const file = new File(["x"], "shot.png", { type: "image/png" });
    await act(async () => {
      fireEvent.paste(composerText(), {
        clipboardData: { files: [file], getData: () => "", types: ["Files"] },
      });
    });
    expect(onPasteFiles).toHaveBeenCalledWith([file]);
    expect(seen).not.toHaveBeenCalled();
  });

  it("onTrigger reports a typed @ at the caret", async () => {
    const onTrigger = vi.fn();
    wrap(<Harness initial={[]} over={{ onTrigger }} />);
    focusEnd();
    const { typeText } = await import("./composer-editor-helpers");
    typeText("@");
    expect(onTrigger).toHaveBeenLastCalledWith({ trigger: "@", query: "", atStart: true });
  });
});

describe("ComposerBox refusal line (inline tokens spec §1, §3.4)", () => {
  const refusedSlack: ComposerTokenData = {
    ...slack,
    state: "refused",
    reason: "This agent can't use it",
  };

  /** The page after a refused send: the refused tokens marked, the line until they are gone. */
  function Refused({ locale = "en" }: { locale?: "zh" | "en" }) {
    const [segments, setSegments] = useState<ComposerSegment[]>(["给 ", refusedSlack, " 发消息"]);
    const left = segments.filter((s) => typeof s !== "string" && s.state === "refused");
    return (
      <ComposerBox
        {...props({
          segments,
          onChange: setSegments,
          ...(left.length > 0
            ? {
                refused: {
                  label: "Slack",
                  reason: locale === "zh" ? "这个智能体不能使用它" : "This agent can't use it",
                  onRemove: () =>
                    setSegments(
                      segments.filter((s) => typeof s === "string" || s.state !== "refused"),
                    ),
                },
              }
            : {}),
        })}
      />
    );
  }

  it("refused Callout removes refused tokens", async () => {
    const user = userEvent.setup();
    wrap(<Refused />);
    const line = screen.getByRole("status");
    expect(line.getAttribute("data-tone")).toBe("fail");
    expect(line.textContent).toContain("Slack can't be used: This agent can't use it");
    expect(screen.getByRole("img", { name: "Connector: Slack, unavailable" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Remove" }));
    expect(screen.queryByRole("img", { name: /Slack/ })).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    expect(composerText().textContent).toContain("发消息");
  });

  it("says it in Chinese", () => {
    wrap(<Refused locale="zh" />, "zh");
    expect(screen.getByRole("status").textContent).toContain(
      "Slack 不能使用：这个智能体不能使用它",
    );
    expect(screen.getByRole("button", { name: "移除" })).toBeTruthy();
  });

  it("is the fail line at the top of the field, not a box in its box", () => {
    wrap(<Refused />);
    const callout = document.querySelector('[data-part="composer-field"] > [data-part="callout"]');
    expect(callout?.parentElement?.firstElementChild).toBe(callout);
    expect(callout?.getAttribute("data-framed")).toBe("false");
    expect(callout?.getAttribute("data-tone")).toBe("fail");
    expect(findNestedBoxes(document.body)).toEqual([]);
  });

  it("the token warning takes the line while it shows", async () => {
    const SLACK = "xoxb-123456789012-abcdefghij";
    wrap(
      <ComposerBox
        {...props({
          segments: [refusedSlack, ` ${SLACK}`],
          refused: { label: "Slack", reason: "This agent can't use it", onRemove: noop },
        })}
      />,
    );
    focusEnd();
    await act(async () => {
      fireEvent.keyDown(composerText(), { key: "Enter" });
    });
    const lines = screen.getAllByRole("status");
    expect(lines).toHaveLength(1);
    expect(lines[0]?.getAttribute("data-tone")).toBe("warn");
  });
});

describe("ComposerBox device picker", () => {
  const env = (over: Partial<NonNullable<ComposerBoxProps["pickers"]["device"]>> = {}) => ({
    label: "Device",
    value: "Docker dev",
    groups: [
      {
        items: [
          { id: "e1", label: "Docker dev", checked: true },
          { id: "e2", label: "E2B cloud", tag: "Not configured", disabled: true },
        ],
      },
    ],
    onPick: noop,
    ...over,
  });

  it("device picker renders between agent and model", () => {
    wrap(<ComposerBox {...props({ pickers: { ...props().pickers, device: env() } })} />);
    const names = ["Agent: Research", "Device: Docker dev", "Model: opus 5.5"];
    const nodes = names.map((n) => screen.getByRole("button", { name: n }));
    expect(nodes[0]?.compareDocumentPosition(nodes[1] as Node)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(nodes[1]?.compareDocumentPosition(nodes[2] as Node)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it("locked device picker opens no menu", async () => {
    const user = userEvent.setup();
    wrap(
      <ComposerBox
        {...props({
          pickers: {
            ...props().pickers,
            device: env({ locked: { hint: "Fixed after the first message" } }),
          },
        })}
      />,
    );
    const locked = document.querySelector('[data-part="picker"][data-locked="true"]');
    expect(locked?.textContent).toBe("Docker dev");
    expect(locked?.getAttribute("title")).toBe("Fixed after the first message");
    await user.click(locked as Element);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.queryByRole("button", { name: /Device/ })).toBeNull();
  });

  it("a disabled device item shows its hint and cannot be picked", async () => {
    const user = userEvent.setup();
    const onPick = vi.fn();
    wrap(<ComposerBox {...props({ pickers: { ...props().pickers, device: env({ onPick }) } })} />);
    await user.click(screen.getByRole("button", { name: "Device: Docker dev" }));
    const item = screen.getByRole("menuitemradio", { name: /E2B cloud/ });
    expect(item.textContent).toContain("Not configured");
    await user.click(item);
    expect(onPick).not.toHaveBeenCalled();
  });
});

describe("ComposerBox frame", () => {
  it("draws its frame by default", () => {
    wrap(<ComposerBox {...props()} />);
    const frame = document.querySelector('[data-part="composer"]');
    expect(frame?.getAttribute("data-frame")).toBeNull();
    // the UI part `composer` is the box, the field, never the tray above it
    const field = frame?.querySelector(':scope > [data-part="composer-field"]');
    expect(field?.getAttribute("data-cap-part")).toBe("composer");
    expect(frame?.getAttribute("data-cap-part")).toBeNull();
  });

  it("frame={false} keeps the inputs and the composer part without the box", () => {
    wrap(<ComposerBox {...props({ frame: false })} />);
    const frames = document.querySelectorAll('[data-part="composer"]');
    expect(frames).toHaveLength(1);
    expect(frames[0]?.getAttribute("data-frame")).toBe("bare");
    expect(
      frames[0]?.querySelector('[data-part="composer-field"]')?.getAttribute("data-cap-part"),
    ).toBe("composer");
    expect(
      document.querySelector(
        '[data-cap-part~="composer"] [contenteditable][data-part="composer-input"]',
      ),
    ).not.toBeNull();
    expect(screen.getByRole("button", { name: /send/i })).toBeTruthy();
  });
});

describe("composer context meter", () => {
  it("context meter follows the flexible space", () => {
    wrap(<ComposerBox {...props({ context: { pct: 43, over: false } })} />);
    const meter = document.querySelector('[data-part="composer-context-meter"]');
    expect(meter).toBeTruthy();
    const next = meter?.previousElementSibling;
    expect(next?.classList.contains("cb-grow")).toBe(true);
  });

  it("no meter without context", () => {
    wrap(<ComposerBox {...props()} />);
    expect(document.querySelector('[data-part="composer-context-meter"]')).toBeNull();
  });
});

describe("controlled composer selections", () => {
  const opaque = "local/provider β:42";
  const model = (onSelect: ComposerSelector["onSelect"]): ComposerSelector => ({
    label: "Switch model",
    selectedId: "old",
    options: [
      { id: "old", label: "Current" },
      { id: opaque, label: "Available" },
      { id: "blocked", label: "Blocked", disabledReason: "Device offline" },
    ],
    onSelect,
  });
  const box = (selection: ComposerSelection) => (
    <DesignProvider locale="en">
      <ComposerBox {...props({ pickers: {}, selection })} />
    </DesignProvider>
  );
  const trigger = () => screen.getByRole("button", { name: "Switch model: Current" });
  const choose = async () => {
    await userEvent.click(trigger());
    await userEvent.click(screen.getByRole("menuitemradio", { name: "Available" }));
  };

  it("omits absent selectors and accepts an effort without a model", async () => {
    const { rerender } = render(box({ scopeKey: "first" }));
    expect(document.querySelector('[data-part="composer-options"]')).toBeNull();
    expect(document.querySelector('[data-part="composer-pickers"]')).toBeNull();
    const onSelect = vi.fn(async () => ({ status: "cancelled" as const }));
    rerender(box({ scopeKey: "first", effort: { ...model(onSelect), label: "Effort" } }));
    await userEvent.click(screen.getByRole("button", { name: "Effort: Current" }));
    await userEvent.click(screen.getByRole("menuitemradio", { name: "Available" }));
    expect(onSelect).toHaveBeenCalledWith(opaque);
    expect(screen.getByRole("button", { name: "Effort: Current" })).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("forwards opaque IDs once and waits for authoritative props after application", async () => {
    let resolve!: (result: ComposerSelectionResult) => void;
    const onSelect = vi.fn(
      () =>
        new Promise<ComposerSelectionResult>((done) => {
          resolve = done;
        }),
    );
    const selection = { scopeKey: "draft", model: model(onSelect) };
    const { rerender } = render(box(selection));
    await userEvent.click(trigger());
    await userEvent.click(screen.getByRole("menuitemradio", { name: /Blocked.*Device offline/ }));
    expect(onSelect).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("menuitemradio", { name: "Available" }));
    expect(onSelect).toHaveBeenCalledWith(opaque);
    expect(trigger().hasAttribute("disabled")).toBe(true);
    await userEvent.click(trigger());
    expect(onSelect).toHaveBeenCalledTimes(1);
    await act(async () => resolve({ status: "applied" }));
    expect(trigger().hasAttribute("disabled")).toBe(false);
    rerender(box({ ...selection, model: { ...selection.model, selectedId: opaque } }));
    expect(screen.getByRole("button", { name: "Switch model: Available" })).toBeTruthy();
  });

  it("closes stale menus and drops late failures even when switching back to the same device", async () => {
    let fail!: (reason: Error) => void;
    const a = {
      scopeKey: "a",
      model: model(
        () =>
          new Promise((_, reject) => {
            fail = reject;
          }),
      ),
    };
    const b = { scopeKey: "b", model: model(vi.fn()) };
    const { rerender } = render(box(a));
    const editor = composerText();
    await choose();
    rerender(box(b));
    await userEvent.click(trigger());
    expect(screen.getByRole("menu")).toBeTruthy();
    rerender(box(a));
    expect(screen.queryByRole("menu")).toBeNull();
    await act(async () => fail(new Error("late")));
    expect(screen.queryByRole("status")).toBeNull();
    expect(trigger().hasAttribute("disabled")).toBe(false);
    expect(composerText()).toBe(editor);
  });

  it("shows localized recovery on rejection or failure without leaking exceptions", async () => {
    const onSelect = vi
      .fn<ComposerSelector["onSelect"]>()
      .mockRejectedValueOnce(new Error("internal details"))
      .mockResolvedValueOnce({ status: "failed", message: "Reload device options." })
      .mockResolvedValueOnce({ status: "cancelled" });
    render(box({ scopeKey: "draft", model: model(onSelect) }));
    await choose();
    expect(screen.getByRole("status").textContent).toBe("Action failed. Please try again.");
    await choose();
    expect(screen.getByRole("status").textContent).toBe("Reload device options.");
    await choose();
    expect(screen.queryByRole("status")).toBeNull();
    expect(trigger()).toBeTruthy();
  });

  it("keeps the current scope pending if an old request completes first", async () => {
    let stale!: (result: ComposerSelectionResult) => void;
    let current!: (result: ComposerSelectionResult) => void;
    const a = model(
      () =>
        new Promise((resolve) => {
          stale = resolve;
        }),
    );
    const b = model(
      () =>
        new Promise((resolve) => {
          current = resolve;
        }),
    );
    const { rerender } = render(box({ scopeKey: "a", model: a }));
    await choose();
    rerender(box({ scopeKey: "b", model: b }));
    await choose();
    await act(async () => stale({ status: "failed", message: "Old failure" }));
    expect(trigger().hasAttribute("disabled")).toBe(true);
    expect(screen.queryByRole("status")).toBeNull();
    await act(async () => current({ status: "cancelled" }));
    expect(trigger().hasAttribute("disabled")).toBe(false);
  });

  it("preserves unavailable cloud models as host actions outside the choices", async () => {
    const onSelect = vi.fn();
    const request = vi.fn();
    const refresh = vi.fn();
    render(
      box({
        scopeKey: "cloud",
        model: {
          ...model(onSelect),
          menu: { onOpen: refresh, note: "Applies next turn" },
          unavailable: [
            {
              group: "Provider",
              id: "other",
              label: "Other",
              status: "Off",
              action: { label: "Request", onSelect: request },
            },
          ],
        },
      }),
    );
    await userEvent.click(trigger());
    expect(refresh).toHaveBeenCalledOnce();
    expect(screen.getByText("Applies next turn")).toBeTruthy();
    expect(screen.getByText("Provider")).toBeTruthy();
    await userEvent.click(screen.getByRole("menuitem", { name: "Request · Other" }));
    expect(request).toHaveBeenCalledOnce();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("accepts usage independently of choices and preserves the context threshold", () => {
    wrap(
      <ComposerBox
        {...props({ pickers: {}, usage: { context: { used: 8, total: 10, over: true } } })}
      />,
    );
    const trigger = screen.getByRole("button", { name: "Context 80% used" });
    const meter = within(trigger).getByRole("meter", { hidden: true });
    expect(meter.getAttribute("aria-valuenow")).toBe("80");
    expect(meter.getAttribute("data-tone")).toBe("fail");
  });

  it("closes the quota view when changing conversation targets", async () => {
    const view = (scopeKey: string) => (
      <DesignProvider locale="en">
        <ComposerBox
          {...props({
            pickers: {},
            selection: { scopeKey },
            usage: { accountWindows: [{ id: "day", label: "Daily", remainingRatio: 0.4 }] },
          })}
        />
      </DesignProvider>
    );
    const { rerender } = render(view("device-1"));
    await userEvent.click(screen.getByRole("button", { name: "Daily 40% remaining" }));
    expect(screen.getByRole("dialog", { name: "Usage details" })).toBeTruthy();
    rerender(view("device-2"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  const openOptions = async () => {
    await userEvent.click(screen.getByRole("button", { name: /^Conversation options/ }));
    return screen.getByRole("dialog", { name: "Conversation options" });
  };

  it.each(["model", "effort"] as const)(
    "announces a failed %s inside the open sheet and clears it on retry and scope change",
    async (field) => {
      const onSelect = vi
        .fn<ComposerSelector["onSelect"]>()
        .mockResolvedValueOnce({ status: "failed", message: "Reload choices." })
        .mockResolvedValueOnce({ status: "cancelled" })
        .mockRejectedValueOnce(new Error("network"));
      const choices = { [field]: model(onSelect) };
      const { rerender } = render(box({ scopeKey: "a", ...choices }));
      const sheet = await openOptions();
      const pick = async () => {
        if (field === "model")
          await userEvent.click(within(sheet).getByRole("button", { name: /^Model/ }));
        await userEvent.click(within(sheet).getByRole("radio", { name: "Available" }));
      };
      await pick();
      expect(within(sheet).getByRole("alert").textContent).toBe("Reload choices.");
      await pick();
      expect(within(sheet).queryByRole("alert")).toBeNull();
      await pick();
      expect(within(sheet).getByRole("alert").textContent).toBe("Action failed. Please try again.");
      rerender(box({ scopeKey: "b", ...choices }));
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(within(await openOptions()).queryByRole("alert")).toBeNull();
    },
  );

  it.each(["locked", "removed"])(
    "returns from the model page when a same-scope refresh leaves it %s",
    async (change) => {
      const onSelect = vi.fn();
      const original = model(onSelect);
      const base = {
        scopeKey: "same",
        effort: { ...model(vi.fn()), options: [{ id: "old", label: "Normal" }] },
      };
      const { rerender } = render(box({ ...base, model: original }));
      const sheet = await openOptions();
      await userEvent.click(within(sheet).getByRole("button", { name: /^Model/ }));
      const old = within(sheet).getByRole("radio", { name: "Available" });
      rerender(
        box(
          change === "locked"
            ? { ...base, model: { ...original, disabledReason: "Recorded at launch" } }
            : base,
        ),
      );
      expect(screen.getByRole("dialog", { name: "Conversation options" })).toBe(sheet);
      expect(
        within(sheet).queryByRole("button", { name: "Back to conversation options" }),
      ).toBeNull();
      expect(within(sheet).queryByRole("radio", { name: "Available" })).toBeNull();
      expect(sheet.contains(document.activeElement)).toBe(true);
      if (change === "locked")
        expect(document.activeElement?.textContent).toContain("Recorded at launch");
      else
        expect(document.activeElement).toBe(within(sheet).getByRole("radio", { name: "Normal" }));
      fireEvent.click(old);
      expect(onSelect).not.toHaveBeenCalled();
      rerender(box({ ...base, model: original }));
      expect(within(sheet).getByRole("button", { name: /^Model/ })).toBeTruthy();
    },
  );

  it("keeps locked values, requires a complete switchable policy only for existing local sessions", async () => {
    const onSelect = vi.fn(async () => ({ status: "cancelled" as const }));
    const mode = {
      label: "Permissions",
      selectedId: "old",
      options: [
        { id: "old", label: "Recorded" },
        {
          id: opaque,
          label: "New mode",
          tierLabel: "Can edit",
          policy: {
            tier: "edits" as const,
            requiresOwnerReview: true,
            canSwitch: false,
            restarts: true,
          },
        },
        { id: "unknown", label: "Unknown" },
      ],
      onSelect,
    };
    const { rerender } = render(
      box({
        scopeKey: "running",
        mode: { ...mode, kind: "session", unavailableReason: "Cannot switch" },
        model: { ...model(onSelect), disabledReason: "Fixed at launch" },
      }),
    );
    expect(screen.getByTitle("Current: Fixed at launch").textContent).toBe("Current");
    const open = () =>
      userEvent.click(screen.getByRole("button", { name: "Permissions: Recorded" }));
    await open();
    expect(screen.getByText("Can edit")).toBeTruthy();
    for (const name of [/New mode/, /Unknown/]) {
      const row = screen.getByRole("menuitemradio", { name });
      expect(row.getAttribute("aria-disabled")).toBe("true");
      await userEvent.click(row);
    }
    expect(onSelect).not.toHaveBeenCalled();
    rerender(box({ scopeKey: "draft", mode: { ...mode, kind: "launch" } }));
    await open();
    await userEvent.click(screen.getByRole("menuitemradio", { name: /New mode/ }));
    expect(onSelect).toHaveBeenCalledWith(opaque);
  });
});
