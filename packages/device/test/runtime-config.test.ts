import { mkdtemp, realpath, rm } from "node:fs/promises";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEVICE_METADATA_CIDRS,
  DEVICE_PRIVATE_CIDRS,
  type OperationRules,
} from "@capybara-hq/plugin-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  gitWriteRules,
  mandatoryDenyPatterns,
  networkReport,
  runtimeConfig,
  SANDBOX_NO_PROXY,
  sandboxEnv,
  sandboxShellPrefix,
} from "../src/exec/runtime-config.js";
import { type FixedRules, fixedRules } from "../src/rules/fixed.js";
import { predicate } from "./helpers/private-host-predicate.js";

// The sandbox runtime's configuration of a device with an owner (device model simplification
// design, §6.1): what Seatbelt and bubblewrap enforce for Bash, and the worker's private-host
// predicate. Real Seatbelt runs: runtime-backend-mac.test.ts.

describe("the private-host predicate", () => {
  it("refuses an unlisted private address and records it as an ask", () => {
    const { allow, recorded } = predicate([]);
    expect(allow("10.0.0.5", "10.0.0.5", 8080)).toBe(false);
    expect(allow("nas.local", "192.168.1.9", 443)).toBe(false);
    expect(allow("db", "fd12::1", 5432)).toBe(false);
    expect(recorded).toEqual({
      asks: ["10.0.0.5:8080", "nas.local:443", "db:5432"],
      privateAccess: [],
    });
  });

  it("admits a listed host by name, by address and by port, and records the access", () => {
    const { allow, recorded } = predicate(["nas.local", "10.0.0.5:8080", "[fd12::1]:5432"]);
    expect(allow("NAS.local.", "192.168.1.9", 443)).toBe(true);
    expect(allow("10.0.0.5", "10.0.0.5", 8080)).toBe(true);
    // the listed address reached through another name
    expect(allow("alias.test", "10.0.0.5", 8080)).toBe(true);
    expect(allow("[fd12::1]", "fd12::1", 5432)).toBe(true);
    // another port of a host listed with one
    expect(allow("10.0.0.5", "10.0.0.5", 22)).toBe(false);
    expect(recorded).toEqual({
      asks: ["10.0.0.5:22"],
      privateAccess: ["nas.local:443", "10.0.0.5:8080", "alias.test:8080", "[fd12::1]:5432"],
    });
  });

  it("rechecks device interfaces for approved names and literals without closing loopback", () => {
    const addresses = ["127.0.0.1", "::1"];
    const { allow, recorded } = predicate(
      ["nas:443", "10.1.2.3:443", "[fd01::2]:443"],
      () => addresses,
    );
    expect(allow("nas", "10.1.2.3", 443)).toBe(true);
    addresses.push("10.1.2.3", "fd01::2");
    for (const ip of [
      "10.1.2.3",
      "fd01:0::2",
      "::ffff:10.1.2.3",
      "::ffff:0:a01:203",
      "2002:a01:203::1",
    ]) {
      expect(allow("nas", ip, 443), ip).toBe(false);
      expect(allow(ip, ip, 443), ip).toBe(false);
    }
    expect(allow("localhost", "127.0.0.1", 80)).toBe(true);
    expect(allow("localhost", "::1", 80)).toBe(true);
    expect(recorded).toEqual({ asks: [], privateAccess: ["nas:443"] });
  });

  it("never admits nor reports metadata, even inside a private range or listed", () => {
    const { allow, recorded } = predicate(["100.100.100.200", "meta.test"]);
    for (const address of ["100.100.100.200", "169.254.169.254", "fd00:ec2::254", "fe80::1"])
      expect(allow("meta.test", address, 80), address).toBe(false);
    expect(recorded).toEqual({ asks: [], privateAccess: [] });
  });

  it("admits loopback without a record and refuses other classes without one", () => {
    const { allow, recorded } = predicate([]);
    expect(allow("localhost", "127.0.0.1", 3000)).toBe(true);
    expect(allow("localhost", "::1", 3000)).toBe(true);
    expect(allow("x", "::ffff:127.0.0.1", 3000)).toBe(true);
    expect(allow("x", "203.0.113.9", 80)).toBe(false);
    expect(allow("x", "0.0.0.0", 80)).toBe(false);
    expect(allow("x", "not-an-address", 80)).toBe(false);
    expect(recorded).toEqual({ asks: [], privateAccess: [] });
  });

  it("checks every metadata range before the private ones", () => {
    const overlap = DEVICE_METADATA_CIDRS.filter((m) =>
      DEVICE_PRIVATE_CIDRS.some((p) => p.split("/")[0] === m.split("/")[0]),
    );
    const { allow } = predicate(overlap.map((c) => c.split("/")[0] as string));
    for (const c of DEVICE_METADATA_CIDRS) {
      const address = c.split("/")[0] as string;
      if (net.isIP(address)) expect(allow(address, address, 80), c).toBe(false);
    }
  });
});

describe("the private-host predicate's records", () => {
  it("records only what could be a private host entry, so made-up names fill no slot", () => {
    const { allow, recorded } = predicate([]);
    for (const junk of [
      "bad_name.local",
      `${"a".repeat(64)}.local`,
      "x".repeat(254),
      "0x7f.local",
      "metadata.google.internal",
      "-lead.local",
      "1.2.3",
    ])
      expect(allow(junk, "10.0.0.7", 80), junk).toBe(false);
    expect(allow("nas", "10.0.0.7", 0)).toBe(false);
    expect(recorded).toEqual({ asks: [], privateAccess: [] });
    expect(allow("nas.local", "10.0.0.7", 80)).toBe(false);
    expect(allow("fd12::7", "fd12::7", 80)).toBe(false);
    expect(recorded.asks).toEqual(["nas.local:80", "[fd12::7]:80"]);
  });
});

describe("the git write rules", () => {
  const rules = gitWriteRules(["/Users/a/my.proj"]);
  type Op = "create" | "write" | "unlink";
  type Kind = "file" | "dir" | "symlink";
  /**
   * Seatbelt's decision (default: allowed): among the matching rules that name the operation
   * itself (`file-write-create`, `file-write-unlink`) the last decides; only when none does, the
   * last matching `file-write*` rule decides. Plain writes are named by `file-write*` alone.
   */
  const decide = (path: string, op: Op = "create", kind: Kind = "file") => {
    const vnode = { file: undefined, dir: "DIRECTORY", symlink: "SYMLINK" }[kind];
    const specific =
      op === "create" ? "file-write-create" : op === "unlink" ? "file-write-unlink" : undefined;
    let named: string | undefined;
    let wildcard: string | undefined;
    for (const r of rules) {
      if (r.vnodeType && r.vnodeType !== vnode) continue;
      if (!new RegExp(r.regex).test(path)) continue;
      if (specific && r.operations.includes(specific)) named = r.action;
      else if (r.operations.includes("file-write*")) wildcard = r.action;
    }
    return named ?? wildcard ?? "allow";
  };
  const P = "/Users/a/my.proj";

  it("denies the .git node and HEAD files, then allows git's own HEAD files inside the roots", () => {
    for (const p of [
      `${P}/.git`,
      `${P}/sub/.GIT`,
      `${P}/bare/HEAD`,
      `${P}/bare/head`,
      `${P}/.git/foo/HEAD`,
      "/Users/b/other/.git/HEAD",
      "/Users/a/myXproj/.git/HEAD",
    ])
      expect(decide(p), p).toBe("deny");
    for (const p of [
      `${P}/.git/HEAD`,
      `${P}/.git/logs/HEAD`,
      `${P}/.git/refs/remotes/origin/HEAD`,
      `${P}/.git/logs/refs/remotes/origin/HEAD`,
      `${P}/.git/sequencer/head`,
      `${P}/.git/modules/lib/a/HEAD`,
      `${P}/.git/worktrees/w/HEAD`,
      `${P}/nested/.git/HEAD`,
      `${P}/.git/ORIG_HEAD`,
      `${P}/.git/hooks-not/x`,
      `${P}/HEADS`,
    ])
      expect(decide(p), p).toBe("allow");
  });

  it("keeps every directory holding git's HEAD files inside .git", () => {
    for (const d of [
      "logs",
      "refs",
      "refs/remotes/origin",
      "sequencer",
      "modules/m",
      "worktrees/w",
    ])
      expect(decide(`${P}/.git/${d}`, "unlink", "dir"), d).toBe("deny");
    for (const d of ["rebase-merge", "objects/ab", "refs/heads/topic"])
      expect(decide(`${P}/.git/${d}`, "unlink", "dir"), d).toBe("allow");
  });

  it("lets no directory or link become a gitdir under modules or worktrees, but git's own below one", () => {
    for (const d of ["modules/lib", "modules/a/b", "worktrees/w", "info", "modules/lib/info"])
      expect(decide(`${P}/.git/${d}`, "create", "dir"), d).toBe("deny");
    expect(decide(`${P}/.git/modules/lib`, "create", "symlink")).toBe("deny");
    for (const d of ["modules", "MODULES", "worktrees", "Worktrees", "MODULES/lib"])
      for (const op of ["create", "unlink"] as const)
        expect(decide(`${P}/.git/${d}`, op, "dir"), `${op} ${d}`).toBe("deny");
    // git's transient rebase state below a submodule gitdir comes and goes, without a HEAD in it
    for (const d of ["rebase-merge", "rebase-apply", "rr-cache/ab"])
      for (const op of ["create", "unlink"] as const)
        expect(decide(`${P}/.git/modules/lib/${d}`, op, "dir"), `${op} ${d}`).toBe("allow");
    for (const d of ["refs", "logs", "sequencer", "objects"])
      expect(decide(`${P}/.git/modules/lib/${d}`, "unlink", "dir"), d).toBe("deny");
    for (const p of ["rebase-merge/HEAD", "REBASE-MERGE/x/head", "rr-cache/ab/HEAD"])
      expect(decide(`${P}/.git/modules/lib/${p}`), p).toBe("deny");
    expect(decide(`${P}/.git/modules/lib/rebase-merge/head-name`)).toBe("allow");
    expect(decide(`${P}/.git/info/x`, "create", "symlink")).toBe("deny");
    for (const d of [
      "modules/lib/objects/ab",
      "modules/lib/refs/heads/topic",
      "modules/a/b/logs/refs/heads",
      "worktrees/w/rebase-merge",
      "objects/ab",
      "refs/heads/topic",
    ])
      expect(decide(`${P}/.git/${d}`, "create", "dir"), d).toBe("allow");
    // files inside an existing submodule gitdir stay git's
    expect(decide(`${P}/.git/modules/lib/index.lock`, "create")).toBe("allow");
  });

  it("keeps a bare repository's config, hooks and attributes, and no *.git directory is made or moved", () => {
    for (const p of [
      "shared.git/config",
      "shared.git/config.worktree",
      "shared.git/commondir",
      "shared.git/gitdir",
      "shared.git/hooks/post-update",
      "x.GIT/Info/Attributes",
    ])
      expect(decide(`${P}/${p}`, "write"), p).toBe("deny");
    for (const op of ["create", "unlink"] as const) {
      expect(decide(`${P}/shared.git`, op, "dir"), op).toBe("deny");
      expect(decide(`${P}/shared.git/hooks`, op, "dir"), op).toBe("deny");
      expect(decide(`${P}/shared.git/info`, op, "dir"), op).toBe("deny");
    }
    expect(decide(`${P}/shared.git/description`, "write")).toBe("allow");
    expect(decide(`${P}/notes.git.md`, "create")).toBe("allow");
  });
});

describe("the network report", () => {
  it("dedupes, drops what is no private host, and caps each list at 20", () => {
    const many = Array.from({ length: 30 }, (_, i) => `10.0.0.${i}:80`);
    const report = networkReport({
      asks: [...many, "10.0.0.0:80", "metadata.google.internal:80", "169.254.169.254:80", 7],
      privateAccess: ["nas:22", "nas:22"],
    });
    expect(report?.asks).toEqual(many.slice(0, 20));
    expect(report?.privateAccess).toEqual(["nas:22"]);
    expect(networkReport({ asks: [], privateAccess: [] })).toBeUndefined();
    expect(networkReport(undefined)).toBeUndefined();
  });
});

describe("the runtime configuration", () => {
  let root = "";
  let f: FixedRules;
  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "cap-rt-config-")));
    f = fixedRules({
      home: join(root, "home"),
      stateDir: join(root, "home/capybara-device"),
      connectionDir: join(root, "home/capybara-device/connections/a"),
      otherConnectionDirs: [join(root, "other")],
    });
  });
  afterAll(() => rm(root, { recursive: true, force: true }));
  const rules = (over: Partial<OperationRules> = {}): OperationRules => ({
    writeRoots: [join(root, "home/project")],
    privateHosts: [],
    publicNetwork: "open",
    ...over,
  });

  it("reads all but the deny list, writes the roots and temp, never the protected paths", () => {
    const c = runtimeConfig(
      rules({ writeRoots: [join(root, "home/project"), "/", join(root, "home/.ssh")] }),
      f,
      { tempDir: join(root, "tmp") },
    );
    expect(c.filesystem.denyRead).toEqual(f.denyRead);
    expect(c.filesystem.denyRead).toContain(join(root, "other"));
    expect(c.filesystem).not.toHaveProperty("allowRead");
    // refused roots are left out
    expect(c.filesystem.allowWrite).toEqual([join(root, "tmp"), join(root, "home/project")]);
    for (const p of f.protectedWrite) expect(c.filesystem.denyWrite).toContain(p);
    expect(c.filesystem.denyWrite).toContain("/tmp/claude");
    // Linux vets each root's writes by its own patterns
    const linux = runtimeConfig(
      rules({ writeRoots: [join(root, "home/project")] }),
      f,
      { tempDir: join(root, "tmp") },
      "linux",
    );
    expect(linux.filesystem.denyWrite).toEqual(
      expect.arrayContaining(mandatoryDenyPatterns(join(root, "home/project"))),
    );
  });

  it("gives Seatbelt the protected-name globs once, whatever the number of write roots", () => {
    const roots = ["a", "b", "c"].map((n) => join(root, "home", n));
    const deny = (writeRoots: string[]) =>
      runtimeConfig(rules({ writeRoots }), f, { tempDir: join(root, "tmp") }, "darwin").filesystem
        .denyWrite as string[];
    const one = deny(roots.slice(0, 1));
    const three = deny(roots);
    // the unanchored globs match in every root alike
    expect(three).toEqual(expect.arrayContaining(mandatoryDenyPatterns("")));
    expect(three).toContain("/**/.[zZ][sS][hH][rR][cC]");
    for (const r of roots) {
      // the root's own nested protected names stay literal, so the runtime pins `.git` and
      // the root against moves
      expect(three).toContain(`${r}/.git/hooks`);
      expect(three).toContain(`${r}/.claude/commands`);
      // no root-anchored glob copies
      expect(three.filter((p) => p.startsWith(`${r}/`) && /[*?[]/.test(p))).toEqual([]);
    }
    // a root adds a few literal pins, not another copy of every glob
    const globs = (list: string[]) => list.filter((p) => /[*?[]/.test(p)).length;
    expect(globs(three)).toBe(globs(one));
    expect(three.length - one.length).toBeLessThan(100);
  });

  it("denies on Seatbelt, in every root, every path the root-anchored patterns denied", () => {
    // the deny globs as the runtime compiles them: `**/` any depth, a match covers what is beneath
    const toRegex = (glob: string) =>
      new RegExp(
        `^${glob
          .replace(/\/\*\*$/, "")
          .split(/(\*\*\/|\*|\?|\[[^\]]*\])/)
          .map((part) =>
            part === "**/"
              ? "(.*/)?"
              : part === "*"
                ? "[^/]*"
                : part === "?"
                  ? "[^/]"
                  : part.startsWith("[")
                    ? part
                    : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
          )
          .join("")}(/.*)?$`,
      );
    const covered = (patterns: string[], path: string) =>
      patterns.some((p) =>
        /[*?[]/.test(p) ? toRegex(p).test(path) : path === p || path.startsWith(`${p}/`),
      );
    const r = join(root, "home/project");
    const seatbelt = runtimeConfig(rules({ writeRoots: [r] }), f, { tempDir: "/t" }, "darwin")
      .filesystem.denyWrite as string[];
    const samples = [
      ".zshrc",
      ".ZSHRC",
      "sub/dir/.bashrc",
      ".git/hooks/pre-commit",
      "x/.GIT/HOOKS/post-checkout",
      ".git/config",
      "a/.git/modules/m/config",
      ".claude/commands/c.md",
      ".config/git/config",
      ".vscode/settings.json",
      "src/index.ts",
      "notes.md",
    ].map((s) => `${r}/${s}`);
    for (const path of samples)
      expect([path, covered(seatbelt, path)]).toEqual([
        path,
        covered(mandatoryDenyPatterns(r), path),
      ]);
  });

  it("opens the public internet, closes metadata and private addresses, and unix sockets", () => {
    const c = runtimeConfig(rules(), f, { tempDir: "/t" });
    expect(c.network).toMatchObject({
      allowedDomains: [],
      deniedDomains: [],
      deniedResolvedAddresses: [...DEVICE_METADATA_CIDRS, ...DEVICE_PRIVATE_CIDRS],
      resolvedAddressStrict: true,
      allowLocalBinding: true,
      allowUnixSockets: [],
      allowMachLookup: ["com.apple.TrustEvaluationAgent"],
    });
    expect(c.network).not.toHaveProperty("allowAllUnixSockets");
    const allowlist = runtimeConfig(rules({ publicNetwork: { allowlist: ["a.test"] } }), f, {
      tempDir: "/t",
    });
    expect(allowlist.network.allowedDomains).toEqual(["a.test"]);
  });

  it("is accepted by the runtime's own schema", async () => {
    const { SandboxRuntimeConfigSchema } = await import("@anthropic-ai/sandbox-runtime");
    const c = runtimeConfig(rules(), f, { tempDir: "/t", sandboxHome: join(root, "sbx") });
    expect(SandboxRuntimeConfigSchema.safeParse(c).error).toBeUndefined();
  });

  it("carries the git write rules for its writable places", () => {
    const c = runtimeConfig(rules(), f, { tempDir: "/t" }) as unknown as {
      filesystem: { writeRegexRules: unknown };
    };
    expect(c.filesystem.writeRegexRules).toEqual(gitWriteRules(["/t", join(root, "home/project")]));
  });

  it("denies the protected names in any case", () => {
    const patterns = mandatoryDenyPatterns("/p");
    // as written too: the runtime keeps the literal ancestors (`/p/.git`) from moving
    expect(patterns).toContain("/p/.zshrc");
    expect(patterns).toContain("/p/.git/hooks");
    expect(patterns).toContain("/p/.[zZ][sS][hH][rR][cC]");
    expect(patterns).toContain("/p/**/.[gG][iI][tT]/[hH][oO][oO][kK][sS]");
    expect(patterns).toContain("/p/**/.[gG][iI][tT]/[cC][oO][nN][fF][iI][gG]/**");
  });
});

describe("the sandbox environment", () => {
  it("binds dev servers to loopback and sends only loopback around the proxy", () => {
    expect(sandboxEnv({ PATH: "/bin" })).toEqual({ PATH: "/bin", HOST: "127.0.0.1" });
    expect(SANDBOX_NO_PROXY).toBe("localhost,127.0.0.0/8,::1");
    expect(sandboxShellPrefix("/t/it's")).toBe(
      `export NO_PROXY=localhost,127.0.0.0/8,::1 no_proxy=localhost,127.0.0.0/8,::1 HOST=127.0.0.1 TMPDIR='/t/it'\\''s' TMP='/t/it'\\''s' TEMP='/t/it'\\''s'; `,
    );
  });
});
