import { expect, it } from "vitest";
import { coversHost, HOST_COVERAGE_VECTORS, publicSuffixWildcard } from "../src/index.js";

it("matches the shared exact, wildcard and pattern coverage vectors", () => {
  expect(HOST_COVERAGE_VECTORS.length).toBeGreaterThan(0);
  for (const [pattern, host, expected] of HOST_COVERAGE_VECTORS) {
    expect(coversHost(pattern, host), `${pattern} against ${host}`).toBe(expected);
  }
});

it("refuses whole public suffix wildcards only at grant validation", () => {
  for (const pattern of ["*.com", "*.CO.UK", "*.github.io"]) {
    expect(publicSuffixWildcard(pattern)).toContain("whole public suffix");
  }
  for (const pattern of ["github.io", "*.team.github.io", "*.vendor.co.uk"]) {
    expect(publicSuffixWildcard(pattern)).toBeNull();
  }
});
