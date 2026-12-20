import { assertIsolatedToolSchema as kernelAssertIsolatedToolSchema } from "@capybara-hq/kernel";
import { describe, expect, it } from "vitest";
import { assertIsolatedToolSchema } from "../src/index.js";

describe("assertIsolatedToolSchema", () => {
  it("re-exports the kernel's own isolated tool-schema check", () => {
    expect(assertIsolatedToolSchema).toBe(kernelAssertIsolatedToolSchema);
  });

  it("refuses a schema that uses uniqueItems", () => {
    expect(() =>
      assertIsolatedToolSchema({
        type: "object",
        properties: {
          permissions: {
            type: "array",
            items: { type: "string", enum: ["camera", "microphone"] },
            uniqueItems: true,
          },
        },
        additionalProperties: false,
      }),
    ).toThrow(/Unsupported isolated extension tool schema/);
  });

  it("refuses a schema that uses anyOf for a nullable object", () => {
    expect(() =>
      assertIsolatedToolSchema({
        type: "object",
        properties: {
          geolocation: {
            anyOf: [
              { type: "null" },
              {
                type: "object",
                properties: {
                  latitude: { type: "number" },
                  longitude: { type: "number" },
                },
                required: ["latitude", "longitude"],
                additionalProperties: false,
              },
            ],
          },
        },
        additionalProperties: false,
      }),
    ).toThrow(/Unsupported isolated extension tool schema/);
  });

  it("accepts a nullable-type object schema in the isolated tool subset", () => {
    expect(() =>
      assertIsolatedToolSchema({
        type: "object",
        properties: {
          geolocation: {
            type: ["object", "null"],
            properties: {
              latitude: { type: "number", minimum: -90, maximum: 90 },
              longitude: { type: "number", minimum: -180, maximum: 180 },
              accuracy: { type: "number", minimum: 0 },
            },
            required: ["latitude", "longitude"],
            additionalProperties: false,
          },
        },
        additionalProperties: false,
      }),
    ).not.toThrow();
  });
});
