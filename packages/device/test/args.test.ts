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

  it("unrecognized commands are rejected", () => {
    for (const argv of [
      ["doctor"],
      ["ceiling"],
      ["ceiling", "set", "--network", "open"],
      ["policy"],
      ["policy", "add", "allowedDomains", "a.com"],
      ["keep-awake"],
      ["keep-awake", "connected"],
      ["mode", "auto"],
    ])
      expect(() => parseCommandLine(argv)).toThrow(`unknown command ${argv[0]}`);
    expect(USAGE).not.toMatch(/ceiling|keep-awake|policy |--mode|--dir/);
  });

  it("--mode is refused", () => {
    for (const argv of [
      ["login", "--url", "u", "--mode", "docker"],
      ["login", "--url", "u", "--mode", "os"],
      ["login", "--url", "u", "--dir", "/d"],
    ])
      expect(() => parseCommandLine(argv)).toThrow(UsageError);
  });

  it("parses services list, enable and revoke", () => {
    expect(parseCommandLine(["services", "list"])).toEqual({ command: "services", action: "list" });
    expect(parseCommandLine(["services", "enable"])).toEqual({
      command: "services",
      action: "enable",
    });
    expect(parseCommandLine(["services", "revoke", "--all"])).toEqual({
      command: "services",
      action: "revoke",
      all: true,
    });
  });

  it("refuses services allow and malformed revokes", () => {
    // allowing happens in the dialog on the machine, or with prompts allow
    expect(() => parseCommandLine(["services", "allow", "ext.agents"])).toThrow(UsageError);
    expect(() => parseCommandLine(["services", "revoke", "ext.agents"])).toThrow(UsageError);
    expect(() => parseCommandLine(["services", "revoke"])).toThrow(UsageError);
    expect(() => parseCommandLine(["services", "revoke", "ext.agents", "--all"])).toThrow(
      UsageError,
    );
    expect(() => parseCommandLine(["services", "enable", "--all"])).toThrow(UsageError);
    expect(() => parseCommandLine(["services"])).toThrow(UsageError);
  });

  it("parses outside-sandbox status, on, off and never", () => {
    for (const action of ["status", "on", "off"] as const)
      expect(parseCommandLine(["outside-sandbox", action])).toEqual({
        command: "outside-sandbox",
        action,
      });
    expect(parseCommandLine(["outside-sandbox", "on", "--yes", "-c", "dev-a"])).toEqual({
      command: "outside-sandbox",
      action: "on",
      yes: true,
      connection: "dev-a",
    });
    // --yes confirms turning it on only
    expect(() => parseCommandLine(["outside-sandbox", "off", "--yes"])).toThrow(/only for/);
    expect(() => parseCommandLine(["outside-sandbox"])).toThrow(UsageError);
    expect(() => parseCommandLine(["outside-sandbox", "allow"])).toThrow(UsageError);
    expect(() => parseCommandLine(["outside-sandbox", "on", "now"])).toThrow(UsageError);
  });

  it("rejects the removed prompt queue", () =>
    expect(() => parseCommandLine(["prompts", "list"])).toThrow(UsageError));
  it("parses --json for service status only", () => {
    expect(parseCommandLine(["service", "status", "--json"])).toEqual({
      command: "service",
      action: "status",
      json: true,
    });
    expect(() => parseCommandLine(["service", "start", "--json"])).toThrow(UsageError);
  });

  it("parses login flags", () => {
    expect(parseCommandLine(["login", "--url", "https://x.test"])).toEqual({
      command: "login",
      url: "https://x.test",
      browser: true,
    });
    expect(parseCommandLine(["login", "--url", "u", "--no-browser"])).toEqual({
      command: "login",
      url: "u",
      browser: false,
    });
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
      ["services", "list"],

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
