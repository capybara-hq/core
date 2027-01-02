import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
  BottomSheet,
  Button,
  CommandPalette,
  DesignProvider,
  Dialog,
  Drawer,
  Menu,
  Popover,
  Sheet,
  Stepper,
} from "../src/index";

afterEach(cleanup);

it("closes only the submenu and isolates Escape from the conversation", async () => {
  const user = userEvent.setup();
  const below = vi.fn();
  render(
    <DesignProvider locale="en">
      <div
        role="toolbar"
        onKeyDown={(e) => {
          if (e.key === "Escape") below();
        }}
      >
        <Menu
          trigger={<Button>Open</Button>}
          items={[{ label: "Group", submenu: [{ label: "One", onSelect: vi.fn() }] }]}
        />
      </div>
    </DesignProvider>,
  );
  await user.click(screen.getByText("Open"));
  const group = screen.getByRole("menuitem");
  group.focus();
  await user.keyboard("{ArrowRight}");
  await screen.findByText("One");
  await user.keyboard("{Escape}");
  expect(screen.queryByText("One")).toBeNull();
  expect(document.activeElement).toBe(group);
  expect(screen.getAllByRole("menu")).toHaveLength(1);
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("menu")).toBeNull();
  expect(below).not.toHaveBeenCalled();
});

it.each(["popover", "drawer", "sheet", "bottom", "dialog", "palette"])(
  "reserves IME Escape in %s",
  async (kind) => {
    const change = vi.fn();
    const base = {
      open: true,
      onOpenChange: change,
      title: "Edit",
      children: <input aria-label="Field" />,
    };
    const views = {
      popover: <Popover {...base} trigger={<Button>Open</Button>} />,
      drawer: <Drawer {...base} label="Drawer" />,
      sheet: <Sheet {...base} />,
      bottom: <BottomSheet {...base} />,
      dialog: <Dialog {...base} footer={null} />,
      palette: <CommandPalette open onOpenChange={change} groups={[]} />,
    };
    render(<DesignProvider locale="en">{views[kind as keyof typeof views]}</DesignProvider>);
    const field = await screen.findByRole(kind === "palette" ? "combobox" : "textbox");
    for (const ime of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }]) {
      fireEvent.keyDown(field, { key: "Escape", ...ime });
      expect(change).not.toHaveBeenCalled();
    }
    fireEvent.compositionEnd(field, { data: "あ" });
    fireEvent.keyDown(field, { key: "Escape" });
    expect(change).not.toHaveBeenCalled();
    fireEvent.keyUp(field, { key: "Escape" });
    fireEvent.keyDown(field, { key: "Escape" });
    expect(change).toHaveBeenCalledTimes(1);
  },
);

it("defaults a raw danger dialog to Cancel", () => {
  render(
    <DesignProvider locale="en">
      <Dialog
        open
        danger
        onOpenChange={vi.fn()}
        title="Delete"
        footer={
          <>
            <Button>Cancel</Button>
            <Button variant="danger-solid">Erase</Button>
          </>
        }
      />
    </DesignProvider>,
  );
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Cancel" }));
});

it("restores a nearby control when the opener disappears", async () => {
  const user = userEvent.setup();
  function Example() {
    const [open, setOpen] = useState(false);
    const [removed, setRemoved] = useState(false);
    return (
      <>
        <Button>Previous</Button>
        {!removed && <Button onClick={() => setOpen(true)}>Open</Button>}
        <Button>Next</Button>
        <Dialog
          open={open}
          onOpenChange={setOpen}
          title="Edit"
          footer={<Button onClick={() => setRemoved(true)}>Remove opener</Button>}
        />
      </>
    );
  }
  render(
    <DesignProvider locale="en">
      <Example />
    </DesignProvider>,
  );
  await user.click(screen.getByText("Open"));
  await user.click(screen.getByText("Remove opener"));
  await user.keyboard("{Escape}");
  await waitFor(() =>
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Next" })),
  );
});

it("blocks repeat Enter on an enabled button before its native click", () => {
  render(<Button>Confirm</Button>);
  expect(fireEvent.keyDown(screen.getByRole("button"), { key: "Enter", repeat: true })).toBe(false);
});

it("does not commit a numeric draft on an IME confirmation", () => {
  const change = vi.fn();
  render(
    <DesignProvider locale="en">
      <Stepper value={1} max={5} label="Count" onChange={change} />
    </DesignProvider>,
  );
  const field = screen.getByRole("spinbutton");
  fireEvent.change(field, { target: { value: "20" } });
  fireEvent.keyDown(field, { key: "Enter", keyCode: 229 });
  expect(change).not.toHaveBeenCalled();
  fireEvent.keyDown(field, { key: "Enter" });
  expect(change).toHaveBeenCalledWith(5);
});

it("does not propagate a menu pick into the surrounding form", async () => {
  const outer = vi.fn();
  const pick = vi.fn();
  render(
    <DesignProvider locale="en">
      <div
        role="toolbar"
        onKeyDown={(e) => {
          if (e.key === "Enter") outer();
        }}
      >
        <Menu trigger={<Button>Open</Button>} items={[{ label: "One", onSelect: pick }]} />
      </div>
    </DesignProvider>,
  );
  await userEvent.setup().click(screen.getByText("Open"));
  const row = screen.getByRole("menuitem");
  row.focus();
  fireEvent.keyDown(row, { key: "Enter", repeat: true });
  expect(pick).not.toHaveBeenCalled();
  fireEvent.keyDown(row, { key: "Enter" });
  expect(pick).toHaveBeenCalledOnce();
  expect(outer).not.toHaveBeenCalled();
});

it("returns near a menu trigger removed along with its row", async () => {
  const user = userEvent.setup();
  function Rows() {
    const [removed, remove] = useState(false);
    return (
      <>
        {!removed && (
          <Menu
            trigger={<Button>Actions</Button>}
            items={[{ label: "Remove", onSelect: () => remove(true) }]}
          />
        )}
        <Button>Next</Button>
      </>
    );
  }
  render(
    <DesignProvider locale="en">
      <Rows />
    </DesignProvider>,
  );
  screen.getByText("Actions").closest("button")?.focus();
  await user.keyboard("{ArrowDown}");
  await user.click(await screen.findByText("Remove"));
  await waitFor(() =>
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Next" })),
  );
});

it("keeps a held modified Enter from confirming a dialog", () => {
  render(
    <DesignProvider locale="en">
      <Dialog open title="Confirm" onOpenChange={vi.fn()} footer={<Button>Continue</Button>} />
    </DesignProvider>,
  );
  expect(
    fireEvent.keyDown(screen.getByRole("button", { name: "Continue" }), {
      key: "Enter",
      shiftKey: true,
      repeat: true,
    }),
  ).toBe(false);
});

it("does not take focus back from the next field during delayed menu dismissal", async () => {
  const user = userEvent.setup();
  render(
    <DesignProvider locale="en">
      <Menu trigger={<Button>Options</Button>} items={[{ label: "Edit", onSelect: vi.fn() }]} />
      <input aria-label="Destination" />
    </DesignProvider>,
  );
  await user.click(screen.getByText("Options"));
  const item = screen.getByRole("menuitem");
  item.focus();
  vi.useFakeTimers();
  try {
    fireEvent.keyDown(item, { key: "Enter" });
    const input = screen.getByRole("textbox");
    input.focus();
    vi.runOnlyPendingTimers();
    expect(document.activeElement).toBe(input);
  } finally {
    vi.useRealTimers();
  }
});

it("returns to a clicked opener when the browser never focused the button", async () => {
  function Example() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          Launch
        </button>
        <Dialog open={open} onOpenChange={setOpen} title="Edit" footer={<Button>Done</Button>} />
      </>
    );
  }
  render(
    <DesignProvider locale="en">
      <Example />
    </DesignProvider>,
  );
  const opener = screen.getByRole("button", { name: "Launch" });
  // Unlike user.click, dispatching click alone leaves focus on the body, as in WebKit.
  fireEvent.click(opener, { detail: 1 });
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Done" }));
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(document.activeElement).toBe(opener));
});

it("returns to the sheet opener on Escape from a field outside the nonmodal panel", async () => {
  function Page() {
    const [open, setOpen] = useState(false);
    return (
      <DesignProvider locale="en">
        <Button onClick={() => setOpen(true)}>Filter</Button>
        <input aria-label="Source" />
        <Sheet open={open} onOpenChange={setOpen} title="Filters" />
      </DesignProvider>
    );
  }
  const user = userEvent.setup();
  render(<Page />);
  const opener = screen.getByRole("button", { name: "Filter" });
  opener.focus();
  await user.keyboard("{Enter}");
  await screen.findByRole("dialog");
  screen.getByRole("textbox").focus();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(document.activeElement).toBe(opener));
});
