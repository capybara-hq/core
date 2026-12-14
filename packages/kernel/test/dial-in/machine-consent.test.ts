import { expect, it } from "vitest";
import { replacesConsent, withdrawnHostServices } from "../../src/dial-in/machine-consent.js";

const consent = { epoch: "enrollment", revision: 3, outsideSandbox: false, hostServices: true };
it("accepts only a first or newer report from the same enrollment", () => {
  expect(replacesConsent(null, consent)).toBe(true);
  expect(replacesConsent(consent, { ...consent, revision: 4 })).toBe(true);
  for (const report of [
    consent,
    { ...consent, revision: 2 },
    { ...consent, epoch: "old", revision: 4 },
  ])
    expect(replacesConsent(consent, report)).toBe(false);
});
it("withdraws host services on a closed ceiling or replacement enrollment", () => {
  expect(withdrawnHostServices(consent, consent)).toBe(false);
  expect(withdrawnHostServices(null, consent)).toBe(true);
  expect(withdrawnHostServices(consent, { ...consent, hostServices: false })).toBe(true);
  expect(withdrawnHostServices(consent, { ...consent, epoch: "new" })).toBe(true);
});
