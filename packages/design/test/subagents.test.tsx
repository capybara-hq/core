import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type AgentCallState,
  BackgroundTasks,
  DesignProvider,
  SubagentGroup,
  SubagentRow,
  type SubagentRowData,
  SubagentTask,
  subagentRowFromView,
  subagentRowsFromViews,
  subagentStatusOfFinish,
} from "../src/index";

const css = readFileSync(
  resolve(import.meta.dirname, "../src/styles/conversation-page.css"),
  "utf8",
);

afterEach(cleanup);

const wrap = (ui: React.ReactElement, locale: "zh" | "en" = "zh") =>
  render(<DesignProvider locale={locale}>{ui}</DesignProvider>);

const T0 = Date.UTC(2026, 9, 26, 6, 0, 0);
const NOW = T0 + 148_000;

const running: SubagentRowData[] = [
  {
    id: "sa_tree",
    agentType: "调研",
    description: "列出示例文档目录树",
    prompt: "只读地列出文档文件夹「示例项目」下的完整目录树。",
    current: "Bash 列出「02 流程」下的子目录",
    status: "running",
    toolCalls: 20,
    startedAt: T0,
  },
  {
    id: "sa_dedupe",
    agentType: "调研",
    description: "读流程 v12 的去重代码",
    prompt: "读流程 v12 里处理重复收款人的代码，说明去重规则。",
    status: "running",
    toolCalls: 5,
    startedAt: T0 + 100_000,
  },
];

const done: SubagentRowData[] = [
  {
    id: "sa_map",
    agentType: "调研",
    description: "核对映射表里的重复收款人",
    prompt: "核对映射表里的重复收款人。",
    status: "completed",
    toolCalls: 8,
    tokens: 63_400,
    startedAt: T0,
    finishedAt: T0 + 72_000,
  },
  {
    id: "sa_ids",
    agentType: "调研",
    description: "收集流程引用的文档 ID",
    prompt: "收集流程引用的文档 ID。",
    status: "completed",
    toolCalls: 9,
    startedAt: T0 + 30_000,
    finishedAt: T0 + 71_000,
  },
  {
    id: "sa_draft",
    agentType: "起草",
    description: "给财务的确认消息",
    prompt: "起草给财务的确认消息。",
    status: "failed",
    toolCalls: 4,
    tokens: 12_800,
    startedAt: T0 + 93_000,
    finishedAt: T0 + 160_000,
  },
];

const blocks = (root: ParentNode = document) =>
  [...root.querySelectorAll('[data-part="subagent-row"]')] as HTMLElement[];
const statusText = (b: HTMLElement) =>
  b.querySelector('[data-part="subagent-action"]')?.textContent;

describe("SubagentGroup (§6.16.15)", () => {
  it("running: a spinner header naming the count over one row per sub-agent", () => {
    wrap(<SubagentGroup rows={running} onOpen={() => {}} />);
    expect(screen.getByText("正在运行 2 个子智能体")).toBeTruthy();
    // the header's spinner only: a running block shows the pulsing dot instead
    const spinners = screen.getAllByRole("img", { name: "进行中" });
    expect(spinners).toHaveLength(1);
    expect(spinners[0]?.querySelector("svg")?.getAttribute("width")).toBe("16");
    const [tree, dedupe] = blocks();
    expect(tree?.querySelector('[data-part="subagent-name"]')?.textContent).toBe(
      "调研 · 列出示例文档目录树",
    );
    // the prompt is closed until the name is toggled
    expect(tree?.querySelector('[data-part="subagent-prompt"]')).toBeNull();
    expect(statusText(tree as HTMLElement)).toBe("后台运行中：Bash 列出「02 流程」下的子目录");
    expect(statusText(dedupe as HTMLElement)).toBe("后台运行中");
  });

  it("waiting: every active row waits, so no spinner anywhere and the header says what for", () => {
    const rows = running.map((r) => ({
      ...r,
      status: "waiting" as const,
      waiting: "approval" as const,
    }));
    const { container } = wrap(
      <SubagentGroup rows={[...rows, ...done.slice(0, 1)]} onOpen={() => {}} />,
    );
    expect(screen.queryByRole("img", { name: "进行中" })).toBeNull();
    const head = container.querySelector('[data-part="tool-line"]') as HTMLElement;
    expect(within(head).getByText("等待批准")).toBeTruthy();
    expect(within(head).getByText("· 已完成 1 个", { exact: false })).toBeTruthy();
    expect(within(head).queryByText("正在运行", { exact: false })).toBeNull();
    const [first] = blocks();
    expect(first?.querySelector('[data-part="agent-dot"]')?.getAttribute("data-status")).toBe(
      "waiting",
    );
  });

  it("one row running and one waiting: the header keeps its spinner and the count", () => {
    const rows = [running[0], { ...running[1], status: "waiting", waiting: "approval" }];
    wrap(<SubagentGroup rows={rows as SubagentRowData[]} onOpen={() => {}} />);
    expect(screen.getByText("正在运行 2 个子智能体")).toBeTruthy();
    expect(screen.getAllByRole("img", { name: "进行中" })).toHaveLength(1);
  });

  it("a queued sub-agent shows as working in the background", () => {
    wrap(
      <SubagentGroup
        rows={[{ ...(running[1] as SubagentRowData), status: "queued" }]}
        onOpen={() => {}}
      />,
    );
    const [b] = blocks();
    expect(b?.querySelector('[data-part="agent-dot"]')?.getAttribute("data-status")).toBe(
      "running",
    );
    expect(statusText(b as HTMLElement)).toBe("后台运行中");
  });

  it("done: a collapsed header with the failure count in fail and the totals", async () => {
    wrap(<SubagentGroup rows={done} onOpen={() => {}} />);
    const head = screen.getByRole("button", { name: /3 个子智能体已完成/ });
    expect(head.getAttribute("aria-expanded")).toBe("false");
    const fail = within(head).getByText("（1 个失败）");
    expect(fail.getAttribute("data-part")).toBe("fail-word");
    // totals: 21 calls, from the first start to the last finish (2:40)
    expect(head.textContent).toContain("共 21 次调用 · 2 分 40 秒");
    expect(blocks()).toHaveLength(0);
    await userEvent.click(head);
    expect(head.getAttribute("aria-expanded")).toBe("true");
    const [map, ids, draft] = blocks();
    expect(statusText(map as HTMLElement)).toBe("完成 · 1 分 12 秒 · 63.4k tokens");
    expect(statusText(ids as HTMLElement)).toBe("完成 · 41 秒");
    expect(statusText(draft as HTMLElement)).toBe("失败 · 1 分 07 秒 · 12.8k tokens");
  });

  it("a finished call's time is its exact duration when known", async () => {
    const row = { ...(done[0] as SubagentRowData), durationMs: 65_000 };
    wrap(<SubagentGroup rows={[row]} onOpen={() => {}} defaultOpen />);
    expect(statusText(blocks()[0] as HTMLElement)).toBe("完成 · 1 分 05 秒 · 63.4k tokens");
  });

  it("no failure count when nothing failed", () => {
    wrap(<SubagentGroup rows={done.slice(0, 2)} onOpen={() => {}} />);
    expect(screen.queryByText(/个失败/)).toBeNull();
  });

  it("a stopped sub-agent says so, not as a failure", () => {
    wrap(
      <SubagentGroup
        rows={[{ ...(done[0] as SubagentRowData), status: "aborted" }]}
        onOpen={() => {}}
        defaultOpen
      />,
    );
    expect(statusText(blocks()[0] as HTMLElement)).toBe("已停止 · 1 分 12 秒 · 63.4k tokens");
  });

  it("a row's button opens that sub-agent", async () => {
    const onOpen = vi.fn();
    wrap(<SubagentGroup rows={running} onOpen={onOpen} />);
    const second = blocks()[1] as HTMLElement;
    await userEvent.click(within(second).getByRole("button", { name: "在智能体图中查看" }));
    expect(onOpen).toHaveBeenCalledWith("sa_dedupe");
  });

  it("a refused row (no child) has its reason and no open action; a foreground row no 后台", () => {
    wrap(
      <SubagentGroup
        rows={[
          {
            ...(done[2] as SubagentRowData),
            openable: false,
            refusal: "Subagent limit reached.",
          },
          { ...(running[0] as SubagentRowData), background: false },
        ]}
        onOpen={() => {}}
        defaultOpen
      />,
    );
    const [refused, fg] = blocks();
    expect(statusText(refused as HTMLElement)).toBe("失败 · Subagent limit reached.");
    expect(
      within(refused as HTMLElement).queryByRole("button", { name: "在智能体图中查看" }),
    ).toBeNull();
    expect(statusText(fg as HTMLElement)).toBe("运行中：Bash 列出「02 流程」下的子目录");
  });

  it("onOpenMap: an Agent map link at the end of the header, beside the toggle", async () => {
    const onOpenMap = vi.fn();
    const { unmount } = wrap(
      <SubagentGroup rows={running} onOpen={() => {}} onOpenMap={onOpenMap} />,
    );
    const line = document.querySelector('[data-part="tool-line"]') as HTMLElement;
    await userEvent.click(within(line).getByRole("button", { name: "智能体图" }));
    expect(onOpenMap).toHaveBeenCalledTimes(1);
    unmount();
    wrap(<SubagentGroup rows={done} onOpen={() => {}} onOpenMap={onOpenMap} />);
    const head = screen.getByRole("button", { name: /3 个子智能体已完成/ });
    const link = screen.getByRole("button", { name: "智能体图" });
    // never nested in the toggle; the toggle still opens the group
    expect(head.contains(link)).toBe(false);
    await userEvent.click(link);
    expect(onOpenMap).toHaveBeenCalledTimes(2);
    expect(head.getAttribute("aria-expanded")).toBe("false");
    await userEvent.click(head);
    expect(head.getAttribute("aria-expanded")).toBe("true");
  });

  it("without onOpenMap there is no map link", () => {
    wrap(<SubagentGroup rows={done} onOpen={() => {}} />);
    expect(screen.queryByRole("button", { name: "智能体图" })).toBeNull();
  });

  it("prompts listed in defaultExpanded start open", () => {
    wrap(<SubagentGroup rows={running} onOpen={() => {}} defaultExpanded={["sa_dedupe"]} />);
    const [first, second] = blocks();
    expect(first?.querySelector('[data-part="subagent-prompt"]')).toBeNull();
    expect(second?.querySelector('[data-part="subagent-prompt"]')).not.toBeNull();
  });

  it("en copy", () => {
    wrap(<SubagentGroup rows={running} onOpen={() => {}} />, "en");
    expect(screen.getByText("2 subagents running")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "View in agent map" })).toHaveLength(2);
  });
});

describe("SubagentRow (§6.16.15)", () => {
  const prompt = "只读地核对供应商发票与付款记录。\n不要修改任何文件。";
  const row = (
    state: AgentCallState,
    o: { onOpen?: () => void; prompt?: string; defaultExpanded?: boolean } = {},
  ) => (
    <SubagentRow
      agentType="Explore"
      description="核对发票"
      {...(o.prompt !== undefined ? { prompt: o.prompt } : { prompt })}
      state={state}
      {...(o.onOpen ? { onOpen: o.onOpen } : {})}
      {...(o.defaultExpanded ? { defaultExpanded: true } : {})}
    />
  );
  const line = () => document.querySelector('[data-part="subagent-line"]') as HTMLElement;

  /** jsdom lays nothing out: make every element report a box taller than it shows. */
  const overflowing = (on: boolean) => {
    const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
    for (const [key, value] of [
      ["scrollHeight", on ? 120 : 40],
      ["clientHeight", 40],
    ] as const) {
      Object.defineProperty(proto, key, { configurable: true, get: () => value });
    }
  };
  afterEach(() => {
    const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
    delete proto.scrollHeight;
    delete proto.clientHeight;
  });

  it("one line: dot, kind muted and name 600, the toggle with a chevron, the action, the button", () => {
    wrap(row({ status: "running", current: "Bash 运行核对脚本" }, { onOpen: () => {} }));
    const l = line();
    expect(l.querySelector('[data-part="agent-dot"]')?.getAttribute("data-status")).toBe("running");
    const toggle = within(l).getByRole("button", { name: /Explore\s*·\s*核对发票/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.querySelector("svg")).not.toBeNull();
    expect(l.querySelector('[data-part="subagent-action"]')?.textContent).toBe(
      "后台运行中：Bash 运行核对脚本",
    );
    expect(within(l).getByRole("button", { name: "在智能体图中查看" })).toBeTruthy();
    // closed: no prompt box
    expect(document.querySelector('[data-part="subagent-prompt"]')).toBeNull();
  });

  it("the toggle opens the prompt in one panel box with its label, and closes it", async () => {
    wrap(row({ status: "running" }, { onOpen: () => {} }));
    const toggle = screen.getByRole("button", { name: /Explore\s*·\s*核对发票/ });
    await userEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const box = document.querySelector('[data-part="subagent-prompt"]') as HTMLElement;
    expect(toggle.getAttribute("aria-controls")).toBe(box.id);
    expect(box.querySelector('[data-part="subagent-prompt-label"]')?.textContent).toBe("任务提示");
    expect(box.querySelector('[data-part="subagent-prompt-text"]')?.textContent).toBe(prompt);
    await userEvent.click(toggle);
    expect(document.querySelector('[data-part="subagent-prompt"]')).toBeNull();
  });

  it("a row without a prompt has a plain label and no toggle", () => {
    wrap(row({ status: "running" }, { prompt: "" }));
    expect(screen.queryByRole("button", { name: /Explore\s*·\s*核对发票/ })).toBeNull();
    expect(line().querySelector('[data-part="subagent-name"]')?.textContent).toBe(
      "Explore · 核对发票",
    );
  });

  it("the prompt is clamped to four lines and the toggle shows only on overflow (measured)", async () => {
    overflowing(true);
    wrap(row({ status: "running" }, { defaultExpanded: true }));
    const text = document.querySelector('[data-part="subagent-prompt-text"]') as HTMLElement;
    expect(text.dataset.clamped).toBe("true");
    expect(css).toMatch(
      /\.cb-subline-prompt-text\[data-clamped="true"\] \{[^}]*-webkit-line-clamp: 4;/,
    );
    const more = screen.getByRole("button", { name: "展开" });
    expect(more.getAttribute("aria-expanded")).toBe("false");
    expect(more.getAttribute("aria-controls")).toBe(text.id);
    await userEvent.click(more);
    expect(text.dataset.clamped).toBe("false");
    const less = screen.getByRole("button", { name: "收起" });
    expect(less.getAttribute("aria-expanded")).toBe("true");
    await userEvent.click(less);
    expect(text.dataset.clamped).toBe("true");
  });

  it("a prompt that fits has no show-more link", () => {
    overflowing(false);
    wrap(row({ status: "running" }, { defaultExpanded: true }));
    expect(screen.queryByRole("button", { name: "展开" })).toBeNull();
  });

  it("the row's button and the prompt's link both call onOpen", async () => {
    const onOpen = vi.fn();
    wrap(
      row({ status: "completed", durationMs: 1000, tokens: 10 }, { onOpen, defaultExpanded: true }),
    );
    const buttons = screen.getAllByRole("button", { name: "在智能体图中查看" });
    expect(buttons).toHaveLength(2);
    for (const b of buttons) await userEvent.click(b);
    expect(onOpen).toHaveBeenCalledTimes(2);
  });

  it("ended states: status words, time and tokens at the row's end", () => {
    const text = () => line().querySelector('[data-part="subagent-action"]') as HTMLElement;
    const { rerender } = wrap(
      row({ status: "completed", durationMs: 985_000, tokens: 266_500, current: "x" }),
    );
    expect(text().textContent).toBe("完成 · 16 分 25 秒 · 266.5k tokens");
    rerender(
      <DesignProvider locale="zh">
        {row({ status: "failed", durationMs: 192_000, tokens: 30_400 })}
      </DesignProvider>,
    );
    expect(text().textContent).toBe("失败 · 3 分 12 秒 · 30.4k tokens");
    expect(within(text()).getByText("失败").dataset.part).toBe("fail-word");
    rerender(<DesignProvider locale="zh">{row({ status: "limit" })}</DesignProvider>);
    expect(within(text()).getByText("已达上限").dataset.part).toBe("limit-word");
    rerender(
      <DesignProvider locale="zh">
        {row({ status: "aborted", durationMs: 41_000, tokens: 950 })}
      </DesignProvider>,
    );
    expect(text().textContent).toBe("已停止 · 41 秒 · 950 tokens");
    rerender(
      <DesignProvider locale="zh">{row({ status: "waiting", current: "Bash x" })}</DesignProvider>,
    );
    expect(text().textContent).toBe("后台等待中：Bash x");
    expect(line().querySelector('[data-part="agent-dot"]')?.getAttribute("data-status")).toBe(
      "waiting",
    );
  });

  it("a refused call: its reason at the end (whole text as tooltip) and no button", () => {
    wrap(row({ status: "failed", refusal: 'Unknown subagent_type "nope".\nMore' }));
    const text = line().querySelector('[data-part="subagent-action"]') as HTMLElement;
    expect(text.textContent).toBe('失败 · Unknown subagent_type "nope".');
    expect(text.getAttribute("title")).toBe('Unknown subagent_type "nope".\nMore');
    expect(screen.queryByRole("button", { name: "在智能体图中查看" })).toBeNull();
  });

  it("speaks English", async () => {
    overflowing(true);
    wrap(
      row({ status: "running", current: "Bash x" }, { onOpen: () => {}, defaultExpanded: true }),
      "en",
    );
    expect(line().querySelector('[data-part="subagent-action"]')?.textContent).toBe(
      "Working in the background: Bash x",
    );
    expect(screen.getAllByRole("button", { name: "View in agent map" })).toHaveLength(2);
    expect(document.querySelector('[data-part="subagent-prompt-label"]')?.textContent).toBe(
      "Task prompt",
    );
    expect(screen.getByRole("button", { name: "Show more" })).toBeTruthy();
  });

  it("compact: the action takes the second line, the open button stays on the first", () => {
    const compact = css.slice(
      css.indexOf("@media not all and (min-width: 600px)", css.indexOf(".cb-subline")),
    );
    expect(compact).toMatch(/\.cb-subline-action \{[^}]*grid-row: 2;/);
    expect(compact).toMatch(/\.cb-subline > \.cb-icon-btn \{[^}]*grid-row: 1;/);
    expect(css).toMatch(/\.cb-subline-toggle \{\s*min-height: var\(--cb-touch-hit\);/);
  });
});

describe("SubagentTask", () => {
  it("draws the task block and the agent · model · tools line", () => {
    const { container } = wrap(
      <SubagentTask text="列出目录树" agent="研究助手" model="opus 5.5" tools="只读工具" />,
    );
    const task = container.querySelector('[data-part="subagent-task"]');
    expect(task?.textContent).toContain("提示词 · 上级智能体派出");
    expect(task?.textContent).toContain("列出目录树");
    expect(screen.getByText("研究助手 · 子智能体 · opus 5.5 · 只读工具")).toBeTruthy();
  });

  it("an org agent's name links to the agent; a template's name is plain", () => {
    const { unmount } = wrap(
      <SubagentTask
        text="t"
        agent="研究助手"
        agentHref="/agents/a1"
        model="opus 5.5"
        tools="只读工具"
      />,
    );
    const link = screen.getByRole("link", { name: "研究助手" });
    expect(link.getAttribute("href")).toBe("/agents/a1");
    expect(link.closest('[data-part="subagent-meta"]')?.textContent).toBe(
      "研究助手 · 子智能体 · opus 5.5 · 只读工具",
    );
    unmount();
    wrap(<SubagentTask text="t" agent="研究助手" model="m" tools="" />);
    expect(screen.queryByRole("link")).toBeNull();
  });
});

describe("BackgroundTasks", () => {
  it("stop buttons are named after the task; completed opens the newest", async () => {
    const onStop = vi.fn();
    const onOpen = vi.fn();
    wrap(
      <BackgroundTasks
        items={[
          {
            kind: "subagent",
            id: "sa_tree",
            name: "列出示例文档目录树",
            status: "running",
            startedAt: T0,
          },
          {
            kind: "subagent",
            id: "sa_done",
            name: "核对映射表",
            status: "completed",
            startedAt: T0,
            finishedAt: T0 + 1000,
          },
        ]}
        now={NOW}
        onStop={onStop}
        onOpen={onOpen}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "停止「列出示例文档目录树」" }));
    expect(onStop).toHaveBeenCalledWith("sa_tree");
    await userEvent.click(screen.getByRole("button", { name: "列出示例文档目录树" }));
    expect(onOpen).toHaveBeenCalledWith("sa_tree");
    await userEvent.click(screen.getByRole("button", { name: /已完成 1 项/ }));
    expect(onOpen).toHaveBeenCalledWith("sa_done");
  });
});

describe("phase C shapes (sub-agents spec §14)", () => {
  const view = (over: Record<string, unknown> = {}) => ({
    id: "cnv_child_1",
    agentType: "general-purpose",
    description: "列出目录树",
    status: "running" as const,
    toolCalls: 3,
    startedAt: "2026-10-26T06:00:00.000Z",
    finishedAt: null,
    usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
    pendingApprovalIds: [],
    pendingQuestionIds: [],
    ...over,
  });

  it("maps a SubagentView to a row", () => {
    expect(subagentRowFromView(view())).toEqual({
      id: "cnv_child_1",
      agentType: "general-purpose",
      description: "列出目录树",
      status: "running",
      toolCalls: 3,
      startedAt: T0,
    });
    const r = subagentRowFromView(
      view({ status: "completed", finishedAt: "2026-10-26T06:01:12.000Z" }),
    );
    expect(r.finishedAt).toBe(T0 + 72_000);
  });

  it("a waiting view with a pending approval waits for an approval", () => {
    expect(
      subagentRowFromView(view({ status: "waiting", pendingApprovalIds: ["apr_1"] })).waiting,
    ).toBe("approval");
    expect(
      subagentRowFromView(view({ status: "waiting", pendingQuestionIds: ["q_1"] })).waiting,
    ).toBe("input");
    // every open question a watched wait: its own word; one ordinary question keeps "input"
    const watched = view({
      status: "waiting",
      pendingQuestionIds: ["q_1"],
      watchedQuestionIds: ["q_1"],
    });
    expect(subagentRowFromView(watched).waiting).toBe("watch");
    expect(subagentRowFromView({ ...watched, pendingQuestionIds: ["q_1", "q_2"] }).waiting).toBe(
      "input",
    );
  });

  it("progress raises the call count of a running row", () => {
    const [r] = subagentRowsFromViews([view()], { cnv_child_1: { toolCalls: 7, step: 3 } });
    expect(r?.toolCalls).toBe(7);
  });

  it("orders rows by child creation (the API lists newest first)", () => {
    const rows = subagentRowsFromViews([
      view({ id: "c3" }),
      view({ id: "c2" }),
      view({ id: "c1" }),
    ]);
    expect(rows.map((r) => r.id)).toEqual(["c1", "c2", "c3"]);
  });

  it("subagent_finished statuses fold into the view's", () => {
    expect(subagentStatusOfFinish("completed")).toBe("completed");
    expect(subagentStatusOfFinish("aborted")).toBe("aborted");
    // a limit is not a failure: the child handed back what it had
    for (const s of ["max_steps", "max_duration", "budget"] as const)
      expect(subagentStatusOfFinish(s)).toBe("limit");
    for (const s of ["failed", "timed_out"] as const)
      expect(subagentStatusOfFinish(s)).toBe("failed");
  });
});
