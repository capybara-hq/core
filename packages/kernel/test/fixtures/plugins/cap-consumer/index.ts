import { defineExtension } from "@capybara-hq/plugin-sdk";

export default defineExtension({
  name: "cap-consumer",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: [],
  requires: ["channel@1"],
  optional: ["directory@1"],
  setup() {},
});
