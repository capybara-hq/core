import { describe, expect, it } from "vitest";
import { channelFormPreset, newChannelForPlatformHref } from "../src/lib/channels-preset";

describe("channelFormPreset", () => {
  it("presets the platform and drops an invalid one", () => {
    expect(channelFormPreset({ platform: "slack" }).platform).toBe("slack");
    expect(channelFormPreset({ platform: ["lark", "slack"] }).platform).toBe("lark");
    expect(channelFormPreset({ platform: "../x" }).platform).toBeUndefined();
    expect(channelFormPreset({ platform: "Slack" }).platform).toBeUndefined();
    expect(channelFormPreset({}).platform).toBeUndefined();
    expect(channelFormPreset({ agentId: "a1", returnTo: "/agents/a1" })).toEqual({
      agentId: "a1",
      returnTo: "/agents/a1",
      platform: undefined,
    });
  });

  it("links the form for one platform", () => {
    expect(newChannelForPlatformHref("slack")).toBe("/channels/new?platform=slack");
  });
});
