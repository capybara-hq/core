import { describe, expect, it } from "vitest";
import { capabilitySections, sectionIdOf, sharedPoints } from "../src/lib/capability-sections";
import type { JsonSchema } from "../src/lib/json-schema";
import { SLACK_PROVIDES, SLACK_SCHEMA } from "./support/slack-extension";

const PLAIN: JsonSchema = {
  type: "object",
  properties: { region: { type: "string" }, token: { type: "string", "x-secret": true } },
};

describe("capabilitySections (multi-capability extension pages spec §1)", () => {
  it("groups Slack's fields: each point in provides order, then the shared ones", () => {
    expect(capabilitySections(SLACK_SCHEMA, SLACK_PROVIDES)).toEqual([
      // a channel has a panel: it shows without a field
      { id: "channel@1", fields: [] },
      { id: "identity-source@1", fields: ["openidUrl", "clientId", "clientSecret"] },
      { id: "directory@1", fields: ["directory"] },
      { id: "shared", fields: ["apiUrl"] },
    ]);
    expect(sharedPoints(SLACK_SCHEMA, ["apiUrl"])).toEqual(["identity-source@1", "directory@1"]);
  });

  it("no hints gives one config group (beside the points with a panel)", () => {
    expect(capabilitySections(PLAIN, ["tools@1", "web-search@1"])).toEqual([
      { id: "config", fields: ["region", "token"] },
    ]);
    expect(capabilitySections(PLAIN, ["channel@1", "directory@1"])).toEqual([
      { id: "channel@1", fields: [] },
      { id: "directory@1", fields: [] },
      { id: "config", fields: ["region", "token"] },
    ]);
  });

  it("an unhinted package with one point puts every field in that point's section", () => {
    expect(capabilitySections(PLAIN, ["model-provider@2"])).toEqual([
      { id: "model-provider@2", fields: ["region", "token"] },
    ]);
  });

  it("a point without fields or a panel draws no section; no config draws none", () => {
    expect(capabilitySections(null, ["model-provider@2"])).toEqual([]);
    expect(capabilitySections(null, ["identity-source@1"])).toEqual([
      { id: "identity-source@1", fields: [] },
    ]);
    expect(capabilitySections(null, [])).toEqual([]);
  });

  it("a hint naming a point the package does not provide counts as shared", () => {
    const schema: JsonSchema = {
      type: "object",
      properties: {
        a: { type: "string", "x-ui": { capability: "directory@1" } },
        b: { type: "string", "x-ui": { capability: "channel@1" } },
      },
    };
    expect(capabilitySections(schema, ["directory@1"])).toEqual([
      { id: "directory@1", fields: ["a"] },
      { id: "shared", fields: ["b"] },
    ]);
  });

  it("section ids are capability-<point name>, capability-shared and capability-config", () => {
    expect(sectionIdOf("identity-source@1")).toBe("capability-identity-source");
    expect(sectionIdOf("shared")).toBe("capability-shared");
    expect(sectionIdOf("config")).toBe("capability-config");
  });
});
