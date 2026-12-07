import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { cleanEnv, runCliInProcess } from "./support/cli.js";

/** A valid config from the environment alone; nothing listens at the database or Redis URL. */
function testEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...cleanEnv(),
    CAPYBARA_DB__URL: "postgres://cap:cap@127.0.0.1:1/cap",
    CAPYBARA_REDIS__URL: "redis://127.0.0.1:1",
    CAPYBARA_MASTER_KEY: randomBytes(32).toString("base64"),
    ...extra,
  };
}

describe("capybara config check", () => {
  it("a clean config: exit 0, the source named, without the database or Redis", async () => {
    const r = await runCliInProcess(["config", "check"], testEnv());
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("config (file) is valid");
  }, 60_000);

  it("a value that fell back to its preset: exit 1, each path listed once", async () => {
    const r = await runCliInProcess(
      ["config", "check"],
      testEnv({ CAPYBARA_EXTENSION_HOST__CAPACITY__PRESET: "huge" }),
    );
    expect(r.code, r.stderr).toBe(1);
    expect(r.stdout).toContain("has 1 invalid value(s) that fell back");
    expect(r.stdout).toContain("  extensionHost.capacity.preset\n");
    // the fallback list is per check: a second clean run reports none
    const again = await runCliInProcess(["config", "check"], testEnv());
    expect(again.code, again.stderr).toBe(0);
  }, 60_000);

  it("an invalid config: exit 1 with the reason", async () => {
    const r = await runCliInProcess(
      ["config", "check"],
      testEnv({ CAPYBARA_CONFIG_SOURCE: "consul" }),
    );
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("config is invalid, the kernel would not start");
  }, 60_000);

  it("an unknown config command is a usage error (exit 2)", async () => {
    const r = await runCliInProcess(["config", "show"], testEnv());
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('unknown config command "show"');
  }, 60_000);
});
