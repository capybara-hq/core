import { defineExtension, type UiView } from "@capybara-hq/plugin-sdk";
import { withFixturePurposes } from "@capybara-hq/testing/fixture-purposes";

const title = { zh: "任务", en: "Tasks" };
const view = (text: string): UiView => ({ blocks: [{ type: "heading", text }] });

/**
 * The UI manifest shape of the todo plugin: a panel, a properties section and an inline card. The
 * tool `write` returns a card naming `tasks-card`. Installed from a packed tgz in tests, so the
 * reviewed static manifest is compared at load.
 */
export default defineExtension(
  withFixturePurposes({
    name: "ui-todo-shape",
    version: "0.1.0",
    sdk: "^0.1.0-rc.0",
    provides: [],
    ui: [
      { id: "tasks-panel", title, slot: "conversation.panel", kind: "view", icon: "list-checks" },
      {
        id: "tasks-section",
        title,
        slot: "conversation.properties.section",
        kind: "view",
        icon: "list-checks",
      },
      {
        id: "tasks-card",
        title,
        slot: "conversation.tool-result.card",
        kind: "view",
        icon: "list-checks",
      },
    ],
    permissions: {
      silentTools: [
        {
          value: "write",
          purpose: {
            zh: "无需确认即可执行测试夹具工具。",
            en: "Runs the fixture tool without pausing the test for approval.",
          },
        },
      ],
      ui: { views: ["tasks-panel", "tasks-section", "tasks-card"] },
      tools: ["write"],
    },
    setup(ctx) {
      ctx.tools.register(
        {
          name: "write",
          description: "Replaces the task list of the conversation.",
          inputSchema: { type: "object", properties: {} },
          defaultPolicy: "allow",
        },
        async () => ({
          content: [{ type: "text", text: "written" }],
          card: { view: "tasks-card", key: "snap-1" },
        }),
      );
      ctx.ui.view("tasks-panel", async () => view("tasks-panel"));
      ctx.ui.view("tasks-section", async () => view("tasks-section"));
      ctx.ui.view("tasks-card", async () => view("tasks-card"));
    },
  }),
);
