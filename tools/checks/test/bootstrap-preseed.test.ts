import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BOOTSTRAP_REVIEW_CONTRACT,
  bootstrapManifestSha256,
  bootstrapPinInputs,
  freshBootstrapReview,
  REVIEW_CONTRACT_VERSION,
  readBootstrapManifest,
} from "@capybara-hq/kernel";
import {
  ISOLATED_DEVICE_TRANSPORTS_SINCE,
  ISOLATED_SINCE,
  ISOLATED_SURFACE_SINCE,
  PERMISSION_CATALOG_VERSION,
} from "@capybara-hq/plugin-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { pluginTgz } from "../../../packages/kernel/test/helpers/plugin-packages.js";
import { checkBootstrapPreseed, checkBootstrapPreseedHashes } from "../src/bootstrap-preseed.js";

/** Rule `bootstrap-preseed` (plan task 1.3f): the quickstart's preseed was computed for this tree. */

const repo = join(import.meta.dirname, "../../..");
const a = `bootstrap:v1:${"a".repeat(64)}`;
const b = `bootstrap:v1:${"b".repeat(64)}`;
const roots: string[] = [];
afterEach(async () => {
  while (roots.length > 0) await rm(roots.pop() as string, { recursive: true, force: true });
});

async function fixture(
  over: { preseed?: Record<string, unknown>; composeLine?: string | null; manifest?: string } = {},
): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "bootstrap-preseed-"));
  roots.push(root);
  await mkdir(join(root, "docker"), { recursive: true });
  await mkdir(join(root, "packages/kernel"), { recursive: true });
  const manifestText =
    over.manifest ?? (await readFile(join(repo, "packages/kernel/bootstrap.json"), "utf8"));
  await writeFile(join(root, "packages/kernel/bootstrap.json"), manifestText);
  const manifest = await readBootstrapManifest(join(root, "packages/kernel/bootstrap.json"));
  await writeFile(
    join(root, "docker/bootstrap-preseed.json"),
    JSON.stringify({
      manifestSha256: bootstrapManifestSha256(manifest),
      batchContract: BOOTSTRAP_REVIEW_CONTRACT,
      reviewContract: REVIEW_CONTRACT_VERSION,
      catalog: PERMISSION_CATALOG_VERSION,
      isolatedSince: ISOLATED_SINCE,
      isolatedSurfaceSince: ISOLATED_SURFACE_SINCE,
      isolatedDeviceTransportsSince: ISOLATED_DEVICE_TRANSPORTS_SINCE,
      reviews: {
        not_configured: a,
        available: b,
        personal_storage: `bootstrap:v1:${"c".repeat(64)}`,
      },
      ...over.preseed,
    }),
  );
  const line =
    over.composeLine === undefined
      ? `  CAPYBARA_BOOTSTRAP__APPROVED_REVIEWS: '\${CAPYBARA_BOOTSTRAP_APPROVED_REVIEWS:-["${a}","${b}"]}'`
      : over.composeLine;
  await writeFile(
    join(root, "docker/compose.yaml"),
    ["x-kernel-env: &kernel-env", "  CAPYBARA_REDIS__URL: redis://valkey:6379", line ?? ""].join(
      "\n",
    ),
  );
  return root;
}

const rules = async (root: string) =>
  (await checkBootstrapPreseed(root)).map((f) => [f.file.slice(root.length + 1), f.message]);

describe("bootstrap-preseed", () => {
  it("passes for the repository itself", async () => {
    expect(await checkBootstrapPreseed(repo)).toEqual([]);
  });

  it("requires a distinct review for the required personal store", async () => {
    for (const personal_storage of [undefined, "old", a, b]) {
      expect(
        await rules(
          await fixture({
            preseed: { reviews: { not_configured: a, available: b, personal_storage } },
          }),
        ),
      ).toEqual([["docker/bootstrap-preseed.json", expect.stringMatching(/personal_storage/)]]);
    }
  });
  it("passes for a consistent fixture", async () => {
    expect(await rules(await fixture())).toEqual([]);
  });

  it("fails when the pins changed since the preseed was computed", async () => {
    const root = await fixture();
    const manifest = JSON.parse(
      await readFile(join(root, "packages/kernel/bootstrap.json"), "utf8"),
    );
    manifest.plugins[0].version = `${manifest.plugins[0].version}-bumped`;
    await writeFile(join(root, "packages/kernel/bootstrap.json"), JSON.stringify(manifest));
    expect(await rules(root)).toEqual([
      [
        "docker/bootstrap-preseed.json",
        expect.stringMatching(/computed for another .*release:bootstrap-preseed --write/),
      ],
    ]);
  });

  it("fails when the kernel's review contract or catalog changed", async () => {
    expect(await rules(await fixture({ preseed: { catalog: -1 } }))).toEqual([
      ["docker/bootstrap-preseed.json", expect.stringMatching(/computed with catalog -1/)],
    ]);
  });

  it("fails when the catalog marks other points isolatable at the same catalog version", async () => {
    // a mark changes the review of a pin that provides the point (it no longer forces full
    // access) without a catalog bump: the offline half must see it
    expect(await rules(await fixture({ preseed: { isolatedSurfaceSince: {} } }))).toEqual([
      ["docker/bootstrap-preseed.json", expect.stringMatching(/isolatedSurfaceSince/)],
    ]);
    expect(await rules(await fixture({ preseed: { isolatedDeviceTransportsSince: {} } }))).toEqual([
      ["docker/bootstrap-preseed.json", expect.stringMatching(/isolatedDeviceTransportsSince/)],
    ]);
    const { "trigger-source@1": _, ...fewer } = { ...ISOLATED_SINCE };
    expect(
      await rules(await fixture({ preseed: { isolatedSince: { ...ISOLATED_SINCE, "x@1": 1 } } })),
    ).toEqual([
      ["docker/bootstrap-preseed.json", expect.stringMatching(/computed with isolatedSince /)],
    ]);
    expect(await rules(await fixture({ preseed: { isolatedSince: fewer } }))).toEqual([
      ["docker/bootstrap-preseed.json", expect.stringMatching(/computed with isolatedSince /)],
    ]);
    expect(await rules(await fixture({ preseed: { isolatedSince: undefined } }))).toEqual([
      ["docker/bootstrap-preseed.json", expect.stringMatching(/computed with isolatedSince /)],
    ]);
  });

  it("fails when compose.yaml carries other hashes or none", async () => {
    const other = `  CAPYBARA_BOOTSTRAP__APPROVED_REVIEWS: '\${CAPYBARA_BOOTSTRAP_APPROVED_REVIEWS:-["${b}","${a}"]}'`;
    expect(await rules(await fixture({ composeLine: other }))).toEqual([
      [
        "docker/compose.yaml",
        expect.stringMatching(/is not the one docker\/bootstrap-preseed.json records/),
      ],
    ]);
    expect(await rules(await fixture({ composeLine: null }))).toEqual([
      ["docker/compose.yaml", expect.stringMatching(/has no CAPYBARA_BOOTSTRAP__APPROVED_REVIEWS/)],
    ]);
  });

  it("fails when a hash is missing or malformed", async () => {
    expect(
      await rules(await fixture({ preseed: { reviews: { not_configured: a, available: "x" } } })),
    ).toEqual([
      ["docker/bootstrap-preseed.json", expect.stringMatching(/needs a bootstrap:v1 hash/)],
    ]);
  });
});

describe("bootstrap-preseed, network half", () => {
  async function pinnedRoot() {
    const bytes = await pluginTgz({
      manifest: { name: "net-alpha", version: "1.0.0" },
      extension: {},
    });
    const manifest = {
      schemaVersion: 1,
      marketplace: { url: "https://github.com/capybara-hq/plugins.git", commit: "0".repeat(40) },
      plugins: [
        {
          name: "net-alpha",
          version: "1.0.0",
          source: "npm",
          npm: "@test/plugin-net-alpha",
          integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
          required: true,
        },
      ],
    };
    const archives = new Map([["net-alpha", bytes]]);
    const parsed = JSON.parse(JSON.stringify(manifest));
    const inputs = await bootstrapPinInputs(parsed, archives, 1 << 26);
    const hashes = {
      not_configured: freshBootstrapReview(inputs, "not_configured").hash,
      available: freshBootstrapReview(inputs, "available").hash,
    };
    return { manifest: JSON.stringify(manifest), archives, hashes };
  }

  it("passes when the recorded hashes are those of the pinned archives", async () => {
    const { manifest, archives, hashes } = await pinnedRoot();
    const root = await fixture({ manifest, preseed: { reviews: hashes } });
    expect(await checkBootstrapPreseedHashes(root, archives, 1 << 26)).toEqual([]);
  });

  it("fails when a recorded hash is not the archives' (the review changed without a bump)", async () => {
    const { manifest, archives, hashes } = await pinnedRoot();
    const root = await fixture({ manifest, preseed: { reviews: { ...hashes, available: a } } });
    const findings = await checkBootstrapPreseedHashes(root, archives, 1 << 26);
    expect(findings.map((f) => [f.rule, f.message])).toEqual([
      [
        "bootstrap-preseed",
        expect.stringMatching(/the available hash of these pins is bootstrap:v1:/),
      ],
    ]);
  });

  it("fails when a pin's archive is missing", async () => {
    const { manifest, hashes } = await pinnedRoot();
    const root = await fixture({ manifest, preseed: { reviews: hashes } });
    const findings = await checkBootstrapPreseedHashes(root, new Map(), 1 << 26);
    expect(findings).toHaveLength(2);
    expect(findings[0]?.message).toMatch(/cannot recompute the not_configured hash: net-alpha/);
  });
});
