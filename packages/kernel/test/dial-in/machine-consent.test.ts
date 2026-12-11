import type { MachineConsent } from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import { replacesConsent, withdrawnHostServices } from "../../src/dial-in/machine-consent.js";

const digest = `sha256:${"a".repeat(64)}`;
const other = `sha256:${"b".repeat(64)}`;

const consent = (over: Partial<MachineConsent> = {}): MachineConsent => ({
  epoch: "epoch-1",
  revision: 1,
  outsideSandbox: "off",
  hostServices: "on",
  services: [
    { id: "agents.daemon", digest },
    { id: "agents.helper", digest },
  ],
  ...over,
});

/** Which placed host services a newer consent report withdraws (device model design §6.2). */
describe("withdrawnHostServices", () => {
  it("withdraws every placed service when host services go to never, first report included", () => {
    expect(withdrawnHostServices(null, consent({ hostServices: "never" }))).toBe("all");
    expect(withdrawnHostServices(consent(), consent({ hostServices: "never" }))).toBe("all");
    expect(
      withdrawnHostServices(consent({ hostServices: "off" }), consent({ hostServices: "never" })),
    ).toBe("all");
  });

  it("withdraws every placed service when host services leave on", () => {
    expect(withdrawnHostServices(consent(), consent({ hostServices: "off" }))).toBe("all");
  });

  it("withdraws every placed service when a new consent file is not on", () => {
    // a first report (a new sign-in) or a consent file created again: nothing runs while off
    expect(withdrawnHostServices(null, consent({ hostServices: "off", services: [] }))).toBe("all");
    expect(
      withdrawnHostServices(
        consent({ revision: 9 }),
        consent({ epoch: "epoch-2", revision: 0, hostServices: "off", services: [] }),
      ),
    ).toBe("all");
  });

  it("keeps only the listed services otherwise, compared with the placements", () => {
    expect(withdrawnHostServices(null, consent())).toEqual({
      keep: ["agents.daemon", "agents.helper"],
    });
    expect(
      withdrawnHostServices(consent(), consent({ services: [{ id: "agents.helper", digest }] })),
    ).toEqual({ keep: ["agents.helper"] });
    // approved on other files: kept
    expect(
      withdrawnHostServices(
        consent(),
        consent({ services: [{ id: "agents.daemon", digest: other }] }),
      ),
    ).toEqual({ keep: ["agents.daemon"] });
    // off -> on with a new approval (the combined dialog's Allow) in one consent file
    const off = consent({ hostServices: "off", services: [] });
    const approved = consent({ hostServices: "off", services: [{ id: "agents.daemon", digest }] });
    expect(withdrawnHostServices(off, approved)).toEqual({ keep: ["agents.daemon"] });
    expect(withdrawnHostServices(approved, { ...approved, hostServices: "on" })).toEqual({
      keep: ["agents.daemon"],
    });
  });
});

describe("replacesConsent", () => {
  it("takes a first report, a higher revision, or any revision of another consent file", () => {
    expect(replacesConsent(null, consent({ revision: 0 }))).toBe(true);
    expect(replacesConsent(consent({ revision: 3 }), consent({ revision: 4 }))).toBe(true);
    expect(replacesConsent(consent({ revision: 3 }), consent({ revision: 3 }))).toBe(false);
    expect(replacesConsent(consent({ revision: 3 }), consent({ revision: 2 }))).toBe(false);
    expect(
      replacesConsent(consent({ revision: 3 }), consent({ epoch: "epoch-2", revision: 0 })),
    ).toBe(true);
  });

  it("takes the closed consent of an unreadable file (a fresh epoch) and withdraws everything", () => {
    const stored = consent({ revision: 5 });
    const closed = consent({
      epoch: "closed-epoch",
      revision: 0,
      outsideSandbox: "never",
      hostServices: "never",
      services: [],
    });
    expect(replacesConsent(stored, closed)).toBe(true);
    expect(withdrawnHostServices(stored, closed)).toBe("all");
    // the same closed report again changes nothing
    expect(replacesConsent(closed, { ...closed })).toBe(false);
  });
});
