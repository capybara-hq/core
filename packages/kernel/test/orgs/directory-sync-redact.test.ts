import { secret } from "@capybara-hq/plugin-sdk";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { secretValues } from "../../src/config/fields.js";
import { redactSyncError, SYNC_ERROR_MAX_CHARS } from "../../src/orgs/directory-sync-state.js";

describe("redactSyncError", () => {
  it("masks before it truncates: a secret straddling the limit leaves no fragment", () => {
    const token = "xoxb-straddling-secret";
    const message = `${"x".repeat(SYNC_ERROR_MAX_CHARS - 5)}${token} and more text after it`;
    const out = redactSyncError(message, [token]);
    expect(out.length).toBeLessThanOrEqual(SYNC_ERROR_MAX_CHARS);
    expect(out).not.toContain("xoxb");
    expect(out).toContain("***");
  });

  it("truncates a long message to the limit", () => {
    const out = redactSyncError("y".repeat(2_000), []);
    expect(out).toHaveLength(SYNC_ERROR_MAX_CHARS);
    expect(out.endsWith("…")).toBe(true);
  });

  it("masks a secret that contains another as a whole", () => {
    expect(redactSyncError("token abcdefgh and abcd", ["abcd", "abcdefgh"])).toBe(
      "token *** and ***",
    );
  });

  it("leaves values shorter than the minimum alone", () => {
    expect(redactSyncError("abc failed", ["abc"])).toBe("abc failed");
    expect(redactSyncError("abcd failed", ["abcd"])).toBe("*** failed");
  });

  it("masks record, nested and numeric secret values of a config", () => {
    const schema = z.object({
      url: z.string(),
      headers: secret(z.record(z.string(), z.string())),
      auth: z.object({ key: secret(z.string()), pin: secret(z.number()) }),
    });
    const config = {
      url: "https://open.example",
      headers: { "x-api-key": "header-secret-1" },
      auth: { key: "nested-secret-2", pin: 987654 },
    };
    const message =
      "GET https://open.example failed with header-secret-1, nested-secret-2, pin 987654";
    expect(redactSyncError(message, secretValues(schema, config))).toBe(
      "GET https://open.example failed with ***, ***, pin ***",
    );
  });
});
