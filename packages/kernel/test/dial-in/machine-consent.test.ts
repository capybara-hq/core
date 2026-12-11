import type { MachineConsent } from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import { withdrawnHostServices } from "../../src/dial-in/machine-consent.js";

const digest = `sha256:${"a".repeat(64)}`;
const other = `sha256:${"b".repeat(64)}`;

const consent = (over: Partial<MachineConsent> = {}): MachineConsent => ({
  revision: 1,
  outsideSandbox: "off",
  hostServices: "on",
  services: [
    { id: "agents.daemon", digest },
    { id: "agents.helper", digest },
  ],
  ...over,
});

/** Which host services a newer consent report withdraws (device model design §6.2). */
describe("withdrawnHostServices", () => {
  it("withdraws every service when host services go to never, first report included", () => {
    expect(withdrawnHostServices(null, consent({ hostServices: "never" }))).toBe("all");
    expect(withdrawnHostServices(consent(), consent({ hostServices: "never" }))).toBe("all");
    expect(
      withdrawnHostServices(consent({ hostServices: "off" }), consent({ hostServices: "never" })),
    ).toBe("all");
  });

  it("withdraws every service when host services leave on", () => {
    expect(withdrawnHostServices(consent(), consent({ hostServices: "off" }))).toBe("all");
  });

  it("withdraws the services that left the list", () => {
    expect(
      withdrawnHostServices(consent(), consent({ services: [{ id: "agents.helper", digest }] })),
    ).toEqual(["agents.daemon"]);
  });

  it("withdraws nothing for a first report, a service approved on other files, or one added", () => {
    expect(withdrawnHostServices(null, consent({ hostServices: "off", services: [] }))).toEqual([]);
    expect(
      withdrawnHostServices(
        consent(),
        consent({
          services: [
            { id: "agents.daemon", digest: other },
            { id: "agents.helper", digest },
          ],
        }),
      ),
    ).toEqual([]);
    // off -> on with a new approval (the combined dialog's Allow), in two reports
    const off = consent({ hostServices: "off", services: [] });
    const approved = consent({ hostServices: "off", services: [{ id: "agents.daemon", digest }] });
    expect(withdrawnHostServices(off, approved)).toEqual([]);
    expect(withdrawnHostServices(approved, { ...approved, hostServices: "on" })).toEqual([]);
  });
});
