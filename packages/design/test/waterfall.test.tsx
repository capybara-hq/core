import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DesignProvider,
  formatSpanDuration,
  type Span,
  SpanWaterfall,
  TracePage,
} from "../src/index";

import { renderAtClass } from "./width";

const originalMedia = window.matchMedia;
afterEach(() => {
  cleanup();
  window.matchMedia = originalMedia;
});

const wrap = (ui: React.ReactElement, locale: "zh" | "en" = "zh") =>
  render(<DesignProvider locale={locale}>{ui}</DesignProvider>);

const SPANS: Span[] = [
  { id: "r", kind: "run", label: "run · v3", startMs: 0, durationMs: 4000, status: "ok" },
  {
    id: "s",
    parentId: "r",
    kind: "step",
    label: "step 0",
    startMs: 0,
    durationMs: 4000,
    status: "ok",
  },
  {
    id: "m",
    parentId: "s",
    kind: "model",
    label: "model-fake/fake-1",
    startMs: 0,
    durationMs: 1000,
    status: "ok",
    meta: "↑1,000 ↓100",
  },
  {
    id: "t",
    parentId: "s",
    kind: "tool",
    label: "mcp__fixture__delete_item",
    startMs: 1000,
    durationMs: 3000,
    status: "error",
  },
  {
    id: "w",
    parentId: "t",
    kind: "wait",
    label: "approval",
    startMs: 1000,
    durationMs: null,
    status: "pending",
  },
];

function Controlled({ onSelect }: { onSelect?: (id: string) => void }) {
  const [sel, setSel] = useState<string | null>("m");
  return (
    <SpanWaterfall
      spans={SPANS}
      selectedId={sel}
      onSelect={(id) => {
        setSel(id);
        onSelect?.(id);
      }}
      labels={{ empty: "没有 span" }}
    />
  );
}

function Trace() {
  const [cursor, setCursor] = useState("r");
  const [open, setOpen] = useState<string | null>(null);
  return (
    <TracePage
      header={{ title: "Trace", path: [] }}
      open={open !== null}
      onBack={() => setOpen(null)}
      waterfall={
        <SpanWaterfall
          spans={SPANS}
          selectedId={open ?? cursor}
          onNavigate={setCursor}
          onSelect={setOpen}
          labels={{ empty: "Empty" }}
        />
      }
      detail={<section aria-label="Details">{open}</section>}
    />
  );
}

it("navigates without opening compact details, restores focus on return and selects immediately at 600px", async () => {
  const user = userEvent.setup();
  const { resize } = renderAtClass(599, <Trace />);
  const tree = screen.getByRole("tree");
  const detail = screen.getByRole("region", { name: "Details" });
  const rows = within(tree).getAllByRole("treeitem");
  const active = (i: number) => {
    expect(document.activeElement).toBe(tree);
    expect(tree.getAttribute("aria-activedescendant")).toBe(rows[i]?.id);
    expect(rows[i]?.getAttribute("aria-selected")).toBe("true");
  };
  tree.focus();
  await user.keyboard("{End}{ArrowUp}");
  active(3);
  expect(detail.textContent).toBe("");
  await user.keyboard("{Home}{ArrowDown}");
  active(1);
  expect(detail.textContent).toBe("");
  await user.keyboard("{Enter}");
  expect(detail.textContent).toBe("s");
  expect(document.activeElement).toBe(detail.closest(".cb-trace-detail"));
  await user.keyboard("{Escape}");
  active(1);
  await user.keyboard(" ");
  expect(detail.textContent).toBe("s");
  await user.click(screen.getByRole("button", { name: "返回" }));
  active(1);
  await user.click(within(tree).getByText("approval"));
  expect(detail.textContent).toBe("w");
  await user.keyboard("{Escape}");
  active(4);
  resize(600);
  await user.keyboard("{Home}");
  expect(detail.textContent).toBe("r");
  await user.keyboard("{ArrowDown}{Escape}");
  expect(detail.textContent).toBe("s");
});

it("moves focus with the selected span across widths without stealing unrelated focus", async () => {
  const user = userEvent.setup();
  const { resize } = renderAtClass(
    600,
    <>
      <button type="button">Other</button>
      <Trace />
    </>,
  );
  const tree = screen.getByRole("tree");
  const detail = screen.getByRole("region", { name: "Details" });
  tree.focus();
  await user.keyboard("{ArrowDown}");
  resize(599);
  expect(document.activeElement).toBe(detail.closest(".cb-trace-detail"));
  resize(600);
  expect(document.activeElement).toBe(tree);
  resize(599);
  await user.keyboard("{Escape}");
  expect(detail.textContent).toBe("");
  expect(document.activeElement).toBe(tree);
  resize(600);
  await user.keyboard("{End}");
  const other = screen.getByRole("button", { name: "Other" });
  other.focus();
  resize(599);
  expect(document.activeElement).toBe(other);
  resize(600);
  expect(document.activeElement).toBe(other);
});

describe("SpanWaterfall", () => {
  it("tree 语义：每个 span 一行，层级、选中、状态与耗时", () => {
    const { container } = wrap(<Controlled />);
    const list = screen.getByRole("tree", { name: "Span 瀑布" });
    const rows = within(list).getAllByRole("treeitem");
    expect(rows).toHaveLength(5);
    expect(rows.map((r) => r.getAttribute("aria-level"))).toEqual(["1", "2", "3", "3", "4"]);
    expect(rows[2]?.getAttribute("aria-selected")).toBe("true");
    expect(rows[0]?.getAttribute("aria-selected")).toBe("false");
    // 有子 span 的节点总是展开；叶子不带 aria-expanded
    expect(rows.map((r) => r.getAttribute("aria-expanded"))).toEqual([
      "true",
      "true",
      null,
      "true",
      null,
    ]);
    expect(within(rows[2] as HTMLElement).getByText("model-fake/fake-1")).toBeTruthy();
    expect(within(rows[2] as HTMLElement).getByText("↑1,000 ↓100")).toBeTruthy();
    expect(within(rows[2] as HTMLElement).getByText("1.0s")).toBeTruthy();
    expect(within(rows[3] as HTMLElement).getByText("失败")).toBeTruthy();
    // 等待中的 wait span：待审批，耗时未知
    expect(within(rows[4] as HTMLElement).getByText("待审批")).toBeTruthy();
    expect(within(rows[4] as HTMLElement).getByText("—")).toBeTruthy();
    expect(container.querySelector('[data-kind="wait"][data-open="true"]')).toBeTruthy();
  });

  it("条形按偏移与时长定位（总时长 = 最晚结束）", () => {
    const { container } = wrap(<Controlled />);
    const bar = (id: string) =>
      container.querySelector<HTMLElement>(`[data-span="${id}"] .cb-waterfall-bar`);
    expect(bar("r")?.style.left).toBe("0%");
    expect(bar("r")?.style.width).toBe("100%");
    expect(bar("t")?.style.left).toBe("25%");
    expect(bar("t")?.style.width).toBe("75%");
    // 未结束的 span 延伸到时间轨末端
    expect(bar("w")?.style.left).toBe("25%");
    expect(bar("w")?.style.width).toBe("75%");
  });

  it("点击选中；键盘 ↑ / ↓ / Home / End", async () => {
    const onSelect = vi.fn();
    wrap(<Controlled onSelect={onSelect} />);
    const user = userEvent.setup();
    await user.click(screen.getByText("mcp__fixture__delete_item"));
    expect(onSelect).toHaveBeenLastCalledWith("t");
    const list = screen.getByRole("tree");
    const active = document.getElementById(list.getAttribute("aria-activedescendant") ?? "");
    expect(active?.getAttribute("data-span")).toBe("t");
    list.focus();
    await user.keyboard("{ArrowDown}");
    expect(onSelect).toHaveBeenLastCalledWith("w");
    await user.keyboard("{ArrowDown}");
    expect(onSelect).toHaveBeenLastCalledWith("w");
    await user.keyboard("{Home}");
    expect(onSelect).toHaveBeenLastCalledWith("r");
    await user.keyboard("{ArrowUp}");
    expect(onSelect).toHaveBeenLastCalledWith("r");
    await user.keyboard("{End}");
    expect(onSelect).toHaveBeenLastCalledWith("w");
    await user.keyboard("{ArrowUp}");
    expect(onSelect).toHaveBeenLastCalledWith("t");
  });

  it("空列表显示 labels.empty；英文与自定义名称", () => {
    wrap(
      <SpanWaterfall
        spans={[]}
        selectedId={null}
        onSelect={() => {}}
        labels={{ empty: "Nothing yet" }}
      />,
      "en",
    );
    expect(screen.getByText("Nothing yet")).toBeTruthy();
    // the panel empty state in the waterfall's pane (spec §6.18)
    expect(
      screen
        .getByText("Nothing yet")
        .closest('[data-part="empty-state"]')
        ?.getAttribute("data-size"),
    ).toBe("panel");
    expect(screen.queryByRole("treeitem")).toBeNull();
    cleanup();
    wrap(
      <SpanWaterfall spans={SPANS} selectedId={null} onSelect={() => {}} labels={{ empty: "" }} />,
      "en",
    );
    expect(screen.getByRole("tree", { name: "Span waterfall" })).toBeTruthy();
    cleanup();
    wrap(
      <SpanWaterfall
        label="运行 1"
        spans={SPANS}
        selectedId={null}
        onSelect={() => {}}
        labels={{ empty: "" }}
      />,
    );
    expect(screen.getByRole("tree", { name: "运行 1" })).toBeTruthy();
  });

  it("kind 徽标走 design i18n（中 / 英），可经 labels.kinds 覆盖", () => {
    const { container } = wrap(<Controlled />);
    const kind = (id: string) =>
      container.querySelector(`[data-span="${id}"] .cb-waterfall-kind`)?.textContent;
    expect(["r", "s", "m", "t", "w"].map(kind)).toEqual(["运行", "步骤", "模型", "工具", "等待"]);
    cleanup();
    const en = wrap(<Controlled />, "en").container;
    expect(en.querySelector('[data-span="w"] .cb-waterfall-kind')?.textContent).toBe("wait");
    expect(en.querySelector('[data-span="r"] .cb-waterfall-kind')?.textContent).toBe("run");
    cleanup();
    const custom = wrap(
      <SpanWaterfall
        spans={SPANS}
        selectedId={null}
        onSelect={() => {}}
        labels={{ empty: "", kinds: { model: "LLM" } }}
      />,
    ).container;
    expect(custom.querySelector('[data-span="m"] .cb-waterfall-kind')?.textContent).toBe("LLM");
    expect(custom.querySelector('[data-span="t"] .cb-waterfall-kind')?.textContent).toBe("工具");
  });

  it("耗时格式（spec §7）", () => {
    expect(formatSpanDuration(null)).toBe("—");
    expect(formatSpanDuration(0)).toBe("0ms");
    expect(formatSpanDuration(312)).toBe("312ms");
    expect(formatSpanDuration(6800)).toBe("6.8s");
    expect(formatSpanDuration(41_249)).toBe("41.2s");
    expect(formatSpanDuration(138_000)).toBe("00:02:18");
    expect(formatSpanDuration(3_600_000 + 61_000)).toBe("01:01:01");
  });
});

it("ignores held and composing keys when opening a row", () => {
  const open = vi.fn();
  renderAtClass(
    390,
    <SpanWaterfall
      spans={SPANS}
      selectedId="r"
      onNavigate={vi.fn()}
      onSelect={open}
      labels={{ empty: "" }}
    />,
  );
  const row = screen.getByRole("tree");
  fireEvent.keyDown(row, { key: "Enter", isComposing: true });
  fireEvent.keyDown(row, { key: "Enter", keyCode: 229 });
  fireEvent.keyDown(row, { key: "Enter", repeat: true });
  fireEvent.keyDown(row, { key: " ", repeat: true });
  expect(open).not.toHaveBeenCalled();
  fireEvent.keyDown(row, { key: "Enter" });
  expect(open).toHaveBeenCalledOnce();
});

it("keeps compact details open for composing or held Escape", async () => {
  renderAtClass(390, <Trace />);
  const tree = screen.getByRole("tree");
  tree.focus();
  await userEvent.keyboard("{Enter}");
  const detail = screen.getByRole("region", { name: "Details" });
  const panel = detail.closest(".cb-trace-detail") as HTMLElement;
  expect(document.activeElement).toBe(panel);
  for (const init of [{ keyCode: 229 }, { isComposing: true }, { repeat: true }]) {
    fireEvent.keyDown(panel, { key: "Escape", ...init });
    expect(document.activeElement).toBe(panel);
  }
  await userEvent.keyboard("{Escape}");
  expect(document.activeElement).toBe(tree);
});

it("guards the focused waterfall item after clicking it", async () => {
  const open = vi.fn();
  renderAtClass(
    390,
    <SpanWaterfall
      spans={SPANS}
      selectedId="r"
      onNavigate={vi.fn()}
      onSelect={open}
      labels={{ empty: "" }}
    />,
  );
  const row = screen.getAllByRole("treeitem")[0] as HTMLElement;
  await userEvent.click(row);
  expect(document.activeElement).toBe(row);
  for (const key of ["Enter", " "]) fireEvent.keyDown(row, { key, repeat: true });
  expect(open).toHaveBeenCalledOnce();
  fireEvent.keyDown(row, { key: "Enter" });
  expect(open).toHaveBeenCalledTimes(2);
});
