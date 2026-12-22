import { createHash } from "node:crypto";
import {
  bootstrapPinInputs,
  freshBootstrapReview,
  type MergedBootstrapManifest,
  personalComposeCleanup,
} from "@capybara-hq/kernel";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as manifests from "../../../packages/kernel/src/extensions/bootstrap-manifest.js";
import { pluginTgz } from "../../../packages/kernel/test/helpers/plugin-packages.js";
import {
  computePreseed,
  PreseedError,
  preseedComposeValue,
  rewriteCompose,
} from "../src/bootstrap-preseed.js";

/** The release-time preseed of the Compose quickstart (plan task 1.3f). */

afterEach(() => {
  vi.restoreAllMocks();
});
async function pins() {
  const alpha = await pluginTgz({
    manifest: { name: "rel-alpha", version: "1.0.0" },
    extension: {},
  });
  const beta = await pluginTgz({ manifest: { name: "rel-beta", version: "1.0.0" }, extension: {} });
  const entry = (name: string, bytes: Uint8Array, required: boolean) => ({
    name,
    version: "1.0.0",
    source: "npm" as const,
    npm: `@test/plugin-${name}`,
    integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
    required,
  });
  const name = "object-store-s3";
  const npm = "@capybara-hq/plugin-object-store-s3";
  const storage = await pluginTgz({
    manifest: { name, version: "1.0.0" },
    packageName: npm,
    extension: { manifest: { provides: ["object-store@1"] } },
  });
  const plugin = { ...entry(name, storage, true), npm };
  const builtin = await manifests.readBootstrapManifest();
  vi.spyOn(manifests, "readBootstrapManifest").mockResolvedValue({ ...builtin, plugins: [plugin] });
  const manifest: MergedBootstrapManifest = {
    schemaVersion: 1,
    plugins: [plugin, entry("rel-alpha", alpha, true), entry("rel-beta", beta, false)],
  };
  return {
    manifest,
    archives: new Map([
      ["rel-alpha", alpha],
      [name, storage],
      ["rel-beta", beta],
    ]),
  };
}

describe("bootstrap preseed", () => {
  it("records a hash per host profile, stable for the same pins", async () => {
    const { manifest, archives } = await pins();
    const preseed = await computePreseed({ manifest, archives, maxBytes: 1 << 26 });
    expect(preseed.reviews.not_configured).toMatch(/^bootstrap:v1:[0-9a-f]{64}$/);
    expect(preseed.reviews.available).toMatch(/^bootstrap:v1:[0-9a-f]{64}$/);
    expect(preseed.reviews.personal_storage).toMatch(/^bootstrap:v1:[0-9a-f]{64}$/);
    const inputs = await bootstrapPinInputs(manifest, archives, 1 << 26);
    expect(preseed.reviews.personal_storage).toBe(
      freshBootstrapReview(inputs, "personal_storage", personalComposeCleanup()).hash,
    );
    expect(preseed.reviews.personal_storage).not.toBe(
      freshBootstrapReview(inputs, "personal_storage", { scope: "public" }).hash,
    );
    expect(new Set(Object.values(preseed.reviews)).size).toBe(3);
    expect(preseed.personalStorage.entry).toBe("./dist/index.mjs");
    // isolation changes the reviewed realms (host.no-isolation), so the hashes differ
    expect(preseed.reviews.available).not.toBe(preseed.reviews.not_configured);
    expect(await computePreseed({ manifest, archives, maxBytes: 1 << 26 })).toEqual(preseed);
  });

  it("refuses to publish server-only reviews when personal placement is missing", async () => {
    const { manifest, archives } = await pins();
    const plugins = manifest.plugins.filter((p) => p.name !== "object-store-s3");
    await expect(
      computePreseed({ manifest: { ...manifest, plugins }, archives, maxBytes: 1 << 26 }),
    ).rejects.toThrow(/required personal storage pin/);
  });

  it("refuses a batch with an archive missing or not matching its pin", async () => {
    const { manifest, archives } = await pins();
    const missing = new Map(archives);
    missing.delete("rel-beta");
    await expect(
      computePreseed({ manifest, archives: missing, maxBytes: 1 << 26 }),
    ).rejects.toThrow(PreseedError);
    const tampered = new Map(archives);
    tampered.set("rel-beta", archives.get("rel-alpha") as Uint8Array);
    await expect(
      computePreseed({ manifest, archives: tampered, maxBytes: 1 << 26 }),
    ).rejects.toThrow(/does not match its pinned sha512/);
  });

  it("rewrites only the compose preseed line, keeping the override variable", async () => {
    const { manifest, archives } = await pins();
    const preseed = await computePreseed({ manifest, archives, maxBytes: 1 << 26 });
    const before = [
      "x-kernel-env: &kernel-env",
      "  CAPYBARA_REDIS__URL: redis://valkey:6379",
      "  CAPYBARA_BOOTSTRAP__APPROVED_REVIEWS: '${CAPYBARA_BOOTSTRAP_APPROVED_REVIEWS:-[]}'",
      "",
    ].join("\n");
    const after = rewriteCompose(before, preseed);
    expect(after.split("\n")[1]).toBe("  CAPYBARA_REDIS__URL: redis://valkey:6379");
    expect(after.split("\n")[2]).toBe(
      `  CAPYBARA_BOOTSTRAP__APPROVED_REVIEWS: ${preseedComposeValue(preseed)}`,
    );
    expect(preseedComposeValue(preseed)).toBe(
      `'\${CAPYBARA_BOOTSTRAP_APPROVED_REVIEWS:-["${preseed.reviews.not_configured}","${preseed.reviews.available}"]}'`,
    );
    expect(() => rewriteCompose("services: {}\n", preseed)).toThrow(PreseedError);
  });
});
