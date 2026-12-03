import { describe, expect, it } from "vitest";
import { trustWindowFailures } from "../src/sigstore-root.js";

describe("Sigstore rotation window", () => {
  const now = new Date("2026-12-03T10:00:00Z");
  const key = (start: string, end?: string) => ({ start, end });
  const material = {
    "npm publish": [key("2026-01-01", "2026-12-16")],
    Rekor: [key("2025-01-01")],
    Fulcio: [key("2026-01-01", "2027-05-01")],
  };

  it("reports a coming expiry even while the sole active key still verifies", () => {
    expect(trustWindowFailures(material, now)).toEqual(["npm publish"]);
  });

  it("accepts rotation when a replacement covers the remainder of the window", () => {
    expect(
      trustWindowFailures(
        { ...material, "npm publish": [...material["npm publish"], key("2026-12-14")] },
        now,
      ),
    ).toEqual([]);
  });

  it("rejects a gap between the old key and the replacement", () => {
    expect(
      trustWindowFailures(
        { ...material, "npm publish": [...material["npm publish"], key("2026-12-17")] },
        now,
      ),
    ).toEqual(["npm publish"]);
  });
});
