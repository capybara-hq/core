import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseOperationRules } from "@capybara-hq/plugin-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { separateGitdirs, writeRuleParts } from "../src/exec/runtime-config.js";
import { WritePolicy } from "../src/exec/write-vetting.js";
import { assertMainThread } from "../src/files/ops.js";
import {
  coveredBy,
  fixedRules,
  gitIncludeTargets,
  MACHINE_PROTECTED_HOME_PATHS,
  oldStateDirs,
  otherConnectionDirs,
} from "../src/rules/fixed.js";
import { effectiveWriteRoots, writeRootRefusal } from "../src/rules/write-roots.js";

const home = "/Users/someone";
const stateDir = `${home}/.capybara/device`;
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
  it("refuses / , system dirs, home ancestors and the home itself", () => {
    const f = synthetic();
    expect(writeRootRefusal("/", f)).toBe("root");
    expect(writeRootRefusal("/Users", f)).toBe("home-ancestor");
    expect(writeRootRefusal("/etc", f)).toBe("system");
    expect(writeRootRefusal("/usr/local/lib", f)).toBe("system");
    expect(writeRootRefusal(home, f)).toBe("home");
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

  it("protects the shells', editors' and git's home locations, and what they link to", () => {
    const f = synthetic();
    for (const e of MACHINE_PROTECTED_HOME_PATHS)
      expect(f.protectedWrite, e).toContain(join(home, e.slice(2)));
    expect(f.protectedWrite).toContain(`${home}/.config/fish`);
    expect(f.protectedWrite).toContain(`${home}/.ipython/profile_default/startup`);
    // covered by the SDK tables already, so listed once
    expect(f.protectedWrite).toContain(`${home}/.gitconfig`);
    expect(f.protectedWrite).toContain(`${home}/library/launchagents`);
    expect(MACHINE_PROTECTED_HOME_PATHS).not.toContain("~/.gitconfig");
    expect(writeRootRefusal(`${home}/.config/nvim`, f)).toBe("protected");
    expect(writeRootRefusal(`${home}/.oh-my-zsh/custom`, f)).toBe("protected");
    if (process.platform === "win32") return;
    scratch = realpathSync(mkdtempSync(join(tmpdir(), "cap-fixed-link-")));
    const linked = join(scratch, "home");
    mkdirSync(join(scratch, "dotfiles/nvim"), { recursive: true });
    mkdirSync(join(linked, ".config"), { recursive: true });
    symlinkSync(join(scratch, "dotfiles/nvim"), join(linked, ".config/nvim"));
    const g = fixedRules({
      home: linked,
      stateDir: join(linked, "capybara-device"),
      connectionDir: join(linked, "capybara-device/connections/a"),
      otherConnectionDirs: [],
    });
    expect(g.protectedWrite).toContain(join(scratch, "dotfiles/nvim"));
  });

  it("protects the files the owner's global git configuration includes, followed through", () => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), "cap-fixed-gitinc-")));
    const h = join(scratch, "home");
    mkdirSync(join(h, ".config/git"), { recursive: true });
    mkdirSync(join(h, "dots"));
    writeFileSync(
      join(h, ".gitconfig"),
      [
        "[user]",
        "\tname = o",
        "[include]",
        "\tpath = ~/dots/a.inc ; a comment",
        '[includeIf "gitdir:~/work/"]',
        '\tPath = "rel/b.inc"',
        "[core]",
        "\tpath = /not/an/include",
      ].join("\n"),
    );
    writeFileSync(join(h, "dots/a.inc"), "[include] path = ../dots/c.inc\n");
    writeFileSync(join(h, ".config/git/config"), "[include]\n\tpath = /abs/d.inc\n");
    const targets = gitIncludeTargets(h, {});
    expect(targets.sort()).toEqual(
      [join(h, "dots/a.inc"), join(h, "rel/b.inc"), join(h, "dots/c.inc"), "/abs/d.inc"].sort(),
    );
    const f = fixedRules({
      home: h,
      stateDir: join(h, "capybara-device"),
      connectionDir: join(h, "capybara-device/connections/a"),
      otherConnectionDirs: [],
    });
    for (const t of targets) expect(f.protectedWrite).toContain(t);
    expect(f.protectedWrite).toContain(join(h, ".config/starship.toml"));
    // no configuration at all: nothing to add
    expect(gitIncludeTargets(join(scratch, "nobody"), {})).toEqual([]);
    // the files the environment names are global configuration too, and followed
    mkdirSync(join(scratch, "xdg/git"), { recursive: true });
    writeFileSync(join(scratch, "xdg/git/config"), "[include]\n\tpath = x.inc\n");
    writeFileSync(join(scratch, "global"), "");
    expect(
      gitIncludeTargets(join(scratch, "nobody"), {
        XDG_CONFIG_HOME: join(scratch, "xdg"),
        GIT_CONFIG_GLOBAL: join(scratch, "global"),
        // a relative value names nothing
        HOME: "relative",
      }).sort(),
    ).toEqual(
      [
        join(scratch, "global"),
        join(scratch, "xdg/git/config"),
        join(scratch, "xdg/git/x.inc"),
      ].sort(),
    );
    expect(gitIncludeTargets(join(scratch, "nobody"), { XDG_CONFIG_HOME: "rel" })).toEqual([]);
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
    for (const p of [`${home}/.ssh`, `${home}/.zsh_history`, `${home}/.capybara/device`])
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

describe("~/.capybara, other connections and the machine's own workspace", () => {
  const layout = () => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), "cap-capy-")));
    const h = join(scratch, "home");
    const machine = join(h, ".capybara", "device");
    for (const d of [
      join(machine, "connections", "dev1"),
      join(machine, "connections", "dev2"),
      join(h, ".capybara", "devices", "dev1"),
      join(h, ".capybara", "devices", "dev2"),
      join(h, ".capybara", "devices", ".install-cache"),
      join(h, ".capybara", "workspace", "dev1"),
      join(h, ".capybara", "workspace", "dev2"),
      join(scratch, "tmp", "capybara-op-dev1"),
      join(scratch, "tmp", "capybara-op-dev2"),
    ])
      mkdirSync(d, { recursive: true });
    return { h, machine, own: join(h, ".capybara", "workspace", "dev1") };
  };

  it("other connections' state, device directory, workspace and temp dir go on the deny list", () => {
    const { h, machine } = layout();
    const others = otherConnectionDirs({
      machineDir: machine,
      deviceId: "dev1",
      tempBase: join(scratch as string, "tmp"),
    });
    expect(others.sort()).toEqual(
      [
        join(machine, "connections", "dev2"),
        join(h, ".capybara", "devices", "dev2"),
        join(h, ".capybara", "workspace", "dev2"),
        join(scratch as string, "tmp", "capybara-op-dev2"),
      ].sort(),
    );
  });

  it("the machine exempts only the workspace it computes itself, never one the kernel names", () => {
    const { h, machine, own } = layout();
    const f = fixedRules({
      home: h,
      stateDir: machine,
      connectionDir: join(machine, "connections", "dev1"),
      otherConnectionDirs: otherConnectionDirs({ machineDir: machine, deviceId: "dev1" }),
      ownFreeRoot: own,
    });
    const { roots, refused } = effectiveWriteRoots(
      rules([
        own,
        join(own, "app"),
        join(h, ".capybara", "workspace", "dev2"),
        join(h, ".capybara", "devices", "dev1"),
        join(h, ".capybara", "device"),
        join(h, ".capybara"),
      ]),
      f,
    );
    expect(roots).toEqual([own, join(own, "app")]);
    expect(refused.map((r) => r.reason)).toEqual(["denied", "denied", "denied", "denied"]);
    // without its own workspace computed, nothing under ~/.capybara is writable
    const none = fixedRules({
      home: h,
      stateDir: machine,
      connectionDir: join(machine, "connections", "dev1"),
      otherConnectionDirs: [],
    });
    expect(writeRootRefusal(own, none)).toBe("denied");
  });

  it("protects the editor, terminal, direnv and REPL startup locations of the home", () => {
    for (const p of [
      "~/.vim",
      "~/.emacs",
      "~/.emacs.d",
      "~/.config/emacs",
      "~/.config/direnv",
      "~/.config/wezterm",
      "~/.config/kitty",
      "~/.config/alacritty",
      "~/.config/zed",
      "~/.condarc",
      "~/.Rprofile",
      "~/.Renviron",
      "~/.digrc",
      "~/.screenrc",
    ])
      expect(MACHINE_PROTECTED_HOME_PATHS, p).toContain(p);
    const f = synthetic();
    expect(writeRootRefusal(`${home}/.config/direnv`, f)).toBe("protected");
    expect(writeRootRefusal(`${home}/.emacs.d/lisp`, f)).toBe("protected");
  });
});

describe("in-process file operations", () => {
  it("run only on the main thread", () => {
    expect(() => assertMainThread(true)).not.toThrow();
    expect(() => assertMainThread(false)).toThrow(/only on the main thread/);
  });
});

describe("separate gitdirs", () => {
  it("a write root's gitdir and common dir with other names get the bare-repository protections", () => {
    scratch = realpathSync(mkdtempSync(join(tmpdir(), "cap-sepgit-")));
    const root = join(scratch, "app");
    const storage = join(scratch, "meta", "storage");
    const common = join(scratch, "meta", "common");
    mkdirSync(root, { recursive: true });
    mkdirSync(storage, { recursive: true });
    mkdirSync(common, { recursive: true });
    writeFileSync(join(root, ".git"), "gitdir: ../meta/storage\n");
    writeFileSync(join(storage, "commondir"), "../common\n");
    expect(separateGitdirs(root)).toEqual([storage, common]);
    const f = synthetic();
    const parts = writeRuleParts([root], f);
    for (const name of [
      "config",
      "config.worktree",
      "commondir",
      "gitdir",
      "hooks",
      "info/attributes",
    ])
      expect(parts.denyWrite).toContain(join(storage, name));
    expect(
      parts.writeRegexRules.some((r) => r.action === "deny" && new RegExp(r.regex).test(storage)),
    ).toBe(true);
    // the shared matcher (Linux merges) refuses the same writes, allows objects
    const policy = new WritePolicy([root, storage], f, false);
    expect(policy.allows(join(storage, "config"), "write", "file")).toBe(false);
    expect(policy.allows(join(storage, "hooks", "pre-commit"), "write", "file")).toBe(false);
    // a gitdir the name rules cover is left to them
    writeFileSync(join(root, ".git"), "gitdir: ../meta/x.git\n");
    mkdirSync(join(scratch, "meta", "x.git"));
    expect(separateGitdirs(root)).toEqual([]);
  });
});

describe("the state directory of earlier releases", () => {
  it("stays on the deny list, also under XDG_CONFIG_HOME, whether or not it exists", () => {
    expect(oldStateDirs("/Users/a", { XDG_CONFIG_HOME: "/x" })).toEqual([
      "/Users/a/.config/capybara-device",
      "/x/capybara-device",
    ]);
    expect(oldStateDirs("/Users/a", { XDG_CONFIG_HOME: "rel" })).toEqual([
      "/Users/a/.config/capybara-device",
    ]);
    const f = synthetic();
    expect(f.denyRead).toContain(`${home}/.config/capybara-device`);
    expect(
      coveredBy(`${home}/.config/capybara-device/connections/x/credential.json`, f.denyRead),
    ).toBe(true);
    expect(writeRootRefusal(`${home}/.config/capybara-device`, f)).toBe("denied");
  });
});
