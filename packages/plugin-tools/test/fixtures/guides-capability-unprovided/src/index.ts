// Fixture: an extension providing two points whose plugin ships a setup guide for one of them
// (no channel or directory code: pack only needs the static manifest).
import { defineExtension } from "@capybara-hq/plugin-sdk";

export default defineExtension({
  name: "fixture-guides-capability-unprovided",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: ["channel@1", "directory@1"],
  setup() {},
});
