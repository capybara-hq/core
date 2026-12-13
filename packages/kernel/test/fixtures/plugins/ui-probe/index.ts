import { defineExtension, type UiRenderArgs, type UiView } from "@capybara-hq/plugin-sdk";
import { withFixturePurposes } from "@capybara-hq/testing/fixture-purposes";

/** 测试观察点（同进程的单副本测试读它）：slow 视图收到的中止信号次数、最近一次 render / action 的参数。 */
export interface UiProbeState {
  aborted: number;
  lastRender?: Omit<UiRenderArgs, "signal">;
  lastAction?: Record<string, unknown>;
}

const state = (): UiProbeState => {
  const g = globalThis as { __uiProbe?: UiProbeState };
  g.__uiProbe ??= { aborted: 0 };
  return g.__uiProbe;
};

const t = (zh: string, en: string) => ({ zh, en });

/** 不带 signal 的参数（可序列化，写进视图给测试核对）。 */
const plain = ({ signal: _signal, ...rest }: UiRenderArgs) => rest;

/**
 * 界面接口测试用插件：
 * - 对话视图 panel（回显参数）、boom（抛错）、slow（一直等到中止信号）、bad（返回非法视图）；
 * - 组织页面视图 orgpage，嵌入应用 board（路由 GET /ui/board）；
 * - panel 的动作：toast / view / bad / boom；orgpage 的动作回一条提示；
 * - 路由 POST /invalidate：按请求体调用 ctx.ui.invalidate（测试从指定副本触发刷新）。
 */
export default defineExtension(
  withFixturePurposes({
    name: "ui-probe",
    version: "0.1.0",
    sdk: "^0.1.0-rc.0",
    provides: [],
    ui: [
      { id: "panel", title: t("面板", "Panel"), slot: "conversation.panel", kind: "view" },
      { id: "boom", title: t("出错", "Boom"), slot: "conversation.panel", kind: "view" },
      { id: "slow", title: t("很慢", "Slow"), slot: "conversation.panel", kind: "view" },
      { id: "bad", title: t("非法", "Bad"), slot: "conversation.panel", kind: "view" },
      { id: "orgpage", title: t("组织页", "Org page"), slot: "org.page", kind: "view" },
      // UI refresh B Task 12: a properties section, and an inline card
      {
        id: "side",
        title: t("侧栏", "Side"),
        slot: "conversation.properties.section",
        kind: "view",
        icon: "chart",
      },
      { id: "card", title: t("卡片", "Card"), slot: "conversation.tool-result.card", kind: "view" },
      {
        id: "board",
        title: t("看板", "Board"),
        slot: "org.page",
        kind: "embed",
        path: "/ui/board",
      },
    ],
    permissions: {
      silentTools: [
        {
          value: "probe",
          purpose: {
            zh: "无需确认即可执行测试夹具工具。",
            en: "Runs the fixture tool without pausing the test for approval.",
          },
        },
      ],
      http: [
        { method: "GET", path: "/ui/board", access: "public" },
        { method: "POST", path: "/invalidate", access: "public" },
      ],
      ui: {
        views: ["panel", "boom", "slow", "bad", "orgpage", "side", "card"],
        embeds: ["board"],
      },
      tools: ["probe"],
    },
    setup(ctx) {
      // the tool's display summary: an invalid one with input.bad (the kernel drops it and warns),
      // else a valid one
      ctx.tools.register(
        {
          name: "probe",
          description: "Probe tool for display summaries.",
          inputSchema: {
            type: "object",
            properties: {
              bad: { type: "boolean" },
              card: { type: "string" },
              cardExtra: { type: "object" },
            },
          },
          defaultPolicy: "allow",
        },
        async (input) => {
          const { bad, card, cardExtra } = input as {
            bad?: boolean;
            card?: string;
            cardExtra?: Record<string, unknown>;
          };
          return {
            content: [{ type: "text", text: "probed" }],
            display: bad
              ? ({ summary: { zh: "", en: "x" } } as never)
              : { summary: { zh: "探测完成", en: "Probe done" } },
            // an inline card under the call (display only); `card` names the view to show
            ...(card !== undefined && { card: { view: card, key: "card-key-zz", ...cardExtra } }),
          };
        },
      );
      ctx.ui.view("panel", async (args): Promise<UiView> => {
        state().lastRender = plain(args);
        return {
          badge: "1/2",
          blocks: [
            { type: "heading", text: `panel ${args.locale}` },
            { type: "code", language: "json", text: JSON.stringify(plain(args)) },
            { type: "actions", buttons: [{ actionId: "toast", label: "Go", payload: { n: 1 } }] },
          ],
        };
      });
      ctx.ui.view("side", async (args): Promise<UiView> => {
        state().lastRender = plain(args);
        return {
          badge: "1/3",
          open: { contribution: "panel" },
          blocks: [{ type: "heading", text: "side" }],
        };
      });
      ctx.ui.view("card", async (args): Promise<UiView> => {
        state().lastRender = plain(args);
        return {
          open: { contribution: "panel", item: "a" },
          blocks: [
            {
              type: "checklist",
              items: [
                {
                  text: "a",
                  status: "pending",
                  id: "a",
                  open: { contribution: "panel", item: "a" },
                },
                // open targets naming no panel of this extension are dropped by the kernel
                { text: "b", status: "pending", open: { contribution: "side" } },
              ],
            },
            {
              type: "keyValue",
              items: [{ label: "k", value: "v", open: { contribution: "nope" } }],
            },
            {
              type: "table",
              columns: [{ key: "c", label: "C" }],
              rows: [{ c: "1" }, { c: "2" }],
              open: [{ contribution: "panel" }, { contribution: "card" }],
            },
          ],
        };
      });
      ctx.ui.view("boom", async () => {
        throw new Error("render exploded with secret detail");
      });
      ctx.ui.view("slow", (args) => {
        // never ends by itself: waits for the kernel's timeout to abort it; records the abort signal
        args.signal.addEventListener("abort", () => {
          state().aborted++;
        });
        return new Promise<UiView>(() => {});
      });
      ctx.ui.view("bad", async () => ({ blocks: [{ type: "marquee", text: "nope" }] }) as never);
      ctx.ui.view("orgpage", async (args) => {
        state().lastRender = plain(args);
        return { blocks: [{ type: "text", markdown: `org ${args.orgId}` }] };
      });
      ctx.ui.action("panel", async (args) => {
        const { signal: _s, ...rest } = args;
        state().lastAction = rest as Record<string, unknown>;
        switch (args.actionId) {
          case "toast":
            return { toast: t("好了", "Done") };
          case "refuse":
            return { toast: t("请登录", "Sign in"), tone: "error" };
          case "bad-tone":
            return { toast: t("请登录", "Sign in"), tone: "warning" } as never;
          case "view":
            return { view: { badge: "2/2", blocks: [{ type: "heading", text: "after" }] } };
          case "bad":
            return { view: { blocks: "not a list" } } as never;
          default:
            throw new Error("action exploded");
        }
      });
      ctx.ui.action("orgpage", async (args) => {
        const { signal: _s, ...rest } = args;
        state().lastAction = rest as Record<string, unknown>;
        return { toast: t("好了", "Done") };
      });
      ctx.http.registerRouter({ "GET /ui/board": async () => new Response("board") });
      ctx.http.registerRouter({
        "POST /invalidate": async (req) => {
          const body = (await req.json()) as {
            orgId: string;
            conversationId?: string;
            contribution: string;
          };
          await ctx.ui.invalidate(body);
          return new Response(null, { status: 204 });
        },
      });
    },
  }),
);
