import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";

// The pnpm patch `patches/@anthropic-ai__sandbox-runtime@0.0.81.patch` (each piece and its upstream
// request: patches/README.md). It is pinned to srt 0.0.81: drop the patch and these tests when srt
// is upgraded or upstream covers what it adds.
const require = createRequire(import.meta.url);
const root = dirname(require.resolve("@anthropic-ai/sandbox-runtime/package.json"));
const macUtils = join(root, "dist/sandbox/macos-sandbox-utils.js");
const load = async (file: string) => import(pathToFileURL(join(root, "dist/sandbox", file)).href);

describe("sandbox-runtime Chrome sysctl patch", () => {
  it("allows hw.product and kern.hv_vmm_present in the macOS profile", () => {
    const source = readFileSync(macUtils, "utf8");
    // The profile generator is not exported: check the lines sit inside the `(allow sysctl-read`
    // block (it ends at the first line that is only `)`), not in sysctl-write or elsewhere.
    const start = source.indexOf("'(allow sysctl-read',");
    expect(start).toBeGreaterThan(0);
    const end = source.indexOf("')',", start);
    expect(end).toBeGreaterThan(start);
    const block = source.slice(start, end);
    expect(block).toContain(`'  (sysctl-name "hw.product")',`);
    expect(block).toContain(`'  (sysctl-name "kern.hv_vmm_present")',`);
    expect(source.indexOf('(sysctl-name "hw.product")', end)).toBe(-1);
  });
});

type Callback = (error: (Error & { reason?: string }) | null, address?: unknown) => void;
interface Guard {
  lookupFor(port: number): (host: string, options: { all?: boolean }, callback: Callback) => void;
  literalDenial(address: string, port: number): string | undefined;
}

/** A strict guard resolving every name to `addresses`, deciding refusals with `allowResolved`. */
async function guardWith(
  allowResolved: ((host: string, address: string, port: number) => boolean) | undefined,
  addresses: string[] = [],
  extra: Record<string, unknown> = {},
): Promise<Guard> {
  const { createResolvedAddressGuard } = await load("resolved-address-guard.js");
  return createResolvedAddressGuard({
    resolvedAddressStrict: true,
    deniedResolvedAddresses: ["10.0.0.0/8", "fd00::/8"],
    localAddresses: () => ["192.168.7.7"],
    resolve: (
      _h: string,
      _o: unknown,
      cb: (e: null, a: { address: string; family: number }[]) => void,
    ) =>
      cb(
        null,
        addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })),
      ),
    ...(allowResolved ? { allowResolved } : {}),
    ...extra,
  }) as Guard;
}

function dial(guard: Guard, host: string, port = 80): Promise<string> {
  return new Promise((resolve) =>
    guard.lookupFor(port)(host, {}, (error, address) =>
      resolve(error ? `refused: ${error.reason ?? error.message}` : String(address)),
    ),
  );
}

// The resolved-address guard asks the embedder's `allowResolved(hostname, address, port)` about an
// address it would refuse; metadata is checked first and never reaches it.
describe("sandbox-runtime allowResolved patch", () => {
  it("admits a refused address only when the predicate says true", async () => {
    const yes = vi.fn(() => true);
    expect(await dial(await guardWith(yes, ["10.1.2.3"]), "nas.test", 8080)).toBe("10.1.2.3");
    expect(yes).toHaveBeenCalledWith("nas.test", "10.1.2.3", 8080);
    const no = vi.fn(() => false);
    expect(await dial(await guardWith(no, ["10.1.2.3"]), "nas.test")).toMatch(/^refused/);
    // anything but `true` refuses
    const truthy = vi.fn(() => 1 as unknown as boolean);
    expect(await dial(await guardWith(truthy, ["10.1.2.3"]), "nas.test")).toMatch(/^refused/);
    // without a predicate the address rules alone decide
    expect(await dial(await guardWith(undefined, ["10.1.2.3"]), "nas.test")).toMatch(/^refused/);
  });

  it("decides the other refused classes too: loopback, this host's addresses, a literal", async () => {
    const seen: string[] = [];
    const guard = await guardWith(
      (_h, a) => {
        seen.push(a);
        return true;
      },
      ["127.0.0.1", "192.168.7.7"],
    );
    expect(await dial(guard, "localhost")).toBe("127.0.0.1");
    expect(guard.literalDenial("10.9.9.9", 22)).toBeUndefined();
    expect(seen).toEqual(["127.0.0.1", "192.168.7.7", "10.9.9.9"]);
    const closed = await guardWith(() => false);
    expect(closed.literalDenial("10.9.9.9", 22)).toBeTypeOf("string");
  });

  it("never asks about a link-local or cloud metadata address, nor a deny-listed literal", async () => {
    const ask = vi.fn(() => true);
    for (const address of ["169.254.169.254", "fe80::1", "168.63.129.16", "100.100.100.200"]) {
      expect(await dial(await guardWith(ask, [address]), "meta.test"), address).toMatch(/^refused/);
      expect((await guardWith(ask)).literalDenial(address, 80), address).toBeTypeOf("string");
    }
    const listed = await guardWith(ask, ["10.0.0.9"], { deniedDomains: ["10.0.0.9"] });
    expect(await dial(listed, "x.test")).toMatch(/^refused/);
    expect(ask).not.toHaveBeenCalled();
  });

  it("refuses when the predicate throws", async () => {
    const guard = await guardWith(() => {
      throw new Error("boom");
    }, ["10.1.2.3"]);
    expect(await dial(guard, "nas.test")).toMatch(/^refused/);
  });

  it("is in the network schema, and the dropped options are gone", async () => {
    const { NetworkConfigSchema, FilesystemConfigSchema } = await load("sandbox-config.js");
    const shape = NetworkConfigSchema.shape as Record<string, unknown>;
    for (const key of [
      "allowResolved",
      "resolvedAddressStrict",
      "fakeIpDoh",
      "allowMachRegister",
      "linuxNsenterPath",
    ])
      expect(shape, key).toHaveProperty(key);
    expect(shape).not.toHaveProperty("allowedLoopbackPorts");
    const fs = FilesystemConfigSchema.shape as Record<string, unknown>;
    expect(fs).not.toHaveProperty("allowReadExact");
    expect(fs).toHaveProperty("writeRegexRules");
    expect(
      NetworkConfigSchema.safeParse({
        allowedDomains: [],
        deniedDomains: [],
        allowResolved: () => true,
      }).success,
    ).toBe(true);
    expect(
      NetworkConfigSchema.safeParse({ allowedDomains: [], deniedDomains: [], allowResolved: true })
        .success,
    ).toBe(false);
  });
});

// Ordered raw Seatbelt write rules (`filesystem.writeRegexRules`): what the deny globs cannot say
// (the `.git` node, HEAD files outside git's own places, directories holding them).
describe("sandbox-runtime write regex rules patch", () => {
  it("renders each rule last, in order, a vnode-type one with its filter", async () => {
    const { wrapCommandWithSandboxMacOS } = await import(pathToFileURL(macUtils).href);
    const out = wrapCommandWithSandboxMacOS({
      command: "true",
      needsNetworkRestriction: false,
      readConfig: { denyOnly: [] },
      writeConfig: {
        allowOnly: ["/w"],
        denyWithinAllow: [],
        regexRules: [
          { action: "deny", operations: ["file-write*", "file-write-create"], regex: "^/w/a$" },
          { action: "allow", operations: ["file-write*"], regex: "^/w/a/b$" },
          {
            action: "deny",
            operations: ["file-write-unlink"],
            regex: "^/w/d$",
            vnodeType: "DIRECTORY",
          },
        ],
      },
      binShell: "bash",
    }) as string;
    const deny = out.indexOf('(deny file-write* file-write-create\n  (regex "^/w/a$")');
    const allow = out.indexOf('(allow file-write*\n  (regex "^/w/a/b$")');
    const dir = out.indexOf(
      '(deny file-write-unlink\n  (require-all (vnode-type DIRECTORY) (regex "^/w/d$"))',
    );
    expect(deny).toBeGreaterThan(0);
    expect(allow).toBeGreaterThan(deny);
    expect(dir).toBeGreaterThan(allow);
    // nothing about writes after them
    expect(out.slice(dir)).not.toMatch(/\(allow file-write/);
  });
});

// Linux write roots bound from overlays the device mounts itself (`filesystem.linuxOverlays` and
// `filesystem.linuxOverlayLauncher`): bubblewrap only binds the mounted directory, so bwrap 0.9
// (no --overlay) works. The device vets what a command wrote before merging it (linux-overlay.ts).
// The mount itself runs in runtime-backend-linux.test.ts.
describe("sandbox-runtime Linux overlay patch", () => {
  it("keeps linuxOverlays and the launcher in the filesystem schema", async () => {
    const { FilesystemConfigSchema } = await load("sandbox-config.js");
    const parsed = FilesystemConfigSchema.safeParse({
      denyRead: [],
      allowWrite: ["/w"],
      denyWrite: [],
      linuxOverlays: [{ path: "/w", merged: "/o/merged" }],
      linuxOverlayLauncher: ["/usr/bin/python3", "-I", "-c", "pass", "--"],
    });
    expect(parsed.data?.linuxOverlays).toEqual([{ path: "/w", merged: "/o/merged" }]);
    expect(parsed.data?.linuxOverlayLauncher).toEqual([
      "/usr/bin/python3",
      "-I",
      "-c",
      "pass",
      "--",
    ]);
    expect(
      FilesystemConfigSchema.safeParse({
        denyRead: [],
        allowWrite: [],
        denyWrite: [],
        linuxOverlays: [{ path: "relative", merged: "/m" }],
      }).success,
    ).toBe(false);
    const { SandboxManager } = await load("sandbox-manager.js");
    expect(SandboxManager).not.toHaveProperty("handOffLinuxMountPoints");
    expect(SandboxManager).not.toHaveProperty("takeLinuxMountPoints");
  });

  it("binds the mounted overlay and never asks bubblewrap for one (bwrap 0.9 has no --overlay)", () => {
    const source = readFileSync(join(root, "dist/sandbox/linux-sandbox-utils.js"), "utf8");
    expect(source).not.toContain("'--overlay");
    expect(source).toContain("args.push('--bind', overlay.merged, normalizedPath);");
    // the launcher runs after nsenter and before bwrap, and overlays without one are refused
    expect(source).toContain("launcher.push(...overlayLauncher);");
    expect(source).toContain("Write roots mounted as overlays need linuxOverlayLauncher");
  });
});
