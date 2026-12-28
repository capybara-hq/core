import { cleanup, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { Button, DensityContext, DesignProvider, IconButton, Input, Select } from "../src/index";

afterEach(cleanup);

it.each(["dense", "default", "prominent"] as const)(
  "keeps the %s controls aligned in density and keyboard order after closing the list",
  async (density) => {
    const user = userEvent.setup();
    const refresh = vi.fn();
    render(
      <DesignProvider locale="en">
        <DensityContext value={density}>
          <Input aria-label="Filter" />
          <Select aria-label="Status" options={[{ value: "all", label: "All" }]} />
          <IconButton label="Refresh" icon={<span aria-hidden="true">↻</span>} onClick={refresh} />
          <Button variant="danger" disabled>
            Remove
          </Button>
          <Button variant="secondary">Cancel</Button>
        </DensityContext>
      </DesignProvider>,
    );

    const input = screen.getByRole("textbox", { name: "Filter" });
    const status = screen.getByRole("combobox", { name: "Status" });
    const reload = screen.getByRole("button", { name: "Refresh" });
    const remove = screen.getByRole("button", { name: "Remove" });
    const cancel = screen.getByRole("button", { name: "Cancel" });
    for (const control of [input.closest('[data-part="input"]'), status, reload, remove, cancel]) {
      expect(control?.getAttribute("data-density")).toBe(density);
    }

    await user.tab();
    expect(document.activeElement).toBe(input);
    await user.tab();
    expect(document.activeElement).toBe(status);
    await user.keyboard("{ArrowDown}");
    await screen.findByRole("listbox");
    await user.keyboard("{Escape}");
    expect(document.activeElement).toBe(status);
    await user.tab();
    expect(document.activeElement).toBe(reload);
    await user.keyboard(" ");
    expect(refresh).toHaveBeenCalledTimes(1);
    await user.tab();
    expect(document.activeElement).toBe(cancel);
  },
);

it.each(["primary", "secondary", "danger-solid"] as const)(
  "keeps the %s action named and skips it only while busy",
  async (variant) => {
    const user = userEvent.setup();
    const save = vi.fn();
    const actions = (pending: boolean) => (
      <DesignProvider locale="zh">
        <Button loading={pending} variant={variant} onClick={save}>
          确认
        </Button>
        <Button>取消</Button>
      </DesignProvider>
    );
    const { rerender } = render(actions(false));
    const confirm = screen.getByRole("button", { name: "确认" });
    const cancel = screen.getByRole("button", { name: "取消" });
    await user.tab();
    await user.keyboard("{Enter}");
    expect(save).toHaveBeenCalledTimes(1);

    rerender(actions(true));
    expect(screen.getByRole("button", { name: "确认", busy: true })).toBe(confirm);
    await user.click(confirm);
    expect(save).toHaveBeenCalledTimes(1);
    await user.tab();
    expect(document.activeElement).toBe(cancel);

    rerender(actions(false));
    expect(confirm.hasAttribute("aria-busy")).toBe(false);
    expect(document.activeElement).toBe(cancel);
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(confirm);
    await user.keyboard(" ");
    expect(save).toHaveBeenCalledTimes(2);
  },
);
