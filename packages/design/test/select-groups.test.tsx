// Select option groups (spec §6.2 "Option groups"): titled groups of options in the anchored
// wide and compact listboxes; the titles are never options.
import { cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DesignProvider,
  filterMenuEntries,
  Select,
  type SelectChangeEvent,
  type SelectEntry,
} from "../src/index";
import { renderAtClass } from "./width";

const realMatchMedia = window.matchMedia;
afterEach(() => {
  cleanup();
  window.matchMedia = realMatchMedia;
});

const zh = (ui: React.ReactElement) => render(<DesignProvider locale="zh">{ui}</DesignProvider>);

const ACTIONS: SelectEntry[] = [
  { value: "", label: "全部操作" },
  {
    group: "插件",
    options: [
      { value: "plugin", label: "全部插件操作" },
      { value: "plugin.enable", label: "启用插件" },
      { value: "plugin.disable", label: "停用插件" },
    ],
  },
  {
    group: "成员",
    options: [
      { value: "member", label: "全部成员操作" },
      { value: "member.invite", label: "邀请成员" },
    ],
  },
];

/** More than ten options, so the list has its filter. */
const LONG: SelectEntry[] = [
  ...ACTIONS,
  {
    group: "设备",
    options: [
      { value: "device", label: "全部设备操作" },
      { value: "device.create", label: "新建设备" },
      { value: "device.delete", label: "删除设备" },
    ],
  },
  {
    group: "安全",
    options: [
      { value: "security", label: "全部安全操作" },
      { value: "security.token.revoke", label: "撤销访问令牌" },
      { value: "security.password", label: "修改密码" },
    ],
  },
];

function Controlled({
  options = ACTIONS,
  initial = "",
  onChange,
}: {
  options?: SelectEntry[];
  initial?: string;
  onChange?: (e: SelectChangeEvent) => void;
}) {
  const [v, setV] = useState(initial);
  return (
    <Select
      aria-label="操作"
      options={options}
      value={v}
      onChange={(e) => {
        onChange?.(e);
        setV(e.target.value);
      }}
    />
  );
}

describe("Select option groups: the list", () => {
  it("draws each group as a labelled group of options under its title; the trigger shows the option", async () => {
    zh(<Controlled initial="plugin.disable" />);
    const user = userEvent.setup();
    const box = screen.getByRole("combobox", { name: "操作" });
    expect(box.querySelector('[data-current="true"]')?.textContent).toBe("停用插件");
    await user.click(box);
    const list = await screen.findByRole("listbox", { name: "操作" });
    const groups = within(list).getAllByRole("group");
    expect(groups.map((g) => g.getAttribute("aria-labelledby"))).not.toContain(null);
    expect(within(list).getByRole("group", { name: "插件" })).toBe(groups[0]);
    expect(
      within(groups[0] as HTMLElement)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["全部插件操作", "启用插件", "停用插件"]);
    // the titles are menu labels, never options
    const title = within(groups[0] as HTMLElement).getByText("插件");
    expect(title.getAttribute("data-part")).toBe("menu-label");
    expect(title.closest('[role="option"]')).toBeNull();
    expect(
      within(list)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["全部操作", "全部插件操作", "启用插件", "停用插件", "全部成员操作", "邀请成员"]);
    await vi.waitFor(() => expect(document.activeElement?.textContent).toBe("停用插件"));
  });

  it("the arrows skip the titles; a pick inside a group fires the option's value", async () => {
    const onChange = vi.fn();
    zh(<Controlled onChange={onChange} />);
    const user = userEvent.setup();
    screen.getByRole("combobox", { name: "操作" }).focus();
    await user.keyboard("{ArrowDown}");
    await screen.findByRole("listbox");
    await vi.waitFor(() => expect(document.activeElement?.textContent).toBe("全部操作"));
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement?.textContent).toBe("全部插件操作");
    await user.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}");
    expect(document.activeElement?.textContent).toBe("全部成员操作");
    await user.keyboard("{ArrowUp}{Enter}");
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ target: expect.objectContaining({ value: "plugin.disable" }) }),
    );
  });

  it("the typeahead finds options, never a title", async () => {
    zh(
      <Controlled
        initial="a"
        options={[
          { value: "a", label: "alpha" },
          { group: "bravo", options: [{ value: "c", label: "charlie" }] },
        ]}
      />,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("combobox", { name: "操作" }));
    await screen.findByRole("listbox");
    await vi.waitFor(() => expect(document.activeElement?.textContent).toBe("alpha"));
    // the title "bravo" is no item: typing its letter finds nothing and the focus stays
    await user.keyboard("b");
    expect(document.activeElement?.textContent).toBe("alpha");
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("combobox", { name: "操作" }));
    await screen.findByRole("listbox");
    await vi.waitFor(() => expect(document.activeElement?.textContent).toBe("alpha"));
    await user.keyboard("c");
    await vi.waitFor(() => expect(document.activeElement?.textContent).toBe("charlie"));
  });

  it("the filter matches labels and group titles: a matching title keeps its whole group", async () => {
    const onChange = vi.fn();
    zh(<Controlled options={LONG} onChange={onChange} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole("combobox", { name: "操作" }));
    const list = await screen.findByRole("listbox");
    const filter = within(list).getByRole("textbox", { name: "筛选" });
    await vi.waitFor(() => expect(document.activeElement).toBe(filter));
    await user.keyboard("设备");
    expect(
      within(list)
        .getAllByRole("group")
        .map((g) => g.textContent?.slice(0, 2)),
    ).toEqual(["设备"]);
    expect(
      within(list)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["全部设备操作", "新建设备", "删除设备"]);
    await user.clear(filter);
    await user.keyboard("邀请");
    // a label match keeps its group's title over it
    const groups = within(list).getAllByRole("group");
    expect(groups).toHaveLength(1);
    expect(within(groups[0] as HTMLElement).getByText("成员")).toBeTruthy();
    expect(
      within(list)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["邀请成员"]);
    await user.keyboard("{Enter}");
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ target: expect.objectContaining({ value: "member.invite" }) }),
    );
  });

  it("filterMenuEntries keeps a group whole on a title match and drops an empty one", () => {
    const item = (id: string, label: string) =>
      ({ kind: "item", id, label, onSelect: () => {} }) as const;
    const entries = [
      item("all", "全部"),
      { kind: "group" as const, label: "插件", items: [item("p1", "启用"), item("p2", "停用")] },
      { kind: "group" as const, label: "成员", items: [item("m1", "邀请")] },
    ];
    const ids = (q: string) =>
      filterMenuEntries(entries, q).map((e) =>
        e.kind === "group" ? `${e.label}:${e.items.map((i) => i.id).join(",")}` : e.kind,
      );
    expect(ids("插件")).toEqual(["插件:p1,p2"]);
    expect(ids("停用")).toEqual(["插件:p2"]);
    expect(ids("nothing")).toEqual([]);
  });

  it("a form copy holds every option of every group", () => {
    const { container } = zh(
      <form>
        <Select aria-label="操作" name="action" options={ACTIONS} defaultValue="member.invite" />
      </form>,
    );
    const copy = container.querySelector("select") as HTMLSelectElement;
    expect([...copy.options].map((o) => o.value)).toEqual([
      "",
      "plugin",
      "plugin.enable",
      "plugin.disable",
      "member",
      "member.invite",
    ]);
    expect(copy.value).toBe("member.invite");
  });
});

describe("Select option groups on compact", () => {
  it("keeps labelled groups and plain options in one anchored listbox", async () => {
    const user = userEvent.setup();
    renderAtClass(390, <Select aria-label="操作" options={ACTIONS} defaultValue="plugin" />);
    await user.click(screen.getByRole("combobox"));
    const list = await screen.findByRole("listbox", { name: "操作" });
    expect(within(list).getAllByRole("group")).toHaveLength(2);
    const group = within(list).getByRole("group", { name: "插件" });
    expect(
      within(group)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["全部插件操作", "启用插件", "停用插件"]);
    expect(
      within(group).getByRole("option", { name: "全部插件操作" }).getAttribute("aria-selected"),
    ).toBe("true");
  });

  it("matches both group titles and individual labels", async () => {
    const user = userEvent.setup();
    renderAtClass(390, <Select aria-label="操作" options={LONG} />);
    await user.click(screen.getByRole("combobox"));
    const list = await screen.findByRole("listbox");
    const filter = within(list).getByRole("textbox");
    await user.type(filter, "安全");
    expect(within(list).getAllByRole("option")).toHaveLength(3);
    await user.clear(filter);
    await user.type(filter, "删除");
    expect(
      within(list)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["删除设备"]);
    expect(within(list).getByRole("group", { name: "设备" })).toBeTruthy();
  });
});
