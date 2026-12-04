import { defineExtension } from "@capybara-hq/plugin-sdk";

/** The final extension in the deferred load chain. */
export default defineExtension({
  name: "chain-top",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  requires: ["counter@2"],
  provides: [],
  setup() {},
});
