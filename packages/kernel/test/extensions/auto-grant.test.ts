import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The one refusal of automatic revision grants (plan task 1.5a): the official image's build marker
 * and NODE_ENV=production each refuse, whatever the configuration says.
 */

const official = vi.hoisted(() => ({ image: false }));
vi.mock("../../src/config/auto-approve.js", async (load) => {
  const actual = await load<typeof import("../../src/config/auto-approve.js")>();
  return { ...actual, isOfficialImage: () => official.image };
});

const { autoGrantRefusal } = await import("../../src/extensions/auto-grant.js");
const nodeEnv = process.env.NODE_ENV;

afterEach(() => {
  official.image = false;
  process.env.NODE_ENV = nodeEnv;
});

describe("autoGrantRefusal", () => {
  it("allows automatic grants outside production and the official images", () => {
    process.env.NODE_ENV = "test";
    expect(autoGrantRefusal()).toBeUndefined();
  });

  it("refuses them in an official image, even without NODE_ENV=production", () => {
    process.env.NODE_ENV = "development";
    official.image = true;
    expect(autoGrantRefusal()).toMatch(/refused in the official images/);
  });

  it("refuses them with NODE_ENV=production", () => {
    process.env.NODE_ENV = "production";
    expect(autoGrantRefusal()).toMatch(/NODE_ENV=production/);
  });
});
