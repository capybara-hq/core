import { describe, expect, it } from "vitest";
import { errorFromResponse, errorFromStatus } from "../../src/kubernetes/errors.js";

const DANGEROUS = [
  "\u0000",
  "\u001b[31m",
  "\u007f",
  "\u0085",
  "\u009b",
  "\u2028",
  "\u2029",
  "\u202a",
  "\u202e",
  "\u2066",
  "\u2069",
];

describe("Status messages in errors", () => {
  it("strip C0 and C1 controls, line and paragraph separators and bidi controls", () => {
    const message = `quota${DANGEROUS.join("x")}end`;
    const body = Buffer.from(
      JSON.stringify({ kind: "Status", status: "Failure", reason: "Forbidden", message }),
    );
    for (const error of [
      errorFromResponse("GET /x", 403, body),
      errorFromStatus("exec", { status: "Failure", reason: "Forbidden", message }),
    ]) {
      expect(error.message).toContain("quota");
      expect(error.message).toContain("end");
      for (const c of DANGEROUS) expect(error.message).not.toContain(c);
      expect(error.message).not.toMatch(
        // biome-ignore lint/suspicious/noControlCharactersInRegex: the characters under test
        /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/,
      );
    }
  });

  it("sanitizes and bounds the reason in HTTP and streaming error messages", () => {
    const reason = `Denied\n\u202e${"x".repeat(5000)}`;
    const body = Buffer.from(JSON.stringify({ kind: "Status", reason }));
    for (const error of [
      errorFromResponse("GET /x", 403, body),
      errorFromStatus("exec", { reason }),
    ]) {
      expect(error.message).toContain("Denied x");
      expect(error.message.length).toBeLessThan(1200);
    }
  });

  it("caps a long Status message", () => {
    const body = Buffer.from(JSON.stringify({ kind: "Status", message: "m".repeat(5000) }));
    expect(errorFromResponse("GET /x", 500, body).message.length).toBeLessThan(1200);
  });
});
