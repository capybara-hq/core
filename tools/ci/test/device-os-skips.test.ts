import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { checkDeviceOsSkips, expectedSkips } from "../src/device-os-skips.ts";

const cgroup =
  "host-exit.test.ts > lets a cgroup leader clean up on SIGTERM before confirming exit";

function report(names: string[]): Parameters<typeof checkDeviceOsSkips>[1] {
  return {
    success: true,
    testResults: names.map((id) => {
      const split = id.indexOf(" > ");
      return {
        name: resolve("packages/device/test", id.slice(0, split)),
        assertionResults: [
          {
            fullName: id.slice(split + 3),
            status: "skipped",
            ...(id === cgroup && { meta: { containment: "process-group" } }),
          },
        ],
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

it("allows the cgroup test to pass only on Linux and requires evidence for a Linux skip", () => {
  for (const os of ["linux", "darwin"] as const) {
    const names = expectedSkips[os].filter((name) => name !== cgroup);
    const results = report([cgroup, ...names]);
    const test = results.testResults[0]?.assertionResults[0];
    if (!test) throw Error("Missing cgroup test");
    delete test.meta;
    const check = () => checkDeviceOsSkips(os, results);
    if (os === "linux") expect(check).toThrow(/Unexpected skipped/);
    else expect(check()).toBe(names.length + 1);
    test.status = "passed";
    if (os === "linux") expect(check()).toBe(names.length);
    else expect(check).toThrow(/Missing/);
    expect(() => checkDeviceOsSkips(os, report(names))).toThrow(/Missing/);
  }
});

it("requires a passed shutdown with cgroup evidence on delegated Linux", () => {
  const names = expectedSkips.linux.filter((name) => name !== cgroup);
  const results = report([cgroup, ...names]);
  const test = results.testResults[0]?.assertionResults[0];
  if (!test) throw Error("Missing cgroup test");
  const check = () => checkDeviceOsSkips("linux", results, true);
  expect(check).toThrow(/skipped.*process-group/);
  test.status = "passed";
  expect(check).toThrow(/passed.*process-group/);
  delete test.meta;
  expect(check).toThrow(/containment/);
  test.meta = { containment: "cgroup" };
  expect(check()).toBe(names.length);
  expect(() => checkDeviceOsSkips("linux", report(names), true)).toThrow(/Missing/);
  expect(checkDeviceOsSkips("darwin", report(expectedSkips.darwin), true)).toBe(
    expectedSkips.darwin.length,
  );
});
