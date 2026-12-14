import { DeviceAccessError } from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import {
  consentDetailsOf,
  HOST_CONSENT_DISABLED_TEXT,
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

  it.each(["disabled", "unreadable"] as const)("keeps only the machine reason %s", (reason) => {
    expect(consentDetailsOf(foreign({ reason, prompt: "deadbeef" }))).toEqual({ reason });
    expect(
      consentDetailsOf(
        new DeviceAccessError("host_consent_missing", "untrusted", { details: { reason } }),
      ),
    ).toEqual({ reason });
  });

  it("drops unknown and retired consent details", () => {
    for (const details of [
      { reason: "not-now" },
      { reason: "timeout" },
      { prompt: "deadbeef" },
      "never",
      null,
      undefined,
    ]) {
      expect(consentDetailsOf(foreign(details))).toBeUndefined();
    }
    expect(consentDetailsOf(new Error("x"))).toBeUndefined();
  });
});

it("uses server guidance without echoing service details", () => {
  expect(hostConsentText(undefined, "x.y")).toBe(HOST_CONSENT_GENERIC_TEXT);
  expect(hostConsentText({ reason: "unreadable" }, "x.y")).toBe(HOST_CONSENT_GENERIC_TEXT);
  expect(hostConsentText({ reason: "disabled" }, "x.y")).toBe(HOST_CONSENT_DISABLED_TEXT);
});
