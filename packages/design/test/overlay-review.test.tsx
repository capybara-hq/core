import * as RD from "@radix-ui/react-dialog";
import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { AgentMapDialog } from "../src/conversation/agent-map/shared";
import { ImageViewer } from "../src/conversation/image-viewer";
import {
  Button,
  DesignProvider,
  Dialog,
  Menu,
  Popover,
  Select,
  Sheet,
  Tooltip,
} from "../src/index";
import { useFocusReturn } from "../src/overlays/focus-return";
import { DrawerLayer } from "../src/shell/sidebar/layers";
import { ConversationsFilterBar } from "../src/shell/sidebar-conversations-helpers";
import { useEscapeClearSelection } from "../src/table/DataTable-parts";
import { useEscapeKey } from "../src/templates/conversation-page/focus";
import { RightAreaSheet } from "../src/templates/conversation-page/right-sheet";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function reservedEscape(field: Element, close: () => void) {
  for (const init of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }]) {
    fireEvent.keyDown(field, { key: "Escape", ...init });
    expect(close).not.toHaveBeenCalled();
  }
  fireEvent.compositionEnd(field, { data: "文" });
  fireEvent.keyDown(field, { key: "Escape", keyCode: 229 });
  expect(close).not.toHaveBeenCalled();
  fireEvent.keyUp(field, { key: "Escape" });
  fireEvent.keyDown(field, { key: "Escape" });
  expect(close).toHaveBeenCalledOnce();
}

it.each(["image", "map", "drawer", "right", "tooltip"] as const)(
  "isolates Escape in %s",
  (kind) => {
    const close = vi.fn(),
      below = vi.fn();
    function Example() {
      const focusReturn = useFocusReturn();
      const views = {
        image: (
          <ImageViewer
            open
            images={[{ name: "one", src: "/one.png" }]}
            index={0}
            onIndexChange={vi.fn()}
            onOpenInNewTab={vi.fn()}
            onDownload={vi.fn()}
            onOpenChange={close}
          />
        ),
        map: (
          <AgentMapDialog open level="tree" onOpenChange={vi.fn()} onBack={close}>
            <input />
          </AgentMapDialog>
        ),
        drawer: (
          <RD.Root open onOpenChange={close}>
            <DrawerLayer onClose={close}>
              <input />
            </DrawerLayer>
          </RD.Root>
        ),
        right: (
          <RightAreaSheet
            open
            full={false}
            focusReturn={focusReturn}
            rightNode={<input />}
            onCloseRight={close}
          />
        ),
        tooltip: (
          <Tooltip open onOpenChange={close} content="Hint">
            <input />
          </Tooltip>
        ),
      };
      return (
        <div role="toolbar" onKeyDown={below}>
          {views[kind]}
        </div>
      );
    }
    render(
      <DesignProvider locale="en">
        <Example />
      </DesignProvider>,
    );
    const target = kind === "image" ? screen.getByRole("dialog") : screen.getByRole("textbox");
    reservedEscape(target, close);
    expect(below).not.toHaveBeenCalled();
  },
);

it.each(["full", "selection", "filter"])("keeps %s during composition and held Escape", (kind) => {
  const close = vi.fn();
  function Example() {
    useEscapeKey(kind === "full", close);
    useEscapeClearSelection(kind === "selection", close);
    if (kind === "filter")
      return (
        <ConversationsFilterBar
          filter={{ q: "", state: "all", onChange: vi.fn() }}
          onClose={close}
        />
      );
    return <input />;
  }
  render(
    <DesignProvider locale="en">
      <Example />
    </DesignProvider>,
  );
  reservedEscape(screen.getByRole("textbox"), close);
});

it.each([true, false])(
  "avoids typing targets after touch removal with nearby button %s",
  async (button) => {
    vi.stubGlobal("matchMedia", (q: string) => ({
      matches: q === "(pointer: coarse)",
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    function Example() {
      const [state, set] = useState("idle");
      return (
        <main>
          {state !== "gone" && <Button onClick={() => set("open")}>Show</Button>}
          <input />
          <textarea />
          {button && <Button>Next</Button>}
          <Dialog
            title="Edit"
            open={state === "open"}
            onOpenChange={() => set("gone")}
            footer={<Button>Done</Button>}
          />
        </main>
      );
    }
    render(
      <DesignProvider locale="en">
        <Example />
      </DesignProvider>,
    );
    await userEvent.click(screen.getByText("Show"));
    await userEvent.keyboard("{Escape}");
    await waitFor(() =>
      expect(document.activeElement).toBe(
        button ? screen.getByRole("button", { name: "Next" }) : screen.getByRole("main"),
      ),
    );
    if (!button) {
      const region = screen.getByRole("main");
      expect(region.getAttribute("tabindex")).toBe("-1");
      region.blur();
      expect(region.hasAttribute("tabindex")).toBe(false);
    }
  },
);

it.each(["menu", "popover", "select"] as const)(
  "returns to the %s opener without scrolling",
  async (kind) => {
    const views = {
      menu: <Menu trigger={<Button>Open</Button>} items={[{ label: "Item", onSelect: vi.fn() }]} />,
      popover: (
        <Popover trigger={<Button>Open</Button>}>
          <input />
        </Popover>
      ),
      select: (
        <Select
          aria-label="Open"
          value="a"
          options={[{ value: "a", label: "Item" }]}
          onChange={vi.fn()}
        />
      ),
    };
    render(<DesignProvider locale="en">{views[kind]}</DesignProvider>);
    const opener = screen.getByRole(kind === "select" ? "combobox" : "button");
    opener.focus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(document.activeElement).not.toBe(opener));
    const focus = vi.spyOn(opener, "focus");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(document.activeElement).toBe(opener));
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  },
);

it("allows held newlines but blocks modified submissions", () => {
  render(
    <DesignProvider locale="en">
      <Dialog open title="Write" footer={null} onOpenChange={vi.fn()}>
        <textarea />
      </Dialog>
    </DesignProvider>,
  );
  const field = screen.getByRole("textbox");
  for (const modifiers of [{ ctrlKey: true }, { metaKey: true, shiftKey: true }])
    expect(fireEvent.keyDown(field, { key: "Enter", repeat: true, ...modifiers })).toBe(false);
  expect(fireEvent.keyDown(field, { key: "Enter", repeat: true })).toBe(true);
});

it("does not consume an earlier key with a negative composition interval", () => {
  const close = vi.fn();
  render(
    <DesignProvider locale="en">
      <Dialog open title="Write" footer={null} onOpenChange={close}>
        <input />
      </Dialog>
    </DesignProvider>,
  );
  const field = screen.getByRole("textbox");
  const event = createEvent.keyDown(field, { key: "Escape" });
  Object.defineProperty(event, "timeStamp", { value: 1 });
  fireEvent.compositionEnd(field);
  fireEvent(field, event);
  expect(close).toHaveBeenCalledOnce();
});

it("remembers an unfocused click across an asynchronous open", async () => {
  const show = (open: boolean) => (
    <DesignProvider locale="en">
      <Button aria-haspopup="dialog">Launch</Button>
      <Dialog open={open} title="Write" footer={<Button>Done</Button>} onOpenChange={vi.fn()} />
    </DesignProvider>
  );
  const { rerender } = render(show(false));
  const launch = screen.getByRole("button");
  vi.useFakeTimers();
  try {
    fireEvent.click(launch, { detail: 1 });
    vi.runOnlyPendingTimers();
  } finally {
    vi.useRealTimers();
  }
  rerender(show(true));
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Done" }));
  rerender(show(false));
  await waitFor(() => expect(document.activeElement).toBe(launch));
});

it("does not resubmit a textarea action on a held Enter", () => {
  const submit = vi.fn();
  render(
    <DesignProvider locale="en">
      <Dialog open title="Edit" footer={null} onOpenChange={vi.fn()}>
        <textarea
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              submit();
            }
          }}
        />
      </Dialog>
    </DesignProvider>,
  );
  const field = screen.getByRole("textbox");
  fireEvent.keyDown(field, { key: "Enter" });
  fireEvent.keyDown(field, { key: "Enter", repeat: true });
  expect(submit).toHaveBeenCalledOnce();
});

it("returns a programmatic dialog to main after an unrelated click", async () => {
  const show = (open: boolean) => (
    <DesignProvider locale="en">
      <main tabIndex={-1}>
        <Button>Unrelated</Button>
      </main>
      <Dialog open={open} title="Notice" footer={<Button>Dismiss</Button>} onOpenChange={vi.fn()} />
    </DesignProvider>
  );
  const { rerender } = render(show(false));
  const unrelated = screen.getByRole("button");
  vi.useFakeTimers();
  try {
    fireEvent.click(unrelated, { detail: 1 });
    vi.runOnlyPendingTimers();
  } finally {
    vi.useRealTimers();
  }
  rerender(show(true));
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Dismiss" }));
  vi.useFakeTimers();
  try {
    rerender(show(false));
    await act(async () => {
      await vi.runAllTimersAsync();
    });
  } finally {
    vi.useRealTimers();
  }
  expect(document.activeElement).toBe(screen.getByRole("main"));
});

it("leaves Escape to the editor beside a permanently displayed tooltip", () => {
  const cancel = vi.fn();
  render(
    <DesignProvider locale="en">
      <input onKeyDown={cancel} />
      <Tooltip open content="Pinned">
        <Button>More</Button>
      </Tooltip>
    </DesignProvider>,
  );
  const field = screen.getByRole("textbox");
  field.focus();
  fireEvent.keyDown(field, { key: "Escape" });
  expect(cancel).toHaveBeenCalledOnce();
});

it("forgets external Escape after cancelling discard on a dirty sheet", async () => {
  const close = vi.fn();
  const page = (open: boolean) => (
    <DesignProvider locale="en">
      <Button>Launch</Button>
      <Button>Outside</Button>
      <Sheet title="Edit" dirty open={open} onOpenChange={close} />
    </DesignProvider>
  );
  const { rerender } = render(page(false));
  screen.getByRole("button", { name: "Launch" }).focus();
  const outside = screen.getByRole("button", { name: "Outside" });
  rerender(page(true));
  outside.focus();
  vi.useFakeTimers();
  try {
    fireEvent.keyDown(outside, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(close).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Edit" })).toBeTruthy();
    // The owner can remove the sheet before Radix finishes returning focus from the dialog.
    rerender(page(false));
    await act(async () => {
      await vi.runAllTimersAsync();
    });
    expect(document.activeElement).toBe(outside);
  } finally {
    vi.useRealTimers();
  }
});
