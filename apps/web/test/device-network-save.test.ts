import { describe, expect, it } from "vitest";
import { deviceNetworkToSave } from "../src/lib/org-settings";

describe("organization network payloads", () => {
  it("distinguishes an untouched inherited list from explicit denial", () => {
    expect(deviceNetworkToSave(undefined, undefined)).toBeUndefined();
    expect(deviceNetworkToSave(undefined, "")).toEqual({ hosts: [] });
    expect(deviceNetworkToSave({ hosts: [] }, " ")).toBeUndefined();
  });
  it("sends the entire normalized list without expanding a wildcard", () => {
    expect(
      deviceNetworkToSave(
        { hosts: ["old.example.org"] },
        "B.example.org, b.example.org *.example.org",
      ),
    ).toEqual({ hosts: ["*.example.org", "b.example.org"] });
  });
  it("ignores order and duplicates but preserves an explicit list", () => {
    const text = "b.example.org, a.example.org, b.example.org";
    const saved = { hosts: ["a.example.org", "b.example.org"] };
    expect(deviceNetworkToSave(saved, text)).toBeUndefined();
    expect(deviceNetworkToSave(undefined, text)).toEqual(saved);
    expect(deviceNetworkToSave(saved, "")).toEqual({ hosts: [] });
  });
});
