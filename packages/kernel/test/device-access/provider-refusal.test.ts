import { DeviceAccessError } from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import {
  consentDetailsOf,
  HOST_CONSENT_GENERIC_TEXT,
  hostConsentText,
  isProviderRefusal,
} from "../../src/device-access/host-services.js";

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

describe("consentDetailsOf", () => {
  /** A provider's refusal of another SDK copy carrying `details`. */
  const foreign = (details: unknown) =>
    Object.assign(new ForeignDeviceAccessError("host_consent_missing", "a provider's text"), {
      details,
    });

  it("reads a known reason and a prompt id of the machine's shape, duck-typed", () => {
    expect(consentDetailsOf(foreign({ reason: "timeout" }))).toEqual({ reason: "timeout" });
    expect(consentDetailsOf(foreign({ reason: "not-now", prompt: "0a1b2c3d" }))).toEqual({
      reason: "not-now",
      prompt: "0a1b2c3d",
    });
    expect(
      consentDetailsOf(
        new DeviceAccessError("host_consent_missing", "x", { details: { reason: "full" } }),
      ),
    ).toEqual({ reason: "full" });
  });

  it("drops what it cannot trust", () => {
    // a prompt of another shape is never repeated
    for (const prompt of ["0A1B2C3D", "0a1b2c3", "x; rm -rf ~", 12345678])
      expect(consentDetailsOf(foreign({ reason: "not-now", prompt }))).toEqual({
        reason: "not-now",
      });
    // an unknown or missing reason is no details at all
    for (const details of [{ reason: "bogus" }, { prompt: "0a1b2c3d" }, "never", null, undefined])
      expect(consentDetailsOf(foreign(details))).toBeUndefined();
    expect(consentDetailsOf(new Error("x"))).toBeUndefined();
  });
});

describe("hostConsentText", () => {
  it("never repeats the provider's message and names a valid prompt", () => {
    expect(hostConsentText(undefined, "x.y")).toBe(HOST_CONSENT_GENERIC_TEXT);
    expect(hostConsentText({ reason: "declined", prompt: "deadbeef" }, "x.y")).toBe(
      "The question is waiting on the computer: its owner can answer it with capybara-device prompts allow deadbeef, on the computer or over ssh.",
    );
    expect(hostConsentText({ reason: "timeout" }, "x.y")).toBe(
      "Waiting for the owner to allow x.y on the computer.",
    );
  });
});
