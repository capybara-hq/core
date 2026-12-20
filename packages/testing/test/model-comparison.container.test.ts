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

it.skipIf(!required && !isolatedProfile())(
  "allows a configured upstream on the isolated tier only with its exact trusted origin",
  async () => {
    const origin = "https://compatible.example.com";
    const seen: string[] = [];
    const fake = { ...upstream(seen), hosts: [new URL(origin).hostname] };
    const target = {
      plugin: "comparison-model",
      dir,
      config: { baseUrl: origin },
      cases: cases.slice(0, 1),
      credentialEnv: {},
    };
    const denied = await compareModelProviderTiers(target, fake);
    expect(denied).toEqual([
      { inProcess: expected[0], isolated: { errorKind: expect.any(String) } },
    ]);
    expect(seen).toEqual(["/chat"]);
    const allowed = await compareModelProviderTiers({ ...target, trustedOrigins: [origin] }, fake);
    expect(allowed).toEqual([{ inProcess: expected[0], isolated: expected[0] }]);
    expect(seen).toEqual(["/chat", "/chat", "/chat"]);
  },
);
