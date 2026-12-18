import { describe, expect, it } from "vitest";
import { effectiveCoalesceSeconds } from "../../src/automations/effective-settings.js";

describe("effectiveCoalesceSeconds", () => {
  it("uses the automation's value when set", () => {
    expect(effectiveCoalesceSeconds({ coalesceSeconds: 1 }, 30, 300)).toBe(1);
  });
  it("falls back to the org's value", () => {
    expect(effectiveCoalesceSeconds({ coalesceSeconds: null }, 30, 300)).toBe(30);
  });
  it("is bounded by the deployment cap", () => {
    expect(effectiveCoalesceSeconds({ coalesceSeconds: 600 }, 30, 300)).toBe(300);
  });
});
