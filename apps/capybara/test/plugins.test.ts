import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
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
import { loadFixtureAsStrings } from "../../../packages/kernel/test/catalog/claude-fixtures.js";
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
  // Catalog imports use the object-store revision installed and approved during deployment init.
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
 * configured through the deployment config; without `withStore` it is not configured.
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

/**
 * The Redis keys matching `pattern`, in the database of `url` (bare RESP inline commands: the CLI
 * tests have no Redis client).
 */
function redisKeys(url: string, pattern: string): Promise<string[]> {
  const u = new URL(url);
  const db = u.pathname.replace("/", "") || "0";
  return new Promise((resolve, reject) => {
    const sock = connect(Number(u.port || 6379), u.hostname, () => {
      sock.write(`SELECT ${db}\r\nKEYS ${pattern}\r\n`);
    });
    let out = "";
    sock.on("data", (d) => {
      out += String(d);
      // "+OK\r\n", then "*<n>\r\n" and n bulk strings ("$<len>\r\n<key>\r\n")
      const lines = out.split("\r\n");
      const head = lines[1];
      if (head === undefined || !head.startsWith("*")) return;
      const n = Number(head.slice(1));
      if (lines.length < 3 + 2 * n) return;
      sock.end();
      resolve(Array.from({ length: n }, (_, i) => lines[3 + 2 * i] as string));
    });
    sock.on("error", reject);
  });
}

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

  it("import prints the review and asks; an interactive no imports nothing", async () => {
    const file = join(work, "notes.tgz");
    await writeFile(file, await skillPlugin("notes", { version: "1.2.0" }));
    // The real process (`pnpm capybara`: argument parsing, the cli.ts dispatch, a piped stdin);
    // the other cases run the same commands in process
    const r = await runCli(["plugins", "import", file], testEnv(true, []), "n\n");
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("notes 1.2.0");
    expect(r.stdout).toContain("Skill notes");
    expect(r.stdout).toMatch(/Import notes 1\.2\.0\? \[y\/N\]/);
    expect(r.stdout).toContain("Not imported");
    expect((await run(["plugins", "list"])).stdout).not.toContain("notes");
  }, 90_000);

  it("import --yes puts the item into the catalog and list shows it", async () => {
    const file = join(work, "notes.tgz");
    const r = await run(["plugins", "import", file, "--yes"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("Imported notes 1.2.0");
    const list = await run(["plugins", "list"]);
    expect(list.code, list.stderr).toBe(0);
    expect(list.stdout).toMatch(/notes\t1\.2\.0\t1 skill\toptional/);
  }, 90_000);

  it("import --yes of a new version of an all item owes one effect job per org", async () => {
    const item = await query((db) =>
      db
        .selectFrom("catalog_items")
        .select("id")
        .where("name", "=", "notes")
        .where("deleted_at", "is", null)
        .executeTakeFirstOrThrow(),
    );
    const orgIds = ["catalog-effects-a", "catalog-effects-b"];
    await query((db) =>
      db
        .insertInto("orgs")
        .values(orgIds.map((id) => ({ id, slug: id, name: id, created_by: null })))
        .execute(),
    );
    await query((db) =>
      db.updateTable("catalog_items").set({ scope: "all" }).where("id", "=", item.id).execute(),
    );
    const file = join(work, "notes-1.3.0.tgz");
    await writeFile(file, await skillPlugin("notes", { version: "1.3.0" }));
    const r = await run(["plugins", "import", file, "--yes"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("Imported notes 1.3.0");
    const pairs = await query((db) =>
      db
        .selectFrom("plugin_effect_work")
        .select(["org_id", "generation", "state"])
        .where("item_id", "=", item.id)
        .orderBy("org_id")
        .execute(),
    );
    expect(pairs).toEqual(orgIds.map((org_id) => ({ org_id, generation: "1", state: "pending" })));

    // The CLI can hand the outbox entries to BullMQ before exiting. There is no worker.
    const queue = "cap-kernel-plugin-effects";
    const prefix = `bull:${queue}:`;
    const expectedIds = orgIds.map((orgId) => `${item.id}-${orgId}-1`);
    const rows = await query((db) =>
      db
        .selectFrom("outbox")
        .select(["job_name", "job_id", "data", "org_id"])
        .where("queue", "=", queue)
        .where("job_id", "like", `${item.id}-%`)
        .execute(),
    );
    const queued = (await redisKeys(rd.url, `${prefix}${item.id}-*`)).map((k) =>
      k.slice(prefix.length),
    );
    for (const { job_name, job_id, data, org_id } of rows) {
      expect(job_name).toBe("plugin-effect");
      expect(job_id).toBe(`${item.id}-${org_id}-1`);
      expect(data).toEqual({ kind: "chunk", itemId: item.id, orgIds: [org_id] });
    }
    expect([...new Set([...rows.map((r) => r.job_id), ...queued])].sort()).toEqual(expectedIds);
  }, 90_000);

  it("a template of another connector extension is imported with static checks only", async () => {
    const file = join(work, "github.tgz");
    await writeFile(file, await templatePlugin("github"));
    const r = await run(["plugins", "import", file, "--yes"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("Connector template github: fake-connector / fake");
    expect((await run(["plugins", "list"])).stdout).toMatch(
      /github\t1\.0\.0\t1 connector template/,
    );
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
        .selectFrom("extension_permission_snapshots")
        .select(["source", "approved_by"])
        .where("plugin", "=", "withext")
        .executeTakeFirst(),
    );
    expect(snap).toEqual({ source: "cli", approved_by: null });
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

  it("a plugin with client code stores its client build in the CLI's object store", async () => {
    const packed = await packFixture("fake-client", work);
    const incomplete = await run(["plugins", "import", packed.file], "acknowledge browser\n");
    expect(incomplete.code, incomplete.stderr).toBe(1);
    expect(incomplete.stdout).toContain("Full access in the browser realm");
    expect(incomplete.stdout).toContain('type "acknowledge browser server"');
    expect(incomplete.stdout).toContain("Not imported");

    const r = await run(["plugins", "import", packed.file], "acknowledge browser server\n");
    expect(r.code, r.stderr).toBe(0);
    const row = await query((db) =>
      db
        .selectFrom("extension_client_builds")
        .select(["plugin", "object_prefix"])
        .where("package_sha256", "=", packed.sha256)
        .executeTakeFirst(),
    );
    expect(row).toEqual({
      plugin: "fake-client",
      object_prefix: `platform/client/fake-client/${packed.sha256}/`,
    });
    // the row is inserted only after its files were written to the CLI's object store
    expect(r.stdout).toContain("Extension fake-client 0.1.0");
  }, 120_000);

  it("a plugin with files needs object storage; the error says so", async () => {
    const file = join(work, "more.tgz");
    await writeFile(file, await skillPlugin("more"));
    const r = await run(["plugins", "import", file, "--yes"], "", false);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/capybara: plugins import failed: .*Object storage is not available/);
  }, 90_000);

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

  it("imports a plugin folder from a git repo: the review shows the source, --yes imports it", async () => {
    const head = await git.commit("multi", {
      "plugins/gitnotes/skills/gitnotes/SKILL.md": SKILL_MD("gitnotes"),
      "README.md": "multi\n",
    });
    const target = `git:${git.url("multi")}#main:plugins/gitnotes`;
    const r = await run(["plugins", "import", target], "n\n");
    expect(r.code, r.stderr).toBe(1);
    expect(r.stdout).toContain(`gitnotes 0.0.0-git.g${head.slice(0, 12)}`);
    expect(r.stdout).toContain(`commit ${head} (ref main, follows the branch)`);
    expect(r.stdout).toContain("path plugins/gitnotes");
    expect(r.stdout).toContain("Skill gitnotes");
    expect(r.stdout).toContain("Not imported");

    const ok = await run(["plugins", "import", target, "--yes"]);
    expect(ok.code, ok.stderr).toBe(0);
    expect(ok.stdout).toContain(`Imported gitnotes 0.0.0-git.g${head.slice(0, 12)}`);
    const row = await query((db) =>
      db
        .selectFrom("catalog_item_versions")
        .innerJoin("catalog_items", "catalog_items.id", "catalog_item_versions.item_id")
        .select(["catalog_item_versions.source", "catalog_item_versions.source_detail"])
        .where("catalog_items.name", "=", "gitnotes")
        .executeTakeFirst(),
    );
    expect(row).toMatchObject({
      source: "git",
      source_detail: { path: "plugins/gitnotes", commit: head, followsBranch: true },
    });
  }, 90_000);

  it("a Claude Code plugin from git: the review prints the translation report", async () => {
    await git.commit("superpowers", loadFixtureAsStrings("superpowers"));
    const r = await run(["plugins", "import", `git:${git.url("superpowers")}`], "n\n");
    expect(r.code, r.stderr).toBe(1);
    expect(r.stdout).toContain("superpowers 7.0.1 by Jesse Vincent");
    expect(r.stdout).toContain(
      "Translated from a Claude Code plugin: imported 9, converted 0, needs input 0, ignored 2, warnings 1",
    );
    expect(r.stdout).toContain(
      "Agent template superpowers:code-reviewer: Use this agent when a major project step has been completed",
    );
    expect(r.stdout).toContain("(model inherit; tools: the agent's tools)");
    expect(r.stdout).toContain(
      "  ignored: hooks_not_run SessionStart (hooks/hooks.json) handlers=command",
    );
    // phase D: the command brainstorm is imported as a skill (not an ignored item)
    expect(r.stdout).not.toContain("command_manual_invocation");
    expect(r.stdout).toContain("  warnings: session_start_hook SessionStart");
    expect(r.stdout).toContain("  license text: 1070 bytes (stored with the version)");
    expect(r.stdout).toContain("Skill using-superpowers");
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

  it("refuses extensions install of a non-isolatable package and preserves the serving revision (#1504)", async () => {
    const v1 = await pluginTgz({
      packageName: "@acme/iso-gate",
      manifest: { name: "iso-gate", version: "1.0.0" },
      extension: { manifest: { provides: [] } },
    });
    const v2 = await pluginTgz({
      packageName: "@acme/iso-gate",
      manifest: { name: "iso-gate", version: "2.0.0" },
      extension: {
        manifest: {
          provides: [],
          permissions: { secrets: true },
        },
      },
    });
    const v1Path = join(work, "iso-gate-1.0.0.tgz");
    const v2Path = join(work, "iso-gate-2.0.0.tgz");
    await writeFile(v1Path, v1);
    await writeFile(v2Path, v2);
    try {
      const ok = await run(["extensions", "install", v1Path, "--yes"]);
      expect(ok.code, ok.stderr).toBe(0);
      const enabled = await run(["extensions", "enable", "iso-gate"]);
      expect(enabled.code, enabled.stderr).toBe(0);

      const refused = await run(["extensions", "install", v2Path, "--yes"]);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("cannot run in the isolated tier");
      expect(refused.stderr).toContain("requires trusted execution");

      const installed = await query((db) =>
        db
          .selectFrom("extension_installs")
          .select(["version", "source"])
          .where("name", "=", "iso-gate")
          .executeTakeFirst(),
      );
      expect(installed).toEqual({ version: "1.0.0", source: "file" });
    } finally {
      await query(async (db) => {
        await db.deleteFrom("extension_installs").where("name", "=", "iso-gate").execute();
        await db.deleteFrom("extension_name_owners").where("name", "=", "iso-gate").execute();
      });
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

  it("refuses enable for a browser-client extension before live browser grant, then enables after approve", async () => {
    // `fake-client` was imported with its client build in the earlier suite above.
    const clientName = "fake-client";
    const disabled = await run(["extensions", "disable", clientName]);
    expect(disabled.code, disabled.stderr).toBe(0);
    await query(async (db) => {
      await db
        .updateTable("extension_installs")
        .set({ approved_version: null, approved_sha512: null, approved_generation: null })
        .where("name", "=", clientName)
        .execute();
      await db.deleteFrom("extension_revision_grants").where("plugin", "=", clientName).execute();
    });
    const earlyEnable = await run(["extensions", "enable", clientName]);
    expect(earlyEnable.code).toBe(1);
    expect(earlyEnable.stderr).toContain("cannot run in the isolated tier");
    expect(
      await query((db) =>
        db
          .selectFrom("extension_installs")
          .select(["desired_state", "enabled_at"])
          .where("name", "=", clientName)
          .executeTakeFirstOrThrow(),
      ),
    ).toEqual({ desired_state: "disabled", enabled_at: null });

    const review = await run(["extensions", "review"]);
    expect(review.code, review.stderr).toBe(0);
    const block = review.stdout.slice(review.stdout.indexOf(`${clientName} 0.1.0`));
    const hash = /Review hash: (review:v1:[0-9a-f]{64})/.exec(block)?.[1];
    if (!hash) throw new Error(`Missing review hash for ${clientName}: ${review.stdout}`);
    const approved = await run([
      "extensions",
      "approve",
      clientName,
      "--yes",
      "--review-hash",
      hash,
      "--acknowledge-full-access",
      "browser,server",
    ]);
    expect(approved.code, approved.stderr).toBe(0);
    const enabled = await run(["extensions", "enable", clientName]);
    expect(enabled.code, enabled.stderr).toBe(0);
    expect(
      await query((db) =>
        db
          .selectFrom("extension_installs")
          .select("desired_state")
          .where("name", "=", clientName)
          .executeTakeFirstOrThrow(),
      ),
    ).toEqual({ desired_state: "enabled" });
  });
});
