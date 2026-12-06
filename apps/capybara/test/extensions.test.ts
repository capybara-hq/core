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

async function snapshots() {
  const raw = createDb(pg.url, 1);
  try {
    return await kernelDb(raw)
      .selectFrom("extension_permission_snapshots")
      .select(["plugin", "version", "source", "approved_by"])
      .orderBy("plugin")
      .execute();
  } finally {
    await raw.destroy();
  }
}

async function approvalsAudit() {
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
describe("capybara extensions review / approve", () => {
  it("review：列出待批准插件与新增项（无快照全部为新增）", async () => {
    const r = await run(["extensions", "review"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("fake-tools-ui 0.1.0");
    expect(r.stdout).toContain("+ permissions.tools:write");
    expect(r.stdout).toContain("+ table:items");
    expect(r.stdout).toContain("fake-dep-provider 0.1.0");
    expect(r.stdout).toContain("capybara extensions approve");
  }, 60_000);

  it("approve 交互确认回答 n → 退出码 1，不写快照", async () => {
    const r = await run(["extensions", "approve", "fake-tools-ui"], "n\n");
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("+ permissions.tools:write");
    expect(r.stdout).toMatch(/\[y\/N\]/);
    expect(await snapshots()).toEqual([]);
  }, 60_000);

  it("approve 交互确认回答 y → 写快照（source cli）与审计（无 actor），提示重启", async () => {
    // The real process (`pnpm capybara`: argument parsing, the cli.ts dispatch, a piped stdin);
    // the other cases run the same commands in process
    const r = await runCli(["extensions", "approve", "fake-tools-ui"], testEnv(), "y\n");
    expect(r.code, r.stderr).toBe(0);
    // Redis 不可达：只告警，运行中的副本等下一个周期 reconcile（不需要重启）
    expect(r.stdout).toMatch(/next periodic reconcile/i);
    expect(r.stdout).not.toMatch(/restart/i);
    expect(await snapshots()).toEqual([
      { plugin: "fake-tools-ui", version: "0.1.0", source: "cli", approved_by: null },
    ]);
    const audits = await approvalsAudit();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actor_account_id: null, target: "fake-tools-ui" });
    expect(audits[0]?.detail).toMatchObject({
      plugin: "fake-tools-ui",
      version: "0.1.0",
      source: "cli",
      added: expect.arrayContaining(["permissions.tools:write"]),
      removed: [],
    });
  }, 60_000);

  it("approve --yes 跳过确认；之后 review 无待批准", async () => {
    const r = await run(["extensions", "approve", "fake-dep-provider", "--yes"]);
    expect(r.code, r.stderr).toBe(0);
    expect((await snapshots()).map((s) => s.plugin)).toEqual([
      "fake-dep-provider",
      "fake-tools-ui",
    ]);
    const review = await run(["extensions", "review"]);
    expect(review.code).toBe(0);
    expect(review.stdout).toMatch(/no extensions await/i);
  }, 60_000);

  it("已批准且无新增 → 提示无需批准，退出码 0；未配置的插件 → 退出码 1", async () => {
    const again = await run(["extensions", "approve", "fake-tools-ui", "--yes"]);
    expect(again.code).toBe(0);
    expect(again.stdout).toMatch(/no new permissions/i);
    expect(await approvalsAudit()).toHaveLength(2);
    const unknown = await run(["extensions", "approve", "nope", "--yes"]);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain("nope");
  }, 60_000);

  it("自身已批准、只被待批准的依赖阻塞 → 点名阻塞的提供方，退出码 1", async () => {
    const plugins = [PERM_A, PERM_DEP];
    const first = await run(["extensions", "approve", "perm-dep", "--yes"], "", plugins);
    expect(first.code, first.stderr).toBe(0);
    const review = await run(["extensions", "review"], "", plugins);
    expect(review.stdout).toContain("perm-dep 0.1.0: not loaded: requires counter@1");
    const again = await run(["extensions", "approve", "perm-dep", "--yes"], "", plugins);
    expect(again.code).toBe(1);
    expect(again.stderr).toContain("counter@1 (provided only by perm-a)");
    expect(again.stdout).not.toMatch(/no new permissions/i);
  }, 60_000);

  it("敏感项标 (sensitive)：review 与 approve 列表；只多出 view 不需要批准", async () => {
    // a new extension (no snapshot): everything is added; tools, embeds and public routes are
    // flagged sensitive, views are not
    const review = await run(["extensions", "review"], "", [UI_A_EMBED]);
    expect(review.code, review.stderr).toBe(0);
    const lines = review.stdout.split("\n");
    expect(lines).toContain("  + ui.embed:board  (sensitive)");
    expect(lines).toContain("  + ui.view:tasks");
    expect(lines).toContain("  + permissions.http.public:GET /ui/board  (sensitive)");
    const listing = await run(["extensions", "approve", "ui-a"], "n\n", [UI_A_EMBED]);
    expect(listing.code).toBe(1);
    expect(listing.stdout.split("\n")).toContain("  + ui.embed:board  (sensitive)");
    expect(listing.stdout.split("\n")).toContain("  + ui.view:tasks");

    // 批准 0.1.0 后升级到只多出 view 的 0.2.0：无需批准
    const base = await run(["extensions", "approve", "ui-a", "--yes"], "", [UI_A]);
    expect(base.code, base.stderr).toBe(0);
    const viewOnly = await run(["extensions", "review"], "", [UI_A_VIEW]);
    expect(viewOnly.stdout).toMatch(/no extensions await/i);
    const approveView = await run(["extensions", "approve", "ui-a", "--yes"], "", [UI_A_VIEW]);
    expect(approveView.code).toBe(0);
    expect(approveView.stdout).toMatch(/no new permissions/i);
  }, 120_000);

  it("provides device-provider@1 / object-store@1 are marked (sensitive); a config-declared object store awaits approval like any other", async () => {
    const plugins = [SANDBOX_FAKE, OBJECT_STORE];
    const review = await run(["extensions", "review"], "", plugins);
    expect(review.code, review.stderr).toBe(0);
    const lines = review.stdout.split("\n");
    expect(lines).toContain("  + provides:device-provider@1  (sensitive)");
    expect(lines).toContain("  + provides:object-store@1  (sensitive)");
    expect(review.stdout).toContain("device-fake 0.1.0");
    expect(review.stdout).toContain("fake-object-store 0.1.0");
    const approve = await run(["extensions", "approve", "fake-object-store", "--yes"], "", plugins);
    expect(approve.code, approve.stderr).toBe(0);
    expect((await snapshots()).find((s) => s.plugin === "fake-object-store")).toMatchObject({
      source: "cli",
    });
  }, 120_000);

  it("raw egress is listed as sensitive with its purpose and approved like any permission", async () => {
    const line =
      "  + permissions.fullaccess.rawegress  (sensitive): Talks to the Docker Engine over node:http";
    const review = await run(["extensions", "review"], "", [RAW_EGRESS]);
    expect(review.code, review.stderr).toBe(0);
    expect(review.stdout.split("\n")).toContain(line);
    const listing = await run(["extensions", "approve", "raw-egress"], "n\n", [RAW_EGRESS]);
    expect(listing.code).toBe(1);
    expect(listing.stdout.split("\n")).toContain(line);
    const approve = await run(["extensions", "approve", "raw-egress", "--yes"], "", [RAW_EGRESS]);
    expect(approve.code, approve.stderr).toBe(0);
    expect((await snapshots()).find((s) => s.plugin === "raw-egress")).toMatchObject({
      source: "cli",
    });
    const after = await run(["extensions", "review"], "", [RAW_EGRESS]);
    expect(after.stdout).toMatch(/no extensions await/i);
  }, 120_000);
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
    // no generated purposes: this test shows how the CLI reviews a revision without them
    await writeFile(tgzPath, await lifePkg({ version: "1.0.0", purposes: false }));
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
    // and the exact approve command; this fixture declares no purposes, so no revision grant can
    // be recorded and approving writes the legacy approval only (shadow mode until 1.5a)
    const review = await cli(["extensions", "review"]);
    expect(review.code, review.stderr).toBe(0);
    expect(review.stdout).toContain("life 1.0.0 (sha512 ");
    expect(review.stdout).toContain("? permissions.tools:wait (no purpose)");
    expect(review.stdout).toContain("No revision grant can be recorded");
    const reviewHash = /Review hash: (review:v1:[0-9a-f]{64})/.exec(review.stdout)?.[1];
    expect(reviewHash).toBeDefined();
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
    const ackWithoutHash = await cli([
      "extensions",
      "approve",
      "life",
      "--yes",
      "--acknowledge-full-access",
      "server",
    ]);
    expect(ackWithoutHash.code).toBe(1);
    expect(ackWithoutHash.stderr).toContain("--acknowledge-full-access needs --review-hash");

    const enable = await cli(["extensions", "enable", "life"]);
    expect(enable.code, enable.stderr).toBe(0);
    expect(enable.stdout).toContain("capybara extensions approve life");
    // the legacy approval works as before (shadow mode): no hash, no revision grant
    const approve = await cli(["extensions", "approve", "life", "--yes"]);
    expect(approve.code, approve.stderr).toBe(0);
    expect(approve.stdout).toContain("no revision grant recorded; to record one:");
    expect(approve.stdout).toContain(`--review-hash ${reviewHash}`);
    // a review that cannot be read (the package digest not recorded yet): no revision grant
    const digestDb = createDb(pg.url, 1);
    try {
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
      expect(noReview.stderr).toContain("cannot record a revision grant");
    } finally {
      await digestDb.destroy();
    }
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

describe("capybara extensions review：部署配置问题（C10）", () => {
  it("缺必填字段时列出路径与说明（不含值）；PG 里补上后不再列出", async () => {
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
    expect(after.stdout).not.toContain("badconfig 0.1.0: not loaded");
  }, 60_000);
});
