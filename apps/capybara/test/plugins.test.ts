import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb, kernelDb } from "@capybara-hq/kernel";
import {
  type FakeGitServer,
  packFixture,
  startFakeGitServer,
  startTestPostgres,
  startTestRedis,
  startTestS3,
  type TestContainer,
  type TestS3,
} from "@capybara-hq/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { skillPlugin, templatePlugin } from "../../../packages/kernel/test/catalog/packages.js";
import {
  fixturePublisherProof,
  legacyTgz,
  pluginTgz,
} from "../../../packages/kernel/test/helpers/plugin-packages.js";
import { SKILL_MD } from "../../../packages/kernel/test/skills/zip.js";
import { describeReview, parsePluginsImportTarget } from "../src/commands/plugins.js";
import {
  type FakeBootstrapDir,
  packFakeBootstrapDir,
  runCli,
  runCliInProcess,
} from "./support/cli.js";

let pg: TestContainer;
let git: FakeGitServer;
let work: string;

let s3: TestS3;
/** `capybara bootstrap` runs under the Redis lock `lock:bootstrap`. */
let rd: TestContainer;
let boot: FakeBootstrapDir;

beforeAll(async () => {
  [pg, rd, s3, git, boot] = await Promise.all([
    startTestPostgres(),
    startTestRedis(),
    startTestS3(),
    startFakeGitServer(),
    packFakeBootstrapDir(),
  ]);
  work = await mkdtemp(join(tmpdir(), "capybara-plugins-"));
  // Deployment init installs and approves the bootstrap pins; the CLI never runs their store.
  const paths = ["--dir", boot.dir, "--manifest", boot.manifest];
  const env = testEnv(true, []);
  const r = await runCliInProcess(["bootstrap", ...paths], env);
  expect(r.code, r.stderr).toBe(0);
  await markFixtureObjectStoreVerified();
  const review = await runCliInProcess(["bootstrap", "review", "--print-review", ...paths], env);
  expect(review.code, review.stderr).toBe(0);
  const hash = /^bootstrap:v1:[0-9a-f]{64}$/m.exec(review.stdout)?.[0];
  if (!hash) throw new Error(`Missing bootstrap review hash: ${review.stdout}`);
  const approval = await runCliInProcess(
    ["bootstrap", "approve", "--review-hash", hash, ...paths],
    env,
  );
  expect(approval.code, approval.stderr).toBe(0);
  expect(approval.stdout).toMatch(/^fake-object-store .*: approved \(grant generation 1\)$/m);
}, 180_000);
afterAll(async () => {
  await Promise.all([
    boot ? rm(boot.dir, { recursive: true, force: true }) : 0,
    pg?.stop(),
    rd?.stop(),
    s3?.stop(),
    git?.stop(),
    work ? rm(work, { recursive: true, force: true }) : 0,
  ]);
});

/**
 * The CLI's environment: the bootstrap object store fake-object-store (installed in `beforeAll`) is
 * configured through the deployment config (the CLI still never sets it up); without `withStore`
 * it is not configured.
 */
function testEnv(withStore: boolean, extensions: string[]): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith("CAPYBARA_")) env[k] = v;
  }
  return {
    ...env,
    CAPYBARA_DB__URL: pg.url,
    CAPYBARA_REDIS__URL: rd.url,
    CAPYBARA_MASTER_KEY: Buffer.alloc(32, 7).toString("base64"),
    CAPYBARA_EXTENSIONS: JSON.stringify(extensions),
    // The fake git server is plain http on 127.0.0.1
    CAPYBARA_MARKETPLACES__ALLOW_INSECURE_LOOPBACK: "true",
    ...(withStore && {
      CAPYBARA_EXTENSION_CONFIG: JSON.stringify({
        "fake-object-store": {
          endpoint: s3.endpoint,
          region: s3.region,
          bucket: s3.bucket,
          accessKeyId: s3.accessKey,
          secretAccessKey: s3.secretKey,
          forcePathStyle: true,
        },
      }),
    }),
  };
}

/** Runs `capybara <args>` in process (`runCliInProcess`); `runCli` only where the real process matters. */
function run(
  args: string[],
  stdin = "",
  withStore = true,
  extensions: string[] = [],
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return runCliInProcess(args, testEnv(withStore, extensions), stdin);
}

async function query<T>(f: (db: ReturnType<typeof kernelDb>) => Promise<T>): Promise<T> {
  const raw = createDb(pg.url, 1);
  try {
    return await f(kernelDb(raw));
  } finally {
    await raw.destroy();
  }
}

/** Simulate a verified marketplace install for the CLI's disposable object-store fixture. */
async function markFixtureObjectStoreVerified(): Promise<void> {
  const pin = boot.entries.find((entry) => entry.name === "fake-object-store");
  if (pin?.source !== "npm") throw new Error("The object-store fixture pin is missing");
  const revision = {
    name: "@capybara-hq/plugin-fake-object-store",
    version: pin.version,
    integrity: pin.integrity,
  };
  await query((db) =>
    db.transaction().execute(async (tx) => {
      await tx
        .insertInto("marketplaces")
        .values({
          id: "official",
          name: "Official fixture marketplace",
          url: "https://marketplace.example.test/marketplace.json",
          mirrors: "[]",
          builtin: true,
          enabled: false,
        })
        .onConflict((conflict) => conflict.column("id").doNothing())
        .execute();
      const catalog = await tx
        .updateTable("catalog_items")
        .set({
          marketplace_id: "official",
          package_name: revision.name,
        })
        .where("name", "=", pin.name)
        .returning("id")
        .executeTakeFirstOrThrow();
      await tx
        .updateTable("catalog_item_versions")
        .set({
          source: "marketplace",
          integrity: revision.integrity,
          source_detail: JSON.stringify({ publisherProof: fixturePublisherProof(revision) }),
        })
        .where("item_id", "=", catalog.id)
        .where("version", "=", revision.version)
        .execute();
      await tx
        .updateTable("extension_installs")
        .set({
          source: "catalog",
          catalog_item_id: catalog.id,
        })
        .where("name", "=", pin.name)
        .execute();
    }),
  );
}

const NO_MANIFEST = /plugin\.json not found in the package/;

describe("capybara plugins list / import", () => {
  it("list shows the bootstrap plugins (imported into the catalog by bootstrap)", async () => {
    const r = await run(["plugins", "list"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout.split("\n").slice(1).sort()).toEqual([
      "",
      ...boot.entries.map((e) =>
        expect.stringMatching(
          new RegExp(
            `^${e.name}\\t${e.version.replaceAll(".", "\\.")}\\textension\\t(all|optional|named)( builtin)?( disabled)?$`,
          ),
        ),
      ),
    ]);
  }, 90_000);

  // The CLI has no object store (P5.2): a plugin whose files need one is refused before its
  // review, and the admin console imports it instead
  it("a plugin with files is refused with the actionable reason and nothing is imported", async () => {
    const notes = join(work, "notes.tgz");
    await writeFile(notes, await skillPlugin("notes", { version: "1.2.0" }));
    const template = join(work, "github.tgz");
    await writeFile(template, await templatePlugin("github"));
    // The real process (`pnpm capybara`: argument parsing, the cli.ts dispatch, a piped stdin);
    // the other cases run the same commands in process
    const r = await runCli(["plugins", "import", notes], testEnv(true, []), "y\n");
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(
      /capybara: plugins import failed: Object storage is not available to the CLI: object storage runs only in the isolated extension tier and the CLI has no isolated host; import plugins from \/admin\/plugins in the admin console/,
    );
    for (const file of [notes, template]) {
      const yes = await run(["plugins", "import", file, "--yes"]);
      expect(yes.code).toBe(1);
      expect(yes.stderr).toMatch(
        /capybara: plugins import failed: Object storage is not available to the CLI: object storage runs only in the isolated extension tier and the CLI has no isolated host; import plugins from \/admin\/plugins in the admin console/,
      );
    }
    const list = (await run(["plugins", "list"])).stdout;
    expect(list).not.toContain("notes");
    expect(list).not.toContain("github");
  }, 90_000);

  it("a plugin with an extension: the review lists permissions; the snapshot is written with source cli, and it is installed and enabled", async () => {
    const file = join(work, "withext.tgz");
    await writeFile(file, await pluginTgz({ manifest: { name: "withext" }, extension: {} }));
    const declined = await run(["plugins", "import", file, "--yes"], "yes\n");
    expect(declined.code, declined.stderr).toBe(1);
    expect(declined.stdout).toContain("Full access in the server realm");
    expect(declined.stdout).toContain("host.no-isolation");
    expect(declined.stdout).toContain('type "acknowledge server"');
    expect(declined.stdout).toContain("Not imported");
    expect((await run(["plugins", "list"])).stdout).not.toContain("withext");

    const r = await run(["plugins", "import", file, "--yes"], "acknowledge server\n");
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("Extension withext 1.0.0: not installed on this deployment");
    expect(r.stdout).toContain("permissions");
    const snap = await query((db) =>
      db
        .selectFrom("extension_revision_grants")
        .select(["source", "approved_by"])
        .where("plugin", "=", "withext")
        .executeTakeFirst(),
    );
    expect(snap).toEqual({ source: "operator_cli", approved_by: null });
    expect(r.stdout).toContain("Extension withext 1.0.0 installed and enabled.");
    const row = await query((db) =>
      db
        .selectFrom("extension_installs")
        .select(["name", "desired_state"])
        .where("name", "=", "withext")
        .executeTakeFirst(),
    );
    expect(row).toEqual({ name: "withext", desired_state: "enabled" });
  }, 90_000);

  it("a plugin with client code is refused: its client build needs object storage", async () => {
    const packed = await packFixture("fake-client", work);
    const r = await run(["plugins", "import", packed.file], "acknowledge browser server\n");
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/Object storage is not available to the CLI/);
    const row = await query((db) =>
      db
        .selectFrom("extension_client_builds")
        .select("plugin")
        .where("package_sha256", "=", packed.sha256)
        .executeTakeFirst(),
    );
    expect(row).toBeUndefined();
  }, 120_000);

  it("a pre-0.1.0 tgz is refused naming the manifest path from plugins import", async () => {
    for (const appYaml of [false, true]) {
      const file = join(work, `legacy-${appYaml}.tgz`);
      await writeFile(file, await legacyTgz({ appYaml }));
      const r = await run(["plugins", "import", file, "--yes"]);
      expect(r.code).toBe(1);
      expect(r.stderr).toMatch(/^capybara: plugins import failed: /);
      expect(r.stderr).toMatch(NO_MANIFEST);
      expect(r.stderr).not.toContain("    at ");
    }
  }, 90_000);

  it("extensions install: a pre-0.1.0 tgz is refused naming the manifest path", async () => {
    const file = join(work, "legacy-false.tgz");
    const r = await run(["extensions", "install", file, "--yes"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/^capybara: extensions install failed: /);
    expect(r.stderr).toMatch(NO_MANIFEST);
  }, 90_000);

  it("extensions install: a declarative plugin is refused with the no-extension message", async () => {
    const file = join(work, "notes.tgz");
    const r = await run(["extensions", "install", file, "--yes"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/plugin notes has no extension .*import it into the catalog instead/);
  }, 90_000);
});

describe("capybara plugins import git:", () => {
  it("parses git:<url>[#ref][:path]", () => {
    expect(parsePluginsImportTarget("git:https://git.example.com/a/b.git")).toEqual({
      kind: "git",
      url: "https://git.example.com/a/b.git",
    });
    expect(parsePluginsImportTarget("git:https://git.example.com:8443/a/b.git#v1.2.0")).toEqual({
      kind: "git",
      url: "https://git.example.com:8443/a/b.git",
      ref: "v1.2.0",
    });
    expect(
      parsePluginsImportTarget("git:https://git.example.com:8443/a/b.git#main:plugins/alpha"),
    ).toEqual({
      kind: "git",
      url: "https://git.example.com:8443/a/b.git",
      ref: "main",
      path: "plugins/alpha",
    });
    expect(parsePluginsImportTarget("git:https://git.example.com:8443/a/b.git:plugins/x")).toEqual({
      kind: "git",
      url: "https://git.example.com:8443/a/b.git",
      path: "plugins/x",
    });
    expect(parsePluginsImportTarget("git:acme/plugins#main:tools")).toEqual({
      kind: "git",
      url: "acme/plugins",
      ref: "main",
      path: "tools",
    });
    expect(parsePluginsImportTarget("npm:@acme/x@1.0.0")).toEqual({
      kind: "npm",
      package: "@acme/x",
      version: "1.0.0",
    });
    expect(parsePluginsImportTarget("./x.tgz")).toEqual({ kind: "file", path: "./x.tgz" });
    for (const bad of ["git:", "git:#main", "git:https://h/a.git#", "git:https://h/a.git#main:"]) {
      expect(() => parsePluginsImportTarget(bad), bad).toThrow(/git:<url>\[#<ref>\]\[:<path>\]/);
    }
  });

  it("describeReview strips control and bidi characters and prints the Claude repository as display only (review M6, M8)", () => {
    const lines = describeReview({
      ...({} as Parameters<typeof describeReview>[0]),
      name: "solo",
      format: "claude-code",
      version: "1.0.0",
      contentDigest: "e".repeat(64),
      packageName: null,
      publisher: "Evil\u202e\u0085Corp",
      description: "Line one\nline two\u2067",
      repository: "https://github.com/acme/solo",
      skills: [],
      connectorTemplates: [],
      dependencies: [],
      source: { kind: "git", ref: "https://git.example.com/acme/solo.git" },
      provenance: { checked: false, reason: "not an npm package" },
      translation: {
        format: "claude-code",
        manifestPath: ".claude-plugin/plugin.json",
        sessionStart: false,
        items: [
          {
            group: "ignored",
            component: "skill",
            name: "x\u200f",
            code: "skill_invalid",
            detail: { problem: "bad \u001b[31mred\u009b" },
          },
        ],
      },
      sensitive: false,
      reviewHash: "h",
    });
    for (const l of lines) {
      expect(l).not.toMatch(
        // biome-ignore lint/suspicious/noControlCharactersInRegex: the characters that must not appear
        /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/,
      );
    }
    expect(lines[0]).toBe("solo 1.0.0 by Evil??Corp");
    expect(lines).toContain("  Line one?line two?");
    expect(lines).toContain(
      "  repository: https://github.com/acme/solo (from the plugin, not verified)",
    );
    expect(lines).toContain("  ignored: skill_invalid x? problem=bad ?[31mred?");
  });

  it("describeReview prints the git source detail, digest and provenance", () => {
    const lines = describeReview({
      name: "alpha",
      format: "capybara",
      version: "1.0.0+git.0123456789ab",
      pluginVersion: "1.0.0",
      contentDigest: "f".repeat(64),
      packageName: null,
      publisher: "git.example.com/acme",
      description: "Alpha",
      descriptionZh: null,
      skills: [],
      connectorTemplates: [],
      dependencies: [],
      source: {
        kind: "git",
        ref: "https://git.example.com/acme/multi.git@0123@plugins/alpha",
        detail: {
          host: "git.example.com",
          repo: "acme/multi.git",
          path: "plugins/alpha",
          ref: "main",
          commit: "0123456789abcdef0123456789abcdef01234567",
          followsBranch: true,
        },
      },
      provenance: { checked: false, reason: "not an npm package" },
      sensitive: false,
      reviewHash: "h",
    });
    expect(lines[0]).toBe("alpha 1.0.0+git.0123456789ab by git.example.com/acme");
    expect(lines).toContain(
      "  version: 1.0.0+git.0123456789ab (plugin.json says 1.0.0; that version is already imported with other content)",
    );
    expect(lines).toContain(
      "  git: git.example.com acme/multi.git path plugins/alpha, commit 0123456789abcdef0123456789abcdef01234567 (ref main, follows the branch)",
    );
    expect(lines).toContain(`  content digest: ${"f".repeat(64)}`);
    expect(lines).toContain("  provenance not checked: not an npm package");
    const npm = describeReview({
      ...({} as Parameters<typeof describeReview>[0]),
      name: "x",
      version: "1.0.0",
      contentDigest: "e".repeat(64),
      packageName: "@acme/x",
      publisher: "acme",
      description: "X",
      skills: [],
      connectorTemplates: [],
      dependencies: [],
      source: { kind: "npm", ref: "@acme/x@1.0.0", detail: { registry: "https://r.example" } },
      provenance: {
        checked: true,
        repository: "https://github.com/acme/x",
        commit: "a".repeat(40),
        workflow: ".github/workflows/release.yml",
        buildType: "gha",
      },
      provenanceWarning: "repository_mismatch",
      sensitive: false,
      reviewHash: "h",
    });
    expect(npm[0]).toBe("x 1.0.0 (@acme/x) by acme");
    expect(npm).toContain(
      `  provenance: built from https://github.com/acme/x@${"a".repeat(40)} by .github/workflows/release.yml`,
    );
    expect(npm.some((l) => l.includes("differs from the attested repository"))).toBe(true);
  });

  it("a plugin folder from a git repo with files is refused like a file import", async () => {
    await git.commit("multi", {
      "plugins/gitnotes/skills/gitnotes/SKILL.md": SKILL_MD("gitnotes"),
      "README.md": "multi\n",
    });
    const target = `git:${git.url("multi")}#main:plugins/gitnotes`;
    const r = await run(["plugins", "import", target, "--yes"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(
      /capybara: plugins import failed: Object storage is not available to the CLI: object storage runs only in the isolated extension tier and the CLI has no isolated host; import plugins from \/admin\/plugins in the admin console/,
    );
    expect((await run(["plugins", "list"])).stdout).not.toContain("gitnotes");
  }, 90_000);

  it("a git failure is reported with the kernel's message", async () => {
    const r = await run(["plugins", "import", `git:${git.url("missing")}`, "--yes"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/^capybara: plugins import failed: /);
    expect(r.stderr).not.toContain("    at ");
  }, 90_000);

  it("refuses direct file import onto an item owned by a marketplace (#1504)", async () => {
    const itemId = "00000000-0000-4000-8000-000000001504";
    await query(async (db) => {
      await db
        .insertInto("marketplaces")
        .values({
          id: "official",
          name: "Official",
          url: "https://github.com/capybara-hq/plugins.git",
          form: "git",
          builtin: true,
          enabled: true,
        })
        .onConflict((oc) => oc.column("id").doNothing())
        .execute();
      await db
        .insertInto("catalog_items")
        .values({
          id: itemId,
          name: "cli-official",
          package_name: "@acme/cli-official",
          publisher: "Capybara",
          description: "Official item",
          latest_version: "1.0.0",
          marketplace_id: "official",
        })
        .execute();
      await db
        .insertInto("catalog_item_versions")
        .values({
          item_id: itemId,
          version: "1.0.0",
          manifest: JSON.stringify({ name: "cli-official", version: "1.0.0" }),
          source: "marketplace",
          source_ref: "official:@acme/cli-official@1.0.0",
          object_prefix: null,
          extension_sha256: null,
          files: JSON.stringify([]),
          size: 1,
          imported_by: null,
        })
        .execute();
    });
    const v2 = await pluginTgz({
      packageName: "@acme/cli-official",
      manifest: { name: "cli-official", version: "2.0.0" },
      files: { "skills/cli-official/SKILL.md": SKILL_MD("cli-official") },
    });
    const tgzPath = join(work, "cli-official-2.0.0.tgz");
    await writeFile(tgzPath, v2);
    try {
      const r = await run(["plugins", "import", tgzPath, "--yes"]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("belongs to marketplace official");
      expect(r.stderr).toContain("import it from that marketplace instead of a direct file import");
      const versions = await query((db) =>
        db
          .selectFrom("catalog_item_versions")
          .select("version")
          .where("item_id", "=", itemId)
          .execute(),
      );
      expect(versions).toEqual([{ version: "1.0.0" }]);
    } finally {
      await query((db) => db.deleteFrom("catalog_items").where("id", "=", itemId).execute());
    }
  }, 90_000);

  it("installs a file extension even when bootstrap.extraManifest is invalid (#1504)", async () => {
    const tgz = await pluginTgz({
      packageName: "@acme/no-extra-boot",
      manifest: { name: "no-extra-boot", version: "1.0.0" },
      extension: { manifest: { provides: [] } },
    });
    const pkgPath = join(work, "no-extra-boot-1.0.0.tgz");
    const badExtra = join(work, "missing-bootstrap-extra.json");
    await writeFile(pkgPath, tgz);
    try {
      const installed = await runCliInProcess(["extensions", "install", pkgPath, "--yes"], {
        ...testEnv(true, []),
        CAPYBARA_BOOTSTRAP__EXTRA_MANIFEST: badExtra,
      });
      expect(installed.code, installed.stderr).toBe(0);
      const row = await query((db) =>
        db
          .selectFrom("extension_installs")
          .select(["version", "source"])
          .where("name", "=", "no-extra-boot")
          .executeTakeFirst(),
      );
      expect(row).toEqual({ version: "1.0.0", source: "file" });
    } finally {
      await query(async (db) => {
        await db.deleteFrom("extension_installs").where("name", "=", "no-extra-boot").execute();
        await db.deleteFrom("extension_name_owners").where("name", "=", "no-extra-boot").execute();
      });
    }
  });
});
