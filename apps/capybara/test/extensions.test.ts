import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDb, ExtensionHost, KernelConfigSchema, kernelDb } from "@capybara-hq/kernel";
import {
  fakeExtensionEntry,
  startTestKernel,
  startTestPostgres,
  startTestRedis,
  type TestContainer,
  type TestKernel,
} from "@capybara-hq/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// 内核测试的插件包夹具（生命周期用的 life 插件）
import { grantDeclaredRevision } from "../../../packages/kernel/test/helpers/approve-configured-fixture.js";
import {
  legacyTgz,
  lifePkg,
  writeStaticReviewFixture,
} from "../../../packages/kernel/test/helpers/plugin-packages.js";
import { parseInstallTarget } from "../src/commands/extensions.js";
import { runCli, runCliInProcess } from "./support/cli.js";

/** Core fakes: an extension with a tool and its own table, and a `counter@1` provider. */
const TOOLS_UI = fakeExtensionEntry("fake-tools-ui");
const COUNTER = fakeExtensionEntry("fake-dep-provider");
/** 内核测试夹具：perm-dep 必需依赖只由 perm-a 提供的 counter@1。 */
const kernelFixture = (n: string) =>
  fileURLToPath(
    new URL(`../../../packages/kernel/test/fixtures/plugins/${n}/index.ts`, import.meta.url),
  );
const PERM_A = kernelFixture("perm-a");
const PERM_DEP = kernelFixture("perm-dep");
const UI_A = kernelFixture("ui-a");
const UI_A_VIEW = kernelFixture("ui-a-view");
const UI_A_EMBED = kernelFixture("ui-a-embed");
const SANDBOX_FAKE = kernelFixture("device-fake");
/** An object store declared in the config list: reviewed like any config-declared extension. */
const OBJECT_STORE = fakeExtensionEntry("fake-object-store");
const BAD_CONFIG = kernelFixture("badconfig");
/** Declares `permissions.fullAccess.rawEgress` with a purpose. */
const RAW_EGRESS = kernelFixture("raw-egress");

let pg: TestContainer;
let staticFixtureRoot: string;
const staticFixtures = new Map<string, string>();

beforeAll(async () => {
  pg = await startTestPostgres();
  staticFixtureRoot = await mkdtemp(join(tmpdir(), "capybara-cli-static-fixtures-"));
  await Promise.all(
    [
      TOOLS_UI,
      COUNTER,
      PERM_A,
      PERM_DEP,
      UI_A,
      UI_A_VIEW,
      UI_A_EMBED,
      SANDBOX_FAKE,
      OBJECT_STORE,
      BAD_CONFIG,
      RAW_EGRESS,
    ].map(async (entry, index) => {
      staticFixtures.set(
        entry,
        await writeStaticReviewFixture(entry, join(staticFixtureRoot, String(index))),
      );
    }),
  );
}, 120_000);
afterAll(async () => {
  await pg?.stop();
  if (staticFixtureRoot) await rm(staticFixtureRoot, { recursive: true, force: true });
});

/** 测试库的环境变量：剥掉父进程的 CAPYBARA_*，Redis 给不可达地址（extensions 命令不应连接它）。 */
function testEnv(
  plugins: string[] = [TOOLS_UI, COUNTER],
  redisUrl = "redis://127.0.0.1:1",
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith("CAPYBARA_")) env[k] = v;
  }
  return {
    ...env,
    CAPYBARA_DB__URL: pg.url,
    CAPYBARA_REDIS__URL: redisUrl,
    CAPYBARA_MASTER_KEY: Buffer.alloc(32, 7).toString("base64"),
    CAPYBARA_EXTENSIONS: JSON.stringify(
      plugins.map((entry) => {
        const fixture = staticFixtures.get(entry);
        if (!fixture) throw new Error("Use a packaged CLI review fixture");
        return fixture;
      }),
    ),
  };
}

type CliResult = { code: number | null; stdout: string; stderr: string };

/** Runs `capybara <args>` in process (`runCliInProcess`) with the test env. */
function run(
  args: string[],
  stdin = "",
  plugins?: string[],
  redisUrl?: string,
): Promise<CliResult> {
  return runCliInProcess(args, testEnv(plugins, redisUrl), stdin);
}

async function grantsOf() {
  const raw = createDb(pg.url, 1);
  try {
    return await kernelDb(raw)
      .selectFrom("extension_revision_grants")
      .select(["plugin", "version", "source", "approved_by"])
      .orderBy("plugin")
      .execute();
  } finally {
    await raw.destroy();
  }
}

/** Grants configured archives' revisions as `capybara bootstrap approve` would. */
async function grantConfigured(entries: string[], only?: string) {
  const specs = entries.map((entry) => staticFixtures.get(entry) as string);
  const raw = createDb(pg.url, 1);
  try {
    for (const p of await ExtensionHost.inspect(specs)) {
      if (only === undefined || p.manifest.name === only) await grantDeclaredRevision(raw, p.facts);
    }
  } finally {
    await raw.destroy();
  }
}

async function _approvalsAudit() {
  const raw = createDb(pg.url, 1);
  try {
    return await kernelDb(raw)
      .selectFrom("audit_events")
      .select(["actor_account_id", "target", "detail"])
      .where("action", "=", "extension.permissions_approved")
      .orderBy("at")
      .execute();
  } finally {
    await raw.destroy();
  }
}

// 各用例按顺序依赖前一步的库状态
describe("capybara extensions review / approve: config-declared extensions", () => {
  it("review lists each one without a grant of its own, with its status and the bootstrap approval", async () => {
    const r = await run(["extensions", "review"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("fake-tools-ui 0.1.0: awaiting approval (missing_grant)");
    expect(r.stdout).toContain("fake-dep-provider 0.1.0: awaiting approval (missing_grant)");
    expect(r.stdout).toContain("capybara bootstrap approve --review-hash");
  }, 60_000);

  it("approve refuses a config-declared extension and names the bootstrap approval; an unknown one fails", async () => {
    const r = await runCli(["extensions", "approve", "fake-tools-ui", "--yes"], testEnv());
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("declared in the startup config");
    expect(r.stderr).toContain("capybara bootstrap approve --review-hash");
    expect(await grantsOf()).toEqual([]);
    const unknown = await run(["extensions", "approve", "nope", "--yes"]);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain("nope");
  }, 60_000);

  it("once granted (as capybara bootstrap approve grants it), review lists nothing", async () => {
    await grantConfigured([TOOLS_UI, COUNTER]);
    expect((await grantsOf()).map((g) => g.plugin)).toEqual(["fake-dep-provider", "fake-tools-ui"]);
    const review = await run(["extensions", "review"]);
    expect(review.code).toBe(0);
    expect(review.stdout).toMatch(/no extensions await/i);
  }, 60_000);

  it("checks recorded realms without loading extensions or connecting to Redis", async () => {
    // Prepare the schema separately so the check can run alone and never migrates.
    expect((await run(["extensions", "review"], "", [])).code).toBe(0);
    const check = () => run(["extensions", "check-realms"], "", []);
    const result = await check();
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([]);
    const raw = createDb(pg.url, 1);
    const db = kernelDb(raw);
    const identity = {
      plugin: "historical-client",
      version: "1.0.0",
      sha512: "a".repeat(128),
      generation: 1,
    };
    try {
      await db
        .insertInto("extension_revision_grants")
        .values({
          ...identity,
          keys: JSON.stringify(["permissions.client"]),
          purposes: "[]",
          purposes_digest: createHash("sha256").update("[]").digest("hex"),
          review_hash: "old",
          approval_scope: "all",
          source: "review",
          authority: "super_admin",
          publisher_evidence: "none",
          approved_by: null,
        })
        .execute();
      const report = await check();
      expect(report.code, report.stderr).toBe(2);
      expect(JSON.parse(report.stdout)).toEqual([{ ...identity, missing: ["browser"] }]);
    } finally {
      await db
        .deleteFrom("extension_revision_grants")
        .where("plugin", "=", identity.plugin)
        .execute();
      await raw.destroy();
    }
  });

  it("a granted extension blocked only by a provider without a grant names the provider", async () => {
    const plugins = [PERM_A, PERM_DEP];
    await grantConfigured(plugins, "perm-dep");
    expect((await grantsOf()).map((g) => g.plugin)).toContain("perm-dep");
    const review = await run(["extensions", "review"], "", plugins);
    expect(review.code, review.stderr).toBe(0);
    expect(review.stdout).toContain("perm-a 0.1.0: awaiting approval (missing_grant)");
    expect(review.stdout).toContain(
      "perm-dep 0.1.0: not loaded: requires counter@1 (provided only by perm-a), awaiting approval",
    );
  }, 60_000);
});

describe("parseInstallTarget", () => {
  it("npm:<名>[@<版本>]（含 scope）与本地文件", () => {
    expect(parseInstallTarget("npm:@acme/x@1.2.3")).toEqual({
      kind: "npm",
      package: "@acme/x",
      version: "1.2.3",
    });
    expect(parseInstallTarget("npm:@acme/x")).toEqual({ kind: "npm", package: "@acme/x" });
    expect(parseInstallTarget("npm:plain@latest")).toEqual({
      kind: "npm",
      package: "plain",
      version: "latest",
    });
    expect(parseInstallTarget("./a.tgz")).toEqual({ kind: "file", path: "./a.tgz" });
  });
});

/** Install records (C18, F-Q): the CLI writes PG (the package goes to extension_blobs) and publishes over Redis; a running kernel loads it without a restart. */
describe("capybara extensions install / enable / disable / uninstall（运行中的内核经 bus 收敛）", () => {
  let rd: TestContainer;
  let k: TestKernel;
  let work: string;
  let tgzPath: string;
  const waitFor = async (fn: () => boolean | Promise<boolean>, label: string, ms = 20_000) => {
    const deadline = Date.now() + ms;
    while (!(await fn())) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  const cli = (args: string[], stdin = "") => run(args, stdin, [], rd.url);

  beforeAll(async () => {
    rd = await startTestRedis();
    work = await mkdtemp(join(tmpdir(), "cli-plugins-"));
    tgzPath = join(work, "life-1.0.0.tgz");
    await writeFile(tgzPath, await lifePkg({ version: "1.0.0", silentWait: true }));
    const config = KernelConfigSchema.parse({
      db: { url: pg.url, poolMax: 3 },
      redis: { url: rd.url },
      masterKey: Buffer.alloc(32, 7).toString("base64"),
      marketplaces: { official: { enabled: false } },
      http: { port: 0 },
      roles: ["api", "worker"],
      extensions: [],
      extensionPermissions: { autoApprove: false },
      extensionHost: { dir: join(work, "plugins"), reconcileIntervalSeconds: 3600 },
      log: { level: "error" },
    });
    k = await startTestKernel(config);
  }, 120_000);
  afterAll(async () => {
    await k?.close();
    await rd?.stop();
    if (work) await rm(work, { recursive: true, force: true });
  });

  it("install（新装停用）→ review 列出 → approve → enable：内核收到消息后加载；disable / uninstall 同样收敛", async () => {
    // 先展示审阅（权限增减）再确认；回答 n → 不安装（只存了包）
    const declined = await cli(["extensions", "install", tgzPath], "n\n");
    expect(declined.code).toBe(1);
    expect(declined.stdout).toContain("+ permissions.tools:wait");
    expect(declined.stdout).toMatch(/Install life 1\.0\.0\? \[y\/N\]/);
    expect(declined.stdout).toContain("Not installed");
    const none = createDb(pg.url, 1);
    try {
      expect(
        await kernelDb(none).selectFrom("extension_installs").select("name").execute(),
      ).toEqual([]);
    } finally {
      await none.destroy();
    }
    const inst = await cli(["extensions", "install", tgzPath], "y\n");
    expect(inst.code, inst.stderr).toBe(0);
    expect(inst.stdout).toContain("+ permissions.tools:wait");
    expect(inst.stdout).toContain("Installed life 1.0.0");
    // --yes 跳过确认（脚本用）：同一个包再装一次不改什么
    const again = await cli(["extensions", "install", tgzPath, "--yes"]);
    expect(again.code, again.stderr).toBe(0);
    expect(again.stdout).not.toContain("[y/N]");
    expect(inst.stdout).toContain("capybara extensions approve life");
    expect(inst.stdout).toContain("capybara extensions enable life");
    const raw = createDb(pg.url, 1);
    try {
      const pkg = await kernelDb(raw)
        .selectFrom("extension_packages")
        .select(["blob_store", "source"])
        .where("name", "=", "life")
        .executeTakeFirstOrThrow();
      expect(pkg).toEqual({ blob_store: "pg", source: "file" });
      const audit = await kernelDb(raw)
        .selectFrom("audit_events")
        .select(["actor_account_id", "detail"])
        .where("action", "=", "extension.installed")
        .where("target", "=", "life")
        .executeTakeFirstOrThrow();
      expect(audit.actor_account_id).toBeNull();
      expect(audit.detail).toMatchObject({ name: "life", version: "1.0.0" });
    } finally {
      await raw.destroy();
    }

    // the revision's permission review as the operator approves it (plan task 1.4a): its hash
    // and the exact approve command
    const review = await cli(["extensions", "review"]);
    expect(review.code, review.stderr).toBe(0);
    expect(review.stdout).toContain("life 1.0.0 (sha512 ");
    expect(review.stdout).toMatch(
      /permissions\.tools:wait[\s\S]*Runs without asking\n[^\n]*wait \[sensitive\]: Start the fixture wait without asking\./,
    );
    expect(review.stdout).toContain("Lets the model run this tool without asking the person first");
    const reviewHash = /Review hash: (review:v1:[0-9a-f]{64})/.exec(review.stdout)?.[1];
    expect(reviewHash).toBeDefined();
    // --review-hash is required: without it the review and the exact command are printed
    const noHash = await cli(["extensions", "approve", "life", "--yes"]);
    expect(noHash.code).toBe(1);
    expect(noHash.stderr).toContain("--review-hash is required");
    expect(noHash.stderr).toContain(`--review-hash ${reviewHash}`);
    // a revision grant needs each full-access realm acknowledged with the review hash
    const unacknowledged = await cli([
      "extensions",
      "approve",
      "life",
      "--yes",
      "--review-hash",
      reviewHash as string,
    ]);
    expect(unacknowledged.code).toBe(1);
    expect(unacknowledged.stderr).toContain("full access acknowledged for server");
    expect((await grantsOf()).find((g) => g.plugin === "life")).toBeUndefined();

    const enable = await cli(["extensions", "enable", "life"]);
    expect(enable.code, enable.stderr).toBe(0);
    expect(enable.stdout).toContain("capybara extensions approve life");
    // a review that cannot be read (the package digest not recorded yet): nothing recorded
    const digestDb = createDb(pg.url, 1);
    try {
      const { sha512 } = await kernelDb(digestDb)
        .selectFrom("extension_packages")
        .select("sha512")
        .where("name", "=", "life")
        .executeTakeFirstOrThrow();
      await kernelDb(digestDb)
        .updateTable("extension_packages")
        .set({ sha512: null })
        .where("name", "=", "life")
        .execute();
      const noReview = await cli([
        "extensions",
        "approve",
        "life",
        "--yes",
        "--review-hash",
        reviewHash as string,
        "--acknowledge-full-access",
        "server",
      ]);
      expect(noReview.code).toBe(1);
      expect(noReview.stderr).toContain("cannot review life 1.0.0");
      await kernelDb(digestDb)
        .updateTable("extension_packages")
        .set({ sha512 })
        .where("name", "=", "life")
        .execute();
    } finally {
      await digestDb.destroy();
    }
    const approve = await cli([
      "extensions",
      "approve",
      "life",
      "--yes",
      "--review-hash",
      reviewHash as string,
      "--acknowledge-full-access",
      "server",
    ]);
    expect(approve.code, approve.stderr).toBe(0);
    expect(approve.stdout).toContain("revision grant: granted");
    expect((await grantsOf()).find((g) => g.plugin === "life")).toMatchObject({
      version: "1.0.0",
      source: "operator_cli",
      approved_by: null,
    });
    expect(approve.stdout).toMatch(/Running replicas load it without a restart/);
    await waitFor(
      () => k.app.get(ExtensionHost).current("life")?.version === "1.0.0",
      "kernel loaded life",
    );

    const list = await cli(["extensions", "list"]);
    expect(list.code, list.stderr).toBe(0);
    expect(list.stdout.split("\n")).toContainEqual(
      expect.stringMatching(/^life\t1\.0\.0\tinstall\tenabled\t(enabled|converging)$/),
    );

    const early = await cli(["extensions", "uninstall", "life"]);
    expect(early.code).toBe(1);
    expect(early.stderr).toMatch(/disable it before uninstalling/);

    const disable = await cli(["extensions", "disable", "life"]);
    expect(disable.code, disable.stderr).toBe(0);
    await waitFor(
      () => k.app.get(ExtensionHost).current("life") === undefined,
      "kernel unloaded life",
    );
    const uninstall = await cli(["extensions", "uninstall", "life"]);
    expect(uninstall.code, uninstall.stderr).toBe(0);
    expect(uninstall.stdout).toMatch(/data .* is kept/);
    const after = await cli(["extensions", "list"]);
    expect(after.stdout).not.toMatch(/^life\t/m);
  }, 180_000);

  it("installs an upgrade that needs a new review; the serving revision keeps serving until it is granted (#1504)", async () => {
    const name = "iso-gate";
    const v1Path = join(work, "iso-gate-1.0.0.tgz");
    const v2Path = join(work, "iso-gate-2.0.0.tgz");
    await writeFile(v1Path, await lifePkg({ name, version: "1.0.0" }));
    // v2 adds a policy hook: server full access its review must acknowledge
    await writeFile(v2Path, await lifePkg({ name, version: "2.0.0", policy: true }));
    const approve = async (version: string) => {
      const review = await cli(["extensions", "review"]);
      expect(review.code, review.stderr).toBe(0);
      const block = review.stdout.slice(review.stdout.indexOf(`${name} ${version} (sha512 `));
      const reviewHash = /Review hash: (review:v1:[0-9a-f]{64})/.exec(block)?.[1];
      expect(reviewHash, review.stdout).toBeDefined();
      // the review asks for server full access (in the kernel process on this host)
      expect(block).toMatch(/server/);
      const approved = await cli([
        "extensions",
        "approve",
        name,
        "--yes",
        "--review-hash",
        reviewHash as string,
        "--acknowledge-full-access",
        "server",
      ]);
      expect(approved.code, approved.stderr).toBe(0);
    };
    const statusOf = async (version: string) => {
      const raw = createDb(pg.url, 1);
      try {
        return await kernelDb(raw)
          .selectFrom("extension_replica_status")
          .select(["state", "reason"])
          .where("plugin", "=", name)
          .where("version", "=", version)
          .executeTakeFirst();
      } finally {
        await raw.destroy();
      }
    };
    try {
      expect((await cli(["extensions", "install", v1Path, "--yes"])).code).toBe(0);
      await approve("1.0.0");
      expect((await cli(["extensions", "enable", name])).code).toBe(0);
      await waitFor(
        () => k.app.get(ExtensionHost).current(name)?.version === "1.0.0",
        "kernel loaded iso-gate 1.0.0",
      );

      // the upgrade installs: no grant yet, nothing to refuse it for
      const installed = await cli(["extensions", "install", v2Path, "--yes"]);
      expect(installed.code, installed.stderr).toBe(0);
      // the kernel keeps serving v1 while v2 waits for its review (never failed, never unloaded)
      await waitFor(
        async () => (await statusOf("2.0.0"))?.reason === "approval",
        "iso-gate 2.0.0 pending approval",
      );
      expect(k.app.get(ExtensionHost).current(name)?.version).toBe("1.0.0");
      expect(await statusOf("2.0.0")).toEqual({ state: "pending", reason: "approval" });

      // approved with its server full access acknowledged: it runs in the kernel process
      await approve("2.0.0");
      await waitFor(
        () => k.app.get(ExtensionHost).current(name)?.version === "2.0.0",
        "kernel loaded iso-gate 2.0.0",
      );
      // The placement record is committed when the convergence that loaded 2.0.0 has finished
      // (after the provider cascade), later than the instance swap waited for above.
      const placement = () =>
        k.app
          .get(ExtensionHost)
          .replicaPlacements()
          .find((e) => e.plugin === name);
      await waitFor(
        () => placement()?.placement === "in_process",
        "iso-gate 2.0.0 recorded in the kernel process",
      );
      expect(placement()).toMatchObject({ version: "2.0.0", placement: "in_process" });
    } finally {
      await cli(["extensions", "disable", name]);
      await waitFor(
        () => k.app.get(ExtensionHost).current(name) === undefined,
        "kernel unloaded iso-gate",
      );
      await cli(["extensions", "uninstall", name]);
    }
  }, 120_000);

  it("refuses a revision without permission purposes even with full-access acknowledgement", async () => {
    const name = "life-without-purposes";
    const path = join(work, `${name}.tgz`);
    await writeFile(path, await lifePkg({ name, version: "1.0.0", purposes: false }));
    const installed = await cli(["extensions", "install", path, "--yes"]);
    expect(installed.code, installed.stderr).toBe(0);
    try {
      const review = await cli(["extensions", "review"]);
      expect(review.code, review.stderr).toBe(0);
      const hash = /Review hash: (review:v1:[0-9a-f]{64})/.exec(review.stdout)?.[1];
      if (!hash) throw new Error(`Missing review hash: ${review.stdout}`);
      const approved = await cli([
        "extensions",
        "approve",
        name,
        "--yes",
        "--review-hash",
        hash,
        "--acknowledge-full-access",
        "server",
      ]);
      expect(approved.code).toBe(1);
      expect(approved.stderr).toContain("this review cannot be approved: missing purposes:");
      expect(approved.stderr).toContain("permissions.tools:wait");
      expect((await grantsOf()).find((grant) => grant.plugin === name)).toBeUndefined();
    } finally {
      const removed = await cli(["extensions", "uninstall", name]);
      expect(removed.code, removed.stderr).toBe(0);
    }
  });

  it("包存在 CLI 读不到的对象存储里（网页安装）：disable 已生效 → 退出码 0，附说明", async () => {
    const raw = createDb(pg.url, 1);
    const sha = "e".repeat(64);
    try {
      const db = kernelDb(raw);
      await db
        .insertInto("extension_packages")
        .values({
          sha256: sha,
          name: "webpkg",
          package_name: "@test/plugin-webpkg",
          version: "1.0.0",
          size: 1,
          section: JSON.stringify({ kind: "plugin" }),
          blob_store: "object",
          source: "file",
          source_ref: "upload",
        })
        .execute();
      await db
        .insertInto("extension_installs")
        .values({
          name: "webpkg",
          sha256: sha,
          version: "1.0.0",
          source: "file",
          desired_state: "enabled",
        })
        .execute();
      const r = await cli(["extensions", "disable", "webpkg"]);
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toContain("Disabled webpkg 1.0.0");
      expect(r.stdout).toMatch(/status unknown: the package is kept in object storage/);
      const row = await db
        .selectFrom("extension_installs")
        .select("desired_state")
        .where("name", "=", "webpkg")
        .executeTakeFirstOrThrow();
      expect(row.desired_state).toBe("disabled");
      await db.deleteFrom("extension_installs").where("name", "=", "webpkg").execute();
    } finally {
      await raw.destroy();
    }
  }, 60_000);

  it("a stored old-format package: list shows it as unknown with the reason", async () => {
    const raw = createDb(pg.url, 1);
    const bytes = Buffer.from(await legacyTgz({ name: "oldpkg" }));
    const sha = createHash("sha256").update(bytes).digest("hex");
    try {
      const db = kernelDb(raw);
      await db
        .insertInto("extension_packages")
        .values({
          sha256: sha,
          name: "oldpkg",
          package_name: "@test/plugin-oldpkg",
          version: "1.0.0",
          size: bytes.length,
          section: JSON.stringify({ kind: "plugin" }),
          blob_store: "pg",
          source: "file",
          source_ref: "upload",
        })
        .execute();
      await db.insertInto("extension_blobs").values({ sha256: sha, bytes }).execute();
      await db
        .insertInto("extension_installs")
        .values({
          name: "oldpkg",
          sha256: sha,
          version: "1.0.0",
          source: "file",
          desired_state: "enabled",
        })
        .execute();
      const r = await cli(["extensions", "list"]);
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout.split("\n")).toContainEqual(
        expect.stringMatching(
          /^oldpkg\t1\.0\.0\tinstall\tenabled\tunknown \(.*plugin\.json not found in the package.*\)$/,
        ),
      );
      expect(r.stdout).not.toContain("    at ");
      await db.deleteFrom("extension_installs").where("name", "=", "oldpkg").execute();
      await db.deleteFrom("extension_packages").where("sha256", "=", sha).execute();
    } finally {
      await raw.destroy();
    }
  }, 60_000);
});

describe("capybara extensions review: deployment configuration (C10)", () => {
  it("reports the missing field of a granted revision until its configuration is saved", async () => {
    await grantConfigured([BAD_CONFIG]);
    const r = await run(["extensions", "review"], "", [BAD_CONFIG]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("badconfig 0.1.0: not loaded until its deployment config is fixed:");
    expect(r.stdout).toContain("  ! port: expected number");
    expect(r.stdout).toMatch(/admin console/);

    const raw = createDb(pg.url, 1);
    try {
      await kernelDb(raw)
        .insertInto("extension_deployment_configs")
        .values({ plugin: "badconfig", config: JSON.stringify({ port: 8080 }) })
        .execute();
    } finally {
      await raw.destroy();
    }
    const after = await run(["extensions", "review"], "", [BAD_CONFIG]);
    expect(after.code, after.stderr).toBe(0);
    expect(after.stdout).not.toContain("badconfig");
  }, 60_000);
});
