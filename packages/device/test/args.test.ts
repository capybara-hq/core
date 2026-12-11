import { describe, expect, it } from "vitest";
import { parseCommandLine, USAGE, UsageError } from "../src/args.js";

describe("parseCommandLine", () => {
  it("login --json sets browser false and json", () => {
    expect(parseCommandLine(["login", "--url", "u", "--json"])).toEqual({
      command: "login",
      url: "u",
      browser: false,
      json: true,
    });
  });

  it("ceiling set takes --project-reach machine|paths|workspace", () => {
    for (const reach of ["machine", "paths", "workspace"] as const)
      expect(parseCommandLine(["ceiling", "set", "--project-reach", reach])).toEqual({
        command: "ceiling",
        action: "set",
        projectReach: reach,
      });
    let thrown: unknown;
    try {
      parseCommandLine(["ceiling", "set", "--project-reach", "os-user"]);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(UsageError);
    expect((thrown as Error).message).toMatch(/--project-reach machine\|paths\|workspace/);
    expect((thrown as Error).message).not.toMatch(/os-user/);
  });

  it("parses services list, enable and revoke", () => {
    expect(parseCommandLine(["services", "list"])).toEqual({ command: "services", action: "list" });
    expect(parseCommandLine(["services", "enable"])).toEqual({
      command: "services",
      action: "enable",
    });
    expect(parseCommandLine(["services", "revoke", "ext.agents"])).toEqual({
      command: "services",
      action: "revoke",
      key: "ext.agents",
    });
    expect(parseCommandLine(["services", "revoke", "--all"])).toEqual({
      command: "services",
      action: "revoke",
      all: true,
    });
    // consent is per connection: -c names it like every per-connection command
    expect(parseCommandLine(["services", "revoke", "ext.agents", "-c", "dev-a"])).toEqual({
      command: "services",
      action: "revoke",
      key: "ext.agents",
      connection: "dev-a",
    });
  });

  it("refuses services allow and malformed revokes", () => {
    // allowing happens in the dialog on the machine, or with prompts allow
    expect(() => parseCommandLine(["services", "allow", "ext.agents"])).toThrow(UsageError);
    expect(() => parseCommandLine(["services", "revoke", "nodot"])).toThrow(
      /<extension>\.<service>/,
    );
    expect(() => parseCommandLine(["services", "revoke"])).toThrow(UsageError);
    expect(() => parseCommandLine(["services", "revoke", "ext.agents", "--all"])).toThrow(
      UsageError,
    );
    expect(() => parseCommandLine(["services", "enable", "--all"])).toThrow(UsageError);
    expect(() => parseCommandLine(["services"])).toThrow(UsageError);
  });

  it("parses prompts list, allow and deny", () => {
    expect(parseCommandLine(["prompts", "list"])).toEqual({ command: "prompts", action: "list" });
    expect(parseCommandLine(["prompts", "allow", "0a1b2c3d", "-c", "dev-a"])).toEqual({
      command: "prompts",
      action: "allow",
      id: "0a1b2c3d",
      connection: "dev-a",
    });
    expect(parseCommandLine(["prompts", "deny", "0a1b2c3d"])).toEqual({
      command: "prompts",
      action: "deny",
      id: "0a1b2c3d",
    });
    expect(() => parseCommandLine(["prompts", "allow"])).toThrow(UsageError);
    expect(() => parseCommandLine(["prompts", "allow", "../x"])).toThrow(/not a prompt id/);
    expect(() => parseCommandLine(["prompts"])).toThrow(UsageError);
  });

  it("parses --json for ceiling show and service status only", () => {
    expect(parseCommandLine(["ceiling", "show", "--json"])).toEqual({
      command: "ceiling",
      action: "show",
      json: true,
    });
    expect(parseCommandLine(["service", "status", "--json"])).toEqual({
      command: "service",
      action: "status",
      json: true,
    });
    expect(() => parseCommandLine(["service", "start", "--json"])).toThrow(UsageError);
    expect(() =>
      parseCommandLine([
        "ceiling",
        "set",
        "--full-access",
        "allow",
        "--project-reach",
        "workspace",
        "--json",
      ]),
    ).toThrow(UsageError);
  });

  it("parses login flags; --mode is absent unless given", () => {
    expect(parseCommandLine(["login", "--url", "https://x.test"])).toEqual({
      command: "login",
      url: "https://x.test",
      browser: true,
    });
    expect(
      parseCommandLine(["login", "--url", "u", "--no-browser", "--dir", "/d", "--mode", "docker"]),
    ).toEqual({ command: "login", url: "u", browser: false, dir: "/d", mode: "docker" });
  });

  it("rejects bad input", () => {
    expect(() => parseCommandLine(["login"])).toThrow(UsageError);
    expect(() => parseCommandLine(["login", "--url", "u", "--mode", "vm"])).toThrow(UsageError);
    expect(() => parseCommandLine(["nope"])).toThrow(/unknown command/);
    expect(() => parseCommandLine(["status", "--bogus"])).toThrow(UsageError);
  });

  it("parses the other commands", () => {
    expect(parseCommandLine(["status", "--json"])).toEqual({ command: "status", json: true });
    expect(parseCommandLine(["logout"])).toEqual({ command: "logout" });
    expect(parseCommandLine(["drain"])).toEqual({ command: "drain" });
    expect(parseCommandLine(["drain", "--wait"])).toEqual({ command: "drain", wait: true });
    expect(parseCommandLine(["drain", "--wait", "--timeout", "30"])).toEqual({
      command: "drain",
      wait: true,
      timeoutSeconds: 30,
    });
    expect(() => parseCommandLine(["drain", "--timeout", "30"])).toThrow(/--timeout needs --wait/);
    expect(() => parseCommandLine(["drain", "--wait", "--timeout", "0"])).toThrow(UsageError);
    expect(() => parseCommandLine(["drain", "--wait", "--timeout", "x"])).toThrow(UsageError);
    expect(() => parseCommandLine(["drain", "now"])).toThrow(UsageError);
    expect(parseCommandLine(["policy"])).toEqual({ command: "policy", action: "show" });
    expect(parseCommandLine(["policy", "show"])).toEqual({ command: "policy", action: "show" });
    expect(parseCommandLine(["policy", "set", "cpu", "2"])).toEqual({
      command: "policy",
      action: "set",
      key: "cpu",
      value: "2",
    });
    expect(parseCommandLine(["policy", "add", "allowedDomains", "a.com"])).toEqual({
      command: "policy",
      action: "add",
      key: "allowedDomains",
      value: "a.com",
    });
    expect(parseCommandLine(["policy", "remove", "allowedDomains", "a.com"])).toEqual({
      command: "policy",
      action: "remove",
      key: "allowedDomains",
      value: "a.com",
    });
    // `--yes` is gone from policy: widening is confirmed by `ceiling set`.
    expect(() => parseCommandLine(["policy", "set", "isolation", "none", "--yes"])).toThrow(
      UsageError,
    );
    expect(() => parseCommandLine(["policy", "--yes"])).toThrow(UsageError);
    expect(() => parseCommandLine(["policy", "add", "allowedDomains"])).toThrow(UsageError);
    expect(() => parseCommandLine(["policy", "remove", "a", "b", "c"])).toThrow(UsageError);
    // the owner ceiling: each field optional, at least one, the old --full-access gone
    expect(parseCommandLine(["ceiling"])).toEqual({ command: "ceiling", action: "show" });
    expect(
      parseCommandLine(["ceiling", "set", "--outside-sandbox", "on", "--network", "open", "-y"]),
    ).toEqual({
      command: "ceiling",
      action: "set",
      outsideSandbox: true,
      network: "open",
      yes: true,
    });
    expect(parseCommandLine(["ceiling", "set", "--network", "allowlist"])).toEqual({
      command: "ceiling",
      action: "set",
      network: "allowlist",
    });
    expect(
      parseCommandLine([
        "ceiling",
        "set",
        "--outside-sandbox",
        "off",
        "--project-reach",
        "machine",
      ]),
    ).toEqual({
      command: "ceiling",
      action: "set",
      outsideSandbox: false,
      projectReach: "machine",
    });
    for (const argv of [
      ["ceiling", "set"],
      ["ceiling", "set", "--yes"],
      ["ceiling", "set", "--outside-sandbox", "allow"],
      ["ceiling", "set", "--network", "environment"],
      ["ceiling", "show", "--network", "open"],
      ["ceiling", "set", "--network", "open", "extra"],
    ])
      expect(() => parseCommandLine(argv), argv.join(" ")).toThrow(UsageError);
    expect(() =>
      parseCommandLine(["ceiling", "set", "--full-access", "allow", "--project-reach", "machine"]),
    ).toThrow(/--full-access is gone.*--outside-sandbox/);
    expect(USAGE).toMatch(/--outside-sandbox on\|off/);
    expect(USAGE).toMatch(/--project-reach machine\|paths\|workspace/);
    expect(USAGE).not.toMatch(/os-user/);
    expect(USAGE).toMatch(/policy add\|remove\|set projectPaths <dir>\[,<dir>\.\.\.\]/);
    expect(USAGE).toMatch(/comma-separated/);
    expect(USAGE).toMatch(/--network open\|allowlist/);
    // the daily mode command is gone: the owner ceiling replaced it
    for (const argv of [["mode"], ["mode", "auto"], ["mode", "sandbox", "-y"]])
      expect(() => parseCommandLine(argv)).toThrow(/unknown command mode/);
    expect(parseCommandLine(["service", "install"])).toEqual({
      command: "service",
      action: "install",
    });
    expect(parseCommandLine(["service", "status"])).toEqual({
      command: "service",
      action: "status",
    });
    expect(() => parseCommandLine(["service"])).toThrow(UsageError);
    expect(() => parseCommandLine(["service", "status", "now"])).toThrow(UsageError);
    expect(parseCommandLine([])).toEqual({ command: "help" });
  });
});

describe("--connection / -c", () => {
  it("every command but login and help takes --connection and -c", () => {
    for (const line of [
      ["status"],
      ["logout"],
      ["start"],
      ["stop"],
      ["drain"],
      ["drain", "--wait"],
      ["policy"],
      ["policy", "set", "cpu", "2"],
      ["ceiling"],
      ["ceiling", "set", "--network", "open"],
      ["keep-awake"],
      ["keep-awake", "connected", "--yes"],
      ["service", "status"],
    ]) {
      expect(parseCommandLine([...line, "-c", "dev-1"])).toMatchObject({ connection: "dev-1" });
      expect(parseCommandLine([...line, "--connection", "dev-1"])).toMatchObject({
        connection: "dev-1",
      });
      expect(parseCommandLine(line)).not.toHaveProperty("connection");
    }
    expect(() => parseCommandLine(["login", "--url", "https://x", "-c", "a"])).toThrow(UsageError);
  });

  it("an empty selector is a usage error", () => {
    expect(() => parseCommandLine(["status", "-c", ""])).toThrow(UsageError);
    expect(() => parseCommandLine(["start", "--connection", ""])).toThrow(UsageError);
  });
});
