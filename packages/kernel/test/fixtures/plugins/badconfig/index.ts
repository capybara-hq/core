import { defineExtension, platformOnly } from "@capybara-hq/plugin-sdk";
import { withFixturePurposes } from "@capybara-hq/testing/fixture-purposes";
import { z } from "zod";

/** A required platform-only field: without it the extension waits for configuration. */
export default defineExtension(
  withFixturePurposes({
    name: "badconfig",
    version: "0.1.0",
    sdk: "^0.1.0-rc.0",
    provides: [],
    config: { deployment: z.object({ port: platformOnly(z.number()) }) },
    setup() {},
  }),
);
