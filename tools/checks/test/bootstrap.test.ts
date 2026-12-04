import { createHash } from "node:crypto";
import { copyFile, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { packPlugin } from "@capybara-hq/plugin-tools/pack";
import {
  type FakeGitServer,
  type FakeNpmRegistry,
  startFakeGitServer,
  startFakeNpmRegistry,
} from "@capybara-hq/testing";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BOOTSTRAP_FIXED, checkBootstrap } from "../src/bootstrap.js";

const dir = fileURLToPath(new URL("../fixtures/bootstrap/", import.meta.url));
const fixture = (name: string) => join(dir, name);
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const composeFixture = (name: string) => join(dir, "compose", name);
/** The marketplace commit the compose fixtures pin. */
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const OFFICIAL = "https://github.com/capybara-hq/plugins.git";

let tmp: string;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), "check-bootstrap-test-"));
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

/** Copies a fixture manifest into the temp dir (paths still resolve against the fixture root). */
async function copyOf(name: string): Promise<string> {
  const file = join(tmp, name);
  await copyFile(fixture(name), file);
  return file;
}

describe("checkBootstrap", () => {
  it("reports a wrong integrity as bootstrap-stale with the expected value", async () => {
    const f = await checkBootstrap(fixture("stale-integrity.json"), dir);
    expect(f.map((x) => [x.rule, x.line])).toEqual([["bootstrap-stale", 5]]);
    expect(f[0]?.message).toMatch(
      /^demo: integrity is sha512-A+== but plugins\/demo packs sha512-/,
    );
  });

  it("reports a version mismatch as bootstrap-stale", async () => {
    const f = await checkBootstrap(fixture("stale-version.json"), dir);
    expect(f.map((x) => x.rule)).toEqual(["bootstrap-stale", "bootstrap-stale"]);
    expect(f[0]?.message).toContain("version is 9.9.9 but plugins/demo packs 1.2.3");
  });

  it("--write fixes stale entries, after which the manifest is clean", async () => {
    const file = await copyOf("stale-version.json");
    expect(await checkBootstrap(file, dir, { write: true })).toEqual([]);
    const written = JSON.parse(await readFile(file, "utf8"));
    expect(written.plugins[0].version).toBe("1.2.3");
    expect(written.plugins[0].integrity).toMatch(/^sha512-[A-Za-z0-9+/]{86}==$/);
    expect(await checkBootstrap(file, dir)).toEqual([]);
  });

  it("the pack is reproducible: two runs pin the same integrity", async () => {
    const a = await copyOf("stale-integrity.json");
    await checkBootstrap(a, dir, { write: true });
    const b = join(tmp, "again.json");
    await copyFile(fixture("stale-integrity.json"), b);
    await checkBootstrap(b, dir, { write: true });
    expect(await readFile(b, "utf8")).toBe(await readFile(a, "utf8"));
  });

  it("reports an entry whose name differs from the packed plugin", async () => {
    const f = await checkBootstrap(fixture("name-mismatch.json"), dir);
    expect(f.map((x) => x.rule)).toEqual(["bootstrap-name"]);
    expect(f[0]?.message).toContain('packs the plugin "demo"');
  });

  it("bootstrap-scope fails on scope with builtin: true", async () => {
    const f = await checkBootstrap(fixture("scope-on-builtin.json"), dir);
    expect(f.map((x) => x.rule)).toEqual(["bootstrap-scope"]);
    expect(f[0]?.message).toContain("scope applies only to optional preinstalls");
  });

  it("bootstrap-fixed-set names the extra and the missing fixed entry", async () => {
    const f = await checkBootstrap(fixture("fixed-set.json"), dir, { fixedSet: true });
    const fixed = f.filter((x) => x.rule === "bootstrap-fixed-set");
    expect(fixed).toHaveLength(1);
    expect(fixed[0]?.message).toContain("openai-compatible");
    expect(fixed[0]?.message).toContain("file-preview");
  });

  it("the real manifest keeps exactly the fixed set", async () => {
    expect(BOOTSTRAP_FIXED).toEqual(["object-store-s3", "skills-core", "file-preview"]);
    const f = await checkBootstrap(join(repoRoot, "packages/kernel/bootstrap.json"), repoRoot, {
      fixedSet: true,
    });
    expect(f.filter((x) => x.rule === "bootstrap-fixed-set")).toEqual([]);
  });

  it("the pnpm check runner and the standalone CLI both enable the fixed-set rule", async () => {
    for (const f of ["src/cli/runners.ts", "src/cli/bootstrap.ts"]) {
      const text = await readFile(join(repoRoot, "tools/checks", f), "utf8");
      expect(text, f).toMatch(/checkBootstrap\([\s\S]*?fixedSet: true/);
    }
  });

  it("a bootstrap plugin with client code is refused", async () => {
    const f = await checkBootstrap(fixture("client-code/bootstrap.json"), fixture("client-code"));
    expect(f.map((x) => x.rule)).toEqual(["bootstrap-client-code"]);
    expect(f[0]?.message).toContain("client-code");
  });

  it("reports a path that does not pack", async () => {
    const f = await checkBootstrap(fixture("pack-fails.json"), dir);
    expect(f.map((x) => x.rule)).toEqual(["bootstrap-pack"]);
  });

  it("reports a manifest that does not parse", async () => {
    const f = await checkBootstrap(fixture("invalid.json"), dir);
    expect(f.map((x) => x.rule)).toEqual(["bootstrap-invalid"]);
    expect(f[0]?.message).toMatch(/^plugins\.0\.integrity: /);
    const bad = join(tmp, "bad.json");
    await writeFile(bad, "{");
    expect((await checkBootstrap(bad, dir)).map((x) => x.rule)).toEqual(["bootstrap-invalid"]);
  });

  it("leaves npm entries to the network mode", async () => {
    const file = join(tmp, "npm.json");
    const m = JSON.parse(await readFile(fixture("stale-integrity.json"), "utf8"));
    m.marketplace = {
      url: "https://github.com/capybara-hq/plugins.git",
      commit: "0123456789abcdef0123456789abcdef01234567",
    };
    m.plugins = [
      { ...m.plugins[0], source: "npm", npm: "@capybara-hq/plugin-demo", path: undefined },
    ];
    await writeFile(file, JSON.stringify(m));
    expect(await checkBootstrap(file, dir)).toEqual([]);
  });

  it("leaves no temporary files in the fixture", async () => {
    await checkBootstrap(fixture("stale-integrity.json"), dir);
    expect((await readdir(join(dir, "plugins/demo"))).sort()).toEqual([
      ".capybara-plugin",
      "package.json",
      "skills",
    ]);
  });

  it("passes on the repository's bootstrap.json and compose files (offline)", async () => {
    expect(
      await checkBootstrap(join(repoRoot, "packages/kernel/bootstrap.json"), repoRoot, {
        composeFiles: [
          join(repoRoot, "docker/compose.yaml"),
          join(repoRoot, "docker/compose.dev.yaml"),
        ],
      }),
    ).toEqual([]);
  });

  it("the repository's bootstrap.json pins device-local as an optional preinstall with scope all", async () => {
    const m = JSON.parse(
      await readFile(join(repoRoot, "packages/kernel/bootstrap.json"), "utf8"),
    ) as { plugins: Record<string, unknown>[] };
    const entry = m.plugins.find((p) => p.name === "device-local");
    // on in every org, switchable by an org admin: neither required nor builtin
    expect(entry).toMatchObject({
      source: "npm",
      npm: "@capybara-hq/plugin-device-local",
      required: false,
      scope: "all",
    });
    expect(entry).not.toHaveProperty("builtin");
  });
});

describe("checkBootstrap: compose builds from the plugins repository (bootstrap-compose-ref)", () => {
  /** A manifest with one npm entry and the marketplace at `commit` (none: no marketplace). */
  async function manifestAt(commit: string | undefined) {
    const file = join(tmp, `m-${Math.random().toString(36).slice(2)}.json`);
    await writeFile(
      file,
      JSON.stringify({
        schemaVersion: 1,
        ...(commit !== undefined && { marketplace: { url: OFFICIAL, commit } }),
        plugins:
          commit === undefined
            ? []
            : [
                {
                  name: "demo",
                  source: "npm",
                  npm: "@capybara-hq/plugin-demo",
                  version: "1.2.3",
                  integrity: `sha512-${"A".repeat(86)}==`,
                  required: true,
                },
              ],
      }),
    );
    return file;
  }

  it("passes when every git build context of the plugins repository is at marketplace.commit", async () => {
    expect(
      await checkBootstrap(await manifestAt(COMMIT), dir, {
        composeFiles: [composeFixture("pinned.yaml")],
      }),
    ).toEqual([]);
  });

  it("reports every remote context that is not the official URL at marketplace.commit", async () => {
    const f = await checkBootstrap(await manifestAt(COMMIT), dir, {
      composeFiles: [composeFixture("drift.yaml")],
    });
    // A branch, the default branch, another commit, the bare URL, a fork at the right commit,
    // scp-style, scheme-less, plain http, no .git, flow form on a branch, ?ref=, no directory, `..`
    expect(f.map((x) => [x.rule, x.file.split("/").pop(), x.line])).toEqual(
      [3, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28].map((l) => [
        "bootstrap-compose-ref",
        "drift.yaml",
        l,
      ]),
    );
    expect(f[0]?.message).toBe(
      `builds from https://github.com/capybara-hq/plugins.git#main:plugins/device-docker/image; a remote build context must be https://github.com/capybara-hq/plugins.git#${COMMIT}:<dir> (the official plugins repository at marketplace.commit)`,
    );
    expect(f[4]?.message).toContain("builds from https://github.com/someone/plugins.git#");
    expect(f[5]?.message).toContain("builds from git@github.com:capybara-hq/plugins.git#main");
  });

  it("reports a pinned context the manifest cannot vouch for (no marketplace commit)", async () => {
    const f = await checkBootstrap(await manifestAt(undefined), dir, {
      composeFiles: [composeFixture("pinned.yaml")],
    });
    expect(f.map((x) => [x.rule, x.line])).toEqual([
      ["bootstrap-compose-ref", 3],
      ["bootstrap-compose-ref", 6],
      ["bootstrap-compose-ref", 8],
    ]);
    expect(f[0]?.message).toContain("has no marketplace commit to pin it to");
  });

  it("is not checked without compose files", async () => {
    expect(await checkBootstrap(await manifestAt("f".repeat(40)), dir)).toEqual([]);
  });
});

describe("checkBootstrap --network (npm entries and the marketplace commit)", () => {
  /** The demo fixture's package name (its tarball's package.json says so). */
  const PKG = "@capybara-hq/plugin-fixture-bootstrap-demo";
  let tgz: Uint8Array;
  let pin: string;
  /** The client-code fixture, published as an npm package (a bootstrap plugin may not carry it). */
  const CLIENT_PKG = "@capybara-hq/plugin-fixture-bootstrap-client-code";
  let clientPin: string;
  /** A pinned plugin asking for full access without a purpose (the manifest lint refuses it). */
  const FULL_PKG = "@capybara-hq/plugin-fixture-bootstrap-full-access";
  let fullPin: string;
  let withFull: string;
  let withClient: string;
  let reg: FakeNpmRegistry;
  let git: FakeGitServer;
  /** Marketplace commits: every entry listed as pinned, and three drifted ones. */
  let good: string;
  let wrongVersion: string;
  let wrongIntegrity: string;
  let missing: string;
  const sri = (b: Uint8Array) => `sha512-${createHash("sha512").update(b).digest("base64")}`;
  const marketplace = (plugins: unknown[]) => ({
    ".capybara-plugin/marketplace.json": JSON.stringify({
      schemaVersion: 1,
      name: "Official",
      plugins,
    }),
  });
  const npmEntry = (version: string, integrity: string, name = "demo", pkg = PKG) => ({
    name,
    summary: { en: name },
    source: { npm: { package: pkg, version, integrity } },
  });

  beforeAll(async () => {
    const work = await mkdtemp(join(tmpdir(), "check-bootstrap-net-"));
    try {
      const r = await packPlugin(join(dir, "plugins/demo"), work);
      tgz = new Uint8Array(await readFile(r.file));
    } finally {
      await rm(work, { recursive: true, force: true });
    }
    pin = sri(tgz);
    const clientWork = await mkdtemp(join(tmpdir(), "check-bootstrap-net-"));
    let clientTgz: Uint8Array;
    try {
      const r = await packPlugin(join(dir, "client-code/plugins/client-code"), clientWork);
      clientTgz = new Uint8Array(await readFile(r.file));
    } finally {
      await rm(clientWork, { recursive: true, force: true });
    }
    clientPin = sri(clientTgz);
    const fullWork = await mkdtemp(join(tmpdir(), "check-bootstrap-net-"));
    let fullTgz: Uint8Array;
    try {
      const r = await packPlugin(join(dir, "full-access/plugins/full-access"), fullWork);
      fullTgz = new Uint8Array(await readFile(r.file));
    } finally {
      await rm(fullWork, { recursive: true, force: true });
    }
    fullPin = sri(fullTgz);
    const tampered = Uint8Array.from(tgz);
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 1;
    reg = await startFakeNpmRegistry({
      packages: [
        { name: PKG, version: "1.2.3", tgz },
        // the registry claims the pinned sha512 but serves other bytes
        { name: "@capybara-hq/plugin-tampered", version: "1.2.3", tgz: tampered, integrity: pin },
        // the bytes are the pinned ones but the registry's metadata disagrees
        {
          name: "@capybara-hq/plugin-mislabelled",
          version: "1.2.3",
          tgz,
          integrity: sri(tampered),
        },
        // the pinned bytes, with matching metadata, served under a name they do not carry
        { name: "@capybara-hq/plugin-relabelled", version: "1.2.3", tgz },
        { name: CLIENT_PKG, version: "1.2.3", tgz: clientTgz },
        { name: FULL_PKG, version: "1.2.3", tgz: fullTgz },
      ],
    });
    git = await startFakeGitServer();
    wrongVersion = await git.commit("plugins", marketplace([npmEntry("1.2.2", pin)]));
    wrongIntegrity = await git.commit("plugins", marketplace([npmEntry("1.2.3", sri(tampered))]));
    missing = await git.commit("plugins", marketplace([npmEntry("1.2.3", pin, "other")]));
    withClient = await git.commit(
      "plugins",
      marketplace([npmEntry("1.2.3", clientPin, "client-code", CLIENT_PKG)]),
    );
    withFull = await git.commit(
      "plugins",
      marketplace([npmEntry("1.2.3", fullPin, "full-access", FULL_PKG)]),
    );
    good = await git.commit(
      "plugins",
      marketplace([
        npmEntry("1.2.2", sri(tampered)),
        npmEntry("1.2.3", pin),
        npmEntry("1.2.3", pin, "tampered", "@capybara-hq/plugin-tampered"),
        npmEntry("1.2.3", pin, "mislabelled", "@capybara-hq/plugin-mislabelled"),
        npmEntry("1.2.3", pin, "relabelled", "@capybara-hq/plugin-relabelled"),
        npmEntry("1.2.3", pin, "nope", "@capybara-hq/plugin-nope"),
      ]),
    );
  }, 60_000);
  afterAll(async () => {
    await Promise.all([reg?.stop(), git?.stop()]);
  });

  /** A manifest of npm entries (default: demo as pinned) at marketplace `commit`. */
  async function npmManifest(commit: string, entries: Record<string, unknown>[] = [{}]) {
    const file = join(tmp, `npm-${Math.random().toString(36).slice(2)}.json`);
    const plugins = entries.map((over) => ({
      name: "demo",
      source: "npm",
      npm: PKG,
      version: "1.2.3",
      integrity: pin,
      required: true,
      ...over,
    }));
    await writeFile(
      file,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          marketplace: { url: "https://github.com/capybara-hq/plugins.git", commit },
          plugins,
        },
        null,
        2,
      )}\n`,
    );
    return file;
  }
  /** The network mode against the fakes (the marketplace read from the fake git server). */
  const network = () => ({
    registry: reg.url,
    marketplaceUrl: git.url("plugins"),
    allowInsecureLoopback: true,
  });
  const rules = (f: { rule: string }[]) => f.map((x) => x.rule);

  it("refuses a pin with correct bytes and no publisher proof", async () => {
    const result = await checkBootstrap(await npmManifest(good), dir, {
      network: { ...network(), verifyPublisher: true },
    });
    expect(result.map((f) => f.rule)).toEqual(["bootstrap-publisher"]);
  });

  it("passes when every npm entry is published as pinned and listed at the marketplace commit", async () => {
    expect(await checkBootstrap(await npmManifest(good), dir, { network: network() })).toEqual([]);
  });

  it("reports an unpublished package or version as bootstrap-npm", async () => {
    const f = await checkBootstrap(
      await npmManifest(good, [
        { name: "nope", npm: "@capybara-hq/plugin-nope" },
        { name: "demo", version: "9.9.9" },
      ]),
      dir,
      { network: network() },
    );
    expect(rules(f)).toEqual(["bootstrap-npm", "bootstrap-npm", "bootstrap-marketplace"]);
    expect(f[0]?.message).toMatch(/^nope: @capybara-hq\/plugin-nope is not published on http/);
    expect(f[1]?.message).toMatch(
      /^demo: @capybara-hq\/plugin-fixture-bootstrap-demo@9\.9\.9 is not published/,
    );
    expect(f[2]?.message).toMatch(
      /^demo: the marketplace at [0-9a-f]{12} lists demo at 1\.2\.2, 1\.2\.3, not 9\.9\.9/,
    );
  });

  it("reports a tampered tarball and a registry whose dist.integrity differs from the pin", async () => {
    const f = await checkBootstrap(
      await npmManifest(good, [
        { name: "tampered", npm: "@capybara-hq/plugin-tampered" },
        { name: "mislabelled", npm: "@capybara-hq/plugin-mislabelled" },
      ]),
      dir,
      { network: network() },
    );
    expect(rules(f)).toEqual(["bootstrap-npm", "bootstrap-npm"]);
    expect(f[0]?.message).toMatch(/^tampered: .* has sha512 .*, not the pinned sha512-/);
    expect(f[1]?.message).toMatch(
      /^mislabelled: the registry's dist\.integrity .* is not the pinned/,
    );
  });

  it("reports pinned bytes whose package.json names another package (bootstrap-npm)", async () => {
    const f = await checkBootstrap(
      await npmManifest(good, [{ name: "relabelled", npm: "@capybara-hq/plugin-relabelled" }]),
      dir,
      { network: network() },
    );
    expect(rules(f)).toEqual(["bootstrap-npm"]);
    expect(f[0]?.message).toBe(
      `relabelled: the tarball of @capybara-hq/plugin-relabelled@1.2.3 is labelled ${PKG}@1.2.3 in its package.json`,
    );
  });

  it("runs the manifest lint on each pin (bootstrap-permissions)", async () => {
    const f = await checkBootstrap(
      await npmManifest(withFull, [{ name: "full-access", npm: FULL_PKG, integrity: fullPin }]),
      dir,
      { network: network() },
    );
    expect(rules(f)).toEqual(["bootstrap-permissions"]);
    expect(f[0]?.message).toContain(
      "permissions.deviceaccess.host:proxy asks for full access without a purpose",
    );
  });

  it("reports a published bootstrap plugin with client code (bootstrap-client-code)", async () => {
    const f = await checkBootstrap(
      await npmManifest(withClient, [
        { name: "client-code", npm: CLIENT_PKG, integrity: clientPin },
      ]),
      dir,
      { network: network() },
    );
    expect(rules(f)).toEqual(["bootstrap-client-code"]);
    expect(f[0]?.message).toBe(
      `client-code: ${CLIENT_PKG}@1.2.3 carries client code (extension.client); a bootstrap plugin may not (its client files are kept in object storage, which a bootstrap run may not have, and the kernel refuses it): take it out of bootstrap.json`,
    );
  });

  it("reports an entry the marketplace commit lacks or lists at another version or integrity", async () => {
    for (const [commit, re] of [
      [missing, /^demo: the marketplace at [0-9a-f]{12} has no entry demo/],
      [wrongVersion, /^demo: the marketplace at [0-9a-f]{12} lists demo at 1\.2\.2, not 1\.2\.3/],
      [
        wrongIntegrity,
        /^demo: the marketplace at [0-9a-f]{12} lists demo@1\.2\.3 as npm @capybara-hq\/plugin-fixture-bootstrap-demo with integrity sha512-/,
      ],
    ] as const) {
      const f = await checkBootstrap(await npmManifest(commit), dir, { network: network() });
      expect(rules(f)).toEqual(["bootstrap-marketplace"]);
      expect(f[0]?.message).toMatch(re);
    }
  });

  it("reports a marketplace commit that cannot be read", async () => {
    const f = await checkBootstrap(await npmManifest("0".repeat(40)), dir, {
      network: network(),
    });
    expect(rules(f)).toEqual(["bootstrap-marketplace"]);
    expect(f[0]?.message).toMatch(
      /^cannot read \.capybara-plugin\/marketplace\.json at 000000000000/,
    );
  });

  describe("the plugins repository's files at marketplace.commit", () => {
    const HAPROXY = join(
      fileURLToPath(new URL("../fixtures/compose-haproxy/", import.meta.url)),
      "haproxy.cfg",
    );
    const COPY = "plugins/device-docker/test/sandbox-proxy/haproxy.cfg";
    const IMAGE = "plugins/device-docker/image";
    const EGRESS = "plugins/device-docker/egress-proxy";
    /** A plugins repository commit: the marketplace listing demo as pinned, plus `files`. */
    const repoCommit = (files: Record<string, string>) =>
      git.commit("plugins", { ...marketplace([npmEntry("1.2.3", pin)]), ...files });
    /** A compose file building both sandbox images from the plugins repository at `commit`. */
    async function composeAt(commit: string) {
      const file = join(tmp, `compose-${Math.random().toString(36).slice(2)}.yaml`);
      await writeFile(
        file,
        [
          "services:",
          "  sandbox-image:",
          `    build: ${OFFICIAL}#${commit}:${IMAGE}`,
          "  sandbox-egress-image:",
          `    build: ${OFFICIAL}#${commit}:${EGRESS}`,
          "",
        ].join("\n"),
      );
      return file;
    }
    const opts = async (commit: string) => ({
      network: network(),
      haproxyFile: HAPROXY,
      composeFiles: [await composeAt(commit)],
    });

    it("passes when the haproxy copy equals core's file and every build context exists", async () => {
      const commit = await repoCommit({
        [COPY]: await readFile(HAPROXY, "utf8"),
        [`${IMAGE}/Dockerfile`]: "FROM scratch\n",
        [`${EGRESS}/Dockerfile`]: "FROM scratch\n",
      });
      expect(await checkBootstrap(await npmManifest(commit), dir, await opts(commit))).toEqual([]);
    });

    it("reports a haproxy copy that differs from core's file, or is missing (bootstrap-haproxy)", async () => {
      const contexts = {
        [`${IMAGE}/Dockerfile`]: "FROM scratch\n",
        [`${EGRESS}/Dockerfile`]: "FROM scratch\n",
      };
      const drift = await repoCommit({
        ...contexts,
        [COPY]: `${await readFile(HAPROXY, "utf8")}# local edit\n`,
      });
      const f = await checkBootstrap(await npmManifest(drift), dir, await opts(drift));
      expect(rules(f)).toEqual(["bootstrap-haproxy"]);
      expect(f[0]?.message).toMatch(
        /^plugins\/device-docker\/test\/sandbox-proxy\/haproxy\.cfg at [0-9a-f]{12} of .* differs from .*haproxy\.cfg/,
      );
      const missing = await repoCommit(contexts);
      const g = await checkBootstrap(await npmManifest(missing), dir, await opts(missing));
      expect(rules(g)).toEqual(["bootstrap-haproxy"]);
      expect(g[0]?.message).toContain("is missing");
    });

    it("reports a build context without a Dockerfile at the commit (bootstrap-compose-ref)", async () => {
      const commit = await repoCommit({
        [COPY]: await readFile(HAPROXY, "utf8"),
        [`${IMAGE}/Dockerfile`]: "FROM scratch\n",
      });
      const o = await opts(commit);
      const f = await checkBootstrap(await npmManifest(commit), dir, o);
      expect(f.map((x) => [x.rule, x.file, x.line])).toEqual([
        ["bootstrap-compose-ref", o.composeFiles[0], 5],
      ]);
      expect(f[0]?.message).toMatch(
        /^plugins\/device-docker\/egress-proxy\/Dockerfile is missing at [0-9a-f]{12} of /,
      );
    });

    describe("the device-docker image's runtime digests (bootstrap-sandbox-runtime)", () => {
      const SUMS = "plugins/device-docker/image/runtime/SHA256SUMS";
      /** Stand-ins for the SDK's SANDBOX_RUNTIME_SOURCE files. */
      const runtime = [
        { name: "native-files.py", source: "print('native')\n" },
        { name: "linux-sandbox.py", source: "print('linux')\n" },
      ];
      const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
      /** A current launcher ahead of the staged one, accepted while the change is between steps. */
      const current = sha("print('linux with file roots')\n");
      /** `sha256sum` output: two spaces between digest and name, one file per line. */
      const sums = (entries: [string, string][]) =>
        entries.map(([digest, name]) => `${digest}  ${name}\n`).join("");
      const check = async (files: Record<string, string>) => {
        const commit = await repoCommit(files);
        return checkBootstrap(await npmManifest(commit), dir, {
          network: network(),
          sandboxRuntime: {
            files: runtime,
            accepted: {
              "native-files.py": [sha(runtime[0]?.source ?? "")],
              "linux-sandbox.py": [sha(runtime[1]?.source ?? ""), current],
            },
          },
        });
      };

      it("passes when SHA256SUMS lists every runtime file with the digest of core's source", async () => {
        const f = await check({
          [SUMS]: sums([
            ["0".repeat(64), "capybara-operation.py"],
            [sha(runtime[1]?.source ?? ""), "linux-sandbox.py"],
            [sha(runtime[0]?.source ?? ""), "native-files.py"],
          ]),
        });
        expect(f).toEqual([]);
      });

      it("passes when SHA256SUMS lists a file with another digest the SDK accepts", async () => {
        const f = await check({
          [SUMS]: sums([
            [current, "linux-sandbox.py"],
            [sha(runtime[0]?.source ?? ""), "native-files.py"],
          ]),
        });
        expect(f).toEqual([]);
      });

      it("reports a digest that differs from core's source, with the fix", async () => {
        const stale = sha("print('old native')\n");
        const f = await check({
          [SUMS]: sums([
            [sha(runtime[1]?.source ?? ""), "linux-sandbox.py"],
            [stale, "native-files.py"],
          ]),
        });
        expect(rules(f)).toEqual(["bootstrap-sandbox-runtime"]);
        expect(f[0]?.message).toMatch(
          new RegExp(
            `^plugins/device-docker/image/runtime/SHA256SUMS at [0-9a-f]{12} of .* lists native-files\\.py as ${stale}, but core's SDK accepts ${sha(runtime[0]?.source ?? "")} for it`,
          ),
        );
        expect(f[0]?.message).toContain("restage the device-docker image in capybara-hq/plugins");
        expect(f[0]?.message).toContain(
          "bump marketplace.commit and the device-docker pin in packages/kernel/bootstrap.json in the same change",
        );
      });

      it("reports a runtime file SHA256SUMS does not list, and a missing SHA256SUMS", async () => {
        const f = await check({
          [SUMS]: sums([[sha(runtime[0]?.source ?? ""), "native-files.py"]]),
        });
        expect(rules(f)).toEqual(["bootstrap-sandbox-runtime"]);
        expect(f[0]?.message).toContain("does not list linux-sandbox.py");
        const g = await check({});
        expect(rules(g)).toEqual(["bootstrap-sandbox-runtime"]);
        expect(g[0]?.message).toContain(`${SUMS} is missing`);
      });
    });
  });

  it("reports a marketplace URL other than the official one (bootstrap-marketplace-url)", async () => {
    const file = await npmManifest(good);
    const m = JSON.parse(await readFile(file, "utf8"));
    m.marketplace.url = "https://github.com/someone/plugins.git";
    await writeFile(file, JSON.stringify(m, null, 2));
    const f = await checkBootstrap(file, dir, { network: network() });
    expect(rules(f)).toEqual(["bootstrap-marketplace-url"]);
    expect(f[0]?.message).toBe(
      "marketplace.url is https://github.com/someone/plugins.git; the bootstrap plugins must come from the official marketplace https://github.com/capybara-hq/plugins.git",
    );
  });

  it("without --network, npm entries are not fetched", async () => {
    const before = reg.requests.length;
    expect(await checkBootstrap(await npmManifest("0".repeat(40)), dir)).toEqual([]);
    expect(reg.requests.length).toBe(before);
  });
});
