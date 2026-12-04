import { DeviceAccessError } from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import { isProviderRefusal } from "../../src/device-access/host-services.js";

/** A `DeviceAccessError` of another SDK copy: the same shape, another class. */
class ForeignDeviceAccessError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "DeviceAccessError";
    this.code = code;
  }
}

describe("isProviderRefusal", () => {
  it("matches a provider's refusal from another SDK copy by name and code", () => {
    const foreign = new ForeignDeviceAccessError("capability_missing", "no device services");
    expect(foreign instanceof DeviceAccessError).toBe(false);
    expect(isProviderRefusal(foreign, "capability_missing")).toBe(true);
    expect(isProviderRefusal(foreign, "host_consent_missing")).toBe(false);
    expect(
      isProviderRefusal(
        new ForeignDeviceAccessError("host_consent_missing", "allow it"),
        "host_consent_missing",
      ),
    ).toBe(true);
  });

  it("matches the kernel's own copy and nothing else", () => {
    expect(
      isProviderRefusal(new DeviceAccessError("capability_missing", "x"), "capability_missing"),
    ).toBe(true);
    const other = Object.assign(new Error("x"), { code: "capability_missing" });
    expect(isProviderRefusal(other, "capability_missing")).toBe(false);
    expect(isProviderRefusal("capability_missing", "capability_missing")).toBe(false);
    expect(isProviderRefusal(null, "capability_missing")).toBe(false);
  });
});
