import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { autoApproveRefusal, isOfficialImage } from "../../src/config/auto-approve.js";
import { resolveConfig } from "../../src/config/load.js";
import { KernelConfigSchema } from "../../src/config/schema.js";

/** `extensionPermissions.autoApprove` outside production only (plan task 1.3c). */

const base = {
  db: { url: "postgres://u:p@localhost/db" },
  redis: { url: "redis://localhost:6379" },
  masterKey: Buffer.alloc(32, 7).toString("base64"),
};

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

describe("autoApprove refusal", () => {
  it("is refused in an official image whatever NODE_ENV says", () => {
    for (const nodeEnv of [undefined, "development", "test", "production"]) {
      expect(autoApproveRefusal({ nodeEnv, officialImage: true })).toMatch(/official images/);
    }
  });

  it("is refused with NODE_ENV=production", () => {
    expect(autoApproveRefusal({ nodeEnv: "production", officialImage: false })).toMatch(
      /NODE_ENV=production/,
    );
  });

  it("is allowed outside production", () => {
    for (const nodeEnv of [undefined, "development", "test"]) {
      expect(autoApproveRefusal({ nodeEnv, officialImage: false })).toBeUndefined();
    }
  });

  it("detects the official image by its build marker", async () => {
    const dir = await mkdtemp(join(tmpdir(), "official-marker-"));
    dirs.push(dir);
    const marker = join(dir, ".capybara-official-image");
    expect(isOfficialImage(marker)).toBe(false);
    await writeFile(marker, "capybara official kernel image\n");
    expect(isOfficialImage(marker)).toBe(true);
  });

  it("refuses to load the configuration with autoApprove under NODE_ENV=production", () => {
    const raw = { ...base, extensionPermissions: { autoApprove: true } };
    expect(() => resolveConfig(raw, { NODE_ENV: "production" })).toThrow(
      /extensionPermissions\.autoApprove: .*NODE_ENV=production/,
    );
    // the environment's override cannot turn it on in production either
    expect(() =>
      resolveConfig(base, {
        NODE_ENV: "production",
        CAPYBARA_EXTENSION_PERMISSIONS__AUTO_APPROVE: "true",
      }),
    ).toThrow(/autoApprove/);
    expect(resolveConfig(raw, { NODE_ENV: "development" }).extensionPermissions.autoApprove).toBe(
      true,
    );
    expect(resolveConfig(base, { NODE_ENV: "production" }).extensionPermissions.autoApprove).toBe(
      false,
    );
  });

  it("refuses a hand-built config with autoApprove under NODE_ENV=production (schema validation)", () => {
    const before = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      const parsed = KernelConfigSchema.safeParse({
        ...base,
        extensionPermissions: { autoApprove: true },
      });
      expect(parsed.success).toBe(false);
      expect(JSON.stringify(parsed.error?.issues)).toMatch(/NODE_ENV=production/);
      expect(KernelConfigSchema.safeParse(base).success).toBe(true);
    } finally {
      process.env.NODE_ENV = before;
    }
  });

  it("validates the bootstrap.approvedReviews preseed", () => {
    const hash = `bootstrap:v1:${"a".repeat(64)}`;
    expect(
      resolveConfig({ ...base, bootstrap: { approvedReviews: [hash] } }, {}).bootstrap
        .approvedReviews,
    ).toEqual([hash]);
    expect(() =>
      resolveConfig({ ...base, bootstrap: { approvedReviews: ["review:v1:abc"] } }, {}),
    ).toThrow(/bootstrap\.approvedReviews/);
  });
});
