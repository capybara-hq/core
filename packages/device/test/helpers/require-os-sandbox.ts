/**
 * CI's device OS sandbox jobs (`device-linux`, `device-macos` in .github/workflows/ci.yml) set
 * `CAPYBARA_TEST_REQUIRE_OS_SANDBOX=1`: there a real-sandbox test that would skip because the
 * sandbox, or something it needs (a private address, the internet), is unavailable fails instead,
 * so a broken runner can never pass by skipping. Unset (local runs), such tests skip.
 */
export const osSandboxRequired = process.env.CAPYBARA_TEST_REQUIRE_OS_SANDBOX === "1";

/** Skips the running test for `reason`, or fails it when the OS sandbox tests are required. */
export function skipUnlessRequired(context: { skip: (note?: string) => void }, reason: string) {
  if (osSandboxRequired)
    throw new Error(`CAPYBARA_TEST_REQUIRE_OS_SANDBOX=1, but this test would skip: ${reason}`);
  context.skip(reason);
}
