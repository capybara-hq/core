import { defineExtension } from "@capybara-hq/plugin-sdk";

const t = (zh: string, en: string) => ({ zh, en });

/**
 * Test fake of a client extension whose browser code is broken, for the host's isolation (error
 * boundaries, the crash budget, safe mode): component `boom` (`conversation.properties.section`)
 * throws on render, the module-level `events` listener throws on `run.started`, and `empty`
 * (`conversation.empty`) throws on render. No server side beyond the declarations.
 */
export default defineExtension({
  name: "fake-client-broken",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: [],
  ui: [
    {
      id: "boom",
      title: t("崩溃", "Boom"),
      slot: "conversation.properties.section",
      kind: "component",
    },
    { id: "empty", title: t("问候", "Greeting"), slot: "conversation.empty", kind: "component" },
  ],
  permissions: {
    client: {
      purpose: {
        en: "Load client code to test recovery from failed components.",
        zh: "加载客户端代码以测试组件故障恢复。",
      },
    },
    ui: {
      components: [
        {
          covers: ["boom", "empty"],
          purpose: {
            en: "Render failing and empty components to verify UI error boundaries.",
            zh: "渲染故障和空白组件以验证界面错误边界。",
          },
        },
      ],
    },
  },
  setup() {},
});
