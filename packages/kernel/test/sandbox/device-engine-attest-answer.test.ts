import { describe, expect, it } from "vitest";
import {
  imagesReady,
  parseAttestAnswer,
  requiredFactsRefusal,
  testSourceRefusal,
} from "../../src/sandbox/device-engine-pairing/attest-answer.js";

const answer = {
  engineTag: "a".repeat(64),
  deploymentId: "7e57e57e-aaaa-4bbb-8ccc-dddddddddddd",
  mode: "paired",
  peerDistinct: true,
  seccomp: true,
  apparmor: true,
  cgroupV2: true,
  runsc: true,
  userns: false,
  images: { sandbox: true, egress: true },
  allowMissingSourceForTests: false,
};
const parse = (value: unknown) =>
  parseAttestAnswer(Buffer.from(typeof value === "string" ? value : JSON.stringify(value)));
const reason = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    return (error as { code?: string; details?: { reason: string }[] }).details?.[0]?.reason;
  }
  return undefined;
};

describe("the strict attest answer parse", () => {
  it("reads a well-formed answer", () => {
    expect(parse(answer)).toEqual(answer);
  });

  it("refuses duplicate or case-conflicting keys, unknown keys, trailing bytes and oversize", () => {
    const text = JSON.stringify(answer);
    for (const bad of [
      text.replace('"mode":"paired"', '"mode":"paired","mode":"device-only"'),
      text.replace('"mode":"paired"', '"mode":"paired","Mode":"device-only"'),
      JSON.stringify({ ...answer, extra: true }),
      `${text} {}`,
      JSON.stringify({ ...answer, engineTag: "a".repeat(5000) }),
      "[]",
      "",
    ])
      expect(reason(() => parse(bad))).toBe("answer_invalid");
  });

  it("refuses a missing or malformed tag, deployment ID or mode", () => {
    for (const bad of [
      { ...answer, engineTag: undefined },
      { ...answer, engineTag: "A".repeat(64) },
      { ...answer, deploymentId: "deployment" },
      { ...answer, mode: "isolated" },
      { ...answer, mode: undefined },
    ])
      expect(reason(() => parse(bad))).toBe("answer_invalid");
  });

  it("reads a missing or non-boolean fact as false, never as true", () => {
    for (const fact of ["seccomp", "apparmor", "cgroupV2", "runsc", "peerDistinct"] as const) {
      for (const value of [undefined, "true", 1, null, {}]) {
        const parsed = parse({ ...answer, [fact]: value });
        expect(parsed[fact]).toBe(false);
      }
    }
    for (const images of [undefined, {}, { sandbox: "true", egress: 1 }, [true, true]])
      expect(parse({ ...answer, images }).images).toEqual({ sandbox: false, egress: false });
  });
});

describe("the guard's test-only source opt-out", () => {
  it("reads only an explicit false as off: a missing or non-boolean value reads as on", () => {
    expect(parse(answer).allowMissingSourceForTests).toBe(false);
    expect(parse({ ...answer, allowMissingSourceForTests: true }).allowMissingSourceForTests).toBe(
      true,
    );
    for (const value of [undefined, "false", 0, null, {}])
      expect(
        parse({ ...answer, allowMissingSourceForTests: value }).allowMissingSourceForTests,
      ).toBe(true);
  });

  it("is refused unless the kernel's test seam accepts it", () => {
    const on = parse({ ...answer, allowMissingSourceForTests: true });
    expect(testSourceRefusal(on, undefined)).toBe("test_source_flag");
    expect(testSourceRefusal(on, () => false)).toBe("test_source_flag");
    expect(testSourceRefusal(on, () => true)).toBeUndefined();
    expect(testSourceRefusal(parse(answer), undefined)).toBeUndefined();
  });
});

describe("the required facts", () => {
  const isolated = { mode: "paired", runtime: "runsc" } as const;
  const deviceOnly = (runtime: "runsc" | "runc") => ({ mode: "device-only", runtime }) as const;

  it("refuses when seccomp, AppArmor or cgroup v2 is off in any placement", () => {
    for (const fact of ["seccomp", "apparmor", "cgroupV2"] as const) {
      const parsed = parse({ ...answer, [fact]: false });
      expect(requiredFactsRefusal(parsed, isolated)).toBe("facts_missing");
      expect(requiredFactsRefusal({ ...parsed, mode: "device-only" }, deviceOnly("runc"))).toBe(
        "facts_missing",
      );
    }
  });

  it("requires runsc on isolated placement, and on device-only unless runc is configured", () => {
    const noRunsc = parse({ ...answer, runsc: false });
    expect(requiredFactsRefusal(noRunsc, isolated)).toBe("runsc_missing");
    const deviceOnlyAnswer = { ...noRunsc, mode: "device-only" as const };
    expect(requiredFactsRefusal(deviceOnlyAnswer, deviceOnly("runsc"))).toBe("runsc_missing");
    expect(requiredFactsRefusal(deviceOnlyAnswer, deviceOnly("runc"))).toBeUndefined();
  });

  it("requires the placement's mode and, in paired mode, a verified distinct peer", () => {
    expect(requiredFactsRefusal(parse(answer), deviceOnly("runsc"))).toBe("mode_mismatch");
    expect(requiredFactsRefusal(parse({ ...answer, mode: "device-only" }), isolated)).toBe(
      "mode_mismatch",
    );
    expect(requiredFactsRefusal(parse({ ...answer, peerDistinct: false }), isolated)).toBe(
      "peer_unverified",
    );
    expect(requiredFactsRefusal(parse(answer), isolated)).toBeUndefined();
  });

  it("requires explicit shared proof and the forced device runtime", () => {
    const shared = { ...answer, peerDistinct: false, peerSharedRunsc: true };
    expect(requiredFactsRefusal(parse(shared), isolated)).toBeUndefined();
    expect(requiredFactsRefusal(parse(shared), { mode: "paired", runtime: "runc" })).toBe(
      "peer_unverified",
    );
    expect(requiredFactsRefusal(parse({ ...shared, runsc: false }), isolated)).toBe(
      "runsc_missing",
    );
    for (const invalid of [
      { peerDistinct: true },
      { peerDistinct: undefined },
      { peerSharedRunsc: "true" },
      { mode: "device-only" },
    ]) {
      expect(reason(() => parse({ ...shared, ...invalid }))).toBe("answer_invalid");
    }
  });

  it("treats the images as ready only when both pinned images are present", () => {
    expect(imagesReady(parse(answer))).toBe(true);
    expect(imagesReady(parse({ ...answer, images: { sandbox: true, egress: false } }))).toBe(false);
    expect(imagesReady(parse({ ...answer, images: { sandbox: false, egress: true } }))).toBe(false);
  });
});
