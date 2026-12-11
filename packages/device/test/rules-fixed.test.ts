import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseOperationRules } from "@capybara-hq/plugin-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { fixedRules } from "../src/rules/fixed.js";
import { effectiveWriteRoots, writeRootRefusal } from "../src/rules/write-roots.js";

const home = "/Users/someone";
const stateDir = `${home}/.config/capybara-device`;
const synthetic = () =>
  fixedRules({
    home,
    stateDir,
    connectionDir: `${stateDir}/connections/dev1`,
    otherConnectionDirs: [`${stateDir}/connections/dev2`, `${home}/work-b`],
  });

const rules = (writeRoots: string[] | "instance") =>
  parseOperationRules({ writeRoots, privateHosts: [], publicNetwork: "open" });

let scratch: string | undefined;
afterEach(() => {
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  scratch = undefined;
});

describe("fixed machine rules", () => {
  it("refuses / , system dirs and home ancestors", () => {
    const f = synthetic();
    expect(writeRootRefusal("/", f)).toBe("root");
    expect(writeRootRefusal("/Users", f)).toBe("home-ancestor");
    expect(writeRootRefusal("/etc", f)).toBe("system");
    expect(writeRootRefusal("/usr/local/lib", f)).toBe("system");
    expect(writeRootRefusal(home, f)).toBeNull();
    expect(writeRootRefusal(`${home}/code/app`, f)).toBeNull();
  });

  it("refuses the deny list and protected paths as write roots", () => {
    const f = synthetic();
    expect(writeRootRefusal(`${home}/.ssh`, f)).toBe("denied");
    expect(writeRootRefusal(`${home}/.aws/sso`, f)).toBe("denied");
    expect(writeRootRefusal(stateDir, f)).toBe("denied");
    expect(writeRootRefusal(`${stateDir}/connections/dev1`, f)).toBe("denied");
    expect(writeRootRefusal(`${home}/.config/fish`, f)).toBe("protected");
    expect(writeRootRefusal(`${home}/code/app/.git/hooks`, f)).toBe("protected");
    expect(writeRootRefusal(`${home}/bin`, f)).toBe("protected");
  });

  it("other connections' directories are denied", () => {
    const f = synthetic();
    expect(f.denyRead).toContain(`${stateDir}/connections/dev2`);
    expect(f.denyRead).toContain(`${home}/work-b`);
    expect(writeRootRefusal(`${stateDir}/connections/dev2`, f)).toBe("denied");
    expect(writeRootRefusal(`${home}/work-b/sub`, f)).toBe("denied");
    expect(writeRootRefusal(`${home}/work-bb`, f)).toBeNull();
  });

  it("the deny list covers the SDK secrets, the state and every connection", () => {
    const f = synthetic();
    expect(f.home).toBe(home);
    expect(f.stateDir).toBe(stateDir);
    for (const p of [`${home}/.ssh`, `${home}/.zsh_history`, `${home}/.config/capybara-device`])
      expect(f.denyRead).toContain(p);
    expect(f.protectedWrite).toContain(`${home}/.zshrc`);
    expect(f.protectedWrite).toContain(`${home}/bin`);
    expect(f.protectedWrite).toContain(`${home}/.ssh`);
  });

  it("keeps the admissible write roots and reports the refused ones", () => {
    const f = synthetic();
    expect(
      effectiveWriteRoots(
        rules([`${home}/code/app`, "/", `${home}/work-b`, `${home}/code/app`]),
        f,
      ),
    ).toEqual({
      roots: [`${home}/code/app`],
      refused: [
        { root: "/", reason: "root" },
        { root: `${home}/work-b`, reason: "denied" },
      ],
    });
    expect(effectiveWriteRoots(rules("instance"), f)).toEqual({
      roots: [],
      refused: [{ root: "instance", reason: "instance" }],
    });
  });

  it("denies the target of a secret path that is a link, and resolves roots", () => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), "cap-rules-")));
    const h = join(scratch, "home");
    mkdirSync(join(scratch, "dotfiles", "aws"), { recursive: true });
    mkdirSync(join(h, "code"), { recursive: true });
    symlinkSync(join(scratch, "dotfiles", "aws"), join(h, ".aws"));
    symlinkSync(join(h, ".aws"), join(h, "code", "aws-link"));
    const f = fixedRules({
      home: h,
      stateDir: join(h, ".config", "capybara-device"),
      connectionDir: join(h, ".config", "capybara-device", "connections", "dev1"),
      otherConnectionDirs: [],
    });
    expect(f.denyRead).toContain(join(scratch, "dotfiles", "aws"));
    expect(writeRootRefusal(join(scratch, "dotfiles", "aws"), f)).toBe("denied");
    expect(effectiveWriteRoots(rules([join(h, "code", "aws-link"), join(h, "code")]), f)).toEqual({
      roots: [join(h, "code")],
      refused: [{ root: join(h, "code", "aws-link"), reason: "denied" }],
    });
  });
});
