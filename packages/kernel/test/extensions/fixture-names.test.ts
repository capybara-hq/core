import {
  attachFixtureDatabase,
  detachFixtureDatabase,
  registeredTestExtensionNames,
  registerTestExtensionNames,
} from "@capybara-hq/testing/fixture-names";
import { describe, expect, it } from "vitest";
import { pluginTgz } from "../helpers/plugin-packages.js";

describe("fixture extension name registry", () => {
  it("records valid extension names from pluginTgz and provisions attached disposable databases", async () => {
    const provisioned: string[] = [];
    const url = "postgres://unit-test/fixture-names-active";
    let disposable = true;
    attachFixtureDatabase(url, {
      isDisposable: () => disposable,
      provision: async (names) => {
        provisioned.push(...names);
      },
    });
    try {
      await pluginTgz({ manifest: { name: "unit-reg-demo" }, extension: {} });
      expect(registeredTestExtensionNames().has("unit-reg-demo")).toBe(true);
      expect(provisioned).toEqual(["unit-reg-demo"]);

      await registerTestExtensionNames(["../not-valid", "unit-reg-second"]);
      expect(registeredTestExtensionNames().has("../not-valid")).toBe(false);
      expect(registeredTestExtensionNames().has("unit-reg-second")).toBe(true);
      expect(provisioned).toEqual(["unit-reg-demo", "unit-reg-second"]);

      // Non-disposable databases are detached on the next registration instead of provisioned.
      disposable = false;
      await registerTestExtensionNames(["unit-reg-third"]);
      expect(provisioned).toEqual(["unit-reg-demo", "unit-reg-second"]);
    } finally {
      detachFixtureDatabase(url);
    }
  });
});
