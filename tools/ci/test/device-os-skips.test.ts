import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { checkDeviceOsSkips, expectedSkips } from "../src/device-os-skips.ts";

function report(names: string[]) {
  return {
    success: true,
    testResults: names.map((id) => {
      const split = id.indexOf(" > ");
      return {
        name: resolve("packages/device/test", id.slice(0, split)),
        assertionResults: [{ fullName: id.slice(split + 3), status: "skipped" }],
      };
    }),
  };
}

describe.each(["linux", "darwin"] as const)("device-os skips on %s", (os) => {
  const names = expectedSkips[os];

  it("accepts the exact skips in any order alongside passing tests", () => {
    const results = report([...names].reverse());
    results.testResults[0]?.assertionResults.push({ fullName: "another test", status: "passed" });
    expect(checkDeviceOsSkips(os, results)).toBe(names.length);
  });

  it("rejects a missing skip even when the test now passes", () => {
    const results = report(names);
    const first = results.testResults[0]?.assertionResults[0];
    if (!first) throw Error("Empty expected skips");
    first.status = "passed";
    expect(() => checkDeviceOsSkips(os, results)).toThrow(/Missing/);
  });

  it("rejects duplicates and swaps even at the expected count", () => {
    const [first, ...rest] = names;
    if (!first) throw Error("Empty expected skips");
    expect(() => checkDeviceOsSkips(os, report([...names, first]))).toThrow(/Unexpected/);
    expect(() => checkDeviceOsSkips(os, report([...rest, `wrong.test.ts > ${first}`]))).toThrow(
      /Unexpected/,
    );
  });

  it("refuses unfinished tests and failed reports", () => {
    const results = report(names);
    results.testResults[0]?.assertionResults.push({ fullName: "unfinished", status: "todo" });
    expect(() => checkDeviceOsSkips(os, results)).toThrow(/unfinished/);
    expect(() => checkDeviceOsSkips(os, { ...report(names), success: false })).toThrow();
  });
});
