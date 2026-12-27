import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { type ComponentType, createElement, type ReactElement, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DESIGN_NAMES } from "../src/design.js";
import * as api from "../src/index.js";
import { renderWithFakeHost } from "../src/testing/index.js";

afterEach(cleanup);

const host = (el: ReactElement) => renderWithFakeHost(el, { slot: "org.page" });

describe("forwarded design components", () => {
  it("reveals the reported quota windows on demand", () => {
    host(
      <api.UsageMeter
        label="Week left 7%"
        pct={7}
        remaining
        ringDetails="Week 7%, five hours 60%"
      />,
    );
    const trigger = screen.getByRole("button", { name: "Week left 7%" });
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.click(trigger);
    expect(screen.getByRole("tooltip").textContent).toContain("five hours 60%");
    fireEvent.blur(trigger);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });
  it("forwards selections, descriptions and measured usage through the test host", () => {
    const change = vi.fn();
    host(
      <>
        <api.Checkbox label="Available" checked={false} onChange={change} />
        <api.RadioGroup
          label="Mode"
          value="plan"
          onChange={change}
          options={[
            { value: "plan", label: "Plan" },
            { value: "ask", label: "Ask", description: "Review changes" },
          ]}
        />
        <api.UsageMeter label="Five hours" pct={75} />
      </>,
    );
    fireEvent.click(screen.getByRole("checkbox", { name: "Available" }));
    expect(change).toHaveBeenCalledWith(true);
    fireEvent.click(screen.getByRole("radio", { name: /Ask/ }));
    expect(change).toHaveBeenCalledWith("ask");
    expect(screen.getByText("Review changes")).toBeTruthy();
    expect(screen.getByRole("meter", { name: "Five hours" }).getAttribute("aria-valuenow")).toBe(
      "75",
    );
  });

  it("every design name is an export", () => {
    for (const name of DESIGN_NAMES) expect(api).toHaveProperty(name);
  });

  it("renders every name through the fake host without throwing", () => {
    for (const name of DESIGN_NAMES) {
      if (name === "ViewBlocks") continue;
      const C = (api as unknown as Record<string, ComponentType<Record<string, unknown>>>)[name];
      if (!C) throw new Error(`missing export ${name}`);
      const props: Record<string, unknown> = {
        title: "t",
        label: "l",
        header: { title: "t" },
        columns: [],
        rows: [],
        rowKey: () => "k",
        cards: [],
        options: [],
        value: name === "PrincipalPicker" ? [] : "",
        items: [],
        onChange: () => {},
        onMove: () => {},
        renderCard: () => null,
        open: false,
        onOpenChange: () => {},
        footer: null,
        actionRow: { primary: { label: "p", onSelect: () => {} } },
        nav: [],
        activeNav: "",
        id: "i",
        text: "x",
        name: "n",
        size: 16,
        avatarUrl: null,
        selected: false,
        onSelect: () => {},
        trigger: createElement("button", { type: "button" }, "go"),
        confirmName: "n",
        confirmLabel: "ok",
        onConfirm: () => {},
        description: "d",
      };
      host(createElement(C, props)).unmount();
    }
  });

  it("DataTable lists its rows and opens one", () => {
    const onOpen = vi.fn();
    const view = host(
      <api.DataTable
        label="Items"
        columns={[{ key: "n", header: "Name", cell: (r: { n: string }) => r.n }]}
        rows={[{ n: "a" }, { n: "b" }]}
        rowKey={(r) => r.n}
        onOpen={onOpen}
      />,
    );
    fireEvent.click(screen.getByText("b"));
    expect(onOpen).toHaveBeenCalledWith({ n: "b" });
    view.unmount();
  });

  it("DataTable says its state, lists no rows while loading, and draws empty or noResults", () => {
    const columns = [{ key: "n", header: "Name", cell: (r: { n: string }) => r.n }];
    const rowKey = (r: { n: string }) => r.n;
    const view = host(
      <api.DataTable
        label="States"
        columns={columns}
        rows={[{ n: "a" }]}
        rowKey={rowKey}
        state="loading"
      />,
    );
    const table = () => screen.getByRole("table", { name: "States" });
    expect(table().getAttribute("data-state")).toBe("loading");
    expect(within(table()).queryByText("a")).toBeNull();
    view.unmount();
    const empty = host(
      <api.DataTable
        label="States"
        columns={columns}
        rows={[]}
        rowKey={rowKey}
        empty={{ title: "No items yet" }}
      />,
    );
    expect(table().getAttribute("data-state")).toBe("ready");
    expect(screen.getByText("No items yet")).toBeTruthy();
    empty.unmount();
    const onClear = vi.fn();
    host(
      <api.DataTable
        label="States"
        columns={columns}
        rows={[]}
        rowKey={rowKey}
        empty={{ title: "No items yet" }}
        noResults={{ description: "Nothing matches", onClear }}
      />,
    );
    expect(screen.queryByText("No items yet")).toBeNull();
    expect(screen.getByText("Nothing matches")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it("Tabs call onChange with the tab id", () => {
    const onChange = vi.fn();
    host(
      <api.Tabs
        label="v"
        value="a"
        onChange={onChange}
        items={[
          { id: "a", label: "A" },
          { id: "b", label: "B" },
        ]}
      />,
    );
    fireEvent.click(screen.getByRole("tab", { name: "B" }));
    expect(onChange).toHaveBeenCalledWith("b");
  });

  it("Dialog shows only while open and closes through onOpenChange", () => {
    const onOpenChange = vi.fn();
    const h = host(
      <api.Dialog open title="Edit" footer={<span>foot</span>} onOpenChange={onOpenChange}>
        body
      </api.Dialog>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    h.unmount();
    host(
      <api.Dialog open={false} title="Edit" footer={null} onOpenChange={onOpenChange}>
        body
      </api.Dialog>,
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("Board moves a card through onMove, and canMove refuses", () => {
    const onMove = vi.fn();
    host(
      <api.Board
        columns={[
          { id: "todo", title: "Todo" },
          { id: "done", title: "Done" },
          { id: "locked", title: "Locked" },
        ]}
        cards={[{ id: "c1", columnId: "todo" }]}
        renderCard={(c) => <span>card {c.id}</span>}
        onMove={onMove}
        canMove={(_c, to) => to !== "locked"}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Move c1 to done" }));
    expect(onMove).toHaveBeenCalledWith("c1", "done", 0);
    expect(
      (screen.getByRole("button", { name: "Move c1 to locked" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("PrincipalPicker toggles ids", () => {
    function Probe() {
      const [v, setV] = useState<string[]>([]);
      return (
        <>
          <api.PrincipalPicker
            multiple
            value={v}
            onChange={setV}
            options={[
              { kind: "person", id: "u1", name: "Ann" },
              { kind: "agent", id: "a1", name: "Bot" },
            ]}
          />
          <output>{v.join(",")}</output>
        </>
      );
    }
    host(<Probe />);
    fireEvent.click(screen.getByText("Ann"));
    fireEvent.click(screen.getByText("Bot"));
    expect(screen.getByRole("status").textContent).toBe("u1,a1");
    fireEvent.click(screen.getByText("Ann"));
    expect(screen.getByRole("status").textContent).toBe("a1");
  });

  it("Input and Textarea carry value and onChange", () => {
    const a = vi.fn();
    const b = vi.fn();
    host(
      <>
        <api.Input aria-label="i" value="x" onChange={(e) => a(e.target.value)} />
        <api.Textarea aria-label="t" value="y" onChange={(e) => b(e.target.value)} />
      </>,
    );
    fireEvent.change(screen.getByLabelText("i"), { target: { value: "x2" } });
    fireEvent.change(screen.getByLabelText("t"), { target: { value: "y2" } });
    expect(a).toHaveBeenCalledWith("x2");
    expect(b).toHaveBeenCalledWith("y2");
  });
});

it("forwards card actions and copyable values", () => {
  const open = vi.fn();
  host(
    <api.Card action={{ label: "Details", onSelect: open }}>
      <api.LinkButton href="/new">Open</api.LinkButton>
      <api.CopyCode label="Install" value="example" />
      <api.CopyField label="Path" value="/example" />
    </api.Card>,
  );
  expect(screen.getByRole("link", { name: "Open" }).getAttribute("href")).toBe("/new");
  expect(screen.getByText("example")).toBeTruthy();
  expect(screen.getByText("/example")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Details" }));
  expect(open).toHaveBeenCalledOnce();
});

it("forwards the empty state reason and recovery action to plugin tests", () => {
  const retry = vi.fn();
  host(
    <api.EmptyState
      reason="error"
      text="Unavailable"
      action={{ label: "Retry", variant: "default", onSelect: retry }}
    />,
  );
  expect(
    screen.getByText("Unavailable").closest("[data-reason]")?.getAttribute("data-reason"),
  ).toBe("error");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(retry).toHaveBeenCalledTimes(1);
});

it("opens an item from the URL-selected project page through the fake host", () => {
  function Items() {
    const { project, page } = api.usePageParams();
    const navigate = api.useNavigate();
    return (
      <api.ListPage header={{ title: "Items" }} variant="records">
        <api.DataTable
          label="Items"
          columns={[{ key: "id", header: "Item", cell: (row: string) => row }]}
          rows={[`${project}-${page}`]}
          rowKey={(row) => row}
          pagination={{
            page: Number(page),
            pageSize: 1,
            total: 3,
            onPage: (p) => navigate({ params: { page: String(p) } }),
          }}
          onOpen={(item) => navigate({ params: { item } })}
        />
      </api.ListPage>
    );
  }
  const view = renderWithFakeHost(<Items />, {
    slot: "org.page",
    params: { project: "CAP", page: "2" },
  });
  try {
    const table = screen.getByRole("table", { name: "Items" });
    expect(table.closest('[data-fake-design="ListPage"]')).toBeTruthy();
    fireEvent.click(within(table).getByText("CAP-2"));
    expect(view.navigations).toEqual([{ params: { item: "CAP-2" } }]);
  } finally {
    view.unmount();
  }
});

it("keeps detail help collapsed until the reader expands it", () => {
  const view = host(
    <api.DetailPage header={{ title: "Tracker", status: <api.Badge>Ready</api.Badge> }}>
      <api.Disclosure summary="Permissions">Read project items</api.Disclosure>
    </api.DetailPage>,
  );
  try {
    expect(screen.queryByText("Read project items")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Permissions" }));
    expect(
      screen.getByText("Read project items").closest('[data-fake-design="DetailPage"]'),
    ).toBeTruthy();
  } finally {
    view.unmount();
  }
});
