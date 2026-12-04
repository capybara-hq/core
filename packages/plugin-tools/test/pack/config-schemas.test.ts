import { ui } from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { extensionConfigSchemas } from "../../src/pack/config-schemas.js";

describe("extensionConfigSchemas capability cross-check", () => {
  const deployment = z.object({
    clientId: ui(z.string().optional(), { capability: "identity-source@1" }),
    apiUrl: ui(z.string().optional(), { capability: ["channel@1", "directory@1"] }),
  });

  it("pack refuses a hint naming an unprovided point", () => {
    const { problems } = extensionConfigSchemas({ deployment }, ["channel@1", "directory@1"]);
    expect(problems).toEqual([
      {
        path: "clientId",
        message: 'capability "identity-source@1" is not a point this extension provides',
      },
    ]);
  });

  it("passes when every hinted point is provided", () => {
    const { problems } = extensionConfigSchemas({ deployment }, [
      "channel@1",
      "identity-source@1",
      "directory@1",
    ]);
    expect(problems).toEqual([]);
  });
});
