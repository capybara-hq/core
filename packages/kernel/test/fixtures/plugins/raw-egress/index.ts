import { defineExtension } from "@capybara-hq/plugin-sdk";
import { withFixturePurposes } from "@capybara-hq/testing/fixture-purposes";

/** Legacy approval of raw egress: a full-access declaration with its purpose. */
export default defineExtension(
  withFixturePurposes({
    name: "raw-egress",
    version: "0.1.0",
    sdk: "^0.1.0-rc.0",
    provides: [],
    permissions: {
      fullAccess: {
        rawEgress: {
          purpose: {
            zh: "通过 node:http 访问 Docker Engine",
            en: "Talks to the Docker Engine over node:http",
          },
        },
      },
    },
    setup() {},
  }),
);
