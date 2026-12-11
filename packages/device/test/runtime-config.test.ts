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
  PRIVATE_HOST_GUARD_SOURCE,
  privateHostSpec,
  runtimeConfig,
  SANDBOX_NO_PROXY,
  sandboxEnv,
  sandboxShellPrefix,
} from "../src/exec/runtime-config.js";
import { type FixedRules, fixedRules } from "../src/rules/fixed.js";

// The sandbox runtime's configuration of a device with an owner (device model simplification
// design, §6.1): what Seatbelt and bubblewrap enforce for Bash, and the worker's private-host
// predicate. Real Seatbelt runs: runtime-backend-mac.test.ts.

/** The worker's predicate over `privateHosts`, with what it recorded. */
function predicate(privateHosts: string[]) {
  const recorded: Record<string, string[]> = { asks: [], privateAccess: [] };
  const make = new Function(`return ${PRIVATE_HOST_GUARD_SOURCE}`)() as (
    spec: unknown,
    n: typeof net,
    record: (list: string, host: string) => void,
  ) => (host: string, address: string, port: number) => boolean;
  const allow = make(privateHostSpec(privateHosts), net, (list, host) =>
    recorded[list]?.push(host),
  );
  return { allow, recorded };
}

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
  const matches = (regex: string, path: string) => new RegExp(regex).test(path);
  const decide = (path: string, op: "file" | "dir-unlink" = "file") => {
    let verdict = "allow";
    for (const r of rules) {
      if (op === "file" && r.directoryOnly) continue;
      if (op === "dir-unlink" && !r.directoryOnly && r.action === "allow") continue;
      if (matches(r.regex, path)) verdict = r.action;
    }
    return verdict;
  };

  it("denies the .git node and HEAD files, then allows git's own HEAD files inside the roots", () => {
    for (const p of [
      "/Users/a/my.proj/.git",
      "/Users/a/my.proj/sub/.GIT",
      "/Users/a/my.proj/bare/HEAD",
      "/Users/a/my.proj/bare/head",
      "/Users/a/my.proj/.git/foo/HEAD",
      "/Users/b/other/.git/HEAD",
      "/Users/a/myXproj/.git/HEAD",
    ])
      expect(decide(p), p).toBe("deny");
    for (const p of [
      "/Users/a/my.proj/.git/HEAD",
      "/Users/a/my.proj/.git/logs/HEAD",
      "/Users/a/my.proj/.git/refs/remotes/origin/HEAD",
      "/Users/a/my.proj/.git/logs/refs/remotes/origin/HEAD",
      "/Users/a/my.proj/.git/sequencer/head",
      "/Users/a/my.proj/.git/modules/lib/a/HEAD",
      "/Users/a/my.proj/.git/worktrees/w/HEAD",
      "/Users/a/my.proj/nested/.git/HEAD",
      "/Users/a/my.proj/.git/ORIG_HEAD",
      "/Users/a/my.proj/.git/hooks-not/x",
      "/Users/a/my.proj/HEADS",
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
      expect(decide(`/Users/a/my.proj/.git/${d}`, "dir-unlink"), d).toBe("deny");
    for (const d of ["rebase-merge", "objects/ab", "refs/heads/topic"])
      expect(decide(`/Users/a/my.proj/.git/${d}`, "dir-unlink"), d).toBe("allow");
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
    expect(c.filesystem.denyWrite).toEqual(
      expect.arrayContaining(mandatoryDenyPatterns(join(root, "home/project"))),
    );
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
