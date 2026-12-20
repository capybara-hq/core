import { expect, it } from "vitest";
import { compareModelProviderTiers } from "../src/model-comparison.js";
import { isolatedProfile } from "../src/packed-model.js";
import { cases, dir, expected, upstream } from "./comparison-cases.js";

const required =
  process.env.CAPYBARA_TEST_REQUIRE_ISOLATION === "1" ||
  process.env.CAPYBARA_TEST_REQUIRE_ISOLATION_LOAD === "1";
it.skipIf(!required && !isolatedProfile())(
  "compares chat, embedding and rate limiting through one packed provider on both tiers",
  async () => {
    if (!isolatedProfile()) throw new Error("Missing required Linux isolation profile");
    const seen: string[] = [];
    const rows = await compareModelProviderTiers(
      {
        plugin: "comparison-model",
        dir,
        config: {},
        cases,
        credentialEnv: {},
      },
      upstream(seen),
    );
    expect(rows).toEqual(expected.map((result) => ({ inProcess: result, isolated: result })));
    expect(seen).toEqual(["/chat", "/chat", "/embed", "/embed", "/limit", "/limit"]);
  },
);
