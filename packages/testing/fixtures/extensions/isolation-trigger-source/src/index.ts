import {
  defineExtension,
  type TriggerEventDeclaration,
  type TriggerSource,
} from "@capybara-hq/plugin-sdk";

/**
 * Fixture of `@capybara-hq/testing/isolation`: the smallest extension that runs on the isolated
 * tier (`trigger-source@1` is an isolatable point). It declares one event type, `ping.sent`, and
 * admits every account to its subjects. Nothing else: no tools, tables, hooks or UI.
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
  },
  setup(ctx) {
    ctx.provide("trigger-source@1", source);
  },
});
