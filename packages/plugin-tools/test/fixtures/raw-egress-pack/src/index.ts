// Fixture: an extension declaring raw network egress with its purpose (packs and checks clean).
import { defineExtension } from "@capybara-hq/plugin-sdk";

export default defineExtension({
  name: "fixture-raw-egress-pack",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: [],
  permissions: {
    fullAccess: {
      rawEgress: {
        purpose: {
          zh: "通过 node:http2 连接推送服务",
          en: "Connects to the push service over node:http2",
        },
      },
    },
  },
  setup() {},
});
