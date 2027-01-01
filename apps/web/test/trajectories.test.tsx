import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../messages/en.json";
import zh from "../messages/zh.json";
import { activeNavOf } from "../src/components/shell/nav";
import { type SpanLabels, type TrajectoryRun, trajectorySpans } from "../src/lib/trajectories";
import { bodyOf, json, kernelPage, lastStubRoutes, stubApi } from "./support/api";
import { resetNavigation, router } from "./support/navigation";
import { renderRouteWithCache } from "./support/query";
import { ME } from "./support/render";
import { optionLabels, pickOption } from "./support/select";

vi.mock("../src/i18n/navigation", () => import("./support/navigation"));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));

/** The member list the detail page reads for the starter's name: none unless a test gives some. */
const NO_MEMBERS = { "GET /api/v1/orgs/o1/members/directory": () => json(200, { members: [] }) };

const msgs = { zh, en } as const;

/** 瀑布 span 名称（测试里用英文技术名，页面按语言翻译）。 */
const LABELS: SpanLabels = {
  run: (version) => `run · v${version}`,
  step: (n) => `step ${n}`,
  approval: "approval",
  question: "question",
};
const ORG = "/api/v1/orgs/o1";
const DETAIL = `${ORG}/trajectories/c1`;

/** 管理员以外：agent 负责人（成员）。 */
const OWNER_MEMBER = {
  ...ME,
  memberships: [{ orgId: "o1", slug: "acme", name: "Acme", role: "member" }],
};

const at = (ms: number) => new Date(Date.UTC(2026, 9, 22, 8, 0, 0) + ms).toISOString();
const USAGE = { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 20, cacheWriteTokens: 0 };

/** 一次运行：第 0 步模型失败一次后兜底成功并调用工具（先审批），第 1 步模型回复文本。 */
function run(over: Partial<TrajectoryRun> = {}, cost: number | null = 0.0032): TrajectoryRun {
  const costOf = (amount: number | null, tokens = 1120) => ({
    amounts: amount === null ? {} : { USD: String(amount) },
    unpricedTokens: 0,
    historicalUnknownTokens: amount === null ? tokens : 0,
  });
  return {
    runId: "r1",
    agentVersion: 3,
    triggerAccountId: "a1",
    startedAt: at(0),
    endedAt: at(9000),
    end: { kind: "finished", detail: "completed" },
    steps: [
      {
        step: 0,
        modelCalls: [
          {
            seq: 3,
            step: 0,
            attempt: 0,
            provider: "anthropic",
            model: "claude-x",
            fallback: false,
            startedAt: at(100),
            latencyMs: null,
            outcome: "failed",
            usage: null,
            cost: null,
            request: {
              fromSeq: 1,
              toSeq: 2,
              summarySeq: null,
              systemHash: "h",
              reminderSeqs: [],
              params: {},
              tools: [],
            },
          },
          {
            seq: 4,
            step: 0,
            attempt: 1,
            provider: "model-fake",
            model: "fake-1",
            fallback: true,
            startedAt: at(500),
            latencyMs: 1500,
            outcome: "ok",
            usage: USAGE,
            cost: costOf(cost),
            request: {
              fromSeq: 1,
              toSeq: 2,
              summarySeq: null,
              systemHash: "h",
              reminderSeqs: [],
              params: { temperature: 0.2 },
              tools: [
                { key: "mcp__fixture__delete_item", specHash: "s1" },
                { key: "AskUserQuestion", specHash: "s2" },
              ],
            },
          },
        ],
        toolCalls: [
          {
            callId: "call-1",
            step: 0,
            toolKey: "mcp__fixture__delete_item",
            input: { id: "x1" },
            startedAt: at(4000),
            durationMs: 250,
            result: { content: "deleted x1", isError: false },
            approval: {
              approvalId: "ap1",
              requestedAt: at(2100),
              decision: "approved",
              scope: "once",
              byAccountId: "a1",
              decidedAt: at(4000),
            },
            question: null,
          },
        ],
        text: "",
        stopReason: "tool_use",
      },
      {
        step: 1,
        modelCalls: [
          {
            seq: 9,
            step: 1,
            attempt: 0,
            provider: "model-fake",
            model: "fake-1",
            fallback: false,
            startedAt: at(4300),
            latencyMs: 700,
            outcome: "ok",
            usage: USAGE,
            cost: costOf(cost),
            request: {
              fromSeq: 1,
              toSeq: 8,
              summarySeq: null,
              systemHash: "h",
              reminderSeqs: [],
              params: {},
              tools: [],
            },
          },
        ],
        toolCalls: [],
        text: "Deleted it.",
        stopReason: "end_turn",
      },
    ],
    totals: {
      usage: { inputTokens: 2000, outputTokens: 200, cacheReadTokens: 40, cacheWriteTokens: 0 },
      cost: costOf(cost === null ? null : cost * 2, 2240),
      modelCalls: 3,
      toolCalls: 1,
      durationMs: 9000,
    },
    ...over,
  };
}

/** 成本按界面语言的货币格式（Intl，最多 6 位小数）。 */
const usd = (v: number, locale: string) =>
  new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 6,
    minimumFractionDigits: 0,
  }).format(v);

const detailBody = (
  runs: TrajectoryRun[],
  next: string | null = null,
  people: Record<string, unknown> = {},
) => ({
  conversation: { id: "c1", agentId: "ag1", accountId: "a2", title: "Clean up", kind: "chat" },
  runs,
  people,
  next,
});

beforeEach(() => resetNavigation("/trajectories/c1"));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("trajectorySpans", () => {
  it("层级：run → step → model / tool → wait；偏移相对最早一次运行的开始", () => {
    const second = run({
      runId: "r2",
      startedAt: at(20_000),
      endedAt: null,
      end: null,
      totals: { ...run().totals, durationMs: null },
      steps: [
        {
          step: 0,
          modelCalls: [
            {
              ...(run().steps[1]?.modelCalls[0] as TrajectoryRun["steps"][0]["modelCalls"][0]),
              seq: 20,
              step: 0,
              startedAt: at(20_100),
              latencyMs: null,
              outcome: "pending",
              usage: null,
              cost: null,
            },
          ],
          toolCalls: [],
          text: "",
          stopReason: null,
        },
      ],
    });
    const spans = trajectorySpans([run(), second], LABELS);
    expect(spans.map((s) => [s.id, s.parentId ?? null, s.kind])).toEqual([
      ["run:r1", null, "run"],
      ["step:r1:0", "run:r1", "step"],
      ["model:r1:3", "step:r1:0", "model"],
      ["model:r1:4", "step:r1:0", "model"],
      ["tool:r1:call-1", "step:r1:0", "tool"],
      ["approval:r1:ap1", "tool:r1:call-1", "wait"],
      ["step:r1:1", "run:r1", "step"],
      ["model:r1:9", "step:r1:1", "model"],
      ["run:r2", null, "run"],
      ["step:r2:0", "run:r2", "step"],
      ["model:r2:20", "step:r2:0", "model"],
    ]);
    const by = new Map(spans.map((s) => [s.id, s]));
    expect(by.get("run:r1")).toMatchObject({ startMs: 0, durationMs: 9000, status: "ok" });
    // 步骤：从第一次模型调用开始，到最后一个子 span 结束（工具 4000 + 250）
    expect(by.get("step:r1:0")).toMatchObject({ startMs: 100, durationMs: 4150, status: "ok" });
    expect(by.get("model:r1:3")).toMatchObject({
      startMs: 100,
      durationMs: null,
      status: "error",
      label: "anthropic/claude-x",
    });
    expect(by.get("model:r1:4")).toMatchObject({
      startMs: 500,
      durationMs: 1500,
      status: "ok",
      meta: "↑1,020 ↓100",
    });
    expect(by.get("tool:r1:call-1")).toMatchObject({
      startMs: 4000,
      durationMs: 250,
      status: "ok",
      label: "fixture [delete_item]",
    });
    // 审批等待 = decidedAt − requestedAt
    expect(by.get("approval:r1:ap1")).toMatchObject({
      startMs: 2100,
      durationMs: 1900,
      status: "ok",
    });
    // 进行中的运行：运行、步骤、模型调用都是 pending，时长未知
    expect(by.get("run:r2")).toMatchObject({
      startMs: 20_000,
      durationMs: null,
      status: "pending",
    });
    expect(by.get("step:r2:0")).toMatchObject({
      startMs: 20_100,
      durationMs: null,
      status: "pending",
    });
    expect(by.get("model:r2:20")).toMatchObject({ status: "pending", durationMs: null });
  });

  it("失败 / 中止的运行与出错的工具为 error；未决定的提问在进行中的运行里为 pending", () => {
    const failed = run({ end: { kind: "failed", detail: "model.unavailable" } });
    const base = run().steps[0] as TrajectoryRun["steps"][0];
    const asking = run({
      runId: "r3",
      end: null,
      endedAt: null,
      steps: [
        {
          ...base,
          toolCalls: [
            {
              callId: "q1",
              step: 0,
              toolKey: "AskUserQuestion",
              input: { question: "?" },
              startedAt: at(3000),
              durationMs: null,
              result: null,
              approval: null,
              question: { questionId: "qq", askedAt: at(3000), outcome: null, byAccountId: null },
            },
            {
              callId: "bad",
              step: 0,
              toolKey: "mcp__fixture__delete_item",
              input: {},
              startedAt: at(3500),
              durationMs: 10,
              result: { content: "boom", isError: true },
              approval: null,
              question: null,
            },
          ],
        },
      ],
    });
    const spans = new Map(trajectorySpans([failed, asking], LABELS).map((s) => [s.id, s]));
    expect(spans.get("run:r1")?.status).toBe("error");
    expect(spans.get("tool:r3:q1")).toMatchObject({ status: "pending", durationMs: null });
    expect(spans.get("question:r3:qq")).toMatchObject({ kind: "wait", status: "pending" });
    expect(spans.get("tool:r3:bad")?.status).toBe("error");
    expect(trajectorySpans([], LABELS)).toEqual([]);
  });

  it("已结束的运行里仍为 pending 的模型调用算 error（步骤随之不再 pending）", () => {
    const base = run().steps[1] as TrajectoryRun["steps"][0];
    const ended = run({
      end: { kind: "aborted", detail: "user" },
      steps: [
        {
          ...base,
          modelCalls: [
            {
              ...(base.modelCalls[0] as TrajectoryRun["steps"][0]["modelCalls"][0]),
              latencyMs: null,
              outcome: "pending",
              usage: null,
            },
          ],
        },
      ],
    });
    const spans = new Map(trajectorySpans([ended], LABELS).map((s) => [s.id, s]));
    expect(spans.get("model:r1:9")).toMatchObject({ status: "error", durationMs: null });
    expect(spans.get("step:r1:1")?.status).toBe("error");
  });

  it("span 名称用调用方给的文案", () => {
    const spans = trajectorySpans([run()], {
      run: (v) => `运行 · v${v}`,
      step: (n) => `步骤 ${n}`,
      approval: "审批",
      question: "提问",
    });
    expect(
      spans.filter((s) => s.kind !== "model" && s.kind !== "tool").map((s) => s.label),
    ).toEqual(["运行 · v3", "步骤 0", "审批", "步骤 1"]);
  });
});

describe("轨迹详情（TracePage）", () => {
  it.each(["zh", "en"] as const)(
    "selecting a span switches wrapped details and preserves the audit notice and metrics (%s)",
    async (locale) => {
      const m = msgs[locale].trajectories;
      stubApi({ [`GET ${DETAIL}`]: () => json(200, detailBody([run()])) });
      const { container, calls } = await renderRouteWithCache(
        "/trajectories/c1",
        { ...NO_MEMBERS, ...lastStubRoutes() },
        { locale },
      );
      expect(container.querySelector('[data-template="TracePage"]')).not.toBeNull();
      const list = await screen.findByRole("tree", { name: m.detail.waterfall });
      // By run, never the whole conversation (read on the server)
      expect(calls.find((c) => c.url.startsWith(DETAIL))?.url).toBe(`${DETAIL}?limit=10`);
      expect(screen.getByText(m.detail.audited)).toBeTruthy();
      expect(screen.getByRole("heading", { name: "Clean up" })).toBeTruthy();
      // 页头指标：总 token、成本（估算）、调用数、耗时
      const metrics = container.querySelector('[data-part="stat-cards"]') as HTMLElement;
      const metric = (label: string) =>
        within(metrics).getByText(label).parentElement as HTMLElement;
      // 输入（含缓存读 / 写）+ 输出
      expect(within(metric(m.detail.metrics.tokens)).getByText("2,240")).toBeTruthy();
      expect(within(metric(m.detail.metrics.cost)).getByText(usd(0.0064, locale))).toBeTruthy();
      // 模型调用 3 + 工具调用 1
      expect(within(metric(m.detail.metrics.calls)).getByText("4")).toBeTruthy();
      expect(within(metric(m.detail.metrics.duration)).getByText("9.0s")).toBeTruthy();

      const user = userEvent.setup();
      // 缺省选中最近一次运行
      const detail = () => screen.getByRole("region", { name: m.detail.region });
      const expectWrappedFacts = () => {
        const facts = detail().querySelectorAll('[data-part="key-value"]');
        expect(facts.length).toBeGreaterThan(0);
        for (const table of facts) expect(table.getAttribute("data-wrap")).toBe("true");
      };
      expectWrappedFacts();
      expect(within(detail()).getByText(m.detail.run.title.replace("{id}", "r1"))).toBeTruthy();

      // 模型调用：供应商 / 模型、尝试 / 兜底、token、延迟、成本、参数、工具 key
      await user.click(within(list).getAllByText("model-fake/fake-1")[0] as HTMLElement);
      const d = detail();
      expectWrappedFacts();
      expect(within(d).getByText(m.detail.model.provider)).toBeTruthy();
      expect(within(d).getByText("model-fake")).toBeTruthy();
      expect(within(d).getByText("fake-1")).toBeTruthy();
      expect(within(d).getByText(m.detail.model.attemptValue.replace("{n}", "2"))).toBeTruthy();
      expect(within(d).getByText(m.detail.model.fallbackYes)).toBeTruthy();
      expect(within(d).getByText(m.detail.model.cost)).toBeTruthy();
      expect(within(d).getByText(usd(0.0032, locale))).toBeTruthy();
      expect(within(d).getByText("1.5s")).toBeTruthy();
      expect(within(d).getByText("temperature=0.2")).toBeTruthy();
      expect(within(d).getByText("mcp__fixture__delete_item, AskUserQuestion")).toBeTruthy();

      // 工具调用：参数、结果、耗时、审批链
      await user.click(within(list).getByText("fixture [delete_item]"));
      const tool = detail();
      expectWrappedFacts();
      expect(within(tool).getByText(/"id": "x1"/)).toBeTruthy();
      expect(within(tool).getByText("deleted x1")).toBeTruthy();
      expect(within(tool).getByText("250ms")).toBeTruthy();
      expect(within(tool).getByText(m.detail.tool.decisions.approved)).toBeTruthy();
      expect(within(tool).getByText(m.detail.tool.scopes.once)).toBeTruthy();
      // 步骤：回复正文
      await user.click(within(list).getByText(m.detail.spans.step.replace("{n}", "1")));
      expect(within(detail()).getByText("Deleted it.")).toBeTruthy();
      expectWrappedFacts();
    },
  );

  it.each(["zh", "en"] as const)(
    "policy hook denials show on the tool call and the step (%s)",
    async (locale) => {
      const m = msgs[locale].trajectories;
      const base = run();
      const [s0, s1] = base.steps as [
        TrajectoryRun["steps"][number],
        TrajectoryRun["steps"][number],
      ];
      const denied = run({
        steps: [
          {
            ...s0,
            toolCalls: [
              {
                ...(s0.toolCalls[0] as TrajectoryRun["steps"][number]["toolCalls"][number]),
                startedAt: null,
                durationMs: null,
                result: { content: "blocked", isError: true },
                approval: null,
                hookDenied: { plugin: "guard", reason: "not on weekends", cause: "deny" },
              },
            ],
          },
          {
            ...s1,
            modelHookDenied: {
              plugin: "guard",
              reason: "The guard policy check did not respond in time",
              cause: "timeout",
              attempt: 1,
            },
          },
        ],
      });
      stubApi({ [`GET ${DETAIL}`]: () => json(200, detailBody([denied])) });
      await renderRouteWithCache(
        "/trajectories/c1",
        { ...NO_MEMBERS, ...lastStubRoutes() },
        { locale },
      );
      const list = await screen.findByRole("tree", { name: m.detail.waterfall });
      const detail = () => screen.getByRole("region", { name: m.detail.region });
      const user = userEvent.setup();
      await user.click(within(list).getByText("fixture [delete_item]"));
      // the hook denial is its own titled group under the call's facts, the extension keyed by name
      const hook = within(detail()).getByRole("region", { name: m.detail.hook.title });
      expect(within(hook).getByText(m.detail.hook.plugin, { selector: "dt" })).toBeTruthy();
      expect(within(hook).getByText("guard")).toBeTruthy();
      expect(within(detail()).queryByRole("region", { name: m.detail.tool.approval })).toBeNull();
      expect(within(detail()).getByText(m.detail.hook.causes.deny)).toBeTruthy();
      expect(within(detail()).getByText("not on weekends")).toBeTruthy();
      await user.click(within(list).getByText(m.detail.spans.step.replace("{n}", "1")));
      expect(within(detail()).getByText(m.detail.hook.causes.timeout)).toBeTruthy();
      expect(
        within(detail()).getByText("The guard policy check did not respond in time"),
      ).toBeTruthy();
    },
  );

  it("中文界面：瀑布的 span 名称与 kind 徽标都是中文", async () => {
    stubApi({ [`GET ${DETAIL}`]: () => json(200, detailBody([run()])) });
    const { container } = await renderRouteWithCache(
      "/trajectories/c1",
      { ...NO_MEMBERS, ...lastStubRoutes() },
      { locale: "zh" },
    );
    const list = await screen.findByRole("tree", { name: zh.trajectories.detail.waterfall });
    expect(within(list).getByText("v3")).toBeTruthy();
    expect(within(list).getAllByText("步骤").length).toBeGreaterThan(0);
    expect(within(list).getByText("审批")).toBeTruthy();
    expect(within(list).queryByText("run · v3")).toBeNull();
    const kind = container.querySelector('[data-span="run:r1"] .cb-waterfall-kind');
    expect(kind?.textContent).toBe("运行");
  });

  it.each(["zh", "en"] as const)(
    "shows unpriced token coverage below the trace price in %s",
    async (locale) => {
      const base = run();
      base.totals.cost = { amounts: {}, unpricedTokens: 2240, historicalUnknownTokens: 0 };
      stubApi({ [`GET ${DETAIL}`]: () => json(200, detailBody([base])) });
      const { container } = await renderRouteWithCache(
        "/trajectories/c1",
        {
          ...NO_MEMBERS,
          ...lastStubRoutes(),
        },
        { locale },
      );
      const metrics = within(container.querySelector('[data-part="stat-cards"]') as HTMLElement);
      expect(metrics.getByText(msgs[locale].trajectories.detail.metrics.unknownCost)).toBeTruthy();
      expect(
        metrics.getByText(locale === "zh" ? "2,240 token 未定价" : "2,240 unpriced tokens"),
      ).toBeTruthy();
    },
  );

  it("restores the step on browser back after narrowing an open trace", async () => {
    let compact = false;
    const changes = new Set<() => void>();
    vi.stubGlobal("matchMedia", (query: string) => ({
      media: query,
      get matches() {
        return compact && query === "not all and (min-width: 600px)";
      },
      addEventListener: (_: string, fn: () => void) => changes.add(fn),
      removeEventListener: (_: string, fn: () => void) => changes.delete(fn),
    }));
    window.history.replaceState(null, "", "/trajectories/c1");
    stubApi({ [`GET ${DETAIL}`]: () => json(200, detailBody([run()])) });
    await renderRouteWithCache("/trajectories/c1", { ...NO_MEMBERS, ...lastStubRoutes() });
    const tree = await screen.findByRole("tree");
    const step = within(tree).getAllByRole("treeitem")[1];
    tree.focus();
    await userEvent.setup().keyboard("{ArrowDown}");
    expect(decodeURIComponent(window.location.hash)).toBe(`#span=${step?.dataset.span}`);
    act(() => {
      compact = true;
      for (const notify of [...changes]) notify();
    });
    expect(document.activeElement?.classList.contains("cb-trace-detail")).toBe(true);
    act(() => {
      window.history.replaceState(null, "", "/trajectories/c1");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(document.activeElement).toBe(tree);
    expect(tree.getAttribute("aria-activedescendant")).toBe(step?.id);
  });

  it("keeps compact keyboard navigation usable for an unknown span hash", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      media: query,
      matches: query === "not all and (min-width: 600px)",
      addEventListener() {},
      removeEventListener() {},
    }));
    window.history.replaceState(null, "", "/trajectories/c1#span=missing");
    stubApi({ [`GET ${DETAIL}`]: () => json(200, detailBody([run()])) });
    await renderRouteWithCache("/trajectories/c1", { ...NO_MEMBERS, ...lastStubRoutes() });
    const tree = await screen.findByRole("tree");
    const step = within(tree).getAllByRole("treeitem")[1];
    tree.focus();
    const user = userEvent.setup();
    await user.keyboard("{ArrowDown}");
    expect(tree.getAttribute("aria-activedescendant")).toBe(step?.id);
    expect(window.location.hash).toBe("#span=missing");
    await user.keyboard("{Enter}");
    expect(decodeURIComponent(window.location.hash)).toBe(`#span=${step?.dataset.span}`);
    await user.keyboard("{Escape}");
    expect(document.activeElement).toBe(tree);
    expect(tree.getAttribute("aria-activedescendant")).toBe(step?.id);
  });

  it("labels historical usage without a price", async () => {
    stubApi({ [`GET ${DETAIL}`]: () => json(200, detailBody([run({}, null)])) });
    const { container } = await renderRouteWithCache("/trajectories/c1", {
      ...NO_MEMBERS,
      ...lastStubRoutes(),
    });
    const list = await screen.findByRole("tree", { name: en.trajectories.detail.waterfall });
    // 页头：合计成本未知
    const metrics = container.querySelector('[data-part="stat-cards"]') as HTMLElement;
    const header = within(metrics).getByText(en.trajectories.detail.metrics.cost)
      .parentElement as HTMLElement;
    expect(header.textContent).toContain(
      "Price unavailable (2,240 tokens with unknown historical prices)",
    );
    await userEvent.setup().click(within(list).getAllByText("model-fake/fake-1")[0] as HTMLElement);
    const d = screen.getByRole("region", { name: en.trajectories.detail.region });
    const row = within(d).getByText(en.trajectories.detail.model.cost).parentElement as HTMLElement;
    expect(row.textContent).toContain(
      "Price unavailable (1,120 tokens with unknown historical prices)",
    );
  });

  it("rounds trajectory cost after adding exact totals for the loaded runs", async () => {
    const base = run();
    const totals = {
      ...base.totals,
      cost: { amounts: { USD: "0.00000049" }, unpricedTokens: 10, historicalUnknownTokens: 7 },
    };
    stubApi({
      [`GET ${DETAIL}`]: () =>
        json(
          200,
          detailBody([
            { ...base, totals },
            { ...base, runId: "r2", totals },
          ]),
        ),
    });
    const { container } = await renderRouteWithCache("/trajectories/c1", {
      ...NO_MEMBERS,
      ...lastStubRoutes(),
    });
    const metrics = container.querySelector('[data-part="stat-cards"]') as HTMLElement;
    expect(
      within(metrics).getByText(
        "$0.000001 (20 unpriced tokens · 14 tokens with unknown historical prices)",
      ),
    ).toBeTruthy();
  });

  it("the run's starter shows as a person with their avatar from the response; a departed one reads Former member", async () => {
    stubApi({
      [`GET ${DETAIL}`]: () =>
        json(
          200,
          detailBody([run()], null, {
            a1: { id: "a1", name: "Grace", avatarUrl: "/api/v1/accounts/a1/avatar?v=1" },
          }),
        ),
      // a guest cannot list members: the names do not come from there
      "GET /api/v1/orgs/o1/members/directory": () =>
        json(403, { error: { code: "auth.forbidden", message: "no" } }),
    });
    const first = await renderRouteWithCache("/trajectories/c1", lastStubRoutes());
    const name = await screen.findByText("Grace");
    expect(
      first.container.querySelector('img[src="/api/v1/accounts/a1/avatar?v=1"]'),
    ).not.toBeNull();
    expect(name.textContent).toBe("Grace");
    cleanup();
    stubApi({ [`GET ${DETAIL}`]: () => json(200, detailBody([run()])) });
    await renderRouteWithCache("/trajectories/c1", lastStubRoutes());
    expect(await screen.findByText(en.people.departed)).toBeTruthy();
    expect(screen.queryByText("a1")).toBeNull();
  });

  it("加载更早的运行：带 before 再读一页，拼在前面", async () => {
    const older = run({ runId: "r0", startedAt: at(-60_000), endedAt: at(-50_000) });
    const calls = stubApi({
      [`GET ${DETAIL}?limit=10`]: () => json(200, detailBody([run()], "r1")),
      [`GET ${DETAIL}?limit=10&before=r1`]: () => json(200, detailBody([older], null)),
    });
    await renderRouteWithCache("/trajectories/c1", { ...NO_MEMBERS, ...lastStubRoutes() });
    await screen.findByRole("tree");
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: en.trajectories.detail.loadEarlier }));
    await waitFor(() =>
      expect(within(screen.getByRole("tree")).getAllByText(/^v3$/)).toHaveLength(2),
    );
    // the first page was the server's read
    expect(calls.map((c) => c.url)).toEqual([`${DETAIL}?limit=10&before=r1`]);
    expect(screen.queryByRole("button", { name: en.trajectories.detail.loadEarlier })).toBeNull();
  });

  it.each(["zh", "en"] as const)(
    "运行结束原因走 i18n（%s）：中止原因与失败码；不认识的显示原始码",
    async (locale) => {
      const m = msgs[locale];
      const ended = (r: TrajectoryRun) =>
        stubApi({ [`GET ${DETAIL}`]: () => json(200, detailBody([r])) });
      const region = async () => {
        await screen.findByRole("tree");
        return within(screen.getByRole("region", { name: m.trajectories.detail.region }));
      };
      ended(run({ end: { kind: "aborted", detail: "capped" } }));
      await renderRouteWithCache(
        "/trajectories/c1",
        { ...NO_MEMBERS, ...lastStubRoutes() },
        { locale },
      );
      expect(
        (await region()).getByText(
          `${m.trajectories.detail.run.end.aborted} · ${m.trajectories.endDetail.capped}`,
        ),
      ).toBeTruthy();
      cleanup();
      ended(run({ end: { kind: "failed", detail: "run.provider_error" } }));
      await renderRouteWithCache(
        "/trajectories/c1",
        { ...NO_MEMBERS, ...lastStubRoutes() },
        { locale },
      );
      expect(
        (await region()).getByText(
          `${m.trajectories.detail.run.end.failed} · ${m.errors.run.provider_error}`,
        ),
      ).toBeTruthy();
      cleanup();
      ended(run({ end: { kind: "aborted", detail: "something_new" } }));
      await renderRouteWithCache(
        "/trajectories/c1",
        { ...NO_MEMBERS, ...lastStubRoutes() },
        { locale },
      );
      expect(
        (await region()).getByText(`${m.trajectories.detail.run.end.aborted} · something_new`),
      ).toBeTruthy();
    },
  );

  it("评测对话（kind = eval）不显示「加入评测集」", async () => {
    const body = detailBody([run()]);
    stubApi({
      [`GET ${DETAIL}`]: () =>
        json(200, { ...body, conversation: { ...body.conversation, kind: "eval" } }),
    });
    await renderRouteWithCache("/trajectories/c1", { ...NO_MEMBERS, ...lastStubRoutes() });
    await screen.findByRole("tree");
    expect(screen.queryByRole("button", { name: en.trajectories.addToSet.action })).toBeNull();
  });

  it("非管理员（agent 负责人）看不到「加入评测集」", async () => {
    stubApi({ [`GET ${DETAIL}`]: () => json(200, detailBody([run()])) });
    await renderRouteWithCache(
      "/trajectories/c1",
      { ...NO_MEMBERS, ...lastStubRoutes() },
      { me: OWNER_MEMBER },
    );
    await screen.findByRole("tree");
    expect(screen.queryByRole("button", { name: en.trajectories.addToSet.action })).toBeNull();
  });

  it("no eval set for the agent: the dialog offers 新建评测集 for it, not a disabled 加入", async () => {
    stubApi({
      [`GET ${DETAIL}`]: () => json(200, detailBody([run()])),
      [`GET ${ORG}/eval-sets`]: () => json(200, { sets: [] }),
    });
    await renderRouteWithCache("/trajectories/c1", { ...NO_MEMBERS, ...lastStubRoutes() });
    await screen.findByRole("tree");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: en.trajectories.addToSet.action }));
    const dialog = await screen.findByRole("dialog", { name: en.trajectories.addToSet.title });
    expect(await within(dialog).findByText(en.trajectories.addToSet.noSets)).toBeTruthy();
    const create = within(dialog).getByRole("link", { name: en.trajectories.addToSet.createSet });
    expect(create.getAttribute("href")).toBe("/evals/new?agentId=ag1");
    expect(
      within(dialog).queryByRole("button", { name: en.trajectories.addToSet.submit }),
    ).toBeNull();
  });

  it("管理员把选中的运行加入该 agent 的评测集", async () => {
    const calls = stubApi({
      [`GET ${DETAIL}`]: () => json(200, detailBody([run()])),
      [`GET ${ORG}/eval-sets`]: () =>
        json(200, {
          sets: [
            {
              id: "set-other",
              agentId: "ag2",
              name: "Other",
              description: "",
              rubric: null,
              caseCount: 0,
              createdAt: at(0),
            },
            {
              id: "set-1",
              agentId: "ag1",
              name: "Regression",
              description: "",
              rubric: null,
              caseCount: 2,
              createdAt: at(0),
            },
          ],
        }),
      [`POST ${ORG}/eval-sets/set-1/cases`]: () => json(201, { case: { id: "case-1" } }),
    });
    await renderRouteWithCache("/trajectories/c1", { ...NO_MEMBERS, ...lastStubRoutes() });
    await screen.findByRole("tree");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: en.trajectories.addToSet.action }));
    const dialog = await screen.findByRole("dialog", { name: en.trajectories.addToSet.title });
    const select = within(dialog).getByRole("combobox", { name: en.trajectories.addToSet.set });
    // 只列该 agent 的评测集
    expect(await optionLabels(select, user)).toEqual(["Regression"]);
    await user.click(within(dialog).getByRole("button", { name: en.trajectories.addToSet.submit }));
    await waitFor(() =>
      expect(
        calls.some((c) => c.method === "POST" && c.url === `${ORG}/eval-sets/set-1/cases`),
      ).toBe(true),
    );
    const post = calls.find((c) => c.method === "POST");
    expect(bodyOf(post)).toEqual({ conversationId: "c1", runId: "r1" });
    expect(
      await screen.findByText(en.trajectories.addToSet.added.replace("{name}", "Regression")),
    ).toBeTruthy();
  });

  it("a compact run refused by the kernel shows the eval error's own message", async () => {
    stubApi({
      [`GET ${DETAIL}`]: () => json(200, detailBody([run()])),
      [`GET ${ORG}/eval-sets`]: () =>
        json(200, {
          sets: [
            {
              id: "set-1",
              agentId: "ag1",
              name: "Regression",
              description: "",
              rubric: null,
              caseCount: 2,
              createdAt: at(0),
            },
          ],
        }),
      [`POST ${ORG}/eval-sets/set-1/cases`]: () =>
        json(422, {
          error: {
            code: "eval.compact_not_replayable",
            message: "A manual compaction run has no model step to replay",
          },
        }),
    });
    await renderRouteWithCache("/trajectories/c1", { ...NO_MEMBERS, ...lastStubRoutes() });
    await screen.findByRole("tree");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: en.trajectories.addToSet.action }));
    const dialog = await screen.findByRole("dialog", { name: en.trajectories.addToSet.title });
    await user.click(within(dialog).getByRole("button", { name: en.trajectories.addToSet.submit }));
    // the kernel's code reaches the dialog as the translated reason, not the raw text
    expect(await within(dialog).findByText(en.errors.eval.compact_not_replayable)).toBeTruthy();
  });

  it("a trajectory the kernel hides (404) is the not-found state in the shell", async () => {
    stubApi({
      [`GET ${DETAIL}`]: () =>
        json(404, { error: { code: "trajectory.not_found", message: "Trajectory not found" } }),
    });
    await renderRouteWithCache("/trajectories/c1", { ...NO_MEMBERS, ...lastStubRoutes() });
    expect(screen.getByRole("heading", { level: 1, name: en.notFound.title })).toBeTruthy();
  });
});

describe("the runs list (ListPage)", () => {
  const LIST = `${ORG}/trajectories`;
  const item = (id: string, status: string | null) => ({
    conversationId: id,
    agentId: "ag1",
    agentName: "Helper",
    accountId: "a2",
    title: id === "c1" ? "Clean up" : null,
    updatedAt: at(0),
    lastRun: status === null ? null : { runId: `run-${id}`, status, startedAt: at(0) },
  });

  it("filters by agent and status in the filter row; the head tabs link to the eval sets; a row opens the detail", async () => {
    window.history.replaceState(null, "", "/trajectories");
    resetNavigation("/trajectories");
    const api = stubApi({
      [`GET ${ORG}/agents`]: () =>
        json(200, {
          agents: [
            {
              id: "ag1",
              orgId: "o1",
              ownerAccountId: "a1",
              visibility: "org",
              currentVersion: 1,
              definition: { name: "Helper" },
              updatedAt: at(0),
            },
          ],
        }),
      [`GET ${LIST}`]: () =>
        json(
          200,
          kernelPage([item("c1", "completed"), item("c2", null)], { asOf: at(0), newer: 0 }),
        ),
    });
    const { container, calls } = await renderRouteWithCache("/trajectories", lastStubRoutes(), {
      locale: "zh",
    });
    expect(container.querySelector('[data-template="ListPage"]')).not.toBeNull();
    const table = await screen.findByRole("table", { name: zh.trajectories.title });
    expect(within(table).getByText("Clean up")).toBeTruthy();
    expect(table.closest("[data-framed]")?.getAttribute("data-framed")).toBe("true");
    expect(within(table).getByText(zh.trajectories.untitled)).toBeTruthy();
    expect(within(table).getByText(`${zh.trajectories.status.completed}`)).toBeTruthy();
    const lastList = () => calls.filter((c) => c.url.startsWith(LIST)).at(-1)?.url;
    expect(lastList()).toBe(`${LIST}?page=1&size=20`);
    // One page title "评测与运行" with tabs linking the two routes; no filter rail.
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(zh.trajectories.title);
    expect(
      screen
        .getByRole("link", { name: new RegExp(zh.trajectories.tabs.sets) })
        .getAttribute("href"),
    ).toBe("/evals");
    expect(
      screen
        .getByRole("link", { name: new RegExp(zh.trajectories.tabs.runs) })
        .getAttribute("aria-current"),
    ).toBe("page");

    // A filter writes the address and reads page 1 of the list it names
    const user = userEvent.setup();
    await pickOption(
      screen.getByRole("combobox", { name: zh.trajectories.filters.agent }),
      "Helper",
      user,
    );
    expect(window.location.search).toBe("?agentId=ag1");
    await pickOption(
      screen.getByRole("combobox", { name: zh.trajectories.filters.status }),
      zh.trajectories.status.failed,
      user,
    );
    expect(window.location.search).toBe("?agentId=ag1&status=failed");
    await vi.waitFor(() =>
      expect(api.filter((c) => c.url.startsWith(LIST)).at(-1)?.url).toBe(
        `${LIST}?page=1&size=20&agentId=ag1&status=failed`,
      ),
    );
    expect(router.replace).not.toHaveBeenCalled();
    cleanup();
    window.history.replaceState(null, "", "/trajectories");
    resetNavigation("/trajectories");
    await renderRouteWithCache("/trajectories", lastStubRoutes(), { locale: "zh" });

    await user.click(await screen.findByText("Clean up"));
    expect(router.push).toHaveBeenCalledWith("/trajectories/c1");
  });
});

describe("导航", () => {
  it("轨迹页归在「评测」下", () => {
    expect(activeNavOf("/trajectories")).toBe("evals");
    expect(activeNavOf("/trajectories/c1")).toBe("evals");
  });
});

describe("sub-agent links in the trajectory (phase C)", () => {
  /** A parent run whose only tool call is an `agent` call that dispatched sub-agent ch1. */
  function parentRun(): TrajectoryRun {
    const base = run();
    const [s0, s1] = base.steps as [TrajectoryRun["steps"][number], TrajectoryRun["steps"][number]];
    return {
      ...base,
      steps: [
        {
          ...s0,
          toolCalls: [
            {
              callId: "k1",
              step: 0,
              toolKey: "Agent",
              input: { description: "Scan docs", prompt: "Scan" },
              startedAt: at(4000),
              durationMs: 2000,
              result: { content: "done", isError: false },
              approval: null,
              question: null,
              subagent: {
                subagentId: "ch1",
                childRunId: "run-ch1",
                agentType: "general-purpose",
                resumed: false,
                status: "completed",
              },
            },
          ],
        },
        s1,
      ],
    };
  }

  it("an agent call links to the sub-agent's trajectory", async () => {
    stubApi({ [`GET ${DETAIL}`]: () => json(200, detailBody([parentRun()])) });
    await renderRouteWithCache("/trajectories/c1", { ...NO_MEMBERS, ...lastStubRoutes() });
    const list = await screen.findByRole("tree", { name: en.trajectories.detail.waterfall });
    await userEvent.setup().click(within(list).getByText("Agent"));
    const detail = screen.getByRole("region", { name: en.trajectories.detail.region });
    const link = within(detail).getByRole("link", { name: /general-purpose/ });
    expect(link.getAttribute("href")).toBe("/trajectories/ch1");
    expect(within(detail).getByText(en.subagents.status.completed)).toBeTruthy();
  });

  it("a sub-agent's trajectory links back to its parent and can be added to an eval set", async () => {
    const body = detailBody([run()]);
    stubApi({
      [`GET ${DETAIL}`]: () =>
        json(200, {
          ...body,
          conversation: {
            ...body.conversation,
            kind: "subagent",
            parent: { conversationId: "p1", runId: "pr1", callId: "k1" },
          },
        }),
    });
    await renderRouteWithCache("/trajectories/c1", { ...NO_MEMBERS, ...lastStubRoutes() });
    await screen.findByRole("tree");
    const back = screen.getByRole("link", { name: en.trajectories.parentLink });
    expect(back.getAttribute("href")).toBe("/trajectories/p1");
    expect(screen.getByRole("button", { name: en.trajectories.addToSet.action })).toBeTruthy();
  });
});

describe("a question skipped by a message (reply while a question is pending)", () => {
  function skippedRun(): TrajectoryRun {
    const base = run();
    const [s0, s1] = base.steps as [TrajectoryRun["steps"][number], TrajectoryRun["steps"][number]];
    return {
      ...base,
      steps: [
        {
          ...s0,
          toolCalls: [
            {
              callId: "q1",
              step: 0,
              toolKey: "AskUserQuestion",
              input: { question: "Which env?" },
              startedAt: at(4000),
              durationMs: 2000,
              result: { content: "skipped", isError: false },
              approval: null,
              question: {
                questionId: "qq",
                askedAt: at(4000),
                outcome: "skipped",
                byAccountId: "a1",
                skippedBySeq: 7,
              },
            },
          ],
        },
        s1,
      ],
    };
  }

  it("its wait span is not an error", () => {
    const spans = new Map(trajectorySpans([skippedRun()], LABELS).map((s) => [s.id, s]));
    expect(spans.get("question:r1:qq")).toMatchObject({ kind: "wait", status: "ok" });
  });

  it.each(["zh", "en"] as const)(
    "the question line says the user sent a message and names that message's seq (%s)",
    async (locale) => {
      const m = msgs[locale].trajectories.detail.tool;
      stubApi({ [`GET ${DETAIL}`]: () => json(200, detailBody([skippedRun()])) });
      await renderRouteWithCache(
        "/trajectories/c1",
        { ...NO_MEMBERS, ...lastStubRoutes() },
        { locale },
      );
      const list = await screen.findByRole("tree", {
        name: msgs[locale].trajectories.detail.waterfall,
      });
      await userEvent.setup().click(within(list).getAllByText("AskUserQuestion")[0] as HTMLElement);
      const detail = screen.getByRole("region", {
        name: msgs[locale].trajectories.detail.region,
      });
      expect(m.questionOutcomes.skipped).toBe(
        locale === "zh" ? "已跳过（用户发了消息）" : "Skipped (the user sent a message)",
      );
      expect(within(detail).getByText(m.questionOutcomes.skipped)).toBeTruthy();
      expect(within(detail).getByText(m.skippedBy)).toBeTruthy();
      expect(within(detail).getByText("#7")).toBeTruthy();
    },
  );
});
