import { describe, expect, it } from "vitest";
import { capabilitySections, configPoints, sectionIdOf } from "../src/lib/capability-sections";
import type { JsonSchema } from "../src/lib/json-schema";
import { SLACK_PROVIDES, SLACK_SCHEMA } from "./support/slack-extension";

const PLAIN: JsonSchema = {
  type: "object",
  properties: { region: { type: "string" }, token: { type: "string", "x-secret": true } },
};

describe("capabilitySections (plugin package and extension spec §3)", () => {
  it("groups Slack's fields: each point in provides order, then 配置 for the rest", () => {
    expect(capabilitySections(SLACK_SCHEMA, SLACK_PROVIDES)).toEqual([
      // a channel has a panel: it shows without a field
      { id: "channel@1", fields: [] },
      { id: "identity-source@1", fields: ["openidUrl", "clientId", "clientSecret"] },
      { id: "directory@1", fields: ["directory"] },
      { id: "config", fields: ["apiUrl"] },
    ]);
    expect(configPoints(SLACK_SCHEMA, ["apiUrl"])).toEqual(["identity-source@1", "directory@1"]);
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

  it("a hint naming a point the package does not provide goes to 配置", () => {
    const schema: JsonSchema = {
      type: "object",
      properties: {
        a: { type: "string", "x-ui": { capability: "directory@1" } },
        b: { type: "string", "x-ui": { capability: "channel@1" } },
      },
    };
    expect(capabilitySections(schema, ["directory@1"])).toEqual([
      { id: "directory@1", fields: ["a"] },
      { id: "config", fields: ["b"] },
    ]);
  });

  it("section ids are capability-<point name> and capability-config", () => {
    expect(sectionIdOf("identity-source@1")).toBe("capability-identity-source");
    expect(sectionIdOf("config")).toBe("capability-config");
  });

  it("one name for every field outside a single-capability section: 配置, never shared", () => {
    const schema: JsonSchema = {
      type: "object",
      properties: {
        both: { type: "string", "x-ui": { capability: ["channel@1", "directory@1"] } },
        none: { type: "string" },
      },
    };
    const groups = capabilitySections(schema, ["channel@1", "directory@1"]);
    expect(groups.map((g) => g.id)).toEqual(["channel@1", "directory@1", "config"]);
    expect(groups.at(-1)).toEqual({ id: "config", fields: ["both", "none"] });
    expect(groups.some((g) => g.id === "shared")).toBe(false);
  });

  it("a point a setup guide names gets its section, even without fields or a panel", () => {
    expect(capabilitySections(null, ["web-search@1", "web-fetch@1"], ["web-fetch@1"])).toEqual([
      { id: "web-fetch@1", fields: [] },
    ]);
    // a guide naming a point the extension does not provide draws nothing of its own
    expect(capabilitySections(null, ["web-search@1"], ["channel@1"])).toEqual([]);
    // hinted fields elsewhere: the guide's point still shows, in provides order
    expect(
      capabilitySections(
        { type: "object", properties: { a: { type: "string", "x-ui": { capability: "b@1" } } } },
        ["a@1", "b@1"],
        ["a@1"],
      ),
    ).toEqual([
      { id: "a@1", fields: [] },
      { id: "b@1", fields: ["a"] },
    ]);
  });

  it("a made-up extension (acme-thing, thing@1, two unhinted fields, a guide on thing@1) draws one Thing section (Review Focus 4)", () => {
    const schema: JsonSchema = {
      type: "object",
      properties: { endpoint: { type: "string" }, apiKey: { type: "string", "x-secret": true } },
    };
    expect(capabilitySections(schema, ["thing@1"], ["thing@1"])).toEqual([
      { id: "thing@1", fields: ["endpoint", "apiKey"] },
    ]);
    expect(sectionIdOf("thing@1")).toBe("capability-thing");
  });
});
