import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createDb, KERNEL_MIGRATIONS_DIR, kernelDb, migrate } from "@capybara-hq/kernel";
import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  bootstrapFixture,
  pluginTgz,
} from "../../../packages/kernel/test/helpers/plugin-packages.js";
import { cleanEnv, runCliInProcess } from "./support/cli.js";

/**
 * `capybara bootstrap review | approve` (plan task 1.3c): output and exit codes. Offline: the pins
 * come from the bootstrap directory, and the npm registry is unreachable.
 */

let pg: TestContainer;
let rd: TestContainer;
let fx: Awaited<ReturnType<typeof bootstrapFixture>>;
let manifestFile: string;

beforeAll(async () => {
  [pg, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  await migrate(pg.url, { schema: "capybara", dir: KERNEL_MIGRATIONS_DIR });
  fx = await bootstrapFixture([
    {
      bytes: await pluginTgz({ manifest: { name: "cli-alpha", version: "1.0.0" }, extension: {} }),
      required: true,
    },
    {
      bytes: await pluginTgz({ manifest: { name: "cli-beta", version: "1.0.0" }, extension: {} }),
      required: false,
    },
  ]);
  manifestFile = join(fx.dir, "bootstrap.json");
  await writeFile(manifestFile, JSON.stringify(fx.manifest));
}, 180_000);
afterAll(async () => {
  await fx?.cleanup();
  await Promise.all([pg?.stop(), rd?.stop()]);
});

const env = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  ...cleanEnv(),
  CAPYBARA_DB__URL: pg.url,
  CAPYBARA_REDIS__URL: rd.url,
  CAPYBARA_MASTER_KEY: Buffer.alloc(32, 7).toString("base64"),
  CAPYBARA_PACKAGES__NPM_REGISTRY: "http://127.0.0.1:9",
  CAPYBARA_EXTENSIONS: "[]",
  ...extra,
});
const paths = () => ["--dir", fx.dir, "--manifest", manifestFile];
const grants = async () => {
  const raw = createDb(pg.url, 1);
  try {
    return await kernelDb(raw)
      .selectFrom("extension_revision_grants")
      .select(["plugin", "source"])
      .orderBy("plugin")
      .execute();
  } finally {
    await raw.destroy();
  }
};

// The cases build on each other's database state, in order
describe("capybara bootstrap review | approve", () => {
  let hash: string;

  it("review prints each revision, the shadow start gate, the hash and the command", async () => {
    const r = await runCliInProcess(["bootstrap", "review", ...paths()], env());
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(
      /cli-alpha 1\.0\.0 \(required; sha512 [0-9a-f]{16}\): awaiting approval/,
    );
    expect(r.stdout).toMatch(/cli-beta 1\.0\.0 \(optional, scope optional; .*awaiting approval/);
    expect(r.stdout).toMatch(/FULL ACCESS server .*Forced by: host\.no-isolation/);
    expect(r.stdout).toContain(
      "Start gate: missing required approval for cli-alpha@1.0.0; the kernel does not serve until it is approved",
    );
    hash = /Batch hash: (bootstrap:v1:[0-9a-f]{64})/.exec(r.stdout)?.[1] as string;
    expect(hash).toBeDefined();
    expect(r.stdout).toContain(`Approve with: capybara bootstrap approve --review-hash ${hash}`);
  });

  it("--print-review prints only the hash and the preseed entry", async () => {
    const r = await runCliInProcess(["bootstrap", "review", "--print-review", ...paths()], env());
    expect(r.code).toBe(0);
    expect(r.stdout.split("\n")[0]).toBe(hash);
    expect(r.stdout).toContain(`  approvedReviews:\n    - ${hash}`);
    expect(r.stdout).toContain(`CAPYBARA_BOOTSTRAP__APPROVED_REVIEWS='["${hash}"]'`);
  });

  it("--print-review exits 1 when an archive cannot be read", async () => {
    const r = await runCliInProcess(
      [
        "bootstrap",
        "review",
        "--print-review",
        "--dir",
        join(fx.dir, "missing"),
        "--manifest",
        manifestFile,
      ],
      env(),
    );
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("some archives could not be read");
  });

  it("approve without a hash or a preseed exits 1 and names the review command", async () => {
    const r = await runCliInProcess(["bootstrap", "approve", ...paths()], env());
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("no --review-hash and no bootstrap.approvedReviews preseed");
  });

  it("approve with a stale preseed exits 1 naming the current hash", async () => {
    const stale = `bootstrap:v1:${"e".repeat(64)}`;
    const r = await runCliInProcess(
      ["bootstrap", "approve", ...paths()],
      env({ CAPYBARA_BOOTSTRAP__APPROVED_REVIEWS: JSON.stringify([stale]) }),
    );
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`matches the review (${hash}); the preseed is stale`);
    expect(await grants()).toEqual([]);
  });

  it("approve with a stale hash exits 1 and grants nothing", async () => {
    const r = await runCliInProcess(
      ["bootstrap", "approve", "--review-hash", `bootstrap:v1:${"0".repeat(64)}`, ...paths()],
      env(),
    );
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/is stale: the bootstrap review is now bootstrap:v1:/);
    expect(await grants()).toEqual([]);
  });

  it("approve with the matching preseed grants the batch as operator (config)", async () => {
    const r = await runCliInProcess(
      ["bootstrap", "approve", ...paths()],
      env({ CAPYBARA_BOOTSTRAP__APPROVED_REVIEWS: JSON.stringify([hash]) }),
    );
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("cli-alpha 1.0.0: approved (grant generation 1)");
    expect(r.stdout).toContain(`Approved the bootstrap batch ${hash} (operator config).`);
    expect(await grants()).toEqual([
      { plugin: "cli-alpha", source: "operator_config" },
      { plugin: "cli-beta", source: "operator_config" },
    ]);
  });

  it("approve --review-hash again grants nothing new and exits 0", async () => {
    const r = await runCliInProcess(
      ["bootstrap", "approve", "--review-hash", hash, ...paths()],
      env(),
    );
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`Nothing left to approve in the bootstrap batch ${hash}.`);
    const review = await runCliInProcess(["bootstrap", "review", ...paths()], env());
    expect(review.stdout).toContain("cli-alpha 1.0.0 (required");
    expect(review.stdout).toContain("approved (a live grant of its own)");
    expect(review.stdout).toContain("Start gate: every required revision has a grant.");
  });
});
