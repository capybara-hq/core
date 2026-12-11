import {
  defineExtension,
  type TriggerEventDeclaration,
  type TriggerSource,
} from "@capybara-hq/plugin-sdk";

/**
 * Fixture of `@capybara-hq/testing/isolation`: a small extension that runs on the isolated tier
 * (`trigger-source@1` is an isolatable point). It declares one event type, `ping.sent`, and admits
 * every account to its subjects. Its `org.page` view `notify` has one UI action: it posts a
 * personal inbox item `ping` to the person who clicked, in the clicked org (title `payload.title`,
 * default `Ping`; one item per `payload.nonce`), so a test can make a real kernel event (an inbox
 * item, which pushes) through the public UI action route.
 * No tools, tables or hooks.
 */

// capybara:allow-module-state a read-only constant list
const EVENTS: TriggerEventDeclaration[] = [
  { type: "ping.sent", name: { zh: "已发送 ping", en: "Ping sent" }, directed: false, facts: {} },
];

const source: TriggerSource = {
  events: () => EVENTS,
  async visible({ accountIds }) {
    return accountIds;
  },
};

export default defineExtension({
  name: "isolation-trigger-source",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: [
    {
      value: "trigger-source@1",
      purpose: {
        en: "Declare one fixture event so the isolated harness has a provider to place.",
        zh: "声明一个测试事件，使隔离测试工具有一个可放置的提供者。",
      },
    },
  ],
  ui: [{ id: "notify", title: { zh: "通知", en: "Notify" }, slot: "org.page", kind: "view" }],
  permissions: {
    triggers: {
      emit: [
        {
          covers: ["ping.sent"],
          purpose: {
            en: "Publish the fixture ping event for isolated harness tests.",
            zh: "为隔离测试工具发布测试 ping 事件。",
          },
        },
      ],
    },
    inbox: {
      purpose: {
        en: "Post a fixture ping to the clicking person's inbox for push tests.",
        zh: "向点击者的收件箱发送测试提醒，用于推送测试。",
      },
    },
    ui: {
      views: [
        {
          value: "notify",
          purpose: {
            en: "Render the fixture page whose button posts the inbox ping.",
            zh: "渲染测试页面，其按钮会发送收件箱提醒。",
          },
        },
      ],
    },
  },
  setup(ctx) {
    ctx.provide("trigger-source@1", source);
    ctx.ui.view("notify", async () => ({
      blocks: [{ type: "actions", buttons: [{ actionId: "ping", label: "Ping" }] }],
    }));
    ctx.ui.action("notify", async (args) => {
      const orgId = "orgId" in args ? args.orgId : undefined;
      const accountId = "accountId" in args ? args.accountId : undefined;
      if (!orgId || !accountId) throw new Error("an org action only");
      const payload = (
        typeof args.payload === "object" && args.payload !== null ? args.payload : {}
      ) as { nonce?: unknown; title?: unknown };
      const nonce = typeof payload.nonce === "string" ? payload.nonce : "0";
      const title = typeof payload.title === "string" ? payload.title : "Ping";
      await ctx.inbox.post(
        { orgId, accountId, kind: "ping", title },
        { idempotencyKey: `ping-${accountId}-${nonce}` },
      );
      return { toast: { zh: "已发送", en: "Sent" } };
    });
  },
});
