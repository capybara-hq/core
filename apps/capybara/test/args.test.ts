import { describe, expect, it } from "vitest";
import { parseCli, USAGE, UsageError } from "../src/args.js";

describe("parseCli", () => {
  it("start 与 --role", () => {
    expect(parseCli(["start"])).toEqual({ command: "start" });
    expect(parseCli(["start", "--role", "api,worker"])).toEqual({
      command: "start",
      roles: ["api", "worker"],
    });
    expect(parseCli(["start", "--role=worker, worker"])).toEqual({
      command: "start",
      roles: ["worker"],
    });
  });

  it("migrate 与 help", () => {
    expect(parseCli(["migrate"])).toEqual({ command: "migrate" });
    expect(parseCli([])).toEqual({ command: "help" });
    expect(parseCli(["start", "-h"])).toEqual({ command: "help" });
  });

  it("the help names the deployment role super admin", () => {
    expect(USAGE).toContain("Make a local account a super admin");
    expect(USAGE).toContain("Revoke super admin from a local account");
    expect(USAGE).not.toMatch(/enterprise/i);
  });

  it("rejects the retired permission cutover command", () => {
    expect(() => parseCli(["permissions", "cutover", "report"])).toThrow(UsageError);
    expect(USAGE).not.toContain("permissions cutover");
  });

  it("admin create", () => {
    expect(parseCli(["admin", "create", "--login", "root", "--display-name", "Root"])).toEqual({
      command: "admin-create",
      login: "root",
      displayName: "Root",
      ifNone: false,
    });
    expect(
      parseCli(["admin", "create", "--login=root", "--display-name=Root", "--email", "r@x.io"]),
    ).toEqual({
      command: "admin-create",
      login: "root",
      displayName: "Root",
      email: "r@x.io",
      ifNone: false,
    });
    expect(() => parseCli(["admin", "create", "--display-name", "R"])).toThrow(/--login/);
    expect(() => parseCli(["admin", "create", "--login", "r"])).toThrow(/--display-name/);
    expect(() => parseCli(["admin"])).toThrow(UsageError);
    expect(() => parseCli(["admin", "delete", "--login", "r"])).toThrow(/unknown admin command/);
    expect(() =>
      parseCli(["admin", "create", "--login", "r", "--display-name", "R", "--password", "x"]),
    ).toThrow(UsageError);
    expect(() => parseCli(["admin", "create", "--login", "r", "--display-name", "R", "x"])).toThrow(
      /unexpected argument/,
    );
    expect(() => parseCli(["start", "--login", "r"])).toThrow(/only valid for admin create/);
    expect(() => parseCli(["admin", "create", "--role", "api"])).toThrow(/only valid for start/);
  });

  it("admin create --if-none --password-file", () => {
    expect(
      parseCli([
        "admin",
        "create",
        "--login",
        "a",
        "--display-name",
        "A",
        "--if-none",
        "--password-file",
        "/run/secrets/pw",
      ]),
    ).toEqual({
      command: "admin-create",
      login: "a",
      displayName: "A",
      ifNone: true,
      passwordFile: "/run/secrets/pw",
    });
    expect(() =>
      parseCli(["admin", "create", "--login", "a", "--display-name", "A", "--password-file", ""]),
    ).toThrow(/--password-file/);
    for (const opt of [["--if-none"], ["--password-file", "/pw"]]) {
      expect(() => parseCli(["start", ...opt])).toThrow(/only valid for admin create/);
      expect(() => parseCli(["admin", "grant", "a", ...opt])).toThrow(
        /only valid for admin create/,
      );
      expect(() => parseCli(["extensions", "list", ...opt])).toThrow(/only valid for admin create/);
    }
  });

  it("admin grant / revoke <login>", () => {
    expect(parseCli(["admin", "grant", "alice"])).toEqual({
      command: "admin-grant",
      login: "alice",
      grant: true,
    });
    expect(parseCli(["admin", "revoke", "alice"])).toEqual({
      command: "admin-grant",
      login: "alice",
      grant: false,
    });
    expect(() => parseCli(["admin", "grant"])).toThrow(/needs a login/);
    expect(() => parseCli(["admin", "revoke", " "])).toThrow(/needs a login/);
    expect(() => parseCli(["admin", "grant", "a", "b"])).toThrow(/unexpected argument/);
    expect(() => parseCli(["admin", "grant", "a", "--login", "b"])).toThrow(
      /only valid for admin create/,
    );
    expect(() => parseCli(["admin", "revoke", "a", "--role", "api"])).toThrow(
      /only valid for start/,
    );
    expect(() => parseCli(["admin", "grant", "a", "--yes"])).toThrow(UsageError);
  });

  it("config check takes no argument or option", () => {
    expect(parseCli(["config", "check"])).toEqual({ command: "config-check" });
    expect(() => parseCli(["config"])).toThrow(/missing config command/);
    expect(() => parseCli(["config", "show"])).toThrow(/unknown config command "show"/);
    expect(() => parseCli(["config", "check", "x"])).toThrow(/unexpected argument "x"/);
    expect(() => parseCli(["config", "check", "--yes"])).toThrow(/--yes is only valid/);
    expect(() => parseCli(["config", "check", "--role", "api"])).toThrow(/only valid for start/);
  });

  it("relogin residual is a dry run unless --apply comes with a reason", () => {
    expect(parseCli(["relogin", "residual"])).toEqual({
      command: "relogin-residual",
      apply: false,
    });
    expect(parseCli(["relogin", "residual", "--apply", "--reason", " gate 1C "])).toEqual({
      command: "relogin-residual",
      apply: true,
      reason: "gate 1C",
    });
    expect(() => parseCli(["relogin", "residual", "--apply"])).toThrow(/needs --reason/);
    expect(() => parseCli(["relogin", "residual", "--reason", "x"])).toThrow(/needs --apply/);
    expect(() => parseCli(["relogin"])).toThrow(/missing relogin command/);
    expect(() => parseCli(["relogin", "purge"])).toThrow(/unknown relogin command "purge"/);
    expect(() => parseCli(["secrets", "rewrap", "--apply"])).toThrow(/only valid for relogin/);
  });

  it("secrets rewrap takes no argument or option", () => {
    expect(parseCli(["secrets", "rewrap"])).toEqual({ command: "secrets-rewrap" });
    expect(() => parseCli(["secrets"])).toThrow(/missing secrets command/);
    expect(() => parseCli(["secrets", "rotate"])).toThrow(/unknown secrets command "rotate"/);
    expect(() => parseCli(["secrets", "rewrap", "x"])).toThrow(/unexpected argument "x"/);
    expect(() => parseCli(["secrets", "rewrap", "--yes"])).toThrow(/--yes is only valid/);
    expect(() => parseCli(["secrets", "rewrap", "--role", "api"])).toThrow(/only valid for start/);
    expect(() => parseCli(["secrets", "rewrap", "--login", "a"])).toThrow(/only valid for admin/);
  });

  it("extensions review / approve", () => {
    expect(parseCli(["extensions", "check-realms"])).toEqual({
      command: "extensions-check-realms",
    });
    expect(parseCli(["extensions", "review"])).toEqual({ command: "extensions-review" });
    expect(parseCli(["extensions", "approve", "todo"])).toEqual({
      command: "extensions-approve",
      name: "todo",
      yes: false,
    });
    expect(parseCli(["extensions", "approve", "todo", "--yes"])).toEqual({
      command: "extensions-approve",
      name: "todo",
      yes: true,
    });
    expect(parseCli(["extensions", "approve", "-y", "todo"])).toMatchObject({ yes: true });
    // an install record's revision review: its hash and each full-access realm (plan task 1.4a)
    const hash = `review:v1:${"0".repeat(64)}`;
    expect(
      parseCli([
        "extensions",
        "approve",
        "todo",
        "--review-hash",
        hash,
        "--acknowledge-full-access",
        "server, device",
      ]),
    ).toEqual({
      command: "extensions-approve",
      name: "todo",
      yes: false,
      reviewHash: hash,
      acknowledgeFullAccess: ["server", "device"],
    });
    expect(() =>
      parseCli(["extensions", "approve", "todo", "--acknowledge-full-access", "kernel"]),
    ).toThrow(/server, browser and device/);
    expect(() => parseCli(["extensions", "review", "--acknowledge-full-access", "server"])).toThrow(
      /only valid for extensions approve/,
    );
    expect(() => parseCli(["extensions", "review", "--review-hash", hash])).toThrow(
      /only valid for bootstrap approve and extensions approve/,
    );
    expect(() => parseCli(["extensions"])).toThrow(/missing extensions command/);
    expect(() => parseCli(["extensions", "remove", "x"])).toThrow(/unknown extensions command/);
    expect(() => parseCli(["extensions", "approve"])).toThrow(/extension name/);
    expect(() => parseCli(["extensions", "approve", "a", "b"])).toThrow(/unexpected argument/);
    expect(() => parseCli(["extensions", "review", "x"])).toThrow(/unexpected argument/);
    expect(() => parseCli(["extensions", "review", "--yes"])).toThrow(
      /only valid for extensions approve and extensions install/,
    );
    expect(() => parseCli(["extensions", "review", "--role", "api"])).toThrow(
      /only valid for start/,
    );
    expect(() => parseCli(["extensions", "approve", "a", "--login", "r"])).toThrow(
      /only valid for admin create/,
    );
    expect(() => parseCli(["start", "--yes"])).toThrow(
      /only valid for extensions approve, extensions install, plugins import and device-engine enroll/,
    );
    expect(() =>
      parseCli(["admin", "create", "--login", "r", "--display-name", "R", "--yes"]),
    ).toThrow(
      /only valid for extensions approve, extensions install, plugins import and device-engine enroll/,
    );
  });

  it("plugins manages the catalog; the extension subcommands are not plugins subcommands", () => {
    expect(parseCli(["plugins", "list"])).toEqual({ command: "plugins-list" });
    expect(parseCli(["plugins", "import", "./a.tgz"])).toEqual({
      command: "plugins-import",
      target: "./a.tgz",
      yes: false,
    });
    expect(parseCli(["plugins", "import", "npm:@acme/a@1.0.0", "-y"])).toEqual({
      command: "plugins-import",
      target: "npm:@acme/a@1.0.0",
      yes: true,
    });
    // The import always deploys the extension: the old flag is an unknown option
    expect(() =>
      parseCli(["plugins", "import", "npm:@acme/a@1.0.0", "--deploy-extension"]),
    ).toThrow();
    for (const sub of ["approve", "review", "enable", "disable", "uninstall", "state"]) {
      expect(() => parseCli(["plugins", sub, "slack", "--yes"])).toThrow(UsageError);
    }
    expect(() => parseCli(["plugins"])).toThrow(/missing plugins command/);
    expect(() => parseCli(["plugins", "import"])).toThrow(/needs a package/);
    expect(() => parseCli(["plugins", "import", "a", "b"])).toThrow(/unexpected argument/);
    expect(() => parseCli(["plugins", "list", "--yes"])).toThrow(UsageError);
    expect(USAGE).toContain("capybara extensions install");
    expect(USAGE).toContain("capybara plugins import");
  });

  it("extensions list / install / enable / disable / uninstall", () => {
    expect(parseCli(["extensions", "list"])).toEqual({ command: "extensions-list" });
    expect(parseCli(["extensions", "install", "./life.tgz"])).toEqual({
      command: "extensions-install",
      target: "./life.tgz",
      yes: false,
    });
    expect(parseCli(["extensions", "install", "./life.tgz", "--yes"])).toMatchObject({ yes: true });
    expect(parseCli(["extensions", "install", "npm:@acme/plugin-x@1.2.3"])).toEqual({
      command: "extensions-install",
      target: "npm:@acme/plugin-x@1.2.3",
      yes: false,
    });
    for (const action of ["enable", "disable", "uninstall"] as const) {
      expect(parseCli(["extensions", action, "life"])).toEqual({
        command: "extensions-state",
        name: "life",
        action,
      });
      expect(() => parseCli(["extensions", action])).toThrow(/extension name/);
      expect(() => parseCli(["extensions", action, "a", "b"])).toThrow(/unexpected argument/);
      expect(() => parseCli(["extensions", action, "a", "--yes"])).toThrow(
        /only valid for extensions approve and extensions install/,
      );
    }
    expect(parseCli(["extensions", "db-login", "rotate", "life"])).toEqual({
      command: "extensions-db-login-rotate",
      name: "life",
    });
    expect(() => parseCli(["extensions", "db-login"])).toThrow(/expected rotate/);
    expect(() => parseCli(["extensions", "db-login", "rotate"])).toThrow(/extension name/);
    expect(() => parseCli(["extensions", "db-login", "rotate", "a", "b"])).toThrow(
      /unexpected argument/,
    );
    expect(() => parseCli(["extensions", "install"])).toThrow(/needs a package/);
    expect(() => parseCli(["extensions", "list", "x"])).toThrow(/unexpected argument/);
  });

  it("requires an explicit bootstrap hash and a lossless cleanup epoch", () => {
    const hash = "bootstrap:v1:" + "0".repeat(64);
    const args = ["bootstrap", "approve", "--review-hash", hash, "--cleanup-epoch"];
    expect(parseCli([...args, "9007199254740993"])).toMatchObject({
      cleanupEpoch: "9007199254740993",
    });
    for (const invalid of ["0", "1.5", "01", "9223372036854775808"])
      expect(() => parseCli([...args, invalid])).toThrow(UsageError);
    for (const prefix of [["bootstrap", "approve"], ["bootstrap", "review"], ["start"]])
      expect(() => parseCli([...prefix, "--cleanup-epoch", "1"])).toThrow(UsageError);
  });
  it("bootstrap review [--print-review] and approve [--review-hash]", () => {
    const hash = `bootstrap:v1:${"a".repeat(64)}`;
    expect(parseCli(["bootstrap", "review"])).toEqual({
      command: "bootstrap-review",
      printReview: false,
    });
    expect(parseCli(["bootstrap", "review", "--print-review", "--dir", "/b"])).toEqual({
      command: "bootstrap-review",
      dir: "/b",
      printReview: true,
    });
    expect(parseCli(["bootstrap", "approve"])).toEqual({ command: "bootstrap-approve" });
    expect(
      parseCli(["bootstrap", "approve", "--review-hash", hash, "--extra-manifest", "/e.json"]),
    ).toEqual({ command: "bootstrap-approve", reviewHash: hash, extraManifest: "/e.json" });
    expect(() => parseCli(["bootstrap", "approve", "--review-hash", "review:v1:x"])).toThrow(
      /--review-hash needs/,
    );
    expect(() => parseCli(["bootstrap", "approve", "--print-review"])).toThrow(
      /only valid for bootstrap review/,
    );
    expect(() => parseCli(["bootstrap", "review", "--review-hash", hash])).toThrow(
      /only valid for bootstrap approve/,
    );
    expect(() => parseCli(["bootstrap", "--review-hash", hash])).toThrow(UsageError);
    expect(() => parseCli(["bootstrap", "review", "extra"])).toThrow(/unexpected argument/);
    expect(() => parseCli(["bootstrap", "approve", "--role", "api"])).toThrow(
      /only valid for start/,
    );
    expect(USAGE).toContain("capybara bootstrap review [--print-review]");
    expect(USAGE).toContain("capybara bootstrap approve [--review-hash <hash>]");
  });

  it("bootstrap [--dir] [--manifest]; start has no --bootstrap-dir", () => {
    expect(parseCli(["bootstrap"])).toEqual({ command: "bootstrap" });
    expect(parseCli(["bootstrap", "--dir", "/b", "--manifest=/m.json"])).toEqual({
      command: "bootstrap",
      dir: "/b",
      manifest: "/m.json",
    });
    expect(parseCli(["bootstrap", "--extra-manifest", "/e.json"])).toEqual({
      command: "bootstrap",
      extraManifest: "/e.json",
    });
    expect(() => parseCli(["bootstrap", "--extra-manifest", " "])).toThrow(/needs a path/);
    expect(() => parseCli(["migrate", "--extra-manifest", "/e.json"])).toThrow(
      /only valid for bootstrap/,
    );
    // Removed: the directory is the config key bootstrap.dir
    expect(() => parseCli(["start", "--bootstrap-dir", "/b"])).toThrow(UsageError);
    expect(() => parseCli(["bootstrap", "--dir", " "])).toThrow(/--dir needs a path/);
    expect(() => parseCli(["bootstrap", "x"])).toThrow(/unexpected argument/);
    expect(() => parseCli(["bootstrap", "--role", "api"])).toThrow(/only valid for start/);
    expect(() => parseCli(["migrate", "--dir", "/b"])).toThrow(/only valid for bootstrap/);
    expect(() => parseCli(["plugins", "list", "--manifest", "/m"])).toThrow(
      /only valid for bootstrap/,
    );
    expect(() => parseCli(["bootstrap", "--bootstrap-dir", "/b"])).toThrow(UsageError);
    expect(USAGE).not.toContain("--bootstrap-dir");
    expect(USAGE).toContain("capybara bootstrap [--dir <path>] [--manifest <path>]");
  });

  it("rejects the removed permission migration command", () => {
    expect(() => parseCli(["config", "migrate-permissions", "--in", "a", "--out", "b"])).toThrow(
      UsageError,
    );
  });

  it("非法输入抛 UsageError", () => {
    expect(() => parseCli(["start", "--role", "db"])).toThrow(UsageError);
    expect(() => parseCli(["start", "--role", ","])).toThrow(/at least one/);
    expect(() => parseCli(["migrate", "--role", "api"])).toThrow(/only valid for start/);
    expect(() => parseCli(["deploy"])).toThrow(/unknown command/);
    expect(() => parseCli(["start", "--port", "1"])).toThrow(UsageError);
    expect(() => parseCli(["start", "extra"])).toThrow(/unexpected argument/);
  });

  it("doctor isolation parses and forwards setup.sh precheck options", () => {
    expect(parseCli(["doctor", "isolation"])).toEqual({
      command: "doctor-isolation",
      precheckArgs: [],
    });
    expect(
      parseCli([
        "doctor",
        "isolation",
        "--compose-dir",
        "/opt/capybara",
        "--bundled-postgres",
        "--any-os",
        "--image-prefix",
        "",
        "--state-mount",
        "/srv/capyiso",
      ]),
    ).toEqual({
      command: "doctor-isolation",
      precheckArgs: [
        "--compose-dir",
        "/opt/capybara",
        "--bundled-postgres",
        "--any-os",
        "--image-prefix",
        "",
        "--state-mount",
        "/srv/capyiso",
      ],
    });
    expect(USAGE).toContain("capybara doctor isolation");
    expect(() => parseCli(["doctor"])).toThrow(/missing doctor command/);
    expect(() => parseCli(["doctor", "network"])).toThrow(/unknown doctor command "network"/);
    expect(() => parseCli(["doctor", "isolation", "extra"])).toThrow(/unexpected argument "extra"/);
    expect(() => parseCli(["doctor", "isolation", "--compose-dir", ""])).toThrow(
      /--compose-dir needs a value/,
    );
    expect(() => parseCli(["doctor", "isolation", "--engine-socket", "/tmp/x"])).toThrow(
      UsageError,
    );
    expect(() => parseCli(["doctor", "isolation", "--role", "api"])).toThrow(
      /only valid for start/,
    );
    expect(() => parseCli(["doctor", "isolation", "--yes"])).toThrow(UsageError);
    expect(() => parseCli(["doctor", "isolation", "--login", "a"])).toThrow(
      /only valid for admin create/,
    );
    expect(() => parseCli(["start", "--compose-dir", "/opt/capybara"])).toThrow(
      /only valid for doctor isolation/,
    );
    expect(() => parseCli(["migrate", "--any-os"])).toThrow(/only valid for doctor isolation/);
  });
});

describe("startup permission activation", () => {
  const hash = "a".repeat(64);
  it.each([false, true])("preserves the expected hash with roles=%s", (roles) => {
    for (const flag of [
      ["--activate-permission-config", hash],
      [`--activate-permission-config=${hash}`],
    ]) {
      expect(parseCli(["start", ...flag, ...(roles ? ["--role", "api"] : [])])).toEqual({
        command: "start",
        activatePermissionConfig: hash,
        ...(roles ? { roles: ["api"] } : {}),
      });
    }
  });
  it.each([
    [],
    [""],
    [" "],
    ["A".repeat(64)],
    [`${"a".repeat(64)}\n`],
    ["a".repeat(63)],
    ["force"],
    [hash, `--activate-permission-config=${hash}`],
  ])("refuses invalid or repeated activation %j", (...values) => {
    expect(() => parseCli(["start", "--activate-permission-config", ...values])).toThrow(
      UsageError,
    );
  });
  it.each([
    [],
    ["help"],
    ["migrate"],
    ["bootstrap"],
    ["admin", "create"],
    ["admin", "grant", "a"],
    ["extensions", "list"],
    ["plugins", "list"],
  ])("refuses activation outside start %j", (...command) => {
    expect(() => parseCli([...command, "--activate-permission-config", hash])).toThrow(UsageError);
  });
});
