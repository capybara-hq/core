import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ActionSheet,
  Button,
  DangerConfirm,
  DesignProvider,
  Dialog,
  Input,
  OVERLAY_HISTORY_MARKER,
  Select,
} from "../src/index";
import { css, parseCss } from "./css-rules";
import { renderAtClass } from "./width";

// Compact dialogs retain the web frame, avoid opening the keyboard on pointer input,
// and consume a single Back entry on touch windows.

type Win = { width: number; coarse: boolean };
/** A `matchMedia` stand-in for a window `width` wide with a coarse or a fine pointer. */
function stubWindow(start: Win) {
  const w = { ...start };
  const listeners = new Set<() => void>();
  vi.stubGlobal("matchMedia", (q: string) => {
    const one = (s: string) => {
      const t = s.trim();
      if (t === "(pointer: coarse)") return w.coarse;
      if (t === "(any-pointer: coarse)") return w.coarse;
      if (t === "(any-pointer: fine)") return !w.coarse;
      // the compact query is the complement of (min-width: 600px) (size-class.ts)
      const notMin = /^not all and \(min-width:\s*(\d+)px\)$/.exec(t);
      if (notMin) return w.width < Number(notMin[1]);
      const max = /^\(max-width:\s*(\d+)px\)$/.exec(t);
      if (max) return w.width <= Number(max[1]);
      const min = /^\(min-width:\s*(\d+)px\)$/.exec(t);
      if (min) return w.width >= Number(min[1]);
      return false;
    };
    // "a, b and (not c)": the touch query; evaluate its three features by hand.
    const matches = q.includes("not (any-pointer: fine)") ? w.coarse : q.split(",").some(one);
    return {
      matches,
      media: q,
      addEventListener: (_: string, fn: () => void) => listeners.add(fn),
      removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
    };
  });
  return {
    /** Resizes the window and notifies every query's listeners. */
    resize(width: number) {
      w.width = width;
      for (const fn of [...listeners]) fn();
    },
  };
}

const markerOf = () => (history.state as Record<string, unknown> | null)?.[OVERLAY_HISTORY_MARKER];
/** The marker in the state a `pushState` call pushed. */
const markerIn = (call: unknown[] | undefined) =>
  (call?.[0] as Record<string, unknown> | undefined)?.[OVERLAY_HISTORY_MARKER];
const settled = () => new Promise<void>((r) => setTimeout(r, 0));
const modal = () => document.querySelector<HTMLElement>(".cb-dialog");

let win: ReturnType<typeof stubWindow>;
beforeEach(() => {
  win = stubWindow({ width: 390, coarse: true });
  history.replaceState(null, "", "/");
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function Rename({ withField = false }: { withField?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <DesignProvider locale="zh">
      <button type="button" onClick={() => setOpen(true)}>
        open
      </button>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        title="重命名"
        footer={
          <>
            <Button variant="ghost" onClick={() => setOpen(false)}>
              取消
            </Button>
            <Button variant="primary">保存</Button>
          </>
        }
      >
        {withField ? <Input aria-label="名称" defaultValue="研究助手" /> : <p>正文</p>}
      </Dialog>
    </DesignProvider>
  );
}

function Delete({ onConfirm = () => {} }: { onConfirm?: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <DesignProvider locale="zh">
      <button type="button" onClick={() => setOpen(true)}>
        open
      </button>
      <DangerConfirm
        open={open}
        onOpenChange={setOpen}
        title={"删除 “研究助手”？"}
        description="删除后无法恢复。"
        confirmName="研究助手"
        confirmLabel="删除"
        onConfirm={onConfirm}
      />
    </DesignProvider>
  );
}

describe("Dialog on compact (390)", () => {
  it("keeps the dialog header, scrolling body and ordered footer at 390", async () => {
    render(<Rename />);
    await userEvent.click(screen.getByText("open"));
    const dialog = screen.getByRole("dialog", { name: "重命名" });
    expect(dialog).toBe(modal());
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.querySelector(".cb-dialog-title")?.textContent).toBe("重命名");
    expect(dialog.querySelector('[data-part="sheet-handle"]')).toBeNull();
    const body = dialog.querySelector(".cb-dialog-body");
    expect(body?.textContent).toBe("正文");
    const foot = dialog.querySelector(".cb-dialog-foot");
    expect(foot?.previousElementSibling).toBe(body);
    expect(Array.from(foot?.querySelectorAll("button") ?? [], (b) => b.textContent)).toEqual([
      "取消",
      "保存",
    ]);
  });

  it("starts on the close even with a field, quietly after a pointer, and hands focus back", async () => {
    render(<Rename withField />);
    const trigger = screen.getByText("open");
    await userEvent.click(trigger);
    const close = screen.getByRole("button", { name: "关闭" });
    await waitFor(() => expect(document.activeElement).toBe(close));
    expect(close.getAttribute("data-quiet-focus")).toBe("true");
    await userEvent.click(screen.getByText("取消"));
    await waitFor(() => expect(modal()).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });

  it("starts on the close when it asks for no input", async () => {
    render(<Rename />);
    await userEvent.click(screen.getByText("open"));
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "关闭" })),
    );
  });

  it("wraps actions without scrolling the footer with the body", () => {
    const rules = parseCss(css("overlays.css"));
    const footer = rules.filter(
      (r) => r.at === "not all and (min-width: 600px)" && r.selector.includes(".cb-dialog-foot"),
    );
    expect(Object.assign({}, ...footer.map((r) => r.decls))).toMatchObject({
      flex: "none",
      "flex-wrap": "wrap",
    });
    expect(rules.find((r) => r.selector === ".cb-dialog-body")?.decls.overflow).toBe("auto");
  });
});

describe("Full-screen compact Dialog", () => {
  function Confirmation({ pending = false }: { pending?: boolean }) {
    const [open, setOpen] = useState(false);
    const [phrase, setPhrase] = useState("");
    return (
      <DesignProvider locale="en">
        <Button onClick={() => setOpen(true)}>Open containment</Button>
        <Dialog
          open={open}
          onOpenChange={(next) => {
            if (next || !pending) setOpen(next);
          }}
          closeBlocked={pending}
          title="Confirm containment"
          compactForm="fullscreen"
          danger
          initialFocus="cancel"
          footer={
            <>
              <Button onClick={() => setOpen(false)}>Cancel</Button>
              <Button variant="danger-solid">Confirm</Button>
            </>
          }
        >
          <Input
            aria-label="Confirmation phrase"
            value={phrase}
            onChange={(e) => setPhrase(e.target.value)}
          />
        </Dialog>
      </DesignProvider>
    );
  }

  it("restores the tapped button when the browser left focus on the body", async () => {
    render(<Confirmation />);
    const opener = screen.getByRole("button", { name: "Open containment" });
    expect(document.activeElement).toBe(document.body);
    fireEvent.click(screen.getByText("Open containment"), { detail: 1 });
    await screen.findByRole("dialog");
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });

  it("restores a tapped opener when WebKit leaves focus on the main landmark", async () => {
    render(
      <main tabIndex={-1}>
        <Confirmation />
      </main>,
    );
    const opener = screen.getByRole("button", { name: "Open containment" });
    const main = screen.getByRole("main");
    main.focus();
    expect(document.activeElement).toBe(main);
    fireEvent.click(opener, { detail: 1 });
    await screen.findByRole("dialog");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });

  it("traps focus in the full-screen modal and returns it to the opener", async () => {
    render(<Confirmation />);
    const opener = screen.getByRole("button", { name: "Open containment" });
    await userEvent.click(opener);
    const dialog = screen.getByRole("dialog", { name: "Confirm containment" });
    expect(dialog.getAttribute("data-compact-form")).toBe("fullscreen");
    const cancel = screen.getByRole("button", { name: "Cancel" });
    await waitFor(() => expect(document.activeElement).toBe(cancel));
    await userEvent.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Confirm" }));
    await userEvent.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Close" }));
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });

  it("preserves the caller's input on resize and closes on compact Back", async () => {
    render(<Confirmation />);
    const opener = screen.getByRole("button", { name: "Open containment" });
    await userEvent.click(opener);
    const dialog = screen.getByRole("dialog");
    await userEvent.type(screen.getByRole("textbox"), "END");
    await waitFor(() => expect(typeof markerOf()).toBe("string"));
    act(() => win.resize(768));
    await waitFor(() => expect(markerOf()).toBeUndefined());
    expect(screen.getByRole("dialog")).toBe(dialog);
    expect(dialog.hasAttribute("data-compact-form")).toBe(false);
    expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe("END");
    act(() => win.resize(390));
    await waitFor(() => expect(typeof markerOf()).toBe("string"));
    expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe("END");
    act(() => history.back());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });

  it("keeps the compact history entry when a pending request blocks Back", async () => {
    const view = render(<Confirmation pending />);
    const opener = screen.getByRole("button", { name: "Open containment" });
    await userEvent.click(opener);
    await waitFor(() => expect(typeof markerOf()).toBe("string"));
    const entry = markerOf();
    const popped = new Promise<void>((resolve) => {
      window.addEventListener("popstate", () => resolve(), { once: true });
    });
    act(() => history.back());
    await popped;
    expect(markerOf()).toBe(entry);
    expect(screen.getByRole("dialog")).toBeTruthy();
    view.rerender(<Confirmation />);
    act(() => history.back());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });
});

/** A row whose action sheet's delete item opens the confirmation. */
function Row() {
  const [actions, setActions] = useState(false);
  const [confirm, setConfirm] = useState(false);
  return (
    <DesignProvider locale="zh">
      <button type="button" onClick={() => setActions(true)}>
        row
      </button>
      <ActionSheet
        open={actions}
        onOpenChange={setActions}
        title="研究助手"
        items={[{ label: "删除", danger: true, onSelect: () => setConfirm(true) }]}
      />
      <DangerConfirm
        open={confirm}
        onOpenChange={setConfirm}
        title={"删除 “研究助手”？"}
        description="删除后无法恢复。"
        confirmName="研究助手"
        confirmLabel="删除"
        onConfirm={() => {}}
      />
    </DesignProvider>
  );
}

/** A dangerous dialog whose Cancel is disabled at open (an action in flight) while its primary is not. */
function CancelBusy() {
  return (
    <DesignProvider locale="zh">
      <Dialog
        open
        onOpenChange={() => {}}
        title="删除"
        danger
        initialFocus="cancel"
        footer={
          <>
            <Button variant="ghost" disabled>
              取消
            </Button>
            <Button variant="danger-solid">删除</Button>
          </>
        }
      >
        <p>正文</p>
      </Dialog>
    </DesignProvider>
  );
}

describe("a dangerous dialog whose Cancel is disabled", () => {
  it("never starts on the destructive button on compact (the close instead)", async () => {
    render(<CancelBusy />);
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "关闭" })),
    );
  });

  it("never starts on the destructive button from 600 up", async () => {
    win.resize(1440);
    render(<CancelBusy />);
    await waitFor(() => expect(document.querySelector(".cb-dialog")).not.toBeNull());
    expect(document.activeElement?.textContent).not.toBe("删除");
  });
});

describe("DangerConfirm on compact (390)", () => {
  it("keeps Cancel before the destructive action", async () => {
    render(<Delete />);
    await userEvent.click(screen.getByText("open"));
    const s = modal();
    expect(s?.getAttribute("data-danger")).toBe("true");
    expect(s?.querySelector(".cb-dialog-title")?.textContent).toBe("删除 “研究助手”？");
    const foot = s?.querySelector(".cb-dialog-foot");
    const buttons = Array.from(foot?.querySelectorAll("button") ?? []).map((b) => [
      b.textContent,
      b.getAttribute("data-variant"),
    ]);
    expect(buttons).toEqual([
      ["取消", "ghost"],
      ["删除", "danger"],
    ]);
    // one sentence of consequence, named as the sheet's description
    const desc = screen.getByText("删除后无法恢复。");
    expect(s?.getAttribute("aria-describedby")).toBe(desc.id);
  });

  it("still requires the typed name, and starts quietly on 取消", async () => {
    const onConfirm = vi.fn();
    render(<Delete onConfirm={onConfirm} />);
    await userEvent.click(screen.getByText("open"));
    const cancel = screen.getByRole("button", { name: "取消" });
    await waitFor(() => expect(document.activeElement).toBe(cancel));
    expect(cancel.getAttribute("data-quiet-focus")).toBe("true");
    const confirm = screen.getByRole<HTMLButtonElement>("button", { name: "删除" });
    expect(confirm.disabled).toBe(true);
    await userEvent.type(screen.getByRole("textbox"), "研究");
    expect(confirm.disabled).toBe(true);
    await userEvent.type(screen.getByRole("textbox"), "助手");
    expect(confirm.disabled).toBe(false);
    expect(confirm.getAttribute("data-variant")).toBe("danger-solid");
    await userEvent.click(confirm);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("back closes it, and a close of its own leaves no entry", async () => {
    render(<Delete />);
    const push = vi.spyOn(history, "pushState");
    await userEvent.click(screen.getByText("open"));
    expect(push).toHaveBeenCalledTimes(1);
    expect(typeof markerOf()).toBe("string");
    act(() => history.back());
    await waitFor(() => expect(modal()).toBeNull());
    await settled();
    expect(markerOf()).toBeUndefined();
    // reopened and cancelled: its entry is popped once
    await userEvent.click(screen.getByText("open"));
    expect(typeof markerOf()).toBe("string");
    const back = vi.spyOn(history, "back");
    await userEvent.click(screen.getByText("取消"));
    await waitFor(() => expect(modal()).toBeNull());
    await waitFor(() => expect(markerOf()).toBeUndefined());
    expect(back).toHaveBeenCalledTimes(1);
  });

  it("unmounting while open pops its entry", async () => {
    const { unmount } = render(<Delete />);
    await userEvent.click(screen.getByText("open"));
    expect(typeof markerOf()).toBe("string");
    unmount();
    await waitFor(() => expect(markerOf()).toBeUndefined());
  });

  it("opened from an action sheet's pick replaces it: one overlay, one entry", async () => {
    render(<Row />);
    const push = vi.spyOn(history, "pushState");
    await userEvent.click(screen.getByText("row"));
    expect(push).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole("button", { name: "删除" }));
    await waitFor(() => expect(modal()).not.toBeNull());
    await settled();
    await settled();
    expect(document.querySelector('[data-part="action-sheet"]')).toBeNull();
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    // the action sheet's entry was popped before the confirmation pushed its own: the current
    // entry is the confirmation's
    expect(push).toHaveBeenCalledTimes(2);
    const confirmEntry = markerIn(push.mock.calls[1]);
    expect(markerOf()).toBe(confirmEntry);
    act(() => history.back());
    await waitFor(() => expect(modal()).toBeNull());
    await settled();
    expect(markerOf()).toBeUndefined();
  });

  it("waits for the action sheet's pop to land before it pushes its own entry", async () => {
    // A browser runs history.back() as a later traversal; a push made before it lands is the
    // entry that traversal pops. The back is held here until the confirmation has opened.
    render(<Row />);
    await userEvent.click(screen.getByText("row"));
    const realBack = history.back.bind(history);
    const held: (() => void)[] = [];
    vi.spyOn(history, "back").mockImplementation(() => held.push(realBack));
    const push = vi.spyOn(history, "pushState");
    await userEvent.click(screen.getByRole("button", { name: "删除" }));
    await waitFor(() => expect(modal()).not.toBeNull());
    await settled();
    expect(held).toHaveLength(1);
    expect(push).not.toHaveBeenCalled();
    act(() => held[0]?.());
    await waitFor(() => expect(push).toHaveBeenCalledTimes(1));
    const confirmEntry = markerIn(push.mock.calls[0]);
    expect(markerOf()).toBe(confirmEntry);
    vi.mocked(history.back).mockRestore();
    act(() => history.back());
    await waitFor(() => expect(modal()).toBeNull());
  });
});

describe("Dialog across 600 while open", () => {
  it("closes a nested Select before the Dialog when both become compact together", async () => {
    function Picker() {
      const [open, setOpen] = useState(true);
      return (
        <DesignProvider locale="en">
          <Dialog open={open} onOpenChange={setOpen} title="Choose" footer={null}>
            <Select aria-label="Model" options={[{ value: "fast", label: "Fast" }]} searchable />
          </Dialog>
        </DesignProvider>
      );
    }
    win.resize(640);
    render(<Picker />);
    await userEvent.click(screen.getByRole("combobox"));
    expect(await screen.findByRole("listbox")).toBeTruthy();
    const push = vi.spyOn(history, "pushState");
    act(() => win.resize(390));
    expect(push).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("listbox")).toBeTruthy();
    act(() => history.back());
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    expect(modal()).not.toBeNull();
    expect(markerOf()).toBe(markerIn(push.mock.calls[0]));
    act(() => history.back());
    await waitFor(() => expect(modal()).toBeNull());
    expect(markerOf()).toBeUndefined();
  });

  it("preserves the same modal with the caller's state, one history entry and focus inside", async () => {
    render(<Delete />);
    await userEvent.click(screen.getByText("open"));
    await userEvent.type(screen.getByRole("textbox"), "研究");
    expect(typeof markerOf()).toBe("string");
    const original = modal();
    act(() => win.resize(1440));
    await waitFor(() => expect(document.querySelector(".cb-dialog")).not.toBeNull());
    expect(modal()).toBe(original);
    await waitFor(() => expect(markerOf()).toBeUndefined());
    await waitFor(() =>
      expect(document.querySelector(".cb-dialog")?.contains(document.activeElement)).toBe(true),
    );
    expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe("研究");
    // Compact owns one Back entry.
    act(() => win.resize(390));
    await waitFor(() => expect(modal()).not.toBeNull());
    await waitFor(() => expect(typeof markerOf()).toBe("string"));
    await waitFor(() => expect(modal()?.contains(document.activeElement)).toBe(true));
    expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe("研究");
    act(() => history.back());
    await waitFor(() => expect(modal()).toBeNull());
    await settled();
    expect(markerOf()).toBeUndefined();
  });
});

describe("Dialog from 600 up", () => {
  it("stays the centred dialog at 1440", () => {
    const { container } = renderAtClass(
      1440,
      <Dialog open onOpenChange={() => {}} title="重命名" size={640} footer={<Button>保存</Button>}>
        <p>正文</p>
      </Dialog>,
    );
    const dialog = document.querySelector(".cb-dialog");
    expect(dialog?.getAttribute("data-size")).toBe("640");
    expect(dialog?.querySelector(".cb-dialog-title")?.textContent).toBe("重命名");
    expect(dialog?.querySelector(".cb-dialog-foot")?.textContent).toBe("保存");
    expect(dialog).toBe(modal());
    expect(dialog?.getAttribute("aria-modal")).toBe("true");
    expect(document.querySelector('[data-part="sheet-head"]')).toBeNull();
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    container.remove();
  });

  it("an open dialog hydrated at 390 draws one modal", () => {
    const { container } = renderAtClass(
      390,
      <Dialog open onOpenChange={() => {}} title="重命名" footer={<Button>保存</Button>}>
        <p>正文</p>
      </Dialog>,
    );
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(modal()).not.toBeNull();
    expect(document.querySelector(".cb-bsheet")).toBeNull();
    container.remove();
  });
});
